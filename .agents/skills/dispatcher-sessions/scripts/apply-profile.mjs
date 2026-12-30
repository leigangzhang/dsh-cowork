#!/usr/bin/env node
/**
 * Install the repository's AgentTeams profile entry into a DSH profile patch.
 *
 * Why this script exists: an earlier installer rewrote the file as
 * `content-before-entry + new-entry`, which silently truncated every top-level
 * entry after agent-teams. This script replaces only the entry's own span —
 * its AgentTeams marker comment through its last indented line — and keeps
 * every other top-level entry and its comments.
 *
 * A profile patch is rewritten by DSH: inline comments move and formatting
 * changes. `--check` therefore compares the parsed YAML value of the entry,
 * never its text. The entry is plain YAML by design, so the parser here only
 * needs the subset that entry uses; it never parses the rest of the patch.
 *
 * Usage:
 *   node .agents/skills/dispatcher-sessions/scripts/apply-profile.mjs                 # install web
 *   node .agents/skills/dispatcher-sessions/scripts/apply-profile.mjs --check         # compare web
 *   node .agents/skills/dispatcher-sessions/scripts/apply-profile.mjs --profile desktop
 *   node .agents/skills/dispatcher-sessions/scripts/apply-profile.mjs --profile all
 *   node .agents/skills/dispatcher-sessions/scripts/apply-profile.mjs --profile-file <path>
 *
 * Default target is the web profile. desktop is written only when named
 * explicitly. `--profile-file` targets a copy for tests and dry runs.
 */
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

/** The profile entry id this script owns. */
export const ENTRY_ID = 'agent-teams'

/** Marker written immediately before the installed entry. */
export const SYNC_HEADER = '# ── AgentTeams configuration synced by .agents/skills/dispatcher-sessions/scripts/apply-profile.mjs──'

/** Profiles this repository installs to, in install order. */
export const PROFILE_NAMES = Object.freeze(['web', 'desktop'])

/** The source entry, relative to this script. */
export function defaultTemplatePath(here = dirname(fileURLToPath(import.meta.url))) {
  return resolve(here, '../assets/profiles/agent-teams.patch.yml')
}

/** Resolve a profile's patch path without hardcoding a home directory. */
export function profilePatchPath(profile, home = homedir()) {
  if (!PROFILE_NAMES.includes(profile)) throw new Error(`unknown profile: ${profile}`)
  return join(home, '.dsh', 'profiles', profile, 'cordis.patch.yml')
}

/** True when the line starts the agent-teams entry at top level. */
function isEntryLine(line) {
  return new RegExp(`^- id: ${ENTRY_ID}(?:\\s|$)`).test(line)
}

/**
 * Replace every quoted scalar's characters with spaces, keeping indexes stable.
 *
 * YAML has three places where a `#`, `:` or `,` is data rather than syntax:
 * inside quotes, inside an escape, and inside a flow collection. Masking the
 * quoted runs once keeps the comment, pair, and flow splitters from repeating
 * the quote state machine.
 *
 * @param {string} text One line or collected flow collection.
 * @returns {string} The same text with quoted runs blanked.
 */
function maskQuoted(text) {
  const masked = []
  let quote = null
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quote === null) {
      if (char === '"' || char === "'") quote = char
      masked.push(quote === null ? char : ' ')
      continue
    }
    const result = maskInsideQuote(text, index, quote, masked)
    index = result.index
    if (result.closed) quote = null
  }
  return masked.join('')
}

/**
 * Mask one character inside a quoted run.
 *
 * @param {string} text Source text.
 * @param {number} index Current character.
 * @param {string} quote Opening quote.
 * @param {string[]} masked Output buffer.
 * @returns {{index: number, closed: boolean}} Last consumed index and whether the quote closed.
 */
function maskInsideQuote(text, index, quote, masked) {
  const char = text[index]
  masked.push(' ')
  if (quote === '"' && char === '\\' && index + 1 < text.length) {
    masked.push(' ')
    return { index: index + 1, closed: false }
  }
  if (quote === "'" && char === "'" && text[index + 1] === "'") {
    masked.push(' ')
    return { index: index + 1, closed: false }
  }
  return { index, closed: char === quote }
}

/** One bracket's effect on flow depth. */
function trackDepth(char, depth) {
  if (char === '[' || char === '{') return depth + 1
  if (char === ']' || char === '}') return depth - 1
  return depth
}

/** Net flow-collection depth outside quoted runs. */
function flowDepth(text) {
  let depth = 0
  for (const char of maskQuoted(text)) depth = trackDepth(char, depth)
  return depth
}

/** Remove a trailing YAML comment outside quoted runs. */
function stripComment(text) {
  const masked = maskQuoted(text)
  const match = /(^|\s)#/u.exec(masked)
  const cut = match === null ? text.length : match.index + match[1].length
  return text.slice(0, cut).replace(/\s+$/u, '')
}

/** Split into lines without dropping a trailing empty line's meaning. */
function splitLines(text) {
  if (text.includes('\r')) throw new Error('CRLF profile patches are not supported')
  return text.split('\n')
}

/** Count top-level YAML entries (column 0 `- `). */
export function countTopLevel(text) {
  return splitLines(text).filter((line) => line.startsWith('- ')).length
}

/** The top-level entry lines other than agent-teams, in file order. */
function otherTopLevel(text) {
  return splitLines(text).filter((line) => line.startsWith('- ') && !isEntryLine(line))
}

/**
 * The exact source entry: from `- id: agent-teams` to the end of the file.
 * The file holds one entry, so trailing bytes are the entry's own content.
 */
export function extractSourceEntry(text) {
  const lines = splitLines(text)
  const starts = lines.map((line, index) => (isEntryLine(line) ? index : -1)).filter((index) => index >= 0)
  if (starts.length !== 1) throw new Error(`source must contain exactly one top-level "${ENTRY_ID}" entry`)
  return lines.slice(starts[0]).join('\n').replace(/\s+$/u, '')
}

/**
 * The span an installed entry owns: its AgentTeams marker comment through its
 * last indented line. A following top-level comment belongs to the next entry
 * and is preserved.
 */
export function findEntryBounds(lines) {
  const start = lines.findIndex((line) => isEntryLine(line))
  if (start < 0) return null
  let begin = start
  while (begin > 0 && lines[begin - 1].trimStart().startsWith('# ── AgentTeams')) begin -= 1
  let end = start + 1
  while (end < lines.length) {
    if (lines[end].trim() === '') {
      end += 1
      continue
    }
    if (!lines[end].startsWith(' ')) break
    end += 1
  }
  while (end > start && lines[end - 1].trim() === '') end -= 1
  return { begin, end }
}

/**
 * Replace only the agent-teams entry span, or append the entry when absent.
 * Every other top-level entry and the comments after it stay byte-identical.
 */
export function replaceEntry(text, entryText) {
  const lines = splitLines(text)
  const bounds = findEntryBounds(lines)
  const entry = entryText.replace(/\s+$/u, '')
  if (bounds === null) {
    const before = text.replace(/\s+$/u, '')
    return `${before}${before === '' ? '' : '\n\n'}${SYNC_HEADER}\n${entry}\n`
  }
  const before = lines.slice(0, bounds.begin).join('\n').replace(/\n+$/u, '')
  const after = lines.slice(bounds.end).join('\n').replace(/^\n+/u, '')
  const head = `${before}${before === '' ? '' : '\n\n'}${SYNC_HEADER}\n${entry}`
  const combined = `${head.replace(/\n+$/u, '')}${after === '' ? '' : `\n\n${after}`}`
  return `${combined.replace(/\n+$/u, '')}\n`
}

/**
 * Parse the subset of YAML the agent-teams entry uses.
 *
 * Supported: block mappings and sequences, `|` and `|-` block scalars, flow
 * mappings and sequences, comments, quoted strings, booleans, null, and
 * numbers. Tabs, anchors, aliases, tags, and folded scalars are rejected
 * rather than guessed.
 */
export function parseYamlSubset(text) {
  const parser = new YamlSubsetParser(text)
  const value = parser.parseDocument()
  return value
}

/** Indentation of one raw line. */
function indentOf(line) {
  return /^ */.exec(line)[0].length
}

/** Find the first `key: value` split outside quotes and flow collections. */
function splitPair(text, { flow = false } = {}) {
  const masked = maskQuoted(text)
  let depth = 0
  for (let index = 0; index < masked.length; index += 1) {
    const char = masked[index]
    depth = trackDepth(char, depth)
    if (char !== ':' || depth !== 0) continue
    const next = masked[index + 1]
    const prefix = text.slice(0, index).trim()
    const quotedKey = prefix.startsWith('"') || prefix.startsWith("'")
    if (next === undefined || /\s/u.test(next) || (flow && quotedKey)) {
      return { key: prefix, value: text.slice(index + 1) }
    }
  }
  return null
}

/** Parse one mapping key, rejecting unsupported key syntax instead of guessing. */
function parseKey(rawKey, context) {
  const raw = rawKey.trim()
  if (raw === '') throw new Error(`empty key ${context}`)
  let key
  if (raw.startsWith('"') || raw.startsWith("'")) {
    key = parseQuotedKey(raw, context)
  } else {
    if (/["']/u.test(raw)) throw new Error(`unsupported quoted key ${raw} ${context}`)
    if (/^[?&*!|>\[\]{}#]/u.test(raw) || raw.includes('#')) {
      throw new Error(`unsupported key syntax ${raw} ${context}`)
    }
    key = raw
  }
  if (key === '') throw new Error(`empty key ${context}`)
  return key
}

/** Parse one fully quoted mapping key. */
function parseQuotedKey(raw, context) {
  if (raw.startsWith('"')) {
    let key
    try {
      key = JSON.parse(raw)
    } catch {
      throw new Error(`invalid double-quoted key ${raw} ${context}`)
    }
    if (typeof key !== 'string') throw new Error(`invalid double-quoted key ${raw} ${context}`)
    return key
  }
  if (!/^'(?:[^']|'')*'$/u.test(raw)) throw new Error(`invalid single-quoted key ${raw} ${context}`)
  return raw.slice(1, -1).replace(/''/gu, "'")
}

/** Record one key once; repeated keys are ambiguous YAML and are rejected. */
function assignUnique(record, key, value, context) {
  if (Object.hasOwn(record, key)) throw new Error(`duplicate key "${key}" ${context}`)
  record[key] = value
}

/** Split a flow collection body on top-level commas. */
function splitFlow(text) {
  const masked = maskQuoted(text)
  const parts = []
  let start = 0
  let depth = 0
  for (let index = 0; index < masked.length; index += 1) {
    const char = masked[index]
    depth = trackDepth(char, depth)
    if (char !== ',' || depth !== 0) continue
    parts.push(text.slice(start, index).trim())
    start = index + 1
  }
  const tail = text.slice(start).trim()
  if (tail !== '') parts.push(tail)
  return parts
}

/** Parse an integer or float, or undefined when the text is not numeric. */
function parseNumber(value) {
  const numeric = /^-?(?:0|[1-9]\d*)$/u.test(value) || /^-?(?:0|[1-9]\d*)\.\d+$/u.test(value)
  return numeric ? Number(value) : undefined
}

/** Parse a quoted scalar, or undefined when the text is not quoted. */
function parseQuoted(value) {
  if (value.startsWith('"')) {
    if (!value.endsWith('"')) throw new Error(`unterminated double-quoted scalar: ${value}`)
    return JSON.parse(value)
  }
  if (!value.startsWith("'")) return undefined
  if (!value.endsWith("'")) throw new Error(`unterminated single-quoted scalar: ${value}`)
  return value.slice(1, -1).replace(/''/gu, "'")
}

/** Parse a quoted or plain scalar. */
function parseScalar(text) {
  const value = text.trim()
  if (value === '' || value === '~' || /^null$/iu.test(value)) return null
  if (value === 'true') return true
  if (value === 'false') return false
  const numeric = parseNumber(value)
  if (numeric !== undefined) return numeric
  const quoted = parseQuoted(value)
  return quoted === undefined ? value : quoted
}

/** Parse a flow mapping or sequence, or fall back to a scalar. */
function parseFlowOrScalar(text) {
  const value = text.trim()
  if (value.startsWith('[')) {
    if (!value.endsWith(']')) throw new Error(`unterminated flow sequence: ${value}`)
    return splitFlow(value.slice(1, -1)).map((part) => parseFlowOrScalar(part))
  }
  if (value.startsWith('{')) {
    if (!value.endsWith('}')) throw new Error(`unterminated flow mapping: ${value}`)
    const result = {}
    for (const part of splitFlow(value.slice(1, -1))) {
      const pair = splitPair(part, { flow: true })
      if (pair === null) throw new Error(`invalid flow mapping entry: ${part}`)
      assignUnique(result, parseKey(pair.key, 'in flow mapping'), parseFlowOrScalar(pair.value), 'in flow mapping')
    }
    return result
  }
  return parseScalar(value)
}

/** Recursive-descent parser for the entry subset. */
class YamlSubsetParser {
  constructor(text) {
    this.lines = text.split('\n')
    this.index = 0
  }

  /** Skip blank and comment-only lines. */
  skipInsignificant() {
    while (this.index < this.lines.length) {
      const line = this.lines[this.index]
      const indent = indentOf(line)
      const content = line.slice(indent)
      if (content === '' || content.startsWith('#')) {
        this.index += 1
        continue
      }
      break
    }
  }

  /** The next significant line, or null at end of input. */
  current() {
    this.skipInsignificant()
    if (this.index >= this.lines.length) return null
    const line = this.lines[this.index]
    const indent = indentOf(line)
    return { indent, text: line.slice(indent) }
  }

  /** Parse the whole document. */
  parseDocument() {
    const first = this.current()
    if (first === null) return null
    const value = this.parseNode(first.indent)
    if (this.current() !== null) throw new Error(`unexpected content at line ${String(this.index + 1)}`)
    return value
  }

  /** Parse a mapping or sequence at one indentation. */
  parseNode(indent) {
    const current = this.current()
    if (current === null) throw new Error('expected a YAML node')
    if (current.text === '-' || current.text.startsWith('- ')) return this.parseSequence(indent)
    if (current.text.startsWith('{') || current.text.startsWith('[')) {
      this.index += 1
      return parseFlowOrScalar(this.collectFlow(current.text))
    }
    return this.parseMapping(indent)
  }

  /** Parse a block mapping. */
  parseMapping(indent) {
    const result = {}
    this.parseMappingEntries(result, indent)
    return result
  }

  /** Parse mapping entries into an existing mapping, rejecting duplicate keys. */
  parseMappingEntries(result, indent) {
    for (;;) {
      const current = this.current()
      if (current === null || current.indent < indent) break
      if (current.indent > indent) throw new Error(`unexpected indentation at line ${String(this.index + 1)}`)
      if (current.text === '-' || current.text.startsWith('- ')) break
      const line = this.index + 1
      const pair = splitPair(current.text)
      if (pair === null) throw new Error(`expected "key: value" at line ${String(line)}`)
      const key = parseKey(pair.key, `at line ${String(line)}`)
      this.index += 1
      const value = this.foldContinuation(this.parseValue(pair.value, indent), indent)
      assignUnique(result, key, value, `at line ${String(line)}`)
    }
  }

  /**
   * Fold indented plain-scalar continuation lines into the value.
   *
   * DSH rewraps long plain scalars, so a value may continue on following lines
   * indented deeper than its key. A nested mapping or sequence after a complete
   * value is invalid YAML and is rejected.
   */
  foldContinuation(value, indent) {
    let folded = value
    for (;;) {
      const next = this.current()
      if (next === null || next.indent <= indent) return folded
      if (typeof folded !== 'string') throw new Error(`unexpected indentation at line ${String(this.index + 1)}`)
      if (next.text === '-' || next.text.startsWith('- ') || splitPair(next.text) !== null) {
        throw new Error(`unexpected indentation at line ${String(this.index + 1)}`)
      }
      folded += ` ${next.text.trim()}`
      this.index += 1
    }
  }

  /** Parse a block sequence. */
  parseSequence(indent) {
    const result = []
    for (;;) {
      const current = this.current()
      if (current === null || current.indent !== indent) break
      if (current.text !== '-' && !current.text.startsWith('- ')) break
      const rest = current.text === '-' ? '' : current.text.slice(2)
      this.index += 1
      result.push(this.parseSequenceItem(rest, indent))
    }
    return result
  }

  /** Parse one sequence item, including a mapping that starts on this line. */
  parseSequenceItem(rest, indent) {
    if (rest === '') {
      const next = this.current()
      return next === null || next.indent <= indent ? null : this.parseNode(next.indent)
    }
    if (rest.startsWith('{') || rest.startsWith('[')) return parseFlowOrScalar(this.collectFlow(rest))
    const pair = splitPair(rest)
    if (pair === null) return parseFlowOrScalar(rest)
    const line = this.index
    const item = {}
    const key = parseKey(pair.key, `at line ${String(line)}`)
    const value = this.foldContinuation(this.parseValue(pair.value, indent + 2), indent + 2)
    assignUnique(item, key, value, `at line ${String(line)}`)
    this.parseMappingEntries(item, indent + 2)
    return item
  }

  /** Collect one flow collection that may span indented lines. */
  collectFlow(initial) {
    let text = stripComment(initial).trim()
    let depth = flowDepth(text)
    while (depth > 0) {
      if (this.index >= this.lines.length) throw new Error('unterminated flow collection')
      const next = stripComment(this.lines[this.index]).trim()
      this.index += 1
      if (next === '') continue
      text += ` ${next}`
      depth += flowDepth(next)
    }
    return text
  }

  /** Parse one value after `key:`; `keyIndent` is the mapping's indentation. */
  parseValue(rawValue, keyIndent) {
    const value = stripComment(rawValue).trim()
    if (value === '') {
      const next = this.current()
      if (next === null || next.indent <= keyIndent) return null
      return this.parseNode(next.indent)
    }
    if (value === '|' || value === '|-') return this.parseBlockScalar(keyIndent, value === '|-')
    if (value.startsWith('|') || value.startsWith('>')) throw new Error(`unsupported scalar style: ${value}`)
    return this.parseInline(value)
  }

  /** Parse a flow collection or a scalar after a non-empty `key:` value. */
  parseInline(value) {
    if (value.startsWith('{') || value.startsWith('[')) return parseFlowOrScalar(this.collectFlow(value))
    return parseFlowOrScalar(value)
  }

  /** Read the literal block scalar that follows `key: |`. */
  parseBlockScalar(keyIndent, strip) {
    const start = this.index
    let end = start
    while (end < this.lines.length) {
      const line = this.lines[end]
      if (line.trim() === '') {
        end += 1
        continue
      }
      if (indentOf(line) <= keyIndent) break
      end += 1
    }
    let last = end
    while (last > start && this.lines[last - 1].trim() === '') last -= 1
    const content = this.lines.slice(start, last)
    const indents = content.filter((line) => line.trim() !== '').map((line) => indentOf(line))
    const base = indents.length === 0 ? 0 : Math.min(...indents)
    const body = content.map((line) => (line.trim() === '' ? '' : line.slice(base))).join('\n')
    this.index = end
    if (strip) return body
    return body === '' ? '' : `${body}\n`
  }
}

/** Canonical form: object key order never changes meaning. */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
  }
  return value
}

/** Parse one entry span and return its agent-teams mapping. */
export function parseEntry(text) {
  const parsed = parseYamlSubset(text)
  const items = Array.isArray(parsed) ? parsed : [parsed]
  const hits = items.filter((item) => item !== null && typeof item === 'object' && item.id === ENTRY_ID)
  if (hits.length !== 1) throw new Error(`entry span must contain exactly one "${ENTRY_ID}" mapping`)
  return hits[0]
}

/** True when two spans carry the same agent-teams value. */
export function semanticEqual(leftText, rightText) {
  return JSON.stringify(canonical(parseEntry(leftText))) === JSON.stringify(canonical(parseEntry(rightText)))
}

/** One filename-safe local timestamp. */
function formatStamp(date) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${String(date.getFullYear())}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/** Replace and parse one target, asserting the other entries survived. */
function installEntry(current, entryText, target, now) {
  const next = replaceEntry(current, entryText)
  if (JSON.stringify(otherTopLevel(current)) !== JSON.stringify(otherTopLevel(next))) {
    throw new Error('refusing to write: the replacement would change another top-level entry')
  }
  const updatedBounds = findEntryBounds(splitLines(next))
  if (updatedBounds === null) throw new Error('refusing to write: agent-teams entry missing after replacement')
  const updatedSpan = splitLines(next).slice(updatedBounds.begin, updatedBounds.end).join('\n')
  if (!semanticEqual(updatedSpan, entryText)) {
    throw new Error('refusing to write: installed entry does not parse back to the source value')
  }
  const backup = `${target}.bak-sync-${formatStamp(now)}`
  copyFileSync(target, backup)
  writeFileSync(target, next, 'utf8')
  return { backup, topLevel: countTopLevel(next) }
}

/**
 * Compare or install one target.
 *
 * @param {{profile?: string, profileFile?: string, templatePath?: string, home?: string, check?: boolean, now?: Date}} options Run options.
 * @returns {{path: string, status: 'consistent'|'mismatch'|'installed'|'missing-file', backup?: string, topLevel?: number}} Result.
 */
export function applyProfile(options = {}) {
  const profile = options.profile ?? 'web'
  const target = options.profileFile ?? profilePatchPath(profile, options.home ?? homedir())
  const templatePath = options.templatePath ?? defaultTemplatePath()
  const entry = extractSourceEntry(readFileSync(templatePath, 'utf8'))
  if (!existsSync(target)) return { path: target, status: 'missing-file' }
  const current = readFileSync(target, 'utf8')
  const lines = splitLines(current)
  const bounds = findEntryBounds(lines)
  const span = bounds === null ? null : lines.slice(bounds.begin, bounds.end).join('\n')
  let equal = false
  if (span !== null) {
    try {
      equal = semanticEqual(span, entry)
    } catch {
      equal = false
    }
  }
  if (equal) return { path: target, status: 'consistent', topLevel: countTopLevel(current) }
  if (options.check === true) return { path: target, status: 'mismatch', topLevel: countTopLevel(current) }
  const installed = installEntry(current, entry, target, options.now ?? new Date())
  return { path: target, status: 'installed', ...installed }
}

/** Render one result as one operator line. */
function renderResult(result, check) {
  switch (result.status) {
    case 'consistent':
      return `consistent: ${result.path} (agent-teams entry matches the source, top-level entries ${String(result.topLevel)})`
    case 'mismatch':
      return `mismatch: ${result.path} (agent-teams entry differs from the source${check ? '; --check did not write' : ''})`
    case 'installed':
      return `installed: ${result.path} (backup ${result.backup}, top-level entries ${String(result.topLevel)})`
    case 'missing-file':
      return `missing: ${result.path} (profile patch not found)`
    default:
      return `unknown: ${String(result.status)}`
  }
}

/** CLI entry. */
function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      check: { type: 'boolean', default: false },
      profile: { type: 'string', default: 'web' },
      'profile-file': { type: 'string' },
      template: { type: 'string' },
    },
  })
  if (!PROFILE_NAMES.includes(values.profile) && values.profile !== 'all') {
    throw new Error(`--profile must be web, desktop, or all (got ${values.profile})`)
  }
  const targets = values['profile-file'] === undefined
    ? (values.profile === 'all' ? PROFILE_NAMES : [values.profile])
    : [undefined]
  let exitCode = 0
  for (const profile of targets) {
    const result = applyProfile({
      profile: profile ?? values.profile,
      profileFile: values['profile-file'],
      templatePath: values.template,
      check: values.check,
    })
    console.log(renderResult(result, values.check))
    if (result.status === 'mismatch' || result.status === 'missing-file') exitCode = 1
  }
  return exitCode
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    console.error(`apply-profile: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
