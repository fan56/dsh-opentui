/**
 * append-toggle-system-rows FT — the injected row folds to ONE info line and
 * expands to literal (plain-text) system-reminder / skill_content content.
 * Uses the real renderer; `i` is the keyboard fold path (mouse click also
 * toggles, covered by the seam unit tests).
 */
import { beforeAll, describe, expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { bundledLocalesDir, loadLocales, setLanguages } from "@dsh-opentui/i18n"
import { ConfigProvider, resolve } from "../src/config"
import { ThemeProvider, createThemeSource } from "../src/context/theme"
import { Keymap } from "../src/context/keymap"
import { InputOwnershipProvider, useInputOwnership } from "../src/context/input-ownership"
import { NullSessionSeam, type SeamTranscriptRow } from "../src/seams/session"
import { Transcript } from "../src/routes/session/transcript"
import { createSeamRows } from "../src/routes/session/seam-rows"
import { createRoot } from "solid-js"

beforeAll(() => {
  const { languages } = loadLocales({ bundledDir: bundledLocalesDir() })
  setLanguages(languages, "en")
})

const injected: SeamTranscriptRow = {
  kind: "injected", source: "skill-invocation", name: "grill-me", final: true,
  text: '<skill_content name="grill-me">\n<system-reminder>folded body</system-reminder>\n</skill_content>',
}

class SeedSeam extends NullSessionSeam {
  override async storedTranscript(): Promise<SeamTranscriptRow[]> { return [injected] }
  override currentSessionId() { return "s1" }
}

async function settle(setup: Awaited<ReturnType<typeof testRender>>, rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((r) => setTimeout(r, 15))
    await setup.renderOnce()
  }
}

describe("transcript injected fold FT", () => {
  test("folds to one ⓘ line, expands literal text with i, re-folds", async () => {
    const seam = new SeedSeam()
    let dispose!: () => void
    const projection = createRoot((d) => { dispose = d; return createSeamRows(seam, () => "s1") })
    const setup = await testRender(
      () => (
        <ConfigProvider config={resolve({}, { terminalSuspend: true })}>
          <ThemeProvider mode="dark" source={createThemeSource("")}>
            <Keymap.Provider>
              <Transcript seam={seam} projection={projection} />
            </Keymap.Provider>
          </ThemeProvider>
        </ConfigProvider>
      ),
      { width: 100, height: 20 },
    )
    try {
      projection.load()
      await settle(setup)
      const folded = setup.captureCharFrame()
      expect(folded).toContain("ⓘ grill-me")
      expect(folded).not.toContain("<skill_content")

      setup.mockInput.pressKey("i")
      await settle(setup)
      const open = setup.captureCharFrame()
      expect(open).toContain("<skill_content name=\"grill-me\">")
      expect(open).toContain("<system-reminder>")

      setup.mockInput.pressKey("i")
      await settle(setup)
      const refolded = setup.captureCharFrame()
      expect(refolded).not.toContain("<skill_content")
      expect(refolded).toContain("ⓘ grill-me")
    } finally {
      await setup.dispose()
      dispose()
    }
  })

  test("`i` does not leak behind an overlay ownership frame (dock)", async () => {
    const seam = new SeedSeam()
    let dispose!: () => void
    const projection = createRoot((d) => { dispose = d; return createSeamRows(seam, () => "s1") })
    const setup = await testRender(
      () => (
        <ConfigProvider config={resolve({}, { terminalSuspend: true })}>
          <ThemeProvider mode="dark" source={createThemeSource("")}>
            <InputOwnershipProvider>
              <Keymap.Provider>
                {(() => {
                  const ownership = useInputOwnership()
                  ownership.push("dock")
                  return <Transcript seam={seam} projection={projection} />
                })()}
              </Keymap.Provider>
            </InputOwnershipProvider>
          </ThemeProvider>
        </ConfigProvider>
      ),
      { width: 100, height: 20 },
    )
    try {
      projection.load()
      await settle(setup)
      setup.mockInput.pressKey("i")
      await settle(setup)
      const frame = setup.captureCharFrame()
      expect(frame).toContain("ⓘ grill-me")
      expect(frame).not.toContain("<skill_content")
    } finally {
      await setup.dispose()
      dispose()
    }
  })
})
