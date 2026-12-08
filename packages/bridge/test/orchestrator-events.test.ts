import { describe, expect, test } from "bun:test"
import {
	forwardOrchestratorEvent,
	initOrchestratorTracking,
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

	test("projects turn/end reason.kind and seeds tracking from snapshotEvents on init", () => {
		expect(
			projectOrchestratorEventData("turn/end", {
				turn: 2,
				reason: { kind: "aborted", reason: { kind: "user" } },
			}),
		).toEqual({ reason: { kind: "aborted" } })
		expect(projectOrchestratorEventData("turn/end", { turn: 1 })).toEqual({})

		const emitted: Array<{ type: string; payload: unknown }> = []
		const binding = initOrchestratorTracking({
			sessionId: "sess-snap",
			handle: {
				agent: {
					model: { current: () => ({ provider: "zai", model: "glm-5.4" }) },
					session: {
						snapshotEvents: () => [
							{ type: "plugin:dsh-orchestrator/role", data: { role: "planner", reason: "activate" } },
						],
					},
				},
			},
		})
		forwardOrchestratorEvent(
			binding,
			"sess-snap",
			{ seq: 5, time: 123, type: "step/start", data: {} },
			(type, payload) => emitted.push({ type, payload }),
		)
		expect(emitted).toHaveLength(1)
		expect(emitted[0]?.type).toBe("orchestrator.event")
	})

	test("forwards finite journal seq on session.modelSelection and omits non-finite seq", () => {
		const emitted: Array<{ type: string; payload: Record<string, unknown> }> = []
		const binding = initOrchestratorTracking({
			sessionId: "sess-seq",
			handle: {
				agent: {
					model: { current: () => ({ provider: "zai", model: "glm-5.4" }) },
				},
			},
		})

		forwardOrchestratorEvent(
			binding,
			"sess-seq",
			{
				seq: 11,
				type: "model/selection",
				data: { provider: "dsh-orchestrator", model: "orchestrator" },
			},
			(type, payload) => emitted.push({ type, payload }),
		)
		forwardOrchestratorEvent(
			binding,
			"sess-seq",
			{
				seq: Number.NaN,
				type: "model/selection",
				data: { provider: "oc-go", model: "glm-5.3", reasoningEffort: "high" },
			},
			(type, payload) => emitted.push({ type, payload }),
		)
		forwardOrchestratorEvent(
			binding,
			"sess-seq",
			{
				type: "model/selection",
				data: { provider: "deepseek", model: "deepseek-chat" },
			},
			(type, payload) => emitted.push({ type, payload }),
		)

		expect(emitted[0]).toEqual({
			type: "session.modelSelection",
			payload: {
				sessionId: "sess-seq",
				selection: { provider: "dsh-orchestrator", model: "orchestrator" },
				seq: 11,
			},
		})
		expect(emitted[1]).toEqual({
			type: "session.modelSelection",
			payload: {
				sessionId: "sess-seq",
				selection: { provider: "oc-go", model: "glm-5.3", reasoningEffort: "high" },
			},
		})
		expect(emitted[2]).toEqual({
			type: "session.modelSelection",
			payload: {
				sessionId: "sess-seq",
				selection: { provider: "deepseek", model: "deepseek-chat" },
			},
		})
	})
})
