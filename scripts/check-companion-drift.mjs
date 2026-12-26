/**
 * Companion version-guard drift watchdog (2026-12-10).
 *
 *   node scripts/check-companion-drift.mjs
 *   node scripts/check-companion-drift.mjs --catalog ./fixture.mjs
 *
 * The inproc profile's companion catalog guards `latest` against a declared
 * caret range (major, plus minor while 0.x). Every time a first-party package
 * ships a new MAJOR past that range, a fresh HOME silently installs fewer than
 * 18 companions and the Pack/cold-start gate goes red. Minor/patch drift (incl.
 * 0.x minors) is admitted by the catalog and never reported. This script queries each
 * default-on companion's `latest` and fails when the catalog would skip it,
 * printing the suggested replacement range. It reuses the catalog's own
 * `decideCompanionInstall` so the rule has exactly one source of truth.
 *
 * Pure Node + npm; no workspace dependency. Designed for a scheduled CI job
 * (not push/PR, so an upstream publish cannot redden unrelated PRs).
 *
 * Exit codes: 0 = every default-on companion admitted (clean);
 * 1 = real range drift (the job must fail, FIX printed);
 * 2 = bad CLI usage; 3 = no drift but >=1 npm query failed — result incomplete,
 * retry before trusting it (a flaky registry must not look like upstream drift).
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  COMPANIONS as LIVE_CATALOG,
  decideCompanionInstall,
  queryDistTagLatest,
} from '../packages/shell/scripts/lib/inproc-companions.mjs'

function parseArgs(argv) {
  const out = { catalog: null }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--catalog' && typeof argv[i + 1] === 'string') {
      out.catalog = argv[++i]
    } else if (argv[i] === '--help' || argv[i] === '-h') {
      out.help = true
    } else {
      out.unknown = argv[i]
    }
  }
  return out
}

/** Suggest the smallest caret range that admits `latest` without crossing a boundary. */
function suggestRange(latest) {
  const parts = String(latest).replace(/^v/, '').split('.').map(Number)
  if (parts.length < 3 || parts.some((n) => !Number.isInteger(n))) return null
  return `^${parts[0]}.${parts[1]}.0`
}

function loadCatalog(path) {
  if (path === null) return LIVE_CATALOG
  // Accept either an ESM module exporting COMPANIONS or a JSON array.
  const abs = resolve(process.cwd(), path)
  if (abs.endsWith('.json')) return JSON.parse(readFileSync(abs, 'utf8'))
  return import(pathToFileURL(abs).href).then((m) => m.COMPANIONS)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log('Usage: node scripts/check-companion-drift.mjs [--catalog <module.mjs|array.json>]')
    return 0
  }
  if (args.unknown !== undefined) {
    console.error(`Unknown argument: ${args.unknown}`)
    return 2
  }
  const catalog = await loadCatalog(args.catalog)
  if (!Array.isArray(catalog)) {
    console.error('Catalog is not an array (export COMPANIONS from a .mjs, or a JSON array)')
    return 2
  }

  console.log('Companion version-guard drift check')
  console.log('name                                 declared   latest     status')
  let drift = 0
  let queryFailed = 0
  for (const entry of catalog) {
    if (entry.defaultOn !== true) continue
    const latest = queryDistTagLatest(entry.name, { cwd: process.cwd(), env: process.env })
    const name = String(entry.name).padEnd(35)
    const declared = String(entry.declaredRange).padEnd(10)
    if (latest === null) {
      console.log(`${name} ${declared} ${'(query failed)'.padEnd(10)} WARN`)
      queryFailed++
      continue
    }
    const decision = decideCompanionInstall({
      packageName: entry.name,
      declaredRange: entry.declaredRange,
      resolved: latest,
    })
    const latestCol = String(latest).padEnd(10)
    if (decision.action === 'skip') {
      const suggestion = suggestRange(latest)
      console.log(`${name} ${declared} ${latestCol} DRIFT  ${decision.reason}${suggestion ? ` — suggested declaredRange: ${suggestion}` : ''}`)
      drift++
    } else {
      console.log(`${name} ${declared} ${latestCol} OK`)
    }
  }
  console.log(`\nSummary: ${drift} drifted, ${queryFailed} query failure(s)`)
  if (drift > 0) {
    console.error('FIX: bump the drifted declaredRange values in packages/shell/scripts/lib/inproc-companions.mjs')
  }
  if (drift > 0) return 1
  if (queryFailed > 0) {
    console.error(`WARN: ${queryFailed} query failure(s) — retry before trusting this run`)
    return 3
  }
  return 0
}

process.exit(await main())
