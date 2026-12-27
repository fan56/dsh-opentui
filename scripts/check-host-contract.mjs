#!/usr/bin/env node
/**
 * Verify that every host controller service & @Remote method the in-process
 * bridge's hand-written structural slices call actually exists in the installed
 * `@deepseek-ai/dsh` closure (`lib/typert.remote-client.js`).
 *
 * Pure Node ESM over the installed host closure — zero workspace deps.
 * Usage:
 *   node scripts/check-host-contract.mjs [--dsh-bin <path> | --closure <dir>]
 */
import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Host package exports the bridge resolves by package name. `appendPluginRecord`
 * moved from `dsh-session` to `dsh-session-store` in dsh 0.3.0-rc.1; the bridge
 * probes the new owner first and falls back to the legacy package.
 */
const REQUIRED_HOST_EXPORTS = [
  {
    export: 'appendPluginRecord',
    packages: ['dsh-session-store', 'dsh-session'],
  },
]

const REQUIRED_HOST_METHODS = [
  {
    pkg: 'dsh-api-session-controller',
    service: 'sessionController',
    methods: [
      'session/list',
      'session/selectModel',
      'session/searchStream',
      'session/fork',
      'session/observeEvent',
      'session/observeState',
      'session/observeProjections',
    ],
  },
  {
    pkg: 'dsh-api-settings-controller',
    service: 'modelController',
    methods: [
      'models/catalog',
      'models/initializeDefaultModel',
    ],
  },
  {
    pkg: 'dsh-api-settings-controller',
    service: 'settingsController',
    methods: [
      'settings/describe',
      'settings/mutate',
    ],
  },
  {
    pkg: 'dsh-api-settings-controller',
    service: 'credentialsController',
    methods: [
      'credentials/describe',
      'credentials/set',
      'credentials/unset',
    ],
  },
  {
    pkg: 'dsh-deepseek-account',
    service: 'deepseekAccount',
    methods: [
      'account/cancelSignIn',
      'account/getBalance',
      'account/getNotificationContent',
      'account/getNotifications',
      'account/getProfile',
      'account/getState',
      'account/hasRunningAccountTasks',
      'account/reportNotificationEvent',
      'account/signOut',
      'account/startSignIn',
      'account/watch',
      'account/watchExpiry',
    ],
  },
  {
    pkg: 'dsh-subagent',
    service: 'subagents',
    methods: [
      'subagents/prompt',
      'subagents/interruptByUser',
    ],
  },
]

function parseArgs(argv) {
  let closureDir
  let dshBin
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--closure' && i + 1 < argv.length) {
      closureDir = argv[++i]
    } else if (argv[i] === '--dsh-bin' && i + 1 < argv.length) {
      dshBin = argv[++i]
    } else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('Usage: node scripts/check-host-contract.mjs [--dsh-bin <path> | --closure <dir>]')
      process.exit(0)
    }
  }
  return { closureDir, dshBin }
}

function resolveClosureFromBin(binPath) {
  const realBin = realpathSync(binPath)
  const binDir = dirname(realBin)
  // Layout 1 (nested package): <prefix>/lib/node_modules/@deepseek-ai/dsh/lib/bin.js -> ../node_modules/@deepseek-ai
  const nestedFromPkg = resolve(binDir, '..', 'node_modules', '@deepseek-ai')
  if (existsSync(join(nestedFromPkg, 'dsh-api-session-controller'))) return nestedFromPkg
  // Layout 2 (bin directly inside @deepseek-ai/dsh/bin): ../../node_modules/@deepseek-ai
  const nestedFromBin = resolve(binDir, '..', '..', 'node_modules', '@deepseek-ai')
  if (existsSync(join(nestedFromBin, 'dsh-api-session-controller'))) return nestedFromBin
  // Layout 3 (flat npm global): <prefix>/lib/node_modules/@deepseek-ai/dsh/lib/bin.js -> ../.. (@deepseek-ai)
  const flatFromPkg = resolve(binDir, '..', '..', '..')
  if (existsSync(join(flatFromPkg, 'dsh-api-session-controller'))) return flatFromPkg
  // Layout 4 (flat npm global via bin/): <prefix>/lib/node_modules/@deepseek-ai
  const flatFromLib = resolve(binDir, '..', 'lib', 'node_modules', '@deepseek-ai')
  if (existsSync(join(flatFromLib, 'dsh-api-session-controller'))) return flatFromLib
  return undefined
}

function findClosureDir({ closureDir, dshBin }) {
  if (closureDir !== undefined) {
    const resolved = realpathSync(closureDir)
    if (!existsSync(join(resolved, 'dsh-api-session-controller'))) {
      throw new Error(`--closure=${closureDir} does not contain @deepseek-ai/dsh-api-session-controller`)
    }
    return resolved
  }
  const bin = dshBin ?? execFileSync('which', ['dsh'], { encoding: 'utf8' }).trim()
  if (!bin) throw new Error('dsh binary not found on PATH; pass --dsh-bin or --closure')
  const closure = resolveClosureFromBin(bin)
  if (!closure) throw new Error(`could not resolve @deepseek-ai closure from dsh bin: ${bin}`)
  return closure
}

/** Production bridge resolves host packages with createRequire from the
 *  realpath of the running dsh bin; use the same root here. With --closure
 *  only, derive the bin path from the known closure layouts. */
function findResolutionRoot({ closureDir, dshBin }) {
  if (dshBin !== undefined) {
    try {
      return realpathSync(dshBin)
    } catch {
      /* fall through to layout probing */
    }
  }
  for (const candidate of [
    join(closureDir, 'dsh', 'lib', 'bin.js'),          // flat: <prefix>/lib/node_modules/@deepseek-ai
    resolve(closureDir, '..', '..', 'lib', 'bin.js'),  // nested: .../dsh/node_modules/@deepseek-ai
  ]) {
    try {
      const real = realpathSync(candidate)
      if (existsSync(real)) return real
    } catch {
      /* try the next layout */
    }
  }
  return undefined
}

const args = parseArgs(process.argv.slice(2))
const closureDir = findClosureDir(args)
console.log(`[check-host-contract] closure: ${closureDir}`)

const failures = []
const loadedSpecs = new Map()

for (const group of REQUIRED_HOST_METHODS) {
  let spec = loadedSpecs.get(group.pkg)
  if (spec === undefined) {
    const remoteClientPath = join(closureDir, group.pkg, 'lib', 'typert.remote-client.js')
    if (!existsSync(remoteClientPath)) {
      failures.push(`${group.pkg}: missing descriptor ${remoteClientPath}`)
      continue
    }
    const mod = await import(pathToFileURL(remoteClientPath).href)
    spec = mod?.default?.spec
    if (!spec || typeof spec.methods !== 'object') {
      failures.push(`${group.pkg}: invalid descriptor spec in ${remoteClientPath}`)
      continue
    }
    loadedSpecs.set(group.pkg, spec)
  }

  for (const endpoint of group.methods) {
    const def = spec.methods[endpoint]
    if (!def) {
      failures.push(`${group.pkg}#${endpoint} (expected service ${group.service}): method missing from host descriptor`)
      continue
    }
    if (def.service !== group.service) {
      failures.push(`${group.pkg}#${endpoint}: expected service "${group.service}", got "${def.service}"`)
      continue
    }
    console.log(`PASS  ${group.pkg}#${endpoint} -> ${def.service}`)
  }
}

const resolutionRoot = findResolutionRoot({ closureDir, dshBin: args.dshBin })
for (const group of REQUIRED_HOST_EXPORTS) {
  const tried = []
  let found = false
  if (resolutionRoot === undefined) {
    failures.push(`${group.export}: could not derive a dsh bin path to resolve host exports (pass --dsh-bin)`)
    continue
  }
  const req = createRequire(resolutionRoot)
  for (const pkg of group.packages) {
    try {
      const mod = req(`@deepseek-ai/${pkg}`)
      if (mod !== null && typeof mod === 'object' && typeof mod[group.export] === 'function') {
        console.log(`PASS  ${pkg}#${group.export} -> function`)
        found = true
        break
      }
      tried.push(`${pkg} (no ${group.export} export)`)
    } catch (err) {
      tried.push(`${pkg} (load failed: ${err instanceof Error ? err.message : String(err)})`)
    }
  }
  if (!found) failures.push(`${group.export}: not exported by ${tried.join(' or ')}`)
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL  ${failure}`)
  process.exit(1)
}

const total = REQUIRED_HOST_METHODS.reduce((sum, g) => sum + g.methods.length, 0)
console.log(
  `check-host-contract: GREEN (${total}/${total} bridge host methods, ` +
  `${REQUIRED_HOST_EXPORTS.length}/${REQUIRED_HOST_EXPORTS.length} host exports verified)`,
)
