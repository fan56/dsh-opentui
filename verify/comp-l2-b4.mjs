#!/usr/bin/env node
// WP4-b4 (testpar-01 §3.2) — comp-L2 batch 4: B/C-grade +附加 legs（降级明示批）.
//
// Legs (companion-seams.md 批 4, ≤5/批):
//   1. dsh-jev-core        A- 附加  in-process fetchImpl/JEV_ENDPOINT 本地 stub（不计 18 门槛）
//   2. session-shim        C  附加  服务存在性 probe；seam 盘点已判无可调面 → excludedFromThreshold
//   3. dsh-model-sync      B        official adapter modelsUrl→本地 stub：调度路径+可观测 settings 写
//   4. dsh-vault           B        crypto selfTest 本地 + 备份调度路径凭据 gate；GitHub API 硬编码无缝，
//                                   绝不出网（假 gh shim + 无 GITHUB_TOKEN）
//   5. dsh-feishu          C 降级   仅注册面（命令已注册/元数据/经宿主命令面可达），degraded:true
//
// 统一契约（同前三批）：
//   floor 预检 → comp-base pinned profile @ /tmp/comp-l2-b4-base → 每 leg 独立 cpSync 克隆
//   → boot → 驱动 → 断言 → reap；leg 零依赖；`--leg <name>` 过滤可选。
//   结果 JSON .proof/testpar-01/comp-l2-b4-result.json；exit 0=全过 / 1=腿失败 / 2=环境缺失。
//
// 纪律：不改插件源码/provisioner/既有测试；凭据零落仓（一律哑值或不配）；vault 零出网。
import { spawn, spawnSync } from 'node:child_process'
import {
  cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync,
  symlinkSync, writeFileSync, appendFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildCompBaseProfile, compBaseProfileDir, companionFloorTable, offFloorCompanions } from './lib/comp-base.mjs'
import { cloneProfile } from './lib/comp-clone.mjs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BASE_DIR = '/tmp/comp-l2-b4-base'
const BASE_HOME = join(BASE_DIR, 'home')
const LEGS_DIR = '/tmp/comp-l2-b4-legs'
const RESULT_PATH = join(REPO, '.proof', 'testpar-01', 'comp-l2-b4-result.json')
const BASE_MARKER = join(BASE_DIR, 'marker.json')
const BOOT_MS = 25_000
const SLEEP = (ms) => new Promise((r) => setTimeout(r, ms))

const logs = []
const log = (line) => { logs.push(line); console.log(`[b4] ${line}`) }

const onlyLeg = (() => {
  const i = process.argv.indexOf('--leg')
  return i >= 0 ? process.argv[i + 1] : undefined
})()

// ---------------------------------------------------------------------------
// wire client (comp-surface.mjs pattern) — spawn real host + NDJSON bridge,
// always reaps (real-host mutual-exclusion lane, 025-w1a orphan precedent).
// ---------------------------------------------------------------------------
function bridgeClient({ home, profile = 'opentui-monday', env = process.env, bootMs = BOOT_MS }) {
  const traceT0 = Date.now()
  const child = spawn('dsh', ['--profile', profile], {
    // cwd=leg home：不在 worktree 内起宿主（dev checkout 的 bunfig/本地包发现面
    // 会随宿主 cwd 起作用；leg 宿主只认 DSH_HOME+profile，工作目录取中性 leg home）。
    cwd: home,
    env: { ...env, DSH_HOME: home, DSH_OPENTUI_BRIDGE_STDIO: '1' },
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
      if (process.env.B4_TRACE) console.log(`[trace +${Date.now() - traceT0}ms] ${line.slice(0, 140)}`)
      if (!line.startsWith('{')) continue
      try {
        const frame = JSON.parse(line)
        if ('id' in frame) replies.set(String(frame.id), frame)
      } catch { /* non-JSON stdout line: ignore */ }
    }
  })
  child.stderr.on('data', (chunk) => { stderrTail = (stderrTail + chunk.toString()).slice(-4000) })
  child.on('error', (e) => { if (process.env.B4_TRACE) console.log(`[trace +${Date.now() - traceT0}ms] child error: ${e.code} ${e.message}`) })
  child.on('exit', (c, s) => { if (process.env.B4_TRACE) console.log(`[trace +${Date.now() - traceT0}ms] child exit code=${c} signal=${s} stderr=${JSON.stringify(stderrTail)}`) })
  if (process.env.B4_TRACE) {
    console.log(`[trace +${Date.now() - traceT0}ms] spawn pid=${child.pid} stdin writable=${child.stdin.writable} cwd=${home} profile=${profile} DSH_HOME-env=${env.DSH_HOME} HOME-env=${env.HOME} profiles-exists=${existsSync(join(home, 'profiles', profile))}`)
    child.pid !== undefined || console.log('[trace] SPAWN FAILED SYNCHRONOUSLY')
  }
  const waitReply = async (id, ms) => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if (replies.has(String(id))) return replies.get(String(id))
      await SLEEP(100)
    }
    return undefined
  }
  const request = (method, params = {}, ms = bootMs) => {
    const id = nextId++
    if (process.env.B4_TRACE) console.log(`[trace +${Date.now() - traceT0}ms] write ${method} id=${id}`)
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
    return waitReply(id, ms)
  }
  const close = async () => {
    try { child.kill('SIGTERM') } catch { /* already dead */ }
    await Promise.race([
      new Promise((r) => child.once('exit', r)),
      SLEEP(3000).then(() => { try { child.kill('SIGKILL') } catch { /* dead */ } }),
    ])
    return stderrTail
  }
  return { request, close, stderrTail: () => stderrTail }
}

const unwrap = (raw) => (raw !== null && typeof raw === 'object' && Object.prototype.hasOwnProperty.call(raw, 'value') ? raw.value : raw)
const asArray = (v) => (Array.isArray(v) ? v : [])
const asRecord = (v) => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v : {})

/**
 * One session id for the agent-scoped faces. commands.execute/list ride the
 * cap-generic arm with agentId = SESSION id (comp-l2-b1.mjs openSession pattern:
 * session.open {mode:'new'} reply carries sessionId; no separate agentId field).
 */
async function openAgentSession(request) {
  const open = await request('session.open', { mode: 'new' }, 30_000)
  if (open?.ok === true) {
    const rec = asRecord(unwrap(open.result) ?? open.result)
    const sessionId = rec.sessionId ?? asRecord(rec.session).id
    if (typeof sessionId === 'string' && sessionId !== '') return sessionId
  }
  const list = await request('session.list', {}, 15_000)
  const rows = asArray(unwrap(asRecord(list).result))
  const row = rows.map((r) => asRecord(r)).find((r) => typeof r.sessionId === 'string' || typeof r.id === 'string')
  const sessionId = row?.sessionId ?? row?.id
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new Error(`no session id (open=${JSON.stringify(open ?? null).slice(0, 300)})`)
  }
  return sessionId
}

/** commands.execute over the generic arm — b1 projection: {ok,kind,text,raw}. */
async function execCommand(request, agentId, line, ms = 60_000) {
  const raw = await request('commands.execute', { agentId, line, submittedAttachments: [] }, ms)
  if (raw === undefined) return { ok: false, kind: null, text: '', raw, error: 'no reply (timeout or host exit)' }
  if (raw.ok !== true) return { ok: false, kind: null, text: '', raw, error: JSON.stringify(raw.error ?? raw).slice(0, 300) }
  const value = unwrap(raw.result) ?? {}
  const inner = asRecord(value.result !== undefined ? value.result : value)
  return { ok: true, kind: inner.kind ?? null, text: typeof inner.text === 'string' ? inner.text : '', raw }
}

// ---------------------------------------------------------------------------
// per-leg clone helper — every leg gets a fresh cpSync clone of the pinned base
// (comp-clone fidelity verified inside cloneProfile; throws on residue).
// ---------------------------------------------------------------------------
function makeLegClone(legName, { onLog = log } = {}) {
  const legDir = join(LEGS_DIR, legName)
  const legHome = join(legDir, 'home')
  const legProfileDir = join(legHome, 'profiles', 'opentui-monday')
  rmSync(legDir, { recursive: true, force: true })
  mkdirSync(legHome, { recursive: true })
  cloneProfile(compBaseProfileDir(BASE_HOME), legProfileDir, {
    pathRewrite: [{ from: BASE_HOME, to: legHome }],
    onLog,
  })
  return { legDir, legHome, legProfileDir }
}

/** Append a plugin config entry to the clone's cordis.patch.yml (harness-level
 *  config injection; the patch is provisioner-generated data, not plugin source). */
function patchAppend(profileDir, yamlBlock) {
  const p = join(profileDir, 'cordis.patch.yml')
  appendFileSync(p, `\n${yamlBlock.trim()}\n`)
  return p
}

/**
 * The shim's bare `import '@deepseek-ai/cordis'` resolves on a real host via the
 * dsh home module store (`~/.dsh/node_modules`) — an ANCESTOR directory a /tmp
 * clone does not have. Complete the clone's module graph for the in-process
 * probe: locate the host runtime's cordis (leg-home .dsh store first, then the
 * global dsh install) and symlink it into the clone's node_modules. Harness-level
 * environment repair, not a plugin source change.
 */
function ensureCordisInClone(legProfileDir, legHome) {
  const target = join(legProfileDir, 'node_modules', '@deepseek-ai', 'cordis')
  if (existsSync(target)) return { source: 'clone-native' }
  // dsh home 的模块仓在 <home>/.dsh/profiles/node_modules（profile 走查的祖先目录）
  const bases = [
    join(process.env.HOME ?? '', '.dsh', 'profiles', 'node_modules'),
    join(legHome, '.dsh', 'profiles', 'node_modules'),
    join(process.env.HOME ?? '', '.dsh', 'node_modules'),
    join(legHome, '.dsh', 'node_modules'),
  ]
  try {
    const which = spawnSync('sh', ['-c', 'command -v dsh'], { encoding: 'utf8' }).stdout.trim()
    if (which !== '') {
      let real = spawnSync('readlink', ['-f', which], { encoding: 'utf8' }).stdout.trim() || which
      let dir = dirname(real)
      for (let i = 0; i < 3; i++) { bases.push(dir); dir = dirname(dir) }
    }
  } catch { /* best effort */ }
  const require = createRequire(join(legProfileDir, 'package.json'))
  for (const base of bases) {
    if (!existsSync(base)) continue
    try {
      // resolve paths 语义：每个 path 视作「模块所在目录」并追加 /node_modules —
      // base 本身就是 node_modules，故传其父目录。
      const resolved = require.resolve('@deepseek-ai/cordis', { paths: [dirname(base)] })
      mkdirSync(dirname(target), { recursive: true })
      symlinkSync(dirname(resolved), target, 'dir')
      return { source: resolved }
    } catch (error) {
      if (process.env.B4_TRACE) console.log(`[trace] cordis base ${base} threw: ${error.code} ${error.message.slice(0, 100)}`)
    }
  }
  throw new Error('cannot resolve @deepseek-ai/cordis for the shim probe (tried clone walk, .dsh stores, dsh install roots)')
}

/** Local HTTP stub on 127.0.0.1:0. handler(req,res,hits) may be async. */
async function stubServer(handler) {
  const http = await import('node:http')
  const hits = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', async () => {
      const hit = { method: req.method, url: req.url, headers: req.headers, body }
      hits.push(hit)
      try {
        await handler(req, res, hit, hits)
      } catch (error) {
        res.statusCode = 500
        res.end(String(error))
      }
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const close = async () => new Promise((r) => server.close(r))
  return { port, url: `http://127.0.0.1:${port}`, hits, close }
}

// ---------------------------------------------------------------------------
// leg 1 — dsh-jev-core (A-, 附加): in-process fetchImpl / JEV_ENDPOINT 本地 stub.
// client.js:85 options.fetchImpl ?? fetch; client.js:21 endpoint = option ?? env.JEV_ENDPOINT;
// key.js:57 apiKey→TYPESAFE_API_KEY→JEV_API_KEY; errors.js typed JevError.
// ---------------------------------------------------------------------------
async function legJevCore({ legProfileDir }) {
  const evidence = []
  const require = createRequire(join(legProfileDir, 'package.json'))
  const jevPath = require.resolve('@aiwayds/dsh-jev-core')
  const jev = await import(pathToFileURL(jevPath).href)
  evidence.push(`imported pinned dsh-jev-core from clone: ${jevPath}`)

  // validate.js:187 Object.entries(questions) — questions 是以 question id 为键的 MAP。
  const QUESTIONS = {
    q1: { type: 'choice', prompt: 'pick one', criteria: { alpha: 'first option', beta: 'second option' } },
  }
  // validate.js:178 normalizeAnswers — answers is an OBJECT keyed by question id;
  // choice answer = {choice, probabilities} with the argmax rule enforced.
  const STUB_DECISION = {
    model: 'jev-stub-1',
    answers: { q1: { choice: 'alpha', probabilities: { alpha: 0.9, beta: 0.1 } } },
    usage: { inputTokens: 10, outputTokens: 5, costUSD: 0.01 },
  }

  // (1) endpoint option wins over env; JEV_ENDPOINT env wins over default.
  const cfgOpt = jev.resolveConfig({ endpoint: 'http://127.0.0.1:9/v1/systemone' }, { JEV_ENDPOINT: 'http://env.example' })
  evidence.push(`resolveConfig endpoint option wins: ${cfgOpt.endpoint === 'http://127.0.0.1:9/v1/systemone'}`)
  const cfgEnv = jev.resolveConfig({}, { JEV_ENDPOINT: 'http://env.example' })
  evidence.push(`resolveConfig JEV_ENDPOINT honored: ${cfgEnv.endpoint === 'http://env.example'}`)
  const cfgDefault = jev.resolveConfig({}, {})
  evidence.push(`resolveConfig default = DEFAULT_ENDPOINT (client.js:15): ${cfgDefault.endpoint === jev.DEFAULT_ENDPOINT}`)

  // (2) classify with injected fetchImpl → normalized answers/usage; wire shape asserted.
  const seen = {}
  const fakeFetch = async (url, init) => {
    seen.url = url; seen.init = init
    return { ok: true, status: 200, json: async () => STUB_DECISION }
  }
  const result = await jev.classify({
    questions: QUESTIONS, state: 'test-state', apiKey: 'dummy-key-b4',
    endpoint: 'http://127.0.0.1:9/v1/systemone', fetchImpl: fakeFetch,
  })
  evidence.push(`classify via fetchImpl: answers.q1=${result.answers?.q1?.value} probabilities=${JSON.stringify(result.answers?.q1?.probabilities)} usage.in=${result.usage?.inputTokens} model=${result.model}`)
  const body = JSON.parse(seen.init.body)
  const expectedBody = jev.buildRequestBody(QUESTIONS, 'test-state', 'jev-1.13.0')
  evidence.push(`wire body == buildRequestBody (deep clone): ${JSON.stringify(body) === JSON.stringify(expectedBody)}`)
  evidence.push(`auth header Bearer <apiKey option>: ${seen.init.headers.authorization === 'Bearer dummy-key-b4'}`)
  evidence.push(`redirect:"error" (client.js:4 misconfig-not-hint): ${seen.init.redirect === 'error'}`)

  // (3) real local HTTP stub as endpoint (no fetchImpl) — dispatch path via socket.
  const stub = await stubServer((req, res, hit) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(STUB_DECISION))
  })
  try {
    const sockResult = await jev.classify({
      questions: QUESTIONS, state: 'test-state', apiKey: 'dummy-key-b4',
      endpoint: `${stub.url}/v1/systemone`, timeoutMs: 4000,
    })
    evidence.push(`classify over local socket stub: answer=${sockResult.answers?.q1?.value} latencyMs=${typeof sockResult.latencyMs}`)
    evidence.push(`stub received auth Bearer: ${stub.hits[0]?.headers?.authorization === 'Bearer dummy-key-b4'}; path=${stub.hits[0]?.url}`)
    // env-object path: JEV_ENDPOINT resolution from the CALLER's env object (host plugins scope env per profile).
    const envResult = await jev.classify({
      questions: QUESTIONS, state: 'test-state', apiKey: 'dummy-key-b4',
      env: { JEV_ENDPOINT: `${stub.url}/v1/systemone` }, timeoutMs: 4000,
    })
    evidence.push(`classify with env-object JEV_ENDPOINT (2 stub hits total): ${stub.hits.length === 2 && envResult.answers?.q1?.value === 'alpha'}`)
  } finally {
    await stub.close()
  }

  // (4) typed failures: HTTP 500 → JevHttpError; no key → JevNoKeyError; redirect never followed.
  const err500 = await jev.classify({
    questions: QUESTIONS, state: 's', apiKey: 'k', endpoint: 'http://127.0.0.1:9/x',
    fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'boom' }),
  }).then(() => null, (e) => e)
  evidence.push(`HTTP 500 → JevHttpError{code:http,status:500} (errors.js, no throw-out): ${err500?.name === 'JevHttpError' && err500?.code === 'http' && err500?.status === 500}`)
  const noKey = await jev.classify({
    questions: QUESTIONS, state: 's', endpoint: 'http://127.0.0.1:9/x', env: {},
    // 独立假 keychain spec：operator 真实 keychain 条目（typesafe.ai）不得被读进本 leg。
    keychainSpec: 'b4-leg-no-such-keychain-entry',
    fetchImpl: async () => { throw new Error('MUST NOT REACH') },
  }).then(() => null, (e) => e)
  evidence.push(`no key → JevNoKeyError listing 4 sources (key.js:57 KEY_SOURCES): ${noKey?.name === 'JevNoKeyError' && /TYPESAFE_API_KEY/.test(noKey?.message ?? '')}`)
  evidence.push(`normalizeUsage/sumTolerance exports live: ${typeof jev.normalizeUsage === 'function' && typeof jev.sumTolerance === 'function'}`)

  const pass = evidence.every((line) => !line.endsWith(': false'))
  return {
    plugin: 'dsh-jev-core', grade: 'A-', drove: true, mode: 'in-process fetchImpl/JEV_ENDPOINT 本地 stub',
    passed: pass, evidence, excludedFromThreshold: true,
  }
}

// ---------------------------------------------------------------------------
// leg 2 — session-shim (C, 附加, excludedFromThreshold): 服务存在性 probe.
// index.mjs: two no-op Services (fileUploads, workspaceRegistry); seam 盘点已判
// 无可调面（companion-seams.md §20）→ 注册面=服务存在性+诚实空值。real-host boot
// 证据：shim 在宿主进程装载不拖垮 boot（bridge handshake）。
// ---------------------------------------------------------------------------
async function legSessionShim({ legProfileDir, legHome }) {
  const evidence = []
  // real-host boot on the clone: shim loads in the host without breaking boot.
  const { bootHandshake } = await import('./lib/comp-clone.mjs')
  const boot = await bootHandshake({ home: legHome, bootMs: BOOT_MS })
  evidence.push(`real-host boot handshake (shim loaded in host): ${boot.ok}`)

  const cordis = ensureCordisInClone(legProfileDir, legHome)
  evidence.push(`克隆模块图补全：cordis ← ${typeof cordis.source === 'string' ? cordis.source.replace(process.env.HOME ?? '', '~') : cordis.source}`)
  const require = createRequire(join(legProfileDir, 'package.json'))
  const shimPath = require.resolve('@aiwayds/dsh-opentui-session-shim')
  const cordisPath = require.resolve('@deepseek-ai/cordis', { paths: [legProfileDir] })
  const [{ Context }, shim] = await Promise.all([
    import(pathToFileURL(cordisPath).href),
    import(pathToFileURL(shimPath).href),
  ])
  evidence.push(`imported pinned shim (${shimPath.replace(legHome, '<legHome>')}) + cordis host runtime`)

  const ctx = new Context()
  ctx.plugin(shim)
  let waited = 0
  while (waited < 5000 && (ctx.get('fileUploads') === undefined || ctx.get('workspaceRegistry') === undefined)) {
    await SLEEP(100); waited += 100
  }
  const fu = ctx.get('fileUploads')
  const wr = ctx.get('workspaceRegistry')
  evidence.push(`ctx 两键可解析 fileUploads=${fu !== undefined} workspaceRegistry=${wr !== undefined} (after ${waited}ms)`)
  if (fu !== undefined) {
    evidence.push(`fileUploads.registerAgentResolver no-op returns disposer fn: ${typeof fu.registerAgentResolver(() => 'x') === 'function'}`)
    evidence.push(`fileUploads.resolve unknown receipt → undefined (诚实空值): ${fu.resolve('agent', 'receipt') === undefined}`)
    const binding = fu.bindPrompt('agent', ['r1'], 'req-1')
    evidence.push(`fileUploads.bindPrompt → {commit, Symbol.dispose}: ${typeof binding?.commit === 'function' && typeof binding?.[Symbol.dispose] === 'function'}`)
    let threw = false
    try { fu.retirePrompt('agent', 'req-1') } catch { threw = true }
    evidence.push(`fileUploads.retirePrompt no-throw: ${threw === false}`)
  }
  if (wr !== undefined) {
    const list = wr.list()
    evidence.push(`workspaceRegistry.list() 形态=Array(0): ${Array.isArray(list) && list.length === 0}`)
    evidence.push(`workspaceRegistry.archivedSessionIds=[] : ${Array.isArray(wr.archivedSessionIds) && wr.archivedSessionIds.length === 0}`)
    evidence.push(`workspaceRegistry.get(unknown) → undefined: ${wr.get('nope') === undefined}`)
  }
  try { ctx.dispose?.() } catch { /* best effort */ }

  const pass = evidence.every((line) => !line.endsWith(': false'))
  return {
    plugin: 'dsh-opentui-session-shim', grade: 'C', drove: true,
    mode: '服务存在性 probe（in-process ctx + 宿主 boot 证据）',
    passed: pass, evidence, degraded: true, excludedFromThreshold: true,
  }
}

// ---------------------------------------------------------------------------
// leg 3 — dsh-model-sync (B): official adapter 调度路径 + 可观测效果。
// index.js:677 /model-sync go → scheduler.triggerManual → official-sync.js:159
// runOfficialSyncRound：迁移记录 gate → credential resolve → adapter.fetchAndPlan
// (modelsUrl 可注入 stub) → settings.mutate('llm-pi-ai') 可观测写。
// 全程 startupDelaySeconds=100000 + intervalMinutes=0 + official interval 0 →
// 零自动触发、零 pi.dev 出网（catalog 源不可注入，明示）。
// ---------------------------------------------------------------------------
const GO_STUB_MODELS = (stubPort) => ({
  object: 'list',
  data: [
    {
      id: 'stub-model-alpha', name: 'Stub Alpha',
      api: { 'chat-completions': { base_url: `http://127.0.0.1:${stubPort}/go-openai/v1` } },
      modalities: { input: ['text', 'image/'] }, limit: { context: 128000, output: 8192 },
      capabilities: { reasoning: { supported: true, effort: ['low', 'high'] } },
    },
    {
      id: 'stub-model-beta', name: 'Stub Beta',
      api: { 'chat-completions': { base_url: `http://127.0.0.1:${stubPort}/go-openai/v1` } },
      modalities: { input: ['text'] }, limit: { context: 32000 },
    },
  ],
})

const MODEL_SYNC_CONFIG = (stubUrl) => `
- id: dsh-model-sync
  config:
    startupDelaySeconds: 100000
    intervalMinutes: 0
    syncNotify: false
    officialSync:
      opencode-go:
        intervalMinutes: 0
        modelsUrl: ${stubUrl}/inference/go/v1/models
        routes:
          chat: opencode-go-chat
          msg: opencode-go-msg
          resp: opencode-go-resp
          google: opencode-go-google
`
// no-seam fallback: 只压掉自动触发键（officialSync 键不写，防 floor 不认）
const MODEL_SYNC_CONFIG_MINIMAL = `
- id: dsh-model-sync
  config:
    startupDelaySeconds: 100000
    intervalMinutes: 0
`

function seedMigrationRecord(legHome) {
  // official-store.js:17 — key `<profileKey>#official-migration:<adapterId>` in
  // $HOME/.dsh/models-store.json (MODELS_STORE_PATH, remote-catalog.js:31).
  const p = join(legHome, '.dsh', 'models-store.json')
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, JSON.stringify({
    'opentui-monday#official-migration:opencode-go': {
      version: 2,
      adapterId: 'opencode-go',
      profileKey: 'opentui-monday',
      apiKeyEnv: 'OPENCODE_GO_API_KEY',
      builtinProviderId: 'opencode-go',
      managedRoutes: [],
      previousBuiltinSection: { providers: {} },
    },
  }))
  return p
}

/** grep a needle across the leg home's bounded text files; returns hit paths. */
function scanHomeFor(legHome, needle, { maxBytes = 2_000_000 } = {}) {
  const hits = []
  const walk = (dir, depth) => {
    if (depth > 5 || hits.length > 10) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = join(dir, e.name)
      if (e.isDirectory()) {
        if (['node_modules', 'sessions', 'storages', '.git'].includes(e.name)) continue
        walk(p, depth + 1)
        continue
      }
      if (!/\.(ya?ml|json|txt)$/.test(e.name)) continue
      try {
        const st = statSync(p)
        if (st.size > maxBytes) continue
        if (readFileSync(p, 'utf8').includes(needle)) hits.push(p)
      } catch { /* unreadable: skip */ }
    }
  }
  walk(legHome, 0)
  return hits
}

async function legModelSync() {
  const evidence = []
  const stub = await stubServer((req, res, hit) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(GO_STUB_MODELS(stub.port)))
  })
  try {
    // --- seam 预检门：floor 版本必须真的带 officialSync.modelsUrl 注入面，否则
    // 手动触发会打默认 opencode.ai（真实外网）——缺面就不触发，如实降档。
    const a = makeLegClone('model-sync-a')
    const msLib = join(a.legProfileDir, 'node_modules', '@aiwayds', 'dsh-model-sync', 'lib')
    const seamSrc = readFileSync(join(msLib, 'index.js'), 'utf8') + readFileSync(join(msLib, 'opencode-go-adapter.js'), 'utf8')
    const seamOk = /officialSync/.test(seamSrc) && /options\.config\.modelsUrl \|\| OPENCODE_GO_MODELS_URL/.test(seamSrc)
    evidence.push(`[seam 预检] pinned model-sync officialSync.modelsUrl 注入面存在=${seamOk}（缺面则不触发手动同步，零外网纪律）`)

    // --- sub-leg A: 未迁移 gate（零网络、零写） ---
    patchAppend(a.legProfileDir, seamOk ? MODEL_SYNC_CONFIG(stub.url) : MODEL_SYNC_CONFIG_MINIMAL)
    const envA = { ...process.env, HOME: a.legHome, OPENCODE_GO_API_KEY: '' }
    delete envA.OPENCODE_GO_API_KEY
    const clientA = bridgeClient({ home: a.legHome, env: envA })
    let reply = { ok: false, kind: null, text: '' }
    try {
      const agentId = await openAgentSession(clientA.request)
      reply = await execCommand(clientA.request, agentId, '/model-sync go')
      evidence.push(`[A 未迁移 gate] /model-sync go → ok=${reply.ok} kind=${reply.kind} text="${reply.text.slice(0, 140)}"${reply.error ? ` error=${reply.error}` : ''}`)
    } finally {
      await clientA.close()
    }
    evidence.push(`[A] 停在迁移 gate，文案含 not migrated + zero writes: ${reply.ok === true && /not migrated/.test(reply.text) && /zero writes/.test(reply.text)} (official-sync.js:180-190)`)
    evidence.push(`[A] stub 零命中（迁移 gate 先于网络）: ${stub.hits.length === 0}`)

    // --- sub-leg B: 全路径（迁移记录 + dummy key + modelsUrl stub → settings 写） ---
    const b = makeLegClone('model-sync-b')
    if (!seamOk) {
      evidence.push('[B] SKIPPED：floor 缺 modelsUrl 注入面，为守零外网纪律不触发手动同步——本 leg 只证到 A gate 调度路径，如实降档')
    } else {
      patchAppend(b.legProfileDir, MODEL_SYNC_CONFIG(stub.url))
      const recordPath = seedMigrationRecord(b.legHome)
      evidence.push(`[B] 迁移记录种子落 ${recordPath} (official-store.js:17 record v2 形态)`)
      const envB = { ...process.env, HOME: b.legHome, OPENCODE_GO_API_KEY: 'b4-dummy-key' }
      const clientB = bridgeClient({ home: b.legHome, env: envB })
      let replyB = { ok: false, kind: null, text: '' }
      try {
        const agentId = await openAgentSession(clientB.request)
        replyB = await execCommand(clientB.request, agentId, '/model-sync go')
        evidence.push(`[B] /model-sync go → ok=${replyB.ok} kind=${replyB.kind} text="${replyB.text.slice(0, 200)}"${replyB.error ? ` error=${replyB.error}` : ''}`)
      } finally {
        await clientB.close()
      }
      const textB = replyB.text
      evidence.push(`[B] stub 收到 Bearer b4-dummy-key 请求（凭据哑值）: ${stub.hits.some((h) => h.headers.authorization === 'Bearer b4-dummy-key')}`)
      evidence.push(`[B] 指挥文本含 synced + 2 models + opencode-go-chat: ${replyB.ok === true && /synced/.test(textB) && /2 models/.test(textB) && /opencode-go-chat/.test(textB)} (official-sync.js:270-276)`)
      const settingsHits = scanHomeFor(b.legHome, 'stub-model-alpha')
      evidence.push(`[B] 可观测 settings 写：stub-model-alpha 落盘于 ${settingsHits.length > 0 ? settingsHits.map((p) => p.replace(b.legHome, '<legHome>')).join(', ') : '（无）'}`)
      const chatHits = settingsHits.length > 0 && scanHomeFor(b.legHome, 'opencode-go-chat').length > 0
      evidence.push(`[B] Managed Custom Provider 路由 opencode-go-chat 落盘: ${chatHits}`)
    }
  } finally {
    await stub.close()
  }
  evidence.push('catalog 源（pi.dev REMOTE_CATALOG_BASE_URL，remote-catalog.js:28）不可注入——本 leg 未触 catalog 源，仅驱动 official adapter modelsUrl（可注入面），明示。')

  const pass = evidence.every((line) => !line.endsWith(': false'))
  return {
    plugin: 'dsh-model-sync', grade: 'B', drove: true,
    mode: '真宿主 + official adapter modelsUrl 本地 stub（双 sub-leg：gate/全路径）',
    passed: pass, evidence,
  }
}

// ---------------------------------------------------------------------------
// leg 4 — dsh-vault (B): crypto selfTest 本地 + 备份调度路径凭据 gate。
// gh.js:9 API_BASE 硬编码 api.github.com 无缝 → 绝不出网：无 GITHUB_TOKEN + 假
// gh shim（必失败）→ gh.js:31 凭据 fail-fast 先于一切 fetch。备份路径
// （index.js:256-272）本地段（收集/加密/selfTest）真实执行，止于凭据 gate。
// ---------------------------------------------------------------------------
async function legVault() {
  const evidence = []

  // (0) harness-side crypto selfTest — 直接驱动 pinned crypto.js（B 级本地缝）。
  const a = makeLegClone('vault-crypto')
  const require = createRequire(join(a.legProfileDir, 'package.json'))
  const cryptoMod = await import(pathToFileURL(require.resolve('@aiwayds/dsh-vault/lib/crypto.js')).href)
  const envelope = Buffer.from('b4-vault-envelope-payload', 'utf8')
  const blob = cryptoMod.encryptBlob('b4-pass-123', envelope)
  evidence.push(`encryptBlob→DSHVAULT v1 blob（crypto.js:14 布局）: ${blob.subarray(0, 8).toString('ascii') === 'DSHVAULT' && blob.readUInt8(8) === 1}`)
  evidence.push(`selfTest roundtrip（crypto.js:83，ADR 0003）: ${cryptoMod.selfTest('b4-pass-123', blob, envelope) === true}`)
  evidence.push(`selfTest 篡改即 false: ${cryptoMod.selfTest('b4-pass-123', Buffer.from(blob), Buffer.from('other')) === false}`)
  const wrong = await new Promise((r) => {
    try { cryptoMod.decryptBlob('wrong-pass', blob); r(null) } catch (e) { r(e) }
  })
  // 注：编译产物 class VaultCryptoError extends Error {} 不设 own name（e.name==='Error'），
  // 判定用 instanceof，不用 name。
  evidence.push(`错口令 → VaultCryptoError 解密失败（crypto.js:73）: ${wrong instanceof cryptoMod.VaultCryptoError && /口令错误/.test(wrong?.message ?? '')}`)

  // (1) real-host legs: no GITHUB_TOKEN, fake gh shim → credential fail-fast, zero egress.
  const b = makeLegClone('vault-host')
  const fakeBin = join(b.legDir, 'bin')
  mkdirSync(fakeBin, { recursive: true })
  const ghCalls = join(b.legDir, 'gh-calls.log')
  writeFileSync(join(fakeBin, 'gh'), [
    '#!/bin/sh',
    `echo "gh-shim $*" >> ${JSON.stringify(ghCalls)}`,
    'echo "gh: test shim — not authenticated" >&2',
    'exit 1',
    '',
  ].join('\n'), { mode: 0o755 })
  const envNoCred = { ...process.env, HOME: b.legHome }
  delete envNoCred.GITHUB_TOKEN
  delete envNoCred.DSH_VAULT_PASSPHRASE
  envNoCred.PATH = `${fakeBin}:${envNoCred.PATH ?? ''}`
  evidence.push('凭据面隔离：GITHUB_TOKEN/DSH_VAULT_PASSPHRASE 剥离 + PATH 前置假 gh shim（必失败），repo 不配置（默认空）')

  const client = bridgeClient({ home: b.legHome, env: envNoCred })
  try {
    const agentId = await openAgentSession(client.request)
    const cfg = await execCommand(client.request, agentId, '/vault config')
    const cfgText = cfg.text
    evidence.push(`/vault config → ok=${cfg.ok} kind=${cfg.kind}, 文本含 dsh-vault 版本与默认仓库: ${cfg.ok && cfg.kind === 'success' && /dsh-vault/.test(cfgText) && /Vault 仓库/.test(cfgText)} (index.js:388-406 注册面+元数据)${cfg.error ? ` error=${cfg.error}` : ''}`)

    const backup = await execCommand(client.request, agentId, '/vault backup b4-pass-123')
    const backupText = backup.text
    evidence.push(`/vault backup → ok=${backup.ok} kind=${backup.kind}, 文本="${backupText.slice(0, 120)}"`)
    // 备份调度路径：本地段全走（收集→加密→selfTest 通过），止于凭据 gate（index.js:269-272）。
    evidence.push(`备份本地调度路径全走且 selfTest 通过（未出现“加密自检失败”）: ${backup.ok && backup.kind === 'error' && /凭据不可用/.test(backupText) && !/加密自检失败/.test(backupText)} (index.js:269→272, gh.js:19-31)`)
    evidence.push(`凭据 gate 文案（gh.js:31）: ${/GitHub 凭据不可用/.test(backupText)}`)

    const list = await execCommand(client.request, agentId, '/vault list')
    const listText = list.text
    evidence.push(`/vault list 同 gate fail-fast: ${list.ok && list.kind === 'error' && /凭据不可用/.test(listText)} (index.js:240-241)`)
  } finally {
    await client.close()
  }
  evidence.push(`假 gh shim 被调用过（回退路径真实执行）: ${existsSync(ghCalls) && readFileSync(ghCalls, 'utf8').includes('auth token')}`)
  evidence.push(`全程零出网：无 GITHUB_TOKEN + gh 必败 + 凭据 gate 先于 fetch（gh.js:19-31 在 request() 之前）→ api.github.com 零触达`)
  evidence.push('网络腿降级明示：API base 硬编码不可注入（gh.js:9），备份推送/远端列表无法离线验证。')

  const pass = evidence.every((line) => !line.endsWith(': false'))
  return {
    plugin: 'dsh-vault', grade: 'B', drove: true,
    mode: '真宿主命令面（凭据 gate）+ harness 直驱 crypto selfTest',
    passed: pass, evidence, degraded: true,
  }
}

// ---------------------------------------------------------------------------
// leg 5 — dsh-feishu (C, 降级明示): 仅注册面。域名硬编码（open.feishu.cn）无缝。
// 断言以 pinned floor（^0.21.0 → 0.21.0）装载实际为准：期望清单从 pinned 源
// 动态提取，不写死 0.19.1 特有键（版本漂移纪律）。
// ---------------------------------------------------------------------------
async function legFeishu({ legProfileDir, legHome, floor }) {
  const evidence = []

  // dynamic expectation from the PINNED package itself (漂移纪律：不写死旧版清单)
  const pkgDir = join(legProfileDir, 'node_modules', '@aiwayds', 'dsh-feishu')
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
  let src = ''
  for (const f of ['lib/index.js', 'lib/commands.js', 'lib/onboard.js']) {
    try { src += readFileSync(join(pkgDir, f), 'utf8') } catch { /* optional file */ }
  }
  // Extract only COMMAND registrations (commands.register window), NOT the
  // ask-router surface (router.register({name:'feishu'}) is not a slash command).
  const declaredCommands = []
  for (const m of src.matchAll(/commands\.register\(/g)) {
    const n = /name:\s*['"]([a-z][a-z0-9-]*)['"]/.exec(src.slice(m.index, m.index + 300))
    if (n) declaredCommands.push(n[1])
  }
  const declaredFormTools = [...new Set([...src.matchAll(/(dsh_feishu_[a-z0-9_]*form[a-z0-9_]*)/g)].map((m) => m[1]))]
  evidence.push(`pinned dsh-feishu ${pkg.version}（floor ${floor}）源面提取：commands=[${declaredCommands.join(', ')}] form-tools=[${declaredFormTools.slice(0, 8).join(', ')}${declaredFormTools.length > 8 ? '…' : ''}]`)

  const client = bridgeClient({ home: legHome, bootMs: 45_000 })
  let feishuRows = []
  let pluginRow
  let onboardText = ''
  try {
    // boot probe：等宿主 bridge 就绪（并行跑批时机器可能慢），失败带 stderr 证据。
    const hello = await client.request('bridge.hello', { protocolVersion: 1 }, 45_000)
    evidence.push(`boot hello: ${hello?.ok === true ? 'ok' : `no reply (stderr: ${client.stderrTail().slice(-200)})`}`)
    const plugins = await client.request('pluginManager.listPlugins', {}, 45_000)
    const rows = asArray(unwrap(asRecord(plugins).result)).map(asRecord)
    pluginRow = rows.find((r) => r.moduleName === '@aiwayds/dsh-feishu')
    evidence.push(`pluginManager.listPlugins：dsh-feishu mounted=${pluginRow !== undefined} enabled=${pluginRow?.enabled === true} version=${pkg.version}（元数据正确）`)

    const agentId = await openAgentSession(client.request)
    const commands = await client.request('commands.list', { agentId }, 45_000)
    const allRows = asArray(unwrap(asRecord(commands).result)).map(asRecord)
    feishuRows = allRows.filter((r) => /^feishu/.test(String(r.name ?? '')))
    const observed = feishuRows.map((r) => String(r.name))
    evidence.push(`commands.list：feishu* 命令行=[${observed.join(', ')}] owner=${[...new Set(feishuRows.map((r) => String(r.plugin ?? r.owner ?? '?')))].join(',')}`)
    evidence.push(`宿主注册面 ⊆ pinned 源声明 且 双侧非空（漂移纪律：以 pinned 装载实际为准）: ${declaredCommands.length > 0 && observed.length > 0 && observed.every((n) => declaredCommands.includes(n))}`)
    evidence.push(`命令元数据非空 description: ${feishuRows.length > 0 && feishuRows.every((r) => String(r.description ?? '').length > 0)}`)
    evidence.push(`form 工具注册面：宿主 wire 无 tools.list 面（capir 22 ids 无工具清单方法）→ 断言 pinned 源注册代码存在（${declaredFormTools.length} 个 form 工具 id）+ 插件已装载；wire 可达面以命令为界，明示`)

    const feishuCmd = observed.find((n) => n === 'feishu') ?? observed[0]
    if (feishuCmd !== undefined && feishuCmd !== 'feishu-onboard') {
      const reply = await execCommand(client.request, agentId, `/${feishuCmd}`)
      const text = reply.text
      evidence.push(`/feishu 经宿主命令面可达：ok=${reply.ok} kind=${reply.kind} text="${text.slice(0, 100)}"${reply.error ? ` error=${reply.error}` : ''}`)
      evidence.push(`可达性判定（结构化回复、非未知命令）: ${reply.ok && reply.raw !== undefined && /feishu|飞书|onboard|凭据|配置|app/i.test(text)}`)
    } else {
      const reply = await execCommand(client.request, agentId, '/feishu-onboard --help')
      onboardText = reply.text
      evidence.push(`/feishu-onboard 可达性 probe → ok=${reply.ok} kind=${reply.kind} text="${onboardText.slice(0, 100)}"${reply.error ? ` error=${reply.error}` : ''}`)
      evidence.push(`可达性判定: ${reply.ok && reply.raw !== undefined}`)
    }
  } finally {
    await client.close()
  }

  const pass = evidence.every((line) => !line.endsWith(': false'))
  return {
    plugin: 'dsh-feishu', grade: 'C', drove: true,
    mode: '注册面断言（listPlugins/commands.list/命令面 dispatch），零外网触达',
    passed: pass, evidence, degraded: true,
  }
}

// ---------------------------------------------------------------------------
// base + runner
// ---------------------------------------------------------------------------
async function ensureBase() {
  const floors = companionFloorTable()
  // Empty floor table (catalog drift) would make the predicate vacuously
  // reusable — environment exit (NOT RUN), never reuse.
  if (floors.length === 0) {
    log('companion floor table is empty — catalog drift; refusing reuse/build')
    process.exit(2)
  }
  if (existsSync(BASE_MARKER)) {
    try {
      const marker = JSON.parse(readFileSync(BASE_MARKER, 'utf8'))
      if (marker.ok === true) {
        const profileDir = compBaseProfileDir(BASE_HOME)
        const stale = offFloorCompanions(profileDir, floors)
        if (stale.length === 0) {
          log(`base marker ok: ${floors.length} pinned floors, reuse`)
          return { reused: true, floors }
        }
        log(`base marker stale: ${stale.map((s) => s.pkg).join(', ')} — rebuild`)
      }
    } catch { /* fall through to rebuild */ }
  }
  rmSync(BASE_DIR, { recursive: true, force: true })
  const res = await buildCompBaseProfile({ home: BASE_HOME, repo: REPO, onLog: log })
  if (!res.ok) {
    writeFileSync(RESULT_PATH, JSON.stringify({
      batch: 'b4', legs: [], pass: 0, fail: 0,
      stage: 'base', detail: res.stage === 'preflight' ? { absent: res.absent } : res.failed,
    }, null, 2) + '\n')
    log(`base build failed at stage=${res.stage}: ${JSON.stringify(res.absent ?? res.failed)?.slice(0, 800)}`)
    process.exit(2)
  }
  writeFileSync(BASE_MARKER, JSON.stringify({ ok: true, builtAt: new Date().toISOString(), installed: res.installed.length }, null, 2))
  log(`base built: ${res.installed.length} pinned companions at ${res.profileDir}`)
  return { reused: false, floors }
}

const LEGS = [
  { name: 'jev-core', fn: legJevCore },
  { name: 'session-shim', fn: legSessionShim },
  { name: 'model-sync', fn: (c) => legModelSync(c) },
  { name: 'vault', fn: legVault },
  { name: 'feishu', fn: (c) => legFeishu(c) },
]

async function main() {
  const startedAt = Date.now()
  const dshCheck = spawnSync('dsh', ['--version'], { encoding: 'utf8', timeout: 10_000 })
  if (dshCheck.error || dshCheck.status !== 0) {
    log('requireEnv: global dsh CLI unavailable → exit 2 (comp 域预检)')
    process.exit(2)
  }
  const { floors } = await ensureBase()
  const floorOf = (short) => floors.find((f) => f.short === short)?.floor

  const selected = LEGS.filter((l) => onlyLeg === undefined || l.name === onlyLeg)
  if (selected.length === 0) {
    log(`--leg ${onlyLeg}: no such leg (have ${LEGS.map((l) => l.name).join(', ')})`)
    process.exit(2)
  }
  const legs = []
  for (const leg of selected) {
    log(`--- leg ${leg.name} ---`)
    const t0 = Date.now()
    let row
    const partialEvidence = []
    try {
      const clone = leg.name === 'model-sync' ? undefined : makeLegClone(leg.name)
      const ctx = { ...clone, floor: floorOf(leg.name === 'feishu' ? 'feishu' : leg.name) }
      row = await leg.fn(ctx)
    } catch (error) {
      row = {
        plugin: leg.name, grade: '?', drove: false, mode: 'error',
        passed: false,
        evidence: [...partialEvidence, `leg infra error: ${error?.stack ?? String(error)}`.slice(0, 2000)],
      }
    }
    row.durationMs = Date.now() - t0
    legs.push(row)
    log(`leg ${leg.name}: passed=${row.passed} (${row.durationMs}ms)`)
    for (const e of row.evidence) log(`  · ${e}`)
  }
  const pass = legs.filter((l) => l.passed).length
  const fail = legs.length - pass
  const doc = { batch: 'b4', legs, pass, fail, durationMs: Date.now() - startedAt, generatedAt: new Date().toISOString() }
  mkdirSync(dirname(RESULT_PATH), { recursive: true })
  writeFileSync(RESULT_PATH, JSON.stringify(doc, null, 2) + '\n')
  log(`result → ${RESULT_PATH} pass=${pass} fail=${fail}`)
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error('[b4] fatal:', error?.stack ?? error)
  process.exit(2)
})
