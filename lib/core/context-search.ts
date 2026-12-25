import type { ReadSourceFunction } from '~~/lib/core/read-source'
import { createSearchRequestSignal } from '~~/lib/core/search-request'
import type { WebSearchConfig, WebSearchOptions } from '~~/lib/core/web-search'
import type { WebSearchResult } from '~~/shared/types/types'
import { abortable, createAbortError, isAbortError, throwIfAborted } from '~~/shared/utils/abort'
import { getSearchFailureReason } from '~~/shared/utils/search-failure'
import { isReadableUrl } from '~~/shared/utils/source-url'
import type { SearchLimitation } from '~~/shared/utils/search-plan'

export const CONTEXT_API_BASE = 'https://api.context.dev/v1'

class ContextHttpError extends Error {
  readonly status: number
  readonly errorCode?: 'ACCESS_POLICY_DENIED'
  constructor(status: number, errorCode?: 'ACCESS_POLICY_DENIED') {
    super(`Context.dev Error: HTTP ${status}`)
    this.status = status
    this.errorCode = errorCode
  }
}

class ContextQueryError extends Error {
  constructor() {
    super('Context.dev search queries must contain 1–500 characters; retry with a shorter query.')
  }
}

export function isContextKeyError(error: unknown) {
  return (
    error instanceof ContextHttpError &&
    [401, 402, 403].includes(error.status) &&
    error.errorCode !== 'ACCESS_POLICY_DENIED'
  )
}

function rethrowAbortIfNeeded(error: unknown, signal?: AbortSignal): never | void {
  if (signal?.aborted) throwIfAborted(signal)
  if (isAbortError(error)) throw createAbortError()
}

async function contextPolicyCode(response: Response, signal?: AbortSignal) {
  const reader = response.body?.getReader()
  if (!reader) return
  const decoder = new TextDecoder()
  const readSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(1000)])
  let text = ''
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await abortable(reader.read(), readSignal)
      if (done) break
      bytes += value.byteLength
      if (bytes > 8192) return
      text += decoder.decode(value, { stream: true })
    }
    const data: unknown = JSON.parse(text + decoder.decode())
    if (
      data &&
      typeof data === 'object' &&
      !Array.isArray(data) &&
      'error_code' in data &&
      data.error_code === 'ACCESS_POLICY_DENIED'
    )
      return 'ACCESS_POLICY_DENIED' as const
  } catch {
    if (signal?.aborted) throwIfAborted(signal)
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export function buildContextFilters(options: WebSearchOptions): {
  context: { freshness?: string; includeDomains?: string[]; languages?: string[] }
  limitations: SearchLimitation[]
} {
  const hasDates = !!(options.startDate || options.endDate)
  const lang = options.lang?.trim()
  return {
    context: {
      freshness:
        hasDates || !options.timeRange
          ? undefined
          : {
              day: 'last_24_hours',
              week: 'last_week',
              month: 'last_month',
              year: 'last_year',
            }[options.timeRange],
      includeDomains: options.includeDomains?.length ? options.includeDomains : undefined,
      languages: lang ? [lang] : undefined,
    },
    limitations: [
      ...(options.intent === 'news' ? ['news' as const] : []),
      ...(hasDates ? ['time' as const] : []),
    ],
  }
}

async function requestContext(
  config: WebSearchConfig,
  path: 'search' | 'scrape',
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const apiKey = config.apiKey?.trim()
  if (!apiKey) throw new Error('Context.dev API key not set')
  // fetch() echoes a rejected header value in its error, so never let it see one.
  if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new Error('Context.dev API key has invalid characters')
  throwIfAborted(signal)
  let response: Response
  try {
    response = await abortable(
      (config.fetch ?? fetch)(`${CONTEXT_API_BASE}/web/${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
        redirect: 'error',
      }),
      signal,
    )
  } catch (error) {
    rethrowAbortIfNeeded(error, signal)
    // Transport diagnostics can include the Authorization header or escaped credentials.
    const reason = getSearchFailureReason(error)
    const failure = new TypeError('Context.dev request failed')
    if (reason === 'network') Object.assign(failure, { code: 'ERR_NETWORK' })
    if (reason === 'timeout') Object.assign(failure, { code: 'ETIMEDOUT' })
    throw failure
  }
  if (!response.ok) {
    const errorCode =
      response.status === 403 ? await contextPolicyCode(response, signal) : undefined
    if (response.status !== 403) await response.body?.cancel().catch(() => undefined)
    throw new ContextHttpError(response.status, errorCode)
  }
  let data: unknown
  try {
    data = await abortable(response.json(), signal)
  } catch (error) {
    rethrowAbortIfNeeded(error, signal)
    const reason = getSearchFailureReason(error)
    if (reason === 'network' || reason === 'timeout') {
      const failure = new TypeError('Context.dev request failed')
      Object.assign(failure, { code: reason === 'network' ? 'ERR_NETWORK' : 'ETIMEDOUT' })
      throw failure
    }
    throw new Error('Context.dev returned invalid JSON')
  }
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new Error('Context.dev returned an invalid response')
  return data as Record<string, unknown>
}

export async function searchWithContext(
  config: WebSearchConfig,
  query: string,
  options: WebSearchOptions,
): Promise<WebSearchResult[]> {
  const count = options.maxResults ?? 5
  if (!query.trim() || [...query.trim()].length > 500) throw new ContextQueryError()
  const maxResults = Number.isFinite(count) ? Math.min(Math.max(Math.trunc(count), 1), 100) : 5
  const data = await requestContext(
    config,
    'search',
    {
      query: query.trim(),
      numResults: maxResults,
      highlightsOptions: { enabled: true, maxCharacters: 1000 },
      ...buildContextFilters(options).context,
    },
    createSearchRequestSignal(options.signal),
  )
  if (!Array.isArray(data.results))
    throw new Error('Context.dev returned incomplete or invalid search results')
  return data.results
    .flatMap<WebSearchResult>((value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return []
      const row = value as {
        url?: unknown
        title?: unknown
        highlights?: { code?: unknown; highlights?: unknown } | null
        description?: unknown
      }
      const url = typeof row.url === 'string' ? row.url.trim() : ''
      if (!isReadableUrl(url)) return []
      const passages = row.highlights?.code === 'SUCCESS' ? row.highlights.highlights : undefined
      const highlights =
        Array.isArray(passages) && passages.every((text) => typeof text === 'string')
          ? passages.join('\n').trim()
          : ''
      const content =
        highlights || (typeof row.description === 'string' ? row.description.trim() : '')
      if (!content) return []
      const title = typeof row.title === 'string' ? row.title.trim() : ''
      return [
        {
          url,
          ...(title ? { title } : {}),
          content,
          sourceType: 'search-result',
        },
      ]
    })
    .slice(0, maxResults)
}

export function createContextReadSource(config: WebSearchConfig): ReadSourceFunction {
  return async (url, { signal }) => {
    if (!isReadableUrl(url)) return undefined
    const data = await requestContext(
      config,
      'scrape',
      {
        url,
        formats: { markdown: true },
        sharedParams: { mainContentOnly: true },
        timeoutOpts: { milliseconds: 15_000, behavior: 'fail' },
      },
      signal,
    )
    const markdown = data.markdown as { success?: unknown; data?: unknown } | undefined
    if (
      (data.isPartial !== undefined && data.isPartial !== false) ||
      markdown?.success !== true ||
      typeof markdown.data !== 'string' ||
      !markdown.data.trim()
    )
      return undefined
    if (data.url !== undefined && data.url !== null && typeof data.url !== 'string') {
      return undefined
    }
    const rawFinalUrl = typeof data.url === 'string' ? data.url.trim() : ''
    if (rawFinalUrl && !isReadableUrl(rawFinalUrl)) return undefined
    return { url, finalUrl: rawFinalUrl || url, content: markdown.data, sourceType: 'page' }
  }
}
