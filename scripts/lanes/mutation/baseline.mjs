/**
 * The mutation baseline: per-file score floors, equivalent registrations, the
 * structured exceptions a lowered floor needs, and the invariant-owner file
 * list M3a adds later.
 *
 * `tools/mutation-baseline.json` is committed data; a run never writes it, and
 * only `--floors-from <ledger> --write` (`floorsFromLedger`) proposes floors.
 * Three separate verdicts read it: `npm run check:repo-rules` runs the static half
 * (`baselineProblems`), a changed-line run compares it with its base ref
 * (`ratchetProblems`), and one run's per-file results are judged by
 * `mutationGateProblems`. [tests/mutation.md](../../../tests/mutation.md) owns
 * the rules these functions enforce.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { MUTATION_OPERATORS } from './operator-names.mjs'

/** The baseline the repository ships with, before M3a fills the floors. */
export const EMPTY_BASELINE = Object.freeze({
  formatVersion: 1,
  updatedAt: '1970-01-01',
  floors: {},
  equivalent: [],
  floorExceptions: [],
  invariantOwnerFiles: [],
})

/** The exception kinds a lowered floor may declare (M1 §7). */
export const FLOOR_EXCEPTION_KINDS = Object.freeze(['measurement-noise', 'test-debt'])

/**
 * The reasons a mutant may be registered equivalent. `unclassified` marks a
 * registration made before categories existed; a new registration must name a
 * real category, which `ratchetProblems` enforces against the base.
 */
export const EQUIVALENT_CATEGORIES = Object.freeze(['semantic-identity', 'redundant-guard', 'unreachable-branch', 'unclassified'])

/** The category only a pre-existing registration may keep. */
export const UNCLASSIFIED = 'unclassified'

/** The date shape `updatedAt` must use. */
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u
/** A fingerprint is the first 16 hex characters of a SHA-256 digest. */
const FINGERPRINT_PATTERN = /^[0-9a-f]{16}$/u
/** The text fields every registration and exception must carry. */
const REVIEW_FIELDS = Object.freeze(['reason', 'reviewedBy', 'exitWhen'])

/**
 * Read the committed baseline, or the empty one when the file does not exist.
 *
 * @param {string} path Absolute baseline path.
 * @returns {object} Parsed baseline.
 * @throws {Error} When the file exists but is not a JSON object.
 */
export function readMutationBaseline(path) {
  if (!existsSync(path)) return { ...EMPTY_BASELINE }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`${path}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isObject(parsed)) throw new Error(`${path}: the baseline must be a JSON object`)
  return parsed
}

/** Whether a value is a plain object. */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Whether a value is a non-negative safe integer. */
function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0
}

/** Whether a value is a non-empty string. */
function isText(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * The score a floor implies: killed over mutants, as a percentage with one
 * decimal. A file whose mutants are all equivalent has an empty denominator and
 * is scored 100 by convention.
 *
 * @param {{mutants: number, killed: number}} floor Floor fields.
 * @returns {number} Percentage.
 */
export function scoreOf({ mutants, killed }) {
  return mutants === 0 ? 100 : Math.round((killed / mutants) * 1000) / 10
}

/**
 * Whether two scores agree to the one-decimal precision the file records.
 *
 * @param {number} left Recorded score.
 * @param {number} right Computed score.
 * @returns {boolean} True when they agree.
 */
function sameScore(left, right) {
  return Math.abs(left - right) < 0.05
}

/**
 * The static baseline problems `npm run check:repo-rules` reports.
 *
 * @param {{path: string, root: string, baseline?: object, fileExists?: (rel: string) => boolean}} options Baseline query.
 * @returns {string[]} One message per violation.
 */
export function baselineProblems({ path, root, baseline = undefined, fileExists = undefined }) {
  let value = baseline
  if (value === undefined) {
    try {
      value = readMutationBaseline(path)
    } catch (error) {
      return [error instanceof Error ? error.message : String(error)]
    }
  }
  const exists = fileExists ?? ((rel) => existsSync(join(root, rel)))
  const label = path.startsWith('/') ? relative(root, path) : path
  if (!isObject(value)) return [`${label}: baseline must be a JSON object`]
  return [
    ...headerProblems(label, value),
    ...floorProblems(label, value.floors, exists),
    ...equivalentProblems(label, value.equivalent, exists),
    ...floorExceptionProblems(label, value, exists),
    ...ownerFileProblems(label, value.invariantOwnerFiles, exists),
  ]
}

/** The format version and update date problems. */
function headerProblems(label, value) {
  const problems = []
  if (value.formatVersion !== 1) problems.push(`${label}: formatVersion must be 1`)
  if (typeof value.updatedAt !== 'string' || !DATE_PATTERN.test(value.updatedAt)) {
    problems.push(`${label}: updatedAt must be YYYY-MM-DD`)
  }
  return problems
}

/** The per-file floor problems, in file-name order. */
function floorProblems(label, floors, exists) {
  if (!isObject(floors)) return [`${label}: floors must map a file to its floor`]
  return Object.entries(floors).flatMap(([file, floor]) => floorEntryProblems(label, file, floor, exists))
}

/** The problems of one floor entry. */
function floorEntryProblems(label, file, floor, exists) {
  if (!isObject(floor)) return [`${label}: floor for ${file} must be an object`]
  return [
    ...floorCountProblems(label, file, floor),
    ...floorScoreProblems(label, file, floor),
    ...(exists(file) ? [] : [`${label}: floor names ${file}, which does not exist`]),
  ]
}

/** The integer fields of one floor entry. */
function floorCountProblems(label, file, floor) {
  if (!isCount(floor.mutants) || !isCount(floor.killed)) {
    return [`${label}: floor for ${file} needs non-negative integer mutants and killed`]
  }
  if (floor.killed > floor.mutants) {
    return [`${label}: floor for ${file} has killed ${String(floor.killed)} above mutants ${String(floor.mutants)}`]
  }
  return []
}

/** The score field of one floor entry and its agreement with killed/mutants. */
function floorScoreProblems(label, file, floor) {
  if (typeof floor.score !== 'number' || floor.score < 0 || floor.score > 100) {
    return [`${label}: floor for ${file} needs a score between 0 and 100`]
  }
  if (!isCount(floor.mutants) || !isCount(floor.killed)) return []
  if (sameScore(floor.score, scoreOf(floor))) return []
  return [`${label}: floor for ${file} says ${String(floor.score)} but killed/mutants is ${String(scoreOf(floor))}`]
}

/** The equivalent-registration problems. */
function equivalentProblems(label, equivalent, exists) {
  if (!Array.isArray(equivalent)) return [`${label}: equivalent must be an array`]
  const seen = new Set()
  return equivalent.flatMap((entry) => {
    if (!isObject(entry)) return [`${label}: every equivalent entry must be an object`]
    const file = String(entry.file)
    const problems = [
      ...(isText(entry.file) && exists(file) ? [] : [`${label}: equivalent entry names ${file}, which does not exist`]),
      ...registrationIdentityProblems(label, file, entry),
      ...(EQUIVALENT_CATEGORIES.includes(entry.category) ? [] : [`${label}: equivalent entry for ${file} needs category ${EQUIVALENT_CATEGORIES.join(', ')}`]),
      ...reviewFieldProblems(label, 'equivalent entry', file, entry),
    ]
    const key = `${file}\0${String(entry.operator)}\0${String(entry.fingerprint)}`
    if (seen.has(key)) problems.push(`${label}: duplicate equivalent registration for ${file}`)
    seen.add(key)
    return problems
  })
}

/** The operator and fingerprint of one registration. */
function registrationIdentityProblems(label, file, entry) {
  const problems = []
  if (!MUTATION_OPERATORS.includes(entry.operator)) {
    problems.push(`${label}: equivalent entry for ${file} names unknown operator ${String(entry.operator)}`)
  }
  if (!isText(entry.fingerprint) || !FINGERPRINT_PATTERN.test(entry.fingerprint)) {
    problems.push(`${label}: equivalent entry for ${file} needs a 16-character hex fingerprint`)
  }
  return problems
}

/** The non-empty text fields a reviewed registration or exception carries. */
function reviewFieldProblems(label, kind, file, entry) {
  return REVIEW_FIELDS
    .filter((field) => !isText(entry[field]))
    .map((field) => `${label}: ${kind} for ${file} needs a non-empty ${field}`)
}

/** The floor-exception problems: shape plus agreement with the current floor. */
function floorExceptionProblems(label, baseline, exists) {
  const exceptions = baseline.floorExceptions
  if (!Array.isArray(exceptions)) return [`${label}: floorExceptions must be an array`]
  const floors = isObject(baseline.floors) ? baseline.floors : {}
  return exceptions.flatMap((entry) => {
    if (!isObject(entry)) return [`${label}: every floorException must be an object`]
    const file = String(entry.file)
    return [
      ...(isText(entry.file) && exists(file) ? [] : [`${label}: floorException names ${file}, which does not exist`]),
      ...exceptionShapeProblems(label, file, entry),
      ...reviewFieldProblems(label, 'floorException', file, entry),
      ...exceptionFloorProblems(label, file, entry, floors),
    ]
  })
}

/** The kind and from/to fields of one exception. */
function exceptionShapeProblems(label, file, entry) {
  const problems = []
  if (!FLOOR_EXCEPTION_KINDS.includes(entry.kind)) {
    problems.push(`${label}: floorException for ${file} needs kind ${FLOOR_EXCEPTION_KINDS.join(' or ')}`)
  }
  if (typeof entry.from !== 'number' || typeof entry.to !== 'number' || !(entry.from > entry.to)) {
    problems.push(`${label}: floorException for ${file} needs numeric from > to`)
  }
  return problems
}

/** Whether one exception still explains the floor it names. */
function exceptionFloorProblems(label, file, entry, floors) {
  const floor = floors[file]
  if (floor === undefined) return [`${label}: floorException for ${file} has no floor to explain`]
  if (entry.to === floor.score) return []
  return [`${label}: floorException for ${file} explains ${String(entry.to)} but the floor is ${String(floor.score)}; delete the stale exception`]
}

/** The invariant-owner file problems: existing, unique paths. */
function ownerFileProblems(label, files, exists) {
  if (!Array.isArray(files)) return [`${label}: invariantOwnerFiles must be an array`]
  const seen = new Set()
  const problems = []
  for (const file of files) {
    if (!isText(file) || !exists(file)) problems.push(`${label}: invariantOwnerFiles names ${String(file)}, which does not exist`)
    if (seen.has(file)) problems.push(`${label}: duplicate invariantOwnerFiles entry ${String(file)}`)
    seen.add(file)
  }
  return problems
}

/**
 * The ratchet problems between a base baseline and the current one: a floor may
 * only rise, a lowered floor needs a matching structured exception, and an
 * equivalent registration the base does not have must name a real category.
 *
 * @param {{base: object, head: object, fileExists?: (rel: string) => boolean}} options Comparison.
 * @returns {string[]} One message per illegal change.
 */
export function ratchetProblems({ base, head, fileExists = () => true }) {
  const baseFloors = base?.floors ?? {}
  const headFloors = head?.floors ?? {}
  const exceptions = Array.isArray(head?.floorExceptions) ? head.floorExceptions : []
  const floorProblemsList = Object.entries(baseFloors).flatMap(([file, baseFloor]) => {
    if (!fileExists(file)) return []
    return floorChangeProblems({ file, baseFloor, headFloor: headFloors[file], exceptions })
  })
  return [...floorProblemsList, ...newEquivalentProblems(base, head)]
}

/** A registration key that ignores everything but the mutant it names. */
function registrationKey(entry) {
  return `${String(entry?.file)}\0${String(entry?.operator)}\0${String(entry?.fingerprint)}`
}

/** The new equivalent registrations that kept the legacy category. */
function newEquivalentProblems(base, head) {
  const known = new Set((Array.isArray(base?.equivalent) ? base.equivalent : []).map(registrationKey))
  return (Array.isArray(head?.equivalent) ? head.equivalent : [])
    .filter((entry) => entry?.category === UNCLASSIFIED && !known.has(registrationKey(entry)))
    .map((entry) => `${String(entry.file)}: a new equivalent registration (${String(entry.operator)} ${String(entry.fingerprint)}) needs a category other than ${UNCLASSIFIED}`)
}

/**
 * The floors one full-scope ledger supports, merged into the committed ones.
 *
 * A floor counts a mutant as detected when it was killed or still timed out
 * after the recheck, the same rule the run's own score uses. A floor only
 * rises: a lower ledger value is reported as `kept` and leaves the floor
 * unchanged, because lowering needs a structured exception a person writes.
 * A changed-line ledger, or one whose timeouts were not rechecked, is refused.
 *
 * @param {{baseline: object, ledger: object}} input Committed baseline and one run ledger.
 * @returns {{floors: Record<string, object>, changes: Array<{file: string, from: number | null, to: number, kept: boolean}>, problems: string[]}} Merged floors.
 */
export function floorsFromLedger({ baseline, ledger }) {
  const current = isObject(baseline?.floors) ? baseline.floors : {}
  const problems = ledgerFloorProblems(ledger)
  if (problems.length > 0) return { floors: current, changes: [], problems }
  const floors = { ...current }
  const changes = []
  for (const [file, row] of Object.entries(ledger.perFile)) {
    const mutants = row.mutants - row.equivalent
    const killed = row.killed + row.timeout
    const next = { score: scoreOf({ mutants, killed }), mutants, killed }
    const floor = current[file]
    if (floor === undefined || next.score > floor.score) {
      floors[file] = next
      changes.push({ file, from: floor === undefined ? null : floor.score, to: next.score, kept: false })
    } else if (next.score < floor.score) {
      changes.push({ file, from: floor.score, to: next.score, kept: true })
    }
  }
  const sorted = Object.fromEntries(Object.entries(floors).sort(([left], [right]) => left.localeCompare(right)))
  return { floors: sorted, changes, problems: [] }
}

/**
 * Why one ledger cannot set floors: it must be a complete, cold, full-scope
 * run. A cached verdict is refused because a floor is the one number that must
 * come from an executed run; a shard ledger is refused because the merged
 * ledger is the unit the floors describe.
 *
 * @param {object} ledger Run ledger.
 * @returns {string[]} One message per reason.
 */
function ledgerFloorProblems(ledger) {
  if (!isObject(ledger) || !isObject(ledger.perFile) || !Array.isArray(ledger.mutants)) return ['the ledger needs perFile and mutants']
  return [
    ...ledgerShapeProblems(ledger),
    ...ledgerContentProblems(ledger.mutants),
  ]
}

/** The run-shape reasons one ledger cannot set floors. */
function ledgerShapeProblems(ledger) {
  const problems = []
  if (ledger.mode !== 'files') problems.push('a changed-line ledger scores only the changed lines; set floors from a full-scope run')
  if (ledger.complete === false) problems.push('a partial ledger (complete: false) cannot set floors')
  if (typeof ledger.shard?.index === 'number') problems.push('a shard ledger is not a full run; merge the shards first')
  return problems
}

/** The per-mutant reasons one ledger cannot set floors. */
function ledgerContentProblems(mutants) {
  const problems = []
  const cached = mutants.filter((mutant) => mutant.source === 'cache').length
  if (cached > 0) problems.push(`${String(cached)} mutant(s) came from the cache; a floor needs a cold full run (--no-cache-read)`)
  const unchecked = mutants.filter((mutant) => mutant.status === 'timeout' && mutant.recheckedFrom === undefined).length
  if (unchecked > 0) problems.push(`${String(unchecked)} timeout(s) were not rechecked; rerun without --no-recheck`)
  return problems
}

/** The illegal-change messages for one file's floor. */
function floorChangeProblems({ file, baseFloor, headFloor, exceptions }) {
  if (headFloor === undefined) return [`${file}: the floor was removed; only raising is allowed`]
  if (headFloor.score >= baseFloor.score) return []
  const explained = exceptions.some((entry) => entry?.file === file && entry?.from === baseFloor.score && entry?.to === headFloor.score)
  if (explained) return []
  return [`${file}: the floor was lowered from ${String(baseFloor.score)} to ${String(headFloor.score)} without a structured floorException`]
}

/**
 * The gate verdict for one run. The two aggregates enforce different halves of
 * PLAN-V0.6 §4.4:
 *
 * - a changed-line run (`changedOnly`) blocks on a surviving mutant in an
 *   invariant-owner file; per-file floors do not apply because the score of a
 *   partial run counts only the changed lines and is not comparable to the
 *   whole-file floor;
 * - a full run blocks on a file below its floor. M3a/M3b raise an invariant
 *   owner's floor to 100, so the full gate catches its survivors through the
 *   floor instead of the owner rule.
 *
 * M2 shipped empty `floors` and `invariantOwnerFiles`, so this reported
 * nothing; M3a fills both and flips the graph gates to blocking.
 *
 * @param {{baseline: object, perFile: Record<string, {score: number, survived: number}>, changedOnly?: boolean}} input Run result.
 * @returns {string[]} One message per violation.
 */
export function mutationGateProblems({ baseline, perFile, changedOnly = false }) {
  const floors = baseline?.floors ?? {}
  const owners = new Set(Array.isArray(baseline?.invariantOwnerFiles) ? baseline.invariantOwnerFiles : [])
  return Object.entries(perFile).flatMap(([file, result]) => {
    const problems = []
    if (!changedOnly) {
      const floor = floors[file]
      if (floor !== undefined && result.score < floor.score) {
        problems.push(`${file}: mutation score ${String(result.score)} is below the floor ${String(floor.score)}`)
      }
    }
    if (changedOnly && owners.has(file) && result.survived > 0) {
      problems.push(`${file}: ${String(result.survived)} surviving mutant(s) on an invariant-owner file`)
    }
    return problems
  })
}
