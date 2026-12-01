import { describe, expect, test } from "bun:test"
import {
	isOrchestratorActivationRow,
	projectModelSelectionFrame,
	projectOrchestratorEventData,
} from "../src/orchestrator-events.ts"

describe("bridge orchestrator-events projection (E1)", () => {
	test("detects activation from plugin records and dsh-orchestrator model selection only", () => {
		expect(isOrchestratorActivationRow("plugin:dsh-orchestrator/role", {})).toBe(true)
		expect(isOrchestratorActivationRow("plugin:dsh-orchestrator/phase", {})).toBe(true)
		expect(isOrchestratorActivationRow("model/selection", { provider: "dsh-orchestrator", model: "orchestrator" })).toBe(true)
		expect(isOrchestratorActivationRow("model/selection", { provider: "deepseek", model: "deepseek-chat" })).toBe(false)
		expect(isOrchestratorActivationRow("assistant/message", {})).toBe(false)
	})

	test("projects whitelisted model/selection fields without leaking unrelated keys", () => {
		expect(
			projectModelSelectionFrame({
				provider: "deepseek",
				model: "deepseek-reasoner",
				reasoningEffort: "high",
				apiKey: "secret-should-not-cross",
			}),
		).toEqual({
			provider: "deepseek",
			model: "deepseek-reasoner",
			reasoningEffort: "high",
		})
		expect(projectModelSelectionFrame({ provider: "", model: "x" })).toBeUndefined()
		expect(projectModelSelectionFrame(null)).toBeUndefined()
	})

	test("projects tracked orchestrator events while filtering out raw human user prompts", () => {
		expect(
			projectOrchestratorEventData("user/message", {
				content: [{ type: "text", text: "sensitive prompt" }],
			}),
		).toBeUndefined()

		expect(
			projectOrchestratorEventData("user/message", {
				source: { kind: "user-question-reply", callId: "ask-1" },
				content: [{ type: "text", text: "{\"answers\":[]}" }],
			}),
		).toEqual({
			source: { kind: "user-question-reply", callId: "ask-1" },
			content: [{ type: "text", text: "{\"answers\":[]}" }],
		})

		expect(
			projectOrchestratorEventData("tool/call", {
				callId: 42,
				name: "bash",
				arguments: "{\"command\":\"bun test\"}",
				extraSecret: "ignored",
			}),
		).toEqual({
			callId: "42",
			name: "bash",
			arguments: "{\"command\":\"bun test\"}",
		})

		expect(
			projectOrchestratorEventData("assistant/message", {
				message: {
					content: [
						{ type: "reasoning", thinking: "omitted" },
						{ type: "text", text: "Completed step 1" },
					],
				},
			}),
		).toEqual({
			message: {
				content: [{ type: "reasoning" }, { type: "text", text: "Completed step 1" }],
			},
		})
	})
})
