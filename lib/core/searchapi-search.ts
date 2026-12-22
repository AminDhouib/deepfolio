import { createSearchRequestSignal } from '~~/lib/core/search-request'
import type { WebSearchConfig, WebSearchOptions } from '~~/lib/core/web-search'
import type { WebSearchResult } from '~~/shared/types/types'
import { abortable, isAbortError, throwIfAborted } from '~~/shared/utils/abort'
import type { SearchLimitation } from '~~/shared/utils/search-plan'
import { isReadableUrl } from '~~/shared/utils/source-url'

/**
 * SearchApi Google web and Google News search.
 *
 * - Search: `GET /api/v1/search?engine=google|google_news&q=…` with a Bearer key
 * - Many links, top results included, are opaque `https://www.google.com/goto?url=…`
 *   redirects that carry a `link_token`. With `searchApiResolveLinks: true`, one batched
 *   Google Resolve request (`POST /api/v1/search?engine=google_resolve`) swaps them for
 *   publisher URLs. It is off by default because it is slow and the search keeps its
 *   concurrency slot meanwhile. It has a 30 second deadline and any failure keeps the redirect.
 *
 * Ref: https://www.searchapi.io/docs/google
 */
export const SEARCHAPI_SEARCH_URL = 'https://www.searchapi.io/api/v1/search'
const RESOLVE_BATCH_LIMIT = 25
const RESOLVE_TIMEOUT_MS = 30_000
const DEFAULT_RESULTS = 5
const NO_RESULTS_ERROR = "Google didn't return any results."
const TIME_PERIODS = { day: 'last_day', week: 'last_week', month: 'last_month', year: 'last_year' }

/** Single item from the SearchApi `organic_results` array (Google and Google News engines). */
interface SearchApiResult {
  title?: string
  link?: string
  /** Present when `link` is a `google.com/goto` redirect. */
  link_token?: string
  /** Publisher host, also present on most redirect rows of the web engine. */
  domain?: string
  snippet?: string
  date?: string
  /** Google News only. */
  iso_date?: string
}

class SearchApiHttpError extends Error {
  readonly status: number

  constructor(message: string, status: number, options?: ErrorOptions) {
    super(message, options)
    this.status = status
  }
}

interface Candidate {
  row: SearchApiResult
  link: string
  /** Set while `link` is still a redirect. */
  token?: string
}

function readApiKey(config: WebSearchConfig) {
  const apiKey = config.apiKey?.trim()
  if (!apiKey) throw new Error('SearchApi API key not set')
  // fetch() echoes a rejected header value in its error, so never let it see one.
  if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new Error('SearchApi API key has invalid characters')
  return apiKey
}

/** Only an invalid or forbidden key should cool it down in the server key pool. */
export function isSearchApiKeyError(error: unknown) {
  return error instanceof SearchApiHttpError && [401, 403].includes(error.status)
}

export function buildSearchApiFilters(options: WebSearchOptions): {
  searchapi: Record<string, string>
  limitations: SearchLimitation[]
} {
  const news = options.intent === 'news'
  const searchapi: Record<string, string> = { engine: news ? 'google_news' : 'google' }
  const limitations: SearchLimitation[] = []
  const date = (value: string) => {
    const [year, month, day] = value.split('-')
    return `${month}/${day}/${year}`
  }
  if (options.startDate || options.endDate) {
    if (options.startDate) searchapi.time_period_min = date(options.startDate)
    if (options.endDate) searchapi.time_period_max = date(options.endDate)
  } else if (options.timeRange) {
    searchapi.time_period = TIME_PERIODS[options.timeRange]
  }
  if (options.lang) {
    // `lr` narrows Google web results by language. The Google News docs list it too, but live
    // requests with `lang_ko` and `lang_de` (2026-12-23) still returned English articles.
    if (news) limitations.push('language')
    else searchapi.lr = `lang_${options.lang === 'zh' ? 'zh-CN' : options.lang}`
  }
  // Domains go into the query as a `site:` clause and are re-checked on the results.
  return { searchapi, limitations }
}

function hostMatches(host: string | undefined, domains: string[]) {
  const value = host?.toLowerCase()
  return !!value && domains.some((d) => value === d || value.endsWith(`.${d}`))
}

function urlHost(url: string) {
  return URL.parse(url)?.hostname
}

/** Swap `goto` redirects for publisher URLs in place. Never fails the search. */
async function resolveRedirects(
  config: WebSearchConfig,
  apiKey: string,
  candidates: Candidate[],
  callerSignal?: AbortSignal,
) {
  const pending = new Map<string, Candidate>()
  for (const [index, candidate] of candidates.entries()) {
    if (candidate.token && pending.size < RESOLVE_BATCH_LIMIT) pending.set(`${index}`, candidate)
  }
  if (!pending.size) return
  const items = [...pending].map(([id, { token }]) => ({ link_token: token, id }))
  const timeout = AbortSignal.timeout(RESOLVE_TIMEOUT_MS)
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout
  try {
    const doFetch = config.fetch ?? fetch
    const response = await abortable(
      doFetch(`${SEARCHAPI_SEARCH_URL}?engine=google_resolve`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ results: items }),
        // A redirect must not carry the key to another host.
        redirect: 'error',
        signal,
      }),
      signal,
    )
    if (!response.ok) {
      console.warn(`SearchApi link resolution returned HTTP ${response.status}; keeping redirects`)
      return
    }
    const data = (await abortable(response.json(), signal)) as {
      results?: { id?: string; link?: string; link_token?: string }[]
    }
    for (const entry of data.results ?? []) {
      // An entry that still carries its token was not resolved.
      if (entry.link_token || typeof entry.link !== 'string') continue
      const candidate = entry.id === undefined ? undefined : pending.get(entry.id)
      if (candidate && isReadableUrl(entry.link)) {
        candidate.link = entry.link
        candidate.token = undefined
      }
    }
  } catch (error) {
    throwIfAborted(callerSignal)
    console.warn('SearchApi link resolution failed; keeping redirects:', error)
  }
}

export async function searchWithSearchApi(
  config: WebSearchConfig,
  query: string,
  options: WebSearchOptions,
): Promise<WebSearchResult[]> {
  const apiKey = readApiKey(config)
  const requested = options.maxResults ?? DEFAULT_RESULTS
  const maxResults = Number.isFinite(requested)
    ? Math.max(Math.trunc(requested), 1)
    : DEFAULT_RESULTS
  const domains = (options.includeDomains ?? []).map((d) => d.toLowerCase())
  const siteClause = domains.map((d) => `site:${d}`).join(' OR ')
  const q = siteClause ? `${query} ${domains.length > 1 ? `(${siteClause})` : siteClause}` : query
  // No `num`: Google always returns up to 10 results per page; the tail is trimmed below.
  const searchParams = new URLSearchParams({ q, ...buildSearchApiFilters(options).searchapi })
  const signal = createSearchRequestSignal(options.signal)

  let rows: SearchApiResult[]
  try {
    const doFetch = config.fetch ?? fetch
    const response = await abortable(
      doFetch(`${SEARCHAPI_SEARCH_URL}?${searchParams.toString()}`, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
        },
        redirect: 'error',
        signal,
      }),
      signal,
    )
    let data: { organic_results?: SearchApiResult[]; error?: string }
    try {
      data = await abortable(response.json(), signal)
    } catch (error) {
      throwIfAborted(signal)
      // Error bodies from the edge may not be JSON. Keep their HTTP status.
      if (response.ok && !(error instanceof SyntaxError)) throw error
      data = {}
    }
    // Zero results is a 200 with this error, or a 200 with neither field.
    if (!response.ok || (data.error && data.error !== NO_RESULTS_ERROR)) {
      const detail = data.error ? String(data.error).replaceAll(apiKey, '[redacted]') : ''
      throw new SearchApiHttpError(detail || `HTTP ${response.status}`, response.status)
    }
    rows = data.organic_results ?? []
  } catch (error: unknown) {
    throwIfAborted(signal)
    if (isAbortError(error)) throw error
    console.error('SearchApi search failed:', error)
    const message = error instanceof Error ? error.message : 'Unknown error'
    throw error instanceof SearchApiHttpError
      ? new SearchApiHttpError(`SearchApi Error: ${message}`, error.status, { cause: error })
      : new Error(`SearchApi Error: ${message}`, { cause: error })
  }

  const candidates = rows
    .filter((r) => typeof r.link === 'string' && isReadableUrl(r.link) && r.snippet)
    // Without a domain filter nothing is dropped later, so only the kept rows are resolved.
    .slice(0, domains.length ? undefined : maxResults)
    .map((r): Candidate => ({ row: r, link: r.link!, token: r.link_token || undefined }))
  if (config.searchApiResolveLinks)
    await resolveRedirects(config, apiKey, candidates, options.signal)

  return candidates
    .filter(({ row, link, token }) => {
      if (!domains.length) return true
      // A redirect hides the publisher, so its host comes from `domain`; without one it is dropped.
      return hostMatches(token ? row.domain : urlHost(link), domains)
    })
    .slice(0, maxResults)
    .map(({ row, link }) => ({
      content: row.snippet!,
      sourceType: 'search-result' as const,
      url: link,
      ...(row.title ? { title: row.title } : {}),
      ...(row.iso_date || row.date ? { publishedAt: row.iso_date || row.date } : {}),
    }))
}
