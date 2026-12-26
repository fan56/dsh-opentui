#!/usr/bin/env node
// Copy root LICENSE / NOTICE into this package dir at pack time. The copies are
// gitignored and never committed (repo root stays the single source of truth).
import { copyFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkgDir = resolve(here, '..')
const root = resolve(pkgDir, '../..')
for (const f of ['LICENSE', 'NOTICE']) {
	copyFileSync(join(root, f), join(pkgDir, f))
}
console.log('pack-meta: copied LICENSE NOTICE from repo root')
