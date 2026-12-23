/**
 * Turn overlay host: the approval card and the ask surface.
 *
 * Component mapping:
 *   ui/dialog-confirm  DialogConfirm  → ApprovalCard  (tool approval:
 *       tool name + args summary, enter = allow, esc/cancel = reject) — still
 *       a vendored dialog, per the task split.
 *   the in-flow dock                 → AskPanel      (`ask-panel.tsx`): the
 *       ask surface left the dialog stack entirely (spec §2) and renders in
 *       the dock's composer seat instead, full width, in flow.
 *
 * One interaction slot, first-come-first-served in the sense the shipped host
 * already had: while an approval is pending it wins the slot (the old
 * `dialog.replace` behavior) and the ask waits; an ask that is ALREADY on
 * screen keeps the slot until it settles, so the two surfaces never coexist
 * and the dock is never torn down underneath a dialog (which would hand the
 * composer focus to a hidden surface after layout).
 *
 * Admission order (spec §7): the controller assigns one monotonic id to both
 * kinds and both per-kind queues are FIFO, so `pendingAsk` is always the
 * smallest pending ask id — ask batches are admitted in request-id order, and
 * a settlement opens the next head automatically. The indicator count is the
 * number of pending interactions with a larger id than the shown one (approval
 * count + ask count − 1 for the shown ask).
 *
 * `TurnOverlayHost.onIdle`'s 3 ms reclaim stays for the approval dialog path
 * (the vendored provider refocuses at 1 ms); the dock refocuses the composer
 * itself, by ref, after layout (spec §10).
 */
import { createEffect, createSignal, onCleanup, onMount, Show, type JSX } from "solid-js"
import { onAnimationTick, useTerminalDimensions } from "@opentui/solid"
import type { SeamAskPick, SeamAskQuestion, SeamSessionEvent } from "../../seams/session"
import type { SeamRow } from "./seam-rows"
import { graphemes } from "../../util/locale"
import { stringWidth } from "../../util/string-width"
import type { BridgeApprovalVerdict, BridgeAskSnapshot } from "./turn-overlay-controller"
import { DialogConfirm } from "../../ui/dialog-confirm"
import { dialogContentWidth, useDialog } from "../../ui/dialog"
import { useIsPageOwner } from "../../context/input-ownership"
import { TurnOverlayController } from "./turn-overlay-controller"
import { useThemeOptional } from "../../context/theme"
import { t } from "../../i18n"
import { motionAnimationRunning, motionDecorationsEnabled, motionFrameRate } from "../../skin/motion"
import { warningColor } from "../../skin/semantic"
import { mixSkinColor, skinPulseBrightness, SKIN_PULSE_MS } from "./widgets-dock"
import { AskPanel } from "./ask-panel"
import { estimateAskRows } from "./ask-options"
import { useDock, type DockFocusable, type DockHandle } from "./dock-host"

/** One-line args summary for the approval card message. */
export function summarizeArgs(name: string, args: Record<string, unknown>, limit = 160): string {
	let body = JSON.stringify(args)
	if (body === undefined) body = ""
	body = body.trim()
	if (body.length > limit) body = body.slice(0, limit - 1) + "…"
	return `${name} ${body}`.trim()
}

export function shortSessionId(id: string): string {
	return id.length > 8 ? id.slice(0, 8) : id
}

/** Max visual body rows on the approval card: the 80x24 Dialog pins the top at
 *  height/4 (6 rows) and the fixed frame/header/footer leave ~8 rows, so 6
 *  keeps the button row on screen with a margin. Overflow becomes a count line. */
export const APPROVAL_BODY_MAX_LINES = 6
/** Same 160-char cap as summarizeArgs: reason must not dump a whole blob. */
const APPROVAL_REASON_LIMIT = 160
const APPROVAL_REASON_MAX_ROWS = 2
const APPROVAL_SUMMARY_MAX_ROWS = 2

export function truncateReason(text: string, limit = APPROVAL_REASON_LIMIT): string {
	const trimmed = text.trim()
	return trimmed.length > limit ? trimmed.slice(0, limit - 1) + "…" : trimmed
}

/** Machine identifiers carried by the approval args — never painted as the
 *  human-readable body. */
const MACHINE_ARG_KEYS = new Set(["callId", "eventId", "reason", "childSessionId", "parentSessionId"])
/** Readable tool-call fields preferred for the summary (command/path/etc). */
const READABLE_ARG_KEYS = [
	"command",
	"file_path",
	"path",
	"pattern",
	"query",
	"url",
	"description",
	"agent",
	"agent_id",
	"prompt",
	"message",
]

/** Drop machine ids and keep the readable tool fields; undefined when the
 *  args carry nothing human (e.g. only `{callId, reason, eventId}`). */
export function readableArgsFrom(args: Record<string, unknown>): Record<string, unknown> | undefined {
	const rest: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(args)) {
		if (!MACHINE_ARG_KEYS.has(key)) rest[key] = value
	}
	if (Object.keys(rest).length === 0) return undefined
	const picked: Record<string, unknown> = {}
	for (const key of READABLE_ARG_KEYS) {
		if (key in rest) picked[key] = rest[key]
	}
	return Object.keys(picked).length > 0 ? picked : rest
}

function parseToolArgs(raw: string): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(raw)
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
		return parsed as Record<string, unknown>
	} catch {
		return undefined
	}
}

/** Main-session approval fallback: reverse-look the live tool row by callId
 *  and extract readable fields from its args JSON. The wire ask itself has no
 *  tool args, so the projection row is the only source. */
export function findToolCallArgs(
	rows: readonly SeamRow[] | undefined,
	callId: unknown,
): Record<string, unknown> | undefined {
	if (rows === undefined || typeof callId !== "string" || callId === "") return undefined
	const key = `tool:live:${callId}`
	for (let index = rows.length - 1; index >= 0; index -= 1) {
		const row = rows[index]!
		if (row.kind !== "tool" || row.key !== key) continue
		const parsed = parseToolArgs(row.args)
		if (parsed === undefined) return undefined
		const rest: Record<string, unknown> = {}
		for (const field of READABLE_ARG_KEYS) {
			if (field in parsed) rest[field] = parsed[field]
		}
		return Object.keys(rest).length > 0 ? rest : parsed
	}
	return undefined
}

/** Wrap text to display columns, splitting on newlines and grapheme widths so
 *  CJK/emoji never overflow the card width. */
export function wrapDisplayLines(text: string, width: number): string[] {
	const out: string[] = []
	for (const raw of text.split("\n")) {
		if (raw === "") {
			out.push("")
			continue
		}
		let line = ""
		let used = 0
		for (const segment of graphemes(raw)) {
			const next = stringWidth(segment)
			if (used + next > width && line !== "") {
				out.push(line)
				line = ""
				used = 0
			}
			line += segment
			used += next
		}
		out.push(line)
	}
	return out
}

/**
 * Priority-ordered body layout. The source line and fixed notes (subagent args
 * note, escalation hints) stay; the command summary keeps at least one row; the
 * reason is capped to a few rows first. Any dropped rows collapse into one
 * overflow hint line so the text fits `maxLines` and the button row stays on
 * screen.
 */
export function layoutApprovalBody(
	parts: { source: string; reason?: string; summary?: string; notes?: readonly string[] },
	width: number,
	maxLines: number = APPROVAL_BODY_MAX_LINES,
): string {
	const rowsOf = (text: string | undefined) => (text === undefined ? [] : wrapDisplayLines(text, width))
	const sourceRows = rowsOf(parts.source)
	const noteRows = (parts.notes ?? []).flatMap((note) => rowsOf(note))
	const summaryRows = rowsOf(parts.summary)
	const reasonRows = rowsOf(parts.reason)

	const out: string[] = []
	let hidden = 0
	let budget = Math.max(1, maxLines)
	const sourceTaken = sourceRows.slice(0, Math.min(1, budget))
	out.push(...sourceTaken)
	budget -= sourceTaken.length
	hidden += Math.max(0, sourceRows.length - sourceTaken.length)

	const notesTaken = noteRows.slice(0, budget)
	hidden += Math.max(0, noteRows.length - notesTaken.length)
	budget -= notesTaken.length

	let summaryTaken: string[] = []
	let reasonTaken: string[] = []
	const totalContent = summaryRows.length + reasonRows.length
	if (totalContent <= budget) {
		summaryTaken = summaryRows
		reasonTaken = reasonRows
	} else {
		// Reserve one row for the overflow hint before handing rows to content.
		const contentBudget = Math.max(0, budget - (budget >= 1 ? 1 : 0))
		let summaryMax = 0
		let reasonMax = 0
		if (summaryRows.length > 0 && reasonRows.length > 0) {
			if (contentBudget >= 1) {
				summaryMax = 1
				reasonMax = Math.min(APPROVAL_REASON_MAX_ROWS, contentBudget - 1)
				let used = summaryMax + reasonMax
				const extraSummary = Math.min(
					summaryRows.length - summaryMax,
					APPROVAL_SUMMARY_MAX_ROWS - summaryMax,
					contentBudget - used,
				)
				if (extraSummary > 0) {
					summaryMax += extraSummary
					used += extraSummary
				}
				const extraReason = Math.min(
					reasonRows.length - reasonMax,
					APPROVAL_REASON_MAX_ROWS - reasonMax,
					contentBudget - used,
				)
				if (extraReason > 0) reasonMax += extraReason
			}
		} else if (summaryRows.length > 0) {
			summaryMax = Math.min(APPROVAL_SUMMARY_MAX_ROWS, contentBudget)
		} else if (reasonRows.length > 0) {
			reasonMax = Math.min(APPROVAL_REASON_MAX_ROWS, contentBudget)
		}
		summaryTaken = summaryRows.slice(0, summaryMax)
		reasonTaken = reasonRows.slice(0, reasonMax)
		hidden += (summaryRows.length - summaryTaken.length) + (reasonRows.length - reasonTaken.length)
	}
	out.push(...reasonTaken, ...summaryTaken, ...notesTaken)
	if (hidden > 0) {
		const overflow = wrapDisplayLines(t("overlay.ask.overflowLines", { count: String(hidden) }), width)[0] ?? ""
		if (out.length >= maxLines) out.length = Math.max(0, maxLines - 1)
		out.push(overflow)
	}
	return out.slice(0, maxLines).join("\n")
}

export function ApprovalCard(props: {
	name: string
	args: Record<string, unknown>
	/** F1-A3: source identity — absent on a main-session ask. */
	childSessionId?: string
	parentSessionId?: string
	/** Resolved subagent display label accessor; read at render time so a
	 *  roster that arrives after the card mounts can still name the source.
	 *  Falls back to a short id when no row matches. */
	subagentLabel?: () => string | undefined
	/** Page projection rows, used to reverse-look a main-session tool call's
	 *  args by callId (the wire ask carries none). */
	rows?: () => readonly SeamRow[]
	/** ADR-0011: only true when the host granted escalation on this ask. */
	escalation?: boolean
	/** A6: a rebuilt card whose ask.response failed (ask/turn gone). Terminal
	 *  state — the reason is shown and the only actions acknowledge it. */
	invalidatedReason?: string
	onVerdict: (verdict: BridgeApprovalVerdict) => void
}) {
	const dimensions = useTerminalDimensions()
	const bodyWidth = () => dialogContentWidth("medium", dimensions().width)
	const invalidated = () => props.invalidatedReason !== undefined
	const isChild = () => props.childSessionId !== undefined
	const sourceText = () => {
		if (props.childSessionId === undefined) return t("overlay.ask.sourceMain")
		const label = props.subagentLabel?.()
		return label !== undefined && label !== "" ? label : shortSessionId(props.childSessionId)
	}
	const sourceLine = () => t("overlay.ask.sourceLine", { source: sourceText() })
	const reasonText = () => {
		const value = props.args.reason
		return typeof value === "string" && value.trim() !== "" ? truncateReason(value) : undefined
	}
	const summaryText = () => {
		if (isChild()) return undefined
		const direct = readableArgsFrom(props.args)
		if (direct !== undefined) return summarizeArgs(props.name, direct)
		const fromRows = findToolCallArgs(props.rows?.(), props.args.callId)
		return fromRows !== undefined ? summarizeArgs(props.name, fromRows) : undefined
	}
	const bodyMessage = () => {
		if (invalidated()) {
			return layoutApprovalBody(
				{
					source: sourceLine(),
					reason: t("overlay.ask.invalidated", { reason: props.invalidatedReason ?? "" }),
				},
				bodyWidth(),
			)
		}
		// 真机布局裁决（80 列英文帧坐实）：60 列卡内 4 按钮行可用
		// 约 54 列，放不下带短句的 a/s 标签，连 Reject/Allow 都被
		// 拦腰折断。故按钮回退为短词 always/session，大白话语义
		// 改在正文图例两行展示（只在授予 escalation 时出现）。
		const notes: string[] = []
		if (isChild()) notes.push(t("overlay.ask.childArgsNote"))
		if (props.escalation === true) notes.push(t("overlay.ask.alwaysHint"), t("overlay.ask.sessionHint"))
		return layoutApprovalBody(
			{
				source: sourceLine(),
				reason: reasonText(),
				summary: summaryText(),
				notes,
			},
			bodyWidth(),
		)
	}
	return (
		<DialogConfirm
			// Reminder marker (skin contract §1 提醒脉冲): `⚠` marks the card.
			// DialogConfirm's title is a plain string, so the PULSE (3 bright/
			// dim cycles on the marker color only) rides the ask card's
			// titleView path below; here the marker is static — pulsing it
			// needs DialogConfirm to forward a titleView (vendored file, later
			// lane).
			title={invalidated()
				? t("overlay.ask.invalidatedTitle")
				: t("overlay.ask.approvalTitle", { name: props.name })}
			message={bodyMessage()}
			label={invalidated()
				? { confirm: t("overlay.ask.invalidatedAck"), cancel: t("overlay.ask.invalidatedAck") }
				: { confirm: t("overlay.ask.allow"), cancel: t("overlay.ask.reject") }}
			onConfirm={() => props.onVerdict("allowed-once")}
			onCancel={() => props.onVerdict("rejected")}
			// Escalated behaviors are shown ONLY when granted. Their keys live in
			// the dialog's modal layer, never the page/turn-abort layers.
			extraActions={
				!invalidated() && props.escalation === true
					? [
							{
								label: t("overlay.ask.allowAlways"),
								bind: "a",
								onTrigger: () => props.onVerdict("always"),
							},
							{
								label: t("overlay.ask.allowSession"),
								bind: "s",
								onTrigger: () => props.onVerdict("session"),
							},
						]
					: undefined
			}
		/>
	)
}

/** The pulsing reminder badge (skin contract §1 提醒脉冲): the `⚠` marker
 * text dips bright→dim 3 times over ≈1.2s on the shared motion clock, then
 * rests at full color. ONLY the marker text moves — the card frame never
 * changes (no border animation, §2.3). reduced/off tiers rest immediately. */
export function ReminderBadge(): JSX.Element {
	const theme = useThemeOptional()
	const [tick, setTick] = createSignal(0)
	const startedAt = Date.now()
	const pulsing = () => motionDecorationsEnabled() && Date.now() - startedAt < SKIN_PULSE_MS
	onAnimationTick(() => (pulsing() && motionAnimationRunning() ? motionFrameRate() : undefined), () => setTick((t) => t + 1))
	const fg = () => {
		tick()
		const target = warningColor(theme)
		if (!motionDecorationsEnabled()) return target
		const bright = skinPulseBrightness(Date.now() - startedAt)
		return bright >= 1 ? target : mixSkinColor(target, theme?.background.base ?? "#000000", 1 - bright)
	}
	return (
		<text fg={fg()} flexShrink={0}>
			{"⚠ "}
		</text>
	)
}

/**
 * Mounts the controller's pending overlays: one approval card on the vendored
 * dialog stack, one ask panel in the in-flow dock. `reclaimFocus` fires after
 * each drain for the dialog path (the dock owns its own refocus).
 *
 * The ask panel drives its own keys through the single layer in
 * `ask-keys.ts`; this host owns only the slot, the id-ordered admission and
 * the queue-depth count the footer shows.
 */
export function TurnOverlayHost(props: {
	controller: TurnOverlayController
	reclaimFocus?: () => void
	/** Resolve a subagent display label for a `childSessionId` (the page reads
	 *  the seam's subagent roster); absent → the card falls back to a short id. */
	subagentLabel?: (childSessionId: string) => string | undefined
	/** Page projection rows for main-session tool-arg reverse lookup. */
	rows?: () => readonly SeamRow[]
}) {
	const dialog = useDialog()
	const dock = useDock()
	// Admission gate (spec §2, ADR-0008): the dock is an IN-FLOW surface. An
	// in-flow surface must never push its ownership frame above an
	// absolutely-positioned overlay — the dock would take the renderer focus
	// underneath a scrim the user cannot see past, and its Esc ladder would
	// silently decline the batch while the visible dialog/panel stays
	// unclosable. So a new ask waits while any overlay owns the keyboard;
	// reading `pageOwns()` inside the admission effect tracks the ownership
	// stack, so admission re-evaluates the moment ownership returns to the page.
	const pageOwns = useIsPageOwner()
	const [version, setVersion] = createSignal(0)
	onMount(() => {
		const unsubscribe = props.controller.subscribe(() => setVersion((value) => value + 1))
		onCleanup(unsubscribe)
	})
	// ADR-0011: the seam consumes ask.cancel / ask.settled / turn-end inside
	// itself and exposes only a READ-ONLY pendingAsks() snapshot. Poll ONLY
	// while an ask or approval card is active so idle sessions incur 0 timers.
	createEffect(() => {
		version()
		const hasPending =
			props.controller.pendingAsk !== undefined || props.controller.pendingApproval !== undefined
		if (!hasPending) return
		const timer = setInterval(() => props.controller.syncPendingAsks(), 200)
		onCleanup(() => clearInterval(timer))
	})
	// Approval path only: the DialogProvider's own refocus runs at 1 ms; we
	// check at 3 ms. The dock does NOT use this timer (spec §10).
	props.controller.onIdle(() => {
		setTimeout(() => props.reclaimFocus?.(), 3)
	})

	/** The ask panel's focus resolver, registered by the mounted body. */
	let panelFocus: (() => DockFocusable | undefined) | undefined
	let askHandle: DockHandle | undefined
	let askId: number | undefined
	let shown: string | undefined

	function closeAsk(): void {
		askHandle?.close()
		askHandle = undefined
		askId = undefined
	}

	// Diff by overlay descriptor: `dialog.replace` mutates the tracked stack,
	// so an effect reading it re-triggers itself and remounts the card every
	// frame (keymap layers churn, dispatch dies). Only act when the SHOWN
	// overlay actually changed. Each dialog entry's `onClose` settles only if
	// its overlay is still the shown one, so replace-over never settles the
	// NEW head by proxy.
	createEffect(() => {
		version()
		const approval = props.controller.pendingApproval
		const ask = props.controller.pendingAsk
		// An ask already on screen holds the slot until it settles: closing the
		// dock to open a dialog would refocus the composer under that dialog.
		// A pending approval still preempts an ask that has NOT opened yet (the
		// shipped serialization — the two surfaces never coexist).
		const askShowing = askHandle !== undefined && ask !== undefined && askId === ask.id
		const pageOwned = pageOwns()
		const approvalWins = approval !== undefined && !askShowing
		// Ask admission: an ask already on screen keeps the slot until it
		// settles; a NEW ask opens only while the page owns the keyboard
		// (nothing above the page frame). Otherwise it stays queued in the
		// controller — the effect re-runs on the ownership change.
		const askAdmitted = ask !== undefined && (askShowing || pageOwned)
		// Ask batches reach this point in request-id order: `pendingAsk` is the
		// head of the controller's FIFO ask queue (spec §7).
		const key = approvalWins ? `approval:${approval.id}` : askAdmitted ? `ask:${ask.id}` : ""
		if (key === shown) return
		const previousKey = shown
		shown = key
		// A settlement that did NOT come through the card's own buttons (host
		// cancel, turn end, snapshot sync) settles the controller but leaves the
		// rendered card on the dialog stack. Clear it ONLY when our card is still
		// the top entry — never a page dialog the page opened in the meantime.
		if (previousKey?.startsWith("approval:") === true && dialog.stack.at(-1)?.key === previousKey) {
			dialog.clear()
		}

		if (approvalWins) {
			// Approval wins the slot (today's serialization). The ask stays
			// queued in the controller and reopens when the approval settles.
			closeAsk()
			const atOpen = key
			const approvalId = approval.id
			try {
				dialog.replace(
					() => (
						<ApprovalCard
							name={approval.name}
							args={approval.args}
							childSessionId={approval.childSessionId}
							parentSessionId={approval.parentSessionId}
							subagentLabel={
								approval.childSessionId !== undefined
									? () => props.subagentLabel?.(approval.childSessionId!)
									: undefined
							}
							rows={props.rows}
							escalation={approval.escalation}
							invalidatedReason={approval.invalidatedReason}
							onVerdict={(verdict) => {
								switch (verdict) {
									case "allowed-once":
										props.controller.confirmApproval()
										break
									case "always":
										props.controller.approveAlways()
										break
									case "session":
										props.controller.approveSession()
										break
									default:
										props.controller.rejectApproval()
								}
							}}
						/>
					),
					() => {
						// Only settle a card that is STILL shown and STILL pending.
						// Confirming card N clears the dialog stack; without the
						// pending-id guard its onClose would reject card N+1.
						if (shown === atOpen && props.controller.pendingApproval?.id === approvalId) {
							props.controller.rejectApproval()
						}
					},
					{ key, tone: "warning", backdrop: "none" },
				)
			} catch {
				// Render failure is fail-closed: no dangling onApprove waiter,
				// never an implicit allow.
				props.controller.rejectApproval()
			}
			return
		}

		if (ask !== undefined && askAdmitted) {
			if (askHandle !== undefined && askId === ask.id) return
			// A new head (or the first one). The dock slot is REUSED: open the
			// next request first, then settle the previous one, so the queue
			// never empties (no frame pop/push churn, and the composer is not
			// refocused between two interactions — spec §7 hand-off, §10).
			const previous = askHandle
			askId = ask.id
			askHandle = dock.open(
				(ctx) => (
					<AskPanel
						controller={props.controller}
						width={ctx.width}
						// Pending interactions behind this batch: every approval plus
						// the asks queued behind the shown head (spec §7).
						queued={() =>
							Math.max(0, props.controller.pendingAskCount + props.controller.pendingApprovalCount - 1)
						}
						onFocusTarget={(resolve) => {
							panelFocus = resolve
						}}
					/>
				),
				{
					kind: "ask",
					contentRows: estimateAskRows(ask),
					focusRef: () => panelFocus?.(),
					overflowLabel: (hidden) => t("overlay.ask.overflow", { count: hidden }),
				},
			)
			previous?.close()
			return
		}

		// No overlay left: release the dock seat. The trailing `dialog.clear()`
		// is gone (spec §7): with approval and ask off the dialog stack it
		// would close whatever dialog the page itself opened.
		closeAsk()
	})
	onCleanup(closeAsk)
	// The overlays render through the dialog stack (approval) and the dock
	// (ask), not this slot.
	return <Show when={false}>{null}</Show>
}

/** Register both surfaces on a seam: approval routes through the view's
 * turn callbacks, ask through the seam's ask provider. A bridge seam also
 * exposes the read-only `pendingAsks()` snapshot — attaching it lets the card
 * stack sync with host cancellations / turn end / reconnect (ADR-0011). */
export function registerTurnOverlays(seam: {
	registerAskProvider(onAsk: (questions: SeamAskQuestion[]) => Promise<SeamAskPick[]>): void
	pendingAsks?: () => readonly BridgeAskSnapshot[]
	onSessionEvent?: (listener: (event: SeamSessionEvent) => void) => () => void
}, controller: TurnOverlayController, options?: {
	/**
	 * RM-2b V3: localized reason painted on every pending card when `bridge.dead`
	 * arrives (bridge process death kills every ask inside it — no snapshot can
	 * be rebuilt across a dead process). A function receives the dead-cause
	 * details so the page can append stage/code/signal. Omit for non-bridge seams.
	 */
	deadReason?: string | ((details: unknown) => string)
}): void {
	if (typeof seam.pendingAsks === "function") {
		const read = seam.pendingAsks.bind(seam)
		controller.attachPendingAsks(() => read() ?? [])
	}
	// A6: the bridge seam publishes `bridge.ask.invalidated` when a rebuilt
	// card's ask.response fails because the ask/turn is gone. Paint a terminal
	// "已失效" card with the reason instead of letting it vanish silently.
	// RM-2b V3: `bridge.dead` invalidates EVERY pending card at once (terminal,
	// not silent) with a localized connection-lost reason.
	if (typeof seam.onSessionEvent === "function") {
		seam.onSessionEvent((event) => {
			if (event.type === "bridge.dead") {
				const configured = options?.deadReason
				if (configured === undefined) return
				const reason = typeof configured === "function" ? configured(event.details) : configured
				if (reason !== "") controller.invalidateAll(reason)
				return
			}
			if (event.type !== "bridge.ask.invalidated") return
			const details = event.details as { eventId?: unknown; reason?: unknown }
			if (typeof details?.eventId !== "string") return
			controller.invalidateAsk(details.eventId, typeof details.reason === "string" ? details.reason : "")
		})
	}
	seam.registerAskProvider((questions) => controller.answer(questions))
}
