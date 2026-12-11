// Parallel test domain registry (testpar-01 design §2.1).
//
// One domain = one independent execution unit (its own subprocess group) that
// can be run alone via `node scripts/test-parallel.mjs --only <domain>`.
// The runner (scripts/test-parallel.mjs) consumes this registry; later work
// packages add comp legs by filling in the `command` hooks left as null here.
//
// Classes:
//   "bun-test"  bun test domains, split PER PACKAGE with cwd=package root
//               (bun only reads the cwd's bunfig.toml; without [test].preload
//               the reactive tests silently vacuum and stay green — see
//               bunfig.toml comments). Runs in the worker pool (N=min(CPU,8)).
//   "real-host" domains that spawn real dsh clients / mock LLMs / named tmux
//               sessions (design §2.4). Mutually exclusive within the class
//               (N=1): e2e/families/FLAKY-LAWS §4 and the 025-w1a orphan
//               race are not re-opened here. Cross-class parallelism with
//               bun-test is allowed.
//   "comp"      companion-plugin coverage (design §3). This batch registers
//               placeholders only: requireEnv precheck + NOT RUN. WP3b wires
//               the command hooks.
//
// Barrier: e2e-family-00pack rebuilds dist/bridge via packages/shell prepack,
// while unit-shell / bridge smoke bun tests READ dist/bridge. So 00pack is
// ordered FIRST in the real-host queue and the bun-test workers hold while it
// runs (design §2.1; assertion: runner timeline, preregistered ②b/⑪).
//
// File classification is COPIED from scripts/test-tier.mjs (classify/isFt/
// walk/E2E_GATED_TESTS). It cannot be imported: test-tier.mjs runs main() at
// module top level, so importing it would execute a full test run. Keep the
// two in sync by review — test-tier.mjs stays the taxonomy source of truth
// and must not be modified by the parallel layer.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { join, relative } from "node:path"

export const CLASSES = { BUN_TEST: "bun-test", REAL_HOST: "real-host", COMP: "comp" }

// --- classification (copied verbatim from scripts/test-tier.mjs) -----------

// test-tier.mjs: same name, same meaning: env-gated e2e bun tests are tier
// e2e, not unit — the parallel unit domains must not swallow them.
const E2E_GATED_TESTS = new Set(["agents-mount-client.test.ts"])

const FT_NAME = /-ft\.test\.tsx?$/
const FT_MARKERS = ["@opentui/core/testing", "testRender(", "createTestRenderer("]

const walk = (dir, out = []) => {
	let entries
	try {
		entries = readdirSync(dir, { withFileTypes: true })
	} catch {
		return out
	}
	for (const entry of entries) {
		if (entry.name === "node_modules" || entry.name.startsWith(".")) continue
		const full = join(dir, entry.name)
		if (entry.isDirectory()) walk(full, out)
		else if (/\.test\.tsx?$/.test(entry.name)) out.push(full)
	}
	return out
}

const allPackageDirs = (ROOT) =>
	readdirSync(join(ROOT, "packages"), { withFileTypes: true })
		.filter((d) => d.isDirectory())
		.map((d) => join(join(ROOT, "packages"), d.name))
		.sort()

const packageDirs = (ROOT) => allPackageDirs(ROOT).filter((pkg) => existsSync(join(pkg, "package.json")))

const isFt = (file) => {
	if (FT_NAME.test(file)) return true
	const src = readFileSync(file, "utf8")
	if (FT_MARKERS.some((m) => src.includes(m))) return true
	// Assembly contracts carry the `verify:` test-name prefix (docs/testing.md).
	return /["'`]verify:/.test(src)
}

// The `verify:` name marker (assembly-contract sentinel, preregistered ⑥).
// A file carrying it EXPECTS at least one `(pass) verify:` line in the bun
// output; the runner turns its absence into a red domain. This is the name-
// level guard against the bunfig-vacuum silent-green failure shape.
const hasVerifyNames = (file) => /["'`]verify:/.test(readFileSync(file, "utf8"))

// classifyFiles(ROOT) -> { unit: Map<pkgDir, fileInfos[]>, ft: Map<...> }
// fileInfo = { abs, rel, verify } where verify = file carries `verify:` names.
// Mirrors test-tier.mjs classify(), minus the e2e tier (gated bun tests stay
// out of the parallel unit/ft domains exactly as they stay out of test-tier's
// unit/ft tiers).
export const classifyFiles = (ROOT) => {
	const tiers = { unit: new Map(), ft: new Map() }
	for (const pkg of packageDirs(ROOT)) {
		for (const file of walk(pkg)) {
			const tier = E2E_GATED_TESTS.has(file.split("/").pop()) ? null : isFt(file) ? "ft" : "unit"
			if (!tier) continue
			if (!tiers[tier].has(pkg)) tiers[tier].set(pkg, [])
			tiers[tier].get(pkg).push({ abs: file, rel: relative(pkg, file), verify: hasVerifyNames(file) })
		}
	}
	for (const m of Object.values(tiers)) for (const files of m.values()) files.sort((a, b) => a.rel.localeCompare(b.rel))
	return tiers
}

// Coverage drift guard: the old per-package `bun test` loop covered EVERY
// package, but this runner executes only packages named in a bun-test domain.
// A newly added package with unit/ft tests but no domain entry would be
// silently skipped. Also cover the blind spot where a new packages/<dir> has
// tests but NO package.json: classifyFiles only walks manifest-bearing dirs,
// so such a dir is neither runnable nor otherwise caught. Return the
// unregistered directory names ([] = in sync).
export const uncoveredUnitFtPackages = (ROOT) => {
	const registered = new Set()
	for (const d of DOMAINS) {
		if (d.class !== CLASSES.BUN_TEST) continue
		for (const pkgs of Object.values(d.packages)) for (const pkg of pkgs) registered.add(pkg)
	}
	const withManifest = new Set(packageDirs(ROOT))
	const uncovered = new Set()
	for (const m of Object.values(classifyFiles(ROOT))) {
		for (const pkg of m.keys()) {
			const name = pkg.split("/").pop()
			if (!registered.has(name)) uncovered.add(name)
		}
	}
	for (const pkg of allPackageDirs(ROOT)) {
		if (withManifest.has(pkg)) continue
		if (walk(pkg).some((file) => !E2E_GATED_TESTS.has(file.split("/").pop()))) uncovered.add(pkg.split("/").pop())
	}
	return [...uncovered].sort()
}

// --- registry --------------------------------------------------------------

const bunDomain = (name, tier, pkgs) => ({ name, class: CLASSES.BUN_TEST, tier, packages: pkgs })

// Real-host env injection contract (WP2 implements the consumer side; the
// variable names here are the agreed list from design §2.1 / WP1 spec item 4):
//   UI_MATRIX_OUT / UI_MATRIX_PORT    ui-matrix captures + port override
//   AGENTS_MOUNT_OUT / AGENTS_MOUNT_PORT
//   STEER_QUEUE_OUT                   steer-queue-repro captures
//   QUEUE_FLUSH_OUT                   queue-flush-repro captures (no dedicated
//                                     domain in this batch — the live leg is
//                                     DSH_E2E_LIVE opt-in; the variable rides
//                                     with the steer-queue domain so WP2's
//                                     default-unchanged contract has one
//                                     injection site)
//   TEXT_LEAK_OUT                     text-leak-audit already env-ized upstream
// PORT bands (shard = the domain's registry ordinal): ui-matrix 18600+shard*2,
// agents-mount 18900+shard*2, comp 18800+shard*2.
// Env values: "OUT" resolves to the domain's run output directory; a
// { portBand } object resolves to `portBand + shard*2` (shard = registry
// ordinal). Args entries equal to "OUT" resolve the same way (family scripts
// take the output dir as their single argument).
const nodeLeg = (script, env) => ({ cmd: "node", args: [script], env })
const bashLeg = (script, args) => ({ cmd: "bash", args: [script, ...args] })

export const DOMAINS = [
	// ---- bun-test class (worker pool, per-package subprocesses) ----
	bunDomain("unit-bridge", "unit", { unit: ["bridge"] }),
	bunDomain("unit-shell", "unit", { unit: ["shell"] }),
	bunDomain("unit-tui-base", "unit", { unit: ["tui-base"] }),
	// unit-misc: two internal subprocesses (i18n + panel-kit), aggregated.
	bunDomain("unit-misc", "unit", { unit: ["i18n", "panel-kit"] }),
	bunDomain("ft-tui-base", "ft", { ft: ["tui-base"] }),
	// ft-shell-panelkit: two internal subprocesses (shell + panel-kit).
	bunDomain("ft-shell-panelkit", "ft", { ft: ["shell", "panel-kit"] }),

	// ---- real-host class (mutex N=1; e2e-family-00pack first = barrier) ----
	{
		name: "e2e-family-00pack",
		class: CLASSES.REAL_HOST,
		// Global barrier: while this runs, bun-test workers hold (design §2.1).
		barrier: true,
		command: bashLeg("e2e/families/00-pack-gate.sh", ["OUT"]),
	},
	{
		name: "ui-matrix",
		class: CLASSES.REAL_HOST,
		command: nodeLeg("verify/ui-matrix.mjs", { UI_MATRIX_OUT: "OUT", UI_MATRIX_PORT: { portBand: 18600 } }),
	},
	{
		name: "ui-text-leak",
		class: CLASSES.REAL_HOST,
		command: nodeLeg("verify/text-leak-audit.mjs", { TEXT_LEAK_OUT: "OUT" }),
	},
	{
		name: "ui-agents-mount",
		class: CLASSES.REAL_HOST,
		command: nodeLeg("verify/agents-mount-repro.mjs", {
			AGENTS_MOUNT_OUT: "OUT",
			AGENTS_MOUNT_PORT: { portBand: 18900 },
		}),
	},
	{
		name: "e2e-flows",
		class: CLASSES.REAL_HOST,
		command: nodeLeg("verify/e2e-flows/run-flows.mjs", {}),
	},
	{
		name: "e2e-steer-queue",
		class: CLASSES.REAL_HOST,
		command: nodeLeg("verify/steer-queue-repro.mjs", { STEER_QUEUE_OUT: "OUT", QUEUE_FLUSH_OUT: "OUT" }),
	},
	{
		name: "e2e-family-10capdomains",
		class: CLASSES.REAL_HOST,
		command: bashLeg("e2e/families/10-capability-domains.sh", ["OUT"]),
	},
	{
		name: "e2e-family-20model",
		class: CLASSES.REAL_HOST,
		command: bashLeg("e2e/families/20-model-domain.sh", ["OUT"]),
	},
	{
		name: "e2e-family-30account",
		class: CLASSES.REAL_HOST,
		command: bashLeg("e2e/families/30-account-credentials-domain.sh", ["OUT"]),
	},
	{
		name: "e2e-family-40exitcode",
		class: CLASSES.REAL_HOST,
		command: bashLeg("e2e/families/40-exit-code.sh", ["OUT"]),
	},
	{
		name: "e2e-family-80keymap",
		class: CLASSES.REAL_HOST,
		command: bashLeg("e2e/families/80-keymap-modality.sh", ["OUT"]),
	},
	// verify-gate family = scripts/real-client-gate.sh reuse, invoked exactly
	// like e2e/families/run-all.sh:77 (exclusive within the mutex class per
	// design §2.3).
	{
		name: "e2e-family-verifygate",
		class: CLASSES.REAL_HOST,
		command: bashLeg("scripts/real-client-gate.sh", ["--out", "OUT"]),
	},

	// ---- comp class (WP3b: command hooks wired) ----
	// requireEnv precheck (design §2.1 / WP1 item 5): dsh CLI, tmux, npm
	// registry reachability. Missing -> NOT RUN (exit 2), never a silent pass.
	// Port band 18800+shard*2 is precomputed per domain for the hooks
	// (mock-llm / dsh host on the comp band). Env injection contract:
	//   COMP_OUT       the domain's run output directory (matrix/result JSON)
	//   COMP_MOCK_PORT mock-llm / dsh host port for the legs that need one
	//   COMP_BASE_HOME the pinned comp-base profile home, built ONCE by the
	//                  comp-L1 leg (verify/comp-l1.mjs, default
	//                  /tmp/comp-l1-base); later legs clone/reuse it (design
	//                  §3.1 build-once model — WP3a libs take home/profile
	//                  args, so sharing needs no lib semantic change)
	// Scheduling: comp domains ride the real-host mutex chain (design §2.4
	// member list: 互斥类含 comp 全域 — one serial chain in
	// scripts/test-parallel.mjs, no second loop), and comp-L1 runs FIRST among
	// them: it builds/shares the pinned comp-base profile the other legs
	// clone/reuse. A hook whose script is not on disk yet (Wave2a/WP4 lands it
	// separately) stays NOT RUN exit 2 "script pending" — never red, never a
	// fake pass.
	compDomain("comp-L1", "comp-l1.mjs"),
	compDomain("comp-L2-b1", "comp-l2-b1.mjs"),
	compDomain("comp-L2-b2", "comp-l2-b2.mjs"),
	compDomain("comp-L2-b3", "comp-l2-b3.mjs"),
	compDomain("comp-L2-b4", "comp-l2-b4.mjs"),
	compDomain("comp-L3", "comp-l3.mjs"),
]

function compDomain(name, script) {
	const env = { COMP_OUT: "OUT", COMP_MOCK_PORT: { portBand: 18800 }, COMP_BASE_HOME: "/tmp/comp-l1-base" }
	return {
		name,
		class: CLASSES.COMP,
		requireEnv: "comp",
		// Hook = node verify/<script>; null keeps the placeholder behavior
		// (precheck + NOT RUN) for any future unwired domain.
		command: script ? nodeLeg(`verify/${script}`, env) : null,
	}
}

// Tier membership. Explicit domain names, NOT name prefixes: tier names here
// mean the same as scripts/test-tier.mjs. `e2e` is the two OFFLINE legs that
// layer runs by default; the live legs (remote-live-smoke, queue-flush-repro)
// and the agents bun gate are opt-in via DSH_E2E_LIVE=1 / DSH_AGENTS_E2E=1 in
// test-tier.mjs (`test:tier:e2e`), so they are deliberately NOT in this tier.
// `families` is the six host family gates, without verifygate. verifygate has
// no dedicated named entry: the default selection (including test:parallel)
// includes it; to run it alone use scripts/real-client-gate.sh or
// --only e2e-family-verifygate.
const UI_TIER = new Set(["ui-matrix", "ui-text-leak", "ui-agents-mount"])
const E2E_TIER = new Set(["e2e-flows", "e2e-steer-queue"])
const FAMILIES_TIER = new Set([
	"e2e-family-00pack",
	"e2e-family-10capdomains",
	"e2e-family-20model",
	"e2e-family-30account",
	"e2e-family-40exitcode",
	"e2e-family-80keymap",
])

// --- lookup helpers ---------------------------------------------------------

export const domainByName = (name) => DOMAINS.find((d) => d.name === name)

// Registry ordinal = shard id used by the port bands.
export const shardOf = (name) => DOMAINS.findIndex((d) => d.name === name)

// Resolve a domain selection: tier list ("unit,ft,realhost,comp") OR explicit
// --only names — never both (issue #76: --only used to silently override
// --tier; now the combination is a usage error).
export const selectDomains = ({ tiers = [], only = [] } = {}) => {
	const errors = []
	if (tiers.length && only.length) errors.push(`--tier and --only are mutually exclusive (got tiers [${tiers.join(",")}] and only [${only.join(",")}]; pass exactly one)`)
	for (const name of only) if (!domainByName(name)) errors.push(`unknown domain: ${name} (see --list)`)
	if (errors.length) return { errors, domains: [] }
	// ui / e2e / families are explicit NAME SETS from the real-host class;
	// "realhost" still selects the whole class. They exist so the package.json
	// test:ui / test:e2e / test:families entries route through this runner.
	const validTiers = ["unit", "ft", "realhost", "ui", "e2e", "families", "comp"]
	for (const t of tiers) if (!validTiers.includes(t)) errors.push(`unknown tier: ${t} (${validTiers.join("|")})`)
	if (errors.length) return { errors, domains: [] }
	let selected
	if (only.length) selected = only.map((n) => domainByName(n))
	else {
		const want = tiers.length ? new Set(tiers) : new Set(["unit", "ft", "realhost"]) // comp is opt-in until WP3b wires it
		selected = DOMAINS.filter((d) => {
			if (d.class === CLASSES.BUN_TEST) return want.has(d.tier)
			if (d.class === CLASSES.REAL_HOST) {
				if (want.has("realhost")) return true
				if (want.has("ui") && UI_TIER.has(d.name)) return true
				if (want.has("e2e") && E2E_TIER.has(d.name)) return true
				if (want.has("families") && FAMILIES_TIER.has(d.name)) return true
				return false
			}
			return want.has("comp")
		})
	}
	// Dedupe, keep registry order.
	const seen = new Set()
	return { errors: [], domains: selected.filter((d) => (seen.has(d.name) ? false : (seen.add(d.name), true))) }
}
