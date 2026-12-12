// WP3a (testpar-01 §3.1) — per-companion surface inventory off the host's
// visible face (wire probes only, never plugin source reading).
//
// Probes (generic arm / pluginManager READ ids, same ids the client seam
// consumes in bridge-session-seam.ts):
//   - pluginManager.listPlugins        installed plugin rows (name+version)
//   - session.open {mode:'new'}        one session to scope per-agent probes
//   - commands.list                    host slash command rows (027 face)
// Every raw reply is kept under `probes` so downstream domains can re-project
// without a new boot; `companion-matrix.json` = { generatedAt, home, profile,
// plugins: { <pkg>: { short, floor, installed, version, commands, tools,
// panels } }, probes }.
import { spawn } from 'node:child_process'
import { DEFAULT_PROFILE } from '../../packages/shell/scripts/lib/profile-name.mjs'

const SLEEP = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * One live host + a tiny request client. Always reaps the child (real-host
 * mutual-exclusion lane, 025-w1a orphan race precedent).
 */
async function withBridgeClient({ home, profile = DEFAULT_PROFILE, bootMs = 15_000, env = process.env }, fn) {
  const child = spawn('dsh', ['--profile', profile], {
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
      if (!line.startsWith('{')) continue
      try {
        const frame = JSON.parse(line)
        if ('id' in frame) replies.set(String(frame.id), frame)
      } catch { /* ignore non-JSON stdout lines */ }
    }
  })
  child.stderr.on('data', (chunk) => { stderrTail = (stderrTail + chunk.toString()).slice(-2000) })
  const request = (method, params = {}) => {
    const id = nextId++
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
    return waitReply(id)
  }
  const waitReply = async (id) => {
    const deadline = Date.now() + bootMs
    while (Date.now() < deadline) {
      if (replies.has(String(id))) return replies.get(String(id))
      await SLEEP(100)
    }
    return undefined
  }
  try {
    return await fn({ request, stderrTail: () => stderrTail, kill: () => child.kill('SIGTERM') })
  } finally {
    try { child.kill('SIGTERM') } catch { /* dead */ }
    await Promise.race([
      new Promise((resolve) => child.once('exit', resolve)),
      SLEEP(3000).then(() => { try { child.kill('SIGKILL') } catch { /* dead */ } }),
    ])
  }
}

/** `{value: ...}`-wrapped or bare — accept both (bridge wire convention). */
function unwrap(raw) {
  if (raw !== null && typeof raw === 'object' && Object.prototype.hasOwnProperty.call(raw, 'value')) return raw.value
  return raw
}
const asArray = (v) => (Array.isArray(v) ? v : [])
const asRecord = (v) => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v : {})
const asText = (v) => (typeof v === 'string' ? v : undefined)

/**
 * Collect command/tool/panel names per companion from raw probe payloads.
 * Projection is defensive on purpose: the matrix must not die on a host shape
 * drift, it must record what the host actually said.
 */
export function projectRows(raw, { nameKeys = ['name', 'id'], ownerKeys = ['plugin', 'pluginName', 'owner', 'bundle', 'source'] } = {}) {
  return asArray(unwrap(asRecord(raw).result)).map((row) => {
    const rec = asRecord(row)
    const name = nameKeys.map((k) => asText(rec[k])).find(Boolean)
    const owner = ownerKeys.map((k) => asText(rec[k])).find(Boolean)
    const definitionId = asText(rec.definitionId)
    return { name, owner, definitionId }
  }).filter((row) => row.name !== undefined)
}

/**
 * Session id for the agent-scoped command faces — the L2-proven call shape
 * (verify/comp-l2-b1.mjs openSession / comp-l2-b4.mjs openAgentSession):
 * `session.open {mode:'new'}` carries `sessionId` (bare or `{session:{id}}`);
 * fall back to session.list rows (bare array or `{items:[...]}`). This host's
 * stdio face exposes NO separate agent binding (issue #68: session rows carry
 * no agentId; agent.* candidates all answer UNSUPPORTED) — the cap-generic
 * arm takes the SESSION id as `agentId`.
 * Returns [sessionId, openedNew]: openedNew is true only when the id came
 * from OUR session.open, so only then is the session closed after probes.
 */
export function extractSessionId(openReply, listReply) {
  const openRec = asRecord(unwrap(openReply?.result) ?? openReply?.result)
  const openId = asText(openRec.sessionId) ?? asText(asRecord(openRec.session).id)
  if (openId !== undefined) return [openId, true]
  const listRec = unwrap(asRecord(listReply).result) ?? asRecord(listReply).result
  const rows = asArray(asRecord(listRec).items ?? listRec).map(asRecord)
  const row = rows.find((r) => asText(r.sessionId) !== undefined || asText(r.id) !== undefined)
  if (row === undefined) return [undefined, false]
  return [asText(row.sessionId) ?? asText(row.id), false]
}

/**
 * Group command row names under their owning companion (issue #68: the L1
 * matrix must carry per-plugin command lists, not 0 rows). The live face
 * (observed 2026-12-12) carries NO per-row plugin owner: plugin rows are
 * `{name, description}` and host built-ins add `definitionId`
 * (`@deepseek-ai/dsh-command-*` / `@aiwayds/dsh-<short>`). Attribution is
 * therefore best-effort, strongest evidence first:
 *   1. explicit owner keys (defensive: other hosts may carry plugin/owner);
 *   2. definitionId equal to the pinned pkg or `@aiwayds/dsh-<short>`;
 *   3. command name convention: `name === short` or `name` startsWith
 *      `short-` (feishu -> feishu-onboard), the comp-l2-b4 projection;
 *   4. reverse convention: `short` startsWith `name-` (topics ->
 *      topics-memory, mcp -> mcp-adapter, registry -> registry-config).
 * Rules 2-4 can match SEVERAL floors on prefix pairs (web-search vs
 * web-search-tavily): the LONGEST matching short wins — the most specific
 * pin. Rows matching nothing (host built-ins, unattributable) are dropped
 * here but stay visible under `probes["commands.list"]` for re-projection.
 */
export function groupCommandRows(rawCommandRows, floors) {
  const mostSpecific = (matches) => matches.reduce((best, f) => (f.short.length > best.short.length ? f : best))
  const pick = (matches) => (matches.length > 0 ? mostSpecific(matches) : undefined)
  const table = floors ?? []
  const grouped = new Map(table.map((f) => [f.pkg, []]))
  for (const row of projectRows(rawCommandRows)) {
    const hit =
      table.find((f) => row.owner === f.pkg || row.owner === f.short || row.owner === `dsh-${f.short}`)
      ?? pick(table.filter((f) => row.definitionId === f.pkg || row.definitionId === `@aiwayds/dsh-${f.short}`))
      ?? pick(table.filter((f) => row.name === f.short || row.name.startsWith(`${f.short}-`)))
      ?? pick(table.filter((f) => f.short.startsWith(`${row.name}-`)))
    if (hit) grouped.get(hit.pkg).push(row.name)
  }
  return grouped
}

/**
 * Boot one host, run the probes, group visible surface per companion.
 * @returns companion-matrix.json document (see file header).
 */
export async function inventorySurface({
  home,
  profile = DEFAULT_PROFILE,
  floors, // companionFloorTable() rows: {pkg, short, floor}
  bootMs = 15_000,
  env = process.env,
  onLog = () => {},
} = {}) {
  return withBridgeClient({ home, profile, bootMs, env }, async ({ request, stderrTail }) => {
    const probes = {}
    const boot = await request('bridge.hello', { protocolVersion: 1 })
    probes['bridge.hello'] = boot

    const pluginRows = await request('pluginManager.listPlugins', {})
    probes['pluginManager.listPlugins'] = pluginRows

    // Session-scoped command face: commands.list REQUIRES an agentId and the
    // L2-proven shape passes the SESSION id (issue #68: no agent binding on
    // this host's stdio face — see extractSessionId).
    const sessionList = await request('session.list', {})
    probes['session.list'] = sessionList
    const open = await request('session.open', { mode: 'new' })
    probes['session.open'] = open
    const [sessionId, openedNew] = extractSessionId(open, sessionList)
    const commandRows = await request('commands.list', { ...(sessionId !== undefined ? { agentId: sessionId } : {}) })
    probes['commands.list'] = commandRows
    if (openedNew) {
      await request('session.close', { id: sessionId })
    }

    const byPlugin = {}
    for (const entry of floors ?? []) {
      byPlugin[entry.pkg] = { short: entry.short, floor: entry.floor, mounted: false, moduleName: null, enabled: null, commands: [], tools: [], panels: [] }
    }
    // listPlugins rows are host FIBER registrations: entryId "include:<base>",
    // moduleName the full npm name. A companion is MOUNTED when its module row
    // is present and enabled — this is the host-side visible mount face.
    const pluginRowsRaw = asArray(unwrap(asRecord(pluginRows).result)).map(asRecord)
    for (const rec of pluginRowsRaw) {
      const moduleName = asText(rec.moduleName)
      if (moduleName === undefined) continue
      const hit = floors?.find((f) => moduleName === f.pkg)
      if (hit) {
        byPlugin[hit.pkg].mounted = true
        byPlugin[hit.pkg].moduleName = moduleName
        byPlugin[hit.pkg].enabled = rec.enabled === true
        byPlugin[hit.pkg].entryId = asText(rec.entryId) ?? null
      }
    }
    // Command rows: attribution is best-effort (see groupCommandRows — the
    // live face carries no per-row plugin owner); unattributed rows stay
    // visible in probes for re-projection.
    for (const [pkg, names] of groupCommandRows(commandRows, floors)) {
      byPlugin[pkg].commands = names
    }

    const mounted = Object.entries(byPlugin).filter(([, v]) => v.mounted).length
    onLog(`surface: ${mounted}/${floors?.length ?? 0} pinned companions mounted; ${projectRows(commandRows).length} command rows`)
    return {
      generatedAt: new Date().toISOString(),
      home,
      profile,
      plugins: byPlugin,
      probes,
      diagnostics: { stderrTail: stderrTail(), commandsListError: asRecord(commandRows)?.error ?? null },
    }
  })
}
