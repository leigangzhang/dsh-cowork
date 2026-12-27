/**
 * Snapshot decoding for the plan tooling layer.
 *
 * Bytes are decoded with fatal UTF-8 and a leading BOM is rejected. JSON is
 * scanned by a small dependency-free parser that rejects duplicate object
 * members at any nesting level and bounds nesting depth before recursion, so
 * malformed input answers with a JSON path instead of a crash. Numbers must be
 * finite values; this is stricter than JSON.parse, which accepts overflow such
 * as 1e400 and returns Infinity.
 */
import { boundedPath, boundedQuote, memberPath } from './format.mjs'

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const BOM = '\uFEFF'
const MAX_DEPTH = 64
const WHITESPACE = new Set([' ', '\t', '\n', '\r'])
const NUMBER_PATTERN = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y
const SIMPLE_ESCAPES = new Map([
  ['"', '"'],
  ['\\', '\\'],
  ['/', '/'],
  ['b', '\b'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
])

class DecodeFailure extends Error {
  constructor(code, path, message) {
    super(message)
    this.code = code
    this.path = boundedPath(path)
  }
}

function fail(code, path, message) {
  throw new DecodeFailure(code, path, message)
}

function skipWhitespace(state) {
  while (WHITESPACE.has(state.text[state.index])) state.index += 1
}

function consumeChar(state, char) {
  if (state.text[state.index] !== char) return false
  state.index += 1
  return true
}

function expectChar(state, char, path) {
  if (state.text[state.index] !== char) {
    fail('invalid_json', path, `expected ${JSON.stringify(char)} at position ${state.index}`)
  }
  state.index += 1
}

function parseStringRaw(state, path) {
  expectChar(state, '"', path)
  let result = ''
  while (state.text[state.index] !== '"') {
    result += readStringChar(state, path)
  }
  state.index += 1
  return result
}

function readStringChar(state, path) {
  const character = state.text[state.index]
  if (character === undefined) fail('invalid_json', path, 'unterminated string')
  if (character === '\\') return readEscape(state, path)
  if (character.charCodeAt(0) < 0x20) {
    fail('invalid_json', path, `unescaped control character at position ${state.index}`)
  }
  state.index += 1
  return character
}

function readEscape(state, path) {
  state.index += 1
  const escape = state.text[state.index]
  if (escape === 'u') return readUnicodeEscape(state, path)
  const mapped = SIMPLE_ESCAPES.get(escape)
  if (mapped === undefined) {
    fail('invalid_json', path, `invalid string escape at position ${state.index}`)
  }
  state.index += 1
  return mapped
}

function readUnicodeEscape(state, path) {
  const hex = state.text.slice(state.index + 1, state.index + 5)
  if (!/^[0-9A-Fa-f]{4}$/.test(hex)) {
    fail('invalid_json', path, `invalid unicode escape at position ${state.index}`)
  }
  state.index += 5
  return String.fromCharCode(Number.parseInt(hex, 16))
}

function parseLiteral(state, path, literal, value) {
  if (!state.text.startsWith(literal, state.index)) {
    fail('invalid_json', path, `unexpected token at position ${state.index}`)
  }
  state.index += literal.length
  return value
}

function parseNumber(state, path) {
  NUMBER_PATTERN.lastIndex = state.index
  const match = NUMBER_PATTERN.exec(state.text)
  if (match === null) fail('invalid_json', path, `unexpected token at position ${state.index}`)
  state.index = NUMBER_PATTERN.lastIndex
  const value = Number(match[0])
  if (!Number.isFinite(value)) {
    fail('invalid_json', path, `number out of range at position ${state.index}`)
  }
  return value
}

function parseObjectKey(state, path) {
  skipWhitespace(state)
  return parseStringRaw(state, path)
}

function parseObjectMembers(state, path, depth, seen) {
  const object = {}
  for (;;) {
    const key = parseObjectKey(state, path)
    if (seen.has(key)) {
      fail('duplicate_member', memberPath(path, key), `duplicate member: ${boundedQuote(key)}`)
    }
    seen.add(key)
    skipWhitespace(state)
    expectChar(state, ':', path)
    skipWhitespace(state)
    Object.defineProperty(object, key, {
      value: parseValue(state, memberPath(path, key), depth + 1),
      enumerable: true,
      writable: true,
      configurable: true,
    })
    skipWhitespace(state)
    if (consumeChar(state, '}')) return object
    expectChar(state, ',', path)
    skipWhitespace(state)
  }
}

function parseObject(state, path, depth) {
  state.index += 1
  skipWhitespace(state)
  if (consumeChar(state, '}')) return {}
  return parseObjectMembers(state, path, depth, new Set())
}

function parseArrayItems(state, path, depth) {
  const items = []
  for (;;) {
    skipWhitespace(state)
    items.push(parseValue(state, `${path}[${items.length}]`, depth + 1))
    skipWhitespace(state)
    if (consumeChar(state, ']')) return items
    expectChar(state, ',', path)
    skipWhitespace(state)
  }
}

function parseArray(state, path, depth) {
  state.index += 1
  skipWhitespace(state)
  if (consumeChar(state, ']')) return []
  return parseArrayItems(state, path, depth)
}

const VALUE_HANDLERS = new Map([
  ['{', parseObject],
  ['[', parseArray],
  ['"', parseStringRaw],
  ['t', (state, path) => parseLiteral(state, path, 'true', true)],
  ['f', (state, path) => parseLiteral(state, path, 'false', false)],
  ['n', (state, path) => parseLiteral(state, path, 'null', null)],
])

function parseValue(state, path, depth) {
  if (depth > MAX_DEPTH) fail('too_deep', path, `nesting exceeds ${MAX_DEPTH} levels`)
  const handler = VALUE_HANDLERS.get(state.text[state.index])
  if (handler !== undefined) return handler(state, path, depth)
  return parseNumber(state, path)
}

function parseJsonDocument(text) {
  const state = { text, index: 0 }
  skipWhitespace(state)
  const value = parseValue(state, '$', 0)
  skipWhitespace(state)
  if (state.index !== text.length) {
    fail('invalid_json', '$', `unexpected trailing data at position ${state.index}`)
  }
  return value
}

function decodeFailure(code, path, message) {
  return {
    ok: false,
    issue: { severity: 'error', code, path, message },
  }
}

function decodeParseFailure(error) {
  if (!(error instanceof DecodeFailure)) throw error
  return decodeFailure(error.code, error.path, error.message)
}

function decodeText(text) {
  try {
    return { ok: true, value: parseJsonDocument(text) }
  } catch (error) {
    return decodeParseFailure(error)
  }
}

/**
 * Decode strict JSON text shared by snapshots and embedded plan-task blocks.
 *
 * @param {string} text JSON text.
 * @returns {{ ok: true, value: unknown } | { ok: false, issue: object }}
 */
export function decodeJsonText(text) {
  if (typeof text !== 'string') return decodeFailure('invalid_json', '$', 'expected a string')
  if (text.startsWith(BOM)) return decodeFailure('bom', '$', 'UTF-8 BOM is not allowed')
  return decodeText(text)
}

/**
 * Decode snapshot bytes into a parsed JSON value.
 *
 * @param {Uint8Array} bytes File bytes.
 * @returns {{ ok: true, value: unknown } | { ok: false, issue: object }}
 */
export function decodeSnapshotBytes(bytes) {
  let text
  try {
    text = UTF8_DECODER.decode(bytes)
  } catch {
    return decodeFailure('invalid_utf8', '$', 'input is not valid UTF-8')
  }
  if (text.startsWith(BOM)) return decodeFailure('bom', '$', 'UTF-8 BOM is not allowed')
  return decodeText(text)
}
