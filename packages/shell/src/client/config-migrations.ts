/**
 * Cumulative, append-only configuration migrations for multi-version jump
 * upgrades (`v0 → v1 → ... → CURRENT`).
 *
 * Contract:
 * - Unversioned configs from `<=1.0.2` have implicit `schemaVersion: 0`.
 * - Every migration step is a pure function with zero filesystem, clock, or
 *   env reads, so jump-upgrade matrices run deterministically in unit tests.
 * - Future versions (`fromVersion > CURRENT`) are preserved untouched (no key
 *   stripping) so unknown keys survive.
 * - Never remove or rewrite a released migration step; append the next step
 *   and bump `CURRENT_*_SCHEMA_VERSION`.
 */

export const CURRENT_PROFILE_CONFIG_SCHEMA_VERSION = 1
export const CURRENT_UI_STATE_SCHEMA_VERSION = 1

export interface ProfileConfigMigrationResult {
	config: Record<string, unknown>
	migrated: boolean
	fromVersion: number
	toVersion: number
}

export interface UiStateMigrationResult {
	state: Record<string, unknown>
	migrated: boolean
	fromVersion: number
	toVersion: number
}

type MigrationStep = (input: Record<string, unknown>) => Record<string, unknown>

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readSchemaVersion(record: Record<string, unknown>): number {
	const v = record.schemaVersion
	return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0
}

/**
 * Append-only migration table for profile `config.json`.
 * Key = source version; value upgrades `N → N + 1`.
 */
const PROFILE_MIGRATIONS: Readonly<Record<number, MigrationStep>> = {
	0: (input) => ({
		...input,
		schemaVersion: 1,
	}),
}

/**
 * Append-only migration table for client `ui-state.json`.
 * Key = source version; value upgrades `N → N + 1`.
 */
const UI_STATE_MIGRATIONS: Readonly<Record<number, MigrationStep>> = {
	0: (input) => ({
		...input,
		schemaVersion: 1,
	}),
}

/** Migrate a raw parsed profile `config.json` value up to the current schema. */
export function migrateProfileConfig(raw: unknown): ProfileConfigMigrationResult {
	if (!isPlainRecord(raw)) {
		return {
			config: { schemaVersion: CURRENT_PROFILE_CONFIG_SCHEMA_VERSION },
			migrated: false,
			fromVersion: 0,
			toVersion: CURRENT_PROFILE_CONFIG_SCHEMA_VERSION,
		}
	}
	const fromVersion = readSchemaVersion(raw)
	if (fromVersion >= CURRENT_PROFILE_CONFIG_SCHEMA_VERSION) {
		return {
			config: { ...raw },
			migrated: false,
			fromVersion,
			toVersion: fromVersion,
		}
	}
	let current: Record<string, unknown> = { ...raw }
	for (let version = fromVersion; version < CURRENT_PROFILE_CONFIG_SCHEMA_VERSION; version++) {
		const step = PROFILE_MIGRATIONS[version]
		if (!step) {
			throw new Error(`config-migrations: missing profile migration step ${version} -> ${version + 1}`)
		}
		current = step(current)
	}
	return {
		config: current,
		migrated: true,
		fromVersion,
		toVersion: CURRENT_PROFILE_CONFIG_SCHEMA_VERSION,
	}
}

/** Migrate a raw parsed client `ui-state.json` value up to the current schema. */
export function migrateUiStateRaw(raw: unknown): UiStateMigrationResult {
	if (!isPlainRecord(raw)) {
		return {
			state: { schemaVersion: CURRENT_UI_STATE_SCHEMA_VERSION },
			migrated: false,
			fromVersion: 0,
			toVersion: CURRENT_UI_STATE_SCHEMA_VERSION,
		}
	}
	const fromVersion = readSchemaVersion(raw)
	if (fromVersion >= CURRENT_UI_STATE_SCHEMA_VERSION) {
		return {
			state: { ...raw },
			migrated: false,
			fromVersion,
			toVersion: fromVersion,
		}
	}
	let current: Record<string, unknown> = { ...raw }
	for (let version = fromVersion; version < CURRENT_UI_STATE_SCHEMA_VERSION; version++) {
		const step = UI_STATE_MIGRATIONS[version]
		if (!step) {
			throw new Error(`config-migrations: missing ui-state migration step ${version} -> ${version + 1}`)
		}
		current = step(current)
	}
	return {
		state: current,
		migrated: true,
		fromVersion,
		toVersion: CURRENT_UI_STATE_SCHEMA_VERSION,
	}
}
