/**
 * Additive, field-level whitelisted projection of host `session/event`
 * records needed by `@aiwayds/dsh-orchestrator` client adapters.
 *
 * Security / ADR-0010 discipline:
 * - Zero `@deepseek-ai/*` runtime imports.
 * - `model/selection` projects ONLY `{provider, model, reasoningEffort?}`.
 * - `orchestrator.event` forwards ONLY bounded, whitelisted event shapes for
 *   sessions where orchestrator has been observed or selected.
 * - Ordinary `user/message` prompts are NOT re-emitted here; only
 *   `dsh-orchestrator` internal notices and `user-question-reply` answers.
 */

import { isRecord } from './record'

export const ORCHESTRATOR_PLUGIN_RECORD_TYPES: ReadonlySet<string> = new Set([
  'plugin:dsh-orchestrator/role',
  'plugin:dsh-orchestrator/phase',
])

/**
 * The ask lifecycle record from orchestrator >=1.2.0. Deliberately in TRACKED
 * but NOT in PLUGIN_RECORD_TYPES: an ask row is forwarded once a session is
 * already tracked by a role/model row, but must not activate tracking on its
 * own (a stale ask in an otherwise non-orchestrator session must not open the
 * event firehose). Its payload is field-projected by the switch below instead
 * of the whole-record passthrough used for role/phase.
 */
export const ORCHESTRATOR_ASK_RECORD = 'plugin:dsh-orchestrator/ask'

export const TIMELINE_PLUGIN_RECORD_TYPES: ReadonlySet<string> = new Set([
  'plugin:timeline/tree',
  'plugin:timeline/select',
  'plugin:timeline/import',
  'plugin:timeline/import-ready',
  'plugin:timeline/remove',
  'plugin:timeline/priority',
])

export const ORCHESTRATOR_TRACKED_EVENT_TYPES: ReadonlySet<string> = new Set([
  'plugin:dsh-orchestrator/role',
  'plugin:dsh-orchestrator/phase',
  ORCHESTRATOR_ASK_RECORD,
  ...TIMELINE_PLUGIN_RECORD_TYPES,
  'step/start',
  'todo/write',
  'turn/start',
  'turn/end',
  'tool/call',
  'tool/result',
  'user/message',
  'assistant/message',
])

export function isOrchestratorActivationRow(type: string, data: unknown): boolean {
  if (ORCHESTRATOR_PLUGIN_RECORD_TYPES.has(type)) return true
  if (type === 'model/selection' && isRecord(data)) {
    return data.provider === 'dsh-orchestrator'
  }
  return false
}

export interface ProjectedModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

export function projectModelSelectionFrame(data: unknown): ProjectedModelSelection | undefined {
  if (!isRecord(data)) return undefined
  const provider = typeof data.provider === 'string' ? data.provider : ''
  const model = typeof data.model === 'string' ? data.model : ''
  if (provider === '' || model === '') return undefined
  const effort = typeof data.reasoningEffort === 'string' && data.reasoningEffort !== ''
    ? data.reasoningEffort
    : undefined
  return {
    provider,
    model,
    ...(effort !== undefined ? { reasoningEffort: effort } : {}),
  }
}

function projectTextBlocks(content: unknown): Array<{ type: 'text'; text: string }> | string | undefined {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  const out: Array<{ type: 'text'; text: string }> = []
  for (const block of content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      out.push({ type: 'text', text: block.text })
    }
  }
  return out
}

function projectAssistantBlocks(content: unknown): Array<{ type: 'text'; text: string } | { type: 'reasoning' }> {
  if (!Array.isArray(content)) return []
  const out: Array<{ type: 'text'; text: string } | { type: 'reasoning' }> = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'reasoning') {
      out.push({ type: 'reasoning' })
    } else if (block.type === 'text' && typeof block.text === 'string') {
      out.push({ type: 'text', text: block.text })
    }
  }
  return out
}

export function projectOrchestratorEventData(
  type: string,
  data: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!ORCHESTRATOR_TRACKED_EVENT_TYPES.has(type)) return undefined

  if (ORCHESTRATOR_PLUGIN_RECORD_TYPES.has(type)) {
    return data
  }

  if (TIMELINE_PLUGIN_RECORD_TYPES.has(type)) {
    const out: Record<string, unknown> = {}
    if (typeof data.treeId === 'string') out.treeId = data.treeId
    if (typeof data.taskId === 'string') out.taskId = data.taskId
    if (typeof data.callId === 'string') out.callId = data.callId
    if (data.prepared === true) out.prepared = true
    if (data.priority === null || typeof data.priority === 'string') out.priority = data.priority
    if (isRecord(data.tree)) {
      const t = data.tree
      const tasks = Array.isArray(t.tasks)
        ? t.tasks.filter(isRecord).slice(0, 200).map((item) => ({
          id: typeof item.id === 'string' ? item.id : '',
          parent: item.parent === null || typeof item.parent === 'string' ? item.parent : null,
          title: typeof item.title === 'string' ? item.title : '',
          status: typeof item.status === 'string' ? item.status : 'pending',
          done: Array.isArray(item.done) && item.done.length === 2 ? item.done : [0, 1],
          timeShare: typeof item.timeShare === 'number' ? item.timeShare : 1,
          priority: item.priority === null || typeof item.priority === 'string' ? item.priority : null,
          note: typeof item.note === 'string' ? item.note.slice(0, 240) : '',
        }))
        : []
      out.tree = {
        id: typeof t.id === 'string' ? t.id : '',
        title: typeof t.title === 'string' ? t.title : '',
        description: typeof t.description === 'string' ? t.description : '',
        tasks,
      }
    }
    return out
  }

  switch (type) {
    case ORCHESTRATOR_ASK_RECORD: {
      // Field-level whitelist: callId + status are always present; `questions`
      // only on `pending`, `answers` only on `answered`. Never forward extra keys.
      const callId = typeof data.callId === 'string' ? data.callId : ''
      const status = data.status === 'pending' || data.status === 'answered'
        || data.status === 'cancelled' || data.status === 'error'
        ? data.status
        : undefined
      if (callId === '' || status === undefined) return undefined
      const out: Record<string, unknown> = { callId, status }
      if (status === 'pending' && Array.isArray(data.questions)) {
        out.questions = data.questions
          .filter(isRecord)
          .map((q) => ({
            ...(typeof q.id === 'string' ? { id: q.id } : {}),
            ...(typeof q.question === 'string' ? { question: q.question } : {}),
          }))
          .filter((q) => typeof q.id === 'string' && typeof q.question === 'string')
      }
      if (status === 'answered' && isRecord(data.answers)) {
        const answers: Record<string, string> = {}
        for (const [key, value] of Object.entries(data.answers)) {
          if (typeof value === 'string') answers[key] = value
        }
        out.answers = answers
      }
      return out
    }

    case 'turn/start':
    case 'step/start':
      return {}

    case 'turn/end': {
      const reason = isRecord(data.reason) && typeof data.reason.kind === 'string'
        ? { kind: data.reason.kind }
        : undefined
      return reason !== undefined ? { reason } : {}
    }

    case 'todo/write': {
      const todos = Array.isArray(data.todos)
        ? data.todos
            .filter(isRecord)
            .map((item) => ({
              content: typeof item.content === 'string' ? item.content : '',
              status: typeof item.status === 'string' ? item.status : 'pending',
            }))
        : []
      return { todos }
    }

    case 'tool/call':
      return {
        ...(data.callId !== undefined ? { callId: String(data.callId) } : {}),
        ...(typeof data.name === 'string' ? { name: data.name } : {}),
        ...(typeof data.arguments === 'string' ? { arguments: data.arguments } : {}),
      }

    case 'tool/result': {
      const msg = isRecord(data.message) ? data.message : {}
      const msgSource = isRecord(msg.source) ? msg.source : undefined
      const err = isRecord(data.error) ? data.error : undefined
      const content = projectTextBlocks(msg.content)
      return {
        ...(err !== undefined
          ? {
              error: {
                ...(typeof err.name === 'string' ? { name: err.name } : {}),
                ...(typeof err.code === 'string' ? { code: err.code } : {}),
              },
            }
          : {}),
        message: {
          ...(msgSource !== undefined && msgSource.callId !== undefined
            ? { source: { callId: String(msgSource.callId) } }
            : {}),
          ...(msg.toolCallId !== undefined ? { toolCallId: String(msg.toolCallId) } : {}),
          ...(typeof msg.isError === 'boolean' ? { isError: msg.isError } : {}),
          ...(content !== undefined ? { content } : {}),
        },
      }
    }

    case 'user/message': {
      const source = isRecord(data.source) ? data.source : undefined
      const kind = typeof source?.kind === 'string' ? source.kind : undefined
      if (kind !== 'dsh-orchestrator' && kind !== 'user-question-reply') {
        return undefined
      }
      const content = projectTextBlocks(data.content)
      return {
        source: {
          kind,
          ...(typeof source?.callId === 'string' ? { callId: source.callId } : {}),
        },
        ...(content !== undefined ? { content } : {}),
      }
    }

    case 'assistant/message': {
      const msg = isRecord(data.message) ? data.message : {}
      const content = projectAssistantBlocks(msg.content)
      return { message: { content } }
    }

    default:
      return undefined
  }
}

const trackedBindings = new WeakSet<object>()

export function initOrchestratorTracking<T extends { sessionId: string; handle: { agent: unknown } }>(binding: T): T {
  const agent = binding.handle.agent as {
    model?: { current?: () => { provider?: unknown } | undefined }
    session?: { snapshotEvents?: () => unknown }
  }
  if (agent.model?.current?.()?.provider === 'dsh-orchestrator') {
    trackedBindings.add(binding)
    return binding
  }
  const snapshotEvents = agent.session?.snapshotEvents
  if (typeof snapshotEvents === 'function') {
    try {
      const events = snapshotEvents.call(agent.session)
      if (Array.isArray(events)) {
        seedOrchestratorTracking(binding, events as ReadonlyArray<{ type?: unknown; payload?: unknown; data?: unknown }>)
      }
    } catch {
      /* defensive: ignore host session snapshot errors during init */
    }
  }
  return binding
}

export function seedOrchestratorTracking(
  binding: object | undefined,
  rows: ReadonlyArray<{ type?: unknown; payload?: unknown; data?: unknown }>,
): void {
  if (binding === undefined) return
  if (
    rows.some((row) =>
      isOrchestratorActivationRow(
        typeof row.type === 'string' ? row.type : '',
        row.payload !== undefined ? row.payload : row.data,
      ),
    )
  ) {
    trackedBindings.add(binding)
  }
}

export function forwardOrchestratorEvent(
  binding: { sessionId: string } | undefined,
  sessionId: string,
  event: unknown,
  emitEvent: (type: string, payload: Record<string, unknown>) => void,
): void {
  if (binding === undefined || sessionId !== binding.sessionId) return
  const e = event as { type?: unknown; data?: unknown; seq?: unknown; time?: unknown; surfaceOp?: unknown }
  const type = typeof e?.type === 'string' ? e.type : ''
  const data = isRecord(e?.data) ? e.data : {}
  if (type === 'model/selection') {
    const selection = projectModelSelectionFrame(data)
    if (selection !== undefined) {
      if (selection.provider === 'dsh-orchestrator') trackedBindings.add(binding)
      const seq = typeof e.seq === 'number' && Number.isFinite(e.seq) ? e.seq : undefined
      emitEvent('session.modelSelection', {
        sessionId: binding.sessionId,
        selection,
        ...(seq !== undefined ? { seq } : {}),
      })
    }
  }
  if (isOrchestratorActivationRow(type, data)) trackedBindings.add(binding)
  if (!trackedBindings.has(binding)) return
  const projected = projectOrchestratorEventData(type, data)
  if (projected === undefined) return
  emitEvent('orchestrator.event', {
    sessionId: binding.sessionId,
    seq: typeof e.seq === 'number' && Number.isFinite(e.seq) ? e.seq : 0,
    time: typeof e.time === 'number' && Number.isFinite(e.time) ? e.time : Date.now(),
    surfaceOp: typeof e.surfaceOp === 'string' ? e.surfaceOp : 'append',
    eventType: type,
    data: projected,
  })
}
