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
function projectRows(raw, { nameKeys = ['name', 'id'], ownerKeys = ['plugin', 'pluginName', 'owner', 'bundle', 'source'] } = {}) {
  return asArray(unwrap(asRecord(raw).result)).map((row) => {
    const rec = asRecord(row)
    const name = nameKeys.map((k) => asText(rec[k])).find(Boolean)
    const owner = ownerKeys.map((k) => asText(rec[k])).find(Boolean)
    return { name, owner }
  }).filter((row) => row.name !== undefined)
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

    // Session-scoped command face: commands.list REQUIRES an agentId
    // (observed: "BAD_PARAMS: commands/list agentId required"). Look it up on
    // the session face first; fall back to session.open's reply.
    const sessionList = await request('session.list', {})
    probes['session.list'] = sessionList
    const listRow = asArray(unwrap(asRecord(sessionList).result)).map(asRecord)
      .find((r) => asText(r.agentId) !== undefined)
    let agentId = listRow === undefined ? undefined : asText(listRow.agentId)
    let sessionId
    if (agentId === undefined) {
      const open = await request('session.open', { mode: 'new' })
      probes['session.open'] = open
      const openRec = asRecord(unwrap(open?.result) ?? open?.result)
      sessionId = asText(openRec.sessionId) ?? asText(asRecord(openRec.session).id)
      agentId = asText(openRec.agentId) ?? asText(asRecord(openRec.session).agentId)
    }
    const commandRows = await request('commands.list', { ...(agentId ? { agentId } : {}) })
    probes['commands.list'] = commandRows
    if (sessionId !== undefined) {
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
    // Command rows carry `plugin`/`owner` on the 027 face; group what we can,
    // keep per-plugin unknown rows visible in probes for re-projection.
    for (const row of projectRows(commandRows)) {
      const owner = row.owner
      const hit = floors?.find((f) => owner === f.pkg || owner === f.short || owner === `dsh-${f.short}`)
      if (hit) byPlugin[hit.pkg].commands.push(row.name)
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
