/**
 * Scenario context for the versioned E2E lane.
 *
 * One scenario gets a fresh fixture, the real-host client, and the scripted
 * model's recorded calls. All synchronization is a bounded poll on that
 * observable state; a failed check carries the claim, the observed detail and
 * the scenario id, so the runner can write exact evidence without a stack
 * trace as the only artifact.
 */

import { createHostClient, waitUntil } from './host-client.mjs'
import { readActivity, readIndex, readInbox, readJsonDirectory, readText } from './fixture.mjs'
import { createTurnLedger } from './turns.mjs'

/** Parse a tool result's JSON payload; renders may wrap it in prose. */
export function parseToolPayload(resultText) {
  const text = typeof resultText === 'string' ? resultText : ''
  try {
    return JSON.parse(text)
  } catch {
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start < 0 || end <= start) return undefined
    try {
      return JSON.parse(text.slice(start, end + 1))
    } catch {
      return undefined
    }
  }
}

/**
 * The synthetic panel response an active fault injects, if any.
 *
 * The failure is answered at the harness's network edge, so a scenario sees the
 * same non-2xx body it would see from a real failing host route.
 *
 * @param {object | null} fault Active fault descriptor.
 * @param {string} method `GET` or `POST`.
 * @param {string} path Panel route path.
 * @param {object} [body] Request body.
 * @returns {{ status: number, body: object } | undefined} The injected response, or undefined.
 */
function faultedPanelResponse(fault, method, path, body) {
  const failure = fault?.panelFailure
  if (!panelFailureMatches(failure, method, path, body)) return undefined
  return {
    status: failure.status,
    body: {
      ok: false,
      error: { code: 'fault/injected', message: `injected ${failure.status} for ${path}` },
    },
  }
}

/**
 * Whether a fault's panel-failure descriptor applies to this request.
 *
 * @param {{ path: string, body?: Record<string, unknown> } | undefined} failure Descriptor.
 * @param {string} method Request method.
 * @param {string} path Request path.
 * @param {object} [body] Request body.
 * @returns {boolean} True when the injected response replaces the real call.
 */
function panelFailureMatches(failure, method, path, body) {
  if (failure === undefined || method !== 'POST' || failure.path !== path) return false
  return injectedBodyMatches(failure.body, body)
}

/**
 * Whether the request body carries every field the fault matches on.
 *
 * @param {Record<string, unknown> | undefined} expected Declared fields.
 * @param {object} [body] Request body.
 * @returns {boolean} True when no field is declared or every declared field equals the body value.
 */
function injectedBodyMatches(expected, body) {
  if (expected === undefined) return true
  return Object.entries(expected).every(([key, value]) => body?.[key] === value)
}

/** The zero token row. */
function emptyTokens() {
  return { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
}

/** One session's token row, with missing fields read as zero. */
function tokenTotalsOf(usage) {
  const totals = emptyTokens()
  for (const key of Object.keys(totals)) totals[key] = Number(usage?.[key] ?? 0)
  return totals
}

/** One session's provider latency and turn counts. */
function sessionStatsOf(values) {
  return {
    llmMs: Number(values.sessionStats?.llmMs ?? 0),
    ttftMs: Number(values.sessionStats?.ttftMs ?? 0),
    turns: Number(values.sessionStats?.turns ?? 0),
  }
}

/** Add one token row into the totals. */
function addSessionTokens(total, usage) {
  const tokens = tokenTotalsOf(usage)
  for (const key of Object.keys(total.tokens)) total.tokens[key] += tokens[key]
}

/** Add one session's latency and turn counts. */
function addSessionStats(total, values) {
  const stats = sessionStatsOf(values)
  total.llmMs += stats.llmMs
  total.ttftMs += stats.ttftMs
  total.turns += stats.turns
}

/** Record the session's resolved model selection. */
function addSelectedModel(total, values) {
  const selected = values.modelSelection?.lastUsed
  if (selected !== undefined && typeof selected.model === 'string') total.models.push(selected)
}

/** Record the session's bounded turn-outline replies. */
function addResponses(total, values) {
  for (const turn of values.turnOutline ?? []) {
    if (typeof turn?.response === 'string' && turn.response !== '') total.responses.push(turn.response.slice(0, 300))
  }
}

/** Fold one session projection into the trial totals. */
function addSessionUsage(total, values) {
  addSessionTokens(total, values.tokenUsage)
  addSessionStats(total, values)
  addSelectedModel(total, values)
  addResponses(total, values)
}

/**
 * @param {object} input
 * @param {string} input.scenarioId
 * @param {{path: string}} input.fixture
 * @param {object} [input.client] Already bound client; defaults to one created for `host`.
 * @param {object} input.host The `startDshHost` result; also the restart handle.
 * @param {object} input.model `startScriptedModel` result.
 * @param {string | null} [input.faultId] Active negative-control fault id.
 * @param {object | null} [input.fault] Active fault descriptor from `tests/e2e/support/faults.mjs`.
 * @param {object | null} [input.budget] Optional live budget proxy handle.
 * @returns {object} Helpers used by scenario modules.
 */
export function createScenarioContext({ scenarioId, fixture, client, host, model, faultId = null, fault = null, budget = null }) {
  const checks = []
  const turns = createTurnLedger()
  const notes = {}
  const trackedSessions = []
  // A client is bound to one host process, so the context owns that binding: a
  // restart replaces the process, its origin, and its cookie, and every helper
  // reads the client for the current process, never a stale one.
  let currentClient = client ?? createHostClient(host)
  const context = {
    scenarioId,
    fixture,
    host,
    get client() {
      return currentClient
    },
    model,
    checks,
    turns,

    /** Create a session through the context and keep it for the trial ledger. */
    async createSession(request) {
      const created = await currentClient.createSession(request)
      trackedSessions.push(created.sessionId)
      return created
    },

    /** Record one trial-level observation the runner writes into the ledger. */
    trialNote(key, value) {
      notes[key] = value
    },

    /** The trial-level observations recorded so far. */
    trialNotes() {
      return { ...notes }
    },

    /**
     * The session projection values the host folded for one session.
     *
     * @param {string} sessionId Session id.
     * @returns {Promise<object | undefined>} Projection values.
     */
    projectionOf(sessionId) {
      return currentClient.projectionOf(sessionId)
    },

    /**
     * The provider-reported usage of every session rooted at this trial's
     * fixture: token totals, model latency, the resolved model selection, and
     * the bounded turn-outline replies. A live trial uses this as its ledger;
     * it never approximates tokens from prompt length.
     *
     * @returns {Promise<{tokens: {uncachedInputTokens: number, outputTokens: number,
     *   cacheReadTokens: number, cacheWriteTokens: number}, llmMs: number, ttftMs: number,
     *   turns: number, sessions: number, models: object[], responses: string[]}>}
     */
    async usage() {
      const sessions = (await currentClient.listSessions()).filter((entry) => entry.cwd === fixture.path)
      const total = {
        tokens: emptyTokens(),
        llmMs: 0,
        ttftMs: 0,
        turns: 0,
        sessions: sessions.length,
        models: [],
        responses: [],
        trackedSessions: [...trackedSessions],
      }
      for (const session of sessions) addSessionUsage(total, session.projections?.values ?? {})
      return total
    },

    /**
     * Observe one real-model turn; a failed turn is recorded and its dependants
     * are skipped, while independent turns keep running.
     */
    turn(name, options, operation) {
      return turns.run(name, options, async () => {
        budget?.assertWithin()
        const value = await operation()
        budget?.assertWithin()
        return value
      })
    },

    /** The active fault id, or null during a normal run. */
    faultId,

    /**
     * Whether `id` is the fault the runner injected. A scenario uses this only
     * at its documented injection point; the runner still verifies that the
     * named check, and not another one, failed.
     */
    fault(id) {
      return faultId === id
    },

    /**
     * Record one named check. A check name is a stable evidence id, so a
     * duplicate is a contract error rather than a second ledger row.
     */
    check(name, condition, detail = '') {
      if (checks.some((entry) => entry.name === name)) {
        throw new Error(`${scenarioId}: duplicate check name ${JSON.stringify(name)}; a check name is a unique evidence id`)
      }
      if (condition) {
        checks.push({ name, passed: true, detail })
        return
      }
      const failure = { name, passed: false, detail: String(detail) }
      checks.push(failure)
      throw new Error(`${scenarioId}: ${name}${detail === '' ? '' : ` (${String(detail)})`}`)
    },

    waitUntil(label, predicate, options) {
      return waitUntil(`${scenarioId}: ${label}`, predicate, options)
    },

    /** All model calls since `sinceIndex`. */
    callsSince(sinceIndex) {
      return model.calls.slice(sinceIndex)
    },

    /**
     * The latest non-error tool result for `toolName` in `sessionId`, waiting
     * until the agent loop has reported one.
     */
    async waitToolResult(sessionId, toolName, options = {}) {
      const sinceIndex = options.sinceIndex ?? 0
      const matches = (row) => row.toolName === toolName && (options.acceptError === true || row.isError === false)
      const call = await waitUntil(`${scenarioId}: ${toolName} tool result`, () =>
        model.calls
          .slice(sinceIndex)
          .find((entry) => entry.sessionId === sessionId
            && entry.toolResults.some(matches)), options)
      const result = call.toolResults.find(matches)
      const payload = parseToolPayload(result.text)
      if (options.expectOk === true) {
        if (payload === undefined || payload.ok !== true) {
          throw new Error(
            `${scenarioId}: ${toolName} did not report ok=true; result=${result.text.slice(0, 500)}`,
          )
        }
      }
      return { ...result, payload }
    },

    /** Prompt one session, wait for the named tool result, then wait for idle. */
    async promptForTool(sessionId, instruction, toolName, options = {}) {
      const sinceIndex = model.calls.length
      const before = await currentClient.sessionState(sessionId)
      await currentClient.prompt(sessionId, instruction)
      const result = await context.waitToolResult(sessionId, toolName, {
        sinceIndex,
        expectOk: options.expectOk ?? true,
        acceptError: options.acceptError === true,
        timeoutMs: options.timeoutMs,
      })
      await currentClient.waitIdle(sessionId, { afterUpdatedAt: before?.updatedAt })
      return result
    },

    /** Prompt one session whose turn makes no tool call (an acknowledgement). */
    async promptForText(sessionId, instruction) {
      const sinceIndex = model.calls.length
      const before = await currentClient.sessionState(sessionId)
      await currentClient.prompt(sessionId, instruction)
      const call = await waitUntil(`${scenarioId}: a model turn for ${sessionId}`, () =>
        model.calls.slice(sinceIndex).find((entry) => entry.sessionId === sessionId))
      await currentClient.waitIdle(sessionId, { afterUpdatedAt: before?.updatedAt })
      return call
    },

    /** Wait for the initial brief a route/topic/review tool delivered. */
    async waitBriefedSession(role, options = {}) {
      const call = await waitUntil(`${scenarioId}: a ${role} session turn`, () =>
        model.calls.find((entry) => entry.role === role && entry.sessionId !== '')
          ?? undefined, options)
      await currentClient.waitIdle(call.sessionId, {})
      return call.sessionId
    },

    index() {
      return readIndex(fixture.path)
    },

    inbox() {
      return readInbox(fixture.path)
    },

    proposals() {
      return readJsonDirectory(fixture.path, 'proposals')
    },

    reviews() {
      return readJsonDirectory(fixture.path, 'reviews')
    },

    handoffs() {
      return readJsonDirectory(fixture.path, 'handoffs')
    },

    activity() {
      return readActivity(fixture.path)
    },

    readText(relativePath) {
      return readText(`${fixture.path}/${relativePath}`)
    },

    panelGet(path) {
      return faultedPanelResponse(fault, 'GET', path) ?? currentClient.panelGet(path)
    },

    panelPost(path, body) {
      return faultedPanelResponse(fault, 'POST', path, body) ?? currentClient.panelPost(path, body)
    },

    /**
     * Stop the host, start it again on the same `DSH_HOME`, and rebind the
     * context to a client created for the new origin and cookie.
     *
     * The previous client is returned with the new one so a scenario can assert
     * that it was not reused; it keeps the origin and cookie it was built with.
     */
    async restartHost() {
      const previousOrigin = host.origin
      const previousClient = currentClient
      await host.restart()
      currentClient = createHostClient(host)
      return { client: currentClient, previousClient, previousOrigin, origin: host.origin }
    },
  }
  return context
}
