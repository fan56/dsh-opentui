#!/usr/bin/env node
// WP4-b2 (testpar-01 §3.2) — comp-L2 batch 2: endpoint/baseURL injection legs,
// five A- grade companion legs, each end-to-end against a LOCAL stub server.
//
//   node verify/comp-l2-b2.mjs [--leg tavily|anysearch|llm-proxy|agent-dispatch|llm-net-retry]
//
// Per leg: clone the pinned comp-base profile (WP3a verify/lib/comp-*.mjs) into
// a fresh scratch home, start in-process stub servers on 127.0.0.1 ephemeral
// ports (listen(0) — zero hard-coded port conflicts), rewrite the clone's
// cordis.patch.yml model route to the stub LLM (setup-home.mjs pattern, kept
// entries verbatim), boot the real `dsh` host over the stdio bridge, drive one
// real turn via session.create → session.prompt → session.wait, assert BOTH
// sides (stub received a real request with the right shape AND the host side
// observed the real effect), then reap the host and close the stubs.
//
// Legs (grade A- per .proof/testpar-01/companion-seams.md):
//   web-search-tavily   TAVILY_BASE_URL env  -> local Tavily POST /search stub
//   web-search-anysearch ANYSEARCH_ENDPOINT -> local JSON-RPC tools/call stub
//   llm-proxy           llmProxy[{match,proxy}] patch row -> local forward proxy
//   agent-dispatch      JEV_ENDPOINT + TYPESAFE_API_KEY env + mode:once/logDir
//                       patch row -> local jev decision stub + verdict log
//   llm-net-retry       flaky stub LLM (finish_reason network_error once) +
//                       patch row (maxRetries/backoff) -> llm/retry journal event
//
// Credentials: DUMMY values only ("comp-l2b2-dummy"); the stubs are local fake
// endpoints and no real Tavily/Jev key ever exists in this flow (零真实凭据).
// Exit codes: 0 = every driven leg passed; 1 = a driven leg failed;
// 2 = environment missing (dsh CLI absent / registry floor preflight failed /
// comp-base build failed). Legs filtered out by --leg are recorded with
// drove:false and do not fail the batch.
import { spawn, spawnSync } from 'node:child_process'
import http from 'node:http'
import zlib from 'node:zlib'
import {
  mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync,
  writeFileSync, existsSync,
} from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { DEFAULT_PROFILE } from '../packages/shell/scripts/lib/profile-name.mjs'
import { buildCompBaseProfile, compBaseProfileDir, offFloorCompanions } from './lib/comp-base.mjs'
import { cloneProfile } from './lib/comp-clone.mjs'
import { companionFloorTable } from './lib/comp-floor.mjs'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const OUT_JSON = join(REPO, '.proof', 'testpar-01', 'comp-l2-b2-result.json')
const BASE_HOME = '/tmp/comp-l2-b2-base'
const LEGS_ROOT = '/tmp/comp-l2-b2-legs'
const SLEEP = (ms) => new Promise((r) => setTimeout(r, ms))
const DUMMY_KEY = 'comp-l2b2-dummy' // 哑值：本地 stub 校验 Bearer 前缀用，不是真实凭据

const argv = process.argv.slice(2)
const legFilterIdx = argv.indexOf('--leg')
const LEG_FILTER = legFilterIdx >= 0 ? String(argv[legFilterIdx + 1] ?? '') : ''
const keepIdx = argv.indexOf('--keep')
const KEEP = keepIdx >= 0

// The five b2 companions: seam id -> npm short name + floor row short.
const LEG_DEFS = [
  { id: 'tavily', plugin: 'web-search-tavily', pkg: '@aiwayds/dsh-web-search-tavily', short: 'web-search-tavily' },
  { id: 'anysearch', plugin: 'web-search-anysearch', pkg: '@aiwayds/dsh-web-search-anysearch', short: 'web-search-anysearch' },
  { id: 'llm-proxy', plugin: 'llm-proxy', pkg: '@aiwayds/dsh-llm-proxy', short: 'llm-proxy' },
  { id: 'agent-dispatch', plugin: 'agent-dispatch', pkg: '@aiwayds/dsh-agent-dispatch', short: 'agent-dispatch' },
  { id: 'llm-net-retry', plugin: 'llm-net-retry', pkg: '@aiwayds/dsh-llm-net-retry', short: 'llm-net-retry' },
]

// ---------------------------------------------------------------------------
// logging
// ---------------------------------------------------------------------------
const log = (...a) => console.log('[comp-l2-b2]', ...a)

// ---------------------------------------------------------------------------
// Local stub servers (all listen(0) on 127.0.0.1; closed at leg end)
// ---------------------------------------------------------------------------
/** Minimal HTTP body reader. */
function readBody(req) {
  return new Promise((resolve) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => resolve(body))
    req.on('error', () => resolve(body))
  })
}

class StubServer {
  constructor() {
    this.requests = []
    this.server = null
    this.port = 0
  }
  async listen(handler) {
    this.server = http.createServer(async (req, res) => {
      try {
        await handler(req, res)
      } catch (error) {
        try { res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: String(error) })) } catch { /* dead */ }
      }
    })
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    this.port = this.server.address().port
    return this.port
  }
  close() {
    return new Promise((resolve) => {
      if (!this.server) return resolve()
      this.server.close(() => resolve())
      this.server.closeAllConnections?.()
    })
  }
}

// --- OpenAI-compatible stub LLM (wire verbatim from verify/e2e-flows/fake-model.mjs)
const splitChunks = (text, max = 20) => {
  const words = text.split(/(\s+)/)
  const out = []
  let cur = ''
  for (const w of words) {
    if ((cur + w).length >= max && cur) { out.push(cur); cur = w } else cur += w
  }
  if (cur) out.push(cur)
  return out
}
const jsonChunk = (id, model, delta, finish = null) =>
  `data: ${JSON.stringify({
    id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`
const streamParts = (res, id, model, parts, intervalMs = 30) =>
  new Promise((resolve) => {
    let i = 0
    const tick = () => {
      if (res.writableEnded) return resolve()
      const p = parts[i++]
      if (!p) { res.write('data: [DONE]\n\n'); res.end(); return resolve() }
      res.write(jsonChunk(id, model, p.delta, p.finish ?? null))
      setTimeout(tick, intervalMs)
    }
    tick()
  })
const streamText = (res, id, model, text) => {
  const parts = splitChunks(text).map((p) => ({ delta: { content: p } }))
  parts.push({ delta: {}, finish: 'stop' })
  return streamParts(res, id, model, parts)
}
const streamToolCall = (res, id, model, call) => {
  const args = JSON.stringify(call.args)
  const parts = [
    { delta: { tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.name, arguments: '' } }] } },
  ]
  for (let i = 0; i < args.length; i += 24) {
    parts.push({ delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(i, i + 24) } }] } })
  }
  parts.push({ delta: {}, finish: 'tool_calls' })
  return streamParts(res, id, model, parts)
}
const messageText = (m) => (typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? ''))

/**
 * The scripted stub LLM. Phase keyed on request BODY, never arrival order:
 *   title requests            -> short title text (host side-channel traffic)
 *   flaky (net-retry leg)     -> the first `flakyFailures` requests end with a
 *                                nonstandard finish_reason "network_error"
 *                                (pi-ai renders it "Provider finish_reason:
 *                                network_error" — the leaked failure face the
 *                                dsh-llm-net-retry net claims; match.js
 *                                PROVIDER_FINISH_REASON), later requests answer.
 *   searchPhase (search legs) -> first request: one real tool_call to the
 *                                search tool DISCOVERED from the host's tools
 *                                array; after the tool result round-trips:
 *                                quote the stub marker if the body carries it.
 *   advicePhase (dispatch leg)-> echo the "suggest: <agent>" advice line the
 *                                plugin injected into the step messages.
 *   anything else             -> `okText`.
 */
class StubLLM extends StubServer {
  constructor({ flakyFailures = 0, searchPhase = null, advicePhase = false, okText = 'B2-ACK' } = {}) {
    super()
    this.flakyFailures = flakyFailures
    this.chatHits = 0
    this.searchPhase = searchPhase
    this.advicePhase = advicePhase
    this.okText = okText
    this.toolCallName = null
  }
  async start() {
    const self = this
    await this.listen(async (req, res) => {
      if (req.method === 'GET' && req.url === '/healthz') {
        res.writeHead(200, { 'content-type': 'text/plain' }).end('ok')
        return
      }
      if (!req.url?.startsWith('/v1/chat/completions') && !req.url?.startsWith('/chat/completions')) {
        res.writeHead(404).end()
        return
      }
      const raw = await readBody(req)
      let payload = {}
      try { payload = JSON.parse(raw || '{}') } catch { /* keep {} */ }
      const messages = Array.isArray(payload.messages) ? payload.messages : []
      const prompt = [...messages].reverse().find((m) => m?.role === 'user')
      const promptText = messageText(prompt ?? {})
      const toolNames = (payload.tools ?? []).map((t) => t?.function?.name ?? t?.name ?? '').filter(Boolean)
      const hasToolResult = messages.some((m) => m?.role === 'tool')
      const toolMsg = [...messages].reverse().find((m) => m?.role === 'tool')
      const model = payload.model ?? 'demo-1'
      const isTitleReq = /generate the session title/i.test(promptText)
      const id = 'chatcmpl-b2-' + Date.now().toString(36)
      if (!isTitleReq) this.chatHits += 1
      this.requests.push({
        t: Date.now(), url: req.url, model, toolNames, hasToolResult, title: isTitleReq,
        msgs: messages.length, promptHead: promptText.slice(0, 160),
        toolMsgHead: hasToolResult ? messageText(toolMsg ?? {}).slice(0, 400) : undefined,
      })

      if (payload.stream === false) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
          choices: [{ index: 0, message: { role: 'assistant', content: this.okText }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }))
        return
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })

      if (isTitleReq) {
        await streamText(res, id, model, 'comp-l2-b2 session')
        return
      }
      // flaky face: finish_reason network_error (the leaked gateway failure the
      // net-retry matcher claims; the stock policy declines PI_AI_ERROR).
      if (this.chatHits <= this.flakyFailures) {
        const parts = [
          { delta: { content: '' } },
          { delta: {}, finish: 'network_error' },
        ]
        await streamParts(res, id, model, parts)
        return
      }
      if (this.searchPhase !== null) {
        const marker = this.searchPhase.toolResultMarker
        if (!hasToolResult) {
          // Pick the host's web search tool, not a lookalike: `topic_search`
          // (dsh-topics-memory) also matches /search/i and sits earlier in the
          // alphabetical tool list, so a bare regex find() would call into the
          // wrong tool and the leg would chase a topic-memory tool result.
          const names = (payload.tools ?? []).map((t) => t?.function?.name ?? t?.name ?? '').filter(Boolean)
          const name = names.find((n) => n === 'web_search')
            ?? names.find((n) => /^web/.test(n) && /search/i.test(n))
            ?? names.find((n) => /search/i.test(n) && !/^topic_/.test(n))
          const tool = name === undefined ? undefined : (payload.tools ?? []).find((t) => (t?.function?.name ?? t?.name) === name)
          if (!tool || name === undefined) {
            await streamText(res, id, model, 'B2-NO-SEARCH-TOOL — the host sent no search-family tool.')
            return
          }
          this.toolCallName = name
          // web_search declares { queries: string[] } (array, required); other
          // search-family shapes keep the generic single-string projection.
          const args = name === 'web_search'
            ? { queries: [this.searchPhase.query] }
            : (() => {
              const props = tool?.function?.parameters?.properties ?? tool?.parameters?.properties ?? {}
              const keys = Object.keys(props)
              const queryKey = keys.find((k) => /^(query|q|search|prompt|text|input|keyword)$/i.test(k)) ?? keys[0] ?? 'query'
              return { [queryKey]: this.searchPhase.query }
            })()
          await streamToolCall(res, id, model, {
            id: 'call_b2_search_1',
            name,
            args,
          })
          return
        }
        if (raw.includes(marker)) {
          await streamText(res, id, model, `${this.searchPhase.okText} tool result carried the stub marker "${marker}".`)
          return
        }
        await streamText(res, id, model, 'B2-TOOL-RESULT-MISSING — the tool result did not carry the stub marker.')
        return
      }
      if (this.advicePhase) {
        const all = messages.map(messageText).join('\n')
        const m = /- suggest: (\S+)/.exec(all)
        if (m) {
          await streamText(res, id, model, `B2-DISPATCH-ADVICE-SEEN ${m[1]}`)
          return
        }
        await streamText(res, id, model, 'B2-DISPATCH-NO-ADVICE — no dispatch suggestion in the step messages.')
        return
      }
      await streamText(res, id, model, this.okText)
    })
    return this.port
  }
}

// --- Tavily stub: POST /search, Tavily JSON envelope -----------------------
class TavilyStub extends StubServer {
  async start() {
    await this.listen(async (req, res) => {
      const raw = await readBody(req)
      let body = {}
      try { body = JSON.parse(raw || '{}') } catch { /* recorded raw */ }
      this.requests.push({ t: Date.now(), method: req.method, url: req.url, auth: req.headers.authorization ?? null, body })
      if (req.method !== 'POST' || req.url !== '/search') {
        res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ detail: 'not found' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        answer: 'B2-TAVILY-ANSWER-MARKER — stubbed Tavily answer for comp-l2-b2.',
        results: [
          { title: 'B2-TAVILY-TITLE-ONE', url: 'http://b2.tavily.test/b2-tavily-1', content: 'B2-TAVILY-SNIPPET-MARKER one' },
          { title: 'B2-TAVILY-TITLE-TWO', url: 'http://b2.tavily.test/b2-tavily-2', content: 'B2-TAVILY-SNIPPET-MARKER two' },
        ],
        response_time: 0.01,
      }))
    })
    return this.port
  }
}

// --- AnySearch stub: JSON-RPC tools/call returning markdown ----------------
class AnySearchStub extends StubServer {
  async start() {
    await this.listen(async (req, res) => {
      const raw = await readBody(req)
      let body = {}
      try { body = JSON.parse(raw || '{}') } catch { /* recorded raw */ }
      this.requests.push({ t: Date.now(), method: req.method, url: req.url, auth: req.headers.authorization ?? null, body })
      const markdown = [
        '## Search Results (2 results, 12ms)',
        '',
        '### 1. B2-ANYSEARCH-TITLE-ONE',
        '- **URL**: http://b2.anys.test/b2-anys-1',
        'B2-ANYSEARCH-SNIPPET-MARKER one',
        '',
        '### 2. B2-ANYSEARCH-TITLE-TWO',
        '- **URL**: http://b2.anys.test/b2-anys-2',
        'B2-ANYSEARCH-SNIPPET-MARKER two',
        '',
      ].join('\n')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        jsonrpc: '2.0', id: body.id ?? 1,
        result: { content: [{ type: 'text', text: markdown }], isError: false },
      }))
    })
    return this.port
  }
}

// --- Jev decision stub: POST /v1/systemone, strict validate-compatible -----
class JevStub extends StubServer {
  async start() {
    await this.listen(async (req, res) => {
      const raw = await readBody(req)
      let body = {}
      try { body = JSON.parse(raw || '{}') } catch { /* recorded raw */ }
      const questions = body.questions ?? {}
      this.requests.push({
        t: Date.now(), method: req.method, url: req.url,
        authHead: String(req.headers.authorization ?? '').slice(0, 10),
        stateLen: typeof body.state === 'string' ? body.state.length : -1,
        questionIds: Object.keys(questions),
        agentOptionKeys: Object.keys(questions.agent?.criteria ?? {}),
        model: body.model,
      })
      const agentKeys = Object.keys(questions.agent?.criteria ?? {})
      const pick = agentKeys.find((k) => k === 'comp-b2-helper') ?? agentKeys.find((k) => k !== 'none')
      const answers = {}
      for (const [qid, q] of Object.entries(questions)) {
        if (q?.type === 'noul') answers[qid] = { noul: qid === 'risky' ? 0.05 : 0.95 }
        else if (q?.type === 'choice' && pick !== undefined) {
          const probs = {}
          const others = agentKeys.filter((k) => k !== pick)
          const restShare = 0.1 / Math.max(1, others.length)
          for (const k of others) probs[k] = Number(restShare.toFixed(4))
          probs[pick] = Number((1 - others.reduce((s, k) => s + probs[k], 0)).toFixed(4))
          answers[qid] = { choice: pick, probabilities: probs, confidence: 0.9 }
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ answers, model: 'jev-b2-stub', usage: { input: 1, output: 1 } }))
    })
    return this.port
  }
}

// --- Forward-proxy stub: absolute-form request-target -> real forward ------
class ProxyStub extends StubServer {
  constructor() {
    super()
    this.forwarded = []
  }
  async start() {
    await this.listen(async (req, res) => {
      const body = await readBody(req)
      let target
      try { target = new URL(req.url) } catch {
        this.forwarded.push({ t: Date.now(), url: req.url, error: 'relative request-target (not proxy-form)' })
        res.writeHead(400).end('proxy stub expects absolute-form request-target')
        return
      }
      const entry = { t: Date.now(), method: req.method, url: req.url, host: req.headers.host ?? null }
      this.forwarded.push(entry)
      const upstream = http.request({
        hostname: target.hostname,
        port: target.port || 80,
        path: target.pathname + target.search,
        method: req.method,
        headers: { ...req.headers, host: `${target.hostname}:${target.port || 80}` },
      }, (up) => {
        entry.status = up.statusCode
        res.writeHead(up.statusCode, up.headers)
        up.pipe(res)
      })
      upstream.on('error', (error) => {
        entry.error = String(error)
        try { res.writeHead(502).end(String(error)) } catch { /* dead */ }
      })
      if (body) upstream.write(body)
      upstream.end()
    })
    return this.port
  }
}

// ---------------------------------------------------------------------------
// clone-level patch rewrite (setup-home.mjs pattern)
// ---------------------------------------------------------------------------
/** Evidence writes must never mask a leg's real failure (finally-block rule). */
function writeJson(file, data) {
  try { writeFileSync(file, JSON.stringify(data, null, 2) + '\n') } catch { /* best effort */ }
}

function stubModelRouteText(llmPort) {
  return [
    '# comp-l2-b2 scratch profile — provider b2-stub-gw points at the local stub LLM.',
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    '      b2-stub-gw:',
    `        apiKeyEnv: DSH_FAKE_API_KEY`,
    '        displayName: comp-l2-b2 stub gateway',
    '        api: openai-completions',
    `        baseURL: http://127.0.0.1:${llmPort}/v1`,
    '        models:',
    '          - id: demo-1',
    '            name: demo-1',
    '            contextWindow: 65536',
    '            maxTokens: 8192',
    '            input:',
    '              - text',
    '- id: agent-default-model',
    '  name: "@deepseek-ai/dsh-agent-default-model"',
    '  config:',
    '    provider: b2-stub-gw',
    '    model: demo-1',
    '',
  ].join('\n')
}

/**
 * Rewrite the clone's cordis.patch.yml: replace the provisioner's model-route
 * entries (llm-pi-ai + agent-default-model) with the stub route, keep every
 * other entry verbatim (ambient tool/permission/web/MCP rows), append the
 * leg's plugin config rows, and drop any patch row of `excludePkgs` (mount
 * scoping: the sibling web-search provider must not answer the search leg).
 */
function rewritePatch(profileDir, { llmPort, extraEntries = [], excludePkgs = [] }) {
  const patchPath = join(profileDir, 'cordis.patch.yml')
  let keptEntries = ''
  if (existsSync(patchPath)) {
    const blocks = []
    let current = null
    for (const line of readFileSync(patchPath, 'utf8').split('\n')) {
      if (/^- id: /.test(line)) {
        if (current) blocks.push(current)
        current = [line]
      } else if (current) current.push(line)
    }
    if (current) blocks.push(current)
    // The ambient tool-web row states `fetch: true` but not `search`; the
    // resolved config left web_search unregistered while web_fetch mounted
    // (tool-web Config defaults did not fill the omitted key through the
    // patch-merge path — run evidence: tools arrays carried web_fetch only).
    // State it explicitly so the search leg exercises the real search face.
    const augmented = blocks.map((b) => {
      if (!/^- id: tool-web\s*$/.test(b[0]) || b.some((line) => /^\s+search:/.test(line))) return b
      const out = [...b]
      const cfgIdx = out.findIndex((line) => /^  config:\s*$/.test(line))
      let insertAt = cfgIdx >= 0 ? cfgIdx + 1 : out.length
      while (insertAt < out.length && /^ {4}/.test(out[insertAt])) insertAt += 1
      out.splice(insertAt, 0, '    search: true')
      return out
    })
    keptEntries = augmented
      .filter((b) => !/^- id: (llm-pi-ai|agent-default-model)\s*$/.test(b[0]))
      .filter((b) => !excludePkgs.some((pkg) => b.some((line) => line.includes(pkg))))
      .map((b) => b.join('\n').replace(/\n+$/, ''))
      .join('\n')
  }
  const extra = extraEntries.map((e) => e.replace(/\n+$/, '')).join('\n')
  const text = `${stubModelRouteText(llmPort)}${keptEntries ? keptEntries + '\n' : ''}${extra ? extra + '\n' : ''}`
  writeFileSync(patchPath, text)
  return patchPath
}

/** Remove one plugin from the clone's mount face: node_modules + bundles row. */
function excludePluginFromClone(profileDir, pkg) {
  const target = join(profileDir, 'node_modules', ...pkg.split('/'))
  rmSync(target, { recursive: true, force: true })
  const manifestPath = join(profileDir, 'package.json')
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const bundles = manifest?.dsh?.profile?.bundles
    if (Array.isArray(bundles)) {
      manifest.dsh.profile.bundles = bundles.filter((row) => {
        const name = typeof row === 'string' ? row : row?.name ?? row?.id ?? ''
        return !String(name).includes(pkg)
      })
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    }
  } catch { /* manifest shape drift: the node_modules removal is the load-bearing half */ }
}

// ---------------------------------------------------------------------------
// comp-base (build once, reuse across runs and legs)
// ---------------------------------------------------------------------------
async function ensureCompBase(floors, onLog = log) {
  const profileDir = compBaseProfileDir(BASE_HOME)
  // Empty floor table (catalog drift) would make the predicate vacuously
  // reusable — caller exits 2 on !ok (NOT RUN), never reuse.
  if (floors.length === 0) return { ok: false, built: { stage: 'floor-table-empty' } }
  if (existsSync(profileDir)) {
    const missing = offFloorCompanions(profileDir, floors)
    if (missing.length === 0) {
      onLog(`comp-base reuse: ${floors.length}/${floors.length} pinned companions already at floor in ${BASE_HOME}`)
      return { ok: true, reused: true, profileDir }
    }
    onLog(`comp-base stale (missing/off-floor: ${missing.map((m) => m.pkg).join(', ')}) — rebuilding`)
  }
  const built = await buildCompBaseProfile({ home: BASE_HOME, repo: REPO, onLog })
  if (!built.ok) return { ok: false, built }
  return { ok: true, reused: false, profileDir: built.profileDir, built }
}

// ---------------------------------------------------------------------------
// real host: bridge stdio client (comp-surface.mjs pattern, + session drive)
// ---------------------------------------------------------------------------
const unwrap = (raw) => (raw !== null && typeof raw === 'object' && Object.prototype.hasOwnProperty.call(raw, 'value') ? raw.value : raw)

async function withBridgeClient({ home, bootMs = 20_000 }, fn) {
  const child = spawn('dsh', ['--profile', DEFAULT_PROFILE], {
    cwd: home,
    // DSH_HOME pins the clone; BRIDGE_STDIO switches the host to the stdio
    // bridge (comp-clone.mjs bootHandshake contract). Without these the host
    // boots the operator's real home in TUI mode and the handshake starves.
    env: { ...process.env, DSH_HOME: home, DSH_OPENTUI_BRIDGE_STDIO: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const replies = new Map()
  let stdoutBuf = ''
  let stderrTail = ''
  let nextId = 1
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString()
    let nl
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nl).trim()
      stdoutBuf = stdoutBuf.slice(nl + 1)
      if (!line.startsWith('{')) continue
      try {
        const frame = JSON.parse(line)
        if ('id' in frame) replies.set(String(frame.id), frame)
      } catch { /* non-JSON line */ }
    }
  })
  child.stderr.on('data', (chunk) => { stderrTail = (stderrTail + chunk.toString()).slice(-4000) })
  const request = (method, params = {}) => {
    const id = nextId++
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
    return { id }
  }
  const waitReply = async (sent, ms) => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if (replies.has(String(sent.id))) return replies.get(String(sent.id))
      await SLEEP(100)
    }
    return undefined
  }
  const rpc = async (method, params, ms = 15_000) => waitReply(request(method, params), ms)
  try {
    const hello = await rpc('bridge.hello', { protocolVersion: 1 }, bootMs)
    if (hello?.ok !== true) {
      return { ok: false, why: `bridge.hello failed: ${JSON.stringify(hello ?? 'no reply')} stderr=${stderrTail.slice(-400)}` }
    }
    return await fn({ rpc, stderrTail: () => stderrTail })
  } finally {
    try { child.kill('SIGTERM') } catch { /* dead */ }
    await Promise.race([
      new Promise((resolve) => child.once('exit', resolve)),
      SLEEP(3000).then(() => { try { child.kill('SIGKILL') } catch { /* dead */ } }),
    ])
  }
}

/** Drive one real turn over the bridge on a throwaway side session. */
async function driveTurn({ rpc, prompt, waitMs = 90_000 }) {
  const createdRaw = await rpc('session.create', { request: {} }, 15_000)
  const created = unwrap(createdRaw?.result) ?? createdRaw?.result
  const sessionId = created?.sessionId
  if (!sessionId) {
    return { ok: false, why: `session.create returned no sessionId: ${JSON.stringify(createdRaw).slice(0, 300)}` }
  }
  const promptRaw = await rpc('session.prompt', {
    request: {
      requestId: `b2-${Date.now().toString(36)}`,
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: prompt }],
    },
  }, 15_000)
  const acceptedRaw = unwrap(promptRaw?.result) ?? promptRaw?.result
  if (acceptedRaw?.accepted !== true) {
    return { ok: false, sessionId, why: `session.prompt not accepted: ${JSON.stringify(promptRaw).slice(0, 300)}` }
  }
  const waitedRaw = await rpc('session.wait', { request: { sessionId, timeoutMs: waitMs, maxMessages: 40 } }, waitMs + 15_000)
  const waited = unwrap(waitedRaw?.result) ?? waitedRaw?.result
  const records = Array.isArray(waited?.output?.records) ? waited.output.records : []
  const texts = []
  const events = []
  for (const raw of [...records].reverse()) {
    const rec = raw ?? {}
    const event = rec.event ?? {}
    if (event.type === 'assistant/message') {
      const message = event.data?.message ?? {}
      const content = Array.isArray(message.content) ? message.content : []
      const t = content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim()
      if (t) texts.push(t)
    } else {
      events.push(event.type)
    }
  }
  return {
    ok: true,
    sessionId,
    answer: texts.join('\n\n'),
    reason: typeof waited?.reason === 'string' ? waited.reason : 'idle',
    recordTypes: events.slice(0, 20),
    rawRecords: records.length,
  }
}

/** Read the side-session journal out of the clone home and find retry events. */
function scanJournalForRetryEvents(home) {
  const roots = [join(home, 'sessions'), join(home, 'trash', 'sessions')]
  const hits = []
  const files = []
  const walk = (dir, depth = 0) => {
    if (depth > 5) return
    let names = []
    try { names = readdirSync(dir) } catch { return }
    for (const name of names) {
      const p = join(dir, name)
      let st
      try { st = statSync(p) } catch { continue }
      if (st.isDirectory()) walk(p, depth + 1)
      else if (name.endsWith('.zstd')) files.push(p)
    }
  }
  for (const root of roots) walk(root)
  for (const file of files) {
    let text = ''
    try { text = zlib.zstdDecompressSync(readFileSync(file)).toString('utf8') } catch { continue }
    for (const line of text.split('\n')) {
      if (line.includes('llm/retry')) hits.push({ file: file.slice(home.length + 1), line: line.slice(0, 400) })
    }
  }
  return { scanned: files.length, hits }
}

// ---------------------------------------------------------------------------
// legs
// ---------------------------------------------------------------------------
class Checks {
  constructor() { this.rows = [] }
  add(name, ok, detail) {
    this.rows.push({ name, ok, detail: String(detail).slice(0, 300) })
    log(`  ${ok ? 'PASS' : 'FAIL'} ${name}: ${String(detail).slice(0, 200)}`)
    return ok
  }
  get allPassed() { return this.rows.length > 0 && this.rows.every((r) => r.ok) }
  evidence() {
    return this.rows.map((r) => `${r.ok ? 'PASS' : 'FAIL'} ${r.name}: ${r.detail}`)
  }
}

function assertStubHit(checks, stub, { label, method, urlMatch, bodyPred, authBearer = false }) {
  const hits = stub.requests.filter((r) =>
    (method === undefined || r.method === method)
    && (urlMatch === undefined || urlMatch.test(r.url ?? ''))
    && (bodyPred === undefined || bodyPred(r)))
  const ok = hits.length > 0 && checks.add(`${label}: stub received the real request`, hits.length > 0,
    hits.length > 0 ? JSON.stringify(hits[0]).slice(0, 260) : `0 matching of ${stub.requests.length} request(s)`)
  if (!ok) return false
  const hit = hits[0]
  if (authBearer) {
    checks.add(`${label}: Authorization Bearer carried`, typeof hit.auth === 'string' && hit.auth.startsWith('Bearer '), `auth head=${String(hit.auth ?? 'none').slice(0, 12)}`)
  }
  return true
}

async function legTavily({ legHome, legDir }) {
  const checks = new Checks()
  const llm = new StubLLM({
    searchPhase: { query: 'comp-l2-b2 tavily probe', toolResultMarker: 'B2-TAVILY-ANSWER-MARKER', okText: 'B2-TAVILY-OK' },
  })
  const tavily = new TavilyStub()
  const llmPort = await llm.start()
  const tavilyPort = await tavily.start()
  try {
    const profileDir = join(legHome, 'profiles', DEFAULT_PROFILE)
    // seam (companion-seams.md #11): config.baseURL + literal dummy apiKey are
    // the plugin's config injection points. The credentials service (ctx.get)
    // does not fall through to the raw launch env for a fresh ref, so the
    // env-only route left the key unresolved on the first attempt; the patch
    // config row is the authoritative offline injection.
    rewritePatch(profileDir, {
      llmPort,
      excludePkgs: ['@aiwayds/dsh-web-search-anysearch'],
      extraEntries: [
        [
          '- id: web-search-tavily',
          '  name: "@aiwayds/dsh-web-search-tavily"',
          '  config:',
          `    apiKey: ${DUMMY_KEY}`,
          `    baseURL: http://127.0.0.1:${tavilyPort}`,
        ].join('\n'),
      ],
    })
    excludePluginFromClone(profileDir, '@aiwayds/dsh-web-search-anysearch')
    writeFileSync(join(legHome, 'models-store.json'), JSON.stringify({
      'b2-stub-gw': {
        models: [{ id: 'demo-1', name: 'demo-1', api: 'openai-completions', provider: 'b2-stub-gw', baseUrl: `http://127.0.0.1:${llmPort}/v1`, input: ['text'] }],
        checkedAt: 0, lastModified: 0, etag: '"comp-l2-b2"',
      },
    }, null, 2) + '\n')
    // env fallbacks stay set as well (the documented兜底 path)
    process.env.TAVILY_BASE_URL = `http://127.0.0.1:${tavilyPort}`
    process.env.TAVILY_API_KEY = DUMMY_KEY
    // pin the web seam's search provider selection to this leg's provider
    // (dsh-web selectSearchProvider otherwise prefers the host's deepseek
    // search-api id for non-deepseek chat routes; the configured id wins and
    // tavily declares no ready() gate, so searchReady answers true)
    process.env.DSH_WEB_SEARCH_PROVIDER = 'tavily'
    process.env.DSH_FAKE_API_KEY = DUMMY_KEY
    process.env.DSH_OPENTUI_MODEL = 'b2-stub-gw/demo-1'

    const drove = await withBridgeClient({ home: legHome }, async ({ rpc }) => {
      const boot = await rpc('bridge.ping', {}, 10_000)
      checks.add('host booted and answered bridge.ping', boot?.ok === true, JSON.stringify(boot ?? 'no reply').slice(0, 120))
      const turn = await driveTurn({ rpc, prompt: 'B2_TAVILY search the web for the comp-l2-b2 tavily probe', waitMs: 90_000 })
      checks.add('turn driven on the real host', turn.ok, turn.ok ? `reason=${turn.reason} records=${turn.rawRecords} answer head=${(turn.answer ?? '').slice(0, 120)}` : turn.why)
      return { turn }
    })
    const turn = drove?.turn ?? { ok: false, why: 'host lane crashed', answer: '', reason: '' }

    // stub side: real request shape (POST /search, query + tavily fields, Bearer)
    assertStubHit(checks, tavily, {
      label: 'tavily',
      method: 'POST', urlMatch: /\/search$/,
      authBearer: true,
      bodyPred: (r) => typeof r.body?.query === 'string' && r.body.query.includes('comp-l2-b2')
        && typeof r.body.search_depth === 'string' && typeof r.body.topic === 'string',
    })
    // host side: real effect — stub answer flowed through the provider into the turn
    checks.add('host turn answered with the stub marker', turn.ok && (turn.answer ?? '').includes('B2-TAVILY-OK'), `answer head=${(turn.answer ?? '').slice(0, 160)}`)
    return checks
  } finally {
    delete process.env.TAVILY_BASE_URL
    delete process.env.TAVILY_API_KEY
    delete process.env.DSH_WEB_SEARCH_PROVIDER
    await llm.close()
    await tavily.close()
    writeJson(join(legDir, 'llm-requests.json'), JSON.stringify(llm.requests, null, 2))
    writeJson(join(legDir, 'tavily-requests.json'), JSON.stringify(tavily.requests, null, 2))
  }
}

async function legAnysearch({ legHome, legDir }) {
  const checks = new Checks()
  const llm = new StubLLM({
    searchPhase: { query: 'comp-l2-b2 anysearch probe', toolResultMarker: 'B2-ANYSEARCH-TITLE-ONE', okText: 'B2-ANYSEARCH-OK' },
  })
  const anys = new AnySearchStub()
  const llmPort = await llm.start()
  const anysPort = await anys.start()
  try {
    const profileDir = join(legHome, 'profiles', DEFAULT_PROFILE)
    // seam (companion-seams.md #10): config.endpoint + literal dummy apiKey —
    // same credentials-service reasoning as the tavily leg.
    rewritePatch(profileDir, {
      llmPort,
      excludePkgs: ['@aiwayds/dsh-web-search-tavily'],
      extraEntries: [
        [
          '- id: web-search-anysearch',
          '  name: "@aiwayds/dsh-web-search-anysearch"',
          '  config:',
          `    apiKey: ${DUMMY_KEY}`,
          `    endpoint: http://127.0.0.1:${anysPort}/mcp`,
        ].join('\n'),
      ],
    })
    excludePluginFromClone(profileDir, '@aiwayds/dsh-web-search-tavily')
    writeFileSync(join(legHome, 'models-store.json'), JSON.stringify({
      'b2-stub-gw': {
        models: [{ id: 'demo-1', name: 'demo-1', api: 'openai-completions', provider: 'b2-stub-gw', baseUrl: `http://127.0.0.1:${llmPort}/v1`, input: ['text'] }],
        checkedAt: 0, lastModified: 0, etag: '"comp-l2-b2"',
      },
    }, null, 2) + '\n')
    // env fallbacks stay set as well (the documented兜底 path)
    process.env.ANYSEARCH_ENDPOINT = `http://127.0.0.1:${anysPort}/mcp`
    process.env.ANYSEARCH_API_KEY = DUMMY_KEY
    // pin the web seam's search provider selection to this leg's provider
    // (same reasoning as the tavily leg: configured id beats the deepseek-route
    // preference, and anysearch declares no ready() gate)
    process.env.DSH_WEB_SEARCH_PROVIDER = 'anysearch'
    process.env.DSH_FAKE_API_KEY = DUMMY_KEY
    process.env.DSH_OPENTUI_MODEL = 'b2-stub-gw/demo-1'

    const drove = await withBridgeClient({ home: legHome }, async ({ rpc }) => {
      const boot = await rpc('bridge.ping', {}, 10_000)
      checks.add('host booted and answered bridge.ping', boot?.ok === true, JSON.stringify(boot ?? 'no reply').slice(0, 120))
      const turn = await driveTurn({ rpc, prompt: 'B2_ANYSEARCH search the web for the comp-l2-b2 anysearch probe', waitMs: 90_000 })
      checks.add('turn driven on the real host', turn.ok, turn.ok ? `reason=${turn.reason} records=${turn.rawRecords} answer head=${(turn.answer ?? '').slice(0, 120)}` : turn.why)
      return { turn }
    })
    const turn = drove?.turn ?? { ok: false, why: 'host lane crashed', answer: '', reason: '' }

    assertStubHit(checks, anys, {
      label: 'anysearch',
      method: 'POST',
      authBearer: true,
      bodyPred: (r) => r.body?.jsonrpc === '2.0' && r.body?.method === 'tools/call'
        && r.body?.params?.name === 'search'
        && typeof r.body?.params?.arguments?.query === 'string'
        && r.body.params.arguments.query.includes('comp-l2-b2'),
    })
    checks.add('host turn answered with the stub title marker', turn.ok && (turn.answer ?? '').includes('B2-ANYSEARCH-OK'), `answer head=${(turn.answer ?? '').slice(0, 160)}`)
    return checks
  } finally {
    delete process.env.ANYSEARCH_ENDPOINT
    delete process.env.ANYSEARCH_API_KEY
    delete process.env.DSH_WEB_SEARCH_PROVIDER
    await llm.close()
    await anys.close()
    writeJson(join(legDir, 'llm-requests.json'), JSON.stringify(llm.requests, null, 2))
    writeJson(join(legDir, 'anysearch-requests.json'), JSON.stringify(anys.requests, null, 2))
  }
}

async function legLlmProxy({ legHome, legDir }) {
  const checks = new Checks()
  const llm = new StubLLM({ okText: 'B2-PROXY-ROUNDTRIP-OK — the turn completed through the routed proxy.' })
  const proxy = new ProxyStub()
  const llmPort = await llm.start()
  const proxyPort = await proxy.start()
  try {
    const profileDir = join(legHome, 'profiles', DEFAULT_PROFILE)
    // seam (companion-seams.md #13): llmProxy[{match,proxy}] patch row (volatile hot config)
    rewritePatch(profileDir, {
      llmPort,
      extraEntries: [
        [
          '- id: dsh-llm-proxy',
          '  config:',
          '    enabled: true',
          `    llmProxy:`,
          `      - match: 127.0.0.1:${llmPort}`,
          `        proxy: http://127.0.0.1:${proxyPort}`,
        ].join('\n'),
      ],
    })
    writeFileSync(join(legHome, 'models-store.json'), JSON.stringify({
      'b2-stub-gw': {
        models: [{ id: 'demo-1', name: 'demo-1', api: 'openai-completions', provider: 'b2-stub-gw', baseUrl: `http://127.0.0.1:${llmPort}/v1`, input: ['text'] }],
        checkedAt: 0, lastModified: 0, etag: '"comp-l2-b2"',
      },
    }, null, 2) + '\n')
    process.env.DSH_FAKE_API_KEY = DUMMY_KEY
    process.env.DSH_OPENTUI_MODEL = 'b2-stub-gw/demo-1'
    // the leg asserts llmProxy > direct routing; env proxies must stay unset
    delete process.env.HTTP_PROXY; delete process.env.HTTPS_PROXY; delete process.env.ALL_PROXY

    const drove = await withBridgeClient({ home: legHome }, async ({ rpc }) => {
      const boot = await rpc('bridge.ping', {}, 10_000)
      checks.add('host booted and answered bridge.ping', boot?.ok === true, JSON.stringify(boot ?? 'no reply').slice(0, 120))
      const turn = await driveTurn({ rpc, prompt: 'B2_PROXY_PING reply with one short line', waitMs: 90_000 })
      checks.add('turn driven on the real host', turn.ok, turn.ok ? `reason=${turn.reason} answer head=${(turn.answer ?? '').slice(0, 120)}` : turn.why)
      return { turn }
    })
    const turn = drove?.turn ?? { ok: false, why: 'host lane crashed', answer: '', reason: '' }

    // proxy side: the LLM request really transited the forward proxy
    const forwarded = proxy.forwarded.filter((f) => f.url?.includes(`127.0.0.1:${llmPort}`) && /chat\/completions/.test(f.url))
    checks.add('proxy stub forwarded the LLM request', forwarded.length > 0,
      forwarded.length > 0 ? `${forwarded[0].method} ${forwarded[0].url.slice(0, 120)} status=${forwarded[0].status}` : `0 of ${proxy.forwarded.length} forwarded request(s)`)
    // host side: real effect — the round trip completed through the route
    checks.add('host turn completed through the proxied route', turn.ok && (turn.answer ?? '').includes('B2-PROXY-ROUNDTRIP-OK'), `answer head=${(turn.answer ?? '').slice(0, 160)}`)
    checks.add('stub LLM served the proxied request', llm.chatHits > 0, `chatHits=${llm.chatHits}`)
    return checks
  } finally {
    await llm.close()
    await proxy.close()
    writeJson(join(legDir, 'llm-requests.json'), JSON.stringify(llm.requests, null, 2))
    writeJson(join(legDir, 'proxy-forwarded.json'), JSON.stringify(proxy.forwarded, null, 2))
  }
}

async function legAgentDispatch({ legHome, legDir }) {
  const checks = new Checks()
  let verdictRaw = ''
  const llm = new StubLLM({ advicePhase: true })
  const jev = new JevStub()
  const llmPort = await llm.start()
  const jevPort = await jev.start()
  const logDir = join(legHome, 'dispatch-logs')
  try {
    const profileDir = join(legHome, 'profiles', DEFAULT_PROFILE)
    // deterministic roster entry for the stub's pick. `deep: 0` is load-bearing:
    // roster.js defaults an absent frontmatter `deep` to 1, and the host's
    // delegation budget here is maxDepth 1 — the depth gate then computes
    // needed = session(0) + 1 + deep(1) = 2 > 1 and the policy skips the pick
    // (verdict action=skip reason=depth). A leaf agent (deep 0) fits: 0+1+0=1.
    mkdirSync(join(legHome, 'agents'), { recursive: true })
    writeFileSync(join(legHome, 'agents', 'comp-b2-helper.md'), [
      '---',
      'name: comp-b2-helper',
      'description: comp-l2-b2 deterministic dispatch probe target (local stub roster entry).',
      'deep: 0',
      '---',
      '',
      'Local probe agent for the comp-l2-b2 agent-dispatch leg. Reports done.',
      '',
    ].join('\n'))
    // seam (companion-seams.md #14): mode/logDir patch row + JEV_ENDPOINT/TYPESAFE_API_KEY env
    rewritePatch(profileDir, {
      llmPort,
      extraEntries: [
        [
          '- id: dsh-agent-dispatch',
          '  config:',
          '    mode: once',
          `    agentsDir: ${join(legHome, 'agents')}`,
          `    logDir: ${logDir}`,
        ].join('\n'),
      ],
    })
    writeFileSync(join(legHome, 'models-store.json'), JSON.stringify({
      'b2-stub-gw': {
        models: [{ id: 'demo-1', name: 'demo-1', api: 'openai-completions', provider: 'b2-stub-gw', baseUrl: `http://127.0.0.1:${llmPort}/v1`, input: ['text'] }],
        checkedAt: 0, lastModified: 0, etag: '"comp-l2-b2"',
      },
    }, null, 2) + '\n')
    process.env.JEV_ENDPOINT = `http://127.0.0.1:${jevPort}/v1/systemone`
    process.env.TYPESAFE_API_KEY = DUMMY_KEY
    process.env.DSH_FAKE_API_KEY = DUMMY_KEY
    process.env.DSH_OPENTUI_MODEL = 'b2-stub-gw/demo-1'

    const drove = await withBridgeClient({ home: legHome }, async ({ rpc }) => {
      const boot = await rpc('bridge.ping', {}, 10_000)
      checks.add('host booted and answered bridge.ping', boot?.ok === true, JSON.stringify(boot ?? 'no reply').slice(0, 120))
      const turn = await driveTurn({ rpc, prompt: '/dispatch comp-b2 write one probe test', waitMs: 90_000 })
      checks.add('turn driven on the real host', turn.ok, turn.ok ? `reason=${turn.reason} answer head=${(turn.answer ?? '').slice(0, 120)}` : turn.why)
      return { turn }
    })
    const turn = drove?.turn ?? { ok: false, why: 'host lane crashed', answer: '', reason: '' }

    // stub side: jev got one real batched decision request (state + 4 questions)
    assertStubHit(checks, jev, {
      label: 'jev',
      method: 'POST', urlMatch: /\/v1\/systemone$/,
      bodyPred: (r) => r.stateLen > 0 && ['dispatch', 'agent', 'risky', 'long_running'].every((q) => r.questionIds.includes(q)),
    })
    // host side 1: the injected advice (with the stub pick) reached the step messages
    checks.add('dispatch advice with stub pick reached the model', turn.ok && /B2-DISPATCH-ADVICE-SEEN comp-b2-helper/.test(turn.answer),
      `answer head=${(turn.answer ?? '').slice(0, 160)}`)
    // host side 2: verdict log row written to logDir with action advise + delivered
    const verdictPath = join(logDir, 'verdicts.ndjson')
    let verdictRow = null
    try {
      verdictRaw = readFileSync(verdictPath, 'utf8')
      const rows = verdictRaw.split('\n').filter((l) => l.trim())
      verdictRow = JSON.parse(rows.at(-1))
    } catch { /* stays null */ }
    checks.add('verdict log row written (advise + delivered + route)', verdictRow !== null
      && verdictRow.action === 'advise' && verdictRow.route === 'comp-b2-helper' && verdictRow.delivered === true,
      verdictRow ? `action=${verdictRow.action} route=${verdictRow.route} reason=${String(verdictRow.reason ?? '').slice(0, 140)} delivered=${verdictRow.delivered}` : `no readable row at ${verdictPath}`)
    return checks
  } finally {
    delete process.env.JEV_ENDPOINT
    delete process.env.TYPESAFE_API_KEY
    await llm.close()
    await jev.close()
    writeJson(join(legDir, 'llm-requests.json'), JSON.stringify(llm.requests, null, 2))
    writeJson(join(legDir, 'jev-requests.json'), JSON.stringify(jev.requests, null, 2))
    try { writeFileSync(join(legDir, 'verdicts.ndjson'), verdictRaw) } catch { /* best effort */ }
  }
}

async function legNetRetry({ legHome, legDir }) {
  const checks = new Checks()
  // seam (companion-seams.md #12): programmable flaky stub LLM — first request
  // leaks finish_reason network_error, second succeeds; net-retry claims the
  // leaked failure (stock policy declines PI_AI_ERROR) and retries.
  const llm = new StubLLM({ flakyFailures: 1, okText: 'B2-NETRETRY-FINAL-OK — second attempt succeeded.' })
  const llmPort = await llm.start()
  try {
    const profileDir = join(legHome, 'profiles', DEFAULT_PROFILE)
    rewritePatch(profileDir, {
      llmPort,
      extraEntries: [
        [
          '- id: dsh-llm-net-retry',
          '  config:',
          '    mode: on',
          '    maxRetries: 2',
          '    backoff:',
          '      initialDelayMs: 10',
          '      maxDelayMs: 50',
          '      jitterRatio: 0',
        ].join('\n'),
      ],
    })
    writeFileSync(join(legHome, 'models-store.json'), JSON.stringify({
      'b2-stub-gw': {
        models: [{ id: 'demo-1', name: 'demo-1', api: 'openai-completions', provider: 'b2-stub-gw', baseUrl: `http://127.0.0.1:${llmPort}/v1`, input: ['text'] }],
        checkedAt: 0, lastModified: 0, etag: '"comp-l2-b2"',
      },
    }, null, 2) + '\n')
    process.env.DSH_FAKE_API_KEY = DUMMY_KEY
    process.env.DSH_OPENTUI_MODEL = 'b2-stub-gw/demo-1'

    let journalText = ''
    let replayRows = 0
    let replayRetryRows = []
    let replayStartedRows = 0
    const drove = await withBridgeClient({ home: legHome }, async ({ rpc }) => {
      const boot = await rpc('bridge.ping', {}, 10_000)
      checks.add('host booted and answered bridge.ping', boot?.ok === true, JSON.stringify(boot ?? 'no reply').slice(0, 120))
      const turn = await driveTurn({ rpc, prompt: 'B2_NETRETRY reply with one short line', waitMs: 120_000 })
      checks.add('turn driven on the real host', turn.ok, turn.ok ? `reason=${turn.reason} records=${turn.rawRecords} recordTypes=${turn.recordTypes.join(',').slice(0, 200)} answer head=${(turn.answer ?? '').slice(0, 120)}` : turn.why)
      // Observation face: bridge journal.replay — the host's own journal read
      // over the session persistence seam. `llm/retry` is a known non-surface
      // event type (dsh-session KNOWN_SESSION_EVENT_TYPES), so session.wait's
      // assistant-output window does not carry it and the durable .zstd file
      // lags the 200ms live-buffer drain; the replay projection reads the
      // session log directly and is the face the host documents for it.
      if (turn.ok) {
        const replayRaw = await rpc('journal.replay', { sessionId: turn.sessionId }, 15_000)
        const replay = unwrap(replayRaw?.result) ?? replayRaw?.result
        const rows = Array.isArray(replay?.rows) ? replay.rows : []
        replayRows = rows.length
        replayRetryRows = rows
          .filter((r) => r?.type === 'llm/retry')
          .map((r) => ({ seq: r.seq, policyKey: r.payload?.policyKey, retry: r.payload?.retry, delayMs: r.payload?.delayMs }))
        replayStartedRows = rows.filter((r) => r?.type === 'llm/retry-started').length
      }
      // graceful close so the host flushes the session journal before the kill
      await rpc('session.close', { request: { sessionId: turn.sessionId } }, 10_000)
      // durable-file face as cross-check: journal append drains on a 200ms
      // live buffer — poll the .zstd journals for the retry event
      let journal = scanJournalForRetryEvents(legHome)
      const deadline = Date.now() + 12_000
      while (journal.hits.length === 0 && Date.now() < deadline) {
        await SLEEP(500)
        journal = scanJournalForRetryEvents(legHome)
      }
      journalText = `scanned=${journal.scanned} files; hits=${JSON.stringify(journal.hits).slice(0, 600)}`
      return { turn }
    })
    const turn = drove?.turn ?? { ok: false, why: 'host lane crashed', answer: '', reason: '' }

    // stub side: the failing attempt + the retried attempt both hit the stub LLM
    const turnHits = llm.requests.filter((r) => !r.title)
    checks.add('flaky stub LLM saw the failed attempt AND the retry', turnHits.length >= 2, `turn chat requests=${turnHits.length}`)
    // host side 1: the retried turn really completed
    checks.add('retried turn completed with the success marker', turn.ok && (turn.answer ?? '').includes('B2-NETRETRY-FINAL-OK'), `answer head=${(turn.answer ?? '').slice(0, 160)}`)
    // host side 2: llm/retry session events with policyKey net-retry:v1 —
    // primary face journal.replay (bridge projection), cross-checked against
    // the durable journal files scanned after session.close
    const replayHits = replayRetryRows.filter((r) => String(r.policyKey ?? '').includes('net-retry:v1'))
    const journal = scanJournalForRetryEvents(legHome)
    const fileHits = journal.hits.filter((h) => h.line.includes('net-retry:v1'))
    checks.add('llm/retry event with policyKey net-retry:v1 observed (journal.replay / durable journal)', replayHits.length > 0 || fileHits.length > 0,
      replayHits.length > 0
        ? `replay rows=${replayRows} llm/retry=${JSON.stringify(replayRetryRows).slice(0, 260)} retry-started=${replayStartedRows}`
        : `replay rows=${replayRows} llm/retry=${replayRetryRows.length} retry-started=${replayStartedRows}; filescan ${journalText}`)
    return checks
  } finally {
    await llm.close()
    writeJson(join(legDir, 'llm-requests.json'), JSON.stringify(llm.requests, null, 2))
  }
}

const LEG_IMPL = {
  tavily: legTavily,
  anysearch: legAnysearch,
  'llm-proxy': legLlmProxy,
  'agent-dispatch': legAgentDispatch,
  'llm-net-retry': legNetRetry,
}

// ---------------------------------------------------------------------------
// batch runner
// ---------------------------------------------------------------------------
async function writeResult(partial) {
  mkdirSync(dirname(OUT_JSON), { recursive: true })
  writeFileSync(OUT_JSON, JSON.stringify(partial, null, 2) + '\n')
}

async function main() {
  const startedAt = new Date().toISOString()
  log(`batch b2 start ${startedAt} (filter: ${LEG_FILTER || 'none'})`)

  // exit-2 environment precheck: dsh CLI on PATH
  const dsh = spawnSync('dsh', ['--version'], { encoding: 'utf8', timeout: 15_000 })
  if (dsh.error || dsh.status !== 0) {
    log('environment missing: dsh CLI not usable on PATH — exit 2')
    const doc = { batch: 'b2', startedAt, exit: 2, why: 'dsh CLI not usable', legs: LEG_DEFS.map((d) => ({ plugin: d.plugin, grade: 'A-', drove: false, mode: '本地 stub server', passed: false, evidence: ['skipped: dsh CLI precheck failed'] })), pass: 0, fail: 0 }
    await writeResult(doc)
    process.exit(2)
  }

  // floor preflight for the five b2 companions (registry existence)
  const floorsAll = companionFloorTable()
  // catalog short for anysearch is "web-search", not "web-search-anysearch" —
  // match on the npm package name, not the policy short.
  const b2Floors = LEG_DEFS.map((d) => floorsAll.find((f) => f.pkg === d.pkg)).filter(Boolean)
  if (b2Floors.length !== LEG_DEFS.length) {
    log('environment missing: b2 companions absent from the companion catalog — exit 2')
    process.exit(2)
  }
  const { preflightFloors } = await import('./lib/comp-floor.mjs')
  const pre = await preflightFloors(b2Floors)
  if (pre.absent.length > 0) {
    log(`environment missing: floors absent from registry — exit 2 (${pre.absent.map((a) => a.pkg).join(', ')})`)
    const doc = { batch: 'b2', startedAt, exit: 2, why: 'floor preflight absent', absent: pre.absent, legs: LEG_DEFS.map((d) => ({ plugin: d.plugin, grade: 'A-', drove: false, mode: '本地 stub server', passed: false, evidence: ['skipped: floor preflight failed'] })), pass: 0, fail: 0 }
    await writeResult(doc)
    process.exit(2)
  }
  log(`floor preflight: ${pre.present.length}/${b2Floors.length} floors exist in the registry`)

  // comp-base: build once (reuse across runs), clone per leg
  const base = await ensureCompBase(floorsAll)
  if (!base.ok) {
    log(`comp-base build failed — exit 2: ${JSON.stringify(base.built?.failed ?? base.built ?? 'unknown').slice(0, 400)}`)
    const doc = { batch: 'b2', startedAt, exit: 2, why: 'comp-base build failed', detail: String(JSON.stringify(base.built?.failed ?? '')).slice(0, 2000), legs: LEG_DEFS.map((d) => ({ plugin: d.plugin, grade: 'A-', drove: false, mode: '本地 stub server', passed: false, evidence: ['skipped: comp-base build failed'] })), pass: 0, fail: 0 }
    await writeResult(doc)
    process.exit(2)
  }

  mkdirSync(LEGS_ROOT, { recursive: true })
  const legs = []
  let pass = 0
  let fail = 0
  const scratchRoot = mkdtempSync(join(tmpdir(), 'comp-l2-b2-'))

  for (const def of LEG_DEFS) {
    if (LEG_FILTER && LEG_FILTER !== def.id && LEG_FILTER !== def.plugin) {
      legs.push({ plugin: def.plugin, grade: 'A-', drove: false, mode: '本地 stub server', passed: false, evidence: [`skipped: filtered out by --leg ${LEG_FILTER}`] })
      continue
    }
    log(`=== leg ${def.plugin} ===`)
    const legDir = join(LEGS_ROOT, `${def.id}-${process.pid}`)
    const legHome = join(scratchRoot, `${def.id}-home`)
    mkdirSync(legHome, { recursive: true })
    mkdirSync(legDir, { recursive: true }) // evidence dir for the stub request logs
    try {
      cloneProfile(base.profileDir, join(legHome, 'profiles', DEFAULT_PROFILE), {
        pathRewrite: [{ from: BASE_HOME, to: legHome }],
        onLog: (m) => log(`  ${m}`),
      })
    } catch (error) {
      fail += 1
      legs.push({ plugin: def.plugin, grade: 'A-', drove: false, mode: '本地 stub server', passed: false, evidence: [`clone failed: ${String(error).slice(0, 300)}`] })
      await writeResult({ batch: 'b2', startedAt, exit: 1, legs, pass, fail })
      continue
    }
    let checks
    let legError = null
    try {
      checks = await LEG_IMPL[def.id]({ legHome, legDir })
    } catch (error) {
      legError = error
      checks = new Checks()
      checks.add('leg completed without throwing', false, String(error?.stack ?? error).slice(0, 400))
    }
    const passed = checks.allPassed
    if (passed) pass += 1; else fail += 1
    legs.push({
      plugin: def.plugin,
      grade: 'A-',
      drove: true,
      mode: '本地 stub server',
      passed,
      evidence: checks.evidence(),
      artifacts: legDir,
    })
    await writeResult({ batch: 'b2', startedAt, exit: fail > 0 ? 1 : 0, legs, pass, fail })
    log(`=== leg ${def.plugin} ${passed ? 'PASS' : 'FAIL'} ===`)
  }

  const exit = fail > 0 ? 1 : 0
  await writeResult({ batch: 'b2', startedAt, finishedAt: new Date().toISOString(), exit, legs, pass, fail })
  log(`batch b2 done: pass=${pass} fail=${fail} exit=${exit}`)
  log(`result JSON: ${OUT_JSON}`)
  if (!KEEP) {
    try { rmSync(scratchRoot, { recursive: true, force: true }) } catch { /* best effort */ }
  } else {
    log(`scratch kept: ${scratchRoot} (leg homes under ${LEGS_ROOT})`)
  }
  process.exit(exit)
}

main().catch((error) => {
  console.error('[comp-l2-b2] fatal:', error)
  process.exit(1)
})
