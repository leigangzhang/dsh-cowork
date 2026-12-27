import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as baseline from '../../scripts/lanes/mutation/baseline.mjs'
import * as engine from '../../scripts/lanes/mutation/engine.mjs'
import {
  MUTATION_OPERATORS,
  applyMutation,
  collectMutants,
  hasParseErrors,
  inChangedLines,
  mutantFingerprint,
  normalizeFragment,
  parseDiffLineRanges,
  parseSource,
} from '../../scripts/lanes/mutation/operators.mjs'
import * as project from '../../scripts/lanes/mutation/project.mjs'
import * as cli from '../../scripts/lanes/mutation.mjs'
import * as selfTest from '../../scripts/lanes/mutation/self-test.mjs'

/**
 * Guards for the mutation runner.
 *
 * The runner is a gate owner, so the same rule as every other channel applies:
 * an operator, a selection rule, a baseline verdict, and a CLI exit path are
 * only real when a test makes them fail. The end-to-end cases run the engine on
 * a temporary project, because the thing that must be proven is that a test
 * which executes a line without asserting leaves the mutant alive.
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const TYPESCRIPT_HOOK = join(REPO_ROOT, 'tests', 'support', 'ts-hook.mjs')

/** One temporary project root with the repository's TS loader installed. */
function makeProject(files) {
  const root = mkdtempSync(join(tmpdir(), 'mutation-guard-'))
  writeFileSync(join(root, 'package.json'), '{"name":"mutation-guard","type":"module"}\n')
  mkdirSync(join(root, 'tests', 'support'), { recursive: true })
  mkdirSync(join(root, 'tools'), { recursive: true })
  copyFileSync(TYPESCRIPT_HOOK, join(root, 'tests', 'support', 'ts-hook.mjs'))
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), content)
  }
  return root
}

/** A test file that imports the synthetic module through the TS loader. */
function testFile(body) {
  return `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport './support/ts-hook.mjs'\n${body}\n`
}

/** Remove one temporary project. */
function removeProject(root) {
  rmSync(root, { recursive: true, force: true })
}

/** Run one git command in a project root. */
function git(root, ...args) {
  return spawnSync('git', args, { cwd: root, encoding: 'utf8' })
}

/** A source that every operator can mutate, used by the operator tests. */
const OPERATOR_FIXTURE = [
  'export function sample(value: number, flag: boolean): boolean {',
  '  const count = 1 + 2 - 3',
  '  const fallback = value ?? count',
  '  if (value < 0) return true',
  '  if (value <= 0) return false',
  '  if (value > 1 && flag) value = count',
  '  if (value >= 2 || !flag) value = count',
  '  while (flag) { value = count }',
  '  do { value = count } while (value > 0)',
  '  for (; value < 3;) { value = count }',
  '  const ternary = flag ? value : count',
  '  if (value === 1) return true',
  '  if (value !== 2) return false',
  '  return ternary > 0',
  '}',
  '',
].join('\n')

test('collectMutants emits every operator the decision record names', () => {
  const mutants = collectMutants({ file: 'sample.ts', source: OPERATOR_FIXTURE })
  const operators = new Set(mutants.map((mutant) => mutant.operator))
  for (const operator of MUTATION_OPERATORS) {
    if (operator === 'delete-call' || operator === 'delete-guard') continue
    assert.ok(operators.has(operator), `missing operator ${operator}`)
  }
  assert.ok(mutants.every((mutant) => mutant.start < mutant.end || mutant.replacement === ''))
  const fingerprints = mutants.map((mutant) => mutant.fingerprint)
  assert.deepEqual(fingerprints, mutants.map((mutant) => mutant.fingerprint))
  assert.ok(fingerprints.every((value) => /^[0-9a-f]{16}$/u.test(value)))
})

test('delete-guard deletes a jump body and a single-statement block, but not an else or a longer block', () => {
  const source = [
    'export function guards(value: number): number {',
    '  if (value < 0) return 0',
    '  if (value === 0) { return 1 }',
    '  if (value > 1) { value = 2; return value }',
    '  if (value > 2) return 3',
    '  else return 4',
    '  if (value > 3) throw new Error("no")',
    '  return value',
    '}',
    '',
  ].join('\n')
  const guards = collectMutants({ file: 'guards.ts', source }).filter((mutant) => mutant.operator === 'delete-guard')
  assert.equal(guards.length, 3)
  assert.deepEqual(guards.map((mutant) => mutant.line).sort(), [2, 3, 7])
})

test('delete-call only deletes a call owned by a block or the source file', () => {
  const source = [
    'export function calls(value: number): number {',
    '  known.add(value)',
    '  await persist(value)',
    '  if (value > 0) known.add(value)',
    '  for (const item of list) known.add(item)',
    '  return value',
    '}',
    '',
  ].join('\n')
  const calls = collectMutants({ file: 'calls.ts', source }).filter((mutant) => mutant.operator === 'delete-call')
  assert.deepEqual(calls.map((mutant) => mutant.line), [2, 3])
})

test('a condition already written as a literal only yields the other mutation', () => {
  const source = 'while (true) { break }\nif (false) { work() }\nfor (;;) { break }\n'
  const mutants = collectMutants({ file: 'literals.ts', source })
  const trues = mutants.filter((mutant) => mutant.operator === 'condition-true')
  const falses = mutants.filter((mutant) => mutant.operator === 'condition-false')
  assert.deepEqual(trues.map((mutant) => mutant.line), [2])
  assert.deepEqual(falses.map((mutant) => mutant.line), [1])
})

test('an unparseable source is refused instead of producing mutants', () => {
  assert.throws(() => collectMutants({ file: 'broken.ts', source: 'export function broken( {\n' }), /cannot parse the source/u)
  assert.equal(hasParseErrors(parseSource('ok.ts', 'export const ok = 1\n')), false)
})

test('a fingerprint ignores line moves and formatting, and changes with the operator', () => {
  const site = { operator: 'logical', fragment: 'a && b', statement: 'if (a && b) return' }
  const moved = { operator: 'logical', fragment: 'a  &&\n b', statement: 'if (a  &&\n b) return' }
  assert.equal(mutantFingerprint(site), mutantFingerprint(moved))
  assert.notEqual(mutantFingerprint(site), mutantFingerprint({ ...site, operator: 'logical-not' }))
  assert.equal(normalizeFragment(' a \n b '), 'a b')
})

test('applyMutation rewrites exactly the recorded range', () => {
  const mutant = { start: 4, end: 9, replacement: 'there' }
  assert.equal(applyMutation('hey hello world', mutant), 'hey there world')
})

test('inChangedLines and parseDiffLineRanges cover replacement, deletion, and missing counts', () => {
  const ranges = parseDiffLineRanges([
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -3,2 +3,4 @@',
    '+added',
    '@@ -20,0 +21,0 @@',
    '@@ -30 +31 @@',
  ].join('\n'))
  assert.deepEqual(ranges, [{ start: 3, end: 6 }, { start: 31, end: 31 }])
  assert.equal(inChangedLines({ line: 3 }, ranges), true)
  assert.equal(inChangedLines({ line: 7 }, ranges), false)
  assert.deepEqual(parseDiffLineRanges('no hunk here'), [])
})

test('filesMatching walks patterns, skips known directories and symlinks, and keeps .d.ts out of scope', () => {
  const root = makeProject({
    'src/a.ts': 'export const a = 1\n',
    'src/nested/b.ts': 'export const b = 1\n',
    'src/types.d.ts': 'export type T = 1\n',
    'node_modules/pkg/c.ts': 'export const c = 1\n',
  })
  symlinkSync(join(root, 'src'), join(root, 'linked'))
  try {
    assert.deepEqual(project.filesMatching(root, ['src/**']), ['src/a.ts', 'src/nested/b.ts', 'src/types.d.ts'])
    assert.deepEqual(engine.scopeFiles({ root, patterns: ['src/**'] }), ['src/a.ts', 'src/nested/b.ts'])
    assert.deepEqual(project.filesMatching(root, ['src/*.ts']), ['src/a.ts', 'src/nested/b.ts', 'src/types.d.ts'])
  } finally {
    removeProject(root)
  }
})

test('candidateTests follows literal, .js-to-.ts, extensionless, and index imports', () => {
  const root = makeProject({
    'src/a.ts': 'export const a = 1\n',
    'src/b.ts': 'export const b = 1\n',
    'src/index.ts': 'export const i = 1\n',
    'tests/literal.test.mjs': "import '../src/a.ts'\n",
    'tests/js-retry.test.mjs': "import '../src/a.js'\n",
    'tests/extensionless.test.mjs': "import '../src/b'\n",
    'tests/index.test.mjs': "import '../src'\n",
    'tests/missing.test.mjs': "import './nothing.mjs'\n",
  })
  try {
    const testFiles = [
      'tests/js-retry.test.mjs',
      'tests/index.test.mjs',
      'tests/literal.test.mjs',
      'tests/missing.test.mjs',
      'tests/extensionless.test.mjs',
    ]
    const candidates = project.candidateTests({ root, sourceFiles: ['src/a.ts', 'src/b.ts', 'src/index.ts'], testFiles })
    assert.deepEqual(candidates['src/a.ts'], ['tests/js-retry.test.mjs', 'tests/literal.test.mjs'])
    assert.deepEqual(candidates['src/b.ts'], ['tests/extensionless.test.mjs'])
    assert.deepEqual(candidates['src/index.ts'], ['tests/index.test.mjs'])
    // A second call exercises the parse cache and must not change the answer.
    assert.deepEqual(project.candidateTests({ root, sourceFiles: ['src/a.ts'], testFiles }), { 'src/a.ts': ['tests/js-retry.test.mjs', 'tests/literal.test.mjs'] })
    assert.deepEqual(project.toRelativePath(root, join(root, 'src', 'a.ts')), 'src/a.ts')
    assert.equal(project.toRelativePath(root, '/elsewhere/file.ts'), '/elsewhere/file.ts')
    assert.equal(project.toRelativePath(root, root), root.replaceAll('\\', '/'))
  } finally {
    removeProject(root)
  }
})

test('copyProject shares node_modules, copies the source tree, and removeProjectCopy cleans up', () => {
  const root = makeProject({ 'src/a.ts': 'export const a = 1\n', '.agents/skills/dispatcher-sessions/scripts/probe.mjs': 'export const probe = 1\n' })
  mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true })
  writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), 'export default 1\n')
  const copyRoot = project.copyProject({ root })
  try {
    assert.equal(readFileSync(join(copyRoot, 'src', 'a.ts'), 'utf8'), 'export const a = 1\n')
    assert.equal(readFileSync(join(copyRoot, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'export default 1\n')
    assert.equal(readFileSync(join(copyRoot, 'tests', 'support', 'ts-hook.mjs'), 'utf8'), readFileSync(TYPESCRIPT_HOOK, 'utf8'))
    assert.equal(readFileSync(join(copyRoot, '.agents/skills/dispatcher-sessions/scripts', 'probe.mjs'), 'utf8'), 'export const probe = 1\n')
  } finally {
    project.removeProjectCopy(copyRoot)
  }
  assert.equal(existsSync(dirname(copyRoot)), false)
  removeProject(root)
})

test('childEnvironment strips the test context and the coverage sink', () => {
  const environment = project.childEnvironment({ PATH: '/bin', NODE_TEST_CONTEXT: 'x', NODE_V8_COVERAGE: '/tmp/cov', KEEP: '1' })
  assert.deepEqual(environment, { PATH: '/bin', KEEP: '1' })
})

test('gitChangedLineRanges reads replacements, treats new files as fully changed, and rejects a bad ref', () => {
  const root = makeProject({ 'src/a.ts': 'one\ntwo\nthree\n', 'src/other.ts': 'stable\n' })
  try {
    assert.equal(git(root, 'init', '-b', 'main').status, 0)
    git(root, 'config', 'user.email', 'guard@example.test')
    git(root, 'config', 'user.name', 'guard')
    assert.equal(git(root, 'add', '.').status, 0)
    assert.equal(git(root, 'commit', '-m', 'base').status, 0)
    assert.deepEqual(project.gitChangedLineRanges({ cwd: root, base: 'HEAD', file: 'src/other.ts' }), [])
    writeFileSync(join(root, 'src', 'a.ts'), 'one\nTWO\nthree\n')
    assert.deepEqual(project.gitChangedLineRanges({ cwd: root, base: 'HEAD', file: 'src/a.ts' }), [{ start: 2, end: 2 }])
    writeFileSync(join(root, 'src', 'new.ts'), 'export const added = 1\n')
    assert.equal(project.gitChangedLineRanges({ cwd: root, base: 'HEAD', file: 'src/new.ts' }), null)
    git(root, 'add', 'src/new.ts')
    assert.equal(project.gitChangedLineRanges({ cwd: root, base: 'HEAD', file: 'src/new.ts' }), null)
    assert.throws(() => project.gitChangedLineRanges({ cwd: root, base: 'no-such-ref', file: 'src/a.ts' }), /does not resolve to a commit/u)
  } finally {
    removeProject(root)
  }
})

test('a valid empty baseline passes the static check', () => {
  const empty = { ...baseline.EMPTY_BASELINE, updatedAt: '2026-12-09' }
  assert.deepEqual(baseline.baselineProblems({ path: '/repo/tools/mutation-baseline.json', root: '/repo', baseline: empty }), [])
})

test('the static baseline check rejects every malformed field it owns', () => {
  const fileExists = () => true
  const check = (value) => baseline.baselineProblems({ path: '/repo/tools/mutation-baseline.json', root: '/repo', baseline: value, fileExists })
  const floor = { score: 90, mutants: 10, killed: 9 }
  const valid = {
    formatVersion: 1,
    updatedAt: '2026-12-09',
    floors: { 'src/a.ts': floor },
    equivalent: [{ file: 'src/a.ts', operator: 'logical', fingerprint: '0123456789abcdef', category: 'redundant-guard', reason: 'r', reviewedBy: 'x', exitWhen: 'y' }],
    floorExceptions: [{ file: 'src/a.ts', from: 95, to: 90, kind: 'test-debt', reason: 'r', reviewedBy: 'x', exitWhen: 'y' }],
    invariantOwnerFiles: ['src/a.ts'],
  }
  assert.deepEqual(check(valid), [])
  assert.deepEqual(check([]), ['tools/mutation-baseline.json: baseline must be a JSON object'])
  assert.ok(check({ ...valid, formatVersion: 2 }).some((problem) => problem.includes('formatVersion must be 1')))
  assert.ok(check({ ...valid, updatedAt: 'yesterday' }).some((problem) => problem.includes('updatedAt must be YYYY-MM-DD')))
  assert.ok(check({ ...valid, floors: [] }).some((problem) => problem.includes('floors must map')))
  assert.ok(check({ ...valid, floors: { 'src/a.ts': 3 } }).some((problem) => problem.includes('floor for src/a.ts must be an object')))
  assert.ok(check({ ...valid, floors: { 'src/a.ts': { score: 50, mutants: -1, killed: 0 } } }).some((problem) => problem.includes('non-negative integer')))
  assert.ok(check({ ...valid, floors: { 'src/a.ts': { score: 50, mutants: 1, killed: 2 } } }).some((problem) => problem.includes('killed 2 above mutants 1')))
  assert.ok(check({ ...valid, floors: { 'src/a.ts': { score: 101, mutants: 1, killed: 1 } } }).some((problem) => problem.includes('score between 0 and 100')))
  assert.ok(check({ ...valid, floors: { 'src/a.ts': { score: 50, mutants: 10, killed: 9 } } }).some((problem) => problem.includes('says 50 but killed/mutants is 90')))
  assert.ok(baseline.baselineProblems({ path: '/repo/x.json', root: '/repo', baseline: { ...valid, equivalent: [], floors: { 'src/missing.ts': floor } }, fileExists: (file) => file !== 'src/missing.ts' }).some((problem) => problem.includes('does not exist')))
  assert.ok(check({ ...valid, equivalent: {} }).some((problem) => problem.includes('equivalent must be an array')))
  assert.ok(check({ ...valid, equivalent: [3] }).some((problem) => problem.includes('every equivalent entry must be an object')))
  assert.ok(check({ ...valid, equivalent: [{ ...valid.equivalent[0], operator: 'nope' }] }).some((problem) => problem.includes('unknown operator')))
  assert.ok(check({ ...valid, equivalent: [{ ...valid.equivalent[0], fingerprint: 'xyz' }] }).some((problem) => problem.includes('hex fingerprint')))
  assert.ok(check({ ...valid, equivalent: [{ ...valid.equivalent[0], category: undefined }] }).some((problem) => problem.includes('needs category')))
  assert.ok(check({ ...valid, equivalent: [{ ...valid.equivalent[0], category: 'hard-to-test' }] }).some((problem) => problem.includes('needs category')))
  assert.deepEqual(check({ ...valid, equivalent: [{ ...valid.equivalent[0], category: 'unclassified' }] }), [])
  assert.ok(check({ ...valid, equivalent: [{ ...valid.equivalent[0], reason: ' ' }] }).some((problem) => problem.includes('non-empty reason')))
  assert.ok(check({ ...valid, equivalent: [valid.equivalent[0], { ...valid.equivalent[0] }] }).some((problem) => problem.includes('duplicate equivalent registration')))
  assert.ok(check({ ...valid, floorExceptions: {} }).some((problem) => problem.includes('floorExceptions must be an array')))
  assert.ok(check({ ...valid, floorExceptions: [4] }).some((problem) => problem.includes('every floorException must be an object')))
  assert.ok(check({ ...valid, floorExceptions: [{ ...valid.floorExceptions[0], kind: 'because' }] }).some((problem) => problem.includes('needs kind measurement-noise or test-debt')))
  assert.ok(check({ ...valid, floorExceptions: [{ ...valid.floorExceptions[0], from: 80 }] }).some((problem) => problem.includes('numeric from > to')))
  assert.ok(check({ ...valid, floorExceptions: [{ ...valid.floorExceptions[0], reviewedBy: '' }] }).some((problem) => problem.includes('non-empty reviewedBy')))
  assert.ok(check({ ...valid, floorExceptions: [{ ...valid.floorExceptions[0], file: 'src/other.ts' }] }).some((problem) => problem.includes('has no floor to explain')))
  assert.ok(check({ ...valid, floorExceptions: [{ ...valid.floorExceptions[0], to: 89 }] }).some((problem) => problem.includes('delete the stale exception')))
  assert.ok(check({ ...valid, invariantOwnerFiles: 'src/a.ts' }).some((problem) => problem.includes('invariantOwnerFiles must be an array')))
  assert.ok(check({ ...valid, invariantOwnerFiles: ['src/a.ts', 'src/a.ts'] }).some((problem) => problem.includes('duplicate invariantOwnerFiles')))
  assert.equal(baseline.scoreOf({ mutants: 0, killed: 0 }), 100)
})

test('readMutationBaseline returns the empty baseline, parses a file, and rejects invalid shapes', () => {
  const root = makeProject({})
  try {
    assert.equal(baseline.readMutationBaseline(join(root, 'missing.json')).floors && Object.keys(baseline.readMutationBaseline(join(root, 'missing.json')).floors).length, 0)
    writeFileSync(join(root, 'bad.json'), '{')
    assert.throws(() => baseline.readMutationBaseline(join(root, 'bad.json')), /invalid JSON/u)
    writeFileSync(join(root, 'array.json'), '[]')
    assert.throws(() => baseline.readMutationBaseline(join(root, 'array.json')), /must be a JSON object/u)
    const path = baseline.baselineProblems({ path: join(root, 'bad.json'), root })
    assert.ok(path[0].includes('invalid JSON'))
  } finally {
    removeProject(root)
  }
})

test('the ratchet allows raising and blocks an unexplained lowering or a removal', () => {
  const base = { floors: { 'src/a.ts': { score: 90, mutants: 10, killed: 9 } }, floorExceptions: [] }
  assert.deepEqual(baseline.ratchetProblems({ base, head: { floors: { 'src/a.ts': { score: 95, mutants: 10, killed: 9 } }, floorExceptions: [] } }), [])
  const lowered = baseline.ratchetProblems({ base, head: { floors: { 'src/a.ts': { score: 80, mutants: 10, killed: 8 } }, floorExceptions: [] } })
  assert.equal(lowered.length, 1)
  assert.ok(lowered[0].includes('lowered from 90 to 80'))
  const explained = baseline.ratchetProblems({
    base,
    head: {
      floors: { 'src/a.ts': { score: 80, mutants: 10, killed: 8 } },
      floorExceptions: [{ file: 'src/a.ts', from: 90, to: 80, kind: 'test-debt', reason: 'r', reviewedBy: 'x', exitWhen: 'y' }],
    },
  })
  assert.deepEqual(explained, [])
  assert.ok(baseline.ratchetProblems({ base, head: { floors: {}, floorExceptions: [] } })[0].includes('was removed'))
  assert.deepEqual(baseline.ratchetProblems({ base, head: { floors: {}, floorExceptions: [] }, fileExists: () => false }), [])
})

test('the ratchet lets a base registration stay unclassified but refuses a new one', () => {
  const carried = { file: 'src/a.ts', operator: 'logical', fingerprint: '0123456789abcdef', category: 'unclassified' }
  const fresh = { ...carried, fingerprint: 'fedcba9876543210' }
  const base = { floors: {}, equivalent: [carried] }
  assert.deepEqual(baseline.ratchetProblems({ base, head: { floors: {}, equivalent: [carried] } }), [])
  assert.deepEqual(baseline.ratchetProblems({ base, head: { floors: {}, equivalent: [carried, fresh] } }), [
    'src/a.ts: a new equivalent registration (logical fedcba9876543210) needs a category other than unclassified',
  ])
  assert.deepEqual(baseline.ratchetProblems({ base, head: { floors: {}, equivalent: [carried, { ...fresh, category: 'semantic-identity' }] } }), [])
  assert.deepEqual(baseline.ratchetProblems({ base: {}, head: {} }), [])
})

test('floorsFromLedger raises and adds floors, keeps a higher floor, and refuses an unusable ledger', () => {
  const ledger = {
    mode: 'files',
    perFile: {
      'src/b.ts': { mutants: 12, killed: 9, survived: 0, equivalent: 2, timeout: 1 },
      'src/a.ts': { mutants: 10, killed: 8, survived: 2, equivalent: 0, timeout: 0 },
      'src/c.ts': { mutants: 4, killed: 2, survived: 2, equivalent: 0, timeout: 0 },
    },
    mutants: [{ status: 'timeout', recheckedFrom: 'timeout' }, { status: 'killed' }],
  }
  const committed = { floors: { 'src/a.ts': { score: 70, mutants: 10, killed: 7 }, 'src/c.ts': { score: 75, mutants: 4, killed: 3 } } }
  const { floors, changes, problems } = baseline.floorsFromLedger({ baseline: committed, ledger })
  assert.deepEqual(problems, [])
  assert.deepEqual(Object.keys(floors), ['src/a.ts', 'src/b.ts', 'src/c.ts'])
  assert.deepEqual(floors['src/a.ts'], { score: 80, mutants: 10, killed: 8 })
  assert.deepEqual(floors['src/b.ts'], { score: 100, mutants: 10, killed: 10 })
  assert.deepEqual(floors['src/c.ts'], committed.floors['src/c.ts'])
  assert.deepEqual(changes, [
    { file: 'src/b.ts', from: null, to: 100, kept: false },
    { file: 'src/a.ts', from: 70, to: 80, kept: false },
    { file: 'src/c.ts', from: 75, to: 50, kept: true },
  ])
  assert.deepEqual(baseline.floorsFromLedger({ baseline: committed, ledger: { ...ledger, mode: 'base' } }).problems, [
    'a changed-line ledger scores only the changed lines; set floors from a full-scope run',
  ])
  assert.deepEqual(baseline.floorsFromLedger({ baseline: committed, ledger: { ...ledger, mutants: [{ status: 'timeout' }] } }).problems, [
    '1 timeout(s) were not rechecked; rerun without --no-recheck',
  ])
  assert.deepEqual(baseline.floorsFromLedger({ baseline: {}, ledger: null }).problems, ['the ledger needs perFile and mutants'])
  assert.deepEqual(baseline.floorsFromLedger({ baseline: {}, ledger: { mode: 'files', perFile: {}, mutants: [] } }).floors, {})
})

test('the gate verdict splits the full and changed-line aggregates', () => {
  const baselineFile = {
    floors: { 'src/a.ts': { score: 90, mutants: 10, killed: 9 } },
    invariantOwnerFiles: ['src/b.ts'],
  }
  // Full run: a floor breach is red; an owner survivor alone is not, because a
  // complete run enforces the owner's floor, not the owner rule.
  assert.deepEqual(baseline.mutationGateProblems({
    baseline: baselineFile,
    perFile: { 'src/a.ts': { score: 90, survived: 0 }, 'src/b.ts': { score: 50, survived: 1 } },
  }), [])
  assert.equal(baseline.mutationGateProblems({
    baseline: baselineFile,
    perFile: { 'src/a.ts': { score: 85, survived: 0 } },
  }).length, 1)
  // Changed-line run: the owner survivor is red; a floor breach is not,
  // because a partial score is not comparable to the whole-file floor.
  assert.deepEqual(baseline.mutationGateProblems({
    baseline: baselineFile,
    perFile: { 'src/a.ts': { score: 90, survived: 0 }, 'src/b.ts': { score: 50, survived: 1 } },
    changedOnly: true,
  }), ['src/b.ts: 1 surviving mutant(s) on an invariant-owner file'])
  assert.deepEqual(baseline.mutationGateProblems({
    baseline: baselineFile,
    perFile: { 'src/a.ts': { score: 10, survived: 0 } },
    changedOnly: true,
  }), [])
  assert.deepEqual(baseline.mutationGateProblems({ baseline: baselineFile, perFile: {} }), [])
})

test('mutationRunId, defaultConcurrency, and mutantTimeoutMs have one documented value', () => {
  assert.equal(engine.mutationRunId(new Date('2026-12-09T14:54:40.068Z')), '2026-12-09T14-54-40Z')
  assert.equal(engine.defaultConcurrency(20), 6)
  assert.equal(engine.defaultConcurrency(10), 6)
  assert.equal(engine.defaultConcurrency(2), 1)
  assert.equal(engine.mutantTimeoutMs(0), 2000)
  assert.equal(engine.mutantTimeoutMs(1000), 5000)
  assert.equal(engine.recheckTimeoutMs(0), 60_000)
  assert.equal(engine.recheckTimeoutMs(20_000), 124_000)
  assert.equal(engine.recheckTimeoutMs(20_000, 400), 800)
})

test('summarizeMutants removes equivalents from the denominator and keeps timeout and invalid separate', () => {
  const { summary, perFile } = engine.summarizeMutants([
    { file: 'src/a.ts', status: 'killed', durationMs: 3 },
    { file: 'src/a.ts', status: 'timeout', durationMs: 2, recheckedFrom: 'timeout' },
    { file: 'src/a.ts', status: 'equivalent', durationMs: 0 },
    { file: 'src/b.ts', status: 'invalid', durationMs: 0 },
  ])
  assert.deepEqual(summary, { mutants: 4, killed: 1, survived: 0, equivalent: 1, timeout: 1, invalid: 1, rechecked: 1, executed: 2, cacheHits: 0, resumed: 0, durationMs: 0, mutantDurationMs: 5, score: 66.7 })
  assert.equal(perFile['src/a.ts'].score, 100)
  assert.equal(perFile['src/b.ts'].score, 0)
  assert.deepEqual(engine.summarizeMutants([]).summary, {
    mutants: 0, killed: 0, survived: 0, equivalent: 0, timeout: 0, invalid: 0, rechecked: 0, executed: 0, cacheHits: 0, resumed: 0, durationMs: 0, mutantDurationMs: 0, score: 100,
  })
})

test('testsForMutant prefers the exact line, then the statement, then the file', () => {
  const selection = {
    lineSelection: { 'src/a.ts': { 10: ['tests/ten.test.mjs'], 11: ['tests/eleven.test.mjs'], 12: ['tests/twelve.test.mjs'] } },
    selection: { 'src/a.ts': ['tests/file.test.mjs'] },
    lineBaseline: { 'src/a.ts': { 10: 100 } },
    baselineMs: { 'src/a.ts': 400 },
  }
  assert.deepEqual(engine.testsForMutant(selection, { file: 'src/a.ts', line: 10, statementStartLine: 10, statementEndLine: 12 }), ['tests/ten.test.mjs'])
  assert.deepEqual(engine.testsForMutant(selection, { file: 'src/a.ts', line: 99, statementStartLine: 11, statementEndLine: 12 }).sort(), ['tests/eleven.test.mjs', 'tests/twelve.test.mjs'])
  assert.deepEqual(engine.testsForMutant(selection, { file: 'src/a.ts', line: 99, statementStartLine: 98, statementEndLine: 98 }), ['tests/file.test.mjs'])
  assert.deepEqual(engine.testsForMutant({}, { file: 'src/missing.ts', line: 1 }), [])
  assert.equal(engine.baselineForMutant(selection, { file: 'src/a.ts', line: 10 }), 100)
  assert.equal(engine.baselineForMutant(selection, { file: 'src/a.ts', line: 99 }), 400)
  assert.equal(engine.baselineForMutant({}, { file: 'src/a.ts', line: 1 }), 0)
})

test('the per-test selection cache rebuilds once, then hits, and ignores a malformed entry', () => {
  const root = makeProject({
    'src/a.ts': 'export const a = 1\n',
    'tests/a.test.mjs': testFile("test('a', async () => { const { a } = await import('../src/a.ts'); assert.equal(a, 1) })"),
  })
  const cacheDir = join(root, '.cache')
  try {
    const options = {
      root,
      sourceFiles: ['src/a.ts'],
      testFiles: ['tests/a.test.mjs'],
      candidates: { 'src/a.ts': ['tests/a.test.mjs'] },
      cacheDir,
    }
    const first = project.buildSelection(options)
    assert.equal(first.cacheHit, false)
    assert.deepEqual(first.selection, { 'src/a.ts': ['tests/a.test.mjs'] })
    assert.deepEqual(first.lineSelection['src/a.ts']['1'], ['tests/a.test.mjs'])
    const second = project.buildSelection(options)
    assert.equal(second.cacheHit, true)
    assert.equal(second.hits, 1)
    const key = project.selectionKey({
      nodeVersion: process.version,
      closureHash: project.testClosureHash(root, 'tests/a.test.mjs'),
      inputsHash: project.inputsDigest(root, { raw: null, files: [] }),
    })
    writeFileSync(join(cacheDir, 'selection', `${key}.json`), 'not json')
    const rebuilt = project.buildSelection(options)
    assert.equal(rebuilt.cacheHit, false)
    assert.deepEqual(rebuilt.selection, { 'src/a.ts': ['tests/a.test.mjs'] })
    const empty = project.buildSelection({ root, sourceFiles: [], testFiles: [], candidates: {}, cacheDir })
    assert.equal(empty.cacheHit, false)
    assert.deepEqual(empty.selection, {})
  } finally {
    removeProject(root)
  }
})

test('a failing or hanging baseline test fails the selection instead of guessing', () => {
  const failing = makeProject({
    'src/a.ts': 'export const a = 1\n',
    'tests/bad.test.mjs': "import test from 'node:test'\ntest('fails', () => { throw new Error('boom') })\n",
  })
  try {
    assert.throws(
      () => project.buildSelection({ root: failing, sourceFiles: ['src/a.ts'], testFiles: ['tests/bad.test.mjs'], candidates: { 'src/a.ts': ['tests/bad.test.mjs'] } }),
      (error) => {
        assert.match(error.message, /baseline test tests\/bad\.test\.mjs failed/u)
        assert.match(error.message, /stdout:\n/u, 'stdout is included when stderr is empty')
        assert.match(error.message, /Failed tests:/u, 'node --test writes failure summaries to stdout')
        assert.match(error.message, /boom/u, 'the assertion message must reach the error')
        return true
      },
    )
  } finally {
    removeProject(failing)
  }
  const hanging = makeProject({
    'src/a.ts': 'export const a = 1\n',
    'tests/hang.test.mjs': "import test from 'node:test'\ntest('hangs', async () => { await new Promise((resolve) => setTimeout(resolve, 30_000)) })\n",
  })
  try {
    assert.throws(() => project.buildSelection({
      root: hanging,
      sourceFiles: ['src/a.ts'],
      testFiles: ['tests/hang.test.mjs'],
      candidates: { 'src/a.ts': ['tests/hang.test.mjs'] },
      baselineTimeoutMs: 250,
    }), /timed out/u)
  } finally {
    removeProject(hanging)
  }
})

test('an asserting test kills every mutant of a small module', async () => {
  const root = makeProject({
    'src/classify.ts': "export function classify(value: number): string {\n  if (value > 0) return 'positive'\n  return 'other'\n}\n",
    'tests/classify.test.mjs': testFile("test('classifies', async () => { const { classify } = await import('../src/classify.ts'); assert.equal(classify(1), 'positive'); assert.equal(classify(0), 'other'); assert.equal(classify(-1), 'other') })"),
  })
  try {
    const result = await engine.runMutation({ cacheDir: join(root, '.cache'), root, filePatterns: ['src/**'], testPatterns: ['tests/**'], timeoutMs: 5000 })
    assert.equal(result.exitCode, 0)
    assert.ok(result.ledger.summary.mutants > 0)
    assert.equal(result.ledger.summary.survived, 0)
    assert.equal(result.ledger.summary.killed, result.ledger.summary.mutants)
    assert.equal(result.ledger.mode, 'files')
    assert.ok(result.ledger.mutants.every((mutant) => mutant.tests.length > 0))
    assert.ok(result.ledgerPath !== null && existsSync(result.ledgerPath))
    assert.equal(JSON.parse(readFileSync(result.ledgerPath, 'utf8')).formatVersion, 2)
  } finally {
    removeProject(root)
  }
})

test('a test that only calls the module leaves mutants alive and the floor rejects the file', async () => {
  const root = makeProject({
    'src/classify.ts': "export function classify(value: number): string {\n  if (value > 0) return 'positive'\n  return 'other'\n}\n",
    'tests/classify.test.mjs': testFile("test('calls only', async () => { const { classify } = await import('../src/classify.ts'); classify(1); classify(-1) })"),
  })
  try {
    const result = await engine.runMutation({ cacheDir: join(root, '.cache'), root, filePatterns: ['src/**'], testPatterns: ['tests/**'], timeoutMs: 5000 })
    assert.ok(result.ledger.summary.survived > 0)
    assert.equal(result.ledger.summary.killed, 0)
    const floorFile = {
      formatVersion: 1,
      updatedAt: '2026-12-09',
      floors: { 'src/classify.ts': { score: 100, mutants: result.ledger.perFile['src/classify.ts'].mutants, killed: 0 } },
      equivalent: [],
      floorExceptions: [],
      invariantOwnerFiles: [],
    }
    writeFileSync(join(root, 'tools', 'mutation-baseline.json'), JSON.stringify(floorFile))
    const gated = await engine.runMutation({ cacheDir: join(root, '.cache'), root, filePatterns: ['src/**'], testPatterns: ['tests/**'], timeoutMs: 5000 })
    assert.equal(gated.exitCode, 1)
    assert.equal(gated.problems.length, 1)
    assert.ok(gated.problems[0].includes('below the floor 100'))
  } finally {
    removeProject(root)
  }
})

test('a mutant that loops forever is reported as a timeout, not as a survivor', async () => {
  const root = makeProject({
    'src/count.ts': 'export function countDown(value: number): number {\n  while (value > 0) {\n    value -= 1\n  }\n  return value\n}\n',
    'tests/count.test.mjs': testFile("test('counts', async () => { const { countDown } = await import('../src/count.ts'); assert.equal(countDown(3), 0) })"),
  })
  try {
    const result = await engine.runMutation({ cacheDir: join(root, '.cache'), root, filePatterns: ['src/**'], testPatterns: ['tests/**'], timeoutMs: 400 })
    assert.ok(result.ledger.summary.timeout > 0)
    const timeouts = result.ledger.mutants.filter((mutant) => mutant.status === 'timeout')
    assert.ok(timeouts.length > 0)
    // A hang survives the recheck as a timeout and says it was rechecked.
    assert.ok(timeouts.every((mutant) => mutant.recheckedFrom === 'timeout'))
    assert.equal(result.ledger.summary.rechecked, result.ledger.mutants.filter((mutant) => mutant.recheckedFrom !== undefined).length)
    const unchecked = await engine.runMutation({ cacheDir: join(root, '.cache'), root, filePatterns: ['src/**'], testPatterns: ['tests/**'], timeoutMs: 400, recheckTimeouts: false })
    assert.ok(unchecked.ledger.summary.timeout > 0)
    assert.equal(unchecked.ledger.summary.rechecked, 0)
    assert.ok(unchecked.ledger.mutants.every((mutant) => mutant.recheckedFrom === undefined))
  } finally {
    removeProject(root)
  }
})

test('a timeout caused by a too-short first pass is rechecked into its real status', async () => {
  const root = makeProject({
    'src/classify.ts': "export function classify(value: number): string {\n  if (value > 0) return 'positive'\n  return 'other'\n}\n",
    'tests/classify.test.mjs': testFile("test('classifies', async () => { const { classify } = await import('../src/classify.ts'); assert.equal(classify(1), 'positive'); assert.equal(classify(0), 'other') })"),
  })
  try {
    // 1 ms cannot even start `node --test`, so the first pass times out every
    // mutant; the recheck gets a real timeout and must find the true status.
    const result = await engine.runMutation({ cacheDir: join(root, '.cache'), root, filePatterns: ['src/**'], testPatterns: ['tests/**'], timeoutMs: 1, recheckTimeoutMs: 30_000 })
    assert.ok(result.ledger.mutants.length > 0)
    assert.equal(result.ledger.summary.timeout, 0)
    assert.equal(result.ledger.summary.rechecked, result.ledger.mutants.length)
    assert.ok(result.ledger.mutants.every((mutant) => mutant.status === 'killed' && mutant.recheckedFrom === 'timeout'))
  } finally {
    removeProject(root)
  }
})

test('registered equivalents are skipped and a stale registration is reported', async () => {
  const root = makeProject({
    'src/classify.ts': "export function classify(value: number): string {\n  if (value > 0) return 'positive'\n  return 'other'\n}\n",
    'tests/classify.test.mjs': testFile("test('classifies', async () => { const { classify } = await import('../src/classify.ts'); assert.equal(classify(1), 'positive') })"),
  })
  try {
    const source = readFileSync(join(root, 'src', 'classify.ts'), 'utf8')
    const [firstMutant] = collectMutants({ file: 'src/classify.ts', source })
    writeFileSync(join(root, 'tools', 'mutation-baseline.json'), JSON.stringify({
      formatVersion: 1,
      updatedAt: '2026-12-09',
      floors: {},
      equivalent: [
        { file: 'src/classify.ts', operator: firstMutant.operator, fingerprint: firstMutant.fingerprint, reason: 'r', reviewedBy: 'x', exitWhen: 'y' },
        { file: 'src/classify.ts', operator: 'logical', fingerprint: 'aaaaaaaaaaaaaaaa', reason: 'r', reviewedBy: 'x', exitWhen: 'y' },
      ],
      floorExceptions: [],
      invariantOwnerFiles: [],
    }))
    const result = await engine.runMutation({ cacheDir: join(root, '.cache'), root, filePatterns: ['src/**'], testPatterns: ['tests/**'], timeoutMs: 5000 })
    assert.equal(result.ledger.summary.equivalent, 1)
    assert.equal(result.ledger.staleEquivalent.length, 1)
    assert.equal(result.ledger.staleEquivalent[0].fingerprint, 'aaaaaaaaaaaaaaaa')
  } finally {
    removeProject(root)
  }
})

test('an empty scope writes a zero ledger and succeeds without a copy', async () => {
  const root = makeProject({ 'src/classify.ts': 'export const a = 1\n' })
  try {
    const result = await engine.runMutation({ cacheDir: join(root, '.cache'), root, filePatterns: ['lib/**'], testPatterns: ['tests/**'] })
    assert.equal(result.exitCode, 0)
    assert.deepEqual(result.ledger.summary, {
      mutants: 0, killed: 0, survived: 0, equivalent: 0, timeout: 0, invalid: 0, rechecked: 0, executed: 0, cacheHits: 0, resumed: 0, durationMs: result.ledger.summary.durationMs, mutantDurationMs: 0, score: 100,
    })
    assert.deepEqual(result.ledger.perFile, {})
    assert.equal(result.ledger.selectionCacheHit, false)
    const noLedger = await engine.runMutation({ cacheDir: join(root, '.cache'), root, filePatterns: ['lib/**'], testPatterns: ['tests/**'], writeLedger: false })
    assert.equal(noLedger.ledgerPath, null)
  } finally {
    removeProject(root)
  }
})

test('changed-line mode mutates only the lines a base ref changed', async () => {
  const root = makeProject({
    'src/classify.ts': "export function positive(value: number): boolean {\n  return value > 0\n}\n\nexport function negative(value: number): boolean {\n  return value < 0\n}\n",
    'tests/classify.test.mjs': testFile([
      "test('signs', async () => {",
      "  const { positive, negative } = await import('../src/classify.ts')",
      '  assert.equal(positive(1), true)',
      '  assert.equal(negative(-1), true)',
      '})',
    ].join('\n')),
  })
  try {
    assert.equal(git(root, 'init', '-b', 'main').status, 0)
    git(root, 'config', 'user.email', 'guard@example.test')
    git(root, 'config', 'user.name', 'guard')
    assert.equal(git(root, 'add', '.').status, 0)
    assert.equal(git(root, 'commit', '-m', 'base').status, 0)
    writeFileSync(join(root, 'src', 'classify.ts'), "export function positive(value: number): boolean {\n  return value >= 0\n}\n\nexport function negative(value: number): boolean {\n  return value < 0\n}\n")
    const result = await engine.runMutation({ cacheDir: join(root, '.cache'), root, filePatterns: ['src/**'], testPatterns: ['tests/**'], base: 'HEAD', timeoutMs: 5000 })
    assert.equal(result.ledger.mode, 'base')
    assert.equal(result.ledger.base, 'HEAD')
    assert.ok(result.ledger.summary.mutants > 0)
    assert.ok(result.ledger.mutants.every((mutant) => mutant.line === 2))
  } finally {
    removeProject(root)
  }
})

test('a changed-line run refuses a floor lowered against the base baseline', async () => {
  const floors = (score, killed) => JSON.stringify({
    formatVersion: 1,
    updatedAt: '2026-12-10',
    floors: { 'src/classify.ts': { score, mutants: 10, killed } },
    equivalent: [],
    floorExceptions: [],
    invariantOwnerFiles: [],
  })
  const root = makeProject({
    'src/classify.ts': 'export function positive(value: number): boolean {\n  return value > 0\n}\n',
    'tests/classify.test.mjs': testFile("test('sign', async () => { const { positive } = await import('../src/classify.ts'); assert.equal(positive(1), true); assert.equal(positive(0), false) })"),
    'tools/mutation-baseline.json': floors(90, 9),
  })
  try {
    assert.equal(git(root, 'init', '-b', 'main').status, 0)
    git(root, 'config', 'user.email', 'guard@example.test')
    git(root, 'config', 'user.name', 'guard')
    assert.equal(git(root, 'add', '.').status, 0)
    assert.equal(git(root, 'commit', '-m', 'base').status, 0)
    const unchanged = await engine.runMutation({ cacheDir: join(root, '.cache'), root, filePatterns: ['src/**'], testPatterns: ['tests/**'], base: 'HEAD', timeoutMs: 5000 })
    assert.deepEqual(unchanged.problems, [])
    writeFileSync(join(root, 'tools', 'mutation-baseline.json'), floors(80, 8))
    const lowered = await engine.runMutation({ cacheDir: join(root, '.cache'), root, filePatterns: ['src/**'], testPatterns: ['tests/**'], base: 'HEAD', timeoutMs: 5000 })
    assert.deepEqual(lowered.problems, ['src/classify.ts: the floor was lowered from 90 to 80 without a structured floorException'])
    assert.equal(lowered.exitCode, 1)
    assert.equal(project.gitShowText({ cwd: root, ref: 'HEAD', path: 'tools/missing.json' }), null)
    assert.throws(() => project.gitShowText({ cwd: root, ref: 'no-such-ref', path: 'tools/mutation-baseline.json' }), /does not resolve to a commit/u)
  } finally {
    removeProject(root)
  }
})

test('the CLI help, a normal run, a floor failure, a stale registration, and an invalid baseline', async () => {
  const lines = []
  const errors = []
  const io = { log: (line) => lines.push(line), error: (line) => errors.push(line) }
  assert.equal(await cli.main(['--help'], io), 0)
  assert.ok(lines[0].startsWith('usage: node scripts/lanes/mutation.mjs'))

  const root = makeProject({
    'src/classify.ts': "export function classify(value: number): string {\n  if (value > 0) return 'positive'\n  return 'other'\n}\n",
    'tests/classify.test.mjs': testFile("test('calls only', async () => { const { classify } = await import('../src/classify.ts'); classify(1) })"),
  })
  try {
    const jsonPath = join(root, 'runs', 'mutation.json')
    lines.length = 0
    assert.equal(await cli.main(['--root', root, '--files', 'src/**', '--tests', 'tests/**', '--cache-dir', join(root, '.cache'), '--json', jsonPath], io), 0)
    assert.ok(existsSync(jsonPath))
    assert.ok(lines.some((line) => line.startsWith('PASS test:mutation:')))
    assert.ok(lines.some((line) => line.includes('src/classify.ts')))
    assert.ok(lines.some((line) => line.startsWith('ledger mirror:')))

    writeFileSync(join(root, 'tools', 'mutation-baseline.json'), JSON.stringify({
      formatVersion: 1,
      updatedAt: '2026-12-09',
      floors: { 'src/classify.ts': { score: 100, mutants: 1, killed: 1 } },
      equivalent: [],
      floorExceptions: [],
      invariantOwnerFiles: [],
    }))
    lines.length = 0
    errors.length = 0
    assert.equal(await cli.main(['--root', root, '--files', 'src/**', '--tests', 'tests/**', '--cache-dir', join(root, '.cache')], io), 1)
    assert.ok(errors.some((line) => line.includes('below the floor 100')))

    writeFileSync(join(root, 'tools', 'mutation-baseline.json'), JSON.stringify({
      formatVersion: 1,
      updatedAt: '2026-12-09',
      floors: {},
      equivalent: [{ file: 'src/classify.ts', operator: 'logical', fingerprint: 'aaaaaaaaaaaaaaaa', reason: 'r', reviewedBy: 'x', exitWhen: 'y' }],
      floorExceptions: [],
      invariantOwnerFiles: [],
    }))
    lines.length = 0
    assert.equal(await cli.main(['--root', root, '--files', 'src/**', '--tests', 'tests/**', '--cache-dir', join(root, '.cache')], io), 0)
    assert.ok(lines.some((line) => line.startsWith('NOTE 1 registered equivalent')))

    writeFileSync(join(root, 'tools', 'mutation-baseline.json'), '{')
    errors.length = 0
    assert.equal(await cli.main(['--root', root, '--files', 'src/**', '--tests', 'tests/**', '--cache-dir', join(root, '.cache')], io), 1)
    assert.ok(errors.some((line) => line.includes('FAIL test:mutation:') && line.includes('invalid JSON')))
  } finally {
    removeProject(root)
  }
})

test('the CLI omits the stale-equivalent note when the scope generated no mutants', async () => {
  const root = makeProject({ 'src/classify.ts': 'export const a = 1\n' })
  try {
    writeFileSync(join(root, 'tools', 'mutation-baseline.json'), JSON.stringify({
      formatVersion: 1,
      updatedAt: '2026-12-09',
      floors: {},
      equivalent: [{ file: 'src/classify.ts', operator: 'logical', fingerprint: 'aaaaaaaaaaaaaaaa', reason: 'r', reviewedBy: 'x', exitWhen: 'y' }],
      floorExceptions: [],
      invariantOwnerFiles: [],
    }))
    const jsonPath = join(root, 'runs', 'zero.json')
    const lines = []
    const io = { log: (line) => lines.push(line), error: () => {} }
    assert.equal(await cli.main(['--root', root, '--files', 'lib/**', '--tests', 'tests/**', '--cache-dir', join(root, '.cache'), '--json', jsonPath], io), 0)
    const ledger = JSON.parse(readFileSync(jsonPath, 'utf8'))
    assert.equal(ledger.summary.mutants, 0)
    assert.equal(ledger.staleEquivalent.length, 1)
    assert.ok(lines.some((line) => line.startsWith('PASS test:mutation:')))
    assert.ok(!lines.some((line) => line.startsWith('NOTE ')))
  } finally {
    removeProject(root)
  }
})

test('the CLI parser and report helpers expose the documented shapes', () => {
  const parsed = cli.parseMutationArgs(['--files', 'a/**', '--files', 'b/**', '--base', 'main', '--root', '/tmp/x', '--tests', 't/**', '--json', 'out.json'])
  assert.deepEqual(parsed.files, ['a/**', 'b/**'])
  assert.equal(parsed.base, 'main')
  assert.equal(parsed.root, '/tmp/x')
  assert.deepEqual(parsed.tests, ['t/**'])
  assert.equal(parsed.json, 'out.json')
  assert.equal(parsed.recheck, true)
  assert.equal(parsed.write, false)
  assert.equal(parsed.concurrency, undefined)
  const tuned = cli.parseMutationArgs(['--concurrency', '6', '--no-recheck', '--floors-from', 'ledger.json', '--write'])
  assert.equal(tuned.concurrency, 6)
  assert.equal(tuned.recheck, false)
  assert.equal(tuned.floorsFrom, 'ledger.json')
  assert.equal(tuned.write, true)
  assert.throws(() => cli.parseMutationArgs(['--concurrency', '0']), /positive integer/u)
  assert.throws(() => cli.parseMutationArgs(['--concurrency', 'six']), /positive integer/u)
  assert.deepEqual(cli.fileScoreLines({ 'src/a.ts': { score: 90, mutants: 10, killed: 9, survived: 1, equivalent: 0 } }), ['   90.0%  src/a.ts (9/10)'])
  assert.ok(cli.summaryLine({ mutants: 10, killed: 8, survived: 2, equivalent: 0, timeout: 0, invalid: 0, score: 80, durationMs: 1500 }).includes('80.0% on 10 mutants'))
  assert.ok(cli.summaryLine({ mutants: 10, killed: 8, survived: 0, equivalent: 0, timeout: 2, invalid: 0, rechecked: 3, score: 100, durationMs: 1500 }).includes('2 timeout (3 rechecked)'))
  assert.equal(cli.isMain(join(REPO_ROOT, 'scripts', 'lanes', 'mutation.mjs')), true)
  assert.equal(cli.isMain(join(REPO_ROOT, 'package.json')), false)
  assert.equal(cli.isMain(undefined), false)
})

test('the four self-test counterexamples reproduce on demand', () => {
  assert.equal(selfTest.syntheticSurvivalProbe(), true)
  assert.equal(selfTest.invariantOwnerGateProbe(), true)
  assert.equal(selfTest.floorRatchetProbe(), true)
  assert.equal(selfTest.equivalentCategoryProbe(), true)
  assert.equal(selfTest.shardPartitionProbe(), true)
  const cases = selfTest.mutationSelfTestCases()
  assert.equal(cases.length, 5)
  assert.ok(cases.every((entry) => entry.fail() === true))
})

test('a source file no test imports contributes surviving mutants with no tests', async () => {
  const root = makeProject({
    'src/lonely.ts': 'export function lonely(value: number): boolean {\n  return value > 0\n}\n',
    'src/used.ts': 'export function used(value: number): boolean {\n  return value > 0\n}\n',
    'tests/used.test.mjs': testFile("test('used', async () => { const { used } = await import('../src/used.ts'); assert.equal(used(1), true); assert.equal(used(0), false) })"),
  })
  try {
    const result = await engine.runMutation({ cacheDir: join(root, '.cache'), root, filePatterns: ['src/**'], testPatterns: ['tests/**'], timeoutMs: 5000 })
    const lonely = result.ledger.mutants.filter((mutant) => mutant.file === 'src/lonely.ts')
    assert.ok(lonely.length > 0)
    assert.ok(lonely.every((mutant) => mutant.status === 'survived' && mutant.tests.length === 0))
    assert.equal(result.ledger.summary.killed, result.ledger.mutants.filter((mutant) => mutant.file === 'src/used.ts').length)
    assert.deepEqual(result.ledger.selection['src/lonely.ts'], [])
  } finally {
    removeProject(root)
  }
})

test('killGroup ignores a vanished process group and rethrows a real failure', () => {
  assert.doesNotThrow(() => engine.killGroup(999_999_999, 'SIGKILL'))
  assert.throws(() => engine.killGroup(999_999_999, 'NOT-A-SIGNAL'), (error) => error.code === 'ERR_UNKNOWN_SIGNAL')
})

test('killGroup treats EPERM as a group it can no longer signal, and signals the group', () => {
  const sent = []
  const failWith = (code) => () => {
    throw Object.assign(new Error(code), { code })
  }
  assert.doesNotThrow(() => engine.killGroup(42, 'SIGKILL', failWith('EPERM')))
  assert.doesNotThrow(() => engine.killGroup(42, 'SIGKILL', failWith('ESRCH')))
  assert.throws(() => engine.killGroup(42, 'SIGKILL', failWith('EINVAL')), (error) => error.code === 'EINVAL')
  engine.killGroup(42, 'SIGTERM', (pid, signal) => sent.push([pid, signal]))
  assert.deepEqual(sent, [[-42, 'SIGTERM']])
})

test('the CLI proposes floors from a ledger, writes them only on --write, and refuses a changed-line ledger', async () => {
  const lines = []
  const errors = []
  const io = { log: (line) => lines.push(line), error: (line) => errors.push(line), now: new Date('2026-12-11T00:00:00Z') }
  const committed = {
    formatVersion: 1,
    updatedAt: '2026-12-10',
    floors: { 'src/a.ts': { score: 70, mutants: 10, killed: 7 }, 'src/c.ts': { score: 75, mutants: 4, killed: 3 } },
    equivalent: [],
    floorExceptions: [],
    invariantOwnerFiles: [],
  }
  const ledger = {
    mode: 'files',
    perFile: {
      'src/a.ts': { mutants: 10, killed: 9, survived: 1, equivalent: 0, timeout: 0 },
      'src/c.ts': { mutants: 4, killed: 2, survived: 2, equivalent: 0, timeout: 0 },
    },
    mutants: [],
  }
  const root = makeProject({ 'tools/mutation-baseline.json': JSON.stringify(committed), 'run.json': JSON.stringify(ledger), 'base.json': JSON.stringify({ ...ledger, mode: 'base' }) })
  try {
    assert.equal(await cli.main(['--root', root, '--floors-from', join(root, 'run.json')], io), 0)
    assert.ok(lines.includes('RAISE src/a.ts: 70 -> 90'))
    assert.ok(lines.includes('KEEP  src/c.ts: ledger 50 is below the floor 75; lowering needs a floorException'))
    assert.ok(lines.some((line) => line.startsWith('1 floor change(s); pass --write')))
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'tools', 'mutation-baseline.json'), 'utf8')), committed)

    assert.equal(await cli.main(['--root', root, '--floors-from', join(root, 'run.json'), '--write'], io), 0)
    const written = JSON.parse(readFileSync(join(root, 'tools', 'mutation-baseline.json'), 'utf8'))
    assert.equal(written.updatedAt, '2026-12-11')
    assert.deepEqual(written.floors['src/a.ts'], { score: 90, mutants: 10, killed: 9 })
    assert.deepEqual(written.floors['src/c.ts'], committed.floors['src/c.ts'])

    assert.equal(await cli.main(['--root', root, '--floors-from', join(root, 'base.json')], io), 1)
    assert.ok(errors.some((line) => line.startsWith('FAIL test:mutation --floors-from: a changed-line ledger')))
  } finally {
    removeProject(root)
  }
})
