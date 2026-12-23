/**
 * /btw side-question overlay (feature batch F3) — the tui-base session-route
 * face over the shell facade's `btwAsk` (remote-btw.ts second-session flow;
 * interaction shape ported from dsh-tui-pi's btw.ts + btw-overlay.ts).
 *
 * Split (same as the reference): the controller is renderer-free and
 * unit-testable; the panel is pure rendering; the opener is the dialog-stack
 * glue. Concurrency: at most one side call runs (the facade rejects a second
 * concurrent btwAsk); further submits queue behind it (bounded). The main
 * line is never touched — btwAsk rides a throwaway session, so a mid-turn
 * submit queues/streams alongside without interrupting the main stream.
 * Esc closes through the vendored dialog stack's onClose (the focus law the
 * rest of the overlay family uses) — closing never stops the run; the
 * settled answer lands in the Last-btw slot, reviewable via bare `/btw`.
 */
import { Match, Show, Switch, createSignal } from "solid-js"
import type { JSX } from "solid-js"
import { useRenderer } from "@opentui/solid"
import { SyntaxStyle } from "@opentui/core"
import { createSyntaxStyleMemo, useThemeOptional, useThemesOptional } from "../../context/theme"
import { DialogPrompt } from "../../ui/dialog-prompt"
import { t } from "../../i18n"

/** One side-call exchange: streaming while the answer grows, then settled
 * (or error — the facade resolves turn-level failures as `error: …` text). */
export interface BtwRunState {
	question: string
	answer: string
	status: "streaming" | "settled" | "error"
}

/** The SessionSeam.btwAsk slice the controller needs (structural). */
export type BtwAskFn = (
	question: string,
	snapshot: string[],
	onDelta: (full: string) => void,
) => Promise<string>

/**
 * 025-w2-1 — map a side-session failure code to the honest locale degrade text.
 * Unknown/codes we do not own fall back to the raw `error: …` message so the
 * generic-Error contract (and existing overlay tests) is unchanged.
 */
export function btwDegradeText(code: unknown): string | undefined {
  if (code === "UNSUPPORTED" || code === "SIDE_SESSION_UNAVAILABLE") return `error: ${t("command.btw.noModel")}`
  if (code === "SIDE_SESSION_NO_ANSWER") return `error: ${t("command.btw.noAnswer")}`
  if (code === "SIDE_SESSION_BUSY") return `error: ${t("command.btw.busy")}`
  if (code === "SIDE_SESSION_FAILED" || code === "SIDE_SESSION_PROMPT_REJECTED") return `error: ${t("command.btw.failed")}`
  return undefined
}

/** Max queued questions behind a running side call (reference parity: bounded). */
export const BTW_QUEUE_CAPACITY = 3

/** Snapshot sizing (remote-btw host-session parity: recent context only). */
export const BTW_SNAPSHOT_ROWS = 6
export const BTW_SNAPSHOT_ROW_CHARS = 1000

/**
 * Renderer-free controller: submit/queue/settle state machine over Solid
 * signals. `close()` only hides the overlay — the run continues and its
 * result still lands in the Last-btw slot (reference Esc contract).
 */
export class BtwController {
	#ask: BtwAskFn
	#snapshot: () => Promise<string[]>
	#capacity: number
	#run = createSignal<BtwRunState | undefined>(undefined)
	#last = createSignal<BtwRunState | undefined>(undefined)
	#queue = createSignal<string[]>([])
	#visible = createSignal(false)

	constructor(deps: { ask: BtwAskFn; snapshot: () => Promise<string[]>; capacity?: number }) {
		this.#ask = deps.ask
		this.#snapshot = deps.snapshot
		this.#capacity = deps.capacity ?? BTW_QUEUE_CAPACITY
	}

	/** The live run, if any. */
	run(): BtwRunState | undefined {
		return this.#run[0]()
	}
	/** The most recent settled exchange (bare /btw review slot). */
	last(): BtwRunState | undefined {
		return this.#last[0]()
	}
	/** Queued questions behind the live run. */
	queueDepth(): number {
		return this.#queue[0]().length
	}
	/** Overlay visibility (open/esc state — orthogonal to the run). */
	visible(): boolean {
		return this.#visible[0]()
	}
	/** A side call is in flight (streaming or queued behind one). */
	get busy(): boolean {
		return this.run()?.status === "streaming" || this.queueDepth() > 0
	}

	/**
	 * Submit a question: starts the side call, or queues it behind the live
	 * run, or rejects when the queue is full. Never throws.
	 */
	submit(question: string): "started" | "queued" | "full" {
		const text = question.trim()
		if (text === "") return "full"
		if (this.run()?.status === "streaming") {
			const queue = this.#queue[0]()
			if (queue.length >= this.#capacity) return "full"
			this.#queue[1]([...queue, text])
			return "queued"
		}
		this.#start(text)
		return "started"
	}

	/** Esc-equivalent: hide the overlay; the run is unaffected. */
	close(): void {
		this.#visible[1](false)
	}

	/** Mark the overlay shown (the opener calls this after dialog.replace). */
	markVisible(): void {
		this.#visible[1](true)
	}

	/** Drop the queue (main-line disruption parity); the live run's own
	 * 120s facade timeout settles it — nothing to abort from here. */
	dropQueue(): void {
		this.#queue[1]([])
	}

	#start(question: string): void {
		const runState: BtwRunState = { question, answer: "", status: "streaming" }
		this.#run[1](runState)
		void this.#snapshot()
			.catch(() => [] as string[])
			.then((snapshot) =>
				this.#ask(question, snapshot, (full) => {
					this.#run[1]((prev) => (prev === undefined ? prev : { ...prev, answer: full }))
				}),
			)
			.then((answer) => {
				this.#settle(answer.startsWith("error:") ? "error" : "settled", answer)
			})
			.catch((error: unknown) => {
				const code = error !== null && typeof error === "object" ? (error as { code?: unknown }).code : undefined
				const degrade = btwDegradeText(code)
				this.#settle("error", degrade ?? `error: ${error instanceof Error ? error.message : String(error)}`)
			})
	}

	#settle(status: "settled" | "error", answer: string): void {
		const finished = this.#run[0]()
		if (finished !== undefined) {
			this.#last[1]({ ...finished, answer, status })
			this.#run[1](undefined)
		}
		const [next, ...rest] = this.#queue[0]()
		this.#queue[1](rest)
		if (next !== undefined) this.#start(next)
	}
}

/** The framed exchange panel: question + streaming/settled answer + hint. */
export function BtwPanel(props: { controller: BtwController }) {
	const theme = useThemeOptional()
	const themes = useThemesOptional()
	const renderer = useRenderer()
	const muted = () => theme?.text.muted ?? "#565f89"
	const accent = () => theme?.border.base ?? "#7aa2f7"
	const shown = () => props.controller.run() ?? props.controller.last()
	// Transcript's syntax-style fallback chain, memoized so the no-theme-host
	// fallback isn't recreated (and leaked) across reactive reads.
	const fallbackSyntax = themes
		? undefined
		: createSyntaxStyleMemo(() => SyntaxStyle.fromStyles({}, renderer.nativeScene))
	const syntaxStyle = () => themes?.currentSyntax() ?? fallbackSyntax!()
	return (
		<box flexDirection="column" gap={1} paddingBottom={1}>
			<text fg={accent()}>{t("overlay.btw.heading")}</text>
			<Show when={shown()} fallback={<text fg={muted()}>{t("overlay.btw.empty")}</text>}>
				{(run) => (
					<>
						<text>{run().question}</text>
						{/* Render-gap adjudication: a settled/error slot whose answer
							is "" paints the explicit placeholder so "badge but no body"
							is identifiable on screen (H-B signature). This node only
							exists when a run/last state is present — shown()===undefined
							still paints just the badge below, unchanged.
							Explicit <Switch> (not a Show fallback ternary): the four
							states stay individually readable, and the error body —
							system diagnostics, not agent-authored markdown — renders
							plain so its `**` / backticks / `>` never get consumed. */}
						<Switch>
							<Match when={run().status === "streaming" && run().answer === ""}>
								<text fg={muted()}>{t("overlay.btw.thinking")}</text>
							</Match>
							<Match when={run().answer === ""}>
								<text>(empty answer)</text>
							</Match>
							<Match when={run().status === "error"}>
								<text>{run().answer}</text>
							</Match>
							<Match when={true}>
								<box width="100%" flexDirection="column" flexShrink={0}>
									<markdown
										// The answer is agent-authored markdown — same face as
										// the transcript; streams while the answer grows.
										content={run().answer}
										streaming={run().status === "streaming"}
										internalBlockMode="top-level"
										tableOptions={{ style: "grid", cellPaddingX: 1 }}
										syntaxStyle={syntaxStyle()}
										fg={theme?.text.base ?? "#e6e6e6"}
									/>
								</box>
							</Match>
						</Switch>
					</>
				)}
			</Show>
			<text fg={muted()}>
				{(() => {
					const queued = props.controller.queueDepth()
					// Conditional concat → full-sentence branch keys (design §6 pattern 2).
					if (shown()?.status === "streaming") {
						return queued > 0
							? t("overlay.btw.hint.streamingQueued", { count: String(queued) })
							: t("overlay.btw.hint.streaming")
					}
					return queued > 0
						? t("overlay.btw.hint.settledQueued", { count: String(queued) })
						: t("overlay.btw.hint.settled")
				})()}
			</text>
		</box>
	)
}

/** The dialog-stack face the opener needs (structural useDialog slice). */
export interface BtwDialogHost {
	replace(
		input: () => JSX.Element,
		onClose?: () => void,
		options?: { backdrop?: "opaque" | "none" },
	): unknown
	clear(): void
}

/** A queued question the opener rejected (queue full) reports through. */
export type BtwOpenOutcome = "usage" | "review" | "input" | "started" | "queued" | "full"

/**
 * The `/btw` opener: argument form submits + shows the panel; bare form
 * reopens the last answer (review), or falls back to an input prompt.
 * Esc routes through the vendored stack's escape binding → onClose →
 * controller.close() (focus law: the stack owns capture/refocus, the panel
 * and the prompt bind no Esc of their own).
 */
export function createBtwOpener(deps: {
	controller: BtwController
	dialog: BtwDialogHost
}): (argText: string) => BtwOpenOutcome {
	const showPanel = () => {
		deps.controller.markVisible()
		deps.dialog.replace(
			() => <BtwPanel controller={deps.controller} />,
			() => {
				deps.controller.close()
			},
			{ backdrop: "none" },
		)
	}
	return (argText: string): BtwOpenOutcome => {
		const question = argText.trim()
		if (question !== "") {
			const outcome = deps.controller.submit(question)
			if (outcome === "full") return "full"
			showPanel()
			return outcome
		}
		if (deps.controller.last() !== undefined) {
			showPanel()
			return "review"
		}
		// No `onCancel` here: a local one would own Esc through the prompt's
		// priority-1 keymap layer, and one that only calls controller.close()
		// leaves the stack entry rendered (Esc-dead — Ctrl+C was the only way
		// out). With no onCancel the vendored stack's own escape binding closes
		// the dialog: it pops the entry and fires the onClose below.
		deps.dialog.replace(
			() => (
				<DialogPrompt
					title="/btw"
					placeholder={t("overlay.btw.promptPlaceholder")}
					onConfirm={(text) => {
						const outcome = deps.controller.submit(text)
						if (outcome === "full") {
							deps.dialog.clear()
							return
						}
						showPanel()
					}}
				/>
			),
			() => {
				deps.controller.close()
			},
			{ backdrop: "none" },
		)
		return "input"
	}
}

/** Snapshot builder over the seam's transcript reads (recent rows only). */
export function createBtwSnapshotBuilder(seam: {
	currentSessionId(): string | undefined
	storedTranscript(id: string): Promise<{ kind: string; text: string }[]>
}): () => Promise<string[]> {
	return async () => {
		const id = seam.currentSessionId()
		if (id === undefined) return []
		try {
			const rows = await seam.storedTranscript(id)
			return rows
				// ask-outcome hydrate notices are transcript-only; they must not
				// leak into the /btw side-question context (A26 — zero output).
				.filter((row) => row.kind !== "notice")
				.slice(-BTW_SNAPSHOT_ROWS)
				.map((row) => `${row.kind}: ${row.text}`.slice(0, BTW_SNAPSHOT_ROW_CHARS))
		} catch {
			return []
		}
	}
}
