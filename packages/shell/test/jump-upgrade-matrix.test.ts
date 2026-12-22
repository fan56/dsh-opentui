/**
 * Multi-version jump-upgrade matrix gate (ADR-0015).
 *
 * Verifies that anonymized snapshots from prior releases (`v0.23-dual-profile`,
 * `v1.0.0`, `v1.0.2`) jump directly to HEAD without running intermediate
 * versions:
 *  - zero throws across migration + convergence + config/ui-state load
 *  - idempotent when re-run
 *  - user-owned providers, carry leaves, foreign plugins, config preferences,
 *    and ui-state gear survive intact
 *  - dead legacy rows (`web`, `ui-settings-general`) are dropped cleanly
 *  - migrated configs carry `schemaVersion === CURRENT_*_SCHEMA_VERSION`
 */
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { planMigration } from "../scripts/lib/migration.mjs"
import { converge, templateProjection } from "../scripts/lib/patch-ownership.mjs"
import {
	CURRENT_PROFILE_CONFIG_SCHEMA_VERSION,
	CURRENT_UI_STATE_SCHEMA_VERSION,
	migrateProfileConfig,
	migrateUiStateRaw,
} from "../src/client/config-migrations.ts"
import { decodeUiState } from "../../tui-base/src/util/ui-state.ts"

const SNAPSHOT_ROOT = join(import.meta.dir, "fixtures", "upgrade-snapshots")
const TEMPLATE_REV = "jump-matrix-head"

function extractRealTemplate(): string {
	const src = readFileSync(new URL("../scripts/provision-inproc-profile.mjs", import.meta.url), "utf8")
	const marker = "const PATCH_TEMPLATE = `"
	const start = src.indexOf(marker)
	if (start < 0) throw new Error("PATCH_TEMPLATE not found in provision-inproc-profile.mjs")
	let i = start + marker.length
	let literal = ""
	while (i < src.length) {
		const ch = src[i]
		if (ch === "\\") {
			literal += src[i] + src[i + 1]
			i += 2
			continue
		}
		if (ch === "`") break
		literal += ch
		i += 1
	}
	const body = new Function(`return \`${literal}\``)() as string
	return `# dsh-opentui inproc profile patch\n# profileRevision: ${TEMPLATE_REV}\n\n${body}`
}

function readJson(path: string): Record<string, unknown> {
	return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
}

describe("jump-upgrade matrix (ADR-0015)", () => {
	const template = extractRealTemplate()
	const baseSidecar = templateProjection(template, TEMPLATE_REV)

	test("config-migrations handles unversioned v0, idempotent v1, future versions, and non-objects", () => {
		const v0 = migrateProfileConfig({ theme: "nord", maxRounds: 12 })
		expect(v0.migrated).toBe(true)
		expect(v0.fromVersion).toBe(0)
		expect(v0.toVersion).toBe(CURRENT_PROFILE_CONFIG_SCHEMA_VERSION)
		expect(v0.config).toEqual({
			theme: "nord",
			maxRounds: 12,
			schemaVersion: CURRENT_PROFILE_CONFIG_SCHEMA_VERSION,
		})

		// Second pass is a strict no-op.
		const second = migrateProfileConfig(v0.config)
		expect(second.migrated).toBe(false)
		expect(second.config).toEqual(v0.config)

		// Future schema versions preserve unknown keys without stripping.
		const future = migrateProfileConfig({ schemaVersion: 99, futureFlag: "keep-me" })
		expect(future.migrated).toBe(false)
		expect(future.fromVersion).toBe(99)
		expect(future.toVersion).toBe(99)
		expect(future.config).toEqual({ schemaVersion: 99, futureFlag: "keep-me" })

		// Non-object inputs normalize safely.
		expect(migrateProfileConfig(null).config.schemaVersion).toBe(CURRENT_PROFILE_CONFIG_SCHEMA_VERSION)
		expect(migrateProfileConfig(["bad"]).config.schemaVersion).toBe(CURRENT_PROFILE_CONFIG_SCHEMA_VERSION)
	})

	test("v0.23-dual-profile -> HEAD jump upgrade preserves user values and drops dead rows", () => {
		const dir = join(SNAPSHOT_ROOT, "v0.23-dual-profile")
		const opentuiPatchText = readFileSync(join(dir, "opentui-patch.yml"), "utf8")
		const inprocPatchText = readFileSync(join(dir, "inproc-patch.yml"), "utf8")
		const configText = readFileSync(join(dir, "config.json"), "utf8")

		const plan = planMigration({
			markerExists: false,
			opentuiPatchText,
			inprocPatchText,
			opentuiConfigText: configText,
			templatePatchText: template,
		})
		expect(plan.canWriteMarker).toBe(true)
		expect(plan.externalCarry).toBeDefined()

		const first = converge({
			template,
			current: undefined,
			sidecar: undefined,
			templateRevision: TEMPLATE_REV,
			externalCarry: plan.externalCarry,
		})
		expect(first.content).toContain("maxActiveSubagents: 5")
		expect(first.content).toContain("maxDepth: 2")
		expect(first.content).toContain("enabled: false")
		expect(first.content).not.toContain("- id: web\n")
		expect(first.content).not.toContain("- id: ui-settings-general\n")

		// Idempotency: re-converging the result produces byte-identical output.
		const second = converge({
			template,
			current: first.content,
			sidecar: first.sidecar,
			templateRevision: TEMPLATE_REV,
		})
		expect(second.content).toBe(first.content)

		// Config migration preserves all preferences and stamps schemaVersion.
		const rawCfg = readJson(join(dir, "config.json"))
		const migratedCfg = migrateProfileConfig(rawCfg)
		expect(migratedCfg.migrated).toBe(true)
		expect(migratedCfg.config.schemaVersion).toBe(CURRENT_PROFILE_CONFIG_SCHEMA_VERSION)
		expect(migratedCfg.config.theme).toBe("tokyo-night")
		expect(migratedCfg.config.retentionDays).toBe(60)
		expect(migratedCfg.config.maxRounds).toBe(35)
		expect(migratedCfg.config.lang).toBe("zh-CN")
	})

	for (const snapshotName of ["v1.0.0", "v1.0.2"] as const) {
		test(`${snapshotName} -> HEAD jump upgrade converges idempotently and preserves user state`, () => {
			const dir = join(SNAPSHOT_ROOT, snapshotName)
			const currentPatch = readFileSync(join(dir, "cordis.patch.yml"), "utf8")
			const rawCfg = readJson(join(dir, "config.json"))
			const rawUiState = readJson(join(dir, "ui-state.json"))

			const first = converge({
				template,
				current: currentPatch,
				sidecar: baseSidecar,
				templateRevision: TEMPLATE_REV,
			})
			expect(first.content).toContain("foreign-user-plugin")
			if (snapshotName === "v1.0.0") {
				expect(first.content).toContain("custom-v100-provider")
				expect(first.content).toContain("maxActiveSubagents: 6")
			} else {
				expect(first.content).toContain("custom-v102-provider")
				expect(first.content).toContain("maxActiveSubagents: 4")
			}

			const second = converge({
				template,
				current: first.content,
				sidecar: first.sidecar,
				templateRevision: TEMPLATE_REV,
			})
			expect(second.content).toBe(first.content)

			// Config migration preserves preferences and is idempotent.
			const cfg1 = migrateProfileConfig(rawCfg)
			const cfg2 = migrateProfileConfig(cfg1.config)
			expect(cfg1.migrated).toBe(true)
			expect(cfg1.config.schemaVersion).toBe(CURRENT_PROFILE_CONFIG_SCHEMA_VERSION)
			expect(cfg2.migrated).toBe(false)
			expect(cfg2.config).toEqual(cfg1.config)
			for (const [key, value] of Object.entries(rawCfg)) {
				expect(cfg1.config[key]).toEqual(value)
			}

			// ui-state migration + decoder preserves saved activity_panel_height.
			const ui1 = migrateUiStateRaw(rawUiState)
			const ui2 = migrateUiStateRaw(ui1.state)
			expect(ui1.migrated).toBe(true)
			expect(ui1.state.schemaVersion).toBe(CURRENT_UI_STATE_SCHEMA_VERSION)
			expect(ui2.migrated).toBe(false)
			expect(ui2.state).toEqual(ui1.state)
			expect(decodeUiState(ui1.state)).toEqual(decodeUiState(rawUiState))
			expect(decodeUiState(ui1.state).session?.activity_panel_height).toBe(
				(rawUiState.session as Record<string, unknown>).activity_panel_height,
			)
		})
	}
})
