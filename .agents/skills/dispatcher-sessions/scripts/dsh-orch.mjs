#!/usr/bin/env node
/**
 * Drive a running DSH host through its Node inspector (Chrome DevTools Protocol).
 *
 * The host keeps one root `@deepseek-ai/cordis` Context; its reflected
 * `sessionController` exposes the same calls the Web GUI uses. This module
 * locates that controller inside the running host and invokes it, so a
 * dispatcher session can create and prompt ordinary top-level sessions without
 * a separate plugin or a second server.
 *
 * Usage (WS = inspector `webSocketDebuggerUrl`):
 *   node dsh-orch.mjs targets <port>...              list targets on these ports
 *   node dsh-orch.mjs where   <WS>                   host pid, cwd, profile, package paths
 *   node dsh-orch.mjs list    <WS>                   visible sessions
 *   node dsh-orch.mjs inspect <WS> <sessionId> [n]   header + last n event types (default 20)
 *   node dsh-orch.mjs create  <WS> <request.json>    sc.create(request)
 *   node dsh-orch.mjs rename  <WS> <sessionId> <title>
 *                                                    sc.rename(request)
 *   node dsh-orch.mjs prompt  <WS> <sessionId> <text-file> [requestId]
 *   node dsh-orch.mjs steer   <WS> <sessionId> <text-file> [requestId]
 *   node dsh-orch.mjs cancel  <WS> <request.json>    sc.cancel(request)
 *   node dsh-orch.mjs models  <WS>                   bounded model catalog
 *   node dsh-orch.mjs model   <WS> <sessionId> <provider> <model> <effort>
 *                                                    select a model, then read it back
 *   node dsh-orch.mjs queue-clear <WS> <sessionId> (--request-id <id> | --all)
 *                                                    remove one request's or every pending
 *                                                    next-turn item; --all needs user authorization
 *   node dsh-orch.mjs permission <WS> <sessionId> <preset> [caller]
 *                                                    set one session's permission preset
 *                                                    and append the audit line
 *   node dsh-orch.mjs permission <WS> <sessionId> archived [caller]
 *                                                    log that the session was closed
 *                                                    instead of switched back
 *
 * Every command accepts `--timeout-ms <n>` (or DSH_ORCH_CALL_TIMEOUT_MS); the
 * flag wins, and the default inspector call timeout is 30 seconds.
 *
 * `where` deliberately does not return the host's argv: a full process command
 * line must not be printed. `DSH_HOST_ENTRY` overrides the module path used to
 * load Cordis inside the host when `where` reports it as unresolved.
 *
 * Every `permission` call appends one JSON line to
 * `.dsh-cowork/orchestration/permission-log.jsonl` (time, session id, title,
 * previous value, new value, stage id, caller). The closeout check reads that
 * log: a session set to `danger-full-access` must end with `workspace-write` or
 * `archived` before the run closes. `archived` writes only the log line and does
 * not touch the host, because a closed session cannot be inspected.
 *
 * Exit codes: 0 ok, 1 usage or connection error, 2 sessionController not found,
 * 3 call failed.
 */
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Stable process exit codes for the CLI. */
export const EXIT = Object.freeze({ ok: 0, usage: 1, controllerMissing: 2, callFailed: 3 })

/** Default upper bound for one inspector call. */
export const DEFAULT_CALL_TIMEOUT_MS = 30_000

/** Upper bound for `models` output, counted in pretty-printed JSON characters. */
export const MODEL_CATALOG_MAX_CHARS = 6_000

/** Upper bound for opening the inspector websocket. */
const CONNECT_TIMEOUT_MS = 10_000

/** Upper bound for `inspect --events`. */
const MAX_EVENT_TAIL = 200

/** Preset names the host may expose; a name is a plain slug, never an expression. */
const PERMISSION_PRESET = /^[a-z0-9][a-z0-9-]*$/u

/** Repository-relative permission audit log; the closeout check reads it. */
export const PERMISSION_LOG_RELATIVE_PATH = '.dsh-cowork/orchestration/permission-log.jsonl'

/** The `archived` pseudo-preset: log-only, never applied to the host. */
const ARCHIVED_PRESET = 'archived'

/** The stage id the dispatch convention puts in a session title, such as `S2`. */
const STAGE_ID = /(?:^|[^A-Za-z0-9])([A-Z]{1,2}\d{1,2})(?![0-9A-Za-z]|\.\d)/u

/** A failure that names its process exit code. */
export class OrchestrationError extends Error {
  /**
   * @param {string} message Actionable failure description.
   * @param {number} exitCode One of `EXIT`.
   */
  constructor(message, exitCode) {
    super(message)
    this.name = 'OrchestrationError'
    this.exitCode = exitCode
  }
}

/** Parse one positive integer timeout value or fail with the usage code. */
export function parseCallTimeout(raw) {
  const text = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : ''
  if (!/^\d+$/u.test(text)) {
    throw new OrchestrationError(`invalid call timeout: ${String(raw)} (must be a positive integer of milliseconds)`, EXIT.usage)
  }
  const value = Number(text)
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new OrchestrationError(`invalid call timeout: ${String(raw)} (must be a positive integer of milliseconds)`, EXIT.usage)
  }
  return value
}

/** The effective call timeout from the environment, or the 30 second default. */
function defaultCallTimeout(env = process.env) {
  const raw = env.DSH_ORCH_CALL_TIMEOUT_MS
  if (raw === undefined) return DEFAULT_CALL_TIMEOUT_MS
  return parseCallTimeout(raw)
}

/**
 * Pull the optional `--timeout-ms` flag out of one command's arguments.
 *
 * @param {string[]} args Command arguments without the command name.
 * @param {NodeJS.ProcessEnv} [env] Environment carrying `DSH_ORCH_CALL_TIMEOUT_MS`.
 * @returns {{args: string[], timeoutMs: number}} Remaining arguments and the effective timeout.
 */
export function resolveCallTimeout(args, env = process.env) {
  const rest = []
  let raw = null
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--timeout-ms') {
      if (raw !== null) throw new OrchestrationError('--timeout-ms may be given only once', EXIT.usage)
      if (index + 1 >= args.length) throw new OrchestrationError('--timeout-ms requires a positive integer', EXIT.usage)
      index += 1
      raw = args[index]
    } else if (arg.startsWith('--timeout-ms=')) {
      if (raw !== null) throw new OrchestrationError('--timeout-ms may be given only once', EXIT.usage)
      raw = arg.slice('--timeout-ms='.length)
    } else {
      rest.push(arg)
    }
  }
  if (raw !== null) return { args: rest, timeoutMs: parseCallTimeout(raw) }
  return { args: rest, timeoutMs: defaultCallTimeout(env) }
}

/**
 * Open one inspector connection.
 *
 * @param {string} wsUrl Inspector `webSocketDebuggerUrl`.
 * @param {number} [timeoutMs] Upper bound for each inspector call.
 * @returns {Promise<{send: (method: string, params?: object) => Promise<any>, close: () => void}>} Connection helpers.
 */
export async function connectInspector(wsUrl, timeoutMs = defaultCallTimeout()) {
  const ws = new WebSocket(wsUrl)
  const pending = new Map()
  const close = () => {
    try {
      ws.close()
    } catch {
      // The socket may already be closed; closing twice is harmless.
    }
  }
  let nextId = 0
  try {
    await new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error(`connect timed out: ${wsUrl}`)), CONNECT_TIMEOUT_MS)
      ws.onopen = () => {
        clearTimeout(timer)
        resolvePromise()
      }
      ws.onerror = (event) => {
        clearTimeout(timer)
        reject(new Error(`websocket error: ${event?.message ?? 'unknown'}`))
      }
    })
    ws.onclose = () => {
      for (const entry of pending.values()) entry.reject(new Error('websocket closed'))
      pending.clear()
    }
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data)
      const entry = message.id === undefined ? undefined : pending.get(message.id)
      if (entry === undefined) return
      pending.delete(message.id)
      entry.resolve(message)
    }
    const send = (method, params = {}) => new Promise((resolvePromise, reject) => {
      const id = ++nextId
      const timer = setTimeout(() => {
        pending.delete(id)
        const error = new Error(`${method} timed out`)
        error.code = 'call-timeout'
        reject(error)
      }, timeoutMs)
      pending.set(id, {
        resolve: (message) => {
          clearTimeout(timer)
          resolvePromise(message)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      ws.send(JSON.stringify({ id, method, params }))
    })
    await send('Runtime.enable')
    return { send, close }
  } catch (error) {
    close()
    throw error
  }
}

/**
 * Evaluate an expression in the host and return its JSON value.
 *
 * @param {(method: string, params?: object) => Promise<any>} send Connection sender.
 * @param {string} expression Host expression.
 * @returns {Promise<any>} The expression's value.
 */
export async function evaluateInHost(send, expression) {
  const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (response.error) throw new Error(JSON.stringify(response.error))
  const result = response.result
  if (result?.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
  }
  return result?.result?.value
}

/** The host entry expression shared by `where` and controller binding. */
function hostEntryExpression() {
  return `${JSON.stringify(process.env.DSH_HOST_ENTRY ?? null)} ?? process.argv[1]`
}

/**
 * Locate the root Context and keep its sessionController on `globalThis.__orchSC`.
 *
 * The root itself stays on `globalThis.__orchRoot` for commands that need a
 * service the session controller does not expose, such as `permissionPresets`.
 *
 * @param {(method: string, params?: object) => Promise<any>} send Connection sender.
 */
export async function bindSessionController(send) {
  await evaluateInHost(send, `(() => {
    const entry = ${hostEntryExpression()}
    const req = process.getBuiltinModule('module').createRequire(entry)
    globalThis.__orchContext = req('@deepseek-ai/cordis').Context
    return true
  })()`)
  const proto = await send('Runtime.evaluate', { expression: 'globalThis.__orchContext.prototype', returnByValue: false })
  const objects = await send('Runtime.queryObjects', { prototypeObjectId: proto.result.result.objectId })
  const bound = await send('Runtime.callFunctionOn', {
    objectId: objects.result.objects.objectId,
    functionDeclaration: `function () {
      const root = this.find((context) => context.root)
      globalThis.__orchRoot = root
      globalThis.__orchSC = root?.reflect?.get('sessionController')
      return typeof globalThis.__orchSC?.prompt === 'function'
    }`,
    returnByValue: true,
  })
  if (bound.result?.result?.value !== true) {
    throw new OrchestrationError('sessionController not found in this target', EXIT.controllerMissing)
  }
}

/**
 * Run one sessionController expression in a fresh connection.
 *
 * @param {string} wsUrl Inspector websocket URL.
 * @param {string} body Expression that uses `sc` and `signal` and returns a value.
 * @param {number} [timeoutMs] Upper bound for each inspector call.
 * @returns {Promise<any>} The expression's value.
 */
async function inspectorCall(wsUrl, timeoutMs, action) {
  let connection
  try {
    connection = await connectInspector(wsUrl, timeoutMs)
    return await action(connection.send)
  } catch (error) {
    if (error instanceof OrchestrationError) throw error
    if (error?.code === 'call-timeout' || connection !== undefined) {
      throw new OrchestrationError(`call failed: ${error instanceof Error ? error.message : String(error)}`, EXIT.callFailed)
    }
    throw error
  } finally {
    connection?.close()
  }
}

/**
 * Run one sessionController expression in a fresh connection.
 *
 * @param {string} wsUrl Inspector websocket URL.
 * @param {string} body Expression that uses `sc` and `signal` and returns a value.
 * @param {number} [timeoutMs] Upper bound for each inspector call.
 * @returns {Promise<any>} The expression's value.
 */
export async function callController(wsUrl, body, timeoutMs = defaultCallTimeout()) {
  return inspectorCall(wsUrl, timeoutMs, async (send) => {
    await bindSessionController(send)
    return await evaluateInHost(send, `(async () => {
      const sc = globalThis.__orchSC
      const root = globalThis.__orchRoot
      const signal = new AbortController().signal
      ${body}
    })()`)
  })
}

/** Shared validation for `sc.prompt` requests in queue and steer modes. */
function buildPromptLikeRequest(mode, input) {
  if (typeof input.sessionId !== 'string' || input.sessionId === '') throw new OrchestrationError('sessionId is required', EXIT.usage)
  if (typeof input.text !== 'string' || input.text === '') throw new OrchestrationError('prompt text is empty', EXIT.usage)
  return {
    requestId: input.requestId ?? randomUUID(),
    sessionId: input.sessionId,
    mode,
    content: [{ type: 'text', text: input.text }],
  }
}

/**
 * Build the request object for `sc.prompt` in queue mode.
 *
 * @param {{sessionId: string, text: string, requestId?: string}} input Prompt input.
 * @returns {{requestId: string, sessionId: string, mode: 'queue', content: Array<{type: 'text', text: string}>}} Prompt request.
 */
export function buildPromptRequest(input) {
  return buildPromptLikeRequest('queue', input)
}

/**
 * Build the request object for `sc.prompt` in steer mode.
 *
 * @param {{sessionId: string, text: string, requestId?: string}} input Steer input.
 * @returns {{requestId: string, sessionId: string, mode: 'steer', content: Array<{type: 'text', text: string}>}} Steer request.
 */
export function buildSteerRequest(input) {
  return buildPromptLikeRequest('steer', input)
}

/**
 * Build the request object for `sc.selectModel`.
 *
 * The host accepts an omitted `reasoningEffort`, but the dispatcher CLI requires
 * an explicit effort and refuses `default` so a stage's model level is always
 * written down rather than left to the host default.
 *
 * @param {{sessionId: string, provider: string, model: string, effort: string}} input Model selection input.
 * @returns {{sessionId: string, provider: string, model: string, reasoningEffort: string}} Select-model request.
 */
function requireNonEmptyString(value, message) {
  if (typeof value !== 'string' || value.trim() === '') throw new OrchestrationError(message, EXIT.usage)
  return value
}

export function buildModelRequest(input) {
  const sessionId = requireNonEmptyString(input.sessionId, 'sessionId is required')
  const provider = requireNonEmptyString(input.provider, 'provider is required')
  const model = requireNonEmptyString(input.model, 'model is required')
  const effort = requireNonEmptyString(input.effort, 'effort is required and cannot be default')
  if (effort.trim().toLowerCase() === 'default') throw new OrchestrationError('effort is required and cannot be default', EXIT.usage)
  return { sessionId, provider, model, reasoningEffort: effort }
}

/** Require one string field on a host value. */
function missingField(value, field, label) {
  if (value === null || typeof value !== 'object' || typeof value[field] !== 'string' || value[field] === '') {
    return `${label}.${field} is missing`
  }
  return null
}

/** Compare one reported selection with the requested one. */
function selectionProblem(selection, request, label) {
  if (selection === null || typeof selection !== 'object') return `${label} is missing`
  for (const field of ['provider', 'model', 'reasoningEffort']) {
    const missing = missingField(selection, field, label)
    if (missing !== null) return missing
  }
  if (selection.provider !== request.provider || selection.model !== request.model || selection.reasoningEffort !== request.reasoningEffort) {
    return `${label} mismatch: requested ${request.provider}/${request.model}/${request.reasoningEffort}, got ${selection.provider}/${selection.model}/${selection.reasoningEffort}`
  }
  return null
}

/**
 * Refuse a model selection whose returned value or independent readback differs.
 *
 * `selectModel` returns the normalized selection it installed; the readback is
 * the newest `model/selection` event from a separate `sc.inspect` call. A host
 * shape that omits either side fails the call instead of reporting success.
 *
 * @param {any} value `{selected, readback}` from the host expression.
 * @param {{sessionId: string, provider: string, model: string, reasoningEffort: string}} request Requested selection.
 * @returns {any} The value, unchanged.
 */
export function assertModelSelection(value, request) {
  if (value === null || typeof value !== 'object') throw new OrchestrationError('model call returned no value', EXIT.callFailed)
  const problems = [
    selectionProblem(value.selected, request, 'selected'),
    selectionProblem(value.readback, request, 'readback'),
  ].filter((problem) => problem !== null)
  if (problems.length > 0) throw new OrchestrationError(problems.join('; '), EXIT.callFailed)
  return value
}

/**
 * Build the in-host expression for `model`: select, then inspect the event log.
 *
 * @param {{sessionId: string, provider: string, model: string, reasoningEffort: string}} request Built select-model request.
 * @returns {string} Expression returning `{selected, readback}`.
 */
export function buildModelExpression(request) {
  const built = buildModelRequest({
    sessionId: request.sessionId,
    provider: request.provider,
    model: request.model,
    effort: request.reasoningEffort,
  })
  const id = JSON.stringify(built.sessionId)
  return `
    const result = await sc.selectModel(${JSON.stringify(built)})
    const inspection = await sc.inspect(${id}, signal)
    if (inspection === null || typeof inspection !== 'object' || !Array.isArray(inspection.events)) throw new Error('inspect returned no events for ' + ${id})
    let readback = null
    for (let index = inspection.events.length - 1; index >= 0; index -= 1) {
      const event = inspection.events[index]
      if (event?.type === 'model/selection') { readback = event.data ?? null; break }
    }
    return { selected: result?.selected ?? null, readback }`
}

/** Validate one object and return it. */
function requireObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new OrchestrationError(`${label} is missing`, EXIT.callFailed)
  }
  return value
}

/** Require the named string fields on one host object. */
function validateStringFields(value, fields, label) {
  for (const field of fields) {
    const missing = missingField(value, field, label)
    if (missing !== null) throw new OrchestrationError(missing, EXIT.callFailed)
  }
}

/** Reject a non-string optional field while keeping its value. */
function optionalStringField(value, field, label) {
  if (value !== undefined && typeof value !== 'string') throw new OrchestrationError(`${label}.${field} is invalid`, EXIT.callFailed)
  return value
}

/** Normalize one catalog reasoning effort. */
function catalogEffort(effort, label) {
  requireObject(effort, label)
  validateStringFields(effort, ['id', 'name'], label)
  optionalStringField(effort.description, 'description', label)
  return { id: effort.id, name: effort.name, ...(effort.description === undefined ? {} : { description: effort.description }) }
}

/** Normalize one catalog model's reasoning options. */
function catalogReasoning(reasoning, label) {
  requireObject(reasoning, label)
  if (!Array.isArray(reasoning.efforts)) throw new OrchestrationError(`${label}.efforts is missing`, EXIT.callFailed)
  const efforts = reasoning.efforts.map((effort, index) => catalogEffort(effort, `${label}.efforts[${String(index)}]`))
  optionalStringField(reasoning.defaultEffort, 'defaultEffort', label)
  return { efforts, ...(reasoning.defaultEffort === undefined ? {} : { defaultEffort: reasoning.defaultEffort }) }
}

/** Normalize one catalog model entry. */
function catalogModel(model, label) {
  requireObject(model, label)
  validateStringFields(model, ['id', 'name'], label)
  optionalStringField(model.description, 'description', label)
  const view = { id: model.id, name: model.name, ...(model.description === undefined ? {} : { description: model.description }) }
  if (model.reasoning !== undefined) view.reasoning = catalogReasoning(model.reasoning, `${label}.reasoning`)
  return view
}

/** Normalize one catalog group. */
function catalogGroup(group, index) {
  const label = `modelCatalog.groups[${String(index)}]`
  requireObject(group, label)
  validateStringFields(group, ['id', 'name'], label)
  if (!Array.isArray(group.models)) throw new OrchestrationError(`${label}.models is missing`, EXIT.callFailed)
  const models = group.models.map((model, modelIndex) => catalogModel(model, `${label}.models[${String(modelIndex)}]`))
  return { id: group.id, name: group.name, models }
}

/** Normalize one catalog failure row. */
function catalogFailure(failure, index) {
  const label = `modelCatalog.failures[${String(index)}]`
  requireObject(failure, label)
  validateStringFields(failure, ['id', 'name', 'message'], label)
  return { id: failure.id, name: failure.name, message: failure.message }
}

/** Normalize the catalog default selection. */
function catalogDefault(selection) {
  const view = requireObject(selection, 'modelCatalog.default')
  validateStringFields(view, ['provider', 'model'], 'modelCatalog.default')
  optionalStringField(view.reasoningEffort, 'reasoningEffort', 'modelCatalog.default')
  return {
    provider: view.provider,
    model: view.model,
    ...(view.reasoningEffort === undefined ? {} : { reasoningEffort: view.reasoningEffort }),
  }
}

/** Recompute the included/omitted counters after one whole entry is dropped. */
function syncCatalogCounts(output, groups, totals) {
  output.includedModels = groups.reduce((count, group) => count + group.models.length, 0)
  output.omittedModels = totals.models - output.includedModels
  output.includedFailures = output.failures.length
  output.omittedFailures = totals.failures - output.includedFailures
  output.includedProviders = output.routableProviders.length
  output.omittedProviders = totals.providers - output.includedProviders
  output.includedGroups = groups.length
  output.omittedGroups = totals.groups - output.includedGroups
  output.truncated = output.omittedModels > 0 || output.omittedFailures > 0
    || output.omittedProviders > 0 || output.omittedGroups > 0
}

/** Drop whole entries from the tail until the pretty-printed JSON fits the budget. */
function fitCatalogToBudget(output, groups, totals, maxChars) {
  let size = JSON.stringify(output, null, 2).length
  while (size > maxChars) {
    if (output.failures.length > 0) {
      output.failures.pop()
    } else if (groups.some((group) => group.models.length > 0)) {
      let groupIndex = groups.length - 1
      while (groupIndex >= 0 && groups[groupIndex].models.length === 0) groupIndex -= 1
      groups[groupIndex].models.pop()
    } else if (output.routableProviders.length > 0) {
      output.routableProviders.pop()
    } else if (groups.length > 0) {
      groups.pop()
    } else {
      throw new OrchestrationError(
        `model catalog summary cannot fit ${String(maxChars)} characters even after dropping every entry`,
        EXIT.callFailed,
      )
    }
    syncCatalogCounts(output, groups, totals)
    size = JSON.stringify(output, null, 2).length
  }
}

/** Require the catalog root's array and default fields. */
function catalogRoot(catalog) {
  if (catalog === null || typeof catalog !== 'object' || Array.isArray(catalog)) {
    throw new OrchestrationError('modelCatalog returned no value', EXIT.callFailed)
  }
  if (!Array.isArray(catalog.routableProviders)) throw new OrchestrationError('modelCatalog.routableProviders is missing', EXIT.callFailed)
  if (!Array.isArray(catalog.groups)) throw new OrchestrationError('modelCatalog.groups is missing', EXIT.callFailed)
  if (!Array.isArray(catalog.failures)) throw new OrchestrationError('modelCatalog.failures is missing', EXIT.callFailed)
  return catalog
}

/**
 * Summarize and bound a model catalog without truncating any string.
 *
 * When the pretty-printed JSON exceeds `maxChars`, models are dropped from the
 * end and the output states the full total and how many were omitted, so the
 * result is always valid JSON whose strings are complete.
 *
 * @param {any} catalog Value returned by `sc.modelCatalog()`.
 * @param {number} [maxChars] Pretty-printed JSON budget.
 * @returns {object} Bounded catalog summary.
 */
export function summarizeModelCatalog(catalog, maxChars = MODEL_CATALOG_MAX_CHARS) {
  const root = catalogRoot(catalog)
  const defaultSelection = catalogDefault(root.default)
  const failures = root.failures.map(catalogFailure)
  const groups = root.groups.map(catalogGroup)
  const routableProviders = root.routableProviders.filter((provider) => typeof provider === 'string')
  const totalModels = groups.reduce((count, group) => count + group.models.length, 0)
  const totals = { models: totalModels, failures: failures.length, providers: routableProviders.length, groups: groups.length }
  const output = {
    default: defaultSelection,
    routableProviders,
    failures,
    groups,
    totalProviders: totals.providers,
    includedProviders: totals.providers,
    omittedProviders: 0,
    totalFailures: totals.failures,
    includedFailures: totals.failures,
    omittedFailures: 0,
    totalModels,
    includedModels: totalModels,
    omittedModels: 0,
    totalGroups: totals.groups,
    includedGroups: totals.groups,
    omittedGroups: 0,
    truncated: false,
  }
  fitCatalogToBudget(output, groups, totals, maxChars)
  return output
}

/** True for one pending inbox list name. */
function isInboxTarget(target) {
  return target === 'next-turn' || target === 'next-step'
}

/** True for a non-negative safe integer. */
function isNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0
}

/** The RPC request id a queued or consumed user message carries, or null. */
function queuedRequestId(item) {
  const source = item && typeof item === 'object' ? item.source : null
  return source !== null && typeof source === 'object' && typeof source.rpcId === 'string' ? source.rpcId : null
}

/** Validate one splice's inserted messages. */
function validateInsertedMessages(inserted) {
  if (!Array.isArray(inserted)) throw new Error('inbox splice inserted messages are missing')
  for (const message of inserted) {
    if (message === null || typeof message !== 'object' || typeof message.id !== 'string' || message.id === '') {
      throw new Error('queued message id is missing')
    }
  }
}

/** Validate one inbox splice payload. */
function validateInboxSplice(data) {
  if (data === null || typeof data !== 'object') throw new Error('inbox splice data is missing')
  const { target, start, inserted } = data
  if (!isInboxTarget(target)) throw new Error(`unknown inbox target: ${String(target)}`)
  if (!isNonNegativeInteger(start)) throw new Error('inbox splice start is missing')
  const removedCount = data.removedCount === undefined ? 0 : data.removedCount
  if (!isNonNegativeInteger(removedCount)) throw new Error('inbox splice removedCount is invalid')
  validateInsertedMessages(inserted)
  return { target, start, removedCount, inserted }
}

/** Apply one validated inbox splice to the replay state. */
function applyInboxSplice(inbox, data) {
  const { target, start, removedCount, inserted } = validateInboxSplice(data)
  const list = inbox[target]
  if (start > list.length || start + removedCount > list.length) throw new Error('inbox splice is out of range')
  list.splice(start, removedCount, ...inserted)
}

/** One consumed user message matching the requested rpc id, or null. */
function consumedEntry(event, requestId) {
  if (requestId === null || event.type !== 'user/message') return null
  const data = event.data
  if (queuedRequestId(data) !== requestId) return null
  if (typeof data?.id !== 'string' || data.id === '') throw new Error('user message id is missing')
  return { itemId: data.id, requestId, target: 'next-turn', reason: 'consumed' }
}

/** Add one consumed entry once. */
function updateSkipped(skipped, event, requestId) {
  const entry = consumedEntry(event, requestId)
  if (entry === null) return
  if (!skipped.some((existing) => existing.itemId === entry.itemId)) skipped.push(entry)
}

/** Build the pending item list from both inbox targets. */
function pendingQueueItems(inbox, requestId) {
  const pending = []
  for (const target of ['next-turn', 'next-step']) {
    for (const message of inbox[target]) {
      const rpcId = queuedRequestId(message)
      if (requestId !== null && rpcId !== requestId) continue
      pending.push({ itemId: message.id, requestId: rpcId, target })
    }
  }
  return pending
}

/** Every helper the embedded in-host collector needs, in declaration order. */
const QUEUE_COLLECTOR_FUNCTIONS = [
  isInboxTarget,
  isNonNegativeInteger,
  queuedRequestId,
  validateInsertedMessages,
  validateInboxSplice,
  applyInboxSplice,
  consumedEntry,
  updateSkipped,
  pendingQueueItems,
  collectQueuedItems,
]

/** Source text for the self-contained in-host queue collector. */
export function queueCollectorSource() {
  return QUEUE_COLLECTOR_FUNCTIONS.map((fn) => fn.toString()).join('\n')
}

/**
 * Replay inbox splices from session events to list pending and consumed items.
 *
 * The host exposes pending input through the `inbox` projection and durable
 * `agent/inbox/spliced` events; replaying the splices keeps the answer derived
 * from `sc.inspect` events and independent of any list row field. A malformed
 * splice or missing message id throws rather than being read as an empty queue.
 *
 * @param {Array<object>} events Events from `sc.inspect`.
 * @param {string|null} [requestId] Restrict pending items and consumed matches to one request id.
 * @returns {{pending: Array<{itemId: string, requestId: string|null, target: string}>, skipped: Array<{itemId: string, requestId: string|null, target: string, reason: string}>}} Queue summary.
 */
export function collectQueuedItems(events, requestId = null) {
  if (!Array.isArray(events)) throw new Error('session events are missing')
  const inbox = { 'next-turn': [], 'next-step': [] }
  const skipped = []
  for (const event of events) {
    if (event === null || typeof event !== 'object') throw new Error('session event is missing')
    if (event.type === 'agent/inbox/spliced') applyInboxSplice(inbox, event.data)
    else updateSkipped(skipped, event, requestId)
  }
  return { pending: pendingQueueItems(inbox, requestId), skipped }
}

/**
 * Build the in-host expression that scans one session's pending queue.
 *
 * @param {string} sessionId Target session id.
 * @param {string|null} [requestId] Optional request id filter.
 * @returns {string} Expression returning {@link collectQueuedItems}.
 */
export function buildQueueScanExpression(sessionId, requestId = null) {
  if (typeof sessionId !== 'string' || sessionId === '') throw new OrchestrationError('sessionId is required', EXIT.usage)
  if (requestId !== null && (typeof requestId !== 'string' || requestId === '')) {
    throw new OrchestrationError('requestId must be a non-empty string', EXIT.usage)
  }
  const id = JSON.stringify(sessionId)
  return `
    const inspection = await sc.inspect(${id}, signal)
    if (inspection === null || typeof inspection !== 'object' || !Array.isArray(inspection.events)) throw new Error('inspect returned no events for ' + ${id})
    ${queueCollectorSource()}
    return collectQueuedItems(inspection.events, ${JSON.stringify(requestId)})`
}

/**
 * Build the in-host expression that removes one pending queue item.
 *
 * @param {string} sessionId Target session id.
 * @param {string} itemId Pending inbox item id.
 * @returns {string} Expression returning `{accepted: true}` or the not-found marker.
 */
export function buildQueueRemoveExpression(sessionId, itemId) {
  if (typeof sessionId !== 'string' || sessionId === '') throw new OrchestrationError('sessionId is required', EXIT.usage)
  if (typeof itemId !== 'string' || itemId === '') throw new OrchestrationError('itemId is required', EXIT.usage)
  const id = JSON.stringify(sessionId)
  const item = JSON.stringify(itemId)
  return `
    try {
      const result = await sc.updateQueue({ sessionId: ${id}, itemId: ${item}, action: { kind: 'remove' } }, signal)
      if (result === null || typeof result !== 'object' || typeof result.accepted !== 'boolean') throw new Error('updateQueue returned no accepted flag for ' + ${item})
      return { accepted: result.accepted }
    } catch (error) {
      if (error && error.code === 'session/queue-item-not-found') return { accepted: false, code: 'session/queue-item-not-found' }
      throw error
    }`
}

/**
 * Build the request object for `sc.rename`.
 *
 * A dispatcher titles each stage session `【执行】<stage id> …` right after
 * creation, because the title is the only marker that selects the larger
 * context cap pair. The stage id stays in the title for the runtime line.
 *
 * @param {string} sessionId Target session id.
 * @param {string} title New title; must carry the stage id and, for a stage session, the marker.
 * @returns {{sessionId: string, title: string}} Rename request.
 */
export function buildRenameRequest(sessionId, title) {
  if (typeof sessionId !== 'string' || sessionId === '') throw new OrchestrationError('sessionId is required', EXIT.usage)
  if (typeof title !== 'string' || title.trim() === '') throw new OrchestrationError('title is empty', EXIT.usage)
  return { sessionId, title }
}

/**
 * Build the in-host expression for the `permission` command.
 *
 * The host's `permissionPresets` service owns the write path: `apply` records
 * the durable preset and moves the sandbox and approval knobs. The services are
 * read through `root.reflect.get`, the same accessor the session controller is
 * bound through; `root.get` only sees the root fiber's own store and returns
 * nothing for a plugin-provided service. The approval callback appends the same
 * `approval/policy` event the service's own `set` path uses; the host exposes
 * no session-level approval setter that takes a bare session. The readback is
 * the `permissions` projection value the Web UI shows, so a call that resolved
 * to `custom` is refused instead of reported as applied.
 *
 * @param {string} sessionId Target session id.
 * @param {string} preset Configured preset name, such as `workspace-write` or `danger-full-access`.
 * @returns {string} Expression evaluated with `sc` and `root` in scope.
 */
export function buildPermissionExpression(sessionId, preset) {
  if (typeof sessionId !== 'string' || sessionId === '') throw new OrchestrationError('sessionId is required', EXIT.usage)
  if (typeof preset !== 'string' || !PERMISSION_PRESET.test(preset)) {
    throw new OrchestrationError('preset must be a lowercase preset name such as workspace-write or danger-full-access', EXIT.usage)
  }
  const id = JSON.stringify(sessionId)
  const name = JSON.stringify(preset)
  return `
    const presets = root.reflect.get('permissionPresets')
    if (presets === undefined) throw new Error('permissionPresets service is not mounted in this host')
    const sessions = root.reflect.get('sessions')
    const session = sessions?.get(${id})
    if (session === undefined) throw new Error('session not found: ' + ${id})
    const projections = root.reflect.get('sessionProjections')
    const title = projections?.snapshot(session, ['title'])?.values?.title ?? null
    const currentPermission = () => projections?.snapshot(session, ['permissions'])?.values?.permissions?.currentValue ?? null
    const previousValue = currentPermission()
    presets.apply(session, ${name}, (policy) => { session.append('approval/policy', { policy }) })
    const currentValue = currentPermission()
    return { sessionId: ${id}, preset: ${name}, title, previousValue, currentValue }`
}

/** The stage id one session title carries, or `null` when it carries none. */
export function stageIdOfTitle(title) {
  if (typeof title !== 'string') return null
  return STAGE_ID.exec(title)?.[1] ?? null
}

/**
 * One permission-log entry, with the field order the closeout check documents.
 *
 * `previousValue` is read from the host before the apply and `newValue` is the
 * requested preset, so an interrupted call still leaves both sides visible.
 * `title` and `previousValue` are `null` for the `archived` log-only action,
 * where the session is already closed and cannot be inspected.
 *
 * @param {{at: string, sessionId: string, title?: string|null, previousValue?: string|null, newValue: string, caller?: string}} input
 * @returns {{at: string, sessionId: string, title: string|null, previousValue: string|null, newValue: string, stageId: string|null, caller: string}} Log entry.
 */
export function permissionLogEntry(input) {
  return {
    at: input.at,
    sessionId: input.sessionId,
    title: typeof input.title === 'string' ? input.title : null,
    previousValue: typeof input.previousValue === 'string' ? input.previousValue : null,
    newValue: input.newValue,
    stageId: stageIdOfTitle(input.title),
    caller: typeof input.caller === 'string' && input.caller !== '' ? input.caller : 'unknown',
  }
}

/** Serialize one entry as one JSONL line. */
export function formatPermissionLogLine(entry) {
  return `${JSON.stringify(entry)}\n`
}

/**
 * Append one entry to the repository's permission log.
 *
 * @param {string} root Repository root.
 * @param {object} entry Entry from {@link permissionLogEntry}.
 * @returns {string} The absolute log path.
 */
export function appendPermissionLog(root, entry) {
  const path = join(resolve(root), ...PERMISSION_LOG_RELATIVE_PATH.split('/'))
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, formatPermissionLogLine(entry), 'utf8')
  return path
}

/**
 * Refuse a permission result that did not land on the requested preset.
 *
 * `currentValue` is the effective value the projection reports. A host whose
 * knobs match no configured preset reports `custom`, and a write that silently
 * failed must not be read as success.
 *
 * @param {any} result Value returned by the in-host expression.
 * @param {string} preset Preset the caller requested.
 * @returns {any} The result, unchanged.
 */
export function assertPermissionApplied(result, preset) {
  if (result === null || typeof result !== 'object') {
    throw new OrchestrationError('permission call returned no value', EXIT.callFailed)
  }
  const applied = result.preset
  const current = result.currentValue
  if (applied !== preset || current !== preset) {
    throw new OrchestrationError(
      `permission preset not applied: requested ${preset}, preset ${String(applied)}, current ${String(current)}`,
      EXIT.callFailed,
    )
  }
  return result
}

/**
 * Reduce one `sc.inspect` value to a bounded summary.
 *
 * @param {any} value Inspection value.
 * @param {number} count Requested event count.
 * @returns {{meta: any, eventCount: number, lastTurnEndSeq: number, tail: Array<{seq: number, type: string, time: number}>}} Summary.
 */
export function summarizeInspection(value, count = 20) {
  if (value === null || typeof value !== 'object') throw new OrchestrationError('inspect returned no value', EXIT.callFailed)
  const events = Array.isArray(value.events) ? value.events : []
  const size = Math.min(Math.max(1, count), MAX_EVENT_TAIL)
  const lastTurnEndSeq = events.reduce((latest, event) => {
    if (event?.type !== 'turn/end') return latest
    const seq = event.seq
    return Number.isSafeInteger(seq) && seq >= 0 ? Math.max(latest, seq) : latest
  }, 0)
  return {
    meta: value.meta ?? null,
    eventCount: events.length,
    lastTurnEndSeq,
    tail: events.slice(-size).map((event) => ({ seq: event.seq, type: event.type, time: event.time })),
  }
}

/** Parse a positive integer argument with a bound. */
export function parseCount(raw, fallback = 20) {
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_EVENT_TAIL) {
    throw new OrchestrationError(`event count must be an integer from 1 to ${MAX_EVENT_TAIL}`, EXIT.usage)
  }
  return value
}

/** Read a JSON request file and require an object. */
function readRequestFile(path) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new OrchestrationError(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`, EXIT.usage)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OrchestrationError(`${path} must contain a JSON object`, EXIT.usage)
  }
  return parsed
}

/** List inspector targets on the given ports. */
async function probeTargetPort(port, timeoutMs, fetchImpl) {
  const controller = new AbortController()
  const timeoutMessage = `targets request timed out after ${String(timeoutMs)}ms`
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error(timeoutMessage))
  }, timeoutMs)
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/json/list`, { signal: controller.signal })
    const list = await response.json()
    const targets = list.map((target) => ({ port, id: target.id, title: target.title, type: target.type, ws: target.webSocketDebuggerUrl }))
    return { targets, error: null, timedOut: false }
  } catch (error) {
    const message = timedOut ? timeoutMessage : error instanceof Error ? error.message : String(error)
    return { targets: [], error: message, timedOut }
  } finally {
    clearTimeout(timer)
  }
}

async function targets(ports, timeoutMs = DEFAULT_CALL_TIMEOUT_MS, fetchImpl = fetch) {
  const results = []
  const outcomes = []
  for (const port of ports) {
    const probed = await probeTargetPort(port, timeoutMs, fetchImpl)
    results.push(...probed.targets)
    if (probed.error === null) {
      results.push({ port, targets: probed.targets })
      outcomes.push({ failed: false, timedOut: false })
      continue
    }
    results.push({ port, error: probed.error })
    outcomes.push({ failed: true, timedOut: probed.timedOut })
  }
  const allFailed = outcomes.length > 0 && outcomes.every((outcome) => outcome.failed)
  if (allFailed) {
    const reasons = results.map((entry) => `${entry.port}: ${entry.error}`).join('; ')
    const message = `no inspector target answered on ${ports.join(', ')} (${reasons})`
    const allTimedOut = outcomes.every((outcome) => outcome.timedOut)
    throw new OrchestrationError(message, allTimedOut ? EXIT.callFailed : EXIT.usage)
  }
  return results
}

/** Return the host facts needed to confirm the right process, without argv. */
async function where(wsUrl, timeoutMs) {
  return inspectorCall(wsUrl, timeoutMs, (send) => evaluateInHost(send, `(() => {
    const entry = ${hostEntryExpression()}
    const req = process.getBuiltinModule('module').createRequire(entry)
    const resolvePackage = (name) => { try { return req.resolve(name) } catch (error) { return 'unresolved: ' + error.message } }
    const profileIndex = process.argv.indexOf('--profile')
    return {
      pid: process.pid,
      execPath: process.execPath,
      cwd: process.cwd(),
      profile: process.env.DSH_PROFILE ?? (profileIndex >= 0 ? process.argv[profileIndex + 1] : null),
      entry,
      cordis: resolvePackage('@deepseek-ai/cordis'),
      sessionController: resolvePackage('@deepseek-ai/dsh-api-session-controller/package.json'),
    }
  })()`))
}

/** List visible sessions as a bounded array. */
async function list(wsUrl, ctx) {
  return ctx.callController(wsUrl, `
    const value = await sc.list({}, signal)
    return (value?.items ?? []).slice(0, 40).map((item) => ({
      sessionId: item.sessionId,
      running: item.running,
      blank: item.blank,
      cwd: item.cwd,
      parentSessionId: item.parentSessionId,
      origin: item.origin,
      updatedAt: item.updatedAt,
    }))`, ctx.timeoutMs)
}

/** Inspect one session and print a bounded summary. */
async function inspect(wsUrl, sessionId, count, ctx) {
  const value = await ctx.callController(wsUrl, `return await sc.inspect(${JSON.stringify(sessionId)}, signal)`, ctx.timeoutMs)
  return summarizeInspection(value, count)
}

/** Read one text file or fail with the usage code. */
function readTextFile(path, reader) {
  try {
    return reader(path, 'utf8')
  } catch (error) {
    throw new OrchestrationError(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`, EXIT.usage)
  }
}

/** Validate the queue scan result before any removal call. */
function assertQueueScan(scan) {
  if (scan === null || typeof scan !== 'object' || !Array.isArray(scan.pending) || !Array.isArray(scan.skipped)) {
    throw new OrchestrationError('queue scan returned no pending/skipped lists', EXIT.callFailed)
  }
  const checked = (items, label) => items.map((item) => {
    if (item === null || typeof item !== 'object' || typeof item.itemId !== 'string' || item.itemId === '') {
      throw new OrchestrationError(`${label} queue item is missing itemId`, EXIT.callFailed)
    }
    if (item.target !== 'next-turn' && item.target !== 'next-step') {
      throw new OrchestrationError(`${label} queue item is missing target`, EXIT.callFailed)
    }
    return {
      itemId: item.itemId,
      requestId: typeof item.requestId === 'string' ? item.requestId : null,
      target: item.target,
      reason: typeof item.reason === 'string' ? item.reason : null,
    }
  })
  return {
    pending: checked(scan.pending, 'pending'),
    skipped: checked(scan.skipped, 'skipped'),
  }
}

/** Parse one queue-clear selector token and return its kind, value, and next index. */
function parseQueueClearToken(args, index, usage) {
  const arg = args[index]
  if (arg === '--all') return { kind: 'all', nextIndex: index }
  if (arg === '--request-id' || arg.startsWith('--request-id=')) {
    const separate = arg === '--request-id'
    const value = separate ? args[index + 1] : arg.slice('--request-id='.length)
    if (!value || (separate && value.startsWith('--'))) throw new OrchestrationError(usage, EXIT.usage)
    return { kind: 'request', value, nextIndex: separate ? index + 1 : index }
  }
  throw new OrchestrationError(usage, EXIT.usage)
}

/**
 * Parse queue-clear's required selector: exactly one `--request-id <id>` or `--all`.
 * Omitting both must fail as usage so a typo cannot clear the whole queue.
 */
function parseQueueClearOptions(args, usage) {
  let requestId = null
  let all = false
  for (let index = 0; index < args.length; index += 1) {
    const token = parseQueueClearToken(args, index, usage)
    index = token.nextIndex
    if (token.kind === 'all') {
      if (all) throw new OrchestrationError('--all may be given only once', EXIT.usage)
      all = true
      continue
    }
    if (requestId !== null) throw new OrchestrationError('--request-id may be given only once', EXIT.usage)
    requestId = token.value
  }
  if (all && requestId !== null) throw new OrchestrationError('--all and --request-id are mutually exclusive', EXIT.usage)
  if (!all && requestId === null) throw new OrchestrationError(usage, EXIT.usage)
  return { requestId, all }
}

/** Let the host choose the session fields the dispatcher needs. */
function print(value) {
  console.log(JSON.stringify(value, null, 2))
}

/** Map a thrown error to one line plus its exit code. */
function report(error) {
  if (error instanceof OrchestrationError) {
    console.error(error.message)
    return error.exitCode
  }
  console.error(error instanceof Error ? error.message : String(error))
  return EXIT.usage
}

/** The one usage line every missing-command error carries. */
const COMMANDS = 'commands: targets | where | list | inspect | create | rename | prompt | steer | cancel | models | model | queue-clear | permission'

/** Require one positional argument or fail with the command's usage line. */
function requireArg(args, index, usage) {
  const value = args[index]
  if (value === undefined || value === '') throw new OrchestrationError(usage, EXIT.usage)
  return value
}

/** Command handlers, keyed by CLI verb. */
const HANDLERS = Object.freeze({
  targets(args, ctx) {
    if (args.length === 0) throw new OrchestrationError('usage: targets <port>...', EXIT.usage)
    return targets(args, ctx.timeoutMs, ctx.fetch)
  },
  where(args, ctx) {
    return where(requireArg(args, 0, 'usage: where <WS>'), ctx.timeoutMs)
  },
  list(args, ctx) {
    return list(requireArg(args, 0, 'usage: list <WS>'), ctx)
  },
  inspect(args, ctx) {
    const usage = 'usage: inspect <WS> <sessionId> [n]'
    const wsUrl = requireArg(args, 0, usage)
    const sessionId = requireArg(args, 1, usage)
    return inspect(wsUrl, sessionId, parseCount(args[2]), ctx)
  },
  create(args, ctx) {
    const usage = 'usage: create <WS> <request.json>'
    const wsUrl = requireArg(args, 0, usage)
    const requestFile = requireArg(args, 1, usage)
    return ctx.callController(wsUrl, `return await sc.create(${JSON.stringify(readRequestFile(requestFile))})`, ctx.timeoutMs)
  },
  rename(args, ctx) {
    const usage = 'usage: rename <WS> <sessionId> <title>'
    const wsUrl = requireArg(args, 0, usage)
    const sessionId = requireArg(args, 1, usage)
    const title = requireArg(args, 2, usage)
    return ctx.callController(wsUrl, `return await sc.rename(${JSON.stringify(buildRenameRequest(sessionId, title))})`, ctx.timeoutMs)
  },
  async prompt(args, ctx) {
    const usage = 'usage: prompt <WS> <sessionId> <text-file> [requestId]'
    const wsUrl = requireArg(args, 0, usage)
    const sessionId = requireArg(args, 1, usage)
    const textFile = requireArg(args, 2, usage)
    const request = buildPromptRequest({ sessionId, text: readTextFile(textFile, ctx.readFileSync), requestId: args[3] })
    const result = await ctx.callController(wsUrl, `return await sc.prompt(${JSON.stringify(request)}, signal)`, ctx.timeoutMs)
    return { requestId: request.requestId, result }
  },
  async steer(args, ctx) {
    const usage = 'usage: steer <WS> <sessionId> <text-file> [requestId]'
    const wsUrl = requireArg(args, 0, usage)
    const sessionId = requireArg(args, 1, usage)
    const textFile = requireArg(args, 2, usage)
    const request = buildSteerRequest({ sessionId, text: readTextFile(textFile, ctx.readFileSync), requestId: args[3] })
    const result = await ctx.callController(wsUrl, `return await sc.prompt(${JSON.stringify(request)}, signal)`, ctx.timeoutMs)
    return { requestId: request.requestId, result }
  },
  cancel(args, ctx) {
    const usage = 'usage: cancel <WS> <request.json>'
    const wsUrl = requireArg(args, 0, usage)
    const requestFile = requireArg(args, 1, usage)
    return ctx.callController(wsUrl, `return await sc.cancel(${JSON.stringify(readRequestFile(requestFile))})`, ctx.timeoutMs)
  },
  async models(args, ctx) {
    const wsUrl = requireArg(args, 0, 'usage: models <WS>')
    const catalog = await ctx.callController(wsUrl, 'return await sc.modelCatalog()', ctx.timeoutMs)
    return summarizeModelCatalog(catalog)
  },
  async model(args, ctx) {
    const usage = 'usage: model <WS> <sessionId> <provider> <model> <effort>'
    const wsUrl = requireArg(args, 0, usage)
    const sessionId = requireArg(args, 1, usage)
    const provider = requireArg(args, 2, usage)
    const model = requireArg(args, 3, usage)
    const effort = requireArg(args, 4, usage)
    const request = buildModelRequest({ sessionId, provider, model, effort })
    const value = await ctx.callController(wsUrl, buildModelExpression(request), ctx.timeoutMs)
    assertModelSelection(value, request)
    return { sessionId, selected: value.selected, readback: value.readback }
  },
  async 'queue-clear'(args, ctx) {
    const usage = 'usage: queue-clear <WS> <sessionId> (--request-id <id> | --all)'
    const wsUrl = requireArg(args, 0, usage)
    const sessionId = requireArg(args, 1, usage)
    const options = parseQueueClearOptions(args.slice(2), usage)
    const scan = await ctx.callController(wsUrl, buildQueueScanExpression(sessionId, options.requestId), ctx.timeoutMs)
    const found = assertQueueScan(scan)
    const cleared = []
    const skipped = found.skipped.map((item) => ({
      itemId: item.itemId,
      requestId: item.requestId,
      target: item.target,
      reason: item.reason ?? 'consumed',
    }))
    for (const item of found.pending) {
      if (item.target !== 'next-turn') continue
      const outcome = await ctx.callController(wsUrl, buildQueueRemoveExpression(sessionId, item.itemId), ctx.timeoutMs)
      if (outcome === null || typeof outcome !== 'object' || typeof outcome.accepted !== 'boolean') {
        throw new OrchestrationError(`updateQueue returned no accepted flag for ${item.itemId}`, EXIT.callFailed)
      }
      if (outcome.accepted === true) {
        cleared.push({ itemId: item.itemId, requestId: item.requestId, target: item.target })
      } else if (outcome.code === 'session/queue-item-not-found') {
        skipped.push({ itemId: item.itemId, requestId: item.requestId, target: item.target, reason: 'consumed' })
      } else {
        throw new OrchestrationError(`queue removal failed for ${item.itemId}: ${String(outcome.code ?? 'unknown')}`, EXIT.callFailed)
      }
    }
    return { sessionId, requestId: options.requestId, cleared, skipped }
  },
  async permission(args, ctx) {
    const usage = 'usage: permission <WS> <sessionId> <preset> [caller]'
    const wsUrl = requireArg(args, 0, usage)
    const sessionId = requireArg(args, 1, usage)
    const preset = requireArg(args, 2, usage)
    const caller = args[3]
    const at = new Date().toISOString()
    if (preset === ARCHIVED_PRESET) {
      // The session is closed, so there is nothing to inspect: this action only
      // records that the run ended the super-mode session by closing it.
      const entry = permissionLogEntry({ at, sessionId, previousValue: null, title: null, newValue: preset, caller })
      const path = appendPermissionLog(ctx.cwd, entry)
      return { sessionId, preset, log: { path, entry } }
    }
    const result = await ctx.callController(wsUrl, buildPermissionExpression(sessionId, preset), ctx.timeoutMs)
    assertPermissionApplied(result, preset)
    const entry = permissionLogEntry({
      at,
      sessionId,
      title: result.title,
      previousValue: result.previousValue,
      newValue: preset,
      caller,
    })
    let path
    try {
      path = appendPermissionLog(ctx.cwd, entry)
    } catch (error) {
      throw new OrchestrationError(
        `permission applied but the audit log could not be written: ${error instanceof Error ? error.message : String(error)}`,
        EXIT.callFailed,
      )
    }
    return { ...result, log: { path, entry } }
  },
})

/** Build the per-command context from optional injected dependencies. */
function commandContext(deps, timeoutMs) {
  return {
    timeoutMs,
    callController: deps.callController ?? callController,
    readFileSync: deps.readFileSync ?? readFileSync,
    fetch: deps.fetch ?? fetch,
    cwd: deps.cwd ?? process.cwd(),
  }
}

/**
 * Run one CLI command and return its JSON value.
 *
 * `deps` is for tests: it can replace the inspector call and file reader with
 * fakes, so argument validation and failure mapping run without a host.
 */
export async function runCommand(command, args, deps = {}) {
  const handler = HANDLERS[command]
  if (handler === undefined) throw new OrchestrationError(COMMANDS, EXIT.usage)
  // A timeout option must not disappear between a selector and its missing ID.
  const selector = command === 'queue-clear' ? args.indexOf('--request-id', 2) : -1
  if (selector >= 0 && args[selector + 1]?.startsWith('--timeout-ms')) {
    throw new OrchestrationError('Use --request-id=<id> for an ID starting with --', EXIT.usage)
  }
  const resolved = resolveCallTimeout(args, deps.env ?? process.env)
  return handler(resolved.args, commandContext(deps, resolved.timeoutMs))
}

/** CLI entry. */
async function main() {
  const [command, ...args] = process.argv.slice(2)
  if (command === undefined) {
    console.error(COMMANDS)
    process.exitCode = EXIT.usage
    return
  }
  try {
    print(await runCommand(command, args))
  } catch (error) {
    process.exitCode = report(error)
  }
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) await main()
