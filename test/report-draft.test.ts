import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  inferReportDraftKind,
  reconcileReportDraft,
  type ReportDraftState,
} from '../app/utils/report-draft.ts'
import type { ReportVersion, ResearchThread, ToolRunStatus } from '../shared/types/agent-thread.ts'

function makeSnapshot(options: {
  status: ResearchThread['status']
  toolCalls?: Array<{ callId: string; toolName: 'write_report' | 'patch_report'; status: ToolRunStatus }>
  reports?: Array<Pick<ReportVersion, 'id' | 'sourceToolCallId'>>
}): Pick<ResearchThread, 'status' | 'messages' | 'reports'> {
  return {
    status: options.status,
    messages: options.toolCalls
      ? [
          {
            id: 'm1',
            role: 'assistant',
            createdAt: '2026-12-13T00:00:00.000Z',
            parts: options.toolCalls.map(({ callId, toolName, status }) => ({
              type: 'tool_call' as const,
              callId,
              toolName,
              input: {},
              status,
            })),
          },
        ]
      : [],
    reports: (options.reports ?? []).map((report, index) => ({
      id: report.id,
      version: index + 1,
      title: `Report v${index + 1}`,
      markdown: `# Report v${index + 1}`,
      headings: [`Report v${index + 1}`],
      citationCount: 1,
      citedIndices: [1],
      sourceToolCallId: report.sourceToolCallId,
      createdAt: '2026-12-13T00:00:00.000Z',
    })),
  }
}

describe('report draft lifecycle reconciliation', () => {
  it('preserves partial write_report markdown even after the orchestrator finishes in chat', () => {
    const draft: ReportDraftState = {
      callId: 'write-1',
      kind: 'write',
      markdown: '# Draft Report\n\nVerified claim [1].',
      reasoning: 'Structuring sections...',
      baseReportCount: 0,
    }
    const afterTimeout = reconcileReportDraft(
      draft,
      makeSnapshot({
        status: 'running',
        toolCalls: [{ callId: 'write-1', toolName: 'write_report', status: 'error' }],
      }),
    )
    assert.equal(afterTimeout?.interrupted, true)
    assert.equal(afterTimeout?.markdown, draft.markdown)

    const afterChatWrapup = reconcileReportDraft(
      afterTimeout!,
      makeSnapshot({
        status: 'completed',
        toolCalls: [{ callId: 'write-1', toolName: 'write_report', status: 'error' }],
      }),
    )
    assert.equal(afterChatWrapup?.interrupted, true)
    assert.equal(afterChatWrapup?.markdown, draft.markdown)
  })

  it('preserves a stopped v2 partial draft when an earlier v1 report already exists', () => {
    const draft: ReportDraftState = {
      callId: 'write-2',
      kind: 'write',
      markdown: '# Updated Draft\n\nPartial body [1].',
      reasoning: '',
      baseReportCount: 1,
    }
    const afterStop = reconcileReportDraft(
      draft,
      makeSnapshot({
        status: 'completed',
        toolCalls: [{ callId: 'write-2', toolName: 'write_report', status: 'interrupted' }],
        reports: [{ id: 'r1', sourceToolCallId: 'write-1' }],
      }),
    )
    assert.equal(afterStop?.interrupted, true)
  })

  it('clears failed thinking-only write_report and failed patch_report drafts immediately while running', () => {
    const thinkingOnly: ReportDraftState = {
      callId: 'write-1',
      kind: 'write',
      markdown: '   ',
      reasoning: 'Long reasoning that timed out before writing markdown...',
      baseReportCount: 0,
    }
    assert.equal(
      reconcileReportDraft(
        thinkingOnly,
        makeSnapshot({
          status: 'running',
          toolCalls: [{ callId: 'write-1', toolName: 'write_report', status: 'error' }],
        }),
      ),
      undefined,
    )

    const failedPatch: ReportDraftState = {
      callId: 'patch-1',
      kind: 'patch',
      markdown: '',
      reasoning: 'Evaluating revision blocks...',
      baseReportCount: 1,
    }
    assert.equal(
      reconcileReportDraft(
        failedPatch,
        makeSnapshot({
          status: 'running',
          toolCalls: [{ callId: 'patch-1', toolName: 'patch_report', status: 'error' }],
          reports: [{ id: 'r1', sourceToolCallId: 'write-1' }],
        }),
      ),
      undefined,
    )
  })

  it('clears drafts when persisted or superseded by a newer report tool', () => {
    const draft: ReportDraftState = {
      callId: 'write-1',
      kind: 'write',
      markdown: '# Partial',
      reasoning: '',
      baseReportCount: 0,
      interrupted: true,
    }
    assert.equal(
      reconcileReportDraft(
        draft,
        makeSnapshot({
          status: 'completed',
          reports: [{ id: 'r1', sourceToolCallId: 'write-1' }],
        }),
      ),
      undefined,
    )
    assert.equal(
      reconcileReportDraft(
        draft,
        makeSnapshot({
          status: 'running',
          toolCalls: [
            { callId: 'write-1', toolName: 'write_report', status: 'error' },
            { callId: 'write-2', toolName: 'write_report', status: 'running' },
          ],
        }),
      ),
      undefined,
    )
    assert.equal(
      inferReportDraftKind(
        makeSnapshot({
          status: 'running',
          toolCalls: [{ callId: 'patch-9', toolName: 'patch_report', status: 'running' }],
        }),
        'patch-9',
      ),
      'patch',
    )
  })
})
