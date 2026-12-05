/**
 * Record predicates for the shell client.
 *
 * These were copy-pasted into 14 client modules (the projection helpers each
 * wanted a local `asRecord` and did not want a shared module). The bodies were
 * verified identical before merging: every copy was
 * `value !== null && typeof value === "object" && !Array.isArray(value)`,
 * differing only in operand order, parentheses and indentation.
 *
 * Deliberately NOT imported from `tui-base/src/util/record`: shell's only
 * cross-package imports into tui-base are `import type` (erased at compile),
 * so taking a RUNTIME function from there would pull tui-base into shell's
 * source graph / tsc program. (`build-client.mjs` already bundles tui-base
 * into the published `dist/client`; this is about the source graph, not the
 * shipped bytes.) Same rule for bridge, which owns its own copy in
 * packages/bridge/src/record.ts.
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Object-or-empty coercion: non-record values collapse to `{}`. */
export function asRecord(value: unknown): Record<string, unknown> {
	return isRecord(value) ? value : {}
}
