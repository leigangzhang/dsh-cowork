import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LIVE_BUDGET_DEFAULTS,
  LIVE_PROVIDER_CONCURRENCY,
  appendLiveFailureSummary,
  budgetMessage,
  liveBudgetConfig,
  liveFailureMessage,
  providerQuotaMessage,
  startLiveBudgetProxy,
} from '../e2e/support/live-budget.mjs'

/**
 * Guards for the CI-side live budget proxy.
 *
 * The live lane spends real provider money; these tests use a local fake
 * provider to prove the proxy counts requests and provider-reported tokens,
 * aborts on the request/token/concurrency limits with the exact budget line,
 * and rewrites balance errors into the top-up message.
 */

function sseResponse({ input = 10, output = 3, cacheRead = 5, cacheWrite = 2 } = {}) {
  return [
    `event: message_start\ndata: ${JSON.stringify({
      type: 'message_start',
      message: { usage: { input_tokens: input, output_tokens: 0, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite } },
    })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: output } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
  ].join('')
}

async function startFakeProvider(handler) {
  const server = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk) => { body += chunk })
    request.on('end', () => { void handler(request, response, body) })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.()
      server.close(() => resolve())
    }),
  }
}

function config(overrides = {}) {
  return { maxRequests: 5, maxTokens: 100, maxRetries: 1, maxConcurrency: 1, ...overrides }
}

async function post(proxy, body = '{}') {
  return fetch(`${proxy.origin}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'test-key' },
    body,
  })
}

test('the live budget defaults are about twice the recorded full run and stay configurable', () => {
  assert.deepEqual(liveBudgetConfig({}), {
    maxRequests: LIVE_BUDGET_DEFAULTS.maxRequests,
    maxTokens: LIVE_BUDGET_DEFAULTS.maxTokens,
    maxRetries: LIVE_BUDGET_DEFAULTS.maxRetries,
    maxConcurrency: LIVE_PROVIDER_CONCURRENCY,
  })
  assert.equal(LIVE_BUDGET_DEFAULTS.maxRequests, 110)
  assert.equal(LIVE_BUDGET_DEFAULTS.maxTokens, 2_200_000)
  assert.equal(LIVE_PROVIDER_CONCURRENCY, 1)
  assert.deepEqual(liveBudgetConfig({ LIVE_MAX_REQUESTS: '3', LIVE_MAX_TOKENS: '99', LIVE_MAX_RETRIES: '2' }), {
    maxRequests: 3,
    maxTokens: 99,
    maxRetries: 2,
    maxConcurrency: 1,
  })
  assert.throws(() => liveBudgetConfig({ LIVE_MAX_REQUESTS: '0' }), /LIVE_MAX_REQUESTS must be a positive integer/u)
  assert.throws(() => liveBudgetConfig({ LIVE_MAX_TOKENS: 'many' }), /LIVE_MAX_TOKENS must be a positive integer/u)
})

test('budget, balance, and top-up messages are explicit and the summary receives them', async () => {
  assert.equal(budgetMessage(3, 42), 'hit the live budget: 3 requests / 42 tokens')
  const quota = providerQuotaMessage({ status: 402, body: '{"error":{"message":"Insufficient Balance"}}' })
  assert.match(quota, /请为 CI 账号充值/u)
  assert.match(quota, /Insufficient Balance/u)
  assert.equal(providerQuotaMessage({ status: 500, body: 'internal error' }), null)
  assert.match(providerQuotaMessage({ status: 400, body: '{"error":{"message":"quota exceeded"}}' }), /请为 CI 账号充值/u)
  assert.match(liveFailureMessage(new Error('insufficient balance')), /请为 CI 账号充值/u)
  assert.equal(
    liveFailureMessage(new Error('hit the live budget: 3 requests / 42 tokens')),
    'hit the live budget: 3 requests / 42 tokens',
  )
  const directory = await mkdtemp(join(tmpdir(), 'live-budget-summary-'))
  try {
    const summary = join(directory, 'summary.md')
    assert.equal(appendLiveFailureSummary(summary, 'hit the live budget: 3 requests / 42 tokens'), true)
    assert.match(await readFile(summary, 'utf8'), /❌ failed\n\n- hit the live budget: 3 requests \/ 42 tokens/u)
    assert.equal(appendLiveFailureSummary(undefined, 'x'), false)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('the proxy counts requests and provider-reported tokens across the run', async () => {
  const provider = await startFakeProvider((request, response) => {
    assert.equal(request.headers['x-api-key'], 'test-key')
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(sseResponse())
  })
  const proxy = await startLiveBudgetProxy({ config: config(), targetBaseURL: provider.url })
  try {
    for (let index = 0; index < 2; index += 1) {
      const response = await post(proxy)
      assert.equal(response.status, 200)
      assert.match(await response.text(), /message_stop/u)
    }
    const snapshot = proxy.snapshot()
    assert.equal(snapshot.requests, 2)
    assert.equal(snapshot.tokens, 40)
    assert.deepEqual(snapshot.tokensDetail, {
      uncachedInputTokens: 20,
      outputTokens: 6,
      cacheReadTokens: 10,
      cacheWriteTokens: 4,
    })
    assert.doesNotThrow(() => proxy.assertWithin())
  } finally {
    await proxy.close()
    await provider.close()
  }
})

test('exceeding the request limit aborts with the exact budget line and never forwards more', async () => {
  let forwarded = 0
  const provider = await startFakeProvider((_request, response) => {
    forwarded += 1
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(sseResponse())
  })
  const proxy = await startLiveBudgetProxy({ config: config({ maxRequests: 1 }), targetBaseURL: provider.url })
  try {
    const first = await post(proxy)
    assert.equal(first.status, 200)
    await first.text()
    const second = await post(proxy)
    assert.equal(second.status, 402)
    const body = await second.json()
    assert.match(body.error.message, /hit the live budget: 2 requests \/ 20 tokens/u)
    assert.equal(forwarded, 1)
    assert.equal(proxy.snapshot().exceeded.reason, 'requests')
    assert.throws(() => proxy.assertWithin(), /hit the live budget: 2 requests \/ 20 tokens/u)
    const third = await post(proxy)
    assert.equal(third.status, 402)
    assert.equal(forwarded, 1)
  } finally {
    await proxy.close()
    await provider.close()
  }
})

test('exceeding the token limit aborts the stream and marks the run over budget', async () => {
  const provider = await startFakeProvider((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(sseResponse({ input: 10, cacheRead: 5, cacheWrite: 2, output: 3 }))
  })
  const proxy = await startLiveBudgetProxy({ config: config({ maxTokens: 18 }), targetBaseURL: provider.url })
  try {
    try {
      const response = await post(proxy)
      await response.text()
    } catch {
      // Aborting the stream closes the client connection; the snapshot below is the assertion.
    }
    const snapshot = proxy.snapshot()
    assert.equal(snapshot.exceeded?.reason, 'tokens')
    assert.ok(snapshot.tokens >= 20, `expected >= 20 tokens, got ${String(snapshot.tokens)}`)
    assert.throws(() => proxy.assertWithin(), /hit the live budget: \d+ requests \/ 20 tokens/u)
    const next = await post(proxy)
    assert.equal(next.status, 402)
  } finally {
    await proxy.close()
    await provider.close()
  }
})

test('provider concurrency is fixed at one and a second in-flight request is stopped', async () => {
  let providerCalls = 0
  let releaseFirst
  let markFirstStarted
  const firstStarted = new Promise((resolve) => { markFirstStarted = resolve })
  const provider = await startFakeProvider(async (_request, response) => {
    providerCalls += 1
    if (providerCalls === 1) {
      markFirstStarted()
      await new Promise((resolve) => { releaseFirst = resolve })
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(sseResponse())
  })
  const proxy = await startLiveBudgetProxy({ config: config(), targetBaseURL: provider.url })
  try {
    const first = post(proxy)
    await firstStarted
    const second = await post(proxy)
    assert.equal(second.status, 402)
    assert.match((await second.json()).error.message, /hit the live budget: 2 requests \/ 0 tokens/u)
    assert.equal(providerCalls, 1)
    releaseFirst()
    assert.equal((await first).status, 200)
    assert.equal(proxy.snapshot().exceeded?.reason, 'concurrency')
    assert.throws(() => proxy.assertWithin(), /hit the live budget: 2 requests \/ 0 tokens/u)
  } finally {
    await proxy.close()
    await provider.close()
  }
})

test('a provider balance error becomes the top-up message instead of a raw HTTP failure', async () => {
  const provider = await startFakeProvider((_request, response) => {
    response.writeHead(402, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ type: 'error', error: { type: 'insufficient_balance', message: 'Insufficient Balance' } }))
  })
  const proxy = await startLiveBudgetProxy({ config: config(), targetBaseURL: provider.url })
  try {
    const response = await post(proxy)
    assert.equal(response.status, 402)
    const body = await response.json()
    assert.match(body.error.message, /请为 CI 账号充值/u)
    assert.match(body.error.message, /Insufficient Balance/u)
    assert.match(proxy.snapshot().quotaMessage, /请为 CI 账号充值/u)
  } finally {
    await proxy.close()
    await provider.close()
  }
})
