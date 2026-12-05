/**
 * Record predicates for the bridge.
 *
 * Four modules grew their own copy of `isRecord`/`asRecord` (the projection
 * layers each wanted a local guard). The bodies were verified identical before
 * merging: every `isRecord` copy was
 * `value !== null && typeof value === "object" && !Array.isArray(value)`,
 * differing only in operand order; `asRecord` was that same test with an
 * `{}` fallback.
 *
 * Deliberately a THIRD copy rather than an import from shell or tui-base:
 * the bridge is bundled on its own (scripts/build-bridge.mjs) and must not
 * depend on the client package, and shell's only imports from tui-base are
 * `import type` — a runtime import in either direction would create a package
 * edge that does not exist today.
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Object-or-empty coercion: non-record values collapse to `{}`. */
export function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}
