import os from "node:os"
import path from "node:path"

/**
 * Default client state directory (where `ui-state.json` lives beside `model.json`).
 *
 * IMPORTANT: keep the `"opencode"` directory name so upgrading users retain their
 * existing saved `ui-state.json` preferences across versions.
 */
export function defaultStateDir(): string {
	const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state")
	return path.join(base, "opencode")
}
