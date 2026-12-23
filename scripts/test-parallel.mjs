#!/usr/bin/env node
// Parallel test runner (testpar-01 design §2.1). See scripts/lib/parallel-domains.mjs
// for the domain registry and the class/barrier model.
//
//   node scripts/test-parallel.mjs                       # unit+ft+real-host domains
//   node scripts/test-parallel.mjs --tier unit,ft        # bun-test domains only (CI line)
//   node scripts/test-parallel.mjs --only unit-bridge --only unit-misc
//   node scripts/test-parallel.mjs --serial-baseline     # serial run -> baseline.json
//   node scripts/test-parallel.mjs --list
//
// Execution model (design §2.1/§2.4):
//   - bun-test class: worker pool N=min(CPU,8), one subprocess PER PACKAGE with
//     cwd=package root (bunfig [test].preload rule).
//   - real-host class: N=1 mutex, class-ordered; e2e-family-00pack runs FIRST
//     and holds the bun-test workers while it runs (global barrier — it
//     rebuilds dist/bridge via prepack, bun tests read that artifact).
//   - comp class: requireEnv precheck, then the wired hook runs as a real
//     leg (WP3b); a hook script not on disk yet stays NOT RUN (exit 2,
//     "script pending"). NOT RUN is not a pass. Scheduling-wise comp domains
//     ride the real-host mutex chain (design §2.4 member list: comp 全域),
//     appended after the real-host queue — one serial chain, no second loop;
//     their live dsh hosts never overlap a real-host leg (notably
//     e2e-family-verifygate = real-client-gate, whose env precheck hard-reds
//     on orphan dsh processes).
//
// Exit codes: 0 all green / 1 product failure / 2 usage error or environment
// missing (including NOT RUN domains and the build-bridge preflight).
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpus } from "node:os"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, appendFileSync } from "node:fs"
import { delimiter, dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
	CLASSES,
	DOMAINS,
	classifyFiles,
	selectDomains,
	shardOf,
	uncoveredUnitFtPackages,
} from "./lib/parallel-domains.mjs"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const PROOF = join(ROOT, ".proof", "testpar-01")
// Issue #67: the full report/baseline live INSIDE the timestamped run dir, so
// consecutive runs never overwrite each other. The fixed root paths hold only
// a small pointer file naming the latest run's artifact (CI uploads both).
const REPORT_POINTER_PATH = join(PROOF, "parallel-report.json")
const BASELINE_POINTER_PATH = join(PROOF, "baseline.json")
// Issue #74: the committed per-layer case-count baseline. `.proof/` is
// gitignored, so CI has no run-dir baseline — the repo baseline is what makes
// reconciliation (and its RED) work on CI.
const REPO_BASELINE_PATH = join(ROOT, "scripts", "parallel-baseline.json")
const BUN = process.env.BUN || "bun"
const STDERR_TAIL = 2000

// ---------------------------------------------------------------------------
// small helpers

const now = () => new Date()
const iso = (d) => d.toISOString()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// commandExists — same PATH probe as scripts/test-tier.mjs (kept in sync).
const commandExists = (cmd) => {
	const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""]
	for (const dir of (process.env.PATH || "").split(delimiter)) {
		if (!dir) continue
		for (const ext of exts) if (existsSync(join(dir, cmd + ext))) return true
	}
	return false
}

const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex")

// Pointer file at the fixed root path: the ONLY state a run leaves outside
// its own run dir (issue #67). `latest` is repo-relative so the file stays
// readable from the repo root regardless of absolute paths.
const writePointer = (pointerPath, targetAbs, extra = {}) => {
	mkdirSync(PROOF, { recursive: true })
	writeFileSync(
		pointerPath,
		`${JSON.stringify({ latest: relative(ROOT, targetAbs), ...extra }, null, 2)}\n`,
	)
}

// Newest run dir carrying a baseline.json (run-<ts> names sort chronologically).
// Falls back to the fixed root path — a pre-#67 baseline or the latest-run
// pointer, which reconcile() shape-checks and follows (P2-2).
const latestBaselinePath = () => {
	let entries
	try {
		entries = readdirSync(PROOF, { withFileTypes: true })
	} catch {
		entries = []
	}
	const runs = entries
		.filter((e) => e.isDirectory() && /^run-/.test(e.name) && existsSync(join(PROOF, e.name, "baseline.json")))
		.map((e) => e.name)
		.sort()
	if (runs.length) return join(PROOF, runs[runs.length - 1], "baseline.json")
	return existsSync(BASELINE_POINTER_PATH) ? BASELINE_POINTER_PATH : null
}

const newestMtime = (dir, out = 0) => {
	let entries
	try {
		entries = readdirSync(dir, { withFileTypes: true })
	} catch {
		return out
	}
	for (const entry of entries) {
		if (entry.name === "node_modules" || entry.name.startsWith(".")) continue
		const full = join(dir, entry.name)
		const m = statSync(full)
		const t = m.isDirectory() ? newestMtime(full, out) : m.mtimeMs
		if (t > out) out = t
	}
	return out
}

// ---------------------------------------------------------------------------
// timeline (JSONL; assertion evidence for preregistered ②b/⑤/⑪)

const timeline = []
const tl = (event, fields = {}) => {
	const entry = { ts: iso(now()), event, ...fields }
	timeline.push(entry)
	if (runDir) appendFileSync(join(runDir, "timeline.jsonl"), `${JSON.stringify(entry)}\n`)
	return entry
}

// ---------------------------------------------------------------------------
// preflight (serial, before any worker starts)

const hasDeclaredDeps = (pkgDir) => {
	try {
		const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"))
		return (
			Object.keys(manifest.dependencies || {}).length > 0 ||
			Object.keys(manifest.devDependencies || {}).length > 0 ||
			Object.keys(manifest.optionalDependencies || {}).length > 0
		)
	} catch {
		return true
	}
}

const preflightDeps = () => {
	const missing = []
	const pkgs = readdirSync(join(ROOT, "packages"), { withFileTypes: true })
		.filter((d) => d.isDirectory() && existsSync(join(ROOT, "packages", d.name, "package.json")))
		.map((d) => `packages/${d.name}`)
	for (const pkg of pkgs) {
		if (!hasDeclaredDeps(join(ROOT, pkg))) continue
		if (!existsSync(join(ROOT, pkg, "node_modules"))) missing.push(pkg)
	}
	if (missing.length) {
		console.error(`test-parallel: dependencies not resolvable for ${missing.length} package(s):`)
		for (const pkg of missing) console.error(`  - ${pkg}/node_modules missing`)
		console.error(`\nInstall workspace dependencies, then re-run:`)
		console.error(`  pnpm install --frozen-lockfile`)
		tl("preflight-deps-missing", { missing })
		return false
	}
	tl("preflight-deps-ok", { packages: pkgs.length })
	console.log(`preflight: deps resolvable (${pkgs.length} workspace packages)`)
	return true
}

// dist/bridge must exist before bun-test domains run: shell bin-launcher /
// host-compat tests copy it unconditionally, and the bridge smoke test
// silently skipIfs when it is missing (design §0/§2.1, P0-2). Skip the build
// only when the artifact is intact (fingerprint sha256 matches index.js) AND
// no bridge source is newer than the artifact; otherwise rebuild — the same
// build test-tier implicitly relies on via packages/shell prepack.
const preflightBuildBridge = async () => {
	const index = join(ROOT, "packages/shell/dist/bridge/index.js")
	const fingerprintPath = join(ROOT, "packages/shell/dist/bridge/bundle-fingerprint.json")
	let reason = "missing artifact"
	if (existsSync(index) && existsSync(fingerprintPath)) {
		try {
			const fingerprint = JSON.parse(readFileSync(fingerprintPath, "utf8"))
			if (fingerprint.sha256 === sha256(index)) {
				const srcNewest = newestMtime(join(ROOT, "packages/bridge/src"))
				const pkgJson = statSync(join(ROOT, "packages/bridge/package.json")).mtimeMs
				const artifact = statSync(index).mtimeMs
				if (srcNewest <= artifact && pkgJson <= artifact) {
					tl("build-bridge-skip", { reason: "fingerprint+mtime match" })
					console.log("preflight: build-bridge skipped (dist/bridge fingerprint + mtime current)")
					return true
				}
				reason = "bridge source newer than artifact"
			} else {
				reason = "fingerprint sha256 mismatch"
			}
		} catch {
			reason = "unreadable bundle-fingerprint.json"
		}
	}
	console.log(`preflight: building dist/bridge (${reason})`)
	tl("build-bridge-start", { reason })
	const status = await new Promise((res) => {
		const child = spawn(BUN, ["scripts/build-bridge.mjs"], { cwd: ROOT, stdio: "inherit" })
		child.on("exit", (code) => res(code ?? 1))
		child.on("error", () => res(1))
	})
	if (status !== 0) {
		console.error(`test-parallel: bun scripts/build-bridge.mjs failed (exit ${status}) — NOT RUN for all domains`)
		tl("build-bridge-end", { exit: status, ok: false })
		return false
	}
	tl("build-bridge-end", { exit: 0, ok: true })
	return true
}

// dist/client + dist/locales must exist before the real-host queue runs: the
// 00pack family (pack-locales contract) reads dist/locales — WP1's run showed
// the family needing it (design §2.1 preflight rule, same rationale as
// build-bridge). Same skip pattern as preflightBuildBridge, but
// scripts/build-client.mjs writes NO fingerprint file, so freshness is
// mtime-based only: skip when both artifacts exist and no client/i18n source
// is newer than the OLDER of the two artifacts.
const preflightBuildClient = async () => {
	const index = join(ROOT, "packages/shell/dist/client/index.js")
	const locales = join(ROOT, "packages/shell/dist/locales/en.json")
	let reason = "missing artifact"
	if (existsSync(index) && existsSync(locales)) {
		const artifact = Math.min(statSync(index).mtimeMs, statSync(locales).mtimeMs)
		const srcNewest = Math.max(
			newestMtime(join(ROOT, "packages/shell/src")),
			newestMtime(join(ROOT, "packages/tui-base/examples")),
			newestMtime(join(ROOT, "packages/tui-base/src")),
			newestMtime(join(ROOT, "packages/i18n/locales")),
		)
		if (srcNewest <= artifact) {
			tl("build-client-skip", { reason: "mtime current" })
			console.log("preflight: build-client skipped (dist/client + dist/locales mtime current)")
			return true
		}
		reason = "client/locales source newer than artifact"
	}
	console.log(`preflight: building dist/client (${reason})`)
	tl("build-client-start", { reason })
	const status = await new Promise((res) => {
		const child = spawn(BUN, ["scripts/build-client.mjs"], { cwd: ROOT, stdio: "inherit" })
		child.on("exit", (code) => res(code ?? 1))
		child.on("error", () => res(1))
	})
	if (status !== 0) {
		console.error(`test-parallel: bun scripts/build-client.mjs failed (exit ${status}) — NOT RUN for all domains`)
		tl("build-client-end", { exit: status, ok: false })
		return false
	}
	tl("build-client-end", { exit: 0, ok: true })
	return true
}

// ---------------------------------------------------------------------------
// domain execution

let runDir = null

const mkOutDir = (domain) => {
	const dir = join(runDir, domain)
	mkdirSync(dir, { recursive: true })
	return dir
}

// Resolve registry env spec: "OUT" -> output dir, { portBand } -> port+shard*2.
const resolveEnv = (spec = {}, { outDir, shard }) => {
	const env = {}
	for (const [key, val] of Object.entries(spec)) {
		if (val === "OUT") env[key] = outDir
		else if (val && typeof val === "object" && "portBand" in val) env[key] = String(val.portBand + shard * 2)
	}
	return env
}

// Parse the trailing summary of `bun test` output. Format verified against
// bun 1.4.4 on this repo (see .proof/testpar-01):
//     "  22 pass" / "  1 skip" / "  0 fail"  (each on its own line)
//     "Ran 22 tests across 2 files. [37.00ms]"
// IMPORTANT (measured, bun 1.4.4): the (pass)/(skip) result lines AND the
// summary go to STDERR; stdout only carries the "bun test v1.4.4" header plus
// whatever the tests themselves print. Parse stdout+stderr COMBINED.
// The LAST occurrence of each counter wins (per-package logs contain only one
// summary, but defensive parsing keeps the final block authoritative).
const parseBunSummary = (stdout) => {
	const counters = { pass: 0, fail: 0, skip: 0 }
	for (const m of stdout.matchAll(/^\s+(\d+)\s+(pass|fail|skip)\s*$/gm)) counters[m[2]] = Number(m[1])
	const ran = [...stdout.matchAll(/^Ran (\d+) tests across (\d+) files?\.(\s*\[[^\]]*\])?\s*$/gm)].pop()
	return {
		...counters,
		cases: ran ? Number(ran[1]) : counters.pass + counters.fail + counters.skip,
		filesRan: ran ? Number(ran[2]) : null,
	}
}

// Bun-test sentinel (preregistered ⑥): every test file that declares
// `verify:`-prefixed test names must show at least one "(pass) verify:" line
// in the bun output. Its absence = the bunfig vacuum silent-green shape ->
// the domain goes red. bun prints pass lines as "(pass) <describe> > <name>".
const SENTINEL_LINE = /^\(pass\) verify:/m

const runBunDomain = async (domain, { classified }) => {
	const outDir = mkOutDir(domain.name)
	const groups = []
	for (const [tier, pkgNames] of Object.entries(domain.packages)) {
		for (const pkgName of pkgNames) {
			// Package entry: "name" (whole tier file list) or { pkg, part: [k, n] }
			// (issue #73): keep the sorted list's indices i % n === k. Sibling
			// parts k = 0..n-1 partition the package's files completely, so a new
			// file is always covered by exactly one part; an empty part falls
			// through to the empty-domain guard below.
			const spec = typeof pkgName === "string" ? { pkg: pkgName } : pkgName
			const pkg = join(ROOT, "packages", spec.pkg)
			let files = classified[tier].get(pkg) || []
			if (spec.part) {
				const [k, n] = spec.part
				files = files.filter((_, i) => i % n === k)
			}
			if (files.length) groups.push({ tier, pkgName: spec.pkg, pkg, files })
		}
	}
	const started = now()
	const result = {
		name: domain.name,
		class: domain.class,
		tier: domain.tier,
		files: groups.reduce((n, g) => n + g.files.length, 0),
		cases: 0,
		pass: 0,
		fail: 0,
		skip: 0,
		durationMs: 0,
		exit: 0,
		stderrTail: "",
		status: "OK",
		sentinel: "ok",
		groups: [],
	}
	if (!groups.length) {
		result.status = "FAIL"
		result.exit = 1
		result.stderrTail = `no test files matched for domain ${domain.name} — refusing to pass an empty domain`
		console.error(`  ${domain.name}: NO TEST FILES MATCHED (registry/classifier drift)`)
		return result
	}
	tl("domain-start", { domain: domain.name, class: domain.class, groups: groups.map((g) => g.pkgName) })
	for (const g of groups) {
		const gStarted = now()
		const logPath = join(outDir, `${g.pkgName}.log`)
		const child = spawn(BUN, ["test", ...g.files.map((f) => f.rel)], {
			cwd: g.pkg,
			stdio: ["ignore", "pipe", "pipe"],
		})
		let stdout = ""
		let stderr = ""
		child.stdout.on("data", (d) => (stdout += d))
		child.stderr.on("data", (d) => (stderr += d))
		const exit = await new Promise((res) => {
			child.on("exit", (code) => res(code ?? 1))
			child.on("error", (err) => {
				stderr += `\nspawn error: ${err.message}`
				res(1)
			})
		})
		writeFileSync(logPath, stdout + (stderr ? `\n--- stderr ---\n${stderr}` : ""))
		const combined = `${stdout}\n${stderr}` // bun 1.4.4 results+summary live on stderr
		const parsed = parseBunSummary(combined)
		result.pass += parsed.pass
		result.fail += parsed.fail
		result.skip += parsed.skip
		result.cases += parsed.cases
		const verifyFiles = g.files.filter((f) => f.verify)
		let sentinelOk = true
		if (verifyFiles.length && !SENTINEL_LINE.test(combined)) {
			sentinelOk = false
			result.sentinel = "missing"
		}
		result.groups.push({
			pkg: `packages/${g.pkgName}`,
			tier: g.tier,
			files: g.files.length,
			filesRan: parsed.filesRan,
			...parsed,
			exit,
			sentinel: verifyFiles.length ? (sentinelOk ? "ok" : "missing") : null,
			log: relative(ROOT, logPath),
			durationMs: Math.round(now() - gStarted),
		})
		console.log(
			`  ${domain.name}/${g.pkgName}: ${parsed.pass} pass, ${parsed.fail} fail, ${parsed.skip} skip` +
				` (exit ${exit}, ${Math.round((now() - gStarted) / 100) / 10}s)${sentinelOk ? "" : " — SENTINEL MISSING"}`,
		)
		// Repo-wide exit-code convention (test-tier.mjs, issue #66): a bun
		// child exiting 2 means environment missing -> NOT RUN (exit 2), the
		// same contract as comp/real-host legs — not a product failure. Any
		// other nonzero exit stays FAIL (exit 1); FAIL wins over NOT RUN when
		// a later group hard-fails. Known deliberate exit-2 source (P3-1):
		// packages/shell/test/fresh-home-provision.test.ts exits 2 on
		// test-lock contention (holder alive) — an environment race recorded
		// as NOT RUN, not a flake and not a product failure.
		if (exit !== 0) {
			if (exit === 2) {
				if (result.status === "OK") {
					result.status = "NOT RUN"
					result.exit = 2
				}
			} else if (result.status !== "FAIL") {
				result.status = "FAIL"
				result.exit = 1
			}
		}
	}
	// Sentinel escalation (issue #66 companion): a missing "(pass) verify:"
	// line only upgrades a GREEN domain — when the bun child already exited
	// nonzero (FAIL, or NOT RUN on exit 2 with no output at all) the absence
	// of pass lines is expected evidence, not the bunfig vacuum shape.
	if (result.sentinel === "missing") {
		if (result.status === "OK") {
			result.status = "FAIL"
			result.exit = 1
		}
		result.stderrTail += `${result.stderrTail ? "\n" : ""}sentinel missing: a verify:-named test file produced no "(pass) verify:" line (bunfig preload vacuum check failed)`
	}
	// stderrTail: tail of the first failing group's merged log (stdout/stderr
	// were written into the per-package log file), else empty.
	const failedGroup = result.groups.find((g) => g.exit !== 0)
	if (failedGroup) {
		try {
			result.stderrTail = readFileSync(join(ROOT, failedGroup.log), "utf8").slice(-STDERR_TAIL)
		} catch {
			/* log read is best-effort */
		}
	}
	result.durationMs = Math.round(now() - started)
	tl("domain-end", {
		domain: domain.name,
		exit: result.exit,
		status: result.status,
		durationMs: result.durationMs,
		cases: result.cases,
	})
	return result
}

const runHostDomain = async (domain, { shard }) => {
	const outDir = mkOutDir(domain.name)
	const started = now()
	const env = { ...process.env, ...resolveEnv(domain.command.env, { outDir, shard }) }
	const args = domain.command.args.map((a) => (a === "OUT" ? outDir : a))
	const result = {
		name: domain.name,
		class: domain.class,
		tier: null,
		files: 1, // one script leg
		cases: null, // script legs self-report into their own out dir
		pass: null,
		fail: null,
		skip: null,
		durationMs: 0,
		exit: 0,
		stderrTail: "",
		status: "OK",
		log: relative(ROOT, join(outDir, "output.log")),
		envInjected: Object.keys(resolveEnv(domain.command.env, { outDir, shard })),
	}
	console.log(`  ${domain.name}: start (out: ${relative(ROOT, outDir)})`)
	tl("domain-start", { domain: domain.name, class: domain.class, outDir: relative(ROOT, outDir) })
	// Optional leg-level cwd (issue #75 e2e-agents-gate): bun must run inside
	// packages/shell for its bunfig [test].preload; everything else runs at ROOT.
	const cwd = domain.command.cwd ? join(ROOT, domain.command.cwd) : ROOT
	let stdout = ""
	let stderr = ""
	const child = spawn(domain.command.cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
	child.stdout.on("data", (d) => {
		stdout += d
	})
	child.stderr.on("data", (d) => {
		stderr += d
	})
	const exit = await new Promise((res) => {
		child.on("exit", (code) => res(code ?? 1))
		child.on("error", (err) => {
			stderr += `\nspawn error: ${err.message}`
			res(1)
		})
	})
	writeFileSync(join(outDir, "output.log"), stdout + (stderr ? `\n--- stderr ---\n${stderr}` : ""))
	result.exit = exit
	result.durationMs = Math.round(now() - started)
	result.stderrTail = stderr.slice(-STDERR_TAIL)
	// Repo-wide exit-code convention (test-tier.mjs): 2 = environment problem
	// -> NOT RUN, never counted as a pass; anything else nonzero = failure.
	result.status = exit === 0 ? "OK" : exit === 2 ? "NOT RUN" : "FAIL"
	console.log(`  ${domain.name}: exit ${exit} -> ${result.status} (${Math.round(result.durationMs / 100) / 10}s)`)
	tl("domain-end", { domain: domain.name, exit, status: result.status, durationMs: result.durationMs })
	return result
}

// comp domains (WP3b): requireEnv precheck first (design §2.1 / WP1 item 5) —
// dsh CLI, tmux, npm registry. Missing prerequisite -> NOT RUN exit 2 with a
// named list. Prereqs fine: a wired hook whose script file EXISTS runs as a
// real leg via the same spawn path as the real-host class (env injection, OUT
// resolution, output.log, 0 OK / 1 FAIL / 2 NOT RUN exit contract); a hook
// whose script is still missing (Wave2a/WP4 lands it separately) stays
// NOT RUN exit 2 "script pending" — never red, never a fake pass.
const runCompDomain = async (domain, { shard }) => {
	const outDir = mkOutDir(domain.name)
	const started = now()
	const injected = resolveEnv(domain.command?.env, { outDir, shard })
	const result = {
		name: domain.name,
		class: domain.class,
		tier: null,
		files: 0,
		cases: null,
		pass: null,
		fail: null,
		skip: null,
		durationMs: 0,
		exit: 2,
		stderrTail: "",
		status: "NOT RUN",
		envInjected: injected,
		precheck: {},
	}
	const missing = []
	if (!commandExists("dsh")) missing.push("dsh not on PATH")
	if (!commandExists("tmux")) missing.push("tmux not on PATH")
	result.precheck.registry = null
	if (commandExists("npm")) {
		// One lightweight registry probe. 45s: a cold npm cache (first ever
		// network call on the machine) can exceed 20s before the cache warms.
		const probe = spawnSync("npm", ["view", "npm", "version"], { encoding: "utf8", timeout: 45000 })
		result.precheck.registry = probe.status === 0
		if (probe.status !== 0) missing.push(`npm registry unreachable (npm view probe exit ${probe.status})`)
	} else {
		missing.push("npm not on PATH")
	}
	result.precheck.missing = missing
	if (missing.length) {
		result.stderrTail = `comp requireEnv precheck failed:\n  - ${missing.join("\n  - ")}`
		console.log(`  ${domain.name}: NOT RUN (precheck failed: ${missing.join("; ")})`)
		result.durationMs = Math.round(now() - started)
		tl("domain-end", { domain: domain.name, exit: 2, status: "NOT RUN", durationMs: result.durationMs, missing })
		return result
	}
	if (!domain.command) {
		result.stderrTail = "comp requireEnv precheck passed; command hook pending WP3b wiring (testpar-01 design §5)"
		console.log(`  ${domain.name}: NOT RUN (precheck ok; command hook pending WP3b)`)
		result.durationMs = Math.round(now() - started)
		tl("domain-end", { domain: domain.name, exit: 2, status: "NOT RUN", durationMs: result.durationMs })
		return result
	}
	const script = domain.command.args[0]
	if (!existsSync(join(ROOT, script))) {
		result.stderrTail = `script pending: ${script} is not on disk yet (WP3b/Wave2a leg lands separately) — NOT RUN, not a pass`
		console.log(`  ${domain.name}: NOT RUN (script pending: ${script})`)
		result.durationMs = Math.round(now() - started)
		tl("domain-end", { domain: domain.name, exit: 2, status: "NOT RUN", durationMs: result.durationMs, pending: script })
		return result
	}
	// Prereqs OK + hook on disk: run the real leg (shared spawn path).
	const leg = await runHostDomain(domain, { shard })
	leg.precheck = { registry: result.precheck.registry, missing: [] }
	return leg
}

const runDomain = (domain, ctx) => {
	const shard = shardOf(domain.name)
	return domain.class === CLASSES.BUN_TEST
		? runBunDomain(domain, ctx)
		: domain.class === CLASSES.COMP
			? runCompDomain(domain, { shard })
			: runHostDomain(domain, { shard })
}

// ---------------------------------------------------------------------------
// scheduling (design §2.1/§2.4): bun-test worker pool + one serial mutex chain
// for real-host AND comp domains + 00pack global barrier. Serial-baseline mode
// runs everything with N=1.

const schedule = async (domains, runOne, { serial = false }) => {
	const hostQueue = domains
		.filter((d) => d.class === CLASSES.REAL_HOST)
		// e2e-family-00pack first in the real-host queue (it is the barrier).
		.sort((a, b) => (a.barrier === b.barrier ? 0 : a.barrier ? -1 : 1))
	const compQueue = domains
		.filter((d) => d.class === CLASSES.COMP)
		// WP3b scheduling constraint: comp-L1 FIRST — it builds/shares the
		// pinned comp-base profile (COMP_BASE_HOME=/tmp/comp-l1-base) that the
		// other comp legs clone/reuse (design §3.1 build-once model). Stable
		// sort: L1 to the front, the rest keep registry order.
		.sort((a, b) => (a.name === "comp-L1" ? 0 : 1) - (b.name === "comp-L1" ? 0 : 1))
	// V2a 口径差修复 (design §2.4 member list: 互斥类含 comp 全域): comp domains
	// ride the SAME serial chain as real-host — appended after the real-host
	// queue, not a second concurrent loop. Their live dsh hosts therefore never
	// overlap a real-host leg (notably e2e-family-verifygate = real-client-gate,
	// whose env precheck hard-reds on orphan dsh processes).
	const mutexChain = [...hostQueue, ...compQueue]
	const bunQueue = domains.filter((d) => d.class === CLASSES.BUN_TEST)
	const workerCount = serial ? 1 : Math.min(cpus().length, 8)

	const barrierState = { promise: null }
	let bunQueueHead = 0

	const mutexLoop = async () => {
		for (const d of mutexChain) {
			if (d.barrier) {
				tl("barrier-open", { domain: d.name })
				barrierState.promise = runOne(d)
				await barrierState.promise
				barrierState.promise = null
				tl("barrier-close", { domain: d.name })
			} else {
				await runOne(d)
			}
		}
	}
	const bunWorker = async () => {
		while (bunQueueHead < bunQueue.length) {
			// Global barrier: hold while e2e-family-00pack rebuilds dist/bridge.
			if (barrierState.promise) {
				await barrierState.promise
				continue
			}
			const d = bunQueue[bunQueueHead++]
			await runOne(d)
		}
	}

	// Announce the topology BEFORE kicking the loop (mutexLoop() starts
	// synchronously, so the first real-host start line would otherwise race
	// ahead of this line in the console output).
	console.log(
		`schedule: workers=${workerCount} (bun-test), mutex chain=${mutexChain.length} (real-host+comp)` +
			(mutexChain.some((d) => d.barrier) ? ", barrier=e2e-family-00pack" : ""),
	)
	const tasks = [mutexLoop()]
	if (serial) tasks.push(bunWorker())
	else for (let i = 0; i < workerCount; i++) tasks.push(bunWorker())
	await Promise.all(tasks)
	return { workerCount }
}

// ---------------------------------------------------------------------------
// CLI + aggregation

const usage = () => {
	console.log(`test-parallel — parallel domain runner (testpar-01)

Usage:
  node scripts/test-parallel.mjs [options]

Options:
  --only <domain>    run only these domains (repeatable, comma-separated)
  --tier <list>      select tiers: unit,ft,ui,e2e,families,realhost,comp (default unit,ft,realhost)
                     --tier and --only are mutually exclusive (issue #76)
                     ui/e2e/families are explicit domain sets within realhost;
                     e2e = e2e-flows + e2e-steer-queue, plus the opt-in legs
                     e2e-live-smoke / e2e-queue-flush (DSH_E2E_LIVE=1) and
                     e2e-agents-gate (DSH_AGENTS_E2E=1) when their env var is
                     set — unset gates are not selected (issue #75);
                     families = 6 host family gates (no verifygate)
  --serial-baseline  run the selection strictly serially, write baseline.json
  --baseline <path>  reconcile against this baseline file instead of the
                     default priority (repo baseline scripts/parallel-baseline.json
                     > newest run-dir baseline); case-count drift is RED (exit 1)
                     except in --serial-baseline mode (issue #74)
  --list             print the domain registry and exit
  -h, --help         this help

Exit codes: 0 all green / 1 failure / 2 usage error or environment missing (NOT RUN is not a pass)`)
}

const listDomains = () => {
	console.log("# domains (registry order; ordinal = port shard)")
	for (const d of DOMAINS) {
		const detail =
			d.class === CLASSES.BUN_TEST
				? `${d.tier}: ${Object.entries(d.packages)
						.map(
							([t, ps]) =>
								`${t} ${ps.map((p) => (typeof p === "string" ? p : `${p.pkg}{part=${p.part[0]}/${p.part[1]}}`)).join("+")}`,
						)
						.join(", ")}`
				: d.command
					? `${d.command.cmd} ${d.command.args.join(" ")}${d.barrier ? "  [BARRIER]" : ""}`
					: "placeholder (WP3b)"
		const gate = d.gatedBy
			? `  [opt-in: ${d.gatedBy}=1 — ${process.env[d.gatedBy] === "1" ? "ON" : "off"}]`
			: ""
		console.log(`  ${d.name.padEnd(26)} ${d.class.padEnd(10)} ${detail}${gate}`)
	}
}

const parseArgs = (argv) => {
	const opts = { only: [], tiers: [], serialBaseline: false, baseline: null, list: false, help: false }
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]
		if (a === "--only") opts.only.push(...(argv[++i] || "").split(",").filter(Boolean))
		else if (a === "--tier") opts.tiers.push(...(argv[++i] || "").split(",").filter(Boolean))
		else if (a === "--serial-baseline") opts.serialBaseline = true
		else if (a === "--baseline") opts.baseline = argv[++i] || null
		else if (a === "--list") opts.list = true
		else if (a === "-h" || a === "--help") opts.help = true
		else {
			console.error(`test-parallel: unknown argument: ${a}`)
			process.exit(2)
		}
	}
	return opts
}

const fmt = (v) => (v === null || v === undefined ? "-" : String(v))

const printSummary = (results) => {
	console.log("\n== summary ==")
	const header = ["domain", "class", "files", "cases", "pass", "fail", "skip", "s", "result"]
	const rows = results.map((r) => [
		r.name,
		r.class,
		fmt(r.files),
		fmt(r.cases),
		fmt(r.pass),
		fmt(r.fail),
		fmt(r.skip),
		String(Math.round(r.durationMs / 100) / 10),
		r.status,
	])
	const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)))
	const line = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join("  ")
	console.log(line(header))
	for (const row of rows) console.log(line(row))
	const totals = results.reduce(
		(acc, r) => {
			acc.files += r.files || 0
			acc.cases += r.cases || 0
			acc.pass += r.pass || 0
			acc.fail += r.fail || 0
			acc.skip += r.skip || 0
			if (r.status === "OK") acc.ok++
			else if (r.status === "FAIL") acc.failed++
			else acc.notRun++
			return acc
		},
		{ files: 0, cases: 0, pass: 0, fail: 0, skip: 0, ok: 0, failed: 0, notRun: 0 },
	)
	console.log(
		`\ntotals: ${results.length} domains — ${totals.ok} OK / ${totals.failed} FAIL / ${totals.notRun} NOT RUN` +
			` | files ${totals.files}, cases ${totals.cases}, pass ${totals.pass}, fail ${totals.fail}, skip ${totals.skip}`,
	)
	return totals
}

// Baseline resolution priority (issue #74): explicit --baseline param > the
// committed repo baseline (scripts/parallel-baseline.json) > the newest
// run-dir baseline from a local --serial-baseline run (issue #67 layout).
const resolveBaselinePath = (opts) => {
	if (opts.baseline) {
		if (!existsSync(opts.baseline)) {
			console.error(`test-parallel: --baseline ${opts.baseline}: file not found`)
			return null
		}
		return resolve(opts.baseline)
	}
	if (existsSync(REPO_BASELINE_PATH)) return REPO_BASELINE_PATH
	return latestBaselinePath()
}

// Parse a file as a REAL baseline: valid JSON that actually carries
// .domains or .totals. A root pointer file (issue #67) is valid JSON too —
// accepting it made reconcile compare zero rows yet print "no case drift"
// (fake clean, P2-2).
const readBaseline = (file) => {
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"))
		return parsed && (parsed.domains || parsed.totals) ? parsed : null
	} catch {
		return null
	}
}

// Resolve a root pointer's .latest target (repo-relative by writePointer's
// contract); null when the file is not a pointer.
const followPointer = (file) => {
	try {
		const latest = JSON.parse(readFileSync(file, "utf8"))?.latest
		return typeof latest === "string" && latest ? join(ROOT, latest) : null
	} catch {
		return null
	}
}

// Case reconciliation (preregistered ⑤; issue #74): compare the run's
// per-domain and per-tier case counts against the resolved baseline and print
// an expected/actual table. Drift changes the exit ONLY when `enforce`
// (every mode except --serial-baseline, which is producing the next baseline):
// a silently skipped file must not stay green on CI, while baseline
// generation must not red on the very drift it is about to document.
// Counts are "Ran N tests" totals; bun counts skipped tests in N, so a
// skipIf flipping pass<->skip on another machine does NOT shift the total.
// Pointer safety (#83 follow-up 09e3d8a): resolution can land on the fixed
// root pointer, which is valid JSON but NOT a baseline (no domains/totals).
// Shape-check it, follow .latest when possible, and skip LOUDLY otherwise —
// never claim a clean comparison that never happened. This is distinct from
// the zero-row wording below (a real baseline with no overlap).
const reconcile = (results, { baselinePath, enforce, selected }) => {
	if (!baselinePath) {
		console.log("reconcile: no baseline found (no scripts/parallel-baseline.json, no run-dir baseline) — skipped")
		return 0
	}
	let baseline = readBaseline(baselinePath)
	if (!baseline) {
		const target = followPointer(baselinePath)
		const followed = target ? readBaseline(target) : null
		if (!followed) {
			console.log(`reconcile: ${relative(ROOT, baselinePath)} is a pointer or not a baseline — reconcile skipped`)
			return 0
		}
		baselinePath = target
		baseline = followed
	}
	console.log(`\n== case reconciliation vs ${relative(ROOT, baselinePath)} ==`)
	let drift = 0
	let rowsCompared = 0
	const row = (label, exp, act) => {
		const delta = act - exp
		rowsCompared++
		if (delta !== 0) drift++
		console.log(`  ${label.padEnd(30)} expected ${String(exp).padStart(6)}   actual ${String(act).padStart(6)}   delta ${delta ? (delta > 0 ? "+" : "") + delta : "0"}`)
	}
	// Per-domain rows (baseline.domains ∩ this run). Domains outside the
	// intersection are skipped: partial --only runs and run-dir baselines that
	// cover other classes must not red against a unit/ft repo baseline.
	// Reverse check (review of #90, P3-1a): the mirror direction — a run's
	// bun-test domain with NO baseline key — must not degrade silently either
	// (a renamed/split domain would otherwise skip reconciliation forever).
	// WARN, not red: the --serial-baseline run that PRODUCES the updated
	// baseline is exactly the run whose domains are missing from the old
	// baseline, and serial-baseline mode must stay exit 0 (docs/testing.md §1.4).
	for (const r of results) {
		const exp = baseline.domains?.[r.name]?.cases
		if (exp === undefined) {
			if (r.class === CLASSES.BUN_TEST)
				console.log(
					`  WARN: domain ${r.name} missing from baseline — renamed/split? Reconcile skipped for it; update via --serial-baseline + PR (docs/testing.md §1.4)`,
				)
			continue
		}
		row(r.name, exp, r.cases || 0)
	}
	// Per-tier rows ("按层" numbers, issue #74): enforced only when the
	// selection covers EVERY registry bun-test domain of that tier — a partial
	// --only run cannot be compared against the whole tier.
	const selectedNames = new Set(selected.map((d) => d.name))
	for (const [tier, t] of Object.entries(baseline.totals || {})) {
		if (t?.cases === undefined) continue
		const registry = DOMAINS.filter((d) => d.class === CLASSES.BUN_TEST && d.tier === tier)
		if (!registry.length || !registry.every((d) => selectedNames.has(d.name))) continue
		row(`tier:${tier}`, t.cases, results.filter((r) => r.tier === tier).reduce((n, r) => n + (r.cases || 0), 0))
	}
	if (drift) {
		console.log(`  RECONCILIATION: ${drift} case-count drift line(s) vs baseline — investigate (skipIf silent-green check)`)
		if (enforce) {
			console.error("reconcile: case-count drift against baseline — RED. Update the baseline via a serial run + PR (docs/testing.md §1.4)")
			return 1
		}
		console.log("  (serial-baseline mode: evidence only — exit unchanged)")
	} else if (rowsCompared === 0) {
		// Review P2-2: a selection with zero baseline overlap (e.g. --tier
		// families, --only e2e-flows against the unit/ft baseline) reconciles
		// NOTHING — printing "no case drift" there would be a false-clean
		// statement about a comparison that never happened.
		console.log("  0 baseline rows compared (selection does not overlap baseline)")
	} else {
		console.log("  RECONCILIATION: no case drift")
	}
	return 0
}

const main = async () => {
	const opts = parseArgs(process.argv.slice(2))
	if (opts.help) return usage(), 0
	if (opts.list) return listDomains(), 0
	// Review P2-1: a nonexistent --baseline used to surface only AFTER the whole
	// (possibly hour-long) run completed — with no report written. Fail fast
	// here, before any domain is scheduled.
	if (opts.baseline && !existsSync(opts.baseline)) {
		console.error(`test-parallel: --baseline ${opts.baseline}: file not found`)
		return 2
	}
	const { errors, domains, gatedSkipped = [] } = selectDomains({ tiers: opts.tiers, only: opts.only })
	if (errors.length) {
		for (const e of errors) console.error(`test-parallel: ${e}`)
		return 2
	}
	if (!domains.length) {
		console.error("test-parallel: no domains selected")
		return 2
	}
	// Issue #75: gated legs left out because their env var is unset are NOT
	// RUN and do not touch the exit code (a default NOT RUN would make
	// `bun run test:e2e` exit 2 forever) — one hint line is the whole trace.
	if (gatedSkipped.length)
		console.log(
			`opt-in legs not enabled (not selected — exit code unaffected): ` +
				gatedSkipped.map((g) => `${g.name} (set ${g.env}=1)`).join(", "),
		)

	// Run dir FIRST (issue #67): every artifact this run writes — report,
	// baseline, timeline, guard evidence — lands here; nothing at the fixed
	// root paths is ever overwritten.
	const started = now()
	const ts = iso(started).replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")
	// Atomic run-dir claim (P2-1, follow-up to #67): the old
	// existsSync->mkdirSync(recursive) pair was a TOCTOU window — runners
	// started in the same second could both pass the probe and share one dir,
	// interleaving their evidence. A non-recursive mkdir IS the claim: it
	// throws EEXIST if the dir is already taken, and the loser retries with a
	// -2/-3... suffix (sorts after the base name).
	mkdirSync(PROOF, { recursive: true })
	let runSuffix = ""
	for (let n = 2; ; n++) {
		runDir = join(PROOF, `run-${ts}${runSuffix}`)
		try {
			mkdirSync(runDir)
			break
		} catch (err) {
			if (err?.code !== "EEXIST") throw err
			runSuffix = `-${n}`
		}
	}
	console.log(`test-parallel: ${domains.length} domain(s) -> ${relative(ROOT, runDir)}`)
	tl("run-start", { mode: opts.serialBaseline ? "serial-baseline" : "parallel", domains: domains.map((d) => d.name) })

	// Coverage drift guard: the old per-package `bun test` loop could not miss
	// a package; this registry can. Red before any domain executes if a package
	// carrying unit/ft tests is not named in any bun-test domain.
	const uncovered = uncoveredUnitFtPackages(ROOT)
	if (uncovered.length) {
		console.error(`test-parallel: coverage drift — package(s) with unit/ft tests not registered in any bun-test domain: ${uncovered.join(", ")}`)
		// Leave artifact evidence even on this pre-execution failure so CI's
		// parallel-report.json upload still explains why no domains ran.
		const guardReportPath = join(runDir, "parallel-report.json")
		writeFileSync(
			guardReportPath,
			`${JSON.stringify(
				{
					ts: iso(now()),
					mode: opts.serialBaseline ? "serial-baseline" : "parallel",
					selection: { tiers: opts.tiers, only: opts.only },
					guard: "coverage-drift",
					driftPackages: uncovered,
					exit: 1,
				},
				null,
				2,
			)}\n`,
		)
		writePointer(REPORT_POINTER_PATH, guardReportPath, { guard: "coverage-drift", exit: 1 })
		return 1
	}

	if (!preflightDeps()) {
		tl("run-end", { exit: 2 })
		return 2
	}
	if (!(await preflightBuildBridge())) {
		tl("run-end", { exit: 2 })
		return 2
	}
	// Issue #76: dist/client + dist/locales exist for the real-host queue only
	// (the 00pack family's pack-locales contract). bun-test/comp-only runs —
	// including CI's --tier unit,ft line — skip this preflight entirely.
	if (domains.some((d) => d.class === CLASSES.REAL_HOST)) {
		if (!(await preflightBuildClient())) {
			tl("run-end", { exit: 2 })
			return 2
		}
	} else {
		tl("build-client-skip", { reason: "no real-host domain in selection" })
		console.log("preflight: build-client skipped (no real-host domain in selection)")
	}

	// Bind classified test files to bun-test domains (one classification pass).
	const classified = classifyFiles(ROOT)
	const ctx = { classified, workers: 1 }
	const results = []
	const runOne = async (d) => {
		const r = await runDomain(d, ctx)
		results.push(r)
		return r
	}

	if (opts.serialBaseline) {
		// Serial baseline: one domain at a time, real-host order (00pack first)
		// then bun-test in registry order, comp placeholders after.
		const ordered = [
			...domains.filter((d) => d.class === CLASSES.REAL_HOST).sort((a, b) => (a.barrier === b.barrier ? 0 : a.barrier ? -1 : 1)),
			...domains.filter((d) => d.class === CLASSES.BUN_TEST),
			...domains.filter((d) => d.class === CLASSES.COMP),
		]
		for (const d of ordered) await runOne(d)
	} else {
		const sched = await schedule(domains, runOne, { serial: false })
		ctx.workers = sched.workerCount
	}

	const totals = printSummary(results)
	const baselinePath = resolveBaselinePath(opts)
	if (opts.baseline && !baselinePath) return 2
	const reconcileExit = reconcile(results, { baselinePath, enforce: !opts.serialBaseline, selected: domains })

	// Issue #74: reconciliation drift is a failure (exit 1) in enforce mode. It
	// only fires when the run itself is otherwise clean — a FAIL (1) or NOT RUN
	// (2) exit already reds the run and keeps its more specific code.
	let exit = results.some((r) => r.status === "FAIL") ? 1 : results.some((r) => r.status === "NOT RUN") ? 2 : 0
	if (reconcileExit && exit === 0) exit = reconcileExit
	const finished = now()

	if (opts.serialBaseline) {
		const byTier = { unit: { cases: 0, pass: 0, fail: 0, skip: 0, files: 0 }, ft: { cases: 0, pass: 0, fail: 0, skip: 0, files: 0 } }
		const domainMap = {}
		for (const r of results) {
			domainMap[r.name] = { files: r.files, cases: r.cases, pass: r.pass, fail: r.fail, skip: r.skip, status: r.status }
			if (r.tier && byTier[r.tier]) {
				for (const k of ["cases", "pass", "fail", "skip", "files"]) byTier[r.tier][k] += r[k] || 0
			}
		}
		const all = { cases: 0, pass: 0, fail: 0, skip: 0, files: 0 }
		for (const t of Object.values(byTier)) for (const k of Object.keys(all)) all[k] += t[k]
		const baselinePath = join(runDir, "baseline.json")
		writeFileSync(
			baselinePath,
			`${JSON.stringify(
				{
					ts: iso(started),
					mode: "serial",
					selection: { tiers: opts.tiers, only: opts.only },
					domains: domainMap,
					totals: { ...byTier, all },
				},
				null,
				2,
			)}\n`,
		)
		writePointer(BASELINE_POINTER_PATH, baselinePath, { ts: iso(started), mode: "serial" })
		console.log(`baseline written: ${relative(ROOT, baselinePath)}`)
	}

const report = {
	ts: iso(started),
	finishedAt: iso(finished),
	mode: opts.serialBaseline ? "serial-baseline" : "parallel",
	runDir: relative(ROOT, runDir),
	selection: { tiers: opts.tiers, only: opts.only, gatedSkipped },
	workers: ctx.workers,
	domains: results,
	totals,
	reconcile: { baseline: baselinePath ? relative(ROOT, baselinePath) : null, enforced: !opts.serialBaseline, exit: reconcileExit },
	barrier: timeline.filter((e) => e.event.startsWith("barrier-")),
	timeline,
	exit,
}
const reportPath = join(runDir, "parallel-report.json")
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`)
writePointer(REPORT_POINTER_PATH, reportPath, { ts: report.ts, mode: report.mode, exit })
tl("run-end", { exit })
console.log(`report: ${relative(ROOT, reportPath)}`)
console.log(`latest pointer: ${relative(ROOT, REPORT_POINTER_PATH)}`)
	if (exit === 0) console.log("test-parallel: PASS")
	else if (exit === 1) console.error("test-parallel: FAILED")
	else console.log("test-parallel: INCOMPLETE — NOT RUN present (not a full pass)")
	return exit
}

process.exitCode = await main()
