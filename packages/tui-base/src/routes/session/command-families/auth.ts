import { t } from "../../../i18n"
import type {
	SeamAccountState,
	SeamConfigurableProviderRow,
	SeamLoginRoute,
	SeamRegisterRoutePlan,
	SeamSettingsMutateResult,
	SeamSettingsOp,
	SessionSeam,
} from "../../../seams/session"
import {
	CUSTOM_STEPS,
	LOGIN_PICKER_TITLE,
	PROVIDER_CATALOG,
	buildCustomEntry,
	catalogEntriesFromDirectory,
	deriveKeyRef,
	providerProfileFor,
	validateBaseUrl,
	validateRouteId,
	type CatalogEntry,
	type LoginMode,
} from "../login"
import {
	isRepairableLogRow,
	repairConfirmBody,
	repairConfirmOptions,
	type BrokenLogRow,
} from "../resume-picker"
import type { SlashCommandContext } from "../commands"

type SettingsMutate = (ns: string, ops: SeamSettingsOp[], revision?: number) => Promise<SeamSettingsMutateResult>

function seamFailureReason(error: unknown): string {
	return String(error instanceof Error ? error.message : error).slice(0, 150)
}

export interface LoginFace {
	credentialStatus(ref: string): Promise<{ configured: boolean }>
	login(ref: string, apiKey: string): Promise<void>
	logout(ref: string): Promise<void>
	routes(): Promise<SeamLoginRoute[]>
	registerRoute(providerId: string, profile: Record<string, unknown> | undefined): Promise<SeamRegisterRoutePlan>
}

export async function applyRoutePlan(
	plan: SeamRegisterRoutePlan,
	settings: SettingsMutate | undefined,
	onFailure: (reason: string) => void,
): Promise<boolean> {
	if (plan.kind === "invalid") {
		onFailure(plan.reason)
		return false
	}
	if (plan.kind === "noop") return true
	if (settings === undefined) {
		onFailure("host settings channel unavailable")
		return false
	}
	const result = await settings(plan.ns, plan.ops).catch((error: unknown) => ({
		ok: false as const,
		conflict: false,
		error: error instanceof Error ? error.message : String(error),
	}))
	if (!result.ok) {
		onFailure(result.error)
		return false
	}
	return true
}

/** A step title with an inline validation error appended (re-prompt view). */
export function loginStepTitle(stepTitle: string, error?: string): string {
	return error ? `${stepTitle} — ${error}` : stepTitle
}

export function profileDirsAgree(seam: SessionSeam, say: (text: string) => void): boolean {
	const state = seam.settings?.profileConsistency?.()
	if (!state || state.ok) return true
	say(t("command.profile.mismatch", { clientDir: state.clientDir, hostDir: state.hostDir }))
	return false
}

async function resolveEntryKeyRef(entry: CatalogEntry, seam?: SessionSeam): Promise<string> {
	if (entry.settingsNs === "llm-deepseek" || entry.id === "deepseek-official") {
		try {
			const doc = await seam?.settings?.describe()
			if (doc?.source === "host") {
				const row = doc.namespaces.find((n) => n.ns === "llm-deepseek")
				if (row?.value && typeof row.value === "object" && !Array.isArray(row.value)) {
					const env = (row.value as Record<string, unknown>).apiKeyEnv
					if (typeof env === "string" && env.trim() !== "") return env.trim()
				}
			}
		} catch {
			// Fall back to entry.keyRef / DEEPSEEK_API_KEY when settings describe fails.
		}
		return entry.keyRef ?? "DEEPSEEK_API_KEY"
	}
	return entry.keyRef ?? deriveKeyRef(entry.id)
}

export async function commitLoginRoute(
	say: (text: string) => void,
	face: LoginFace,
	entry: CatalogEntry,
	key: string,
	settings?: SettingsMutate,
	seam?: SessionSeam,
): Promise<void> {
	if (!key.trim()) {
		say(t("command.login.cancelledEmptyKey"))
		return
	}
	if (seam && !profileDirsAgree(seam, say)) return
	const keyRef = entry.keyRef ?? (await resolveEntryKeyRef(entry, seam))
	if (entry.settingsNs === "llm-deepseek" || entry.id === "deepseek-official") {
		try {
			await face.login(keyRef, key)
		} catch (e) {
			say(t("command.login.keyStoreFailed", { id: entry.id, detail: String(e instanceof Error ? e.message : e).slice(0, 150) }))
			return
		}
		say(t("command.login.credentialStored", { name: entry.name, ref: keyRef }))
		return
	}
	if (entry.settingsNs !== undefined && entry.settingsNs !== "llm-pi-ai") {
		say(
			t("command.login.routeRegistrationFailed", {
				id: entry.id,
				reason: `unsupported provider settings namespace "${entry.settingsNs}"`,
			}),
		)
		return
	}
	const plan = await face.registerRoute(entry.id, providerProfileFor(entry))
	const registered = await applyRoutePlan(plan, settings, (reason) => {
		say(t("command.login.routeRegistrationFailed", { id: entry.id, reason }))
	})
	if (!registered) {
		return
	}
	try {
		await face.login(keyRef, key)
	} catch (e) {
		say(t("command.login.keyStoreFailed", { id: entry.id, detail: String(e instanceof Error ? e.message : e).slice(0, 150) }))
		return
	}
	say(t("command.login.subscribed", { name: entry.name }))
}

export async function offerCorruptedLogRepair(
	ctx: Pick<SlashCommandContext, "say" | "pickOne"> & { seam: SessionSeam },
	sessionId: string,
	broken: readonly BrokenLogRow[],
): Promise<boolean> {
	if (broken.length === 0) {
		ctx.say(t("command.repair.noBrokenLog", { id: sessionId }))
		return false
	}
	if (!ctx.seam.repairSessionLog) {
		ctx.say(t("command.repair.unavailable"))
		return false
	}
	const unrepairable = broken.filter((row) => !isRepairableLogRow(row))
	if (unrepairable.length > 0) {
		ctx.say(
			t("command.repair.unrepairable", { id: sessionId, detail: repairConfirmBody(unrepairable).join("; ") }),
		)
		return false
	}
	const confirm = await ctx.pickOne(
		`Session ${sessionId} has a broken log (${repairConfirmBody(broken).join("; ")}) — repair it?`,
		repairConfirmOptions(),
	)
	if (confirm !== "repair") {
		ctx.say(t("command.repair.cancelled", { detail: repairConfirmBody(broken).join("; ") }))
		return false
	}
	for (const row of broken) {
		const result = ctx.seam.repairSessionLog(row.path)
		if (result.kind === "failed") {
			ctx.say(t("command.repair.failed", { name: row.name, detail: result.detail }))
			return false
		}
		if (result.kind === "clean") {
			ctx.say(t("command.repair.notNeeded", { name: row.name }))
		} else {
			ctx.say(t("command.repair.done", { name: row.name, backupPath: result.backupPath }))
		}
	}
	return true
}

export async function resolveLoginCatalog(
	seam: SessionSeam,
	say: (text: string) => void,
): Promise<{ entries: CatalogEntry[]; degraded: boolean; warning?: string }> {
	const dir = seam.providerDirectory
	if (!dir) return { entries: [...PROVIDER_CATALOG], degraded: false }
	let registered: { id: string; name: string }[] = []
	let configurable: SeamConfigurableProviderRow[] = []
	let failed = false
	try {
		registered = await dir.registered()
	} catch {
		failed = true
	}
	try {
		configurable = await dir.configurable()
	} catch {
		failed = true
	}
	const real = catalogEntriesFromDirectory(registered, configurable)
	if (real.length === 0) {
		return { entries: [...PROVIDER_CATALOG], degraded: true, warning: t("command.login.directoryDegraded") }
	}
	if (failed) {
		const warning = t("command.login.directoryPartial")
		say(warning)
		return { entries: real, degraded: false, warning }
	}
	return { entries: real, degraded: false }
}

export async function commitCatalogLogin(
	ctx: Pick<SlashCommandContext, "promptText" | "say" | "seam">,
	face: LoginFace,
	entry: CatalogEntry,
	warning?: string,
): Promise<void> {
	const keyRef = await resolveEntryKeyRef(entry, ctx.seam)
	const key = await ctx.promptText?.(
		`API key for ${entry.name} (${keyRef})`,
		warning === undefined ? { mask: true } : { mask: true, details: { warning, items: [] } },
	)
	if (key === undefined) return
	await commitLoginRoute(
		ctx.say,
		face,
		{ ...entry, keyRef },
		key,
		ctx.seam.settings?.mutate?.bind(ctx.seam.settings),
		ctx.seam,
	)
}

export async function runCustomLoginChain(
	ctx: Pick<SlashCommandContext, "promptText" | "say" | "seam">,
	face: LoginFace,
	existingRoutes: string[],
): Promise<void> {
	const answers: { routeId?: string; displayName?: string; protocol?: string; baseURL?: string; models?: string } = {}
	for (let step = 0; step < CUSTOM_STEPS.length; step++) {
		const def = CUSTOM_STEPS[step]!
		let error: string | undefined
		let value: string | undefined
		for (;;) {
			value = await ctx.promptText?.(loginStepTitle(def.title, error), { mask: def.mask })
			if (value === undefined) {
				ctx.say(t("command.login.cancelled"))
				return
			}
			const trimmed = value.trim()
			if (!trimmed && def.optional) break
			if (!trimmed && !def.optional) {
				error = "this field is required"
				continue
			}
			if (step === 0) error = validateRouteId(trimmed, existingRoutes)
			else if (step === 3) error = validateBaseUrl(trimmed)
			else error = undefined
			if (!error) break
		}
		const trimmed = value!.trim()
		if (step === 0) answers.routeId = trimmed
		else if (step === 1) answers.displayName = trimmed
		else if (step === 2) answers.protocol = trimmed
		else if (step === 3) answers.baseURL = trimmed
		else if (step === 4) answers.models = trimmed
		else {
			const entry = buildCustomEntry(answers as { routeId: string; baseURL: string; models: string })
			await commitLoginRoute(ctx.say, face, entry, trimmed, ctx.seam.settings?.mutate?.bind(ctx.seam.settings), ctx.seam)
			return
		}
	}
}

export function loginModeOptions(): { title: string; value: LoginMode; description: string }[] {
	return [
		{ title: t("command.login.mode.account.title"), value: "account", description: t("command.login.mode.account.hint") },
		{ title: t("command.login.mode.thirdParty.title"), value: "third-party", description: t("command.login.mode.thirdParty.hint") },
		{ title: t("command.login.mode.custom.title"), value: "custom", description: t("command.login.mode.custom.hint") },
	]
}

export async function runThirdPartyLogin(
	ctx: Pick<SlashCommandContext, "promptText" | "say" | "seam" | "pickOne">,
	face: LoginFace,
): Promise<void> {
	const { entries, degraded, warning } = await resolveLoginCatalog(ctx.seam, ctx.say)
	if (degraded) ctx.say(t("command.login.directoryDegraded"))
	const picked = await ctx.pickOne(
		LOGIN_PICKER_TITLE,
		entries.map((e) => ({ title: e.name, value: e.id, description: e.hint })),
		warning,
	)
	if (!picked) return
	const entry = entries.find((e) => e.id === picked)
	if (!entry) return
	await commitCatalogLogin(ctx, face, entry, warning)
}

export async function runAccountFlow(
	ctx: Pick<SlashCommandContext, "say" | "seam">,
	argText: string,
): Promise<void> {
	const face = ctx.seam.account
	if (!face) {
		ctx.say(t("command.account.unavailable"))
		return
	}
	const show = (state: SeamAccountState): void => {
		ctx.say(t("command.account.state", {
			status: state.status ?? "—",
			phase: state.attemptPhase ?? "—",
			urlReady: state.authorizeUrlReady ? "✓" : "—",
			links: state.linksPresent ? "✓" : "—",
		}))
	}
	const arg = argText.trim().toLowerCase()
	try {
		if (!arg || arg === "state") show(await face.getState())
		else if (arg === "signin") {
			ctx.say(t("command.account.signinUnavailable"))
			return
		}
		else if (arg === "signout") show(await face.signOut())
		else ctx.say(t("command.account.unknownAction", { action: argText.trim() }))
	} catch (error) {
		ctx.say(t("command.account.failed", { reason: seamFailureReason(error) }))
	}
}

export async function runAccountEntrance(
	ctx: Pick<SlashCommandContext, "say" | "seam" | "pickOne">,
): Promise<void> {
	if (!ctx.seam.account) {
		ctx.say(t("command.account.unavailable"))
		return
	}
	const action = await ctx.pickOne(t("command.login.account.title"), [
		{ title: t("command.login.account.state"), value: "state" },
		{ title: t("command.login.account.signout"), value: "signout" },
	])
	if (!action) return
	await runAccountFlow(ctx, action)
}

export interface LogoutTarget {
	id: string
	name: string
	ref: string
	custom: boolean
}

export function logoutTargets(routes: readonly SeamLoginRoute[]): LogoutTarget[] {
	return routes.map((route) => {
		const entry = PROVIDER_CATALOG.find((e) => e.id === route.id)
		return {
			id: route.id,
			name: route.displayName ? route.displayName : (entry?.name ?? route.id),
			ref: route.apiKeyEnv ?? deriveKeyRef(route.id),
			custom: route.declared === true || entry === undefined,
		}
	})
}
