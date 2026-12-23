/**
 * boot-stamp.mjs — jump-upgrade-safe fast-path stamp for `bin/dsh-opentui.mjs`.
 *
 * Skips spawning `provision-inproc-profile.mjs` on warm starts ONLY when every
 * identity input matches the stamp written after the previous successful
 * provision AND the installed bridge artifact matches the shipped fingerprint.
 *
 * Any multi-version jump, bridge rebuild, provision script edit, companion
 * policy change, env override change, dsh binary update, or user edit to
 * profile `package.json` / `cordis.patch.yml` invalidates the stamp and forces
 * full convergence on the very next launch.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const BOOT_STAMP_SCHEMA_VERSION = 1
export const BOOT_STAMP_FILENAME = '.opentui-boot-stamp.json'
export const CURRENT_CONFIG_SCHEMA_VERSION = 1

function sha256Text(input) {
  return createHash('sha256').update(input).digest('hex')
}

function sha256File(filePath) {
  try {
    return sha256Text(readFileSync(filePath))
  } catch {
    return null
  }
}

function fileStatSignature(filePath) {
  try {
    const st = statSync(filePath)
    return `${st.size}:${Math.trunc(st.mtimeMs)}`
  } catch {
    return null
  }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(',')}}`
}

/** Deterministic SHA-256 fingerprint over all inputs that affect provisioning. */
export function computeBootFingerprint(input) {
  return sha256Text(
    canonicalStringify({
      schemaVersion: BOOT_STAMP_SCHEMA_VERSION,
      launcherVersion: input.launcherVersion ?? null,
      bridgeSha256: input.bridgeSha256 ?? null,
      provisionScriptSha256: input.provisionScriptSha256 ?? null,
      companionPolicySha256: input.companionPolicySha256 ?? null,
      companionEnv: {
        latest: input.companionEnv?.latest ?? '',
        companions: input.companionEnv?.companions ?? '',
      },
      dshBinaryIdentity: input.dshBinaryIdentity ?? null,
      profilePackageStat: input.profilePackageStat ?? null,
      profilePatchStat: input.profilePatchStat ?? null,
      configSchemaVersion: input.configSchemaVersion ?? CURRENT_CONFIG_SCHEMA_VERSION,
    }),
  )
}

/** Pure decision rule: skip provisioning only when every invariant holds. */
export function shouldSkipProvision({
  stamp,
  currentFingerprint,
  forceProvision = false,
  repairBridge = false,
  requiredFilesPresent = false,
}) {
  if (repairBridge) return { skip: false, reason: 'repair-bridge' }
  if (forceProvision) return { skip: false, reason: 'force-provision' }
  if (!requiredFilesPresent) return { skip: false, reason: 'missing-required-files' }
  if (!stamp || typeof stamp !== 'object') return { skip: false, reason: 'no-stamp' }
  if (stamp.schemaVersion !== BOOT_STAMP_SCHEMA_VERSION) {
    return { skip: false, reason: 'stamp-schema-mismatch' }
  }
  if (!currentFingerprint || stamp.fingerprint !== currentFingerprint) {
    return { skip: false, reason: 'fingerprint-mismatch' }
  }
  return { skip: true, reason: 'stamp-match' }
}

/** Read and parse a boot stamp file; returns null when missing or malformed. */
export function readBootStamp(filePath) {
  const parsed = readJsonSafe(filePath)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
}

/** Atomic write of the boot stamp JSON file. Never throws on tmp cleanup. */
export function writeBootStamp(filePath, record) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
    renameSync(tmp, filePath)
  } catch (err) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* ignore cleanup error */
    }
    throw err
  }
}

/** Remove an existing boot stamp (used by `--repair-bridge`). */
export function clearBootStamp(filePath) {
  try {
    rmSync(filePath, { force: true })
  } catch {
    /* ignore */
  }
}

/** Locate the stamp file inside the active profile directory. */
export function bootStampPath(dshHome, profile) {
  return join(dshHome, 'profiles', profile, BOOT_STAMP_FILENAME)
}

/** Gather live fingerprint inputs and verify required profile/bridge files. */
export function collectBootFingerprint({ pkgRoot, dshHome, profile, env = process.env, dshBinPath = '' }) {
  const profileDir = join(dshHome, 'profiles', profile)
  const pkgJson = readJsonSafe(join(pkgRoot, 'package.json'))
  const shippedFp = readJsonSafe(join(pkgRoot, 'dist', 'bridge', 'bundle-fingerprint.json'))
  const profilePkgPath = join(profileDir, 'package.json')
  const profilePatchPath = join(profileDir, 'cordis.patch.yml')
  const installedBridgePath = join(profileDir, 'node_modules', '@aiwayds', 'dsh-opentui-bridge', 'index.js')

  let dshBinaryIdentity = null
  if (dshBinPath) {
    try {
      const real = realpathSync(dshBinPath)
      dshBinaryIdentity = `${real}:${fileStatSignature(real) ?? 'unknown'}`
    } catch {
      dshBinaryIdentity = `${dshBinPath}:${fileStatSignature(dshBinPath) ?? 'unknown'}`
    }
  }

  const companionPolicyHash = sha256Text(
    [
      sha256File(join(pkgRoot, 'scripts', 'lib', 'inproc-companions.mjs')) ?? '',
      sha256File(join(pkgRoot, 'scripts', 'lib', 'companion-policy.mjs')) ?? '',
    ].join(':'),
  )

  const inputs = {
    launcherVersion: typeof pkgJson?.version === 'string' ? pkgJson.version : null,
    bridgeSha256: typeof shippedFp?.sha256 === 'string' ? shippedFp.sha256 : null,
    provisionScriptSha256: sha256File(join(pkgRoot, 'scripts', 'provision-inproc-profile.mjs')),
    companionPolicySha256: companionPolicyHash,
    companionEnv: {
      latest: String(env.DSH_OPENTUI_COMPANION_LATEST ?? ''),
      companions: String(env.DSH_OPENTUI_COMPANIONS ?? ''),
    },
    dshBinaryIdentity,
    profilePackageStat: fileStatSignature(profilePkgPath),
    profilePatchStat: fileStatSignature(profilePatchPath),
    configSchemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
  }

  const installedBridgeSha = sha256File(installedBridgePath)
  const requiredFilesPresent =
    existsSync(profilePkgPath) &&
    existsSync(profilePatchPath) &&
    installedBridgeSha !== null &&
    inputs.bridgeSha256 !== null &&
    installedBridgeSha === inputs.bridgeSha256

  return {
    stampPath: bootStampPath(dshHome, profile),
    fingerprint: computeBootFingerprint(inputs),
    inputs,
    requiredFilesPresent,
  }
}
