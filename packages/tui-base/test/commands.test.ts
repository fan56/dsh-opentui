/**
 * Slash-command registry tests (batch 8): dispatch classification, the
 * harmless unknown row, and each core command's seam/hook call.
 */
import { describe, expect, test, beforeEach, beforeAll, afterAll } from "bun:test"
import { readFileSync } from "node:fs"
import { activeLanguage, bundledLocalesDir, loadLocales, setLanguage, setLanguages, t } from "@dsh-opentui/i18n"
import {
	MODEL_DEFAULT_EFFORT_PICK,
	cwdBasename,
	coreCommands,
	dispatchLine,
	filterCommands,
	findPresetRow,
	formatPruneBytes,
	formatPrunePlanRows,
	formatPurgePrepareRows,
	pruneReasonLabel,
	buildPruneConfirmPreview,
	buildPurgeConfirmPreview,
	confirmMaxItems,
	wrappedLineCount,
	isRiskPermissionPreset,
	permissionCatalogLines,
	presetLabelFor,
	presetNextRow,
	unknownCommandRow,
	type PickOneExtras,
	type SlashCommandContext,
} from "../src/routes/session/commands"
import { emptyFilteredCopy } from "../src/routes/session/resume-picker"
import { RecoveryUiController, type RecoveryTexts } from "../src/routes/session/recovery-ui"
import { getMotionTier, setMotionTier } from "../src/skin/motion"
import { stringWidth } from "../src/util/string-width"
import { footerHints, hintsLocale, setFooterHints, setHintsLocale, DEFAULT_FOOTER_HINTS, HINT_LOCALES } from "../src/routes/session/hints-line"
import type { SessionSeam, SeamPermissionCatalog, SeamPermissionSwitchResult, SeamProviderModel, SeamSessionSummary, SeamStatus, SeamSubagentView } from "../src/seams/session"

// The command copy resolves through `t()` (T4 facet migration): boot the
// bundled registry so the en-literal assertions stay hermetic in isolation.
beforeAll(() => {
	const { languages } = loadLocales({ bundledDir: bundledLocalesDir() })
	setLanguages(languages)
})
afterAll(() => setLanguages(new Map()))

/** Recording fake: every seam method the core set touches is a spy. */
class RecordingSeam {
	sessions: SeamSessionSummary[] = [
		{ id: "s1", title: "first", updatedAt: "2026-01-01" },
		{ id: "s2", title: "second" },
	]
	catalog: SeamProviderModel[] = [
		{ providerID: "bigmodel", modelID: "glm-5.3-flash" },
		{ providerID: "deepseek", modelID: "v3.2" },
	]
	calls: string[] = []
	pickAnswer: string | undefined
	/** C13: broken-log rows the client-local scan reports (default: none). */
	brokenLogs: { path: string; name: string; reason: string; sessionId?: string }[] = []
	/** C13: queued repair results; a missing entry defaults to repaired. */
	repairResults: ({ kind: "repaired"; backupPath: string } | { kind: "clean" } | { kind: "failed"; detail: string })[] = []
	/** C13: the log paths the repair actually received (the write gate). */
	repairCalls: string[] = []
	/** Fail-loud /resume: when set, listSessions rejects with this error. */
	listFailure: Error | undefined
	/** /stop: the live turn state reported by status(). */
	stopTurn: SeamStatus["turn"] = "idle"
	/** /stop: the subagent rows reported by subagentViews(). */
	stopViews: SeamSubagentView[] = []
	/** /stop: a child id whose interrupt rejects (isolation test). */
	stopFailingChild: string | undefined
	/** 026 /permission: catalog returned by face.catalog(). */
	permissionCatalog: SeamPermissionCatalog | undefined = {
		options: [
			{ value: "workspace-write", name: "Workspace write", description: "sandboxed" },
			{ value: "danger-full-access", name: "Full access", description: "unrestricted" },
		],
		defaultOptions: [],
		defaultPreset: "workspace-write",
	}
	/** 026 /permission: catalog read failure (honest degrade). */
	permissionCatalogFailure: Error | undefined = undefined
	/** 026 /permission: result returned by face.switch(). */
	permissionSwitchResult: SeamPermissionSwitchResult = { ok: true, matched: true, text: "preset workspace-write" }
	/** 026 /permission: presets passed to face.switch(). */
	permissionSwitchCalls: string[] = []
	/** R4: seam session-id accessors, overridable for the unbound-window test. */
	currentSessionIdValue: string | undefined = "s-current"
	stagedSessionIdValue: string | undefined = undefined
	/** 026 /cwd: the cwd the seam reports (undefined = no cwd). */
	cwdValue: string | undefined = "/Users/test/project"
	/** 026 /cwd: set to make cwd() reject. */
	cwdFailure: Error | undefined = undefined

	readonly seam: SessionSeam = {
		status: () => ({ connection: "connected", turn: this.stopTurn, sessionAttached: true }),
		listSessions: async () => {
			this.calls.push("listSessions")
			if (this.listFailure) throw this.listFailure
			return this.sessions
		},
		searchSessions: async () => [],
		storedTranscript: async () => [],
		currentSessionId: () => this.currentSessionIdValue,
		stagedSessionId: () => this.stagedSessionIdValue,
		permission: {
			catalog: async () => {
				if (this.permissionCatalogFailure) throw this.permissionCatalogFailure
				return this.permissionCatalog
			},
			switch: async (preset) => {
				this.permissionSwitchCalls.push(preset)
				return this.permissionSwitchResult
			},
		},
		cwd: async () => {
			if (this.cwdFailure) throw this.cwdFailure
			return this.cwdValue
		},
		resumeSession: (id) => {
			this.calls.push(`resumeSession:${id}`)
			return "ok"
		},
		// C13 /resume repair flow (optional seam members): the scan rides
		// brokenLogs (empty by default → the repair-free behavior every
		// pre-existing test asserts), the repair records its calls — the
		// assertion "no confirm, no write" reads these.
		repairScanBroken: () => this.brokenLogs,
		repairSessionLog: (path) => {
			this.repairCalls.push(path)
			return this.repairResults.shift() ?? { kind: "repaired" as const, backupPath: `${path}.corrupt-bak` }
		},
		newSession: () => {
			this.calls.push("newSession")
		},
		renameSession: async () => undefined,
		turn: async () => {},
		steer: async () => ({ accepted: false as const, reason: "UNSUPPORTED" }),
		interrupt: () => {
			this.calls.push("interrupt")
		},
		subagentViews: () => this.stopViews,
		interruptChild: async (id: string) => {
			this.calls.push(`interruptChild:${id}`)
			if (id === this.stopFailingChild) throw new Error(`child ${id} failed`)
		},
		registerAskProvider: () => {},
		listProviders: async () => [],
		modelCatalog: async () => {
			this.calls.push("modelCatalog")
			return this.catalog
		},
		currentModelSelection: async () => {
			this.calls.push("currentModelSelection")
			return { providerID: "bigmodel", modelID: "glm-5.3-flash" }
		},
		selectModel: async (providerID, modelID) => {
			this.calls.push(`selectModel:${providerID}/${modelID}`)
		},
		usageSummary: () => [],
		agents: {
			list: () => [],
			set: () => ({ target: { kind: "frontmatter" } as const }),
			body: () => "",
			modelEfforts: async () => [],
		},
		onSessionEvent: () => () => {},
		dispose: async () => {},
	}
}

function makeCtx(seam: RecordingSeam, pickAnswer?: string | (string | undefined)[]) {
	const lines: string[] = []
	const hooks = {
		cleared: 0,
		reloaded: 0,
		/** The session id each reload was told to read (undefined = live one). */
		reloadIds: [] as (string | undefined)[],
		quit: 0,
		footerRefreshes: 0,
		footerInvalidations: 0,
		picks: [] as {
			title: string
			headerLine?: string
			currentValue?: string
			extras?: PickOneExtras
			options: { title: string; description?: string }[]
		}[],
		/** R4: raw pickOne option rows (keeps `value`, which `picks` drops). */
		rawPickOptions: [] as { title: string; value: string; description?: string }[][],
	}
	const ctx: SlashCommandContext & { hooks: typeof hooks; lines: string[] } = {
		seam: seam.seam,
		say: (text) => lines.push(text),
		clear: () => hooks.cleared++,
		reload: (sessionId?: string) => {
			hooks.reloaded++
			hooks.reloadIds.push(sessionId)
		},
		quit: () => hooks.quit++,
		refreshFooter: () => hooks.footerRefreshes++,
		invalidateFooter: () => hooks.footerInvalidations++,
		pickOne: async (title, options, headerLine, currentValue, extras) => {
			hooks.picks.push({
				title,
				headerLine,
				currentValue,
				extras,
				options: options.map((o) => ({ title: o.title, description: o.description })),
			})
			hooks.rawPickOptions.push(options)
			// An array answer is a per-stage queue (the /model two-stage flow:
			// stage 1's model pick, then stage 2's effort pick or esc).
			if (Array.isArray(pickAnswer)) return pickAnswer.shift()
			return pickAnswer
		},
		hooks,
		lines,
	}
	return ctx
}


describe("batch H3: /search + /plugins panel", () => {
	test("/search without the overlay hook degrades to the notice", async () => {
		const ctx = makeCtx(new RecordingSeam())
		await coreCommands().find((c) => c.name === "/search")!.run(ctx, "")
		expect(ctx.lines).toEqual(["/search unavailable in this session"])
	})

	test("/search with the hook opens the overlay (no transcript rows)", async () => {
		const ctx = makeCtx(new RecordingSeam())
		let opened = 0
		;(ctx as any).openSearch = () => {
			opened++
		}
		await coreCommands().find((c) => c.name === "/search")!.run(ctx, "")
		expect(opened).toBe(1)
		expect(ctx.lines).toEqual([])
	})

	test("/plugins with the panel hook opens the panel", async () => {
		const seam = new RecordingSeam()
		;(seam.seam as any).plugins = () => [{ name: "pkg-a", version: "1.0.0" }]
		const ctx = makeCtx(seam)
		let opened = 0
		;(ctx as any).openPlugins = () => {
			opened++
		}
		await coreCommands().find((c) => c.name === "/plugins")!.run(ctx, "")
		expect(opened).toBe(1)
		expect(ctx.lines).toEqual([])
	})

	test("/plugins without the panel hook keeps the F7a listing", async () => {
		const seam = new RecordingSeam()
		;(seam.seam as any).plugins = () => [{ name: "pkg-a", version: "1.0.0" }]
		const ctx = makeCtx(seam)
		await coreCommands().find((c) => c.name === "/plugins")!.run(ctx, "")
		expect(ctx.lines).toEqual(["● pkg-a@1.0.0"])
	})
})

describe("/stop (stop-everything command)", () => {
	function stopChild(id: string, status: SeamSubagentView["status"] = "running"): SeamSubagentView {
		return { id, label: id, status, rounds: 0 }
	}
	const stopCmd = () => coreCommands().find((c) => c.name === "/stop")!

	test("is registered with an i18n description key and resolves through dispatch", () => {
		const cmd = coreCommands().find((c) => c.name === "/stop")
		expect(cmd).toBeDefined()
		expect(cmd!.description).toBe(t("command.stop.description"))
		expect(cmd!.description).not.toContain("command.stop")
		const dispatched = dispatchLine(coreCommands(), "/stop")
		expect(dispatched.kind).toBe("command")
		if (dispatched.kind === "command") expect(dispatched.command.name).toBe("/stop")
	})

	test("interrupts the parent + every running child, skips settled children", async () => {
		const seam = new RecordingSeam()
		seam.stopTurn = "running"
		seam.stopViews = [stopChild("a"), stopChild("done", "completed"), stopChild("b")]
		const ctx = makeCtx(seam)
		await stopCmd().run(ctx, "")
		expect(seam.calls).toEqual(["interrupt", "interruptChild:a", "interruptChild:b"])
		const parts = `${t("turn.stop.confirmMain")}, ${t("turn.stop.confirmChildrenMany", { count: "2" })}`
		expect(ctx.lines).toEqual([t("command.stop.done", { parts })])
	})

	test("nothing running → harmless notice, no error", async () => {
		const seam = new RecordingSeam()
		seam.stopTurn = "idle"
		const ctx = makeCtx(seam)
		await stopCmd().run(ctx, "")
		// P0: interrupt() on an idle turn is NOT harmless — the host's abort()
		// clears the session binding, so it must never be sent with nothing live.
		expect(seam.calls).not.toContain("interrupt")
		expect(seam.calls).not.toContain("interruptChild")
		expect(ctx.lines).toEqual([t("command.stop.nothingRunning")])
	})

	test("children-only stop (no running parent) interrupts each running child, never the idle parent", async () => {
		const seam = new RecordingSeam()
		seam.stopTurn = "idle"
		seam.stopViews = [stopChild("a")]
		const ctx = makeCtx(seam)
		await stopCmd().run(ctx, "")
		expect(seam.calls).toEqual(["interruptChild:a"])
		expect(ctx.lines[0]).toContain(t("turn.stop.confirmChildrenOne"))
	})

	test("a failing child is isolated — the rest still get interrupted", async () => {
		const seam = new RecordingSeam()
		seam.stopTurn = "running"
		seam.stopViews = [stopChild("bad"), stopChild("good")]
		seam.stopFailingChild = "bad"
		const ctx = makeCtx(seam)
		await stopCmd().run(ctx, "")
		expect(seam.calls).toEqual(["interrupt", "interruptChild:bad", "interruptChild:good"])
		expect(ctx.lines[0]).toContain(t("turn.stop.confirmChildrenOne"))
	})
})

describe("dispatchLine", () => {
	const commands = coreCommands()

	test("plain text is not a command (flows to send/steer)", () => {
		expect(dispatchLine(commands, "hello world")).toEqual({ kind: "text" })
		expect(dispatchLine(commands, "")).toEqual({ kind: "text" })
	})

	test("unknown /xxx is classified unknown (never sent to the model)", () => {
		const result = dispatchLine(commands, "/nope arg")
		expect(result).toEqual({ kind: "unknown", name: "/nope" })
	})

	test("exact command dispatches with its argument text", () => {
		const result = dispatchLine(commands, "/model deepseek/v3.2")
		expect(result.kind).toBe("command")
		if (result.kind === "command") {
			expect(result.command.name).toBe("/model")
			expect(result.argText).toBe("deepseek/v3.2")
		}
	})

	test("partial name dispatches to the longest registered prefix", () => {
		// "/se" matches /session, /search and /settings; the longest wins.
		const result = dispatchLine(commands, "/se")
		expect(result.kind).toBe("command")
		if (result.kind === "command") expect(result.command.name).toBe("/settings")
		// "/sess" narrows back to /session.
		const session = dispatchLine(commands, "/sess")
		if (session.kind === "command") expect(session.command.name).toBe("/session")
		// "/res" only has one match since the rename.
		const resume = dispatchLine(commands, "/res")
		if (resume.kind === "command") expect(resume.command.name).toBe("/resume")
	})

	test("unknown row text is the old ShellHost phrasing", () => {
		expect(unknownCommandRow("/nope")).toBe("unknown command: /nope (try /help)")
	})
})

describe("filterCommands (palette prefix filter)", () => {
	const commands = coreCommands()

	test("empty-ish query returns nothing (caller gates on the slash)", () => {
		expect(filterCommands(commands, "")).toEqual([])
		expect(filterCommands(commands, "help")).toEqual([])
	})

	test("prefix narrows the table", () => {
		expect(filterCommands(commands, "/").map((c) => c.name)).toEqual([
			"/help",
			"/new",
			"/model",
			"/login",
			"/logout",
			"/quit",
			"/resume",
			"/clear",
			"/flush",
			"/btw",
			"/session",
			"/plugins",
			"/goal",
			"/skills",
			"/search",
			"/agents",
			"/settings",
			"/history",
			"/export",
			"/subagents",
			"/think",
			"/hints",
			"/language",
			"/motion",
			"/hotkeys",
			"/theme",
			"/preset",
			"/stop",
			"/account",
			// 026 — /permission, /cwd appended last (index-based tests keep positions).
			"/permission",
			"/cwd",
			// retention UI — appended last (index-based tests keep positions).
			"/prune",
			"/prune-purge",
			"/prune-restore",
		])
		expect(filterCommands(commands, "/cl").map((c) => c.name)).toEqual(["/clear"])
		expect(filterCommands(commands, "/pe").map((c) => c.name)).toEqual(["/permission"])
		expect(filterCommands(commands, "/a").map((c) => c.name)).toEqual(["/agents", "/account"])
		expect(filterCommands(commands, "/pl").map((c) => c.name)).toEqual(["/plugins"])
		expect(filterCommands(commands, "/l").map((c) => c.name)).toEqual(["/login", "/logout", "/language"])
		expect(filterCommands(commands, "/logo").map((c) => c.name)).toEqual(["/logout"])
	})
})

describe("core commands", () => {
	test("/help lists the table", async () => {
		const ctx = makeCtx(new RecordingSeam())
		await coreCommands()[0]!.run(ctx, "")
		expect(ctx.lines).toEqual([
			"/help — show available commands",
			"/new — start a fresh session",
			"/model — switch model (bare opens the picker, then the effort picker)",
			"/login — log in (DeepSeek account / third-party / custom provider)",
			"/logout — log out a provider (drops the stored key)",
			"/quit — exit the app",
			"/resume — resume a persisted session",
			"/clear — clear the transcript",
			"/flush — deliver the queued prompts now",
			"/btw — side question (bare reopens the last answer)",
			"/session — show session info (id, model, tokens, speed)",
			"/plugins — manage plugins (opens the panel)",
			"/goal — show the current goal / manage goals",
			"/skills — manage skills (opens the panel)",
			"/search — full-text search over stored sessions",
			"/agents — manage agent definitions (model, think level, spawn depth) from markdown files",
			"/settings — settings: local preferences, host settings, other namespaces",
			"/history — browse completed turns of the session (refill, switch, fork)",
			"/export — export the session journal to JSONL ([path], default ~/Downloads)",
			"/subagents — view live subagent transcripts (list, steer, stop)",
			"/think — set reasoning effort (opens the picker)",
			"/hints — key hints: toggle bar; <segment> on|off; all on|off; lang <locale>",
			"/language — switch language (opens the picker; applies immediately)",
			"/motion — animation tier: full | reduced | off | auto (bare shows setting → effective)",
			"/hotkeys — show keybinds",
			"/theme — switch theme (opens the picker)",
			"/preset — switch agent preset (bare opens the picker, next rotates)",
			"/stop — stop the main turn and all running subagents",
			// 025-w1b E — appended last so index-based command tests keep positions.
			"/account — show account sign-in state (signin/signout)",
			// 026 — /permission, /cwd appended last (index-based tests keep positions).
			"/permission — show or switch the current session permission preset",
			"/cwd — show the current session working directory (basename)",
			"/prune — review reclaimable sessions, then move them to trash (asks for confirmation)",
			"/prune-purge — permanently delete trashed sessions (asks for confirmation)",
			"/prune-restore — restore a trashed session by id (no argument lists recoverable entries)",
		])
	})

	test("/new calls newSession + reload and echoes the session id", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam)
		await coreCommands()[1]!.run(ctx, "")
		expect(seam.calls).toEqual(["newSession"])
		expect(ctx.hooks.reloaded).toBe(1)
		expect(ctx.lines).toEqual(["new session s-current"])
	})

	describe("RM-4: typed /new clears recovery UI via the banner's shared cleanup", () => {
		const texts: RecoveryTexts = {
			transient: () => "reconnecting...",
			recovered: (count) => `caught up ${count}`,
			failedReason: (reason) => `failed: ${reason}`,
			locked: () => "writer-held",
			cooldown: (ms) => `cooldown ${ms}`,
			reconnect: () => "Reconnect",
			retry: () => "Retry",
			newSession: () => "New session",
			quit: () => "Quit",
		}
		const newCmd = () => coreCommands().find((c) => c.name === "/new")!

		async function typedNewFrom(event: { type: string; details?: unknown }) {
			const controller = new RecoveryUiController({ recover: async () => {}, texts })
			controller.handleEvent(event)
			const ctx = makeCtx(new RecordingSeam())
			ctx.clearRecoveryUi = () => controller.clearRecoveryState()
			await newCmd().run(ctx, "")
			return controller
		}

		test("locked → typed /new: footer ready, locked banner cleared", async () => {
			const controller = await typedNewFrom({ type: "bridge.recovery.locked", details: { sessionId: "s-old" } })
			expect(controller.phase).toBe("ready")
			expect(controller.footerStatus).toBe("ready")
			expect(controller.banner).toBeUndefined()
		})

		test("dead → typed /new: footer ready, banner cleared", async () => {
			const controller = await typedNewFrom({ type: "bridge.dead" })
			expect(controller.phase).toBe("ready")
			expect(controller.footerStatus).toBe("ready")
			expect(controller.banner).toBeUndefined()
		})

		test("normal ready → typed /new: no recovery side effects", async () => {
			const notices: string[] = []
			let newSessions = 0
			const controller = new RecoveryUiController({
				recover: async () => {},
				texts,
				onNotice: (text) => notices.push(text),
				onNewSession: () => { newSessions++ },
			})
			const ctx = makeCtx(new RecordingSeam())
			ctx.clearRecoveryUi = () => controller.clearRecoveryState()
			await newCmd().run(ctx, "")
			expect(controller.phase).toBe("ready")
			expect(controller.banner).toBeUndefined()
			expect(notices).toEqual([])
			expect(newSessions).toBe(0)
		})
	})

	test("/model bare opens the picker from the catalog and selects on pick", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, "deepseek/v3.2")
		await coreCommands()[2]!.run(ctx, "")
		expect(seam.calls).toContain("modelCatalog")
		expect(ctx.hooks.picks[0]?.title).toBe("Select model")
		expect(ctx.hooks.picks[0]?.options).toEqual([
			{ title: "bigmodel/glm-5.3-flash", description: "current" },
			{ title: "deepseek/v3.2" },
		])
		expect(seam.calls).toContain("selectModel:deepseek/v3.2")
		// Two-stage /model (research/model-picker-think-level.md): this fake
		// seam carries NO thinking face — the optional-`effortsFor` degrade
		// arm — so stage 2 is skipped with the merged notice line.
		expect(ctx.hooks.picks).toHaveLength(1)
		expect(ctx.lines).toEqual(["model → deepseek/v3.2 (no think levels)"])
		// Footer-quickwins bug fix: the pick re-runs the page's footer refresh
		// after the selection settles (the provider/model segment moves now,
		// not at the next turn boundary).
		expect(ctx.hooks.footerRefreshes).toBe(1)
	})

	test("/model picker marks the SESSION route current, not the deployment default (RESTORE)", async () => {
		const seam = new RecordingSeam()
		// The catalog's default (deployment, B) is NOT the session's live route (A).
		seam.catalog = [
			{ providerID: "p0", modelID: "m0" },
			{ providerID: "p1", modelID: "m1" },
		]
		const defaultRead = seam.seam.currentModelSelection!
		seam.seam = {
			...seam.seam,
			currentModelSelection: async () => {
				seam.calls.push("currentModelSelection")
				// The RESTORED seam read returns the session route; the deployment
				// default is still readable but must not drive the picker marker.
				expect(await defaultRead()).toEqual({ providerID: "bigmodel", modelID: "glm-5.3-flash" })
				return { providerID: "p1", modelID: "m1" }
			},
		}
		const ctx = makeCtx(seam, undefined)
		await coreCommands().find((c) => c.name === "/model")!.run(ctx, "")
		expect(ctx.hooks.picks[0]?.options).toEqual([
			{ title: "p0/m0" },
			{ title: "p1/m1", description: "current" },
		])
		expect(ctx.hooks.picks[0]?.currentValue).toBe("p1/m1")
	})

	test("/model bare with esc resolves without selecting", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, undefined)
		await coreCommands()[2]!.run(ctx, "")
		expect(seam.calls).not.toContain("selectModel:deepseek/v3.2")
		expect(ctx.lines).toEqual([])
		expect(ctx.hooks.footerRefreshes).toBe(0)
	})

	test("/model provider/model selects directly (no picker)", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam)
		await coreCommands()[2]!.run(ctx, "bigmodel/glm-5.3-flash")
		expect(seam.calls).toEqual(["selectModel:bigmodel/glm-5.3-flash"])
		expect(ctx.hooks.picks).toEqual([])
		expect(ctx.hooks.footerRefreshes).toBe(1)
	})

	test("/model with a malformed argument prints usage, no select", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam)
		await coreCommands()[2]!.run(ctx, "justamodel")
		expect(seam.calls).toEqual([])
		expect(ctx.lines).toEqual(['usage: /model or /model provider/model (got "justamodel")'])
	})

	test("/quit calls the quit hook only", async () => {
		const ctx = makeCtx(new RecordingSeam())
		await coreCommands()[5]!.run(ctx, "")
		expect(ctx.hooks.quit).toBe(1)
		expect(ctx.lines).toEqual([])
	})

	test("/resume lists, picks, resumes, reloads (aligned UPDATED/DIR rows)", async () => {
		const seam = new RecordingSeam()
		seam.sessions = [
			{ id: "s1", title: "first", updatedAt: "2026-01-01T00:00:00Z", cwd: "/repo/alpha" },
			{ id: "s2", title: "second" },
		]
		const ctx = makeCtx(seam, "s2")
		await coreCommands()[6]!.run(ctx, "")
		expect(seam.calls).toEqual(["listSessions", "resumeSession:s2"])
		const pick = ctx.hooks.picks[0]
		expect(pick?.title).toBe("Resume session")
		// G1 resume-picker: the fitted header line rides the optional third
		// pickOne arg and every row is the aligned `UPDATED  DIR  SESSION` shape.
		expect(pick?.headerLine).toMatch(/^UPDATED {2,}DIR {2,}SESSION$/)
		expect(pick?.options).toHaveLength(2)
		expect(pick?.options[0]?.title).toMatch(/d ago {2,}\/repo\/alpha {2,}first$/)
		expect(pick?.options[1]?.title).toMatch(/— {2,}— {2,}second$/)
		expect(pick?.options.map((o) => o.title.trim().split(/\s{2,}/).length)).toEqual([3, 3])
		expect(ctx.hooks.reloaded).toBe(1)
		// Transcript-loss regression: the reload MUST name the picked session.
		// resumeSession only stages the id (the seam's live id is undefined
		// until the next turn), so an unnamed reload read "" and emptied the
		// transcript.
		expect(ctx.hooks.reloadIds).toEqual(["s2"])
		expect(ctx.lines).toEqual(["resumed s2"])
	})

	test("/new clears the transcript explicitly, then reloads the fresh (empty) session", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam)
		await coreCommands()[1]!.run(ctx, "")
		expect(seam.calls).toContain("newSession")
		// A fresh session has no history; the wipe is explicit (the old code
		// relied on an errored "" read — the transcript-loss bug).
		expect(ctx.hooks.cleared).toBe(1)
		expect(ctx.hooks.reloadIds).toEqual([undefined])
	})

	test("/resume applies the 1KB display floor with fail-open on unknown sizes", async () => {
		const seam = new RecordingSeam()
		seam.sessions = [
			{ id: "big", title: "big", sizeBytes: 25000, cwd: "/repo/big" },
			{ id: "tiny", title: "tiny", sizeBytes: 200, cwd: "/repo/tiny" },
			{ id: "unknown", title: "unknown" },
		]
		const ctx = makeCtx(seam, "big")
		await coreCommands()[6]!.run(ctx, "")
		const pick = ctx.hooks.picks[0]
		expect(pick?.options).toHaveLength(2)
		expect(pick?.options.map((o) => o.title.includes("big") || o.title.includes("unknown"))).toEqual([true, true])
		expect(ctx.lines).toEqual(["resumed big"])
	})

	test("/resume reports the empty-FILTERED copy when the floor hides everything", async () => {
		const seam = new RecordingSeam()
		seam.sessions = [{ id: "stub", title: "stub", sizeBytes: 200 }]
		const ctx = makeCtx(seam)
		await coreCommands()[6]!.run(ctx, "")
		expect(ctx.hooks.picks).toEqual([])
		expect(ctx.lines).toEqual([emptyFilteredCopy(1)])
	})

	test("/resume with no stored sessions says so (no picker)", async () => {
		const seam = new RecordingSeam()
		seam.sessions = []
		const ctx = makeCtx(seam)
		await coreCommands()[6]!.run(ctx, "")
		expect(ctx.hooks.picks).toEqual([])
		expect(ctx.lines).toEqual(["no stored sessions"])
	})

	test("/resume reports a failing store list as an error, never 'no stored sessions'", async () => {
		// The list must fail loud: a dead seam / an adopted host without the
		// session/list route used to flatten to [] and print the lie "no
		// stored sessions" while the store had rows (02e1608 logout parity).
		const seam = new RecordingSeam()
		seam.listFailure = new Error("host does not serve session/list")
		const ctx = makeCtx(seam)
		await coreCommands()[6]!.run(ctx, "")
		expect(ctx.hooks.picks).toEqual([])
		expect(ctx.lines).toEqual(["resume unavailable — host does not serve session/list"])
	})

	test("/clear resets the transcript client-side and says so", async () => {
		const ctx = makeCtx(new RecordingSeam())
		await coreCommands()[7]!.run(ctx, "")
		expect(ctx.hooks.cleared).toBe(1)
		expect(ctx.lines).toEqual(["transcript cleared"])
	})

	test("/btw is registered and dispatches with its argument text", () => {
		const result = dispatchLine(coreCommands(), "/btw what is a pec?")
		expect(result.kind).toBe("command")
		if (result.kind === "command") {
			expect(result.command.name).toBe("/btw")
			expect(result.argText).toBe("what is a pec?")
		}
		expect(filterCommands(coreCommands(), "/b").map((c) => c.name)).toEqual(["/btw"])
	})

	test("/btw opens the overlay through the hook when the seam has btwAsk", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam)
		const opened: string[] = []
		ctx.seam = { ...seam.seam, btwAsk: async () => "ok" }
		ctx.openBtw = (argText) => opened.push(argText)
		await coreCommands().find((c) => c.name === "/btw")!.run(ctx, "why?")
		expect(opened).toEqual(["why?"])
		expect(ctx.lines).toEqual([])
	})

	test("/btw without a btwAsk seam or opener says unavailable (no overlay)", async () => {
		const ctx = makeCtx(new RecordingSeam())
		const opened: string[] = []
		ctx.openBtw = (argText) => opened.push(argText)
		await coreCommands().find((c) => c.name === "/btw")!.run(ctx, "why?")
		expect(opened).toEqual([])
		expect(ctx.lines).toEqual(["/btw unavailable in this session"])
	})

	test("/plugins prints one ● name@version row per installed plugin", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam)
		ctx.seam = { ...seam.seam, plugins: () => [
			{ name: "dsh-tui-pi", version: "0.5.0" },
			{ name: "dsh-jev-core", version: "1.2.3" },
		] }
		await coreCommands().find((c) => c.name === "/plugins")!.run(ctx, "")
		expect(ctx.lines).toEqual(["● dsh-tui-pi@0.5.0", "● dsh-jev-core@1.2.3"])
	})

	test("/plugins with an empty list says so (no rows)", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam)
		ctx.seam = { ...seam.seam, plugins: () => [] }
		await coreCommands().find((c) => c.name === "/plugins")!.run(ctx, "")
		expect(ctx.lines).toEqual(["no plugins installed"])
	})

	test("/plugins without the seam face says unavailable", async () => {
		const ctx = makeCtx(new RecordingSeam())
		await coreCommands().find((c) => c.name === "/plugins")!.run(ctx, "")
		expect(ctx.lines).toEqual(["/plugins unavailable in this session"])
	})

	test("/theme bare opens the picker over the bundled list with current marked", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, "github-light")
		const applied: string[] = []
		ctx.themes = {
			current: () => "opencode",
			list: () => ["github-dark", "github-light", "opencode"],
			set: (name) => {
				applied.push(name)
				return true
			},
		}
		await coreCommands().find((c) => c.name === "/theme")!.run(ctx, "")
		expect(ctx.hooks.picks[0]?.title).toBe("Select theme")
		// α skin layer: the active row rides the `currentValue` marker slot
		// (the vendored `●`), not a description; no mode face → no mode rows.
		expect(ctx.hooks.picks[0]?.options).toEqual([
			{ title: "github-dark" },
			{ title: "github-light" },
			{ title: "opencode" },
		])
		expect(ctx.hooks.picks[0]?.currentValue).toBe("opencode")
		expect(applied).toEqual(["github-light"])
		expect(ctx.lines).toEqual(["Theme: github-light — applied"])
	})

	test("/theme with a mode face appends the auto/dark/light rows and applies the pick (α skin layer)", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, "mode:light")
		const modes: string[] = []
		ctx.themes = {
			current: () => "opencode",
			list: () => ["opencode"],
			set: () => false,
			mode: () => ({
				current: () => "auto",
				set: (mode) => {
					modes.push(mode)
					return true
				},
			}),
		}
		await coreCommands().find((c) => c.name === "/theme")!.run(ctx, "")
		expect(ctx.hooks.picks[0]?.options).toEqual([
			{ title: "opencode" },
			{ title: "mode: auto", description: "follow the terminal (default)" },
			{ title: "mode: dark", description: "always dark" },
			{ title: "mode: light", description: "always light" },
		])
		expect(modes).toEqual(["light"])
		expect(ctx.lines).toEqual(["Theme mode: light"])
	})

	test("/theme with esc or the current theme re-picked applies nothing", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, undefined)
		const applied: string[] = []
		ctx.themes = {
			current: () => "opencode",
			list: () => ["opencode"],
			set: (name) => {
				applied.push(name)
				return true
			},
		}
		await coreCommands().find((c) => c.name === "/theme")!.run(ctx, "")
		expect(applied).toEqual([])
		expect(ctx.lines).toEqual([])
	})

	test("/theme without the themes face says unavailable", async () => {
		const ctx = makeCtx(new RecordingSeam())
		await coreCommands().find((c) => c.name === "/theme")!.run(ctx, "")
		expect(ctx.lines).toEqual(["/theme unavailable in this session"])
	})
})

describe("/think (batch F7b)", () => {
	test("opens the picker over the seam's real effort ladder and applies the pick", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, "low")
		const applied: (string | undefined)[] = []
		ctx.seam = {
			...seam.seam,
			thinking: {
				efforts: async () => [
					{ id: "off", name: "Off" },
					{ id: "low", name: "Low" },
					{ id: "high", name: "High", description: "current" },
				],
				currentEffort: async () => "high",
				selectEffort: async (effort) => {
					applied.push(effort)
				},
			},
		}
		await coreCommands().find((c) => c.name === "/think")!.run(ctx, "")
		expect(ctx.hooks.picks[0]?.title).toBe("Select reasoning effort")
		expect(ctx.hooks.picks[0]?.options).toEqual([
			{ title: "Off" },
			{ title: "Low" },
			{ title: "High", description: "current" },
		])
		expect(applied).toEqual(["low"])
		expect(ctx.lines).toEqual(["thinking → low (next turn)"])
		// Footer-quickwins bug fix: the pick re-runs the page's footer refresh
		// (tui-pi footer parity — the effort segment moves NOW, not at the
		// next turn boundary).
		expect(ctx.hooks.footerRefreshes).toBe(1)
	})

	test("writes the SESSION route (A) with the new effort, never the deployment default (B)", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, "low")
		// Deployment default B (p0/m0); the session's live route A (p1/m1) is
		// what the RESTORED seam read returns. The seam-level journal fold is
		// covered in shell/test/bridge-session-seam.test.ts; this pins the
		// command contract: /think must not bypass the restored read.
		const defaultRoute = { providerID: "p0", modelID: "m0" }
		const sessionRoute = { providerID: "p1", modelID: "m1" }
		const writes: { provider: string; model: string; effort?: string }[] = []
		ctx.seam = {
			...seam.seam,
			currentModelSelection: async () => {
				seam.calls.push("currentModelSelection")
				return sessionRoute
			},
			thinking: {
				efforts: async () => [
					{ id: "low", name: "Low" },
					{ id: "high", name: "High", description: "current" },
				],
				currentEffort: async () => "high",
				selectEffort: async (effort) => {
					// BridgeSessionSeam.thinking.selectEffort reads currentModelSelection
					// and sends the FULL selection with the new reasoningEffort.
					const sel = await ctx.seam.currentModelSelection!()
					if (!sel) return
					writes.push({ provider: sel.providerID, model: sel.modelID, effort })
					seam.calls.push(`selectModel:${sel.providerID}/${sel.modelID}`)
				},
			},
		}
		await coreCommands().find((c) => c.name === "/think")!.run(ctx, "")
		expect(writes).toEqual([{ provider: "p1", model: "m1", effort: "low" }])
		expect(writes[0]).not.toMatchObject({ provider: defaultRoute.providerID, model: defaultRoute.modelID })
		expect(seam.calls).toContain("selectModel:p1/m1")
		expect(seam.calls).not.toContain("selectModel:p0/m0")
		expect(ctx.lines).toEqual(["thinking → low (next turn)"])
	})

	test("footer refresh waits for the seam's selectEffort acceptance (no stale-race refresh)", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, "low")
		let releaseEffort: (() => void) | undefined
		const applied: (string | undefined)[] = []
		ctx.seam = {
			...seam.seam,
			thinking: {
				efforts: async () => [{ id: "low", name: "Low" }, { id: "high", name: "High" }],
				currentEffort: async () => "high",
				selectEffort: (effort) =>
					new Promise<void>((resolve) => {
						applied.push(effort)
						releaseEffort = resolve
					}),
			},
		}
		const run = coreCommands().find((c) => c.name === "/think")!.run(ctx, "")
		// The host acceptance is pending: no refresh may fire yet (the refresh
		// would read the OLD effort back off currentEffort and pin it).
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(applied).toEqual(["low"])
		expect(ctx.hooks.footerRefreshes).toBe(0)
		releaseEffort!()
		await run
		expect(ctx.hooks.footerRefreshes).toBe(1)
	})

	test("without the seam thinking face says unavailable (the /btw contract)", async () => {
		const ctx = makeCtx(new RecordingSeam())
		await coreCommands().find((c) => c.name === "/think")!.run(ctx, "")
		expect(ctx.lines).toEqual(["/think unavailable in this session"])
		expect(ctx.hooks.footerRefreshes).toBe(0)
	})

	test("an empty ladder (model without efforts) says unavailable", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam)
		ctx.seam = {
			...seam.seam,
			thinking: {
				efforts: async () => [],
				currentEffort: async () => undefined,
				selectEffort: async () => {},
			},
		}
		await coreCommands().find((c) => c.name === "/think")!.run(ctx, "")
		expect(ctx.lines).toEqual(["/think unavailable: the current model exposes no reasoning efforts"])
	})

	test("esc or the current effort re-picked applies nothing", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, undefined)
		const applied: (string | undefined)[] = []
		ctx.seam = {
			...seam.seam,
			thinking: {
				efforts: async () => [{ id: "high", name: "High" }],
				currentEffort: async () => "high",
				selectEffort: async (effort) => {
					applied.push(effort)
				},
			},
		}
		await coreCommands().find((c) => c.name === "/think")!.run(ctx, "")
		expect(applied).toEqual([])
		expect(ctx.lines).toEqual([])
		expect(ctx.hooks.footerRefreshes).toBe(0)
		expect(ctx.hooks.footerInvalidations).toBe(0)
	})

	// Review 3.5: the ordinal invalidation must fire BEFORE the host accepts
	// the pick. A refreshFooterData chain from the previous turn end still
	// holds the current ordinal while the pick is in flight; its pending
	// default-effort write would otherwise flip the user's `off` back to high.
	test("invalidates the footer BEFORE accepting the pick, then refreshes (3.5)", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, "off")
		const order: string[] = []
		ctx.seam = {
			...seam.seam,
			thinking: {
				efforts: async () => [
					{ id: "off", name: "Off" },
					{ id: "high", name: "High" },
				],
				currentEffort: async () => undefined,
				selectEffort: async (effort) => {
					order.push(`select:${effort}`)
				},
			},
		}
		ctx.invalidateFooter = () => order.push("invalidate")
		ctx.refreshFooter = () => order.push("refresh")
		await coreCommands().find((c) => c.name === "/think")!.run(ctx, "")
		expect(order).toEqual(["invalidate", "select:off", "refresh"])
		expect(ctx.lines).toEqual(["thinking → off (next turn)"])
	})
})

describe("/model two-stage think level (one transaction, tui-pi parity)", () => {
	test("a pick on a laddered model commits nothing at stage 1; the effort-stage confirm commits model then effort", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, ["deepseek/v3.2", "low"])
		const applied: (string | undefined)[] = []
		ctx.seam = {
			...seam.seam,
			thinking: {
				efforts: async () => [],
				effortsFor: async (providerID, modelID) => {
					// Rides the spy transcript so the stage-1 → ladder-read →
					// commit order is provable: the ladder read lands BEFORE
					// any selectModel (stage 1 must not commit).
					seam.calls.push(`effortsFor:${providerID}/${modelID}`)
					return [
						{ id: "low", name: "Low" },
						{ id: "high", name: "High" },
					]
				},
				currentEffort: async () => undefined,
				selectEffort: async (effort) => {
					seam.calls.push(`selectEffort:${effort ?? "undefined"}`)
					applied.push(effort)
				},
			},
		}
		await coreCommands()[2]!.run(ctx, "")
		// The whole selection is one deferred transaction: no selectModel at
		// the stage-1 boundary; the commit lands model-first, effort-second.
		expect(seam.calls).toEqual([
			"modelCatalog",
			"currentModelSelection",
			"effortsFor:deepseek/v3.2",
			"selectModel:deepseek/v3.2",
			"selectEffort:low",
		])
		expect(ctx.hooks.picks).toHaveLength(2)
		expect(ctx.hooks.picks[0]?.title).toBe("Select model")
		expect(ctx.hooks.picks[1]?.title).toBe("Select reasoning effort — deepseek/v3.2")
		expect(ctx.hooks.picks[1]?.options).toEqual([
			{ title: "(model default)" },
			{ title: "Low" },
			{ title: "High" },
		])
		expect(applied).toEqual(["low"])
		expect(ctx.lines).toEqual(["model → deepseek/v3.2", "thinking → low (next turn)"])
		// One commit point: invalidate BEFORE the acceptance, one refresh
		// after (the /think sequence).
		expect(ctx.hooks.footerInvalidations).toBe(1)
		expect(ctx.hooks.footerRefreshes).toBe(1)
	})

	test("esc on the effort stage abandons the whole selection (no model commit, no effort write)", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, ["deepseek/v3.2", undefined])
		const applied: (string | undefined)[] = []
		ctx.seam = {
			...seam.seam,
			thinking: {
				efforts: async () => [],
				effortsFor: async (providerID, modelID) => {
					seam.calls.push(`effortsFor:${providerID}/${modelID}`)
					return [{ id: "low", name: "Low" }]
				},
				currentEffort: async () => undefined,
				selectEffort: async (effort) => {
					applied.push(effort)
				},
			},
		}
		await coreCommands()[2]!.run(ctx, "")
		// Stage 2 DID open (two picks) but esc resolved it: the tui-pi
		// contract (selectors.ts:508-513) is esc = abandon the WHOLE pick —
		// stage 1 never committed, so the model is NOT switched and the
		// effort face is untouched.
		expect(ctx.hooks.picks).toHaveLength(2)
		expect(seam.calls).toEqual(["modelCatalog", "currentModelSelection", "effortsFor:deepseek/v3.2"])
		expect(applied).toEqual([])
		expect(ctx.lines).toEqual(["model unchanged"])
		expect(ctx.hooks.footerRefreshes).toBe(0)
		expect(ctx.hooks.footerInvalidations).toBe(0)
	})

	test("esc on the model stage does nothing (no commit, no stage 2)", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, undefined)
		ctx.seam = {
			...seam.seam,
			thinking: {
				efforts: async () => [],
				effortsFor: async () => [{ id: "low", name: "Low" }],
				currentEffort: async () => undefined,
				selectEffort: async () => {},
			},
		}
		await coreCommands()[2]!.run(ctx, "")
		// Stage-1 esc keeps the old no-op behavior: no ladder read, no
		// commit, no transcript line.
		expect(ctx.hooks.picks).toHaveLength(1)
		expect(seam.calls).toEqual(["modelCatalog", "currentModelSelection"])
		expect(ctx.lines).toEqual([])
	})

	test("a model with an empty ladder skips the effort stage and commits immediately", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, "deepseek/v3.2")
		const applied: (string | undefined)[] = []
		ctx.seam = {
			...seam.seam,
			thinking: {
				efforts: async () => [],
				effortsFor: async (providerID, modelID) => {
					seam.calls.push(`effortsFor:${providerID}/${modelID}`)
					return []
				},
				currentEffort: async () => undefined,
				selectEffort: async (effort) => {
					applied.push(effort)
				},
			},
		}
		await coreCommands()[2]!.run(ctx, "")
		// No stage 2 exists → the model pick is the whole transaction: it
		// commits right away (the pre-two-stage behavior).
		expect(ctx.hooks.picks).toHaveLength(1)
		expect(seam.calls).toEqual(["modelCatalog", "currentModelSelection", "effortsFor:deepseek/v3.2", "selectModel:deepseek/v3.2"])
		expect(applied).toEqual([])
		expect(ctx.lines).toEqual(["model → deepseek/v3.2 (no think levels)"])
		expect(ctx.hooks.footerRefreshes).toBe(1)
	})

	test("a same-provider pick on a ladder-less model carries the current effort (tui-pi selectors.ts:489-498)", async () => {
		const seam = new RecordingSeam()
		seam.catalog = [
			{ providerID: "bigmodel", modelID: "glm-5.3-flash" },
			{ providerID: "bigmodel", modelID: "no-think" },
		]
		const ctx = makeCtx(seam, "bigmodel/no-think")
		const applied: (string | undefined)[] = []
		ctx.seam = {
			...seam.seam,
			thinking: {
				efforts: async () => [],
				effortsFor: async (providerID, modelID) => {
					seam.calls.push(`effortsFor:${providerID}/${modelID}`)
					return []
				},
				currentEffort: async () => {
					seam.calls.push("currentEffort")
					return "high"
				},
				selectEffort: async (effort) => {
					seam.calls.push(`selectEffort:${effort ?? "undefined"}`)
					applied.push(effort)
				},
			},
		}
		await coreCommands()[2]!.run(ctx, "")
		// The kept effort is read off the pre-commit snapshot BEFORE the
		// model write, then re-asserted on top of the new route — the tui-pi
		// fallback resolve's conditional reasoningEffort arm.
		expect(seam.calls).toEqual([
			"modelCatalog",
			"currentModelSelection",
			"effortsFor:bigmodel/no-think",
			"currentEffort",
			"selectModel:bigmodel/no-think",
			"selectEffort:high",
		])
		expect(applied).toEqual(["high"])
		expect(ctx.lines).toEqual([
			"model → bigmodel/no-think (no think levels)",
			"thinking → high (next turn)",
		])
		expect(ctx.hooks.footerRefreshes).toBe(1)
	})

	test("a cross-provider pick on a ladder-less model never consults or carries the effort (tui-pi resets across providers)", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, "deepseek/v3.2")
		const applied: (string | undefined)[] = []
		ctx.seam = {
			...seam.seam,
			thinking: {
				efforts: async () => [],
				effortsFor: async (providerID, modelID) => {
					seam.calls.push(`effortsFor:${providerID}/${modelID}`)
					return []
				},
				currentEffort: async () => "high",
				selectEffort: async (effort) => {
					applied.push(effort)
				},
			},
		}
		await coreCommands()[2]!.run(ctx, "")
		// Current is bigmodel/glm-5.3-flash, the pick is deepseek/v3.2: the
		// effort is dropped — `currentEffort` is never consulted (absent
		// from the transcript) and no effort write rides the commit.
		expect(seam.calls).toEqual([
			"modelCatalog",
			"currentModelSelection",
			"effortsFor:deepseek/v3.2",
			"selectModel:deepseek/v3.2",
		])
		expect(applied).toEqual([])
		expect(ctx.lines).toEqual(["model → deepseek/v3.2 (no think levels)"])
	})

	test("a failed ladder read degrades to the immediate single-stage commit", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, "deepseek/v3.2")
		const applied: (string | undefined)[] = []
		ctx.seam = {
			...seam.seam,
			thinking: {
				efforts: async () => [],
				effortsFor: async () => {
					throw new Error("catalog read blew up")
				},
				currentEffort: async () => undefined,
				selectEffort: async (effort) => {
					applied.push(effort)
				},
			},
		}
		await coreCommands()[2]!.run(ctx, "")
		expect(seam.calls).toContain("selectModel:deepseek/v3.2")
		expect(ctx.hooks.picks).toHaveLength(1)
		expect(applied).toEqual([])
		expect(ctx.lines).toEqual(["model → deepseek/v3.2 (no think levels)"])
	})

	test("the (model default) row commits the model and clears the override via selectEffort(undefined)", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, ["deepseek/v3.2", MODEL_DEFAULT_EFFORT_PICK])
		const applied: (string | undefined)[] = []
		ctx.seam = {
			...seam.seam,
			thinking: {
				efforts: async () => [],
				effortsFor: async (providerID, modelID) => {
					seam.calls.push(`effortsFor:${providerID}/${modelID}`)
					return [{ id: "low", name: "Low" }, { id: "high", name: "High" }]
				},
				currentEffort: async () => undefined,
				selectEffort: async (effort) => {
					seam.calls.push(`selectEffort:${effort ?? "undefined"}`)
					applied.push(effort)
				},
			},
		}
		await coreCommands()[2]!.run(ctx, "")
		expect(ctx.hooks.picks[1]?.options[0]?.title).toBe("(model default)")
		expect(seam.calls).toEqual([
			"modelCatalog",
			"currentModelSelection",
			"effortsFor:deepseek/v3.2",
			"selectModel:deepseek/v3.2",
			"selectEffort:undefined",
		])
		expect(applied).toEqual([undefined])
		expect(ctx.lines).toEqual(["model → deepseek/v3.2", "thinking → model default (next turn)"])
	})

	test("the effort stage marks the model's current rung with the current marker", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, ["deepseek/v3.2", "high"])
		const applied: (string | undefined)[] = []
		ctx.seam = {
			...seam.seam,
			thinking: {
				efforts: async () => [],
				effortsFor: async () => [{ id: "low", name: "Low" }, { id: "high", name: "High" }],
				currentEffort: async () => "low",
				selectEffort: async (effort) => {
					applied.push(effort)
				},
			},
		}
		await coreCommands()[2]!.run(ctx, "")
		expect(ctx.hooks.picks[1]?.options).toEqual([
			{ title: "(model default)" },
			{ title: "Low", description: "current" },
			{ title: "High" },
		])
		expect(applied).toEqual(["high"])
	})

	test("the provider/model argument form stays one-shot (no effort stage)", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, ["unused-answer"])
		const ladderReads: string[] = []
		const applied: (string | undefined)[] = []
		ctx.seam = {
			...seam.seam,
			thinking: {
				efforts: async () => [],
				effortsFor: async (providerID, modelID) => {
					ladderReads.push(`${providerID}/${modelID}`)
					return [{ id: "low", name: "Low" }]
				},
				currentEffort: async () => undefined,
				selectEffort: async (effort) => {
					applied.push(effort)
				},
			},
		}
		await coreCommands()[2]!.run(ctx, "deepseek/v3.2")
		expect(seam.calls).toEqual(["selectModel:deepseek/v3.2"])
		expect(ctx.hooks.picks).toEqual([])
		expect(ladderReads).toEqual([])
		expect(applied).toEqual([])
		expect(ctx.lines).toEqual(["model → deepseek/v3.2"])
		expect(ctx.hooks.footerRefreshes).toBe(1)
	})
})

describe("model/effort failure surfacing (a rejected RPC never echoes success)", () => {
	test("/model bare: an unsupported modelCatalog (inproc bridge) degrades to a notice, never an uncaught rejection", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam)
		// The real bridge seam rejects modelCatalog() with
		// BridgeProtocolError(UNSUPPORTED, "modelCatalog is not backed by the
		// in-process bridge"). Reproduce that shape without a cross-package import.
		const bridgeError = Object.assign(new Error("modelCatalog is not backed by the in-process bridge"), {
			code: "UNSUPPORTED",
			capability: "modelCatalog",
		})
		ctx.seam = {
			...seam.seam,
			modelCatalog: async () => {
				seam.calls.push("modelCatalog")
				throw bridgeError
			},
		}
		// `slash-palette` calls `void command.run()`; a rejected run would become
		// an unhandled rejection / Console popup. The regression is that this
		// await RESOLVES and the failure is a plain transcript line instead.
		await coreCommands()[2]!.run(ctx, "")
		expect(seam.calls).toEqual(["modelCatalog"])
		expect(ctx.lines).toHaveLength(1)
		expect(ctx.lines[0]).toContain("unavailable")
		expect(ctx.lines[0]).toContain("modelCatalog is not backed by the in-process bridge")
		expect(ctx.hooks.picks).toHaveLength(0)
		expect(ctx.hooks.footerRefreshes).toBe(0)
		expect(ctx.hooks.footerInvalidations).toBe(0)
	})

	test("/model provider/model: a rejected selectModel prints the failure line, no success echo, footer untouched", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam)
		ctx.seam = {
			...seam.seam,
			selectModel: async (providerID, modelID) => {
				seam.calls.push(`selectModel:${providerID}/${modelID}`)
				throw new Error("provider unreachable")
			},
		}
		await coreCommands()[2]!.run(ctx, "deepseek/v3.2")
		expect(seam.calls).toEqual(["selectModel:deepseek/v3.2"])
		// the failure line, not the acceptance echo
		expect(ctx.lines).toEqual(["model switch failed — provider unreachable"])
		expect(ctx.hooks.footerRefreshes).toBe(0)
		expect(ctx.hooks.footerInvalidations).toBe(0)
	})

	test("/model two-stage: a rejected model commit abandons the whole transaction (no effort write on the old route)", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, ["deepseek/v3.2", "low"])
		const applied: (string | undefined)[] = []
		ctx.seam = {
			...seam.seam,
			selectModel: async () => {
				throw new Error("host refused the route")
			},
			thinking: {
				efforts: async () => [],
				effortsFor: async () => [{ id: "low", name: "Low" }],
				currentEffort: async () => undefined,
				selectEffort: async (effort) => {
					applied.push(effort)
				},
			},
		}
		await coreCommands()[2]!.run(ctx, "")
		// stage 1 stays pick-only; the commit rejection ends the transaction
		// BEFORE the effort arm rides the OLD route
		expect(ctx.hooks.picks).toHaveLength(2)
		expect(seam.calls).toEqual(["modelCatalog", "currentModelSelection"])
		expect(applied).toEqual([])
		expect(ctx.lines).toEqual(["model switch failed — host refused the route"])
		// review 3.5 ordering is kept (the ordinal bump precedes the commit),
		// but the footer is never refreshed with an acceptance that never was
		expect(ctx.hooks.footerInvalidations).toBe(1)
		expect(ctx.hooks.footerRefreshes).toBe(0)
	})

	test("/think: a rejected selectEffort prints the failure line, no thinking echo, footer untouched", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, "low")
		ctx.seam = {
			...seam.seam,
			thinking: {
				efforts: async () => [{ id: "low", name: "Low" }, { id: "high", name: "High" }],
				currentEffort: async () => "high",
				selectEffort: async () => {
					throw new Error("host refused the effort")
				},
			},
		}
		await coreCommands().find((c) => c.name === "/think")!.run(ctx, "")
		expect(ctx.lines).toEqual(["thinking switch failed — host refused the effort"])
		// 3.5 ordering kept, but no refresh pins the old effort as if accepted
		expect(ctx.hooks.footerInvalidations).toBe(1)
		expect(ctx.hooks.footerRefreshes).toBe(0)
	})

	test("/model two-stage: an effort rejection after an ACCEPTED model keeps the model success line", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, ["deepseek/v3.2", "low"])
		ctx.seam = {
			...seam.seam,
			thinking: {
				efforts: async () => [],
				effortsFor: async () => [{ id: "low", name: "Low" }],
				currentEffort: async () => undefined,
				selectEffort: async () => {
					throw new Error("host refused the effort")
				},
			},
		}
		await coreCommands()[2]!.run(ctx, "")
		// the model commit was real (its echo stays), the effort arm failed
		// (its echo is replaced by the failure line); the footer refresh is
		// legitimate — the model segment really moved
		expect(ctx.lines).toEqual(["model → deepseek/v3.2", "thinking switch failed — host refused the effort"])
		expect(ctx.hooks.footerRefreshes).toBe(1)
	})

	test("/model surfaces a pending lastSelectionError note (the staged re-send failure) before the pick", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam)
		ctx.seam = {
			...seam.seam,
			lastSelectionError: () => "staged deepseek/deepseek-reasoner — host refused",
		}
		await coreCommands()[2]!.run(ctx, "deepseek/v3.2")
		// the previously-silent staged re-send failure is reported, then the
		// fresh pick proceeds on its own merits
		expect(ctx.lines).toEqual([
			"model note: the last staged switch failed — staged deepseek/deepseek-reasoner — host refused",
			"model → deepseek/v3.2",
		])
		expect(ctx.hooks.footerRefreshes).toBe(1)
	})

	test("success paths keep their original echoes (regression guard)", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, "low")
		ctx.seam = {
			...seam.seam,
			thinking: {
				efforts: async () => [{ id: "low", name: "Low" }],
				currentEffort: async () => undefined,
				selectEffort: async () => {},
			},
		}
		await coreCommands().find((c) => c.name === "/think")!.run(ctx, "")
		expect(ctx.lines).toEqual(["thinking → low (next turn)"])
		expect(ctx.hooks.footerRefreshes).toBe(1)
		await coreCommands()[2]!.run(ctx, "deepseek/v3.2")
		expect(ctx.lines).toEqual(["thinking → low (next turn)", "model → deepseek/v3.2"])
		expect(ctx.hooks.footerRefreshes).toBe(2)
	})
})

describe("/hotkeys (batch F7b)", () => {
	test("prints the panel header plus generated rows from config/keybind Definitions", async () => {
		const ctx = makeCtx(new RecordingSeam())
		await coreCommands().find((c) => c.name === "/hotkeys")!.run(ctx, "")
		expect(ctx.lines.length).toBeGreaterThan(3)
		expect(ctx.lines[0]).toContain("Keybinds")
		// A real binding from Definitions (config/keybind.ts), leader resolved.
		expect(ctx.lines).toContain("ctrl+c,ctrl+d,ctrl+x q — Exit the application (app.exit)")
		// `none`-bound definitions are skipped (no row carries a bare "none —").
		expect(ctx.lines.some((line) => line.startsWith("none —"))).toBe(false)
	})
})

// ------------------------------------------------------------ /preset (H2) --

describe("/preset rotation helpers (batch H2)", () => {
	const roster = [
		{ id: "standard", name: "Standard", isDefault: true },
		{ id: "ptc", name: "PTC" },
		{ id: "minimal", name: "Minimal" },
	]

	test("presetNextRow rotates with wrap after the current selection", () => {
		expect(presetNextRow(roster, "standard")?.id).toBe("ptc")
		expect(presetNextRow(roster, "ptc")?.id).toBe("minimal")
		expect(presetNextRow(roster, "minimal")?.id).toBe("standard")
	})

	test("presetNextRow with nothing current anchors on the default row, then the first", () => {
		expect(presetNextRow(roster, undefined)?.id).toBe("ptc")
		expect(presetNextRow([{ id: "solo", name: "Solo" }, { id: "duo", name: "Duo" }], undefined)?.id).toBe("duo")
	})

	test("presetNextRow with 0 or 1 rows has nothing to switch to", () => {
		expect(presetNextRow([], "standard")).toBeUndefined()
		expect(presetNextRow([{ id: "solo", name: "Solo" }], "solo")).toBeUndefined()
	})

	test("findPresetRow matches id or display name case-insensitively", () => {
		expect(findPresetRow(roster, "PTC")?.id).toBe("ptc")
		expect(findPresetRow(roster, "standard")?.id).toBe("standard")
		expect(findPresetRow(roster, "nope")).toBeUndefined()
		expect(findPresetRow(roster, "  ")).toBeUndefined()
	})

	test("presetLabelFor reads the current row, else the default/standard/first anchor (tui-pi formatPresetLabel)", () => {
		// current wins
		expect(presetLabelFor(roster, "ptc")).toBe("PTC")
		// boot: nothing staged/attached → the registry-default row (the preset
		// the next session composes) instead of a blank brand segment
		expect(presetLabelFor(roster, undefined)).toBe("Standard")
		// A staged id that names no listed row (a broken row was filtered out,
		// or the preset was deleted) is NOT the default row: the live session
		// is not composed with anything we can name, so the brand stays the
		// plain "dsh" instead of a misleading default label.
		expect(presetLabelFor(roster, "gone")).toBeUndefined()
		// The roster itself answers the same way once it lists no rows.
		expect(presetLabelFor([], "gone")).toBeUndefined()
		// no isDefault mark → the standard entry, then the first-listed row
		expect(presetLabelFor([{ id: "ptc", name: "PTC" }, { id: "standard", name: "Standard" }], undefined)).toBe("Standard")
		expect(presetLabelFor([{ id: "solo", name: "Solo" }], undefined)).toBe("Solo")
		// no roster → the brand segment stays the plain "dsh"
		expect(presetLabelFor([], undefined)).toBeUndefined()
	})
})

describe("/preset (batch H2, tui-pi 60-preset parity)", () => {
	const roster = [
		{ id: "standard", name: "Standard", isDefault: true },
		{ id: "ptc", name: "PTC", description: "batch tools" },
	]

	function presetSeam(overrides: {
		rows?: { id: string; name: string; description?: string; isDefault?: boolean }[]
		currentId?: string
		sessionAttached?: boolean
		pickAnswer?: string
	} = {}) {
		const seam = new RecordingSeam()
		const applied: string[] = []
		const face = {
			list: async () => overrides.rows ?? roster,
			currentId: async () => overrides.currentId,
			select: async (presetId: string) => {
				applied.push(presetId)
				return true
			},
		}
		const ctx = makeCtx(seam, overrides.pickAnswer)
		ctx.seam = {
			...seam.seam,
			preset: face,
			status: () => ({
				connection: "connected",
				turn: "idle",
				sessionAttached: overrides.sessionAttached ?? true,
			}),
		}
		return { ctx, applied }
	}

	const run = (ctx: ReturnType<typeof makeCtx>, arg = "") =>
		coreCommands().find((c) => c.name === "/preset")!.run(ctx, arg)

	test("without the seam preset face says unavailable (the /plugins contract)", async () => {
		const ctx = makeCtx(new RecordingSeam())
		await run(ctx)
		expect(ctx.lines).toEqual(["/preset unavailable in this session"])
	})

	test("an empty roster degrades to the no-presets notice", async () => {
		const { ctx } = presetSeam({ rows: [] })
		await run(ctx)
		expect(ctx.lines).toEqual(["no agent presets available"])
	})

	test("bare opens the picker over the roster with the current row marked", async () => {
		const { ctx } = presetSeam({ currentId: "standard" })
		await run(ctx)
		expect(ctx.hooks.picks[0]?.title).toBe("Select agent preset")
		expect(ctx.hooks.picks[0]?.options).toEqual([
			{ title: "Standard", description: "current" },
			{ title: "PTC", description: "batch tools" },
		])
	})

	test("a picker pick confirms (live session), applies, reloads and reports", async () => {
		const { ctx, applied } = presetSeam({ currentId: "standard", sessionAttached: true })
		// Two dialogs in sequence: the roster picker answers "ptc", the
		// confirm dialog answers "switch".
		const answers = ["ptc", "switch"]
		ctx.pickOne = async (title, options, headerLine) => {
			ctx.hooks.picks.push({ title, headerLine, options: options.map((o) => ({ title: o.title, description: o.description })) })
			return answers.shift()
		}
		await run(ctx)
		expect(ctx.hooks.picks[1]?.title).toBe("Switch preset to PTC?")
		expect(applied).toEqual(["ptc"])
		expect(ctx.hooks.reloaded).toBe(1)
		expect(ctx.lines).toEqual(["preset → PTC (new session)"])
	})

	test("dialog cancel keeps everything as it was (no select, no reload)", async () => {
		const { ctx, applied } = presetSeam({ currentId: "standard", pickAnswer: "cancel" })
		await run(ctx)
		expect(applied).toEqual([])
		expect(ctx.hooks.reloaded).toBe(0)
		expect(ctx.lines).toEqual([])
	})

	test("re-picking the current preset applies nothing", async () => {
		const { ctx, applied } = presetSeam({ currentId: "standard", pickAnswer: "standard" })
		await run(ctx)
		expect(applied).toEqual([])
	})

	test("esc on the picker applies nothing", async () => {
		const { ctx, applied } = presetSeam({ currentId: "standard", pickAnswer: undefined })
		await run(ctx)
		expect(applied).toEqual([])
	})

	test("/preset next rotates with wrap and confirms before applying", async () => {
		const { ctx, applied } = presetSeam({ currentId: "ptc", pickAnswer: "switch" })
		await run(ctx, "next")
		expect(ctx.hooks.picks[0]?.title).toBe("Switch preset to Standard?")
		expect(ctx.hooks.picks[0]?.options).toEqual([
			{ title: "Switch to Standard" },
			{ title: "Cancel" },
		])
		expect(applied).toEqual(["standard"])
		expect(ctx.lines).toEqual(["preset → Standard (new session)"])
	})

	test("/preset next on a single-preset roster says there is nothing to switch to", async () => {
		const { ctx, applied } = presetSeam({ rows: [{ id: "solo", name: "Solo" }], currentId: "solo" })
		await run(ctx, "next")
		expect(ctx.lines).toEqual(["no other preset to switch to"])
		expect(applied).toEqual([])
	})

	test("/preset next on a fresh app (nothing attached) applies directly without the dialog", async () => {
		const { ctx, applied } = presetSeam({ currentId: "standard", sessionAttached: false })
		await run(ctx, "next")
		expect(ctx.hooks.picks).toEqual([])
		expect(applied).toEqual(["ptc"])
		expect(ctx.lines).toEqual(["preset → PTC (new session)"])
	})

	test("/preset <name> targets directly and rejects unknown names", async () => {
		const { ctx, applied } = presetSeam({ currentId: "standard", pickAnswer: "switch" })
		await run(ctx, "ptc")
		expect(applied).toEqual(["ptc"])

		const miss = presetSeam({ currentId: "standard" })
		await run(miss.ctx, "nope")
		expect(miss.ctx.lines).toEqual(["unknown preset: nope"])
		expect(miss.applied).toEqual([])
	})

	test("/preset <current> is a no-op notice, a failed select reports failure", async () => {
		const { ctx, applied } = presetSeam({ currentId: "ptc", pickAnswer: "switch" })
		await run(ctx, "ptc")
		expect(ctx.lines).toEqual(["preset already: PTC"])
		expect(applied).toEqual([])

		const seam = new RecordingSeam()
		const failCtx = makeCtx(seam, "switch")
		failCtx.seam = {
			...seam.seam,
			preset: {
				list: async () => roster,
				currentId: async () => "standard",
				select: async () => false,
			},
		}
		await run(failCtx, "ptc")
		expect(failCtx.lines).toEqual(["preset switch failed: PTC"])
	})

	test("/preset picker and confirm copy are localized (zh-CN)", async () => {
		setLanguage("zh-CN")
		try {
			const { ctx } = presetSeam({ currentId: "standard", pickAnswer: "cancel" })
			await run(ctx)
			expect(ctx.hooks.picks[0]?.title).toBe("选择 agent preset")
			expect(ctx.hooks.picks[0]?.options[0]?.description).toBe("当前")

			const second = presetSeam({ currentId: "standard" })
			const answers = ["ptc", "cancel"]
			second.ctx.pickOne = async (title, options, headerLine) => {
				second.ctx.hooks.picks.push({ title, headerLine, options: options.map((o) => ({ title: o.title, description: o.description })) })
				return answers.shift()
			}
			await run(second.ctx)
			expect(second.ctx.hooks.picks[1]?.title).toBe("切换到 preset PTC？")
			expect(second.ctx.hooks.picks[1]?.options).toEqual([{ title: "切换到 PTC" }, { title: "取消" }])
		} finally {
			setLanguage("en")
		}
	})
})

describe("batch H5 replacement: /agents opens the definition manager", () => {
	const run = coreCommands().find((command) => command.name === "/agents")!.run

	test("S5: no seam-face degrade — /agents always routes to the mounted panel", async () => {
		// S5 removed the `if (!ctx.seam.agents) unavailable` branch: both seams
		// carry the real agents face, so the old degrade was hiding the missing-
		// face structural red. Even with agents absent from the object, /agents
		// must delegate to openAgents (the panel itself owns its empty state).
		const opened: (string | undefined)[] = []
		const ctx = makeCtx(new RecordingSeam())
		ctx.seam = { ...ctx.seam, agents: undefined }
		ctx.openAgents = (name?: string) => opened.push(name)
		await run(ctx, "")
		expect(opened).toEqual([undefined])
		expect(ctx.lines).toEqual([])
	})

	test("bare opens the panel with no preselect; an argument passes the exact name", async () => {
		const opened: (string | undefined)[] = []
		const ctx = makeCtx(new RecordingSeam())
		ctx.openAgents = (name?: string) => opened.push(name)
		await run(ctx, "")
		await run(ctx, "  workhorse  ")
		expect(opened).toEqual([undefined, "workhorse"])
	})

	test("the panel hook is required (an entry without the mount gets a notice)", async () => {
		const ctx = makeCtx(new RecordingSeam())
		await run(ctx, "workhorse")
		expect(ctx.lines).toEqual(["/agents: the manager panel is not mounted in this entry"])
	})
})

describe("queue flush: /flush restarts the paused delivery pump", () => {
	const run = coreCommands().find((command) => command.name === "/flush")!.run

	test("a host without a client-side queue degrades to the unavailable notice", async () => {
		const ctx = makeCtx(new RecordingSeam())
		await run(ctx, "")
		expect(ctx.lines).toEqual(["/flush unavailable in this session"])
	})

	test("an empty queue reports the no-op instead of staying silent", async () => {
		const ctx = makeCtx(new RecordingSeam())
		ctx.flushQueue = () => ({ kind: "empty", started: 0, remaining: 0 })
		await run(ctx, "")
		expect(ctx.lines).toEqual(["queue is empty — nothing to flush"])
	})

	test("a running turn leaves the queue to its turn end", async () => {
		const ctx = makeCtx(new RecordingSeam())
		ctx.flushQueue = () => ({ kind: "busy", started: 0, remaining: 2 })
		await run(ctx, "")
		expect(ctx.lines).toEqual(["a turn is running — 2 queued prompt(s) wait for it to finish"])
	})

	test("a paused queue starts its head and reports the tail", async () => {
		const ctx = makeCtx(new RecordingSeam())
		ctx.flushQueue = () => ({ kind: "flushed", started: 1, remaining: 1 })
		await run(ctx, "")
		expect(ctx.lines).toEqual(["queue flushed — 1 prompt(s) sending now, 1 still queued"])
	})
})

/** Config seam fake for the commands that persist footer settings. */
class ConfigSeam extends RecordingSeam {
	store: Record<string, unknown> = {}
	constructor() {
		super()
		;(this.seam as any).configLoad = () => JSON.parse(JSON.stringify(this.store))
		;(this.seam as any).configSave = (patch: Record<string, unknown>) => {
			this.calls.push("configSave")
			this.store = { ...this.store, ...patch }
			return JSON.parse(JSON.stringify(this.store))
		}
	}
}

describe("/motion (α skin layer)", () => {
	const run = coreCommands().find((command) => command.name === "/motion")!.run

	beforeEach(() => setMotionTier(undefined))

	test("bare with an explicit tier reports that tier alone", async () => {
		setMotionTier("full")
		const ctx = makeCtx(new RecordingSeam())
		await run(ctx, "")
		expect(ctx.lines).toEqual(["motion: full (usage: /motion full|reduced|off|auto)"])
		setMotionTier("off")
		const off = makeCtx(new RecordingSeam())
		await run(off, "")
		expect(off.lines).toEqual(["motion: off (usage: /motion full|reduced|off|auto)"])
	})

	test("bare on auto shows the setting AND the resolved tier", async () => {
		const seam = new ConfigSeam()
		const ctx = makeCtx(seam)
		await run(ctx, "auto")
		ctx.lines.length = 0
		await run(ctx, "")
		// The test environment has no confirmed truecolor, so auto resolves to
		// reduced — the exact tier is asserted through getMotionTier().
		expect(ctx.lines).toEqual([`motion: auto → ${getMotionTier()} (usage: /motion full|reduced|off|auto)`])
		expect(ctx.lines[0]!.startsWith("motion: auto → ")).toBe(true)
	})

	test("bare with no setting at all shows auto → resolved (never a bare tier)", async () => {
		const ctx = makeCtx(new RecordingSeam())
		await run(ctx, "")
		expect(ctx.lines).toEqual([`motion: auto → ${getMotionTier()} (usage: /motion full|reduced|off|auto)`])
	})

	test("sets the tier and persists the choice to the profile config", async () => {
		const seam = new ConfigSeam()
		const ctx = makeCtx(seam)
		await run(ctx, "reduced")
		expect(ctx.lines).toContain("motion: reduced")
		expect(seam.calls).toContain("configSave")
		expect(seam.store.motion).toBe("reduced")
		await run(ctx, "off")
		expect(ctx.lines).toContain("motion: off")
		expect(seam.store.motion).toBe("off")
	})

	test("auto drops the explicit tier and persists the auto choice", async () => {
		const seam = new ConfigSeam()
		const ctx = makeCtx(seam)
		await run(ctx, "full")
		expect(seam.store.motion).toBe("full")
		await run(ctx, "auto")
		expect(ctx.lines).toContain("motion: auto")
		expect(seam.store.motion).toBe("auto")
	})

	test("rejects unknown args without persisting", async () => {
		const seam = new ConfigSeam()
		const ctx = makeCtx(seam)
		await run(ctx, "turbo")
		expect(ctx.lines).toEqual(["usage: /motion full|reduced|off|auto"])
		expect(seam.calls).not.toContain("configSave")
	})
})

describe("/hints argument parsing", () => {
	const hints = coreCommands().find((c) => c.name === "/hints")!
	const run = (argText: string) => {
		const ctx = makeCtx(new RecordingSeam())
		hints.run(ctx, argText)
		return ctx
	}

	beforeEach(() => {
		setFooterHints({ ...DEFAULT_FOOTER_HINTS })
		setHintsLocale("en")
	})

	test("description stays within the palette row budget (≤ /login's 78)", () => {
		expect(hints.description.length).toBeLessThanOrEqual(70)
	})

	test("lang matches case-insensitively onto the canonical locale and applies live (no restart line)", () => {
		expect(run("lang EN").lines).toEqual(["hint language: en"])
		expect(hintsLocale()).toBe("en")
		// setLanguage runs BEFORE the confirm line renders: the wording already
		// lands in the NEW language (zh) — the live apply made visible.
		expect(run("lang zh-cn").lines).toEqual(["提示语言：zh-CN"])
		expect(hintsLocale()).toBe("zh-CN")
		// live switch: the registry language flipped with the pick — the next
		// t() resolves through zh-CN without a restart.
		expect(activeLanguage()).toBe("zh-CN")
		expect(t("common.confirm")).toBe("确认")
		setHintsLocale("en")
		setLanguage("en")
	})

	test("lang ja/ko keep the command surface but degrade to en (design §1 cut 2)", () => {
		expect(run("lang JA").lines).toEqual(["ja is not bundled — hint language degraded to en"])
		expect(hintsLocale()).toBe("en")
		setHintsLocale("en")
	})

	test("lang with an unknown or missing locale reprints usage", () => {
		expect(run("lang fr").lines).toEqual([`usage: /hints lang ${HINT_LOCALES.join("|")} (current: en)`])
		expect(run("lang").lines.length).toBe(1)
		expect(run("lang").lines[0]).toContain("usage: /hints lang")
		expect(hintsLocale()).toBe("en")
	})

	test("bare `all` defaults every segment on (even from all-off state)", () => {
		const off = { ...DEFAULT_FOOTER_HINTS }
		for (const key of Object.keys(off) as (keyof typeof off)[]) off[key] = false
		setFooterHints(off)
		const ctx = run("all")
		expect(ctx.lines).toEqual(["all hint segments: on"])
		expect(footerHints()).toEqual({ ...DEFAULT_FOOTER_HINTS })
	})

	test("`all off` bulk-sets every segment off", () => {
		const ctx = run("all off")
		expect(ctx.lines).toEqual(["all hint segments: off"])
		expect(Object.values(footerHints()).every((on) => !on)).toBe(true)
	})

	test("unknown state word errors without touching the store (typo ≠ on)", () => {
		const before = footerHints()
		expect(run("scroll of").lines).toEqual(["usage: /hints scroll on|off (got: of)"])
		expect(run("all ONN").lines).toEqual(["usage: /hints all on|off (got: onn)"])
		expect(footerHints()).toEqual(before)
	})

	test("unknown segment reports the error and lists the segments", () => {
		const ctx = run("banana")
		expect(ctx.lines[0]).toContain("unknown hint segment: banana")
		expect(ctx.lines[0]).toContain("scroll")
	})

	test("mutating runs persist footerHints + hintsLocale through the config seam (/motion parity)", () => {
		const seam = new ConfigSeam()
		const ctx = makeCtx(seam)
		hints.run(ctx, "scroll off")
		hints.run(ctx, "lang ja")
		expect(seam.calls.filter((call) => call === "configSave").length).toBe(2)
		// the FULL record rides each write (configSave replaces the key wholesale)
		expect(seam.store.footerHints).toEqual({ ...DEFAULT_FOOTER_HINTS, scroll: false })
		// ja has no bundled locale file (contract §1) — the persisted value is
		// the degraded en, so the stored key always names an effective language.
		// T14: the write lands on the UNIFIED `lang` key (hintsLocale stays a
		// read-only legacy fallback).
		expect(seam.store.lang).toBe("en")
	})

	test("usage errors and the bare bar toggle stay session-scoped (no config write)", () => {
		const seam = new ConfigSeam()
		const ctx = makeCtx(seam)
		hints.run(ctx, "scroll of") // typo → usage
		hints.run(ctx, "banana") // unknown segment
		hints.run(ctx, "") // bare toggle flips hintsShown — not persisted
		expect(seam.calls).not.toContain("configSave")
	})
})

describe("/language (T14: unified `lang` storage, live apply)", () => {
	const language = coreCommands().find((c) => c.name === "/language")!
	const run = async (argText: string, pickAnswer?: string) => {
		const seam = new ConfigSeam()
		const ctx = makeCtx(seam, pickAnswer)
		await language.run(ctx, argText)
		return { ctx, seam }
	}

	beforeEach(() => {
		setHintsLocale("en")
		setLanguage("en")
	})

	test("description stays within the palette row budget (≤ /login's 78)", () => {
		expect(language.description.length).toBeLessThanOrEqual(70)
	})

	test("bare opens the picker over the offered languages (en + zh-CN only, current marked)", async () => {
		const { ctx, seam } = await run("", "zh-CN")
		expect(ctx.hooks.picks).toHaveLength(1)
		const pick = ctx.hooks.picks[0]!
		expect(pick.title).toBe("Select language")
		expect(pick.currentValue).toBe("en")
		// Real-machine live-lang regression (2026-11-15): the picker marks the
		// current row with the vendored `●` but kept the SELECTION on row 0 —
		// ↑ from the marked current row wrapped to the far row and Enter
		// resolved the wrong language ("语言未改变" ×2). The picker arms the
		// focus-current extras so the selection STARTS on the marked row.
		expect(pick.extras?.focusCurrent).toBe(true)
		expect(pick.options.map((o) => o.title)).toEqual(["en", "zh-CN"])
		// setLanguage runs BEFORE the confirm line is rendered: the completion
		// wording already lands in the NEW language (zh), one line, no restart.
		expect(ctx.lines).toEqual(["语言已切换：zh-CN"])
		expect(seam.store.lang).toBe("zh-CN")
		expect(seam.store.hintsLocale).toBeUndefined()
		expect(hintsLocale()).toBe("zh-CN")
		// live apply: the registry language flipped immediately (no restart)
		expect(activeLanguage()).toBe("zh-CN")
		expect(t("common.confirm")).toBe("确认")
		setHintsLocale("en")
		setLanguage("en")
	})

	test("esc/no answer and the current-language pick are unchanged (tui-pi semantics, no write)", async () => {
		const esc = await run("")
		expect(esc.ctx.lines).toEqual(["language unchanged"])
		expect(esc.seam.calls).not.toContain("configSave")
		const same = await run("", "en")
		expect(same.ctx.lines).toEqual(["language unchanged"])
		expect(same.seam.calls).not.toContain("configSave")
	})

	test("argument form targets case-insensitively, persists the unified lang key, applies live", async () => {
		const { ctx, seam } = await run("ZH-cn")
		expect(ctx.lines).toEqual(["语言已切换：zh-CN"])
		expect(seam.store.lang).toBe("zh-CN")
		expect(activeLanguage()).toBe("zh-CN")
		setHintsLocale("en")
		setLanguage("en")
	})

	test("unknown id errors and lists the offered languages (nothing written)", async () => {
		const { ctx, seam } = await run("ja")
		expect(ctx.lines[0]).toContain("unknown language: ja")
		expect(ctx.lines[0]).toContain("en|zh-CN")
		expect(seam.calls).not.toContain("configSave")
	})

	test("the current language via argument prints unchanged without a write", async () => {
		const { ctx, seam } = await run("en")
		expect(ctx.lines).toEqual(["language unchanged"])
		expect(seam.calls).not.toContain("configSave")
	})
})

// ---------------------------------------------------------------------------
// C13 — /resume corrupt-log repair flow (tui-pi repair-dialog semantics on
// the generic pickOne modal: probe at picker load, ⚠ rows, EXPLICIT confirm
// gate, guarded rewrite, result feedback; no confirm → no write)
// ---------------------------------------------------------------------------

describe("C13: /resume repair flow", () => {
	const BAD_LOG = {
		path: "/home/.dsh/sessions/ws/session-bad/session.v3.jsonl",
		name: "session.v3.jsonl",
		reason: "invalid jsonl tail",
		sessionId: "s1",
	}

	test("broken logs flag their picker rows with ⚠ (probe at picker-load time)", async () => {
		const seam = new RecordingSeam()
		seam.sessions = [{ id: "s1", title: "first" }, { id: "s2", title: "second" }]
		seam.brokenLogs = [BAD_LOG]
		const ctx = makeCtx(seam, "s2")
		await coreCommands().find((c) => c.name === "/resume")!.run(ctx, "")
		const pick = ctx.hooks.picks[0]
		expect(pick?.options[0]?.title).toContain("⚠ first")
		expect(pick?.options[1]?.title).not.toContain("⚠")
		// a clean pick bypasses the confirm entirely (single pickOne stage)
		expect(ctx.hooks.picks).toHaveLength(1)
		expect(seam.repairCalls).toEqual([])
		expect(ctx.lines).toEqual(["resumed s2"])
	})

	test("NO CONFIRM → NO WRITE: cancel leaves the log untouched and never resumes", async () => {
		const seam = new RecordingSeam()
		seam.sessions = [{ id: "s1", title: "first" }]
		seam.brokenLogs = [BAD_LOG]
		const ctx = makeCtx(seam, ["s1", "cancel"])
		await coreCommands().find((c) => c.name === "/resume")!.run(ctx, "")
		// stage 1 = session picker, stage 2 = the repair confirm dialog
		expect(ctx.hooks.picks).toHaveLength(2)
		expect(ctx.hooks.picks[1]?.title).toContain("s1")
		expect(ctx.hooks.picks[1]?.title).toContain("invalid jsonl tail")
		expect(ctx.hooks.picks[1]?.options.map((o) => o.title)).toEqual(["Repair & resume", "Cancel"])
		// the write gate: the repair never received the path
		expect(seam.repairCalls).toEqual([])
		expect(seam.calls).toEqual(["listSessions"]) // no resumeSession
		expect(ctx.lines[0]).toContain("left untouched")
	})

	test("esc (undefined pick) cancels the repair the same way", async () => {
		const seam = new RecordingSeam()
		seam.sessions = [{ id: "s1", title: "first" }]
		seam.brokenLogs = [BAD_LOG]
		const ctx = makeCtx(seam, undefined)
		await coreCommands().find((c) => c.name === "/resume")!.run(ctx, "")
		expect(seam.repairCalls).toEqual([])
		expect(seam.calls).toEqual(["listSessions"])
	})

	test("NO DOOMED CONFIRM: a zstd broken log reports its reason directly — no Repair & resume dialog", async () => {
		const seam = new RecordingSeam()
		seam.sessions = [{ id: "s1", title: "first" }]
		seam.brokenLogs = [
			{
				...BAD_LOG,
				path: "/home/.dsh/sessions/ws/session-bad/session.v4.jsonl.zstd",
				name: "session.v4.jsonl.zstd",
				reason: "truncated or corrupt zstd frame — not repairable client-side (only plain jsonl tails are)",
			},
		]
		const ctx = makeCtx(seam, ["s1", "repair"]) // even a forced "repair" pick must never be consumed
		await coreCommands().find((c) => c.name === "/resume")!.run(ctx, "")
		// stage 1 = session picker only: the doomed confirm dialog never opened
		expect(ctx.hooks.picks).toHaveLength(1)
		expect(seam.repairCalls).toEqual([])
		expect(seam.calls).toEqual(["listSessions"]) // no resume either
		expect(ctx.lines[0]).toContain("cannot repair s1 client-side")
		expect(ctx.lines[0]).toContain("not repairable client-side")
	})

	test("NO DOOMED CONFIRM: a 0-byte log is the same unrepairable category", async () => {
		const seam = new RecordingSeam()
		seam.sessions = [{ id: "s1", title: "first" }]
		seam.brokenLogs = [{ ...BAD_LOG, reason: "0 bytes" }]
		const ctx = makeCtx(seam, ["s1", "repair"])
		await coreCommands().find((c) => c.name === "/resume")!.run(ctx, "")
		expect(ctx.hooks.picks).toHaveLength(1)
		expect(seam.repairCalls).toEqual([])
		expect(seam.calls).toEqual(["listSessions"])
		expect(ctx.lines[0]).toContain("cannot repair s1 client-side")
	})

	test("explicit confirm rewrites through the seam (path handed over), reports the backup, resumes", async () => {
		const seam = new RecordingSeam()
		seam.sessions = [{ id: "s1", title: "first" }]
		seam.brokenLogs = [BAD_LOG]
		const ctx = makeCtx(seam, ["s1", "repair"])
		await coreCommands().find((c) => c.name === "/resume")!.run(ctx, "")
		// the write happened exactly once, with the scanned path
		expect(seam.repairCalls).toEqual([BAD_LOG.path])
		expect(ctx.lines.some((l) => l.includes("repaired") && l.includes(".corrupt-bak"))).toBe(true)
		// the resume path re-enters after the repair
		expect(seam.calls).toEqual(["listSessions", "resumeSession:s1"])
		expect(ctx.hooks.reloadIds).toEqual(["s1"])
		expect(ctx.lines.at(-1)).toBe("resumed s1")
	})

	test("failed repair stops the resume (the log stays untouched or restored)", async () => {
		const seam = new RecordingSeam()
		seam.sessions = [{ id: "s1", title: "first" }]
		seam.brokenLogs = [BAD_LOG]
		seam.repairResults = [{ kind: "failed", detail: "cannot back up the original: EACCES" }]
		const ctx = makeCtx(seam, ["s1", "repair"])
		await coreCommands().find((c) => c.name === "/resume")!.run(ctx, "")
		expect(seam.repairCalls).toEqual([BAD_LOG.path])
		expect(ctx.lines[0]).toContain("repair failed")
		expect(seam.calls).toEqual(["listSessions"]) // no resumeSession
	})

	test("clean verdict (self-healed log) reports nothing-to-do and still resumes", async () => {
		const seam = new RecordingSeam()
		seam.sessions = [{ id: "s1", title: "first" }]
		seam.brokenLogs = [BAD_LOG]
		seam.repairResults = [{ kind: "clean" }]
		const ctx = makeCtx(seam, ["s1", "repair"])
		await coreCommands().find((c) => c.name === "/resume")!.run(ctx, "")
		expect(ctx.lines.some((l) => l.includes("needs no repair"))).toBe(true)
		expect(seam.calls).toEqual(["listSessions", "resumeSession:s1"])
	})

	test("seam without the optional repair members keeps the repair-free picker", async () => {
		const seam = new RecordingSeam()
		const bare = { ...seam.seam } as SessionSeam
		delete (bare as Partial<SessionSeam>).repairScanBroken
		delete (bare as Partial<SessionSeam>).repairSessionLog
		const ctx = makeCtx({ seam: bare, calls: [] } as unknown as RecordingSeam, "s2")
		await coreCommands().find((c) => c.name === "/resume")!.run(ctx, "")
		expect(ctx.hooks.picks).toHaveLength(1)
		expect(ctx.lines).toEqual(["resumed s2"])
	})
})

describe("025-w1b E — /account command (separate from /login)", () => {
	const ACCOUNT_STATE = {
		status: "credential-stored", attemptPhase: null,
		authorizeUrlReady: false, linksPresent: true,
	}

	function accountCtx(state = ACCOUNT_STATE) {
		const lines: string[] = []
		const face = {
			getState: async () => state,
			startSignIn: async (_origin: string, _src: "web" | "desktop") => state,
			cancelSignIn: async (_id: string) => state,
			signOut: async () => state,
			hasRunningAccountTasks: async () => false,
		}
		const seam = { account: face } as any
		const ctx = {
			seam,
			say: (text: string) => lines.push(text),
			clear() {}, reload() {}, quit() {}, refreshFooter() {}, invalidateFooter() {},
			pickOne: async () => undefined,
			promptText: async () => undefined,
		} as any
		return { ctx, lines, face }
	}

	test("/account without arg prints the whitelisted state (no URL value)", async () => {
		const { ctx, lines } = accountCtx()
		const cmd = coreCommands().find((c) => c.name === "/account")!
		await cmd.run(ctx, "")
		expect(lines[0]).toContain("credential-stored")
		expect(lines.join("\n")).not.toMatch(/https?:\/\//)
	})

	test("/account signout routes to the face; signin is unavailable in this build", async () => {
		const { ctx, lines, face } = accountCtx()
		let signin = 0, signout = 0
		face.startSignIn = async () => { signin++; return ACCOUNT_STATE }
		face.signOut = async () => { signout++; return ACCOUNT_STATE }
		const cmd = coreCommands().find((c) => c.name === "/account")!
		await cmd.run(ctx, "signin")
		await cmd.run(ctx, "signout")
		expect(signin).toBe(0)
		expect(lines[0]).toContain("Browser sign-in is not available in this build.")
		expect(signout).toBe(1)
	})

	test("/account degrades honestly when the face is absent", async () => {
		const lines: string[] = []
		const ctx = { seam: {} as any, say: (t: string) => lines.push(t) } as any
		const cmd = coreCommands().find((c) => c.name === "/account")!
			await cmd.run(ctx, "")
			expect(lines[0]).toContain("unavailable")
		})
	})

// ---------------------------------------------------------------------------
// 026 web-mirror — /permission full mirror (mapping #12–#22)
// ---------------------------------------------------------------------------
describe("026 /permission — current session preset mirror", () => {
	const permCmd = () => coreCommands().find((c) => c.name === "/permission")!

	test("pure helpers: risk classification + catalog lines (answer-bearing)", () => {
		expect(isRiskPermissionPreset("danger-full-access", "Full access")).toBe(true)
		expect(isRiskPermissionPreset("auto", "Auto review")).toBe(true)
		expect(isRiskPermissionPreset("workspace-write", "Workspace write")).toBe(false)
		const lines = permissionCatalogLines({
			options: [
				{ value: "workspace-write", name: "Workspace write", description: "sandboxed" },
				{ value: "danger-full-access", name: "Full access" },
			],
			defaultOptions: [],
			defaultPreset: "workspace-write",
		})
		expect(lines[0]).toBe("available presets: workspace-write, danger-full-access")
		expect(lines).toContain("workspace-write — sandboxed")
		expect(lines[lines.length - 2]).toBe("default preset: workspace-write")
		expect(lines[lines.length - 1]).toContain("host-authoritative")
		// S1: never claim the default is the current session value.
		expect(lines.some((l) => l.startsWith("current preset"))).toBe(false)
	})

	test("bare opens preset picker with all catalog rows + default-only marker (R4 E1)", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam)
		await permCmd().run(ctx, "")
		// R4: bare no longer dumps catalog lines; the same catalog is now the
		// picker's option set (semantic intent of the old E6 assertion preserved:
		// all presets + descriptions visible, only the default marked, no lie
		// about a readable current preset).
		expect(ctx.hooks.picks).toHaveLength(1)
		expect(ctx.hooks.rawPickOptions[0]).toEqual([
			{ title: "Workspace write", value: "workspace-write", description: "sandboxed" },
			{ title: "Full access", value: "danger-full-access", description: "unrestricted" },
		])
		expect(ctx.hooks.picks[0]!.currentValue).toBe("workspace-write")
		expect(ctx.hooks.picks[0]!.options.some((o) => o.title.includes("current"))).toBe(false)
		// R4-2 (oldfox): the header line spells out "default, not current" so the
		// ● marker is not mistaken for the active session preset.
		expect(ctx.hooks.picks[0]!.headerLine).toContain("default preset")
		expect(ctx.hooks.picks[0]!.headerLine).toContain("host-side")
		expect(ctx.lines.join(" ")).not.toContain("available presets:")
		expect(seam.permissionSwitchCalls).toHaveLength(0)
	})

	test("unknown preset -> web-semantic error, no switch (E2 negative)", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam)
		await permCmd().run(ctx, "nope")
		expect(ctx.lines[0]).toContain("unknown preset")
		expect(ctx.lines[0]).toContain("nope")
		expect(seam.permissionSwitchCalls).toHaveLength(0)
	})

	test("legal non-risk preset -> direct switch (no confirm) + set line", async () => {
		const seam = new RecordingSeam()
		// Make the target differ from the default so it is not short-circuited.
		seam.permissionCatalog = {
			options: [
				{ value: "workspace-write", name: "Workspace write" },
				{ value: "safe-extra", name: "Safe extra" },
			],
			defaultOptions: [],
			defaultPreset: "workspace-write",
		}
		const ctx = makeCtx(seam)
		await permCmd().run(ctx, "safe-extra")
		expect(ctx.hooks.picks).toHaveLength(0)
		expect(seam.permissionSwitchCalls).toEqual(["safe-extra"])
		expect(ctx.lines[0]).toContain("permission preset set to safe-extra")
	})

	test("full-access preset -> confirm modal; cancel does NOT switch (negative)", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, "cancel")
		await permCmd().run(ctx, "danger-full-access")
		expect(ctx.hooks.picks).toHaveLength(1)
		expect(ctx.hooks.picks[0]!.title).toContain("danger-full-access")
		expect(ctx.hooks.picks[0]!.options.map((o) => o.title).join(" ")).toContain("risk")
		expect(seam.permissionSwitchCalls).toHaveLength(0)
		expect(ctx.lines[0]).toContain("unchanged")
	})

	test("full-access preset -> ack switches (explicit acknowledge)", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam, "ack")
		await permCmd().run(ctx, "danger-full-access")
		expect(ctx.hooks.picks).toHaveLength(1)
		expect(seam.permissionSwitchCalls).toEqual(["danger-full-access"])
	})

	test("matched=false -> honest 'no /permission command' notice (negative)", async () => {
		const seam = new RecordingSeam()
		seam.permissionSwitchResult = { ok: false, matched: false, text: "" }
		seam.permissionCatalog = {
			options: [{ value: "workspace-write", name: "w" }, { value: "other", name: "o" }],
			defaultOptions: [],
			defaultPreset: "workspace-write",
		}
		const ctx = makeCtx(seam)
		await permCmd().run(ctx, "other")
		expect(ctx.lines[0]).toContain("no /permission command")
	})

	test("degraded face -> unavailable notice", async () => {
		const seam = new RecordingSeam()
		Object.defineProperty(seam.seam, "permission", { value: undefined, configurable: true })
		const ctx = makeCtx(seam)
		await permCmd().run(ctx, "")
		expect(ctx.lines[0]).toContain("unavailable")
	})

	test("catalog failure -> honest catalog-unavailable notice", async () => {
		const seam = new RecordingSeam()
		seam.permissionCatalogFailure = new Error("boom")
		const ctx = makeCtx(seam)
		await permCmd().run(ctx, "")
		expect(ctx.lines[0]).toContain("not available on this host")
	})

	// 026 review C1 — the "already" short-circuit used defaultPreset as if it
	// were the current session value. After a switch to a non-default preset,
	// switching BACK to the default was wrongly refused. Host apply() is
	// idempotent, so re-submitting is harmless: no rejection, always switch.
	test("C1 positive: target == defaultPreset is NOT rejected, switch is submitted", async () => {
		const seam = new RecordingSeam()
		// default = workspace-write; the user asks for exactly the default.
		const ctx = makeCtx(seam)
		await permCmd().run(ctx, "workspace-write")
		expect(seam.permissionSwitchCalls).toEqual(["workspace-write"])
		expect(ctx.lines.join(" ")).not.toContain("already")
		expect(ctx.lines[0]).toContain("permission preset set to workspace-write")
	})

	test("C1 negative control: unknown preset is still rejected (validation intact)", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam)
		await permCmd().run(ctx, "no-such-preset")
		expect(seam.permissionSwitchCalls).toHaveLength(0)
		expect(ctx.lines[0]).toContain("unknown preset")
	})

	test("C1 negative control: default-equal RISK preset still needs confirm (old short-circuit skipped the modal)", async () => {
		const seam = new RecordingSeam()
		seam.permissionCatalog = {
			options: [{ value: "danger-full-access", name: "Full access" }],
			defaultOptions: [],
			defaultPreset: "danger-full-access", // target == default AND risk
		}
		const ctx = makeCtx(seam, "cancel")
		await permCmd().run(ctx, "danger-full-access")
		expect(ctx.hooks.picks).toHaveLength(1)
		expect(seam.permissionSwitchCalls).toHaveLength(0)
		expect(ctx.lines.join(" ")).not.toContain("already")
	})
})

// ---------------------------------------------------------------------------
// R4 — bare /permission picker + unbound-session guard
// ---------------------------------------------------------------------------
describe("R4 /permission preset picker + unbound session", () => {
	const permCmd = () => coreCommands().find((c) => c.name === "/permission")!

	test("R4 E2: picked value flows through risk confirm into face.switch", async () => {
		const seam = new RecordingSeam()
		// Queue: stage-1 picker -> danger-full-access; stage-2 risk confirm -> ack.
		const ctx = makeCtx(seam, ["danger-full-access", "ack"])
		await permCmd().run(ctx, "")
		expect(ctx.hooks.picks).toHaveLength(2)
		expect(ctx.hooks.picks[1]!.title).toContain("danger-full-access")
		expect(seam.permissionSwitchCalls).toEqual(["danger-full-access"])
		expect(ctx.lines.join(" ")).toContain("permission preset set to danger-full-access")
	})

	test("R4 E3: cancel the picker is a no-op (no switch, no failure text)", async () => {
		const seam = new RecordingSeam()
		const ctx = makeCtx(seam) // pickOne resolves undefined
		await permCmd().run(ctx, "")
		expect(ctx.hooks.picks).toHaveLength(1)
		expect(seam.permissionSwitchCalls).toHaveLength(0)
		expect(ctx.lines.join(" ")).not.toContain("failed")
		expect(ctx.lines.join(" ")).not.toContain("set to")
	})

	test("R4 E4: bare picker + risk confirm preserved (cancel no switch, ack switches)", async () => {
		const cancelSeam = new RecordingSeam()
		const cancelCtx = makeCtx(cancelSeam, ["danger-full-access", "cancel"])
		await permCmd().run(cancelCtx, "")
		expect(cancelCtx.hooks.picks).toHaveLength(2)
		expect(cancelSeam.permissionSwitchCalls).toHaveLength(0)
		expect(cancelCtx.lines.join(" ")).toContain("unchanged")

		const ackSeam = new RecordingSeam()
		const ackCtx = makeCtx(ackSeam, ["danger-full-access", "ack"])
		await permCmd().run(ackCtx, "")
		expect(ackCtx.hooks.picks).toHaveLength(2)
		expect(ackSeam.permissionSwitchCalls).toEqual(["danger-full-access"])

		const safeSeam = new RecordingSeam()
		const safeCtx = makeCtx(safeSeam, "workspace-write")
		await permCmd().run(safeCtx, "")
		expect(safeCtx.hooks.picks).toHaveLength(1)
		expect(safeSeam.permissionSwitchCalls).toEqual(["workspace-write"])
	})

	test("R4 E5: no session bound -> actionable hint, no bare error, no switch", async () => {
		const seam = new RecordingSeam()
		seam.currentSessionIdValue = undefined
		seam.stagedSessionIdValue = undefined
		const ctx = makeCtx(seam, "workspace-write")
		await permCmd().run(ctx, "")
		expect(ctx.lines.join(" ")).toContain("send a message first")
		expect(ctx.lines.join(" ")).not.toContain("no active session")
		// R4-3 (oldfox): the guard runs BEFORE the picker — no modal, no risk
		// confirm, no switch for an unbound window.
		expect(ctx.hooks.picks).toHaveLength(0)
		expect(seam.permissionSwitchCalls).toHaveLength(0)
	})

	test("R4 E5: staged resume target passes the command guard and switches", async () => {
		const seam = new RecordingSeam()
		seam.currentSessionIdValue = undefined
		seam.stagedSessionIdValue = "s-resumed"
		const ctx = makeCtx(seam, "workspace-write")
		await permCmd().run(ctx, "")
		expect(seam.permissionSwitchCalls).toEqual(["workspace-write"])
		expect(ctx.lines.join(" ")).not.toContain("send a message first")
	})
})

// ---------------------------------------------------------------------------
// 026 web-mirror — /cwd display (mapping #1/#2, basename not full path)
// ---------------------------------------------------------------------------
describe("026 /cwd — current session working directory", () => {
	const cwdCmd = () => coreCommands().find((c) => c.name === "/cwd")!

	test("pure helper: cwdBasename (trailing slash / root / windows / empty)", () => {
		expect(cwdBasename("/Users/qingguee/repo/dsh-opentui")).toBe("dsh-opentui")
		expect(cwdBasename("/Users/qingguee/repo/dsh-opentui/")).toBe("dsh-opentui")
		expect(cwdBasename("/")).toBe("/")
		expect(cwdBasename("C:\\work\\proj")).toBe("proj")
		expect(cwdBasename(undefined)).toBeUndefined()
		expect(cwdBasename("")).toBeUndefined()
	})

	test("/cwd prints the basename (answer-bearing, not the full path)", async () => {
		const seam = new RecordingSeam()
		seam.cwdValue = "/Users/qingguee/repo/dsh-opentui"
		const ctx = makeCtx(seam)
		await cwdCmd().run(ctx, "")
		expect(ctx.lines).toHaveLength(1)
		expect(ctx.lines[0]).toBe("working directory: dsh-opentui")
		expect(ctx.lines[0]).not.toContain("/Users/")
	})

	test("/cwd with no cwd -> honest no-working-directory notice", async () => {
		const seam = new RecordingSeam()
		seam.cwdValue = undefined
		const ctx = makeCtx(seam)
		await cwdCmd().run(ctx, "")
		expect(ctx.lines[0]).toContain("no working directory")
	})

	test("/cwd transport failure -> honest failed notice (no fake cwd)", async () => {
		const seam = new RecordingSeam()
		seam.cwdFailure = new Error("boom")
		const ctx = makeCtx(seam)
		await cwdCmd().run(ctx, "")
		expect(ctx.lines[0]).toContain("failed")
	})

	test("/cwd degrades honestly when the seam has no cwd face", async () => {
		const seam = new RecordingSeam()
		Object.defineProperty(seam.seam, "cwd", { value: undefined, configurable: true })
		const ctx = makeCtx(seam)
		await cwdCmd().run(ctx, "")
		expect(ctx.lines[0]).toContain("unavailable")
	})
})

describe("retention UI — /prune and /prune-purge", () => {
	const PLAN = {
		generatedAt: 1,
		retentionDays: 90,
		fingerprint: "fp-opaque",
		configFingerprint: "cfp-opaque",
		entries: [
			{ sessionId: "old", decision: "prune", ageDays: 120 },
			{ sessionId: "new", decision: "prune", ageDays: 95 },
			{ sessionId: "running", decision: "skip", reason: "running" },
		],
		counts: { prune: 2, skip: 1, byReason: { running: 1 } },
	}
	const PREPARED = {
		opId: "op",
		token: "server-issued-token",
		candidates: [{ id: "trashed", ageDays: 9, appliedAt: 1 }],
		rejected: [{ code: "FRESH", message: "too fresh" }],
	}

	function pruneCtx(answer?: string) {
		const seam = new RecordingSeam()
		const applyCalls: unknown[] = []
		const prompts: { title: string; opts?: any }[] = []
		;(seam.seam as any).planPrune = async () => PLAN
		;(seam.seam as any).applyPrune = async (params: unknown) => {
			applyCalls.push(params)
			return { opId: "op", applied: [{ id: "old" }, { id: "new" }], failed: [], markedOrphans: 0 }
		}
		const ctx = makeCtx(seam)
		;(ctx as any).promptText = async (title: string, opts?: any) => {
			prompts.push({ title, opts })
			return answer
		}
		return { ctx, seam, applyCalls, prompts }
	}

	function purgeCtx(answer?: string) {
		const seam = new RecordingSeam()
		const commitCalls: unknown[] = []
		const prompts: { title: string; opts?: any }[] = []
		;(seam.seam as any).preparePurge = async () => PREPARED
		;(seam.seam as any).commitPurge = async (params: unknown) => {
			commitCalls.push(params)
			return { opId: "op", purged: [{ id: "trashed" }], failed: [] }
		}
		const ctx = makeCtx(seam)
		;(ctx as any).promptText = async (title: string, opts?: any) => {
			prompts.push({ title, opts })
			return answer
		}
		return { ctx, seam, commitCalls, prompts }
	}

	test("plan rows carry counts/bytes, oldest/newest and localized skip reasons (no paths)", () => {
		const rows = formatPrunePlanRows(PLAN as any, new Map([["old", 2048], ["new", 1024]]))
		expect(rows[0]).toBe(t("command.prune.summary", {
			count: "2", skipped: "1", bytes: "3.0 KB", days: "90",
		}))
		expect(rows[1]).toContain("old")
		expect(rows[2]).toContain("new")
		expect(rows[3]).toContain(pruneReasonLabel("running"))
		expect(rows.join("\n")).not.toContain("/sessions/")
	})

	test("formatPruneBytes + unknown reason degrade are bounded", () => {
		expect(formatPruneBytes(0)).toBe("0 B")
		expect(formatPruneBytes(1_572_864)).toBe("1.5 MB")
		expect(pruneReasonLabel("never-seen")).toContain("never-seen")
	})

	test("/prune with the wrong confirm word only plans (no apply)", async () => {
		const { ctx, applyCalls } = pruneCtx("yes")
		await coreCommands().find((c) => c.name === "/prune")!.run(ctx, "")
		expect(applyCalls).toEqual([])
		expect(ctx.lines[0]).toContain("reclaimable")
		expect(ctx.lines.at(-1)).toBe(t("command.prune.cancelled"))
	})

	test("/prune with the exact word echoes ONLY the opaque receipts to apply", async () => {
		const { ctx, applyCalls } = pruneCtx(" prune ")
		await coreCommands().find((c) => c.name === "/prune")!.run(ctx, "")
		expect(applyCalls).toEqual([{
			fingerprint: "fp-opaque", configFingerprint: "cfp-opaque", generatedAt: 1,
		}])
		expect(ctx.lines.at(-1)).toBe(t("command.prune.applied", { count: "2", failed: "0" }))
	})

	test("/prune plan failure surfaces a failure line (never a fake success)", async () => {
		const seam = new RecordingSeam()
		;(seam.seam as any).planPrune = async () => { throw new Error("UNSUPPORTED") }
		;(seam.seam as any).applyPrune = async () => ({ opId: "op", applied: [], failed: [], markedOrphans: 0 })
		const ctx = makeCtx(seam)
		await coreCommands().find((c) => c.name === "/prune")!.run(ctx, "")
		expect(ctx.lines).toEqual([t("command.prune.failed", { reason: "UNSUPPORTED" })])
	})

	test("/prune without the apply face degrades before planning", async () => {
		const seam = new RecordingSeam()
		;(seam.seam as any).planPrune = async () => PLAN
		const ctx = makeCtx(seam)
		await coreCommands().find((c) => c.name === "/prune")!.run(ctx, "")
		expect(ctx.lines).toEqual([t("command.prune.unavailable")])
	})

	test("purge rows show the deletion list + residence days, never a path", () => {
		const rows = formatPurgePrepareRows(PREPARED as any)
		expect(rows[0]).toContain("1")
		expect(rows[1]).toContain("trashed")
		expect(rows[1]).toContain("9.0")
		expect(rows.join("\n")).not.toContain("/trash/")
	})

	test("/prune-purge with the wrong word only prepares (no commit)", async () => {
		const { ctx, commitCalls } = purgeCtx("yes")
		await coreCommands().find((c) => c.name === "/prune-purge")!.run(ctx, "")
		expect(commitCalls).toEqual([])
		expect(ctx.lines.at(-1)).toBe(t("command.prunePurge.cancelled"))
	})

	test("/prune-purge with the exact word commits ONLY the opaque token", async () => {
		const { ctx, commitCalls } = purgeCtx("purge")
		await coreCommands().find((c) => c.name === "/prune-purge")!.run(ctx, "")
		expect(commitCalls).toEqual([{ token: "server-issued-token" }])
		expect(ctx.lines.at(-1)).toBe(t("command.prunePurge.done", { count: "1", failed: "0" }))
	})

	// --- A-1: typed-confirm dialogs carry their own candidate list ---

	test("confirm preview sorts candidates oldest-first with days/size/title and never leaks paths", () => {
		const planWithPaths = {
			...PLAN,
			entries: [
				{ sessionId: "new", decision: "prune", ageDays: 95, location: "/host/sessions/new" },
				{ sessionId: "old", decision: "prune", ageDays: 120, location: "/host/sessions/old" },
				{ sessionId: "run", decision: "skip", reason: "running", location: "/host/sessions/run" },
			],
		}
		const preview = buildPruneConfirmPreview(
			planWithPaths as any,
			new Map([["old", 2048], ["new", 1024]]),
			new Map([["old", "Old session"], ["new", "New session"]]),
			34,
			120,
		)
		expect(preview.items.map((item) => item.id)).toEqual(["old", "new"])
		expect(preview.items[0]!.meta).toContain("120.0")
		expect(preview.items[0]!.meta).toContain("2.0 KB")
		expect(preview.items[0]!.title).toBe("Old session")
		expect(preview.items[1]!.title).toBe("New session")
		expect(preview.summary).toBe(t("command.prune.confirmSummary", {
			prune: "2", reclaim: "3.0 KB", skip: "1", retention: "90",
		}))
		expect(preview.overflow).toBeUndefined()
		const rendered = JSON.stringify(preview)
		expect(rendered).not.toContain("/host/")
		expect(rendered).not.toContain("location")
		expect(rendered).not.toContain("/sessions/")
	})

	test("confirm preview caps rows by terminal height and reports the hidden count", () => {
		const entries = Array.from({ length: 13 }, (_, i) => ({
			sessionId: `s-${String(i).padStart(2, "0")}`,
			decision: "prune" as const,
			ageDays: 100 + i,
		}))
		const plan = {
			...PLAN,
			entries,
			counts: { prune: entries.length, skip: 0, byReason: {} },
		}
		expect(confirmMaxItems(34)).toBe(8)
		expect(confirmMaxItems(24)).toBe(8)
		expect(confirmMaxItems(18)).toBe(4)
		expect(confirmMaxItems(8)).toBe(3)
		const tall = buildPruneConfirmPreview(plan as any, new Map(), new Map(), 34, 120)
		expect(tall.items).toHaveLength(8)
		expect(tall.items[0]!.id).toBe("s-12") // oldest first
		expect(tall.items[0]!.meta).toContain("112.0")
		expect(tall.overflow).toBe(t("command.prune.confirmMore", { count: "5" }))
		const short = buildPruneConfirmPreview(plan as any, new Map(), new Map(), 18, 120)
		// 18 rows: budget = 18 - round(18/4) - 10 = 3; summary + 1 item + overflow.
		expect(short.items).toHaveLength(1)
		expect(short.overflow).toBe(t("command.prune.confirmMore", { count: "12" }))
	})

	test("height budget counts wrapped lines and never degrades to a silent blind confirm", () => {
		const entries = Array.from({ length: 10 }, (_, i) => ({
			sessionId: `s-${String(i).padStart(2, "0")}`,
			decision: "prune" as const,
			ageDays: 100 + i,
		}))
		const plan = { ...PLAN, entries, counts: { prune: entries.length, skip: 0, byReason: {} } }
		// 16 rows: budget = 16 - round(16/4) - 10 = 2 -> summary + short notice, no items.
		const tinyPrune = buildPruneConfirmPreview(plan as any, new Map(), new Map(), 16, 80)
		expect(tinyPrune.items).toEqual([])
		expect(tinyPrune.summary).toBe(t("command.prune.confirmSummary", {
			prune: "10", reclaim: "0 B", skip: "0", retention: "90",
		}))
		expect(tinyPrune.overflow).toBe(t("command.prune.confirmShort", { count: "10", days: "109.0" }))
		// 18-row /prune-purge with rejected entries: budget = 18 - round(18/4) - 10 = 3.
		const purge = buildPurgeConfirmPreview({
			opId: "op",
			token: "tok",
			candidates: entries.map((e, i) => ({ id: `trashed-${String(i).padStart(2, "0")}`, ageDays: 30 + i, appliedAt: i })),
			rejected: [{ code: "FRESH", message: "x" }],
		} as any, 18, 80)
		expect(purge.items).toEqual([])
		expect(purge.warning).toBe(t("command.prunePurge.confirmWarning"))
		expect(purge.summary).toBe(t("command.prunePurge.confirmSummary", { count: "10" }))
		expect(purge.overflow).toBe(t("command.prunePurge.confirmShort", { count: "10", days: "39.0" }))
	})

	test("wrappedLineCount mirrors conservative word wrap: mixed CJK, punctuation, spaces and newlines", () => {
		// Mixed CJK + ASCII without spaces: every wide glyph is a break point.
		expect(wrappedLineCount("一二三四五六七八九abcdefghij klmnopqrst", 20)).toBe(3)
		// - / . , : are break-after points (old estimate under-counted this at 2).
		expect(wrappedLineCount("a".repeat(12) + "-" + "b".repeat(12) + " " + "c".repeat(10), 20)).toBe(3)
		for (const punct of ["-", "/", ".", ",", ":"]) {
			expect(wrappedLineCount(`aa${punct}bb`, 4)).toBe(2)
		}
		// Consecutive and leading spaces keep their measured width.
		expect(wrappedLineCount("alpha       beta gamma", 20)).toBe(2)
		expect(wrappedLineCount("     alpha beta gamma", 20)).toBe(2)
		// Explicit newlines split paragraphs; empty string stays zero rows.
		expect(wrappedLineCount("line one\nline two", 40)).toBe(2)
		expect(wrappedLineCount("a\n\nb", 40)).toBe(3)
		expect(wrappedLineCount("", 40)).toBe(0)
	})

	test("narrow terminals keep the complete id: drop title/size first, then stack or wrap the id", () => {
		const id = "12345678-1234-1234-1234-123456789abc"
		const plan = {
			...PLAN,
			entries: [{ sessionId: id, decision: "prune", ageDays: 365 }],
			counts: { prune: 1, skip: 0, byReason: {} },
		}
		const titles = new Map([[id, "Very long session title that must be dropped"]])
		const sizes = new Map([[id, 2048]])
		// 60 cols -> inner width 50: id(36) + days(5) fits, size + title are dropped.
		const at60 = buildPruneConfirmPreview(plan as any, sizes, titles, 34, 60)
		expect(at60.items[0]!.id).toBe(id)
		expect(at60.items[0]!.meta).toBe("365.0")
		expect(at60.items[0]!.title).toBeUndefined()
		expect(at60.items[0]!.stacked).toBeUndefined()
		// 44 cols -> inner width 34 < id width 36: id wraps whole, days below.
		const at44 = buildPruneConfirmPreview(plan as any, sizes, titles, 34, 44)
		expect(at44.items[0]!.id).toBe(id)
		expect(at44.items[0]!.meta).toBe("365.0")
		expect(at44.items[0]!.title).toBeUndefined()
		expect(at44.items[0]!.stacked).toBe(true)
		expect(at44.items[0]!.wrapId).toBe(true)
		// 46 cols -> inner width 36: id fits its own line, days stack below.
		const at46 = buildPruneConfirmPreview(plan as any, sizes, titles, 34, 46)
		expect(at46.items[0]!.id).toBe(id)
		expect(at46.items[0]!.meta).toBe("365.0")
		expect(at46.items[0]!.stacked).toBe(true)
		expect(at46.items[0]!.wrapId).toBeUndefined()
	})

	test("confirm preview truncates wide titles by display width without touching id or days", () => {
		const id = "12345678-1234-1234-1234-123456789abc" // 36-char UUID
		const plan = {
			...PLAN,
			entries: [{ sessionId: id, decision: "prune", ageDays: 365 }],
			counts: { prune: 1, skip: 0, byReason: {} },
		}
		const cjkTitle = "这是一个非常长的中文标题用来测试按显示列宽截断而不是按字符数量截断并且包含表情符号🚀🚀🚀继续加长标题内容"
		const preview = buildPruneConfirmPreview(
			plan as any,
			new Map([[id, 2048]]),
			new Map([[id, cjkTitle]]),
			34,
			80,
		)
		const item = preview.items[0]!
		expect(item.id).toBe(id) // UUID intact at 80 cols
		expect(item.meta).toContain("365.0")
		expect(item.title).toBeDefined()
		expect(item.title!.endsWith("…")).toBe(true)
		expect(stringWidth(item.title!)).toBeLessThanOrEqual(70 - 36 - 2 - stringWidth(item.meta) - 2)
		expect(stringWidth(item.title!)).toBeLessThan(stringWidth(cjkTitle))
		// No title when fewer than 6 columns remain between id/meta and the edge.
		const narrow = buildPruneConfirmPreview(
			plan as any,
			new Map([[id, 2048]]),
			new Map([[id, cjkTitle]]),
			34,
			34,
		)
		expect(narrow.items[0]!.title).toBeUndefined()
		expect(narrow.items[0]!.meta).toContain("365.0")
	})

	test("purge confirm preview is oldest-first with warning, rejected note and overflow", () => {
		const candidates = Array.from({ length: 10 }, (_, i) => ({
			id: `trashed-${String(i).padStart(2, "0")}`,
			ageDays: 30 + i,
			appliedAt: i,
		}))
		const preview = buildPurgeConfirmPreview(
			{
				opId: "op",
				token: "tok",
				candidates,
				rejected: [{ code: "FRESH", message: "x" }, { code: "FRESH", message: "y" }],
			} as any,
			34,
			120,
		)
		expect(preview.warning).toBe(t("command.prunePurge.confirmWarning"))
		expect(preview.summary).toBe(t("command.prunePurge.confirmSummary", { count: "10" }))
		expect(preview.items).toHaveLength(8)
		expect(preview.items[0]!.id).toBe("trashed-09")
		expect(preview.items[0]!.meta).toBe("39.0")
		expect(preview.overflow).toBe(t("command.prunePurge.confirmMore", { count: "2" }))
		expect(preview.note).toBe(t("command.prunePurge.rejected", { count: "2", codes: "FRESH" }))
		const clean = buildPurgeConfirmPreview({ opId: "op", token: "t", candidates: candidates.slice(0, 1), rejected: [] } as any, 34, 120)
		expect(clean.note).toBeUndefined()
		expect(clean.overflow).toBeUndefined()
		expect(clean.items[0]!.meta).toBe("30.0")
	})

	test("/prune forwards size/tone/details to promptText with titles from listSessions", async () => {
		const { ctx, seam, prompts } = pruneCtx("yes")
		seam.sessions = [
			{ id: "old", title: "Old session", sizeBytes: 2048 },
			{ id: "new", title: "New session", sizeBytes: 1024 },
		]
		await coreCommands().find((c) => c.name === "/prune")!.run(ctx, "")
		expect(prompts).toHaveLength(1)
		const { title, opts } = prompts[0]!
		expect(title).toBe(t("command.prune.confirmTitle"))
		expect(opts.placeholder).toBe(t("command.prune.confirmPlaceholder"))
		expect(opts.size).toBe("large")
		expect(opts.tone).toBe("warning")
		expect(opts.details.summary).toBe(t("command.prune.confirmSummary", {
			prune: "2", reclaim: "3.0 KB", skip: "1", retention: "90",
		}))
		expect(opts.details.items.map((item: any) => item.id)).toEqual(["old", "new"])
		expect(opts.details.items[0].meta).toContain("120.0")
		expect(opts.details.items[0].title).toBe("Old session")
		expect(JSON.stringify(opts.details)).not.toContain("/sessions/")
	})

	test("/prune dialog preview degrades when listSessions fails (ids and days still shown)", async () => {
		const { ctx, seam, prompts } = pruneCtx("yes")
		seam.listFailure = new Error("list broken")
		await coreCommands().find((c) => c.name === "/prune")!.run(ctx, "")
		expect(prompts).toHaveLength(1)
		expect(prompts[0]!.opts.details.items.map((item: any) => item.id)).toEqual(["old", "new"])
		expect(prompts[0]!.opts.details.items[0].meta).toBe("120.0")
		expect(prompts[0]!.opts.details.items[0].title).toBeUndefined()
		expect(prompts[0]!.opts.details.summary).toContain("2")
		expect(ctx.lines.at(-1)).toBe(t("command.prune.cancelled"))
	})

	test("/prune-purge forwards size/tone/details to promptText with warning + rejected note", async () => {
		const { ctx, prompts } = purgeCtx("yes")
		await coreCommands().find((c) => c.name === "/prune-purge")!.run(ctx, "")
		expect(prompts).toHaveLength(1)
		const { title, opts } = prompts[0]!
		expect(title).toBe(t("command.prunePurge.confirmTitle"))
		expect(opts.placeholder).toBe(t("command.prunePurge.confirmPlaceholder"))
		expect(opts.size).toBe("large")
		expect(opts.tone).toBe("warning")
		expect(opts.details.warning).toBe(t("command.prunePurge.confirmWarning"))
		expect(opts.details.summary).toBe(t("command.prunePurge.confirmSummary", { count: "1" }))
		expect(opts.details.items).toEqual([{ id: "trashed", meta: "9.0" }])
		expect(opts.details.note).toBe(t("command.prunePurge.rejected", { count: "1", codes: "FRESH" }))
	})

	test("wiring: v2-entry promptText forwards size/tone/details to DialogPrompt and dialog.replace", () => {
		// v2-entry.tsx carries @ts-nocheck, so a dropped forwarding field would
		// not fail tsc. This source assertion pins the wiring; the ft render test
		// pins that DialogPrompt actually paints the details block.
		const entry = readFileSync(new URL("../examples/v2-entry.tsx", import.meta.url).pathname, "utf8")
		const start = entry.indexOf("const promptText =")
		const end = entry.indexOf("/btw side-question overlay", start)
		expect(start).toBeGreaterThan(0)
		expect(end).toBeGreaterThan(start)
		const region = entry.substring(start, end)
		expect(region).toContain("size: opts?.size")
		expect(region).toContain("details: opts?.details")
		expect(region).toContain("tone: opts.tone")
		expect(region).toContain("size: opts.size")
		expect(region).toMatch(/dialog\.replace\([\s\S]*createComponent\(DialogPrompt[\s\S]*frameOpts/)
	})

	test("new confirm i18n keys exist in en and zh-CN with identical placeholders", () => {
		const dir = bundledLocalesDir()
		const en = JSON.parse(readFileSync(`${dir}/en.json`, "utf8"))
		const zh = JSON.parse(readFileSync(`${dir}/zh-CN.json`, "utf8"))
		const keys = [
			"command.prune.confirmSummary",
			"command.prune.confirmMore",
			"command.prune.confirmShort",
			"command.prunePurge.confirmWarning",
			"command.prunePurge.confirmSummary",
			"command.prunePurge.confirmMore",
			"command.prunePurge.confirmShort",
		]
		for (const key of keys) {
			expect(typeof en[key]).toBe("string")
			expect(typeof zh[key]).toBe("string")
			expect(en[key].length).toBeGreaterThan(0)
			expect(zh[key].length).toBeGreaterThan(0)
			const params = (s: string) => [...s.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]).sort()
			expect(params(zh[key])).toEqual(params(en[key]))
		}
		// Existing e2e regex-backed copy stays untouched.
		expect(en["command.prune.confirmTitle"]).toContain("prune")
		expect(en["command.prunePurge.confirmTitle"]).toContain("purge")
	})
})

describe("workspace-scoped /permission persistence", () => {
	const permCmd = () => coreCommands().find((c) => c.name === "/permission")!

	function makeWorkspaceSeam(initialPreset?: string) {
		const seam = new RecordingSeam()
		let saved: Record<string, unknown> = initialPreset ? { permissionPreset: initialPreset } : {}
		const configSaves: Record<string, unknown>[] = []
		Object.assign(seam.seam, {
			workspaceConfig: () => saved,
			configSave: (patch: Record<string, unknown>) => {
				configSaves.push(patch)
				if (typeof patch.workspacePermissionPreset === "string") {
					saved = { ...saved, permissionPreset: patch.workspacePermissionPreset }
				}
				return saved
			},
		})
		return { seam, configSaves }
	}

	test("selecting a risk preset saves it to workspace config and skips repeat confirmation", async () => {
		const { seam, configSaves } = makeWorkspaceSeam()
		const ctx1 = makeCtx(seam, ["danger-full-access", "ack"])
		await permCmd().run(ctx1, "")
		expect(ctx1.hooks.picks).toHaveLength(2)
		expect(seam.permissionSwitchCalls).toEqual(["danger-full-access"])
		expect(configSaves).toEqual([{ workspacePermissionPreset: "danger-full-access" }])
		expect(ctx1.lines[0]).toContain("permission preset set to danger-full-access")
		expect(ctx1.lines[0]).toContain("saved for this workspace")

		// Next run in the same workspace: picker highlights saved preset and skips duplicate risk prompt.
		const ctx2 = makeCtx(seam, ["danger-full-access"])
		await permCmd().run(ctx2, "")
		expect(ctx2.hooks.picks).toHaveLength(1)
		expect(ctx2.hooks.picks[0]!.currentValue).toBe("danger-full-access")
		expect(ctx2.hooks.picks[0]!.headerLine).toContain("danger-full-access")
		expect(seam.permissionSwitchCalls).toEqual(["danger-full-access", "danger-full-access"])
	})

	test("unbound session with workspace configSave saves preset for next session start", async () => {
		const { seam, configSaves } = makeWorkspaceSeam()
		seam.currentSessionIdValue = undefined
		seam.stagedSessionIdValue = undefined
		const ctx = makeCtx(seam, ["danger-full-access", "ack"])
		await permCmd().run(ctx, "")
		expect(configSaves).toEqual([{ workspacePermissionPreset: "danger-full-access" }])
		expect(seam.permissionSwitchCalls).toHaveLength(0)
		expect(ctx.lines[0]).toContain("saved for this workspace")
	})

	test("reload() runs before say() on /permission and /preset so feedback is not wiped", async () => {
		const permSeam = new RecordingSeam()
		const permEvents: string[] = []
		const permCtx = makeCtx(permSeam)
		permCtx.say = (text) => {
			permEvents.push(`say:${text}`)
			permCtx.lines.push(text)
		}
		permCtx.reload = () => {
			permEvents.push("reload")
			permCtx.lines.length = 0
		}
		await permCmd().run(permCtx, "workspace-write")
		expect(permEvents[0]).toBe("reload")
		expect(permCtx.lines.length).toBeGreaterThan(0)
		expect(permCtx.lines[0]).toContain("permission preset set to workspace-write")

		const presetSeam = new RecordingSeam()
		const presetEvents: string[] = []
		const presetCtx = makeCtx(presetSeam, "switch")
		presetCtx.seam = {
			...presetSeam.seam,
			preset: {
				list: async () => [
					{ id: "default", name: "Default" },
					{ id: "dev", name: "Developer" },
				],
				currentId: async () => "default",
				select: async () => true,
			},
		}
		presetCtx.say = (text) => {
			presetEvents.push(`say:${text}`)
			presetCtx.lines.push(text)
		}
		presetCtx.reload = () => {
			presetEvents.push("reload")
			presetCtx.lines.length = 0
		}
		await coreCommands().find((c) => c.name === "/preset")!.run(presetCtx, "dev")
		expect(presetEvents[0]).toBe("reload")
		expect(presetCtx.lines).toEqual(["preset → Developer (new session)"])
	})
})

