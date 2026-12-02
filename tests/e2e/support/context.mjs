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
 * @param {object} input
 * @param {string} input.scenarioId
 * @param {{path: string}} input.fixture
 * @param {object} [input.client] Already bound client; defaults to one created for `host`.
 * @param {object} input.host The `startDshHost` result; also the restart handle.
 * @param {object} input.model `startScriptedModel` result.
 * @returns {object} Helpers used by scenario modules.
 */
export function createScenarioContext({ scenarioId, fixture, client, host, model }) {
  const checks = []
  const turns = createTurnLedger()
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

    /**
     * Observe one real-model turn; a failed turn is recorded and its dependants
     * are skipped, while independent turns keep running.
     */
    turn(name, options, operation) {
      return turns.run(name, options, operation)
    },

    /** Record one passing check; a false claim fails the scenario. */
    check(name, condition, detail = '') {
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
      return currentClient.panelGet(path)
    },

    panelPost(path, body) {
      return currentClient.panelPost(path, body)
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
