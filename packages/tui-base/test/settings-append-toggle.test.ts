/**
 * appendSystem toggle — the opentui-zone row that drives the bridge's
 * host-side `config.appendSystem` (APPEND_SYSTEM.md injection on/off).
 *
 * Pins (00-preregistered-expected.md §1 "Settings"):
 *  - the row exists in buildOpentuiRows with the toggle kind + a host write;
 *  - an UNSET key defaults to "on" (the bridge runtime default), never n/a;
 *  - a stored false reads "off"; the restart note is attached;
 *  - planHostWrite yields the bridge namespace set-op;
 *  - the Host zone does NOT duplicate the row; the "other" zone hides the ns;
 *  - locale parity: en and zh-CN both carry the two new keys.
 */
import { beforeAll, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { bundledLocalesDir, loadLocales, setLanguages } from "@dsh-opentui/i18n"
import {
	BRIDGE_SETTINGS_WHITELIST,
	buildBridgeItems,
	buildHostItems,
	buildOtherItems,
	planHostWrite,
} from "../src/routes/session/settings-panel"
import { buildOpentuiRows, buildHostRows } from "../src/routes/session/settings-modal"
import type { SeamSettingsDocument, SeamSettingsRow } from "../src/src/seams/session"

beforeAll(() => {
	const { languages } = loadLocales({ bundledDir: bundledLocalesDir() })
	setLanguages(languages)
})

function doc(namespaces: SeamSettingsRow[], writable = true): SeamSettingsDocument {
	return { writable, hasDocument: true, source: "host", namespaces }
}

const bridgeOff = doc([{ ns: "dsh-opentui-bridge", revision: 1, value: { appendSystem: false } }])
const bridgeOn = doc([{ ns: "dsh-opentui-bridge", revision: 2, value: { appendSystem: true } }])
const bridgeUnset = doc([{ ns: "dsh-opentui-bridge", revision: 0, value: {} }])

const ctx = (document: SeamSettingsDocument | undefined, host = true) => ({
	merged: {}, profile: {}, workspace: {}, document, catalog: undefined, local: true, host,
})

describe("appendSystem row — spec + builders", () => {
	test("spec targets the bridge namespace with a toggle", () => {
		expect(BRIDGE_SETTINGS_WHITELIST).toHaveLength(1)
		expect(BRIDGE_SETTINGS_WHITELIST[0]).toEqual({
			id: "bridge.appendSystem", ns: "dsh-opentui-bridge", path: ["appendSystem"], label: "appendSystem", kind: "toggle",
		})
	})

	test("buildOpentuiRows includes the toggle row as the LAST opentui row", () => {
		const rows = buildOpentuiRows(ctx(bridgeOn))
		const last = rows[rows.length - 1]!
		expect(last.id).toBe("bridge.appendSystem")
		expect(last.kind).toBe("toggle")
		expect(last.editable).toBe(true)
		expect(last.write).toEqual({ via: "settings", ns: "dsh-opentui-bridge", path: ["appendSystem"] })
		// Position matters: verify/agents-mount-repro.mjs locates `motion` by
		// index (Down x3) and reads `cacheHitMode` off the first screen of this
		// zone. Prepending this row broke both — verify70 read 59/64 on this
		// branch against 64/64 on clean origin/main. It must stay LAST.
		expect(rows[3]!.id).toBe("motion")
	})

	test("unset key defaults to on (never n/a) and stays editable with the restart note", () => {
		const [row] = buildBridgeItems(bridgeUnset, true)
		expect(row!.value).toBe("on")
		expect(row!.editable).toBe(true)
		expect(row!.note).toContain("restart")
	})

	test("stored false reads off; stored true reads on", () => {
		expect(buildBridgeItems(bridgeOff, true)[0]!.value).toBe("off")
		expect(buildBridgeItems(bridgeOn, true)[0]!.value).toBe("on")
	})

	test("degraded / missing host document disables the control but keeps the row", () => {
		expect(buildBridgeItems(undefined, true)[0]!.editable).toBe(false)
		const local = { ...bridgeOff, source: "local-file" as const }
		expect(buildBridgeItems(local, true)[0]!.editable).toBe(false)
	})

	test("the Host zone does not duplicate the row and the other zone hides the namespace", () => {
		const host = buildHostRows(ctx(bridgeOff))
		expect(host.some((r) => r.id === "bridge.appendSystem")).toBe(false)
		expect(buildOtherItems(bridgeOff).some((r) => r.id === "other.dsh-opentui-bridge")).toBe(false)
		// The four Host-zone whitelist rows are untouched.
		expect(buildHostItems(bridgeOff, true)).toHaveLength(4)
	})
})

describe("appendSystem row — write plan", () => {
	test("toggle off → bridge namespace set op with false", () => {
		const [row] = buildBridgeItems(bridgeOn, true)
		const plan = planHostWrite(row!, false)
		expect(plan).toEqual({
			ok: true, ns: "dsh-opentui-bridge",
			ops: [{ op: "set", path: ["appendSystem"], value: false }], applied: false,
		})
	})
	test("toggle on → set op with true", () => {
		const [row] = buildBridgeItems(bridgeOff, true)
		const plan = planHostWrite(row!, true)
		expect(plan.ok).toBe(true)
		if (plan.ok) expect(plan.ops).toEqual([{ op: "set", path: ["appendSystem"], value: true }])
	})
})

describe("appendSystem i18n parity", () => {
	const KEYS = ["settings.row.appendSystem", "settings.note.appendSystemRestart"]
	for (const locale of ["en", "zh-CN"]) {
		test(`${locale} carries both keys`, () => {
			const table = JSON.parse(readFileSync(join(bundledLocalesDir(), `${locale}.json`), "utf8"))
			for (const key of KEYS) {
				expect(typeof table[key], key).toBe("string")
				expect((table[key] as string).length).toBeGreaterThan(0)
			}
		})
	}
	test("en and zh-CN have identical key sets", () => {
		const en = JSON.parse(readFileSync(join(bundledLocalesDir(), "en.json"), "utf8"))
		const zh = JSON.parse(readFileSync(join(bundledLocalesDir(), "zh-CN.json"), "utf8"))
		expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
	})
})
