/**
 * 3-tab scrollable Inspector modal (`/orchestrator view` & `Alt+O`) for
 * `@aiwayds/dsh-orchestrator`.
 *
 * Tabs:
 * - 1: `Plan & Notes` (current role/round summary, plan markdown, notes, todos, asks)
 * - 2: `Phase Replies` (chronological phase cards, metrics, replies & summaries)
 * - 3: `Activity & Timeline` (Planner vs Executor tool totals + full role switch log)
 */
import { For, createEffect, createMemo, createSignal, onCleanup, onMount, type JSX } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import type { ScrollBoxRenderable } from "@opentui/core"
import {
	PanelActions,
	PanelBody,
	resolvePanelWidth,
	useControlKeys,
	usePanelTheme,
	usePanels,
	type PanelHandle,
} from "@dsh-opentui/panel-kit"
import type { OrchestratorState, RoleActivity } from "./orchestrator-state"
import { selectionModelLabel, sortedToolPairs } from "./orchestrator-state"
import { formatOrchestratorDuration, reasonLocaleKey } from "./orchestrator-cards"
import { Keymap } from "../../context/keymap"
import { t } from "../../i18n"
import { useThemeOptional } from "../../context/theme"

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

/** Pure line projection per tab — directly testable without a live TUI renderer. */
export function buildInspectorTabLines(tab: InspectorTabId, state: OrchestratorState): string[] {
	if (!hasAnyInspectorData(state)) {
		return [t("orchestrator.view.empty")]
	}

	const lines: string[] = []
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
		lines.push(headerParts.join(" · "))
		lines.push("")

		lines.push(`# ${t("orchestrator.view.section.plan")}${state.planTruncated ? ` (${t("orchestrator.view.truncated")})` : ""}`)
		if (state.plan !== null && state.plan !== "") {
			lines.push(...state.plan.split("\n"))
		} else {
			lines.push(t("orchestrator.view.noPlan"))
		}

		if (state.notes !== null && state.notes !== "") {
			lines.push("")
			lines.push(`# ${t("orchestrator.view.section.notes")}`)
			lines.push(...state.notes.split("\n"))
		}

		if (state.sessionTodos.length > 0) {
			lines.push("")
			lines.push(`# ${t("orchestrator.view.section.todos")}`)
			for (const todo of state.sessionTodos) {
				const icon = todo.status === "completed" ? "☑" : todo.status === "in_progress" ? "◐" : "☐"
				lines.push(`${icon} ${todo.no}. ${todo.text}`)
			}
		}

		const askBatches = state.cards.flatMap((c) => (c.kind === "phase" ? c.asks : []))
		if (askBatches.length > 0) {
			lines.push("")
			lines.push(`# ${t("orchestrator.view.section.asks")}`)
			for (const batch of askBatches) {
				for (const item of batch.items) {
					const icon = item.status === "answered" ? "✓" : item.status === "pending" ? "?" : "✗"
					lines.push(`${icon} ${item.question}`)
					lines.push(`  → ${item.answer ?? t("orchestrator.card.askPending")}`)
				}
			}
		}
		return lines
	}

	if (tab === "replies") {
		if (state.cards.length === 0) {
			return [t("orchestrator.view.emptyReplies")]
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
				lines.push(`◆ ${head}`)
				lines.push(
					`  ${t("orchestrator.card.metrics", {
						tools: card.activity.toolCalls,
						fails: card.activity.toolFailures,
						reasoning: card.activity.reasoningBlocks,
						steps: card.phaseSteps,
					})}`,
				)
				for (const reply of card.replies) {
					lines.push(...reply.text.split("\n").map((l) => `  ${l}`))
				}
				lines.push("")
			} else {
				const titleKey = card.directAnswer
					? "orchestrator.card.final.direct"
					: "orchestrator.card.final.done"
				lines.push(`● ${t(titleKey)} · ${formatOrchestratorDuration(card.elapsedMs)}`)
				if (card.summary !== "") {
					lines.push(...card.summary.split("\n").map((l) => `  ${l}`))
				}
				lines.push("")
			}
		}
		return lines
	}

	// activity & timeline tab
	lines.push(`# ${t("orchestrator.view.section.activity")}`)
	lines.push(...activityDetailLines(t("orchestrator.role.planner"), state.sessionActivity.planner))
	lines.push(...activityDetailLines(t("orchestrator.role.executor"), state.sessionActivity.executor))
	lines.push(t("orchestrator.view.switches", { count: state.switches }))
	if (state.lastError !== null && state.lastError !== "") {
		lines.push(t("orchestrator.view.lastError", { error: state.lastError }))
	}
	lines.push("")
	lines.push(`# ${t("orchestrator.view.section.timeline")}`)
	if (state.timeline.length === 0) {
		lines.push(t("orchestrator.view.emptyTimeline"))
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
			lines.push(`${clock}  #${item.seq}  ${role}  ${t(reasonLocaleKey(item.reason))}${item.reviewRound > 0 ? `  R${item.reviewRound}` : ""}${model !== "" ? `  ${model}` : ""}`)
		}
	}
	return lines
}

function OrchestratorInspectorBody(props: {
	state: () => OrchestratorState
	layerHandle: PanelHandle | undefined
	onRequestClose: () => void
}): JSX.Element {
	const kitTheme = usePanelTheme()
	const theme = useThemeOptional()
	const dimensions = useTerminalDimensions()

	const [tab, setTab] = createSignal<InspectorTabId>("plan")
	let scrollBox: ScrollBoxRenderable | undefined

	const lines = createMemo(() => buildInspectorTabLines(tab(), props.state()))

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
			{ id: "orchestrator.inspector.tab1", title: "Plan", group: "Orchestrator", run: () => switchTab("plan") },
			{ id: "orchestrator.inspector.tab2", title: "Replies", group: "Orchestrator", run: () => switchTab("replies") },
			{ id: "orchestrator.inspector.tab3", title: "Activity", group: "Orchestrator", run: () => switchTab("activity") },
			{ id: "orchestrator.inspector.nextTab", title: "Next", group: "Orchestrator", run: () => stepTab(1) },
			{ id: "orchestrator.inspector.prevTab", title: "Prev", group: "Orchestrator", run: () => stepTab(-1) },
			{ id: "orchestrator.inspector.up", title: "Up", group: "Orchestrator", run: () => scrollBox?.scrollBy(-1) },
			{ id: "orchestrator.inspector.down", title: "Down", group: "Orchestrator", run: () => scrollBox?.scrollBy(1) },
			{ id: "orchestrator.inspector.pgup", title: "Page Up", group: "Orchestrator", run: () => scrollBox?.scrollBy(-10) },
			{ id: "orchestrator.inspector.pgdn", title: "Page Down", group: "Orchestrator", run: () => scrollBox?.scrollBy(10) },
			{ id: "orchestrator.inspector.top", title: "Top", group: "Orchestrator", run: () => scrollBox?.scrollTo(0) },
			{ id: "orchestrator.inspector.bottom", title: "Bottom", group: "Orchestrator", run: () => scrollBox?.scrollTo(Infinity) },
			{ id: "orchestrator.inspector.close", title: "Close", group: "Orchestrator", run: () => props.onRequestClose() },
		],
		bindings: [
			{ bind: "1", command: "orchestrator.inspector.tab1" },
			{ bind: "2", command: "orchestrator.inspector.tab2" },
			{ bind: "3", command: "orchestrator.inspector.tab3" },
			{ bind: "tab", command: "orchestrator.inspector.nextTab" },
			{ bind: "shift+tab", command: "orchestrator.inspector.prevTab" },
			{ bind: "k", command: "orchestrator.inspector.up" },
			{ bind: "j", command: "orchestrator.inspector.down" },
			{ bind: "pageup,[", command: "orchestrator.inspector.pgup" },
			{ bind: "pagedown,]", command: "orchestrator.inspector.pgdn" },
			{ bind: "g", command: "orchestrator.inspector.top" },
			{ bind: "shift+g", command: "orchestrator.inspector.bottom" },
			{ bind: "q", command: "orchestrator.inspector.close" },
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

	return (
		<box flexDirection="column" flexGrow={1}>
			<PanelBody>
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
				<scrollbox
					ref={(el) => {
						scrollBox = el
					}}
					height={bodyRows()}
					width={bodyWidth()}
				>
					<For each={lines()}>
						{(line) => (
							<text
								fg={line.startsWith("# ") || line.startsWith("◆ ") || line.startsWith("● ") ? accent() : base()}
								wrapMode="word"
							>
								{line === "" ? " " : line}
							</text>
						)}
					</For>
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
