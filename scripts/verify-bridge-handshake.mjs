#!/usr/bin/env node
/**
 * Headless bridge handshake gate (T8). Spawns an INSTALLED dsh host (never the
 * repo checkout) against a fresh DSH_HOME with DSH_OPENTUI_BRIDGE_STDIO=1,
 * sends `bridge.ping` (asserting `protocolVersion:1`) followed by
 * `modelCatalog` (asserting non-empty provider groups over the real host/inproc
 * surface), then terminates the host so CI does not hang on its FS watchers.
 *
 *   node scripts/verify-bridge-handshake.mjs <dsh-bin> <dsh-home> [deadline-ms]
 *
 * stdout is the protocol channel; the raw reply is echoed to this process's
 * stdout so the CI log carries the exact frame. The host's stderr is echoed on
 * failure (and always, prefixed, to this process's stderr) so a missing reply
 * comes with context instead of a bare exit code.
 */
import { spawn } from 'node:child_process'
import { DEFAULT_PROFILE } from '../packages/shell/scripts/lib/profile-name.mjs'

const [dshBin, dshHome, deadlineRaw] = process.argv.slice(2)
if (!dshBin || !dshHome) {
  console.error('usage: verify-bridge-handshake.mjs <dsh-bin> <dsh-home> [deadline-ms]')
  process.exit(2)
}
const deadlineMs = Number(deadlineRaw ?? 25000)
if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) {
  console.error(`[bridge-handshake] invalid deadline: ${deadlineRaw}`)
  process.exit(2)
}

const PING = '{"id":1,"method":"bridge.ping"}'
const CATALOG = '{"id":2,"method":"modelCatalog"}'

const child = spawn(dshBin, ['--profile', DEFAULT_PROFILE], {
  env: {
    ...process.env,
    DSH_HOME: dshHome,
    DSH_OPENTUI_BRIDGE_STDIO: '1',
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY || 'sk-smoke-dummy',
  },
  stdio: ['pipe', 'pipe', 'pipe'],
})

let stdout = ''
let stderr = ''
let lineBuffer = ''
let gotPing = false
let sentCatalog = false
let gotCatalog = false
let catalogProviders = []
let catalogError
let terminated = false
let spawnError
const timers = []

const clearTimers = () => {
  for (const t of timers) clearTimeout(t)
  timers.length = 0
}

/** Terminate the host: TERM first, KILL for survivors. Idempotent. */
function terminate(signal = 'SIGTERM') {
  if (terminated) return
  terminated = true
  try {
    child.kill(signal)
  } catch {
    /* already gone */
  }
}

function scheduleShutdown() {
  // Give the host a beat to flush, then stop it — the bridge keeps FS
  // watchers alive so EOF alone does not reliably end the process.
  timers.push(setTimeout(() => terminate('SIGTERM'), 250))
  timers.push(setTimeout(() => terminate('SIGKILL'), 2000))
}

function handleLine(rawLine) {
  const line = rawLine.trim()
  if (!line.startsWith('{')) return
  let frame
  try {
    frame = JSON.parse(line)
  } catch {
    return
  }

  if (!gotPing && frame.id === 1 && frame.ok === true && frame.result?.protocolVersion === 1) {
    gotPing = true
    if (!sentCatalog) {
      sentCatalog = true
      try {
        child.stdin.write(`${CATALOG}\n`)
      } catch {
        /* stdin gone */
      }
    }
    return
  }

  if (frame.id === 2 && !gotCatalog && !catalogError) {
    if (frame.ok !== true) {
      catalogError = `modelCatalog returned ok=false: ${JSON.stringify(frame.error ?? frame)}`
      scheduleShutdown()
      return
    }
    const groups = frame.result?.groups
    if (!Array.isArray(groups) || groups.length === 0) {
      catalogError = `modelCatalog returned empty/invalid groups: ${JSON.stringify(frame.result)}`
      scheduleShutdown()
      return
    }
    const valid = groups.some(
      (g) => g && typeof g.id === 'string' && g.id.length > 0 && Array.isArray(g.models) && g.models.length > 0,
    )
    if (!valid) {
      catalogError = `modelCatalog groups contained no routable models: ${JSON.stringify(groups)}`
      scheduleShutdown()
      return
    }
    catalogProviders = groups.map((g) => String(g.id))
    gotCatalog = true
    scheduleShutdown()
  }
}

child.stdout.setEncoding('utf8')
child.stderr.setEncoding('utf8')
child.stdout.on('data', (chunk) => {
  stdout += chunk
  lineBuffer += chunk
  let nl = lineBuffer.indexOf('\n')
  while (nl !== -1) {
    handleLine(lineBuffer.slice(0, nl))
    lineBuffer = lineBuffer.slice(nl + 1)
    nl = lineBuffer.indexOf('\n')
  }
})
child.stderr.on('data', (chunk) => {
  stderr += chunk
})
child.on('error', (err) => {
  spawnError = err
  clearTimers()
})

// Send the ping once the bridge has had time to attach its stdin listener;
// retry once in case a slow host boot missed the first write.
timers.push(setTimeout(() => {
  if (!gotPing) {
    try {
      child.stdin.write(`${PING}\n`)
    } catch {
      /* stdin gone */
    }
  }
}, 400))
timers.push(setTimeout(() => {
  if (!gotPing) {
    try {
      child.stdin.write(`${PING}\n`)
    } catch {
      /* stdin gone */
    }
  }
}, 4000))

// Overall deadline: never hang the job; kill and let the exit handler fail.
timers.push(setTimeout(() => {
  if (!gotPing || !gotCatalog) terminate('SIGTERM')
  timers.push(setTimeout(() => terminate('SIGKILL'), 1500))
}, deadlineMs))

child.on('close', () => {
  if (lineBuffer.trim()) handleLine(lineBuffer)
  clearTimers()
  try {
    child.stdin.end()
  } catch {
    /* already closed */
  }

  // The exact frame the host emitted is the primary evidence.
  process.stdout.write(`--- bridge handshake stdout (raw) ---\n${stdout}`)
  if (!stdout.endsWith('\n')) process.stdout.write('\n')
  process.stdout.write('--- end bridge handshake stdout ---\n')

  if (stderr.trim()) {
    process.stderr.write(`--- bridge handshake stderr (raw) ---\n${stderr}`)
    if (!stderr.endsWith('\n')) process.stderr.write('\n')
    process.stderr.write('--- end bridge handshake stderr ---\n')
  }

  if (spawnError) {
    console.error(`[bridge-handshake] could not spawn ${dshBin}: ${spawnError.message}`)
    process.exit(1)
  }
  if (!gotPing) {
    console.error(`[bridge-handshake] FAIL — no bridge.ping protocolVersion:1 reply within ${deadlineMs}ms`)
    console.error(`[bridge-handshake] sent: ${PING}`)
    console.error(`[bridge-handshake] DSH_HOME: ${dshHome}`)
    process.exit(1)
  }
  if (catalogError || !gotCatalog) {
    console.error(`[bridge-handshake] FAIL — ${catalogError ?? `no modelCatalog reply within ${deadlineMs}ms`}`)
    console.error(`[bridge-handshake] sent: ${CATALOG}`)
    console.error(`[bridge-handshake] DSH_HOME: ${dshHome}`)
    process.exit(1)
  }
  console.log(`[bridge-handshake] PASS — bridge.ping (protocolVersion:1) + modelCatalog (${catalogProviders.join(', ')})`)
  process.exit(0)
})
