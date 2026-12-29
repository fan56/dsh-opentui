/**
 * Shared "wait for a condition" helpers for the full-renderer (ft) tests.
 *
 * Extracted from turn-cancel-ft.test.tsx (PR #123). A fixed sleep used as a
 * readiness barrier flakes under CPU load: it either returns before the
 * effect/paint landed or wastes the whole budget when the machine is idle.
 * These helpers poll a condition against a wall-clock deadline instead: each
 * pass renders a frame and checks the predicate, then yields through a short
 * poll tick so the renderer can parse mock stdin (parsed a tick after the
 * emit). A ready condition returns on the first pass; a timeout throws with
 * the condition it waited for plus the last frame — never a silent continue.
 */
import type { TestRendererSetup } from "@opentui/core/testing"

const WAIT_TIMEOUT_MS = 4000
const WAIT_POLL_MS = 10

export interface WaitOptions {
	/** Wall-clock budget for the condition to become true. Default 4000ms. */
	timeoutMs?: number
	/** Delay between a failed predicate check and the next render pass. */
	pollMs?: number
}

/**
 * Poll `predicate` against a wall-clock deadline instead of a fixed sleep.
 * Each pass renders a frame and checks the predicate, then yields through a
 * short poll tick; a ready condition returns on the first pass, and a timeout
 * throws with the condition it waited for plus the last frame.
 */
export async function waitFor(
	setup: TestRendererSetup,
	described: string,
	predicate: () => boolean,
	options: WaitOptions = {},
): Promise<void> {
	const timeoutMs = options.timeoutMs ?? WAIT_TIMEOUT_MS
	const pollMs = options.pollMs ?? WAIT_POLL_MS
	const deadline = Date.now() + timeoutMs
	for (;;) {
		await setup.renderOnce()
		if (predicate()) return
		if (Date.now() > deadline) {
			throw new Error(
				`waitFor: timed out after ${timeoutMs}ms waiting for ${described}\nlast frame:\n${setup.captureCharFrame()}`,
			)
		}
		await new Promise((resolveTick) => setTimeout(resolveTick, pollMs))
	}
}

/** `waitFor` over the captured character frame text. */
export function waitForFrame(
	setup: TestRendererSetup,
	described: string,
	predicate: (frameText: string) => boolean,
	options: WaitOptions = {},
): Promise<void> {
	return waitFor(setup, described, () => predicate(setup.captureCharFrame()), options)
}
