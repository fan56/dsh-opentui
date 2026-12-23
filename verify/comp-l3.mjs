#!/usr/bin/env node
// WP5 (testpar-01 §3.3) — comp-L3 flow-level legs, six representative companions.
//
//   node verify/comp-l3.mjs [--flow orchestrator|cron|workflow|dcp|model-sync|ask-tui] [--no-seed]
//
// Unified contract (same shape as the L2 batches):
//   floor preflight -> comp-base profile at /tmp/comp-l3-base -> per-leg
//   independent clone -> boot -> drive -> assert real state evolution -> reap.
// Result JSON: .proof/testpar-01/comp-l3-result.json
//   { generatedAt, base, flows:[{plugin, level, steps:[{step, ok, detail}],
//     passed, evidence}], pass, fail }
// Exit codes: 0 all green / 1 any flow failed / 2 environment missing (NOT RUN).
//
// Flow-level depth (deeper than the b1/b3 single-command legs): every leg is a
// multi-step interaction with state-evolution assertions, driven over the real
// stdio bridge (session.create/prompt/wait + commands/execute wire face) with a
// local scripted LLM stub. Every assertion lands on real evolved state —
// projected events, tool results, run-store files, store JSON — never on
// "the command did not error".
//
// Offline discipline: the stub LLM is 127.0.0.1-only; the boot env is sanitized
// (no credential-shaped vars can reach plugin env fallbacks); the orchestrator
// UpgradeService (registry.npmjs.org touchpoint) is never invoked — the leg
// never opens the upgrade RPC path, and no leg calls a network-bearing command.
// model-sync is B-level by companion-seams.md: its catalog source (pi.dev) is
// hardcoded and NOT injectable, so the leg asserts the real offline
// credential-gate sync path + the picker supply face, and says so.

import { spawn, spawnSync } from 'node:child_process'
import http from 'node:http'
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { DEFAULT_PROFILE } from '../packages/shell/scripts/lib/profile-name.mjs'
import { buildCompBaseProfile, compBaseProfileDir, companionFloorTable, offFloorCompanions, preflightFloors } from './lib/comp-base.mjs'
import { cloneProfile } from './lib/comp-clone.mjs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PROOF_DIR = join(REPO, '.proof', 'testpar-01')
const RESULT_PATH = join(PROOF_DIR, 'comp-l3-result.json')
const BASE_HOME = process.env.COMP_L3_BASE_HOME || '/tmp/comp-l3-base/home'
const SCRATCH_ROOT = '/tmp'

// ---- wall-clock discipline: every window derives from these constants -------
const STUB_PORT_POLL_MS = 100
const BOOT_MS = 20_000
const REPLY_MS = 20_000
const TURN_WAIT_MS = 90_000
const COMMAND_MS = 120_000
const FIRE_WAIT_MS = 120_000
const REAP_WAIT_MS = 5_000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---- ask-tui leg: private tmux socket + bounded TUI polling (U2/U3/U4) ----
const ASK_COLS = 120
const ASK_ROWS = 34
const ASK_SOCK = `testpar-ask-${process.pid}`
const ASK_SESSION = `ask-tui-${process.pid}`
const ASK_POLL_MS = 250
const ASK_BOOT_MS = 60_000
const ASK_RENDER_MS = 45_000
const ASK_KEY_MS = 12_000
const ASK_CLOSE_MS = 15_000
const ASK_LOOP_MS = 30_000
const ASK_JOURNAL_MS = 20_000
const ASK_PROMPT = 'E2E_ASK_TUI_PROMPT_9F3A pick a route for the scratch probe'
const ASK_QUESTION = 'E2E_ASK_TUI_QUESTION_7C21 which route should the probe use'
const ASK_OPT_A = 'E2E_ASK_TUI_OPT_ALPHA_4D8B'
const ASK_OPT_B = 'E2E_ASK_TUI_OPT_BETA_6E2F'
const ASK_DONE = 'E2E_ASK_TUI_DONE_1A9C'
// Overlay anchors accept BOTH locale faces (issue #77): the lang:'en' pin
// below makes en canonical, but a degraded locale still paints the zh-CN
// table (`确认回答`, `确认并发送`, `输入自定义答案…`) — accepting both keeps
// the positive render check and the negative closed check honest either way.
const ASK_OVERLAY = /Question\s*\(|Review answers|Submit answers|Type something\.|输入自定义答案|确认回答|确认并发送/
// Panel-only anchors: the transcript echoes the tool arguments (and 120 cols
// truncates that echo), so a bare marker is NOT proof the ask panel was drawn.
// The numbered option rows and the navigation footer exist only in the overlay.
const ASK_PANEL_NAV = /1-9 (?:pick|选择)/
const ASK_PANEL_NAV_LABEL = '1-9 pick | 1-9 选择'
const askPanelRow = (n, opt) => `${n}. ${opt}`
// (issue #77) The tmux socket dir is platform-dependent (Linux: /tmp/tmux-<uid>,
// macOS: /private/tmp/tmux-<uid>) and must never be hardcoded with a uid. The
// live dir is resolved from tmux itself (`#{socket_path}`) once our private
// server is up; these uid-derived candidates are the fallback for a cleanup
// that runs before any server ever existed.
const askSockDirCandidates = () => {
  const uid = process.getuid?.()
  return uid === undefined ? [] : [`/tmp/tmux-${uid}`, `/private/tmp/tmux-${uid}`]
}
const ASK_STUB_LOG = join(SCRATCH_ROOT, 'comp-l3-ask-tui-stub-requests.jsonl')
// Set by the ask-tui leg only; consumed by makeFlow for per-step timing and by
// main to turn a missing preflight dependency into NOT RUN (exit 2).
let askLegStartMs = 0
let askNotRun = ''

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : def
}
const ONLY_FLOW = arg('flow', '')
const NO_SEED = process.argv.includes('--no-seed')

const log = (msg) => process.stdout.write(`comp-l3: ${msg}\n`)

// ---------------------------------------------------------------------------
// Sanitized boot env: HOME pinned to the leg home (models-store homedir seam),
// credential-shaped shell vars stripped (plugins fall back to process.env),
// placeholder key only for the fake route's apiKeyEnv reference.
// ---------------------------------------------------------------------------
function legEnv(home) {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/opt/homebrew/bin',
    HOME: home,
    DSH_HOME: home,
    DSH_OPENTUI_BRIDGE_STDIO: '1',
    DSH_FAKE_API_KEY: 'comp-l3-placeholder-not-a-secret',
    TMPDIR: process.env.TMPDIR ?? '/tmp',
    LANG: process.env.LANG ?? 'en_US.UTF-8',
    TERM: 'dumb',
  }
}

// ---------------------------------------------------------------------------
// Local scripted LLM stub (OpenAI-compatible chat/completions, SSE + JSON).
// Phase keying: the text of the LAST user message decides the script; repeated
// requests within the same user turn are counted so "call a tool" happens on
// the first request and "end the turn in text" afterwards. Orchestrator turns
// are keyed on the forwarded model id + handoff presence instead (the loop
// injects its own notices as user messages).
// ---------------------------------------------------------------------------
async function createStubLlm({ label }) {
  const requests = []
  let requestSeq = 0
  const turnCounts = new Map()

  const lastUserTextOf = (messages) => {
    if (!Array.isArray(messages)) return ''
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]
      if (m?.role !== 'user') continue
      const c = m.content
      if (typeof c === 'string') return c
      if (Array.isArray(c)) return c.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n')
    }
    return ''
  }
  const allUserTextOf = (messages) => {
    if (!Array.isArray(messages)) return ''
    return messages.filter((m) => m?.role === 'user').map((m) => {
      const c = m.content
      return typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n') : ''
    }).join('\n')
  }
  const hasToolResult = (bodyText) => bodyText.includes('"role":"tool"') || bodyText.includes('"role": "tool"')

  function decidePhase(body) {
    const bodyText = JSON.stringify(body)
    const model = typeof body?.model === 'string' ? body.model : ''
    // The host appends its own user-role messages (skills system-reminder,
    // env context) AFTER the driver's prompt, so markers are matched across
    // ALL user messages — the newest first where it matters.
    const allUser = allUserTextOf(body?.messages)
    // Orchestrator leg: the loop forwards the real route per role. The
    // session-title auxiliary call is a bare [system,user] request and must
    // get plain text. Real planner turns: the first gets the handoff tool
    // call, later ones (post-executor review) close in text — the handoff
    // tool name in bodyText is NOT usable as the boundary because the
    // planner's tools schema itself carries orchestrator_handoff.
    if (model === 'demo-planner' || model === 'demo-executor') {
      const msgCount = Array.isArray(body?.messages) ? body.messages.length : 0
      if (msgCount <= 2) return { phase: 'orch-title', record: { seq: ++requestSeq, kind: 'orchestrator-title', model } }
      const key = `orch-planner:${body?.model ?? ''}`
      const n = (turnCounts.get(key) ?? 0) + 1
      turnCounts.set(key, n)
      if (model === 'demo-executor') return { phase: 'orch-exec', record: { seq: ++requestSeq, kind: 'orchestrator-exec', model, n } }
      return { phase: n === 1 ? 'orch-plan' : 'orch-review', record: { seq: ++requestSeq, kind: 'orchestrator-plan', model, n } }
    }
    // Workflow subagent steps (single text reply each, no tools).
    if (allUser.includes('E2E-WF-STEP-ONE')) return { phase: 'wf-one', record: { seq: ++requestSeq, kind: 'workflow', step: 'one' } }
    if (allUser.includes('E2E-WF-STEP-TWO')) return { phase: 'wf-two', record: { seq: ++requestSeq, kind: 'workflow', step: 'two' } }
    // Driver turn markers: the marker only enters the conversation when the
    // driver sent that turn, and the first request of the turn gets the tool
    // call, later replays (tool result now present) the closing text.
    // Driver markers are unique per leg turn (suffix A1/B2/C3/D4). The ACTIVE
    // turn's marker is the one whose LAST occurrence sits latest in the
    // conversation (history replays older markers into every later request,
    // so first-match order cannot discriminate).
    const markerTable = [
      ['E2E_CRON_CREATE_A1', 'cron-create'],
      ['E2E_CRON_LIST_B2', 'cron-list'],
      ['E2E_CRON_DEL_C3', 'cron-delete'],
      ['E2E_CRON_LIST_D4', 'cron-list'],
      ['E2E_CRON_CREATE_E5', 'cron-create'],
      ['E2E_CRON_DEL_F6', 'cron-delete'],
      ['[CRON FIRE]', 'cron-fire'],
    ]
    let best = undefined
    let bestAt = -1
    for (const entry of markerTable) {
      const at = allUser.lastIndexOf(entry[0])
      if (at > bestAt) {
        bestAt = at
        best = entry
      }
    }
    if (best !== undefined && bestAt >= 0) {
      const key = `${best[0]}:${body?.model ?? ''}`
      const n = (turnCounts.get(key) ?? 0) + 1
      turnCounts.set(key, n)
      if (best[1] === 'cron-fire') {
        // The framing rides the user text with REAL quotes; bodyText (a JSON
        // stringify of the request) escapes them, so extract from allUser.
        const task = /task_id_json:\s*"([^"]+)"/.exec(allUser)?.[1] ?? ''
        const fire = /fire_id_json:\s*"([^"]+)"/.exec(allUser)?.[1] ?? ''
        return { phase: n === 1 ? 'cron-fire-report' : 'cron-fire-text', record: { seq: ++requestSeq, kind: 'cron-fire', task, fire, n }, task, fire }
      }
      if (best[1] === 'cron-delete') {
        const task = /delete task ([a-f0-9]{8})/.exec(allUser)?.[1] ?? ''
        return { phase: n === 1 ? `${best[1]}-call` : `${best[1]}-text`, record: { seq: ++requestSeq, kind: best[1], n }, task }
      }
      return { phase: n === 1 ? `${best[1]}-call` : `${best[1]}-text`, record: { seq: ++requestSeq, kind: best[1], n } }
    }
    if (allUser.includes('E2E_DCP_FILL')) return { phase: 'dcp-fill', record: { seq: ++requestSeq, kind: 'dcp' } }
    return { phase: 'ignore', record: { seq: ++requestSeq, kind: 'ignore' } }
  }

  const chunk = (delta, finish) => JSON.stringify({
    id: `chatcmpl-l3-${++requestSeq}`,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'comp-l3-stub',
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
  })
  const usageChunk = () => JSON.stringify({
    id: `chatcmpl-l3-${++requestSeq}`,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'comp-l3-stub',
    choices: [],
    usage: { prompt_tokens: 64, completion_tokens: 24, total_tokens: 88 },
  })

  const toolCall = (name, args) => ({
    tool_calls: [{ id: `call-l3-${++requestSeq}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  })
  const finishFor = { 'orch-plan': 'tool_calls', 'cron-create-call': 'tool_calls', 'cron-list-call': 'tool_calls', 'cron-delete-call': 'tool_calls', 'cron-fire-report': 'tool_calls' }

  function scriptedReply(phase, ctx) {
    switch (phase) {
      case 'orch-plan':
        return { delta: toolCall('orchestrator_handoff', { plan: '# E2E-ORCH-PLAN\n1. The executor confirms the route flip by replying E2E-ORCH-EXEC-DONE.' }), stopText: null }
      case 'orch-exec':
        return { delta: { role: 'assistant', content: 'E2E-ORCH-EXEC-DONE — executor route observed.' }, stopText: null }
      case 'orch-title':
        return { delta: { role: 'assistant', content: 'comp-l3 orchestrator session' }, stopText: null }
      case 'orch-review':
        return { delta: { role: 'assistant', content: 'E2E-ORCH-REVIEW-DONE — planner route observed again, no further handoff.' }, stopText: null }
      case 'wf-one':
        return { delta: { role: 'assistant', content: 'E2E-WF-STEP-ONE-DONE' }, stopText: null }
      case 'wf-two':
        return { delta: { role: 'assistant', content: 'E2E-WF-STEP-TWO-DONE' }, stopText: null }
      case 'cron-create-call':
        return { delta: toolCall('cron_create', { prompt: 'E2E-CRON-FIRE: confirm this fire landed and call cron_report.', every_seconds: 60, recurring: false, attach: 'creator', execution_mode: 'self' }) }
      case 'cron-list-call':
        return { delta: toolCall('cron_list', {}) }
      case 'cron-delete-call': {
        const id = ctx?.task ?? ''
        return { delta: toolCall('cron_delete', { id }) }
      }
      case 'cron-fire-report': {
        const args = { task_id: ctx?.task ?? '', fire_id: ctx?.fire ?? '', status: 'completed', summary: `E2E-CRON-FIRE-REPORTED ${ctx?.task ?? ''}` }
        return { delta: toolCall('cron_report', args) }
      }
      case 'dcp-fill':
        return {
          delta: {
            role: 'assistant',
            content: `${ctx?.fillText ?? 'E2E_DCP_FILL body'} — ran ` + 'pnpm install --frozen-lockfile' + ' and wrote /tmp/comp-l3-dcp-probe.txt; error paths checked: none failed.',
          },
        }
      default:
        return { delta: { role: 'assistant', content: `comp-l3 stub: phase ${phase} acknowledged.` } }
    }
  }

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('ok')
      return
    }
    if (req.method === 'GET' && req.url === '/_obs') {
      // Driver-facing observation: every chat request the host actually sent,
      // with the assistant tool calls and tool results carried in the wire
      // history (the journal face only serves assistant records to session.wait).
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(requests))
      return
    }
    const isChat = req.method === 'POST' && (req.url === '/chat/completions' || req.url === '/v1/chat/completions')
    if (!isChat) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `no route ${req.method} ${req.url}` } }))
      return
    }
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let body
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'bad json' } }))
        return
      }
      const { phase, record, task, fire } = decidePhase(body)
      const lastUserHead = lastUserTextOf(body?.messages).slice(0, 240).replace(/\s+/g, ' ')
      // Wire-history observation: assistant tool calls + tool results replayed
      // in this request's message list.
      const toolCalls = []
      const toolResults = []
      for (const m of Array.isArray(body?.messages) ? body.messages : []) {
        if (m?.role === 'assistant' && Array.isArray(m.tool_calls)) {
          for (const c of m.tool_calls) {
            toolCalls.push({ name: c?.function?.name ?? '', arguments: typeof c?.function?.arguments === 'string' ? c.function.arguments : '' })
          }
        }
        if (m?.role === 'tool') {
          const c = m.content
          toolResults.push(typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n') : '')
        }
      }
      requests.push({ at: new Date().toISOString(), phase, model: body?.model ?? '', task, fire, record, toolCalls, toolResults })
      try {
        appendFileSync(join(SCRATCH_ROOT, `comp-l3-${label}-stub.jsonl`), JSON.stringify({ at: new Date().toISOString(), phase, model: body?.model ?? '', roles: (body?.messages ?? []).map((m) => m?.role), lastUserHead, toolCalls, fireTask: task, fireFire: fire, toolResults: toolResults.map((t) => t.slice(0, 200)) }) + '\n')
      } catch { /* diagnostics only */ }
      const wantsUsage = JSON.stringify(body).includes('include_usage')
      const stream = JSON.stringify(body).includes('"stream":true') || JSON.stringify(body).includes('"stream": true')
      const scripted = scriptedReply(phase, { task, fire, fillText: lastUserTextOf(body?.messages).slice(0, 600) })
      const finish = finishFor[phase] ?? 'stop'
      if (!stream) {
        const message = scripted.delta.tool_calls !== undefined
          ? { tool_calls: scripted.delta.tool_calls }
          : { content: scripted.delta.content }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          id: `chatcmpl-l3-${++requestSeq}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'comp-l3-stub',
          choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finish }],
          usage: { prompt_tokens: 64, completion_tokens: 24, total_tokens: 88 },
        }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' })
      res.write(`data: ${chunk(scripted.delta, finish)}\n\n`)
      if (wantsUsage) res.write(`data: ${usageChunk()}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
    req.on('error', () => res.destroy())
  })

  const port = await new Promise((resolvePort, rejectPort) => {
    server.once('error', rejectPort)
    server.listen(0, '127.0.0.1', () => resolvePort(server.address().port))
  })
  return { server, port, requests, label, close: () => new Promise((r) => server.close(() => r())) }
}

// ---------------------------------------------------------------------------
// Bridge host driver: one `dsh --profile` child per leg, NDJSON wire.
// ---------------------------------------------------------------------------
class BridgeHost {
  constructor({ home, workspace, stubPort, logPath }) {
    this.home = home
    this.stderrTail = ''
    this.events = []
    this.replies = new Map()
    this.stdoutBuf = ''
    this.nextId = 1
    this.child = spawn('dsh', ['--profile', DEFAULT_PROFILE], {
      cwd: workspace,
      env: legEnv(home),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.logPath = logPath
    writeFileSync(logPath, '')
    this.child.stdout.on('data', (c) => {
      this.stdoutBuf += c.toString()
      let nl
      while ((nl = this.stdoutBuf.indexOf('\n')) >= 0) {
        const line = this.stdoutBuf.slice(0, nl).trim()
        this.stdoutBuf = this.stdoutBuf.slice(nl + 1)
        if (!line.startsWith('{')) continue
        let frame
        try { frame = JSON.parse(line) } catch { continue }
        appendFileSync(logPath, line + '\n')
        if ('id' in frame) this.replies.set(String(frame.id), frame)
        else this.events.push(frame)
      }
    })
    this.child.stderr.on('data', (c) => { this.stderrTail = (this.stderrTail + c.toString()).slice(-4000) })
  }

  async waitReply(id, ms) {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if (this.replies.has(String(id))) return this.replies.get(String(id))
      await sleep(STUB_PORT_POLL_MS)
    }
    return undefined
  }

  async request(method, params = {}, ms = REPLY_MS) {
    const id = this.nextId++
    this.child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
    return this.waitReply(id, ms)
  }

  /** Frames of one stdout event type ({type, payload} lines). */
  eventsOf(type) {
    return this.events.filter((e) => e?.type === type).map((e) => e.payload ?? {})
  }

  /** Answer one docked ask panel (ask.response wire face, ADR-0011 §5). */
  answerAsk(eventId, answers) {
    this.child.stdin.write(JSON.stringify({ id: this.nextId++, method: 'ask.response', params: { eventId, kind: 'questions', answers } }) + '\n')
  }

  /**
   * Background dock-answerer: while the wrapped fn runs, every open
   * ask.request panel is answered with its FIRST option per question (the
   * real dock answer path — the panel the TUI would paint, answered over the
   * wire). Returns {result, answered}.
   */
  async autoAnswer(fn) {
    const answered = []
    let active = true
    const tick = () => {
      for (const p of this.eventsOf('ask.request')) {
        if (typeof p?.eventId !== 'string' || answered.includes(p.eventId)) continue
        answered.push(p.eventId)
        const answers = (Array.isArray(p.questions) ? p.questions : []).map((q) => ({
          id: q.id,
          selected: [Array.isArray(q.options) && q.options.length > 0 ? String(q.options[0]?.label ?? '') : ''],
        }))
        this.answerAsk(p.eventId, answers)
      }
    }
    const loop = (async () => {
      while (active) {
        tick()
        await sleep(300)
      }
      tick()
    })()
    try {
      const result = await fn()
      return { result, answered: answered.length }
    } finally {
      active = false
      await loop
    }
  }

  async reap() {
    try { this.child.kill('SIGTERM') } catch { /* dead */ }
    await Promise.race([
      new Promise((r) => this.child.once('exit', r)),
      sleep(REAP_WAIT_MS).then(() => { try { this.child.kill('SIGKILL') } catch { /* dead */ } }),
    ])
    return this.child.exitCode
  }
}

const unwrap = (raw) => (raw !== null && typeof raw === 'object' && Object.prototype.hasOwnProperty.call(raw, 'value') ? raw.value : raw)

// ---- session wire helpers ---------------------------------------------------
async function sessionCreate(host) {
  // session.OPEN (not session.create): the bridge forwards journal/projected
  // events only for its BOUND session, and session.open{mode:new} is what
  // binds. session.create would make a side session the orchestrator-events
  // relay never tracks.
  const reply = await host.request('session.open', { mode: 'new' })
  const value = unwrap(reply?.result) ?? reply?.result ?? {}
  const sessionId = typeof value?.sessionId === 'string' ? value.sessionId : ''
  return { sessionId, reply }
}
async function sessionPrompt(host, sessionId, text) {
  return host.request('session.prompt', {
    request: { requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text }] },
  })
}
async function sessionWait(host, sessionId, timeoutMs) {
  const reply = await host.request('session.wait', { request: { sessionId, timeoutMs, maxMessages: 80 } }, timeoutMs + REPLY_MS)
  // The wire frame is {id, ok, result:{reason, output:{records}}} — unwrap the
  // result value (the generic arm's {value} wrap passes through too).
  return unwrap(reply?.result) ?? reply?.result ?? {}
}
/** Chronological {type, data} session records from a session.wait reply. */
function recordsOf(waited) {
  const out = waited?.output?.records
  const records = Array.isArray(out) ? out : []
  return records
    .map((r) => ({ type: r?.event?.type, data: r?.event?.data ?? {} }))
    .filter((r) => typeof r.type === 'string')
    .reverse()
}
function assistantTextsOf(records) {
  return records
    .filter((r) => r.type === 'assistant/message')
    .map((r) => {
      const content = r.data?.message?.content
      if (!Array.isArray(content)) return ''
      return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
    })
    .filter((t) => t !== '')
}
/** Tool results as {name, callId, text} — the tool/call row joined to its result. */
function toolResultsOf(records) {
  const calls = new Map()
  for (const r of records) {
    if (r.type === 'tool/call' && typeof r.data?.name === 'string') {
      calls.set(String(r.data.callId ?? ''), r.data.name)
    }
  }
  const results = []
  for (const r of records) {
    if (r.type !== 'tool/result') continue
    const callId = String(r.data?.message?.toolCallId ?? r.data?.toolCallId ?? '')
    const content = r.data?.message?.content
    const text = Array.isArray(content)
      ? content.filter((b) => typeof b?.text === 'string').map((b) => b.text).join('\n')
      : typeof content === 'string' ? content : JSON.stringify(r.data ?? {})
    results.push({ name: calls.get(callId) ?? '', callId, text })
  }
  return results
}
/** Run one user turn: prompt + bounded wait. Returns {records, texts, reply}. */
async function runTurn(host, sessionId, text, timeoutMs = TURN_WAIT_MS) {
  const accepted = await sessionPrompt(host, sessionId, text)
  const waited = await sessionWait(host, sessionId, timeoutMs)
  const records = recordsOf(waited)
  return { accepted, waited, records, texts: assistantTextsOf(records), tools: toolResultsOf(records) }
}
async function executeCommand(host, sessionId, line, ms = COMMAND_MS) {
  // DOT wire names: the installed host's generic arm serves commands.execute /
  // commands.list (comp-surface.mjs precedent); the slash-form ids answer
  // UNSUPPORTED over the bridge stdio face.
  const reply = await host.request('commands.execute', { agentId: sessionId, line, submittedAttachments: [] }, ms)
  const value = unwrap(reply?.result) ?? reply?.result ?? {}
  const result = value?.result ?? value ?? {}
  return { reply, text: typeof result?.text === 'string' ? result.text : JSON.stringify(result) }
}
async function listCommands(host, sessionId) {
  const reply = await host.request('commands.list', { agentId: sessionId })
  const value = unwrap(reply?.result) ?? reply?.result ?? []
  const rows = Array.isArray(value) ? value : []
  return rows.map((r) => (typeof r?.name === 'string' ? r.name : '')).filter((n) => n !== '')
}
/** Poll the leg stub's /_obs until `pred` sees what it needs (bounded). */
async function stubObserve(stub, pred, { timeoutMs = 30_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const obs = await fetch(`http://127.0.0.1:${stub.port}/_obs`).then((r) => r.json()).catch(() => [])
    const hit = pred(Array.isArray(obs) ? obs : [])
    if (hit !== undefined && hit !== false) return hit
    await sleep(500)
  }
  return undefined
}

// ---------------------------------------------------------------------------
// comp-base: floor preflight, then /tmp/comp-l3-base (seeded from the WP3a
// base when its floors still match, else built fresh by the real provisioner).
// ---------------------------------------------------------------------------
async function ensureCompBase() {
  const floors = companionFloorTable()
  // Empty floor table (catalog drift) would make the predicate vacuously
  // reusable — caller exits 2 on !ok (NOT RUN), never reuse.
  if (floors.length === 0) return { ok: false, stage: 'floor-table-empty' }
  log(`preflight: ${floors.length} floors against the registry`)
  let pre = await preflightFloors(floors)
  if (pre.absent.length > 0) {
    // One bounded retry: transient registry slowness must not read as an
    // absent release; genuinely absent floors stay absent and fail loud.
    log(`preflight: ${pre.absent.length} absent/timeout — retrying once`)
    await sleep(3_000)
    pre = await preflightFloors(floors.filter((f) => pre.absent.some((a) => a.pkg === f.pkg)))
    if (pre.absent.length > 0) {
      return { ok: false, stage: 'preflight', absent: pre.absent }
    }
    pre = { present: floors.map((f) => ({ ...f })), absent: [] }
  }
  const baseProfileDir = compBaseProfileDir(BASE_HOME)
  const seedOk = !NO_SEED && existsSync(join('/tmp/comp-wp3a/home/profiles', DEFAULT_PROFILE, 'package.json'))
  if (seedOk) {
    try {
      const src = join('/tmp/comp-wp3a/home/profiles', DEFAULT_PROFILE)
      // Seed = clone the WP3a base profile, then verify every floor's readback.
      const report = cloneProfile(src, baseProfileDir, { pathRewrite: [{ from: '/tmp/comp-wp3a/home', to: BASE_HOME }] })
      const failed = offFloorCompanions(baseProfileDir, pre.present)
        .map((m) => `${m.pkg}: ${m.landed ?? 'absent'} != ${m.floor}`)
      if (failed.length === 0) {
        log(`base: seeded from /tmp/comp-wp3a (floors verified ${pre.present.length}/${pre.present.length}, ${report.binSymlinks.total} .bin links)`)
        return { ok: true, provenance: `seeded:/tmp/comp-wp3a`, profileDir: baseProfileDir, installed: pre.present.length }
      }
      log(`base seed rejected: ${failed.join('; ')} — building fresh`)
    } catch (error) {
      log(`base seed failed (${error.message}) — building fresh`)
    }
  }
  const built = await buildCompBaseProfile({ home: BASE_HOME, repo: REPO, onLog: log })
  if (!built.ok) {
    return { ok: false, stage: built.stage ?? 'build', detail: JSON.stringify(built.failed ?? built).slice(0, 2000) }
  }
  log(`base: built fresh (${built.installed.length} pinned, ${built.failed.length} failed)`)
  return { ok: true, provenance: 'built:fresh', profileDir: baseProfileDir, installed: built.installed.length }
}

// ---------------------------------------------------------------------------
// Per-leg clone + injection.
// ---------------------------------------------------------------------------
function cloneLegHome(legName) {
  const legHome = join(SCRATCH_ROOT, `comp-l3-${legName}-home`)
  const profileDir = compBaseProfileDir(BASE_HOME)
  cloneProfile(profileDir, compBaseProfileDir(legHome), { pathRewrite: [{ from: BASE_HOME, to: legHome }], onLog: (m) => log(`clone[${legName}]: ${m}`) })
  return { legHome, legProfileDir: compBaseProfileDir(legHome) }
}

/** Split the profile patch into top-level blocks at `^- ` boundaries. */
function patchBlocks(text) {
  const lines = text.split('\n')
  const blocks = []
  let current = null
  for (const line of lines) {
    if (/^- /.test(line)) {
      if (current) blocks.push(current)
      current = [line]
    } else if (current) current.push(line)
  }
  if (current) blocks.push(current)
  return blocks
}

/** Rewrite the model route: drop llm-pi-ai/agent-default-model blocks, prepend
 *  the fake-gw route (setup-home.mjs shape), append leg config inserts.
 *  `defaultModel` names the session default route: 'demo-1' for plain legs, or
 *  the orchestrator virtual model for the orchestrator leg (the bridge boot
 *  path does not read the workspace overlay, so the profile row is the pin). */
function injectLegPatch(legProfileDir, stubPort, inserts, defaultModel = { provider: 'fake-gw', model: 'demo-1' }) {
  const patchPath = join(legProfileDir, 'cordis.patch.yml')
  const text = readFileSync(patchPath, 'utf8')
  const kept = patchBlocks(text)
    .filter((b) => !/^- id: (llm-pi-ai|agent-default-model)\s*$/.test(b[0]))
    .map((b) => b.join('\n').replace(/\n+$/, ''))
    .join('\n')
  const modelRow = (id) => [
    `          - id: ${id}`,
    `            name: ${id}`,
    '            contextWindow: 65536',
    '            maxTokens: 8192',
    '            input:',
    '              - text',
  ].join('\n')
  const route = [
    '# comp-L3 scratch route — provider fake-gw points at the leg stub.',
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    '      fake-gw:',
    '        apiKeyEnv: DSH_FAKE_API_KEY',
    '        displayName: comp-L3 Fake Gateway',
    '        api: openai-completions',
    `        baseURL: http://127.0.0.1:${stubPort}/v1`,
    '        models:',
    modelRow('demo-1'),
    modelRow('demo-planner'),
    modelRow('demo-executor'),
    '',
    '- id: agent-default-model',
    '  name: "@deepseek-ai/dsh-agent-default-model"',
    '  config:',
    `    provider: ${defaultModel.provider}`,
    `    model: ${defaultModel.model}`,
  ].join('\n')
  const tail = inserts.length > 0 ? `\n${inserts.join('\n')}\n` : '\n'
  writeFileSync(patchPath, `${route}\n${kept}\n${tail}`)
}

function injectModelsStore(legHome, extraIds = []) {
  const model = (id, name) => ({ id, name: name ?? id, api: 'openai-completions', provider: 'fake-gw', baseUrl: 'http://127.0.0.1:0/v1', reasoning: true, input: ['text'] })
  const models = [model('demo-1', 'comp-L3 Demo 1'), model('demo-planner'), model('demo-executor'), ...extraIds.map((id) => model(id))]
  writeFileSync(join(legHome, 'models-store.json'), JSON.stringify({
    'fake-gw': { models, checkedAt: 0, lastModified: 0, etag: '"comp-l3"' },
  }, null, 2) + '\n')
}

function injectWorkspace(legName, legHome, modelLine = 'model:\n  provider: fake-gw\n  model: demo-1\n') {
  const ws = join(SCRATCH_ROOT, `comp-l3-${legName}-ws`)
  rmSync(ws, { recursive: true, force: true })
  mkdirSync(join(ws, '.dsh'), { recursive: true })
  writeFileSync(join(ws, '.dsh', 'config.yml'), modelLine)
  return ws
}

// ---------------------------------------------------------------------------
// Step recorder + leg runner.
// ---------------------------------------------------------------------------
function makeFlow(plugin, level) {
  const steps = []
  const evidence = {}
  let prevStepAt = 0
  return {
    plugin,
    level,
    steps,
    evidence,
    passed: false,
    step(name, ok, detail) {
      if (plugin === 'ask-tui') {
        const now = Date.now()
        const since = prevStepAt === 0 ? (askLegStartMs > 0 ? now - askLegStartMs : 0) : now - prevStepAt
        prevStepAt = now
        ;(evidence.stepMs ??= []).push({ step: name, ms: since })
      }
      steps.push({ step: name, ok: ok === true, detail: String(detail).slice(0, 600) })
      log(`${plugin}: ${ok === true ? 'PASS' : 'FAIL'} — ${name} (${String(detail).slice(0, 160)})`)
      return ok === true
    },
  }
}

async function withLegHost({ legName, flow, stub, inserts, extraStoreIds = [], prepareWorkspace, defaultModel }, drive) {
  const { legHome, legProfileDir } = cloneLegHome(legName)
  injectLegPatch(legProfileDir, stub.port, inserts, defaultModel)
  injectModelsStore(legHome, extraStoreIds)
  const workspace = injectWorkspace(legName, legHome)
  if (prepareWorkspace) prepareWorkspace({ workspace, legHome })
  const host = new BridgeHost({
    home: legHome,
    workspace,
    stubPort: stub.port,
    logPath: join(SCRATCH_ROOT, `comp-l3-${legName}-bridge.jsonl`),
  })
  try {
    const hello = await host.request('bridge.hello', { protocolVersion: 1 }, BOOT_MS)
    const booted = hello?.ok === true
    flow.step('boot: clone boots and answers bridge.hello', booted,
      booted ? `home=${legHome} profile=${DEFAULT_PROFILE}` : `no hello reply; stderr=${host.stderrTail.slice(-200)}`)
    if (!booted) return
    flow.evidence.home = legHome
    flow.evidence.workspace = workspace
    flow.evidence.stubPort = stub.port
    flow.evidence.bridgeLog = join(SCRATCH_ROOT, `comp-l3-${legName}-bridge.jsonl`)
    await drive(host, { workspace, legHome })
  } finally {
    flow.evidence.hostExit = await host.reap()
  }
}

// ---------------------------------------------------------------------------
// Leg 1 — orchestrator: mock-llm dual route -> /orchestrator virtual model ->
// role switch -> dock/event projection evolves -> phase advances.
// Level A. UpgradeService (registry.npmjs.org) is never invoked: the leg never
// opens the upgrade RPC path or the settings version chip.
// ---------------------------------------------------------------------------
const ORCH_INSERTS = [
  '- insert:',
  "    - id: dsh-orchestrator",
  "      name: '@aiwayds/dsh-orchestrator'",
  '      inject: [llm]',
  '      config:',
  '        enabled: true',
  '        planner:',
  '          provider: fake-gw',
  '          model: demo-planner',
  "          effort: ''",
  '        executor:',
  '          provider: fake-gw',
  '          model: demo-executor',
  "          effort: ''",
]

async function flowOrchestrator(stub, flow) {
  // The session default model rides the profile's agent-default-model row:
  // session.selectModel is not wired on the installed host's bridge face and
  // the bridge boot path does not read the workspace overlay, so the profile
  // row pinned to the orchestrator virtual model is the route.
  const defaultModel = { provider: 'dsh-orchestrator', model: 'orchestrator' }
  await withLegHost({ legName: 'orchestrator', flow, stub, inserts: ORCH_INSERTS, defaultModel }, async (host) => {
    const { sessionId } = await sessionCreate(host)

    // The loop's decision-style gate docks a question panel on first plan
    // commit in a UI session; headless it degrades agent-decided (fail-open,
    // documented in the plugin) and the handoff still commits. The autoAnswer
    // loop stays armed so a surfaced panel would be answered on the real
    // ask.response wire face.
    const { answered } = await host.autoAnswer(async () => {
      await runTurn(host, sessionId, 'E2E_ORCH_PLAN: produce the handoff plan for the executor.', TURN_WAIT_MS)
      const seen = { planner: false, executor: false }
      const deadline = Date.now() + TURN_WAIT_MS
      while (Date.now() < deadline) {
        seen.planner = seen.planner || stub.requests.some((r) => r.model === 'demo-planner')
        seen.executor = seen.executor || stub.requests.some((r) => r.model === 'demo-executor')
        const review = host.eventsOf('orchestrator.event').find((p) => p?.eventType === 'plugin:dsh-orchestrator/role' && p?.data?.role === 'planner' && p?.data?.prev === 'executor')
        if (seen.executor && review !== undefined) break
        await sleep(400)
      }
      await sessionWait(host, sessionId, 30_000).catch(() => {})
      return seen
    })
    flow.evidence.dockPanel = `decision-style panel surfaced=${host.eventsOf('ask.request').length > 0}; answered=${answered}; headless degrade=fail-open (handoff committed either way)`

    const plannerSeen = stub.requests.some((r) => r.model === 'demo-planner')
    flow.step('virtual route pinned: the orchestrator loop forwards the session to the planner route (demo-planner)',
      plannerSeen,
      `stubModels=[${[...new Set(stub.requests.map((r) => r.model))].join(',')}]`)

    // The role projection evolves with the loop: activation -> handoff ->
    // review. Records surface as whitelisted orchestrator.event frames.
    const roles = host.eventsOf('orchestrator.event').filter((p) => p?.eventType === 'plugin:dsh-orchestrator/role')
    const plannerRole = roles.find((p) => p?.data?.role === 'planner')
    const handoff = roles.find((p) => p?.data?.role === 'executor' && p?.data?.reason === 'handoff')
    const review = roles.find((p) => p?.data?.role === 'planner' && p?.data?.prev === 'executor')
    const execSeen = stub.requests.some((r) => r.model === 'demo-executor')
    flow.step('role projection: planner activation recorded by the loop', plannerRole !== undefined,
      `roleEvents=${JSON.stringify(roles.map((p) => ({ role: p?.data?.role, reason: p?.data?.reason })))}`)

    flow.step('planner handoff: role flips to executor (reason=handoff) and the executor route (demo-executor) reaches the stub',
      handoff !== undefined && execSeen,
      `handoffEvent=${JSON.stringify(handoff?.data ?? null).slice(0, 220)}; stubSawExecutorRoute=${execSeen}`)

    const phaseEvents = host.eventsOf('orchestrator.event').filter((p) => p?.eventType === 'plugin:dsh-orchestrator/phase')
    flow.step('phase advances past handoff: review transition back to planner closes the executor phase',
      review !== undefined,
      `reviewEvent=${JSON.stringify(review?.data ?? null).slice(0, 220)}; phaseRecords=${phaseEvents.length}; roleEvents=${roles.length}`)
    flow.evidence.roleEventCount = roles.length
    flow.evidence.upgradeTouchpoint = 'not invoked (no upgrade RPC call, no settings chip) — offline discipline'
  })
}

// ---------------------------------------------------------------------------
// Leg 2 — cron: create (tickIntervalMs=1000) -> list -> due fire visible ->
// delete -> list re-check. Level A.
// ---------------------------------------------------------------------------
const CRON_INSERTS = [
  '- insert:',
  "    - id: dsh-cron",
  "      name: '@aiwayds/dsh-cron'",
  '      config:',
  '        tickIntervalMs: 1000',
]

function cronStoreDir(legHome) {
  return join(legHome, 'storages', 'cron')
}

async function flowCron(stub, flow) {
  await withLegHost({ legName: 'cron', flow, stub, inserts: CRON_INSERTS }, async (host, { legHome }) => {
    const { sessionId } = await sessionCreate(host)

    // Tool results are observed on the model wire: the follow-up request each
    // turn sends replays the executed tool results in its message history.
    // Results are matched by parsed-content predicate (the result text is the
    // tool output JSON; distinct output shapes identify the tool).
    const lastToolResult = async (pred, timeoutMs = 30_000) => {
      const hit = await stubObserve(stub, (obs) => {
        for (let i = obs.length - 1; i >= 0; i -= 1) {
          for (const text of obs[i].toolResults ?? []) {
            let json = null
            try { json = JSON.parse(text) } catch { /* defensive */ }
            if (json !== null && json !== undefined && pred(json)) return { from: obs[i].phase, text, json }
          }
        }
        return undefined
      }, { timeoutMs })
      return hit
    }

    await runTurn(host, sessionId, 'E2E_CRON_CREATE_A1: schedule the one-shot fire now.', TURN_WAIT_MS)
    const created = await lastToolResult((j) => j?.ok === true && typeof j?.id === 'string' && j.id !== '' && j?.next_fire !== undefined)
    let createJson = created?.json ?? null
    const taskId = typeof createJson?.id === 'string' ? createJson.id : ''
    const nextFire = typeof createJson?.next_fire === 'string' ? createJson.next_fire : ''
    const fireIsFuture = nextFire !== '' && !Number.isNaN(Date.parse(nextFire))
    flow.step('cron_create really created a one-shot task; the tool result echoed ok/id and an absolute next_fire',
      createJson?.ok === true && taskId !== '' && fireIsFuture,
      `toolResult=${(created?.text ?? 'none').slice(0, 180)}; next_fire=${nextFire}`)

    const storeDir = cronStoreDir(legHome)
    const storeFiles = existsSync(storeDir) ? readdirSync(storeDir) : []
    let storeText = ''
    for (const f of storeFiles) {
      if (!f.endsWith('.json')) continue
      try { storeText += readFileSync(join(storeDir, f), 'utf8') } catch { /* ignore */ }
    }
    flow.step('task persisted in the local cron store under $DSH_HOME/storages/cron',
      taskId !== '' && storeText.includes(taskId),
      `storeFiles=${storeFiles.join(',') || 'none'}; containsId=${storeText.includes(taskId)}`)

    await runTurn(host, sessionId, 'E2E_CRON_LIST_B2: list the active tasks now.', TURN_WAIT_MS)
    const listed = await lastToolResult((j) => Array.isArray(j?.tasks))
    const listedTask = (listed?.json?.tasks ?? []).find((t) => t?.id === taskId)
    flow.step('cron_list shows the created task with its rule and next_fire',
      listedTask !== undefined,
      `tasks=${JSON.stringify((listed?.json?.tasks ?? []).map((t) => t?.id))}; rule=${JSON.stringify(listedTask?.rule ?? null)}`)

    // Wait for the due fire: the framing lands as a cron-attributed user
    // message, the stub answers cron_report, the one-shot auto-archives.
    const fired = await lastToolResult((j) => j?.ok === true && j?.archived !== undefined, FIRE_WAIT_MS)
    const fireObserved = fired !== undefined && stub.requests.some((r) => r.phase === 'cron-fire-report')
    flow.step('due fire delivered to the bound session ([CRON FIRE] framing); cron_report archived the one-shot',
      fireObserved && fired?.json?.ok === true && fired?.json?.archived === true,
      `fireRequests=${stub.requests.filter((r) => r.phase?.startsWith('cron-fire')).length}; reportResult=${(fired?.text ?? 'none').slice(0, 160)}`)

    // The fired one-shot self-archived on report (removed from the active
    // set); cron_delete is exercised on a SECOND, still-active task.
    await runTurn(host, sessionId, 'E2E_CRON_CREATE_E5: schedule another one-shot fire now.', TURN_WAIT_MS)
    const created2 = await lastToolResult((j) => j?.ok === true && typeof j?.id === 'string' && j.id !== taskId && j?.next_fire !== undefined)
    const taskId2 = created2?.json?.id ?? ''
    flow.step('second task created for the delete leg of the flow (cron_create ok, new id)',
      taskId2 !== '',
      `toolResult=${(created2?.text ?? 'none').slice(0, 120)}`)

    await runTurn(host, sessionId, `E2E_CRON_DEL_F6: delete task ${taskId2} now.`, TURN_WAIT_MS)
    const deleted = await lastToolResult((j) => j?.ok === true && j?.id === taskId2 && j?.deleted !== undefined)
    flow.step('cron_delete removed the active task (deleted: true)',
      deleted?.json?.ok === true && deleted?.json?.deleted === true,
      `toolResult=${(deleted?.text ?? 'none').slice(0, 160)}`)

    await runTurn(host, sessionId, 'E2E_CRON_LIST_D4: list the active tasks again.', TURN_WAIT_MS)
    const relisted = await lastToolResult((j) => Array.isArray(j?.tasks) && j.tasks.every((t) => t?.id !== taskId && t?.id !== taskId2), 30_000)
    flow.step('cron_list re-check: both tasks are gone from the active set',
      relisted !== undefined,
      `tasks=${JSON.stringify((relisted?.json?.tasks ?? ['unreached']).map((t) => t?.id))}`)
    flow.evidence.cronStore = storeDir
    flow.evidence.stubTaskId = taskId
    flow.evidence.nextFire = nextFire
  })
}

// ---------------------------------------------------------------------------
// Leg 3 — workflow: local YAML injected -> /workflow run -> phase advance
// event sequence >= 2 steps -> end state queryable. Level A.
// ---------------------------------------------------------------------------
const WORKFLOW_YAML = [
  'format: dsh-workflow',
  'version: 1',
  'name: e2e-l3',
  'description: comp-L3 two-phase workflow leg',
  'phases:',
  '  - recon',
  '  - report',
  'steps:',
  '  - id: step-one',
  '    phase: recon',
  '    executor:',
  '      agent: helper',
  "    prompt: 'E2E-WF-STEP-ONE: reply with the exact text E2E-WF-STEP-ONE-DONE and nothing else.'",
  '  - id: step-two',
  '    phase: report',
  '    needs: [step-one]',
  '    executor:',
  '      agent: helper',
  "    prompt: 'E2E-WF-STEP-TWO: reply with the exact text E2E-WF-STEP-TWO-DONE and nothing else.'",
  '',
].join('\n')

const HELPER_AGENT_MD = [
  '---',
  'name: helper',
  'description: comp-L3 workflow executor stub',
  '---',
  '',
  'Answer with exactly the text the step prompt asks for. Do not use tools.',
  '',
].join('\n')

async function flowWorkflow(stub, flow) {
  const prepare = ({ workspace, legHome }) => {
    writeFileSync(join(workspace, 'e2e-l3.workflow.yaml'), WORKFLOW_YAML)
    mkdirSync(join(legHome, 'agents'), { recursive: true })
    writeFileSync(join(legHome, 'agents', 'helper.md'), HELPER_AGENT_MD)
  }
  await withLegHost({ legName: 'workflow', flow, stub, inserts: [], prepareWorkspace: prepare }, async (host, { workspace }) => {
    const { sessionId } = await sessionCreate(host)
    const commands = await listCommands(host, sessionId)
    const wfCommand = commands.find((n) => n === 'workflow' || n === 'wf')
    flow.step('/workflow command family registered in the session command face', wfCommand !== undefined,
      `commands=${commands.filter((n) => n.includes('wf') || n.includes('workflow')).join(',') || 'none'} (of ${commands.length})`)

    const listed = await executeCommand(host, sessionId, '/workflow list', 60_000)
    flow.step('/workflow list sees the injected local YAML library entry',
      listed.text.includes('e2e-l3'),
      `text=${listed.text.slice(0, 200).replace(/\n/g, ' | ')}`)

    const run = await executeCommand(host, sessionId, '/workflow run e2e-l3.workflow.yaml --wait', COMMAND_MS)
    const runStoreDir = join(workspace, '.dsh', 'workflow-runs')
    const runDirs = existsSync(runStoreDir)
      ? readdirSync(runStoreDir).filter((d) => statSync(join(runStoreDir, d)).isDirectory())
      : []
    const latest = runDirs.sort((a, b) => statSync(join(runStoreDir, b)).mtimeMs - statSync(join(runStoreDir, a)).mtimeMs)[0]
    const runDir = latest !== undefined ? join(runStoreDir, latest) : ''
    const eventsPath = runDir !== '' ? join(runDir, 'events.jsonl') : ''
    const events = []
    if (eventsPath !== '' && existsSync(eventsPath)) {
      for (const line of readFileSync(eventsPath, 'utf8').split('\n')) {
        if (!line.trim().startsWith('{')) continue
        try { events.push(JSON.parse(line)) } catch { /* defensive */ }
      }
    }
    const stepOneDone = events.findIndex((e) => e?.type === 'step-completed' && e?.stepId === 'step-one')
    const stepTwoDone = events.findIndex((e) => e?.type === 'step-completed' && e?.stepId === 'step-two')
    const orderedTwoSteps = stepOneDone >= 0 && stepTwoDone > stepOneDone
    flow.step('run executed: event sequence advances through two steps in order (step-one then step-two)',
      orderedTwoSteps,
      `events=[${events.map((e) => e?.type).join(',') || 'none'}]; runDirs=${runDirs.length}; cmdText=${run.text.slice(0, 120).replace(/\n/g, ' | ')}`)

    const runJsonPath = runDir !== '' ? join(runDir, 'run.json') : ''
    let runJson = null
    try { runJson = JSON.parse(readFileSync(runJsonPath, 'utf8')) } catch { /* defensive */ }
    const stepResults = ['step-one', 'step-two'].filter((s) => existsSync(join(runDir, 'results', `${s}.json`)))
    const subagentSaw = ['wf-one', 'wf-two'].every((ph) => stub.requests.some((r) => r.phase === ph))
    flow.step('end state queryable: run.json completed with per-step result records; both step prompts reached the stub model',
      runJson?.status === 'completed' && stepResults.length === 2 && subagentSaw,
      `status=${runJson?.status ?? 'missing'}; results=${stepResults.join(',') || 'none'}; stubStepRequests=${stub.requests.filter((r) => r.phase === 'wf-one' || r.phase === 'wf-two').length}`)
    flow.evidence.runDir = runDir
    flow.evidence.runStatus = runJson?.status ?? null
  })
}

// ---------------------------------------------------------------------------
// Leg 4 — dcp: fill the context with real turns -> /dcp compact really
// compacts -> /dcp status reflects the before/after difference. Level A.
// ---------------------------------------------------------------------------
function dcpFillText(i) {
  return [
    `E2E_DCP_FILL round ${i}: deploy the comp-L3 probe service to staging.`,
    `Step plan ${i}: pnpm install --frozen-lockfile, pnpm build, pnpm test --filter probe.`,
    `Touched file /tmp/comp-l3-dcp-probe-${i}.txt with the deploy receipt; command pnpm build exit code 0.`,
    `TODO[${i}]: verify the staging health endpoint before the next round.`,
    `Context padding ${i}: ${'lorem compaction padding '.repeat(24)}`,
  ].join('\n')
}

async function flowDcp(stub, flow) {
  await withLegHost({ legName: 'dcp', flow, stub, inserts: [] }, async (host) => {
    const { sessionId } = await sessionCreate(host)

    const statusBefore = await executeCommand(host, sessionId, '/dcp status', 60_000)
    flow.step('/dcp status before: engine reports zero compactions (baseline)',
      statusBefore.text.includes('0 compactions'),
      `text=${statusBefore.text.split('\n').slice(0, 3).join(' | ').slice(0, 220)}`)

    let fillTurns = 0
    for (let i = 1; i <= 4; i += 1) {
      const turn = await runTurn(host, sessionId, dcpFillText(i), TURN_WAIT_MS)
      if (turn.texts.length > 0) fillTurns += 1
    }
    flow.step('context filled with real model turns (4 rounds, assistant replies observed)', fillTurns === 4,
      `turnsWithReply=${fillTurns}/4`)

    let compact = await executeCommand(host, sessionId, '/dcp compact', 90_000)
    if (compact.text.includes('No compactable history yet')) {
      for (let i = 5; i <= 8; i += 1) await runTurn(host, sessionId, dcpFillText(i), TURN_WAIT_MS)
      compact = await executeCommand(host, sessionId, '/dcp compact', 90_000)
    }
    const compacted = /Compacted (\d+) history items \(~(\d+) tokens\) deterministically/.exec(compact.text)
    flow.step('/dcp compact really compacted: shadowed history items and token count reported',
      compacted !== null && Number(compacted[1]) > 0 && Number(compacted[2]) > 0,
      `text=${compact.text.slice(0, 220).replace(/\n/g, ' | ')}`)

    const statusAfter = await executeCommand(host, sessionId, '/dcp status', 60_000)
    const statsAfter = /stats: (\d+) compaction[s]?, ~(\d+) tokens shadowed/.exec(statusAfter.text)
    const advanced = statsAfter !== null && Number(statsAfter[1]) >= 1 && Number(statsAfter[2]) > 0
    flow.step('/dcp status after: compaction stats reflect the before/after difference',
      advanced,
      `stats=${statsAfter?.[0] ?? 'unparsed'}; perSession=${statusAfter.text.includes('per-session')}`)
    flow.evidence.compactReport = compact.text.slice(0, 300)
    flow.evidence.statusAfter = statusAfter.text.slice(0, 400)
  })
}

// ---------------------------------------------------------------------------
// Leg 5 — model-sync (B level): provider baseURL -> local stub; sync trigger
// observable through the real offline credential gate; picker supply face
// carries injected store data. catalog source (pi.dev) is hardcoded — the leg
// asserts the B-level seam honestly and says so.
// ---------------------------------------------------------------------------
const MODEL_SYNC_INSERTS = [
  '- insert:',
  "    - id: dsh-model-sync",
  "      name: '@aiwayds/dsh-model-sync'",
  '      config:',
  '        intervalMinutes: 0',
]

async function flowModelSync(stub, flow) {
  const extraIds = ['sync-model-b']
  await withLegHost({ legName: 'model-sync', flow, stub, inserts: MODEL_SYNC_INSERTS, extraStoreIds: extraIds }, async (host, { legHome }) => {
    const { sessionId } = await sessionCreate(host)
    const commands = await listCommands(host, sessionId)
    flow.step('registration face: model-sync command registered on the session command face',
      commands.includes('model-sync'),
      `found=model-sync of ${commands.length} rows [${commands.join(',')}]`)

    const go = await executeCommand(host, sessionId, '/model-sync go', 90_000)
    const gated = go.reply?.ok === true && /not migrated|not configured|skipped|no models/i.test(go.text)
    flow.step('sync trigger: /model-sync go runs the official sync path and the adapter gate answers fail-closed offline (zero writes)',
      gated,
      `text=${go.text.slice(0, 220).replace(/\n/g, ' | ')}`)

    const status = await executeCommand(host, sessionId, '/model-sync status go', 60_000)
    flow.step('status face: profile, migration state and interval reported for the adapter',
      status.text.includes('status:') && status.text.includes('profile:') && /not migrated|migrated/.test(status.text),
      `text=${status.text.slice(0, 220).replace(/\n/g, ' | ')}`)

    // Supply face: MODELS_STORE_PATH is the picker data source (the file the
    // provisioner/setup-home write to feed pickers); settings.describe carries
    // the llm-pi-ai namespace model-sync writes into; model.currentSelection
    // resolves through that route. There is no catalog wire method on this
    // host face (session.modelCatalog UNSUPPORTED) — asserted on the real
    // store + settings + selection surfaces instead.
    const storePath = join(legHome, 'models-store.json')
    const storeText = existsSync(storePath) ? readFileSync(storePath, 'utf8') : ''
    const described = await host.request('settings.describe', {})
    const describeText = JSON.stringify(unwrap(described?.result) ?? described?.result ?? {})
    const selection = await host.request('model.currentSelection', {})
    const sel = unwrap(selection?.result) ?? selection?.result ?? {}
    const supplyOk = storeText.includes('sync-model-b')
      && describeText.includes('"ns":"llm-pi-ai"') && describeText.includes('fake-gw')
      && sel?.provider === 'fake-gw' && sel?.model === 'demo-1'
    flow.step('supply face: injected store model (sync-model-b) on MODELS_STORE_PATH; llm-pi-ai settings namespace serves fake-gw; currentSelection resolves through the fed route',
      supplyOk,
      `storeHasB=${storeText.includes('sync-model-b')}; settingsHasLLMPiAi=${describeText.includes('"ns":"llm-pi-ai"')}; settingsHasFakeGw=${describeText.includes('fake-gw')}; selection=${JSON.stringify(sel)}`)
    flow.evidence.levelNote = 'B: catalog source (pi.dev) hardcoded, not injectable — adapter-gate sync path + store/settings supply faces asserted; no live catalog fetch'
    flow.evidence.modelsStorePath = storePath
  })
}

// ---------------------------------------------------------------------------
// ask-tui (U2/U3/U4) — the sixth flow: a REAL client on a private tmux socket,
// driven by keystrokes, with the same offline scripted-model discipline.
//
// This stub is deliberately separate from createStubLlm above: the five
// existing flows keep their phase table and wire behaviour byte-for-byte. The
// stub streams a single ask_user_question tool call on the driver marker, then
// closes the turn with text once the host replays the tool result. Every
// request the real host sends is observable on /_obs (tool calls AND results).
// ---------------------------------------------------------------------------
async function createAskStubLlm() {
  const requests = []
  // Durable request log in this leg's scratch dir: /_obs is in-memory only,
  // the file survives for post-mortem inspection of both wire directions.
  writeFileSync(ASK_STUB_LOG, '')
  const sseChunk = (delta, finish) => JSON.stringify({
    id: `chatcmpl-asktui-${requests.length + 1}`,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'comp-l3-ask-stub',
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
  })

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('ok')
      return
    }
    if (req.method === 'GET' && req.url === '/_obs') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(requests))
      return
    }
    const isChat = req.method === 'POST'
      && (req.url === '/v1/chat/completions' || req.url === '/chat/completions')
    if (!isChat) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `no route ${req.method} ${req.url}` } }))
      return
    }
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let body
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'bad json' } }))
        return
      }
      const messages = Array.isArray(body?.messages) ? body.messages : []
      const lastUserText = (() => {
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const m = messages[i]
          if (m?.role !== 'user') continue
          const c = m.content
          return typeof c === 'string' ? c
            : Array.isArray(c) ? c.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n') : ''
        }
        return ''
      })()
      const toolCalls = []
      const toolResults = []
      for (const m of messages) {
        if (m?.role === 'assistant' && Array.isArray(m.tool_calls)) {
          for (const c of m.tool_calls) {
            toolCalls.push({ name: c?.function?.name ?? '', arguments: typeof c?.function?.arguments === 'string' ? c.function.arguments : '' })
          }
        }
        if (m?.role === 'tool') {
          const c = m.content
          toolResults.push(typeof c === 'string' ? c
            : Array.isArray(c) ? c.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n') : '')
        }
      }
      // The host's session-title auxiliary request carries the same user text
      // but must close in plain text (a tool call there would break boot).
      const isTitle = /generate the session title/i.test(lastUserText)
      const hasPrompt = JSON.stringify(messages).includes(ASK_PROMPT)
      const phase = isTitle ? 'title'
        : hasPrompt && toolResults.length > 0 ? 'ask-loop'
          : hasPrompt ? 'ask-call' : 'ignore'
      const row = { at: new Date().toISOString(), phase, model: body?.model ?? '', stream: body?.stream ?? null, toolCalls, toolResults, emitted: [] }
      requests.push(row)
      const logRow = () => { try { appendFileSync(ASK_STUB_LOG, `${JSON.stringify(row)}\n`) } catch { /* defensive */ } }
      if (phase !== 'ask-call') logRow()

      const askArgs = JSON.stringify({
        questions: [{
          id: 'ask-tui-q1',
          question: ASK_QUESTION,
          options: [{ label: ASK_OPT_A }, { label: ASK_OPT_B }],
        }],
      })
      // Read the request-body field instead of guessing from a serialized
      // substring (whitespace/spacing made the old check fragile).
      const stream = body?.stream === true || body?.stream === 'true'
      if (phase === 'ask-call') {
        // What THIS server emitted to the host (the following host request
        // replays it on the wire; recording both sides makes the round trip
        // observable without waiting for the user to answer first).
        row.emitted.push({ name: 'ask_user_question', arguments: askArgs })
        logRow()
        const id = `call-asktui-${requests.length}`
        const parts = [
          { delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name: 'ask_user_question', arguments: '' } }] } },
        ]
        for (let at = 0; at < askArgs.length; at += 24) {
          parts.push({ delta: { tool_calls: [{ index: 0, function: { arguments: askArgs.slice(at, at + 24) } }] } })
        }
        if (!stream) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            id: `chatcmpl-asktui-${requests.length}`,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: 'comp-l3-ask-stub',
            choices: [{ index: 0, message: { role: 'assistant', tool_calls: [{ id, type: 'function', function: { name: 'ask_user_question', arguments: askArgs } }] }, finish_reason: 'tool_calls' }],
          }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' })
        for (const p of parts) res.write(`data: ${sseChunk(p.delta)}\n\n`)
        res.write(`data: ${sseChunk({}, 'tool_calls')}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      const text = phase === 'ask-loop' ? ASK_DONE : `comp-l3 ask stub: ${phase} acknowledged.`
      if (!stream) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          id: `chatcmpl-asktui-${requests.length}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'comp-l3-ask-stub',
          choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' })
      res.write(`data: ${sseChunk({ content: text }, 'stop')}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
    req.on('error', () => res.destroy())
  })
  const port = await new Promise((resolvePort, rejectPort) => {
    server.once('error', rejectPort)
    server.listen(0, '127.0.0.1', () => resolvePort(server.address().port))
  })
  return { server, port, requests, close: () => new Promise((r) => server.close(() => r())) }
}

/** Every file below a root (journal stores compress each session as zstd). */
function walkFiles(dir) {
  const out = []
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...walkFiles(p))
    else out.push(p)
  }
  return out
}

async function flowAskTui(stub, flow) {
  const legName = 'ask-tui'
  askLegStartMs = Date.now()
  flow.evidence.roundStartedAt = new Date(askLegStartMs).toISOString()

  // Preflight (item 11): this leg decompresses zstd journals, launches the
  // client through bun, and drives it over a private tmux socket. A missing
  // binary is an environment NOT RUN (exit 2), never a red "no audit row"
  // assertion after 20s of polling. tmux joins the preflight (issue #77): the
  // runner path checks it in requireEnv, but a standalone
  // `node verify/comp-l3.mjs --flow ask-tui` without tmux used to red-fail in
  // the boot step (exit 1, looks like a product bug) instead of exit 2.
  // tmux speaks `-V`; it has no `--version` flag.
  const missingBins = []
  for (const [bin, flag] of [['zstd', '--version'], ['bun', '--version'], ['tmux', '-V']]) {
    const r = spawnSync(bin, [flag], { encoding: 'utf8', timeout: 10_000 })
    if (r.error !== undefined || r.status !== 0) missingBins.push(bin)
  }
  if (missingBins.length > 0) {
    askNotRun = `ask-tui preflight: missing ${missingBins.join(', ')} — NOT RUN`
    flow.evidence.notRun = askNotRun
    log(askNotRun)
    return
  }

  const { legHome, legProfileDir } = cloneLegHome(legName)

  // P0: cloneLegHome only wipes the profile dir; sessions/ survives across
  // rounds. Purge it here (inside the leg, never the shared lib) so a journal
  // hit can only come from a file created by THIS round.
  const journalRoot = join(legHome, 'sessions')
  rmSync(journalRoot, { recursive: true, force: true })
  const sessionsPurged = !existsSync(journalRoot)
  flow.step('prior-round sessions/ purged before the real client starts (no inherited journal files)',
    sessionsPurged, `root=${journalRoot}; exists=${existsSync(journalRoot)}`)
  flow.evidence.sessionsPurged = sessionsPurged
  if (!sessionsPurged) return

  // Deterministic en copy and offline route, both confined to the scratch
  // clone. The 18-plugin pinned base already carries ask-router (package.json)
  // and the tool-ask-user patch row; assert both before driving the client.
  // Locale pin is live code (issue #77): the pinned base carries no
  // config.json, so the old read-modify-write died in an empty catch and the
  // en anchors hung on LANG alone. Missing file → create it; present file →
  // set lang into the existing config with the other keys preserved. The pin
  // is asserted, not assumed — and a broken legProfileDir (read-only /
  // placeholder mount) is an environment failure, not a product bug: the
  // write failure lands on the step (red + error in the evidence), never as
  // an uncaught exit 1 (issue #77 review P2).
  const cfgPath = join(legProfileDir, 'config.json')
  const cfgExisted = existsSync(cfgPath)
  let langPinned = ''
  let pinError = ''
  try {
    let cfg = {}
    try { cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) } catch { cfg = {} }
    cfg.lang = 'en'
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n')
    langPinned = String(JSON.parse(readFileSync(cfgPath, 'utf8')).lang ?? '')
  } catch (e) {
    pinError = e instanceof Error ? e.message : String(e)
  }
  flow.step('locale pin live: profile config.json sets lang=en (file created on the spot when the pinned base lacks one)',
    langPinned === 'en',
    `cfg=${cfgPath}; existedBefore=${cfgExisted}; lang=${langPinned || 'missing'}${pinError ? `; error=${pinError}` : ''}`)
  injectLegPatch(legProfileDir, stub.port, [])
  injectModelsStore(legHome)
  const storePath = join(legHome, 'models-store.json')
  writeFileSync(storePath, readFileSync(storePath, 'utf8').replace(/127\.0\.0\.1:0\/v1/g, `127.0.0.1:${stub.port}/v1`))
  const workspace = injectWorkspace(legName, legHome)

  let pinned = {}
  try { pinned = JSON.parse(readFileSync(join(legProfileDir, 'package.json'), 'utf8')) } catch { /* defensive */ }
  const pinnedDeps = { ...(pinned.dependencies ?? {}), ...(pinned.devDependencies ?? {}) }
  const patchText = readFileSync(join(legProfileDir, 'cordis.patch.yml'), 'utf8')
  const pinnedOk = typeof pinnedDeps['@aiwayds/dsh-ask-router'] === 'string'
    && patchText.includes('- id: tool-ask-user')
    && patchText.includes(`baseURL: http://127.0.0.1:${stub.port}/v1`)
    && storeTextOf(storePath).includes(`${stub.port}`)
  flow.step('pinned comp-base clone carries ask-router + tool-ask-user and points both route faces at the leg stub',
    pinnedOk,
    `home=${legHome}; askRouter=${pinnedDeps['@aiwayds/dsh-ask-router'] ?? 'absent'}; toolAskUserRow=${patchText.includes('- id: tool-ask-user')}; stubPort=${stub.port}`)
  if (!pinnedOk) return

  // tmux on a PRIVATE socket: every call below carries -L ASK_SOCK. The
  // operator's default server and its sessions are never touched.
  const tmux = (...a) => spawnSync('tmux', ['-L', ASK_SOCK, ...a], { encoding: 'utf8' })
  const tmuxOut = (...a) => {
    const r = tmux(...a)
    return r.status === 0 ? r.stdout : ''
  }
  // Socket dir straight from tmux (issue #77): only valid while our private
  // server is alive, so it is consulted once right after boot and cached.
  // `display-message` on a dead server would START one — never call it from
  // the cleanup paths; they use the cache or the uid-derived candidates.
  let askSockDir = ''
  const resolveSockDir = () => {
    const p = tmuxOut('display-message', '-p', '#{socket_path}').trim()
    if (p !== '' && p.includes('/')) askSockDir = dirname(p)
  }
  const capture = (ansi = false) => {
    const args = ['capture-pane', '-p', '-t', ASK_SESSION]
    if (ansi) args.push('-e')
    return tmuxOut(...args)
  }
  const sendKeys = (...keys) => tmux('send-keys', '-t', ASK_SESSION, ...keys)
  const waitPane = async (pred, timeoutMs) => {
    const deadline = Date.now() + timeoutMs
    let last = ''
    while (Date.now() < deadline) {
      const frame = capture()
      if (frame.trim() !== '') last = frame
      if (last !== '' && pred(last)) return { ok: true, out: last }
      await sleep(ASK_POLL_MS)
    }
    return { ok: false, out: last }
  }
  const defaultSessionsBefore = spawnSync('tmux', ['list-sessions'], { encoding: 'utf8' }).stdout // default server, read-only
  const sessionNames = (txt) => new Set((txt ?? '').split('\n')
    .map((l) => { const m = /^([^\s:]+):/.exec(l); return m ? m[1] : '' })
    .filter((n) => n !== ''))
  const beforeNames = sessionNames(defaultSessionsBefore)
  // P1 item 5: the real client must not inherit the driver's full environment.
  // legEnv is the sanitized contract the other five legs use; TERM is lifted
  // from legEnv's 'dumb' to a real type so the TUI paints on a tmux pane.
  const clientEnv = {
    ...legEnv(legHome),
    TERM: 'xterm-256color',
    DSH_OPENTUI_DEBUG: '1',
    DSH_FAKE_API_KEY: 'comp-l3-placeholder-not-a-secret',
    DSH_OPENTUI_BRIDGE_STDIO: '',
  }

  let clientLaunched = false
  let hostPid = 0
  let reviewKeys = ''
  let closedFrame = ''
  let renderFrame = ''
  let closingFrame = ''
  let journalHit = null
  let reaped = false

  // Leftover private socket files — two ownership rules (issue #77 review):
  // 1. THIS process's socket (the name carries our pid): always ours, always
  //    removed.
  // 2. Any other testpar-ask-* whose mtime PREDATES this round's start: a
  //    crashed earlier round's leftover that nobody else will ever clean —
  //    swept here. Only provably-stale files go; a live concurrent round
  //    keeps its fresh-mtime socket, and a pid-reuse collision cannot wedge
  //    our boot. With no round clock the sweep is skipped entirely (pid-exact
  //    removal only).
  // The dir comes from tmux itself (cached at boot); uid-derived candidates
  // cover a cleanup that runs before any server existed, on either layout
  // (Linux /tmp/tmux-<uid>, macOS /private/tmp/tmux-<uid>).
  const cleanupSockets = () => {
    const roundStartMs = askLegStartMs
    for (const dir of [...new Set([askSockDir, ...askSockDirCandidates()].filter(Boolean))]) {
      try { rmSync(join(dir, ASK_SOCK), { force: true }) } catch { /* not ours / no dir */ }
      if (!(roundStartMs > 0)) continue
      let entries
      try { entries = readdirSync(dir) } catch { continue /* no socket dir on this host */ }
      for (const f of entries) {
        if (!f.startsWith('testpar-ask-') || f === ASK_SOCK) continue
        try {
          if (statSync(join(dir, f)).mtimeMs < roundStartMs) rmSync(join(dir, f), { force: true })
        } catch { /* raced away or unreadable — leave it */ }
      }
    }
  }
  const alive = (pid) => {
    if (!(pid > 0)) return false
    try { process.kill(pid, 0); return true } catch { return false }
  }
  // Ownership gate: no negative-pid process-group kill; never signal a pid
  // whose parent chain does not lead back to this driver process.
  const ownedBySelf = (pid) => {
    if (!(pid > 0)) return false
    let cur = pid
    const seen = new Set()
    while (cur > 0 && cur !== process.pid) {
      if (seen.has(cur)) return false
      seen.add(cur)
      const out = spawnSync('ps', ['-o', 'ppid=', '-p', String(cur)], { encoding: 'utf8' })
      const ppid = Number((out.stdout ?? '').trim()) || 0
      if (ppid <= 0) return false
      cur = ppid
    }
    return cur === process.pid
  }
  const hostAlive = () => alive(hostPid)
  const killOwned = (s) => {
    if (hostAlive() && ownedBySelf(hostPid)) {
      try { process.kill(hostPid, s) } catch { /* dead */ }
    }
  }
  const lingeringWithHome = () => {
    const out = spawnSync('ps', ['-ax', '-o', 'pid=,command='], { encoding: 'utf8' })
    return (out.stdout ?? '').split('\n').filter((l) => l.includes(legHome))
  }
  const syncCleanup = () => {
    tmux('kill-server')
    cleanupSockets()
    if (!reaped) killOwned('SIGKILL')
  }

  // One reap implementation shared by the normal path, SIGINT/SIGTERM and the
  // process-exit fallback (the latter uses syncCleanup for the tmux server).
  async function reap() {
    if (reaped) return
    reaped = true
    let clientGone = true
    if (clientLaunched) {
      for (const ch of '/quit') { sendKeys('-l', ch); await sleep(30) }
      sendKeys('Enter')
      let quit = await waitPane(() => tmux('has-session', '-t', ASK_SESSION).status !== 0, 8_000)
      if (!quit.ok) {
        sendKeys('C-c')
        quit = await waitPane(() => tmux('has-session', '-t', ASK_SESSION).status !== 0, 5_000)
      }
      clientGone = quit.ok
      if (!clientGone) {
        tmux('kill-session', '-t', ASK_SESSION)
        clientGone = tmux('has-session', '-t', ASK_SESSION).status !== 0
      }
    }
    // The host can be in-process behind the client; read its lock only now.
    const lockPath = join(legHome, `opentui-host.${DEFAULT_PROFILE}.json`)
    try { hostPid = Number(JSON.parse(readFileSafe(lockPath)).pid) || 0 } catch { hostPid = 0 }
    const hostMode = hostPid > 0 ? `pid=${hostPid}` : 'in-process (no lock; exits with the client)'
    killOwned('SIGTERM')
    for (let i = 0; i < 20 && hostAlive(); i += 1) await sleep(250)
    killOwned('SIGKILL')
    // SIGKILL delivery is immediate but kernel reap is not: a single ps taken
    // right after the kill can still see the dying process and paint a false
    // red (issue #77). Bounded poll instead — up to 12 × 250ms (3s, inside the
    // 2-5s window), exiting early the moment no process carries legHome.
    let lingering = lingeringWithHome()
    for (let i = 0; i < 12 && lingering.length > 0; i += 1) {
      await sleep(250)
      lingering = lingeringWithHome()
    }
    // Positive check instead of an inference: no live process may carry home.
    const hostGone = lingering.length === 0
    tmux('kill-server') // PRIVATE socket only — never the operator's server
    cleanupSockets()
    const privateServerDown = spawnSync('tmux', ['-L', ASK_SOCK, 'list-sessions'], { encoding: 'utf8' }).status !== 0
    const defaultSessionsAfter = spawnSync('tmux', ['list-sessions'], { encoding: 'utf8' }).stdout
    const afterNames = sessionNames(defaultSessionsAfter)
    const untouched = [...beforeNames].every((n) => afterNames.has(n))
    flow.step('reap: client gone, no live process carries this leg home, private server exited; the operator default tmux server still has all its original sessions',
      clientGone && hostGone && privateServerDown && untouched,
      `clientGone=${clientGone} host=${hostMode} lingering=${JSON.stringify(lingering).slice(0, 200)} privateServerDown=${privateServerDown} defaultSessionsPreserved=${untouched}`)
    flow.evidence.home = legHome
    flow.evidence.workspace = workspace
    flow.evidence.stubPort = stub.port
    flow.evidence.socket = ASK_SOCK
    flow.evidence.socketDir = askSockDir !== '' ? askSockDir : (askSockDirCandidates()[0] ?? '')
    flow.evidence.reviewKeys = reviewKeys
    flow.evidence.renderCapture = join(SCRATCH_ROOT, `comp-l3-${legName}-render.txt`)
    flow.evidence.closingCapture = join(SCRATCH_ROOT, `comp-l3-${legName}-closing.txt`)
    flow.evidence.stubLog = ASK_STUB_LOG
    flow.evidence.journal = journalHit
    flow.evidence.stubPhases = stub.requests.slice(0, 20).map((r) => ({
      phase: r.phase, stream: r.stream, tools: r.toolCalls.map((c) => c.name), results: r.toolResults.map((t) => t.slice(0, 90)),
    }))
    flow.evidence.defaultSessionsBefore = [...beforeNames]
    flow.evidence.defaultSessionsAfter = [...afterNames]
    flow.evidence.privateServerDown = privateServerDown
    flow.evidence.lingeringWithHome = lingering
    flow.evidence.levelNote = 'A: real launcher + real TUI keystrokes; offline sanitized env + bounded polling; private server exited'
  }

  const onSignal = (s) => {
    if (reaped) return
    log(`ask-tui: ${s} received — reaping private tmux server`)
    Promise.resolve(reap()).finally(() => process.exit(s === 'SIGINT' ? 130 : 143))
  }
  process.once('SIGINT', () => onSignal('SIGINT'))
  process.once('SIGTERM', () => onSignal('SIGTERM'))
  process.once('exit', syncCleanup)

  try {
    const env = [
      `HOME=${legHome}`,
      `DSH_HOME=${legHome}`,
      'DSH_OPENTUI_DEBUG=1',
      `DSH_FAKE_API_KEY=comp-l3-placeholder-not-a-secret`,
      'DSH_OPENTUI_BRIDGE_STDIO=',
    ].join(' ')
    const errLog = join(SCRATCH_ROOT, `comp-l3-${legName}-client.err.log`)
    writeFileSync(errLog, '')
    const launched = spawnSync('tmux', ['-L', ASK_SOCK, 'new-session', '-d', '-x', String(ASK_COLS), '-y', String(ASK_ROWS),
      '-s', ASK_SESSION, '-c', workspace,
      `${env} ${join(REPO, 'dsh-opentui')} --client 2>${errLog}`], { encoding: 'utf8', env: clientEnv })
    clientLaunched = launched.status === 0
    const booted = clientLaunched
      ? await waitPane((o) => o.includes('Type a message') || o.includes('提问，回车发送') || o.includes('🧠'), ASK_BOOT_MS)
      : { ok: false, out: `tmux boot failed: ${launched.stderr}` }
    flow.step('real worktree client boots on the private tmux socket (no default-server session used)',
      booted.ok,
      booted.ok ? `socket=${ASK_SOCK} session=${ASK_SESSION} home=${legHome}`
        : `boot failed (${booted.out.slice(0, 200)}); stderr=${readFileSafe(errLog).slice(-400)}`)
    if (!booted.ok) return
    resolveSockDir() // server is alive right now — cache the real socket dir

    // Composer submit: type the marker one grapheme at a time, read it back,
    // then send a real Enter. Bounded: no fixed sleep beyond the poll interval.
    for (const ch of ASK_PROMPT) { sendKeys('-l', ch); await sleep(35) }
    const typed = await waitPane((o) => o.includes(ASK_PROMPT), 10_000)
    flow.step('composer accepts the driver prompt (unique marker visible before submit)', typed.ok,
      typed.ok ? `marker=${ASK_PROMPT}` : `composer frame=${typed.out.slice(-400)}`)
    if (!typed.ok) return
    sendKeys('Enter')

    // Ring: after composer submit the host sends its FIRST model request. The
    // stub's own emitted record on that request shows the ask_user_question
    // call it answered with. Direction: host -> stub first request here;
    // "host received the result" is the separate wire-replay step below.
    const firstReq = await stubObserve(stub, (obs) => obs.find((r) => r.phase === 'ask-call'), { timeoutMs: ASK_RENDER_MS })
    const emittedAsk = (firstReq?.emitted ?? []).find((c) => c.name === 'ask_user_question')
    flow.step('host sent its first request after composer submit; the stub answered it with ask_user_question carrying the unique question and both option markers',
      firstReq !== undefined && emittedAsk !== undefined
        && emittedAsk.arguments.includes(ASK_QUESTION)
        && emittedAsk.arguments.includes(ASK_OPT_A) && emittedAsk.arguments.includes(ASK_OPT_B),
      `phase=${firstReq?.phase ?? 'unreached'}; emittedCall=${(emittedAsk?.arguments ?? 'none').slice(0, 300)}`)
    if (firstReq === undefined) return
    flow.evidence.firstRequest = { phase: firstReq.phase, stream: firstReq.stream }

    // Ring: the REAL TUI panel paints the question and both numbered option
    // rows. A bare marker is not proof: the transcript echoes the tool args,
    // and 120 columns truncate that echo before the options. Require the
    // panel overlay anchor + both numbered rows + the navigation footer.
    const rendered = await waitPane((o) =>
      o.includes(ASK_QUESTION)
        && o.includes(askPanelRow(1, ASK_OPT_A))
        && o.includes(askPanelRow(2, ASK_OPT_B))
        && ASK_OVERLAY.test(o) && ASK_PANEL_NAV.test(o),
    ASK_RENDER_MS)
    renderFrame = rendered.out
    writeFileSync(join(SCRATCH_ROOT, `comp-l3-${legName}-render.txt`), renderFrame)
    flow.step('real TUI renders the ask overlay with the full question and both numbered option rows',
      rendered.ok,
      rendered.ok
        ? `question=${ASK_QUESTION}; rows=[${askPanelRow(1, ASK_OPT_A)}, ${askPanelRow(2, ASK_OPT_B)}]; nav=${ASK_PANEL_NAV_LABEL}`
        : `panel anchors missing; frame tail=${rendered.out.slice(-500)}`)
    if (!rendered.ok) return

    // Ring: real keys. Single-select contract: Enter on the options phase
    // picks the highlighted FIRST option and opens review, then Enter submits.
    // One path only (no digit fallback) — if it does not settle, the leg is red.
    const reviewBaseline = await capture()
    const baselineClean = !reviewBaseline.includes('Submit answers') && !reviewBaseline.includes('Review answers')
    flow.step('baseline before the select key: the review page is not already open (Submit answers absent)',
      baselineClean,
      `baselineHasSubmit=${reviewBaseline.includes('Submit answers')}; frameTail=${reviewBaseline.slice(-200)}`)
    if (!baselineClean) return
    reviewKeys = 'Enter'
    sendKeys('Enter')
    const review = await waitPane((o) => o.includes('Submit answers') || o.includes('Review answers'), ASK_KEY_MS)
    flow.step('real Enter selects the first option and opens the review page (Submit answers visible)',
      review.ok,
      `keys=${reviewKeys}; frame=${review.ok ? 'Submit answers visible' : review.out.slice(-400)}`)
    if (!review.ok) return

    // Timing: the answer is not replayed to the model until the user submits.
    const preSubmitCounts = stub.requests.map((r) => (r.toolResults ?? []).length)
    const noResultBeforeSubmit = preSubmitCounts.every((n) => n === 0)
    flow.step('before the answer was submitted no tool result existed on the wire (the pick is not replayed early)',
      noResultBeforeSubmit,
      `requests=${stub.requests.length}; resultCounts=${JSON.stringify(preSubmitCounts)}; phases=${stub.requests.map((r) => r.phase).join(',')}`)
    if (!noResultBeforeSubmit) return

    sendKeys('Enter')
    const clean = (o) => !ASK_OVERLAY.test(o)
    const closed1 = await waitPane(clean, ASK_CLOSE_MS)
    await sleep(ASK_POLL_MS)
    const closed2 = closed1.ok ? await waitPane(clean, ASK_POLL_MS * 4) : { ok: false, out: closed1.out }
    const closed = { ok: closed1.ok && closed2.ok, out: closed2.ok ? closed2.out : closed1.out }
    closedFrame = closed.out
    flow.step('real Enter submits the answers and the overlay stays closed across two consecutive clean samples',
      closed.ok,
      closed.ok ? 'no Question(/Review answers/Submit answers/Type something./确认回答/确认并发送/输入自定义答案) in either sample'
        : `overlay still open; frame tail=${closed.out.slice(-500)}`)
    if (!closed.ok) return

    // Ring: the host's REAL tool result (not a driver stub) carries the pick
    // into the next model request.
    const looped = await stubObserve(stub, (obs) => {
      for (const r of obs) {
        for (const t of r.toolResults ?? []) if (t.includes(ASK_OPT_A)) return r
      }
      return undefined
    }, { timeoutMs: ASK_LOOP_MS })
    const noBeta = looped !== undefined && !(looped.toolResults ?? []).some((t) => t.includes(ASK_OPT_B))
    const replayed = looped !== undefined && (looped.toolCalls ?? []).some((c) =>
      c.name === 'ask_user_question' && c.arguments.includes(ASK_QUESTION)
        && c.arguments.includes(ASK_OPT_A) && c.arguments.includes(ASK_OPT_B))
    flow.step('host replayed the ask_user_question call on the wire AND sent the selected option back as a real tool result',
      looped !== undefined && noBeta && replayed,
      `phase=${looped?.phase ?? 'unreached'}; replayed=${replayed}; toolResult=${JSON.stringify(looped?.toolResults ?? []).slice(0, 300)}; betaAbsent=${noBeta}`)
    const closedTurn = await stubObserve(stub, (obs) => obs.some((r) => r.phase === 'ask-loop'), { timeoutMs: ASK_LOOP_MS })
    flow.step('model turn closed after the answer (the host replayed the tool result and got the closing text)',
      closedTurn !== undefined,
      `askLoopRequests=${stub.requests.filter((r) => r.phase === 'ask-loop').length}; totalRequests=${stub.requests.length}; closingText=${ASK_DONE}`)
    if (closedTurn === undefined) return

    // The closing text must be painted into the TUI, not merely present in a
    // stub request record (which is the same source as the previous step).
    const closing = await waitPane((o) => o.includes(ASK_DONE), ASK_CLOSE_MS)
    closingFrame = closing.out
    writeFileSync(join(SCRATCH_ROOT, `comp-l3-${legName}-closing.txt`), closing.out)
    flow.step('closing text is actually painted into the TUI transcript after the tool result',
      closing.ok,
      closing.ok ? `done=${ASK_DONE}` : `frame tail=${closing.out.slice(-500)}`)
    if (!closing.ok) return

    // Ring: durable journal. Each session is a multi-frame zstd jsonl under
    // $DSH_HOME/sessions. A hit must be in a file WITH A MTIME NOT EARLIER
    // THAN THIS ROUND'S START (sessions/ was purged at leg entry).
    const deadline = Date.now() + ASK_JOURNAL_MS
    while (Date.now() < deadline && journalHit === null) {
      for (const file of walkFiles(journalRoot)) {
        if (!file.endsWith('.jsonl.zstd')) continue
        let st
        try { st = statSync(file) } catch { continue }
        if (!(st.mtimeMs >= askLegStartMs)) continue
        const r = spawnSync('zstd', ['-dc', file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
        if (r.status !== 0) continue
        for (const line of r.stdout.split('\n')) {
          if (!line.includes('ask')) continue
          let row
          try { row = JSON.parse(line) } catch { continue }
          const p = row?.payload ?? row?.data ?? {}
          if (String(row?.type ?? '').includes('ask/responded') || p.kind === 'ask.responded') {
            if (p.outcome === 'approved' || p.settleReason === 'answered') {
              journalHit = {
                file: basename(file), path: file, sessionId: basename(dirname(file)),
                mtimeMs: st.mtimeMs, mtime: new Date(st.mtimeMs).toISOString(),
                roundStartedAt: new Date(askLegStartMs).toISOString(),
                type: row.type, kind: p.kind, askKind: p.askKind, outcome: p.outcome, settleReason: p.settleReason,
              }
              break
            }
          }
        }
        if (journalHit !== null) break
      }
      if (journalHit === null) await sleep(ASK_POLL_MS)
    }
    flow.step('host journal records the ask as responded/approved in a file written this round (mtime >= round start, sessions/ purged)',
      journalHit !== null,
      journalHit !== null ? JSON.stringify(journalHit) : `no responded/approved row with mtime >= ${new Date(askLegStartMs).toISOString()} under ${journalRoot}`)
  } finally {
    await reap()
  }
}

const storeTextOf = (p) => {
  try { return readFileSync(p, 'utf8') } catch { return '' }
}
const readFileSafe = (p) => {
  try { return readFileSync(p, 'utf8') } catch { return '' }
}

// ---------------------------------------------------------------------------
// Main.
// ---------------------------------------------------------------------------
async function main() {
  mkdirSync(PROOF_DIR, { recursive: true })
  const flows = []

  if (spawnSync('dsh', ['--version'], { encoding: 'utf8', timeout: 15_000 }).status !== 0) {
    process.stdout.write('comp-l3: global dsh CLI not resolvable — NOT RUN\n')
    process.exit(2)
  }

  const base = await ensureCompBase()
  if (!base.ok) {
    const result = {
      generatedAt: new Date().toISOString(),
      base: { stage: base.stage, absent: base.absent ?? undefined, detail: base.detail },
      flows: flows.map((f) => ({ plugin: f.plugin, level: f.level, steps: f.steps, passed: f.passed, evidence: f.evidence })),
      pass: 0,
      fail: 0,
      notRun: 'environment missing (exit 2)',
    }
    writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2) + '\n')
    process.stdout.write(`comp-l3: NOT RUN (${base.stage}) — ${JSON.stringify(base.absent ?? base.detail ?? '').slice(0, 300)}\n`)
    process.exit(2)
  }

  const defs = [
    ['orchestrator', 'A', flowOrchestrator],
    ['cron', 'A', flowCron],
    ['workflow', 'A', flowWorkflow],
    ['dcp', 'A', flowDcp],
    ['model-sync', 'B', flowModelSync],
    ['ask-tui', 'A', flowAskTui],
  ]
  const selected = ONLY_FLOW !== '' ? defs.filter(([name]) => name === ONLY_FLOW) : defs
  if (selected.length === 0) {
    process.stdout.write(`comp-l3: unknown --flow "${ONLY_FLOW}" — NOT RUN\n`)
    process.exit(2)
  }

  // Real-host mutual exclusion: one stub + one live host at a time.
  for (const [name, level, fn] of selected) {
    const flow = makeFlow(name, level)
    flows.push(flow)
    log(`=== leg ${name} (level ${level}) ===`)
    const stub = name === 'ask-tui' ? await createAskStubLlm() : await createStubLlm({ label: name })
    try {
      await fn(stub, flow)
    } catch (error) {
      flow.step('leg completed without driver crash', false, `${error?.stack ?? error?.message ?? String(error)}`.slice(0, 500))
    } finally {
      await stub.close()
    }
    flow.passed = flow.steps.length > 0 && flow.steps.every((s) => s.ok)
    flow.evidence.stubRequests = stub.requests.length
  }

  if (askNotRun !== '') {
    const result = {
      generatedAt: new Date().toISOString(),
      base: { home: BASE_HOME, provenance: base.provenance, profileDir: base.profileDir, installed: base.installed },
      flows: flows.map((f) => ({ plugin: f.plugin, level: f.level, steps: f.steps, passed: f.passed, evidence: f.evidence })),
      pass: 0,
      fail: 0,
      notRun: askNotRun,
    }
    writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2) + '\n')
    process.stdout.write(`comp-l3: NOT RUN — ${askNotRun}\n`)
    process.exit(2)
  }

  const pass = flows.filter((f) => f.passed).length
  const fail = flows.length - pass
  const result = {
    generatedAt: new Date().toISOString(),
    base: { home: BASE_HOME, provenance: base.provenance, profileDir: base.profileDir, installed: base.installed },
    flows: flows.map((f) => ({ plugin: f.plugin, level: f.level, steps: f.steps, passed: f.passed, evidence: f.evidence })),
    pass,
    fail,
  }
  writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2) + '\n')
  for (const f of flows) {
    process.stdout.write(`comp-l3: ${f.plugin} (${f.level}) ${f.passed ? 'PASS' : 'FAIL'} — ${f.steps.filter((s) => s.ok).length}/${f.steps.length} steps\n`)
  }
  process.stdout.write(`comp-l3: result ${RESULT_PATH} pass=${pass} fail=${fail}\n`)
  process.exit(fail > 0 ? 1 : 0)
}

main().catch((error) => {
  process.stdout.write(`comp-l3: crashed ${error?.stack ?? String(error)}\n`)
  process.exit(2)
})
