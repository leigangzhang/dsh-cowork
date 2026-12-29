/**
 * Deterministic Anthropic-Messages endpoint for the versioned E2E lane.
 *
 * The host reaches this server through the plugin's public `baseURL` provider
 * setting, so the real DeepSeek adapter, retry policy, stream translator and
 * agent loop all run unchanged; only the provider bytes are scripted. It is
 * keyless and never opens a network connection.
 *
 * A scenario installs one handler. The handler sees the request role (derived
 * from the preset persona in the system prompt), the latest user text and the
 * tool results the agent loop returned, and answers with text or one tool call.
 * Every request and paired tool result is retained here, so a scenario can
 * assert what a session actually executed instead of trusting a prompt.
 */

import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'

/** One scripted assistant reply: final text, or one tool call, with optional provider usage. */
export function text(value, usage) {
  return { text: value, usage }
}

/** One scripted tool call, with optional provider usage. */
export function tool(name, input = {}, usage) {
  return { tool: { name, input }, usage }
}

/** The role a request belongs to, from the persona the plugin registered. */
export function requestRole(system) {
  if (system.includes('You are the cowork master for this repository.')) return 'master'
  if (system.includes('You are one cowork topic session in this repository')) return 'topic'
  if (system.includes('You are the independent reviewer of one cowork review request')) return 'reviewer'
  return 'other'
}

/** Flatten one tool_result content value to text. */
function flattenContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (block?.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .join('\n')
}

/** The host's fixed opening line of a materialized runtime-context snapshot. */
const RUNTIME_CONTEXT_PREFIX = 'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.'

/** DSH 0.4 wraps the runtime-context snapshot in its own system-reminder block. */
const RUNTIME_CONTEXT_REMINDER_PREFIX = '<system-reminder>\nThe following information describes your current session'
const EMPTY_RUNTIME_CONTEXT_REMINDER_PREFIX = '<system-reminder>\nCurrent runtime context: none.'
const SYSTEM_REMINDER_CLOSE = '</system-reminder>'

/**
 * One text block without the host's runtime-context snapshot.
 *
 * The snapshot is a dynamic system note the host appends to the user turn, not
 * text the scenario prompted. Handlers parse instructions from `prompt`, so the
 * snapshot stays available in the dedicated `runtimeContext` field instead of
 * leaking into instruction parsing.
 *
 * @param {string} text One user text block.
 * @returns {string} The block before the snapshot, unchanged when it carries none.
 */
function withoutRuntimeContext(text) {
  let result = text
  const legacyStart = result.indexOf(RUNTIME_CONTEXT_PREFIX)
  if (legacyStart >= 0) result = result.slice(0, legacyStart)
  for (const opening of [RUNTIME_CONTEXT_REMINDER_PREFIX, EMPTY_RUNTIME_CONTEXT_REMINDER_PREFIX]) {
    const start = result.indexOf(opening)
    if (start < 0) continue
    const close = result.indexOf(SYSTEM_REMINDER_CLOSE, start + opening.length)
    result = close < 0
      ? result.slice(0, start)
      : result.slice(0, start) + result.slice(close + SYSTEM_REMINDER_CLOSE.length)
  }
  return result
}

/** The instruction marker before a scenario's embedded JSON arguments. */
const PARAMETER_MARKER = 'arguments (JSON):'

/**
 * Parse the JSON object an instruction embeds after its `(JSON):` marker.
 *
 * DSH 0.4 appends host reminders after the instruction on the same user turn,
 * so the object ends before the end of `prompt`; scan to its matching brace
 * instead of parsing the whole suffix. The first marker belongs to the
 * instruction: the argument JSON itself or a trailing reminder may repeat the
 * marker, so searching from the end can select a literal or the reminder's
 * object instead of the instruction's arguments.
 *
 * @param {string} prompt The instruction the scenario prompted.
 * @returns {Record<string, unknown> | null} Parsed arguments, or null when no complete object exists.
 */
export function instructionJson(prompt) {
  const markerIndex = prompt.indexOf(PARAMETER_MARKER)
  const start = markerIndex >= 0
    ? prompt.indexOf('{', markerIndex + PARAMETER_MARKER.length)
    : prompt.lastIndexOf('{"')
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < prompt.length; index += 1) {
    const char = prompt[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
    } else if (char === '{') {
      depth += 1
    } else if (char === '}') {
      depth -= 1
      if (depth === 0) {
        try {
          const parsed = JSON.parse(prompt.slice(start, index + 1))
          return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
        } catch {
          return null
        }
      }
    }
  }
  return null
}

/** The latest user message's instruction text, ignoring tool_result and runtime-context blocks. */
function latestUserText(messages) {
  for (let index = (messages ?? []).length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    return (message.content ?? [])
      .map((block) => (block?.type === 'text' && typeof block.text === 'string' ? withoutRuntimeContext(block.text) : ''))
      .join('\n')
  }
  return ''
}

/** The marker every dsh-cowork runtime-context snapshot starts its own section with. */
const RUNTIME_CONTEXT_MARKER = '【cowork:runtime-context】'

/**
 * The newest runtime-context line a request carried, or an empty string.
 *
 * The host appends the dynamic snapshot as a user-role message; consecutive
 * user messages merge on the wire, so the line is one text block among the
 * latest user content. A scenario asserts what the model actually received,
 * not the projection the host meant to send.
 *
 * @param {object[] | undefined} messages Provider Messages array.
 * @returns {string} The line from the marker on, or an empty string.
 */
function runtimeContextOf(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  for (let block = content.length - 1; block >= 0; block -= 1) {
    const text = content[block]?.text
    if (content[block]?.type !== 'text' || typeof text !== 'string') continue
    const start = text.indexOf(RUNTIME_CONTEXT_MARKER)
    if (start >= 0) return text.slice(start)
  }
  return ''
}

function latestRuntimeContext(messages) {
  for (let index = (messages ?? []).length - 1; index >= 0; index -= 1) {
    const line = runtimeContextOf(messages[index])
    if (line !== '') return line
  }
  return ''
}

function sse(events) {
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

/** Default provider usage of one scripted reply: the numbers older scenarios pin. */
const DEFAULT_INPUT_TOKENS = 10
const DEFAULT_OUTPUT_TOKENS = 5

/**
 * The provider usage one scripted reply reports.
 *
 * A reply overrides `inputTokens` to make the next step's context-pressure
 * sample observable; omitted fields keep the historic defaults, so existing
 * scenarios record the same bytes as before.
 *
 * @param {{ inputTokens?: number, outputTokens?: number } | undefined} usage Reply usage.
 * @returns {{ inputTokens: number, outputTokens: number }} Total usage.
 */
function replyUsage(usage) {
  return {
    inputTokens: Number.isSafeInteger(usage?.inputTokens) ? usage.inputTokens : DEFAULT_INPUT_TOKENS,
    outputTokens: Number.isSafeInteger(usage?.outputTokens) ? usage.outputTokens : DEFAULT_OUTPUT_TOKENS,
  }
}

/** The opening SSE frame carrying the reply's prompt-side usage. */
function startMessage(usage) {
  return {
    type: 'message_start',
    message: {
      id: `msg_${randomUUID()}`,
      type: 'message',
      role: 'assistant',
      model: 'scripted-e2e',
      content: [],
      usage: { input_tokens: usage.inputTokens, output_tokens: 0 },
    },
  }
}

/** The closing settlement frame carrying the reply's output usage. */
function deltaFrame(stopReason, usage) {
  return { type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: usage.outputTokens } }
}

function textEvents(value, usage) {
  const settled = replyUsage(usage)
  return sse([
    startMessage(settled),
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: value } },
    { type: 'content_block_stop', index: 0 },
    deltaFrame('end_turn', settled),
    { type: 'message_stop' },
  ])
}

function toolEvents(id, name, input, usage) {
  const settled = replyUsage(usage)
  return sse([
    startMessage(settled),
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
    },
    { type: 'content_block_stop', index: 0 },
    deltaFrame('tool_use', settled),
    { type: 'message_stop' },
  ])
}

/** DeepSeek routing's JSON-only reply; unrelated to the scenario personas. */
const ROUTING_REPLY = '{"topicId":null,"confidence":0.4}'

/**
 * The tool results the latest request message carried.
 *
 * @param {object} last Latest message, if any.
 * @param {Map<string, string>} toolNames Tool-use id to tool name.
 * @returns {object[]} Recorded tool results.
 */
function recordedToolResults(last, toolNames) {
  return (last?.content ?? [])
    .filter((block) => block?.type === 'tool_result')
    .map((block) => ({
      toolName: toolNames.get(block.tool_use_id) ?? 'unknown',
      toolUseId: block.tool_use_id,
      isError: block.is_error === true,
      text: flattenContent(block.content),
    }))
}

/**
 * The wire reasoning effort the agent loop resolved.
 *
 * @param {object} payload Parsed Messages request body.
 * @returns {string} The effort value, empty when the request carries none.
 */
function recordedEffort(payload) {
  if (typeof payload.output_config?.effort === 'string') return payload.output_config.effort
  return payload.thinking?.type === 'disabled' ? 'off' : ''
}

/**
 * Build the ledger record for one scripted request.
 *
 * @param {object} payload Parsed Messages request body.
 * @param {import('node:http').IncomingMessage} request The provider request.
 * @param {{ index: number, toolNames: Map<string, string>, prompt: string }} context Ledger position, tool-name map, and latest user text.
 * @returns {object} The record retained in `calls`.
 */
function requestRecordOf(payload, request, context) {
  const system = typeof payload.system === 'string' ? payload.system : ''
  const last = (payload.messages ?? []).at(-1)
  return {
    index: context.index,
    sessionId: String(request.headers['x-deepseek-harness-session-id'] ?? ''),
    role: requestRole(system),
    // The wire model and effort prove which selection the agent loop resolved;
    // a scenario can assert inheritance from the Session.
    model: typeof payload.model === 'string' ? payload.model : '',
    effort: recordedEffort(payload),
    compact: request.headers['x-deepseek-harness-compact'] === '1',
    prompt: context.prompt.slice(0, 500),
    runtimeContext: latestRuntimeContext(payload.messages),
    toolResults: recordedToolResults(last, context.toolNames),
    tools: (payload.tools ?? []).map((definition) => definition.name),
    reply: null,
    error: null,
    system,
    toolDefinitions: payload.tools,
  }
}

/**
 * Resolve the reply for one recorded request.
 *
 * The routing fallback is a plugin-internal call with no preset persona; it is
 * answered before a scenario handler can shadow the JSON.
 *
 * @param {{ handler: object | null, errors: Error[], record: object, prompt: string }} context Handler, failure sink, record, and full prompt.
 * @returns {{ tool?: { name: string, input: object }, text?: string, usage?: { inputTokens?: number, outputTokens?: number } }} The scripted reply.
 */
function scriptedReply(context) {
  const { record } = context
  let reply = null
  try {
    if (record.system.includes('routing fallback of a cowork master session')) reply = text(ROUTING_REPLY)
    else if (context.handler !== null) {
      reply = context.handler({
        role: record.role,
        sessionId: record.sessionId,
        prompt: context.prompt,
        toolResults: record.toolResults,
        tools: record.tools,
        index: record.index,
      })
    }
  } catch (error) {
    record.error = error instanceof Error ? error.message : String(error)
    context.errors.push(error instanceof Error ? error : new Error(String(error)))
  }
  if (reply === null || reply === undefined) reply = record.toolResults.length > 0 ? text('Done.') : text('Acknowledged.')
  return reply
}

/**
 * Write one scripted reply unless the client already closed the response.
 *
 * @param {import('node:http').ServerResponse} response Response to the provider.
 * @param {object} record The retained record, updated with the reply.
 * @param {{ tool?: { name: string, input: object }, text?: string, usage?: { inputTokens?: number, outputTokens?: number } }} reply The reply.
 * @param {Map<string, string>} toolNames Tool-use id to tool name.
 * @returns {void}
 */
function writeScriptedReply(response, record, reply, toolNames) {
  if (response.destroyed || response.writableEnded) return
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
  if (reply.tool === undefined) {
    record.reply = { text: String(reply.text ?? '') }
    response.end(textEvents(String(reply.text ?? ''), reply.usage))
    return
  }
  const id = `toolu_${randomUUID()}`
  toolNames.set(id, reply.tool.name)
  record.reply = { tool: reply.tool.name, input: reply.tool.input }
  response.end(toolEvents(id, reply.tool.name, reply.tool.input, reply.usage))
}

/**
 * Start one scripted provider on a random loopback port.
 *
 * Every recorded call also keeps the raw system prompt and tool definitions: the
 * transcript lane hashes them, and one bounded prompt per call is cheap next to
 * the recorded prompt and tool-result text the lane already retains.
 *
 * @returns {Promise<{
 *   origin: string,
 *   calls: object[], // each record carries `runtimeContext`
 *   errors: Error[],
 *   setHandler: (handler: ((request: object) => ({text: string}|{tool: {name: string, input: object}}|null))|null) => void,
 *   reset: () => void,
 *   close: () => Promise<void>,
 * }>}
 */
export async function startScriptedModel() {
  const calls = []
  const errors = []
  const toolNames = new Map()
  let handler = null
  let closed = false
  // A scenario can hold one matching request open. The reviewer-abort scenario
  // needs a real in-flight turn it can cancel through the host; the hold is the
  // harness boundary, not product behaviour.
  let holdPredicate = null
  const heldReplies = []

  const server = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      let payload = {}
      try {
        payload = JSON.parse(body)
      } catch {
        payload = {}
      }
      const prompt = latestUserText(payload.messages)
      const record = requestRecordOf(payload, request, { index: calls.length, toolNames, prompt })
      calls.push(record)
      const reply = scriptedReply({ handler, errors, record, prompt })
      const finish = () => writeScriptedReply(response, record, reply, toolNames)
      if (holdPredicate !== null && holdPredicate(record)) {
        heldReplies.push(finish)
        return
      }
      finish()
    })
    response.on('error', () => {})
  })

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('scripted model did not get a TCP address')

  /** Answer every held request; a scenario calls this after cancelling. */
  function releaseHold() {
    holdPredicate = null
    const pending = heldReplies.splice(0)
    for (const finish of pending) finish()
  }

  return {
    origin: `http://127.0.0.1:${address.port}`,
    calls,
    errors,
    setHandler(next) {
      handler = next
    },
    /**
     * Hold every request the predicate matches until the returned release
     * function runs. The request stays recorded with `reply: null`, which lets
     * a scenario observe a real turn that is still in flight.
     */
    hold(predicate = () => true) {
      holdPredicate = predicate
      return releaseHold
    },
    releaseHold,
    reset() {
      releaseHold()
      handler = null
      calls.length = 0
      errors.length = 0
      toolNames.clear()
    },
    close() {
      if (closed) return Promise.resolve()
      closed = true
      releaseHold()
      const finished = new Promise((resolveClose) => server.close(() => resolveClose()))
      server.closeAllConnections?.()
      return finished
    },
  }
}
