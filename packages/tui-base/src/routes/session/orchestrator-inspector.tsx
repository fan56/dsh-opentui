/**
 * 3-tab scrollable Inspector modal (`/orchestrator view` & `Alt+O`) for
 * `@aiwayds/dsh-orchestrator`.
 *
 * Tabs:
 * - 1: `Plan & Notes` (current role/round summary, plan markdown, notes, todos, asks)
 * - 2: `Phase Replies` (chronological phase cards, metrics, replies & summaries)
 * - 3: `Activity & Timeline` (Planner vs Executor tool totals + full role switch log)
 */
import { For, Index, Show, createEffect, createMemo, createSignal, onCleanup, onMount, type JSX } from "solid-js"
import { useRenderer, useTerminalDimensions } from "@opentui/solid"
import { SyntaxStyle, type ScrollBoxRenderable } from "@opentui/core"
import {
	Badge,
	DataTable,
	Divider,
	PanelActions,
	PanelBody,
	Section,
	resolvePanelWidth,
	useControlKeys,
	usePanelTheme,
	usePanels,
	type PanelHandle,
} from "@aiwayds/dsh-opentui-kit"
import type { OrchestratorState, RoleActivity } from "./orchestrator-state"
import { selectionModelLabel, sortedToolPairs } from "./orchestrator-state"
import { formatOrchestratorDuration, reasonLocaleKey } from "./orchestrator-cards"
import { Keymap } from "../../context/keymap"
import { t } from "../../i18n"
import { createSyntaxStyleMemo, useThemeOptional, useThemesOptional } from "../../context/theme"

export type InspectorTabId = "plan" | "replies" | "activity"

export const INSPECTOR_TABS: readonly InspectorTabId[] = ["plan", "replies", "activity"]

// ---------------------------------------------------------------------------
// Module bridge
// ---------------------------------------------------------------------------

const [bridgeOpen, setBridgeOpen] = createSignal(false)
const [panelOpen, setPanelOpen] = createSignal(false)
export const orchestratorInspectorOpen = panelOpen

export function openOrchestratorInspector(): void {
	setBridgeOpen(true)
}

export function useOrchestratorInspectorOpenState() {
	onCleanup(() => setPanelOpen(false))
	return [orchestratorInspectorOpen, setPanelOpen] as const
}

function hasAnyInspectorData(state: OrchestratorState): boolean {
	return (
		state.seen
		|| state.plan !== null
		|| state.notes !== null
		|| state.cards.length > 0
		|| state.timeline.length > 0
	)
}

function formatClock(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "--:--:--"
	const d = new Date(ms)
	const pad = (n: number) => String(n).padStart(2, "0")
	return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function activityDetailLines(label: string, act: RoleActivity): string[] {
	const out = [
		`${label}: ${t("orchestrator.view.roleCounts", {
			tools: act.toolCalls,
			fails: act.toolFailures,
			reasoning: act.reasoningBlocks,
		})}`,
	]
	const top = sortedToolPairs(act).slice(0, 8)
	if (top.length > 0) {
		out.push(`  ${top.map(([name, count]) => `${name}×${count}`).join("  ")}`)
	}
	return out
}

/**
 * One projected block of an inspector tab. `md` blocks carry agent-authored
 * markdown (plan / notes / replies / summaries) and render through the same
 * `<markdown>` face the transcript cards use; `line` blocks are UI chrome
 * (role header, section titles, todos, asks, activity) and stay plain text.
 * Pure — directly testable without a live TUI renderer.
 */
export interface InspectorSegment {
	kind: "md" | "line"
	text: string
	/** Accent color for chrome lines (section titles, ◆/● card heads). */
	accent?: boolean
	/** Left padding for md blocks (reply/summary bodies keep the 2-col indent). */
	padLeft?: number
}

const mdSegment = (text: string, padLeft?: number): InspectorSegment =>
	padLeft === undefined ? { kind: "md", text } : { kind: "md", text, padLeft }

const lineSegment = (text: string, accent = false): InspectorSegment =>
	accent ? { kind: "line", text, accent: true } : { kind: "line", text }

/** Pure segment projection per tab — directly testable without a live TUI renderer. */
export function buildInspectorTabSegments(tab: InspectorTabId, state: OrchestratorState): InspectorSegment[] {
	if (!hasAnyInspectorData(state)) {
		return [lineSegment(t("orchestrator.view.empty"))]
	}

	const segments: InspectorSegment[] = []
	if (tab === "plan") {
		const roleText =
			state.role === "planner"
				? t("orchestrator.role.planner")
				: state.role === "executor"
					? t("orchestrator.role.executor")
					: t("orchestrator.view.inactive")
		const model = selectionModelLabel(state.selection ?? state.latestModelSelection)
		const headerParts = [roleText, t(reasonLocaleKey(state.reason))]
		if (state.reviewRound > 0) headerParts.push(`R${state.reviewRound}`)
		if (model !== "") headerParts.push(model)
		segments.push(lineSegment(headerParts.join(" · ")))
		segments.push(lineSegment(""))

		segments.push(lineSegment(`# ${t("orchestrator.view.section.plan")}${state.planTruncated ? ` (${t("orchestrator.view.truncated")})` : ""}`, true))
		if (state.plan !== null && state.plan !== "") {
			segments.push(mdSegment(state.plan))
		} else {
			segments.push(lineSegment(t("orchestrator.view.noPlan")))
		}

		if (state.notes !== null && state.notes !== "") {
			segments.push(lineSegment(""))
			segments.push(lineSegment(`# ${t("orchestrator.view.section.notes")}`, true))
			segments.push(mdSegment(state.notes))
		}

		if (state.timelineSnapshot !== null && state.timelineSnapshot.tasks.length > 0) {
			const tl = state.timelineSnapshot
			segments.push(lineSegment(""))
			segments.push(lineSegment(`# Timeline · ${tl.title} (${Math.round(tl.progress * 100)}% · ${tl.counts.done}/${tl.counts.total})`, true))
			const byParent = new Map<string | null, typeof tl.tasks>()
			for (const item of tl.tasks) {
				const list = byParent.get(item.parent)
				if (list === undefined) byParent.set(item.parent, [item])
				else list.push(item)
			}
			const visit = (parent: string | null, prefix: string) => {
				const kids = byParent.get(parent) ?? []
				kids.forEach((item, idx) => {
					const isLast = idx === kids.length - 1
					const branch = parent === null ? "" : `${prefix}${isLast ? "└─ " : "├─ "}`
					const next = parent === null ? "" : `${prefix}${isLast ? "   " : "│  "}`
					const prio = item.priority ? ` [${item.priority}]` : ""
					const glyph = item.status === "done" ? "✓" : item.status === "active" ? "●" : item.status === "paused" ? "⏸" : item.status === "blocked" ? "⊘" : "○"
					segments.push(lineSegment(`${branch}${glyph} ${item.kind === "leaf" ? `[${item.id}] ` : ""}${item.title}${prio} (${Math.round(item.progress * 100)}%)`))
					if (item.kind === "group") visit(item.id, next)
				})
			}
			visit(null, "")
		} else if (state.sessionTodos.length > 0) {
			segments.push(lineSegment(""))
			segments.push(lineSegment(`# ${t("orchestrator.view.section.todos")}`, true))
			for (const todo of state.sessionTodos) {
				const icon = todo.status === "completed" ? "☑" : todo.status === "in_progress" ? "◐" : "☐"
				segments.push(lineSegment(`${icon} ${todo.no}. ${todo.text}`))
			}
		}

		const askBatches = state.cards.flatMap((c) => (c.kind === "phase" ? c.asks : []))
		if (askBatches.length > 0) {
			segments.push(lineSegment(""))
			segments.push(lineSegment(`# ${t("orchestrator.view.section.asks")}`, true))
			for (const batch of askBatches) {
				for (const item of batch.items) {
					const icon = item.status === "answered" ? "✓" : item.status === "pending" ? "?" : "✗"
					segments.push(lineSegment(`${icon} ${item.question}`))
					segments.push(lineSegment(`  → ${item.answer ?? t("orchestrator.card.askPending")}`))
				}
			}
		}
		return segments
	}

	if (tab === "replies") {
		if (state.cards.length === 0) {
			return [lineSegment(t("orchestrator.view.emptyReplies"))]
		}
		for (const card of state.cards) {
			if (card.kind === "phase") {
				const role = card.role === "planner" ? t("orchestrator.role.planner") : t("orchestrator.role.executor")
				const model = selectionModelLabel(card.model)
				const end = card.closedAt ?? Date.now()
				const dur = card.startedAt > 0 ? formatOrchestratorDuration(Math.max(0, end - card.startedAt)) : "0s"
				const head = [role, model, t(reasonLocaleKey(card.closeReason ?? "new-turn")), dur]
					.filter(Boolean)
					.join(" · ")
				segments.push(lineSegment(`◆ ${head}`, true))
				segments.push(
					lineSegment(
						`  ${t("orchestrator.card.metrics", {
							tools: card.activity.toolCalls,
							fails: card.activity.toolFailures,
							reasoning: card.activity.reasoningBlocks,
							steps: card.phaseSteps,
						})}`,
					),
				)
				for (const reply of card.replies) {
					if (reply.text !== "") segments.push(mdSegment(reply.text, 2))
				}
				segments.push(lineSegment(""))
			} else {
				const titleKey = card.directAnswer
					? "orchestrator.card.final.direct"
					: "orchestrator.card.final.done"
				segments.push(lineSegment(`● ${t(titleKey)} · ${formatOrchestratorDuration(card.elapsedMs)}`, true))
				if (card.summary !== "") {
					segments.push(mdSegment(card.summary, 2))
				}
				segments.push(lineSegment(""))
			}
		}
		return segments
	}

	// activity & timeline tab
	segments.push(lineSegment(`# ${t("orchestrator.view.section.activity")}`, true))
	segments.push(...activityDetailLines(t("orchestrator.role.planner"), state.sessionActivity.planner).map((l) => lineSegment(l)))
	segments.push(...activityDetailLines(t("orchestrator.role.executor"), state.sessionActivity.executor).map((l) => lineSegment(l)))
	segments.push(lineSegment(t("orchestrator.view.switches", { count: state.switches })))
	if (state.lastError !== null && state.lastError !== "") {
		segments.push(lineSegment(t("orchestrator.view.lastError", { error: state.lastError })))
	}
	segments.push(lineSegment(""))
	segments.push(lineSegment(`# ${t("orchestrator.view.section.timeline")}`, true))
	if (state.timeline.length === 0) {
		segments.push(lineSegment(t("orchestrator.view.emptyTimeline")))
	} else {
		for (const item of state.timeline) {
			const clock = formatClock(item.time)
			const role =
				item.role === "planner"
					? t("orchestrator.role.planner")
					: item.role === "executor"
						? t("orchestrator.role.executor")
						: t("orchestrator.view.inactive")
			const model = selectionModelLabel(item.selection)
			segments.push(lineSegment(`${clock}  #${item.seq}  ${role}  ${t(reasonLocaleKey(item.reason))}${item.reviewRound > 0 ? `  R${item.reviewRound}` : ""}${model !== "" ? `  ${model}` : ""}`))
		}
	}
	return segments
}

/**
 * Plain-text view of a tab (pre-markdown projection shape, kept byte-identical:
 * existing assertions and any future export face read this). Markdown bodies
 * flatten back to indented lines exactly as the old projection pushed them.
 */
export function buildInspectorTabLines(tab: InspectorTabId, state: OrchestratorState): string[] {
	return buildInspectorTabSegments(tab, state).flatMap((seg) => {
		if (seg.kind !== "md") return [seg.text]
		const lines = seg.text.split("\n")
		if (seg.padLeft !== undefined) {
			const pad = " ".repeat(seg.padLeft)
			return lines.map((l) => `${pad}${l}`)
		}
		return lines
	})
}

function OrchestratorInspectorBody(props: {
	state: () => OrchestratorState
	layerHandle: PanelHandle | undefined
	onRequestClose: () => void
}): JSX.Element {
	const kitTheme = usePanelTheme()
	const theme = useThemeOptional()
	const themes = useThemesOptional()
	const renderer = useRenderer()
	const dimensions = useTerminalDimensions()

	const [tab, setTab] = createSignal<InspectorTabId>("plan")
	let scrollBox: ScrollBoxRenderable | undefined

	const segments = createMemo(() => buildInspectorTabSegments(tab(), props.state()))
	// Same fallback chain as the transcript: host themes win, else a bare
	// native-scene style keeps markdown syntax highlights working in hosts
	// without the theme provider (memoized so native SyntaxStyle handles aren't
	// recreated & leaked across reactive reads).
	const fallbackSyntax = themes
		? undefined
		: createSyntaxStyleMemo(() => SyntaxStyle.fromStyles({}, renderer.nativeScene))
	const syntaxStyle = () => themes?.currentSyntax() ?? fallbackSyntax!()

	function switchTab(next: InspectorTabId): void {
		if (next === tab()) return
		setTab(next)
		scrollBox?.scrollTo(0)
	}

	function stepTab(delta: number): void {
		const idx = INSPECTOR_TABS.indexOf(tab())
		switchTab(INSPECTOR_TABS[(idx + delta + INSPECTOR_TABS.length) % INSPECTOR_TABS.length]!)
	}

	const registerKeys = useControlKeys()
	onMount(() => {
		const dispose = registerKeys({
			up: () => {
				scrollBox?.scrollBy(-1)
				return true
			},
			down: () => {
				scrollBox?.scrollBy(1)
				return true
			},
			left: () => {
				stepTab(-1)
				return true
			},
			right: () => {
				stepTab(1)
				return true
			},
			escape: () => {
				props.onRequestClose()
				return true
			},
		})
		if (dispose !== undefined) onCleanup(dispose)
	})

	Keymap.createLayer(() => ({
		mode: "global",
		enabled: props.layerHandle?.ownsInput() === true,
		commands: [
			{ bind: "1", title: "Plan", group: "Orchestrator", run: () => switchTab("plan") },
			{ bind: "2", title: "Replies", group: "Orchestrator", run: () => switchTab("replies") },
			{ bind: "3", title: "Activity", group: "Orchestrator", run: () => switchTab("activity") },
			{ bind: "tab", title: "Next", group: "Orchestrator", run: () => stepTab(1) },
			{ bind: "shift+tab", title: "Prev", group: "Orchestrator", run: () => stepTab(-1) },
			{ bind: "k", title: "Up", group: "Orchestrator", run: () => scrollBox?.scrollBy(-1) },
			{ bind: "j", title: "Down", group: "Orchestrator", run: () => scrollBox?.scrollBy(1) },
			{ bind: "pageup,[", title: "Page Up", group: "Orchestrator", run: () => scrollBox?.scrollBy(-10) },
			{ bind: "pagedown,]", title: "Page Down", group: "Orchestrator", run: () => scrollBox?.scrollBy(10) },
			{ bind: "g", title: "Top", group: "Orchestrator", run: () => scrollBox?.scrollTo(0) },
			{ bind: "shift+g", title: "Bottom", group: "Orchestrator", run: () => scrollBox?.scrollTo(Infinity) },
			{ bind: "q", title: "Close", group: "Orchestrator", run: () => props.onRequestClose() },
		],
	}))

	const bodyWidth = createMemo(() => Math.max(24, resolvePanelWidth("xlarge", undefined, dimensions().width) - 6))
	const bodyRows = createMemo(() => Math.max(8, Math.floor(dimensions().height * 0.68) - 5))

	const tabLabel = (id: InspectorTabId): string => {
		if (id === "plan") return t("orchestrator.view.tab.plan")
		if (id === "replies") return t("orchestrator.view.tab.replies")
		return t("orchestrator.view.tab.activity")
	}

	const accent = () => theme?.text.action.primary.base ?? kitTheme().text.accent ?? "#7aa2f7"
	const muted = () => theme?.text.muted ?? kitTheme().text.muted ?? "#9aa5ce"
	const base = () => theme?.text.base ?? kitTheme().text.base ?? "#e6e6e6"

	const activitySummaryRows = createMemo(() => {
		const s = props.state()
		const row = (label: string, act: RoleActivity) => [
			label,
			String(act.toolCalls),
			String(act.toolFailures),
			String(act.reasoningBlocks),
			sortedToolPairs(act)
				.slice(0, 4)
				.map(([name, count]) => `${name}×${count}`)
				.join(", ") || "-",
		]
		return [
			row(t("orchestrator.role.planner"), s.sessionActivity.planner),
			row(t("orchestrator.role.executor"), s.sessionActivity.executor),
		]
	})

	return (
		<box flexDirection="column" flexGrow={1}>
			<PanelBody>
				<box flexDirection="row" justifyContent="space-between" height={1} flexShrink={0}>
					<box flexDirection="row" gap={2} height={1} flexShrink={0}>
						<For each={INSPECTOR_TABS}>
							{(id, idx) => (
								<box onMouseUp={() => switchTab(id)}>
									<text fg={tab() === id ? accent() : muted()} wrapMode="none">
										{tab() === id ? `[${idx() + 1}:${tabLabel(id)}]` : ` ${idx() + 1}:${tabLabel(id)} `}
									</text>
								</box>
							)}
						</For>
					</box>
					<Show when={props.state().reviewRound > 0}>
						<Badge label={`R${props.state().reviewRound}`} tone="accent" />
					</Show>
				</box>
				<Divider width={bodyWidth()} />
				<scrollbox
					ref={(el) => {
						scrollBox = el
					}}
					height={Math.max(4, bodyRows() - 1)}
					width={bodyWidth()}
				>
					<Show when={tab() === "activity" && hasAnyInspectorData(props.state())}>
						<box flexDirection="column" marginBottom={1} flexShrink={0}>
							<Section title={t("orchestrator.view.section.activity")}>
								<DataTable
									headers={["Role", "Tools", "Fails", "Reason", "Top Tools"]}
									rows={activitySummaryRows()}
									width={Math.max(24, bodyWidth() - 2)}
								/>
							</Section>
						</box>
					</Show>
					<Index each={segments()}>
						{(seg) => (
							<Show
								when={seg().kind === "md"}
								fallback={
									<text fg={seg().accent === true ? accent() : base()} wrapMode="word">
										{seg().text === "" ? " " : seg().text}
									</text>
								}
							>
								<box paddingLeft={seg().padLeft ?? 0} flexDirection="column" flexShrink={0}>
									<markdown
										// Agent-authored plan / notes / replies / summaries —
										// the same markdown face the orchestrator cards use.
										content={seg().text}
										streaming={false}
										internalBlockMode="top-level"
										tableOptions={{ style: "grid", cellPaddingX: 1 }}
										syntaxStyle={syntaxStyle()}
										fg={base()}
									/>
								</box>
							</Show>
						)}
					</Index>
				</scrollbox>
			</PanelBody>
			<PanelActions hint={t("orchestrator.view.footer")} />
		</box>
	)
}

export function OrchestratorInspectorHost(props: {
	state: () => OrchestratorState
	onClosed?: () => void
}): JSX.Element {
	const panels = usePanels()
	const [, setOpen] = useOrchestratorInspectorOpenState()
	let handle: PanelHandle | undefined
	const [layerHandle, setLayerHandle] = createSignal<PanelHandle | undefined>(undefined)

	createEffect(() => {
		if (!bridgeOpen()) return
		setBridgeOpen(false)
		if (handle !== undefined) return
		handle = panels.open(
			() => (
				<OrchestratorInspectorBody
					state={props.state}
					layerHandle={layerHandle()}
					onRequestClose={() => handle?.close()}
				/>
			),
			{
				id: "orchestrator-inspector-modal",
				title: t("orchestrator.view.title"),
				size: "xlarge",
				layered: true,
				onClose: () => {
					handle = undefined
					setLayerHandle(undefined)
					setOpen(false)
					props.onClosed?.()
				},
			},
		)
		setLayerHandle(handle)
		setOpen(true)
	})

	return <box height={0} flexShrink={0} />
}
