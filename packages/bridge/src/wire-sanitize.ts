/**
 * S4 — outbound frame sanitization & account view/scalar projection.
 *
 * Extracted from `packages/bridge/src/index.ts`. Zero host-package imports.
 * Authorize URLs and PKCE/token keys never cross a frame boundary.
 */

const S4_ACCOUNT_STATUSES: ReadonlySet<string> = new Set(['signed-out', 'credential-stored'])
const S4_ATTEMPT_PHASES: ReadonlySet<string> = new Set([
  'initializing', 'waiting-browser', 'exchanging', 'committing',
  'succeeded', 'cancelled', 'expired', 'failed',
])
const S4_AUTH_FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  'authorizeUrl', 'authorize_url', 'code_challenge', 'code_verifier',
  'access_token', 'id_token', 'refresh_token',
])

/** The ONLY shape allowed to represent account/PKCE state in a frame. */
export interface AccountFrameProjection {
  readonly status: string | null
  readonly attemptPhase: string | null
  readonly authorizeUrlReady: boolean
  readonly linksPresent: boolean
}

/**
 * Project a raw host `AccountView` into a fixed, bounded frame-safe shape.
 * The authorize URL contributes ONE boolean (presence only); its value is never copied.
 */
export function projectAccountViewForFrame(view: unknown): AccountFrameProjection {
  const v = view as { status?: unknown; attempt?: unknown; links?: unknown } | undefined
  const attempt = v?.attempt as { phase?: unknown; authorizeUrl?: unknown } | null | undefined
  const isAttempt = attempt !== null && typeof attempt === 'object'
  return {
    status: typeof v?.status === 'string' && S4_ACCOUNT_STATUSES.has(v.status) ? v.status : null,
    attemptPhase:
      isAttempt && typeof attempt.phase === 'string' && S4_ATTEMPT_PHASES.has(attempt.phase)
        ? attempt.phase
        : null,
    authorizeUrlReady:
      isAttempt && typeof attempt.authorizeUrl === 'string' && attempt.authorizeUrl.length > 0,
    linksPresent: v?.links !== undefined && v?.links !== null,
  }
}

/** Bounded, host-text-free reply projection for non-view unary account wire methods. */
export function projectAccountScalarResult(method: string, value: unknown): Record<string, unknown> {
  switch (method) {
    case 'account.hasRunningAccountTasks':
      return { running: value === true }
    case 'account.getProfile':
    case 'account.getBalance':
    case 'account.getNotificationContent':
      return { present: value !== undefined && value !== null }
    case 'account.getNotifications':
      return { count: Array.isArray(value) ? value.length : 0 }
    case 'account.reportNotificationEvent':
      return { ok: true }
    default:
      return { ok: true }
  }
}

/**
 * S4 wire guard — strip auth-material keys from ANY object before it is
 * serialized to stdout. Applied centrally in `writeFrame`.
 */
export function sanitizeFrameForWire<T>(frame: T, depth = 0): T {
  if (depth > 12 || frame === null || typeof frame !== 'object') return frame
  if (Array.isArray(frame)) return frame.map((v) => sanitizeFrameForWire(v, depth + 1)) as T
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(frame as Record<string, unknown>)) {
    if (S4_AUTH_FORBIDDEN_KEYS.has(key)) continue
    out[key] = sanitizeFrameForWire(value, depth + 1)
  }
  return out as T
}
