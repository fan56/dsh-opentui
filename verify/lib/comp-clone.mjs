// WP3a (testpar-01 §3.1) — comp-base profile clone + boot handshake.
//
// 克隆保真清单 (design.md §3.1, 复评 P2-1) — cpSync verified four ways:
//   1. `.bin` relative symlink semantics preserved (dereference:false)
//   2. no absolute scratch-path residue in config/cache files (scan + rewrite)
//   3. `.provision.lock` excluded (a clone must never inherit a run lock)
//   4. the patch-ownership sidecar (`.patch-ownership.json`) copies with the body
// plus "克隆体真实 boot 一次成功" — a real `dsh` boot answering the stdio
// bridge handshake (bridge.hello / bridge.ping, the bridge-families.mjs
// contract) against the CLONE.
import { spawn } from 'node:child_process'
import {
  cpSync, existsSync, mkdirSync, readFileSync, readlinkSync, readdirSync,
  rmSync, statSync, writeFileSync, lstatSync,
} from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_PROFILE } from '../../packages/shell/scripts/lib/profile-name.mjs'

const LOCK_NAME = '.provision.lock'
const SIDECAR_NAME = '.patch-ownership.json'
const SLEEP = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Clone one profile directory with fidelity verification.
 * `pathRewrite`: array of {from, to} absolute-path replacements applied to
 *   root-level config files — kills absolute scratch-home residue (e.g. the
 *   manifest recording the provisioning home).
 * Throws when any fidelity point fails, so callers never boot a bad clone.
 */
export function cloneProfile(srcProfileDir, dstProfileDir, { pathRewrite = [], onLog = () => {} } = {}) {
  if (!existsSync(join(srcProfileDir, 'package.json'))) {
    throw new Error(`cloneProfile: ${srcProfileDir} does not look like a profile dir (no package.json)`)
  }
  rmSync(dstProfileDir, { recursive: true, force: true })
  mkdirSync(dstProfileDir, { recursive: true })

  // (1)(3)(4): copy preserving symlinks, skipping the run lock.
  // verbatimSymlinks is REQUIRED: default cpSync resolves every link to its
  // absolute target, which would leave clone .bin entries pointing INTO the
  // source home (real observed failure mode) — the exact residue the
  // fidelity list forbids. Verbatim keeps `../pkg/...` relative semantics.
  const binSymlinks = []
  cpSync(srcProfileDir, dstProfileDir, {
    recursive: true,
    dereference: false,
    verbatimSymlinks: true,
    force: true,
    filter: (src) => {
      const base = src === srcProfileDir ? '' : src.slice(srcProfileDir.length + 1)
      if (base === LOCK_NAME) return false
      // Record .bin relative symlinks for the fidelity check below.
      if (base.startsWith('node_modules/.bin/') && lstatSync(src).isSymbolicLink()) {
        binSymlinks.push({ base, target: readlinkSync(src) })
      }
      return true
    },
  })

  const report = {
    srcProfileDir,
    dstProfileDir,
    lockExcluded: !existsSync(join(dstProfileDir, LOCK_NAME)),
    sidecarCopied: existsSync(join(srcProfileDir, SIDECAR_NAME))
      ? existsSync(join(dstProfileDir, SIDECAR_NAME))
      : null, // null: source had no sidecar
    binSymlinks: { total: binSymlinks.length, relative: 0, broken: 0 },
    rewritten: [],
    residue: [],
  }

  // (1) verify every .bin symlink survived as a RELATIVE symlink and actually
  // resolves inside the clone — an absolute target is residue (points into
  // the source home) and counts as broken.
  const binDir = join(dstProfileDir, 'node_modules', '.bin')
  if (existsSync(binDir)) {
    for (const name of readdirSync(binDir)) {
      const p = join(binDir, name)
      const st = lstatSync(p)
      if (!st.isSymbolicLink()) continue
      const target = readlinkSync(p)
      if (target.startsWith('/')) { report.binSymlinks.broken++; continue }
      report.binSymlinks.relative++
      const resolved = join(binDir, target)
      if (!existsSync(resolved)) {
        report.binSymlinks.broken++
        report.residue.push({ file: `node_modules/.bin/${name}`, path: `${target} (dangling)` })
      }
    }
  }

  // (2) absolute-path residue: scan root-level config/state files and the
  // bounded state dirs; rewrite `pathRewrite` hits, record anything left.
  const scanTargets = readdirSync(dstProfileDir).filter((name) => {
    const st = statSync(join(dstProfileDir, name))
    return st.isFile() && /\.(json|lock|yml|yaml|txt)$/.test(name)
  })
  for (const name of scanTargets) {
    const file = join(dstProfileDir, name)
    let text
    try { text = readFileSync(file, 'utf8') } catch { continue }
    let updated = text
    for (const { from, to } of pathRewrite) {
      if (updated.includes(from)) {
        updated = updated.split(from).join(to)
        report.rewritten.push({ file: name, from })
      }
    }
    if (updated !== text) writeFileSync(file, updated)
    for (const { from } of pathRewrite) {
      if (updated.includes(from)) report.residue.push({ file: name, path: from })
    }
  }

  if (!report.lockExcluded) throw new Error(`cloneProfile: ${LOCK_NAME} leaked into the clone`)
  if (report.residue.length > 0) {
    throw new Error(`cloneProfile: absolute-path residue in clone: ${JSON.stringify(report.residue)}`)
  }
  if (report.sidecarCopied === false) throw new Error(`cloneProfile: ${SIDECAR_NAME} failed to copy`)
  onLog(`clone: ${report.binSymlinks.total} .bin symlink entries, ${report.rewritten.length} path rewrite(s)`)
  return report
}

/**
 * Boot a cloned home once over the real stdio bridge and complete the
 * handshake (same contract as e2e/families/lib/bridge-families.mjs: spawn
 * `dsh --profile <p>` with DSH_OPENTUI_BRIDGE_STDIO=1, NDJSON frames).
 * Returns { ok, hello, ping, stderrTail } and always reaps the child.
 */
export async function bootHandshake({
  home,
  profile = DEFAULT_PROFILE,
  bootMs = 15_000,
  env = process.env,
  onLog = () => {},
} = {}) {
  const child = spawn('dsh', ['--profile', profile], {
    env: { ...env, DSH_HOME: home, DSH_OPENTUI_BRIDGE_STDIO: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const replies = new Map()
  let stdoutBuf = ''
  let stderrTail = ''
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
      } catch { /* non-JSON line: ignore */ }
    }
  })
  child.stderr.on('data', (chunk) => { stderrTail = (stderrTail + chunk.toString()).slice(-2000) })
  const waitReply = async (id) => {
    const deadline = Date.now() + bootMs
    while (Date.now() < deadline) {
      if (replies.has(String(id))) return replies.get(String(id))
      await SLEEP(100)
    }
    return undefined
  }
  try {
    child.stdin.write(JSON.stringify({ id: 1, method: 'bridge.hello', params: { protocolVersion: 1 } }) + '\n')
    const hello = await waitReply(1)
    child.stdin.write(JSON.stringify({ id: 2, method: 'bridge.ping' }) + '\n')
    const ping = await waitReply(2)
    const ok = hello !== undefined && ping !== undefined
    onLog(ok ? 'boot handshake: hello+ping replied' : `boot handshake: NO reply (stderr: ${stderrTail.slice(-300)})`)
    return { ok, hello, ping, stderrTail }
  } finally {
    try { child.kill('SIGTERM') } catch { /* already dead */ }
    // Reap so the mutually-exclusive real-host lane never leaks orphans
    // (025-w1a orphan race precedent).
    await Promise.race([
      new Promise((resolve) => child.once('exit', resolve)),
      SLEEP(3000).then(() => { try { child.kill('SIGKILL') } catch { /* dead */ } }),
    ])
  }
}
