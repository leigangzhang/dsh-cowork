import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  LANE_FORMAT_VERSION,
  laneResultProblems,
  laneResultPath,
  laneTracePath,
  laneIdentity,
  commandRecord,
  readLaneResults,
  resolveRunId,
  reusedFromProblems,
  serializableTests,
  writeLaneResult,
} from '../../scripts/lib/lane-result.mjs'
import { binaryDiffSha, e2eWorktreeDiffSha256, gitDiffSha256, gitHeadSha } from '../../scripts/lib/identity.mjs'

/**
 * The lane result contract.
 *
 * A channel result binds one gate run to the tree it measured. The tests pin
 * the run id source, the path, the identity fields, the idempotent rewrite, and
 * the refusal to record a failed command; `evidence-compose.test.mjs` pins the
 * reader side.
 */

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../..')

function git(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

/** A tiny committed repository with a build artifact and a tracked source file. */
function tempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-lane-result-'))
  git(dir, ['init', '-q', '-b', 'main'])
  git(dir, ['config', 'user.email', 'lane@example.invalid'])
  git(dir, ['config', 'user.name', 'lane'])
  writeFileSync(join(dir, '.gitignore'), '.dsh-cowork/\ncoverage/\n')
  writeFileSync(join(dir, 'package.json'), '{"name":"lane-fixture","version":"1.0.0"}\n')
  writeFileSync(join(dir, 'src.ts'), 'export const value = 1\n')
  mkdirSync(join(dir, 'lib'), { recursive: true })
  writeFileSync(join(dir, 'lib', 'index.js'), 'export const built = 1\n')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-qm', 'fixture'])
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const COMMAND = Object.freeze({
  command: 'node scripts/evidence/test-unit.mjs',
  exitCode: 0,
  startedAt: '2026-01-01T00:00:00.000Z',
  finishedAt: '2026-01-01T00:01:00.000Z',
})

test('the run id comes from DSH_GATE_RUN or a fresh safe id', () => {
  assert.equal(resolveRunId({ DSH_GATE_RUN: 'run-123' }), 'run-123')
  const generated = resolveRunId({})
  assert.match(generated, /^run-\d+-[0-9a-f]{8}$/)
  assert.notEqual(generated, resolveRunId({}))
  assert.throws(() => resolveRunId({ DSH_GATE_RUN: '../escape' }), /safe directory name/)
  assert.throws(() => resolveRunId({ DSH_GATE_RUN: 'has space' }), /safe directory name/)
})

test('a result lands under .dsh-cowork/lanes/<runId>/<gateId>.json', () => {
  const repo = tempRepo()
  try {
    const { path, result } = writeLaneResult({
      cwd: repo.dir,
      gateId: 'test-unit',
      runId: 'run-fixture',
      command: COMMAND,
      results: { totals: { lines: { total: 1, covered: 1 } } },
      inputsSha256: { 'package.json': 'a'.repeat(64) },
    })
    assert.equal(path, join(repo.dir, '.dsh-cowork', 'lanes', 'run-fixture', 'test-unit.json'))
    assert.equal(result.formatVersion, LANE_FORMAT_VERSION)
    assert.equal(result.gateId, 'test-unit')
    assert.equal(result.runId, 'run-fixture')
    assert.deepEqual(laneResultProblems(result), [])
    assert.deepEqual(laneResultProblems(result, { gateId: 'test-unit', runId: 'run-fixture' }), [])
    assert.ok(laneResultProblems(result, { gateId: 'unit' }).some((problem) => problem.includes('gateId must be unit')))
    const lanes = readLaneResults({ cwd: repo.dir, runId: 'run-fixture' })
    assert.deepEqual([...lanes.keys()], ['test-unit'])
  } finally {
    repo.cleanup()
  }
})

test('the identity binds HEAD, the binary diff, and the built artifact', () => {
  const repo = tempRepo()
  try {
    const identity = laneIdentity(repo.dir)
    assert.equal(identity.headSha, gitHeadSha(repo.dir))
    assert.equal(identity.diffSha256, gitDiffSha256(repo.dir))
    assert.match(identity.artifactSha256, /^[0-9a-f]{64}$/)
    writeFileSync(join(repo.dir, 'src.ts'), 'export const value = 2\n')
    assert.notEqual(laneIdentity(repo.dir).diffSha256, identity.diffSha256, 'a tracked edit changes the diff digest')
    writeFileSync(join(repo.dir, 'lib', 'index.js'), 'export const built = 2\n')
    assert.notEqual(laneIdentity(repo.dir).artifactSha256, identity.artifactSha256, 'a rebuilt artifact changes the digest')
    rmSync(join(repo.dir, 'lib'), { recursive: true, force: true })
    assert.equal(laneIdentity(repo.dir).artifactSha256, null, 'no build means no artifact digest')
  } finally {
    repo.cleanup()
  }
})

test('worktree and artifact diff identities ignore clone abbreviation and user diff algorithm', () => {
  // Histogram and Myers align these repeated blocks differently, so a clone
  // configured with diff.algorithm=histogram emits different bytes without the
  // fixed myers flag.
  const original = [
    'alpha', 'alpha', 'delta', 'delta', 'zeta', 'alpha', 'zeta', 'gamma',
    'delta', 'delta', 'alpha', 'alpha', 'beta', 'epsilon', 'gamma', 'epsilon',
    'zeta', 'beta', 'epsilon', 'delta', 'delta', 'zeta', 'gamma', 'beta',
    'zeta', 'alpha', 'zeta', 'alpha', 'zeta', 'alpha',
  ].join('\n') + '\n'
  const modified = [
    'alpha', 'delta', 'delta', 'zeta', 'alpha', 'zeta', 'gamma', 'delta',
    'delta', 'alpha', 'alpha', 'beta', 'epsilon', 'gamma', 'epsilon', 'zeta',
    'beta', 'epsilon', 'delta', 'delta', 'zeta', 'gamma', 'zeta', 'alpha',
    'delta', 'alpha', 'zeta', 'alpha',
  ].join('\n') + '\n'
  const repo = tempRepo()
  const abbrevClone = mkdtempSync(join(tmpdir(), 'cowork-lane-result-abbrev-'))
  const algorithmClone = mkdtempSync(join(tmpdir(), 'cowork-lane-result-algorithm-'))
  try {
    const base = git(repo.dir, ['rev-parse', 'HEAD'])
    writeFileSync(join(repo.dir, 'src.ts'), original)
    git(repo.dir, ['add', 'src.ts'])
    git(repo.dir, ['commit', '-qm', 'algorithm fixture'])
    const head = git(repo.dir, ['rev-parse', 'HEAD'])
    for (const clone of [abbrevClone, algorithmClone]) {
      execFileSync('git', ['clone', '-q', '--no-hardlinks', repo.dir, clone], { stdio: ['ignore', 'pipe', 'pipe'] })
    }
    for (const dir of [repo.dir, abbrevClone, algorithmClone]) writeFileSync(join(dir, 'src.ts'), modified)
    git(repo.dir, ['config', 'core.abbrev', '7'])
    git(abbrevClone, ['config', 'core.abbrev', '12'])
    git(algorithmClone, ['config', 'core.abbrev', '7'])
    git(algorithmClone, ['config', 'diff.algorithm', 'histogram'])
    assert.equal(gitDiffSha256(abbrevClone), gitDiffSha256(repo.dir), 'worktree diff ignores clone abbreviation')
    assert.equal(e2eWorktreeDiffSha256(abbrevClone), e2eWorktreeDiffSha256(repo.dir), 'E2E worktree diff ignores clone abbreviation')
    assert.equal(gitDiffSha256(algorithmClone), gitDiffSha256(repo.dir), 'worktree diff ignores user diff.algorithm')
    assert.equal(e2eWorktreeDiffSha256(algorithmClone), e2eWorktreeDiffSha256(repo.dir), 'E2E worktree diff ignores user diff.algorithm')
    const expected = execFileSync('git', ['-c', 'diff.algorithm=myers', 'diff', '--no-ext-diff', '--no-textconv', '--binary', '--full-index', `${base}..${head}`], {
      cwd: repo.dir,
      maxBuffer: 64 * 1024 * 1024,
    })
    const expectedSha = createHash('sha256').update(expected).digest('hex')
    assert.equal(binaryDiffSha(repo.dir, base, head), expectedSha, 'artifact diff bytes stay the fixed full-index myers diff')
    assert.equal(binaryDiffSha(abbrevClone, base, head), expectedSha, 'artifact diff ignores clone abbreviation')
    assert.equal(binaryDiffSha(algorithmClone, base, head), expectedSha, 'artifact diff ignores user diff.algorithm')
  } finally {
    rmSync(abbrevClone, { recursive: true, force: true })
    rmSync(algorithmClone, { recursive: true, force: true })
    repo.cleanup()
  }
})

test('rewriting the same result is byte-idempotent', () => {
  const repo = tempRepo()
  try {
    const input = {
      cwd: repo.dir,
      gateId: 'test-negative-controls',
      runId: 'run-idempotent',
      identity: laneIdentity(repo.dir),
      command: COMMAND,
      results: { controls: [{ id: 'a-unit', passed: true }] },
    }
    const first = writeLaneResult(input)
    const before = readFileSync(first.path, 'utf8')
    writeLaneResult(input)
    assert.equal(readFileSync(first.path, 'utf8'), before)
  } finally {
    repo.cleanup()
  }
})

test('a failed command is never written as a lane result', () => {
  const repo = tempRepo()
  try {
    assert.throws(() => writeLaneResult({
      cwd: repo.dir,
      gateId: 'test-browser',
      runId: 'run-failure',
      command: { ...COMMAND, exitCode: 1 },
      results: {},
    }), /refusing to write a lane result/)
    assert.deepEqual([...readLaneResults({ cwd: repo.dir, runId: 'run-failure' }).keys()], [])
  } finally {
    repo.cleanup()
  }
})


/** A valid provenance record for the reuse tests. */
const REUSED_FROM = Object.freeze({
  runId: 'run-2026-12-03-origin',
  headSha: 'e'.repeat(40),
  gateId: 'test-unit',
})

test('the optional reuse record keeps its provenance and shape', () => {
  const repo = tempRepo()
  try {
    assert.deepEqual(reusedFromProblems(REUSED_FROM), [])
    assert.ok(reusedFromProblems({ runId: 'run-x', gateId: 'test-unit' }).some((problem) => problem.includes('headSha')))
    assert.ok(reusedFromProblems({ runId: 'run x', headSha: 'e'.repeat(40), gateId: 'test-unit' }).some((problem) => problem.includes('runId')))
    assert.ok(reusedFromProblems({ runId: 'run-x', headSha: 'e'.repeat(40), gateId: 'Bad Id' }).some((problem) => problem.includes('gateId')))
    const validTrace = { formatVersion: 1, gateId: 'test-unit', runId: 'run-x', identity: { headSha: 'e'.repeat(40), artifactSha256: null, diffSha256: 'a'.repeat(64) }, command: COMMAND, results: {}, inputsSha256: {} }
    assert.ok(laneResultProblems({ ...validTrace, reuse: { key: 'short', files: 1 } }).some((problem) => problem.includes('reuse.key')))
    assert.ok(laneResultProblems({ ...validTrace, reuse: { key: 'a'.repeat(64), files: -1 } }).some((problem) => problem.includes('reuse.files')))
    const written = writeLaneResult({
      cwd: repo.dir,
      gateId: 'test-unit',
      runId: 'run-reused',
      identity: laneIdentity(repo.dir),
      command: COMMAND,
      results: {},
      reusedFrom: REUSED_FROM,
      reuse: { key: 'a'.repeat(64), files: 3 },
    })
    assert.deepEqual(written.result.reusedFrom, REUSED_FROM)
    assert.deepEqual(written.result.reuse, { key: 'a'.repeat(64), files: 3 })
    assert.deepEqual(laneResultProblems(written.result, { gateId: 'test-unit', runId: 'run-reused' }), [])
    assert.ok(laneResultProblems({ ...written.result, reusedFrom: { runId: 'run-x' } }).some((problem) => problem.includes('reusedFrom.headSha')))
    assert.ok(laneResultProblems({ ...written.result, reuse: { key: 'short', files: 1 } }).some((problem) => problem.includes('reuse.key')))
    const plain = writeLaneResult({
      cwd: repo.dir,
      gateId: 'test-browser',
      runId: 'run-plain',
      identity: laneIdentity(repo.dir),
      command: COMMAND,
      results: {},
    })
    assert.equal(Object.hasOwn(plain.result, 'reusedFrom'), false, 'a lane that ran carries no reuse record')
    assert.equal(Object.hasOwn(plain.result, 'reuse'), false)
  } finally {
    repo.cleanup()
  }
})

test('the shape checker rejects every malformed field', () => {
  const valid = {
    formatVersion: 1,
    gateId: 'unit',
    runId: 'run-shape',
    identity: { headSha: 'a'.repeat(40), artifactSha256: 'b'.repeat(64), diffSha256: 'c'.repeat(64) },
    command: COMMAND,
    results: {},
    inputsSha256: {},
  }
  assert.deepEqual(laneResultProblems(valid), [])
  assert.ok(laneResultProblems(null).includes('lane result must be a JSON object'))
  assert.ok(laneResultProblems({ ...valid, formatVersion: 2 }).some((problem) => problem.includes('formatVersion')))
  assert.ok(laneResultProblems({ ...valid, gateId: 'Bad Id' }).some((problem) => problem.includes('gateId')))
  assert.ok(laneResultProblems({ ...valid, identity: { ...valid.identity, headSha: 'short' } }).some((problem) => problem.includes('identity.headSha')))
  assert.ok(laneResultProblems({ ...valid, identity: { ...valid.identity, artifactSha256: 'short' } }).some((problem) => problem.includes('identity.artifactSha256')))
  assert.ok(laneResultProblems({ ...valid, command: { ...COMMAND, exitCode: 'zero' } }).some((problem) => problem.includes('exitCode')))
  assert.ok(laneResultProblems({ ...valid, command: { ...COMMAND, startedAt: 'today' } }).some((problem) => problem.includes('startedAt')))
  assert.ok(laneResultProblems({ ...valid, results: [] }).some((problem) => problem.includes('results')))
  assert.ok(laneResultProblems({ ...valid, inputsSha256: { 'package.json': 'short' } }).some((problem) => problem.includes('inputsSha256')))
})

test('readLaneResults ignores non-lane JSON names and rejects a mismatched gateId', () => {
  const repo = tempRepo()
  try {
    const written = writeLaneResult({
      cwd: repo.dir,
      gateId: 'test-unit',
      runId: 'run-reader',
      command: COMMAND,
      results: { totals: { lines: { total: 1, covered: 1 } } },
    })
    const directory = dirname(written.path)
    writeFileSync(join(directory, 'test-unit.trace.json'), `${JSON.stringify({ formatVersion: 1, gateId: 'test-unit', runId: 'run-reader', requests: [] })}\n`)
    const lanes = readLaneResults({ cwd: repo.dir, runId: 'run-reader' })
    assert.deepEqual([...lanes.keys()], ['test-unit'])
    assert.deepEqual(lanes.get('test-unit'), written.result)
    writeFileSync(join(directory, 'test-browser.json'), `${JSON.stringify({ ...written.result, gateId: 'test-unit' })}\n`)
    assert.throws(
      () => readLaneResults({ cwd: repo.dir, runId: 'run-reader' }),
      /test-browser\.json.*gateId/u,
      'a lane file name that disagrees with its inner gateId must fail closed',
    )
  } finally {
    repo.cleanup()
  }
})

test('the self command line is repo-relative and collapses temporary paths', () => {
  const record = commandRecord({
    cwd: repoRoot,
    argv: [process.execPath, join(repoRoot, 'scripts/lanes/e2e.mjs'), '--out', join(tmpdir(), 'cowork-run', 'run.json')],
    envPrefix: ['DSH_BROWSER_STRICT=1'],
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
  })
  assert.equal(record.command, 'DSH_BROWSER_STRICT=1 node scripts/lanes/e2e.mjs --out <tmp>/cowork-run/run.json')
  assert.equal(record.exitCode, 0)
})

test('test status maps serialize with repository-relative POSIX paths', () => {
  const serialized = serializableTests(new Map([[
    join(repoRoot, 'tests/app/entry.test.mjs'),
    new Map([['a works', true], ['b fails', false]]),
  ]]), repoRoot)
  assert.deepEqual(serialized, { 'tests/app/entry.test.mjs': { 'a works': true, 'b fails': false } })
  assert.equal(laneResultPath(repoRoot, 'run-x', 'unit'), join(repoRoot, '.dsh-cowork/lanes/run-x/unit.json'))
  assert.equal(laneTracePath(repoRoot, 'run-x', 'test-e2e-live'), join(repoRoot, '.dsh-cowork/lanes/run-x/traces/test-e2e-live.trace.json'))
})
