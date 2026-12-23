/**
 * B3 — live subagent progress coalescing tracker (`agent.progress` frames).
 *
 * Extracted from `packages/bridge/src/index.ts` so the leading+trailing throttle
 * window, per-child residue maps, and injectable `throttleMs` live in one
 * self-contained module with zero host imports.
 */

export const DEFAULT_PROGRESS_THROTTLE_MS = 400 // legal range 300-500ms; leading immediate + trailing always flushed

export interface AgentProgressResidue {
  childProgress: number
  progressSentFp: number
}

interface ChildProgressState {
  rounds: number
  lastLine: string
  /** host child wall clock (epoch ms); 0 when the catalog carried no clock. */
  startedAt: number
  /** fallback anchor when startedAt is unknown, set on first observation. */
  anchor: number
}

interface ChildProgressSnapshot {
  childId: string
  sessionId: string
  turnId: string
  rounds: number
  lastLine: string
  elapsedSec: number
}

export interface SubagentProgressChildRow {
  parentSessionId: string
  status: string
  startedAt: number
}

export interface SubagentProgressTrackerOptions {
  /** Emit an ADR-0010 `agent.progress` event frame. */
  emit: (type: string, payload: Record<string, unknown>) => void
  /** Currently bound parent session id (or undefined when unbound). */
  getBoundSessionId: () => string | undefined
  /** Currently in-flight turn id (or undefined). */
  getInFlightTurnId: () => string | undefined
  /** Look up a child in the catalog-driven SubagentIndex. */
  getChildRow: (childId: string) => SubagentProgressChildRow | undefined
  /** Throttle window in ms (default 400ms; injectable for fast tests). */
  throttleMs?: number
  /** Optional clock override (default Date.now). */
  now?: () => number
  /** Optional cleanup hook invoked when clearing all progress state. */
  onClearAll?: () => void
}

export interface SubagentProgressTracker {
  noteChildProgress: (childId: string, roundsDelta: number, textDelta: string, lastLineOverride?: string) => void
  flushProgressNow: (childId: string) => void
  clearChildProgress: (childId: string) => void
  flushAllProgress: () => void
  clearProgressState: () => void
  residue: () => AgentProgressResidue
}

export function resolveProgressThrottleMs(config: unknown): number {
  const raw =
    config !== null && typeof config === 'object'
      ? (config as Record<string, unknown>).progressThrottleMs
      : undefined
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 10
    ? raw
    : DEFAULT_PROGRESS_THROTTLE_MS
}

export function createSubagentProgressTracker(
  opts: SubagentProgressTrackerOptions,
): SubagentProgressTracker {
  const throttleMs =
    typeof opts.throttleMs === 'number' && Number.isFinite(opts.throttleMs) && opts.throttleMs >= 10
      ? opts.throttleMs
      : DEFAULT_PROGRESS_THROTTLE_MS
  const nowFn = opts.now ?? Date.now

  const childProgress = new Map<string, ChildProgressState>()
  const progressPending = new Map<string, ChildProgressSnapshot>()
  const progressTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const progressSentFp = new Map<string, string>()

  /** Stdout write for one throttled progress snapshot, de-duped by fingerprint. */
  function flushProgress(childId: string): void {
    const snap = progressPending.get(childId)
    if (snap === undefined) return
    const fp = `${snap.rounds}|${snap.lastLine}|${snap.elapsedSec}`
    if (progressSentFp.get(childId) === fp) return
    progressSentFp.set(childId, fp)
    opts.emit('agent.progress', {
      turnId: snap.turnId,
      sessionId: snap.sessionId,
      childId: snap.childId,
      rounds: snap.rounds,
      lastLine: snap.lastLine,
      elapsedSec: snap.elapsedSec,
    })
  }

  /** Cancel a child's throttle window and flush its last value immediately. */
  function flushProgressNow(childId: string): void {
    const timer = progressTimers.get(childId)
    if (timer !== undefined) {
      clearTimeout(timer)
      progressTimers.delete(childId)
    }
    flushProgress(childId)
    progressPending.delete(childId)
  }

  /** Settle cleanup: drop this child's coalescing state + last-sent fingerprint
   *  so a settled child leaves no residue in the per-child progress maps. */
  function clearChildProgress(childId: string): void {
    childProgress.delete(childId)
    progressSentFp.delete(childId)
  }

  /** Flush ALL pending progress (called before any settle terminal). */
  function flushAllProgress(): void {
    for (const childId of [...progressTimers.keys()]) flushProgressNow(childId)
    for (const childId of [...progressPending.keys()]) flushProgressNow(childId)
  }

  /** Drop all progress state on binding teardown / subscription clear. */
  function clearProgressState(): void {
    for (const timer of progressTimers.values()) clearTimeout(timer)
    progressTimers.clear()
    progressPending.clear()
    progressSentFp.clear()
    childProgress.clear()
    opts.onClearAll?.()
  }

  /** Observe one host live fact for a running child of the bound session and
   *  feed its coalesced progress snapshot into the per-child throttle. */
  function noteChildProgress(
    childId: string,
    roundsDelta: number,
    textDelta: string,
    lastLineOverride?: string,
  ): void {
    const boundSessionId = opts.getBoundSessionId()
    if (boundSessionId === undefined || childId === '' || childId === boundSessionId) return
    const row = opts.getChildRow(childId)
    if (row === undefined || row.parentSessionId !== boundSessionId || row.status === 'settled') return
    const now = nowFn()
    let st = childProgress.get(childId)
    if (st === undefined) {
      st = { rounds: 0, lastLine: '', startedAt: row.startedAt, anchor: now }
      childProgress.set(childId, st)
    }
    st.rounds = Math.max(0, st.rounds + roundsDelta)
    if (lastLineOverride !== undefined && lastLineOverride !== '') {
      // assistant/message carries the completed turn's last content line (the
      // host only writes lastLine when that text is non-empty — don't wipe a
      // streamed tail with an empty message).
      st.lastLine = lastLineOverride
    } else if (textDelta !== '') {
      // text-delta streams append to the running tail (host clamps to 240 chars).
      const combined = st.lastLine + textDelta
      st.lastLine = combined.length > 240 ? combined.slice(-240) : combined
    }
    const start = st.startedAt > 0 ? st.startedAt : st.anchor
    const snapshot: ChildProgressSnapshot = {
      childId,
      sessionId: boundSessionId,
      turnId: opts.getInFlightTurnId() ?? '',
      rounds: st.rounds,
      lastLine: st.lastLine,
      elapsedSec: Math.max(0, Math.round(((now - start) / 1000) * 10) / 10),
    }
    const prev = progressPending.get(childId)
    progressPending.set(
      childId,
      prev === undefined
        ? snapshot
        : { ...snapshot, rounds: Math.max(prev.rounds, snapshot.rounds) },
    )
    if (progressTimers.has(childId)) return // window open — trailing will flush the last value
    flushProgress(childId) // leading edge: first update is immediate
    const timer = setTimeout(() => {
      progressTimers.delete(childId)
      flushProgress(childId) // trailing edge: last value in the window is always sent
      progressPending.delete(childId)
    }, throttleMs)
    progressTimers.set(childId, timer)
  }

  return {
    noteChildProgress,
    flushProgressNow,
    clearChildProgress,
    flushAllProgress,
    clearProgressState,
    residue: () => ({
      childProgress: childProgress.size,
      progressSentFp: progressSentFp.size,
    }),
  }
}
