import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  abortable,
  createIdleTotalWatchdog,
  DEFAULT_AGENT_IDLE_TIMEOUT_MS,
  isAbortError,
  isTimeoutError,
  OperationTimeoutError,
  REPORT_TOOL_MIN_TIMEOUT_MS,
  resolveAgentIdleTimeoutMs,
  resolveAgentToolTimeoutMs,
  throwIfAborted,
} from '../shared/utils/abort.ts'

describe('abort helpers', () => {
  it('rejects pending work as soon as the signal is aborted', async () => {
    const controller = new AbortController()
    const pending = abortable(new Promise(() => {}), controller.signal)

    controller.abort()

    await assert.rejects(pending, (error: unknown) => isAbortError(error))
    assert.throws(
      () => throwIfAborted(controller.signal),
      (error: unknown) => isAbortError(error),
    )
  })

  it('keeps operation timeouts distinct from user cancellation', () => {
    const error = new OperationTimeoutError('Research timed out.')

    assert.equal(isTimeoutError(error), true)
    assert.equal(isAbortError(error), false)
  })

  it('widens total timeout ceilings for report tools without inflating tiny test budgets or overriding explicit report caps', () => {
    assert.equal(resolveAgentToolTimeoutMs('write_report', 600_000), REPORT_TOOL_MIN_TIMEOUT_MS)
    assert.equal(resolveAgentToolTimeoutMs('patch_report', 1_200_000), 1_200_000)
    assert.equal(resolveAgentToolTimeoutMs('write_report', 600_000, 180_000), 180_000)
    assert.equal(resolveAgentToolTimeoutMs('patch_report', 600_000, 240_000), 240_000)
    assert.equal(resolveAgentToolTimeoutMs('research_search', 600_000, 180_000), 600_000)
    assert.equal(resolveAgentToolTimeoutMs('write_report', 1_000), 1_000)
    assert.equal(resolveAgentIdleTimeoutMs(600_000), DEFAULT_AGENT_IDLE_TIMEOUT_MS)
    assert.equal(resolveAgentIdleTimeoutMs(1_000, 180_000), 1_000)
  })

  it('coordinates idle renewal, total ceiling cutoff, and pre-aborted parents in createIdleTotalWatchdog', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })

    const preAborted = new AbortController()
    preAborted.abort(new Error('already stopped'))
    const alreadyDead = createIdleTotalWatchdog({
      parentSignal: preAborted.signal,
      idleTimeoutMs: 100,
      totalTimeoutMs: 500,
    })
    assert.equal(alreadyDead.signal.aborted, true)
    assert.equal(alreadyDead.timedOut(), false)
    t.mock.timers.tick(600)
    assert.equal(alreadyDead.timedOut(), false)
    alreadyDead.cleanup()

    const watchdog = createIdleTotalWatchdog({ idleTimeoutMs: 100, totalTimeoutMs: 250 })
    t.mock.timers.tick(80)
    watchdog.touch()
    t.mock.timers.tick(80)
    assert.equal(watchdog.signal.aborted, false)
    watchdog.touch()
    t.mock.timers.tick(80)
    assert.equal(watchdog.signal.aborted, false)
    // Total ceiling (250ms) fires even if activity kept resetting idle.
    t.mock.timers.tick(20)
    assert.equal(watchdog.signal.aborted, true)
    assert.equal(watchdog.timedOut(), true)
    assert.equal(isTimeoutError(watchdog.signal.reason), true)
    watchdog.cleanup()
  })
})
