/**
 * The shared mutation cache: per-mutant results, per-test selections, and the
 * cold-run progress journal.
 *
 * One directory per machine holds the cache so every worktree, session, and
 * runner shares it (design record §4.1). Results are one JSON file per mutant
 * key, which makes a two-machine sync a union copy: a file that already exists
 * is never overwritten, so a sync can only add a verdict, never replace one.
 * Selection entries are one file per test key for the same reason.
 *
 * [tests/mutation.md](../../../tests/mutation.md) owns the cache rules; this
 * module owns the storage shape.
 */

import { createHash } from 'node:crypto'
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** The cache payload format; bump when a stored shape changes. */
export const CACHE_FORMAT = 2

/**
 * The engine format version. Bump when the operator table, the status rules,
 * or the score rules change: every cached file environment then stops matching.
 */
export const ENGINE_FORMAT = 1

/** The statuses a cache entry may carry: the rechecked, final ones only. */
const CACHEABLE_STATUSES = Object.freeze(['killed', 'survived', 'timeout', 'equivalent'])

/**
 * The machine-wide cache root, or the `DSH_MUTATION_CACHE` override.
 *
 * @param {NodeJS.ProcessEnv} [environment] Process environment.
 * @returns {string} Absolute cache root.
 */
export function mutationCacheDir(environment = process.env) {
  return environment.DSH_MUTATION_CACHE ?? join(homedir(), '.cache', 'dsh-cowork', 'mutation')
}

/**
 * SHA-256 of the concatenated parts, with a separator so parts cannot collide.
 *
 * @param {Array<string | Buffer>} parts Values to hash.
 * @returns {string} Hex digest.
 */
export function hashParts(parts) {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(part).update('\0')
  return hash.digest('hex')
}

/**
 * The cache key of one mutant: the file environment, the operator, the
 * fingerprint, and the occurrence ordinal of that fingerprint in the file.
 *
 * @param {{envHash: string, operator: string, fingerprint: string, ordinal: number}} mutant Mutant identity.
 * @returns {string} Hex key.
 */
export function mutantResultKey({ envHash, operator, fingerprint, ordinal }) {
  return hashParts([envHash, operator, fingerprint, String(ordinal)])
}

/**
 * The absolute result file of one mutant key.
 *
 * @param {{cacheDir: string, envHash: string, key: string}} input Cache root, environment, key.
 * @returns {string} Absolute path.
 */
export function resultPath({ cacheDir, envHash, key }) {
  return join(cacheDir, 'results', envHash, `${key}.json`)
}

/**
 * Write one JSON file through a temporary sibling and a rename.
 *
 * @param {string} path Target path.
 * @param {object} value JSON-serialisable value.
 * @returns {void}
 */
export function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${String(process.pid)}.${String(Date.now())}.tmp`
  writeFileSync(temporary, `${JSON.stringify(value)}\n`)
  renameSync(temporary, path)
}

/**
 * Read one JSON file, returning null for a missing or malformed file.
 *
 * @param {string} path File path.
 * @returns {unknown | null} Parsed value.
 */
export function readJson(path) {
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/**
 * Read one cached mutant result when it names the same key and format.
 *
 * @param {{cacheDir: string, envHash: string, key: string}} input Cache query.
 * @returns {object | null} Cached verdict, or null.
 */
export function readMutantResult({ cacheDir, envHash, key }) {
  const parsed = readJson(resultPath({ cacheDir, envHash, key }))
  if (parsed === null || typeof parsed !== 'object') return null
  if (parsed.formatVersion !== CACHE_FORMAT || parsed.key !== key) return null
  if (!CACHEABLE_STATUSES.includes(parsed.status)) return null
  return parsed
}

/**
 * Write one final mutant verdict. Callers must pass only a rechecked final
 * state; this function refuses an invalid or an unrechecked timeout.
 *
 * @param {{cacheDir: string, envHash: string, key: string, entry: object}} input Entry to store.
 * @returns {boolean} Whether the entry was written.
 */
export function writeMutantResult({ cacheDir, envHash, key, entry }) {
  if (!isCacheable(entry)) return false
  writeJsonAtomic(resultPath({ cacheDir, envHash, key }), {
    formatVersion: CACHE_FORMAT,
    key,
    envHash,
    ...entry,
    writtenAt: new Date().toISOString(),
  })
  return true
}

/**
 * Whether one verdict is a final state the cache may keep.
 *
 * @param {object} entry Verdict.
 * @returns {boolean} True for killed, survived, an equivalent, or a rechecked timeout.
 */
export function isCacheable(entry) {
  if (!CACHEABLE_STATUSES.includes(entry.status)) return false
  if (entry.status !== 'timeout') return true
  return entry.recheckedFrom !== undefined
}

/**
 * The absolute selection cache entry path of one key.
 *
 * @param {{cacheDir: string, key: string}} input Cache root and key.
 * @returns {string} Absolute path.
 */
export function selectionPath({ cacheDir, key }) {
  return join(cacheDir, 'selection', `${key}.json`)
}

/**
 * Read one cached selection entry when its key still matches.
 *
 * @param {{cacheDir: string, key: string}} input Cache query.
 * @returns {{lines: Record<string, number[]>, durationMs: number} | null} Entry.
 */
export function readSelectionEntry({ cacheDir, key }) {
  const parsed = readJson(selectionPath({ cacheDir, key }))
  if (parsed === null || typeof parsed !== 'object') return null
  if (parsed.formatVersion !== CACHE_FORMAT || parsed.key !== key) return null
  if (typeof parsed.lines !== 'object' || parsed.lines === null) return null
  return { lines: parsed.lines, durationMs: typeof parsed.durationMs === 'number' ? parsed.durationMs : 0 }
}

/**
 * Write one selection entry for a test file whose key changed.
 *
 * @param {{cacheDir: string, key: string, testFile: string, lines: object, durationMs: number}} input Entry.
 * @returns {void}
 */
export function writeSelectionEntry({ cacheDir, key, testFile, lines, durationMs }) {
  writeJsonAtomic(selectionPath({ cacheDir, key }), {
    formatVersion: CACHE_FORMAT,
    key,
    testFile,
    lines,
    durationMs,
  })
}

/**
 * The progress journal of one cold run: the sha plus the scope identity.
 *
 * @param {{cacheDir: string, sha: string, scopeKey: string}} input Journal identity.
 * @returns {string} Absolute path.
 */
export function progressPath({ cacheDir, sha, scopeKey }) {
  return join(cacheDir, 'progress', `${sha}-${scopeKey}.jsonl`)
}

/**
 * Read a cold run's journal. A completed journal reads as empty: a later cold
 * run starts from the beginning, because the acceptance for a cold run is a
 * full execution, not a cached one.
 *
 * @param {{cacheDir: string, sha: string, scopeKey: string}} input Journal identity.
 * @returns {{complete: boolean, entries: Map<string, object>}} Journal.
 */
export function readProgress({ cacheDir, sha, scopeKey }) {
  const path = progressPath({ cacheDir, sha, scopeKey })
  if (!existsSync(path)) return { complete: false, entries: new Map() }
  const entries = new Map()
  let complete = false
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line.trim() === '') continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (record.complete === true) complete = true
    else if (typeof record.key === 'string') entries.set(record.key, record.entry)
  }
  return { complete, entries: complete ? new Map() : entries }
}

/**
 * Append one finished mutant to a cold run's journal.
 *
 * @param {{cacheDir: string, sha: string, scopeKey: string, key: string, entry: object}} input Record.
 * @returns {void}
 */
export function appendProgress({ cacheDir, sha, scopeKey, key, entry }) {
  const path = progressPath({ cacheDir, sha, scopeKey })
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${JSON.stringify({ key, entry })}\n`)
}

/**
 * Mark a cold run's journal complete, so a later cold run does not resume it.
 *
 * @param {{cacheDir: string, sha: string, scopeKey: string}} input Journal identity.
 * @returns {void}
 */
export function completeProgress({ cacheDir, sha, scopeKey }) {
  const path = progressPath({ cacheDir, sha, scopeKey })
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${JSON.stringify({ complete: true })}\n`)
}

/**
 * Remove one completed journal, so a new cold run does not resume a finished
 * run's entries behind its `complete` marker.
 *
 * @param {{cacheDir: string, sha: string, scopeKey: string}} input Journal identity.
 * @returns {void}
 */
export function clearProgress({ cacheDir, sha, scopeKey }) {
  rmSync(progressPath({ cacheDir, sha, scopeKey }), { force: true })
}

/**
 * Union-copy one cache tree into another: every file is copied only when the
 * destination has no file at that path. This is the merge half of `sync` and
 * `pull`, and it is why a sync can never replace an existing verdict.
 *
 * @param {string} fromDir Source directory.
 * @param {string} toDir Destination directory.
 * @returns {number} Files copied.
 */
export function unionCopy(fromDir, toDir) {
  if (!existsSync(fromDir)) return 0
  let copied = 0
  mkdirSync(toDir, { recursive: true })
  for (const entry of readdirSync(fromDir, { withFileTypes: true })) {
    const from = join(fromDir, entry.name)
    const to = join(toDir, entry.name)
    if (entry.isDirectory()) {
      copied += unionCopy(from, to)
      continue
    }
    if (!entry.isFile()) continue
    try {
      copyFileSync(from, to, 1)
      copied += 1
    } catch (error) {
      if (/** @type {{code?: string}} */ (error).code !== 'EEXIST') throw error
    }
  }
  return copied
}
