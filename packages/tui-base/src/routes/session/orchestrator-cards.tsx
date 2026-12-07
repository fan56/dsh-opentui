/**
 * Inline transcript phase cards (`Planner` / `Executor`) and final completion
 * card (`Final reply`) for `@aiwayds/dsh-orchestrator`.
 *
 * Uses Scheme 4 left-rule accent frames (`border={["left"]}`), keeping the
 * main feed quiet and scannable while rendering direct Planner answers and
 * Executor completion summaries through `@opentui/solid`'s `<markdown>`.
 */
import { For, Show, createSignal, type JSX } from "solid-js"
import { onAnimationTick } from "@opentui/solid"
import type { BoxRenderable, SyntaxStyle } from "@opentui/core"
import type { FinalCardEntry, OrchestratorReason, PhaseCardEntry } from "./orchestrator-state"
import { selectionModelLabel, stripMarkdownLine } from "./orchestrator-state"
import { SPINNER_FRAMES } from "../../component/spinner-frames"
import { useThemeOptional } from "../../context/theme"
import { t } from "../../i18n"
import { motionAnimationRunning, motionDecorationsEnabled, motionFrameRate } from "../../skin/motion"
import { unfocusedBorderColor } from "../../skin/semantic"

export function formatOrchestratorDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "0s"
	if (ms < 1000) return `${Math.round(ms)}ms`
	const totalSec = ms / 1000
	if (totalSec < 60) return `${totalSec.toFixed(1)}s`
	const mins = Math.floor(totalSec / 60)
	const remSec = Math.round(totalSec % 60)
	return `${mins}m${String(remSec).padStart(2, "0")}s`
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
	metricsLabel: string
	toolLine?: string
	toolStatus: "running" | "done" | "error"
	askLines: Array<{ icon: string; question: string; answer: string }>
	todoLine?: string
	replyPreview?: string
	extraReplies: number
	streamingPreview?: string
}

export function buildPhaseCardDisplay(entry: PhaseCardEntry, nowMs = Date.now()): PhaseCardDisplayModel {
	const roleLabel =
		entry.role === "planner" ? t("orchestrator.role.planner") : t("orchestrator.role.executor")
	const roleSymbol = entry.role === "planner" ? "◆" : "▸"
	const modelLabel = selectionModelLabel(entry.model)
	const running = entry.closedSeq === null
	const statusLabel = running
		? t("orchestrator.card.running")
		: t(reasonLocaleKey(entry.closeReason ?? "done"))
	const endAt = entry.closedAt !== null && entry.closedAt > 0 ? entry.closedAt : nowMs
	const elapsedMs = entry.startedAt > 0 ? Math.max(0, endAt - entry.startedAt) : 0
	const elapsedLabel = formatOrchestratorDuration(elapsedMs)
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
		const icon = toolStatus === "running" ? "◐" : toolStatus === "error" ? "✗" : "✓"
		toolLine =
			entry.latestTool.content !== ""
				? `${icon} ${entry.latestTool.name}: ${entry.latestTool.content}`
				: `${icon} ${entry.latestTool.name}`
	}

	const askLines: PhaseCardDisplayModel["askLines"] = []
	for (const batch of entry.asks) {
		for (const item of batch.items) {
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
			askLines.push({ icon, question: item.question, answer })
		}
	}

	let todoLine: string | undefined
	if (entry.todos.length > 0) {
		const done = entry.todos.filter((item) => item.status === "completed").length
		const active = entry.todos.find((item) => item.status === "in_progress") ?? entry.todos.find((item) => item.status === "pending")
		todoLine =
			active !== undefined
				? t("orchestrator.card.todoActive", { done, total: entry.todos.length, task: active.text })
				: t("orchestrator.card.todoDone", { done, total: entry.todos.length })
	}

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
		metricsLabel,
		...(toolLine !== undefined ? { toolLine } : {}),
		toolStatus,
		askLines,
		...(todoLine !== undefined ? { todoLine } : {}),
		...(replyPreview !== undefined ? { replyPreview } : {}),
		extraReplies,
		...(streamingPreview !== undefined ? { streamingPreview } : {}),
	}
}

export function OrchestratorPhaseCard(props: { entry: PhaseCardEntry }): JSX.Element {
	const theme = useThemeOptional()
	const [tick, setTick] = createSignal(0)
	const running = () => props.entry.closedSeq === null
	onAnimationTick(
		() => (running() && motionDecorationsEnabled() && motionAnimationRunning() ? motionFrameRate() : undefined),
		() => setTick((n) => n + 1),
	)

	const accentColor = () => {
		if (props.entry.closeReason === "error") return theme?.text.feedback.error.base ?? "#f7768e"
		if (props.entry.closeReason === "aborted") return theme?.text.feedback.warning.base ?? "#e0af68"
		if (props.entry.role === "planner") return theme?.hue.accent[400] ?? theme?.text.action.primary.base ?? "#7aa2f7"
		return theme?.hue.interactive[400] ?? theme?.text.feedback.warning.base ?? "#e0af68"
	}
	const muted = () => theme?.text.muted ?? "#9aa5ce"
	const base = () => theme?.text.base ?? "#e6e6e6"
	const success = () => theme?.text.feedback.success.base ?? "#9ece6a"
	const warning = () => theme?.text.feedback.warning.base ?? "#e0af68"
	const error = () => theme?.text.feedback.error.base ?? "#f7768e"
	const borderBase = () => unfocusedBorderColor(theme)

	const model = () => {
		tick()
		return buildPhaseCardDisplay(props.entry, Date.now())
	}

	const spinnerGlyph = () => {
		if (!running()) return model().roleSymbol
		if (!motionDecorationsEnabled()) return "◉"
		return SPINNER_FRAMES[tick() % SPINNER_FRAMES.length]!
	}

	const headerLine = () => {
		const m = model()
		const parts = [`${spinnerGlyph()} ${m.roleLabel}`]
		if (props.entry.reviewRound > 0) parts.push(`R${props.entry.reviewRound}`)
		if (m.modelLabel !== "") parts.push(m.modelLabel)
		parts.push(m.statusLabel)
		parts.push(m.elapsedLabel)
		return parts.join(" · ")
	}

	return (
		<box
			id={props.entry.key}
			flexShrink={0}
			border={["left"]}
			borderStyle="single"
			borderColor={accentColor()}
			paddingLeft={2}
			paddingRight={1}
			flexDirection="column"
		>
			<text fg={accentColor()} wrapMode="word">
				{headerLine()}
			</text>
			<text fg={muted()} wrapMode="word">
				{model().metricsLabel}
			</text>
			<Show when={model().todoLine}>
				{(line) => (
					<text fg={base()} wrapMode="word">
						{line()}
					</text>
				)}
			</Show>
			<Show when={model().toolLine}>
				{(line) => (
					<text
						fg={
							model().toolStatus === "error"
								? error()
								: model().toolStatus === "running"
									? warning()
									: muted()
						}
						wrapMode="word"
					>
						{line()}
					</text>
				)}
			</Show>
			<For each={model().askLines}>
				{(ask) => (
					<text fg={ask.icon === "✓" ? success() : ask.icon === "✗" ? error() : warning()} wrapMode="word">
						{`${ask.icon} ${ask.question} → ${ask.answer}`}
					</text>
				)}
			</For>
			<Show when={model().replyPreview}>
				{(preview) => (
					<box marginTop={1} border={["left"]} borderStyle="single" borderColor={borderBase()} paddingLeft={1}>
						<text fg={base()} wrapMode="word">
							{model().extraReplies > 0
								? `${preview()} ${t("orchestrator.card.moreReplies", { count: model().extraReplies })}`
								: preview()}
						</text>
					</box>
				)}
			</Show>
			<Show when={model().streamingPreview}>
				{(preview) => (
					<text fg={muted()} wrapMode="word">
						{preview()}
					</text>
				)}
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
	const icon = entry.reason === "error" ? "✗" : entry.reason === "aborted" ? "■" : "●"
	const titleParts = [`${icon} ${t(titleKey)}`]
	const modelLabel = selectionModelLabel(entry.model)
	if (modelLabel !== "") titleParts.push(modelLabel)
	if (entry.reviewRound > 0) titleParts.push(`R${entry.reviewRound}`)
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
}): JSX.Element {
	const theme = useThemeOptional()
	const accentColor = () => {
		if (props.entry.reason === "error") return theme?.text.feedback.error.base ?? "#f7768e"
		if (props.entry.reason === "aborted") return theme?.text.feedback.warning.base ?? "#e0af68"
		return theme?.text.feedback.success.base ?? "#9ece6a"
	}
	const text = () => theme?.text.base ?? "#e6e6e6"
	const muted = () => theme?.text.muted ?? "#9aa5ce"
	const header = () => buildFinalCardHeader(props.entry)
	const hasInspectorDocs = () =>
		(props.entry.plan !== null && props.entry.plan !== "")
		|| (props.entry.notes !== null && props.entry.notes !== "")

	return (
		<box
			id={props.entry.key}
			flexShrink={0}
			border={["left"]}
			borderStyle="single"
			borderColor={accentColor()}
			paddingLeft={2}
			paddingRight={1}
			flexDirection="column"
			gap={1}
		>
			<box flexDirection="column">
				<text fg={accentColor()} wrapMode="word">
					{header().title}
				</text>
				<text fg={muted()} wrapMode="word">
					{header().meta}
				</text>
			</box>
			<Show when={props.entry.summary !== ""}>
				<markdown
					renderNode={props.renderNode}
					content={props.entry.summary}
					streaming={false}
					internalBlockMode="top-level"
					tableOptions={{ style: "grid", cellPaddingX: 1 }}
					syntaxStyle={props.syntaxStyle}
					fg={text()}
				/>
			</Show>
			<Show when={hasInspectorDocs()}>
				<text fg={muted()} wrapMode="word">
					{t("orchestrator.card.final.inspectorHint")}
				</text>
			</Show>
		</box>
	)
}
