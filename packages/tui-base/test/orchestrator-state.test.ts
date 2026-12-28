import { describe, expect, test } from "bun:test"
import {
	ORCHESTRATOR_ASK_RECORD,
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

	test("folds plugin:timeline/* into state and phase card without synthetic step/start activation", () => {
		const fold = new OrchestratorStateFold()
		fold.applyEvent({
			seq: 1,
			time: 100,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: { role: "planner", prev: null, reason: "new-turn", plan: null, notes: null, reviewRound: 0, selection: null },
		})
		fold.applyEvent({
			seq: 2,
			time: 200,
			type: "plugin:timeline/tree",
			data: {
				tree: {
					id: "tree-1",
					title: "Timeline Tree",
					description: "",
					tasks: [
						{ id: "g1", parent: null, title: "Core", status: "pending", done: [0, 1], timeShare: 2, priority: null, note: "" },
						{ id: "a", parent: "g1", title: "Alpha", status: "done", done: [1, 1], timeShare: 1, priority: null, note: "" },
						{ id: "b", parent: "g1", title: "Beta", status: "paused", done: [0, 1], timeShare: 1, priority: "P0", note: "wait" },
					],
				},
			},
		})
		expect(fold.getState().timelinePlanTreeId).toBe("tree-1")
		expect(fold.getState().timelineSnapshot?.counts).toEqual({ done: 1, active: 0, pending: 0, blocked: 0, paused: 1, total: 2 })
		expect(fold.getState().openCard?.timeline?.treeId).toBe("tree-1")
		expect(dockTaskBadgeOf(fold.getState(), true)).toEqual({
			kind: "timeline",
			state: "plan",
			progress: 0.5,
			done: 1,
			total: 2,
			paused: 1,
			blocked: 0,
		})
		// Ensure step/start does not mutate Timeline statuses
		fold.applyEvent({ seq: 3, time: 300, type: "step/start", data: {} })
		expect(fold.getState().timelineSnapshot?.tasks.find((t) => t.id === "b")?.status).toBe("paused")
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

	test("folds dsh-orchestrator >=0.7.0 activate, user, planner-role done, plan reset, and model-changed", () => {
		const fold = new OrchestratorStateFold()

		const act = fold.applyEvent({
			seq: 1,
			time: 100,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "planner",
				prev: null,
				reason: "activate",
				plan: null,
				notes: null,
				reviewRound: 0,
				selection: { provider: "kimi", model: "kimi-k3.1-pro" },
			},
		})
		expect(act.changed).toBe(true)
		expect(act.openedCard).toBeUndefined()
		expect(fold.isActive()).toBe(true)
		expect(dockTaskBadgeOf(fold.getState(), false)).toEqual({ kind: "plan", state: "plan", phase: "pending" })

		// Turn 1: complex handoff with plan & executor work
		const user1 = fold.applyEvent({
			seq: 2,
			time: 200,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "planner",
				prev: "planner",
				reason: "user",
				plan: null,
				notes: null,
				reviewRound: 0,
				selection: { provider: "kimi", model: "kimi-k3.1-pro" },
			},
		})
		expect(user1.openedCard?.role).toBe("planner")

		fold.applyEvent({
			seq: 3,
			time: 300,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "executor",
				prev: "planner",
				reason: "handoff",
				plan: "## Steps\n1. Inspect code",
				notes: "Keep narrow",
				reviewRound: 1,
				selection: { provider: "zai", model: "glm-5.3-flash" },
			},
		})
		fold.applyEvent({
			seq: 4,
			time: 400,
			type: "tool/call",
			surfaceOp: "append",
			data: { callId: "t1", name: "read", arguments: "{\"path\":\"a.ts\"}" },
		})
		const done1 = fold.applyEvent({
			seq: 5,
			time: 800,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "planner",
				prev: "executor",
				reason: "done",
				plan: "## Steps\n1. Inspect code",
				notes: "Keep narrow",
				reviewRound: 1,
				selection: { provider: "kimi", model: "kimi-k3.1-pro" },
				summary: "Inspection finished.",
			},
		})
		expect(done1.openedCard).toBeUndefined()
		expect(done1.openedFinalCard?.kind).toBe("final")
		expect(done1.openedFinalCard?.directAnswer).toBe(false)
		expect(done1.openedFinalCard?.summary).toBe("Inspection finished.")
		expect(fold.getState().role).toBe("planner")
		expect(fold.getState().openCard).toBeNull()
		expect(fold.getState().running).toBe(false)
		expect(dockTaskBadgeOf(fold.getState(), false)).toEqual({ kind: "tasks", state: "plan", done: 0, total: 1 })

		// Turn 2: fresh user turn clears prior plan, notes, and todos; direct answer keeps direct=true
		const user2 = fold.applyEvent({
			seq: 6,
			time: 1000,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "planner",
				prev: "planner",
				reason: "user",
				plan: null,
				notes: null,
				reviewRound: 0,
				selection: { provider: "kimi", model: "kimi-k3.1-pro" },
			},
		})
		expect(user2.openedCard?.role).toBe("planner")
		expect(fold.getState().plan).toBeNull()
		expect(fold.getState().notes).toBeNull()
		expect(fold.getState().sessionTodos).toEqual([])

		const done2 = fold.applyEvent({
			seq: 7,
			time: 1500,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "planner",
				prev: "planner",
				reason: "done",
				plan: null,
				notes: null,
				reviewRound: 0,
				selection: { provider: "kimi", model: "kimi-k3.1-pro" },
				direct: true,
				summary: "Direct answer.",
			},
		})
		expect(done2.openedFinalCard?.directAnswer).toBe(true)
		expect(done2.openedFinalCard?.elapsedMs).toBe(500)
		expect(fold.getState().role).toBe("planner")

		// Model changed away from virtual route disables orchestrator without opening a final card
		const changed = fold.applyEvent({
			seq: 8,
			time: 1600,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: null,
				prev: "planner",
				reason: "model-changed",
				plan: null,
				notes: null,
				reviewRound: 0,
				selection: null,
			},
		})
		expect(changed.openedFinalCard).toBeUndefined()
		expect(fold.isActive()).toBe(false)
	})

	test("opens lazy phase card after done and seals open phase card on aborted turn/end", () => {
		const fold = new OrchestratorStateFold()
		fold.applyEvent({
			seq: 1,
			time: 100,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "planner",
				prev: null,
				reason: "activate",
				plan: null,
				notes: null,
				reviewRound: 0,
				selection: { provider: "zai", model: "glm-5.4" },
			},
		})
		fold.applyEvent({
			seq: 2,
			time: 200,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "planner",
				prev: "planner",
				reason: "done",
				plan: null,
				notes: null,
				reviewRound: 0,
				selection: { provider: "zai", model: "glm-5.4" },
				direct: true,
				summary: "First reply",
			},
		})
		const nextStep = fold.applyEvent({ seq: 3, time: 300, type: "step/start", data: {} })
		expect(nextStep.openedCard?.role).toBe("planner")
		expect(nextStep.openedCard?.openSeq).toBe(3)

		const aborted = fold.applyEvent({
			seq: 4,
			time: 900,
			type: "turn/end",
			data: { reason: { kind: "aborted" } },
		})
		expect(aborted.changed).toBe(true)
		expect(aborted.updatedCards).toHaveLength(1)
		const sealed = aborted.updatedCards[0]!
		expect(sealed.kind).toBe("phase")
		if (sealed.kind === "phase") {
			expect(sealed.closedSeq).toBe(4)
			expect(sealed.closedAt).toBe(900)
			expect(sealed.closeReason).toBe("aborted")
		}
		expect(fold.getState().openCard).toBeNull()
	})

	test("folds plugin:dsh-orchestrator/ask records (pending -> answered), ignoring them without an open card", () => {
		const fold = new OrchestratorStateFold()
		// No open card: a stray ask record must not create state.
		expect(fold.applyEvent({
			seq: 1, time: 100, type: ORCHESTRATOR_ASK_RECORD,
			data: { callId: "ask-1", status: "pending", questions: [{ id: "q1", question: "Q?" }] },
		}).changed).toBe(false)

		fold.applyEvent({
			seq: 2, time: 200, type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "planner", prev: null, reason: "activate", plan: null, notes: null, reviewRound: 0,
				selection: { provider: "deepseek", model: "deepseek-reasoner" },
			},
		})
		// A tool/call-less ask (e.g. decision-style panel) opens a waiting row.
		const pending = fold.applyEvent({
			seq: 3, time: 300, type: ORCHESTRATOR_ASK_RECORD,
			data: {
				callId: "ask-1", status: "pending",
				questions: [{ id: "q1", question: "Pick a mode", secret: "dropped" }],
			},
		})
		expect(pending.changed).toBe(true)
		const card = fold.getState().openCard!
		expect(card.asks).toEqual([{ callId: "ask-1", items: [{ id: "q1", question: "Pick a mode", answer: null, status: "pending" }] }])
		// Duplicate pending is idempotent — whole-value replace per callId.
		expect(fold.applyEvent({
			seq: 4, time: 400, type: ORCHESTRATOR_ASK_RECORD,
			data: { callId: "ask-1", status: "pending", questions: [{ id: "q1", question: "Different" }] },
		}).changed).toBe(false)
		expect(card.asks[0]!.items[0]!.question).toBe("Pick a mode")

		const answered = fold.applyEvent({
			seq: 5, time: 500, type: ORCHESTRATOR_ASK_RECORD,
			data: { callId: "ask-1", status: "answered", answers: { q1: "技术问题" } },
		})
		expect(answered.changed).toBe(true)
		expect(card.asks[0]!.items[0]).toMatchObject({ answer: "技术问题", status: "answered" })

		// cancelled settles any still-pending rows.
		fold.applyEvent({
			seq: 6, time: 600, type: ORCHESTRATOR_ASK_RECORD,
			data: { callId: "ask-2", status: "pending", questions: [{ id: "q2", question: "Later?" }] },
		})
		fold.applyEvent({
			seq: 7, time: 700, type: ORCHESTRATOR_ASK_RECORD,
			data: { callId: "ask-2", status: "cancelled" },
		})
		expect(card.asks[1]!.items[0]!.status).toBe("cancelled")
	})

	// oldfox #6(a) + #1: a pending ask whose questions are absent/all-invalid
	// must not open a card and must return changed:false with no openedCard.
	test("ask pending without valid questions does not open a card (no seam split)", () => {
		const fold = new OrchestratorStateFold()
		fold.applyEvent({
			seq: 1, time: 100, type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "planner", prev: null, reason: "activate", plan: null, notes: null, reviewRound: 0,
				selection: { provider: "deepseek", model: "deepseek-reasoner" },
			},
		})
		const result = fold.applyEvent({
			seq: 2, time: 200, type: ORCHESTRATOR_ASK_RECORD,
			data: { callId: "ask-empty", status: "pending" },
		})
		expect(result.changed).toBe(false)
		expect(result.openedCard).toBeUndefined()
		expect(fold.getState().openCard).toBeNull()
		expect(fold.getState().cards).toHaveLength(0)
	})

	// oldfox #6(a) + #9: an error settle resolves still-pending items to `error`.
	test("ask error settle resolves pending rows to error", () => {
		const fold = new OrchestratorStateFold()
		fold.applyEvent({
			seq: 1, time: 100, type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "planner", prev: null, reason: "activate", plan: null, notes: null, reviewRound: 0,
				selection: { provider: "deepseek", model: "deepseek-reasoner" },
			},
		})
		fold.applyEvent({
			seq: 2, time: 200, type: ORCHESTRATOR_ASK_RECORD,
			data: { callId: "ask-err", status: "pending", questions: [{ id: "q1", question: "Q?" }] },
		})
		const result = fold.applyEvent({
			seq: 3, time: 300, type: ORCHESTRATOR_ASK_RECORD,
			data: { callId: "ask-err", status: "error" },
		})
		expect(result.changed).toBe(true)
		expect(fold.getState().openCard!.asks[0]!.items[0]!.status).toBe("error")
	})

	// oldfox #6(b) + #2: a settle for an ask whose phase card has since been
	// sealed must fall back to the earlier card holding that callId.
	test("ask settle after the card closed finds the earlier card by callId", () => {
		const fold = new OrchestratorStateFold()
		const sel = { provider: "deepseek", model: "deepseek-reasoner" }
		fold.applyEvent({
			seq: 1, time: 100, type: ORCHESTRATOR_ROLE_RECORD,
			data: { role: "planner", prev: null, reason: "activate", plan: null, notes: null, reviewRound: 0, selection: sel },
		})
		fold.applyEvent({
			seq: 2, time: 200, type: ORCHESTRATOR_ASK_RECORD,
			data: { callId: "ask-old", status: "pending", questions: [{ id: "q1", question: "Q?" }] },
		})
		// A new role record with reason "user" seals the ask-bearing card and
		// opens a fresh one, so the open card no longer holds "ask-old".
		fold.applyEvent({
			seq: 3, time: 300, type: ORCHESTRATOR_ROLE_RECORD,
			data: { role: "planner", prev: "planner", reason: "user", plan: null, notes: null, reviewRound: 0, selection: sel },
		})
		expect(fold.getState().openCard!.asks.some((b) => b.callId === "ask-old")).toBe(false)
		const result = fold.applyEvent({
			seq: 4, time: 400, type: ORCHESTRATOR_ASK_RECORD,
			data: { callId: "ask-old", status: "answered", answers: { q1: "yes" } },
		})
		expect(result.changed).toBe(true)
		const prior = fold.getState().cards.find((c) => c.kind === "phase" && c.asks.some((b) => b.callId === "ask-old"))
		expect(prior?.asks[0]!.items[0]).toMatchObject({ answer: "yes", status: "answered" })
	})

	test("planner todos stay isolated from sessionTodos across todo/write, tool/call, step/start, and closedCard merge", () => {
		const fold = new OrchestratorStateFold()
		fold.applyEvent({
			seq: 1,
			time: 100,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "planner",
				prev: null,
				reason: "user",
				plan: null,
				notes: null,
				reviewRound: 0,
				selection: { provider: "anthropic", model: "opus" },
			},
		})
		fold.applyEvent({
			seq: 2,
			time: 110,
			type: "tool/call",
			surfaceOp: "append",
			data: {
				callId: "tw-1",
				name: "todo_write",
				arguments: JSON.stringify({
					todos: [
						{ content: "Inspect state.ts", status: "pending" },
						{ content: "Draft plan", status: "pending" },
					],
				}),
			},
		})
		expect(fold.getState().openCard?.todos.map((t) => t.text)).toEqual(["Inspect state.ts", "Draft plan"])
		expect(fold.getState().sessionTodos).toEqual([])

		fold.applyEvent({ seq: 3, time: 120, type: "step/start", data: {} })
		expect(fold.getState().openCard?.todos[0]?.status).toBe("in_progress")
		expect(fold.getState().sessionTodos).toEqual([])

		// Handoff with planner closedCard.todos must NOT overwrite the newly parsed executor plan todos
		fold.applyEvent({
			seq: 4,
			time: 200,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "executor",
				prev: "planner",
				reason: "handoff",
				plan: "# Plan\n\n## Steps\n1. Build\n2. Verify",
				notes: null,
				reviewRound: 0,
				selection: { provider: "zai", model: "glm-5.3" },
				closedCard: {
					openSeq: 1,
					role: "planner",
					startedAt: 100,
					latestTool: null,
					asks: [],
					todos: [
						{ no: 1, text: "Inspect state.ts", status: "completed" },
						{ no: 2, text: "Draft plan", status: "completed" },
					],
					replies: [],
				},
			},
		})
		expect(fold.getState().sessionTodos.map((t) => t.text)).toEqual(["Build", "Verify"])
		expect(fold.getState().openCard?.role).toBe("executor")
		expect(fold.getState().openCard?.todos.map((t) => t.text)).toEqual(["Build", "Verify"])

		// Review planner must NOT inherit executor sessionTodos, nor overwrite them with its own checklist
		fold.applyEvent({
			seq: 5,
			time: 300,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "planner",
				prev: "executor",
				reason: "review",
				plan: "# Plan\n\n## Steps\n1. Build\n2. Verify",
				notes: null,
				reviewRound: 0,
				selection: { provider: "anthropic", model: "opus" },
			},
		})
		expect(fold.getState().openCard?.todos).toEqual([])
		fold.applyEvent({
			seq: 6,
			time: 310,
			type: "todo/write",
			surfaceOp: "append",
			data: { todos: [{ content: "Check diff", status: "completed" }] },
		})
		expect(fold.getState().openCard?.todos.map((t) => t.text)).toEqual(["Check diff"])
		expect(fold.getState().sessionTodos.map((t) => t.text)).toEqual(["Build", "Verify"])
	})
})
