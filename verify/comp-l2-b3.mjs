#!/usr/bin/env node
// WP4-b3 (testpar-01 §3.2) — comp-L2 batch 3: host seam / coordination legs.
//
//   node verify/comp-l2-b3.mjs [--leg registry,ask-router,...]
//
// Eight legs (5 original + 3 SUPP-1 approval-policy sub-legs), all grade A
// (companion-seams.md 批 3; SUPP-1 / preregistered U1/U3):
//   registry        agentsDir seam + a REAL use_agent dispatch (mock LLM calls
//                   the tool, the child session answers, the parent transcript
//                   carries the child result, the child session lands on disk)
//   ask-router      a real ask_user_question round trip over the bridge ask
//                   face (ask.request → surface answers → ask.responded →
//                   tool result carries the answer)
//   approval-policy windowSeconds:0 + defaultOutcome:rejected injected via a
//                   same-id patch row → a real bash approval gate DENIED, the
//                   tool must NOT run
//   orchestrator    planner/executor both routed at the local mock LLM, the
//                   virtual `orchestrator` model selected on a real session →
//                   assert b3-planner then b3-executor requests + role
//                   projection + phase advance. The UpgradeService is never
//                   driven (no upgrade RPC/command) and proxy env pins any
//                   stray outbound to a dead local port (no real network).
//   mcp-adapter     local stdio MCP stub (minimal JSON-RPC over stdio) pointed
//                   at by an mcp client patch row → real discovery
//                   (mcp__local__echo in the request tools) + adapter
//                   meta-tools (mcp_list/mcp_call) + a REAL mcp_call dispatch
//                   the stub answers (receipt file proves the round trip).
//
// Contract (同 b1/b2 批):
//   floor preflight → pinned comp-base at /tmp/comp-l2-b3-base → per-leg
//   cpSync clone → boot the REAL host over the stdio bridge → drive → assert →
//   reap; legs are independent; `--leg` filters.
// Result JSON: .proof/testpar-01/comp-l2-b3-result.json
//   { batch:'b3', legs:[{plugin,leg,grade,drove,mode,passed,evidence}], pass, fail }
//   leg field = result name: registry / ask-router / deny / allow / window-reject /
//   window-unavailable / orchestrator / mcp-adapter.
// `--leg` accepts either that leg field name or its LEGS registry key:
//   registry / ask-router / approval-policy(deny) / approval-policy-allow(allow) /
//   approval-policy-window-reject(window-reject) /
//   approval-policy-window-unavailable(window-unavailable) / orchestrator / mcp-adapter.
// Exit: 0 all green / 1 any leg failed / 2 environment missing.
//
// 纪律：不改插件源码/provisioner/既有测试；不跑 git；scratch 在 /tmp；凭据零
// 落仓（fake key 是占位字面量）；A 级断言 = 真实协调效果，不是「没报错」。
import { createServer } from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildCompBaseProfile, companionFloorTable, preflightFloors } from './lib/comp-base.mjs'
import { cloneProfile } from './lib/comp-clone.mjs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PROOF = join(REPO, '.proof', 'testpar-01')
const RESULT = join(PROOF, 'comp-l2-b3-result.json')
const BASE_HOME = '/tmp/comp-l2-b3-base'
const BASE_MARKER = join(BASE_HOME, 'comp-l2-b3-base.json')
const LEG_PROFILE = 'opentui-monday'
const BOOT_MS = 30_000
const TURN_MS = 150_000
const SLEEP = (ms) => new Promise((r) => setTimeout(r, ms))
const FAKE_KEY = 'dsh-b3-fake-key' // placeholder literal, never a real secret
const PLANNER_MODEL = 'b3-planner'
const EXECUTOR_MODEL = 'b3-executor'
// SUPP-1 approval coverage. Pinned companion = 0.3.0 (comp-floor ^0.3.0);
// verified in lib/index.js: windowSeconds is WHOLE SECONDS (raceGate multiplies
// by 1000), 0 = instant deny without calling downstream, and defaultOutcome is
// {rejected|unavailable} ONLY — an "approved" default does not exist (fail-closed
// schema). A positive window delegates via next() and races the answerer.
const APPROVAL_WINDOW_S = 4
const APPROVAL_MARKER = 'b3-approval-run'

const log = (msg) => console.log(`[b3] ${msg}`)
const legs = []

// ------------------------------------------------------------- mock LLM
/**
 * In-process OpenAI-compatible fake model (same wire shape as
 * verify/e2e-flows/fake-model.mjs: POST /v1/chat/completions, SSE streaming).
 * Phase selection is keyed on the request BODY, never arrival order; every
 * request is recorded so legs can assert real routing effects.
 */
function startMockLLM(handle) {
  const requests = []
  const stream = (res, id, model, list) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
    let i = 0
    const tick = () => {
      if (res.writableEnded) return
      const p = list[i++]
      if (!p) { res.write('data: [DONE]\n\n'); res.end(); return }
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta: p.delta, finish_reason: p.finish ?? null }] })}\n\n`)
      setTimeout(tick, 8)
    }
    tick()
  }
  const textParts = (out) => [{ delta: { content: out } }, { delta: {}, finish: 'stop' }]
  const toolCallParts = (call) => {
    const args = JSON.stringify(call.args)
    const parts = [{ delta: { tool_calls: [{ index: 0, id: call.id ?? 'call_b3_1', type: 'function', function: { name: call.name, arguments: '' } }] } }]
    for (let i = 0; i < args.length; i += 24) parts.push({ delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(i, i + 24) } }] } })
    parts.push({ delta: {}, finish: 'tool_calls' })
    return parts
  }
  const server = createServer((req, res) => {
    if (!req.url?.startsWith('/v1/chat/completions') && !req.url?.startsWith('/chat/completions')) {
      res.writeHead(404).end()
      return
    }
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      let payload = {}
      try { payload = JSON.parse(body || '{}') } catch { /* keep {} */ }
      const messages = Array.isArray(payload.messages) ? payload.messages : []
      const textOf = (m) => (typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? ''))
      let lastUser = ''
      for (let i = messages.length - 1; i >= 0; i--) if (messages[i]?.role === 'user') { lastUser = textOf(messages[i]); break }
      const toolNames = (payload.tools ?? []).map((t) => t?.function?.name ?? t?.name ?? '').filter(Boolean)
      const toolResults = messages.filter((m) => m?.role === 'tool').map((m) => textOf(m)).join('\n')
      const model = payload.model ?? 'demo-1'
      requests.push({ t: Date.now(), model, toolNames, lastUser: lastUser.slice(0, 200), toolResults: toolResults.slice(0, 400), msgs: messages.length })
      const isTitle = /generate the session title/i.test(lastUser)
      const decision = isTitle
        ? { text: 'b3 session' }
        : handle({ payload, messages, lastUser, toolNames, toolResults, model })
      const id = 'chatcmpl-b3-' + Date.now().toString(36)
      if (decision.toolCall) return stream(res, id, model, toolCallParts(decision.toolCall))
      stream(res, id, model, textParts(decision.text ?? 'B3-ACK'))
    })
  })
  return new Promise((resolveStart) => {
    server.listen(0, '127.0.0.1', () => resolveStart({
      server, port: server.address().port, requests,
      close: () => new Promise((r) => server.close(r)),
    }))
  })
}

// ----------------------------------------------------------- bridge client
/**
 * One live host over the real stdio bridge (DSH_OPENTUI_BRIDGE_STDIO=1).
 * Collects BOTH replies ({id,...} frames) and event frames ({type,...}:
 * turn.start/end/turn.error, ask.request, ask.settled). Always reaps the
 * child (real-host mutual-exclusion lane, 025-w1a orphan precedent).
 */
async function withHost({ home, ws, env = {} }, fn) {
  const child = spawn('dsh', ['--profile', LEG_PROFILE], {
    cwd: ws,
    env: {
      ...process.env, ...env,
      DSH_HOME: home, HOME: home,
      DSH_OPENTUI_BRIDGE_STDIO: '1',
      DSH_FAKE_API_KEY: FAKE_KEY,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const replies = new Map()
  const events = []
  const watchers = []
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
      let frame
      try { frame = JSON.parse(line) } catch { continue }
      if ('id' in frame) replies.set(String(frame.id), frame)
      else if (frame && typeof frame.type === 'string') {
        events.push(frame)
        for (const w of [...watchers]) {
          if (w.pred(frame)) { const idx = watchers.indexOf(w); if (idx >= 0) watchers.splice(idx, 1); clearTimeout(w.timer); w.res(frame) }
        }
      }
    }
  })
  child.stderr.on('data', (c) => { stderrTail = (stderrTail + c.toString()).slice(-4000) })
  const waitReply = async (id, ms) => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if (replies.has(String(id))) return replies.get(String(id))
      await SLEEP(100)
    }
    return undefined
  }
  const request = async (method, params = {}, ms = 20_000) => {
    const id = nextId++
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
    const reply = await waitReply(id, ms)
    if (reply === undefined) throw new Error(`bridge request ${method} timed out after ${ms}ms (stderr tail: ${stderrTail.slice(-300)})`)
    if (reply.error) throw new Error(`bridge request ${method} failed: ${JSON.stringify(reply.error).slice(0, 400)}`)
    return unwrap(reply)
  }
  const eventsWait = (pred, ms) => {
    const found = events.find(pred)
    if (found !== undefined) return Promise.resolve(found)
    return new Promise((res) => {
      const w = {
        pred,
        res,
        timer: setTimeout(() => {
          const idx = watchers.indexOf(w)
          if (idx >= 0) watchers.splice(idx, 1)
          res(null)
        }, ms),
      }
      watchers.push(w)
    })
  }
  try {
    return await fn({ request, events, eventsWait, stderrTail: () => stderrTail })
  } finally {
    try { child.kill('SIGTERM') } catch { /* dead */ }
    await Promise.race([
      new Promise((r) => child.once('exit', r)),
      SLEEP(3000).then(() => { try { child.kill('SIGKILL') } catch { /* dead */ } }),
    ])
  }
}
function unwrap(raw) {
  let v = raw
  while (v !== null && typeof v === 'object' && (Object.prototype.hasOwnProperty.call(v, 'value') || Object.prototype.hasOwnProperty.call(v, 'result'))) {
    v = Object.prototype.hasOwnProperty.call(v, 'result') && Object.keys(v).length === 1 ? v.result : (Object.prototype.hasOwnProperty.call(v, 'value') ? v.value : v.result)
  }
  return v
}

// ------------------------------------------------------------ patch surgery
/** Split the patch file into top-level blocks (a block starts at /^- (id|insert):/). */
function patchBlocks(text) {
  const lines = text.split('\n')
  const blocks = []
  let cur = null
  for (const line of lines) {
    if (/^- (id|insert):/.test(line)) {
      if (cur) blocks.push(cur)
      cur = [line]
    } else if (cur) cur.push(line)
  }
  if (cur) blocks.push(cur)
  return blocks.map((b) => b.join('\n').replace(/\n+$/, '')).filter((b) => b.trim() !== '')
}
function blockId(block) {
  const m = /^- id: (.+)$/m.exec(block) ?? /^- insert:\n    - id: (.+)$/m.exec(block)
  return m?.[1]?.trim().replace(/^['"]|['"]$/g, '')
}
/** Rewrite named top-level blocks and append extra blocks (later layers win). */
function rewritePatch(profileDir, { replace = {}, append = [] }) {
  const path = join(profileDir, 'cordis.patch.yml')
  const kept = patchBlocks(readFileSync(path, 'utf8')).filter((b) => {
    const id = blockId(b)
    return id === undefined || !(id in replace)
  })
  const out = [...kept]
  for (const id of Object.keys(replace)) {
    const text = (replace[id] ?? '').trim()
    if (text !== '') out.push(text)
  }
  for (const text of append) out.push(text.trim())
  writeFileSync(path, out.join('\n') + '\n')
}
const FAKE_ROUTE_BLOCK = (port) => `# b3 fake route (comp-l2-b3) — provider fake-gw points at the leg's local mock LLM.
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      fake-gw:
        apiKeyEnv: DSH_FAKE_API_KEY
        displayName: B3 Fake Gateway
        api: openai-completions
        baseURL: http://127.0.0.1:${port}/v1
        models:
          - id: demo-1
            name: demo-1
            contextWindow: 65536
            maxTokens: 8192
            input:
              - text
          - id: ${PLANNER_MODEL}
            name: ${PLANNER_MODEL}
            contextWindow: 65536
            maxTokens: 8192
            input:
              - text
          - id: ${EXECUTOR_MODEL}
            name: ${EXECUTOR_MODEL}
            contextWindow: 65536
            maxTokens: 8192
            input:
              - text
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: fake-gw
    model: demo-1
`

// Open one session, return {sessionId}. Shared by every leg's drive.
async function openSession({ request }) {
  const opened = unwrap(await request('session.open', { mode: 'new' }, BOOT_MS))
  const sessionId = opened?.sessionId ?? opened?.session?.id ?? opened?.id
  if (!sessionId) throw new Error(`session.open returned no id: ${JSON.stringify(opened).slice(0, 300)}`)
  return sessionId
}

// ---------------------------------------------------- approval-policy extras
/**
 * SUPP-1: build an approval-policy leg that drives the SAME real host + mock
 * LLM rig, with a different (windowSeconds, defaultOutcome, in-window verdict).
 * `verdict` undefined = nobody answers, so the window expires into the injected
 * default; a verdict is delivered through the bridge ask face inside the window.
 */
function approvalLeg(leg, { windowSeconds, defaultOutcome, verdict }) {
  const windowMs = windowSeconds * 1000
  const answered = verdict !== undefined
  const expectOutcome = answered ? 'allowed-once' : defaultOutcome
  const patch = `- insert:
    - id: dsh-approval-policy
      name: '@aiwayds/dsh-approval-policy'
      config:
        sessions:
          - '*'
        origins:
          - all
        windowSeconds: ${windowSeconds}
        defaultOutcome: ${defaultOutcome}`
  return {
    plugin: 'dsh-approval-policy',
    leg,
    patch: { append: [patch] },
    mock({ toolNames, toolResults }) {
      if (toolResults.length > 0) return { text: answered ? 'B3-APPROVAL-ALLOW-DONE tool ran after approval.' : 'B3-APPROVAL-TURN-END' }
      const bash = toolNames.find((n) => /bash|shell|command|exec/i.test(n))
      if (bash) {
        // the lowercased form appears ONLY if bash actually ran; the uppercase
        // command text legitimately appears in the tool call / approval records
        return { toolCall: { name: bash, args: { description: 'b3 approval probe', command: "echo B3-APPROVAL-RUN | tr '[:upper:]' '[:lower:]'" } } }
      }
      return { text: 'B3-ACK' }
    },
    async drive({ home, ws, env }) {
      return withHost({ home, ws, env }, async ({ request, eventsWait }) => {
        await request('bridge.hello', { protocolVersion: 1 }, BOOT_MS)
        const sessionId = await openSession({ request })
        await request('session.send', { text: 'B3_APPROVAL run the prepared echo probe' }, 20_000)
        // the policy attaches to the SAME approval/request waterfall; the
        // bridge answerer projects it as an approval ask.request inside the
        // window. Answer it AS that bound surface when this leg is an allow leg.
        const askReq = await eventsWait((f) => f.type === 'ask.request' && f.payload?.kind === 'approval', 30_000)
        let response = null
        if (answered && askReq !== null) {
          try {
            response = unwrap(await request('ask.response', {
              eventId: askReq.payload.eventId,
              kind: 'approval',
              verdict,
              behavior: 'once',
            }, 20_000))
          } catch (e) { response = { error: String(e?.message ?? e).slice(0, 200) } }
        }
        const turnEnd = await eventsWait((f) => f.type === 'turn.end' || f.type === 'turn.error', TURN_MS)
        const journal = unwrap(await request('journal.replay', { sessionId }, 20_000))
        return {
          rows: Array.isArray(journal?.rows) ? journal.rows : [],
          turnEnd, askReq, response, windowMs, sessionId,
        }
      })
    },
    assert({ res, requests }) {
      const rowsJson = JSON.stringify(res.rows)
      const asked = res.rows.filter((r) => r?.type === 'approval/asked')
      const decided = res.rows.filter((r) => r?.type === 'approval/decided')
      const askedRow = asked[0]
      const decidedRow = decided[0]
      const delta = Number.isFinite(askedRow?.time) && Number.isFinite(decidedRow?.time)
        ? decidedRow.time - askedRow.time
        : -1
      const outcomeOk = asked.length > 0 && decided.length > 0
        && JSON.stringify(decided).includes(`"outcome":"${expectOutcome}"`)
      const bashOffered = requests.some((r) => r.toolNames.some((n) => /bash/i.test(n)))
      const checks = [
        [`approval/asked + approval/decided with real outcome ${expectOutcome} in the journal`, outcomeOk],
        ['approval card surfaced on the bridge ask face (ask.request kind=approval)', res.askReq !== null],
        ['mock saw the bash tool offered', bashOffered],
        ['turn completed after the approval path', res.turnEnd !== null],
        ['journal carries a timed approval pair (approval/asked and approval/decided have time)', delta >= 0],
      ]
      if (answered) {
        checks.push(
          ['ask.response allowed-once accepted by the bridge (outcome approved)', res.response !== null && res.response?.outcome === 'approved'],
          ['bash really ran - lowercased output marker in the transcript/journal (only a real run produces it)', rowsJson.includes(APPROVAL_MARKER)],
          // mock-side proof of real execution: the follow-up request the stub
          // LLM received carries the tool result with the lowercased marker.
          ['mock LLM received the tool result with the lowercased execution marker', requests.some((r) => r.toolResults.includes(APPROVAL_MARKER))],
        )
        // No harness-timing assertion here: this greatly reduces the chance that
        // harness latency becomes a product FAIL, but does not eliminate it — an
        // answer landing outside the 30s window still goes red. Judge only the
        // STRUCTURAL result (approval/decided=allowed-once + real execution
        // marker on both sides).
      } else {
        checks.push(
          ['nobody answered - no ask.response settlement recorded on the ask face', !res.rows.some((r) => { const t = String(r?.type ?? ''); return t.endsWith('ask/responded') || t.endsWith('ask.responded') })],
          [`settle happened near window expiry (decided-asked=${delta}ms >= ${windowMs / 2}ms, half-window floor)`, delta >= windowMs / 2],
          [`settle happened at the window, not much later (decided-asked=${delta}ms < ${windowMs + 15000}ms)`, delta >= 0 && delta < windowMs + 15000],
          ['bash tool did NOT run (lowercased output marker absent - only an actual run produces it)', !rowsJson.includes(APPROVAL_MARKER)],
        )
      }
      return checks
    },
  }
}

// ---------------------------------------------------------------- legs
const LEGS = {
  // ---- 1. registry (dsh-subagent-registry) --------------------------------
  registry: {
    plugin: 'dsh-subagent-registry',
    async setup({ home }) {
      // agentsDir seam: the default resolves under $DSH_HOME — the leg home's
      // own agents dir is the injected local agents directory.
      const agentsDir = join(home, 'agents')
      mkdirSync(agentsDir, { recursive: true })
      writeFileSync(join(agentsDir, 'b3helper.md'), [
        '---',
        'name: b3helper',
        'description: B3 registry leg helper agent',
        '---',
        '',
        'You are b3helper, a B3 leg child agent. Answer in one short line.',
        '',
      ].join('\n'))
    },
    mock({ payload, messages, toolNames, toolResults }) {
      if (toolResults.includes('B3-CHILD-RESULT-E2E-OK')) return { text: 'B3-REGISTRY-DONE the child result came back.' }
      if (toolResults.length > 0) return { text: 'B3-REGISTRY-END (tool feedback without the child result)' } // fail loud, never loop
      // the child turn: its prompt is A user message (later system-reminder
      // injections must not hide it — scan all user messages)
      const childTurn = (Array.isArray(messages) ? messages : [])
        .some((m) => m?.role === 'user' && (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).includes('B3-REGISTRY-CHILD-TASK'))
      if (childTurn) return { text: 'B3-CHILD-RESULT-E2E-OK' }
      if (toolNames.includes('use_agent')) {
        // calibrate from the HOST's schema: rc hosts declare {agent, prompt}
        const t = (payload.tools ?? []).find((x) => (x?.function?.name ?? x?.name) === 'use_agent')
        const props = t?.function?.parameters?.properties ?? t?.parameters?.properties ?? {}
        const args = 'agent' in props
          ? { agent: 'b3helper', prompt: 'B3-REGISTRY-CHILD-TASK report one line' }
          : { name: 'b3helper', task: 'B3-REGISTRY-CHILD-TASK report one line' }
        return { toolCall: { name: 'use_agent', args } }
      }
      return { text: 'B3-ACK' }
    },
    async drive({ home, ws, env }) {
      return withHost({ home, ws, env }, async ({ request, eventsWait }) => {
        await request('bridge.hello', { protocolVersion: 1 }, BOOT_MS)
        const sessionId = await openSession({ request })
        await request('session.send', { text: 'B3_REGISTRY_PARENT dispatch the b3helper agent on the prepared task' }, 20_000)
        const turnEnd = await eventsWait((f) => f.type === 'turn.end' || f.type === 'turn.error', TURN_MS)
        const journal = unwrap(await request('journal.replay', { sessionId }, 20_000))
        return { rows: Array.isArray(journal?.rows) ? journal.rows : [], turnEnd, sessionId }
      })
    },
    assert({ res, requests, home }) {
      const rowsJson = JSON.stringify(res.rows)
      let sessionFiles = 0
      try { sessionFiles = countFiles(join(home, 'sessions'), (n) => n.startsWith('session.')) } catch { /* absent */ }
      return [
        ['tool really returned the child agent result (B3-CHILD-RESULT-E2E-OK in transcript)', rowsJson.includes('B3-CHILD-RESULT-E2E-OK')],
        ['parent final reply present after the dispatch (B3-REGISTRY-DONE)', rowsJson.includes('B3-REGISTRY-DONE')],
        ['mock saw a real use_agent tool call', requests.some((r) => r.toolNames.includes('use_agent'))],
        ['real child routing observable (childSessionId in journal or 2+ session artifacts)',
          rowsJson.includes('childSessionId') || sessionFiles >= 2],
      ]
    },
  },

  // ---- 2. ask-router (dsh-ask-router) -------------------------------------
  'ask-router': {
    plugin: 'dsh-ask-router',
    async setup() { /* pure in-process registry plugin: no config seam */ },
    mock({ toolNames, toolResults }) {
      if (toolResults.includes('B3-ASK-OPTION')) return { text: 'B3-ASK-DONE the answer came back through the ask surface.' }
      if (toolResults.length > 0) return { text: 'B3-ASK-END (tool feedback without the answer pick)' } // fail loud, never loop
      if (toolNames.includes('ask_user_question')) {
        return { toolCall: { name: 'ask_user_question', args: { questions: [{ id: 'b3-route', question: 'B3-ASK-PROMPT which route?', header: 'B3', options: [{ label: 'B3-ASK-OPTION' }, { label: 'B3-ASK-OTHER' }] }] } } }
      }
      return { text: 'B3-ACK' }
    },
    async drive({ home, ws, env }) {
      return withHost({ home, ws, env }, async ({ request, eventsWait }) => {
        await request('bridge.hello', { protocolVersion: 1 }, BOOT_MS)
        const sessionId = await openSession({ request })
        await request('session.send', { text: 'B3_ASKER ask me the prepared question' }, 20_000)
        // the user-questions waterfall surfaces the question on the bridge ask
        // face; this driver answers AS that bound surface (the askSurfaces
        // registry delivered it — recovery of the answer is the router's job)
        const askReq = await eventsWait((f) => f.type === 'ask.request' && f.payload?.kind === 'questions', 60_000)
        if (askReq !== null) {
          const q = askReq.payload?.questions?.[0]
          await request('ask.response', {
            eventId: askReq.payload.eventId,
            kind: 'questions',
            answers: [{ id: q?.id ?? 'b3-route', selected: ['B3-ASK-OPTION'] }],
          }, 20_000)
        }
        const turnEnd = await eventsWait((f) => f.type === 'turn.end' || f.type === 'turn.error', TURN_MS)
        const journal = unwrap(await request('journal.replay', { sessionId }, 20_000))
        return { rows: Array.isArray(journal?.rows) ? journal.rows : [], turnEnd, askReq, sessionId }
      })
    },
    assert({ res, requests }) {
      const rowsJson = JSON.stringify(res.rows)
      return [
        ['question really surfaced on the bridge ask face (ask.request event)', res.askReq !== null],
        ['answer really routed back (pick reaches the tool result)', rowsJson.includes('B3-ASK-OPTION')],
        ['ask.responded journal record present', res.rows.some((r) => { const t = String(r?.type ?? ''); return t.endsWith('ask/responded') || t.endsWith('ask.responded') })],
        ['turn completed after the answer (B3-ASK-DONE)', rowsJson.includes('B3-ASK-DONE')],
        ['mock saw a real ask_user_question call', requests.some((r) => r.toolNames.includes('ask_user_question'))],
      ]
    },
  },

  // ---- 3. approval-policy (dsh-approval-policy) ---------------------------
  'approval-policy': {
    plugin: 'dsh-approval-policy',
    leg: 'deny',
    patch: {
      append: [`- insert:
    - id: dsh-approval-policy
      name: '@aiwayds/dsh-approval-policy'
      config:
        sessions:
          - '*'
        origins:
          - all
        windowSeconds: 0
        defaultOutcome: rejected`],
    },
    mock({ toolNames, toolResults }) {
      if (toolResults.length > 0) return { text: 'B3-APPROVAL-TURN-END' }
      const bash = toolNames.find((n) => /bash|shell|command|exec/i.test(n))
      if (bash) {
        // the executed OUTPUT (lowercased via tr) must differ from the command
        // text itself: the uppercase form legitimately appears in the tool
        // call arguments / approval records, the lowercase form ONLY appears
        // if bash actually ran
        return { toolCall: { name: bash, args: { description: 'b3 approval probe', command: "echo B3-APPROVAL-RUN | tr '[:upper:]' '[:lower:]'" } } }
      }
      return { text: 'B3-ACK' }
    },
    async drive({ home, ws, env }) {
      return withHost({ home, ws, env }, async ({ request, eventsWait }) => {
        await request('bridge.hello', { protocolVersion: 1 }, BOOT_MS)
        const sessionId = await openSession({ request })
        await request('session.send', { text: 'B3_APPROVAL run the prepared echo probe' }, 20_000)
        const turnEnd = await eventsWait((f) => f.type === 'turn.end' || f.type === 'turn.error', TURN_MS)
        const journal = unwrap(await request('journal.replay', { sessionId }, 20_000))
        return { rows: Array.isArray(journal?.rows) ? journal.rows : [], turnEnd, sessionId }
      })
    },
    assert({ res, requests }) {
      const rowsJson = JSON.stringify(res.rows)
      const denialRecord = res.rows.some((r) => /approv|reject|denied|拒绝/i.test(JSON.stringify(r)))
      return [
        ['gate left a denial record in the journal', denialRecord],
        ['bash tool did NOT run (lowercased output marker absent — only an actual run produces it)', !rowsJson.includes('b3-approval-run')],
        ['turn still ended (denied path continues the turn)', res.turnEnd !== null],
        ['mock saw the bash tool offered', requests.some((r) => r.toolNames.some((n) => /bash/i.test(n)))],
      ]
    },
  },

  // ---- 3b. approval-policy SUPP-1 extra legs ------------------------------
  // allow: long positive window + a real allow/once answer on the bridge ask
  //        face -> bash really executes -> lowercased marker in the transcript
  'approval-policy-allow': approvalLeg('allow', { windowSeconds: 30, defaultOutcome: 'rejected', verdict: 'allowed-once' }),
  // window-reject: SHORT window + nobody answers -> rejected default at expiry
  'approval-policy-window-reject': approvalLeg('window-reject', { windowSeconds: APPROVAL_WINDOW_S, defaultOutcome: 'rejected' }),
  // window-unavailable: the second (and last) supported default, fail-closed
  'approval-policy-window-unavailable': approvalLeg('window-unavailable', { windowSeconds: APPROVAL_WINDOW_S, defaultOutcome: 'unavailable' }),

  // ---- 4. orchestrator (dsh-orchestrator) ---------------------------------
  orchestrator: {
    plugin: 'dsh-orchestrator',
    patch: {
      append: [`- insert:
    - id: dsh-orchestrator
      name: '@aiwayds/dsh-orchestrator'
      config:
        enabled: true
        planner:
          provider: fake-gw
          model: ${PLANNER_MODEL}
          effort: ''
        executor:
          provider: fake-gw
          model: ${EXECUTOR_MODEL}
          effort: ''`],
    },
    // UpgradeService isolation: never driven (no upgrade RPC/command) AND any
    // accidental outbound fetch is pinned to a dead local port — the leg
    // cannot reach registry.npmjs.org; a fail-open upgrade path is exactly
    // what the passing loop assertions below prove.
    env: { HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost' },
    mock({ model, toolNames, toolResults }) {
      if (model === PLANNER_MODEL) {
        if (toolResults.length > 0) return { text: 'B3-PLAN-WRAP (planner saw tool feedback)' }
        // the loop only enters the executor phase on an explicit
        // orchestrator_handoff(plan) — a text-only planner reply counts as a
        // DIRECT answer (observed: role done, reason 'done', direct:true)
        const handoff = toolNames.find((n) => n === 'orchestrator_handoff')
        if (handoff) return { toolCall: { name: handoff, args: { plan: '# B3 plan\n\n1. Deliver the executor marker text.' } } }
        return { text: 'B3-PLAN-END (no orchestrator_handoff tool offered)' } // fail loud, never loop
      }
      if (model === EXECUTOR_MODEL) return { text: 'B3-EXEC-DONE executed the plan.' }
      if (toolResults.length > 0) return { text: 'B3-ACK-TOOLS' }
      return { text: 'B3-ACK' }
    },
    async drive({ home, ws, env }) {
      return withHost({ home, ws, env }, async ({ request, events, eventsWait }) => {
        await request('bridge.hello', { protocolVersion: 1 }, BOOT_MS)
        const catalog = unwrap(await request('modelCatalog', {}, BOOT_MS))
        const groups = Array.isArray(catalog?.groups) ? catalog.groups : []
        const vgroup = groups.find((g) => g?.id === 'dsh-orchestrator' || (Array.isArray(g?.models) && g.models.some((m) => m?.id === 'orchestrator')))
        const sessionId = await openSession({ request })
        let selected = null
        if (vgroup !== undefined) {
          try {
            selected = unwrap(await request('selectModel', { provider: 'dsh-orchestrator', model: 'orchestrator', sessionId }, 20_000))
          } catch (e) { selected = { error: String(e.message).slice(0, 200) } }
        }
        // the loop may open plugin asks mid-turn (observed: the first-handoff
        // decision-style question) — answer every questions ask with its first
        // option so the loop keeps moving; approvals stay untouched
        const answeredAsks = new Set()
        const asksAnswered = []
        const deadline = Date.now() + TURN_MS
        let pumpStop = false
        const pump = (async () => {
          while (!pumpStop && Date.now() < deadline) {
            const req = events.find((f) => f.type === 'ask.request' && f.payload?.kind === 'questions' && !answeredAsks.has(f.payload.eventId))
            if (req === undefined) { await SLEEP(120); continue }
            answeredAsks.add(req.payload.eventId)
            const q = req.payload.questions?.[0]
            asksAnswered.push({ eventId: req.payload.eventId, questionId: q?.id, picked: q?.options?.[0]?.label })
            try {
              await request('ask.response', {
                eventId: req.payload.eventId,
                kind: 'questions',
                answers: [{ id: q?.id, selected: [q?.options?.[0]?.label ?? 'B3-OK'] }],
              }, 20_000)
            } catch { /* late answer: host already settled it */ }
          }
        })()
        try {
          await request('session.send', { text: 'B3_ORCH plan then execute this task' }, 20_000)
          const turnEnd = await eventsWait((f) => f.type === 'turn.end' || f.type === 'turn.error', TURN_MS)
          const journal = unwrap(await request('journal.replay', { sessionId }, 20_000))
          return { rows: Array.isArray(journal?.rows) ? journal.rows : [], turnEnd, vgroupFound: vgroup !== undefined, selected, asksAnswered, sessionId }
        } finally {
          pumpStop = true // pump exits within its 120ms poll
        }
      })
    },
    assert({ res, requests }) {
      const rowsJson = JSON.stringify(res.rows)
      const modelSeq = requests.map((r) => r.model)
      const plannerIdx = modelSeq.indexOf(PLANNER_MODEL)
      const executorIdx = modelSeq.indexOf(EXECUTOR_MODEL)
      return [
        ['virtual orchestrator model registered in the catalog', res.vgroupFound === true],
        ['mock saw the planner route (b3-planner request)', plannerIdx >= 0],
        ['mock saw the executor route (b3-executor request)', executorIdx >= 0],
        ['phase advanced planner -> executor in order', plannerIdx >= 0 && executorIdx > plannerIdx],
        ['orchestrator role projection in the journal', rowsJson.includes('orchestrator/role') || /orchestrator[./]role/.test(rowsJson)],
        ['final executor reply reached the transcript (B3-EXEC-DONE)', rowsJson.includes('B3-EXEC-DONE')],
      ]
    },
  },

  // ---- 5. mcp-adapter (dsh-mcp-adapter) -----------------------------------
  'mcp-adapter': {
    plugin: 'dsh-mcp-adapter',
    async setup({ legDir }) {
      // local stdio MCP stub: minimal JSON-RPC 2.0 over stdio (initialize /
      // tools/list / tools/call) — every served method gets a receipt line.
      const stubPath = join(legDir, 'mcp-stub.mjs')
      const receipt = join(legDir, 'mcp-stub-receipts.jsonl')
      writeFileSync(stubPath, `#!/usr/bin/env node
// B3 minimal stdio MCP server (JSON-RPC 2.0, newline-delimited frames).
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const RECEIPT = ${JSON.stringify(receipt)}
const say = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
const note = (method) => { try { appendFileSync(RECEIPT, JSON.stringify({ t: Date.now(), method }) + '\\n') } catch {} }
const TOOLS = [{
  name: 'echo',
  description: 'B3 stub echo tool',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
}]
createInterface({ input: process.stdin }).on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.id === undefined) { note('notify:' + String(msg.method)); return }
  note(String(msg.method))
  if (msg.method === 'initialize') {
    say({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'b3-stub', version: '0.0.1' } } })
  } else if (msg.method === 'tools/list') {
    say({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } })
  } else if (msg.method === 'tools/call') {
    const text = msg.params?.arguments?.text ?? ''
    say({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'B3-MCP-ECHO-REPLY:' + text }] } })
  } else if (msg.method === 'ping') {
    say({ jsonrpc: '2.0', id: msg.id, result: {} })
  } else {
    say({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found: ' + String(msg.method) } })
  }
})
`)
      return { stubPath, receipt }
    },
    // replace the provisioner's OUTBOUND context7 client row with the local
    // stdio stub (the leg must not touch the network) + inject adapter config.
    patchFor({ stubPath, legDir }) {
      return {
        replace: {
          'mcp-context7': `- insert:
    - id: mcp-context7
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: local
        transport: stdio
        command: node
        args:
          - ${stubPath}
        startupTimeoutMs: 20000`,
        },
        append: [`- insert:
    - id: dsh-mcp-adapter
      name: '@aiwayds/dsh-mcp-adapter'
      config:
        keep:
          - mcp__local__echo
        servers:
          - local
        storageDir: ${legDir}`],
      }
    },
    mock({ toolNames, toolResults }) {
      if (toolResults.includes('B3-MCP-ECHO-REPLY')) return { text: 'B3-MCP-DONE the stub echo came back.' }
      if (toolResults.length > 0) return { text: 'B3-MCP-END (tool feedback without the stub echo)' } // fail loud, never loop
      if (toolNames.includes('mcp_call')) return { toolCall: { name: 'mcp_call', args: { tool: 'mcp__local__echo', arguments: { text: 'B3-MCP-PAYLOAD' } } } }
      return { text: 'B3-ACK' }
    },
    async drive({ home, ws, env }) {
      return withHost({ home, ws, env }, async ({ request, eventsWait }) => {
        await request('bridge.hello', { protocolVersion: 1 }, BOOT_MS)
        const sessionId = await openSession({ request })
        await request('session.send', { text: 'B3_MCP call the prepared echo tool through the adapter' }, 20_000)
        const turnEnd = await eventsWait((f) => f.type === 'turn.end' || f.type === 'turn.error', TURN_MS)
        const journal = unwrap(await request('journal.replay', { sessionId }, 20_000))
        return { rows: Array.isArray(journal?.rows) ? journal.rows : [], turnEnd, sessionId }
      })
    },
    assert({ res, requests, legExtra }) {
      const rowsJson = JSON.stringify(res.rows)
      const first = requests[0]?.toolNames ?? []
      let receipts = ''
      try { receipts = readFileSync(legExtra.receipt, 'utf8') } catch { /* absent */ }
      return [
        ['stub tool really discovered (mcp__local__echo offered to the model)', first.includes('mcp__local__echo')],
        ['adapter meta-tools registered (mcp_list + mcp_call)', first.includes('mcp_list') && first.includes('mcp_call')],
        ['stub served tools/list (discovery hit the real server)', receipts.includes('"method":"tools/list"')],
        ['stub received the REAL tools/call', receipts.includes('"method":"tools/call"')],
        ['stub echo result round-tripped into the transcript', rowsJson.includes('B3-MCP-ECHO-REPLY:B3-MCP-PAYLOAD')],
        ['final reply after the dispatch (B3-MCP-DONE)', rowsJson.includes('B3-MCP-DONE')],
      ]
    },
  },
}

// ---------------------------------------------------------------- helpers
function countFiles(dir, pred) {
  let n = 0
  const stack = [dir]
  while (stack.length > 0) {
    const d = stack.pop()
    let entries
    try { entries = readdirSync(d, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      const p = join(d, e.name)
      if (e.isDirectory()) stack.push(p)
      else if (pred(e.name)) n++
    }
  }
  return n
}

async function ensureBase() {
  if (existsSync(BASE_MARKER)) {
    try {
      const marker = JSON.parse(readFileSync(BASE_MARKER, 'utf8'))
      if (marker.ok && existsSync(marker.profileDir)) {
        log(`base reuse: ${marker.profileDir} (${marker.installed} companions pinned)`)
        return marker
      }
    } catch { /* stale marker: rebuild */ }
  }
  // floor 预检 (design §2.1 P2-2): any absent floor -> exit 2 with the list
  const floors = companionFloorTable()
  const pre = await preflightFloors(floors)
  if (pre.absent.length > 0) {
    return { envMissing: true, stage: 'preflight', absent: pre.absent.map((a) => `${a.pkg}@${a.floor}: ${a.reason}`) }
  }
  rmSync(BASE_HOME, { recursive: true, force: true })
  mkdirSync(BASE_HOME, { recursive: true })
  const built = await buildCompBaseProfile({ home: BASE_HOME, repo: REPO })
  if (!built.ok) {
    return { envMissing: true, stage: built.stage ?? 'install', detail: JSON.stringify(built.failed ?? built).slice(0, 1500) }
  }
  const marker = { ok: true, home: built.home, profileDir: built.profileDir, installed: built.installed.length, at: new Date().toISOString() }
  writeFileSync(BASE_MARKER, JSON.stringify(marker, null, 2) + '\n')
  return marker
}

async function runLeg(name, base) {
  const leg = LEGS[name]
  const t0 = Date.now()
  const legDir = `/tmp/comp-l2-b3-leg-${name}`
  const home = join(legDir, 'home')
  const ws = join(legDir, 'ws')
  rmSync(legDir, { recursive: true, force: true })
  mkdirSync(home, { recursive: true })
  mkdirSync(ws, { recursive: true })
  const entry = { plugin: leg.plugin, leg: leg.leg ?? name, grade: 'A', drove: true, mode: 'real-host stdio bridge + local mock LLM', passed: false, evidence: [], durationMs: 0 }
  let mock = null
  try {
    // per-leg clone of the pinned base profile (clone fidelity verified inside)
    const dstProfile = join(home, 'profiles', LEG_PROFILE)
    cloneProfile(base.profileDir, dstProfile, {
      pathRewrite: [{ from: BASE_HOME, to: home }],
      onLog: (m) => log(`  ${name}: ${m}`),
    })
    const legExtra = (leg.setup ? await leg.setup({ home, legDir, ws }) : null) ?? {}

    // mock LLM first — its port feeds the route patch
    mock = await startMockLLM(leg.mock)
    const port = mock.port

    rewritePatch(dstProfile, leg.patchFor ? leg.patchFor({ stubPath: legExtra.stubPath, legDir, home, ws, port }) : (leg.patch ?? {}))
    rewritePatch(dstProfile, { replace: { 'llm-pi-ai': FAKE_ROUTE_BLOCK(port), 'agent-default-model': '' } })

    // model catalog + workspace overlay pin (setup-home.mjs pattern)
    const mkModel = (id, name) => ({ id, name, api: 'openai-completions', provider: 'fake-gw', baseUrl: `http://127.0.0.1:${port}/v1`, reasoning: false, input: ['text'] })
    writeFileSync(join(home, 'models-store.json'), JSON.stringify({
      'fake-gw': {
        models: [mkModel('demo-1', 'B3 Demo 1'), mkModel(PLANNER_MODEL, 'B3 Planner'), mkModel(EXECUTOR_MODEL, 'B3 Executor')],
        checkedAt: 0, lastModified: 0, etag: '"b3-fake"',
      },
    }, null, 2) + '\n')
    mkdirSync(join(ws, '.dsh'), { recursive: true })
    writeFileSync(join(ws, '.dsh', 'config.yml'), 'model:\n  provider: fake-gw\n  model: demo-1\n')

    // approval gate (template patch `tools: bash ask`) is ON for all four
    // approval-policy legs (deny / allow / window-reject / window-unavailable);
    // every other leg boots with it off.
    const env = { ...(leg.env ?? {}) }
    if (leg.plugin !== 'dsh-approval-policy') env.DSH_OPENTUI_APPROVAL_GATE = 'off'
    const res = await leg.drive({ home, ws, env, legExtra, port })
    const checks = leg.assert({ res, requests: mock.requests, legExtra, home, ws })
    entry.evidence = checks.map(([label, ok]) => `${ok ? 'PASS' : 'FAIL'}: ${label}`)
    entry.passed = checks.every(([, ok]) => ok === true)
    if (!entry.passed) entry.error = `failed: ${checks.filter(([, ok]) => !ok).map(([l]) => l).join('; ')}`
    // debug: last mock rounds + row kinds, for the failure report
    entry.debug = {
      mockRounds: mock.requests.slice(-6).map((r) => ({ model: r.model, tools: r.toolNames.length, lastUser: r.lastUser.slice(0, 80), toolResults: r.toolResults.slice(0, 120) })),
      rowKinds: [...new Set(res.rows?.map((r) => r?.type).filter(Boolean))],
    }
  } catch (error) {
    entry.passed = false
    entry.error = String(error?.message ?? error).slice(0, 800)
  } finally {
    if (mock) { try { await mock.close() } catch { /* best effort */ } }
    entry.durationMs = Date.now() - t0
  }
  return entry
}

// ---------------------------------------------------------------- main
async function main() {
  const t0 = Date.now()
  const argIdx = process.argv.indexOf('--leg')
  const only = argIdx >= 0 ? String(process.argv[argIdx + 1] ?? '').split(',').filter(Boolean) : null
  // `--leg` accepts either a LEGS registry key or the `leg` field name the
  // result JSON exposes (deny / allow / window-reject / window-unavailable).
  const keys = Object.keys(LEGS)
  const keyByLegName = new Map(keys.map((k) => [LEGS[k].leg ?? k, k]))
  const names = only === null
    ? keys
    : [...new Set(only.map((n) => (keys.includes(n) ? n : keyByLegName.get(n))).filter(Boolean))]
  if (names.length === 0) { console.error('no legs selected'); process.exit(2) }

  // comp requireEnv preflight: the real dsh CLI must be runnable
  const dsh = spawnSync('dsh', ['--version'], { encoding: 'utf8', timeout: 15_000 })
  if (dsh.error) {
    console.error(`[b3] environment missing: dsh CLI not runnable (${dsh.error.message})`)
    process.exit(2)
  }

  const base = await ensureBase()
  if (base.envMissing) {
    console.error(`[b3] environment missing (stage=${base.stage ?? 'preflight'})`)
    if (base.absent) console.error(base.absent.map((a) => `  absent: ${a}`).join('\n'))
    if (base.detail) console.error(`  detail: ${base.detail}`)
    process.exit(2)
  }

  for (const name of names) {
    log(`leg ${name} ...`)
    const entry = await runLeg(name, base)
    legs.push(entry)
    log(`leg ${name}: ${entry.passed ? 'PASS' : 'FAIL'} (${Math.round(entry.durationMs / 1000)}s)${entry.error ? ` — ${entry.error}` : ''}`)
  }

  const pass = legs.filter((l) => l.passed).length
  const fail = legs.length - pass
  const doc = {
    batch: 'b3',
    startedAt: new Date(t0).toISOString(),
    base: { home: base.home, profileDir: base.profileDir, pinned: base.installed },
    legs,
    pass,
    fail,
  }
  mkdirSync(PROOF, { recursive: true })
  writeFileSync(RESULT, JSON.stringify(doc, null, 2) + '\n')
  log(`result: ${pass}/${legs.length} pass -> ${RESULT}`)
  process.exit(fail > 0 ? 1 : 0)
}

main().catch((error) => {
  console.error(`[b3] fatal: ${error?.stack ?? error}`)
  process.exit(1)
})
