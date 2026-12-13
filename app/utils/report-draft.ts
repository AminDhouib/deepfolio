import type { AssistantMessagePart, ResearchThread } from '~~/shared/types/agent-thread'

export type ReportDraftKind = 'write' | 'patch'

export interface ReportDraftState {
  callId: string
  kind: ReportDraftKind
  markdown: string
  reasoning: string
  baseReportCount: number
  interrupted?: boolean
}

type ToolCallPart = Extract<AssistantMessagePart, { type: 'tool_call' }>

export function findReportToolCall(
  thread: Pick<ResearchThread, 'messages'>,
  callId: string,
): ToolCallPart | undefined {
  for (let i = thread.messages.length - 1; i >= 0; i--) {
    const message = thread.messages[i]
    if (message?.role !== 'assistant') continue
    for (let j = message.parts.length - 1; j >= 0; j--) {
      const part = message.parts[j]
      if (part?.type === 'tool_call' && part.callId === callId) return part
    }
  }
  return undefined
}

export function inferReportDraftKind(
  thread: Pick<ResearchThread, 'messages'> | undefined,
  callId: string,
  fallback: ReportDraftKind = 'write',
): ReportDraftKind {
  const toolCall = thread ? findReportToolCall(thread, callId) : undefined
  if (toolCall?.toolName === 'patch_report') return 'patch'
  if (toolCall?.toolName === 'write_report') return 'write'
  return fallback
}

/**
 * Reconciles an in-memory streaming report draft against the latest thread snapshot.
 * - Clears the draft once its report (or a newer report) is persisted, or when a newer report tool starts.
 * - Clears empty-markdown drafts (e.g. failed thinking phase or failed patch_report) immediately upon
 *   tool termination so stale reasoning never leaks into subsequent turns.
 * - Preserves non-empty partial write_report drafts as `interrupted: true` even when the orchestrator
 *   subsequently wraps up in chat (`snapshot.status === 'completed'`).
 */
export function reconcileReportDraft(
  draft: ReportDraftState,
  snapshot: Pick<ResearchThread, 'status' | 'messages' | 'reports'>,
): ReportDraftState | undefined {
  const persisted =
    snapshot.reports.some((report) => report.sourceToolCallId === draft.callId) ||
    snapshot.reports.length > draft.baseReportCount
  if (persisted) return undefined

  const hasNewerRunningReport = snapshot.messages.some(
    (message) =>
      message.role === 'assistant' &&
      message.parts.some(
        (part) =>
          part.type === 'tool_call' &&
          (part.toolName === 'write_report' || part.toolName === 'patch_report') &&
          part.callId !== draft.callId &&
          part.status === 'running',
      ),
  )
  if (hasNewerRunningReport) return undefined

  const toolCall = findReportToolCall(snapshot, draft.callId)
  const kind: ReportDraftKind =
    toolCall?.toolName === 'patch_report'
      ? 'patch'
      : toolCall?.toolName === 'write_report'
        ? 'write'
        : draft.kind

  const toolTerminated = toolCall
    ? toolCall.status !== 'running' && toolCall.status !== 'pending'
    : snapshot.status !== 'running'

  if (!toolTerminated) {
    return kind === draft.kind ? draft : { ...draft, kind }
  }

  if (kind === 'write' && draft.markdown.trim()) {
    return draft.interrupted && draft.kind === 'write'
      ? draft
      : { ...draft, kind: 'write', interrupted: true }
  }

  return undefined
}
