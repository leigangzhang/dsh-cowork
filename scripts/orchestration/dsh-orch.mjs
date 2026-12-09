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
 *   node dsh-orch.mjs cancel  <WS> <request.json>    sc.cancel(request)
 *   node dsh-orch.mjs permission <WS> <sessionId> <preset> [caller]
 *                                                    set one session's permission preset
 *                                                    and append the audit line
 *   node dsh-orch.mjs permission <WS> <sessionId> archived [caller]
 *                                                    log that the session was closed
 *                                                    instead of switched back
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

/** Upper bound for one inspector call. */
const CALL_TIMEOUT_MS = 30_000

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

/**
 * Open one inspector connection.
 *
 * @param {string} wsUrl Inspector `webSocketDebuggerUrl`.
 * @returns {Promise<{send: (method: string, params?: object) => Promise<any>, close: () => void}>} Connection helpers.
 */
export async function connectInspector(wsUrl) {
  const ws = new WebSocket(wsUrl)
  const pending = new Map()
  let nextId = 0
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
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), CALL_TIMEOUT_MS)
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
  return { send, close: () => ws.close() }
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
 * @returns {Promise<any>} The expression's value.
 */
export async function callController(wsUrl, body) {
  const { send, close } = await connectInspector(wsUrl)
  try {
    await bindSessionController(send)
    return await evaluateInHost(send, `(async () => {
      const sc = globalThis.__orchSC
      const root = globalThis.__orchRoot
      const signal = new AbortController().signal
      ${body}
    })()`)
  } catch (error) {
    if (error instanceof OrchestrationError) throw error
    throw new OrchestrationError(`call failed: ${error instanceof Error ? error.message : String(error)}`, EXIT.callFailed)
  } finally {
    close()
  }
}

/**
 * Build the request object for `sc.prompt`.
 *
 * @param {{sessionId: string, text: string, requestId?: string}} input Prompt input.
 * @returns {{requestId: string, sessionId: string, mode: 'queue', content: Array<{type: 'text', text: string}>}} Prompt request.
 */
export function buildPromptRequest(input) {
  if (typeof input.sessionId !== 'string' || input.sessionId === '') throw new OrchestrationError('sessionId is required', EXIT.usage)
  if (typeof input.text !== 'string' || input.text === '') throw new OrchestrationError('prompt text is empty', EXIT.usage)
  return {
    requestId: input.requestId ?? randomUUID(),
    sessionId: input.sessionId,
    mode: 'queue',
    content: [{ type: 'text', text: input.text }],
  }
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
 * @returns {{meta: any, eventCount: number, tail: Array<{seq: number, type: string, time: number}>}} Summary.
 */
export function summarizeInspection(value, count = 20) {
  if (value === null || typeof value !== 'object') throw new OrchestrationError('inspect returned no value', EXIT.callFailed)
  const events = Array.isArray(value.events) ? value.events : []
  const size = Math.min(Math.max(1, count), MAX_EVENT_TAIL)
  return {
    meta: value.meta ?? null,
    eventCount: events.length,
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
async function targets(ports) {
  const results = []
  for (const port of ports) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`)
      const list = await response.json()
      for (const target of list) {
        results.push({ port, id: target.id, title: target.title, type: target.type, ws: target.webSocketDebuggerUrl })
      }
    } catch (error) {
      results.push({ port, error: error instanceof Error ? error.message : String(error) })
    }
  }
  if (results.length > 0 && results.every((entry) => entry.error !== undefined)) {
    throw new OrchestrationError(`no inspector target answered on ${ports.join(', ')}`, EXIT.usage)
  }
  return results
}

/** Return the host facts needed to confirm the right process, without argv. */
async function where(wsUrl) {
  const { send, close } = await connectInspector(wsUrl)
  try {
    return await evaluateInHost(send, `(() => {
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
    })()`)
  } finally {
    close()
  }
}

/** List visible sessions as a bounded array. */
async function list(wsUrl) {
  return callController(wsUrl, `
    const value = await sc.list({}, signal)
    return (value?.items ?? []).slice(0, 40).map((item) => ({
      sessionId: item.sessionId,
      running: item.running,
      blank: item.blank,
      cwd: item.cwd,
      parentSessionId: item.parentSessionId,
      origin: item.origin,
      updatedAt: item.updatedAt,
    }))`)
}

/** Inspect one session and print a bounded summary. */
async function inspect(wsUrl, sessionId, count) {
  const value = await callController(wsUrl, `return await sc.inspect(${JSON.stringify(sessionId)}, signal)`)
  return summarizeInspection(value, count)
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
const COMMANDS = 'commands: targets | where | list | inspect | create | rename | prompt | cancel | permission'

/** Require one positional argument or fail with the command's usage line. */
function requireArg(args, index, usage) {
  const value = args[index]
  if (value === undefined || value === '') throw new OrchestrationError(usage, EXIT.usage)
  return value
}

/** Command handlers, keyed by CLI verb. */
const HANDLERS = Object.freeze({
  targets(args) {
    if (args.length === 0) throw new OrchestrationError('usage: targets <port>...', EXIT.usage)
    return targets(args)
  },
  where(args) {
    return where(requireArg(args, 0, 'usage: where <WS>'))
  },
  list(args) {
    return list(requireArg(args, 0, 'usage: list <WS>'))
  },
  inspect(args) {
    const wsUrl = requireArg(args, 0, 'usage: inspect <WS> <sessionId> [n]')
    const sessionId = requireArg(args, 1, 'usage: inspect <WS> <sessionId> [n]')
    return inspect(wsUrl, sessionId, parseCount(args[2]))
  },
  create(args) {
    const wsUrl = requireArg(args, 0, 'usage: create <WS> <request.json>')
    const requestFile = requireArg(args, 1, 'usage: create <WS> <request.json>')
    return callController(wsUrl, `return await sc.create(${JSON.stringify(readRequestFile(requestFile))})`)
  },
  rename(args) {
    const usage = 'usage: rename <WS> <sessionId> <title>'
    const wsUrl = requireArg(args, 0, usage)
    const sessionId = requireArg(args, 1, usage)
    const title = requireArg(args, 2, usage)
    return callController(wsUrl, `return await sc.rename(${JSON.stringify(buildRenameRequest(sessionId, title))})`)
  },
  async prompt(args) {
    const usage = 'usage: prompt <WS> <sessionId> <text-file> [requestId]'
    const wsUrl = requireArg(args, 0, usage)
    const sessionId = requireArg(args, 1, usage)
    const textFile = requireArg(args, 2, usage)
    const request = buildPromptRequest({ sessionId, text: readFileSync(textFile, 'utf8'), requestId: args[3] })
    const result = await callController(wsUrl, `return await sc.prompt(${JSON.stringify(request)}, signal)`)
    return { requestId: request.requestId, result }
  },
  cancel(args) {
    const wsUrl = requireArg(args, 0, 'usage: cancel <WS> <request.json>')
    const requestFile = requireArg(args, 1, 'usage: cancel <WS> <request.json>')
    return callController(wsUrl, `return await sc.cancel(${JSON.stringify(readRequestFile(requestFile))})`)
  },
  async permission(args) {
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
      const path = appendPermissionLog(process.cwd(), entry)
      return { sessionId, preset, log: { path, entry } }
    }
    const result = await callController(wsUrl, buildPermissionExpression(sessionId, preset))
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
      path = appendPermissionLog(process.cwd(), entry)
    } catch (error) {
      throw new OrchestrationError(
        `permission applied but the audit log could not be written: ${error instanceof Error ? error.message : String(error)}`,
        EXIT.callFailed,
      )
    }
    return { ...result, log: { path, entry } }
  },
})

/** Run one CLI command and return its JSON value. */
export async function runCommand(command, args) {
  const handler = HANDLERS[command]
  if (handler === undefined) throw new OrchestrationError(COMMANDS, EXIT.usage)
  return handler(args)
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
