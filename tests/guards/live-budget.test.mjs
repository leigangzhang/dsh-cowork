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
  parseBufferedUsage,
  providerQuotaMessage,
  startLiveBudgetProxy,
} from '../../scripts/lib/live-budget.mjs'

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

test('a provider balance error is terminal: later requests are rejected and the run fails with the top-up hint', async () => {
  let forwarded = 0
  const provider = await startFakeProvider((_request, response) => {
    forwarded += 1
    response.writeHead(402, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ type: 'error', error: { type: 'insufficient_balance', message: 'Insufficient Balance' } }))
  })
  const proxy = await startLiveBudgetProxy({ config: config(), targetBaseURL: provider.url })
  try {
    const first = await post(proxy)
    assert.equal(first.status, 402)
    assert.match((await first.json()).error.message, /请为 CI 账号充值/u)
    const snapshot = proxy.snapshot()
    assert.equal(snapshot.exceeded?.reason, 'quota')
    assert.match(snapshot.exceeded?.message, /请为 CI 账号充值/u)
    assert.match(snapshot.quotaMessage, /请为 CI 账号充值/u)
    assert.throws(() => proxy.assertWithin(), /请为 CI 账号充值/u)
    const second = await post(proxy)
    assert.equal(second.status, 402)
    assert.match((await second.json()).error.message, /请为 CI 账号充值/u)
    assert.equal(forwarded, 1, 'a request after a quota failure must not reach the provider')
  } finally {
    await proxy.close()
    await provider.close()
  }
})

test('a non-SSE 200 response meters its usage and fails closed when usage is missing or invalid', async () => {
  assert.deepEqual(parseBufferedUsage(JSON.stringify({ usage: { input_tokens: 4, output_tokens: 2 } })), {
    uncachedInputTokens: 4,
    outputTokens: 2,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  })
  assert.equal(parseBufferedUsage('{not json'), null)
  assert.equal(parseBufferedUsage(JSON.stringify({ ok: true })), null)
  assert.equal(parseBufferedUsage(JSON.stringify({ usage: { input_tokens: 'many' } })), null)

  const metered = await startFakeProvider((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ type: 'message', usage: { input_tokens: 7, output_tokens: 2, cache_read_input_tokens: 1 } }))
  })
  const meteredProxy = await startLiveBudgetProxy({ config: config(), targetBaseURL: metered.url })
  try {
    const response = await post(meteredProxy)
    assert.equal(response.status, 200)
    assert.match(await response.text(), /"type":"message"/u)
    const snapshot = meteredProxy.snapshot()
    assert.equal(snapshot.tokens, 10)
    assert.equal(snapshot.exceeded, null)
    assert.doesNotThrow(() => meteredProxy.assertWithin())
  } finally {
    await meteredProxy.close()
    await metered.close()
  }

  let unmeteredForwarded = 0
  const unmetered = await startFakeProvider((_request, response) => {
    unmeteredForwarded += 1
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ ok: true }))
  })
  const unmeteredProxy = await startLiveBudgetProxy({ config: config(), targetBaseURL: unmetered.url })
  try {
    const response = await post(unmeteredProxy)
    assert.equal(response.status, 502)
    assert.match((await response.json()).error.message, /without parseable token usage/u)
    assert.equal(unmeteredProxy.snapshot().exceeded?.reason, 'usage')
    assert.throws(() => unmeteredProxy.assertWithin(), /without parseable token usage/u)
    const second = await post(unmeteredProxy)
    assert.equal(second.status, 402)
    assert.equal(unmeteredForwarded, 1, 'an unmetered 200 response must not be forwarded and later requests stay rejected')
  } finally {
    await unmeteredProxy.close()
    await unmetered.close()
  }
})

test('a non-SSE 200 response over the token limit is rejected and marks the run over budget', async () => {
  const provider = await startFakeProvider((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ usage: { input_tokens: 120, output_tokens: 1 } }))
  })
  const proxy = await startLiveBudgetProxy({ config: config({ maxTokens: 100 }), targetBaseURL: provider.url })
  try {
    const response = await post(proxy)
    assert.equal(response.status, 402)
    assert.match((await response.json()).error.message, /hit the live budget: 1 requests \/ 121 tokens/u)
    assert.equal(proxy.snapshot().exceeded?.reason, 'tokens')
    assert.throws(() => proxy.assertWithin(), /hit the live budget: 1 requests \/ 121 tokens/u)
  } finally {
    await proxy.close()
    await provider.close()
  }
})

test('buffered usage enforcement applies only to the Messages generation endpoint', async () => {
  const provider = await startFakeProvider((request, response) => {
    assert.match(request.url, /\/v1\/messages\/count_tokens$/u)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ input_tokens: 12 }))
  })
  const proxy = await startLiveBudgetProxy({ config: config(), targetBaseURL: provider.url })
  try {
    const response = await fetch(`${proxy.origin}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'test-key' },
      body: '{}',
    })
    assert.equal(response.status, 200)
    assert.match(await response.text(), /"input_tokens":12/u)
    assert.equal(proxy.snapshot().exceeded, null)
    assert.doesNotThrow(() => proxy.assertWithin())
  } finally {
    await proxy.close()
    await provider.close()
  }
})

test('SSE usage enforcement applies only to the Messages generation endpoint', async () => {
  const provider = await startFakeProvider((request, response) => {
    assert.match(request.url, /\/v1\/messages\/count_tokens$/u)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end([
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: {} })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ].join(''))
  })
  const proxy = await startLiveBudgetProxy({ config: config(), targetBaseURL: provider.url })
  try {
    const response = await fetch(`${proxy.origin}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'test-key' },
      body: '{}',
    })
    assert.equal(response.status, 200)
    assert.match(await response.text(), /message_stop/u)
    assert.equal(proxy.snapshot().exceeded, null, 'an SSE non-generation endpoint must not fail closed for missing usage')
    assert.doesNotThrow(() => proxy.assertWithin())
  } finally {
    await proxy.close()
    await provider.close()
  }
})

test('an SSE 200 stream without usage frames fails closed', async () => {
  let forwarded = 0
  const provider = await startFakeProvider((_request, response) => {
    forwarded += 1
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end([
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: {} })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ].join(''))
  })
  const proxy = await startLiveBudgetProxy({ config: config(), targetBaseURL: provider.url })
  try {
    try {
      const response = await post(proxy)
      await response.text()
    } catch {
      // Destroying the stream closes the client connection; the snapshot below is the assertion.
    }
    const snapshot = proxy.snapshot()
    assert.equal(snapshot.exceeded?.reason, 'usage')
    assert.match(snapshot.exceeded?.message, /SSE stream without token usage/u)
    assert.throws(() => proxy.assertWithin(), /SSE stream without token usage/u)
    const next = await post(proxy)
    assert.equal(next.status, 402)
    assert.equal(forwarded, 1, 'a later request must not reach the provider after an unmetered SSE stream')
  } finally {
    await proxy.close()
    await provider.close()
  }
})

test('completing an SSE stream releases the concurrency slot even while the upstream connection stays open', async () => {
  let providerCalls = 0
  let activeGenerations = 0
  let maxConcurrent = 0
  const provider = await startFakeProvider(async (_request, response) => {
    providerCalls += 1
    activeGenerations += 1
    maxConcurrent = Math.max(maxConcurrent, activeGenerations)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write(sseResponse())
    activeGenerations -= 1
    // Leave the connection open after the complete stream, as the provider did
    // when the host opened its next request before the upstream reader finished.
    await new Promise((resolve) => { response.once('close', resolve) })
  })
  const proxy = await startLiveBudgetProxy({ config: config(), targetBaseURL: provider.url })
  try {
    const first = await post(proxy)
    assert.equal(first.status, 200)
    const reader = first.body.getReader()
    const decoder = new TextDecoder()
    let text = ''
    while (!text.includes('message_stop')) {
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
    }
    assert.match(text, /message_stop/u, 'the first stream must deliver message_stop before the second request')

    const second = await post(proxy)
    assert.equal(second.status, 200, 'the second request must not be rejected as concurrency')
    assert.match(await second.text(), /message_stop/u)
    assert.equal(providerCalls, 2)
    assert.ok(maxConcurrent <= 1, `provider observed ${String(maxConcurrent)} simultaneous generations`)
  } finally {
    await proxy.close()
    await provider.close()
  }
})

test('the proxy trace records request summaries without bodies or headers and names the overlapping pair', async () => {
  let markFirstStarted
  let releaseFirst
  const firstStarted = new Promise((resolve) => { markFirstStarted = resolve })
  const provider = await startFakeProvider(async (_request, response) => {
    markFirstStarted()
    await new Promise((resolve) => { releaseFirst = resolve })
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1 } }))
  })
  const proxy = await startLiveBudgetProxy({ config: config(), targetBaseURL: provider.url })
  try {
    const first = fetch(`${proxy.origin}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'secret-header-key' },
      body: JSON.stringify({ model: 'deepseek-flash', stream: true, messages: [{ role: 'user', content: 'SECRET_PROMPT' }] }),
    })
    first.catch(() => {})
    await firstStarted
    const second = await fetch(`${proxy.origin}/v1/messages?trace=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'secret-header-key' },
      body: JSON.stringify({ model: 'deepseek-pro', stream: false, messages: [{ role: 'user', content: 'SECRET_PROMPT' }] }),
    })
    assert.equal(second.status, 402)
    assert.match((await second.json()).error.message, /hit the live budget: 2 requests \/ 0 tokens \(concurrency\)/u)
    const snapshot = proxy.snapshot()
    assert.deepEqual(snapshot.trace.map((entry) => ({
      seq: entry.seq,
      method: entry.method,
      path: entry.path,
      model: entry.model,
      stream: entry.stream,
      activeAtEntry: entry.activeAtEntry,
    })), [
      { seq: 1, method: 'POST', path: '/v1/messages', model: 'deepseek-flash', stream: true, activeAtEntry: 0 },
      { seq: 2, method: 'POST', path: '/v1/messages', model: 'deepseek-pro', stream: false, activeAtEntry: 1 },
    ])
    assert.equal(snapshot.trace[1].endReason, 'rejected:concurrency')
    assert.deepEqual(snapshot.trace[1].overlapsWith, [1])
    assert.match(snapshot.exceeded.message, /overlap: #1 POST \/v1\/messages model=deepseek-flash stream=true/u)
    assert.match(snapshot.exceeded.message, /overlaps with #2 POST \/v1\/messages model=deepseek-pro stream=false/u)
    const serialized = JSON.stringify(snapshot)
    assert.ok(!serialized.includes('SECRET_PROMPT'), 'the trace must never carry the request body')
    assert.ok(!serialized.includes('secret-header-key'), 'the trace must never carry headers or keys')
    assert.ok(!serialized.includes('trace=1'), 'the trace path must drop the query string')
    releaseFirst()
    assert.equal((await first).status, 200)
  } finally {
    await proxy.close()
    await provider.close()
  }
})
