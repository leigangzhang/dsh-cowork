/**
 * CI-side budget guard for the real-provider live lane.
 *
 * The live scenarios boot a real host whose `llm-deepseek` adapter talks to the
 * official Messages endpoint. This module sits between the host and that
 * endpoint as a loopback proxy: it counts every provider request and the
 * provider-reported token usage (uncached input, cache read, cache write, and
 * output), enforces concurrency 1, rejects requests beyond the configured
 * limits with a QUOTA error, and turns a provider balance/billing error into a
 * clear "top up the CI account" message. The proxy never logs credentials or
 * request bodies.
 *
 * Historical full-run usage (committed live record, 2026-12-05): 9 trials,
 * 1,090,164 total tokens (output 26,463; uncached input 22,421; cache read
 * 1,041,280; cache write 0). The defaults below are about twice that run:
 * 110 requests and 2,200,000 tokens.
 */

import { createServer } from 'node:http'
import { appendFileSync } from 'node:fs'

/** The official Messages endpoint root the proxy forwards to. */
export const OFFICIAL_LIVE_BASE_URL = 'https://api.deepseek.com/anthropic'

/** Default limits, about twice one complete live run's recorded usage. */
export const LIVE_BUDGET_DEFAULTS = Object.freeze({
  maxRequests: 110,
  maxTokens: 2_200_000,
  maxRetries: 1,
})

/** Provider concurrency is fixed: one model request in flight at a time. */
export const LIVE_PROVIDER_CONCURRENCY = 1

/** A provider balance/quota error we should explain as "top up the CI account". */
const QUOTA_MESSAGE_PATTERN = /\binsufficient[\s_-]+(?:quota|balance|credits?)\b|\b(?:quota|usage[\s_-]+limit)[\s_-]+(?:exceeded|exhausted|reached)\b|\bexceed(?:ed|s)?[\s_-]+(?:(?:your|the)[\s_-]+)?(?:current[\s_-]+)?quota\b|\b(?:balance|credits?)[\s_-]+(?:exhausted|depleted)\b|\bout[\s_-]+of[\s_-]+(?:credits?|budget)\b|余额不足|欠费|请充值/iu

/** The zero token row. */
export function emptyBudgetTokens() {
  return { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
}

/** Total accounted tokens in one usage row. */
export function totalBudgetTokens(tokens) {
  return tokens.uncachedInputTokens + tokens.outputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens
}

/** Parse one positive integer environment override. */
function positiveEnv(environment, name, fallback) {
  const raw = environment[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`)
  return value
}

/**
 * Resolve the live budget from the workflow step environment.
 *
 * @param {Record<string, string | undefined>} [environment] Process environment.
 * @returns {{maxRequests: number, maxTokens: number, maxRetries: number, maxConcurrency: number}} Validated limits.
 */
export function liveBudgetConfig(environment = process.env) {
  return {
    maxRequests: positiveEnv(environment, 'LIVE_MAX_REQUESTS', LIVE_BUDGET_DEFAULTS.maxRequests),
    maxTokens: positiveEnv(environment, 'LIVE_MAX_TOKENS', LIVE_BUDGET_DEFAULTS.maxTokens),
    maxRetries: positiveEnv(environment, 'LIVE_MAX_RETRIES', LIVE_BUDGET_DEFAULTS.maxRetries),
    maxConcurrency: LIVE_PROVIDER_CONCURRENCY,
  }
}

/** The exact budget-exceeded line written to logs and the job summary. */
export function budgetMessage(requests, tokens) {
  return `hit the live budget: ${String(requests)} requests / ${String(tokens)} tokens`
}

/** A thrown budget stop carrying the observed totals. */
export class LiveBudgetError extends Error {
  /**
   * @param {{reason: string, requests: number, tokens: number, maxRequests: number, maxTokens: number, message?: string}} input Observed state.
   */
  constructor(input) {
    const detail = input.message ?? `${budgetMessage(input.requests, input.tokens)} (limit ${String(input.maxRequests)} requests / ${String(input.maxTokens)} tokens; ${input.reason})`
    super(detail)
    this.name = 'LiveBudgetError'
    this.requests = input.requests
    this.tokens = input.tokens
    this.reason = input.reason
  }
}

/**
 * Whether a provider response body/status names a terminal balance or billing error.
 *
 * @param {{status?: number, body?: string}} input Upstream status and body text.
 * @returns {string | null} The clear top-up message, or null for other errors.
 */
export function providerQuotaMessage({ status, body = '' }) {
  if (status === 402 || QUOTA_MESSAGE_PATTERN.test(body)) {
    let detail = ''
    try {
      const parsed = JSON.parse(body)
      const message = parsed?.error?.message ?? parsed?.message
      if (typeof message === 'string') detail = message
    } catch {
      detail = ''
    }
    const head = 'live provider balance/quota exhausted; 请为 CI 账号充值 (the CI account balance is the live hard limit)'
    return detail === '' ? head : `${head}: ${detail.slice(0, 300)}`
  }
  return null
}

/**
 * Normalize any live-lane failure so a budget or balance stop is recognizable.
 *
 * @param {unknown} error Caught failure.
 * @returns {string} One actionable failure line.
 */
export function liveFailureMessage(error) {
  const detail = error instanceof Error ? error.message : String(error)
  if (detail.includes('hit the live budget:')) return detail
  if (QUOTA_MESSAGE_PATTERN.test(detail) || detail.includes('live provider balance/quota exhausted')) {
    if (detail.includes('请为 CI 账号充值')) return detail
    return `live provider balance/quota exhausted; 请为 CI 账号充值 (the CI account balance is the live hard limit): ${detail}`
  }
  return detail
}

/**
 * Append the live failure line to the Actions job summary when configured.
 *
 * @param {string | undefined} summaryPath `GITHUB_STEP_SUMMARY` path.
 * @param {string} message Failure line.
 * @returns {boolean} Whether a summary file was written.
 */
export function appendLiveFailureSummary(summaryPath, message) {
  if (summaryPath === undefined || summaryPath.trim() === '') return false
  appendFileSync(summaryPath, `## Live evaluation\n\n❌ failed\n\n- ${message}\n`, 'utf8')
  return true
}

/** The provider usage fields the proxy accounts for. */
const USAGE_FIELDS = Object.freeze([
  ['input_tokens', 'uncachedInputTokens'],
  ['output_tokens', 'outputTokens'],
  ['cache_read_input_tokens', 'cacheReadTokens'],
  ['cache_creation_input_tokens', 'cacheWriteTokens'],
])

/** Apply one provider usage payload onto the current request's token row. */
function applyUsage(tokens, raw) {
  if (typeof raw !== 'object' || raw === null) return false
  let seen = false
  for (const [wire, local] of USAGE_FIELDS) {
    const value = raw[wire]
    if (Number.isSafeInteger(value) && value >= 0) {
      tokens[local] = value
      seen = true
    }
  }
  return seen
}

/**
 * Whether a response must carry usage before it is forwarded.
 *
 * Only the Messages generation endpoint is enforced; count_tokens and other
 * endpoints stay pass-through. Before re-enabling live, verify the provider's
 * response shape (重新启用 live 前，要先核实 provider 的响应结构).
 */
function requiresMessagesUsage(requestUrl) {
  const path = String(requestUrl ?? '').split('?')[0].replace(/\/+$/u, '')
  return /(?:^|\/)messages$/u.test(path)
}

/** Parse one JSON text into a non-null object, or null. */
function parseJsonObject(text) {
  try {
    const payload = JSON.parse(text)
    return typeof payload === 'object' && payload !== null ? payload : null
  } catch {
    return null
  }
}

/** The provider usage object of one buffered message payload, or null. */
function bufferedUsageRaw(payload) {
  const raw = payload.usage ?? payload.message?.usage
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : null
}

/** Convert one usage object into a token row, or null when it is not metered. */
function usageTokensOf(raw) {
  if (raw === null) return null
  const tokens = emptyBudgetTokens()
  let seen = 0
  for (const [wire, local] of USAGE_FIELDS) {
    if (!Object.hasOwn(raw, wire)) continue
    const value = raw[wire]
    if (!Number.isSafeInteger(value) || value < 0) return null
    tokens[local] = value
    seen += 1
  }
  return seen === 0 ? null : tokens
}

/** Parse a complete non-SSE provider usage payload, or null when unmetered. */
export function parseBufferedUsage(text) {
  const payload = parseJsonObject(text)
  return payload === null ? null : usageTokensOf(bufferedUsageRaw(payload))
}

/** Parse complete SSE frames from a growing text buffer. */
function takeSseEvents(buffer, onEvent) {
  const frames = buffer.split('\n\n')
  const rest = frames.pop() ?? ''
  for (const frame of frames) {
    const data = frame
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trim())
      .join('\n')
    if (data === '') continue
    try {
      onEvent(JSON.parse(data))
    } catch {
      // A malformed provider frame is the host adapter's failure to report;
      // the proxy only counts well-formed usage frames.
    }
  }
  return rest
}

/** Write one JSON error response unless the client already closed. */
function writeErrorResponse(response, status, type, message) {
  if (response.destroyed || response.writableEnded) return
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ type: 'error', error: { type, code: type, message } }))
}

/** Write a 402 QUOTA response so the host does not retry the request. */
function writeQuotaError(response, message) {
  writeErrorResponse(response, 402, 'insufficient_balance', message)
}

/** Headers safe to copy from the host request to the upstream fetch. */
function forwardRequestHeaders(headers) {
  const out = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue
    if (['host', 'connection', 'content-length', 'accept-encoding'].includes(name.toLowerCase())) continue
    out[name] = value
  }
  return out
}

/**
 * Start the loopback budget proxy in front of the real provider.
 *
 * @param {{config?: object, environment?: Record<string, string | undefined>,
 *   targetBaseURL?: string, fetchImpl?: typeof fetch}} [options] Proxy options.
 * @returns {Promise<{origin: string, config: object, snapshot: () => object,
 *   assertWithin: () => void, close: () => Promise<void>}>} Proxy handle.
 */
export async function startLiveBudgetProxy(options = {}) {
  const config = options.config ?? liveBudgetConfig(options.environment)
  const targetBase = String(options.targetBaseURL ?? OFFICIAL_LIVE_BASE_URL).replace(/\/+$/u, '')
  const fetchImpl = options.fetchImpl ?? fetch
  const state = {
    requests: 0,
    active: 0,
    completedTokens: emptyBudgetTokens(),
    currentTokens: emptyBudgetTokens(),
    tokens: 0,
    exceeded: null,
    quotaMessage: null,
    trace: [],
  }
  const controllers = new Set()

  const snapshot = () => ({
    requests: state.requests,
    tokens: state.tokens,
    active: state.active,
    limit: config,
    tokensDetail: mergeCompletedTokens(state.completedTokens, state.currentTokens),
    exceeded: state.exceeded === null ? null : { ...state.exceeded },
    quotaMessage: state.quotaMessage,
    trace: state.trace.map((entry) => ({
      ...entry,
      ...(Array.isArray(entry.overlapsWith) ? { overlapsWith: [...entry.overlapsWith] } : {}),
    })),
  })

  const stop = (reason, message = null) => {
    if (state.exceeded !== null) return state.exceeded.message
    state.exceeded = {
      reason,
      requests: state.requests,
      tokens: state.tokens,
      maxRequests: config.maxRequests,
      maxTokens: config.maxTokens,
      message: message ?? `${budgetMessage(state.requests, state.tokens)} (${reason})`,
    }
    return state.exceeded.message
  }
  const exceed = (reason) => stop(reason)

  const assertWithin = () => {
    if (state.exceeded === null) return
    throw new LiveBudgetError({
      reason: state.exceeded.reason,
      requests: state.exceeded.requests,
      tokens: state.exceeded.tokens,
      maxRequests: config.maxRequests,
      maxTokens: config.maxTokens,
      message: state.exceeded.message,
    })
  }

  const server = createServer((request, response) => {
    response.on('error', () => {})
    if (request.method !== 'POST' || request.url === undefined || request.url === null) {
      response.writeHead(405, { 'content-type': 'text/plain' })
      response.end('method not allowed')
      return
    }
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('error', () => {})
    request.on('end', () => {
      void handleRequest({
        request,
        response,
        body: Buffer.concat(chunks),
        targetBase,
        fetchImpl,
        config,
        state,
        controllers,
        exceed,
        stop,
      }).catch((error) => {
        if (!response.destroyed && !response.writableEnded) {
          response.writeHead(502, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `live budget proxy failed: ${error instanceof Error ? error.message : String(error)}` } }))
        }
      })
    })
  })

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('live budget proxy has no loopback port')
  const origin = `http://127.0.0.1:${String(address.port)}`

  const close = async () => {
    for (const controller of controllers) controller.abort()
    controllers.clear()
    server.closeAllConnections?.()
    await new Promise((resolveClose) => server.close(() => resolveClose()))
  }

  return { origin, config, snapshot, assertWithin, close }
}

/** Monotonic milliseconds for one request trace row. */
function traceNow() {
  return performance.now()
}

/** Request path without the query string. */
function tracePath(url) {
  const raw = typeof url === 'string' ? url : ''
  const query = raw.indexOf('?')
  return query < 0 ? raw : raw.slice(0, query)
}

/** Only the model and stream flag from a request body; never the body itself. */
function traceRequestFields(body) {
  try {
    const parsed = JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : String(body ?? ''))
    return {
      model: typeof parsed?.model === 'string' ? parsed.model : null,
      stream: typeof parsed?.stream === 'boolean' ? parsed.stream : null,
    }
  } catch {
    return { model: null, stream: null }
  }
}

/** One request trace row's visible summary, without bodies, headers, or credentials. */
function traceSummary(entry) {
  return `#${String(entry.seq)} ${String(entry.method)} ${String(entry.path)} model=${String(entry.model ?? 'unknown')} stream=${entry.stream === null ? 'unknown' : String(entry.stream)} started=${entry.startedMonoMs.toFixed(1)}ms active_at_entry=${String(entry.activeAtEntry)} saw_message_stop=${String(entry.sawMessageStop)}`
}

/** The two-request overlap summary attached to a concurrency rejection. */
function overlapSummary(activeEntries, rejectedEntry) {
  return `overlap: ${activeEntries.map(traceSummary).join(', ')} overlaps with ${traceSummary(rejectedEntry)}`
}

/** Why a new request must be rejected before forwarding, or null. */
function requestRejection(state, config, exceed) {
  if (state.exceeded !== null) return state.exceeded.message
  if (state.requests > config.maxRequests) return exceed('requests')
  if (state.active > config.maxConcurrency) return exceed('concurrency')
  return null
}

/** Handle one proxied model request with request/token/concurrency limits. */
async function handleRequest(input) {
  const { request, response, config, state, exceed, body } = input
  const trace = {
    seq: state.requests + 1,
    method: request.method ?? null,
    path: tracePath(request.url),
    ...traceRequestFields(body),
    startedMonoMs: traceNow(),
    endedMonoMs: null,
    activeAtEntry: state.active,
    sawMessageStop: false,
    endReason: null,
  }
  state.trace.push(trace)
  state.requests += 1
  state.active += 1
  let released = false
  const release = () => {
    if (released) return
    released = true
    if (trace.endedMonoMs === null) trace.endedMonoMs = traceNow()
    state.active -= 1
  }
  try {
    const rejected = requestRejection(state, config, exceed)
    if (rejected !== null) {
      const overlapping = state.trace.filter((entry) => entry.seq !== trace.seq && entry.endedMonoMs === null)
      if (overlapping.length > 0) trace.overlapsWith = overlapping.map((entry) => entry.seq)
      trace.endReason = `rejected:${String(state.exceeded?.reason ?? 'budget')}`
      let message = rejected
      if (state.exceeded?.reason === 'concurrency' && overlapping.length > 0 && state.exceeded.overlap === undefined) {
        const summary = overlapSummary(overlapping, trace)
        state.exceeded.overlap = { requests: [...overlapping.map((entry) => entry.seq), trace.seq], summary }
        state.exceeded.message = `${state.exceeded.message}; ${summary}`
        message = state.exceeded.message
      }
      writeQuotaError(response, message)
      return
    }
    await forwardRequest({ ...input, release, trace })
  } finally {
    if (trace.endReason === null) trace.endReason = 'error'
    release()
  }
}

/** Forward one accepted request to the provider proxy target. */
async function forwardRequest({ request, response, body, targetBase, fetchImpl, config, state, controllers, exceed, stop, release, trace }) {
  const controller = new AbortController()
  controllers.add(controller)
  state.currentTokens = emptyBudgetTokens()
  try {
    const upstream = await fetchImpl(`${targetBase}${request.url ?? ''}`, {
      method: 'POST',
      headers: forwardRequestHeaders(request.headers),
      body,
      signal: controller.signal,
      redirect: 'error',
    })
    if (!upstream.ok) {
      await forwardUpstreamError({ upstream, response, state, stop, trace })
      return
    }
    const contentType = upstream.headers.get('content-type') ?? 'application/json'
    if (!contentType.includes('text/event-stream') || upstream.body === null) {
      await forwardBuffered({ upstream, response, state, contentType, config, exceed, stop, requestUrl: request.url, trace })
      return
    }
    await forwardSse({ upstream, response, state, config, exceed, stop, contentType, requestUrl: request.url, release, trace })
  } finally {
    controllers.delete(controller)
  }
}

/** Forward a provider error, rewriting balance/quota failures into the top-up message. */
async function forwardUpstreamError({ upstream, response, state, stop, trace }) {
  const text = await upstream.text()
  const quota = providerQuotaMessage({ status: upstream.status, body: text })
  if (quota !== null) {
    trace.endReason = 'quota'
    state.quotaMessage = quota
    stop('quota', quota)
    writeQuotaError(response, quota)
    return
  }
  trace.endReason = 'upstream_error'
  response.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' })
  response.end(text)
}

/** Forward a non-SSE success response only after metering the Messages usage payload. */
async function forwardBuffered({ upstream, response, state, contentType, config, exceed, stop, requestUrl, trace }) {
  const text = await upstream.text()
  const usage = parseBufferedUsage(text)
  if (requiresMessagesUsage(requestUrl) && usage === null) {
    trace.endReason = 'usage'
    const message = stop('usage', 'live provider returned HTTP 200 without parseable token usage; failing closed so an unmetered response cannot pass')
    writeErrorResponse(response, 502, 'invalid_usage', message)
    return
  }
  if (usage !== null) state.currentTokens = usage
  recordCompletedTokens(state)
  if (state.tokens > config.maxTokens) {
    trace.endReason = 'tokens'
    const message = exceed('tokens')
    writeQuotaError(response, message)
    return
  }
  trace.endReason = 'buffered'
  response.writeHead(upstream.status, { 'content-type': contentType })
  response.end(text)
}

/** Fold the current request usage into the run totals. */
function recordCompletedTokens(state) {
  state.completedTokens = mergeCompletedTokens(state.completedTokens, state.currentTokens)
  state.currentTokens = emptyBudgetTokens()
  state.tokens = totalBudgetTokens(state.completedTokens)
}

/** Create the token-limit checker shared by SSE events and stream progress. */
function tokenTracker({ state, config, exceed, reader, response }) {
  let stopped = false
  return {
    check() {
      state.tokens = totalBudgetTokens(state.completedTokens) + totalBudgetTokens(state.currentTokens)
      if (stopped || state.tokens <= config.maxTokens || state.exceeded !== null) return stopped
      stopped = true
      const message = exceed('tokens')
      void reader.cancel().catch(() => {})
      response.destroy(new Error(message))
      return stopped
    },
    isStopped() {
      return stopped
    },
  }
}

/** Forward an SSE response while counting provider-reported token usage. */
async function forwardSse({ upstream, response, state, config, exceed, stop, contentType, requestUrl, release, trace }) {
  response.writeHead(upstream.status, { 'content-type': contentType, 'cache-control': 'no-cache' })
  const reader = upstream.body.getReader()
  const decoder = new TextDecoder()
  const tracker = tokenTracker({ state, config, exceed, reader, response })
  let pending = ''
  let usageSeen = false
  let messageStopSeen = false
  const missingUsageMessage = 'live provider returned an SSE stream without token usage; failing closed so an unmetered response cannot pass'
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (tracker.isStopped()) continue
    response.write(Buffer.from(value))
    pending += decoder.decode(value, { stream: true })
    pending = takeSseEvents(pending, (event) => {
      if (event?.type === 'message_stop') trace.sawMessageStop = true
      if (messageStopSeen || tracker.isStopped()) return
      if (event?.type === 'message_start' && applyUsage(state.currentTokens, event.message?.usage)) usageSeen = true
      if (event?.type === 'message_delta' && applyUsage(state.currentTokens, event.usage)) usageSeen = true
      tracker.check()
      if (tracker.isStopped() || event?.type !== 'message_stop') return
      messageStopSeen = true
      if (requiresMessagesUsage(requestUrl) && !usageSeen) {
        trace.endReason = 'usage'
        const message = stop('usage', missingUsageMessage)
        response.destroy(new Error(message))
        void reader.cancel().catch(() => {})
        return
      }
      trace.endReason = 'message_stop'
      if (!response.destroyed && !response.writableEnded) response.end()
      recordCompletedTokens(state)
      release()
      void reader.cancel().catch(() => {})
    })
    tracker.check()
    if (messageStopSeen || tracker.isStopped()) break
  }
  if (tracker.isStopped() && trace.endReason === null) trace.endReason = 'tokens'
  if (!messageStopSeen && !tracker.isStopped()) {
    if (requiresMessagesUsage(requestUrl) && !usageSeen) {
      trace.endReason = 'usage'
      const message = stop('usage', missingUsageMessage)
      response.destroy(new Error(message))
      return
    }
    trace.endReason = 'eof'
    if (!response.destroyed && !response.writableEnded) response.end()
    recordCompletedTokens(state)
  }
}

/** Add one completed request's usage into the run totals. */
function mergeCompletedTokens(total, current) {
  return {
    uncachedInputTokens: total.uncachedInputTokens + current.uncachedInputTokens,
    outputTokens: total.outputTokens + current.outputTokens,
    cacheReadTokens: total.cacheReadTokens + current.cacheReadTokens,
    cacheWriteTokens: total.cacheWriteTokens + current.cacheWriteTokens,
  }
}
