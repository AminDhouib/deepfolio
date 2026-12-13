import type { H3Event } from 'h3'
import { createIdleTotalWatchdog } from '~~/shared/utils/abort'

export type RequestAbortReason = 'disconnect' | 'stream-cancel' | 'timeout'

export function serverOperationTimeout(clientTimeoutMs: number) {
  return Math.max(1000, clientTimeoutMs - 5000)
}

export function createRequestAbort(
  event: H3Event,
  timeoutMs: number,
  options?: { idleTimeoutMs?: number },
) {
  let abortReason: RequestAbortReason | undefined

  const abort = (reason: RequestAbortReason) => {
    if (watchdog.signal.aborted) return
    abortReason = reason
    watchdog.abort()
  }
  const watchdog = createIdleTotalWatchdog({
    totalTimeoutMs: timeoutMs,
    idleTimeoutMs: options?.idleTimeoutMs,
    onTimeout: () => abort('timeout'),
  })
  const onRequestAborted = () => abort('disconnect')
  const onResponseClose = () => {
    if (!event.node.res.writableEnded) abort('disconnect')
  }

  event.node.req.once('aborted', onRequestAborted)
  event.node.res.once('close', onResponseClose)

  function cleanup() {
    watchdog.cleanup()
    event.node.req.off('aborted', onRequestAborted)
    event.node.res.off('close', onResponseClose)
  }

  function canWrite() {
    return (
      abortReason !== 'disconnect' &&
      abortReason !== 'stream-cancel' &&
      !event.node.res.destroyed &&
      !event.node.res.writableEnded
    )
  }

  return {
    signal: watchdog.signal,
    abort,
    touch: watchdog.touch,
    reason: () => abortReason,
    canWrite,
    cleanup,
  }
}
