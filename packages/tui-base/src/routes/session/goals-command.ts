/**
 * 025 W2-5b — pure helpers for the `/goal` command (plan §4.2). UI-free and
 * table-testable: argument parsing + status-row formatting + explicit write
 * confirmation rows. All human text is resolved through `t()` so en/zh stay
 * keyed in parity; no seam/transport/state lives here.
 *
 * The command itself (commands.ts) owns every side effect: read (`goals.status`)
 * is zero-cost and the default; every mutation is an EXPLICIT subcommand that
 * must pass a yes/no confirmation before it calls its seam write face (no silent
 * change). On service absence / no active session the command degrades honestly.
 */
import { t } from "../../i18n"
import { truncateWidth } from "../../util/locale"
import type { SeamGoalView } from "../../seams/session"

export type GoalsOp =
	| { kind: "status" }
	| { kind: "create"; objective: string }
	| { kind: "edit"; objective: string }
	| { kind: "pause" | "resume" | "complete" | "clear" }

const KNOWN_OPS = new Set(["create", "edit", "pause", "resume", "complete", "clear"])

/**
 * The misspelled subcommand token, or undefined when the input is a bare read
 * or a recognized op. `parseGoalsArgs` keeps its historical status fallback;
 * this separate probe lets the command surface an explicit hint so a typo like
 * `/goal destory` no longer silently degrades to a status read.
 */
export function goalsUnknownOp(argText: string): string | undefined {
	const trimmed = argText.trim()
	if (trimmed === "") return undefined
	const space = trimmed.search(/\s/)
	const token = (space < 0 ? trimmed : trimmed.slice(0, space)).toLowerCase()
	return KNOWN_OPS.has(token) ? undefined : token
}

/** i18n hint for a misspelled `/goal` subcommand (en/zh keyed, parity-checked). */
export function goalsUnknownOpHint(token: string): string {
	return t("command.goals.unknownOp", { op: token.slice(0, 48) })
}

/**
 * Parse `/goal [op] [text]`. Unknown or missing op -> status; bare write op
 * with no objective (create/edit) -> an op whose empty objective the command
 * refuses and prompts for. Kept deliberately simple: one subcommand + free text.
 */
export function parseGoalsArgs(argText: string): GoalsOp {
	const trimmed = argText.trim()
	if (trimmed === "") return { kind: "status" }
	const space = trimmed.search(/\s/)
	const op = (space < 0 ? trimmed : trimmed.slice(0, space)).toLowerCase()
	const rest = space < 0 ? "" : trimmed.slice(space + 1).trim()
	if (op === "create") return { kind: "create", objective: rest }
	if (op === "edit") return { kind: "edit", objective: rest }
	if (op === "pause" || op === "resume" || op === "complete" || op === "clear") return { kind: op }
	return { kind: "status" }
}

export function isGoalsWriteOp(op: GoalsOp): boolean {
	return op.kind !== "status"
}

/** Bounded status rows for the answer/data area. Never echo a raw host object:
 *  objective is capped, phase/activation are closed enums mapped to i18n keys. */
export function formatGoalStatus(view: SeamGoalView): string[] {
	const phaseKey = `command.goals.phase.${view.phase}`
	const activationKey = `command.goals.activation.${view.activation}`
	const phase = installed(phaseKey) ? t(phaseKey) : view.phase
	const activation = installed(activationKey) ? t(activationKey) : view.activation
	return [
		t("command.goals.header"),
		t("command.goals.objective", { text: view.objective.slice(0, 240) }),
		t("command.goals.phase.line", { phase }),
		t("command.goals.activation.line", { activation }),
		t("command.goals.rounds", { started: view.roundsStarted, max: view.maxGoalRounds }),
		t("command.goals.ref", { id: view.id.slice(0, 48), revision: view.revision }),
		...(view.blockedReason
			? [t("command.goals.blocked", { code: view.blockedReason.code.slice(0, 48), message: view.blockedReason.message.slice(0, 240) })]
			: []),
	]
}

// The status helper never throws on a missing i18n key: fall back to the raw
// enum only when the key is genuinely absent (defensive, no silent fake value).
function installed(key: string): boolean {
	try { return typeof t(key) === "string" && t(key) !== key } catch { return false }
}

/** Yes/no confirmation rows for an explicit write subcommand. */
export function goalsConfirmOptions(): { title: string; value: string }[] {
	return [
		{ title: t("command.goals.confirm.yes"), value: "yes" },
		{ title: t("command.goals.confirm.no"), value: "no" },
	]
}

export function goalsConfirmTitle(op: GoalsOp): string {
	if (op.kind === "status") return ""
	return t(`command.goals.confirm.${op.kind}`)
}

/**
 * Text columns available for the objective under the medium (60-col) confirm
 * picker title: 60 - 2 border - 6 DialogLayout inset - 2 header inset = 50
 * columns; the widest label (`objective: `, 11 cols) leaves 39, so 38 keeps
 * both en and zh-CN on one line.
 */
export const GOAL_CONFIRM_OBJECTIVE_COLS = 38

/**
 * The objective line painted under the /goal confirm title (A-3): create/edit
 * carry the objective about to be saved; pause/resume/complete/clear carry the
 * current goal's objective. Long text is truncated by DISPLAY width
 * (truncateWidth — never `.length`/`.slice()`, so CJK/emoji stay aligned).
 * Returns undefined when there is no objective text to show.
 */
export function goalsConfirmObjectiveLine(
	op: GoalsOp,
	objective: string | undefined,
	maxCols: number = GOAL_CONFIRM_OBJECTIVE_COLS,
): string | undefined {
	if (op.kind === "status") return undefined
	const text = (objective ?? "").replace(/\s+/g, " ").trim()
	if (text === "") return undefined
	return t("command.goals.confirm.objective", { text: truncateWidth(text, maxCols) })
}
