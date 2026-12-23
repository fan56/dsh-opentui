// Issue #65 — unit tests for the shared comp-base reuse predicate
// `offFloorCompanions` (verify/lib/comp-base.mjs).
//
// The predicate is the single reuse contract for comp-L1, comp-L2 b1/b2/b4 and
// comp-L3 (seed verification): a base is reusable ONLY when every floor's
// name@floor readback is exact. Issue #65 was the comp-L2-b1 head-count
// (`>= 18 @aiwayds bundles`) silently reusing a stale base after a floor move.
//
// Fully offline: synthetic floor rows + fixture node_modules trees in tmpdir;
// no dsh CLI, no registry, no provisioner. Added-only (no existing test
// touched). Not classified into the unit/ft domains (the parallel runner only
// walks packages/*) — run it directly:
//
//   bun test verify/lib/comp-base.test.mjs
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compBaseProfileDir, offFloorCompanions } from './comp-base.mjs'

// Synthetic floors: the predicate reads only {pkg, floor} — no coupling to the
// live companion catalog, so a catalog bump can never redden this test.
const FLOORS = [
  { pkg: '@aiwayds/dsh-alpha', floor: '0.21.0' },
  { pkg: '@aiwayds/dsh-beta', floor: '0.3.0' },
  { pkg: '@scope/nested-name', floor: '1.2.3' },
]

/** Fixture profile dir: node_modules tree with the given pkg->version map. */
function fixtureProfile(versions) {
  const profileDir = mkdtempSync(join(tmpdir(), 'comp-base-test-'))
  for (const [pkg, version] of Object.entries(versions)) {
    const dir = join(profileDir, 'node_modules', ...pkg.split('/'))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: pkg, version })}\n`)
  }
  return profileDir
}

describe('offFloorCompanions (issue #65 reuse predicate)', () => {
  test('empty profile dir: every floor is off-floor with landed undefined', () => {
    const empty = mkdtempSync(join(tmpdir(), 'comp-base-test-'))
    const stale = offFloorCompanions(empty, FLOORS)
    expect(stale.length).toBe(FLOORS.length)
    for (const entry of stale) expect(entry.landed).toBeUndefined()
    rmSync(empty, { recursive: true, force: true })
  })

  test('all installed versions at floor -> [] (reusable)', () => {
    const profileDir = fixtureProfile({
      '@aiwayds/dsh-alpha': '0.21.0',
      '@aiwayds/dsh-beta': '0.3.0',
      '@scope/nested-name': '1.2.3',
    })
    expect(offFloorCompanions(profileDir, FLOORS)).toEqual([])
    rmSync(profileDir, { recursive: true, force: true })
  })

  test('one version drifted past the floor -> exactly that entry, with landed', () => {
    const profileDir = fixtureProfile({
      '@aiwayds/dsh-alpha': '0.21.0',
      '@aiwayds/dsh-beta': '0.4.9', // exists on disk but NOT at floor
      '@scope/nested-name': '1.2.3',
    })
    const stale = offFloorCompanions(profileDir, FLOORS)
    expect(stale.length).toBe(1)
    expect(stale[0].pkg).toBe('@aiwayds/dsh-beta')
    expect(stale[0].landed).toBe('0.4.9')
    rmSync(profileDir, { recursive: true, force: true })
  })

  test('one companion missing from node_modules -> landed undefined, not reusable', () => {
    const profileDir = fixtureProfile({
      '@aiwayds/dsh-alpha': '0.21.0',
      // @aiwayds/dsh-beta absent
      '@scope/nested-name': '1.2.3',
    })
    const stale = offFloorCompanions(profileDir, FLOORS)
    expect(stale.length).toBe(1)
    expect(stale[0].pkg).toBe('@aiwayds/dsh-beta')
    expect(stale[0].landed).toBeUndefined()
    rmSync(profileDir, { recursive: true, force: true })
  })

  test('scoped pkg names resolve through the nested node_modules path', () => {
    const profileDir = fixtureProfile({
      '@aiwayds/dsh-alpha': '0.21.0',
      '@aiwayds/dsh-beta': '0.3.0',
      '@scope/nested-name': '9.9.9', // wrong on purpose
    })
    const stale = offFloorCompanions(profileDir, FLOORS)
    expect(stale.length).toBe(1)
    expect(stale[0].pkg).toBe('@scope/nested-name')
    expect(stale[0].landed).toBe('9.9.9')
    rmSync(profileDir, { recursive: true, force: true })
  })

  test('reusable <=> floors.every(readback === floor) (comp-L1 equivalence)', () => {
    const atFloor = fixtureProfile({
      '@aiwayds/dsh-alpha': '0.21.0',
      '@aiwayds/dsh-beta': '0.3.0',
      '@scope/nested-name': '1.2.3',
    })
    const drifted = fixtureProfile({
      '@aiwayds/dsh-alpha': '0.20.0', // below floor
      '@aiwayds/dsh-beta': '0.3.0',
      '@scope/nested-name': '1.2.3',
    })
    const readback = (profileDir) => FLOORS.every((f) => {
      try {
        const raw = readFileSync(join(profileDir, 'node_modules', ...f.pkg.split('/'), 'package.json'), 'utf8')
        return JSON.parse(raw).version === f.floor
      } catch {
        return false
      }
    })
    expect(offFloorCompanions(atFloor, FLOORS).length === 0).toBe(readback(atFloor))
    expect(offFloorCompanions(drifted, FLOORS).length === 0).toBe(readback(drifted))
    rmSync(atFloor, { recursive: true, force: true })
    rmSync(drifted, { recursive: true, force: true })
  })

  test('compBaseProfileDir keeps the profiles/<DEFAULT_PROFILE> layout', () => {
    const dir = compBaseProfileDir('/tmp/comp-base-test-home')
    expect(dir.startsWith('/tmp/comp-base-test-home/profiles/')).toBe(true)
    expect(dir.split('profiles/')[1].length).toBeGreaterThan(0)
  })
})
