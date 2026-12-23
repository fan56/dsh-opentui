/**
 * Jump-upgrade-safe boot fast-path stamp tests (Phase 1, ADR-0015).
 */
import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"
import {
	BOOT_STAMP_SCHEMA_VERSION,
	clearBootStamp,
	collectBootFingerprint,
	computeBootFingerprint,
	readBootStamp,
	shouldSkipProvision,
	writeBootStamp,
} from "../scripts/lib/boot-stamp.mjs"

function baseInput() {
	return {
		launcherVersion: "1.0.2",
		bridgeSha256: "aaa111",
		provisionScriptSha256: "bbb222",
		companionPolicySha256: "ccc333",
		companionEnv: { latest: "", companions: "" },
		dshBinaryIdentity: "/usr/local/bin/dsh:100:1000",
		profilePackageStat: "50:2000",
		profilePatchStat: "80:3000",
		configSchemaVersion: 1,
	}
}

describe("boot-stamp fast-path decision & jump invalidation", () => {
	test("warm start skips provisioning only when stamp, schema, fingerprint, and required files match", () => {
		const fp = computeBootFingerprint(baseInput())
		const stamp = { schemaVersion: BOOT_STAMP_SCHEMA_VERSION, fingerprint: fp }
		expect(
			shouldSkipProvision({ stamp, currentFingerprint: fp, requiredFilesPresent: true }),
		).toEqual({ skip: true, reason: "stamp-match" })
	})

	test("any multi-version jump or input mutation invalidates the fingerprint", () => {
		const baseline = computeBootFingerprint(baseInput())
		const mutations: Array<[string, Record<string, unknown>]> = [
			["launcherVersion jump", { launcherVersion: "1.3.0" }],
			["bridgeSha256 rebuild", { bridgeSha256: "zzz999" }],
			["provisionScriptSha256 edit", { provisionScriptSha256: "updated" }],
			["companionPolicySha256 edit", { companionPolicySha256: "updated" }],
			["companionEnv.latest", { companionEnv: { latest: "off", companions: "" } }],
			["companionEnv.companions", { companionEnv: { latest: "", companions: "registry" } }],
			["dshBinaryIdentity upgrade", { dshBinaryIdentity: "/usr/local/bin/dsh:200:5000" }],
			["profilePackageStat edit", { profilePackageStat: "51:2001" }],
			["profilePatchStat edit", { profilePatchStat: "81:3001" }],
			["configSchemaVersion bump", { configSchemaVersion: 2 }],
		]
		for (const [label, patch] of mutations) {
			const nextFp = computeBootFingerprint({ ...baseInput(), ...patch })
			expect(nextFp, label).not.toBe(baseline)
			const res = shouldSkipProvision({
				stamp: { schemaVersion: BOOT_STAMP_SCHEMA_VERSION, fingerprint: baseline },
				currentFingerprint: nextFp,
				requiredFilesPresent: true,
			})
			expect(res, label).toEqual({ skip: false, reason: "fingerprint-mismatch" })
		}
	})

	test("explicit flags, missing files, missing/corrupt stamp, and schema mismatch force provisioning", () => {
		const fp = computeBootFingerprint(baseInput())
		const stamp = { schemaVersion: BOOT_STAMP_SCHEMA_VERSION, fingerprint: fp }
		expect(shouldSkipProvision({ stamp, currentFingerprint: fp, requiredFilesPresent: true, forceProvision: true }))
			.toEqual({ skip: false, reason: "force-provision" })
		expect(shouldSkipProvision({ stamp, currentFingerprint: fp, requiredFilesPresent: true, repairBridge: true }))
			.toEqual({ skip: false, reason: "repair-bridge" })
		expect(shouldSkipProvision({ stamp, currentFingerprint: fp, requiredFilesPresent: false }))
			.toEqual({ skip: false, reason: "missing-required-files" })
		expect(shouldSkipProvision({ stamp: null, currentFingerprint: fp, requiredFilesPresent: true }))
			.toEqual({ skip: false, reason: "no-stamp" })
		expect(shouldSkipProvision({ stamp: { schemaVersion: 99, fingerprint: fp }, currentFingerprint: fp, requiredFilesPresent: true }))
			.toEqual({ skip: false, reason: "stamp-schema-mismatch" })
	})

	test("atomic write/read/clear roundtrip and collectBootFingerprint requiredFilesPresent check", () => {
		const root = mkdtempSync(join(tmpdir(), "dsh-boot-stamp-"))
		try {
			const pkgRoot = join(root, "pkg")
			const dshHome = join(root, "home")
			const profile = "opentui-monday"
			const profileDir = join(dshHome, "profiles", profile)
			const installedBridge = join(profileDir, "node_modules", "@aiwayds", "dsh-opentui-bridge")
			const bridgeBytes = "// fake bridge bundle\n"
			const bridgeSha = createHash("sha256").update(bridgeBytes).digest("hex")

			mkdirSync(join(pkgRoot, "dist", "bridge"), { recursive: true })
			mkdirSync(join(pkgRoot, "scripts", "lib"), { recursive: true })
			mkdirSync(installedBridge, { recursive: true })
			writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({ version: "1.0.2" }))
			writeFileSync(join(pkgRoot, "dist", "bridge", "bundle-fingerprint.json"), JSON.stringify({ sha256: bridgeSha }))
			writeFileSync(join(pkgRoot, "scripts", "provision-inproc-profile.mjs"), "// prov\n")
			writeFileSync(join(pkgRoot, "scripts", "lib", "inproc-companions.mjs"), "// comp\n")
			writeFileSync(join(pkgRoot, "scripts", "lib", "companion-policy.mjs"), "// policy\n")
			writeFileSync(join(profileDir, "package.json"), "{}")
			writeFileSync(join(profileDir, "cordis.patch.yml"), "[]\n")
			writeFileSync(join(installedBridge, "index.js"), bridgeBytes)

			const ok = collectBootFingerprint({ pkgRoot, dshHome, profile, env: {} })
			expect(ok.requiredFilesPresent).toBe(true)

			writeBootStamp(ok.stampPath, { schemaVersion: BOOT_STAMP_SCHEMA_VERSION, fingerprint: ok.fingerprint })
			expect(readBootStamp(ok.stampPath)).toEqual({
				schemaVersion: BOOT_STAMP_SCHEMA_VERSION,
				fingerprint: ok.fingerprint,
			})

			// Stale installed bridge invalidates requiredFilesPresent even if stamp exists.
			writeFileSync(join(installedBridge, "index.js"), "// stale\n")
			expect(collectBootFingerprint({ pkgRoot, dshHome, profile, env: {} }).requiredFilesPresent).toBe(false)

			clearBootStamp(ok.stampPath)
			expect(readBootStamp(ok.stampPath)).toBeNull()
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})
})
