import type { ReadSourceFunction } from '~~/lib/core/read-source'
import { createSearchRequestSignal } from '~~/lib/core/search-request'
import type { WebSearchConfig, WebSearchOptions } from '~~/lib/core/web-search'
import type { WebSearchResult } from '~~/shared/types/types'
import { abortable, createAbortError, isAbortError, isTimeoutError } from '~~/shared/utils/abort'
import { isReadableUrl } from '~~/shared/utils/source-url'
import type { SearchLimitation } from '~~/shared/utils/search-plan'

export const CONTEXT_API_BASE = 'https://api.context.dev/v1'

class ContextHttpError extends Error {
  readonly status: number
  constructor(status: number) {
    super(`Context.dev Error: HTTP ${status}`)
    this.status = status
  }
}

export function isContextKeyError(error: unknown) {
  return error instanceof ContextHttpError && [401, 402, 403].includes(error.status)
}

function contextAbortError(signal?: AbortSignal) {
  return isTimeoutError(signal?.reason)
    ? new DOMException('Context.dev request timed out', 'TimeoutError')
    : createAbortError()
}

export function buildContextFilters(options: WebSearchOptions): {
  context: { freshness?: string; includeDomains?: string[]; languages?: string[] }
  limitations: SearchLimitation[]
} {
  const hasDates = !!(options.startDate || options.endDate)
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
      languages: options.lang ? [options.lang] : undefined,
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
  if (signal?.aborted) throw contextAbortError(signal)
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
    if (signal?.aborted || isAbortError(error)) throw contextAbortError(signal)
    // Transport diagnostics can include the Authorization header or escaped credentials.
    throw new TypeError('Context.dev request failed')
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw new ContextHttpError(response.status)
  }
  let data: unknown
  try {
    data = await abortable(response.json(), signal)
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw contextAbortError(signal)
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
  if (!query.trim() || [...query.trim()].length > 500)
    throw new Error('Context.dev search queries must contain 1–500 characters')
  if (!Number.isInteger(count) || count < 1)
    throw new Error('Context.dev result count must be a positive integer')
  const maxResults = Math.min(count, 100)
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
  if ((data.partial !== undefined && data.partial !== false) || !Array.isArray(data.results))
    throw new Error('Context.dev returned incomplete or invalid search results')
  return data.results.slice(0, maxResults).flatMap((value): WebSearchResult[] => {
    if (!value || typeof value !== 'object')
      throw new Error('Context.dev returned an invalid search result')
    const row = value as {
      url?: unknown
      title?: unknown
      highlights?: unknown
      description?: unknown
    }
    if (typeof row.url !== 'string' || !isReadableUrl(row.url) || typeof row.title !== 'string')
      throw new Error('Context.dev returned an invalid source URL or title')
    let content = ''
    if (row.highlights != null) {
      const highlights = row.highlights as { code?: unknown; highlights?: unknown }
      if (
        typeof highlights.code !== 'string' ||
        ![
          'SUCCESS',
          'NOT_REQUESTED',
          'TIMEOUT',
          'CONTENT_TOO_LARGE',
          'WEBSITE_ACCESS_ERROR',
          'WEBSITE_BLOCKED',
          'ERROR',
        ].includes(highlights.code)
      )
        throw new Error('Context.dev returned invalid Highlights')
      if (highlights.code === 'SUCCESS') {
        const passages = highlights.highlights
        if (!Array.isArray(passages) || passages.some((text) => typeof text !== 'string'))
          throw new Error('Context.dev returned invalid Highlights')
        content = passages.join('\n').trim()
      }
    }
    if (!content) {
      if (row.description != null && typeof row.description !== 'string')
        throw new Error('Context.dev returned an invalid search description')
      if (!row.description) return []
      content = `[Highlights unavailable; search description only.] ${row.description}`
    }
    return [{ url: row.url, title: row.title, content, sourceType: 'search-result' }]
  })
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
    if (typeof data.url !== 'string' || !isReadableUrl(data.url))
      throw new Error('Context.dev returned an invalid page URL')
    return { url, finalUrl: data.url, content: markdown.data, sourceType: 'page' }
  }
}
