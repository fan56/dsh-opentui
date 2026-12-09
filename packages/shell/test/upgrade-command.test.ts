// `dsh-opentui upgrade` — every npm call is an injected executor, so these
// tests never touch a registry and never install anything. The bin-level cases
// only exercise the pre-npm usage/help paths as real processes.
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  captureGlobalPrefix,
  compareVersions,
  displayRegistry,
  findLinkedGlobalInstall,
  formatUpgradeUsage,
  globalPackagePaths,
  buildRegistryCandidates,
  captureNpmRegistry,
  isGlobalInstall,
  normalizeDistTagsJson,
  npmInstallCommand,
  npmViewArgs,
  OFFICIAL_REGISTRY,
  PACKAGE_NAME,
  parseUpgradeArgs,
  planUpgrade,
  resolveTargetVersion,
  resolveTargetVersionWithFallback,
  runUpgrade,
  verifyInstalledVersion,
} from '../scripts/upgrade.mjs'

const pkgRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const binPath = join(pkgRoot, 'bin', 'dsh-opentui.mjs')
const CURRENT = '0.18.3'
const TARGET = '0.19.0'
const BETA = '0.20.0-beta.1'
const PREFIX = '/opt/fake-global'
const GLOBAL_ROOT = join(PREFIX, 'lib', 'node_modules', PACKAGE_NAME)
const SOURCE_ROOT = '/src/dsh-opentui'

type Result = { status: number | null; signal?: string | null; stdout?: string; stderr?: string; error?: Error }
type Call = { cmd: string; args: string[]; opts?: Record<string, unknown> }

function flagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  return idx >= 0 ? args[idx + 1] : undefined
}

function harness(opts: {
  runningRoot?: string
  prefix?: string
  tags?: Record<string, string>
  viewStatus?: number
  viewError?: Error
  prefixStatus?: number
  prefixError?: Error
  prefixStdout?: string
  installStatus?: number | null
  installSignal?: string | null
  installError?: Error
  installThrow?: Error
  installStdout?: string
  installStderr?: string
  installedVersion?: string
  env?: Record<string, string>
  configRegistry?: string
  configStatus?: number
  configError?: Error
  scopeRegistry?: string
  viewFailFor?: string[]
  installFailFor?: string[]
} = {}) {
  const runningRoot = opts.runningRoot ?? GLOBAL_ROOT
  const prefix = opts.prefix ?? PREFIX
  const tags = opts.tags ?? { latest: TARGET, beta: BETA }
  const calls: Call[] = []
  const outLines: string[] = []
  const errLines: string[] = []
  const readVersionCalls: string[] = []
  let installed = false
  let installedSpec: string | undefined

  const exec = (cmd: string, args: string[], execOpts?: Record<string, unknown>): Result => {
    calls.push({ cmd, args, opts: execOpts })
    if (cmd !== 'npm') throw new Error(`unexpected command: ${cmd}`)
    switch (args[0]) {
      case 'view': {
        if (opts.viewError) return { status: 1, stdout: '', error: opts.viewError }
        const reg = flagValue(args, '--registry')
        if (reg && opts.viewFailFor?.includes(reg)) return { status: 1, stdout: '' }
        if ((opts.viewStatus ?? 0) !== 0) return { status: opts.viewStatus ?? 1, stdout: '' }
        return { status: 0, stdout: JSON.stringify(tags) }
      }
      case 'config':
        if (args[2] === '@aiwayds:registry' && opts.scopeRegistry !== undefined) {
          return { status: 0, stdout: `${opts.scopeRegistry}\n` }
        }
        if (opts.configError) return { status: null, stdout: '', error: opts.configError }
        if ((opts.configStatus ?? 0) !== 0) return { status: opts.configStatus ?? 1, stdout: `${opts.configRegistry ?? 'https://registry.npmjs.org/'}\n` }
        return { status: 0, stdout: `${opts.configRegistry ?? 'https://registry.npmjs.org'}\n` }
      case 'prefix':
        if (opts.prefixError) return { status: 1, stdout: '', error: opts.prefixError }
        if ((opts.prefixStatus ?? 0) !== 0) return { status: opts.prefixStatus ?? 1, stdout: '' }
        return { status: 0, stdout: `${opts.prefixStdout ?? prefix}\n` }
      case 'i': {
        if (opts.installThrow) throw opts.installThrow
        if (opts.installError) {
          return {
            status: opts.installStatus ?? null,
            stdout: opts.installStdout ?? '',
            stderr: opts.installStderr ?? '',
            error: opts.installError,
          }
        }
        const reg = flagValue(args, '--registry')
        if (reg && opts.installFailFor?.includes(reg)) return { status: 1, stdout: '', stderr: 'tarball 404' }
        const status = opts.installStatus !== undefined ? opts.installStatus : 0
        if (status !== 0) {
          return {
            status,
            signal: opts.installSignal ?? null,
            stdout: opts.installStdout ?? '',
            stderr: opts.installStderr ?? '',
          }
        }
        installed = true
        installedSpec = args[2]?.slice(PACKAGE_NAME.length + 1)
        return { status: 0, stdout: opts.installStdout ?? '', stderr: opts.installStderr ?? '' }
      }
      default:
        throw new Error(`unexpected npm command: ${args[0]}`)
    }
  }

  const readVersion = (dir: string) => {
    readVersionCalls.push(dir)
    const after = opts.installedVersion ?? installedSpec ?? TARGET
    if (dir === runningRoot) return installed ? after : CURRENT
    // Tighten the old mock: only a path under the GLOBAL PREFIX may report the
    // installed version. A wrong implementation that re-reads pkgRoot (or any
    // arbitrary dir) now fails the post-install verification.
    if (installed && globalPackagePaths(prefix).includes(dir)) return after
    return undefined
  }

  const ctx = {
    env: opts.env ?? {},
    exec,
    pkgRoot: runningRoot,
    readVersion,
    out: (line: string) => outLines.push(line),
    err: (line: string) => errLines.push(line),
  }
  return { ctx, calls, outLines, errLines, readVersionCalls, get installed() { return installed } }
}

function installCall(calls: Call[]) {
  return calls.find((call) => call.cmd === 'npm' && call.args[0] === 'i')
}

function viewCall(calls: Call[]) {
  return calls.find((call) => call.cmd === 'npm' && call.args[0] === 'view')
}

// --- pure helpers -----------------------------------------------------------

describe('pure upgrade helpers', () => {
  test('compareVersions is exported and orders target vs current', () => {
    expect(compareVersions(TARGET, CURRENT)).toBe(1)
    expect(compareVersions(CURRENT, CURRENT)).toBe(0)
    expect(compareVersions(CURRENT, TARGET)).toBe(-1)
    expect(compareVersions('0.20.0-beta.1', '0.20.0')).toBe(-1)
  })

  test('npm command builders keep one package name and one registry source', () => {
    expect(npmViewArgs({})).toEqual(['view', PACKAGE_NAME, 'dist-tags', '--json'])
    expect(npmViewArgs({ registry: 'https://r.test/' })).toEqual([
      'view', PACKAGE_NAME, 'dist-tags', '--json', '--registry', 'https://r.test/',
    ])
    expect(npmInstallCommand({ targetVersion: TARGET })).toEqual(['npm', 'i', '-g', `${PACKAGE_NAME}@${TARGET}`])
    expect(npmInstallCommand({ targetVersion: TARGET, registry: 'https://r.test/' })).toEqual([
      'npm', 'i', '-g', `${PACKAGE_NAME}@${TARGET}`, '--registry', 'https://r.test/',
    ])
  })

  test('isGlobalInstall accepts the global package dir, rejects a source tree', () => {
    // Injected values only: no exec happens here.
    expect(isGlobalInstall({ globalPrefix: PREFIX, runningRoot: GLOBAL_ROOT })).toBe(true)
    expect(isGlobalInstall({ globalPrefix: PREFIX, runningRoot: SOURCE_ROOT })).toBe(false)
  })

  test('planUpgrade covers install / up-to-date / downgrade / not-global / dry-run', () => {
    expect(planUpgrade({ targetVersion: TARGET, currentVersion: CURRENT, isGlobal: true }).action).toBe('install')
    expect(planUpgrade({ targetVersion: CURRENT, currentVersion: CURRENT }).action).toBe('up-to-date')
    expect(planUpgrade({ targetVersion: CURRENT, currentVersion: TARGET, isGlobal: true }).action).toBe('downgrade')
    expect(planUpgrade({ targetVersion: TARGET, currentVersion: CURRENT }).action).toBe('not-global')
    expect(planUpgrade({ targetVersion: TARGET, currentVersion: CURRENT, dryRun: true }).action).toBe('dry-run')
    expect(planUpgrade({ targetVersion: TARGET, currentVersion: CURRENT, dryRun: true }).command).toEqual(
      npmInstallCommand({ targetVersion: TARGET }),
    )
  })

  test('parseUpgradeArgs takes --tag / --tag= / --dry-run and rejects bad argv', () => {
    expect(parseUpgradeArgs([])).toMatchObject({ tag: 'latest', dryRun: false, error: null })
    expect(parseUpgradeArgs(['--tag', 'beta', '--dry-run'])).toMatchObject({ tag: 'beta', dryRun: true, error: null })
    expect(parseUpgradeArgs(['--tag=beta'])).toMatchObject({ tag: 'beta', error: null })
    expect(parseUpgradeArgs(['--tag']).error).toBe('missing-value')
    expect(parseUpgradeArgs(['--tag', '--dry-run']).error).toBe('missing-value')
    expect(parseUpgradeArgs(['extra']).error).toBe('unknown')
    expect(formatUpgradeUsage()).toContain('upgrade [--tag <dist-tag>] [--dry-run]')
  })

  test('duplicate --tag is a usage error carrying BOTH values', () => {
    expect(parseUpgradeArgs(['--tag', 'beta', '--tag', 'next'])).toMatchObject({
      error: 'duplicate-tag', errorPrevious: 'beta', errorValue: 'next',
    })
    expect(parseUpgradeArgs(['--tag=beta', '--tag=next'])).toMatchObject({
      error: 'duplicate-tag', errorPrevious: 'beta', errorValue: 'next',
    })
  })

  test('--tag rejects injection characters and whitespace', () => {
    for (const value of ['a b', 'a\tb', 'a\nb', 'a;rm -rf /', '../x', 'https://evil.test', 'a=b', 'a&b']) {
      expect(parseUpgradeArgs(['--tag', value])).toMatchObject({ error: 'invalid-tag', errorValue: value })
      expect(parseUpgradeArgs([`--tag=${value}`])).toMatchObject({ error: 'invalid-tag', errorValue: value })
    }
    expect(formatUpgradeUsage()).toContain('letters/digits first')
  })

  test('displayRegistry strips embedded credentials and never echoes garbage', () => {
    expect(displayRegistry('https://user:token@registry.example.test/path')).toBe('https://registry.example.test/path')
    expect(displayRegistry('http://u:p@host:8080/')).toBe('http://host:8080/')
    expect(displayRegistry('https://registry.example.test/')).toBe('https://registry.example.test/')
    expect(displayRegistry('alice:s3cr3t@host')).toBe('<invalid registry>')
    expect(displayRegistry('ftp://alice:s3cr3t@host/')).toBe('<invalid registry>')
    expect(displayRegistry('not a url')).toBe('<invalid registry>')
    expect(displayRegistry(undefined as unknown as string)).toBe('<invalid registry>')
  })

  test('captureGlobalPrefix: undefined on failure unless strict, then it throws', () => {
    const failing = () => ({ status: 1, stdout: '' })
    expect(captureGlobalPrefix(failing)).toBeUndefined()
    expect(() => captureGlobalPrefix(failing, { strict: true })).toThrow(/无法确定 npm 全局前缀/)
    const throwing = () => { throw new Error('ENOENT') }
    expect(() => captureGlobalPrefix(throwing, { strict: true })).toThrow(/ENOENT/)
    expect(captureGlobalPrefix(() => ({ status: 0, stdout: `${PREFIX}\n` }))).toBe(PREFIX)
  })

  test('resolveTargetVersion reports malformed JSON / missing tag / non-exact semver', () => {
    const execWith = (stdout: string) => () => ({ status: 0, stdout })
    expect(() => resolveTargetVersion({ tag: 'beta', exec: execWith('{not json') })).toThrow(/不是合法 JSON/)
    expect(() => resolveTargetVersion({ tag: 'beta', exec: execWith(JSON.stringify({ latest: TARGET })) })).toThrow(/没有 'beta' dist-tag/)
    expect(() => resolveTargetVersion({ tag: 'beta', exec: execWith(JSON.stringify({ beta: '^0.20.0' })) })).toThrow(/不是精确 semver/)
    expect(() => resolveTargetVersion({ tag: 'beta', exec: execWith(JSON.stringify({ beta: '' })) })).toThrow(/没有 'beta' dist-tag/)
    expect(resolveTargetVersion({ tag: 'beta', exec: execWith(JSON.stringify({ beta: `v${BETA}` })) })).toBe(BETA)
  })

  test('resolveTargetVersion accepts npm 12 array-shaped dist-tags output', () => {
    const execWith = (stdout: string) => () => ({ status: 0, stdout })
    // npm 11 answers with the bare object; npm 12 wraps it in an array. A
    // multi-match array has one entry per matching version — take the last.
    expect(resolveTargetVersion({ exec: execWith(JSON.stringify([{ latest: `v${TARGET}` }])) })).toBe(TARGET)
    expect(resolveTargetVersion({ tag: 'beta', exec: execWith(JSON.stringify([{ beta: BETA }])) })).toBe(BETA)
    expect(resolveTargetVersion({ exec: execWith(JSON.stringify([{ latest: '0.9.0' }, { latest: TARGET }])) })).toBe(TARGET)
  })

  test('verifyInstalledVersion reads package.json under the global prefix, not pkgRoot', () => {
    const seen: string[] = []
    const exec = () => ({ status: 0, stdout: `${PREFIX}\n` })
    const ok = verifyInstalledVersion({
      targetVersion: TARGET,
      exec,
      readVersion: (dir: string) => {
        seen.push(dir)
        return globalPackagePaths(PREFIX).includes(dir) ? TARGET : '0.0.0'
      },
    })
    expect(ok.ok).toBe(true)
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((dir) => dir.startsWith(PREFIX))).toBe(true)
    expect(seen).not.toContain(SOURCE_ROOT)

    // The inverse proves the check is real: a version found ONLY at pkgRoot
    // does not count as a successful install.
    const bad = verifyInstalledVersion({
      targetVersion: TARGET,
      exec,
      readVersion: (dir: string) => (dir === SOURCE_ROOT ? TARGET : '0.0.0'),
    })
    expect(bad.ok).toBe(false)
  })

  test('findLinkedGlobalInstall detects an npm link symlink under the prefix', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-upgrade-link-'))
    try {
      const prefix = join(root, 'prefix')
      const pkgDir = join(prefix, 'lib', 'node_modules', PACKAGE_NAME)
      mkdirSync(dirname(pkgDir), { recursive: true })
      symlinkSync(join(root, 'source'), pkgDir, 'dir')
      expect(findLinkedGlobalInstall(prefix)).toBe(pkgDir)
      expect(findLinkedGlobalInstall(join(root, 'empty-prefix'))).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// --- runUpgrade branches ---------------------------------------------------

describe('runUpgrade: target newer than current', () => {
  test('captures npm install stdio, redacts it, then verifies and exits 0', async () => {
    const h = harness()
    const code = await runUpgrade([], h.ctx)
    expect(code).toBe(0)
    // The chain pins the resolved source explicitly (here: config default = official).
    expect(viewCall(h.calls)?.args).toEqual(['view', PACKAGE_NAME, 'dist-tags', '--json', '--registry', OFFICIAL_REGISTRY])
    expect(installCall(h.calls)?.args).toEqual(['i', '-g', `${PACKAGE_NAME}@${TARGET}`, '--registry', OFFICIAL_REGISTRY])
    expect(installCall(h.calls)?.opts).toEqual({ stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 180_000 })
    // config -> view -> prefix (precheck) -> install -> prefix (verify).
    expect(h.calls.filter((c) => c.args[0] === 'prefix')).toHaveLength(2)
    expect(h.outLines.join('\n')).toContain('升级完成，退出并重新运行')
    expect(h.errLines).toEqual([])
  })

  test('the same --registry override is appended to view and install', async () => {
    const registry = 'https://registry.example.test/'
    const h = harness({ env: { DSH_UPGRADE_REGISTRY: registry } })
    const code = await runUpgrade([], h.ctx)
    expect(code).toBe(0)
    expect(viewCall(h.calls)?.args).toEqual(['view', PACKAGE_NAME, 'dist-tags', '--json', '--registry', registry])
    expect(installCall(h.calls)?.args).toEqual(['i', '-g', `${PACKAGE_NAME}@${TARGET}`, '--registry', registry])
  })

  test('a failing install exits 1 and does not claim success', async () => {
    const h = harness({ installStatus: 1 })
    expect(await runUpgrade([], h.ctx)).toBe(1)
    expect(h.outLines.join('\n')).not.toContain('升级完成')
    expect(h.errLines.join('\n')).toContain('npm 安装失败')
  })

  test('a post-install version mismatch exits 1', async () => {
    const h = harness({ installedVersion: '0.0.0' })
    expect(await runUpgrade([], h.ctx)).toBe(1)
    expect(h.errLines.join('\n')).toContain('安装后校验失败')
  })
})

describe('runUpgrade: no install branches', () => {
  test('target equals current: already up to date, no install and no prefix lookup', async () => {
    const h = harness({ tags: { latest: CURRENT } })
    expect(await runUpgrade([], h.ctx)).toBe(0)
    expect(h.outLines.join('\n')).toContain('already up to date')
    expect(installCall(h.calls)).toBeUndefined()
    expect(h.calls.some((c) => c.args[0] === 'prefix')).toBe(false)
  })

  test('target older than current: refusing to downgrade, exit 1, no install', async () => {
    const h = harness({ tags: { latest: '0.17.9' } })
    expect(await runUpgrade([], h.ctx)).toBe(1)
    expect(h.errLines.join('\n')).toContain('refusing to downgrade')
    expect(installCall(h.calls)).toBeUndefined()
    expect(h.installed).toBe(false)
  })

  test('non-global install: exit 1 with the manual npm command, no install', async () => {
    const h = harness({ runningRoot: SOURCE_ROOT })
    expect(await runUpgrade([], h.ctx)).toBe(1)
    expect(h.errLines.join('\n')).toContain('当前不是 npm 全局安装，请手动执行 npm i -g')
    expect(h.errLines.join('\n')).toContain(`${PACKAGE_NAME}@${TARGET}`)
    expect(installCall(h.calls)).toBeUndefined()
    expect(h.installed).toBe(false)
  })

  test('registry query failure: exit 1 with the registry URL, no install', async () => {
    const registry = 'https://registry.example.test/'
    const h = harness({ env: { DSH_UPGRADE_REGISTRY: registry }, viewStatus: 1 })
    expect(await runUpgrade([], h.ctx)).toBe(1)
    expect(h.errLines.join('\n')).toContain(registry)
    expect(viewCall(h.calls)?.args).toContain(registry)
    expect(installCall(h.calls)).toBeUndefined()
  })

  test('every registry candidate failing lists each candidate in one error', async () => {
    const h = harness({ viewError: new Error('network down') })
    expect(await runUpgrade([], h.ctx)).toBe(1)
    const joined = h.errLines.join('\n')
    expect(joined).toContain('按顺序试过')
    // The chain (config default -> official) is named so the user can see
    // exactly which sources were tried, in order.
    expect(joined).toContain('https://registry.npmjs.org')
    expect(installCall(h.calls)).toBeUndefined()
  })

  test('--dry-run resolves and prints the command but never installs', async () => {
    const h = harness({ runningRoot: SOURCE_ROOT })
    expect(await runUpgrade(['--dry-run'], h.ctx)).toBe(0)
    expect(viewCall(h.calls)).toBeDefined()
    expect(installCall(h.calls)).toBeUndefined()
    expect(h.calls.some((c) => c.args[0] === 'prefix')).toBe(false)
    expect(h.outLines.join('\n')).toContain(`npm i -g ${PACKAGE_NAME}@${TARGET}`)
    expect(h.outLines.join('\n')).toContain('--dry-run')
  })

  test('--tag beta resolves the beta dist-tag and installs that version', async () => {
    const h = harness()
    expect(await runUpgrade(['--tag', 'beta'], h.ctx)).toBe(0)
    expect(viewCall(h.calls)?.args).toEqual(['view', PACKAGE_NAME, 'dist-tags', '--json', '--registry', OFFICIAL_REGISTRY])
    expect(installCall(h.calls)?.args).toEqual(['i', '-g', `${PACKAGE_NAME}@${BETA}`, '--registry', OFFICIAL_REGISTRY])
    expect(h.outLines.join('\n')).toContain('beta')
  })

  test('--tag=beta (inline form) resolves the same dist-tag', async () => {
    const h = harness()
    expect(await runUpgrade(['--tag=beta'], h.ctx)).toBe(0)
    expect(installCall(h.calls)?.args).toEqual(['i', '-g', `${PACKAGE_NAME}@${BETA}`, '--registry', OFFICIAL_REGISTRY])
  })

  test('the --tag value is a JSON key only and never enters npm view argv', async () => {
    for (const tag of ['beta', 'next', 'canary']) {
      const h = harness({ tags: { latest: TARGET, beta: BETA, next: BETA, canary: BETA } })
      expect(await runUpgrade(['--tag', tag], h.ctx)).toBe(0)
      const argv = viewCall(h.calls)!.args.join(' ')
      expect(argv).not.toContain(tag)
      expect(argv).toBe(`view ${PACKAGE_NAME} dist-tags --json --registry ${OFFICIAL_REGISTRY}`)
    }
  })

  test('invalid --tag and duplicate --tag are usage errors (exit 2) with the offending values', async () => {
    const h = harness()
    expect(await runUpgrade(['--tag', 'bad tag'], h.ctx)).toBe(2)
    expect(h.errLines.join('\n')).toContain('bad tag')
    expect(h.errLines.join('\n')).toContain('字母、数字')
    expect(viewCall(h.calls)).toBeUndefined()

    const h2 = harness()
    expect(await runUpgrade(['--tag', 'beta', '--tag', 'next'], h2.ctx)).toBe(2)
    expect(h2.errLines.join('\n')).toContain('beta')
    expect(h2.errLines.join('\n')).toContain('next')
    expect(viewCall(h2.calls)).toBeUndefined()
  })

  test('invalid DSH_UPGRADE_REGISTRY values fail loudly and never echo credentials or call npm', async () => {
    for (const value of [
      'registry.example.test',
      'ftp://registry.example.test/',
      'alice:s3cr3t@host',
      'ftp:alice:s3cr3t@host',
    ]) {
      const h = harness({ env: { DSH_UPGRADE_REGISTRY: value } })
      expect(await runUpgrade([], h.ctx)).toBe(1)
      expect(h.errLines.join('\n')).toContain('必须以 http:// 或 https:// 开头')
      expect(h.errLines.join('\n')).not.toContain('alice')
      expect(h.errLines.join('\n')).not.toContain('s3cr3t')
      expect(h.calls).toEqual([])
    }
    // Blank is treated as unset: npm's own configured registry is used.
    const blank = harness({ env: { DSH_UPGRADE_REGISTRY: '  ' } })
    expect(await runUpgrade([], blank.ctx)).toBe(0)
    // Resolution pins the winning source explicitly (config default = official).
    expect(viewCall(blank.calls)?.args).toEqual(['view', PACKAGE_NAME, 'dist-tags', '--json', '--registry', OFFICIAL_REGISTRY])
  })

  test('a failed prefix query exits 1 and NEVER installs, with a prefix-specific error', async () => {
    for (const opts of [
      { prefixError: new Error('ENOENT') },
      { prefixStatus: 1 },
      { prefixStdout: '  \n' },
    ]) {
      const h = harness(opts)
      expect(await runUpgrade([], h.ctx)).toBe(1)
      expect(h.errLines.join('\n')).toContain('npm 全局前缀')
      expect(installCall(h.calls)).toBeUndefined()
      expect(h.installed).toBe(false)
    }
  })

  test('an npm link symlink under the global prefix is rejected before install', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-upgrade-run-link-'))
    try {
      const source = join(root, 'source')
      mkdirSync(source, { recursive: true })
      const prefix = join(root, 'prefix')
      const linked = join(prefix, 'lib', 'node_modules', PACKAGE_NAME)
      mkdirSync(dirname(linked), { recursive: true })
      symlinkSync(source, linked, 'dir')
      const h = harness({ prefix, runningRoot: source })
      expect(await runUpgrade([], h.ctx)).toBe(1)
      expect(h.errLines.join('\n')).toContain('npm link')
      expect(installCall(h.calls)).toBeUndefined()
      expect(h.installed).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('missing current version aborts before any install', async () => {
    const h = harness()
    const code = await runUpgrade([], {
      ...h.ctx,
      readVersion: (dir: string) => (dir === GLOBAL_ROOT ? undefined : CURRENT),
    })
    expect(code).toBe(1)
    expect(installCall(h.calls)).toBeUndefined()
  })
})

// --- P1: registry credentials must never reach output ----------------------

describe('registry credential redaction', () => {
  const SECRET_REGISTRY = 'https://alice:s3cr3t@registry.example.test/'
  const SCRUBBED = 'https://registry.example.test/'

  test('an npm error that itself quotes a credential URL is redacted too', async () => {
    const h = harness({ viewError: new Error(`request to ${SECRET_REGISTRY} failed`) })
    expect(await runUpgrade([], h.ctx)).toBe(1)
    const stderr = h.errLines.join('\n')
    expect(stderr).toContain('registry.example.test')
    expect(stderr).not.toContain('s3cr3t')
    expect(stderr).not.toContain('alice')
  })

  test('a registry query failure prints the host but never the token', async () => {
    const h = harness({ env: { DSH_UPGRADE_REGISTRY: SECRET_REGISTRY }, viewStatus: 1 })
    expect(await runUpgrade([], h.ctx)).toBe(1)
    const stderr = h.errLines.join('\n')
    expect(stderr).toContain('registry.example.test')
    expect(stderr).not.toContain('s3cr3t')
    expect(stderr).not.toContain('alice')
    // argv still receives the ORIGINAL value — redaction is display-only.
    expect(viewCall(h.calls)?.args).toContain(SECRET_REGISTRY)
  })

  test('--dry-run prints a redacted command while npm would get the real one', async () => {
    const h = harness({ env: { DSH_UPGRADE_REGISTRY: SECRET_REGISTRY }, runningRoot: SOURCE_ROOT })
    expect(await runUpgrade(['--dry-run'], h.ctx)).toBe(0)
    const stdout = h.outLines.join('\n')
    expect(stdout).toContain(`--registry ${SCRUBBED}`)
    expect(stdout).not.toContain('s3cr3t')
    expect(stdout).not.toContain('alice')
    expect(installCall(h.calls)).toBeUndefined()
    // dry-run still sends the original registry to `npm view`.
    expect(viewCall(h.calls)?.args).toContain(SECRET_REGISTRY)
  })

  test('the not-global manual instruction is redacted', async () => {
    const h = harness({ env: { DSH_UPGRADE_REGISTRY: SECRET_REGISTRY }, runningRoot: SOURCE_ROOT })
    expect(await runUpgrade([], h.ctx)).toBe(1)
    const stderr = h.errLines.join('\n')
    expect(stderr).toContain(SCRUBBED)
    expect(stderr).not.toContain('s3cr3t')
    expect(stderr).not.toContain('alice')
  })

  test('captured npm install stdout and stderr are replayed through the redactor', async () => {
    const h = harness({
      env: { DSH_UPGRADE_REGISTRY: SECRET_REGISTRY },
      installStdout: `install output: ${SECRET_REGISTRY}\n`,
      installStderr: `install warning: ${SECRET_REGISTRY}\n`,
    })
    expect(await runUpgrade([], h.ctx)).toBe(0)
    expect(h.outLines.join('\n')).toContain(`install output: ${SCRUBBED}`)
    expect(h.errLines.join('\n')).toContain(`install warning: ${SCRUBBED}`)
    expect(h.outLines.join('\n')).not.toContain('alice')
    expect(h.outLines.join('\n')).not.toContain('s3cr3t')
    expect(h.errLines.join('\n')).not.toContain('alice')
    expect(h.errLines.join('\n')).not.toContain('s3cr3t')
    expect(installCall(h.calls)?.args).toContain(SECRET_REGISTRY)
  })

  test('the install command echoed to stdout is redacted but exec argv is not', async () => {
    const h = harness({ env: { DSH_UPGRADE_REGISTRY: SECRET_REGISTRY } })
    expect(await runUpgrade([], h.ctx)).toBe(0)
    expect(h.outLines.join('\n')).toContain(`--registry ${SCRUBBED}`)
    expect(h.outLines.join('\n')).not.toContain('s3cr3t')
    expect(installCall(h.calls)?.args).toContain(SECRET_REGISTRY)
  })
})

// --- bin-level usage paths (no registry access) ----------------------------

describe('bin integration: upgrade help and usage errors', () => {
  test('upgrade --help and -h show the SUBCOMMAND help, not the main help, exit 0', () => {
    for (const flag of ['--help', '-h']) {
      const r = spawnSync('node', [binPath, 'upgrade', flag], { encoding: 'utf8', timeout: 30_000 })
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('Usage: dsh-opentui upgrade')
      expect(r.stdout).toContain('upgrade [--tag <dist-tag>] [--dry-run]')
      expect(r.stdout).toContain('--tag')
      expect(r.stdout).toContain('--dry-run')
      expect(r.stdout).not.toContain('Usage: dsh-opentui [options]')
      expect(r.stderr).toBe('')
    }
  })

  test('launcher-only flags after upgrade are NOT swallowed: each is an exit-2 usage error', () => {
    for (const flag of ['--version', '-v', '--force', '--yes', '--repair-bridge']) {
      const r = spawnSync('node', [binPath, 'upgrade', flag], { encoding: 'utf8', timeout: 30_000 })
      expect(r.status).toBe(2)
      expect(r.stdout).toBe('')
      expect(r.stderr).toContain(`unknown argument '${flag}'`)
      expect(r.stderr).toContain('Usage: dsh-opentui upgrade')
      expect(r.stderr).not.toContain('dsh-opentui 0.') // no version short-circuit
      expect(r.stderr).not.toContain('deprecated') // no launcher flag warning
    }
  })

  test('an unknown upgrade argument is a usage error, exit 2', () => {
    const r = spawnSync('node', [binPath, 'upgrade', '--bogus'], { encoding: 'utf8', timeout: 30_000 })
    expect(r.status).toBe(2)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain("unknown argument '--bogus'")
    expect(r.stderr).toContain('Usage: dsh-opentui upgrade')
  })

  test('a missing --tag value is a usage error, exit 2', () => {
    const r = spawnSync('node', [binPath, 'upgrade', '--tag'], { encoding: 'utf8', timeout: 30_000 })
    expect(r.status).toBe(2)
    expect(r.stderr).toContain("option '--tag' requires a value")
  })
})

// --- registry fallback chain (upgrade always succeeds) ----------------------

describe('registry fallback chain', () => {
  test('normalizeDistTagsJson accepts the array-wrapped shape some npm builds print', () => {
    // User-reproduced: `npm view ... dist-tags --json` printed [{latest,next}]
    // instead of the bare object — the bare-object-only reader reported
    // "没有 'latest' dist-tag" against perfectly-good metadata.
    expect(normalizeDistTagsJson([{ latest: TARGET, next: '1.0.0-rc2' }], 'latest')).toEqual({ latest: TARGET, next: '1.0.0-rc2' })
    // multi-entry arrays: prefer the entry that carries the tag.
    const multi = [{ beta: BETA }, { latest: TARGET }]
    expect(normalizeDistTagsJson(multi, 'latest')).toEqual({ latest: TARGET })
    expect(normalizeDistTagsJson(multi, 'beta')).toEqual({ beta: BETA })
    expect(normalizeDistTagsJson('garbage', 'latest')).toEqual({})
    expect(normalizeDistTagsJson(null, 'latest')).toEqual({})
    // The old failing path now resolves end-to-end through resolveTargetVersion.
    const stdout = JSON.stringify([{ latest: TARGET }])
    expect(resolveTargetVersion({ exec: () => ({ status: 0, stdout }) })).toBe(TARGET)
  })

  test('buildRegistryCandidates: override first, config second, official always last, deduped', () => {
    // Dedup ignores a trailing slash, but the FIRST-seen original string is
    // preserved: an explicit override must be used byte-for-byte (display and
    // redaction asserts depend on it).
    expect(buildRegistryCandidates({ registry: 'https://a.test/', npmRegistry: 'https://b.test/' })).toEqual([
      'https://a.test/',
      'https://b.test/',
      OFFICIAL_REGISTRY,
    ])
    // `npm config get registry` usually prints the slash form; it dedups
    // against the official constant and its own (first-seen) form is kept.
    expect(buildRegistryCandidates({ npmRegistry: 'https://registry.npmjs.org/' })).toEqual(['https://registry.npmjs.org/'])
    // no override: config registry first, official still tried last
    expect(buildRegistryCandidates({ npmRegistry: 'https://b.test/' })).toEqual(['https://b.test/', OFFICIAL_REGISTRY])
    // override == official: official first, mirror fallback next (no duplicate official)
    expect(buildRegistryCandidates({ registry: OFFICIAL_REGISTRY, npmRegistry: 'https://b.test/' })).toEqual([OFFICIAL_REGISTRY, 'https://b.test/'])
    // nothing configured: official only
    expect(buildRegistryCandidates({})).toEqual([OFFICIAL_REGISTRY])
  })

  test('captureNpmRegistry returns undefined on failure/empty (chain skips the link)', () => {
    expect(captureNpmRegistry(() => ({ status: 0, stdout: 'https://b.test/\n' }))).toBe('https://b.test/')
    expect(captureNpmRegistry(() => ({ status: 1, stdout: '' }))).toBeUndefined()
    expect(captureNpmRegistry(() => { throw new Error('boom') })).toBeUndefined()
    expect(captureNpmRegistry(() => ({ status: 0, stdout: 'not-a-url\n' }))).toBeUndefined()
  })

  test('resolveTargetVersionWithFallback: first candidate fails, official answers; winner URL comes back', () => {
    const seen: string[] = []
    const exec = (_cmd: string, args: string[]) => {
      const reg = flagValue(args, '--registry')!
      seen.push(reg)
      if (reg === 'https://b.test/') return { status: 1, stdout: '' }
      return { status: 0, stdout: JSON.stringify({ latest: TARGET }) }
    }
    const resolved = resolveTargetVersionWithFallback({ registry: undefined, npmRegistry: 'https://b.test/', exec })
    expect(resolved).toEqual({ version: TARGET, registry: OFFICIAL_REGISTRY })
    expect(seen).toEqual(['https://b.test/', OFFICIAL_REGISTRY])
  })

  test('resolveTargetVersionWithFallback: all candidates failing aggregates every reason', () => {
    const exec = (_cmd: string, args: string[]) => {
      const reg = flagValue(args, '--registry')!
      return { status: 1, stdout: '', error: new Error(`down: ${reg}`) }
    }
    try {
      resolveTargetVersionWithFallback({ registry: 'https://a.test/', npmRegistry: 'https://b.test/', exec })
      throw new Error('should have thrown')
    } catch (error) {
      const message = (error as Error).message
      expect(message).toContain('按顺序试过 3 个 registry 都拿不到')
      expect(message).toContain('https://a.test/')
      expect(message).toContain('https://b.test/')
      expect(message).toContain(OFFICIAL_REGISTRY)
      expect(message).toContain('DSH_UPGRADE_REGISTRY')
    }
  })

  test('runUpgrade: configured mirror lacks the tag → official resolves, install pinned to official', async () => {
    const h = harness({ configRegistry: 'https://registry.npmmirror.com/', viewFailFor: ['https://registry.npmmirror.com/'] })
    const code = await runUpgrade([], h.ctx)
    expect(code).toBe(0)
    const views = h.calls.filter((c) => c.args[0] === 'view')
    // tried the mirror first, then the official registry
    expect(views).toHaveLength(2)
    expect(views[0]!.args).toContain('https://registry.npmmirror.com/')
    expect(views[1]!.args).toContain(OFFICIAL_REGISTRY)
    expect(installCall(h.calls)?.args).toEqual(['i', '-g', `${PACKAGE_NAME}@${TARGET}`, '--registry', OFFICIAL_REGISTRY])
    expect(h.outLines.join('\n')).toContain('升级完成')
  })

  test('runUpgrade: mirror resolves but tarball install fails → one automatic official retry', async () => {
    const h = harness({
      configRegistry: 'https://registry.npmmirror.com/',
      installFailFor: ['https://registry.npmmirror.com/'],
    })
    const code = await runUpgrade([], h.ctx)
    expect(code).toBe(0)
    const installs = h.calls.filter((c) => c.args[0] === 'i')
    expect(installs).toHaveLength(2)
    expect(installs[0]!.args).toContain('https://registry.npmmirror.com/')
    expect(installs[1]!.args).toContain(OFFICIAL_REGISTRY)
    expect(h.errLines.join('\n')).toContain('自动改用官方源')
    expect(h.outLines.join('\n')).toContain('升级完成')
  })

  test('a per-scope @aiwayds:registry outranks the global default (never bypassed by the chain)', () => {
    expect(
      buildRegistryCandidates({ npmScopeRegistry: 'https://scope.test/', npmRegistry: 'https://global.test/' }),
    ).toEqual(['https://scope.test/', 'https://global.test/', OFFICIAL_REGISTRY])
    // scope unset → chain unchanged
    expect(buildRegistryCandidates({ npmRegistry: 'https://global.test/' })).toEqual(['https://global.test/', OFFICIAL_REGISTRY])
  })

  test('runUpgrade: scope registry resolves before the global default (pin preserves scoped resolution)', async () => {
    const h = harness({
      scopeRegistry: 'https://scope.test/',
      viewFailFor: ['https://scope.test/'],
    })
    const code = await runUpgrade([], h.ctx)
    expect(code).toBe(0)
    const views = h.calls.filter((c) => c.args[0] === 'view')
    expect(views[0]!.args).toContain('https://scope.test/')
    expect(views[1]!.args).toContain(OFFICIAL_REGISTRY)
    expect(installCall(h.calls)?.args).toContain(OFFICIAL_REGISTRY)
  })

  test('runUpgrade: both installs failing (mirror + official) exits 1 without claiming success', async () => {
    const h = harness({
      configRegistry: 'https://registry.npmmirror.com/',
      installFailFor: ['https://registry.npmmirror.com/', OFFICIAL_REGISTRY],
    })
    expect(await runUpgrade([], h.ctx)).toBe(1)
    expect(h.calls.filter((c) => c.args[0] === 'i')).toHaveLength(2)
    expect(h.outLines.join('\n')).not.toContain('升级完成')
    expect(h.errLines.join('\n')).toContain('npm 安装失败')
  })

  test('normalizeDistTagsJson handles empty arrays, mixed junk, multi-hit last-wins, undefined tag, and prototype keys', () => {
    expect(normalizeDistTagsJson([], 'latest')).toEqual({})
    expect(normalizeDistTagsJson([null, 42, ['nested'], { latest: TARGET }], 'latest')).toEqual({ latest: TARGET })
    expect(normalizeDistTagsJson([{ latest: '0.1.0' }, { latest: TARGET }], 'latest')).toEqual({ latest: TARGET })
    expect(normalizeDistTagsJson([{ latest: '0.1.0' }, { latest: TARGET }], undefined)).toEqual({ latest: TARGET })
    expect(() =>
      resolveTargetVersion({ tag: 'toString', exec: () => ({ status: 0, stdout: JSON.stringify([{ latest: TARGET }]) }) }),
    ).toThrow(/没有 'toString' dist-tag/)
  })

  test('captureNpmRegistry rejects non-zero status, error, bare scheme, and multi-line stdout even with a URL in stdout', () => {
    expect(captureNpmRegistry(() => ({ status: 1, stdout: 'https://b.test/\n' }))).toBeUndefined()
    expect(captureNpmRegistry(() => ({ status: null, error: new Error('ETIMEDOUT'), stdout: 'https://b.test/\n' }))).toBeUndefined()
    expect(captureNpmRegistry(() => ({ status: 0, stdout: 'https://\n' }))).toBeUndefined()
    expect(captureNpmRegistry(() => ({ status: 0, stdout: 'https://b.test/\nnpm warn something\n' }))).toBeUndefined()
  })

  test('buildRegistryCandidates dedups trailing slashes, scheme/host case, whitespace, and keeps path case distinct', () => {
    expect(buildRegistryCandidates({ npmRegistry: 'HTTPS://REGISTRY.NPMJS.ORG/' })).toEqual([
      'HTTPS://REGISTRY.NPMJS.ORG/',
    ])
    expect(buildRegistryCandidates({ registry: 'https://a.test///', npmRegistry: 'https://a.test/' })).toEqual([
      'https://a.test///',
      OFFICIAL_REGISTRY,
    ])
    expect(buildRegistryCandidates({ registry: '   ', npmRegistry: '\t' })).toEqual([OFFICIAL_REGISTRY])
    expect(buildRegistryCandidates({ registry: 'https://a.test/Sub/', npmRegistry: 'https://a.test/sub/' })).toEqual([
      'https://a.test/Sub/',
      'https://a.test/sub/',
      OFFICIAL_REGISTRY,
    ])
  })

  test('resolveTargetVersion / resolveTargetVersionWithFallback redact credentials (including @ in password) and format signal exits', () => {
    const credUrl = 'https://alice:p@ss@registry.example.test/'
    expect(() =>
      resolveTargetVersion({
        registry: credUrl,
        exec: () => ({ status: null, error: new Error(`GET ${credUrl} ETIMEDOUT`) }),
      }),
    ).toThrow(/https:\/\/registry\.example\.test\//)
    try {
      resolveTargetVersionWithFallback({
        registry: credUrl,
        exec: () => {
          throw new Error(`connect ${credUrl} refused`)
        },
      })
      throw new Error('should have thrown')
    } catch (error) {
      const msg = (error as Error).message
      expect(msg).not.toContain('alice')
      expect(msg).not.toContain('p@ss')
      expect(msg).not.toContain('ss@')
    }
    expect(() =>
      resolveTargetVersion({
        registry: OFFICIAL_REGISTRY,
        exec: () => ({ status: null, signal: 'SIGTERM', stdout: '' }),
      }),
    ).toThrow(/信号 SIGTERM/)
  })

  test('runUpgrade: trailing-slash official configRegistry does not trigger a duplicate retry on install failure', async () => {
    const h = harness({
      configRegistry: `${OFFICIAL_REGISTRY}/`,
      installStatus: 1,
    })
    expect(await runUpgrade([], h.ctx)).toBe(1)
    expect(h.calls.filter((c) => c.args[0] === 'i')).toHaveLength(1)
    expect(h.errLines.join('\n')).not.toContain('自动改用官方源')
  })

  test('runUpgrade: 3-candidate fallback (override fails -> config succeeds; both fail -> official succeeds)', async () => {
    const h1 = harness({
      env: { DSH_UPGRADE_REGISTRY: 'https://a.test/' },
      configRegistry: 'https://b.test/',
      viewFailFor: ['https://a.test/'],
    })
    expect(await runUpgrade([], h1.ctx)).toBe(0)
    const views1 = h1.calls.filter((c) => c.args[0] === 'view')
    expect(views1.map((c) => flagValue(c.args, '--registry'))).toEqual(['https://a.test/', 'https://b.test/'])
    expect(installCall(h1.calls)?.args).toEqual(['i', '-g', `${PACKAGE_NAME}@${TARGET}`, '--registry', 'https://b.test/'])

    const h2 = harness({
      env: { DSH_UPGRADE_REGISTRY: 'https://a.test/' },
      configRegistry: 'https://b.test/',
      viewFailFor: ['https://a.test/', 'https://b.test/'],
    })
    expect(await runUpgrade([], h2.ctx)).toBe(0)
    const views2 = h2.calls.filter((c) => c.args[0] === 'view')
    expect(views2.map((c) => flagValue(c.args, '--registry'))).toEqual([
      'https://a.test/',
      'https://b.test/',
      OFFICIAL_REGISTRY,
    ])
    expect(installCall(h2.calls)?.args).toEqual(['i', '-g', `${PACKAGE_NAME}@${TARGET}`, '--registry', OFFICIAL_REGISTRY])
  })

  test('runUpgrade: npm config failure skips straight to OFFICIAL_REGISTRY', async () => {
    const h = harness({ configStatus: 1, configRegistry: 'https://ignored.test/' })
    expect(await runUpgrade([], h.ctx)).toBe(0)
    expect(viewCall(h.calls)?.args).toContain(OFFICIAL_REGISTRY)
    expect(viewCall(h.calls)?.args).not.toContain('https://ignored.test/')
  })

  test('runUpgrade: install error (status: null) and sync throw trigger retry and never print 退出 null', async () => {
    const hErr = harness({
      configRegistry: 'https://registry.npmmirror.com/',
      installError: new Error('ETIMEDOUT'),
    })
    expect(await runUpgrade([], hErr.ctx)).toBe(1)
    expect(hErr.calls.filter((c) => c.args[0] === 'i')).toHaveLength(2)
    const errText = hErr.errLines.join('\n')
    expect(errText).toContain('ETIMEDOUT')
    expect(errText).not.toContain('退出 null')

    const hThrow = harness({
      configRegistry: 'https://registry.npmmirror.com/',
      installThrow: new Error('spawn ENOENT'),
    })
    expect(await runUpgrade([], hThrow.ctx)).toBe(1)
    expect(hThrow.calls.filter((c) => c.args[0] === 'i')).toHaveLength(2)
    expect(hThrow.errLines.join('\n')).toContain('spawn ENOENT')
  })

  test('runUpgrade: redacts credentials across aggregated fallback error, retry notice, and retry stdio', async () => {
    const secretOverride = 'https://alice:p@ss@a.example.test/'
    const secretMirror = 'https://bob:s3cr3t@b.example.test/'
    const hFailAll = harness({
      env: { DSH_UPGRADE_REGISTRY: secretOverride },
      configRegistry: secretMirror,
      viewStatus: 1,
    })
    expect(await runUpgrade([], hFailAll.ctx)).toBe(1)
    const aggErr = hFailAll.errLines.join('\n')
    expect(aggErr).toContain('https://a.example.test/')
    expect(aggErr).toContain('https://b.example.test/')
    expect(aggErr).not.toContain('alice')
    expect(aggErr).not.toContain('p@ss')
    expect(aggErr).not.toContain('bob')
    expect(aggErr).not.toContain('s3cr3t')

    const hRetry = harness({
      configRegistry: secretMirror,
      installFailFor: [secretMirror],
      installStdout: `retry out ${secretMirror}\n`,
      installStderr: `retry err ${secretMirror}\n`,
    })
    expect(await runUpgrade([], hRetry.ctx)).toBe(0)
    const combined = [...hRetry.outLines, ...hRetry.errLines].join('\n')
    expect(combined).toContain('首选源 https://b.example.test/ 安装失败')
    expect(combined).not.toContain('bob')
    expect(combined).not.toContain('s3cr3t')
  })
})
