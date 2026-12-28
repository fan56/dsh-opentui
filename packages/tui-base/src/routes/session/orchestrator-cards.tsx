/**
 * Inline transcript phase cards (`Planner` / `Executor`) and final completion
 * card (`Final reply`) for `@aiwayds/dsh-orchestrator`.
 *
 * Designed specifically for OpenTUI + Yoga Flexbox:
 * - Layered theme-adaptive background surfaces (`cardBg`, `headerBg`, `insetBg`)
 *   framed by a 4-sided rounded accent border (`border={true}` `borderStyle="rounded"`)
 * - Flexbox left/right header & footer bands with contrast-checked role pills
 * - Visual Unicode Todo progress bar (`▓`/`░`) on Executor cards
 * - Recessed callout frames for `ask_user_question` batches and sealed replies
 * - Clickable header fold/expand and `Details` footer action
 */
import { For, Show, createSignal, type JSX } from "solid-js"
import { onAnimationTick, useRenderer } from "@opentui/solid"
import { parseColor, type BoxRenderable, type RGBA, type SyntaxStyle } from "@opentui/core"
import type { FinalCardEntry, OrchestratorReason, PhaseCardEntry, PhaseTimelineSnapshot, TimelineTaskStatus } from "./orchestrator-state"
import { selectionModelLabel, sortedToolPairs, stripMarkdownLine } from "./orchestrator-state"
import { SPINNER_FRAMES } from "../../component/spinner-frames"
import { useThemeOptional } from "../../context/theme"
import { t } from "../../i18n"
import { motionAnimationRunning, motionDecorationsEnabled, motionFrameRate } from "../../skin/motion"
import type { ComponentTheme } from "../../theme/component"
import { contrastRatio } from "../../theme/contrast"

export interface CardPalette {
	cardBg: string
	headerBg: string
	insetBg: string
	divider: string
	pillBg: string
	pillFg: string
	chipBg: (toneColor: string | RGBA) => string
}

function mixHex(a: string | RGBA, b: string | RGBA, weight: number): string {
	const ca = parseColor(a)
	const cb = parseColor(b)
	const k = Math.max(0, Math.min(1, weight))
	const channel = (x: number, y: number) => Math.max(0, Math.min(255, Math.round((x + (y - x) * k) * 255)))
	return `#${[channel(ca.r, cb.r), channel(ca.g, cb.g), channel(ca.b, cb.b)]
		.map((v) => v.toString(16).padStart(2, "0"))
		.join("")}`
}

export function resolveCardPalette(accent: string | RGBA, theme?: ComponentTheme): CardPalette {
	const baseBg = theme?.background.base ?? "#1a1b26"
	const raisedBg = theme?.background.raised.base ?? "#24283b"
	const pillBg = mixHex(accent, accent, 0)
	const pillRgba = parseColor(pillBg)
	const darkFg = "#11131a"
	const lightFg = "#ffffff"
	const pillFg =
		contrastRatio(parseColor(darkFg), pillRgba) >= contrastRatio(parseColor(lightFg), pillRgba)
			? darkFg
			: lightFg

	return {
		cardBg: mixHex(raisedBg, accent, 0.05),
		headerBg: mixHex(raisedBg, accent, 0.16),
		insetBg: mixHex(baseBg, accent, 0.06),
		divider: mixHex(raisedBg, accent, 0.24),
		pillBg,
		pillFg,
		chipBg: (toneColor: string | RGBA) => mixHex(raisedBg, toneColor, 0.22),
	}
}

export function formatTodoProgressBar(
	done: number,
	total: number,
	width = 10,
): { filled: string; empty: string; label: string } {
	const safeTotal = Math.max(0, total)
	const safeDone = Math.max(0, Math.min(safeTotal, done))
	const pct = safeTotal > 0 ? Math.round((safeDone / safeTotal) * 100) : 0
	const filledCount = safeTotal > 0 ? Math.round((safeDone / safeTotal) * width) : 0
	return {
		filled: "▓".repeat(filledCount),
		empty: "░".repeat(Math.max(0, width - filledCount)),
		label: `${safeDone}/${safeTotal} · ${pct}%`,
	}
}

export function formatTopToolsSummary(byTool: Record<string, number>, max = 3): string {
	const pairs = sortedToolPairs({ toolCalls: 0, toolFailures: 0, reasoningBlocks: 0, byTool })
	if (pairs.length === 0) return ""
	return pairs
		.slice(0, max)
		.map(([name, count]) => `${name}×${count}`)
		.join(" · ")
}

function tryUseRenderer() {
	try {
		return useRenderer()
	} catch {
		return undefined
	}
}

export function formatOrchestratorDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "0s"
	if (ms < 1000) return `${Math.round(ms)}ms`
	const tenths = Math.round(ms / 100)
	if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`
	const totalSec = Math.round(ms / 1000)
	const mins = Math.floor(totalSec / 60)
	const remSec = totalSec % 60
	return `${mins}m${String(remSec).padStart(2, "0")}s`
}

export function formatOrchestratorClock(at: number | null | undefined): string {
	if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return ""
	const d = new Date(at)
	const pad = (n: number) => String(n).padStart(2, "0")
	return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export function reasonLocaleKey(reason: OrchestratorReason): string {
	switch (reason) {
		case "activate":
			return "orchestrator.reason.activate"
		case "user":
		case "new-turn":
			return "orchestrator.reason.newTurn"
		case "handoff":
			return "orchestrator.reason.handoff"
		case "review":
			return "orchestrator.reason.review"
		case "progress":
			return "orchestrator.reason.progress"
		case "tool-failures":
			return "orchestrator.reason.toolFailures"
		case "model-changed":
			return "orchestrator.reason.modelChanged"
		case "done":
			return "orchestrator.reason.done"
		case "aborted":
			return "orchestrator.reason.aborted"
		case "error":
			return "orchestrator.reason.error"
		case "off":
		default:
			return "orchestrator.reason.off"
	}
}

export interface PhaseCardDisplayModel {
	roleLabel: string
	roleSymbol: string
	modelLabel: string
	statusLabel: string
	elapsedLabel: string
	clockLabel: string
	metricsLabel: string
	toolLine?: string
	toolStatus: "running" | "done" | "error"
	askLines: Array<{ icon: string; question: string; answer: string }>
	askBatches: Array<{ header: string; items: Array<{ icon: string; question: string; answer: string }> }>
	todoTitle: string
	todoLine?: string
	todoDone: number
	todoTotal: number
	todoItems: Array<{ mark: string; no: number; text: string; status: "pending" | "in_progress" | "completed" }>
	timeline?: PhaseTimelineSnapshot
	previewReplies: string[]
	expandedReply?: string
	replyPreview?: string
	extraReplies: number
	streamingPreview?: string
	handoffNotes?: string
	handoffPlan?: string
	handoffPlanTitle?: string
}

export function buildPhaseCardDisplay(entry: PhaseCardEntry, nowMs = Date.now()): PhaseCardDisplayModel {
	const roleLabel =
		entry.role === "planner" ? t("orchestrator.role.planner") : t("orchestrator.role.executor")
	const roleSymbol = entry.role === "planner" ? "●" : "▸"
	const modelLabel = selectionModelLabel(entry.model)
	const running = entry.closedSeq === null
	const statusLabel = running
		? entry.role === "executor"
			? t("orchestrator.card.statusExecuting")
			: entry.openReason === "review" || entry.openReason === "progress" || entry.openReason === "tool-failures"
				? t("orchestrator.card.statusReviewing")
				: t("orchestrator.card.statusPlanning")
		: t(reasonLocaleKey(entry.closeReason ?? "done"))
	const endAt = entry.closedAt !== null && entry.closedAt > 0 ? entry.closedAt : nowMs
	const elapsedMs = entry.startedAt > 0 ? Math.max(0, endAt - entry.startedAt) : 0
	const elapsedLabel = formatOrchestratorDuration(elapsedMs)
	const clockLabel = formatOrchestratorClock(
		!running && entry.closedAt !== null && entry.closedAt > 0 ? entry.closedAt : entry.startedAt,
	)
	const metricsLabel = t("orchestrator.card.metrics", {
		tools: entry.activity.toolCalls,
		fails: entry.activity.toolFailures,
		reasoning: entry.activity.reasoningBlocks,
		steps: entry.phaseSteps,
	})

	let toolLine: string | undefined
	let toolStatus: "running" | "done" | "error" = "done"
	if (entry.latestTool !== null) {
		toolStatus = entry.latestTool.status
		const stateLabel =
			toolStatus === "error"
				? t("orchestrator.card.toolFailed")
				: toolStatus === "running"
					? t("orchestrator.card.toolRunning")
					: t("orchestrator.card.toolDone")
		toolLine =
			entry.latestTool.content !== ""
				? `› ${entry.latestTool.name} ${entry.latestTool.content} [${stateLabel}]`
				: `› ${entry.latestTool.name} [${stateLabel}]`
	}

	const askLines: PhaseCardDisplayModel["askLines"] = []
	const askBatches: PhaseCardDisplayModel["askBatches"] = []
	for (const batch of entry.asks) {
		const batchItems: Array<{ icon: string; question: string; answer: string }> = []
		let answeredCount = 0
		let allResolved = true
		for (const item of batch.items) {
			if (item.status === "answered") answeredCount += 1
			if (item.status === "pending") allResolved = false
			const icon =
				item.status === "answered"
					? "✓"
					: item.status === "cancelled" || item.status === "error"
						? "✗"
						: "?"
			const answer =
				item.answer !== null && item.answer !== ""
					? item.answer
					: item.status === "pending"
						? t("orchestrator.card.askPending")
						: t("orchestrator.card.askCancelled")
			const mapped = { icon, question: item.question, answer }
			askLines.push(mapped)
			batchItems.push(mapped)
		}
		const header = allResolved
			? `? ${t("orchestrator.card.askDone", { count: answeredCount })}`
			: `? ${t("orchestrator.card.askWaiting")}`
		askBatches.push({ header, items: batchItems })
	}

	let todoLine: string | undefined
	let todoDone = 0
	const todoTotal = entry.todos.length
	const todoItems: PhaseCardDisplayModel["todoItems"] = []
	const isReviewPhase =
		entry.role === "planner"
		&& (entry.openReason === "review" || entry.openReason === "progress" || entry.openReason === "tool-failures")
	const todoTitle =
		entry.role === "executor"
			? t("orchestrator.card.todoTitle")
			: isReviewPhase
				? t("orchestrator.card.reviewTodoTitle")
				: t("orchestrator.card.plannerTodoTitle")
	if (entry.todos.length > 0) {
		todoDone = entry.todos.filter((item) => item.status === "completed").length
		const active = entry.todos.find((item) => item.status === "in_progress") ?? entry.todos.find((item) => item.status === "pending")
		todoLine =
			active !== undefined
				? t("orchestrator.card.todoActive", { done: todoDone, total: todoTotal, task: active.text })
				: t("orchestrator.card.todoDone", { done: todoDone, total: todoTotal })
		for (const item of entry.todos) {
			const mark = item.status === "completed" ? "✓" : item.status === "in_progress" ? "◐" : "○"
			todoItems.push({ mark, no: item.no, text: item.text, status: item.status })
		}
	}

	let handoffNotes: string | undefined
	let handoffPlan: string | undefined
	let handoffPlanTitle: string | undefined
	if (!running && entry.role === "planner" && entry.closeReason === "handoff") {
		const notes = typeof entry.notes === "string" ? entry.notes.trim() : ""
		const plan = typeof entry.plan === "string" ? entry.plan.trim() : ""
		if (notes !== "") handoffNotes = notes
		if (plan !== "") {
			handoffPlan = plan
			const heading = plan.split("\n").find((line) => /^#\s+\S/.test(line)) ?? plan.split("\n")[0] ?? ""
			handoffPlanTitle = heading.trim()
		}
	}

	const dropLast = !running && entry.closeReason === "done" && entry.role === "planner"
	const visibleReplies = dropLast ? entry.replies.slice(0, -1) : entry.replies
	const expandLast = !running && !dropLast && visibleReplies.length > 0
	const previewSource = expandLast ? visibleReplies.slice(0, -1) : visibleReplies
	const previewReplies: string[] = []
	for (const reply of previewSource) {
		const line = stripMarkdownLine(reply.text) || reply.text.trim()
		if (line !== "") previewReplies.push(line.length > 180 ? `${line.slice(0, 179)}…` : line)
	}
	const expandedReply = expandLast ? visibleReplies[visibleReplies.length - 1]!.text.trim() : undefined

	let replyPreview: string | undefined
	let extraReplies = 0
	if (entry.replies.length > 0) {
		const latest = entry.replies[entry.replies.length - 1]!
		const line = stripMarkdownLine(latest.text)
		if (line !== "") replyPreview = line.length > 180 ? `${line.slice(0, 179)}…` : line
		extraReplies = Math.max(0, entry.replies.length - 1)
	}

	const streamingPreview =
		running && replyPreview === undefined && entry.streamPreview !== ""
			? entry.streamPreview
			: undefined

	return {
		roleLabel,
		roleSymbol,
		modelLabel,
		statusLabel,
		elapsedLabel,
		clockLabel,
		metricsLabel,
		...(toolLine !== undefined ? { toolLine } : {}),
		toolStatus,
		askLines,
		askBatches,
		todoTitle,
		...(todoLine !== undefined ? { todoLine } : {}),
		todoDone,
		todoTotal,
		todoItems,
		...(entry.timeline !== undefined && entry.timeline.tasks.length > 0 ? { timeline: entry.timeline } : {}),
		previewReplies,
		...(expandedReply !== undefined && expandedReply !== "" ? { expandedReply } : {}),
		...(replyPreview !== undefined ? { replyPreview } : {}),
		extraReplies,
		...(streamingPreview !== undefined ? { streamingPreview } : {}),
		...(handoffNotes !== undefined ? { handoffNotes } : {}),
		...(handoffPlan !== undefined ? { handoffPlan } : {}),
		...(handoffPlanTitle !== undefined && handoffPlanTitle !== "" ? { handoffPlanTitle } : {}),
	}
}

export function OrchestratorPhaseCard(props: {
	entry: PhaseCardEntry
	syntaxStyle?: SyntaxStyle
	renderNode?: (token: unknown, context: { defaultRender: () => unknown }) => BoxRenderable | undefined | null
	onInspect?: () => void
	initialCollapsed?: boolean
}): JSX.Element {
	const theme = useThemeOptional()
	const renderer = tryUseRenderer()
	const [tick, setTick] = createSignal(0)
	const [collapsed, setCollapsed] = createSignal(props.initialCollapsed ?? false)
	const [showHandoffPlan, setShowHandoffPlan] = createSignal<boolean | null>(null)
	const planExpanded = () => showHandoffPlan() ?? (model().handoffNotes === undefined)
	const running = () => props.entry.closedSeq === null
	onAnimationTick(
		() => (running() && motionDecorationsEnabled() && motionAnimationRunning() ? motionFrameRate() : undefined),
		() => setTick((n) => n + 1),
	)

	const accentColor = () => {
		if (props.entry.closeReason === "error") return theme?.text.feedback.error.base ?? "#f7768e"
		if (props.entry.closeReason === "aborted") return theme?.text.feedback.warning.base ?? "#e0af68"
		if (props.entry.role === "planner") return theme?.hue.accent[400] ?? theme?.text.action.primary.base ?? "#7aa2f7"
		return theme?.text.feedback.success.base ?? "#9ece6a"
	}
	const palette = () => resolveCardPalette(accentColor(), theme)
	const muted = () => theme?.text.muted ?? "#9aa5ce"
	const base = () => theme?.text.base ?? "#e6e6e6"
	const success = () => theme?.text.feedback.success.base ?? "#9ece6a"
	const warning = () => theme?.text.feedback.warning.base ?? "#e0af68"
	const error = () => theme?.text.feedback.error.base ?? "#f7768e"

	const model = () => {
		tick()
		return buildPhaseCardDisplay(props.entry, Date.now())
	}

	const spinnerGlyph = () => {
		if (!running()) return model().roleSymbol
		if (!motionDecorationsEnabled()) return "◉"
		return SPINNER_FRAMES[tick() % SPINNER_FRAMES.length]!
	}

	const headerMeta = () => {
		const m = model()
		const parts: string[] = []
		if (m.modelLabel !== "") parts.push(m.modelLabel)
		if (props.entry.reviewRound > 0 || props.entry.role === "executor") parts.push(`R${props.entry.reviewRound}`)
		if (m.clockLabel !== "") parts.push(m.clockLabel)
		else parts.push(m.elapsedLabel)
		return parts.join(" · ")
	}

	const toolToneColor = () => {
		const s = model().toolStatus
		if (s === "error") return error()
		if (s === "running") return warning()
		return success()
	}

	const toolStateLabel = () => {
		const s = model().toolStatus
		if (s === "error") return t("orchestrator.card.toolFailed")
		if (s === "running") return t("orchestrator.card.toolRunning")
		return t("orchestrator.card.toolDone")
	}

	const showMetrics = () =>
		!running()
		|| props.entry.activity.toolCalls > 0
		|| props.entry.activity.toolFailures > 0
		|| props.entry.activity.reasoningBlocks > 0
		|| props.entry.phaseSteps > 0

	const hasBody = () => {
		const m = model()
		return (
			m.timeline !== undefined
			|| m.todoItems.length > 0
			|| m.todoLine !== undefined
			|| props.entry.latestTool !== null
			|| m.askBatches.length > 0
			|| m.previewReplies.length > 0
			|| m.expandedReply !== undefined
			|| m.streamingPreview !== undefined
			|| m.handoffNotes !== undefined
			|| m.handoffPlan !== undefined
		)
	}

	const toggleCollapsed = () => {
		if (renderer?.getSelection()?.getSelectedText()) return
		setCollapsed((v) => !v)
	}

	const handleInspect = (event?: { stopPropagation?: () => void }) => {
		if (renderer?.getSelection()?.getSelectedText()) return
		event?.stopPropagation?.()
		props.onInspect?.()
	}

	const topTools = () => formatTopToolsSummary(props.entry.activity.byTool)

	return (
		<box
			id={props.entry.key}
			width="100%"
			flexShrink={0}
			border={true}
			borderStyle="rounded"
			borderColor={accentColor()}
			backgroundColor={palette().cardBg}
			flexDirection="column"
		>
			<box
				width="100%"
				backgroundColor={palette().headerBg}
				paddingLeft={1}
				paddingRight={1}
				flexDirection="row"
				justifyContent="space-between"
				alignItems="center"
				onMouseUp={toggleCollapsed}
			>
				<box flexDirection="row" gap={1} flexShrink={1}>
					<text wrapMode="none">
						<span style={{ fg: palette().pillFg, bg: palette().pillBg }}>
							<b>{` ${spinnerGlyph()} ${model().roleLabel} `}</b>
						</span>
					</text>
					<text fg={accentColor()} wrapMode="none">
						{model().statusLabel}
					</text>
					<Show when={collapsed()}>
						<text fg={muted()} wrapMode="none">
							{t("orchestrator.card.collapsedSummary", {
								tools: props.entry.activity.toolCalls,
								steps: props.entry.phaseSteps,
							})}
						</text>
					</Show>
				</box>
				<text fg={muted()} wrapMode="none">
					{`${headerMeta()} ${collapsed() ? "▸" : "▾"}`}
				</text>
			</box>

			<Show when={!collapsed() && hasBody()}>
				<box paddingLeft={1} paddingRight={1} paddingTop={1} flexDirection="column" gap={1}>
					<Show when={model().timeline}>
						{(tl) => {
							const barWidth = 18
							const counts = tl().counts
							const leafTotal = Math.max(1, counts.total)
							const segDone = Math.round((counts.done / leafTotal) * barWidth)
							const segActive = counts.active > 0 ? Math.max(1, Math.round((counts.active / leafTotal) * barWidth)) : 0
							const segPaused = (counts.paused + counts.blocked) > 0 ? Math.max(1, Math.round(((counts.paused + counts.blocked) / leafTotal) * barWidth)) : 0
							const segPending = Math.max(0, barWidth - segDone - segActive - segPaused)
							const pct = Math.round(tl().progress * 100)
							const glyph = (st: TimelineTaskStatus) => st === "done" ? "✓" : st === "active" ? "●" : st === "paused" ? "⏸" : st === "blocked" ? "⊘" : st === "retired" ? "−" : "○"
							const stColor = (st: TimelineTaskStatus) => st === "done" ? success() : st === "active" ? accentColor() : (st === "paused" || st === "blocked") ? warning() : muted()
							const byParent = new Map<string | null, PhaseTimelineSnapshot["tasks"]>()
							for (const item of tl().tasks) {
								const list = byParent.get(item.parent)
								if (list === undefined) byParent.set(item.parent, [item])
								else list.push(item)
							}
							const ordered: Array<{ item: PhaseTimelineSnapshot["tasks"][number]; prefix: string }> = []
							const visit = (parent: string | null, prefix: string) => {
								const kids = byParent.get(parent) ?? []
								kids.forEach((item, idx) => {
									const isLast = idx === kids.length - 1
									ordered.push({ item, prefix: `${prefix}${isLast ? "└─ " : "├─ "}` })
									if (item.kind === "group") visit(item.id, `${prefix}${isLast ? "   " : "│  "}`)
								})
							}
							visit(null, "")
							return (
								<box
									backgroundColor={palette().insetBg}
									paddingLeft={1}
									paddingRight={1}
									flexDirection="column"
								>
									<box flexDirection="row" justifyContent="space-between" alignItems="center" gap={1}>
										<text fg={props.entry.role === "planner" ? accentColor() : success()} wrapMode="none">
											<b>{`🌳 ${tl().title}`}</b>
										</text>
										<text wrapMode="none">
											<span style={{ fg: success() }}>{"█".repeat(segDone)}</span>
											<span style={{ fg: accentColor() }}>{"▓".repeat(segActive)}</span>
											<span style={{ fg: warning() }}>{"▒".repeat(segPaused)}</span>
											<span style={{ fg: palette().divider }}>{"░".repeat(segPending)}</span>
											<span style={{ fg: muted() }}>
												{` ${pct}% (${counts.done}/${counts.total})${counts.paused > 0 ? ` · ${counts.paused} paused` : ""}${counts.blocked > 0 ? ` · ${counts.blocked} blocked` : ""}`}
											</span>
										</text>
									</box>
									<For each={ordered}>
										{({ item, prefix }) => (
											<>
												<text wrapMode="word">
													<span style={{ fg: muted() }}>{prefix}</span>
													<span style={{ fg: stColor(item.status) }}>{`${glyph(item.status)} `}</span>
													<Show when={item.kind === "leaf"}>
														<span style={{ fg: muted() }}>{`[${item.id}] `}</span>
													</Show>
													<Show
														when={item.status === "active" || item.kind === "group"}
														fallback={<span style={{ fg: item.status === "done" ? muted() : base() }}>{item.title}</span>}
													>
														<span style={{ fg: base() }}>
															<b>{item.title}</b>
														</span>
													</Show>
													<Show when={item.priority}>
														{(p) => (
															<span style={{ fg: p() === "P0" ? error() : warning() }}>{` [${p()}]`}</span>
														)}
													</Show>
													<span style={{ fg: muted() }}>{` ${Math.round(item.progress * 100)}%`}</span>
												</text>
												<Show when={item.kind === "leaf" && (item.status === "active" || item.status === "paused" || item.status === "blocked") && item.note}>
													{(note) => (
														<text fg={muted()} wrapMode="word">
															{`${prefix.replace(/├─ $|└─ $/, "   ")}   └ ${note()}`}
														</text>
													)}
												</Show>
											</>
										)}
									</For>
								</box>
							)
						}}
					</Show>

					<Show when={!model().timeline && model().todoItems.length > 0}>
						<box
							backgroundColor={palette().insetBg}
							paddingLeft={1}
							paddingRight={1}
							flexDirection="column"
						>
							<box flexDirection="row" justifyContent="space-between" alignItems="center">
								<text fg={props.entry.role === "planner" ? accentColor() : muted()} wrapMode="none">
									<b>{model().todoTitle}</b>
								</text>
								<text wrapMode="none">
									<span style={{ fg: success() }}>
										{formatTodoProgressBar(model().todoDone, model().todoTotal).filled}
									</span>
									<span style={{ fg: palette().divider }}>
										{formatTodoProgressBar(model().todoDone, model().todoTotal).empty}
									</span>
									<span style={{ fg: muted() }}>
										{` ${formatTodoProgressBar(model().todoDone, model().todoTotal).label}`}
									</span>
								</text>
							</box>
							<For each={model().todoItems}>
								{(item) => (
									<text wrapMode="word">
										<span
											style={{
												fg:
													item.status === "completed"
														? success()
														: item.status === "in_progress"
															? warning()
															: muted(),
											}}
										>
											{`  ${item.mark} ${item.no}. `}
										</span>
										<Show
											when={item.status === "in_progress"}
											fallback={<span style={{ fg: muted() }}>{item.text}</span>}
										>
											<span style={{ fg: base() }}>
												<b>{item.text}</b>
											</span>
										</Show>
									</text>
								)}
							</For>
						</box>
					</Show>

					<Show when={!model().timeline && model().todoItems.length === 0 && model().todoLine}>
						{(line) => (
							<text fg={muted()} wrapMode="word">
								{line()}
							</text>
						)}
					</Show>

					<Show when={props.entry.latestTool}>
						{(tool) => (
							<box flexDirection="row" justifyContent="space-between" alignItems="center" gap={1}>
								<box flexGrow={1} flexShrink={1}>
									<text wrapMode="word">
										<span style={{ fg: accentColor() }}>{"› "}</span>
										<span style={{ fg: base() }}>
											<b>{tool().name}</b>
										</span>
										<Show when={tool().content !== ""}>
											<span style={{ fg: muted() }}>{` ${tool().content}`}</span>
										</Show>
									</text>
								</box>
								<text wrapMode="none">
									<span style={{ fg: toolToneColor(), bg: palette().chipBg(toolToneColor()) }}>
										{` ${toolStateLabel()} `}
									</span>
								</text>
							</box>
						)}
					</Show>

					<For each={model().askBatches}>
						{(batch) => (
							<box
								backgroundColor={palette().insetBg}
								border={["left"]}
								borderStyle="single"
								borderColor={accentColor()}
								paddingLeft={1}
								paddingRight={1}
								flexDirection="column"
							>
								<text fg={accentColor()} wrapMode="word">
									<b>{batch.header}</b>
								</text>
								<For each={batch.items}>
									{(ask) => (
										<text wrapMode="word">
											<span style={{ fg: ask.icon === "✓" ? success() : ask.icon === "✗" ? error() : warning() }}>
												{`  ${ask.icon} `}
											</span>
											<span style={{ fg: muted() }}>{ask.question}</span>
											<span style={{ fg: palette().divider }}>{" → "}</span>
											<span style={{ fg: ask.icon === "✓" ? base() : ask.icon === "✗" ? muted() : warning() }}>
												{ask.answer}
											</span>
										</text>
									)}
								</For>
							</box>
						)}
					</For>

					<For each={model().previewReplies}>
						{(preview) => (
							<text wrapMode="word">
								<span style={{ fg: accentColor() }}>{`▸ ${t("orchestrator.card.replyLabel")} `}</span>
								<span style={{ fg: muted() }}>{preview}</span>
							</text>
						)}
					</For>

					<Show when={model().expandedReply}>
						{(reply) => (
							<box
								backgroundColor={palette().insetBg}
								paddingLeft={1}
								paddingRight={1}
								flexDirection="column"
							>
								<text fg={accentColor()} wrapMode="word">
									<b>{`▸ ${t("orchestrator.card.replyLabel")}`}</b>
								</text>
								<Show
									when={props.syntaxStyle !== undefined}
									fallback={
										<text fg={base()} wrapMode="word">
											{reply()}
										</text>
									}
								>
									<markdown
										renderNode={props.renderNode}
										content={reply()}
										streaming={false}
										internalBlockMode="top-level"
										tableOptions={{ style: "grid", cellPaddingX: 1 }}
										syntaxStyle={props.syntaxStyle!}
										fg={base()}
									/>
								</Show>
							</box>
						)}
					</Show>

					<Show when={model().handoffNotes}>
						{(notes) => (
							<box
								backgroundColor={palette().insetBg}
								border={["left"]}
								borderStyle="single"
								borderColor={warning()}
								paddingLeft={1}
								paddingRight={1}
								flexDirection="column"
							>
								<text fg={warning()} wrapMode="word">
									<b>{`▸ ${t("orchestrator.card.handoffNotesLabel")}`}</b>
								</text>
								<Show
									when={props.syntaxStyle !== undefined}
									fallback={
										<text fg={base()} wrapMode="word">
											{notes()}
										</text>
									}
								>
									<markdown
										renderNode={props.renderNode}
										content={notes()}
										streaming={false}
										internalBlockMode="top-level"
										tableOptions={{ style: "grid", cellPaddingX: 1 }}
										syntaxStyle={props.syntaxStyle!}
										fg={base()}
									/>
								</Show>
							</box>
						)}
					</Show>

					<Show when={model().handoffPlan}>
						{(plan) => (
							<box
								backgroundColor={palette().insetBg}
								border={["left"]}
								borderStyle="single"
								borderColor={accentColor()}
								paddingLeft={1}
								paddingRight={1}
								flexDirection="column"
							>
								<box
									flexDirection="row"
									justifyContent="space-between"
									alignItems="center"
									onMouseUp={() => {
										if (renderer?.getSelection()?.getSelectedText()) return
										setShowHandoffPlan(!planExpanded())
									}}
								>
									<text fg={accentColor()} wrapMode="word">
										<b>
											{`${planExpanded() ? "▾" : "▸"} ${t(
												model().handoffNotes !== undefined
													? "orchestrator.card.handoffFullPlanLabel"
													: "orchestrator.card.handoffPlanLabel",
											)}`}
										</b>
										<Show when={model().handoffPlanTitle}>
											{(title) => <span style={{ fg: muted() }}>{` · ${title()}`}</span>}
										</Show>
									</text>
								</box>
								<Show when={planExpanded()}>
									<Show
										when={props.syntaxStyle !== undefined}
										fallback={
											<text fg={base()} wrapMode="word">
												{plan()}
											</text>
										}
									>
										<markdown
											renderNode={props.renderNode}
											content={plan()}
											streaming={false}
											internalBlockMode="top-level"
											tableOptions={{ style: "grid", cellPaddingX: 1 }}
											syntaxStyle={props.syntaxStyle!}
											fg={base()}
										/>
									</Show>
								</Show>
							</box>
						)}
					</Show>

					<Show when={model().streamingPreview}>
						{(preview) => (
							<text wrapMode="word">
								<span style={{ fg: accentColor() }}>{`▸ ${t("orchestrator.card.replyLabel")} `}</span>
								<span style={{ fg: base() }}>{preview()}</span>
							</text>
						)}
					</Show>
				</box>
			</Show>

			<Show when={!collapsed() && showMetrics()}>
				<box
					marginTop={1}
					border={["top"]}
					borderStyle="single"
					borderColor={palette().divider}
					paddingLeft={1}
					paddingRight={1}
					flexDirection="row"
					justifyContent="space-between"
					alignItems="center"
					gap={1}
				>
					<text wrapMode="word">
						<span style={{ fg: props.entry.activity.toolFailures > 0 ? warning() : muted() }}>
							{model().metricsLabel}
						</span>
						<Show when={topTools() !== ""}>
							<span style={{ fg: muted() }}>{` · ${topTools()}`}</span>
						</Show>
					</text>
					<Show when={props.onInspect !== undefined}>
						<box flexShrink={0} onMouseUp={handleInspect}>
							<text wrapMode="none">
								<span style={{ fg: accentColor(), bg: palette().chipBg(accentColor()) }}>
									{` ${t("orchestrator.card.inspectAction")} ▸ `}
								</span>
							</text>
						</box>
					</Show>
				</box>
			</Show>
		</box>
	)
}

export function buildFinalCardHeader(entry: FinalCardEntry): { title: string; meta: string } {
	const titleKey =
		entry.reason === "error"
			? "orchestrator.card.final.error"
			: entry.reason === "aborted"
				? "orchestrator.card.final.aborted"
				: entry.directAnswer
					? "orchestrator.card.final.direct"
					: "orchestrator.card.final.done"
	const icon = entry.reason === "error" ? "✗" : entry.reason === "aborted" ? "■" : "✓"
	const titleParts = [`${icon} ${t(titleKey)}`]
	const modelLabel = selectionModelLabel(entry.model)
	if (modelLabel !== "") titleParts.push(modelLabel)
	if (entry.reviewRound > 0) titleParts.push(`R${entry.reviewRound}`)
	const clock = formatOrchestratorClock(entry.completedAt)
	if (clock !== "") titleParts.push(clock)
	titleParts.push(formatOrchestratorDuration(entry.elapsedMs))

	const meta = t("orchestrator.card.final.summaryMetrics", {
		plannerTools: entry.planner.toolCalls,
		executorTools: entry.executor.toolCalls,
		plannerReasoning: entry.planner.reasoningBlocks,
		executorFailures: entry.executor.toolFailures,
	})
	return { title: titleParts.join(" · "), meta }
}

export function OrchestratorFinalCard(props: {
	entry: FinalCardEntry
	syntaxStyle: SyntaxStyle
	renderNode?: (token: unknown, context: { defaultRender: () => unknown }) => BoxRenderable | undefined | null
	onInspect?: () => void
}): JSX.Element {
	const theme = useThemeOptional()
	const renderer = tryUseRenderer()
	const accentColor = () => {
		if (props.entry.reason === "error") return theme?.text.feedback.error.base ?? "#f7768e"
		if (props.entry.reason === "aborted") return theme?.text.feedback.warning.base ?? "#e0af68"
		return theme?.text.feedback.success.base ?? "#9ece6a"
	}
	const palette = () => resolveCardPalette(accentColor(), theme)
	const text = () => theme?.text.base ?? "#e6e6e6"
	const muted = () => theme?.text.muted ?? "#9aa5ce"
	const warning = () => theme?.text.feedback.warning.base ?? "#e0af68"
	const header = () => buildFinalCardHeader(props.entry)
	const titleKey = () =>
		props.entry.reason === "error"
			? "orchestrator.card.final.error"
			: props.entry.reason === "aborted"
				? "orchestrator.card.final.aborted"
				: props.entry.directAnswer
					? "orchestrator.card.final.direct"
					: "orchestrator.card.final.done"
	const badgeIcon = () => (props.entry.reason === "error" ? "✗" : props.entry.reason === "aborted" ? "■" : "✓")
	const headerMeta = () => {
		const parts: string[] = []
		const modelLabel = selectionModelLabel(props.entry.model)
		if (modelLabel !== "") parts.push(modelLabel)
		if (props.entry.reviewRound > 0) parts.push(`R${props.entry.reviewRound}`)
		const clock = formatOrchestratorClock(props.entry.completedAt)
		if (clock !== "") parts.push(clock)
		parts.push(formatOrchestratorDuration(props.entry.elapsedMs))
		return parts.join(" · ")
	}
	const hasInspectorDocs = () =>
		(props.entry.plan !== null && props.entry.plan !== "")
		|| (props.entry.notes !== null && props.entry.notes !== "")
	const handleInspect = (event?: { stopPropagation?: () => void }) => {
		if (renderer?.getSelection()?.getSelectedText()) return
		event?.stopPropagation?.()
		props.onInspect?.()
	}

	return (
		<box
			id={props.entry.key}
			width="100%"
			flexShrink={0}
			border={true}
			borderStyle="rounded"
			borderColor={accentColor()}
			backgroundColor={palette().cardBg}
			flexDirection="column"
		>
			<box
				width="100%"
				backgroundColor={palette().headerBg}
				paddingLeft={1}
				paddingRight={1}
				flexDirection="row"
				justifyContent="space-between"
				alignItems="center"
			>
				<text wrapMode="none">
					<span style={{ fg: palette().pillFg, bg: palette().pillBg }}>
						<b>{` ${badgeIcon()} ${t(titleKey())} `}</b>
					</span>
				</text>
				<text fg={muted()} wrapMode="none">
					{headerMeta()}
				</text>
			</box>
			<Show when={props.entry.summary !== ""}>
				<box paddingLeft={1} paddingRight={1} paddingTop={1} paddingBottom={1}>
					<markdown
						renderNode={props.renderNode}
						content={props.entry.summary}
						streaming={false}
						internalBlockMode="top-level"
						tableOptions={{ style: "grid", cellPaddingX: 1 }}
						syntaxStyle={props.syntaxStyle}
						fg={text()}
					/>
				</box>
			</Show>
			<box
				border={["top"]}
				borderStyle="single"
				borderColor={palette().divider}
				paddingLeft={1}
				paddingRight={1}
				flexDirection="row"
				justifyContent="space-between"
				alignItems="center"
				gap={1}
			>
				<text fg={props.entry.executor.toolFailures > 0 ? warning() : muted()} wrapMode="word">
					{header().meta}
				</text>
				<Show when={hasInspectorDocs()}>
					<Show
						when={props.onInspect !== undefined}
						fallback={
							<text fg={muted()} wrapMode="word">
								{t("orchestrator.card.final.inspectorHint")}
							</text>
						}
					>
						<box flexShrink={0} onMouseUp={handleInspect}>
							<text wrapMode="none">
								<span style={{ fg: accentColor(), bg: palette().chipBg(accentColor()) }}>
									{` ${t("orchestrator.card.inspectAction")} ▸ `}
								</span>
							</text>
						</box>
					</Show>
				</Show>
			</box>
		</box>
	)
}
