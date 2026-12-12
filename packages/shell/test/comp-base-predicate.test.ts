// CI anchor for the comp-base reuse predicate (issue #65 follow-up, review
// P2-1): verify/lib/comp-base.mjs lives outside packages/*, so the parallel
// runner never scans it and a test beside it can silently rot. This file
// re-hosts the core predicate assertions inside the shell domain, where CI
// (unit+ft) actually runs.
//
// P2-2 companion: the real companion floor table must stay NON-empty. An
// empty table makes offFloorCompanions report [] for ANY base (vacuous
// reuse), which is exactly why every comp script guards floors.length === 0
// -> environment exit (NOT RUN), never reuse.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_COMPANION_IDS } from '../scripts/lib/companion-policy.mjs'
import {
  companionFloorTable,
  installedCompanionVersion,
  offFloorCompanions,
} from '../../../verify/lib/comp-base.mjs'

// Synthetic floors: the predicate reads only {pkg, floor} — no coupling to the
// live companion catalog for the fixture cases below.
const FLOORS = [
  { pkg: '@aiwayds/dsh-alpha', floor: '0.21.0' },
  { pkg: '@aiwayds/dsh-beta', floor: '0.3.0' },
]

/** Fixture profile dir: node_modules tree with the given pkg->version map. */
function fixtureProfile(versions: Record<string, string>) {
  const profileDir = mkdtempSync(join(tmpdir(), 'comp-base-predicate-'))
  for (const [pkg, version] of Object.entries(versions)) {
    const dir = join(profileDir, 'node_modules', ...pkg.split('/'))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: pkg, version })}\n`)
  }
  return profileDir
}

describe('comp-base reuse predicate (issue #65)', () => {
  test('every installed version at floor -> [] (base reusable)', () => {
    const profileDir = fixtureProfile({
      '@aiwayds/dsh-alpha': '0.21.0',
      '@aiwayds/dsh-beta': '0.3.0',
    })
    expect(offFloorCompanions(profileDir, FLOORS)).toEqual([])
    expect(installedCompanionVersion(profileDir, '@aiwayds/dsh-alpha')).toBe('0.21.0')
    rmSync(profileDir, { recursive: true, force: true })
  })

  test('one version off-floor -> exactly that entry, with its landed version', () => {
    const profileDir = fixtureProfile({
      '@aiwayds/dsh-alpha': '0.21.0',
      '@aiwayds/dsh-beta': '0.4.9',
    })
    const stale = offFloorCompanions(profileDir, FLOORS)
    expect(stale.length).toBe(1)
    expect(stale[0].pkg).toBe('@aiwayds/dsh-beta')
    expect(stale[0].landed).toBe('0.4.9')
    rmSync(profileDir, { recursive: true, force: true })
  })

  test('readback failure (companion absent) -> listed with landed undefined', () => {
    const profileDir = fixtureProfile({ '@aiwayds/dsh-alpha': '0.21.0' })
    const stale = offFloorCompanions(profileDir, FLOORS)
    expect(stale.length).toBe(1)
    expect(stale[0].pkg).toBe('@aiwayds/dsh-beta')
    expect(stale[0].landed).toBeUndefined()
    expect(installedCompanionVersion(profileDir, '@aiwayds/dsh-beta')).toBeUndefined()
    rmSync(profileDir, { recursive: true, force: true })
  })

  test('floor table is non-empty and covers the default policy roster', () => {
    const floors = companionFloorTable()
    expect(floors.length).toBe(DEFAULT_COMPANION_IDS.length)
    expect(floors.length).toBeGreaterThan(0)
    for (const f of floors) expect(f.floor).toMatch(/^\d+\.\d+\.\d+$/)
  })

  test('empty floor table is vacuously reusable — the hazard scripts guard against', () => {
    const profileDir = fixtureProfile({ '@aiwayds/dsh-alpha': '9.9.9' })
    // Hazard: with zero floors the predicate reports [] for ANY base. This is
    // why every ensureCompBase treats floors.length === 0 as environment
    // missing (exit 2) BEFORE consulting the predicate.
    expect(offFloorCompanions(profileDir, [])).toEqual([])
    rmSync(profileDir, { recursive: true, force: true })
  })
})
