export function createAbortError() {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('The operation was aborted.', 'AbortError')
  }

  const error = new Error('The operation was aborted.')
  error.name = 'AbortError'
  return error
}

export function isAbortError(error: unknown) {
  return error instanceof Error && error.name === 'AbortError'
}

export class OperationTimeoutError extends Error {
  override name = 'TimeoutError'
}

export function isTimeoutError(error: unknown) {
  return error instanceof Error && error.name === 'TimeoutError'
}

function abortReason(signal: AbortSignal) {
  return signal.reason instanceof Error ? signal.reason : createAbortError()
}

export function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw abortReason(signal)
}

export const DEFAULT_AGENT_IDLE_TIMEOUT_MS = 180_000
export const REPORT_TOOL_MIN_TIMEOUT_MS = 900_000

/** Report generation with high reasoning gets its own timeout ceiling when configured or by default. */
export function resolveAgentToolTimeoutMs(
  toolName: string,
  baseToolTimeoutMs: number,
  configuredReportTimeoutMs?: number,
): number {
  if (toolName === 'write_report' || toolName === 'patch_report') {
    if (
      configuredReportTimeoutMs !== undefined &&
      Number.isFinite(configuredReportTimeoutMs) &&
      configuredReportTimeoutMs > 0
    ) {
      return configuredReportTimeoutMs
    }
    if (baseToolTimeoutMs >= 60_000) {
      return Math.max(baseToolTimeoutMs, REPORT_TOOL_MIN_TIMEOUT_MS)
    }
  }
  return baseToolTimeoutMs
}

export function resolveAgentIdleTimeoutMs(
  totalTimeoutMs: number,
  configuredIdleMs?: number,
): number {
  if (configuredIdleMs !== undefined && Number.isFinite(configuredIdleMs) && configuredIdleMs > 0) {
    return Math.min(totalTimeoutMs, configuredIdleMs)
  }
  return Math.min(totalTimeoutMs, DEFAULT_AGENT_IDLE_TIMEOUT_MS)
}

export interface IdleTotalWatchdogOptions {
  totalTimeoutMs?: number
  idleTimeoutMs?: number
  parentSignal?: AbortSignal
  createTimeoutError?: () => unknown
  onTimeout?: () => void
}

export interface IdleTotalWatchdog {
  signal: AbortSignal
  touch(): void
  timedOut(): boolean
  abort(reason?: unknown): void
  cleanup(): void
}

/** Coordinates an optional total deadline and an activity-reset idle timer with a parent AbortSignal. */
export function createIdleTotalWatchdog(options: IdleTotalWatchdogOptions): IdleTotalWatchdog {
  const controller = new AbortController()
  const { parentSignal, totalTimeoutMs, idleTimeoutMs, createTimeoutError, onTimeout } = options
  let timedOutFlag = false
  let totalTimer: ReturnType<typeof setTimeout> | undefined
  let idleTimer: ReturnType<typeof setTimeout> | undefined

  const clearTimers = () => {
    if (totalTimer !== undefined) {
      clearTimeout(totalTimer)
      totalTimer = undefined
    }
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
  }

  const forwardAbort = () => {
    clearTimers()
    controller.abort(parentSignal?.reason)
  }

  if (parentSignal?.aborted) {
    controller.abort(parentSignal.reason)
  } else {
    parentSignal?.addEventListener('abort', forwardAbort, { once: true })
  }

  const hasTotal =
    totalTimeoutMs !== undefined && Number.isFinite(totalTimeoutMs) && totalTimeoutMs > 0
  const hasIdle =
    idleTimeoutMs !== undefined &&
    Number.isFinite(idleTimeoutMs) &&
    idleTimeoutMs > 0 &&
    (!hasTotal || idleTimeoutMs < totalTimeoutMs)

  const triggerTimeout = () => {
    if (controller.signal.aborted) return
    timedOutFlag = true
    clearTimers()
    onTimeout?.()
    if (!controller.signal.aborted) {
      controller.abort(
        createTimeoutError?.() ?? new OperationTimeoutError('The operation timed out.'),
      )
    }
  }

  if (!controller.signal.aborted) {
    if (hasTotal) totalTimer = setTimeout(triggerTimeout, totalTimeoutMs)
    if (hasIdle) idleTimer = setTimeout(triggerTimeout, idleTimeoutMs)
  }

  return {
    signal: controller.signal,
    touch() {
      if (!hasIdle || controller.signal.aborted) return
      if (idleTimer !== undefined) clearTimeout(idleTimer)
      idleTimer = setTimeout(triggerTimeout, idleTimeoutMs)
    },
    timedOut: () => timedOutFlag && !parentSignal?.aborted,
    abort(reason?: unknown) {
      if (controller.signal.aborted) return
      clearTimers()
      controller.abort(reason)
    },
    cleanup() {
      clearTimers()
      parentSignal?.removeEventListener('abort', forwardAbort)
    },
  }
}

export function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise

  try {
    throwIfAborted(signal)
  } catch (error) {
    return Promise.reject(error)
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup()
      reject(abortReason(signal))
    }
    const cleanup = () => signal.removeEventListener('abort', onAbort)

    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (error) => {
        cleanup()
        reject(error)
      },
    )
  })
}
