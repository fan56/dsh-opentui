/**
 * Pure incremental orchestrator state fold and phase/final card model for `dsh-opentui`.
 *
 * Consumes host session records (either durable `journal.replay` entries or
 * live `orchestrator.event` bridge frames) into:
 * - active role, plan, notes, review round, and per-role activity metrics
 * - inline `Planner` / `Executor` phase cards and `Final reply` completion cards
 * - live Dock task badge state and Inspector tab data
 *
 * Intentionally zero runtime dependencies so bridge/replay logic and TUI cards
 * stay strictly pure and independently testable.
 */

import { isRecord } from '../../util/record'

export const ORCHESTRATOR_ROLE_RECORD = 'plugin:dsh-orchestrator/role'
export const ORCHESTRATOR_PHASE_RECORD = 'plugin:dsh-orchestrator/phase'
/** ask lifecycle record from orchestrator >=1.2.0 (questions not sent via tool/call). */
export const ORCHESTRATOR_ASK_RECORD = 'plugin:dsh-orchestrator/ask'

export type OrchestratorRole = 'planner' | 'executor'

export type OrchestratorReason =
  | 'activate'
  | 'off'
  | 'user'
  | 'new-turn'
  | 'handoff'
  | 'review'
  | 'progress'
  | 'tool-failures'
  | 'model-changed'
  | 'done'
  | 'aborted'
  | 'error'

export interface RoleSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface RoleActivity {
  toolCalls: number
  toolFailures: number
  reasoningBlocks: number
  byTool: Record<string, number>
}

export interface PhaseToolCall {
  callId: string
  name: string
  content: string
  status: 'running' | 'done' | 'error'
}

export interface PhaseAskItem {
  id: string
  question: string
  answer: string | null
  status: 'pending' | 'answered' | 'cancelled' | 'error'
}

export interface PhaseAskBatch {
  callId: string
  items: PhaseAskItem[]
}

export interface PhaseTodoItem {
  no: number
  text: string
  status: 'pending' | 'in_progress' | 'completed'
}

export type TimelineTaskStatus = 'pending' | 'active' | 'paused' | 'blocked' | 'done' | 'retired'
export type TimelinePriority = 'P0' | 'P1' | 'P2' | 'P3' | null

export interface PhaseTimelineTask {
  id: string
  parent: string | null
  title: string
  kind: 'group' | 'leaf'
  status: TimelineTaskStatus
  progress: number
  done?: [number, number]
  weight: number
  priority?: Exclude<TimelinePriority, null> | null
  note?: string
}

export interface PhaseTimelineSnapshot {
  treeId: string
  title: string
  progress: number
  status: TimelineTaskStatus
  counts: { done: number; active: number; pending: number; blocked: number; paused: number; total: number }
  tasks: PhaseTimelineTask[]
}

interface TimelineTreeTaskSummary {
  id: string
  parent: string | null
  title: string
  status: TimelineTaskStatus
  done: [number, number]
  timeShare: number
  priority: TimelinePriority
  note: string
}

interface TimelineTreeSummary {
  id: string
  title: string
  description: string
  tasks: TimelineTreeTaskSummary[]
}

export interface PhaseReply {
  seq: number
  text: string
}

export interface PhaseCardEntry {
  kind: 'phase'
  key: string
  role: OrchestratorRole
  openReason?: OrchestratorReason
  openSeq: number
  startedAt: number
  closedSeq: number | null
  closedAt: number | null
  closeReason: OrchestratorReason | null
  model: RoleSelection | null
  phaseSteps: number
  activity: RoleActivity
  latestTool: PhaseToolCall | null
  asks: PhaseAskBatch[]
  todos: PhaseTodoItem[]
  timeline?: PhaseTimelineSnapshot
  replies: PhaseReply[]
  streamPreview: string
  reviewRound: number
  plan: string | null
  notes: string | null
}

export interface FinalCardEntry {
  kind: 'final'
  key: string
  seq: number
  completedAt: number
  reason: OrchestratorReason
  directAnswer: boolean
  summary: string
  plan: string | null
  notes: string | null
  reviewRound: number
  elapsedMs: number
  model: RoleSelection | null
  planner: RoleActivity
  executor: RoleActivity
}

export type OrchestratorCardEntry = PhaseCardEntry | FinalCardEntry

export interface PhaseSealPayload {
  openSeq: number
  card: PhaseCardSnapshot
}

/** Parsed ask lifecycle record; `questions`/`answers` are status-dependent. */
export interface AskRecordPayload {
  callId: string
  status: 'pending' | 'answered' | 'cancelled' | 'error'
  questions?: PhaseAskItem[]
  answers?: Record<string, string>
}

export interface PhaseCardSnapshot {
  openSeq: number
  role: OrchestratorRole
  startedAt: number
  latestTool: PhaseToolCall | null
  asks: PhaseAskBatch[]
  todos: PhaseTodoItem[]
  timeline?: PhaseTimelineSnapshot
  replies: PhaseReply[]
}

export interface RoleRecordPayload {
  role: OrchestratorRole | null
  reason: OrchestratorReason
  plan: string | null
  planTruncated?: boolean
  notes: string | null
  reviewRound: number
  prev: OrchestratorRole | null
  selection: RoleSelection | null
  phase?: RoleActivity
  phaseSteps?: number
  summary?: string
  direct?: boolean
  closedCard?: PhaseCardSnapshot
}

export interface TimelineEntry {
  seq: number
  time: number
  role: OrchestratorRole | null
  prev: OrchestratorRole | null
  reason: OrchestratorReason
  reviewRound: number
  phase?: RoleActivity
  selection: RoleSelection | null
}

export interface OrchestratorSessionEvent {
  seq: number
  time: number
  type: string
  surfaceOp?: string
  ignorable?: boolean
  data: Record<string, unknown>
}

export type DockTaskBadge =
  | { kind: 'timeline'; state: 'live' | 'plan' | 'done'; progress: number; done: number; total: number; paused: number; blocked: number }
  | { kind: 'tasks'; state: 'live' | 'plan' | 'done'; done: number; total: number }
  | { kind: 'plan'; state: 'live' | 'plan' | 'done'; phase: 'planning' | 'ready' | 'reviewing' | 'done' | 'pending' }

export interface OrchestratorState {
  seen: boolean
  role: OrchestratorRole | null
  reason: OrchestratorReason
  plan: string | null
  planTruncated: boolean
  notes: string | null
  reviewRound: number
  prev: OrchestratorRole | null
  selection: RoleSelection | null
  running: boolean
  switches: number
  lastTurnEndedSeq: number | null
  currentTurnSteps: number
  sessionActivity: { planner: RoleActivity; executor: RoleActivity }
  phaseActivity: RoleActivity
  phaseStartedAt: number | null
  phaseSteps: number
  runStartedAt: number | null
  runEndedAt: number | null
  sessionTodos: PhaseTodoItem[]
  timelinePlanTreeId: string | null
  timelineActiveTreeId: string | null
  timelineSnapshot: PhaseTimelineSnapshot | null
  latestModelSelection: RoleSelection | null
  openCard: PhaseCardEntry | null
  cards: OrchestratorCardEntry[]
  timeline: TimelineEntry[]
  lastError: string | null
}

export interface FoldEventResult {
  changed: boolean
  /** Newly appended or re-opened card key, if any. */
  openedCard?: PhaseCardEntry
  /** Newly appended completion card, if any. */
  openedFinalCard?: FinalCardEntry
  /** Existing cards mutated by the folded event. */
  updatedCards: OrchestratorCardEntry[]
  /** Empty placeholder phase card keys removed on clean transition. */
  droppedCardKeys?: string[]
}

const ROLE_REASONS: ReadonlySet<string> = new Set([
  'activate',
  'off',
  'user',
  'new-turn',
  'handoff',
  'review',
  'progress',
  'tool-failures',
  'model-changed',
  'done',
  'aborted',
  'error',
])

const NON_FAILURE_ERRORS: ReadonlySet<string> = new Set([
  'UserAbortedError',
  'TurnAbortedError',
  'aborted',
])

const EXIT_TEXT = /\n\s*Exit\s+(-?\d+)\s*$/gm

function emptyActivity(): RoleActivity {
  return { toolCalls: 0, toolFailures: 0, reasoningBlocks: 0, byTool: {} }
}

function cloneActivity(activity: RoleActivity): RoleActivity {
  return {
    toolCalls: activity.toolCalls,
    toolFailures: activity.toolFailures,
    reasoningBlocks: activity.reasoningBlocks,
    byTool: { ...activity.byTool },
  }
}

function cloneCard(card: PhaseCardEntry): PhaseCardEntry {
  return {
    ...card,
    model: card.model === null ? null : { ...card.model },
    activity: cloneActivity(card.activity),
    latestTool: card.latestTool === null ? null : { ...card.latestTool },
    asks: card.asks.map((batch) => ({
      callId: batch.callId,
      items: batch.items.map((item) => ({ ...item })),
    })),
    todos: card.todos.map((item) => ({ ...item })),
    ...(card.timeline !== undefined ? { timeline: cloneTimelineSnapshot(card.timeline) } : {}),
    replies: card.replies.map((reply) => ({ ...reply })),
  }
}

const TIMELINE_STATUSES: ReadonlySet<string> = new Set(['pending', 'active', 'paused', 'blocked', 'done', 'retired'])
const TIMELINE_PRIORITIES: ReadonlySet<string> = new Set(['P0', 'P1', 'P2', 'P3'])

function cloneTimelineSnapshot(snap: PhaseTimelineSnapshot): PhaseTimelineSnapshot {
  return {
    ...snap,
    counts: { ...snap.counts },
    tasks: snap.tasks.map((t) => ({ ...t, ...(t.done !== undefined ? { done: [t.done[0], t.done[1]] as [number, number] } : {}) })),
  }
}

function normalizeTimelineSnapshot(raw: unknown): PhaseTimelineSnapshot | undefined {
  if (!isRecord(raw) || typeof raw.treeId !== 'string' || !Array.isArray(raw.tasks)) return undefined
  const countsRaw = isRecord(raw.counts) ? raw.counts : {}
  const tasks: PhaseTimelineTask[] = []
  for (const item of raw.tasks) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.title !== 'string') continue
    const status = typeof item.status === 'string' && TIMELINE_STATUSES.has(item.status) ? item.status as TimelineTaskStatus : 'pending'
    const prio = typeof item.priority === 'string' && TIMELINE_PRIORITIES.has(item.priority) ? item.priority as Exclude<TimelinePriority, null> : null
    tasks.push({
      id: item.id,
      parent: typeof item.parent === 'string' && item.parent !== '' ? item.parent : null,
      title: item.title,
      kind: item.kind === 'group' ? 'group' : 'leaf',
      status,
      progress: typeof item.progress === 'number' && Number.isFinite(item.progress) ? Math.max(0, Math.min(1, item.progress)) : 0,
      ...(Array.isArray(item.done) && item.done.length === 2 ? { done: [Number(item.done[0]) || 0, Math.max(1, Number(item.done[1]) || 1)] as [number, number] } : {}),
      weight: typeof item.weight === 'number' && item.weight > 0 ? item.weight : 1,
      ...(prio !== null ? { priority: prio } : {}),
      ...(typeof item.note === 'string' && item.note !== '' ? { note: item.note } : {}),
    })
  }
  const status = typeof raw.status === 'string' && TIMELINE_STATUSES.has(raw.status) ? raw.status as TimelineTaskStatus : 'pending'
  return {
    treeId: raw.treeId,
    title: typeof raw.title === 'string' ? raw.title : raw.treeId,
    progress: typeof raw.progress === 'number' && Number.isFinite(raw.progress) ? Math.max(0, Math.min(1, raw.progress)) : 0,
    status,
    counts: {
      done: typeof countsRaw.done === 'number' ? countsRaw.done : 0,
      active: typeof countsRaw.active === 'number' ? countsRaw.active : 0,
      pending: typeof countsRaw.pending === 'number' ? countsRaw.pending : 0,
      blocked: typeof countsRaw.blocked === 'number' ? countsRaw.blocked : 0,
      paused: typeof countsRaw.paused === 'number' ? countsRaw.paused : 0,
      total: typeof countsRaw.total === 'number' ? countsRaw.total : 0,
    },
    tasks,
  }
}

function parseTimelineTreeSummary(raw: unknown): TimelineTreeSummary | undefined {
  if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id === '' || typeof raw.title !== 'string') return undefined
  const tasks: TimelineTreeTaskSummary[] = []
  const seen = new Set<string>()
  for (const item of Array.isArray(raw.tasks) ? raw.tasks : []) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.title !== 'string' || seen.has(item.id)) continue
    seen.add(item.id)
    const status = typeof item.status === 'string' && TIMELINE_STATUSES.has(item.status) ? item.status as TimelineTaskStatus : 'pending'
    const doneRaw = Array.isArray(item.done) && item.done.length === 2 ? item.done : [status === 'done' ? 1 : 0, 1]
    const total = Math.max(1, Number(doneRaw[1]) || 1)
    const completed = Math.max(0, Math.min(total, Number(doneRaw[0]) || 0))
    const prio = typeof item.priority === 'string' && TIMELINE_PRIORITIES.has(item.priority) ? item.priority as TimelinePriority : null
    tasks.push({
      id: item.id,
      parent: typeof item.parent === 'string' && item.parent !== '' ? item.parent : null,
      title: item.title,
      status,
      done: [completed, total],
      timeShare: typeof item.timeShare === 'number' && item.timeShare > 0 ? item.timeShare : 1,
      priority: prio,
      note: typeof item.note === 'string' ? item.note : '',
    })
  }
  return { id: raw.id, title: raw.title, description: typeof raw.description === 'string' ? raw.description : '', tasks }
}

function measureTimelineTree(tree: TimelineTreeSummary): PhaseTimelineSnapshot {
  const active = tree.tasks.filter((t) => t.status !== 'retired')
  const byId = new Map(active.map((t) => [t.id, t]))
  const children = new Map<string | null, TimelineTreeTaskSummary[]>()
  for (const t of active) {
    const p = t.parent !== null && byId.has(t.parent) ? t.parent : null
    const list = children.get(p)
    if (list === undefined) children.set(p, [t])
    else list.push(t)
  }
  const prioCache = new Map<string, TimelinePriority>()
  const prioOf = (t: TimelineTreeTaskSummary, seen = new Set<string>()): TimelinePriority => {
    if (prioCache.has(t.id)) return prioCache.get(t.id)!
    if (seen.has(t.id)) return t.priority
    seen.add(t.id)
    const p = t.parent !== null ? byId.get(t.parent) : undefined
    const v = t.priority ?? (p ? prioOf(p, seen) : null)
    prioCache.set(t.id, v)
    return v
  }
  const measured = new Map<string | null, { progress: number; status: TimelineTaskStatus }>()
  const counts = { done: 0, active: 0, pending: 0, blocked: 0, paused: 0, total: 0 }
  const visit = (id: string | null): { progress: number; status: TimelineTaskStatus } => {
    const rows = children.get(id)
    if (!rows || rows.length === 0) {
      if (id === null) return { progress: 0, status: 'pending' }
      const leaf = byId.get(id)!
      return { progress: leaf.status === 'done' ? 1 : leaf.done[0] / leaf.done[1], status: leaf.status }
    }
    const vals = rows.map((r) => {
      const value = visit(r.id)
      measured.set(r.id, value)
      return { task: r, value }
    })
    const largest = Math.max(...vals.map((v) => v.task.timeShare))
    const totalW = vals.reduce((s, v) => s + v.task.timeShare / largest, 0)
    const sts = vals.map((v) => v.value.status)
    const status: TimelineTaskStatus = sts.every((s) => s === 'done') ? 'done'
      : sts.includes('active') ? 'active'
      : sts.includes('blocked') ? 'blocked'
      : sts.includes('paused') ? 'paused'
      : 'pending'
    const weighted = totalW > 0 ? vals.reduce((s, v) => s + (v.task.timeShare / largest) * v.value.progress, 0) / totalW : 0
    const res = { progress: status === 'done' ? 1 : Math.min(0.9999, Math.max(0, weighted)), status }
    measured.set(id, res)
    return res
  }
  const root = visit(null)
  const flattened: PhaseTimelineTask[] = []
  const emit = (parentKey: string | null) => {
    for (const t of children.get(parentKey) ?? []) {
      const kids = children.get(t.id)
      const isGroup = kids !== undefined && kids.length > 0
      const m = measured.get(t.id) ?? { progress: t.status === 'done' ? 1 : t.done[0] / t.done[1], status: t.status }
      if (!isGroup) {
        counts.total += 1
        if (m.status !== 'retired') counts[m.status] += 1
      }
      const prio = prioOf(t)
      flattened.push({
        id: t.id,
        parent: t.parent !== null && byId.has(t.parent) ? t.parent : null,
        title: t.title,
        kind: isGroup ? 'group' : 'leaf',
        status: m.status,
        progress: m.progress,
        ...(isGroup ? {} : { done: [t.done[0], t.done[1]] as [number, number] }),
        weight: t.timeShare,
        ...(prio !== null ? { priority: prio } : {}),
        ...(t.note !== '' ? { note: t.note } : {}),
      })
      if (isGroup) emit(t.id)
    }
  }
  emit(null)
  return { treeId: tree.id, title: tree.title, progress: root.progress, status: root.status, counts, tasks: flattened }
}

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed[0] !== '{') return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function capSingleLine(raw: string, max = 160): string {
  const one = raw.replace(/\s+/g, ' ').trim()
  if (one.length <= max) return one
  return `${one.slice(0, max - 1)}…`
}

function parseRoleValue(raw: unknown): OrchestratorRole | null | undefined {
  if (raw === null) return null
  if (raw === 'planner' || raw === 'executor') return raw
  return undefined
}

function parseSelection(raw: unknown): RoleSelection | null | undefined {
  if (raw === null) return null
  if (!isRecord(raw)) return undefined
  const provider =
    typeof raw.provider === 'string'
      ? raw.provider
      : typeof raw.providerID === 'string'
        ? raw.providerID
        : undefined
  const model =
    typeof raw.model === 'string'
      ? raw.model
      : typeof raw.modelID === 'string'
        ? raw.modelID
        : undefined
  if (provider === undefined || model === undefined) return undefined
  if (raw.reasoningEffort !== undefined && typeof raw.reasoningEffort !== 'string') return undefined
  return {
    provider,
    model,
    ...(typeof raw.reasoningEffort === 'string' && raw.reasoningEffort !== ''
      ? { reasoningEffort: raw.reasoningEffort }
      : {}),
  }
}

function parseActivity(raw: unknown): RoleActivity | undefined {
  if (!isRecord(raw)) return undefined
  const toolCalls = raw.toolCalls
  const toolFailures = raw.toolFailures
  const reasoningBlocks = raw.reasoningBlocks
  if (
    typeof toolCalls !== 'number' || !Number.isInteger(toolCalls) || toolCalls < 0
    || typeof toolFailures !== 'number' || !Number.isInteger(toolFailures) || toolFailures < 0
    || typeof reasoningBlocks !== 'number' || !Number.isInteger(reasoningBlocks) || reasoningBlocks < 0
  ) {
    return undefined
  }
  const byTool: Record<string, number> = {}
  if (isRecord(raw.byTool)) {
    for (const [key, value] of Object.entries(raw.byTool)) {
      if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
        byTool[key] = value
      }
    }
  }
  return { toolCalls, toolFailures, reasoningBlocks, byTool }
}

export function normalizePhaseCard(raw: unknown): PhaseCardSnapshot | undefined {
  if (!isRecord(raw)) return undefined
  if (raw.role !== 'planner' && raw.role !== 'executor') return undefined
  if (typeof raw.openSeq !== 'number' || !Number.isFinite(raw.openSeq)) return undefined
  const startedAt = typeof raw.startedAt === 'number' && Number.isFinite(raw.startedAt) ? raw.startedAt : 0

  let latestTool: PhaseToolCall | null = null
  if (isRecord(raw.latestTool) && typeof raw.latestTool.name === 'string' && raw.latestTool.name !== '') {
    latestTool = {
      callId: typeof raw.latestTool.callId === 'string' ? raw.latestTool.callId : '',
      name: raw.latestTool.name,
      content: typeof raw.latestTool.content === 'string' ? raw.latestTool.content : '',
      status: raw.latestTool.status === 'done' || raw.latestTool.status === 'error'
        ? raw.latestTool.status
        : 'running',
    }
  }

  const asks: PhaseAskBatch[] = []
  if (Array.isArray(raw.asks)) {
    for (const batch of raw.asks) {
      if (!isRecord(batch) || !Array.isArray(batch.items)) continue
      const items: PhaseAskItem[] = []
      for (const item of batch.items) {
        if (!isRecord(item) || typeof item.question !== 'string') continue
        items.push({
          id: typeof item.id === 'string' ? item.id : item.question,
          question: item.question,
          answer: typeof item.answer === 'string' ? item.answer : null,
          status: item.status === 'answered' || item.status === 'cancelled' || item.status === 'error'
            ? item.status
            : 'pending',
        })
      }
      if (items.length > 0) {
        asks.push({
          callId: typeof batch.callId === 'string' ? batch.callId : '',
          items,
        })
      }
    }
  }

  const todos: PhaseTodoItem[] = []
  if (Array.isArray(raw.todos)) {
    for (const item of raw.todos) {
      if (!isRecord(item) || typeof item.text !== 'string' || item.text === '') continue
      todos.push({
        no: typeof item.no === 'number' && Number.isInteger(item.no) && item.no > 0
          ? item.no
          : todos.length + 1,
        text: item.text,
        status: item.status === 'completed' || item.status === 'in_progress'
          ? item.status
          : 'pending',
      })
    }
  }

  const replies: PhaseReply[] = []
  if (Array.isArray(raw.replies)) {
    for (const reply of raw.replies) {
      if (!isRecord(reply) || typeof reply.text !== 'string' || reply.text === '') continue
      replies.push({
        seq: typeof reply.seq === 'number' && Number.isFinite(reply.seq) ? reply.seq : replies.length,
        text: reply.text,
      })
    }
  }

  const timeline = normalizeTimelineSnapshot(raw.timeline)
  return {
    openSeq: raw.openSeq,
    role: raw.role,
    startedAt,
    latestTool,
    asks,
    todos,
    ...(timeline !== undefined ? { timeline } : {}),
    replies,
  }
}

/** Validate a `plugin:dsh-orchestrator/role` event payload structurally. */
export function parseRoleRecord(event: OrchestratorSessionEvent): RoleRecordPayload | undefined {
  if (event.type !== ORCHESTRATOR_ROLE_RECORD) return undefined
  if (event.ignorable === false) return undefined
  const data = event.data
  if (!isRecord(data)) return undefined
  const role = parseRoleValue(data.role)
  const prev = parseRoleValue(data.prev)
  const selection = parseSelection(data.selection)
  if (role === undefined || prev === undefined || selection === undefined) return undefined
  if (typeof data.reason !== 'string' || !ROLE_REASONS.has(data.reason)) return undefined
  if (data.plan !== null && typeof data.plan !== 'string') return undefined
  if (data.notes !== null && typeof data.notes !== 'string') return undefined
  if (typeof data.reviewRound !== 'number' || !Number.isInteger(data.reviewRound) || data.reviewRound < 0) {
    return undefined
  }

  const phase = data.phase === undefined ? undefined : parseActivity(data.phase)
  const closedCard = data.closedCard === undefined ? undefined : normalizePhaseCard(data.closedCard)
  const phaseSteps = typeof data.phaseSteps === 'number' && Number.isInteger(data.phaseSteps) && data.phaseSteps >= 0
    ? data.phaseSteps
    : undefined

  return {
    role,
    reason: data.reason as OrchestratorReason,
    plan: data.plan,
    ...(typeof data.planTruncated === 'boolean' ? { planTruncated: data.planTruncated } : {}),
    notes: data.notes,
    reviewRound: data.reviewRound,
    prev,
    selection,
    ...(phase !== undefined ? { phase } : {}),
    ...(phaseSteps !== undefined ? { phaseSteps } : {}),
    ...(typeof data.summary === 'string' ? { summary: data.summary } : {}),
    ...(typeof data.direct === 'boolean' ? { direct: data.direct } : {}),
    ...(closedCard !== undefined ? { closedCard } : {}),
  }
}

/** Validate a `plugin:dsh-orchestrator/phase` event payload structurally. */
export function parsePhaseRecord(event: OrchestratorSessionEvent): PhaseSealPayload | undefined {
  if (event.type !== ORCHESTRATOR_PHASE_RECORD) return undefined
  if (event.ignorable === false) return undefined
  const data = event.data
  if (!isRecord(data)) return undefined
  if (typeof data.openSeq !== 'number' || !Number.isFinite(data.openSeq)) return undefined
  const card = normalizePhaseCard(data.card)
  if (card === undefined) return undefined
  return { openSeq: data.openSeq, card }
}

/** Validate a `plugin:dsh-orchestrator/ask` event payload (orchestrator >=1.2.0). */
export function parseAskRecord(event: OrchestratorSessionEvent): AskRecordPayload | undefined {
  if (event.type !== ORCHESTRATOR_ASK_RECORD) return undefined
  if (event.ignorable === false) return undefined
  const data = event.data
  if (!isRecord(data)) return undefined
  if (typeof data.callId !== 'string' || data.callId === '') return undefined
  if (data.status !== 'pending' && data.status !== 'answered'
    && data.status !== 'cancelled' && data.status !== 'error') return undefined
  const base: AskRecordPayload = { callId: data.callId, status: data.status }
  if (data.status === 'pending' && Array.isArray(data.questions)) {
    const items: PhaseAskItem[] = []
    for (const q of data.questions) {
      if (!isRecord(q) || typeof q.id !== 'string' || typeof q.question !== 'string') continue
      items.push({ id: q.id, question: q.question, answer: null, status: 'pending' })
    }
    if (items.length > 0) base.questions = items
  }
  if (data.status === 'answered' && isRecord(data.answers)) {
    const answers: Record<string, string> = {}
    for (const [id, value] of Object.entries(data.answers)) {
      if (typeof value === 'string') answers[id] = value
    }
    base.answers = answers
  }
  return base
}

/** Parse numbered `## Steps` items out of a plan markdown document. */
export function planTodosOf(plan: string | null): PhaseTodoItem[] {
  if (typeof plan !== 'string' || plan === '') return []
  const out: PhaseTodoItem[] = []
  let inSteps = false
  let fenced = false
  for (const line of plan.split('\n')) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    if (/^#{2,3}\s+(?:steps\b|.*\u6b65\u9aa4)/i.test(line)) {
      inSteps = true
      continue
    }
    if (inSteps && /^#{2,3}\s/.test(line)) {
      inSteps = false
      continue
    }
    if (!inSteps) continue
    const match = /^(\d+)[.)]\s+(.+)$/.exec(line)
    if (match) {
      out.push({ no: parseInt(match[1]!, 10), text: match[2]!.trim(), status: 'pending' })
    }
  }
  return out
}

/** Format `model · effort` (or `model` / `''`) from a role selection. */
export function selectionModelLabel(selection: RoleSelection | null | undefined): string {
  if (selection === null || selection === undefined) return ''
  if (selection.model === '') return ''
  return selection.reasoningEffort !== undefined && selection.reasoningEffort !== ''
    ? `${selection.model} · ${selection.reasoningEffort}`
    : selection.model
}

/** Flatten markdown into one plain-text line for compact reply previews. */
export function stripMarkdownLine(text: string): string {
  if (text === '') return ''
  return text
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>+\s?|(?:[-*+]|\d+\.)\s+)/gm, '')
    .replace(/^\s*\[[ xX]\]\s+/gm, '')
    .replace(/(\*\*|~~)([\s\S]*?)\1/g, '$2')
    .replace(/(^|\s)__([^_\n]+?)__(?=\s|$|[.,;:!?)])/g, '$1$2')
    .replace(/(^|\s)([*_])([^*\n_]+?)\2(?=\s|$|[.,;:!?)])/g, '$1$3')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Produce a compact single-line summary of one tool call's arguments. */
export function summarizeToolCall(name: string, argsRaw: string): string {
  const obj = parseJsonObject(argsRaw)
  if (obj === undefined) return capSingleLine(argsRaw)
  const str = (key: string): string | undefined => {
    const v = obj[key]
    return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
  }
  if (name === 'ask_user_question' && Array.isArray(obj.questions)) {
    const first = obj.questions[0] as { question?: unknown } | undefined
    const q = typeof first?.question === 'string' ? first.question : ''
    const noun = obj.questions.length === 1 ? 'question' : 'questions'
    return capSingleLine(`${obj.questions.length} ${noun}${q === '' ? '' : `: ${q}`}`)
  }
  if (name === 'todo_write' && Array.isArray(obj.todos)) {
    const active = obj.todos.find(
      (item): item is { content?: unknown; status?: unknown } =>
        isRecord(item) && item.status === 'in_progress',
    )
    const label = typeof active?.content === 'string' ? active.content : ''
    return capSingleLine(`${obj.todos.length} todos${label === '' ? '' : ` · ${label}`}`)
  }
  if (name === 'orchestrator_handoff') {
    const plan = str('plan') ?? ''
    const heading = plan.split('\n').find((line) => /^#\s+\S/.test(line)) ?? plan
    const notes = str('notes')
    return capSingleLine(notes === undefined ? heading : `${heading} (${notes})`)
  }
  for (const key of ['command', 'CommandLine', 'file_path', 'Path', 'path', 'pattern', 'query', 'url', 'subcommands', 'name']) {
    const value = str(key)
    if (value !== undefined) return capSingleLine(value)
  }
  if (Array.isArray(obj.argv) && obj.argv.every((x) => typeof x === 'string')) {
    return capSingleLine(obj.argv.join(' '))
  }
  for (const value of Object.values(obj)) {
    if (typeof value === 'string' && value.trim() !== '') return capSingleLine(value)
  }
  return capSingleLine(argsRaw)
}

/** Derive the dock's task/plan progress badge from folded state. */
export function dockTaskBadgeOf(state: OrchestratorState, isRunning: boolean): DockTaskBadge {
  if (state.timelineSnapshot !== null && state.timelineSnapshot.counts.total > 0) {
    const tl = state.timelineSnapshot
    return {
      kind: 'timeline',
      state: tl.counts.done === tl.counts.total ? 'done' : tl.counts.active > 0 && isRunning ? 'live' : 'plan',
      progress: tl.progress,
      done: tl.counts.done,
      total: tl.counts.total,
      paused: tl.counts.paused,
      blocked: tl.counts.blocked,
    }
  }
  if (state.sessionTodos.length > 0) {
    const done = state.sessionTodos.filter((item) => item.status === 'completed').length
    const total = state.sessionTodos.length
    return {
      kind: 'tasks',
      state: done === total ? 'done' : isRunning ? 'live' : 'plan',
      done,
      total,
    }
  }
  const hasPlan = state.plan !== null && state.plan !== ''
  if (hasPlan) {
    if (state.reason === 'review' || state.reason === 'progress' || state.reason === 'tool-failures') {
      return { kind: 'plan', state: isRunning ? 'live' : 'plan', phase: 'reviewing' }
    }
    if (state.reason === 'done') return { kind: 'plan', state: 'done', phase: 'done' }
    return { kind: 'plan', state: isRunning ? 'live' : 'plan', phase: 'ready' }
  }
  if (isRunning) return { kind: 'plan', state: 'live', phase: 'planning' }
  if (state.reason === 'done') return { kind: 'plan', state: 'done', phase: 'done' }
  return { kind: 'plan', state: 'plan', phase: 'pending' }
}

/** Sort tool call entries busiest-first, then alphabetically by name. */
export function sortedToolPairs(activity: RoleActivity): Array<[string, number]> {
  return Object.entries(activity.byTool).sort((left, right) => {
    if (right[1] !== left[1]) return right[1] - left[1]
    return left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
  })
}

function isAppendOp(event: OrchestratorSessionEvent): boolean {
  const op = event.surfaceOp
  if (op === undefined || op === null) return true
  return op === 'append'
}

function resultText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (isRecord(block) && block.type === 'text') {
      text += `${typeof block.text === 'string' ? block.text : ''}\n`
    }
  }
  return text
}

function isExecutorFailure(event: OrchestratorSessionEvent, bashCallIds: readonly string[]): boolean {
  if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return false
  const message = isRecord(event.data.message) ? event.data.message : {}
  const error = isRecord(event.data.error) ? event.data.error : undefined
  if (message.isError === true) {
    const errName = typeof error?.name === 'string' ? error.name : ''
    const errCode = typeof error?.code === 'string' ? error.code : ''
    if (NON_FAILURE_ERRORS.has(errName) || NON_FAILURE_ERRORS.has(errCode)) {
      return false
    }
    return true
  }
  const msgSource = isRecord(message.source) ? message.source : undefined
  const sourceCallId = msgSource?.callId ?? message.toolCallId
  if (typeof sourceCallId !== 'string' || !bashCallIds.includes(sourceCallId)) return false
  const matches = [...resultText(message.content).matchAll(EXIT_TEXT)]
  const last = matches.at(-1)
  return last !== undefined && Number(last[1]) !== 0
}

function reasoningBlocksOf(event: OrchestratorSessionEvent): number {
  const msg = isRecord(event.data.message) ? event.data.message : undefined
  const content: unknown = msg?.content
  if (!Array.isArray(content)) return 0
  let count = 0
  for (const block of content) {
    if (isRecord(block) && block.type === 'reasoning') count += 1
  }
  return count
}

function assistantTextOf(event: OrchestratorSessionEvent): string {
  const msg = isRecord(event.data.message) ? event.data.message : undefined
  const content: unknown = msg?.content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
      parts.push(block.text.trim())
    }
  }
  return parts.join('\n\n')
}

function parseTodoItems(raw: unknown): PhaseTodoItem[] | null {
  if (!Array.isArray(raw)) return null
  const out: PhaseTodoItem[] = []
  for (const item of raw) {
    if (!isRecord(item)) return null
    const content = item.content
    const status = item.status
    if (typeof content !== 'string') return null
    if (status !== 'pending' && status !== 'in_progress' && status !== 'completed') return null
    out.push({ no: out.length + 1, text: content, status })
  }
  return out
}

function parseAskQuestions(argsRaw: string): PhaseAskItem[] | null {
  const obj = parseJsonObject(argsRaw)
  if (obj === undefined || !Array.isArray(obj.questions) || obj.questions.length === 0) return null
  const items: PhaseAskItem[] = []
  for (const q of obj.questions) {
    if (!isRecord(q)) continue
    if (typeof q.id !== 'string' || typeof q.question !== 'string') continue
    items.push({ id: q.id, question: q.question, answer: null, status: 'pending' })
  }
  return items.length > 0 ? items : null
}

function answerMapOf(raw: unknown): Map<string, string> | null {
  if (!Array.isArray(raw)) return null
  const map = new Map<string, string>()
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.id !== 'string') continue
    const customText = typeof entry.custom === 'string' && entry.custom.trim() !== '' ? entry.custom.trim() : ''
    const selectedList = Array.isArray(entry.selected)
      ? entry.selected.filter((s): s is string => typeof s === 'string' && s.trim() !== '')
      : []
    map.set(entry.id, customText !== '' ? customText : selectedList.join(', '))
  }
  return map
}

function applyAnswersToBatch(batch: PhaseAskBatch, answers: Map<string, string>): PhaseAskBatch {
  return {
    ...batch,
    items: batch.items.map((item) => {
      const val = answers.get(item.id)
      if (val === undefined) return item
      return {
        ...item,
        answer: val === '' ? null : val,
        status: val === '' ? 'cancelled' : 'answered',
      }
    }),
  }
}

function activateFirstPendingTodo(todos: readonly PhaseTodoItem[]): PhaseTodoItem[] {
  if (todos.length === 0 || !todos.every((t) => t.status === 'pending')) return [...todos]
  return todos.map((item, idx) => (idx === 0 ? { ...item, status: 'in_progress' } : item))
}

function addToolCall(activity: RoleActivity, name: string): RoleActivity {
  const key = name === '' ? 'unknown' : name
  return {
    ...activity,
    toolCalls: activity.toolCalls + 1,
    byTool: { ...activity.byTool, [key]: (activity.byTool[key] ?? 0) + 1 },
  }
}

function bumpFailure(activity: RoleActivity): RoleActivity {
  return { ...activity, toolFailures: activity.toolFailures + 1 }
}

function bumpReasoning(activity: RoleActivity, blocks: number): RoleActivity {
  return { ...activity, reasoningBlocks: activity.reasoningBlocks + blocks }
}

function isTerminalRunReason(reason: OrchestratorReason): boolean {
  return reason === 'done' || reason === 'error' || reason === 'aborted'
}

function hasPhaseCardWork(card: PhaseCardEntry): boolean {
  return (
    card.phaseSteps > 0
    || card.activity.toolCalls > 0
    || card.activity.toolFailures > 0
    || card.activity.reasoningBlocks > 0
    || card.replies.length > 0
    || card.asks.length > 0
    || card.latestTool !== null
  )
}

function createPhaseCard(
  seq: number,
  now: number,
  role: OrchestratorRole,
  model: RoleSelection | null,
  state: Pick<OrchestratorState, 'sessionTodos' | 'timelineSnapshot' | 'reviewRound' | 'plan' | 'notes'>,
  openReason?: OrchestratorReason,
): PhaseCardEntry {
  return {
    kind: 'phase',
    key: `orch:phase:${seq}:${role}`,
    role,
    ...(openReason !== undefined ? { openReason } : {}),
    openSeq: seq,
    startedAt: now,
    closedSeq: null,
    closedAt: null,
    closeReason: null,
    model,
    phaseSteps: 0,
    activity: emptyActivity(),
    latestTool: null,
    asks: [],
    todos: role === 'executor' ? state.sessionTodos.map((t) => ({ ...t })) : [],
    ...(state.timelineSnapshot !== null ? { timeline: cloneTimelineSnapshot(state.timelineSnapshot) } : {}),
    replies: [],
    streamPreview: '',
    reviewRound: state.reviewRound,
    plan: state.plan,
    notes: state.notes,
  }
}

function createInitialState(): OrchestratorState {
  return {
    seen: false,
    role: null,
    reason: 'off',
    plan: null,
    planTruncated: false,
    notes: null,
    reviewRound: 0,
    prev: null,
    selection: null,
    running: false,
    switches: 0,
    lastTurnEndedSeq: null,
    currentTurnSteps: 0,
    sessionActivity: { planner: emptyActivity(), executor: emptyActivity() },
    phaseActivity: emptyActivity(),
    phaseStartedAt: null,
    phaseSteps: 0,
    runStartedAt: null,
    runEndedAt: null,
    sessionTodos: [],
    timelinePlanTreeId: null,
    timelineActiveTreeId: null,
    timelineSnapshot: null,
    latestModelSelection: null,
    openCard: null,
    cards: [],
    timeline: [],
    lastError: null,
  }
}

/**
 * Pure incremental orchestrator state fold.
 *
 * Accepts durable journal records or live session events and updates role,
 * activity counters, todos, phase cards, final summary cards, and timeline.
 */
export class OrchestratorStateFold {
  private state: OrchestratorState = createInitialState()
  private timelineTrees: Map<string, TimelineTreeSummary> = new Map()
  private preparedImport: { callId: string; tree: TimelineTreeSummary } | null = null
  private bashCallIds: string[] = []
  private lastClosedSeq: number | null = null
  private lastSeq = -Infinity

  reset(): void {
    this.state = createInitialState()
    this.timelineTrees.clear()
    this.preparedImport = null
    this.bashCallIds = []
    this.lastClosedSeq = null
    this.lastSeq = -Infinity
  }

  getState(): OrchestratorState {
    return this.state
  }

  isActive(): boolean {
    return this.state.role !== null
  }

  hasInspectorData(): boolean {
    return (
      this.state.seen
      || this.state.plan !== null
      || this.state.notes !== null
      || this.state.cards.length > 0
      || this.state.timeline.length > 0
    )
  }

  isMutedStreamActive(): boolean {
    return this.state.role !== null
  }

  /** Replay a batch of journal rows, returning whether state changed. */
  replayRows(rows: readonly OrchestratorSessionEvent[], reset = true): boolean {
    type PriorCardTime =
      | { kind: 'phase'; startedAt: number; closedAt: number | null }
      | { kind: 'final'; completedAt: number; elapsedMs: number }
    const priorTimes: Map<string, PriorCardTime> | undefined = reset
      ? new Map<string, PriorCardTime>(
          this.state.cards.map((card): [string, PriorCardTime] =>
            card.kind === 'phase'
              ? [card.key, { kind: 'phase', startedAt: card.startedAt, closedAt: card.closedAt }]
              : [card.key, { kind: 'final', completedAt: card.completedAt, elapsedMs: card.elapsedMs }],
          ),
        )
      : undefined
    if (reset) this.reset()
    let anyChanged = reset
    for (const row of rows) {
      if (!reset && typeof row.seq === 'number' && row.seq > 0 && row.seq <= this.lastSeq) {
        continue
      }
      if (this.applyEvent(row).changed) anyChanged = true
    }
    if (priorTimes !== undefined && priorTimes.size > 0) {
      const hasRowTimestamps = rows.some((row) => typeof row.time === 'number' && row.time > 0)
      for (const card of this.state.cards) {
        const prev = priorTimes.get(card.key)
        if (prev === undefined) continue
        if (card.kind === 'phase' && prev.kind === 'phase') {
          if ((!hasRowTimestamps || card.startedAt === 0) && prev.startedAt > 0) card.startedAt = prev.startedAt
          if ((!hasRowTimestamps || card.closedAt === null || card.closedAt === 0) && card.closedSeq !== null && prev.closedAt !== null && prev.closedAt > 0) {
            card.closedAt = prev.closedAt
          }
        } else if (card.kind === 'final' && prev.kind === 'final') {
          if ((!hasRowTimestamps || card.completedAt === 0) && prev.completedAt > 0) card.completedAt = prev.completedAt
          if ((!hasRowTimestamps || card.elapsedMs === 0) && prev.elapsedMs > 0) card.elapsedMs = prev.elapsedMs
        }
      }
    }
    return anyChanged
  }

  /** Update streaming preview on the open phase card while live text arrives. */
  applyStreamDelta(delta: { type: 'text-delta' | 'thinking-delta'; text?: string }): PhaseCardEntry | null {
    const card = this.state.openCard
    if (card === null) return null
    if (delta.type === 'text-delta' && typeof delta.text === 'string' && delta.text !== '') {
      const nextPreview = stripMarkdownLine(`${card.streamPreview}${delta.text}`)
      card.streamPreview = nextPreview.slice(-200)
      return card
    }
    return null
  }

  /** Fold one normalized session event incrementally. */
  applyEvent(event: OrchestratorSessionEvent): FoldEventResult {
    const updatedCards: OrchestratorCardEntry[] = []
    if (typeof event.seq === 'number' && event.seq > this.lastSeq) {
      this.lastSeq = event.seq
    }

    if (event.type === ORCHESTRATOR_ROLE_RECORD) {
      const record = parseRoleRecord(event)
      if (record === undefined) return { changed: false, updatedCards }
      return this.applyRoleRecord(event, record)
    }

    if (event.type === ORCHESTRATOR_PHASE_RECORD) {
      const seal = parsePhaseRecord(event)
      if (seal === undefined) return { changed: false, updatedCards }
      return this.applyPhaseSeal(event, seal)
    }

    if (event.type.startsWith('plugin:timeline/')) {
      return this.applyTimelineRecord(event)
    }

    if (event.type === ORCHESTRATOR_ASK_RECORD) {
      const record = parseAskRecord(event)
      if (record === undefined || !isAppendOp(event)) return { changed: false, updatedCards }
      let card = this.state.openCard
      let openedCard: PhaseCardEntry | undefined
      // A first ask (e.g. decision-style panel) may arrive before any
      // tool/call: open the lazy phase card so the waiting row is visible.
      // Only open when the pending record actually carries questions — a
      // questions-less pending would open a card we then cannot populate,
      // leaving fold state and the seam row view split (oldfox #1).
      if (card === null && record.status === 'pending' && record.questions !== undefined
        && this.state.role !== null && this.canOpenLazyPhaseCard()) {
        openedCard = this.openLazyActivateCard(event)
        card = openedCard ?? null
      }
      if (record.status === 'pending' && record.questions !== undefined) {
        if (card === null) return { changed: false, updatedCards }
        if (card.asks.some((b) => b.callId === record.callId)) return { changed: false, updatedCards }
        card.asks.push({ callId: record.callId, items: record.questions })
      } else {
        // Settle may target a batch on the current card OR on a card that has
        // since been sealed (a late answered/cancelled/error for an ask whose
        // phase card already closed). Walk back to the most recent card that
        // holds this callId so the waiting row does not linger (oldfox #2).
        let idx = card === null ? -1 : card.asks.findIndex((b) => b.callId === record.callId)
        let target: PhaseCardEntry | undefined = idx === -1 ? undefined : card ?? undefined
        if (target === undefined) {
          for (let i = this.state.cards.length - 1; i >= 0; i -= 1) {
            const candidate = this.state.cards[i]!
            if (candidate.kind !== 'phase' || candidate === card) continue
            if (candidate.asks.some((b) => b.callId === record.callId)) {
              target = candidate
              idx = candidate.asks.findIndex((b) => b.callId === record.callId)
              break
            }
          }
        }
        if (target === undefined || idx === -1) return { changed: false, updatedCards }
        const batch = target.asks[idx]!
        if (record.status === 'answered' && record.answers !== undefined) {
          target.asks[idx] = applyAnswersToBatch(batch, new Map(Object.entries(record.answers)))
        } else {
          // cancelled / error, or answered without a usable answer map: settle
          // every still-pending item so the card does not wait forever.
          const status = record.status === 'answered' ? 'cancelled' : record.status
          target.asks[idx] = {
            ...batch,
            items: batch.items.map((item) => item.status === 'pending' ? { ...item, status } : item),
          }
        }
        card = target
      }
      updatedCards.push(card)
      return {
        changed: true,
        ...(openedCard !== undefined ? { openedCard } : {}),
        updatedCards,
      }
    }

    switch (event.type) {
      case 'model/selection': {
        const selection = parseSelection(event.data)
        if (selection !== undefined) {
          this.state.latestModelSelection = selection
          return { changed: true, updatedCards }
        }
        return { changed: false, updatedCards }
      }

      case 'turn/start': {
        this.state.running = true
        this.state.currentTurnSteps = 0
        this.state.lastError = null
        return { changed: true, updatedCards }
      }

      case 'turn/end': {
        this.state.running = false
        this.state.lastTurnEndedSeq = event.seq
        const endReason = isRecord(event.data.reason) && typeof event.data.reason.kind === 'string'
          ? event.data.reason.kind
          : undefined
        if (endReason === 'aborted' && this.state.openCard !== null) {
          const card = this.state.openCard
          const now = typeof event.time === 'number' && event.time > 0 ? event.time : Date.now()
          card.closedSeq = event.seq
          card.closedAt = now
          card.closeReason = 'aborted'
          card.streamPreview = ''
          this.lastClosedSeq = card.openSeq
          this.state.openCard = null
          updatedCards.push(card)
        }
        return { changed: true, updatedCards }
      }

      case 'turn/error': {
        this.state.running = false
        const msg = isRecord(event.data.error) && typeof event.data.error.message === 'string'
          ? event.data.error.message
          : typeof event.data.message === 'string'
            ? event.data.message
            : 'Turn failed'
        this.state.lastError = msg
        return { changed: true, updatedCards }
      }

      case 'step/start': {
        this.state.currentTurnSteps += 1
        let openedCard: PhaseCardEntry | undefined
        if (this.state.role !== null) {
          if (this.canOpenLazyPhaseCard()) {
            openedCard = this.openLazyActivateCard(event)
          }
          this.state.phaseSteps += 1
          if (this.state.openCard !== null) {
            this.state.openCard.phaseSteps = this.state.phaseSteps
            if (this.state.timelinePlanTreeId === null && this.state.role === 'planner' && this.state.openCard.todos.length > 0) {
              this.state.openCard.todos = activateFirstPendingTodo(this.state.openCard.todos)
            }
            if (openedCard === undefined) updatedCards.push(this.state.openCard)
          }
        }
        return {
          changed: true,
          ...(openedCard !== undefined ? { openedCard } : {}),
          updatedCards,
        }
      }

      case 'todo/write': {
        if (!isAppendOp(event)) return { changed: false, updatedCards }
        const todos = parseTodoItems(event.data.todos)
        if (todos === null) return { changed: false, updatedCards }
        if (this.state.role === 'executor') {
          this.state.sessionTodos = todos
        }
        if (this.state.openCard !== null) {
          this.state.openCard.todos = todos.map((t) => ({ ...t }))
          updatedCards.push(this.state.openCard)
        }
        return { changed: true, updatedCards }
      }

      case 'tool/call': {
        const name = typeof event.data.name === 'string' ? event.data.name : ''
        const callId = typeof event.data.callId === 'string' ? event.data.callId : ''
        const argsRaw = typeof event.data.arguments === 'string' ? event.data.arguments : ''

        if (isAppendOp(event) && name === 'bash' && callId !== '') {
          this.bashCallIds.push(callId)
        }
        if (isAppendOp(event) && name === 'todo_write') {
          const obj = parseJsonObject(argsRaw)
          const todos = obj !== undefined ? parseTodoItems(obj.todos) : null
          if (todos !== null) {
            if (this.state.role === 'executor') {
              this.state.sessionTodos = todos
            }
            if (this.state.openCard !== null) {
              this.state.openCard.todos = todos.map((t) => ({ ...t }))
            }
          }
        }
        const role = this.state.role
        let openedCard: PhaseCardEntry | undefined
        if (role !== null && isAppendOp(event)) {
          if (this.canOpenLazyPhaseCard()) {
            openedCard = this.openLazyActivateCard(event)
          }
          this.state.phaseActivity = addToolCall(this.state.phaseActivity, name)
          this.state.sessionActivity[role] = addToolCall(this.state.sessionActivity[role], name)
        }
        if (this.state.openCard !== null && isAppendOp(event)) {
          const card = this.state.openCard
          card.activity = cloneActivity(this.state.phaseActivity)
          if (name === 'ask_user_question') {
            const items = parseAskQuestions(argsRaw)
            if (items !== null && !card.asks.some((b) => b.callId === callId && callId !== '')) {
              card.asks.push({ callId, items })
            }
          } else {
            card.latestTool = {
              callId,
              name,
              content: summarizeToolCall(name, argsRaw),
              status: 'running',
            }
          }
          if (openedCard === undefined) updatedCards.push(card)
        }
        return {
          changed: role !== null || this.state.openCard !== null,
          ...(openedCard !== undefined ? { openedCard } : {}),
          updatedCards,
        }
      }

      case 'tool/result': {
        const msg = isRecord(event.data.message) ? event.data.message : {}
        const msgSource = isRecord(msg.source) ? msg.source : undefined
        const callId = typeof msgSource?.callId === 'string'
          ? msgSource.callId
          : typeof msg.toolCallId === 'string'
            ? msg.toolCallId
            : ''
        const failed = isExecutorFailure(event, this.bashCallIds)
        const role = this.state.role
        if (failed && role !== null) {
          this.state.phaseActivity = bumpFailure(this.state.phaseActivity)
          this.state.sessionActivity[role] = bumpFailure(this.state.sessionActivity[role])
        }
        if (this.state.openCard !== null && isAppendOp(event)) {
          const card = this.state.openCard
          card.activity = cloneActivity(this.state.phaseActivity)
          if (card.latestTool !== null && (callId === '' || card.latestTool.callId === callId)) {
            card.latestTool = {
              ...card.latestTool,
              status: failed ? 'error' : 'done',
            }
          }
          const askBatch = card.asks.find((b) => callId !== '' && b.callId === callId)
          if (askBatch !== undefined) {
            const answers = answerMapOf(msg.answers ?? msg.content)
            if (answers !== null) {
              const idx = card.asks.indexOf(askBatch)
              card.asks[idx] = applyAnswersToBatch(askBatch, answers)
            }
          }
          updatedCards.push(card)
        }
        return { changed: failed || this.state.openCard !== null, updatedCards }
      }

      case 'user/message': {
        if (!isAppendOp(event)) return { changed: false, updatedCards }
        const src = isRecord(event.data.source) ? event.data.source : undefined
        const kind = typeof src?.kind === 'string' ? src.kind : ''
        if (kind !== 'user-question-reply') return { changed: false, updatedCards }
        const replyCallId = typeof src?.callId === 'string' ? src.callId : ''
        const rawText = typeof event.data.content === 'string'
          ? event.data.content
          : Array.isArray(event.data.content)
            ? resultText(event.data.content)
            : ''
        const answers = answerMapOf(parseJsonObject(rawText)?.answers)
        const card = this.state.openCard
        if (card === null) return { changed: false, updatedCards }
        if (answers !== null) {
          card.asks = card.asks.map((batch) =>
            replyCallId === '' || batch.callId === replyCallId
              ? applyAnswersToBatch(batch, answers)
              : batch,
          )
        } else {
          for (const batch of card.asks) {
            if (replyCallId !== '' && batch.callId !== replyCallId) continue
            for (const item of batch.items) {
              if (item.status === 'pending') {
                item.status = 'answered'
                item.answer = capSingleLine(rawText, 120)
              }
            }
          }
        }
        updatedCards.push(card)
        return { changed: true, updatedCards }
      }

      case 'assistant/message': {
        if (!isAppendOp(event)) return { changed: false, updatedCards }
        const blocks = reasoningBlocksOf(event)
        const role = this.state.role
        let openedCard: PhaseCardEntry | undefined
        if (blocks > 0 && role !== null) {
          this.state.phaseActivity = bumpReasoning(this.state.phaseActivity, blocks)
          this.state.sessionActivity[role] = bumpReasoning(this.state.sessionActivity[role], blocks)
        }
        const replyText = assistantTextOf(event)
        if (this.canOpenLazyPhaseCard() && (blocks > 0 || replyText !== '')) {
          openedCard = this.openLazyActivateCard(event)
        }
        if (this.state.openCard !== null) {
          const card = this.state.openCard
          card.activity = cloneActivity(this.state.phaseActivity)
          if (blocks > 0 || replyText !== '') {
            if (replyText !== '') {
              card.replies.push({ seq: event.seq, text: replyText })
              card.streamPreview = ''
            }
            if (openedCard === undefined) updatedCards.push(card)
            return {
              changed: true,
              ...(openedCard !== undefined ? { openedCard } : {}),
              updatedCards,
            }
          }
        }
        return {
          changed: blocks > 0 && role !== null,
          ...(openedCard !== undefined ? { openedCard } : {}),
          updatedCards,
        }
      }

      default:
        return { changed: false, updatedCards }
    }
  }

  private canOpenLazyPhaseCard(): boolean {
    return (
      this.state.role !== null
      && this.state.openCard === null
      && (this.state.reason === 'activate' || isTerminalRunReason(this.state.reason))
    )
  }

  private openLazyActivateCard(event: OrchestratorSessionEvent): PhaseCardEntry | undefined {
    if (this.state.role === null) return undefined
    const now = typeof event.time === 'number' && event.time > 0 ? event.time : Date.now()
    const card = createPhaseCard(
      event.seq,
      now,
      this.state.role,
      this.state.selection ?? this.state.latestModelSelection,
      this.state,
      this.state.reason,
    )
    this.state.openCard = card
    this.state.cards.push(card)
    return card
  }

  private applyRoleRecord(event: OrchestratorSessionEvent, record: RoleRecordPayload): FoldEventResult {
    const updatedCards: OrchestratorCardEntry[] = []
    const droppedCardKeys: string[] = []
    let openedCard: PhaseCardEntry | undefined
    let openedFinalCard: FinalCardEntry | undefined

    const now = typeof event.time === 'number' && event.time > 0 ? event.time : Date.now()
    const prevRole = this.state.role
    const prevReason = this.state.reason
    const prevSelection = this.state.selection
    const prevPlan = this.state.plan

    this.state.seen = true
    this.state.prev = record.prev
    this.state.reason = record.reason
    this.state.reviewRound = record.reviewRound
    this.state.plan = record.plan
    this.state.planTruncated = record.planTruncated === true
    this.state.notes = record.notes
    if (record.plan === null) {
      this.state.sessionTodos = []
    } else if (this.state.sessionTodos.length === 0 || record.plan !== prevPlan) {
      this.state.sessionTodos = planTodosOf(record.plan)
    }
    if (record.reason === 'user' || record.reason === 'activate' || record.reason === 'off') {
      this.state.timelinePlanTreeId = null
      this.state.timelineSnapshot = null
    }

    if (this.state.openCard !== null) {
      const closing = this.state.openCard
      closing.closedSeq = event.seq
      closing.closedAt = now
      closing.closeReason = record.reason
      closing.streamPreview = ''
      closing.reviewRound = record.reviewRound
      closing.plan = this.state.plan
      closing.notes = this.state.notes
      if (record.phase !== undefined) {
        closing.activity = cloneActivity(record.phase)
      } else {
        closing.activity = cloneActivity(this.state.phaseActivity)
      }
      if (record.phaseSteps !== undefined) {
        closing.phaseSteps = record.phaseSteps
      }
      if (record.closedCard !== undefined && record.closedCard.openSeq === closing.openSeq) {
        this.mergeCardSnapshot(closing, record.closedCard)
      }
      this.lastClosedSeq = closing.openSeq
      this.state.openCard = null
      const dropIdlePlaceholder =
        !hasPhaseCardWork(closing)
        && (record.reason === 'user' || record.reason === 'activate' || record.reason === 'off' || record.reason === 'model-changed')
      if (dropIdlePlaceholder) {
        const idx = this.state.cards.indexOf(closing)
        if (idx !== -1) this.state.cards.splice(idx, 1)
        droppedCardKeys.push(closing.key)
      } else {
        updatedCards.push(closing)
      }
    }

    if (prevRole !== null && record.phase !== undefined) {
      const deltaTools = Math.max(0, record.phase.toolCalls - this.state.phaseActivity.toolCalls)
      const deltaFail = Math.max(0, record.phase.toolFailures - this.state.phaseActivity.toolFailures)
      const deltaReason = Math.max(0, record.phase.reasoningBlocks - this.state.phaseActivity.reasoningBlocks)
      if (deltaTools > 0 || deltaFail > 0 || deltaReason > 0) {
        this.state.sessionActivity[prevRole].toolCalls += deltaTools
        this.state.sessionActivity[prevRole].toolFailures += deltaFail
        this.state.sessionActivity[prevRole].reasoningBlocks += deltaReason
      }
    }

    this.state.role = record.role
    if (isTerminalRunReason(record.reason)) {
      // `dsh-orchestrator >=0.7.0` emits `role: "planner", reason: "done"` to keep
      // the loop armed for the next turn while sealing the active run into a Final card.
      this.state.running = false
      this.state.selection = record.role !== null
        ? (record.selection ?? this.state.latestModelSelection ?? prevSelection)
        : record.selection
      this.state.runEndedAt = now
      this.state.phaseActivity = emptyActivity()
      this.state.phaseStartedAt = null
      this.state.phaseSteps = 0

      const directAnswer = typeof record.direct === 'boolean'
        ? record.direct
        : prevRole === 'planner' && this.state.plan === null && this.state.sessionActivity.executor.toolCalls === 0
      const summary = typeof record.summary === 'string' && record.summary !== ''
        ? record.summary
        : this.latestReplyText()
      const elapsedMs = this.state.runStartedAt !== null ? Math.max(0, now - this.state.runStartedAt) : 0
      const finalCard: FinalCardEntry = {
        kind: 'final',
        key: `orch:final:${event.seq}`,
        seq: event.seq,
        completedAt: now,
        reason: record.reason,
        directAnswer,
        summary,
        plan: this.state.plan,
        notes: this.state.notes,
        reviewRound: record.reviewRound,
        elapsedMs,
        model: record.selection ?? prevSelection ?? this.state.latestModelSelection,
        planner: cloneActivity(this.state.sessionActivity.planner),
        executor: cloneActivity(this.state.sessionActivity.executor),
      }
      this.state.cards.push(finalCard)
      openedFinalCard = finalCard
    } else if (record.role !== null) {
      const freshUserTurn =
        record.reason === 'activate'
        || record.reason === 'user'
        || record.reason === 'new-turn'
        || prevRole === null
        || isTerminalRunReason(prevReason)
      this.state.selection = record.selection ?? this.state.latestModelSelection
      if (freshUserTurn) {
        this.state.runStartedAt = now
        this.state.runEndedAt = null
      }
      if (record.reason === 'activate') {
        this.state.switches = 0
      } else if (record.role !== prevRole) {
        this.state.switches += 1
      }
      if (record.role !== prevRole || freshUserTurn) {
        this.state.phaseStartedAt = now
        this.state.phaseActivity = emptyActivity()
        this.state.phaseSteps = 0
        if (record.role === 'executor' && this.state.sessionTodos.length > 0) {
          this.state.sessionTodos = activateFirstPendingTodo(this.state.sessionTodos)
        }
      }

      if (record.reason !== 'activate') {
        const card = createPhaseCard(
          event.seq,
          now,
          record.role,
          record.selection ?? this.state.latestModelSelection ?? prevSelection,
          this.state,
          record.reason,
        )
        this.state.openCard = card
        this.state.cards.push(card)
        openedCard = card
      }
    } else {
      this.state.running = false
      this.state.selection = record.selection
      this.state.runEndedAt = now
      this.state.phaseActivity = emptyActivity()
      this.state.phaseStartedAt = null
      this.state.phaseSteps = 0
    }

    this.state.timeline.push({
      seq: event.seq,
      time: now,
      role: record.role,
      prev: record.prev,
      reason: record.reason,
      reviewRound: record.reviewRound,
      ...(record.phase !== undefined ? { phase: cloneActivity(record.phase) } : {}),
      selection: record.selection,
    })

    return {
      changed: true,
      ...(openedCard !== undefined ? { openedCard } : {}),
      ...(openedFinalCard !== undefined ? { openedFinalCard } : {}),
      ...(droppedCardKeys.length > 0 ? { droppedCardKeys } : {}),
      updatedCards,
    }
  }

  private applyPhaseSeal(event: OrchestratorSessionEvent, seal: PhaseSealPayload): FoldEventResult {
    const updatedCards: OrchestratorCardEntry[] = []
    let target = this.findPhaseCardByOpenSeq(seal.openSeq)
    if (target === undefined && this.lastClosedSeq === seal.openSeq) {
      target = this.findPhaseCardByOpenSeq(this.lastClosedSeq)
    }
    if (target === undefined) return { changed: false, updatedCards }

    this.mergeCardSnapshot(target, seal.card)
    if (target.closedSeq === null) {
      target.closedSeq = event.seq
      target.closedAt = typeof event.time === 'number' && event.time > 0 ? event.time : Date.now()
    }
    updatedCards.push(target)

    if (target.replies.length > 0) {
      const latestFinal = this.latestFinalCard()
      if (latestFinal !== undefined && latestFinal.summary === '' && latestFinal.seq >= target.openSeq) {
        latestFinal.summary = target.replies[target.replies.length - 1]!.text
        updatedCards.push(latestFinal)
      }
    }

    return { changed: true, updatedCards }
  }

  private mergeCardSnapshot(target: PhaseCardEntry, snapshot: PhaseCardSnapshot): void {
    if (snapshot.latestTool !== null) target.latestTool = { ...snapshot.latestTool }
    if (snapshot.asks.length > 0) {
      target.asks = snapshot.asks.map((batch) => ({
        callId: batch.callId,
        items: batch.items.map((item) => ({ ...item })),
      }))
    }
    if (snapshot.todos.length > 0) {
      target.todos = snapshot.todos.map((item) => ({ ...item }))
      if (target.role === 'executor') {
        this.state.sessionTodos = snapshot.todos.map((item) => ({ ...item }))
      }
    }
    if (snapshot.timeline !== undefined) {
      target.timeline = cloneTimelineSnapshot(snapshot.timeline)
    }
    if (snapshot.replies.length > 0) {
      target.replies = snapshot.replies.map((reply) => ({ ...reply }))
    }
  }

  private applyTimelineRecord(event: OrchestratorSessionEvent): FoldEventResult {
    const updatedCards: OrchestratorCardEntry[] = []
    const data = event.data
    let touchedTreeId: string | null = null
    let changed = false

    if (event.type === 'plugin:timeline/tree') {
      const tree = parseTimelineTreeSummary(data.tree)
      if (!tree) return { changed: false, updatedCards }
      this.timelineTrees.set(tree.id, tree)
      this.state.timelineActiveTreeId = tree.id
      touchedTreeId = tree.id
      changed = true
    } else if (event.type === 'plugin:timeline/select') {
      const id = typeof data.treeId === 'string' ? data.treeId.trim() : ''
      if (id === '' || !this.timelineTrees.has(id)) return { changed: false, updatedCards }
      this.state.timelineActiveTreeId = id
      touchedTreeId = id
      changed = true
    } else if (event.type === 'plugin:timeline/import') {
      const tree = parseTimelineTreeSummary(data.tree)
      const callId = typeof data.callId === 'string' ? data.callId : ''
      if (!tree) return { changed: false, updatedCards }
      if (data.prepared === true && callId !== '') {
        this.preparedImport = { callId, tree }
        return { changed: false, updatedCards }
      }
      if (!this.timelineTrees.has(tree.id)) this.timelineTrees.set(tree.id, tree)
      this.state.timelineActiveTreeId = tree.id
      touchedTreeId = tree.id
      changed = true
    } else if (event.type === 'plugin:timeline/import-ready') {
      const callId = typeof data.callId === 'string' ? data.callId : ''
      if (!this.preparedImport || this.preparedImport.callId !== callId) return { changed: false, updatedCards }
      const tree = this.preparedImport.tree
      this.preparedImport = null
      if (!this.timelineTrees.has(tree.id)) this.timelineTrees.set(tree.id, tree)
      this.state.timelineActiveTreeId = tree.id
      touchedTreeId = tree.id
      changed = true
    } else if (event.type === 'plugin:timeline/remove') {
      const id = typeof data.treeId === 'string' ? data.treeId.trim() : ''
      if (!this.timelineTrees.delete(id)) return { changed: false, updatedCards }
      if (this.state.timelineActiveTreeId === id) {
        const keys = [...this.timelineTrees.keys()]
        this.state.timelineActiveTreeId = keys.at(-1) ?? null
      }
      if (this.state.timelinePlanTreeId === id) {
        this.state.timelinePlanTreeId = null
      }
      changed = true
    } else if (event.type === 'plugin:timeline/priority') {
      const treeId = typeof data.treeId === 'string' ? data.treeId.trim() : ''
      const taskId = typeof data.taskId === 'string' ? data.taskId.trim() : ''
      const tree = this.timelineTrees.get(treeId)
      if (!tree || taskId === '') return { changed: false, updatedCards }
      const prio = typeof data.priority === 'string' && TIMELINE_PRIORITIES.has(data.priority)
        ? data.priority as TimelinePriority
        : null
      let found = false
      const tasks = tree.tasks.map((t) => {
        if (t.id !== taskId) return t
        found = true
        return { ...t, priority: prio }
      })
      if (!found) return { changed: false, updatedCards }
      this.timelineTrees.set(treeId, { ...tree, tasks })
      changed = true
    } else {
      return { changed: false, updatedCards }
    }

    if (this.state.role !== null && touchedTreeId !== null) {
      this.state.timelinePlanTreeId = touchedTreeId
    }
    const active = this.state.timelinePlanTreeId !== null ? this.timelineTrees.get(this.state.timelinePlanTreeId) : undefined
    this.state.timelineSnapshot = active !== undefined ? measureTimelineTree(active) : null
    if (this.state.openCard !== null) {
      if (this.state.timelineSnapshot !== null) {
        this.state.openCard.timeline = cloneTimelineSnapshot(this.state.timelineSnapshot)
      } else {
        delete this.state.openCard.timeline
      }
      updatedCards.push(this.state.openCard)
    }
    return { changed, updatedCards }
  }

  private findPhaseCardByOpenSeq(openSeq: number): PhaseCardEntry | undefined {
    for (let i = this.state.cards.length - 1; i >= 0; i--) {
      const card = this.state.cards[i]
      if (card?.kind === 'phase' && card.openSeq === openSeq) return card
    }
    return undefined
  }

  private latestFinalCard(): FinalCardEntry | undefined {
    for (let i = this.state.cards.length - 1; i >= 0; i--) {
      const card = this.state.cards[i]
      if (card?.kind === 'final') return card
    }
    return undefined
  }

  private latestReplyText(): string {
    for (let i = this.state.cards.length - 1; i >= 0; i--) {
      const card = this.state.cards[i]
      if (card?.kind === 'phase' && card.replies.length > 0) {
        return card.replies[card.replies.length - 1]!.text
      }
    }
    return ''
  }
}

export function clonePhaseCardEntry(card: PhaseCardEntry): PhaseCardEntry {
  return cloneCard(card)
}

export function cloneFinalCardEntry(card: FinalCardEntry): FinalCardEntry {
  return {
    ...card,
    model: card.model === null ? null : { ...card.model },
    planner: cloneActivity(card.planner),
    executor: cloneActivity(card.executor),
  }
}
