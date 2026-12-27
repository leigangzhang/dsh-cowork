import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  appendFileSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as cache from '../../scripts/lanes/mutation/cache.mjs'
import * as engine from '../../scripts/lanes/mutation/engine.mjs'
import { collectMutants } from '../../scripts/lanes/mutation/operators.mjs'
import { candidateTests, fileEnvironmentHash, loadMutationInputs } from '../../scripts/lanes/mutation/project.mjs'
import * as shards from '../../scripts/lanes/mutation/shards.mjs'
import * as cli from '../../scripts/lanes/mutation.mjs'
import * as cacheCli from '../../scripts/lanes/mutation-cache.mjs'

/**
 * Guards for the mutation cache, the shard planner, and the two-machine sync.
 *
 * The cache is a gate input: a wrong key can reuse a verdict from another file
 * environment, and a wrong merge can hide a missing shard. Every rule below is
 * proven red first, then green, on a temporary project so the engine's real
 * child processes produce the verdicts.
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const TYPESCRIPT_HOOK = join(REPO_ROOT, 'tests', 'support', 'ts-hook.mjs')

/** One temporary project root with the repository's TS loader installed. */
function makeProject(files) {
  const root = mkdtempSync(join(tmpdir(), 'mutation-cache-guard-'))
  writeFileSync(join(root, 'package.json'), '{"name":"mutation-cache-guard","type":"module"}\n')
  mkdirSync(join(root, 'tests', 'support'), { recursive: true })
  copyFileSync(TYPESCRIPT_HOOK, join(root, 'tests', 'support', 'ts-hook.mjs'))
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), content)
  }
  return root
}

/** A test file that asserts the synthetic module's behavior. */
function testFile(modulePath) {
  return [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import './support/ts-hook.mjs'",
    '',
    `test(${JSON.stringify(modulePath)}, async () => {`,
    `  const { pick } = await import('../${modulePath}')`,
    '  assert.equal(pick(1), true)',
    '  assert.equal(pick(-1), false)',
    '})',
    '',
  ].join('\n')
}

/** The synthetic module every cache test mutates. */
const MODULE_SOURCE = [
  'export function pick(value: number): boolean {',
  '  if (value > 0) return true',
  '  return false',
  '}',
  '',
].join('\n')

/** One project with a module and an asserting test. */
function oneModuleProject() {
  return makeProject({
    'src/mod.ts': MODULE_SOURCE,
    'tests/mod.test.mjs': testFile('src/mod.ts'),
  })
}

/** Two independent modules, each imported by its own test. */
function twoModuleProject() {
  return makeProject({
    'src/a.ts': MODULE_SOURCE,
    'src/b.ts': MODULE_SOURCE,
    'tests/a.test.mjs': testFile('src/a.ts'),
    'tests/b.test.mjs': testFile('src/b.ts'),
  })
}

/** Remove one temporary project. */
function removeProject(root) {
  rmSync(root, { recursive: true, force: true })
}

/** Run the engine with the test project's isolated cache and ledger dirs. */
function runEngine(root, extra = {}) {
  return engine.runMutation({
    root,
    filePatterns: ['src/**'],
    testPatterns: ['tests/**'],
    cacheDir: join(root, 'cache'),
    ledgerDir: join(root, 'ledgers'),
    concurrency: 2,
    ...extra,
  })
}

/** The per-key status map of one ledger. */
function statuses(ledger) {
  return Object.fromEntries(ledger.mutants.map((mutant) => [
    `${mutant.file}#${mutant.operator}#${mutant.fingerprint}#${mutant.ordinal}`,
    mutant.status,
  ]))
}

test('the cache path, key, and atomic JSON round-trip are stable', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mutation-cache-shape-'))
  try {
    assert.equal(cache.mutationCacheDir({ DSH_MUTATION_CACHE: '/tmp/x' }), '/tmp/x')
    assert.ok(cache.mutationCacheDir({}).endsWith(join('.cache', 'dsh-cowork', 'mutation')))
    assert.equal(cache.hashParts(['a', 'b']), cache.hashParts(['a', 'b']))
    assert.notEqual(cache.hashParts(['a', 'b']), cache.hashParts(['ab']))
    const key = cache.mutantResultKey({ envHash: 'e', operator: 'o', fingerprint: 'f', ordinal: 2 })
    assert.match(key, /^[0-9a-f]{64}$/u)
    const path = join(directory, 'nested', 'entry.json')
    cache.writeJsonAtomic(path, { answer: 1 })
    assert.deepEqual(cache.readJson(path), { answer: 1 })
    assert.equal(cache.readJson(join(directory, 'missing.json')), null)
    writeFileSync(join(directory, 'broken.json'), '{')
    assert.equal(cache.readJson(join(directory, 'broken.json')), null)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('the result cache keeps only a final verdict and ignores another key or format', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mutation-cache-result-'))
  try {
    const input = { cacheDir: directory, envHash: 'env', key: 'key' }
    const entry = { file: 'src/a.ts', operator: 'logical', fingerprint: '0123456789abcdef', ordinal: 0, status: 'killed', durationMs: 5, tests: ['tests/a.test.mjs'] }
    assert.equal(cache.writeMutantResult({ ...input, entry: { ...entry, status: 'invalid' } }), false)
    assert.equal(cache.writeMutantResult({ ...input, entry: { ...entry, status: 'timeout' } }), false)
    assert.equal(cache.writeMutantResult({ ...input, entry }), true)
    assert.equal(cache.readMutantResult(input).status, 'killed')
    assert.equal(cache.readMutantResult({ ...input, key: 'other' }), null)
    assert.equal(cache.isCacheable({ status: 'timeout', recheckedFrom: 'timeout' }), true)
    assert.equal(cache.isCacheable({ status: 'survived' }), true)
    cache.writeJsonAtomic(cache.resultPath(input), { formatVersion: 999, key: 'key', status: 'killed' })
    assert.equal(cache.readMutantResult(input), null)
    assert.equal(cache.resultPath(input), join(directory, 'results', 'env', 'key.json'))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('the selection cache round-trips and rejects another key', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mutation-cache-selection-'))
  try {
    assert.equal(cache.readSelectionEntry({ cacheDir: directory, key: 'k' }), null)
    cache.writeSelectionEntry({ cacheDir: directory, key: 'k', testFile: 'tests/a.test.mjs', lines: { 'src/a.ts': [1, 2] }, durationMs: 7 })
    assert.deepEqual(cache.readSelectionEntry({ cacheDir: directory, key: 'k' }), {
      lines: { 'src/a.ts': [1, 2] },
      durationMs: 7,
    })
    assert.equal(cache.readSelectionEntry({ cacheDir: directory, key: 'other' }), null)
    assert.equal(cache.selectionPath({ cacheDir: directory, key: 'k' }), join(directory, 'selection', 'k.json'))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('the cold journal ignores malformed lines, resumes entries, and resets after completion', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mutation-cache-progress-'))
  try {
    const identity = { cacheDir: directory, sha: 'sha', scopeKey: 'scope' }
    assert.deepEqual(cache.readProgress(identity).entries.size, 0)
    cache.appendProgress({ ...identity, key: 'k1', entry: { status: 'killed' } })
    appendFileSync(cache.progressPath(identity), '{broken\n')
    cache.appendProgress({ ...identity, key: 'k2', entry: { status: 'survived' } })
    const resumed = cache.readProgress(identity)
    assert.equal(resumed.complete, false)
    assert.equal(resumed.entries.get('k1').status, 'killed')
    assert.equal(resumed.entries.get('k2').status, 'survived')
    cache.completeProgress(identity)
    assert.equal(cache.readProgress(identity).complete, true)
    cache.clearProgress(identity)
    assert.equal(cache.readProgress(identity).complete, false)
    assert.equal(cache.readProgress(identity).entries.size, 0)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('unionCopy adds missing files recursively and never overwrites one', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mutation-cache-union-'))
  try {
    const from = join(directory, 'from')
    const to = join(directory, 'to')
    mkdirSync(join(from, 'nested'), { recursive: true })
    mkdirSync(to, { recursive: true })
    writeFileSync(join(from, 'a.json'), 'a')
    writeFileSync(join(from, 'nested', 'b.json'), 'b')
    writeFileSync(join(to, 'a.json'), 'local')
    assert.equal(cache.unionCopy(join(directory, 'missing'), to), 0)
    assert.equal(cache.unionCopy(from, to), 1)
    assert.equal(readFileSync(join(to, 'a.json'), 'utf8'), 'local')
    assert.equal(readFileSync(join(to, 'nested', 'b.json'), 'utf8'), 'b')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('the global input registry loads a list and refuses a malformed file', () => {
  const root = makeProject({})
  try {
    assert.deepEqual(loadMutationInputs(root), { raw: null, files: [] })
    mkdirSync(join(root, 'tools'), { recursive: true })
    writeFileSync(join(root, 'tools', 'mutation-inputs.json'), JSON.stringify({ inputs: ['tests/support/merge-child.mjs'] }))
    assert.deepEqual(loadMutationInputs(root).files, ['tests/support/merge-child.mjs'])
    writeFileSync(join(root, 'tools', 'mutation-inputs.json'), JSON.stringify({ inputs: 'no' }))
    assert.throws(() => loadMutationInputs(root), /inputs array/u)
  } finally {
    removeProject(root)
  }
})

test('ordinals disambiguate identical fingerprints and the identity key is stable', () => {
  const mutants = shards.assignOrdinals([
    { file: 'src/a.ts', operator: 'logical', fingerprint: 'f', line: 1, column: 1 },
    { file: 'src/a.ts', operator: 'logical', fingerprint: 'f', line: 9, column: 1 },
    { file: 'src/a.ts', operator: 'logical', fingerprint: 'g', line: 2, column: 1 },
  ])
  assert.deepEqual(mutants.map((mutant) => mutant.ordinal), [0, 1, 0])
  assert.deepEqual(shards.mutantIdentity(mutants[1]), { file: 'src/a.ts', operator: 'logical', fingerprint: 'f', ordinal: 1 })
  assert.notEqual(shards.identityKey(mutants[0]), shards.identityKey(mutants[1]))
  assert.equal(shards.fileWeight({ file: 'src/a.ts', count: 3, durations: { 'src/a.ts': 42 } }), 42)
  assert.equal(shards.fileWeight({ file: 'src/a.ts', count: 3, durations: {} }), 3)
})

test('planShards balances files, splits a heavy file, and rejects a bad shard count', () => {
  const mutants = shards.assignOrdinals(Array.from({ length: 10 }, (_, index) => ({
    file: index < 4 ? 'src/heavy.ts' : 'src/light.ts',
    operator: 'logical',
    fingerprint: `f${String(index)}`,
    line: index + 1,
    column: 1,
  })))
  const plan = shards.planShards({ mutants, shards: 3, durations: { 'src/heavy.ts': 1000, 'src/light.ts': 1 } })
  assert.equal(plan.length, 3)
  assert.ok(plan.some((shard) => shard.mutants.length < 4), 'the heavy file must be split across shards')
  assert.throws(() => shards.planShards({ mutants, shards: 0 }), /--shards needs a positive integer/u)
})

test('validateShardPlan accepts a partition and rejects every broken shape', () => {
  const mutants = shards.assignOrdinals(Array.from({ length: 6 }, (_, index) => ({
    file: 'src/a.ts',
    operator: 'logical',
    fingerprint: `f${String(index)}`,
    line: index + 1,
    column: 1,
  })))
  const plan = shards.buildShardPlan({ mutants, shards: 2, scope: { files: ['src/**'] }, sha: 'sha', previousLedger: null, now: new Date(0) })
  assert.deepEqual(shards.validateShardPlan({ plan, mutants }), [])
  assert.deepEqual(shards.validateShardPlan({ plan }), [])
  assert.match(shards.validateShardPlan({ plan: { ...plan, shards: [] }, mutants })[0], /no shards/u)
  const duplicated = { ...plan, shards: [...plan.shards, { ...plan.shards[0], index: 2 }] }
  assert.ok(shards.validateShardPlan({ plan: duplicated, mutants }).some((problem) => problem.includes('more than one shard')))
  const missing = { ...plan, shards: plan.shards.slice(1) }
  assert.ok(shards.validateShardPlan({ plan: missing, mutants }).some((problem) => problem.includes('in no shard')))
  const outOfRange = { ...plan, shards: plan.shards.map((shard, index) => (index === 0 ? { ...shard, index: 9 } : shard)) }
  assert.ok(shards.validateShardPlan({ plan: outOfRange, mutants }).some((problem) => problem.includes('outside')))
  assert.ok(shards.validateShardPlan({ plan, mutants: [...mutants, { ...mutants[0], fingerprint: 'extra' }] }).some((problem) => problem.includes('current scope')))
  assert.equal(shards.shardMutants({ plan, index: 0, mutants }).length, 3)
  assert.throws(() => shards.shardMutants({ plan, index: 9, mutants }), /--shard index/u)
})

test('mergeShardLedgers accepts a partition and rejects missing, partial, duplicate, and extra shards', () => {
  const mutants = shards.assignOrdinals(Array.from({ length: 4 }, (_, index) => ({
    file: 'src/a.ts',
    operator: 'logical',
    fingerprint: `f${String(index)}`,
    line: index + 1,
    column: 1,
  })))
  const plan = shards.buildShardPlan({ mutants, shards: 2, scope: { files: ['src/**'] }, sha: 'sha', previousLedger: null, now: new Date(0) })
  const rows = mutants.map((mutant) => ({ ...mutant, status: 'killed', durationMs: 1, tests: [] }))
  const ledgers = plan.shards.map((shard) => ({
    runId: `run-${String(shard.index)}`,
    complete: true,
    durationMs: 1,
    shard: { index: shard.index, total: 2 },
    mutants: rows.filter((row) => shard.mutants.some((entry) => shards.identityKey(entry) === shards.identityKey(row))),
  }))
  const merged = shards.mergeShardLedgers({ plan, ledgers })
  assert.deepEqual(merged.problems, [])
  assert.equal(merged.rows.length, 4)
  assert.ok(shards.mergeShardLedgers({ plan, ledgers: ledgers.slice(1) }).problems.some((problem) => problem.includes('expected 2')))
  assert.ok(shards.mergeShardLedgers({ plan, ledgers: [{ ...ledgers[0], complete: false }, ledgers[1]] }).problems.some((problem) => problem.includes('partial')))
  assert.ok(shards.mergeShardLedgers({ plan, ledgers: [ledgers[0], { ...ledgers[1], shard: { index: 0, total: 2 } }] }).problems.some((problem) => problem.includes('more than one ledger')))
  assert.ok(shards.mergeShardLedgers({ plan, ledgers: [{ ...ledgers[0], mutants: [...ledgers[0].mutants, { ...rows[0], fingerprint: 'outside' }] }, ledgers[1]] }).problems.some((problem) => problem.includes('outside the plan')))
  const broken = { ...ledgers[0], shard: { index: 9, total: 2 } }
  assert.ok(shards.mergeShardLedgers({ plan, ledgers: [broken, ledgers[1]] }).problems.some((problem) => problem.includes('no valid shard index')))
})

test('mergeShardLedgers summarizes missing mutants by file and bounds detail while still failing', () => {
  const many = shards.assignOrdinals(Array.from({ length: 60 }, (_, index) => ({
    file: 'src/a.ts',
    operator: 'logical',
    fingerprint: `f${String(index)}`,
    line: index + 1,
    column: 1,
  })))
  const planMany = shards.buildShardPlan({ mutants: many, shards: 6, scope: { files: ['src/**'] }, sha: 'sha', previousLedger: null, now: new Date(0) })
  const rowsMany = many.map((mutant) => ({ ...mutant, status: 'killed', durationMs: 1, tests: [] }))
  const ledgersMany = planMany.shards.map((shard) => ({
    runId: `run-${String(shard.index)}`,
    complete: true,
    durationMs: 1,
    shard: { index: shard.index, total: 6 },
    mutants: rowsMany.filter((row) => shard.mutants.some((entry) => shards.identityKey(entry) === shards.identityKey(row))),
  }))
  const missingShards = shards.mergeShardLedgers({ plan: planMany, ledgers: [ledgersMany[0]] })
  assert.ok(missingShards.problems.length > 0)
  assert.ok(missingShards.problems.length <= 20, `problem lines must stay bounded: ${String(missingShards.problems.length)}`)
  assert.ok(missingShards.problems.some((problem) => problem.includes('50 planned mutant(s) are missing from the merged shards (src/a.ts: 50)')))
  assert.equal(missingShards.problems.filter((problem) => problem.includes('are missing from the merged shards (')).length, 1)
  assert.equal(missingShards.problems.filter((problem) => /: planned mutant .* is missing from the merged shards$/u.test(problem)).length, 5)
  assert.ok(missingShards.problems.some((problem) => problem.includes('45 more missing planned mutant(s) omitted')))

  const four = shards.assignOrdinals(Array.from({ length: 4 }, (_, index) => ({
    file: 'src/a.ts',
    operator: 'logical',
    fingerprint: `f${String(index)}`,
    line: index + 1,
    column: 1,
  })))
  const planFour = shards.buildShardPlan({ mutants: four, shards: 2, scope: { files: ['src/**'] }, sha: 'sha', previousLedger: null, now: new Date(0) })
  const rowsFour = four.map((mutant) => ({ ...mutant, status: 'killed', durationMs: 1, tests: [] }))
  const ledgersFour = planFour.shards.map((shard) => ({
    runId: `run-${String(shard.index)}`,
    complete: true,
    durationMs: 1,
    shard: { index: shard.index, total: 2 },
    mutants: rowsFour.filter((row) => shard.mutants.some((entry) => shards.identityKey(entry) === shards.identityKey(row))),
  }))
  const dropped = ledgersFour[0].mutants[0]
  const oneMissing = shards.mergeShardLedgers({
    plan: planFour,
    ledgers: [{ ...ledgersFour[0], mutants: ledgersFour[0].mutants.slice(1) }, ledgersFour[1]],
  })
  assert.ok(oneMissing.problems.some((problem) => problem.includes('1 planned mutant(s) are missing from the merged shards (src/a.ts: 1)')))
  assert.ok(oneMissing.problems.some((problem) => problem.includes(dropped.file) && problem.includes('is missing from the merged shards')))
  assert.ok(!oneMissing.problems.some((problem) => problem.includes('omitted')))
})

test('the timeout scaler follows recent non-timeout samples with a bounded factor', () => {
  const scaler = engine.createTimeoutScaler({ window: 4, minSamples: 2, maxFactor: 3 })
  assert.equal(scaler.factor(), 1)
  scaler.record({ baselineMs: 0, durationMs: 10, status: 'killed' })
  scaler.record({ baselineMs: 10, durationMs: 0, status: 'killed' })
  scaler.record({ baselineMs: 10, durationMs: 999, status: 'timeout' })
  assert.equal(scaler.samples().length, 0)
  scaler.record({ baselineMs: 10, durationMs: 20, status: 'killed' })
  assert.equal(scaler.factor(), 1)
  scaler.record({ baselineMs: 10, durationMs: 60, status: 'killed' })
  assert.equal(scaler.factor(), 3)
  assert.equal(engine.median([]), 0)
  assert.equal(engine.median([3, 1, 2]), 2)
  assert.equal(engine.median([4, 1, 3, 2]), 2.5)
  assert.deepEqual(engine.testChildArgs({ testFiles: ['tests/a.test.mjs'] }), ['--test', '--test-concurrency=1', '--test-reporter=dot', 'tests/a.test.mjs'])
  assert.ok(engine.testChildArgs({ testFiles: [], isolation: 'none' }).includes('--experimental-test-isolation=none'))
})

test('a cold run fills the cache and the hot run executes nothing with the same per-key status', async () => {
  const root = oneModuleProject()
  try {
    const cold = await runEngine(root)
    assert.equal(cold.complete, true)
    assert.equal(cold.ledger.summary.executed > 0, true)
    const hot = await runEngine(root)
    assert.equal(hot.ledger.summary.executed, 0)
    assert.equal(hot.ledger.summary.cacheHits, cold.ledger.summary.executed)
    assert.deepEqual(statuses(hot.ledger), statuses(cold.ledger))
  } finally {
    removeProject(root)
  }
})

test('--no-cache-read executes again but still writes the cache', async () => {
  const root = oneModuleProject()
  try {
    const first = await runEngine(root, { noCacheRead: true })
    const second = await runEngine(root, { noCacheRead: true })
    assert.equal(second.ledger.summary.cacheHits, 0)
    assert.equal(second.ledger.summary.executed, first.ledger.summary.executed)
    const hot = await runEngine(root)
    assert.equal(hot.ledger.summary.executed, 0)
  } finally {
    removeProject(root)
  }
})

test('changing an environment file invalidates every cached mutant of the file', async () => {
  const root = oneModuleProject()
  writeFileSync(join(root, '.node-version'), '22.0.0\n')
  try {
    const cold = await runEngine(root)
    assert.equal(cold.ledger.summary.executed > 0, true)
    writeFileSync(join(root, '.node-version'), '22.1.0\n')
    const hot = await runEngine(root)
    assert.equal(hot.ledger.summary.cacheHits, 0)
    assert.equal(hot.ledger.summary.executed, cold.ledger.summary.executed)
  } finally {
    removeProject(root)
  }
})

test('--no-recheck results are neither cached nor journaled', async () => {
  const root = oneModuleProject()
  try {
    const unchecked = await runEngine(root, { recheckTimeouts: false })
    assert.equal(unchecked.ledger.summary.cacheHits, 0)
    const hot = await runEngine(root)
    assert.equal(hot.ledger.summary.cacheHits, 0)
    assert.equal(hot.ledger.summary.executed, unchecked.ledger.summary.executed)
  } finally {
    removeProject(root)
  }
})

test('changing one source file reruns only that file', async () => {
  const root = twoModuleProject()
  try {
    const cold = await runEngine(root)
    writeFileSync(join(root, 'src', 'a.ts'), `${MODULE_SOURCE}// changed\n`)
    const hot = await runEngine(root)
    const aRows = hot.ledger.mutants.filter((mutant) => mutant.file === 'src/a.ts')
    const bRows = hot.ledger.mutants.filter((mutant) => mutant.file === 'src/b.ts')
    assert.ok(aRows.every((mutant) => mutant.source === 'run'))
    assert.ok(bRows.every((mutant) => mutant.source === 'cache'))
    assert.ok(cold.ledger.mutants.length > 0)
  } finally {
    removeProject(root)
  }
})

test('a cold run resumes a matching journal entry instead of running it again', async () => {
  const root = oneModuleProject()
  try {
    const inputs = loadMutationInputs(root)
    const testFiles = ['tests/mod.test.mjs']
    const sourceFiles = ['src/mod.ts']
    const candidates = candidateTests({ root, sourceFiles, testFiles })
    const envHash = fileEnvironmentHash({ root, file: 'src/mod.ts', testFiles: candidates['src/mod.ts'], inputs })
    const mutants = shards.assignOrdinals(collectMutants({ file: 'src/mod.ts', source: MODULE_SOURCE }))
    const first = mutants[0]
    const key = cache.mutantResultKey({ envHash, operator: first.operator, fingerprint: first.fingerprint, ordinal: first.ordinal })
    const sha = 'no-git'
    const scopeKey = cache.hashParts(['src/**', 'tests/**', 'none', 'all', '1'])
    cache.appendProgress({
      cacheDir: join(root, 'cache'),
      sha,
      scopeKey,
      key,
      entry: { status: 'killed', durationMs: 1, tests: ['tests/mod.test.mjs'] },
    })
    const resumed = await runEngine(root, { noCacheRead: true })
    assert.equal(resumed.ledger.summary.resumed, 1)
    assert.equal(resumed.ledger.summary.executed, resumed.ledger.summary.mutants - resumed.ledger.summary.equivalent - 1)
    assert.equal(resumed.ledger.mutants.find((mutant) => mutant.operator === first.operator && mutant.fingerprint === first.fingerprint && mutant.ordinal === first.ordinal).status, 'killed')
  } finally {
    removeProject(root)
  }
})

test('a deadline that has passed writes a partial ledger and returns 3', async () => {
  const root = oneModuleProject()
  try {
    const result = await runEngine(root, { deadlineAt: Date.now() - 1 })
    assert.equal(result.complete, false)
    assert.equal(result.exitCode, engine.DEADLINE_EXIT_CODE)
    assert.equal(result.ledger.complete, false)
    assert.equal(result.ledger.deadline.reached, true)
    const ledgerPath = result.ledgerPath
    assert.equal(existsSync(ledgerPath), true)
    assert.equal(JSON.parse(readFileSync(ledgerPath, 'utf8')).complete, false)
    const future = await runEngine(root, { deadlineAt: Date.now() + 60_000 })
    assert.equal(future.complete, true)
  } finally {
    removeProject(root)
  }
})

test('the CLI parses cache, shard, and deadline flags and refuses conflicting ones', () => {
  const parsed = cli.parseMutationArgs(['--no-cache-read', '--deadline-minutes', '2', '--shard', '2/3', '--cache-dir', '/tmp/c', '--test-isolation', 'none', '--compile-cache', '/tmp/cc'])
  assert.equal(parsed.noCacheRead, true)
  assert.deepEqual(parsed.shard, { index: 1, total: 3 })
  assert.ok(parsed.deadlineAt > Date.now())
  assert.equal(parsed.cacheDir, '/tmp/c')
  assert.equal(parsed.testIsolation, 'none')
  assert.equal(parsed.compileCache, '/tmp/cc')
  assert.throws(() => cli.parseMutationArgs(['--deadline-minutes', '1', '--deadline-at', '2026-01-01T00:00:00Z']), /only one/u)
  assert.equal(typeof cli.parseMutationArgs(['--deadline-at', '2026-12-12T00:00:00Z']).deadlineAt, 'number')
  assert.throws(() => cli.parseMutationArgs(['--deadline-at', 'nope']), /ISO/u)
  assert.throws(() => cli.parseMutationArgs(['--shard', '3/2']), /must not exceed/u)
  assert.throws(() => cli.parseMutationArgs(['--shard', '0/2']), /<k>\/<n>/u)
  assert.throws(() => cli.parseMutationArgs(['--concurrency', '0']), /positive integer/u)
})

test('plan, shard, and merge reproduce the single-process per-key status', async () => {
  const root = oneModuleProject()
  try {
    const full = await runEngine(root)
    mkdirSync(join(root, '.dsh-cowork', 'mutation'), { recursive: true })
    writeFileSync(join(root, '.dsh-cowork', 'mutation', 'previous.json'), JSON.stringify(full.ledger))
    const planPath = join(root, 'plan.json')
    assert.equal(await cli.main(['plan', '--root', root, '--files', 'src/**', '--tests', 'tests/**', '--shards', '2', '--out', planPath], { log: () => {} }), 0)
    const shardLedgers = []
    for (const shard of ['1/2', '2/2']) {
      const lines = []
      assert.equal(await cli.main(['--root', root, '--files', 'src/**', '--tests', 'tests/**', '--shard', shard, '--plan', planPath, '--cache-dir', join(root, 'shard-cache')], { log: (line) => lines.push(line) }), 0)
      shardLedgers.push(lines.find((line) => line.startsWith('ledger: ')).slice('ledger: '.length))
    }
    const mergedPath = join(root, 'merged.json')
    assert.equal(await cli.main(['merge', '--root', root, '--plan', planPath, '--json', mergedPath, ...shardLedgers], { log: () => {} }), 0)
    const merged = JSON.parse(readFileSync(mergedPath, 'utf8'))
    assert.deepEqual(statuses(merged), statuses(full.ledger))
  } finally {
    removeProject(root)
  }
})

test('merge refuses a missing shard ledger', async () => {
  const root = oneModuleProject()
  try {
    const planPath = join(root, 'plan.json')
    assert.equal(await cli.main(['plan', '--root', root, '--files', 'src/**', '--tests', 'tests/**', '--shards', '2', '--out', planPath], { log: () => {} }), 0)
    const errors = []
    const code = await cli.main(['merge', '--root', root, '--plan', planPath], { log: () => {}, error: (line) => errors.push(line) })
    assert.equal(code, 1)
    assert.ok(errors.some((line) => line.includes('merge needs at least one shard ledger')))
  } finally {
    removeProject(root)
  }
})

test('a shard whose plan names another total is refused', async () => {
  const root = oneModuleProject()
  try {
    const planPath = join(root, 'plan.json')
    assert.equal(await cli.main(['plan', '--root', root, '--files', 'src/**', '--tests', 'tests/**', '--shards', '2', '--out', planPath], { log: () => {} }), 0)
    const errors = []
    const code = await cli.main(['--root', root, '--files', 'src/**', '--tests', 'tests/**', '--shard', '1/3', '--plan', planPath], { log: () => {}, error: (line) => errors.push(line) })
    assert.equal(code, 1)
    assert.ok(errors.some((line) => line.includes('--shard names 3')))
  } finally {
    removeProject(root)
  }
})

test('merge reports a missing shard ledger and a below-floor file', async () => {
  const root = oneModuleProject()
  try {
    const planPath = join(root, 'plan.json')
    assert.equal(await cli.main(['plan', '--root', root, '--files', 'src/**', '--tests', 'tests/**', '--shards', '2', '--out', planPath], { log: () => {} }), 0)
    const plan = JSON.parse(readFileSync(planPath, 'utf8'))
    const shardLedgers = []
    for (const shard of ['1/2', '2/2']) {
      const lines = []
      assert.equal(await cli.main(['--root', root, '--files', 'src/**', '--tests', 'tests/**', '--shard', shard, '--plan', planPath, '--cache-dir', join(root, 'shard-cache')], { log: (line) => lines.push(line) }), 0)
      shardLedgers.push(lines.find((line) => line.startsWith('ledger: ')).slice('ledger: '.length))
    }
    const errors = []
    assert.equal(await cli.main(['merge', '--root', root, '--plan', planPath, shardLedgers[0]], { log: () => {}, error: (line) => errors.push(line) }), 1)
    assert.ok(errors.some((line) => line.includes('expected 2 shard ledger(s)')))
    const survival = {
      ...JSON.parse(readFileSync(shardLedgers[0], 'utf8')),
      mutants: JSON.parse(readFileSync(shardLedgers[0], 'utf8')).mutants.map((mutant) => ({ ...mutant, status: 'survived' })),
    }
    writeFileSync(join(root, 'survival.json'), JSON.stringify(survival))
    mkdirSync(join(root, 'tools'), { recursive: true })
    writeFileSync(join(root, 'tools', 'mutation-baseline.json'), JSON.stringify({
      formatVersion: 1,
      updatedAt: '2026-01-01',
      floors: Object.fromEntries([...new Set(plan.mutants.map((mutant) => mutant.file))].map((file) => [file, { score: 100, mutants: 1, killed: 1 }])),
      equivalent: [],
      floorExceptions: [],
      invariantOwnerFiles: [],
    }))
    const mergedErrors = []
    assert.equal(await cli.main(['merge', '--root', root, '--plan', planPath, join(root, 'survival.json'), shardLedgers[1]], { log: () => {}, error: (line) => mergedErrors.push(line) }), 1)
    assert.ok(mergedErrors.some((line) => line.includes('below the floor')))
  } finally {
    removeProject(root)
  }
})

test('the CLI reports a partial deadline ledger with exit 3', async () => {
  const root = oneModuleProject()
  try {
    const lines = []
    const code = await cli.main(['--root', root, '--files', 'src/**', '--tests', 'tests/**', '--cache-dir', join(root, 'cache'), '--deadline-at', new Date(Date.now() - 1000).toISOString()], { log: (line) => lines.push(line) })
    assert.equal(code, 3)
    assert.ok(lines.some((line) => line.startsWith('PARTIAL test:mutation')))
  } finally {
    removeProject(root)
  }
})

test('--floors-from refuses a cached ledger and a partial ledger', async () => {
  const cached = {
    mode: 'files',
    complete: true,
    perFile: { 'src/a.ts': { mutants: 1, killed: 1, survived: 0, equivalent: 0, timeout: 0 } },
    mutants: [{ status: 'killed', source: 'cache' }],
  }
  const partial = { ...cached, complete: false, mutants: [{ status: 'killed', source: 'run' }] }
  const root = makeProject({
    'tools/mutation-baseline.json': JSON.stringify({ formatVersion: 1, updatedAt: '2026-01-01', floors: {}, equivalent: [], floorExceptions: [], invariantOwnerFiles: [] }),
    'cached.json': JSON.stringify(cached),
    'partial.json': JSON.stringify(partial),
  })
  try {
    for (const name of ['cached.json', 'partial.json']) {
      const errors = []
      assert.equal(await cli.main(['--root', root, '--floors-from', join(root, name)], { log: () => {}, error: (line) => errors.push(line) }), 1)
      assert.ok(errors.some((line) => line.includes('FAIL test:mutation --floors-from')))
    }
  } finally {
    removeProject(root)
  }
})

test('the cache CLI parses both commands and reports a failed child', () => {
  const parsed = cacheCli.parseCacheArgs(['sync', 'macbook', '--remote-cache', '.cache/x'])
  assert.equal(parsed.command, 'sync')
  assert.equal(parsed.host, 'macbook')
  assert.equal(parsed.remoteCache, '.cache/x')
  assert.equal(cacheCli.parseCacheArgs(['pull']).branch, 'baseline/mutation')
  assert.equal(cacheCli.parseCacheArgs([]).command, null)
  assert.throws(() => cacheCli.parseCacheArgs(['other']), /unknown command/u)
  const help = []
  cacheCli.main([], { log: (line) => help.push(line) })
  cacheCli.main(['--help'], { log: (line) => help.push(line) })
  assert.equal(help.length, 2)
  assert.throws(() => cacheCli.main(['sync'], { log: () => {} }), /sync needs a host/u)
  assert.throws(() => cacheCli.checkedRun('false', [], () => ({ status: 1, stderr: 'no' })), /false\s+failed/u)
  assert.doesNotThrow(() => cacheCli.checkedRun('true', [], () => ({ status: 0, stderr: '' })))
})

test('sync copies missing files in both directions and main prints the result', () => {
  const root = mkdtempSync(join(tmpdir(), 'mutation-cache-sync-'))
  try {
    const calls = []
    const run = (command, args) => {
      calls.push([command, ...args])
      return { status: 0, stderr: '' }
    }
    cacheCli.syncCache({ localDir: root, host: 'macbook', remoteCache: '.cache/m', run })
    const rsyncs = calls.filter(([command]) => command === 'rsync')
    assert.equal(rsyncs.length, 4)
    assert.ok(rsyncs.every((args) => args.includes('--ignore-existing')))
    const lines = []
    cacheCli.main(['sync', 'macbook', '--cache-dir', root], { log: (line) => lines.push(line), run })
    assert.ok(lines[0].startsWith('synced'))
    assert.throws(() => cacheCli.syncCache({ localDir: root, host: 'bad host; rm', remoteCache: '.cache/m', run }), /invalid host/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('pull extracts missing files from the orphan branch', () => {
  const root = mkdtempSync(join(tmpdir(), 'mutation-cache-pull-'))
  try {
    const source = join(root, 'source')
    mkdirSync(join(source, 'results'), { recursive: true })
    writeFileSync(join(source, 'results', 'a.json'), 'a')
    const run = (command, args) => {
      if (command === 'git' && args[2] === 'archive') {
        const output = args.find((arg) => arg.startsWith('--output=')).slice('--output='.length)
        spawnSync('tar', ['-cf', output, 'results'], { cwd: source })
        return { status: 0, stderr: '' }
      }
      if (command !== 'git') return spawnSync(command, args, { encoding: 'utf8' })
      return { status: 0, stderr: '' }
    }
    const copied = cacheCli.pullCache({ root, cacheDir: join(root, 'cache'), branch: 'baseline/mutation', run })
    assert.equal(copied, 1)
    assert.equal(readFileSync(join(root, 'cache', 'results', 'a.json'), 'utf8'), 'a')
    cacheCli.main(['pull', '--root', root, '--cache-dir', join(root, 'cache')], { log: () => {}, run })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/** Write one cacheable verdict and return its key. */
function writeResult(cacheDir, envHash, row) {
  const key = cache.mutantResultKey({ envHash, operator: row.operator, fingerprint: row.fingerprint, ordinal: row.ordinal })
  assert.equal(cache.writeMutantResult({ cacheDir, envHash, key, entry: row }), true)
  return key
}

/** One ledger row shaped like the engine's `ledgerMutant`. */
function ledgerRow(row) {
  return { file: row.file, line: 1, operator: row.operator, fingerprint: row.fingerprint, ordinal: row.ordinal, status: row.status, source: 'run', envHash: row.envHash }
}

test('the snapshot indexes the pre-run cache and the drift check is clean on equal verdicts', () => {
  const root = mkdtempSync(join(tmpdir(), 'mutation-cache-snapshot-'))
  try {
    const cacheDir = join(root, 'cache')
    const first = { file: 'src/a.ts', operator: 'boolean-literal', fingerprint: 'f1', ordinal: 0, status: 'killed', envHash: 'env-a' }
    const second = { file: 'src/a.ts', operator: 'boolean-literal', fingerprint: 'f2', ordinal: 0, status: 'survived', envHash: 'env-a' }
    writeResult(cacheDir, 'env-a', first)
    writeResult(cacheDir, 'env-a', second)
    // A file that is not a current-format verdict must not enter the index.
    mkdirSync(join(cacheDir, 'results', 'env-a'), { recursive: true })
    writeFileSync(join(cacheDir, 'results', 'env-a', 'broken.json'), '{"formatVersion":0}')
    const snapshot = cacheCli.buildSnapshot({ cacheDir, now: new Date('2026-12-12T10:00:00Z') })
    assert.equal(snapshot.formatVersion, cacheCli.SNAPSHOT_FORMAT)
    assert.equal(snapshot.entries.length, 2)
    assert.deepEqual(snapshot.entries.map((entry) => entry.status).sort(), ['killed', 'survived'])
    const ledger = {
      runId: 'run-1',
      mutants: [
        ledgerRow(first),
        ledgerRow(second),
        { ...ledgerRow({ ...first, status: 'equivalent', envHash: undefined }) },
      ],
    }
    const report = cacheCli.compareWithSnapshot({ ledger, snapshot })
    assert.equal(report.compared, 2)
    assert.equal(report.drift, 0)
    assert.equal(report.missing, 0)
    assert.equal(report.skipped, 1, 'an equivalent row has no cache key and is not compared')
    assert.deepEqual(report.drifts, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the drift check reports a status change and an unknown file environment', () => {
  const root = mkdtempSync(join(tmpdir(), 'mutation-cache-drift-'))
  try {
    const cacheDir = join(root, 'cache')
    const killed = { file: 'src/a.ts', operator: 'boolean-literal', fingerprint: 'f1', ordinal: 0, status: 'killed', envHash: 'env-a' }
    writeResult(cacheDir, 'env-a', killed)
    const snapshot = cacheCli.buildSnapshot({ cacheDir })
    const ledger = {
      runId: 'run-2',
      mutants: [
        ledgerRow({ ...killed, status: 'survived' }),
        ledgerRow({ ...killed, fingerprint: 'f-other', envHash: 'env-unknown' }),
      ],
    }
    const report = cacheCli.compareWithSnapshot({ ledger, snapshot })
    assert.equal(report.compared, 1)
    assert.equal(report.missing, 1)
    assert.equal(report.drift, 1)
    const [drift] = report.drifts
    assert.equal(drift.file, 'src/a.ts')
    assert.equal(drift.line, 1)
    assert.equal(drift.operator, 'boolean-literal')
    assert.equal(drift.fingerprint, 'f1')
    assert.equal(drift.ordinal, 0)
    assert.equal(drift.envHash, 'env-a')
    assert.equal(drift.cached, 'killed')
    assert.equal(drift.cold, 'survived')
    assert.equal(typeof drift.cachedAt, 'string')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the snapshot and verify commands write their reports and fail only on drift', () => {
  const root = mkdtempSync(join(tmpdir(), 'mutation-cache-verify-'))
  try {
    const cacheDir = join(root, 'cache')
    const killed = { file: 'src/b.ts', operator: 'equality', fingerprint: 'f9', ordinal: 0, status: 'killed', envHash: 'env-b' }
    writeResult(cacheDir, 'env-b', killed)
    const snapshotPath = join(root, 'snapshot.json')
    const lines = []
    assert.equal(cacheCli.main(['snapshot', '--cache-dir', cacheDir, '--out', snapshotPath], { log: (line) => lines.push(line) }), 0)
    assert.ok(lines[0].startsWith('snapshot: 1 cache entries'))
    assert.equal(JSON.parse(readFileSync(snapshotPath, 'utf8')).entries.length, 1)
    const cleanLedger = join(root, 'clean.json')
    writeFileSync(cleanLedger, JSON.stringify({ runId: 'clean', mutants: [ledgerRow(killed)] }))
    const reportPath = join(root, 'report.json')
    assert.equal(cacheCli.main(['verify', '--ledger', cleanLedger, '--snapshot', snapshotPath, '--out', reportPath], { log: () => {} }), 0)
    assert.equal(JSON.parse(readFileSync(reportPath, 'utf8')).drift, 0)
    const driftedLedger = join(root, 'drifted.json')
    writeFileSync(driftedLedger, JSON.stringify({ runId: 'drifted', mutants: [ledgerRow({ ...killed, status: 'survived' })] }))
    const driftLines = []
    assert.equal(cacheCli.main(['verify', '--ledger', driftedLedger, '--snapshot', snapshotPath], { log: (line) => driftLines.push(line) }), 1)
    assert.ok(driftLines.some((line) => line.startsWith('DRIFT src/b.ts:1 equality f9#0: cache killed, cold survived')))
    assert.ok(driftLines.some((line) => line.includes('drift 1')))
    assert.throws(() => cacheCli.main(['verify', '--snapshot', snapshotPath], { log: () => {} }), /verify needs --ledger and --snapshot/u)
    assert.throws(() => cacheCli.main(['snapshot'], { log: () => {} }), /snapshot needs --out/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a real cold run records envHash on every judged row, so the snapshot check compares it', async () => {
  const root = oneModuleProject()
  try {
    const result = await runEngine(root, { noCacheRead: true })
    const rows = result.ledger.mutants
    const equivalents = rows.filter((row) => row.status === 'equivalent')
    assert.ok(
      rows.every((row) => row.status === 'equivalent' || typeof row.envHash === 'string'),
      'every judged row carries the file-environment hash the cache key was built from',
    )
    const snapshot = cacheCli.buildSnapshot({ cacheDir: join(root, 'cache') })
    const report = cacheCli.compareWithSnapshot({ ledger: result.ledger, snapshot })
    assert.equal(report.skipped, equivalents.length)
    assert.equal(report.compared, rows.length - equivalents.length)
    assert.equal(report.missing, 0, 'the cold run persisted every judged verdict')
    assert.equal(report.drift, 0)
    // A different verdict under the same key must be reported as drift; this is
    // the failure the nightly files an issue for.
    const judged = rows.find((row) => row.status !== 'equivalent')
    assert.notEqual(judged, undefined)
    const cacheDir = join(root, 'cache')
    const key = cache.mutantResultKey({
      envHash: judged.envHash,
      operator: judged.operator,
      fingerprint: judged.fingerprint,
      ordinal: judged.ordinal,
    })
    assert.equal(cache.writeMutantResult({
      cacheDir,
      envHash: judged.envHash,
      key,
      entry: {
        file: judged.file,
        operator: judged.operator,
        fingerprint: judged.fingerprint,
        ordinal: judged.ordinal,
        status: judged.status === 'killed' ? 'survived' : 'killed',
        durationMs: 0,
        tests: [],
        killer: null,
      },
    }), true)
    const tampered = cacheCli.buildSnapshot({ cacheDir })
    const drifted = cacheCli.compareWithSnapshot({ ledger: result.ledger, snapshot: tampered })
    assert.equal(drifted.drift, 1)
    assert.equal(drifted.drifts[0].file, judged.file)
    assert.equal(drifted.drifts[0].cached, judged.status === 'killed' ? 'survived' : 'killed')
    assert.equal(drifted.drifts[0].cold, judged.status)
  } finally {
    removeProject(root)
  }
})
