import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { inspect } from 'node:util'
import type { RuntimeConfig } from 'nuxt/schema'
import { isContextKeyError } from '../lib/core/context-search.ts'
import { createWebSearch } from '../lib/core/web-search.ts'
import { ApiKeyPool, getApiKeyPool } from '../server/utils/api-key-pool.ts'
import { createServerWebSearch } from '../server/utils/server-runtime.ts'

const sourceUrl = 'https://8.8.8.8/context-policy-fixture'
const key = 'synthetic-context-key-\'"\\value'
const result = { url: sourceUrl, description: 'Allowed public fixture' }

async function fixture() {
  let status = 200
  let body = JSON.stringify({ results: [result] })
  let stall = false
  const requests: Array<{ path: string; authorization?: string }> = []
  const responses: Response[] = []
  const server = createServer(async (request, response) => {
    let requestBody = ''
    for await (const chunk of request) requestBody += chunk
    assert.ok(JSON.parse(requestBody))
    requests.push({ path: request.url!, authorization: request.headers.authorization })
    response.writeHead(status, { 'Content-Type': 'application/json' })
    response.write(body)
    if (!stall) response.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const nativeFetch = globalThis.fetch
  const fetch: typeof nativeFetch = async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin, 'https://api.context.dev')
    assert.equal(init?.redirect, 'error')
    const response = await nativeFetch(`${origin}${url.pathname}`, init)
    responses.push(response)
    return response
  }
  return {
    requests,
    responses,
    fetch,
    search: createWebSearch({ provider: 'context', apiKey: key, fetch }),
    set(code: number, value: unknown, options: { raw?: boolean; stall?: boolean } = {}) {
      status = code
      body = options.raw ? String(value) : JSON.stringify(value)
      stall = options.stall ?? false
    },
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function privateFailure(error: unknown, status: number, isKeyError: boolean) {
  assert.ok(error instanceof Error)
  assert.equal(error.message, `Context.dev Error: HTTP ${status}`)
  assert.equal(error.cause, undefined)
  const diagnostic = `${inspect(error)}\n${JSON.stringify(error)}`
  for (const secret of [key, inspect(key), JSON.stringify(key)]) {
    assert.equal(diagnostic.includes(secret), false)
  }
  assert.equal(isContextKeyError(error), isKeyError)
  return true
}

it('native Server Mode keeps a shared Context key after five page-policy denials', async () => {
  const f = await fixture()
  const originalFetch = globalThis.fetch
  const originalCwd = process.cwd()
  const temporary = mkdtempSync(path.join(tmpdir(), 'context-policy-'))
  globalThis.fetch = f.fetch
  process.chdir(temporary)
  try {
    const search = createServerWebSearch({
      public: { webSearchProvider: 'context' },
      webSearchApiKey: key,
    } as RuntimeConfig)
    f.set(403, { error_code: 'ACCESS_POLICY_DENIED', message: key, error_data: inspect(key) })
    for (let i = 0; i < 5; i++) {
      await assert.rejects(() => search.readSource!(sourceUrl, {}), /Context.dev Error: HTTP 403/)
    }
    f.set(200, { results: [result] })
    assert.equal((await search('allowed public fixture', {}))[0]?.content, result.description)
    assert.equal(f.requests.length, 6)
    assert.ok(f.requests.every((request) => request.authorization === `Bearer ${key}`))
    assert.equal(f.requests.at(-1)?.path, '/v1/web/search')
  } finally {
    await getApiKeyPool('context', key).flush()
    globalThis.fetch = originalFetch
    process.chdir(originalCwd)
    rmSync(temporary, { recursive: true, force: true })
    await f.close()
  }
})

it('native HTTP preserves account failures, unknown-code defaults, and safe error metadata', async () => {
  const f = await fixture()
  try {
    const cases: Array<[number, unknown, boolean]> = [
      [401, { error_code: 'UNAUTHORIZED' }, true],
      [402, { error_code: 'USAGE_EXCEEDED' }, true],
      [403, { error_code: 'INSUFFICIENT_PERMISSIONS' }, true],
      [403, { error_code: 'FORBIDDEN' }, true],
      [403, { error_code: 'ACCESS_POLICY_DENIED' }, false],
      [403, { error_code: key, message: inspect(key) }, true],
      [403, { error: { error_code: 'ACCESS_POLICY_DENIED' } }, true],
      [403, { error_code: ['ACCESS_POLICY_DENIED'] }, true],
      [403, {}, true],
      [404, { error_code: 'NOT_FOUND' }, false],
      [429, { error_code: 'RATE_LIMITED' }, false],
      [500, { error_code: 'INTERNAL_ERROR' }, false],
    ]
    for (const [status, body, keyFailure] of cases) {
      f.set(status, body)
      await assert.rejects(
        () => f.search('public fixture', {}),
        (error) => privateFailure(error, status, keyFailure),
      )
      assert.equal(f.responses.at(-1)?.body?.locked, false)
    }
    for (const body of [
      '{invalid ' + key,
      JSON.stringify({ error_code: 'ACCESS_POLICY_DENIED', message: 'x'.repeat(16000) }),
    ]) {
      f.set(403, body, { raw: true })
      await assert.rejects(
        () => f.search('public fixture', {}),
        (error) => privateFailure(error, 403, true),
      )
      assert.equal(f.responses.at(-1)?.body?.locked, false)
    }
  } finally {
    await f.close()
  }
})

it('native key pools still cool down authentication and credit failures and rotate usable keys', async () => {
  const f = await fixture()
  const temporary = mkdtempSync(path.join(tmpdir(), 'context-account-'))
  try {
    for (const [status, code] of [
      [401, 'UNAUTHORIZED'],
      [402, 'USAGE_EXCEEDED'],
      [403, 'INSUFFICIENT_PERMISSIONS'],
    ] as const) {
      const pool = new ApiKeyPool([key], `context-${status}`, temporary)
      f.set(status, { error_code: code, message: inspect(key) })
      for (let i = 0; i < 5; i++) {
        await assert.rejects(
          () =>
            pool.withKey(() => f.search('public fixture', {}), {
              label: 'Context.dev',
              isKeyError: isContextKeyError,
            }),
          (error) => privateFailure(error, status, true),
        )
      }
      const count = f.requests.length
      await assert.rejects(
        () =>
          pool.withKey(() => f.search('public fixture', {}), {
            label: 'Context.dev',
            isKeyError: isContextKeyError,
          }),
        /No active Context.dev API keys/,
      )
      assert.equal(f.requests.length, count)
      await pool.flush()
    }
    const pool = new ApiKeyPool(['one', 'two'], 'context-rotation', temporary)
    f.set(200, { results: [result] })
    for (let i = 0; i < 2; i++) {
      await pool.withKey(
        (apiKey) =>
          createWebSearch({ provider: 'context', apiKey, fetch: f.fetch })('public fixture', {}),
        {
          label: 'Context.dev',
          isKeyError: isContextKeyError,
        },
      )
    }
    assert.deepEqual(
      f.requests.slice(-2).map((request) => request.authorization),
      ['Bearer one', 'Bearer two'],
    )
    await pool.flush()
  } finally {
    rmSync(temporary, { recursive: true, force: true })
    await f.close()
  }
})

it('native error-body cancellation stays private and does not turn a page denial into success', async () => {
  const f = await fixture()
  try {
    f.set(403, '{"error_code":', { raw: true, stall: true })
    const signal = AbortSignal.timeout(40)
    await assert.rejects(
      () => f.search('public fixture', { signal }),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.equal(error.name, 'TimeoutError')
        assert.equal(error.cause, undefined)
        assert.equal(inspect(error).includes(key), false)
        assert.equal(isContextKeyError(error), false)
        return true
      },
    )
    assert.equal(f.responses.at(-1)?.body?.locked, false)
  } finally {
    await f.close()
  }
})
