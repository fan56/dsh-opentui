/**
 * append-toggle-system-rows — three-way consistency of injected rows.
 *
 * The SAME journal record must project identically on the three paths a real
 * user traverses:
 *   (a) LIVE DRAIN      projectJournalRecord → seam-rows apply()
 *   (b) RESUME          journalToTranscriptRows → toStoredRow
 *   (c) RE-ATTACH       bridgeReplayRowsToSeamTranscript → toStoredRow
 *
 * (b) and (c) are separate rows-to-stored projections, BUT production
 * resume AND re-attach both funnel through `bridgeReplayRowsToSeamTranscript`
 * (#recover :3690, sessionInfo :4155, storedTranscript :5574), which is where
 * the `source`/`name` provenance must survive. Asserting on that function is
 * therefore asserting the real user-visible path, not a mock. `RemoteFollowSession`
 * is a LEGACY, non-production path (zero instantiations under any package src
 * dir) and is covered separately below, explicitly labelled.
 *
 * Fixtures are hand-written and truncated — no real system prompt or skill body.
 */
import { describe, expect, test } from "bun:test"
import { projectJournalRecord } from "../src/client/journal-projection.ts"
import { journalToTranscriptRows, type RemoteJournalEntry } from "../src/client/remote-session-ops.ts"
import { bridgeReplayRowsToSeamTranscript, type BridgeReplayRow } from "../src/client/bridge-session-seam.ts"
import { RemoteFollowSession, type RemoteTranscriptRow } from "../src/client/remote-follow.ts"
import { FakeMuxSocket } from "./client-fakes.ts"

const GRILL = "grill-me"
const SKILL_TEXT = '<skill_content name="grill-me">\nbody line\n</skill_content>'
const CTX_TEXT = "<system-reminder>session context\nline two</system-reminder>"

const records: RemoteJournalEntry[] = [
	{
		type: "user/message",
		seq: 9,
		time: 0,
		data: {
			messageID: "ctx-9",
			source: { kind: "runtime-context", form: "context" },
			content: [{ type: "text", text: CTX_TEXT }],
		},
	},
	{
		type: "user/message",
		seq: 14,
		time: 0,
		data: {
			messageID: "skill-14",
			source: { kind: "skill-invocation", form: "instructions", name: GRILL },
			content: [{ type: "text", text: SKILL_TEXT }],
		},
	},
]

const NOTICE_RECORD: RemoteJournalEntry = {
	type: "user/message",
	seq: 21,
	time: 0,
	data: {
		messageID: "notice-21",
		source: { kind: "subagent-settled" },
		content: [{ type: "text", text: "child finished" }],
	},
}

/** Shape we compare across paths. */
type InjectedShape = { source: string; name?: string; text: string }

function toReplayRows(entries: readonly RemoteJournalEntry[]): BridgeReplayRow[] {
	return entries.map((entry) => ({ seq: entry.seq, type: entry.type, payload: entry.data }))
}

describe("injected three-way consistency", () => {
	test("live drain: projectJournalRecord emits injected for non-user, non-notice sources", () => {
		const out: InjectedShape[] = []
		for (const entry of records) {
			for (const event of projectJournalRecord(entry, "s1")) {
				const details = event.details as Record<string, unknown>
				if (details.role !== "injected") continue
				out.push({
					source: String(details.source),
					...(typeof details.name === "string" ? { name: details.name } : {}),
					text: String(details.text),
				})
			}
		}
		expect(out).toEqual([
			{ source: "runtime-context", text: CTX_TEXT },
			{ source: "skill-invocation", name: GRILL, text: SKILL_TEXT },
		])
	})

	test("resume and re-attach share this mapping (single source): bridgeReplayRowsToSeamTranscript keeps source+name", () => {
		// Production resume (#recover / storedTranscript) and re-attach both call
		// this one function, so it is asserted ONCE and labelled honestly.
		const stored = bridgeReplayRowsToSeamTranscript(toReplayRows(records), 0, "s1")
		const injected = stored.filter((row) => row.kind === "injected")
		// No `seq` here: the non-orchestrator path uses plain journalToTranscriptRows
		// (seq-carrying variant is only used when orchestrator noise is filtered).
		expect(injected).toEqual([
			{ kind: "injected", source: "runtime-context", text: CTX_TEXT, final: true },
			{ kind: "injected", source: "skill-invocation", name: GRILL, text: SKILL_TEXT, final: true },
		])
	})

	test("the three paths agree on {source, name, text}", () => {
		const live: InjectedShape[] = []
		for (const entry of records) {
			for (const event of projectJournalRecord(entry, "s1")) {
				const details = event.details as Record<string, unknown>
				if (details.role !== "injected") continue
				live.push({
					source: String(details.source),
					...(typeof details.name === "string" ? { name: details.name } : {}),
					text: String(details.text),
				})
			}
		}
		const resume = journalToTranscriptRows(records)
			.filter((row) => row.kind === "injected")
			.map((row) => ({
				source: row.source,
				...(row.name !== undefined ? { name: row.name } : {}),
				text: row.text,
			}))
		const reattach = bridgeReplayRowsToSeamTranscript(toReplayRows(records), 0, "s1")
			.filter((row) => row.kind === "injected")
			.map((row) => ({
				source: row.source!,
				...(row.name !== undefined ? { name: row.name } : {}),
				text: row.text,
			}))
		expect(resume).toEqual(live)
		expect(reattach).toEqual(live)
		// The skill label comes from source.name — never parsed out of the text.
		expect(live[1]!.name).toBe(GRILL)
	})

	// MF-2 regression test: a NOTICE source must never become an `injected` row.
	test("notice sources: live renders a notice, resume/re-attach drop the record (no injected row)", () => {
		const events = projectJournalRecord(NOTICE_RECORD, "s1")
		expect(events).toHaveLength(1)
		expect((events[0]!.details as Record<string, unknown>).role).toBe("notice")

		const resume = journalToTranscriptRows([NOTICE_RECORD])
		expect(resume.filter((row) => row.kind === "injected")).toEqual([])

		const reattach = bridgeReplayRowsToSeamTranscript(toReplayRows([NOTICE_RECORD]), 0, "s1")
		expect(reattach.filter((row) => row.kind === "injected")).toEqual([])
	})
})

/**
 * LEGACY PATH — NOT the production re-attach. `RemoteFollowSession` has zero
 * instantiations under any package src dir; production re-attach goes through
 * `bridgeReplayRowsToSeamTranscript` above. Kept as a unit test of the legacy
 * fold so its own projection cannot silently drift.
 */
describe("legacy RemoteFollowSession snapshot fold (non-production)", () => {
	test("legacy snapshot replay also yields an injected row with provenance", async () => {
		const socket = new FakeMuxSocket()
		const seen: RemoteTranscriptRow[] = []
		const follow = new RemoteFollowSession({
			socketFactory: () => socket,
			sink: {
				onContentDelta() {},
				onThinkingDelta() {},
				onUsage() {},
				onToolStart() {},
				onToolRun() {},
				onTodos() {},
				onTurnEnd() {},
				onMissedRows(rows) {
					seen.push(...rows)
				},
			},
			onDetached() {},
		})
		const opening = follow.attach("s1", true)
		socket.item({
			type: "snapshot",
			header: { id: "s1" },
			cursor: 20,
			hasMore: false,
			records: records.map((r) => ({ type: "event", event: r })),
		})
		await opening
		const injected = seen.filter((row) => row.kind === "injected")
		expect(injected).toHaveLength(2)
		expect(injected.map((row) => row.source)).toEqual(["runtime-context", "skill-invocation"])
	})
})
