// WP3a (testpar-01 §3.1) — comp-base pinned profile builder.
//
// harness 级精确 pin，不动产品代码：
// 1. run the REAL in-process provisioner against a scratch home with
//    DSH_OPENTUI_COMPANION_LATEST=off (companion step skipped entirely)
// 2. `dsh plugin add <pkg>@<floor>` each of the 18 default companions,
//    exact pins (same command shape as provision-inproc-profile.mjs:1033)
// 3. readback every landed version == floor, the name@pin method of
//    provision-inproc-profile.mjs:1052-1057 (exit 0 is not proof).
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_PROFILE } from '../../packages/shell/scripts/lib/profile-name.mjs'
import { provisionScratchProfile } from './scratch-profile.mjs'
import { companionFloorTable, preflightFloors } from './comp-floor.mjs'

export { companionFloorTable, parseCaretFloor, preflightFloors } from './comp-floor.mjs'

/** <home>/profiles/<DEFAULT_PROFILE> — the inproc profile directory. */
export function compBaseProfileDir(home) {
  return join(home, 'profiles', DEFAULT_PROFILE)
}

/** Version actually mounted in the profile node_modules, or undefined.
 *  Same read as provision-inproc-profile.mjs:872 installedCompanionVersion. */
export function installedCompanionVersion(profileDir, name) {
  try {
    return JSON.parse(readFileSync(join(profileDir, 'node_modules', ...name.split('/'), 'package.json'), 'utf8')).version
  } catch {
    return undefined
  }
}

/**
 * Reuse predicate for an existing comp-base profile (issue #65): a base is
 * reusable ONLY when EVERY floor's installed version equals its floor exactly
 * (the comp-L1 per-plugin readback contract). Returns the off-floor or absent
 * entries with their landed version; `length === 0` <=> reusable. A bare
 * package.json + @aiwayds entry head-count is NOT sufficient — after a floor
 * table bump a stale base must rebuild, never silently reuse.
 */
export function offFloorCompanions(profileDir, floors) {
  return floors
    .map((f) => ({ ...f, landed: installedCompanionVersion(profileDir, f.pkg) }))
    .filter((f) => f.landed !== f.floor)
}

function pluginAdd(pkg, pin, { home, profileDir, timeoutMs, env = process.env }) {
  // Command shape mirrors the provisioner's companion step (1033): profile
  // NAME + DSH_HOME, cwd at the profile dir — proven usage, no extra flags.
  return spawnSync('dsh', ['plugin', '--profile', DEFAULT_PROFILE, 'add', `${pkg}@${pin}`], {
    encoding: 'utf8',
    env: { ...env, DSH_HOME: home },
    cwd: profileDir,
    timeout: timeoutMs,
  })
}

/**
 * Build the pinned comp-base profile in a scratch home.
 *
 * @param {object} opts
 * @param {string} opts.home scratch DSH_HOME (create it; never the real ~/.dsh)
 * @param {string} opts.repo repo root (locates the provisioner + scripts lib)
 * @param {boolean} [opts.preflight=true] run the registry existence preflight
 *   first; any absent floor aborts BEFORE provisioning with `{ stage:'preflight', absent }`
 *   — the caller exits 2 and reports the absent list.
 * @returns {{ ok: true, preflight, provisioned, installed, failed: [] }
 *          | { ok: false, stage, absent? , detail? }}
 */
export async function buildCompBaseProfile({
  home,
  repo,
  env = process.env,
  preflight = true,
  installTimeoutMs = 120_000,
  provisionTimeoutMs = 600_000,
  onLog = () => {},
}) {
  if (!home || !repo) throw new Error('buildCompBaseProfile requires home and repo')
  // The provisioner refuses to create the home itself ("must share the
  // existing Harness home") — a scratch builder owns and creates its home.
  mkdirSync(home, { recursive: true })
  const floors = companionFloorTable()

  let present = floors
  if (preflight) {
    onLog(`preflight: checking ${floors.length} floors against the registry`)
    const pre = await preflightFloors(floors, { env })
    if (pre.absent.length > 0) {
      return { ok: false, stage: 'preflight', absent: pre.absent, present: pre.present }
    }
    present = pre.present
    onLog(`preflight: ${present.length}/${floors.length} floors exist in the registry`)
  }

  // Step 1: real provisioner, companion step OFF (scratch-profile.mjs pattern,
  // HOME=DSH_HOME=scratch). Reuses its PASS marker as the success contract.
  onLog('provisioning base profile (companions OFF)')
  provisionScratchProfile({
    home,
    repo,
    env: { ...env, DSH_OPENTUI_COMPANION_LATEST: 'off' },
    timeoutMs: provisionTimeoutMs,
  })
  const profileDir = compBaseProfileDir(home)

  // Step 2+3: exact-pin add + name@pin readback per companion.
  const installed = []
  const failed = []
  for (const entry of present) {
    onLog(`add ${entry.pkg}@${entry.floor}`)
    const run = pluginAdd(entry.pkg, entry.floor, { home, profileDir, timeoutMs: installTimeoutMs, env })
    const output = `${run.stdout ?? ''}${run.stderr ?? ''}`
    const version = installedCompanionVersion(profileDir, entry.pkg)
    const bundles = manifestBundles(profileDir)
    if (run.error || run.status !== 0) {
      failed.push({ ...entry, stage: 'add', detail: output.slice(-1500) })
      continue
    }
    if (version !== entry.floor) {
      failed.push({ ...entry, stage: 'readback', landed: version ?? 'absent', detail: output.slice(-500) })
      continue
    }
    installed.push({ ...entry, version, inBundles: bundles.includes(entry.pkg) })
  }

  return { ok: failed.length === 0, home, profile: DEFAULT_PROFILE, profileDir, installed, failed }
}

function manifestBundles(profileDir) {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    return manifest?.dsh?.profile?.bundles ?? []
  } catch {
    return []
  }
}
