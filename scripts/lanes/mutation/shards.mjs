/**
 * Shard planning and merging for mutation runs (design record §4.4).
 *
 * A plan assigns every in-scope mutant to exactly one shard. The assignment is
 * a longest-processing-time schedule over the previous ledger's per-file
 * durations; a file that alone exceeds one shard's fair share is split into
 * contiguous ordinal ranges. `merge` trusts nothing: it checks that the shard
 * ledgers are complete, that each shard index appears once, and that the union
 * of their mutants equals the plan exactly once.
 *
 * [tests/mutation.md](../../../tests/mutation.md) owns the shard rules.
 */

import { hashParts } from './cache.mjs'

/** The plan format; bump when the stored shape changes. */
export const PLAN_FORMAT = 1

/** Missing-mutant details shown before the rest is summarized by count. */
const MISSING_MUTANT_DETAIL_LIMIT = 5

/**
 * Attach the occurrence ordinal to every mutant: the zero-based index among
 * mutants of the same file with the same fingerprint.
 *
 * @param {object[]} mutants Mutants in generation order.
 * @returns {object[]} Mutants with `ordinal`.
 */
export function assignOrdinals(mutants) {
  const counts = new Map()
  return mutants.map((mutant) => {
    const identity = `${mutant.file}\0${mutant.fingerprint}`
    const ordinal = counts.get(identity) ?? 0
    counts.set(identity, ordinal + 1)
    return { ...mutant, ordinal }
  })
}

/**
 * The stable identity of one mutant inside a plan, a ledger, or the cache.
 *
 * @param {{file: string, operator: string, fingerprint: string, ordinal: number}} mutant Mutant.
 * @returns {{file: string, operator: string, fingerprint: string, ordinal: number}} Identity fields only.
 */
export function mutantIdentity(mutant) {
  return {
    file: mutant.file,
    operator: mutant.operator,
    fingerprint: mutant.fingerprint,
    ordinal: mutant.ordinal,
  }
}

/**
 * The string form of a mutant identity, used for set membership and ordering.
 *
 * @param {object} mutant Mutant or identity.
 * @returns {string} Identity key.
 */
export function identityKey(mutant) {
  return `${mutant.file}\0${mutant.operator}\0${mutant.fingerprint}\0${String(mutant.ordinal)}`
}

/**
 * Group mutants by file, preserving generation order.
 *
 * @param {object[]} mutants Mutants.
 * @returns {Map<string, object[]>} Mutants per file.
 */
function groupByFile(mutants) {
  const groups = new Map()
  for (const mutant of mutants) {
    const group = groups.get(mutant.file) ?? []
    group.push(mutant)
    groups.set(mutant.file, group)
  }
  return groups
}

/**
 * The estimated duration of one file, from a previous ledger or by mutant count.
 *
 * @param {object} input Query.
 * @param {string} input.file Source file.
 * @param {number} input.count Mutant count.
 * @param {Record<string, number>} input.durations Previous per-file durations.
 * @returns {number} Weight in milliseconds.
 */
export function fileWeight({ file, count, durations }) {
  const recorded = durations[file]
  return typeof recorded === 'number' && recorded >= 0 ? recorded : count
}

/**
 * Split one heavy file's mutants into contiguous chunks of roughly equal weight.
 *
 * @param {object[]} mutants One file's mutants in generation order.
 * @param {number} weight The file's total weight.
 * @param {number} target The fair share of one shard.
 * @returns {Array<{mutants: object[], weight: number}>} Chunks.
 */
function splitFile(mutants, weight, target) {
  const chunkCount = Math.max(1, Math.min(mutants.length, Math.ceil(weight / target)))
  const chunks = []
  let start = 0
  for (let index = 0; index < chunkCount; index += 1) {
    const end = index === chunkCount - 1
      ? mutants.length
      : Math.round(((index + 1) * mutants.length) / chunkCount)
    const slice = mutants.slice(start, end)
    chunks.push({ mutants: slice, weight: (weight * slice.length) / mutants.length })
    start = end
  }
  return chunks
}

/**
 * Build the LPT shard assignment.
 *
 * @param {{mutants: object[], shards: number, durations?: Record<string, number>}} input Plan input.
 * @returns {Array<{index: number, mutants: object[], files: string[], estimatedDurationMs: number}>} Shards.
 * @throws {Error} When `shards` is not a positive integer.
 */
export function planShards({ mutants, shards, durations = {} }) {
  if (!Number.isSafeInteger(shards) || shards < 1) throw new Error(`--shards needs a positive integer, got ${String(shards)}`)
  const buckets = Array.from({ length: shards }, (_, index) => ({
    index,
    mutants: [],
    files: [],
    estimatedDurationMs: 0,
  }))
  const groups = [...groupByFile(mutants)].map(([file, fileMutants]) => ({
    file,
    mutants: fileMutants,
    weight: fileWeight({ file, count: fileMutants.length, durations }),
  }))
  const total = groups.reduce((sum, group) => sum + group.weight, 0)
  const target = Math.max(1, total / shards)
  const leastLoaded = () => buckets.reduce((best, bucket) => (bucket.estimatedDurationMs < best.estimatedDurationMs ? bucket : best))
  for (const group of [...groups].sort((left, right) => right.weight - left.weight)) {
    const chunks = group.weight > target ? splitFile(group.mutants, group.weight, target) : [{ mutants: group.mutants, weight: group.weight }]
    for (const chunk of chunks) {
      const bucket = leastLoaded()
      bucket.mutants.push(...chunk.mutants)
      bucket.estimatedDurationMs += chunk.weight
      if (!bucket.files.includes(group.file)) bucket.files.push(group.file)
    }
  }
  return buckets
}

/**
 * The plan file one `plan` run writes.
 *
 * @param {{mutants: object[], shards: number, durations?: Record<string, number>, scope: object, sha: string, previousLedger: string | null, now?: Date}} input Plan input.
 * @returns {object} Plan.
 */
export function buildShardPlan({ mutants, shards: count, durations = {}, scope, sha, previousLedger, now = new Date() }) {
  const shards = planShards({ mutants, shards: count, durations })
  return {
    formatVersion: PLAN_FORMAT,
    createdAt: now.toISOString(),
    sha,
    scope,
    previousLedger,
    durations,
    mutants: mutants.map(mutantIdentity),
    digest: planDigest({ scope, mutants }),
    shards: shards.map((shard) => ({
      index: shard.index,
      estimatedDurationMs: Math.round(shard.estimatedDurationMs),
      files: shard.files,
      mutants: shard.mutants.map(mutantIdentity),
    })),
  }
}

/**
 * Check that a plan's shards partition its mutant list: every planned mutant is
 * assigned exactly once, no shard invents a mutant, and every shard index in
 * `0..shards-1` appears once.
 *
 * @param {{plan: object, mutants?: object[]}} input Plan and the current scope's mutants.
 * @returns {string[]} One message per violation.
 */
export function validateShardPlan({ plan, mutants = null }) {
  if (!Array.isArray(plan.shards) || plan.shards.length === 0) return ['the plan has no shards']
  const problems = []
  const seen = new Set()
  const seenIndex = new Set()
  for (const shard of plan.shards) {
    problems.push(...shardIndexProblems({ shard, total: plan.shards.length, seenIndex }))
    problems.push(...shardMutantProblems({ shard, seen }))
  }
  problems.push(...missingShardIndexProblems({ seenIndex, total: plan.shards.length }))
  const planned = Array.isArray(plan.mutants) ? plan.mutants : []
  problems.push(...planCoverageProblems({ planned, seen }))
  if (mutants !== null) return [...problems, ...validateScopeMatches({ planned, mutants })]
  return problems
}

/** The index problems of one shard. */
function shardIndexProblems({ shard, total, seenIndex }) {
  const problems = []
  if (!Number.isSafeInteger(shard.index) || shard.index < 0 || shard.index >= total) {
    problems.push(`shard ${String(shard.index)} is outside 0..${String(total - 1)}`)
  }
  if (seenIndex.has(shard.index)) problems.push(`shard ${String(shard.index)} appears twice`)
  seenIndex.add(shard.index)
  return problems
}

/** The duplicate-mutant problems of one shard. */
function shardMutantProblems({ shard, seen }) {
  const problems = []
  for (const mutant of shard.mutants ?? []) {
    const key = identityKey(mutant)
    if (seen.has(key)) problems.push(`${mutant.file}: mutant ${key} appears in more than one shard`)
    seen.add(key)
  }
  return problems
}

/** Whether every shard index `0..total-1` appears exactly once. */
function missingShardIndexProblems({ seenIndex, total }) {
  return seenIndex.size === total ? [] : ['the plan does not name every shard index']
}

/** Whether every planned mutant is assigned exactly once. */
function planCoverageProblems({ planned, seen }) {
  const plannedKeys = new Set(planned.map(identityKey))
  const problems = []
  for (const key of seen) if (!plannedKeys.has(key)) problems.push(`${key}: a shard names a mutant outside the plan`)
  for (const mutant of planned) {
    if (!seen.has(identityKey(mutant))) problems.push(`${mutant.file}: planned mutant ${identityKey(mutant)} is in no shard`)
  }
  return problems
}

/**
 * Check that a plan's mutants equal the current scope's mutants.
 *
 * @param {{planned: object[], mutants: object[]}} input Planned and current mutants.
 * @returns {string[]} One message per difference.
 */
function validateScopeMatches({ planned, mutants }) {
  const plannedKeys = new Set(planned.map(identityKey))
  const currentKeys = new Set(mutants.map(identityKey))
  const problems = []
  for (const key of currentKeys) if (!plannedKeys.has(key)) problems.push(`${key}: the current scope has a mutant the plan does not`)
  for (const key of plannedKeys) if (!currentKeys.has(key)) problems.push(`${key}: the plan has a mutant the current scope does not`)
  return problems
}

/**
 * The mutants of one shard, in generation order.
 *
 * @param {{plan: object, index: number, mutants: object[]}} input Plan, shard index, and current scope.
 * @returns {object[]} Shard mutants.
 * @throws {Error} When the shard index is outside the plan.
 */
export function shardMutants({ plan, index, mutants }) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= plan.shards.length) {
    throw new Error(`--shard index must be between 0 and ${String(plan.shards.length - 1)}, got ${String(index)}`)
  }
  const keys = new Set((plan.shards[index].mutants ?? []).map(identityKey))
  return mutants.filter((mutant) => keys.has(identityKey(mutant)))
}

/**
 * Merge the shard ledgers against their plan.
 *
 * @param {{plan: object, ledgers: object[]}} input Plan and complete shard ledgers.
 * @returns {{rows: object[], problems: string[]}} Mutant rows in plan order and violations.
 */
export function mergeShardLedgers({ plan, ledgers }) {
  const problems = []
  const expected = plan.shards.length
  if (ledgers.length !== expected) problems.push(`expected ${String(expected)} shard ledger(s), got ${String(ledgers.length)}`)
  const indices = new Set()
  const rows = new Map()
  for (const ledger of ledgers) ledgerIntoRows({ ledger, expected, indices, rows, problems })
  for (let index = 0; index < expected; index += 1) {
    if (!indices.has(index)) problems.push(`shard ${String(index)} is missing`)
  }
  problems.push(...mergedCoverageProblems({ plan, rows }))
  return { rows: plannedOrder(plan, rows), problems }
}

/** Fold one shard ledger into the merged rows, reporting its own problems. */
function ledgerIntoRows({ ledger, expected, indices, rows, problems }) {
  if (ledger?.complete !== true) problems.push(`ledger ${String(ledger?.runId)} is partial (complete is false)`)
  problems.push(...shardLedgerIndexProblems({ index: ledger?.shard?.index, expected, indices }))
  for (const mutant of Array.isArray(ledger?.mutants) ? ledger.mutants : []) {
    const key = identityKey(mutant)
    if (rows.has(key)) problems.push(`${mutant.file}: mutant ${key} appears in more than one ledger`)
    rows.set(key, mutant)
  }
}

/** The index problem of one shard ledger, recording a valid unique index. */
function shardLedgerIndexProblems({ index, expected, indices }) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= expected) {
    return ['a shard ledger has no valid shard index']
  }
  if (indices.has(index)) return [`shard ${String(index)} has more than one ledger`]
  indices.add(index)
  return []
}

/** Count missing mutants by file. */
function missingMutantCounts(missing) {
  const counts = new Map()
  for (const mutant of missing) {
    const file = String(mutant.file ?? '(unknown file)')
    counts.set(file, (counts.get(file) ?? 0) + 1)
  }
  return counts
}

/** The bounded problem lines for planned mutants missing from the merged rows. */
function missingMutantProblems(missing) {
  if (missing.length === 0) return []
  const perFile = [...missingMutantCounts(missing).entries()].map(([file, count]) => `${file}: ${String(count)}`).join(', ')
  const problems = [`${String(missing.length)} planned mutant(s) are missing from the merged shards (${perFile})`]
  for (const mutant of missing.slice(0, MISSING_MUTANT_DETAIL_LIMIT)) {
    problems.push(`${mutant.file}: planned mutant ${identityKey(mutant)} is missing from the merged shards`)
  }
  const omitted = missing.length - MISSING_MUTANT_DETAIL_LIMIT
  if (omitted > 0) problems.push(`${String(omitted)} more missing planned mutant(s) omitted`)
  return problems
}

/** The coverage problems between the plan and the merged rows. */
function mergedCoverageProblems({ plan, rows }) {
  const planKeys = new Set((plan.mutants ?? []).map(identityKey))
  const missing = (plan.mutants ?? []).filter((mutant) => !rows.has(identityKey(mutant)))
  const extra = [...rows.keys()].filter((key) => !planKeys.has(key)).map((key) => `${key}: a shard ledger has a mutant outside the plan`)
  return [...missingMutantProblems(missing), ...extra]
}

/** The merged rows in plan order. */
function plannedOrder(plan, rows) {
  return (plan.mutants ?? []).flatMap((mutant) => {
    const row = rows.get(identityKey(mutant))
    return row === undefined ? [] : [row]
  })
}

/**
 * The deterministic identity of one shard plan's scope, for diagnostics.
 *
 * @param {{scope: object, mutants: object[]}} input Plan scope and mutants.
 * @returns {string} Hex digest.
 */
export function planDigest({ scope, mutants }) {
  return hashParts([JSON.stringify(scope), ...mutants.map(identityKey).sort()])
}
