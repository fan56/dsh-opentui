/**
 * append-toggle-system-rows — seam-row projection of injected rows.
 * Pins: collapsed-by-default; toggle flips in place preserving text/source/
 * name; re-delivery upserts ONE row and does NOT reset an open row.
 */
import { describe, expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { NullSessionSeam } from "../src/seams/session"
import { createSeamRows, toStoredRow } from "../src/routes/session/seam-rows"

function setup() {
  let dispose!: () => void
  const seam = new NullSessionSeam()
  const projection = createRoot((d) => {
    dispose = d
    return createSeamRows(seam, () => "s1")
  })
  return { projection, dispose, seam }
}

const injectedEvent = (id = "skill-1") => ({
  type: "message.updated",
  details: {
    id, role: "injected", source: "skill-invocation", name: "grill-me",
    text: '<skill_content name="grill-me">\nbody\n</skill_content>',
    sessionID: "s1",
  },
})

describe("seam injected rows", () => {
  test("toStoredRow maps an injected stored row with collapsed=true", () => {
    const row = toStoredRow({ kind: "injected", source: "runtime-context", name: "", text: "<system-reminder>x</system-reminder>", final: true }, 0)
    expect(row).toMatchObject({ kind: "injected", source: "runtime-context", text: "<system-reminder>x</system-reminder>", final: true, collapsed: true })
  })

  test("injected row starts collapsed", () => {
    const { projection, dispose } = setup()
    try {
      projection.apply(injectedEvent())
      const row = projection.rows.find((r) => r.key === "injected:skill-1")
      expect(row).toBeDefined()
      expect(row!.kind).toBe("injected")
      if (row!.kind !== "injected") return
      expect(row!.collapsed).toBe(true)
      expect(row!.source).toBe("skill-invocation")
      expect(row!.name).toBe("grill-me")
    } finally { dispose() }
  })

  test("toggleInjected flips collapsed and preserves text/source/name", () => {
    const { projection, dispose } = setup()
    try {
      projection.apply(injectedEvent())
      projection.toggleInjected("injected:skill-1")
      let row = projection.rows.find((r) => r.key === "injected:skill-1")!
      if (row.kind !== "injected") throw new Error("not injected")
      expect(row.collapsed).toBe(false)
      expect(row.text).toContain("<skill_content")
      expect(row.source).toBe("skill-invocation")
      expect(row.name).toBe("grill-me")
      projection.toggleInjected("injected:skill-1")
      row = projection.rows.find((r) => r.key === "injected:skill-1")!
      if (row.kind !== "injected") throw new Error("not injected")
      expect(row.collapsed).toBe(true)
    } finally { dispose() }
  })

  test("re-delivery upserts ONE row and does not reset an open row", () => {
    const { projection, dispose } = setup()
    try {
      projection.apply(injectedEvent())
      projection.toggleInjected("injected:skill-1") // open it
      projection.apply(injectedEvent()) // same id re-delivered (live + journal replay)
      const matches = projection.rows.filter((r) => r.key === "injected:skill-1")
      expect(matches).toHaveLength(1)
      expect(matches[0]!.kind).toBe("injected")
      if (matches[0]!.kind !== "injected") return
      expect(matches[0]!.collapsed).toBe(false)
      expect(matches[0]!.text).toContain("<skill_content")
    } finally { dispose() }
  })
})
