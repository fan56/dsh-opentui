import { beforeAll, describe, expect, test } from "bun:test"
import { bundledLocalesDir, loadLocales, setLanguages } from "@dsh-opentui/i18n"
import {
	ORCHESTRATOR_LIMITS,
	appliedWorkspaceConfig,
	autoEnableIfReady,
	diffOrchestratorOps,
	enableOrchestratorOpsForDoc,
	filterSelectableOrchestratorModels,
	hasOrchestratorSettings,
	normalizeOrchestratorConfig,
	validateOrchestratorConfig,
	workspaceOrchestratorOps,
} from "../src/routes/session/orchestrator-config"
import { buildSectionRows, type SettingsRowContext } from "../src/routes/session/settings-modal"

beforeAll(() => {
	setLanguages(loadLocales({ bundledDir: bundledLocalesDir() }).languages)
})

describe("orchestrator configuration logic (E6)", () => {
	test("normalizes defaults and merges per-workspace overrides cleanly", () => {
		const global = normalizeOrchestratorConfig({
			enabled: true,
			workspaceScoped: true,
			planner: { provider: "anthropic", model: "claude-opus", effort: "high" },
			executor: { provider: "openai", model: "gpt-5", effort: "medium" },
			executorStepCap: 40,
		})
		expect(global.executorStepCap).toBe(40)
		expect(global.toolFailThreshold).toBe(ORCHESTRATOR_LIMITS.toolFailThreshold.fallback)
		const defaults = normalizeOrchestratorConfig({})
		expect(defaults.workspaceScoped).toBe(true)
		expect(defaults.executorStepCap).toBe(0)
		expect(defaults.maxReviewRounds).toBe(10)
		expect(normalizeOrchestratorConfig({ workspaceScoped: false }).workspaceScoped).toBe(false)

		const merged = appliedWorkspaceConfig(global, {
			enabled: false,
			executor: { provider: "deepseek", model: "deepseek-chat", effort: "" },
			maxReviewRounds: 4,
		})
		expect(merged.enabled).toBe(false)
		expect(merged.planner).toEqual(global.planner)
		expect(merged.executor).toEqual({ provider: "deepseek", model: "deepseek-chat", effort: "" })
		expect(merged.maxReviewRounds).toBe(4)
	})

	test("validates self-referential, duplicate, missing routes and numeric bounds", () => {
		const valid = normalizeOrchestratorConfig({
			enabled: true,
			planner: { provider: "anthropic", model: "claude-opus", effort: "high" },
			executor: { provider: "openai", model: "gpt-5", effort: "" },
			executorStepCap: 30,
			toolFailThreshold: 2,
			maxReviewRounds: 2,
		})
		expect(validateOrchestratorConfig(valid)).toEqual([])

		const selfRef = { ...valid, planner: { provider: "dsh-orchestrator", model: "orchestrator", effort: "" } }
		expect(validateOrchestratorConfig(selfRef).length).toBeGreaterThan(0)

		const sameModel = { ...valid, executor: { ...valid.planner } }
		expect(validateOrchestratorConfig(sameModel).length).toBeGreaterThan(0)

		const zeroCap = { ...valid, executorStepCap: 0 }
		expect(validateOrchestratorConfig(zeroCap)).toEqual([])
		const badCap = { ...valid, executorStepCap: -1 }
		expect(validateOrchestratorConfig(badCap).length).toBe(1)
		expect(validateOrchestratorConfig({ ...valid, maxReviewRounds: 20 })).toEqual([])
		expect(validateOrchestratorConfig({ ...valid, maxReviewRounds: 21 }).length).toBe(1)

		expect(
			filterSelectableOrchestratorModels([
				{ providerID: "dsh-orchestrator", modelID: "orchestrator" },
				{ providerID: "deepseek", modelID: "deepseek-chat" },
			]),
		).toEqual([{ providerID: "deepseek", modelID: "deepseek-chat" }])
	})

	test("computes minimal global diff ops and drops empty workspace override entry on reset", () => {
		const base = normalizeOrchestratorConfig({
			enabled: true,
			planner: { provider: "a", model: "m1", effort: "" },
			executor: { provider: "b", model: "m2", effort: "" },
		})
		const nextGlobal = { ...base, executorStepCap: 55 }
		expect(diffOrchestratorOps(base, nextGlobal)).toEqual([
			{ op: "set", path: ["executorStepCap"], value: 55 },
		])

		const prevOverride = { executorStepCap: 55 }
		const resetToGlobal = workspaceOrchestratorOps(base, "/repo/app", base, prevOverride)
		expect(resetToGlobal).toEqual([
			{ op: "unset", path: ["workspaces", "/repo/app", "executorStepCap"] },
			{ op: "unset", path: ["workspaces", "/repo/app"] },
		])
	})

	test("settings plugins section appends orchestrator config jump row only when namespace is exposed", () => {
		const baseCtx: SettingsRowContext = {
			merged: {},
			local: true,
			host: true,
			document: { writable: true, namespaces: [] },
		}
		expect(hasOrchestratorSettings(baseCtx.document)).toBe(false)
		expect(buildSectionRows("plugins", baseCtx).map((r) => r.command)).toEqual(["/plugins"])

		const orchCtx: SettingsRowContext = {
			...baseCtx,
			document: {
				writable: true,
				namespaces: [{ ns: "dsh-orchestrator", revision: 1, value: {} }],
			},
		}
		expect(hasOrchestratorSettings(orchCtx.document)).toBe(true)
		expect(buildSectionRows("plugins", orchCtx).map((r) => r.command)).toEqual([
			"/plugins",
			"/orchestrator config",
		])
	})

	test("autoEnableIfReady enables once distinct planner & executor are set unless explicitly toggled", () => {
		const incomplete = normalizeOrchestratorConfig({
			planner: { provider: "a", model: "m1", effort: "" },
		})
		expect(autoEnableIfReady(incomplete, false).enabled).toBe(false)

		const ready = normalizeOrchestratorConfig({
			planner: { provider: "a", model: "m1", effort: "" },
			executor: { provider: "b", model: "m2", effort: "" },
		})
		expect(autoEnableIfReady(ready, false).enabled).toBe(true)
		expect(autoEnableIfReady(ready, true).enabled).toBe(false)

		const same = normalizeOrchestratorConfig({
			planner: { provider: "a", model: "m1", effort: "" },
			executor: { provider: "a", model: "m1", effort: "" },
		})
		expect(autoEnableIfReady(same, false).enabled).toBe(false)
	})

	test("enableOrchestratorOpsForDoc resolves global or workspace enable ops when routes are ready", () => {
		const doc = {
			writable: true,
			namespaces: [
				{
					ns: "dsh-orchestrator",
					revision: 4,
					value: {
						planner: { provider: "zai", model: "glm-5.4", effort: "high" },
						executor: { provider: "zai", model: "glm-5.3-flash", effort: "max" },
					},
				},
			],
		}
		expect(enableOrchestratorOpsForDoc(doc, "/repo/a")).toEqual({
			ops: [{ op: "set", path: ["enabled"], value: true }],
			revision: 4,
		})

		const scopedDoc = {
			writable: true,
			namespaces: [
				{
					ns: "dsh-orchestrator",
					revision: 7,
					value: {
						workspaceScoped: true,
						planner: { provider: "zai", model: "glm-5.4", effort: "high" },
						executor: { provider: "zai", model: "glm-5.3-flash", effort: "max" },
						workspaces: {
							"/repo/a": { enabled: false },
						},
					},
				},
			],
		}
		expect(enableOrchestratorOpsForDoc(scopedDoc, "/repo/a/sub")).toEqual({
			ops: [{ op: "set", path: ["workspaces", "/repo/a", "enabled"], value: true }],
			revision: 7,
		})
	})
})
