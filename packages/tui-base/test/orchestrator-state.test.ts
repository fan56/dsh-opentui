import { describe, expect, test } from "bun:test"
import {
	ORCHESTRATOR_PHASE_RECORD,
	ORCHESTRATOR_ROLE_RECORD,
	OrchestratorStateFold,
	dockTaskBadgeOf,
	planTodosOf,
	selectionModelLabel,
	sortedToolPairs,
	stripMarkdownLine,
} from "../src/routes/session/orchestrator-state"

describe("OrchestratorStateFold (E3)", () => {
	test("folds full planner -> executor -> completion lifecycle and computes activity", () => {
		const fold = new OrchestratorStateFold()

		const openPlanner = fold.applyEvent({
			seq: 2,
			time: 1000,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "planner",
				prev: null,
				reason: "new-turn",
				plan: null,
				notes: null,
				reviewRound: 0,
				selection: { provider: "deepseek", model: "deepseek-reasoner", reasoningEffort: "high" },
			},
		})
		expect(openPlanner.changed).toBe(true)
		expect(openPlanner.openedCard?.role).toBe("planner")
		expect(fold.isActive()).toBe(true)

		fold.applyEvent({ seq: 3, time: 1100, type: "step/start", data: {} })
		fold.applyEvent({
			seq: 4,
			time: 1200,
			type: "assistant/message",
			surfaceOp: "append",
			data: { message: { content: [{ type: "reasoning" }, { type: "text", text: "Plan ready." }] } },
		})

		const handoff = fold.applyEvent({
			seq: 5,
			time: 2000,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "executor",
				prev: "planner",
				reason: "handoff",
				plan: "## Steps\n1. Write code\n2. Run tests",
				notes: "Strict scope",
				reviewRound: 1,
				selection: { provider: "openai", model: "gpt-5" },
			},
		})
		expect(handoff.openedCard?.role).toBe("executor")
		expect(fold.getState().sessionTodos).toEqual([
			{ no: 1, text: "Write code", status: "in_progress" },
			{ no: 2, text: "Run tests", status: "pending" },
		])

		fold.applyEvent({
			seq: 6,
			time: 2200,
			type: "tool/call",
			surfaceOp: "append",
			data: { callId: "b1", name: "bash", arguments: "{\"command\":\"bun test\"}" },
		})
		fold.applyEvent({
			seq: 7,
			time: 2500,
			type: "tool/result",
			surfaceOp: "append",
			data: { message: { source: { callId: "b1" }, isError: false, content: [{ type: "text", text: "\nExit 1\n" }] } },
		})
		fold.applyEvent({
			seq: 8,
			time: 2600,
			type: "todo/write",
			surfaceOp: "append",
			data: {
				todos: [
					{ content: "Write code", status: "completed" },
					{ content: "Run tests", status: "in_progress" },
				],
			},
		})

		const done = fold.applyEvent({
			seq: 9,
			time: 5000,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: null,
				prev: "executor",
				reason: "done",
				plan: "## Steps\n1. Write code\n2. Run tests",
				notes: "Strict scope",
				reviewRound: 1,
				selection: null,
				summary: "All tests green.",
			},
		})

		expect(done.openedFinalCard?.kind).toBe("final")
		expect(done.openedFinalCard?.directAnswer).toBe(false)
		expect(done.openedFinalCard?.summary).toBe("All tests green.")
		expect(done.openedFinalCard?.elapsedMs).toBe(4000)

		const state = fold.getState()
		expect(state.role).toBeNull()
		expect(state.sessionActivity.planner.reasoningBlocks).toBe(1)
		expect(state.sessionActivity.executor.toolCalls).toBe(1)
		expect(state.sessionActivity.executor.toolFailures).toBe(1)
		expect(state.timeline.length).toBe(3)
		expect(sortedToolPairs(state.sessionActivity.executor)).toEqual([["bash", 1]])
		expect(dockTaskBadgeOf(state, false)).toEqual({ kind: "tasks", state: "plan", done: 1, total: 2 })
	})

	test("applies phase seal cards, ask replies, stream delta previews, and direct answers", () => {
		const fold = new OrchestratorStateFold()
		fold.applyEvent({
			seq: 1,
			time: 100,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "planner",
				prev: null,
				reason: "new-turn",
				plan: null,
				notes: null,
				reviewRound: 0,
				selection: { provider: "anthropic", model: "claude-sonnet" },
			},
		})
		const streamed = fold.applyStreamDelta({ type: "text-delta", text: "Direct **markdown** reply" })
		expect(streamed?.streamPreview).toBe("Direct markdown reply")

		fold.applyEvent({
			seq: 2,
			time: 150,
			type: "tool/call",
			surfaceOp: "append",
			data: {
				callId: "ask-1",
				name: "ask_user_question",
				arguments: "{\"questions\":[{\"id\":\"q1\",\"question\":\"Target?\"}]}",
			},
		})
		fold.applyEvent({
			seq: 3,
			time: 200,
			type: "user/message",
			surfaceOp: "append",
			data: {
				source: { kind: "user-question-reply", callId: "ask-1" },
				content: "{\"answers\":[{\"id\":\"q1\",\"selected\":[\"opentui\"]}]}",
			},
		})
		const done = fold.applyEvent({
			seq: 4,
			time: 500,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: null,
				prev: "planner",
				reason: "done",
				plan: null,
				notes: null,
				reviewRound: 0,
				selection: null,
			},
		})
		expect(done.openedFinalCard?.directAnswer).toBe(true)

		fold.applyEvent({
			seq: 5,
			time: 510,
			type: ORCHESTRATOR_PHASE_RECORD,
			data: {
				openSeq: 1,
				card: {
					openSeq: 1,
					role: "planner",
					startedAt: 100,
					latestTool: null,
					asks: [{ callId: "ask-1", items: [{ id: "q1", question: "Target?", answer: "opentui", status: "answered" }] }],
					todos: [],
					replies: [{ seq: 3, text: "Direct **markdown** reply" }],
				},
			},
		})
		expect(done.openedFinalCard?.summary).toBe("Direct **markdown** reply")
	})

	test("planTodosOf handles English + Chinese headings and skips code fences", () => {
		const plan = [
			"## Context",
			"```md",
			"## Steps",
			"1. Fake fence step",
			"```",
			"## 实现步骤",
			"1. First real step",
			"2) Second real step",
		].join("\n")
		expect(planTodosOf(plan)).toEqual([
			{ no: 1, text: "First real step", status: "pending" },
			{ no: 2, text: "Second real step", status: "pending" },
		])
		expect(selectionModelLabel({ provider: "p", model: "m", reasoningEffort: "high" })).toBe("m · high")
		expect(stripMarkdownLine("## [Title](https://x) `code` **bold**")).toBe("Title code bold")
	})
})
