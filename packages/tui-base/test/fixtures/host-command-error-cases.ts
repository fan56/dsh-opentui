/**
 * Shared table for the `formatHostCommandError` parity tests (review nit on
 * PR #42). The formatter exists TWICE on purpose — `tui-base/src/seams/session.ts`
 * exports it, and `shell/src/client/bridge-session-seam.ts` keeps a structural
 * mirror so the shell bundle never imports a runtime value from tui-base
 * (same convention as `writeConfirmed`). Two copies drift silently; this table
 * is the contract both sides are asserted against, so changing one copy without
 * the other turns one of the two suites red.
 *
 * Only `{ code, reason }` is pinned: `message` is the raw line kept for logs
 * (never rendered), while `reason` is the bounded, sanitized string the palette
 * footer shows.
 */
export interface HostCommandErrorCase {
	/** What this case locks — appended to the test name on both sides. */
	name: string
	/** The value handed to the formatter (not necessarily an Error). */
	input: unknown
	/** Expected `code` — `undefined` when the input carries no string code. */
	code: string | undefined
	/** Expected sanitized, bounded `reason`. */
	reason: string
}

/** The single-character ellipsis the formatter truncates with. */
export const HOST_COMMAND_ELLIPSIS = "…"

/** Reproduce the documented truncation rule (47 chars + ellipsis = 48). */
function truncated(raw: string): string {
	return `${raw.slice(0, 47)}${HOST_COMMAND_ELLIPSIS}`
}

const LONG_BODY = "commands.list failed while resolving the agent scope for this session"

export const HOST_COMMAND_ERROR_CASES: readonly HostCommandErrorCase[] = [
	{
		name: "message already prefixed with `CODE:` is not double-prefixed",
		input: Object.assign(new Error("BAD_PARAMS: scope lookup failed"), { code: "BAD_PARAMS" }),
		code: "BAD_PARAMS",
		reason: "BAD_PARAMS: scope lookup failed",
	},
	{
		name: "`for id \"...\"` is stripped so a session id never reaches the footer",
		input: Object.assign(new Error('scope lookup agent failed for id "sess-0123456789"'), {
			code: "BAD_PARAMS",
		}),
		code: "BAD_PARAMS",
		reason: "BAD_PARAMS: scope lookup agent failed",
	},
	{
		name: "sanitizing happens BEFORE truncation (a long id cannot survive on length)",
		input: Object.assign(new Error(`commands.list failed for id "${"x".repeat(80)}" and then some`), {
			code: "BAD_PARAMS",
		}),
		code: "BAD_PARAMS",
		reason: "BAD_PARAMS: commands.list failed and then some",
	},
	{
		name: "a reason longer than 48 chars is truncated with one ellipsis",
		input: Object.assign(new Error(LONG_BODY), { code: "INTERNAL" }),
		code: "INTERNAL",
		reason: truncated(`INTERNAL: ${LONG_BODY}`),
	},
	{
		name: "a plain string (not an Error) still formats, with no code",
		input: "commands service unavailable",
		code: undefined,
		reason: "commands service unavailable",
	},
	{
		name: "an Error with no code falls back to its message",
		input: new Error("socket closed"),
		code: undefined,
		reason: "socket closed",
	},
	{
		name: "a code with an empty body renders as the bare code",
		input: Object.assign(new Error("UNAVAILABLE:"), { code: "UNAVAILABLE" }),
		code: "UNAVAILABLE",
		reason: "UNAVAILABLE",
	},
	{
		name: "collapsed whitespace around an empty message degrades to `unknown`",
		input: Object.assign(new Error("   \n\t  "), { code: undefined }),
		code: undefined,
		reason: "unknown",
	},
	{
		name: "an unknown value with no code degrades to `unknown`",
		input: Object.assign(new Error(""), { code: 42 }),
		code: undefined,
		reason: "unknown",
	},
]
