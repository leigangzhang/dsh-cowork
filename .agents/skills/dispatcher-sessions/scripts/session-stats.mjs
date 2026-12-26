#!/usr/bin/env node
/**
 * Report steps, context pressure, token usage, and cost for DSH sessions.
 *
 * Reads session logs read-only from
 * `~/.dsh/sessions/<project-key>/<session-id>/session.v4.jsonl.zstd`
 * (`--sessions-root` overrides the sessions root). A DSH session log is a
 * concatenation of independently compressed zstd frames, while Node's one-shot
 * zstd decoder stops after the first frame; this script scans the frame
 * structure and decompresses each frame. It never writes to the sessions
 * directory and never prints session content.
 *
 * Context pressure is the provider-reported prompt size of one request:
 * uncached input plus cache reads and cache writes, excluding output. Steps are
 * counted from `step/start` events; the step-20 context is the context of the
 * 20th step of the session (1-based across turns) and the peak is the maximum
 * over all steps. Tokens are split into cache hit (`cacheReadTokens`), cache
 * miss (`inputTokens` + `cacheWriteTokens`), and output (`outputTokens`).
 *
 * Pricing lives in `session-pricing.json` beside this script: source page,
 * checked date, peak windows, and per-model rates. Peak/off-peak is chosen per
 * assistant-message timestamp; a model without a rate row makes the session
 * cost `unpriced` instead of a partial number.
 *
 * Usage:
 *   node .agents/skills/dispatcher-sessions/scripts/session-stats.mjs [--root <project-root>]
 *        [--sessions-root <dir>] [--json] <session-id>...
 *   node .agents/skills/dispatcher-sessions/scripts/session-stats.mjs --session <id> [--session <id> ...]
 *
 * Exit codes: 0 reported, 2 usage error, 3 session log or price table
 * unreadable or invalid.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { zstdDecompressSync } from 'node:zlib'
import { runScript } from '../../../../scripts/cli-entry.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ZSTD_MAGIC = 0xfd2fb528
const SESSION_FILE = 'session.v4.jsonl.zstd'
const PRICING_FILE = 'session-pricing.json'
const STEP_20 = 20
const TOKENS_PER_MILLION = 1_000_000
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/u
const SAFE_CHAR = /^[A-Za-z0-9._-]$/u
const RATE_FIELDS = Object.freeze(['cacheHit', 'cacheMiss', 'output'])
const HOUR_FIELDS = Object.freeze(['startHour', 'endHour'])

/** A non-negative finite token count, or 0 for a missing or malformed field. */
function tokenCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

/** A finite number, or null for a malformed field. */
function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** One safe project-path character, escaped the way DSH escapes segments. */
function encodeProjectChar(ch) {
  if ('/\\:'.includes(ch)) return '-'
  if (ch !== '~' && SAFE_CHAR.test(ch)) return ch
  return `~${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`
}

/** The filesystem key DSH uses for one project directory. */
export function projectKey(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let previousSeparator = false
  for (let index = 0; index < cwd.length; index += 1) {
    const ch = String.fromCharCode(cwd.charCodeAt(index))
    const separator = '/\\:'.includes(ch)
    if (separator && previousSeparator) continue
    readable += separator ? '-' : encodeProjectChar(ch)
    previousSeparator = separator
  }
  return `--${(readable.replace(/^-+/u, '') || 'root').slice(0, 251)}--`
}

/** Dictionary id bytes in a zstd frame header. */
function frameDictionaryBytes(descriptor) {
  const flag = descriptor & 3
  return flag === 3 ? 4 : flag
}

/** Content-size bytes in a zstd frame header. */
function frameContentSizeBytes(descriptor) {
  const flag = descriptor >>> 6
  if (flag === 0) return (descriptor & 32) !== 0 ? 1 : 0
  return 1 << flag
}

/** End offset after the zstd frame header, or null for a torn header. */
function readFrameHeader(buffer, descriptorOffset) {
  if (buffer.length - descriptorOffset < 1) return null
  const descriptor = buffer.readUInt8(descriptorOffset)
  if ((descriptor & 24) !== 0) {
    throw new Error(`corrupt session log: reserved frame-header bit at byte ${String(descriptorOffset)}`)
  }
  const singleSegment = (descriptor & 32) !== 0
  const remaining = (singleSegment ? 0 : 1) + frameDictionaryBytes(descriptor) + frameContentSizeBytes(descriptor)
  if (buffer.length - descriptorOffset - 1 < remaining) return null
  return { offset: descriptorOffset + 1 + remaining, checksum: (descriptor & 4) !== 0 }
}

/** End offset after all blocks of one frame, or null for a torn frame. */
function skipFrameBlocks(buffer, start) {
  let offset = start
  for (;;) {
    if (buffer.length - offset < 3) return null
    const blockHeader = buffer.readUIntLE(offset, 3)
    offset += 3
    const lastBlock = (blockHeader & 1) !== 0
    const blockType = (blockHeader >>> 1) & 3
    const blockSize = blockHeader >>> 3
    if (blockType === 3) {
      throw new Error(`corrupt session log: reserved block type at byte ${String(offset - 3)}`)
    }
    const payloadBytes = blockType === 1 ? 1 : blockSize
    if (buffer.length - offset < payloadBytes) return null
    offset += payloadBytes
    if (lastBlock) return offset
  }
}

/**
 * Byte ranges of the complete zstd frames in a concatenated session log.
 * A torn trailing frame is ignored; invalid complete structure rejects.
 */
export function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) break
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`corrupt session log: invalid frame magic at byte ${String(offset)}`)
    }
    const header = readFrameHeader(buffer, offset + 4)
    if (header === null) break
    const blocksEnd = skipFrameBlocks(buffer, header.offset)
    if (blocksEnd === null) break
    offset = blocksEnd
    if (header.checksum) {
      if (buffer.length - offset < 4) break
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return frames
}

/** The complete JSONL text of one session log buffer. */
export function decodeSessionLog(buffer) {
  const parts = scanZstdFrames(buffer).map(({ start, end }) => zstdDecompressSync(buffer.subarray(start, end)))
  return Buffer.concat(parts).toString('utf8')
}

/** Parsed events from session JSONL text; one invalid line rejects. */
export function parseSessionEvents(text) {
  const events = []
  for (const [index, line] of text.split('\n').entries()) {
    if (line.trim() === '') continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      throw new Error(`invalid session event at line ${String(index + 1)}`)
    }
    if (event === null || typeof event !== 'object' || Array.isArray(event)) {
      throw new Error(`invalid session event at line ${String(index + 1)}`)
    }
    events.push(event)
  }
  return events
}

/** Whether a parsed JSON value is a plain object. */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Require a plain object at a named position in the price data. */
function assertPlainObject(value, where) {
  if (!isPlainObject(value)) throw new Error(`${where} must be an object`)
}

/** Require a non-empty string field on the price table. */
function assertStringField(raw, field, message) {
  if (typeof raw[field] !== 'string' || raw[field] === '') throw new Error(message)
}

/** One validated rate table. */
function rateTable(value, where) {
  assertPlainObject(value, where)
  for (const field of RATE_FIELDS) {
    if (finiteNumber(value[field]) === null || value[field] < 0) {
      throw new Error(`${where}.${field} must be a non-negative number`)
    }
  }
  return value
}

/** Validate the weekday list of one peak window. */
function validateWindowDays(days, where) {
  if (!Array.isArray(days) || days.length === 0) throw new Error(`${where}.days must be a non-empty array`)
  if (days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) {
    throw new Error(`${where}.days must contain UTC weekdays 0-6`)
  }
}

/** Validate one hour field of a peak window. */
function validateWindowHour(window, field, where) {
  if (!Number.isInteger(window[field]) || window[field] < 0 || window[field] > 24) {
    throw new Error(`${where}.${field} must be an integer hour 0-24`)
  }
}

/** Validate one peak window entry. */
function validateWindow(window, index) {
  const where = `peakWindows[${String(index)}]`
  assertPlainObject(window, where)
  if (window.timeZone !== 'UTC') throw new Error(`${where}.timeZone must be UTC`)
  validateWindowDays(window.days, where)
  for (const field of HOUR_FIELDS) validateWindowHour(window, field, where)
  if (window.startHour >= window.endHour) throw new Error(`${where} startHour must be before endHour`)
}

/** Validate every peak window entry. */
function validatePeakWindows(windows) {
  if (!Array.isArray(windows)) throw new Error('pricing table needs peakWindows')
  for (const [index, window] of windows.entries()) validateWindow(window, index)
}

/** Validate one model's rate rows. */
function validateModel(model, rates) {
  if (model === '') throw new Error('pricing model ids must be non-empty')
  assertPlainObject(rates, `models.${model}`)
  rateTable(rates.peak, `models.${model}.peak`)
  rateTable(rates.offPeak, `models.${model}.offPeak`)
}

/** Validate the price data shape before any cost is computed. */
function validatePricing(raw) {
  assertPlainObject(raw, 'pricing table')
  assertStringField(raw, 'source', 'pricing table needs a source page')
  assertStringField(raw, 'checkedAt', 'pricing table needs a checked date')
  assertStringField(raw, 'currency', 'pricing table needs a currency')
  if (raw.perMillionTokens !== true) throw new Error('pricing table must price per million tokens')
  validatePeakWindows(raw.peakWindows)
  assertPlainObject(raw.models, 'pricing table models')
  for (const [model, rates] of Object.entries(raw.models)) validateModel(model, rates)
  return raw
}

/** Load and validate the separate price data file. */
export function loadPricing(path = join(HERE, PRICING_FILE)) {
  let raw
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`cannot read pricing table ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  return validatePricing(raw)
}

/** Whether an instant falls in one of the table's peak windows. */
export function isPeakTime(at, pricing) {
  const day = at.getUTCDay()
  const hour = at.getUTCHours()
  return pricing.peakWindows.some((window) => window.days.includes(day) && hour >= window.startHour && hour < window.endHour)
}

/** Estimated USD cost of one response, or null when the model has no rate row. */
export function priceOf(model, at, tokens, pricing) {
  const rates = pricing.models[model]
  if (rates === undefined) return null
  const chosen = isPeakTime(at, pricing) ? rates.peak : rates.offPeak
  const miss = tokens.inputTokens + tokens.cacheWriteTokens
  return (
    (tokens.cacheReadTokens * chosen.cacheHit + miss * chosen.cacheMiss + tokens.outputTokens * chosen.output) /
    TOKENS_PER_MILLION
  )
}

/** Usage counts from one assistant message, or null when it has no usage object. */
function usageTokens(usage) {
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return null
  return {
    inputTokens: tokenCount(usage.inputTokens),
    cacheReadTokens: tokenCount(usage.cacheReadTokens),
    cacheWriteTokens: tokenCount(usage.cacheWriteTokens),
    outputTokens: tokenCount(usage.outputTokens),
  }
}

/** Accumulate one response's cost or mark the session unpriced. */
function addMessageCost(event, usage, pricing, state) {
  const model = event.data?.message?.source?.model
  const atMs = event.time
  const cost =
    typeof model === 'string' && typeof atMs === 'number' && Number.isFinite(atMs)
      ? priceOf(model, new Date(atMs), usage, pricing)
      : null
  if (cost === null) {
    state.unpriced = true
    if (typeof model === 'string') state.unpricedModels.add(model)
    return
  }
  state.costUsd += cost
}

/** Accumulate one assistant message's context, tokens, and cost. */
function addMessageUsage(usage, event, pricing, state) {
  const context = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
  if (state.currentStep !== null) state.stepContext.set(state.currentStep, context)
  state.peakContext = Math.max(state.peakContext, context)
  state.cacheHitTokens += usage.cacheReadTokens
  state.cacheMissTokens += usage.inputTokens + usage.cacheWriteTokens
  state.outputTokens += usage.outputTokens
  addMessageCost(event, usage, pricing, state)
}

/** The bounded stats row for one accumulated session state. */
function sessionRow(id, state) {
  const row = {
    id,
    steps: state.steps,
    step20Context: state.stepContext.get(STEP_20) ?? null,
    peakContext: state.peakContext < 0 ? null : state.peakContext,
    cacheHitTokens: state.cacheHitTokens,
    cacheMissTokens: state.cacheMissTokens,
    outputTokens: state.outputTokens,
    costUsd: state.unpriced ? null : state.costUsd,
  }
  if (state.unpricedModels.size > 0) row.unpricedModels = [...state.unpricedModels].sort()
  return row
}

/** Summarize one session's events into the bounded stats row. */
export function summarizeEvents(id, events, pricing) {
  const state = {
    steps: 0,
    currentStep: null,
    stepContext: new Map(),
    peakContext: -1,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    unpriced: false,
    unpricedModels: new Set(),
  }
  for (const event of events) {
    if (event.type === 'step/start') {
      state.steps += 1
      state.currentStep = state.steps
      continue
    }
    if (event.type !== 'assistant/message') continue
    const usage = usageTokens(event.data?.usage)
    if (usage !== null) addMessageUsage(usage, event, pricing, state)
  }
  return sessionRow(id, state)
}

/** Summed stats for several sessions; peak context is the maximum. */
export function summarizeTotals(rows) {
  let steps = 0
  let peakContext = null
  let cacheHitTokens = 0
  let cacheMissTokens = 0
  let outputTokens = 0
  let costUsd = 0
  let unpriced = false
  for (const row of rows) {
    steps += row.steps
    cacheHitTokens += row.cacheHitTokens
    cacheMissTokens += row.cacheMissTokens
    outputTokens += row.outputTokens
    if (row.peakContext !== null && (peakContext === null || row.peakContext > peakContext)) peakContext = row.peakContext
    if (row.costUsd === null) unpriced = true
    else costUsd += row.costUsd
  }
  return {
    sessions: rows.length,
    steps,
    peakContext,
    cacheHitTokens,
    cacheMissTokens,
    outputTokens,
    costUsd: unpriced ? null : costUsd,
  }
}

/** Cost rounded for display, keeping `null` distinct from zero. */
function roundUsd(cost) {
  return cost === null ? null : Number(cost.toFixed(6))
}

/** One bounded JSON payload for all sessions. */
export function formatJson(rows, totals, pricing) {
  const sessions = rows.map((row) => {
    const out = {
      id: row.id,
      steps: row.steps,
      step20Context: row.step20Context,
      peakContext: row.peakContext,
      cacheHitTokens: row.cacheHitTokens,
      cacheMissTokens: row.cacheMissTokens,
      outputTokens: row.outputTokens,
      costUsd: roundUsd(row.costUsd),
    }
    if (row.unpricedModels !== undefined) out.unpricedModels = row.unpricedModels
    return out
  })
  const payload = {
    pricing: { source: pricing.source, checkedAt: pricing.checkedAt, currency: pricing.currency },
    sessions,
    totals: { ...totals, costUsd: roundUsd(totals.costUsd) },
  }
  return `${JSON.stringify(payload)}\n`
}

/** One bounded tab-separated table with a totals row. */
export function formatTable(rows, totals) {
  const context = (value) => (value === null ? '-' : String(value))
  const cost = (value) => (value === null ? 'unpriced' : `$${value.toFixed(6)}`)
  const lines = [['session', 'steps', 'step20', 'peak', 'cacheHit', 'cacheMiss', 'output', 'costUSD'].join('\t')]
  for (const row of rows) {
    lines.push(
      [
        row.id,
        row.steps,
        context(row.step20Context),
        context(row.peakContext),
        row.cacheHitTokens,
        row.cacheMissTokens,
        row.outputTokens,
        cost(row.costUsd),
      ].join('\t'),
    )
  }
  lines.push(
    [
      'TOTAL',
      totals.steps,
      '-',
      context(totals.peakContext),
      totals.cacheHitTokens,
      totals.cacheMissTokens,
      totals.outputTokens,
      cost(totals.costUsd),
    ].join('\t'),
  )
  return `${lines.join('\n')}\n`
}

/** Reject session ids that could escape the sessions directory. */
function safeSessionId(id) {
  if (typeof id !== 'string' || id.length === 0 || id === '.' || id === '..' || !SAFE_SEGMENT.test(id)) {
    throw new Error(`invalid session id: ${String(id)}`)
  }
  return id
}

/**
 * The session log path for one id under a project directory, or null when no
 * matching session directory exists. Both `session-<id>` and bare-id directory
 * names are tried because DSH uses the session id itself as the segment.
 */
export function sessionLogPath(sessionsRoot, cwd, id) {
  const safe = safeSessionId(id)
  const project = join(sessionsRoot, projectKey(cwd))
  const candidates = [safe]
  const alternate = safe.startsWith('session-') ? safe.slice('session-'.length) : `session-${safe}`
  if (alternate !== '') candidates.push(alternate)
  for (const name of candidates) {
    const dir = join(project, name)
    if (!existsSync(dir)) continue
    const file = join(dir, SESSION_FILE)
    if (existsSync(file)) return file
  }
  return null
}

/** Whether a session id is a safe single path segment. */
function isValidSessionId(id) {
  return id !== '.' && id !== '..' && SAFE_SEGMENT.test(id)
}

/** Deduplicated session ids from flags and positionals, or a usage Error. */
function collectSessionIds(parsed) {
  const ids = [...new Set([...(parsed.values.session ?? []), ...parsed.positionals])]
  if (ids.length === 0) return new Error('name at least one session id')
  const invalid = ids.find((id) => !isValidSessionId(id))
  return invalid === undefined ? ids : new Error(`invalid session id: ${invalid}`)
}

/** Parsed command line, or an Error for a usage problem. */
export function parseCli(argv) {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        root: { type: 'string' },
        'sessions-root': { type: 'string' },
        json: { type: 'boolean' },
        session: { type: 'string', multiple: true },
      },
    })
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
  const ids = collectSessionIds(parsed)
  if (ids instanceof Error) return ids
  return {
    root: resolve(parsed.values.root ?? process.cwd()),
    sessionsRoot: resolve(parsed.values['sessions-root'] ?? join(homedir(), '.dsh', 'sessions')),
    json: parsed.values.json === true,
    ids,
  }
}

/** Run the command line; returns the exit code. */
export function main(argv) {
  const cli = parseCli(argv)
  if (cli instanceof Error) {
    process.stderr.write(`session-stats: ${cli.message}\n`)
    return 2
  }
  let pricing
  try {
    pricing = loadPricing()
  } catch (error) {
    process.stderr.write(`session-stats: ${error instanceof Error ? error.message : String(error)}\n`)
    return 3
  }
  const rows = []
  for (const id of cli.ids) {
    const file = sessionLogPath(cli.sessionsRoot, cli.root, id)
    if (file === null) {
      process.stderr.write(`session-stats: session ${id}: session log not found\n`)
      return 3
    }
    let events
    try {
      events = parseSessionEvents(decodeSessionLog(readFileSync(file)))
    } catch (error) {
      process.stderr.write(`session-stats: session ${id}: ${error instanceof Error ? error.message : String(error)}\n`)
      return 3
    }
    rows.push(summarizeEvents(id, events, pricing))
  }
  const totals = summarizeTotals(rows)
  process.stdout.write(cli.json ? formatJson(rows, totals, pricing) : formatTable(rows, totals))
  return 0
}

runScript(
  import.meta.url,
  () => {
    process.exitCode = main(process.argv.slice(2))
  },
  'session-stats',
)
