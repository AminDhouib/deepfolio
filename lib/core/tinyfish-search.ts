import type { ReadSourceFunction } from '~~/lib/core/read-source'
import { createSearchRequestSignal } from '~~/lib/core/search-request'
import type { WebSearchConfig, WebSearchOptions } from '~~/lib/core/web-search'
import type { WebSearchResult } from '~~/shared/types/types'
import { abortable, throwIfAborted } from '~~/shared/utils/abort'
import type { SearchLimitation } from '~~/shared/utils/search-plan'
import { isReadableUrl } from '~~/shared/utils/source-url'

/**
 * TinyFish search and page reading: TinySearch (`GET`) and TinyFetch (`POST`),
 * both authenticated with the same `X-API-Key`.
 *
 * Search returns one page of `{ results: [{ url, title, snippet, date? }] }`;
 * there is no result-count parameter, so results are cut to `maxResults` here.
 * Location and language default to US/English when neither is sent.
 * Refs: https://docs.tinyfish.ai/tinysearch/api/search,
 * https://docs.tinyfish.ai/tinyfetch/api/fetch
 */
export const TINYFISH_SEARCH_ENDPOINT = 'https://api.search.tinyfish.ai'
export const TINYFISH_FETCH_ENDPOINT = 'https://api.fetch.tinyfish.ai'
/** Identifies DeepFolio traffic to TinyFish. */
export const TINYFISH_CLIENT_NAME = 'deepfolio'
const DEFAULT_RESULTS = 5
const MAX_QUERY_CHARS = 2000
const MAX_DOMAIN_FILTER_CHARS = 1000
const MINUTES_BY_TIME_RANGE = { day: 1440, week: 10_080, month: 43_200, year: 525_600 }
// Below the 20 s source-read deadline, so a slow page fails as a per-URL error.
const READ_PER_URL_TIMEOUT_MS = 15_000

export interface TinyFishFilters {
  domain_type?: 'news'
  include_domains?: string
  recency_minutes?: string
  after_date?: string
  before_date?: string
  language?: string
}

interface TinyFishSearchResult {
  url?: unknown
  title?: unknown
  snippet?: unknown
  date?: unknown
}

interface TinyFishFetchResponse {
  results?: { url?: unknown; final_url?: unknown; title?: unknown; text?: unknown }[]
  errors?: unknown[]
}

class TinyFishHttpError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

/** 401 is a bad key and 402 is out of credits; search 403 is an upstream refusal. */
export function isTinyFishKeyError(error: unknown) {
  return error instanceof TinyFishHttpError && [401, 402].includes(error.status)
}

function readApiKey(config: WebSearchConfig) {
  const apiKey = config.apiKey?.trim()
  if (!apiKey) throw new Error('TinyFish API key is required')
  // fetch() echoes a rejected header value in its error, so never let it see one.
  if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new Error('TinyFish API key has invalid characters')
  return apiKey
}

function headers(apiKey: string): Record<string, string> {
  return {
    Accept: 'application/json',
    'X-API-Key': apiKey,
    'X-TF-Client-Name': TINYFISH_CLIENT_NAME,
  }
}

async function errorDetail(response: Response, signal: AbortSignal | undefined) {
  const data = (await abortable(response.json(), signal).catch(() => undefined)) as
    { error?: unknown; message?: unknown } | undefined
  throwIfAborted(signal)
  const nested = data?.error && typeof data.error === 'object' ? data.error : undefined
  const detail =
    (nested as { message?: unknown } | undefined)?.message ?? data?.message ?? data?.error
  return typeof detail === 'string' ? detail.trim() : ''
}

async function failed(label: string, response: Response, apiKey: string, signal?: AbortSignal) {
  const detail = (await errorDetail(response, signal))
    .replaceAll(apiKey, '[redacted]')
    .slice(0, 300)
  return new TinyFishHttpError(
    `TinyFish ${label} failed: HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
    response.status,
  )
}

/** Native news, domain and date filters; the language is passed through as `language`. */
export function buildTinyFishFilters(options: WebSearchOptions): {
  tinyfish: TinyFishFilters
  limitations: SearchLimitation[]
} {
  const tinyfish: TinyFishFilters = {}
  const limitations: SearchLimitation[] = []
  if (options.intent === 'news') tinyfish.domain_type = 'news'
  const domains = options.includeDomains?.join(',')
  if (domains && domains.length <= MAX_DOMAIN_FILTER_CHARS) tinyfish.include_domains = domains
  else if (domains) limitations.push('domains')
  if (options.startDate || options.endDate) {
    // recency_minutes cannot be combined with after_date or before_date.
    if (options.startDate) tinyfish.after_date = options.startDate
    if (options.endDate) tinyfish.before_date = options.endDate
  } else if (options.timeRange) {
    tinyfish.recency_minutes = String(MINUTES_BY_TIME_RANGE[options.timeRange])
  }
  if (options.lang) tinyfish.language = options.lang
  return { tinyfish, limitations }
}

export async function searchWithTinyFish(
  config: WebSearchConfig,
  query: string,
  options: WebSearchOptions,
): Promise<WebSearchResult[]> {
  const apiKey = readApiKey(config)
  if (query.length > MAX_QUERY_CHARS)
    throw new Error(`TinyFish search queries must be at most ${MAX_QUERY_CHARS} characters`)
  const requested = options.maxResults ?? DEFAULT_RESULTS
  const maxResults = Number.isFinite(requested)
    ? Math.max(Math.trunc(requested), 1)
    : DEFAULT_RESULTS
  const params = new URLSearchParams({ query, ...buildTinyFishFilters(options).tinyfish })
  const signal = createSearchRequestSignal(options.signal)

  const doFetch = config.fetch ?? fetch
  const response = await abortable(
    doFetch(`${TINYFISH_SEARCH_ENDPOINT}?${params}`, {
      headers: headers(apiKey),
      redirect: 'error',
      signal,
    }),
    signal,
  )
  if (!response.ok) throw await failed('search', response, apiKey, signal)

  const data = (await abortable(response.json(), signal)) as { results?: unknown }
  if (!Array.isArray(data?.results))
    throw new Error('TinyFish search failed: unexpected response shape')
  return (data.results as TinyFishSearchResult[])
    .flatMap<WebSearchResult>((r) => {
      const url = typeof r?.url === 'string' ? r.url.trim() : ''
      const content = typeof r?.snippet === 'string' ? r.snippet.trim() : ''
      if (!isReadableUrl(url) || !content) return []
      return [
        {
          content,
          sourceType: 'search-result',
          url,
          ...(typeof r.title === 'string' && r.title ? { title: r.title } : {}),
          // Dates may be free text ("Jul 28, 2026", "2 days ago"), as with Serply.
          ...(typeof r.date === 'string' && r.date ? { publishedAt: r.date } : {}),
        },
      ]
    })
    .slice(0, maxResults)
}

/** Read one page as Markdown through TinyFetch. */
export function createTinyFishReadSource(config: WebSearchConfig): ReadSourceFunction {
  return async (url, { signal }) => {
    throwIfAborted(signal)
    const apiKey = readApiKey(config)
    const doFetch = config.fetch ?? fetch
    const response = await abortable(
      doFetch(TINYFISH_FETCH_ENDPOINT, {
        method: 'POST',
        headers: { ...headers(apiKey), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          urls: [url],
          format: 'markdown',
          per_url_timeout_ms: READ_PER_URL_TIMEOUT_MS,
        }),
        redirect: 'error',
        signal,
      }),
      signal,
    )
    if (!response.ok) throw await failed('fetch', response, apiKey, signal)
    const data = (await abortable(response.json(), signal)) as TinyFishFetchResponse
    // Per-URL failures (blocked, timeout, not found) arrive in `errors` with HTTP 200.
    const result = data?.results?.[0]
    if (!result || typeof result.text !== 'string' || !result.text.trim()) return undefined
    const rawFinalUrl = typeof result.final_url === 'string' ? result.final_url.trim() : ''
    if (rawFinalUrl && !isReadableUrl(rawFinalUrl)) return undefined
    return {
      url,
      finalUrl: rawFinalUrl || url,
      ...(typeof result.title === 'string' && result.title ? { title: result.title } : {}),
      content: result.text,
      sourceType: 'page',
    }
  }
}
