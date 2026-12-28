/**
 * Single-line above-composer `OrchestratorDock` for `@aiwayds/dsh-orchestrator`.
 *
 * Behavior contract:
 * - Returns `null` (`0` rows) whenever `state.role === null` (idle / plain model).
 * - Renders exactly one height-1 row above the composer when active (`planner` / `executor`),
 *   showing role badge, live spinner/status, model selection, task/plan progress badge,
 *   review round (`R{n}`), tool call/failure counters, and inspector hotkey hint (`Alt+O`).
 * - Fits cleanly to terminal `innerWidth` using `stringWidth` + `takeWidth` with compact (`< 106`)
 *   and tight (`< 80`) progressive dropping so lines never wrap or overflow.
 */
import { For, Show, createSignal, type JSX } from "solid-js"
import { onAnimationTick } from "@opentui/solid"
import type { RGBA } from "@opentui/core"
import type { DockTaskBadge, OrchestratorRole, OrchestratorState } from "./orchestrator-state"
import { dockTaskBadgeOf, selectionModelLabel } from "./orchestrator-state"
import { SPINNER_FRAMES } from "../../component/spinner-frames"
import { useTerminalSize } from "./terminal-size"
import { useThemeOptional } from "../../context/theme"
import { t } from "../../i18n"
import { motionAnimationRunning, motionDecorationsEnabled, motionFrameRate } from "../../skin/motion"
import { stringWidth } from "../../util/string-width"
import { takeWidth } from "../../util/locale"

export type DockSegmentTone = "role" | "status" | "badge" | "model" | "muted" | "error"

export interface OrchestratorDockSegment {
	text: string
	tone: DockSegmentTone
}

export interface OrchestratorDockLayout {
	role: OrchestratorRole
	running: boolean
	badgeState: DockTaskBadge["state"]
	segments: OrchestratorDockSegment[]
	hint?: string
	widthUsed: number
}

function fitText(text: string, maxCols: number): string {
	if (maxCols <= 0 || text === "") return ""
	if (stringWidth(text) <= maxCols) return text
	if (maxCols === 1) return "…"
	return `${takeWidth(text, maxCols - 1)}…`
}

function formatBadgeText(badge: DockTaskBadge, compact: boolean): string {
	if (badge.kind === "timeline") {
		const pct = Math.round(badge.progress * 100)
		if (compact) return `${pct}% ${badge.done}/${badge.total}`
		const extras: string[] = []
		if (badge.paused > 0) extras.push(`${badge.paused} paused`)
		if (badge.blocked > 0) extras.push(`${badge.blocked} blocked`)
		return `Timeline ${pct}% (${badge.done}/${badge.total})${extras.length > 0 ? ` · ${extras.join(" · ")}` : ""}`
	}
	if (badge.kind === "tasks") {
		return compact
			? `${badge.done}/${badge.total}`
			: t("orchestrator.dock.badge.tasks", { done: badge.done, total: badge.total })
	}
	return t(`orchestrator.dock.badge.${badge.phase}`)
}

/** Pure, width-bounded layout builder for the single-line orchestrator dock. */
export function buildOrchestratorDockLayout(
	state: OrchestratorState,
	options: {
		innerWidth: number
		isRunning: boolean
		spinFrame?: string
	},
): OrchestratorDockLayout | null {
	if (state.role === null) return null
	const budget = Math.max(16, Math.floor(options.innerWidth))
	const compact = budget < 106
	const tight = budget < 80

	const running = options.isRunning || state.running
	const badge = dockTaskBadgeOf(state, running)
	const roleGlyph = running ? (options.spinFrame ?? "◉") : state.role === "planner" ? "◆" : "▸"
	const roleText = t(state.role === "planner" ? "orchestrator.role.planner" : "orchestrator.role.executor")

	const candidates: OrchestratorDockSegment[] = [
		{ text: `${roleGlyph} ${roleText}`, tone: "role" },
		{ text: formatBadgeText(badge, compact), tone: "badge" },
	]

	if (state.reviewRound > 0) {
		candidates.push({ text: `R${state.reviewRound}`, tone: "status" })
	}

	const modelText = selectionModelLabel(state.selection ?? state.latestModelSelection)
	if (modelText !== "" && !tight) {
		candidates.push({ text: modelText, tone: "model" })
	}

	if (!compact) {
		const toolsCount = state.phaseActivity.toolCalls
		const failCount = state.phaseActivity.toolFailures
		if (failCount > 0) {
			candidates.push({
				text: t("orchestrator.dock.toolsWithFail", { count: toolsCount, fail: failCount }),
				tone: "error",
			})
		} else if (toolsCount > 0) {
			candidates.push({
				text: t("orchestrator.dock.tools", { count: toolsCount }),
				tone: "muted",
			})
		}
	}

	const hint = compact ? undefined : t("orchestrator.dock.hint")
	const hintWidth = hint !== undefined ? stringWidth(hint) + 3 : 0
	const contentBudget = Math.max(12, budget - hintWidth)

	const sep = " · "
	const sepWidth = stringWidth(sep)
	const accepted: OrchestratorDockSegment[] = []
	let used = 0

	for (let i = 0; i < candidates.length; i++) {
		const seg = candidates[i]!
		const needSep = accepted.length > 0 ? sepWidth : 0
		const segWidth = stringWidth(seg.text)
		if (used + needSep + segWidth <= contentBudget) {
			if (needSep > 0) accepted.push({ text: sep, tone: "muted" })
			accepted.push(seg)
			used += needSep + segWidth
			continue
		}
		// Always fit at least the first segment (clipped) and optionally a clipped follow-up
		if (accepted.length === 0) {
			const fitted = fitText(seg.text, contentBudget)
			accepted.push({ text: fitted, tone: seg.tone })
			used += stringWidth(fitted)
		} else if (i === 1 && contentBudget - used - needSep >= 5) {
			const fitted = fitText(seg.text, contentBudget - used - needSep)
			if (fitted !== "") {
				accepted.push({ text: sep, tone: "muted" })
				accepted.push({ text: fitted, tone: seg.tone })
				used += needSep + stringWidth(fitted)
			}
		}
		break
	}

	const showHint = hint !== undefined && used + hintWidth <= budget
	return {
		role: state.role,
		running,
		badgeState: badge.state,
		segments: accepted,
		...(showHint ? { hint } : {}),
		widthUsed: used + (showHint ? hintWidth : 0),
	}
}

export function formatOrchestratorDockPlain(layout: OrchestratorDockLayout | null): string {
	if (layout === null) return ""
	const main = layout.segments.map((s) => s.text).join("")
	return layout.hint !== undefined ? `${main}   ${layout.hint}` : main
}

export function OrchestratorDock(props: {
	state: () => OrchestratorState
	isRunning: () => boolean
	onInspect?: () => void
}): JSX.Element {
	const dimensions = useTerminalSize()
	const theme = useThemeOptional()
	const [tick, setTick] = createSignal(0)

	const activeRunning = () => {
		const s = props.state()
		return s.role !== null && (props.isRunning() || s.running)
	}

	onAnimationTick(
		() => (activeRunning() && motionDecorationsEnabled() && motionAnimationRunning() ? motionFrameRate() : undefined),
		() => setTick((n) => n + 1),
	)

	const spinFrame = () => {
		if (!motionDecorationsEnabled()) return "◉"
		return SPINNER_FRAMES[tick() % SPINNER_FRAMES.length]!
	}

	const layout = () =>
		buildOrchestratorDockLayout(props.state(), {
			innerWidth: Math.max(20, dimensions().width - 4),
			isRunning: props.isRunning(),
			spinFrame: spinFrame(),
		})

	const roleColor = (role: OrchestratorRole): string | RGBA =>
		role === "planner"
			? (theme?.hue.accent[400] ?? theme?.text.action.primary.base ?? "#7aa2f7")
			: (theme?.text.feedback.success.base ?? "#9ece6a")

	const toneColor = (tone: DockSegmentTone, current: OrchestratorDockLayout): string | RGBA => {
		switch (tone) {
			case "role":
				return roleColor(current.role)
			case "badge":
				return current.badgeState === "done"
					? (theme?.text.feedback.success.base ?? "#9ece6a")
					: current.badgeState === "live"
						? (theme?.text.feedback.warning.base ?? "#e0af68")
						: (theme?.text.feedback.info.base ?? "#7aa2f7")
			case "error":
				return theme?.text.feedback.error.base ?? "#f7768e"
			case "status":
			case "model":
				return theme?.text.base ?? "#e6e6e6"
			case "muted":
			default:
				return theme?.text.muted ?? "#9aa5ce"
		}
	}

	return (
		<Show when={layout()}>
			{(current) => (
				<box
					id="orchestrator-dock"
					flexShrink={0}
					height={1}
					width="100%"
					paddingLeft={2}
					paddingRight={2}
					flexDirection="row"
					justifyContent="space-between"
					onMouseUp={() => props.onInspect?.()}
				>
					<text wrapMode="none">
						<For each={current().segments}>
							{(seg) => <span style={{ fg: toneColor(seg.tone, current()) }}>{seg.text}</span>}
						</For>
					</text>
					<Show when={current().hint}>
						{(hint) => (
							<text fg={theme?.text.muted ?? "#9aa5ce"} wrapMode="none">
								{hint()}
							</text>
						)}
					</Show>
				</box>
			)}
		</Show>
	)
}
