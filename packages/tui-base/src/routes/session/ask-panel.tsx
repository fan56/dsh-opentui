/**
 * AskPanel — the ask-user surface BODY, rendered inside the in-flow dock at
 * the composer seat (`docs/ask-user-panel-spec.md`, ADR-0008).
 *
 * Designed specifically for OpenTUI + Yoga Flexbox:
 * - Rounded card container (`border={true}` `borderStyle="rounded"`) with
 *   layered theme-adaptive surfaces via `resolveCardPalette`.
 * - Header bar with solid `ASK` pill badge, step indicator, optional eyebrow,
 *   multi-select tag, and right-aligned tab progress strip (`1 ✓ · [2] · 3`).
 * - Clear full-width wrapped question prompt & optional detail text.
 * - Numbered option rows with glyph state (`●`/`○` single, `■`/`□` multi),
 *   aligned labels, `[Recommended]` badges, and wrapped descriptions.
 * - Multi-select trailing action row (`⏎ Next question` / `⏎ Review answers`)
 *   and resident recessed custom-input row (`✎ <input>`) with safe ↑/↓/Esc
 *   release and echo-guarded `onInput`.
 * - Mandatory final review & confirmation view (`Review answers`) with honest
 *   `✓` / `○` completion icons, pre-focused `⏎ Submit answers` row, and
 *   explicit Esc/← back-navigation.
 */
import { createEffect, createMemo, createSignal, Index, on, onCleanup, onMount, Show, type Accessor, type JSX } from "solid-js"
import type { InputRenderable, Renderable } from "@opentui/core"
import type { SeamAskOption } from "../../seams/session"
import { t } from "../../i18n"
import { useThemeOptional } from "../../context/theme"
import { useCursorStyle } from "../../config"
import { warningColor } from "../../skin/semantic"
import { askNeedsReview, askTabStrip, hasReviewRow, reviewRowIntent, splitRecommended } from "./ask-options"
import { resolveCardPalette } from "./orchestrator-cards"
import type { PendingAsk, TurnOverlayController } from "./turn-overlay-controller"
import { useAskKeys } from "./ask-keys"
import { useDock, type DockFocusable } from "./dock-host"
import { stringWidth } from "../../util/string-width"

/** panel-kit's compact threshold (`panel-kit/src/panel.tsx:57-61`): below it
 * the Recommended badge drops to its own continuation line and the tab strip
 * moves below the header bar. */
export const ASK_COMPACT_COLUMNS = 64

/** Inner horizontal padding inside the rounded card border. */
const INNER_PAD = 1

/** The cursor marker's cell width (`› ` or the blank equivalent). */
const CURSOR_CELLS = 2

/** The selection-state cell width (`● `, `○ `, `■ `, `□ `). Always present on
 * option rows so numbers align across single- and multi-select questions. */
const STATE_CELLS = 2

/** Fixed gap between an option label and its Recommended badge. */
const BADGE_GAP = 2

export interface AskPanelProps {
	controller: TurnOverlayController
	/** Live dock width (full terminal columns — the dock is full width). */
	width: Accessor<number>
	/** Registers the panel's focus resolver with the host. */
	onFocusTarget?: (resolve: (() => DockFocusable | undefined) | undefined) => void
	/** Pending interactions behind this batch (approvals + asks). */
	queued?: () => number
}

interface ScrollTarget {
	scrollChildIntoView(child: Renderable | string, options?: { align?: "start" | "center" | "end" | "nearest" }): void
}

/** The resolve target the dock host focuses on open / head change. */
function resolveFocus(
	ask: PendingAsk | undefined,
	list: Renderable | undefined,
	input: InputRenderable | undefined,
	reviewList: Renderable | undefined,
): DockFocusable | undefined {
	if (ask === undefined) return undefined
	if (ask.phase === "input") return input
	if (ask.phase === "review") return reviewList ?? list ?? input
	return list ?? input
}

/** Nearest ancestor that can scroll a child into view. */
function nearestScroller(node: Renderable | undefined): ScrollTarget | undefined {
	let current: Renderable | null | undefined = node
	while (current !== null && current !== undefined) {
		const candidate = current as unknown as Partial<ScrollTarget>
		if (typeof candidate.scrollChildIntoView === "function") return current as unknown as ScrollTarget
		current = (current as unknown as { parent: Renderable | null }).parent
	}
	return undefined
}

export function AskPanel(props: AskPanelProps): JSX.Element {
	const theme = useThemeOptional()
	const dock = useDock()
	let configCursorStyle: (() => { style?: string; blinking?: boolean }) | undefined
	try {
		configCursorStyle = useCursorStyle()
	} catch {
		configCursorStyle = undefined
	}
	const [version, setVersion] = createSignal(0)
	onMount(() => {
		const unsubscribe = props.controller.subscribe(() => setVersion((value) => value + 1))
		onCleanup(unsubscribe)
	})

	const ask = (): PendingAsk | undefined => {
		version()
		return props.controller.pendingAsk
	}
	const questions = () => ask()?.questions ?? []
	const question = () => {
		const batch = ask()
		return batch?.questions[batch.index]
	}
	const index = () => ask()?.index ?? 0
	const phase = () => ask()?.phase ?? "questions"
	const phaseOf = (): "options" | "input" | "review" => {
		if (phase() === "review") return "review"
		return phase() === "input" ? "input" : "options"
	}
	const picks = () => {
		const batch = ask()
		return batch ? (batch.picks[batch.index] ?? []) : []
	}
	const cursor = () => {
		const batch = ask()
		return batch ? (batch.cursors[batch.index] ?? 0) : 0
	}
	const listCursor = () => {
		const batch = ask()
		return batch ? (batch.listCursors[batch.index] ?? 0) : 0
	}
	const markedRow = () => (phaseOf() === "input" ? listCursor() : cursor())
	const reviewCursor = () => ask()?.reviewCursor ?? questions().length
	const multi = () => question()?.multiSelect === true
	const compact = () => props.width() < ASK_COMPACT_COLUMNS
	const availableWidth = () => Math.max(10, props.width() - 2)
	const needsReview = () => askNeedsReview(questions())
	const eyebrow = (): string | undefined => {
		if (phaseOf() === "review") return undefined
		const current = question()
		if (current?.header === undefined || current.header === current.prompt) return undefined
		return current.header
	}

	// Theme & layered card palette
	const muted = () => theme?.text.muted ?? "#9aa5ce"
	const faint = () => theme?.text.faint ?? "#565f89"
	const base = () => theme?.text.base ?? "#e6e6e6"
	const accent = () => theme?.hue.interactive[500] ?? "#7aa2f7"
	const success = () => theme?.text.feedback.success.base ?? "#9ece6a"
	const currentBg = () => theme?.background.action.primary.focused
	const currentFg = () => theme?.text.action.primary.focused ?? accent()
	const accentTone = () => warningColor(theme)
	const palette = createMemo(() => resolveCardPalette(accentTone(), theme))

	const cursorShape = () => {
		try {
			return configCursorStyle?.()?.style as never
		} catch {
			return undefined
		}
	}

	let listEl: Renderable | undefined
	let reviewListEl: Renderable | undefined
	let reviewSubmitEl: Renderable | undefined
	let inputEl: InputRenderable | undefined
	let inlineRowEl: Renderable | undefined

	useAskKeys({ controller: props.controller, input: () => inputEl })

	const queuedCount = () => {
		version()
		return props.queued?.() ?? dock.queueDepth()
	}

	props.onFocusTarget?.(() => resolveFocus(ask(), listEl, inputEl, reviewListEl))

	function revealRow(row: Renderable | undefined): void {
		if (row === undefined || row.isDestroyed) return
		const scroller = nearestScroller(row)
		if (scroller === undefined) return
		scroller.scrollChildIntoView(row, { align: "nearest" })
	}

	function focusInputRow(): void {
		const input = inputEl
		if (input === undefined || input.isDestroyed) return
		input.focus()
		revealRow(inlineRowEl)
	}

	function focusBox(target: () => Renderable | undefined): void {
		const apply = () => {
			const node = target()
			if (node !== undefined && !node.isDestroyed) node.focus()
		}
		if (target() !== undefined && !target()!.isDestroyed) apply()
		else queueMicrotask(apply)
	}

	createEffect(
		on(
			() => phase(),
			(next) => {
				if (next === "input") {
					focusInputRow()
					return
				}
				if (next === "review") {
					focusBox(() => reviewListEl)
					return
				}
				focusBox(() => listEl)
			},
		),
	)
	createEffect(on(() => index(), () => (phase() === "input" ? focusInputRow() : undefined), { defer: true }))
	createEffect(
		on([() => index(), cursor, () => phaseOf()], () => {
			if (phaseOf() !== "options") return
			revealRow(listEl?.getChildren()[cursor()] as Renderable | undefined)
		}),
	)
	createEffect(
		on([() => phaseOf(), reviewCursor], () => {
			if (phaseOf() !== "review") return
			const target = reviewSubmitActive()
				? reviewSubmitEl
				: (reviewListEl?.getChildren()[reviewCursor()] as Renderable | undefined)
			revealRow(target)
		}),
	)

	// --- row model -------------------------------------------------------

	interface OptionRowModel {
		option: SeamAskOption
		number: number
		selected: boolean
	}

	const optionRows = (): OptionRowModel[] =>
		(question()?.options ?? []).map((option, position) => ({
			option,
			number: position + 1,
			selected: picks().includes(option.label),
		}))

	const labelColumn = (row: OptionRowModel): number =>
		INNER_PAD + CURSOR_CELLS + STATE_CELLS + `${row.number}. `.length

	const actionRowLabel = () =>
		index() < questions().length - 1 && ask()?.editingFromReview !== true
			? t("overlay.ask.nextRow")
			: t("overlay.ask.reviewRow")

	// --- review helpers --------------------------------------------------

	const answerText = (qi: number): string => {
		const batch = ask()
		if (!batch) return ""
		const custom = batch.customs[qi]
		if (custom !== undefined && custom !== "") return custom
		return (batch.picks[qi] ?? []).map((label) => splitRecommended(label).label).join(", ")
	}

	const answeredCount = (): number => {
		const list = questions()
		let count = 0
		for (let qi = 0; qi < list.length; qi += 1) {
			if (answerText(qi) !== "") count += 1
		}
		return count
	}

	const reviewRowActive = (qi: number) => reviewCursor() === qi
	const reviewSubmitActive = () => reviewRowIntent(reviewCursor(), questions().length).kind === "submit"

	// --- footer ----------------------------------------------------------

	const footerHint = (): string => {
		if (phaseOf() === "review") {
			const key = reviewSubmitActive() ? "overlay.ask.footer.reviewSubmit" : "overlay.ask.footer.review"
			return t(key, { esc: t("overlay.ask.esc.review") })
		}
		if (phaseOf() === "input") {
			const escKey =
				question()?.options.length === 0
					? ask()?.editingFromReview === true
						? "overlay.ask.esc.review"
						: index() > 0
							? "overlay.ask.esc.prevQuestion"
							: "overlay.ask.esc.decline"
					: "overlay.ask.esc.back"
			return t("overlay.ask.footer.input", { esc: t(escKey) })
		}
		const escKey =
			ask()?.editingFromReview === true
				? "overlay.ask.esc.review"
				: questions().length > 1 && index() > 0
					? "overlay.ask.esc.prevQuestion"
					: "overlay.ask.esc.decline"
		return t(multi() ? "overlay.ask.footer.multi" : "overlay.ask.footer.options", { esc: t(escKey) })
	}

	const tabStripText = () =>
		askTabStrip(questions(), ask()?.picks ?? [], phaseOf() === "review" ? -1 : index(), ask()?.customs)

	// --- render ----------------------------------------------------------

	return (
		<box
			flexDirection="column"
			width="100%"
			flexShrink={0}
			border={true}
			borderStyle="rounded"
			borderColor={accentTone()}
			backgroundColor={palette().cardBg}
		>
			{/* Header bar: solid ASK pill + step/context + tab strip */}
			<box
				width="100%"
				flexShrink={0}
				backgroundColor={palette().headerBg}
				paddingLeft={INNER_PAD}
				paddingRight={INNER_PAD}
				flexDirection="row"
				justifyContent="space-between"
				alignItems="center"
			>
				<box flexDirection="row" gap={1} flexShrink={1}>
					<text wrapMode="none">
						<span style={{ fg: palette().pillFg, bg: palette().pillBg }}>
							<b>{` ${t("overlay.ask.badge")} `}</b>
						</span>
					</text>
					<Show
						when={phaseOf() === "review"}
						fallback={
							<>
								<Show when={questions().length >= 2}>
									<text fg={base()} wrapMode="none">
										<b>{t("overlay.ask.step", { current: index() + 1, total: questions().length })}</b>
									</text>
								</Show>
								<Show when={eyebrow()}>
									{(header) => (
										<text fg={muted()} wrapMode="none">
											{questions().length >= 2 ? `· ${header()}` : header()}
										</text>
									)}
								</Show>
								<Show when={multi()}>
									<text fg={accent()} wrapMode="none">
										{`[${t("overlay.ask.multiTag")}]`}
									</text>
								</Show>
							</>
						}
					>
						<text fg={base()} wrapMode="none">
							<b>{t("overlay.ask.reviewTitle")}</b>
						</text>
						<text fg={muted()} wrapMode="none">
							{t("overlay.ask.reviewProgress", { answered: answeredCount(), total: questions().length })}
						</text>
					</Show>
				</box>
				<Show when={questions().length >= 2 && !compact()}>
					<text fg={muted()} wrapMode="none">
						{tabStripText()}
					</text>
				</Show>
			</box>

			{/* Compact tab strip on narrow terminals */}
			<Show when={questions().length >= 2 && compact()}>
				<box paddingLeft={INNER_PAD} paddingRight={INNER_PAD}>
					<text fg={muted()} wrapMode="none">
						{tabStripText()}
					</text>
				</box>
			</Show>

			<Show
				when={phaseOf() === "review"}
				fallback={
					<box flexDirection="column" width="100%" flexShrink={0}>
						{/* Question prompt & optional detail */}
						<box paddingLeft={INNER_PAD} paddingRight={INNER_PAD} flexDirection="column">
							<text fg={base()} wrapMode="word">
								<b>{question()?.prompt ?? ""}</b>
							</text>
							<Show when={question()?.detail}>
								{(detail) => (
									<text fg={muted()} wrapMode="word">
										{detail()}
									</text>
								)}
							</Show>
						</box>

						{/* Option rows + multi-select advance row */}
						<box
							ref={(value: Renderable) => {
								listEl = value
							}}
							flexDirection="column"
							width="100%"
							flexShrink={0}
							focusable={true}
						>
							<Index each={optionRows()}>
								{(row, position) => (
									<OptionRow
										row={row}
										cursor={() => phaseOf() !== "input" && position === cursor()}
										marked={() => position === markedRow()}
										multi={() => multi()}
										compact={() => compact()}
										availableWidth={() => availableWidth()}
										labelColumn={() => labelColumn(row())}
									/>
								)}
							</Index>
							<Show when={question() !== undefined && hasReviewRow(question()!, needsReview())}>
								<box
									flexDirection="row"
									width="100%"
									flexShrink={0}
									paddingLeft={INNER_PAD}
									paddingRight={INNER_PAD}
									backgroundColor={phaseOf() !== "input" && markedRow() === (question()?.options.length ?? 0) ? currentBg() : undefined}
								>
									<text fg={phaseOf() !== "input" && markedRow() === (question()?.options.length ?? 0) ? currentFg() : faint()}>
										{markedRow() === (question()?.options.length ?? 0) ? "› " : "  "}
									</text>
									<text
										fg={phaseOf() !== "input" && markedRow() === (question()?.options.length ?? 0) ? currentFg() : accent()}
										wrapMode="word"
									>
										{actionRowLabel()}
									</text>
								</box>
							</Show>
						</box>

						{/* Resident custom free-text input row */}
						<box
							ref={(value: Renderable) => {
								inlineRowEl = value
							}}
							flexDirection="row"
							width="100%"
							flexShrink={0}
							paddingLeft={INNER_PAD}
							paddingRight={INNER_PAD}
							backgroundColor={phaseOf() === "input" ? currentBg() : palette().insetBg}
							onMouseDown={() => props.controller.focusInput()}
						>
							<text fg={phaseOf() === "input" ? currentFg() : muted()}>
								{phaseOf() === "input" ? "› " : "  "}
							</text>
							<text fg={phaseOf() === "input" ? currentFg() : muted()}>{"✎ "}</text>
							<input
								ref={(value: InputRenderable) => {
									inputEl = value
								}}
								flexGrow={1}
								value={props.controller.inlineText}
								placeholder={t("overlay.ask.inputPlaceholder")}
								placeholderColor={muted()}
								textColor={base()}
								focusedTextColor={currentFg()}
								cursorColor={phaseOf() === "input" ? currentFg() : accent()}
								cursorStyle={cursorShape()}
								onInput={(value: string) => {
									// Ignore programmatic controlled-value echoes when not in input phase.
									if (props.controller.pendingAsk?.phase !== "input") return
									props.controller.setInlineText(value)
								}}
								onSubmit={() => props.controller.commitCustom()}
							/>
						</box>
					</box>
				}
			>
				{/* Review & confirmation page */}
				<box flexDirection="column" width="100%" flexShrink={0}>
					<box
						ref={(value: Renderable) => {
							reviewListEl = value
						}}
						flexDirection="column"
						width="100%"
						flexShrink={0}
						focusable={true}
					>
						<Index each={questions()}>
							{(item, qi) => (
								<box flexDirection="column" width="100%" flexShrink={0}>
									<box
										flexDirection="row"
										width="100%"
										flexShrink={0}
										paddingLeft={INNER_PAD}
										paddingRight={INNER_PAD}
										backgroundColor={reviewRowActive(qi) ? currentBg() : undefined}
									>
										<text fg={reviewRowActive(qi) ? currentFg() : accent()}>
											{reviewRowActive(qi) ? "› " : "  "}
										</text>
										<text fg={reviewRowActive(qi) ? currentFg() : answerText(qi) !== "" ? success() : faint()}>
											{answerText(qi) !== "" ? "✓ " : "○ "}
										</text>
										<text fg={reviewRowActive(qi) ? currentFg() : faint()}>{`${qi + 1}. `}</text>
										<text fg={reviewRowActive(qi) ? currentFg() : base()} wrapMode="word" flexGrow={1}>
											{item().prompt}
										</text>
									</box>
									<box paddingLeft={INNER_PAD + CURSOR_CELLS + STATE_CELLS} paddingRight={INNER_PAD}>
										<text fg={answerText(qi) !== "" ? accent() : faint()} wrapMode="word">
											{`→ ${answerText(qi) !== "" ? answerText(qi) : t("overlay.ask.unanswered")}`}
										</text>
									</box>
								</box>
							)}
						</Index>
					</box>
					<box
						ref={(value: Renderable) => {
							reviewSubmitEl = value
						}}
						flexDirection="row"
						width="100%"
						flexShrink={0}
						border={["top"]}
						borderStyle="single"
						borderColor={palette().divider}
						paddingLeft={INNER_PAD}
						paddingRight={INNER_PAD}
						backgroundColor={reviewSubmitActive() ? currentBg() : palette().insetBg}
					>
						<text fg={reviewSubmitActive() ? currentFg() : accent()}>
							{reviewSubmitActive() ? "› " : "  "}
						</text>
						<text fg={reviewSubmitActive() ? currentFg() : base()} wrapMode="none">
							<b>{t("overlay.ask.submitRow")}</b>
						</text>
					</box>
				</box>
			</Show>

			{/* Footer hint + pending queue count */}
			<box
				flexDirection="row"
				width="100%"
				flexShrink={0}
				justifyContent="space-between"
				border={["top"]}
				borderStyle="single"
				borderColor={palette().divider}
				paddingLeft={INNER_PAD}
				paddingRight={INNER_PAD}
			>
				<text fg={muted()} wrapMode="none">
					{footerHint()}
				</text>
				<Show when={queuedCount() > 0}>
					<text fg={muted()} wrapMode="none">
						{t("overlay.ask.queued", { count: queuedCount() })}
					</text>
				</Show>
			</box>
		</box>
	)
}

function OptionRow(props: {
	row: Accessor<{ option: SeamAskOption; number: number; selected: boolean }>
	cursor: Accessor<boolean>
	marked: Accessor<boolean>
	multi: Accessor<boolean>
	compact: Accessor<boolean>
	availableWidth: Accessor<number>
	labelColumn: Accessor<number>
}): JSX.Element {
	const theme = useThemeOptional()
	const muted = () => theme?.text.muted ?? "#9aa5ce"
	const faint = () => theme?.text.faint ?? "#565f89"
	const base = () => theme?.text.base ?? "#e6e6e6"
	const accent = () => theme?.hue.interactive[500] ?? "#7aa2f7"
	const success = () => theme?.text.feedback.success.base ?? "#9ece6a"
	const currentBg = () => theme?.background.action.primary.focused
	const currentFg = () => theme?.text.action.primary.focused ?? accent()
	const label = () => splitRecommended(props.row().option.label)
	const number = () => `${props.row().number}. `
	const badge = () => `[${t("overlay.ask.recommended")}]`
	const stateGlyph = () => {
		if (props.multi()) return props.row().selected ? "■ " : "□ "
		return props.row().selected ? "● " : "○ "
	}
	const stateColor = () => {
		if (props.cursor()) return currentFg()
		return props.row().selected ? success() : faint()
	}
	const badgeInline = (): boolean => {
		if (!label().recommended || props.compact()) return false
		const used = props.labelColumn() + stringWidth(label().label) + BADGE_GAP + stringWidth(badge())
		return used <= props.availableWidth()
	}
	const labelColor = () => (props.cursor() ? currentFg() : base())

	return (
		<box flexDirection="column" width="100%" flexShrink={0}>
			<box
				flexDirection="row"
				width="100%"
				flexShrink={0}
				paddingLeft={INNER_PAD}
				paddingRight={INNER_PAD}
				backgroundColor={props.cursor() ? currentBg() : undefined}
			>
				<text fg={props.cursor() ? currentFg() : faint()}>{props.marked() ? "› " : "  "}</text>
				<text fg={stateColor()}>{stateGlyph()}</text>
				<text fg={props.cursor() ? currentFg() : faint()}>{number()}</text>
				<text fg={labelColor()} wrapMode="word" flexGrow={badgeInline() ? 0 : 1}>
					{label().label}
				</text>
				<Show when={badgeInline()}>
					<text fg={props.cursor() ? currentFg() : success()}>{`  ${badge()}`}</text>
				</Show>
			</box>
			<Show when={label().recommended && !badgeInline()}>
				<box paddingLeft={props.labelColumn()} paddingRight={INNER_PAD}>
					<text fg={success()} wrapMode="none">
						{badge()}
					</text>
				</box>
			</Show>
			<Show when={props.row().option.description}>
				{(description) => (
					<box paddingLeft={props.labelColumn()} paddingRight={INNER_PAD}>
						<text fg={muted()} wrapMode="word">
							{description()}
						</text>
					</box>
				)}
			</Show>
		</box>
	)
}
