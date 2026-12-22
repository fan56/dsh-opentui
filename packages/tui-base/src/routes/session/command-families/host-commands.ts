import { t } from "../../../i18n"
import type { SeamHostCommandRow } from "../../../seams/session"
import { ORCHESTRATOR_CONFIG_NS, enableOrchestratorOpsForDoc } from "../orchestrator-config"
import { commitHostWrite } from "../settings-panel"
import type { SlashCommand, SlashCommandContext } from "../commands"

/** Max host rows merged into the palette; the rest are dropped. */
const HOST_COMMAND_CAP = 100

/**
 * Execute `/orchestrator ...` with config/view panel shortcuts and settings
 * auto-enable on `/orchestrator on`.
 */
export async function runOrchestratorCommand(
	ctx: SlashCommandContext,
	argText: string,
): Promise<"handled" | "not-found"> {
	const trimmed = argText.trim()
	const sub = trimmed.toLowerCase()
	if (sub === "config" || sub.startsWith("config ")) {
		if (ctx.openOrchestratorConfig !== undefined) {
			const opened = await ctx.openOrchestratorConfig()
			if (opened !== false) return "handled"
		}
	}
	if (sub === "view" || sub.startsWith("view ")) {
		if (ctx.openOrchestratorView !== undefined) {
			ctx.openOrchestratorView()
			return "handled"
		}
	}
	const line = trimmed !== "" ? `/orchestrator ${trimmed}` : "/orchestrator"
	if (ctx.seam?.hostCommands === undefined) return "not-found"
	try {
		let result = await ctx.seam.hostCommands.execute(line)
		if (
			sub === "on" &&
			typeof result?.text === "string" &&
			/disabled\s*\(config/i.test(result.text) &&
			ctx.seam.settings !== undefined
		) {
			try {
				const doc = await ctx.seam.settings.describe()
				const auto = doc.writable ? enableOrchestratorOpsForDoc(doc, process.cwd()) : undefined
				if (auto !== undefined) {
					const face = ctx.seam.settings
					const outcome = await commitHostWrite({
						mutate: (ns, ops, rev) => face.mutate(ns, ops, rev),
						describe: () => face.describe(),
						ns: ORCHESTRATOR_CONFIG_NS,
						ops: auto.ops,
						revision: auto.revision,
					})
					if (outcome.result.ok) {
						result = await ctx.seam.hostCommands.execute(line)
					}
				}
			} catch {
				/* fall back to host error message when settings auto-enable cannot run */
			}
		}
		ctx.say(
			result === undefined
				? t("command.hostExecuteFailed", { name: "/orchestrator" })
				: (result.text ?? t("command.hostExecuted", { name: "/orchestrator" })),
		)
	} catch {
		ctx.say(t("command.hostExecuteFailed", { name: "/orchestrator" }))
	}
	ctx.refreshFooter?.()
	return "handled"
}

/** Merge host-published command rows into the local registry for the slash palette. */
export function mergeHostCommands(
	local: readonly SlashCommand[],
	host: readonly SeamHostCommandRow[],
	deps: { t: (k: string, p?: Record<string, unknown>) => string },
): SlashCommand[] {
	const localNames = new Set(local.map((command) => command.name.toLowerCase()))
	const hostRows: SlashCommand[] = host.slice(0, HOST_COMMAND_CAP).map((row) => {
		const name = row.name.startsWith("/") ? row.name : `/${row.name}`
		const duplicate = localNames.has(name.toLowerCase())
		return {
			name,
			...(duplicate ? { displayName: deps.t("command.hostSource", { name }) } : {}),
			description: row.description,
			source: "host",
			run: async (ctx, argText) => {
				if (name.toLowerCase() === "/orchestrator") {
					await runOrchestratorCommand(ctx, argText)
					return
				}
				const line = argText ? `${name} ${argText}` : name
				try {
					const result = await ctx.seam?.hostCommands?.execute(line)
					ctx.say(
						result === undefined
							? deps.t("command.hostExecuteFailed", { name })
							: (result.text ?? deps.t("command.hostExecuted", { name })),
					)
				} catch {
					ctx.say(deps.t("command.hostExecuteFailed", { name }))
				}
			},
		}
	})
	return [...local, ...hostRows].sort((a, b) => {
		const order = a.name.localeCompare(b.name)
		if (order !== 0) return order
		return (a.source === "host" ? 1 : 0) - (b.source === "host" ? 1 : 0)
	})
}
