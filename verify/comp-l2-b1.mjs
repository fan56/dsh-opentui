#!/usr/bin/env node
// WP4-b1 (testpar-01 §3.2) — comp-L2 batch 1: L2 command/storage legs.
//
//   node verify/comp-l2-b1.mjs [--leg <short>]      (short: llm-stats|dcp|cron|workflow|topics-memory)
//
// Five A-grade end-to-end legs against the REAL host with the pinned comp-base
// profile (WP3a base, all-offline):
//
//   llm-stats      mock LLM turn billing exact usage 743/31 -> the durable
//                  ledger record reconciles -> /llm-stats day + bare help face
//   dcp            5 filler turns -> /dcp -> "Compacted N history items" ->
//                  /dcp status stats agree (compactions >= 1)
//   cron           mock LLM calls cron_create (one-shot, every_seconds=60) ->
//                  next_fire echoed -> the real tick fires [CRON FIRE] into
//                  the bound session -> mock calls cron_report -> archived ->
//                  /cron history + /cron list + on-disk _history.json
//   workflow       local .workflow.yaml next to the host cwd -> /workflow run
//                  --wait -> two-phase step progression -> run.json completed
//                  on disk + both child steps served by the mock
//   topics-memory  repo='' local-only mode -> topic_save -> topic markdown on
//                  disk -> topic_search real hit -> same-turn autoInject
//                  pointer observed on the LLM wire
//
// Contract (runner wiring relies on it):
//   1. floor preflight (comp-floor) -> comp-base build to the batch-owned
//      /tmp/comp-l2-b1-base (reused when present) -> per-leg cloneProfile into
//      its own scratch -> real host boot handshake -> drive -> assert ->
//      ALWAYS reap the host process.
//   2. legs are mutually independent, each rerunnable alone via --leg.
//   3. result JSON at .proof/testpar-01/comp-l2-b1-result.json:
//      { batch:'b1', legs:[{plugin,grade,drove,mode,passed,evidence}], pass, fail }
//      exit 0 = all pass / 1 = any leg failed / 2 = environment missing
//      (no dsh CLI, floor preflight absent, base build failed).
//   4. Assertions are A-grade: real responses / real effects on contract faces
//      (cap-generic commands face, bridge events, host-visible on-disk state,
//      LLM wire). No plugin-internal response shapes are hardcoded, and no
//      known-drifted companion's warning keys are baked into any assertion.
//
// Discipline: no product source / provisioner / existing test is modified; no
// git commands; scratch only under /tmp; zero credentials (offline mock key).

import { spawn, spawnSync } from 'node:child_process'
import http from 'node:http'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_PROFILE } from '../packages/shell/scripts/lib/profile-name.mjs'
import { buildCompBaseProfile, compBaseProfileDir, companionFloorTable, offFloorCompanions } from './lib/comp-base.mjs'
import { cloneProfile } from './lib/comp-clone.mjs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BASE_HOME = '/tmp/comp-l2-b1-base'
const SCRATCH_ROOT = '/tmp/comp-l2-b1-scratch'
const RESULT_PATH = join(REPO, '.proof', 'testpar-01', 'comp-l2-b1-result.json')
const EVIDENCE_ROOT = join(REPO, '.proof', 'testpar-01', 'comp-l2-b1')

const SLEEP = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (m) => console.log(`[comp-l2-b1 ${new Date().toISOString().slice(11, 19)}] ${m}`)
const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined }

function exit2(reason) {
  console.error(`comp-l2-b1: NOT RUN (environment missing): ${reason}`)
  process.exit(2)
}

// ---------------------------------------------------------------------------
// Stage 1 — environment + pinned comp-base (reuse if the batch base exists)
// ---------------------------------------------------------------------------

function assertDshCli() {
  const run = spawnSync('dsh', ['--version'], { encoding: 'utf8', timeout: 15_000 })
  if (run.error || run.status !== 0) exit2('global dsh CLI not runnable on PATH')
}

async function ensureCompBase() {
  const profileDir = compBaseProfileDir(BASE_HOME)
  // Issue #65: reuse requires the comp-L1 per-plugin contract — every floor's
  // name@floor readback must be EXACT. The old package.json + @aiwayds
  // head-count (>= 18) could silently reuse a base built against an older
  // floor table after the floors moved.
  const floors = companionFloorTable()
  // Empty floor table (catalog drift) would make the predicate vacuously
  // reusable — refuse the base entirely (NOT RUN), never reuse.
  if (floors.length === 0) exit2('companion floor table is empty — catalog drift; refusing reuse/build')
  const stale = offFloorCompanions(profileDir, floors)
  if (stale.length === 0) {
    log(`comp-base reuse: ${profileDir} (${floors.length}/${floors.length} pinned companions at floor by readback)`)
    return profileDir
  }
  log(`comp-base build -> ${BASE_HOME} (floor preflight + pinned installs)`)
  const t0 = Date.now()
  const result = await buildCompBaseProfile({
    home: BASE_HOME,
    repo: REPO,
    onLog: (m) => log(`  base: ${m}`),
  })
  if (!result.ok) {
    if (result.stage === 'preflight') {
      const names = (result.absent ?? []).map((a) => `${a.pkg}@${a.floor}: ${a.reason}`).join('; ')
      exit2(`floor preflight absent -> ${names}`)
    }
    exit2(`comp-base build failed at stage=${result.stage}: ${JSON.stringify(result.failed ?? result.detail ?? {}).slice(0, 600)}`)
  }
  log(`comp-base built ok: ${result.installed.length} pinned, ${result.failed.length} failed (${Math.round((Date.now() - t0) / 1000)}s)`)
  return profileDir
}

// ---------------------------------------------------------------------------
// Offline mock LLM (in-process per leg; OpenAI-compatible chat wire, same
// frame shapes as e2e/lib/mock-llm.mjs, scripted on THIS batch's markers).
// ---------------------------------------------------------------------------

const SSE_CHUNK = (delta, finish, n) => JSON.stringify({
  id: `chatcmpl-b1-${n}`,
  object: 'chat.completion.chunk',
  created: Math.floor(Date.now() / 1000),
  model: 'mock-chat',
  choices: [{ index: 0, delta, finish_reason: finish }],
})
const SSE_USAGE = (usage, n) => JSON.stringify({
  id: `chatcmpl-b1-${n}`,
  object: 'chat.completion.chunk',
  created: Math.floor(Date.now() / 1000),
  model: 'mock-chat',
  choices: [],
  usage,
})
const DEFAULT_USAGE = { prompt_tokens: 64, completion_tokens: 24, total_tokens: 88 }
const STATS_USAGE = { prompt_tokens: 743, completion_tokens: 31, total_tokens: 774 }

const toolCallMsg = (id, name, args) => ({
  tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
})

class MockLlm {
  constructor() {
    this.requests = [] // {at, phase, body(truncated), facts}
    this.facts = {} // structured observations the legs assert on
    this.toolCalls = 0 // loop guard: a routing drift must not spin writes
    this.server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok')
        return
      }
      const isChat = req.method === 'POST' && (req.url === '/chat/completions' || req.url === '/v1/chat/completions')
      if (!isChat) {
        res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'no route' } }))
        return
      }
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        try { this.#handleChat(req, res, Buffer.concat(chunks).toString('utf8')) } catch { res.destroy() }
      })
      req.on('error', () => res.destroy())
    })
  }

  start() {
    return new Promise((resolveStart, rejectStart) => {
      this.server.once('error', rejectStart)
      this.server.listen(0, '127.0.0.1', () => {
        this.port = this.server.address().port
        resolveStart(this.port)
      })
    })
  }

  stop() {
    return new Promise((r) => this.server.close(() => r()))
  }

  note(fact, value) { this.facts[fact] = value }

  #logReq(phase, bodyText, extra = {}) {
    this.requests.push({
      at: new Date().toISOString(),
      phase,
      body: `${bodyText.slice(0, 1500)}…TRUNC…${bodyText.slice(-2500)}`,
      lastUserHead: lastMessageText(safeParse(bodyText), 'user').slice(0, 240),
      bytes: bodyText.length,
      ...extra,
    })
  }

  #sse(res, delta, finish, usage) {
    let n = 0
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    res.write(`data: ${SSE_CHUNK(delta, finish, ++n)}\n\n`)
    if (usage !== undefined) res.write(`data: ${SSE_USAGE(usage, ++n)}\n\n`)
    res.write('data: [DONE]\n\n')
    res.end()
  }

  /** Tool-call stream in the EXACT chunk shape of e2e/lib/mock-llm.mjs:
   *  one delta chunk carrying the call, then a separate finish chunk —
   *  pi-ai's openai-completions parser consumes that split shape.
   *  Loop guard: past 12 tool calls in one leg the mock stops scripting
   *  (a routing drift would otherwise spin unbounded tool executions). */
  #sseToolCall(res, call) {
    this.toolCalls += 1
    if (this.toolCalls > 12) {
      this.note('loopGuardTripped', true)
      this.#sse(res, { role: 'assistant', content: 'B1-LOOP-GUARD — tool-call budget exhausted; ending the turn.' }, 'stop', DEFAULT_USAGE)
      return
    }
    let n = 0
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    res.write(`data: ${SSE_CHUNK({ role: 'assistant', tool_calls: [call] }, null, ++n)}\n\n`)
    res.write(`data: ${SSE_CHUNK({}, 'tool_calls', ++n)}\n\n`)
    res.write('data: [DONE]\n\n')
    res.end()
  }

  #handleChat(req, res, bodyText) {
    let body = {}
    try { body = JSON.parse(bodyText) } catch {}
    // Fact extraction runs on PARSED message text (clean JSON) — the raw body
    // escapes every quote, which breaks value regexes like "next_fire": "…".
    const lastUser = lastMessageText(body, 'user')
    const lastTool = lastMessageText(body, 'tool')
    const phase = this.#decidePhase(body, bodyText)

    // --- cron fire turn: parse the [CRON FIRE] framing, report, then finish ---
    if (phase === 'cron-fire-report') {
      const archived = /"archived"\s*:\s*true/.test(lastTool)
      const reportOk = /"ok"\s*:\s*true/.test(lastTool)
      this.note('reportArchived', archived)
      this.note('reportOk', reportOk)
      this.#logReq(phase, bodyText, { archived, reportOk })
      this.#sse(res, { role: 'assistant', content: 'CRON-FIRE-HANDLED — the one-shot task was reported and archived.' }, 'stop', DEFAULT_USAGE)
      return
    }
    if (phase === 'cron-fire') {
      const taskId = matchJsonString(lastUser, /task_id=(("[^"]*")|'[^']*')/)
      const fireId = matchJsonString(lastUser, /fire_id=(("[^"]*")|'[^']*')/)
      this.note('fireSeen', true)
      this.note('fireTaskId', taskId)
      this.note('fireFireId', fireId)
      this.note('firePromptSeen', lastUser.includes('CRON-FIRE-PROBE-774'))
      this.#logReq(phase, bodyText, { taskId, fireId })
      this.#sseToolCall(res, toolCallMsg('call-b1-cron-report', 'cron_report', {
        task_id: taskId, fire_id: fireId, status: 'completed',
        summary: 'B1 cron fire handled — CRON-FIRE-PROBE-774 archived by comp-l2-b1.',
      }).tool_calls[0])
      return
    }

    // --- cron create turn ---
    if (phase === 'cron-create-result') {
      const okCreate = /"ok"\s*:\s*true/.test(lastTool)
      const nextFire = (/"next_fire"\s*:\s*"([^"]+)"/.exec(lastTool) ?? [])[1] ?? null
      const taskId = (/"id"\s*:\s*"([0-9a-f]{8})"/.exec(lastTool) ?? [])[1] ?? null
      this.note('createOk', okCreate)
      this.note('createNextFire', nextFire)
      this.note('createTaskId', taskId)
      this.#logReq(phase, bodyText, { okCreate, nextFire, taskId })
      this.#sse(res, { role: 'assistant', content: `CRON-CREATE-DONE task=${taskId} next_fire=${nextFire}` }, 'stop', DEFAULT_USAGE)
      return
    }
    if (phase === 'cron-create') {
      this.#logReq(phase, bodyText)
      this.#sseToolCall(res, toolCallMsg('call-b1-cron-create', 'cron_create', {
        prompt: 'CRON-FIRE-PROBE-774: handle this fire, then call cron_report for it with status completed.',
        every_seconds: 60,
        recurring: false,
        attach: 'creator',
        execution_mode: 'self',
      }).tool_calls[0])
      return
    }

    // --- llm-stats leg: one turn billing the exact probe usage ---
    if (phase === 'stats-turn') {
      this.note('statsUsageSent', STATS_USAGE)
      this.#logReq(phase, bodyText)
      this.#sse(res, { role: 'assistant', content: 'B1-STATS-TURN-ONE-DONE — usage billed: 743 in / 31 out.' }, 'stop', STATS_USAGE)
      return
    }

    // --- dcp filler turns ---
    if (phase === 'dcp-filler') {
      this.#logReq(phase, bodyText)
      this.#sse(res, { role: 'assistant', content: 'B1-DCP-FILLER-OK — filler turn for compactable history.' }, 'stop', DEFAULT_USAGE)
      return
    }

    // --- workflow child steps ---
    if (phase === 'wf-step-one' || phase === 'wf-step-two') {
      this.note(phase === 'wf-step-one' ? 'wfStepOneSeen' : 'wfStepTwoSeen', true)
      this.#logReq(phase, bodyText)
      this.#sse(res, { role: 'assistant', content: phase === 'wf-step-one' ? 'B1-WF-STEP-ONE-DONE' : 'B1-WF-STEP-TWO-DONE' }, 'stop', DEFAULT_USAGE)
      return
    }

    // --- topics-memory leg ---
    if (phase === 'topic-save-result' || phase === 'topic-save') {
      if (phase === 'topic-save-result') {
        const slug = (/topic `([^`]+)`/.exec(lastTool) ?? [])[1] ?? null
        const okSave = /Created|Updated topic/.test(lastTool)
        const created = lastTool.startsWith('Created')
        this.note('saveOk', okSave)
        this.note('saveSlug', slug)
        this.note('saveCreated', created)
        this.#logReq(phase, bodyText, { slug, okSave })
      } else {
        this.#logReq(phase, bodyText)
      }
      if (phase === 'topic-save') {
        this.#sseToolCall(res, toolCallMsg('call-b1-topic-save', 'topic_save', {
          title: 'Zebra Quadrant Cache',
          conclusion: 'The zebra quadrant cache protocol passed comp-l2-b1 offline validation. Marker ZEBRA-QUADRANT-774.',
          description: 'b1 probe topic for the local-only store',
          tags: ['testpar', 'b1'],
        }).tool_calls[0])
      } else {
        this.#sse(res, { role: 'assistant', content: 'B1-TOPIC-SAVE-DONE — the topic note is stored.' }, 'stop', DEFAULT_USAGE)
      }
      return
    }
    if (phase === 'topic-search-result' || phase === 'topic-search') {
      if (phase === 'topic-search-result') {
        const hit = lastTool.includes('zebra-quadrant')
        this.note('searchHit', hit)
        this.note('searchResultHasTitle', lastTool.includes('Zebra Quadrant Cache'))
        this.#logReq(phase, bodyText, { hit })
      } else {
        this.note('searchQuerySeen', true)
        this.#logReq(phase, bodyText)
      }
      if (phase === 'topic-search') {
        this.#sseToolCall(res, toolCallMsg('call-b1-topic-search', 'topic_search', { query: 'zebra quadrant cache protocol' }).tool_calls[0])
      } else {
        this.#sse(res, { role: 'assistant', content: 'B1-TOPIC-SEARCH-DONE — recall surfaced the saved topic.' }, 'stop', DEFAULT_USAGE)
      }
      return
    }
    if (phase === 'topic-inject') {
      // autoInject probe: the slug (hyphenated, plugin-generated) must appear
      // OUTSIDE tool-result messages — only the plugin writes that form here.
      const pointerSeen = messagesOutsideToolRole(body).some((text) => text.includes('zebra-quadrant'))
      this.note('injectPointerSeen', pointerSeen)
      this.#logReq(phase, bodyText, { pointerSeen })
      this.#sse(res, { role: 'assistant', content: 'B1-TOPIC-INJECT-TURN-DONE.' }, 'stop', DEFAULT_USAGE)
      return
    }

    // --- default: acknowledge (session-title style side requests land here) ---
    this.#logReq('ignore', bodyText)
    this.#sse(res, { role: 'assistant', content: 'B1-IGNORE — no scripted behavior for this request.' }, 'stop', DEFAULT_USAGE)
  }

  #decidePhase(body, bodyText) {
    // Routing keys on the LAST user message that carries one of THIS batch's
    // markers, plus the content of the LAST tool message. Three traps make
    // naive whole-body matching wrong:
    //   1. tool schemas ride EVERY request ('[CRON FIRE]' is literally inside
    //      the cron_report description) — system messages, not user turns;
    //   2. the host appends user-role <system-reminder> wrappers AFTER the
    //      trigger text, so the newest user message is often not the driver;
    //   3. side requests (session-title generation) replay the conversation
    //      WITHOUT a tools array — replying a tool call there would drop it.
    const hasTools = Array.isArray(body?.tools) && body.tools.length > 0
    if (!hasTools) return 'ignore'
    const markerTexts = userMessageTexts(body).filter((t) => B1_MARKER_RE.test(t))
    const lastMarker = markerTexts.at(-1) ?? ''
    if (lastMarker === '') return 'ignore'
    const lastTool = lastMessageText(body, 'tool')
    if (lastMarker.includes('[CRON FIRE]')) return lastTool.includes('"archived"') ? 'cron-fire-report' : 'cron-fire'
    if (lastMarker.includes('B1_CRON_CREATE')) return lastTool.includes('"next_fire"') ? 'cron-create-result' : 'cron-create'
    if (lastMarker.includes('B1_STATS_T1')) return 'stats-turn'
    if (lastMarker.includes('B1_DCP_FILLER')) return 'dcp-filler'
    if (lastMarker.includes('B1_WF_STEP_ONE')) return 'wf-step-one'
    if (lastMarker.includes('B1_WF_STEP_TWO')) return 'wf-step-two'
    if (lastMarker.includes('B1_TOPIC_SAVE')) {
      // topic_save renders its result as human text ("Created topic `slug` →
      // path"), not JSON — key on that face, not on field names.
      return /Created|Updated topic/.test(lastTool) ? 'topic-save-result' : 'topic-save'
    }
    if (lastMarker.includes('B1_TOPIC_SEARCH')) return lastTool.includes('score:') ? 'topic-search-result' : 'topic-search'
    if (lastMarker.includes('B1_TOPIC_INJECT')) return 'topic-inject'
    return 'ignore'
  }
}

const B1_MARKER_RE = /\[CRON FIRE\]|B1_CRON_CREATE|B1_STATS_T1|B1_DCP_FILLER|B1_WF_STEP_ONE|B1_WF_STEP_TWO|B1_TOPIC_SAVE|B1_TOPIC_SEARCH|B1_TOPIC_INJECT/

/** Text of every user-role message in order (OpenAI wire shape). */
function userMessageTexts(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  return messages
    .filter((m) => m?.role === 'user')
    .map((m) => {
      const content = m.content
      if (typeof content === 'string') return content
      if (Array.isArray(content)) return content.map((p) => (typeof p?.text === 'string' ? p.text : JSON.stringify(p ?? ''))).join('\n')
      return JSON.stringify(content ?? '')
    })
}

/** Text of the LAST message with the given role (OpenAI wire shape; content
 *  may be a string or a content-part array). */
function lastMessageText(body, role) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message?.role !== role) continue
    const content = message.content
    if (typeof content === 'string') return content
    if (Array.isArray(content)) return content.map((p) => (typeof p?.text === 'string' ? p.text : JSON.stringify(p ?? ''))).join('\n')
    return JSON.stringify(content ?? '')
  }
  return ''
}

function safeParse(text) {
  try { return JSON.parse(text) } catch { return {} }
}

function matchJsonString(text, re) {
  const m = re.exec(text)
  if (m === null) return null
  try { return JSON.parse(m[1]) } catch { return m[1]?.replace(/^["']|["']$/g, '') ?? null }
}

/** Concatenated text of every message whose role is NOT tool (for the
 *  autoInject pointer probe — tool results legitimately carry the slug). */
function messagesOutsideToolRole(body) {
  const out = []
  const messages = Array.isArray(body?.messages) ? body.messages : []
  for (const message of messages) {
    if (message?.role === 'tool') continue
    const content = message?.content
    out.push(typeof content === 'string' ? content : JSON.stringify(content ?? ''))
    if (Array.isArray(message?.content)) {
      for (const part of message.content) out.push(typeof part?.text === 'string' ? part.text : '')
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Real-host client: one dsh process over the stdio bridge (NDJSON frames).
// Every request is id-keyed; events (turn.end / turn.error / cap.event / ...)
// are kept. close() ALWAYS reaps the child (real-host mutual-exclusion lane).
// ---------------------------------------------------------------------------

class HostClient {
  constructor({ home, cwd, bootMs = 30_000 }) {
    this.bootMs = bootMs
    this.replies = new Map()
    this.events = []
    this.stderrTail = ''
    this.closed = false
    this.child = spawn('dsh', ['--profile', DEFAULT_PROFILE], {
      cwd,
      env: {
        ...process.env,
        DSH_HOME: home,
        DSH_OPENTUI_BRIDGE_STDIO: '1',
        // Offline mock route: the clone's profile patch carries the mock
        // baseURL for the default provider (opencode-go); the env keys below
        // satisfy its apiKeyEnv and neutralize any operator env override.
        OPENCODE_GO_API_KEY: 'mock-only-key',
        OPENCODE_GO_BASE_URL: '',
        ZAI_CODING_CN_API_KEY: 'mock-only-key',
        ZAI_CODING_CN_BASE_URL: '',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let buf = ''
    this.child.stdout.on('data', (c) => {
      buf += c.toString()
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line.startsWith('{')) continue
        let frame
        try { frame = JSON.parse(line) } catch { continue }
        if ('id' in frame) this.replies.set(String(frame.id), frame)
        else if (frame && typeof frame.type === 'string') this.events.push(frame)
      }
    })
    this.child.stderr.on('data', (c) => { this.stderrTail = (this.stderrTail + c.toString()).slice(-4000) })
    this.nextId = 1
  }

  async boot() {
    const hello = await this.request('bridge.hello', { protocolVersion: 1 }, this.bootMs)
    return hello?.ok === true
  }

  request(method, params = {}, timeoutMs = 30_000) {
    const id = this.nextId++
    this.child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
    return this.#waitReply(id, timeoutMs)
  }

  async #waitReply(id, timeoutMs) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (this.replies.has(String(id))) return this.replies.get(String(id))
      if (this.child.exitCode !== null) return undefined
      await SLEEP(100)
    }
    return undefined
  }

  async waitEvent(type, pred, ms) {
    const deadline = Date.now() + ms
    let seen = 0
    while (Date.now() < deadline) {
      for (; seen < this.events.length; seen++) {
        const frame = this.events[seen]
        if (frame.type !== type) continue
        if (pred === undefined || pred(frame.payload ?? frame)) return frame.payload ?? frame
      }
      if (this.child.exitCode !== null) return undefined
      await SLEEP(100)
    }
    return undefined
  }

  async close() {
    if (this.closed) return
    this.closed = true
    try { this.child.kill('SIGTERM') } catch { /* already dead */ }
    await Promise.race([
      new Promise((r) => this.child.once('exit', r)),
      SLEEP(5000).then(() => { try { this.child.kill('SIGKILL') } catch { /* dead */ } }),
    ])
  }
}

/** `{value:...}`-wrapped or bare — accept both (bridge wire convention). */
function unwrap(raw) {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && Object.prototype.hasOwnProperty.call(raw, 'value')) {
    return raw.value
  }
  return raw
}

async function openSession(client) {
  const open = await client.request('session.open', { mode: 'new' }, 30_000)
  if (open?.ok === true) {
    const rec = unwrap(open.result) ?? {}
    const sessionId = rec.sessionId ?? rec.session?.id
    if (typeof sessionId === 'string' && sessionId !== '') return sessionId
  }
  // ALREADY_OPEN or unexpected shape: fall back to the session face.
  const list = await client.request('session.list', {}, 15_000)
  const rows = Array.isArray(unwrap(list?.result)) ? unwrap(list.result) : []
  const row = rows.map((r) => r ?? {}).find((r) => typeof r.sessionId === 'string' || typeof r.id === 'string')
  const sessionId = row?.sessionId ?? row?.id
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new Error(`no session id (open=${JSON.stringify(open ?? null).slice(0, 200)})`)
  }
  return sessionId
}

/** Drive one user turn and resolve on the terminal bridge frame. */
async function driveTurn(client, text, { settleMs = 90_000 } = {}) {
  const send = await client.request('session.send', { text }, 15_000)
  if (send?.ok !== true) {
    return { ok: false, detail: `session.send: ${JSON.stringify(send?.error ?? send ?? null).slice(0, 200)}` }
  }
  const turnId = send.result?.turnId
  const terminal = await client.waitEvent(
    'turn.end',
    (p) => turnId === undefined || p?.turnId === undefined || p.turnId === turnId,
    settleMs,
  )
  if (terminal === undefined) {
    const error = client.events.find((e) => e.type === 'turn.error')
    return { ok: false, detail: `no turn.end within ${settleMs}ms (turn.error=${JSON.stringify(error ?? null).slice(0, 200)})` }
  }
  return { ok: true, turnId, text: typeof terminal.text === 'string' ? terminal.text : '', usage: terminal.usage }
}

function projectCommandReply(raw) {
  if (raw === undefined) return { ok: false, kind: null, text: '', error: 'no reply (timeout or host exit)' }
  if (raw.ok !== true) return { ok: false, kind: null, text: '', error: JSON.stringify(raw.error ?? raw).slice(0, 300) }
  const value = unwrap(raw.result) ?? {}
  const inner = (value.result !== undefined && typeof value.result === 'object' ? value.result : value) ?? {}
  return { ok: true, kind: inner.kind ?? null, text: typeof inner.text === 'string' ? inner.text : '', raw }
}

/** One slash command on the host command face (cap-generic commands/execute). */
function commandFace(client, agentId) {
  return async (line, timeoutMs = 60_000) => {
    const raw = await client.request('commands.execute', { agentId, line, submittedAttachments: [] }, timeoutMs)
    return projectCommandReply(raw)
  }
}

/** Slash command names visible on the command face (commands.list). */
async function listCommands(client, agentId) {
  const raw = await client.request('commands.list', { agentId }, 20_000)
  const rows = Array.isArray(unwrap(raw?.result)) ? unwrap(raw.result) : []
  return rows.map((r) => (r && typeof r.name === 'string' ? r.name : '')).filter((n) => n !== '')
}

// ---------------------------------------------------------------------------
// Legs
// ---------------------------------------------------------------------------

function check(name, ok, detail) {
  return { name, ok: !!ok, detail: String(detail).slice(0, 400) }
}

/** Per-leg isolation: clone the pinned base into a fresh scratch home + ws. */
function makeLegScratch(short, baseProfileDir) {
  const root = join(SCRATCH_ROOT, short)
  rmSync(root, { recursive: true, force: true })
  mkdirSync(root, { recursive: true })
  const home = mkdtempSync(join(root, 'home-'))
  const ws = mkdtempSync(join(root, 'ws-'))
  const dstProfile = compBaseProfileDir(home)
  cloneProfile(baseProfileDir, dstProfile, {
    pathRewrite: [{ from: BASE_HOME, to: home }],
    onLog: (m) => log(`  ${short}: ${m}`),
  })
  return { home, ws, profileDir: dstProfile }
}

function patchMockBaseUrl(profileDir, port) {
  // The profile's effective default route is opencode-go (agent-default-model
  // patch entry: provider opencode-go / model deepseek-v4.1-flash) — point ITS
  // baseURL at the per-leg mock, same one-line insertion recipe as
  // verify/w1a-six-commands.mjs. apiKeyEnv is satisfied by the host env.
  const patchPath = join(profileDir, 'cordis.patch.yml')
  const patch = readFileSync(patchPath, 'utf8')
  const withUrl = patch.replace(
    /(\n {8}apiKeyEnv: OPENCODE_GO_API_KEY\n)/,
    `$1        baseURL: http://127.0.0.1:${port}/v1\n`,
  )
  if (withUrl === patch) throw new Error('cordis.patch.yml: opencode-go apiKeyEnv anchor not found (provisioner shape drift)')
  writeFileSync(patchPath, withUrl)
}

/** Workflow roster fixture in the CLONE HOME ($DSH_HOME/agents; roster.js
 *  requires frontmatter name == file stem). Scratch-home test data, not
 *  product code. */
function seedRosterAgent(home) {
  const dir = join(home, 'agents')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'b1-worker.md'), [
    '---',
    'name: b1-worker',
    'display_name: B1 Worker',
    'deep: 0',
    'description: comp-l2-b1 leaf executor; does exactly what a dispatched workflow step asks and returns a compact result.',
    '---',
    '',
    'You are a compact task executor dispatched by one workflow step. Do exactly what the dispatch prompt says and reply with the exact requested line. Do not explore beyond the task.',
    '',
  ].join('\n'))
}

// --- leg 1: llm-stats -------------------------------------------------------

async function legLlmStats({ client, mock, sessionId, home }) {
  const asserts = []
  const cmd = commandFace(client, sessionId)

  // Registration face corroboration: /llm-stats is on the host command list.
  const names = await listCommands(client, sessionId)
  asserts.push(check('llm-stats-command-registered', names.includes('llm-stats'), `commands.list has ${names.length} rows; llm-stats=${names.includes('llm-stats')}`))

  const turn = await driveTurn(client, 'B1_STATS_T1 — acknowledge this probe turn.')
  asserts.push(check('probe-turn-completed', turn.ok, turn.detail ?? 'mock turn with usage 743/31 completed'))

  const day = await cmd('/llm-stats day')
  asserts.push(check('day-cmd-ok', day.ok, day.error ?? `kind=${day.kind}`))
  asserts.push(check('day-report-has-table', day.ok && day.text.includes('|') && /LLM stats/.test(day.text), day.text.slice(0, 200)))
  asserts.push(check('day-not-empty', day.ok && !day.text.includes('no activity recorded'), day.text.slice(0, 200)))

  const help = await cmd('/llm-stats')
  asserts.push(check('bare-help-ledger-started', help.ok && /recorded since/.test(help.text), help.text.slice(-160)))

  // Ledger reconcile: the exact mock-billed usage landed as a durable record.
  let reconciled = false
  let recordSample = null
  const ledgerDir = join(home, 'llm-stats')
  try {
    for (const name of readdirSync(ledgerDir)) {
      if (!name.endsWith('.jsonl')) continue
      for (const line of readFileSync(join(ledgerDir, name), 'utf8').split('\n')) {
        if (!line.trim().startsWith('{')) continue
        let rec
        try { rec = JSON.parse(line) } catch { continue }
        const billed = Number(rec?.tin ?? 0) + Number(rec?.cr ?? 0) + Number(rec?.cw ?? 0)
        if ((Number(rec?.tin) === 743 || billed === 743) && Number(rec?.out) === 31) {
          reconciled = true
          recordSample = { tin: rec.tin, cr: rec.cr, cw: rec.cw, out: rec.out }
          break
        }
      }
      if (reconciled) break
    }
  } catch { /* dir absent -> unreconciled */ }
  asserts.push(check('ledger-reconciles-743-in-31-out', reconciled, `store=${ledgerDir} record=${JSON.stringify(recordSample)}`))

  const evidence = reconciled
    ? `ledger record tin=743 out=31 matches the mock's billed usage; /llm-stats day renders the report and bare /llm-stats shows the ledger started`
    : 'ledger did not reconcile the mock usage'
  return { asserts, evidence }
}

// --- leg 2: dcp -------------------------------------------------------------

async function legDcp({ client, sessionId }) {
  const asserts = []
  const cmd = commandFace(client, sessionId)

  for (let i = 1; i <= 5; i++) {
    const turn = await driveTurn(client, `B1_DCP_FILLER round ${i} — acknowledge briefly.`)
    if (!turn.ok) {
      asserts.push(check(`filler-turn-${i}`, false, turn.detail))
      return { asserts, evidence: `filler turn ${i} failed: ${turn.detail}` }
    }
  }
  asserts.push(check('filler-turns-5', true, '5 filler turns completed on the real session'))

  const compact = await cmd('/dcp')
  asserts.push(check('compact-cmd-ok', compact.ok, compact.error ?? `kind=${compact.kind}`))
  const m = /Compacted (\d+) history items \(~(\d+) tokens\) deterministically/.exec(compact.text)
  asserts.push(check('compaction-real-effect', m !== null && Number(m[1]) > 0, compact.text.slice(0, 220)))

  const status = await cmd('/dcp status')
  asserts.push(check('status-cmd-ok', status.ok, status.error ?? `kind=${status.kind}`))
  const statsLine = status.text.split('\n').find((l) => l.startsWith('stats:')) ?? status.text.slice(0, 200)
  const sm = /stats: (\d+) compaction/.exec(statsLine)
  asserts.push(check('status-compactions>=1', sm !== null && Number(sm[1]) >= 1, statsLine))
  asserts.push(check('status-shadowed-tokens', /~\d+ tokens shadowed/.test(statsLine), statsLine))

  const evidence = m !== null
    ? `/dcp compacted ${m[1]} history items (~${m[2]} tokens) deterministically; /dcp status stats line agrees`
    : `dcp compaction did not produce a real effect: ${compact.text.slice(0, 120)}`
  return { asserts, evidence }
}

// --- leg 3: cron ------------------------------------------------------------

async function legCron({ client, mock, sessionId, home }) {
  const asserts = []
  const cmd = commandFace(client, sessionId)

  const turn = await driveTurn(client, 'B1_CRON_CREATE — schedule the probe task now.', { settleMs: 120_000 })
  asserts.push(check('create-turn-completed', turn.ok, turn.detail ?? ''))
  asserts.push(
    check('cron-create-echoes-next-fire',
      mock.facts.createOk === true && typeof mock.facts.createNextFire === 'string' && mock.facts.createNextFire !== '',
      `task=${mock.facts.createTaskId} next_fire=${mock.facts.createNextFire}`),
  )

  // The real tick loop fires the one-shot into the bound session (~60s rule
  // minimum + <=15s default tick); the followup turn hits the mock wire.
  const fireDeadline = Date.now() + 150_000
  while (mock.facts.fireSeen !== true && Date.now() < fireDeadline) await SLEEP(1000)
  asserts.push(
    check('tick-fired-cron-message', mock.facts.fireSeen === true && mock.facts.firePromptSeen === true,
      `task=${mock.facts.fireTaskId} fire=${mock.facts.fireFireId} probePrompt=${mock.facts.firePromptSeen}`),
  )

  // The mock answered the fire with cron_report; wait for its tool result.
  const reportDeadline = Date.now() + 60_000
  while (mock.facts.reportArchived !== true && Date.now() < reportDeadline) await SLEEP(1000)
  asserts.push(
    check('cron-report-archived', mock.facts.reportArchived === true && mock.facts.reportOk === true,
      `archived=${mock.facts.reportArchived} ok=${mock.facts.reportOk}`),
  )

  const history = await cmd('/cron history')
  asserts.push(check('history-cmd-ok', history.ok, history.error ?? `kind=${history.kind}`))
  asserts.push(check('history-shows-done', history.ok && history.text.includes('status=done'), history.text.slice(0, 200)))

  const list = await cmd('/cron list')
  asserts.push(check('list-active-empty-after-archive', list.ok && list.text.includes('当前没有定时任务'), list.text.slice(0, 120)))

  // Host-visible on-disk state: the archived one-shot with its fire trail.
  let historyDisk = null
  const cronDir = join(home, 'storages', 'cron')
  try {
    const hist = JSON.parse(readFileSync(join(cronDir, '_history.json'), 'utf8'))
    const entries = Array.isArray(hist) ? hist : Array.isArray(hist?.tasks) ? hist.tasks : []
    historyDisk = entries.find((e) => e?.id === mock.facts.createTaskId) ?? null
  } catch { /* absent -> null */ }
  asserts.push(
    check('history-json-on-disk', historyDisk !== null && historyDisk.status === 'done' && (historyDisk.fires?.length ?? 0) > 0,
      `dir=${cronDir} entry=${JSON.stringify(historyDisk)?.slice(0, 220)}`),
  )

  const evidence = mock.facts.fireSeen === true && mock.facts.reportArchived === true
    ? `cron_create echoed next_fire; the real tick fired [CRON FIRE] (task ${mock.facts.createTaskId}) into the session; cron_report archived it (history status=done on disk + /cron history)`
    : `cron leg incomplete: fireSeen=${mock.facts.fireSeen} archived=${mock.facts.reportArchived}`
  return { asserts, evidence }
}

// --- leg 4: workflow --------------------------------------------------------

const WORKFLOW_YAML = [
  'format: dsh-workflow',
  'version: 1',
  'name: b1-probe',
  'description: comp-l2-b1 two-phase probe workflow',
  'phases:',
  '  - probe-one',
  '  - probe-two',
  'steps:',
  '  - id: step-one',
  '    phase: probe-one',
  '    executor:',
  '      agent: b1-worker',
  "    prompt: 'B1_WF_STEP_ONE: reply with the exact line B1-WF-STEP-ONE-DONE and nothing else.'",
  '  - id: step-two',
  '    phase: probe-two',
  '    needs: [step-one]',
  '    executor:',
  '      agent: b1-worker',
  "    prompt: 'B1_WF_STEP_TWO: reply with the exact line B1-WF-STEP-TWO-DONE and nothing else.'",
  '',
].join('\n')

async function legWorkflow({ client, mock, sessionId, ws }) {
  const asserts = []
  const cmd = commandFace(client, sessionId)

  const yamlPath = join(ws, 'b1-probe.workflow.yaml')
  writeFileSync(yamlPath, WORKFLOW_YAML)

  const run = await cmd(`/workflow run ${yamlPath} --wait`, 180_000)
  asserts.push(check('run-cmd-ok', run.ok, run.error ?? `kind=${run.kind}`))
  const m = /run ([a-z0-9]+): (\w+)/.exec(run.text)
  const runId = m?.[1] ?? null
  const status = m?.[2] ?? null
  asserts.push(check('run-status-completed', status === 'completed', run.text.slice(0, 220)))

  // Host-visible on-disk run store under the host cwd.
  const runDir = runId !== null ? join(ws, '.dsh', 'workflow-runs', runId) : null
  let runJson = null
  if (runDir !== null) {
    try { runJson = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8')) } catch { /* absent */ }
  }
  const runJsonText = JSON.stringify(runJson) ?? ''
  asserts.push(
    check('run-json-completed-on-disk',
      runJson !== null && runJsonText.includes('step-one') && runJsonText.includes('step-two') && /"status"\s*:\s*"completed"/.test(runJsonText),
      `run.json=${runJsonText.slice(0, 220)}`),
  )
  const stepOneDone = runDir !== null && existsSync(join(runDir, 'results', 'step-one.json'))
  const stepTwoDone = runDir !== null && existsSync(join(runDir, 'results', 'step-two.json'))
  asserts.push(check('both-step-results-on-disk', stepOneDone && stepTwoDone, `step-one=${stepOneDone} step-two=${stepTwoDone} dir=${runDir}`))

  asserts.push(
    check('mock-served-both-child-steps', mock.facts.wfStepOneSeen === true && mock.facts.wfStepTwoSeen === true,
      `one=${!!mock.facts.wfStepOneSeen} two=${!!mock.facts.wfStepTwoSeen}`),
  )

  const evidence = status === 'completed'
    ? `/workflow run --wait completed run ${runId} (phase probe-one -> probe-two); run.json + both step results on disk; both child steps served by the mock`
    : `workflow did not complete: ${run.text.slice(0, 140)}`
  return { asserts, evidence }
}

// --- leg 5: topics-memory ---------------------------------------------------

async function legTopics({ client, mock, sessionId, home }) {
  const asserts = []

  const saveTurn = await driveTurn(client, 'B1_TOPIC_SAVE — store a topic note about the zebra quadrant cache protocol.', { settleMs: 120_000 })
  asserts.push(check('save-turn-completed', saveTurn.ok, saveTurn.detail ?? ''))
  asserts.push(
    check('topic-save-ok-with-slug',
      mock.facts.saveOk === true && typeof mock.facts.saveSlug === 'string' && mock.facts.saveSlug !== '',
      `slug=${mock.facts.saveSlug} created=${mock.facts.saveCreated}`),
  )

  // Real local persistence: the topic markdown exists and carries the marker.
  let topicFile = null
  const topicsDir = join(home, 'topics', 'topics')
  try {
    for (const name of readdirSync(topicsDir)) {
      if (!name.endsWith('.md')) continue
      const text = readFileSync(join(topicsDir, name), 'utf8')
      if (text.includes('ZEBRA-QUADRANT-774')) { topicFile = join(topicsDir, name); break }
    }
  } catch { /* absent */ }
  asserts.push(check('topic-file-on-disk', topicFile !== null, `${topicsDir} -> ${topicFile ?? 'no file with marker'}`))

  const searchTurn = await driveTurn(client, 'B1_TOPIC_SEARCH — what do you recall about the zebra quadrant cache protocol?', { settleMs: 120_000 })
  asserts.push(check('search-turn-completed', searchTurn.ok, searchTurn.detail ?? ''))
  asserts.push(
    check('topic-search-real-hit', mock.facts.searchHit === true && mock.facts.searchResultHasTitle === true,
      `hit=${mock.facts.searchHit} title=${mock.facts.searchResultHasTitle}`),
  )

  // same-turn autoInject: the slug pointer rides a NON-tool message on the
  // next matching claim (dedup may fire it at the search turn already — the
  // mock logs both this turn and the explicit inject turn).
  const injectTurn = await driveTurn(client, 'B1_TOPIC_INJECT — one more question about the zebra quadrant cache protocol, please.', { settleMs: 120_000 })
  asserts.push(check('inject-turn-completed', injectTurn.ok, injectTurn.detail ?? ''))
  asserts.push(check('autoinject-pointer-on-wire', mock.facts.injectPointerSeen === true, `pointer=${mock.facts.injectPointerSeen}`))

  // Durable injection record (secondary face).
  let injectionRecorded = false
  try {
    const inj = readFileSync(join(home, 'topics', 'meta', 'injections.jsonl'), 'utf8')
    injectionRecorded = inj.includes('zebra-quadrant')
  } catch { /* absent */ }
  asserts.push(check('injections-jsonl-recorded', injectionRecorded, join(home, 'topics/meta/injections.jsonl')))

  const evidence = topicFile !== null && mock.facts.searchHit === true
    ? `topic_save persisted ${topicFile}; topic_search returned the saved topic; autoInject pointer seen on the LLM wire`
    : `topics leg incomplete: saveOk=${mock.facts.saveOk} disk=${topicFile !== null} searchHit=${mock.facts.searchHit}`
  return { asserts, evidence }
}

// ---------------------------------------------------------------------------
// Leg plumbing + result contract
// ---------------------------------------------------------------------------

const LEGS = [
  { short: 'llm-stats', plugin: '@aiwayds/dsh-llm-stats', drove: 'mock-LLM 计费轮 + /llm-stats 命令面 + ledger 对账', grade: 'A', run: legLlmStats },
  { short: 'dcp', plugin: '@aiwayds/dsh-dcp', drove: '/dcp 与 /dcp status 命令面', grade: 'A', run: legDcp },
  { short: 'cron', plugin: '@aiwayds/dsh-cron', drove: 'mock-LLM 调 cron_create/cron_report + tick 真触发 + /cron 命令面', grade: 'A', run: legCron },
  { short: 'workflow', plugin: '@aiwayds/dsh-workflow', drove: '/workflow run --wait + run-store 落盘', grade: 'A', run: legWorkflow },
  { short: 'topics-memory', plugin: '@aiwayds/dsh-topics-memory', drove: 'mock-LLM 调 topic_save/topic_search + autoInject', grade: 'A', run: legTopics },
]

async function runOneLeg(leg, baseProfileDir) {
  const t0 = Date.now()
  log(`leg ${leg.short}: fresh clone + boot`)
  const scratch = makeLegScratch(leg.short, baseProfileDir)
  if (leg.short === 'workflow') seedRosterAgent(scratch.home)
  const mock = new MockLlm()
  const evidenceDir = join(EVIDENCE_ROOT, leg.short)
  rmSync(evidenceDir, { recursive: true, force: true })
  mkdirSync(evidenceDir, { recursive: true })

  let client = null
  let outcome = { asserts: [], evidence: 'leg did not run' }
  let crashed = null
  try {
    await mock.start()
    patchMockBaseUrl(scratch.profileDir, mock.port)
    client = new HostClient({ home: scratch.home, cwd: scratch.ws })
    if (!(await client.boot())) throw new Error(`host boot handshake failed: ${client.stderrTail.slice(-300)}`)
    const sessionId = await openSession(client)
    log(`leg ${leg.short}: session ${sessionId.slice(0, 8)}… mock :${mock.port}`)
    outcome = await leg.run({ client, mock, sessionId, home: scratch.home, ws: scratch.ws, profileDir: scratch.profileDir })
  } catch (error) {
    crashed = error instanceof Error ? error.message : String(error)
    outcome.asserts.push(check('leg-crashed', false, crashed))
    outcome.evidence = `leg crashed: ${crashed.slice(0, 200)}`
  } finally {
    if (client !== null) await client.close()
    await mock.stop()
  }

  // Evidence artifacts (bounded).
  writeFileSync(join(evidenceDir, 'evidence.json'), JSON.stringify({
    leg: leg.short,
    facts: mock.facts,
    asserts: outcome.asserts,
    crashed,
    requests: mock.requests.slice(-40),
    stderrTail: client?.stderrTail ?? '',
  }, null, 2))

  const passed = outcome.asserts.length > 0 && outcome.asserts.every((a) => a.ok)
  log(`leg ${leg.short}: ${passed ? 'PASS' : 'FAIL'} (${outcome.asserts.filter((a) => a.ok).length}/${outcome.asserts.length} asserts, ${Math.round((Date.now() - t0) / 1000)}s)`)
  return { leg, ...outcome, passed }
}

async function main() {
  const only = arg('leg')
  assertDshCli()
  const baseProfileDir = await ensureCompBase()
  mkdirSync(EVIDENCE_ROOT, { recursive: true })

  const selected = LEGS.filter((l) => only === undefined || l.short === only)
  if (selected.length === 0) {
    console.error(`comp-l2-b1: unknown --leg "${only}" (known: ${LEGS.map((l) => l.short).join(', ')})`)
    process.exit(2)
  }

  const legs = []
  for (const leg of selected) {
    const outcome = await runOneLeg(leg, baseProfileDir)
    legs.push({
      plugin: leg.plugin,
      grade: leg.grade,
      drove: leg.drove,
      mode: '真宿主+离线',
      passed: outcome.passed,
      evidence: outcome.evidence.slice(0, 300),
      asserts: outcome.asserts,
    })
  }

  const pass = legs.filter((r) => r.passed).length
  const fail = legs.length - pass
  const result = { batch: 'b1', legs, pass, fail, generatedAt: new Date().toISOString() }
  mkdirSync(dirname(RESULT_PATH), { recursive: true })
  writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2))
  log(`result: ${pass}/${legs.length} pass -> ${RESULT_PATH}`)
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error(`comp-l2-b1: fatal ${error?.stack ?? error}`)
  process.exit(2)
})
