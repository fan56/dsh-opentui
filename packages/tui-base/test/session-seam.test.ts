import { describe, expect, test } from "bun:test"
import {
	NullSessionSeam,
	formatHostCommandError,
	type SeamSessionEvent,
	type SeamSubagentView,
	type SessionSeam,
} from "../src/seams/session"
import { HOST_COMMAND_ERROR_CASES } from "./fixtures/host-command-error-cases.ts"

describe("SessionSeam", () => {
	test("NullSessionSeam satisfies the interface and resolves empty reads", async () => {
		const seam: SessionSeam = new NullSessionSeam()
		expect(await seam.listSessions()).toEqual([])
		expect(await seam.storedTranscript("s1")).toEqual([])
		expect(await seam.searchSessions("x")).toEqual([])
		expect(seam.currentSessionId()).toBeUndefined()
		expect(seam.status()).toEqual({ connection: "disconnected", turn: "idle", sessionAttached: false })
		await expect(seam.turn("hi", {
			onThinkingDelta: () => {},
			onContentDelta: () => {},
			onApprove: async () => true,
			onError: () => {},
		})).resolves.toBeUndefined()
		await seam.dispose()
	})

	test("event listeners subscribe, receive, and unsubscribe", async () => {
		const seam = new NullSessionSeam()
		const seen: SeamSessionEvent[] = []
		const off = seam.onSessionEvent((event) => seen.push(event))
		seam.emit({ type: "session.updated", details: { id: "s1" } })
		expect(seen).toEqual([{ type: "session.updated", details: { id: "s1" } }])
		off()
		seam.emit({ type: "session.updated", details: { id: "s2" } })
		expect(seen).toHaveLength(1)
		expect(seam.listeners).toHaveLength(0)
	})

	test("0.23.1 seam faces: hasBridgeCapability / stopChildren / interrupted status are typed and callable", async () => {
		const seam: SessionSeam = Object.assign(new NullSessionSeam(), {
			hasBridgeCapability: (name: string) => name === "subagents.stopChildren",
			stopChildren: async (): Promise<Array<{ childId: string; disposition: string }>> => [
				{ childId: "child-1", disposition: "cancel-issued" },
			],
		})
		const view: SeamSubagentView = { id: "child-1", label: "Explore", status: "interrupted", rounds: 2 }
		expect(seam.hasBridgeCapability?.("subagents.stopChildren")).toBe(true)
		expect(seam.hasBridgeCapability?.("subagents.interrupt")).toBe(false)
		expect(await seam.stopChildren?.()).toEqual([{ childId: "child-1", disposition: "cancel-issued" }])
		expect(view.status).toBe("interrupted")
	})

	test("dependency direction: seam module imports nothing outside the package except ui-protocol types", async () => {
		const source = await Bun.file(new URL("../src/seams/session.ts", import.meta.url)).text()
		expect(source).not.toMatch(/from "@dsh-opentui\//)
		const withoutUiProtocolTypes = source.replace(
			/import\s+type\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/\.\.\/ui-protocol\/src\/index\.ts"/g,
			"",
		)
		expect(withoutUiProtocolTypes).not.toMatch(/from "\.\.\/\.\./)
	})
})

/**
 * PR #42 review nit — `formatHostCommandError` is duplicated on purpose (shell
 * keeps a structural mirror to avoid a tui-base runtime import). The shared
 * table in `test/fixtures/host-command-error-cases.ts` is the contract: the
 * shell suite runs the SAME cases against its copy, so a one-sided edit to the
 * sanitizer, the `CODE:` prefixing, or the 48-char bound fails here or there.
 */
describe("formatHostCommandError (shared parity table)", () => {
	for (const c of HOST_COMMAND_ERROR_CASES) {
		test(c.name, () => {
			const { code, reason } = formatHostCommandError(c.input)
			expect({ code, reason }).toEqual({ code: c.code, reason: c.reason })
		})
	}

	test("the reason never exceeds 48 chars and never leaks an id", () => {
		for (const c of HOST_COMMAND_ERROR_CASES) {
			const { reason } = formatHostCommandError(c.input)
			expect(reason.length).toBeLessThanOrEqual(48)
			expect(reason).not.toMatch(/ for id "/)
		}
	})
})
