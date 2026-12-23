#!/usr/bin/env node
// WP3b (testpar-01 design §3.1/§2.1; preregistered #7) — comp-L1 domain leg:
// pinned comp-base assembly + real boot + surface inventory.
//
// Flow (each step fails loud, never silent-green):
//   1. floor preflight   — npm view per floor pin (verify/lib/comp-floor);
//                          any absent release -> exit 2 + absent list.
//   2. comp-base build   — pinned profile in COMP_BASE_HOME (default
//                          /tmp/comp-l1-base). An existing base whose 18
//                          installed versions all equal their floor is REUSED
//                          (per-runner build-once sharing model, design §3.1
//                          P2-1); otherwise built via verify/lib/comp-base.
//   3. bootHandshake     — one real `dsh` boot of the base over the stdio
//                          bridge answering bridge.hello + bridge.ping.
//   4. surface inventory — verify/lib/comp-surface probes the host face and
//                          writes companion-matrix.json into the domain OUT
//                          dir (COMP_OUT, injected by scripts/test-parallel.mjs;
//                          when absent the matrix lands at
//                          .proof/testpar-01/companion-matrix.json).
//
// Exit codes (repo convention): 0 = green (18/18 pinned + mounted, matrix
// written) / 1 = product failure (install/readback mismatch, boot handshake
// dead, mounted < expected) / 2 = environment (dsh missing, floor release
// absent from the registry, provisioning infrastructure failure) — NOT RUN,
// never a pass.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildCompBaseProfile,
  compBaseProfileDir,
  companionFloorTable,
  offFloorCompanions,
  preflightFloors,
} from './lib/comp-base.mjs'
import { bootHandshake } from './lib/comp-clone.mjs'
import { inventorySurface, projectRows } from './lib/comp-surface.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const FALLBACK_OUT = join(ROOT, '.proof', 'testpar-01')
const DEFAULT_BASE_HOME = '/tmp/comp-l1-base'

const log = (msg) => console.log(`comp-l1: ${msg}`)

// commandExists — same PATH probe as scripts/test-parallel.mjs (kept in sync).
const commandExists = (cmd) => {
	const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
	for (const dir of (process.env.PATH || '').split(delimiter)) {
		if (!dir) continue
		for (const ext of exts) if (existsSync(join(dir, cmd + ext))) return true
	}
	return false
}

// Domain OUT dir: COMP_OUT is injected by the runner (parallel-domains.mjs
// comp env contract). Without it (standalone run) fall back to the proof dir.
const outDir = process.env.COMP_OUT || FALLBACK_OUT
mkdirSync(outDir, { recursive: true })

const result = {
  domain: 'comp-L1',
  mounted: 0,
  expected: 0,
  commandRows: 0,
  baseHome: null,
  baseReused: false,
  unmounted: [],
  disabled: [],
  matrixPath: null,
  ok: false,
}

const finish = (code, detail) => {
  result.ok = code === 0
  result.exit = code
  const resultPath = join(outDir, 'comp-l1-result.json')
  try {
    writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`)
  } catch (error) {
    log(`result JSON write failed: ${error.message}`)
  }
  console.log(`comp-l1: RESULT ${JSON.stringify(result)}`)
  if (code !== 0) console.error(`comp-l1: ${detail}`)
  else log(detail)
  process.exit(code)
}

// --- 0. host prerequisites (mirror the runner's comp requireEnv: the dsh CLI
// is the one this leg actually spawns; npm is needed by the preflight) -------
if (!commandExists('dsh')) finish(2, 'dsh not on PATH — environment missing (NOT RUN)')
if (!commandExists('npm')) finish(2, 'npm not on PATH — environment missing (NOT RUN)')

// --- 1. floor preflight (preregistered #7: any absent release -> exit 2 +
// absent list; run even when the base is reused, it is the domain contract) --
const floors = companionFloorTable()
if (floors.length === 0) finish(2, 'companion floor table is empty — catalog drift; refusing reuse/build (NOT RUN)')
result.expected = floors.length
log(`floor preflight: ${floors.length} pinned floors against the registry`)
const pre = await preflightFloors(floors)
if (pre.absent.length > 0) {
  result.absent = pre.absent
  finish(2, `floor preflight: ${pre.absent.length} floor release(s) absent — NOT RUN\n  - ${pre.absent.map((a) => `${a.pkg}@${a.floor} (${a.reason})`).join('\n  - ')}`)
}
log(`floor preflight: ${pre.present.length}/${floors.length} floors exist in the registry`)

// --- 2. comp-base build (reuse a complete base; build-once sharing model) ---
const home = process.env.COMP_BASE_HOME || DEFAULT_BASE_HOME
result.baseHome = home
const profileDir = compBaseProfileDir(home)
const baseComplete = offFloorCompanions(profileDir, floors).length === 0
if (baseComplete) {
  result.baseReused = true
  log(`comp-base: reusing existing pinned profile at ${profileDir} (${floors.length}/${floors.length} floors already installed)`)
} else {
  log(`comp-base: building pinned profile in ${profileDir}`)
  let built
  try {
    built = await buildCompBaseProfile({ home, repo: ROOT, preflight: false, onLog: log })
  } catch (error) {
    // Provisioning infrastructure failure (scratch-profile throws: pnpm
    // install crash, PASS marker missing) — environment, NOT RUN.
    finish(2, `comp-base provisioning failed — environment missing (NOT RUN)\n${String(error.message).slice(-1500)}`)
  }
  if (!built.ok) {
    // Registry was clean (step 1) yet add/readback mismatched: product failure.
    result.installFailed = built.failed
    finish(1, `comp-base build failed at stage "${built.stage ?? 'install'}": ${built.failed.length} companion(s) not at floor\n  - ${built.failed.map((f) => `${f.pkg}@${f.floor} stage=${f.stage} landed=${f.landed ?? 'n/a'}`).join('\n  - ')}`)
  }
  log(`comp-base: built — ${built.installed.length}/${floors.length} pinned installs verified by name@floor readback`)
}

// --- 3. bootHandshake (design §3.1: the profile must really boot once) ------
log('bootHandshake: booting the comp-base profile over the stdio bridge')
const boot = await bootHandshake({ home, onLog: log })
result.boot = { ok: boot.ok, hello: boot.hello !== undefined, ping: boot.ping !== undefined }
if (!boot.ok) {
  finish(1, `bootHandshake failed — the comp-base profile does not answer bridge.hello/bridge.ping (stderr tail: ${boot.stderrTail.slice(-400)})`)
}

// --- 4. surface inventory -> companion-matrix.json (18/18 mounted gate) -----
log('surface: probing pluginManager/commands faces for the matrix')
const matrix = await inventorySurface({ home, floors, onLog: log })
const entries = Object.values(matrix.plugins)
result.mounted = entries.filter((p) => p.mounted).length
result.unmounted = entries.filter((p) => !p.mounted).map((p) => p.short)
result.disabled = entries.filter((p) => p.mounted && p.enabled === false).map((p) => p.short)
result.matrixPath = join(outDir, 'companion-matrix.json')
writeFileSync(result.matrixPath, `${JSON.stringify(matrix, null, 2)}\n`)
log(`companion-matrix.json written: ${result.matrixPath}`)
result.commandRows = projectRows(matrix.probes?.['commands.list']).length

if (!existsSync(result.matrixPath)) finish(1, 'companion-matrix.json did not land on disk')
if (result.mounted !== result.expected) {
  finish(1, `mounted ${result.mounted}/${result.expected} — unmounted: ${result.unmounted.join(', ') || 'n/a'}`)
}
// Issue #68 command-face contract gate (review P1-1): a mounted-only green
// would miss a wire drift back to BAD_PARAMS / 0 rows — the command face
// must answer clean (no error recorded) AND project at least one row.
const commandListError = matrix.diagnostics?.commandsListError ?? null
if (commandListError !== null || result.commandRows === 0) {
  finish(1, `command-face contract red: commandsListError=${JSON.stringify(commandListError)} projectedRows=${result.commandRows}`)
}
finish(0, `comp-L1 green: ${result.mounted}/${result.expected} pinned companions mounted, ${result.commandRows} command rows, matrix + result JSON in ${outDir}`)
