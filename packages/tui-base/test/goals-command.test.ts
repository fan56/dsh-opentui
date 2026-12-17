/**
 * 025 W2-5b — /goal command tests: pure helpers + command flows against a
 * recording face. Status is the zero-side-effect default; writes require an
 * explicit yes/no confirm (no silent change); service absence / no active
 * session degrade to an honest notice (never a fake-empty goal). en-literal
 * assertions are hermetic via the bundled locale registry.
 */
import { describe, expect, test, beforeAll, afterAll } from "bun:test"
import { bundledLocalesDir, loadLocales, setLanguages } from "@dsh-opentui/i18n"
import { coreCommands, type SlashCommandContext } from "../src/routes/session/commands"
import {
	GOAL_CONFIRM_OBJECTIVE_COLS,
	formatGoalStatus,
	goalsConfirmObjectiveLine,
	goalsUnknownOp,
	goalsUnknownOpHint,
	isGoalsWriteOp,
	parseGoalsArgs,
} from "../src/routes/session/goals-command"
import { stringWidth } from "../src/util/string-width"
import type { SeamGoalRef, SeamGoalView, SessionSeam } from "../src/seams/session"

beforeAll(() => {
	const { languages } = loadLocales({ bundledDir: bundledLocalesDir() })
	setLanguages(languages)
})
afterAll(() => setLanguages(new Map()))

const VIEW: SeamGoalView = {
	id: "g-1", revision: 2, objective: "Reach 100% green", phase: "active", activation: "armed",
	roundsStarted: 3, maxGoalRounds: 8, createdAt: 1, updatedAt: 2,
}

describe("goals pure helpers", () => {
	test("parseGoalsArgs: bare/empty -> status; write ops + objective", () => {
		expect(parseGoalsArgs("")).toEqual({ kind: "status" })
		expect(parseGoalsArgs("  ")).toEqual({ kind: "status" })
		expect(parseGoalsArgs("nonsense")).toEqual({ kind: "status" })
		expect(parseGoalsArgs("create make it green")).toEqual({ kind: "create", objective: "make it green" })
		expect(parseGoalsArgs("pause")).toEqual({ kind: "pause" })
		expect(parseGoalsArgs("COMPLETE")).toEqual({ kind: "complete" })
		expect(isGoalsWriteOp({ kind: "status" })).toBe(false)
		expect(isGoalsWriteOp({ kind: "clear" })).toBe(true)
	})

	test("goalsUnknownOp: bare/read and known ops return undefined; typo returns the token", () => {
		expect(goalsUnknownOp("")).toBeUndefined()
		expect(goalsUnknownOp("  ")).toBeUndefined()
		expect(goalsUnknownOp("create make it green")).toBeUndefined()
		expect(goalsUnknownOp("PAUSE")).toBeUndefined() // case-insensitive
		expect(goalsUnknownOp("destory everything")).toBe("destory")
		expect(goalsUnknownOp("  Destory  everything  ")).toBe("destory")
	})

	test("goalsUnknownOpHint: i18n-keyed, echoes the capped token", () => {
		const hint = goalsUnknownOpHint("destory")
		expect(hint).toContain("destory")
		expect(hint.toLowerCase()).toContain("unknown")
		expect(goalsUnknownOpHint("x".repeat(200))).toContain("x".repeat(48))
	})

	test("formatGoalStatus: answer-bearing rows carry objective/phase/ref; no raw object", () => {
		const rows = formatGoalStatus(VIEW)
		const text = rows.join("\n")
		expect(text).toContain("Reach 100% green")
		expect(text).toContain("g-1")
		expect(text).toContain("r2")
		expect(text).toContain("3/8")
		expect(text).not.toContain("[object Object]")
	})
})

type Face = NonNullable<SessionSeam["goals"]>

function makeCtx(face: Face | undefined, pickAnswer?: string) {
	const lines: string[] = []
	const calls: string[] = []
	const goalsFace: Face = face ?? {
		status: async () => VIEW,
		available: () => true,
		create: async () => ({ id: "g-2", revision: 1 }),
		edit: async () => VIEW,
		complete: async () => VIEW,
		pause: async () => VIEW,
		resume: async () => VIEW,
		clear: async () => ({ id: "g-1", revision: 3 }),
	}
	const ctx = {
		seam: { goals: goalsFace } as unknown as SessionSeam,
		say: (text: string) => lines.push(text),
		clear() {}, reload() {}, quit() {},
		pickOne: async () => pickAnswer,
		promptText: async () => "prompted objective",
	} as unknown as SlashCommandContext
	return { ctx, lines, calls }
}

async function runGoals(ctx: SlashCommandContext, argText = "") {
	const command = coreCommands().find((c) => c.name === "/goal")!
	await command.run(ctx, argText)
}

describe("/goal command — status / degrade / explicit confirm", () => {
	test("command is registered", () => {
		expect(coreCommands().some((c) => c.name === "/goal")).toBe(true)
	})

	// Pure rename to align with the host/web command name; the registry has no
	// alias mechanism, so the legacy name must not linger (the /sessions ->
	// /resume precedent). Guards against a stray /goals row shadowing dispatch.
	test("legacy /goals is gone — only /goal is registered", () => {
		const names = coreCommands().map((c) => c.name)
		expect(names).toContain("/goal")
		expect(names).not.toContain("/goals")
	})

	test("bare /goal shows the answer-bearing status rows (read, no writes)", async () => {
		let writes = 0
		const face: Face = {
			status: async () => VIEW,
			available: () => true,
			create: async () => { writes++; return undefined },
			edit: async () => { writes++; return undefined },
			complete: async () => { writes++; return undefined },
			pause: async () => { writes++; return undefined },
			resume: async () => { writes++; return undefined },
			clear: async () => { writes++; return undefined },
		}
		const { ctx, lines } = makeCtx(face)
		await runGoals(ctx, "")
		expect(lines.join("\n")).toContain("Reach 100% green")
		expect(writes).toBe(0)
	})

	test("misspelled subcommand -> explicit hint, then the historical status fallback", async () => {
		const { ctx, lines } = makeCtx(undefined)
		await runGoals(ctx, "destory")
		const out = lines.join("\n")
		expect(out).toContain("unknown /goal subcommand")
		expect(out).toContain("destory")
		// status fallback preserved (parseGoalsArgs contract unchanged)
		expect(out).toContain("Reach 100% green")
	})

	test("no seam face -> honest unavailable notice", async () => {
		const { ctx, lines } = makeCtx(undefined)
		// makeCtx(undefined) falls back to a default face; force a seam without goals.
		const seam = { } as unknown as SessionSeam
		const bare = { ...ctx, seam } as SlashCommandContext
		await runGoals(bare, "")
		expect(lines.join("\n")).toContain("unavailable")
	})

	test("service absent (status rejects) -> honest degraded notice, no crash", async () => {
		const face: Face = {
			status: async () => { throw new Error("UNSUPPORTED goals.get unavailable") },
			available: () => false,
			create: async () => undefined, edit: async () => undefined,
			complete: async () => undefined, pause: async () => undefined,
			resume: async () => undefined, clear: async () => undefined,
		}
		const { ctx, lines } = makeCtx(face)
		await runGoals(ctx, "")
		expect(lines.join("\n")).toContain("unavailable")
	})

	test("no current goal -> honest 'no current goal' (never fake-empty rows)", async () => {
		const face: Face = {
			status: async () => undefined,
			available: () => true,
			create: async () => undefined, edit: async () => undefined,
			complete: async () => undefined, pause: async () => undefined,
			resume: async () => undefined, clear: async () => undefined,
		}
		const { ctx, lines } = makeCtx(face)
		await runGoals(ctx, "")
		expect(lines.join("\n")).toContain("no current goal")
	})

	test("write with 'no' confirm -> zero mutation (aborted)", async () => {
		let created = 0
		const face: Face = {
			status: async () => VIEW,
			available: () => true,
			create: async () => { created++; return undefined },
			edit: async () => undefined, complete: async () => undefined,
			pause: async () => undefined, resume: async () => undefined, clear: async () => undefined,
		}
		const { ctx, lines } = makeCtx(face, "no")
		await runGoals(ctx, "create ship it")
		expect(created).toBe(0)
		expect(lines.join("\n")).toContain("aborted")
	})

	test("write with 'yes' confirm -> mutation fires once", async () => {
		let captured = ""
		const face: Face = {
			status: async () => VIEW,
			available: () => true,
			create: async (objective) => { captured = objective; return { id: "g-2", revision: 1 } },
			edit: async () => undefined, complete: async () => undefined,
			pause: async () => undefined, resume: async () => undefined, clear: async () => undefined,
		}
		const { ctx, lines } = makeCtx(face, "yes")
		await runGoals(ctx, "create ship it now")
		expect(captured).toBe("ship it now")
		expect(lines.join("\n")).toContain("g-2")
	})
})


describe("/goal confirm carries the objective (A-3)", () => {
	test("pure: create/edit/current ops format the objective; status returns undefined", () => {
		expect(goalsConfirmObjectiveLine({ kind: "status" }, "x")).toBeUndefined()
		const line = goalsConfirmObjectiveLine({ kind: "create", objective: "make it green" }, "make it green")
		expect(line).toContain("make it green")
		expect(goalsConfirmObjectiveLine({ kind: "pause" }, undefined)).toBeUndefined()
		expect(goalsConfirmObjectiveLine({ kind: "clear" }, "   ")).toBeUndefined()
	})

	test("pure: long CJK/emoji objective truncates by display width, not UTF-16 length", () => {
		const long = "目标".repeat(60) + "🎯".repeat(20)
		const line = goalsConfirmObjectiveLine({ kind: "create", objective: long }, long)!
		expect(line.endsWith("…")).toBe(true)
		const body = line.slice(line.indexOf(" ") + 1)
		expect(stringWidth(body)).toBeLessThanOrEqual(GOAL_CONFIRM_OBJECTIVE_COLS)
		expect(stringWidth(line)).toBeLessThanOrEqual(50)
		expect(line).not.toContain("�")
	})

	test("pure: long English objective also fits the 50-col header line (label + 38 cols = 49)", () => {
		const long = "ship the release ".repeat(12)
		const line = goalsConfirmObjectiveLine({ kind: "create", objective: long }, long)!
		expect(stringWidth(line)).toBeLessThanOrEqual(50)
		expect(line.endsWith("…")).toBe(true)
	})

	test("command: create passes the new objective in the confirm header line", async () => {
		let pickedHeader: string | undefined
		const face: Face = {
			status: async () => VIEW,
			available: () => true,
			create: async () => ({ id: "g-9", revision: 1 }),
			edit: async () => VIEW, complete: async () => VIEW, pause: async () => VIEW,
			resume: async () => VIEW, clear: async () => ({ id: "g-1", revision: 3 }),
		}
		const { ctx } = makeCtx(face, "yes")
		const orig = ctx.pickOne
		ctx.pickOne = async (title, options, headerLine) => {
			pickedHeader = headerLine
			return orig(title, options, headerLine)
		}
		await runGoals(ctx, "create ship the release")
		expect(pickedHeader).toContain("ship the release")
	})

	test("command: edit passes the NEW objective; pause shows the CURRENT goal objective", async () => {
		const face: Face = {
			status: async () => VIEW,
			available: () => true,
			create: async () => undefined,
			edit: async () => VIEW, complete: async () => VIEW, pause: async () => VIEW,
			resume: async () => VIEW, clear: async () => ({ id: "g-1", revision: 3 }),
		}
		for (const [arg, expected] of [["edit new text", "new text"], ["pause", "Reach 100% green"], ["resume", "Reach 100% green"], ["complete", "Reach 100% green"], ["clear", "Reach 100% green"]] as const) {
			let pickedHeader: string | undefined
			const { ctx } = makeCtx(face, "no")
			ctx.pickOne = async (_title, _options, headerLine) => {
				pickedHeader = headerLine
				return "no"
			}
			await runGoals(ctx, arg)
			expect(pickedHeader, arg).toContain(expected)
		}
	})
})


describe("/goal confirm degradation and side-effect guard (A-3)", () => {
	test("status() failure during preview degrades to no objective line and still opens the confirm", async () => {
		const face: Face = {
			status: async () => { throw new Error("goals.get failed") },
			available: () => true,
			create: async () => undefined, edit: async () => undefined,
			complete: async () => undefined, pause: async () => undefined,
			resume: async () => undefined, clear: async () => undefined,
		}
		let header: string | undefined = "unset"
		let picked = 0
		const { ctx } = makeCtx(face, "no")
		ctx.pickOne = async (_title, _options, headerLine) => {
			picked += 1
			header = headerLine
			return "no"
		}
		await runGoals(ctx, "pause")
		expect(picked).toBe(1)
		expect(header).toBeUndefined()
	})

	test("status() undefined during preview still confirms with no objective line", async () => {
		const face: Face = {
			status: async () => undefined,
			available: () => true,
			create: async () => undefined, edit: async () => undefined,
			complete: async () => undefined, pause: async () => undefined,
			resume: async () => undefined, clear: async () => undefined,
		}
		let header: string | undefined = "unset"
		const { ctx } = makeCtx(face, "no")
		ctx.pickOne = async (_title, _options, headerLine) => {
			header = headerLine
			return "no"
		}
		await runGoals(ctx, "clear")
		expect(header).toBeUndefined()
	})

	test("pre-confirm read is skipped when no session is bound (avoids ensureSession side effect)", async () => {
		let statusCalls = 0
		const face: Face = {
			status: async () => { statusCalls += 1; return VIEW },
			available: () => true,
			create: async () => undefined, edit: async () => undefined,
			complete: async () => undefined, pause: async () => undefined,
			resume: async () => undefined, clear: async () => undefined,
		}
		const { ctx } = makeCtx(face, "no")
		;(ctx.seam as any).currentSessionId = () => undefined
		let header: string | undefined = "unset"
		ctx.pickOne = async (_title, _options, headerLine) => {
			header = headerLine
			return "no"
		}
		await runGoals(ctx, "pause")
		expect(statusCalls).toBe(0)
		expect(header).toBeUndefined()
	})

	test("pre-confirm read runs when a session is already bound", async () => {
		let statusCalls = 0
		const face: Face = {
			status: async () => { statusCalls += 1; return VIEW },
			available: () => true,
			create: async () => undefined, edit: async () => undefined,
			complete: async () => undefined, pause: async () => undefined,
			resume: async () => undefined, clear: async () => undefined,
		}
		const { ctx } = makeCtx(face, "no")
		;(ctx.seam as any).currentSessionId = () => "s-bound"
		let header: string | undefined
		ctx.pickOne = async (_title, _options, headerLine) => {
			header = headerLine
			return "no"
		}
		await runGoals(ctx, "pause")
		expect(statusCalls).toBe(1)
		expect(header).toContain("Reach 100% green")
	})
})
