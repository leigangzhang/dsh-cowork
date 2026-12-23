#!/usr/bin/env node
/**
 * Browser coverage floor ratchet: the debt list and the merge-base diff.
 *
 * `tools/coverage-browser-floors.json` may only move up. A lowered floor, a new
 * floor below 100, a removed floor for a source file that still exists, or a
 * debt entry that no longer matches the floor file is red unless a matching
 * entry in `tools/coverage-browser-floor-debt.json` explains it:
 *
 * - `host-boundary`: the current DSH host or browser lane cannot execute the
 *   code; the entry must name the capability and an exit condition.
 * - `measurement-noise`: the same clean head measured unstable values; the
 *   reason must carry at least three runs.
 *
 * The static half (`--check`) runs in `npm run check:repo-rules` through
 * `tools/check-invariants.mjs`; the diff half (`--diff --base <ref>`) is run by
 * the reviewer and the heavy lane. Existing floors below 100 need no
 * retroactive debt: only a change to that file's floor enters the rule.
 *
 * Usage:
 *   node tools/coverage-floors.mjs --check
 *   node tools/coverage-floors.mjs --diff --base <verified-base>
 *
 * Options:
 *   --check             validate the debt list against the floor file
 *   --diff --base <ref> compare the ref's floor file with the worktree
 *   --root <dir>        repository root (defaults to this module's parent)
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { runScript } from '../scripts/evidence/cli-support.mjs'

const here = dirname(fileURLToPath(import.meta.url))

/** Repository root used by the CLI and the check integration. */
const REPO_ROOT = resolve(here, '..')

/** Paths read by both modes. */
const FLOOR_PATHS = Object.freeze({
  floors: 'tools/coverage-browser-floors.json',
  debt: 'tools/coverage-browser-floor-debt.json',
})

/** The floor keys the browser checker applies. */
const FLOOR_KEYS = ['lineCoverage', 'functionCoverage']
/** The only reasons an exception may claim. */
const DEBT_KINDS = ['host-boundary', 'measurement-noise']

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== ''

/**
 * Read one repository JSON file.
 *
 * @param {string} path Absolute file path.
 * @returns {unknown} Parsed JSON.
 */
function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

/**
 * The shape problem of one parsed floor file, or null when its envelope is
 * valid.
 *
 * @param {unknown} parsed Parsed floor file.
 * @param {string} path Label used in messages.
 * @returns {string | null} A problem, or null.
 */
function floorFileShapeProblem(parsed, path) {
  if (isObject(parsed) && parsed.version === 1 && isObject(parsed.files)) return null
  return `${path} must be an object with version 1 and a files map`
}

/**
 * Whether one declared value is a coverage percentage.
 *
 * @param {unknown} value Declared floor value.
 * @returns {boolean} True when the value is a number in 0..100.
 */
function isFloorValue(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
}

/**
 * The problem in one floor key/value pair, or null when accepted.
 *
 * @param {string} path Label used in messages.
 * @param {string} file Source file.
 * @param {string} key Floor key.
 * @param {unknown} value Declared value.
 * @returns {string | null} A problem, or null.
 */
function floorKeyValueProblem(path, file, key, value) {
  if (!FLOOR_KEYS.includes(key)) return `${path}: floor for ${file} has unknown key ${key}`
  if (isFloorValue(value)) return null
  return `${path}: floor ${file}.${key} must be a number in 0..100`
}

/**
 * Problems in one file's floor record.
 *
 * @param {string} path Label used in messages.
 * @param {string} file Source file.
 * @param {unknown} floor Declared floor record.
 * @returns {string[]} Violations.
 */
function floorRecordProblems(path, file, floor) {
  if (!isObject(floor)) return [`${path}: floor for ${file} must be an object`]
  return Object.entries(floor)
    .map(([key, value]) => floorKeyValueProblem(path, file, key, value))
    .filter((problem) => problem !== null)
}

/**
 * Validate one floor file's shape and values.
 *
 * The live percentages are applied by the browser checker; this is only the
 * structural half both ratchet modes need to compare maps.
 *
 * @param {unknown} parsed Parsed floor file.
 * @param {string} path Label used in messages.
 * @returns {{ files: Record<string, Record<string, number>> | null, problems: string[] }} Files map and violations.
 */
function floorMapProblems(parsed, path) {
  const shape = floorFileShapeProblem(parsed, path)
  if (shape !== null) return { files: null, problems: [shape] }
  const problems = Object.entries(parsed.files).flatMap(([file, floor]) => floorRecordProblems(path, file, floor))
  return { files: parsed.files, problems }
}

/** The debt entries of a parsed debt file, or [] when the shape is wrong. */
function debtEntries(debt) {
  return isObject(debt) && Array.isArray(debt.entries) ? debt.entries : []
}

/** The explanation fields every debt entry must carry. */
const ENTRY_TEXT_FIELDS = ['scope', 'reason', 'exitWhen']

/**
 * Problems in one debt entry's scalar fields.
 *
 * @param {object} entry Entry record.
 * @param {string} label Entry label used in messages.
 * @returns {string[]} Violations.
 */
function entryScalarProblems(entry, label) {
  const problems = []
  if (!isNonEmptyString(entry.file)) problems.push(`${label}: file must be a non-empty string`)
  if (!FLOOR_KEYS.includes(entry.key)) problems.push(`${label}: key must be one of ${FLOOR_KEYS.join('|')}`)
  if (!isFloorValue(entry.floor)) problems.push(`${label}: floor must be a number in 0..100`)
  if (!DEBT_KINDS.includes(entry.kind)) problems.push(`${label}: kind must be one of ${DEBT_KINDS.join('|')}`)
  return problems
}

/**
 * Problems in one debt entry's explanation fields.
 *
 * @param {object} entry Entry record.
 * @param {string} label Entry label used in messages.
 * @returns {string[]} Violations.
 */
function entryTextProblems(entry, label) {
  return ENTRY_TEXT_FIELDS
    .filter((field) => !isNonEmptyString(entry[field]))
    .map((field) => `${label}: ${field} must be a non-empty string`)
}

/**
 * The entry label with the `file.key` suffix when both fields are present.
 *
 * @param {object} entry Entry record.
 * @param {string} label Bare entry label.
 * @returns {string} The message label.
 */
function entryLabel(entry, label) {
  if (!isNonEmptyString(entry.file) || !isNonEmptyString(entry.key)) return label
  return `${label} (${entry.file}.${entry.key})`
}

/**
 * Problems in one debt entry's declared fields, ignoring the floor file.
 *
 * @param {unknown} entry Entry record.
 * @param {number} index Position in the entries array.
 * @param {string} path Debt file label.
 * @returns {{ label: string, problems: string[] }} Entry label and field violations.
 */
function entryFieldProblems(entry, index, path) {
  const label = `${path}: entries[${index}]`
  if (!isObject(entry)) return { label, problems: [`${label} must be an object`] }
  return {
    label: entryLabel(entry, label),
    problems: [...entryScalarProblems(entry, label), ...entryTextProblems(entry, label)],
  }
}

/**
 * Problems where one field-valid entry disagrees with the floor file or names
 * a source file that no longer exists.
 *
 * @param {object} entry Field-valid entry.
 * @param {string} label Entry label.
 * @param {Record<string, Record<string, number>>} files Current floors.
 * @param {(path: string) => boolean} fileExists Repo-relative source probe.
 * @returns {string[]} Violations.
 */
function entryStateProblems(entry, label, files, fileExists) {
  const problems = []
  if (!FLOOR_KEYS.includes(entry.key) || typeof entry.floor !== 'number') return problems
  const current = files[entry.file]?.[entry.key]
  if (typeof current !== 'number') {
    problems.push(`${label}: names no floor in the floor file; delete the entry or restore the floor`)
  } else if (current >= 100) {
    problems.push(`${label}: the floor is ${current}; a floor at 100 needs no debt, delete the entry`)
  } else if (current !== entry.floor) {
    problems.push(`${label}: debt floor ${entry.floor} does not match the current ${current}; update or delete the stale entry`)
  }
  if (!fileExists(entry.file)) problems.push(`${label}: source file ${entry.file} does not exist; delete the entry`)
  return problems
}

/**
 * Problems in one parsed `tools/coverage-browser-floor-debt.json`.
 *
 * Validates the format, the closed `kind` set, non-empty scope/reason/exitWhen,
 * duplicate entries, and staleness (the debt floor must equal the current floor,
 * the floor must be below 100, and the source file must exist). It does not
 * require an entry for an existing low floor; only floor changes create debt.
 *
 * @param {object} input Options.
 * @param {unknown} input.debt Parsed debt file.
 * @param {unknown} input.floors Parsed floor file.
 * @param {(path: string) => boolean} input.fileExists Repo-relative source probe.
 * @param {string} [input.debtPath] Debt file label.
 * @param {string} [input.floorsPath] Floor file label.
 * @returns {string[]} One message per violation.
 */
export function debtFileProblems({ debt, floors, fileExists, debtPath = FLOOR_PATHS.debt, floorsPath = FLOOR_PATHS.floors }) {
  if (!isObject(debt)) return [`${debtPath} must be an object with formatVersion 1 and an entries array`]
  const problems = []
  if (debt.formatVersion !== 1) problems.push(`${debtPath}: formatVersion must be 1`)
  if (!Array.isArray(debt.entries)) {
    problems.push(`${debtPath}: entries must be an array`)
    return problems
  }
  const floorShape = floorMapProblems(floors, floorsPath)
  problems.push(...floorShape.problems)
  const files = floorShape.files ?? {}
  const seen = new Set()
  debt.entries.forEach((entry, index) => {
    const field = entryFieldProblems(entry, index, debtPath)
    problems.push(...field.problems)
    if (!isObject(entry)) return
    if (isNonEmptyString(entry.file) && FLOOR_KEYS.includes(entry.key)) {
      const id = `${entry.file}#${entry.key}`
      if (seen.has(id)) problems.push(`${field.label}: duplicate debt entry for ${entry.file}.${entry.key}`)
      else seen.add(id)
    }
    const fieldValid = isNonEmptyString(entry.file) && FLOOR_KEYS.includes(entry.key) && typeof entry.floor === 'number'
    if (fieldValid && floorShape.files !== null) problems.push(...entryStateProblems(entry, field.label, files, fileExists))
  })
  return problems
}

/**
 * Every per-key change between two floor maps.
 *
 * @param {Record<string, Record<string, number>>} baseFiles Base floors.
 * @param {Record<string, Record<string, number>>} headFiles Head floors.
 * @returns {Array<{ kind: string, file: string, key: string, base: number | null, head: number | null }>} Changes.
 */
export function collectFloorChanges(baseFiles, headFiles) {
  const changes = []
  const files = [...new Set([...Object.keys(baseFiles), ...Object.keys(headFiles)])].sort()
  for (const file of files) {
    const keys = [...new Set([...Object.keys(baseFiles[file] ?? {}), ...Object.keys(headFiles[file] ?? {})])].sort()
    for (const key of keys) {
      const base = baseFiles[file]?.[key]
      const head = headFiles[file]?.[key]
      if (base === undefined && head === undefined) continue
      if (base === undefined) changes.push({ kind: 'added', file, key, base: null, head })
      else if (head === undefined) changes.push({ kind: 'removed', file, key, base, head: null })
      else if (head > base) changes.push({ kind: 'raised', file, key, base, head })
      else if (head < base) changes.push({ kind: 'lowered', file, key, base, head })
    }
  }
  return changes
}

/** One change as a human-readable line naming the file, key, and both values. */
function formatFloorChange(change) {
  const from = change.base === null ? 'missing' : String(change.base)
  const to = change.head === null ? 'missing' : String(change.head)
  return `${change.kind} ${change.file} ${change.key}: ${from} → ${to}`
}

/** The debt entry that explains one head value, or undefined. */
function matchingDebt(entries, file, key, floor) {
  return entries.find((entry) => isObject(entry) && entry.file === file && entry.key === key && entry.floor === floor)
}

/**
 * Problems in a floor change set compared with the base ref.
 *
 * A raised floor is always allowed. A lowered floor and a new floor below 100
 * need a matching debt entry with the head value; a removed floor is only
 * allowed when the source file no longer exists. Stale, duplicate, or malformed
 * debt entries are violations in both modes.
 *
 * @param {object} input Options.
 * @param {unknown} input.baseFloors Parsed floor file at the base ref.
 * @param {unknown} input.headFloors Parsed floor file in the worktree.
 * @param {unknown} input.debt Parsed debt file.
 * @param {(path: string) => boolean} input.fileExists Repo-relative source probe.
 * @param {string} [input.baseRef] Base ref label for messages.
 * @param {string} [input.headRef] Head label for messages.
 * @param {string} [input.debtPath] Debt file label.
 * @param {string} [input.floorsPath] Floor file label.
 * @returns {{ changes: Array<object>, problems: string[] }} Changes and violations.
 */
export function floorDiffProblems({
  baseFloors,
  headFloors,
  debt,
  fileExists,
  baseRef = 'base',
  headRef = 'worktree',
  debtPath = FLOOR_PATHS.debt,
  floorsPath = FLOOR_PATHS.floors,
}) {
  const problems = debtFileProblems({ debt, floors: headFloors, fileExists, debtPath, floorsPath })
  const baseShape = floorMapProblems(baseFloors, `${baseRef}:${floorsPath}`)
  const headShape = floorMapProblems(headFloors, `${headRef}:${floorsPath}`)
  problems.push(...baseShape.problems, ...headShape.problems)
  if (baseShape.files === null || headShape.files === null) return { changes: [], problems }
  const changes = collectFloorChanges(baseShape.files, headShape.files)
  const entries = debtEntries(debt)
  for (const change of changes) {
    const where = `${change.file} ${change.key} ${String(change.base)} → ${String(change.head)}`
    if (change.kind === 'lowered' && matchingDebt(entries, change.file, change.key, change.head) === undefined) {
      problems.push(`${baseRef}→${headRef} lowered ${where} without a matching debt entry; add a host-boundary or measurement-noise entry with floor ${String(change.head)}`)
    }
    if (change.kind === 'added' && change.head < 100 && matchingDebt(entries, change.file, change.key, change.head) === undefined) {
      problems.push(`${baseRef}→${headRef} added ${where} below 100 without a matching debt entry; add a host-boundary or measurement-noise entry with floor ${String(change.head)}`)
    }
    if (change.kind === 'removed' && fileExists(change.file)) {
      problems.push(`${baseRef}→${headRef} removed ${where} but ${change.file} still exists; restore the floor or delete the source file`)
    }
  }
  return { changes, problems }
}

/**
 * The static debt check used by `npm run check:repo-rules`.
 *
 * @param {string} [root] Repository root.
 * @returns {string[]} One message per violation.
 */
export function coverageFloorDebtProblems(root = REPO_ROOT) {
  let floors
  try {
    floors = readJson(join(root, FLOOR_PATHS.floors))
  } catch (error) {
    return [`${FLOOR_PATHS.floors} is unreadable: ${error instanceof Error ? error.message : String(error)}`]
  }
  let debt
  try {
    debt = readJson(join(root, FLOOR_PATHS.debt))
  } catch (error) {
    if (error?.code === 'ENOENT') return [`${FLOOR_PATHS.debt} is missing; create it with formatVersion 1 and an entries array`]
    return [`${FLOOR_PATHS.debt} is unreadable: ${error instanceof Error ? error.message : String(error)}`]
  }
  return debtFileProblems({ debt, floors, fileExists: (rel) => existsSync(join(root, rel)) })
}

/** Validate the committed debt file against the committed floor file. */
function checkMode(root) {
  const problems = coverageFloorDebtProblems(root)
  if (problems.length > 0) {
    console.log('FAIL coverage-floors:check')
    for (const problem of problems) console.log(`  ${problem}`)
    process.exitCode = 1
    return
  }
  const entries = debtEntries(readJson(join(root, FLOOR_PATHS.debt)))
  console.log(`PASS coverage-floors:check: ${String(entries.length)} debt entr${entries.length === 1 ? 'y' : 'ies'} match ${FLOOR_PATHS.floors}`)
}

/** Read the floor file at a git ref. */
function baseFloorsOf(root, ref) {
  const result = spawnSync('git', ['-C', root, 'show', `${ref}:${FLOOR_PATHS.floors}`], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
  if (result.status !== 0) {
    throw new Error(`cannot read ${FLOOR_PATHS.floors} at ${ref}: ${String(result.stderr).trim() || `git exited ${String(result.status)}`}`)
  }
  return JSON.parse(result.stdout)
}

/** Compare the base ref's floors with the worktree and require debt for lowers/adds. */
function diffMode(root, ref) {
  const headFloors = readJson(join(root, FLOOR_PATHS.floors))
  const debt = readJson(join(root, FLOOR_PATHS.debt))
  const result = floorDiffProblems({
    baseFloors: baseFloorsOf(root, ref),
    headFloors,
    debt,
    fileExists: (rel) => existsSync(join(root, rel)),
    baseRef: ref,
    headRef: 'worktree',
  })
  for (const change of result.changes) console.log(`  ${formatFloorChange(change)}`)
  if (result.problems.length > 0) {
    console.log(`FAIL coverage-floors:diff --base ${ref}`)
    for (const problem of result.problems) console.log(`  ${problem}`)
    process.exitCode = 1
    return
  }
  console.log(`PASS coverage-floors:diff --base ${ref}: ${String(result.changes.length)} floor change(s), each raised or backed by a debt entry`)
}

/** Print the CLI contract. */
function usage() {
  console.log(`Usage:
  node tools/coverage-floors.mjs --check
  node tools/coverage-floors.mjs --diff --base <verified-base>

Options:
  --check              validate the floor debt list against the floor file
  --diff --base <ref>  compare the ref's floor file with the worktree
  --root <dir>         repository root (defaults to this module's parent)`)
}

/** Dispatch the two ratchet modes. */
function main() {
  const { values } = parseArgs({
    options: {
      check: { type: 'boolean', default: false },
      diff: { type: 'boolean', default: false },
      base: { type: 'string' },
      root: { type: 'string' },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  if (values.help) {
    usage()
    return
  }
  if (values.check === values.diff) throw new Error('choose exactly one of --check or --diff --base <ref>')
  const root = values.root === undefined ? REPO_ROOT : resolve(values.root)
  if (values.check) {
    checkMode(root)
    return
  }
  if (!isNonEmptyString(values.base)) throw new Error('--diff needs --base <verified-base>')
  diffMode(root, values.base.trim())
}

runScript(import.meta.url, main, 'coverage-floors')
