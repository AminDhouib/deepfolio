import { createSearchRequestSignal } from '~~/lib/core/search-request'
import type { WebSearchConfig, WebSearchOptions } from '~~/lib/core/web-search'
import type { WebSearchResult } from '~~/shared/types/types'
import { abortable, isAbortError, throwIfAborted } from '~~/shared/utils/abort'
import { getSearchFailureReason } from '~~/shared/utils/search-failure'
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
  title?: unknown
  link?: unknown
  /** Present when `link` is a `google.com/goto` redirect. */
  link_token?: unknown
  /** Publisher host, also present on most redirect rows of the web engine. */
  domain?: unknown
  snippet?: unknown
  date?: unknown
  /** Google News only. */
  iso_date?: unknown
}

class SearchApiHttpError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

interface Candidate {
  link: string
  snippet: string
  title?: string
  domain?: string
  publishedAt?: string
  /** Set while `link` is still a redirect. */
  token?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function redactErrorText(raw: unknown, apiKey: string): string {
  const text =
    typeof raw === 'string'
      ? raw
      : isRecord(raw) && typeof raw.message === 'string'
        ? raw.message
        : ''
  return text.trim().replaceAll(apiKey, '[redacted]').slice(0, 300)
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
      await response.body?.cancel().catch(() => {})
      console.warn(`SearchApi link resolution returned HTTP ${response.status}; keeping redirects`)
      return
    }
    const data: unknown = await abortable(response.json(), signal)
    if (!isRecord(data)) return
    const resolveError = redactErrorText(data.error, apiKey)
    if (resolveError) {
      console.warn(`SearchApi link resolution returned error: ${resolveError}; keeping redirects`)
    }
    const results = Array.isArray(data.results) ? data.results : []
    for (const entry of results) {
      // An entry that still carries its token or an error was not resolved.
      if (
        !isRecord(entry) ||
        entry.link_token ||
        entry.error ||
        typeof entry.id !== 'string' ||
        typeof entry.link !== 'string'
      ) {
        continue
      }
      const resolvedLink = entry.link.trim()
      const candidate = pending.get(entry.id)
      if (candidate && isReadableUrl(resolvedLink)) {
        candidate.link = resolvedLink
        candidate.token = undefined
      }
    }
  } catch (error) {
    throwIfAborted(callerSignal)
    const message = redactErrorText(
      error instanceof Error ? error.message : 'Unknown error',
      apiKey,
    )
    console.warn('SearchApi link resolution failed; keeping redirects:', message)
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
    let parsed: unknown
    try {
      parsed = await abortable(response.json(), signal)
    } catch (error) {
      throwIfAborted(signal)
      // Error bodies from the edge may not be JSON. Keep their HTTP status.
      if (response.ok) throw error
      parsed = undefined
    }
    if (response.ok && !isRecord(parsed)) {
      throw new Error('unexpected response shape')
    }
    const data = isRecord(parsed) ? parsed : {}
    // Zero results is a 200 with this error, or a 200 with neither field.
    if (!response.ok || (Boolean(data.error) && data.error !== NO_RESULTS_ERROR)) {
      const detail = redactErrorText(data.error, apiKey)
      throw new SearchApiHttpError(detail || `HTTP ${response.status}`, response.status)
    }
    if (data.organic_results !== undefined && !Array.isArray(data.organic_results)) {
      throw new Error('unexpected response shape')
    }
    rows = (data.organic_results ?? []) as SearchApiResult[]
  } catch (error: unknown) {
    throwIfAborted(signal)
    if (isAbortError(error)) throw error
    const rawMessage = error instanceof Error ? error.message : 'Unknown error'
    const message = redactErrorText(rawMessage, apiKey) || 'Unknown error'
    if (error instanceof SearchApiHttpError) {
      throw new SearchApiHttpError(`SearchApi Error: ${message}`, error.status)
    }
    const reason = getSearchFailureReason(error)
    const failure = new Error(`SearchApi Error: ${message}`)
    if (reason === 'network') Object.assign(failure, { code: 'ERR_NETWORK' })
    else if (reason === 'timeout') Object.assign(failure, { code: 'ETIMEDOUT' })
    throw failure
  }

  const candidates = rows
    .flatMap<Candidate>((r) => {
      if (!isRecord(r)) return []
      const link = trimmedString(r.link)
      const snippet = trimmedString(r.snippet)
      if (!link || !isReadableUrl(link) || !snippet) return []
      const title = trimmedString(r.title)
      const domain = trimmedString(r.domain)
      const publishedAt = trimmedString(r.iso_date) ?? trimmedString(r.date)
      const token = trimmedString(r.link_token)
      return [
        {
          link,
          snippet,
          ...(title ? { title } : {}),
          ...(domain ? { domain } : {}),
          ...(publishedAt ? { publishedAt } : {}),
          ...(token ? { token } : {}),
        },
      ]
    })
    // Without a domain filter nothing is dropped later, so only the kept rows are resolved.
    .slice(0, domains.length ? undefined : maxResults)
  if (config.searchApiResolveLinks)
    await resolveRedirects(config, apiKey, candidates, options.signal)

  return candidates
    .filter(({ domain, link, token }) => {
      if (!domains.length) return true
      // A redirect hides the publisher, so its host comes from `domain`; without one it is dropped.
      return hostMatches(token ? domain : urlHost(link), domains)
    })
    .slice(0, maxResults)
    .map(({ link, snippet, title, publishedAt }) => ({
      content: snippet,
      sourceType: 'search-result' as const,
      url: link,
      ...(title ? { title } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    }))
}
