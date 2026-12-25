import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { getSearchFailureReason } from '../shared/utils/search-failure.ts'
import type { RuntimeConfig } from 'nuxt/schema'
import { testSearchConnection } from '../app/utils/provider-connection-test.ts'
import { runSearchWorker } from '../lib/agent/workers.ts'
import { buildAgentBlackboardContext } from '../lib/agent/prompts.ts'
import { createResearchBlackboard } from '../lib/core/research-blackboard.ts'
import { isContextKeyError } from '../lib/core/context-search.ts'
import { createWebSearch } from '../lib/core/web-search.ts'
import { getApiKeyPool } from '../server/utils/api-key-pool.ts'
import { createServerWebSearch } from '../server/utils/server-runtime.ts'
import { agentTurnRequestSchema } from '../shared/utils/agent-api.ts'

const sourceUrl = 'https://8.8.8.8/article'
const row = {
  url: sourceUrl,
  title: 'Source',
  highlights: { code: 'SUCCESS', highlights: ['Evidence'] },
}
type Request = { path: string; body: Record<string, any>; authorization?: string }

// Exercise the native provider callers and fetch serialization over real HTTP; payloads are fixtures.
async function fixture() {
  const requests: Request[] = []
  let reply: unknown = { results: [row] }
  let status = 200
  let delay = 0
  const server = createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    requests.push({
      path: request.url!,
      body: JSON.parse(text),
      authorization: request.headers.authorization,
    })
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
    response.writeHead(status, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(reply))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const nativeFetch = globalThis.fetch
  const fetch: typeof nativeFetch = (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin, 'https://api.context.dev')
    assert.equal(init?.redirect, 'error')
    return nativeFetch(`${origin}${url.pathname}`, init)
  }
  return {
    requests,
    fetch,
    search: createWebSearch({ provider: 'context', apiKey: ' fixture-key ', fetch }),
    set(value: unknown, code = 200, wait = 0) {
      reply = value
      status = code
      delay = wait
    },
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

it('Context native search sends Highlights and supported filters, and reports unsupported dates/news', async () => {
  const f = await fixture()
  try {
    for (const [timeRange, freshness] of [
      ['day', 'last_24_hours'],
      ['week', 'last_week'],
      ['month', 'last_month'],
      ['year', 'last_year'],
    ] as const) {
      const notices: unknown[] = []
      const results = await f.search('  official evidence  ', {
        timeRange,
        includeDomains: ['example.com'],
        lang: '  zh  ',
        intent: 'news',
        onNotice: (value) => notices.push(value),
        maxResults: 2,
      })
      assert.equal(results[0]?.content, 'Evidence')
      assert.deepEqual(f.requests.at(-1), {
        path: '/v1/web/search',
        authorization: 'Bearer fixture-key',
        body: {
          query: 'official evidence',
          numResults: 2,
          highlightsOptions: { enabled: true, maxCharacters: 1000 },
          freshness,
          includeDomains: ['example.com'],
          languages: ['zh'],
        },
      })
      assert.deepEqual(notices, [['news']])
    }
    const notices: unknown[] = []
    await f.search('evidence', {
      timeRange: 'month',
      startDate: '2026-01-01',
      endDate: '2026-02-01',
      intent: 'news',
      onNotice: (value) => notices.push(value),
    })
    assert.deepEqual(notices, [['news', 'time']])
    assert.equal('freshness' in f.requests.at(-1)!.body, false)
    assert.equal('startDate' in f.requests.at(-1)!.body, false)
    assert.equal('endDate' in f.requests.at(-1)!.body, false)
  } finally {
    await f.close()
  }
})

it('Context native search keeps usable rows after malformed neighbors and uses plain multilingual descriptions', async () => {
  const f = await fixture()
  try {
    f.set({
      results: [
        null,
        [],
        42,
        { url: 'javascript:alert(1)', description: 'unsafe' },
        { url: ' ' + sourceUrl + ' ', title: '   ', description: '没有标题也可使用' },
        {
          url: sourceUrl + '?future',
          title: 42,
          highlights: { code: 'FUTURE_STATUS' },
          description: '普通描述',
        },
        {
          url: sourceUrl + '?broken',
          highlights: { code: 'SUCCESS', highlights: [42] },
          description: '可用描述',
        },
        { url: sourceUrl + '?empty', highlights: { code: 'SUCCESS', highlights: [] } },
        row,
      ],
    })
    assert.deepEqual(await f.search('来源', { maxResults: 5 }), [
      {
        url: sourceUrl,
        content: '没有标题也可使用',
        sourceType: 'search-result',
      },
      {
        url: sourceUrl + '?future',
        content: '普通描述',
        sourceType: 'search-result',
      },
      {
        url: sourceUrl + '?broken',
        content: '可用描述',
        sourceType: 'search-result',
      },
      {
        url: row.url,
        title: row.title,
        content: 'Evidence',
        sourceType: 'search-result',
      },
    ])
    f.set({ partial: true, results: [null, row] })
    assert.equal((await f.search('evidence', {}))[0]?.content, 'Evidence')
    for (const payload of [{ results: null }]) {
      f.set(payload)
      await assert.rejects(() => f.search('evidence', {}), /incomplete|invalid/)
    }
  } finally {
    await f.close()
  }
})

it('Context native page reads reject unreadable final URLs and never turn failed or partial pages into evidence', async () => {
  const f = await fixture()
  try {
    for (const returnedUrl of [undefined, null, '', '   ', 'https://example.com/final']) {
      f.set({ url: returnedUrl, markdown: { success: true, data: '# Full page' } })
      const trimmed = typeof returnedUrl === 'string' ? returnedUrl.trim() : ''
      assert.deepEqual(await f.search.readSource!(sourceUrl, {}), {
        url: sourceUrl,
        finalUrl: trimmed || sourceUrl,
        content: '# Full page',
        sourceType: 'page',
      })
      assert.deepEqual(f.requests.at(-1)!.body, {
        url: sourceUrl,
        formats: { markdown: true },
        sharedParams: { mainContentOnly: true },
        timeoutOpts: { milliseconds: 15000, behavior: 'fail' },
      })
    }
    for (const badFinalUrl of [
      42,
      'javascript:alert(1)',
      'file:///etc/passwd',
      'https://user:pass@example.com/secret',
    ]) {
      f.set({ url: badFinalUrl, markdown: { success: true, data: '# Full page' } })
      assert.equal(await f.search.readSource!(sourceUrl, {}), undefined)
    }
    for (const payload of [
      { isPartial: true, markdown: { success: true, data: '# Partial' } },
      { markdown: { success: false, data: 'failed' } },
      { markdown: { success: true, data: '  ' } },
      { markdown: { success: true, data: 42 } },
    ]) {
      f.set(payload)
      assert.equal(await f.search.readSource!(sourceUrl, {}), undefined)
    }
    const count = f.requests.length
    assert.equal(await f.search.readSource!('javascript:alert(1)', {}), undefined)
    assert.equal(f.requests.length, count)
  } finally {
    await f.close()
  }
})

it('Context native HTTP failures keep status-only errors and distinguish invalid keys from page/rate failures', async () => {
  const f = await fixture()
  try {
    for (const status of [401, 402, 403, 408, 429, 500]) {
      f.set({ error: 'Bearer fixture-key', detail: "escaped \\'fixture-key\\'" }, status)
      for (const call of [
        () => f.search('evidence', {}),
        () => f.search.readSource!(sourceUrl, {}),
      ]) {
        await assert.rejects(call, (error: Error) => {
          assert.equal(error.message, `Context.dev Error: HTTP ${status}`)
          assert.equal(error.cause, undefined)
          assert.equal(isContextKeyError(error), [401, 402, 403].includes(status))
          return true
        })
      }
    }
  } finally {
    await f.close()
  }
})

it('Context native search/read honor caller aborts and deadlines over HTTP', async () => {
  const f = await fixture()
  try {
    f.set({ results: [row] }, 200, 100)
    for (const operation of [
      f.search.bind(null, 'evidence'),
      f.search.readSource!.bind(null, sourceUrl),
    ]) {
      const controller = new AbortController()
      const pending = operation({ signal: controller.signal })
      setTimeout(() => controller.abort(), 10)
      await assert.rejects(() => pending, { name: 'AbortError' })
      await assert.rejects(() => operation({ signal: AbortSignal.timeout(10) }), {
        name: 'TimeoutError',
      })
    }
  } finally {
    await f.close()
  }
})

it('Context validates whole Unicode queries without silent truncation and exposes a recoverable native worker error', async () => {
  const f = await fixture()
  try {
    for (const query of ['x'.repeat(500), '😀'.repeat(500)]) {
      await f.search(query, {})
      assert.equal(f.requests.at(-1)!.body.query, query)
    }
    const count = f.requests.length
    for (const query of ['', ' ', 'x'.repeat(501)])
      await assert.rejects(() => f.search(query, {}), /1–500/)
    assert.equal(f.requests.length, count)
    const events = []
    for await (const event of runSearchWorker(
      {
        nodeId: '0-0',
        parentNodeId: '0',
        rootQuery: 'evidence',
        language: 'en',
        plan: { query: 'x'.repeat(501), researchGoal: 'Find evidence' },
        scopeConstraints: { searchConstraints: {}, scopeNotes: [], excludeDomains: [], version: 0 },
        coveredSourceHashes: {},
        attemptedReadUrls: [],
        remainingReads: 0,
      },
      { aiConfig: { provider: 'openai-compatible', model: 'unused' }, webSearchFunction: f.search },
    ))
      events.push(event)
    const failure = events.find((event) => event.type === 'worker_error')
    assert.equal(failure!.message, 'The search provider request failed.')
    assert.equal(events.at(-1)?.type, 'worker_complete')
    assert.equal(f.requests.length, count)
  } finally {
    await f.close()
  }
})

it('Context remains accepted in server turn metadata but client connection testing is unsupported without network', async () => {
  const f = await fixture()
  try {
    const result = await testSearchConnection(
      { provider: 'context', apiKey: 'fixture-key' },
      new AbortController().signal,
      f.fetch,
    )
    assert.deepEqual(result, { ok: false, code: 'unsupported', status: undefined })
    assert.equal(f.requests.length, 0)
    const parsed = agentTurnRequestSchema.parse({
      messages: [
        {
          role: 'user',
          kind: 'initial',
          id: 'm1',
          content: 'Evidence',
          createdAt: '2026-12-09T12:00:00Z',
        },
      ],
      blackboard: buildAgentBlackboardContext(
        createResearchBlackboard({ rootQuery: 'Evidence' }).serialize(),
      ),
      availability: {
        canSearch: true,
        canRead: true,
        canWriteReport: true,
        canPatchReport: false,
        canAskUser: true,
        canUpdatePlan: true,
      },
      language: 'en',
      searchProvider: 'context',
    })
    assert.equal(parsed.searchProvider, 'context')
  } finally {
    await f.close()
  }
})

it('Context native server entrypoint rotates keys, enforces SSRF guards, ignores apiBase, and disables only key failures', async () => {
  const f = await fixture()
  const originalFetch = globalThis.fetch
  const originalCwd = process.cwd()
  const temporary = mkdtempSync(path.join(tmpdir(), 'context-http-'))
  const rawKeys = 'key-one,key-two'
  globalThis.fetch = f.fetch
  process.chdir(temporary)
  try {
    const missing = createServerWebSearch({
      public: { webSearchProvider: 'context' },
    } as RuntimeConfig)
    const beforeMissing = f.requests.length
    await assert.rejects(
      () => missing('evidence', {}),
      /NUXT_WEB_SEARCH_API_KEY environment variable not set/,
    )
    await assert.rejects(
      () => missing.readSource!(sourceUrl, {}),
      /NUXT_WEB_SEARCH_API_KEY environment variable not set/,
    )
    assert.equal(f.requests.length, beforeMissing)

    const search = createServerWebSearch({
      public: { webSearchProvider: 'context' },
      webSearchApiKey: rawKeys,
      webSearchApiBase: 'https://untrusted.example.com/v1',
    } as RuntimeConfig)

    const beforeGuard = f.requests.length
    await assert.rejects(() => search.readSource!('https://127.0.0.1/', {}), {
      name: 'SsrfBlockedError',
    })
    assert.equal(f.requests.length, beforeGuard)
    f.set({ url: 'https://192.168.1.1/', markdown: { success: true, data: '# Private' } })
    await assert.rejects(() => search.readSource!(sourceUrl, {}), {
      name: 'SsrfBlockedError',
    })
    assert.equal(f.requests.length, beforeGuard + 1)

    for (const status of [429, 500]) {
      f.set({ error: 'provider payload' }, status)
      for (let count = 0; count < 12; count++) {
        await assert.rejects(() => search('evidence', {}), /HTTP/)
      }
    }
    f.set({ results: [row] })
    await search('evidence', {})
    await search('evidence', {})
    assert.deepEqual(
      f.requests.slice(-2).map(({ authorization }) => authorization),
      ['Bearer key-two', 'Bearer key-one'],
    )

    for (const status of [429, 500]) {
      f.set({ error: 'provider payload' }, status)
      for (let count = 0; count < 12; count++) {
        await assert.rejects(() => search.readSource!(sourceUrl, {}), /HTTP/)
      }
    }
    f.set({ error_code: 'ACCESS_POLICY_DENIED' }, 403)
    for (let count = 0; count < 12; count++) {
      await assert.rejects(() => search.readSource!(sourceUrl, {}), /HTTP 403/)
    }
    f.set({ url: sourceUrl, markdown: { success: true, data: '# Evidence' } })
    await search.readSource!(sourceUrl, {})
    await search.readSource!(sourceUrl, {})
    assert.deepEqual(
      f.requests.slice(-2).map(({ authorization }) => authorization),
      ['Bearer key-two', 'Bearer key-one'],
    )
    f.set({ url: sourceUrl, markdown: { success: true, data: '# Evidence' } }, 200, 100)
    await assert.rejects(() => search.readSource!(sourceUrl, { signal: AbortSignal.timeout(10) }), {
      name: 'TimeoutError',
    })
    // 5 search key failures leave both keys active (2–3 errors each),
    // and 5 readSource key failures tip both keys into cooldown.
    for (const status of [401, 402, 403, 401, 402]) {
      f.set({ error: 'provider payload' }, status)
      await assert.rejects(() => search('evidence', {}), /HTTP/)
    }
    for (const status of [403, 401, 402, 403, 401]) {
      f.set({ error: 'provider payload' }, status)
      await assert.rejects(() => search.readSource!(sourceUrl, {}), /HTTP/)
    }
    const count = f.requests.length
    await assert.rejects(() => search('evidence', {}), /No active Context.dev API keys/)
    await assert.rejects(() => search.readSource!(sourceUrl, {}), /No active Context.dev API keys/)
    assert.equal(f.requests.length, count)
  } finally {
    await getApiKeyPool('context', rawKeys).flush()
    globalThis.fetch = originalFetch
    process.chdir(originalCwd)
    rmSync(temporary, { recursive: true, force: true })
    await f.close()
  }
})

it('Context clamps native result counts, rejects invalid key characters, and preserves safe transport classifications without credentials', async () => {
  const f = await fixture()
  try {
    for (const [requested, expected] of [
      [0, 1],
      [-4, 1],
      [1.8, 1],
      [NaN, 5],
      [Infinity, 5],
      [200, 100],
    ]) {
      await f.search('evidence', { maxResults: requested })
      assert.equal(f.requests.at(-1)!.body.numResults, expected)
    }

    const beforeBadKey = f.requests.length
    for (const badKey of ['key with space', 'key\nline', '“smart-quotes”']) {
      const badSearch = createWebSearch({ provider: 'context', apiKey: badKey, fetch: f.fetch })
      await assert.rejects(() => badSearch('evidence', {}), /invalid characters/)
      await assert.rejects(() => badSearch.readSource!(sourceUrl, {}), /invalid characters/)
    }
    assert.equal(f.requests.length, beforeBadKey)

    const secret = 'synthetic-context-secret-"quoted"'
    for (const [code, reason] of [
      ['ENOTFOUND', 'network'],
      ['ECONNREFUSED', 'network'],
      ['UND_ERR_CONNECT_TIMEOUT', 'timeout'],
      ['UND_ERR_BODY_TIMEOUT', 'timeout'],
      ['untrusted-code-' + secret, undefined],
    ] as const) {
      const failure = Object.assign(new TypeError('Bearer ' + secret), {
        cause: Object.assign(new Error(JSON.stringify(secret)), { code }),
      })
      const search = createWebSearch({
        provider: 'context',
        apiKey: secret,
        fetch: async () => {
          throw failure
        },
      })
      for (const operation of [
        () => search('evidence', {}),
        () => search.readSource!(sourceUrl, {}),
      ]) {
        await assert.rejects(operation, (error: Error) => {
          assert.equal(getSearchFailureReason(error), reason)
          assert.equal(error.cause, undefined)
          assert.equal(JSON.stringify(error).includes(secret), false)
          assert.equal(error.stack?.includes(secret), false)
          assert.equal(String(error).includes(secret), false)
          return true
        })
      }
    }
  } finally {
    await f.close()
  }
})
