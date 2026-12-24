/**
 * The negative controls `npm run check:rules-self-test` runs for the mutation gate.
 *
 * They are deliberately end-to-end where it matters:
 *
 * 1. A synthetic module whose only test calls it without asserting anything.
 *    The engine must report survivors, and the gate verdict must go red against
 *    a 100% floor. Proving this with a pure function would only prove arithmetic;
 *    running the engine proves the classifier cannot mistake "executed" for
 *    "constrained".
 * 2. A survivor on an invariant-owner file must turn the changed-line gate red.
 * 3. A floor lowered without a structured exception must fail the ratchet, and
 *    the same floor with a matching exception must pass it.
 * 4. A new equivalent registration must name a category; one carried over from
 *    the base may keep `unclassified`.
 */

import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { UNCLASSIFIED, mutationGateProblems, ratchetProblems } from './baseline.mjs'
import { assignOrdinals, buildShardPlan, validateShardPlan } from './shards.mjs'

/** The repository root that owns the TS loader the synthetic test imports. */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))

/** The synthetic module: one comparison guard and two literal returns. */
const SYNTHETIC_SOURCE = [
  'export function isPositive(value: number): boolean {',
  '  if (value > 0) return true',
  '  return false',
  '}',
  '',
].join('\n')

/** The synthetic test: it calls the module twice and asserts nothing. */
const SYNTHETIC_TEST = [
  "import test from 'node:test'",
  "import './support/ts-hook.mjs'",
  '',
  "test('calls the module without asserting', async () => {",
  "  const { isPositive } = await import('../src/mod.ts')",
  '  isPositive(1)',
  '  isPositive(-1)',
  '})',
  '',
].join('\n')

/**
 * Create the synthetic project: a TypeScript module, an assertion-free test,
 * the repository's TS loader, and a minimal `package.json`.
 *
 * @returns {string} Absolute synthetic root.
 */
function createSyntheticProject() {
  const root = mkdtempSync(join(tmpdir(), 'cowork-mutation-selftest-'))
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, 'tests', 'support'), { recursive: true })
  writeFileSync(join(root, 'src', 'mod.ts'), SYNTHETIC_SOURCE)
  writeFileSync(join(root, 'tests', 'mod.test.mjs'), SYNTHETIC_TEST)
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({ name: 'mutation-selftest', type: 'module' }, null, 2)}\n`)
  copyFileSync(join(REPO_ROOT, 'tests', 'support', 'ts-hook.mjs'), join(root, 'tests', 'support', 'ts-hook.mjs'))
  return root
}

/**
 * Prove that an assertion-free test leaves mutants alive and the gate red.
 *
 * @returns {boolean} True when survivors were found and the floor rejected them.
 */
export function syntheticSurvivalProbe() {
  const root = createSyntheticProject()
  const jsonPath = join(root, 'mutation.json')
  try {
    const result = spawnSync(process.execPath, [
      join(REPO_ROOT, 'scripts', 'evidence', 'mutation.mjs'),
      '--root', root,
      '--files', 'src/**',
      '--tests', 'tests/**',
      '--json', jsonPath,
    ], { encoding: 'utf8', timeout: 180_000, env: { ...process.env, DSH_MUTATION_CACHE: join(root, 'cache') } })
    if (result.status !== 0) return false
    const ledger = JSON.parse(readFileSync(jsonPath, 'utf8'))
    const row = ledger.perFile['src/mod.ts']
    if (row === undefined || ledger.summary.survived === 0) return false
    const problems = mutationGateProblems({
      baseline: { floors: { 'src/mod.ts': { score: 100, mutants: row.mutants - row.equivalent, killed: 0 } }, invariantOwnerFiles: [] },
      perFile: ledger.perFile,
    })
    return problems.length > 0
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/**
 * Prove the changed-line gate fails only for an invariant owner's survivor.
 *
 * The synthetic survivor is the same shape the engine produces for a changed
 * line: one survived mutant in a file whose evidence test belongs to a
 * critical/high invariant. A full run is green on the same row because it
 * enforces floors, not the owner rule (PLAN-V0.6 §4.4).
 *
 * @returns {boolean} True when the owner survivor is red and its clean and
 *   full-run counterparts are green.
 */
export function invariantOwnerGateProbe() {
  const baselineFile = { floors: {}, invariantOwnerFiles: ['src/mod.ts'] }
  const survivors = { 'src/mod.ts': { score: 50, survived: 1 } }
  const clean = { 'src/mod.ts': { score: 100, survived: 0 } }
  const blocked = mutationGateProblems({ baseline: baselineFile, perFile: survivors, changedOnly: true }).length > 0
  const cleanPasses = mutationGateProblems({ baseline: baselineFile, perFile: clean, changedOnly: true }).length === 0
  const fullRunUsesFloors = mutationGateProblems({ baseline: baselineFile, perFile: survivors }).length === 0
  return blocked && cleanPasses && fullRunUsesFloors
}

/**
 * Prove the floor ratchet: lowering needs a matching structured exception.
 *
 * @returns {boolean} True when the illegal lowering is red and the documented one is green.
 */
export function floorRatchetProbe() {
  const base = { floors: { 'src/a.ts': { score: 90, mutants: 10, killed: 9 } }, floorExceptions: [] }
  const lowered = { floors: { 'src/a.ts': { score: 80, mutants: 10, killed: 8 } }, floorExceptions: [] }
  const explained = {
    floors: { 'src/a.ts': { score: 80, mutants: 10, killed: 8 } },
    floorExceptions: [{
      file: 'src/a.ts',
      from: 90,
      to: 80,
      kind: 'test-debt',
      reason: 'the moved case 3 is covered by a follow-up test',
      reviewedBy: 'self-test',
      exitWhen: 'the follow-up test lands',
    }],
  }
  const withoutException = ratchetProblems({ base, head: lowered }).some((problem) => problem.includes('without a structured floorException'))
  const withException = ratchetProblems({ base, head: explained }).length === 0
  const removed = ratchetProblems({ base, head: { floors: {}, floorExceptions: [] } }).some((problem) => problem.includes('was removed'))
  return withoutException && withException && removed
}

/**
 * Prove that a new equivalent registration cannot skip classification.
 *
 * @returns {boolean} True when the new unclassified entry is red and the carried and classified ones are green.
 */
export function equivalentCategoryProbe() {
  const entry = { file: 'src/a.ts', operator: 'logical', fingerprint: '0123456789abcdef', reason: 'r', reviewedBy: 'x', exitWhen: 'y' }
  const carried = { ...entry, category: UNCLASSIFIED }
  const fresh = { ...entry, fingerprint: 'fedcba9876543210', category: UNCLASSIFIED }
  const classified = { ...fresh, category: 'redundant-guard' }
  const base = { floors: {}, equivalent: [carried] }
  const newIsRed = ratchetProblems({ base, head: { floors: {}, equivalent: [carried, fresh] } }).some((problem) => problem.includes('needs a category'))
  const carriedIsGreen = ratchetProblems({ base, head: { floors: {}, equivalent: [carried] } }).length === 0
  const classifiedIsGreen = ratchetProblems({ base, head: { floors: {}, equivalent: [carried, classified] } }).length === 0
  return newIsRed && carriedIsGreen && classifiedIsGreen
}

/**
 * Prove the shard validator rejects a plan that drops or duplicates a mutant.
 *
 * @returns {boolean} True when the partition is accepted and both broken plans are red.
 */
export function shardPartitionProbe() {
  const mutants = assignOrdinals(Array.from({ length: 8 }, (_, index) => ({
    file: index < 6 ? 'src/heavy.ts' : 'src/light.ts',
    operator: 'logical',
    fingerprint: `f${String(index)}`,
    line: index + 1,
    column: 1,
  })))
  const plan = buildShardPlan({ mutants, shards: 2, durations: { 'src/heavy.ts': 1000, 'src/light.ts': 1 }, scope: { files: ['src/**'] }, sha: 'self-test', previousLedger: null, now: new Date(0) })
  const good = validateShardPlan({ plan, mutants }).length === 0
  const duplicated = { ...plan, shards: [...plan.shards, { ...plan.shards[0], index: 2 }] }
  const dropped = { ...plan, shards: plan.shards.slice(1) }
  return good
    && validateShardPlan({ plan: duplicated, mutants }).length > 0
    && validateShardPlan({ plan: dropped, mutants }).length > 0
}

/**
 * The five counterexamples, in the shape `check-invariants --self-test` runs.
 *
 * @returns {Array<{name: string, fail: () => boolean}>} Self-test cases.
 */
export function mutationSelfTestCases() {
  return [
    {
      name: 'mutation: a test that only calls the module leaves mutants alive and the full gate goes red',
      print: true,
      fail: () => syntheticSurvivalProbe(),
    },
    {
      name: 'mutation: a surviving mutant on an invariant-owner file turns the changed-line gate red',
      print: true,
      fail: () => invariantOwnerGateProbe(),
    },
    {
      name: 'mutation: a lowered floor without a structured exception is red',
      print: true,
      fail: () => floorRatchetProbe(),
    },
    {
      name: 'mutation: a new equivalent registration without a category is red',
      print: true,
      fail: () => equivalentCategoryProbe(),
    },
    {
      name: 'mutation: a shard plan that drops or duplicates a mutant is red',
      print: true,
      fail: () => shardPartitionProbe(),
    },
  ]
}
