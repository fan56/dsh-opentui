// WP3a (testpar-01 §3.1) — companion floor parsing + registry existence
// preflight for the pinned comp-base profile.
//
// floor = the exact lower-bound version of a caret declaredRange
// (^0.21.0 -> 0.21.0). npm versions are immutable, so installing `pkg@floor`
// is deterministic (design.md §3.1: "npm 版本不可变 ⇒ 18/18 确定性").
//
// No product code is touched: the catalog is READ from
// packages/shell/scripts/lib/{inproc-companions,companion-policy}.mjs.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { COMPANIONS, COMPANION_QUERY_TIMEOUT_MS } from '../../packages/shell/scripts/lib/inproc-companions.mjs'
import { DEFAULT_COMPANION_IDS } from '../../packages/shell/scripts/lib/companion-policy.mjs'

const execFileAsync = promisify(execFile)

/**
 * Parse a caret range's exact lower-bound version.
 * `^0.21.0` -> `0.21.0`. Anything not shaped `^x.y.z` throws: a catalog
 * format drift must fail loud here instead of installing a wrong pin.
 */
export function parseCaretFloor(declaredRange) {
  const match = /^\^(\d+\.\d+\.\d+)(?:[-+][0-9A-Za-z.-]+)?$/.exec(String(declaredRange).trim())
  if (!match) throw new Error(`parseCaretFloor: unsupported declaredRange "${declaredRange}" (expect ^x.y.z)`)
  return match[1]
}

/**
 * The pinned floor list for the default companion roster, in policy order.
 * Each row: { pkg, short, declaredRange, floor }.
 */
export function companionFloorTable({
  companions = COMPANIONS,
  defaultIds = DEFAULT_COMPANION_IDS,
} = {}) {
  return defaultIds
    .map((id) => companions.find((entry) => entry.short === id))
    .filter(Boolean)
    .map((entry) => ({
      pkg: entry.name,
      short: entry.short,
      declaredRange: entry.declaredRange,
      floor: parseCaretFloor(entry.declaredRange),
    }))
}

async function viewFloorVersion(pkg, floor, { timeoutMs, cwd, env, exec } = {}) {
  const run = exec ?? execFileAsync
  // `npm view <pkg>@<exact> version --json` -> the exact version string when
  // the release exists, empty/non-zero output when it does not.
  const out = await run('npm', ['view', `${pkg}@${floor}`, 'version', '--json'], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
  })
  const stdout = typeof out === 'string' ? out : String(out?.stdout ?? '')
  const parsed = JSON.parse(stdout)
  const version = Array.isArray(parsed) ? parsed.at(-1) : parsed
  return typeof version === 'string' ? version.trim().replace(/^v/, '') : null
}

/**
 * Check every floor release exists in the registry before any install.
 * Missing release / timeout / registry error => the entry lands in `absent`;
 * the caller must exit 2 with that list (00-preregistered-expected.md #7:
 * "floor 存在性预检缺失任一 → 域 exit 2 并报缺席名单").
 * Bounded concurrency so one slow registry cannot stretch the batch.
 */
export async function preflightFloors(entries, {
  timeoutMs = COMPANION_QUERY_TIMEOUT_MS,
  concurrency = 4,
  cwd,
  env = process.env,
  exec,
} = {}) {
  const present = new Array(entries.length).fill(null)
  const absent = new Array(entries.length).fill(null)
  let cursor = 0
  const worker = async () => {
    while (cursor < entries.length) {
      const index = cursor++
      const entry = entries[index]
      try {
        const resolved = await viewFloorVersion(entry.pkg, entry.floor, { timeoutMs, cwd, env, exec })
        if (resolved === entry.floor) present[index] = { ...entry, resolvedVersion: resolved }
        else absent[index] = { ...entry, reason: `registry returned ${resolved ?? 'no release'} for ${entry.pkg}@${entry.floor}` }
      } catch (error) {
        const reason = error?.killed
          ? `npm view timed out after ${timeoutMs}ms`
          : error?.message?.split('\n')[0]?.slice(0, 200) || 'npm view failed'
        absent[index] = { ...entry, reason }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, entries.length)) }, worker))
  return { present: present.filter(Boolean), absent: absent.filter(Boolean) }
}
