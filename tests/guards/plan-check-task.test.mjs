import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  BASE_REF_ENV,
  EXIT_OK,
  EXIT_RULE,
  FIRST_SNAPSHOT_WARNING,
  HEAD_REF_ENV,
  HIGH_SENSITIVITY_PATHS,
  evaluatePlanCheck,
  isHighSensitivityPath,
  packageJsonVersionChanged,
  snapshotDifferences,
} from '../../tools/plan/check.mjs'
import {
  APPROVAL_FIELDS,
  FINISH_FIELDS,
  SNAPSHOT_FIELDS,
  SOURCE_FIELDS,
  TASK_FIELDS,
  convertScopePath,
  finishChecksum,
  snapshotChecksum,
} from '../../tools/plan/snapshot.mjs'
import { scopeEntryMatchesPath, scopeMatchesPath } from '../../tools/plan/scope.mjs'

/**
 * Task PR rules 11-16: target Task selection, base snapshot health, base/head
 * diff, first Finish, scope/outOfScope matching, and the
 * high-sensitivity approval gate, including real shallow-clone merge histories.
 */
const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
const CHECK = join(ROOT, 'tools', 'plan', 'check.mjs')
const SHA = '1'.repeat(40)

const GIT_ENV = (() => {
  const env = { ...process.env }
  for (const key of [
    'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_CONFIG_SYSTEM',
    'GITHUB_EVENT_NAME', 'PLAN_CHECK_HEAD_REF', 'PLAN_CHECK_BASE_REF',
  ]) delete env[key]
  env.GIT_CONFIG_GLOBAL = '/dev/null'
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_AUTHOR_NAME = 'Task PR Guard'
  env.GIT_AUTHOR_EMAIL = 'plan-check-task@example.invalid'
  env.GIT_COMMITTER_NAME = 'Task PR Guard'
  env.GIT_COMMITTER_EMAIL = 'plan-check-task@example.invalid'
  return env
})()

function clone(value) {
  return structuredClone(value)
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finishFor(planKey, taskKey, overrides = {}) {
  const fields = { at: '2026-12-26T10:00:00.000Z', by: 'session', headSha: SHA, ...overrides }
  return { ...fields, checksum: finishChecksum(planKey, taskKey, fields) }
}

function otherCompleted() {
  return finishFor('PT', 'PT2', { at: '2026-12-25T10:00:00.000Z', by: 'other', headSha: '3'.repeat(40) })
}

function approvalObject(overrides = {}) {
  return { decision: 'approved', by: 'user', at: '2026-12-24T09:00:00.000Z', note: 'ok', ...overrides }
}

function targetTask(overrides = {}) {
  return {
    key: 'PT1',
    title: 'Target task',
    brief: 'Target one',
    dependsOn: [],
    scope: ['tools/plan/', 'tests/fixtures/plan/'],
    outOfScope: [],
    dimension: 'structure',
    acceptance: ['done'],
    sensitivity: 'low',
    resources: [],
    approval: null,
    finish: null,
    ...overrides,
  }
}

function otherTask(overrides = {}) {
  return {
    key: 'PT2',
    title: 'Other task',
    brief: 'Other one',
    dependsOn: [],
    scope: ['tests/fixtures/plan/'],
    outOfScope: [],
    dimension: 'behavior',
    acceptance: ['done'],
    sensitivity: 'low',
    resources: [],
    approval: null,
    finish: otherCompleted(),
    ...overrides,
  }
}

function snapshotOf(tasks, overrides = {}) {
  const body = {
    schemaVersion: 1,
    key: 'PT',
    title: 'Task PR plan',
    goal: 'Verify task PR rules',
    source: {
      kind: 'itsaplan',
      project: 'dsh-cowork',
      initiativeId: 2,
      documentId: 9,
      documentVersion: 3,
      exportedAt: '2026-12-25T10:00:00.000Z',
    },
    approval: approvalObject(),
    tasks,
    ...overrides,
  }
  return { ...body, checksum: snapshotChecksum(body) }
}

function standardBase() {
  return snapshotOf([targetTask(), otherTask()])
}

function standardHead() {
  return snapshotOf([targetTask({ finish: finishFor('PT', 'PT1') }), otherTask()])
}

function recomputed(snapshot) {
  const { checksum: _checksum, ...body } = snapshot
  return { ...body, checksum: snapshotChecksum(body) }
}

function schemaPair() {
  const base = snapshotOf([
    targetTask({ approval: approvalObject() }),
    otherTask({ approval: approvalObject() }),
  ])
  const head = snapshotOf([
    targetTask({ approval: approvalObject(), finish: finishFor('PT', 'PT1') }),
    otherTask({ approval: approvalObject() }),
  ])
  return { base, head }
}

function baseInput(overrides = {}) {
  return {
    prContext: true,
    eventName: 'pull_request',
    headBranch: 'task/PT-1-x',
    baseBranch: 'plan/PT-tooling',
    changed: ['.plan/PT.lock.json'],
    baseSnapshotExists: true,
    baseSnapshot: standardBase(),
    headSnapshotExists: true,
    headSnapshot: standardHead(),
    pathExists: () => true,
    basePathExists: () => true,
    ...overrides,
  }
}

function run(overrides = {}) {
  return evaluatePlanCheck(baseInput(overrides))
}

function pairWithTask(overrides = {}, changed = ['.plan/PT.lock.json']) {
  const taskFields = { sensitivity: 'high', approval: approvalObject(), ...overrides }
  const base = snapshotOf([targetTask(taskFields), otherTask()])
  const head = snapshotOf([targetTask({ ...taskFields, finish: finishFor('PT', 'PT1') }), otherTask()])
  return run({ baseSnapshot: base, headSnapshot: head, changed })
}

function firstSnapshotInput(changed, taskOverrides = {}, extra = {}) {
  const head = snapshotOf([
    targetTask({ finish: finishFor('PT', 'PT1'), scope: [], ...taskOverrides }),
    otherTask(),
  ])
  return baseInput({
    baseSnapshotExists: false,
    baseSnapshot: undefined,
    headSnapshot: head,
    changed: ['.plan/PT.lock.json', ...changed],
    ...extra,
  })
}

function errorRules(result) {
  return result.errors.map((entry) => entry.rule)
}

function assertRuleFailure(result, rule) {
  assert.equal(result.ok, false, `rule ${String(rule)} must be red`)
  assert.equal(result.exitCode, EXIT_RULE)
  assert.deepEqual([...new Set(errorRules(result))], [rule], `only rule ${String(rule)} should fire`)
  for (const error of result.errors) {
    assert.ok(error.message.includes(`规则 ${String(rule)}`), error.message)
    assert.ok(error.message.includes('下一步'), error.message)
  }
}

// --- rule 11: target Task ---------------------------------------------------

test('rule 11: target Task is the single <KEY><n> or <KEY>-<n> match', () => {
  const pass = run()
  assert.equal(pass.ok, true)
  assert.equal(pass.exitCode, EXIT_OK)
  assert.equal(pass.taskKey, 'PT1')
  assert.ok(pass.warnings.some((entry) => entry.rule === 17 && entry.code === 'no_references'))
  assert.equal(pass.warnings.some((entry) => entry.code === 'not_implemented'), false)
  assert.equal(pass.warnings.some((entry) => entry.message.includes('其余快照规则在后续 PR 实现')), false)

  const hyphenBase = snapshotOf([targetTask({ key: 'PT-1' }), otherTask()])
  const hyphenHead = snapshotOf([targetTask({ key: 'PT-1', finish: finishFor('PT', 'PT-1') }), otherTask()])
  const hyphen = run({ baseSnapshot: hyphenBase, headSnapshot: hyphenHead })
  assert.equal(hyphen.ok, true)
  assert.equal(hyphen.taskKey, 'PT-1')

  const missing = run({ headBranch: 'task/PT-9-x' })
  assertRuleFailure(missing, 11)
  assert.equal(missing.taskKey, null)

  const bothBase = snapshotOf([targetTask(), targetTask({ key: 'PT-1' }), otherTask()])
  const bothHead = snapshotOf([targetTask({ finish: finishFor('PT', 'PT1') }), targetTask({ key: 'PT-1' }), otherTask()])
  const both = run({ baseSnapshot: bothBase, headSnapshot: bothHead })
  assertRuleFailure(both, 11)
  assert.match(both.errors[0].message, /PT1/u)
  assert.match(both.errors[0].message, /PT-1/u)
})

// --- rule 12: base snapshot health -----------------------------------------

test('rule 12: a broken base snapshot fails and says it is base, not this PR', () => {
  assert.equal(run().ok, true)
  const broken = clone(standardBase())
  broken.checksum = `sha256:${'0'.repeat(64)}`
  const result = run({ baseSnapshot: broken })
  assertRuleFailure(result, 12)
  assert.ok(result.errors.some((entry) => /base/u.test(entry.message) && entry.message.includes('不是本 PR 的问题')))

  const undecodable = run({
    baseSnapshot: undefined,
    baseDecodeIssues: [{ severity: 'error', code: 'invalid_json', path: '$', message: 'bad json' }],
  })
  assertRuleFailure(undecodable, 12)
})

// --- rule 13: base vs head snapshot ----------------------------------------

test('rule 13: only the target Task finish may differ between base and head', () => {
  const pass = run()
  assert.equal(pass.ok, true)

  const titleHead = recomputed({ ...standardHead(), title: 'Changed title' })
  const changed = run({ headSnapshot: titleHead })
  assertRuleFailure(changed, 13)
  assert.match(changed.errors[0].message, /\$\.title/u)
  assert.match(changed.errors[0].message, /\$\.checksum/u)

  const reordered = recomputed({ ...standardHead(), tasks: [...standardHead().tasks].reverse() })
  assertRuleFailure(run({ headSnapshot: reordered }), 13)

  const added = recomputed({
    ...standardHead(),
    tasks: [...standardHead().tasks, targetTask({ key: 'PT9', title: 'Extra' })],
  })
  assertRuleFailure(run({ headSnapshot: added }), 13)

  const removed = recomputed({ ...standardHead(), tasks: [standardHead().tasks[0]] })
  assertRuleFailure(run({ headSnapshot: removed }), 13)

  function reverseKeys(value) {
    if (Array.isArray(value)) return value.map(reverseKeys)
    if (!isPlainObject(value)) return value
    return Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reverseKeys(item)]))
  }
  const reorderedText = JSON.stringify(reverseKeys(standardHead()), null, 6)
  const reparsed = JSON.parse(reorderedText)
  assert.deepEqual(snapshotDifferences(standardBase(), reparsed, 'PT1'), [])
  assert.equal(run({ headSnapshot: reparsed }).ok, true)
})

const FIXED_FIELD_VALUES = new Map([
  ['schemaVersion', () => 2],
  ['kind', () => 'other'],
  ['decision', (value) => (value === 'approved' ? 'rejected' : 'approved')],
  ['at', () => '2026-12-27T10:00:00.000Z'],
  ['exportedAt', () => '2026-12-27T10:00:00.000Z'],
  ['headSha', (value) => (value === '2'.repeat(40) ? '4'.repeat(40) : '2'.repeat(40))],
  ['checksum', () => `sha256:${'9'.repeat(64)}`],
  ['sensitivity', (value) => (value === 'high' ? 'low' : 'high')],
  ['resources', (value) => (value.length === 0 ? ['heavy'] : [])],
])

function nextFieldValue(field, value) {
  const fixed = FIXED_FIELD_VALUES.get(field)
  if (fixed !== undefined) return fixed(value)
  if (Array.isArray(value)) return [...value, 'x']
  if (typeof value === 'number') return value + 1
  if (typeof value === 'string') return `${value}x`
  return value === null ? approvalObject() : 'x'
}

function fieldMutationCases() {
  const cases = [
    ['$.schemaVersion', (s) => { s.schemaVersion = 2 }],
    ['$.key', (s) => { s.key = 'PTX' }],
    ['$.title', (s) => { s.title = `${s.title} x` }],
    ['$.goal', (s) => { s.goal = `${s.goal} x` }],
    ['$.source', (s) => { s.source = { ...s.source, project: `${s.source.project}x` } }],
    ['$.approval', (s) => { s.approval = null }],
    ['$.tasks', (s) => { s.tasks = [...s.tasks, targetTask({ key: 'PT9', title: 'Extra' })] }],
    ['$.checksum', (s) => { s.checksum = `sha256:${'8'.repeat(64)}` }, false],
  ]
  for (const field of SOURCE_FIELDS) {
    cases.push([`$.source.${field}`, (s) => { s.source[field] = nextFieldValue(field, s.source[field]) }])
  }
  for (const field of APPROVAL_FIELDS) {
    cases.push([`$.approval.${field}`, (s) => { s.approval[field] = nextFieldValue(field, s.approval[field]) }])
    cases.push([`$.tasks[0].approval.${field}`, (s) => { s.tasks[0].approval[field] = nextFieldValue(field, s.tasks[0].approval[field]) }])
    cases.push([`$.tasks[1].approval.${field}`, (s) => { s.tasks[1].approval[field] = nextFieldValue(field, s.tasks[1].approval[field]) }])
  }
  for (const field of TASK_FIELDS) {
    if (field !== 'finish') {
      cases.push([`$.tasks[0].${field}`, (s) => { s.tasks[0][field] = nextFieldValue(field, s.tasks[0][field]) }])
    }
    cases.push([`$.tasks[1].${field}`, (s) => { s.tasks[1][field] = field === 'finish' ? null : nextFieldValue(field, s.tasks[1][field]) }])
  }
  for (const field of FINISH_FIELDS) {
    cases.push([`$.tasks[1].finish.${field}`, (s) => { s.tasks[1].finish[field] = nextFieldValue(field, s.tasks[1].finish[field]) }])
  }
  return cases
}

function pathCovers(prefix, path) {
  return path === prefix || path.startsWith(`${prefix}.`) || path.startsWith(`${prefix}[`)
}

function assertSchemaCasesCovered(cases) {
  for (const field of SNAPSHOT_FIELDS) {
    assert.ok(cases.some(([path]) => pathCovers(`$.${field}`, path)), `missing top field ${field}`)
  }
  for (const field of TASK_FIELDS) {
    if (field !== 'finish') {
      assert.ok(cases.some(([path]) => pathCovers(`$.tasks[0].${field}`, path)), `missing target task field ${field}`)
    }
    assert.ok(cases.some(([path]) => pathCovers(`$.tasks[1].${field}`, path)), `missing other task field ${field}`)
  }
}

function recomputeFinishChecksums(snapshot, mutationPath) {
  for (const task of snapshot.tasks) {
    if (!isPlainObject(task.finish)) continue
    if (mutationPath === '$.tasks[1].finish.checksum' && task.key === 'PT2') continue
    const { checksum: _checksum, ...fields } = task.finish
    task.finish = { ...fields, checksum: finishChecksum(snapshot.key, task.key, fields) }
  }
}

function assertFieldMutationDetected(base, head, testCase) {
  const [path, apply, recomputeChecksum = true] = testCase
  const mutated = clone(head)
  apply(mutated)
  if (recomputeChecksum) {
    recomputeFinishChecksums(mutated, path)
    mutated.checksum = recomputed(mutated).checksum
  }
  const diffs = snapshotDifferences(base, mutated, 'PT1')
  assert.ok(diffs.length > 0, `${path} must be detected`)
  assert.ok(
    diffs.some((entry) => pathCovers(path, entry.path)),
    `${path}: got ${diffs.map((entry) => entry.path).join(', ')}`,
  )
}

function assertTargetFinishIgnored(base, head) {
  for (const field of FINISH_FIELDS) {
    const mutated = clone(head)
    mutated.tasks[0].finish[field] = nextFieldValue(field, mutated.tasks[0].finish[field])
    assert.deepEqual(snapshotDifferences(base, mutated, 'PT1'), [], `target finish.${field} must be ignored`)
  }
}

test('rule 13 detects every schema field mutation and ignores only the target finish', () => {
  const { base, head } = schemaPair()
  assert.deepEqual(snapshotDifferences(base, head, 'PT1'), [])
  const cases = fieldMutationCases()
  assertSchemaCasesCovered(cases)
  for (const testCase of cases) assertFieldMutationDetected(base, head, testCase)
  assertTargetFinishIgnored(base, head)
})

// --- rule 14: Finish --------------------------------------------------------

test('rule 14: the first Finish is required', () => {
  assert.equal(run().ok, true)
  const nullHead = standardBase()
  const missing = run({ baseSnapshot: standardBase(), headSnapshot: nullHead })
  assertRuleFailure(missing, 14)
  assert.match(missing.errors[0].message, /先标 Finish/u)
})

const completed = standardHead()
for (const [field, value] of Object.entries({
  at: '2026-12-27T10:00:00.000Z',
  by: 'another-session',
  headSha: '2'.repeat(40),
})) {
  test(`rule 14: replacing finish.${field} with valid checksums fails`, () => {
    const finish = finishFor('PT', 'PT1', { [field]: value })
    const headSnapshot = snapshotOf([targetTask({ finish }), otherTask()])
    assert.notEqual(finish.checksum, completed.tasks[0].finish.checksum)
    assert.equal(headSnapshot.checksum, completed.checksum)
    const result = run({ baseSnapshot: completed, headSnapshot })
    assertRuleFailure(result, 14)
    assert.match(result.errors[0].message, /不能替换.*新建 Task/u)
  })
}

test('rule 14: keeping or clearing an existing Finish requires a new Task', () => {
  for (const headSnapshot of [completed, standardBase()]) {
    const result = run({ baseSnapshot: completed, headSnapshot })
    assertRuleFailure(result, 14)
    assert.match(result.errors[0].message, /新建 Task/u)
  }
})

// --- rule 15: scope and outOfScope -----------------------------------------

test('rule 15 scope matching is exact, directory-aware, and verbatim', () => {
  const dir = convertScopePath('tools/plan/')
  assert.equal(dir, 'tools/plan/')
  assert.equal(scopeEntryMatchesPath(dir, 'tools/plan/a.mjs'), true)
  assert.equal(scopeEntryMatchesPath(dir, 'tools/planx/a.mjs'), false)
  assert.equal(scopeEntryMatchesPath(convertScopePath('tools/plan'), 'tools/plan'), true)
  assert.equal(scopeEntryMatchesPath(convertScopePath('tools/plan'), 'tools/plan/a.mjs'), false)
  assert.equal(scopeEntryMatchesPath(convertScopePath('tools/planx/a'), 'tools/plan/a'), false)
  assert.equal(convertScopePath('tools/plan/**'), 'tools/plan/')
  assert.equal(scopeEntryMatchesPath(dir, 'Tools/plan/a.mjs'), false)
  assert.equal(scopeEntryMatchesPath(dir, 'tools/plan/a b.js'), true)
  assert.equal(scopeEntryMatchesPath(convertScopePath('tools/plan/a b.js'), 'tools/plan/a b.js'), true)
  assert.equal(scopeEntryMatchesPath(convertScopePath('tools/plan/a'), 'tools/plan/a '), false)
  assert.equal(scopeEntryMatchesPath(dir, 'tools/plan/a\\b.js'), true)
  assert.equal(scopeEntryMatchesPath(convertScopePath('tools/plan/a'), 'tools/plan/a\\b.js'), false)
  assert.equal(scopeMatchesPath([], 'tools/plan/a.mjs'), false)
})

test('rule 15: changed paths must be inside scope and outside outOfScope', () => {
  assert.ok(pairWithTask({}, ['.plan/PT.lock.json', 'tools/plan/a.mjs']).ok)
  assert.ok(pairWithTask({ scope: [] }, ['.plan/PT.lock.json']).ok)
  assertRuleFailure(pairWithTask({ scope: [] }, ['tools/plan/a.mjs']), 15)

  const renameIn = pairWithTask({}, ['src/old.ts', 'tools/plan/new.ts'])
  assertRuleFailure(renameIn, 15)
  assert.match(renameIn.errors[0].message, /src\/old\.ts/u)
  assert.match(renameIn.errors[0].message, /不在 scope/u)

  const renameOut = pairWithTask({}, ['tools/plan/old.ts', 'src/new.ts'])
  assertRuleFailure(renameOut, 15)
  assert.match(renameOut.errors[0].message, /src\/new\.ts/u)

  assert.ok(pairWithTask({ scope: ['tools/plan/old.ts'] }, ['tools/plan/old.ts']).ok)
  assertRuleFailure(pairWithTask({ scope: ['tools/plan/old.ts'] }, ['tools/plan/other.ts']), 15)

  assertRuleFailure(pairWithTask({ scope: ['tools/plan'] }, ['tools/plan/a.mjs']), 15)
  assert.ok(pairWithTask({ scope: ['tools/plan/'] }, ['tools/plan/a.mjs']).ok)
  assertRuleFailure(pairWithTask({ scope: ['tools/plan/'] }, ['tools/planx/a.mjs']), 15)
  assertRuleFailure(pairWithTask({ scope: ['Tools/plan/'] }, ['tools/plan/a.mjs']), 15)
  assert.ok(pairWithTask({ scope: ['tools/plan/'] }, ['tools/plan/a b.js']).ok)
  assertRuleFailure(pairWithTask({ scope: ['tools/plan/a'] }, ['tools/plan/a ']), 15)
  assert.ok(pairWithTask({ scope: ['tools/plan/'] }, ['tools/plan/a\\b.js']).ok)
  assertRuleFailure(pairWithTask({ scope: ['tools/plan/a'] }, ['tools/plan/a\\b.js']), 15)

  const insideOut = pairWithTask({ scope: ['tools/plan/'], outOfScope: ['tools/plan/sub/'] }, ['tools/plan/sub/x.ts'])
  assertRuleFailure(insideOut, 15)
  assert.match(insideOut.errors[0].message, /在 outOfScope/u)
  assert.ok(pairWithTask({ scope: ['tools/plan/'], outOfScope: ['tools/plan/sub/'] }, ['tools/plan/x.ts']).ok)

  const many = Array.from({ length: 12 }, (_, index) => `src/out-${String(index)}.ts`)
  const capped = pairWithTask({ scope: ['tools/plan/'] }, many)
  assertRuleFailure(capped, 15)
  assert.match(capped.errors[0].message, /另有 2 个路径未列出/u)
})

// --- rule 16: high-sensitivity paths ---------------------------------------

const EXPECTED_HIGH_SENSITIVITY_PATHS = [
  'tools/',
  'tests/guards/',
  'tests/e2e/',
  '.github/',
  '.githooks/',
  '.agents/skills/',
  'scripts/ci/',
  'scripts/evidence/',
  'scripts/review/',
  'scripts/release/',
  'src/domains/isolation/',
  'docs/plan/v0.2/design/github-flow/',
  'AGENTS.md',
  'docs/testing.md',
  'docs/github-workflow.md',
  'docs/agent-teams.md',
  'docs/heavy-run.md',
  'docs/plan/v0.3/handoff/REDESIGN_HANDOFF.md',
  'src/store/schema.ts',
  'src/store/migration.ts',
  'src/tools/isolation.ts',
  'src/panel/api.ts',
  'src/panel/inbox-api.ts',
  'src/domains/requests/authorization-decision.ts',
  'package.json',
]

test('rule 16: the high-sensitivity list matches its independent expected list exactly', () => {
  assert.deepEqual([...HIGH_SENSITIVITY_PATHS], EXPECTED_HIGH_SENSITIVITY_PATHS)
})

test('rule 16: every high-sensitivity path has a hit and an adjacent miss', () => {
  for (const entry of EXPECTED_HIGH_SENSITIVITY_PATHS) {
    assert.ok(existsSync(join(ROOT, entry)), `high-sensitivity path must exist: ${entry}`)
    let hitPath
    let missPath
    let missExtra = {}
    if (entry === 'package.json') {
      hitPath = entry
      missPath = entry
      missExtra = { packageJsonVersionChanged: false }
    } else if (entry.endsWith('/')) {
      hitPath = `${entry}hit.txt`
      missPath = `${entry.slice(0, -1)}x/miss.txt`
    } else {
      hitPath = entry
      missPath = `${entry}x`
    }
    const hit = evaluatePlanCheck(firstSnapshotInput([hitPath], { scope: [hitPath] }))
    assertRuleFailure(hit, 16)
    assert.match(hit.errors[0].message, new RegExp(entry.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'))
    const miss = evaluatePlanCheck(firstSnapshotInput([missPath], { scope: [missPath] }, missExtra))
    assert.equal(miss.ok, true, `${missPath} must not be sensitive: ${miss.errors.map((entry) => entry.message).join('; ')}`)
  }
  assert.equal(isHighSensitivityPath('tools/plan/a'), true)
  assert.equal(isHighSensitivityPath('toolsx/plan/a'), false)
  assert.equal(isHighSensitivityPath('package.json', { packageJsonChanged: false }), false)
})

test('rule 16: package.json version and scripts changes differ, and parse failure is a hit', () => {
  const base = JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'a' } })
  assert.equal(packageJsonVersionChanged(base, JSON.stringify({ name: 'fixture', version: '1.0.1', scripts: { test: 'a' } })), true)
  assert.equal(packageJsonVersionChanged(base, JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'b' } })), false)
  assert.equal(packageJsonVersionChanged(base, '{bad'), true)
  const versionHit = evaluatePlanCheck(firstSnapshotInput(['package.json'], { scope: ['package.json'] }))
  assertRuleFailure(versionHit, 16)
  const scriptsMiss = evaluatePlanCheck(firstSnapshotInput(['package.json'], { scope: ['package.json'] }, { packageJsonVersionChanged: false }))
  assert.equal(scriptsMiss.ok, true)
})

test('rule 16: base approval wins even if head changes itself to approved', () => {
  const baseTask = targetTask({ sensitivity: 'high', approval: approvalObject({ decision: 'rejected' }) })
  const headTask = targetTask({
    sensitivity: 'high',
    approval: approvalObject({ decision: 'approved' }),
    finish: finishFor('PT', 'PT1'),
  })
  const result = run({
    baseSnapshot: snapshotOf([baseTask, otherTask()]),
    headSnapshot: snapshotOf([headTask, otherTask()]),
    changed: ['.plan/PT.lock.json', 'tools/plan/a.mjs'],
  })
  assert.equal(result.ok, false)
  assert.ok(errorRules(result).includes(16))
  assert.ok(errorRules(result).includes(13))
  const rule16 = result.errors.find((entry) => entry.rule === 16)
  assert.match(rule16.message, /approval\.decision=approved/u)
  assert.match(rule16.message, /rejected/u)
  assert.doesNotMatch(rule16.message, /缺少 sensitivity=high/u)

  const isolated = pairWithTask({ sensitivity: 'low', approval: null }, ['tools/plan/a.mjs'])
  assertRuleFailure(isolated, 16)

  const approvedHead = snapshotOf([
    targetTask({ sensitivity: 'high', approval: approvalObject(), finish: finishFor('PT', 'PT1') }),
    otherTask(),
  ])
  const firstIntro = evaluatePlanCheck(baseInput({
    baseSnapshotExists: false,
    baseSnapshot: undefined,
    headSnapshot: approvedHead,
    changed: ['.plan/PT.lock.json', 'tools/plan/a.mjs'],
  }))
  assert.equal(firstIntro.ok, true)
  assert.ok(firstIntro.warnings.some((entry) => entry.message === FIRST_SNAPSHOT_WARNING))
})

// --- real git: shallow clones and merge commits -----------------------------

function git(args, cwd, options = {}) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: options.env ?? GIT_ENV })
  if (result.error !== undefined) throw result.error
  if (!options.allowFail && result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stdout}\n${result.stderr}`)
  }
  return result
}

function withTemp(run) {
  const root = mkdtempSync(join(tmpdir(), 'cowork-plan-task-'))
  try {
    return run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function writeSnapshot(repo, snapshot) {
  mkdirSync(join(repo, '.plan'), { recursive: true })
  writeFileSync(join(repo, '.plan', 'PT.lock.json'), `${JSON.stringify(snapshot, null, 2)}\n`)
}

function commitAll(repo, message) {
  git(['add', '-A'], repo)
  git(['commit', '-q', '-m', message], repo)
}

function writeFile(repo, relative, text = 'change\n') {
  mkdirSync(dirname(join(repo, relative)), { recursive: true })
  writeFileSync(join(repo, relative), text)
}

function initPlanRepo(root, { baseSnapshot = standardBase(), beforeBase } = {}) {
  const repo = join(root, 'repo')
  mkdirSync(repo, { recursive: true })
  git(['init', '-q', '-b', 'main'], repo)
  writeFileSync(join(repo, 'README.md'), '# base\n')
  if (beforeBase !== undefined) beforeBase(repo)
  if (baseSnapshot !== null) writeSnapshot(repo, baseSnapshot)
  commitAll(repo, 'base')
  git(['checkout', '-q', '-b', 'plan/PT-tooling'], repo)
  return repo
}

function mergeTask(repo, branch, message) {
  git(['checkout', '-q', 'plan/PT-tooling'], repo)
  git(['merge', '-q', '--no-ff', '-m', message, branch], repo)
}

function shallowClone(root, repo) {
  const clone = join(root, 'clone')
  const cloned = git(['clone', '-q', '--depth', '2', '--branch', 'plan/PT-tooling', pathToFileURL(repo).href, clone], root, { allowFail: true })
  assert.equal(cloned.status, 0, cloned.stderr)
  assert.equal(git(['rev-parse', '--is-shallow-repository'], clone).stdout.trim(), 'true')
  return clone
}

function runCheck(clone, headBranch, baseRef = 'HEAD^1') {
  return spawnSync(process.execPath, [CHECK, '--root', clone, '--base', baseRef, '--json'], {
    cwd: clone,
    encoding: 'utf8',
    env: { ...GIT_ENV, GITHUB_EVENT_NAME: 'pull_request', [HEAD_REF_ENV]: headBranch, [BASE_REF_ENV]: 'plan/PT-tooling' },
    timeout: 60_000,
  })
}

function scenarioResult(root, { baseSnapshot = standardBase(), beforeBase, branch, action }) {
  const repo = initPlanRepo(root, { baseSnapshot, beforeBase })
  git(['checkout', '-q', '-b', branch], repo)
  action(repo)
  commitAll(repo, 'task')
  mergeTask(repo, branch, 'merge task')
  const clone = shallowClone(root, repo)
  const result = runCheck(clone, branch)
  return { result, report: result.stdout.trim() === '' ? null : JSON.parse(result.stdout) }
}

test('real git: a shallow clone merge passes for a finished in-scope Task', () => {
  withTemp((root) => {
    const { result, report } = scenarioResult(root, {
      branch: 'task/PT-1-x',
      action: (repo) => {
        writeSnapshot(repo, standardHead())
        writeFile(repo, 'tests/fixtures/plan/ok.txt')
      },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(report.taskKey, 'PT1')
    assert.ok(report.changed.includes('tests/fixtures/plan/ok.txt'))
    assert.ok(report.warnings.some((entry) => entry.rule === 17 && entry.code === 'no_references'))
    assert.equal(report.warnings.some((entry) => entry.code === 'not_implemented'), false)
  })
})

test('real git: an out-of-scope path fails rule 15', () => {
  withTemp((root) => {
    const { result, report } = scenarioResult(root, {
      branch: 'task/PT-1-x',
      action: (repo) => {
        writeSnapshot(repo, standardHead())
        writeFile(repo, 'src/outside.ts')
      },
    })
    assert.equal(result.status, 1)
    assert.deepEqual([...new Set(report.errors.map((entry) => entry.rule))], [15])
    assert.match(report.errors[0].message, /src\/outside\.ts/u)
  })
})

test('real git: an unfinished Task fails rule 14', () => {
  withTemp((root) => {
    const { result, report } = scenarioResult(root, {
      branch: 'task/PT-1-x',
      action: (repo) => {
        writeSnapshot(repo, standardBase())
        writeFile(repo, 'tests/fixtures/plan/ok.txt')
      },
    })
    assert.equal(result.status, 1)
    assert.deepEqual([...new Set(report.errors.map((entry) => entry.rule))], [14])
    assert.match(report.errors[0].message, /先标 Finish/u)
  })
})

test('real git: tampering with another Task fails rule 13', () => {
  withTemp((root) => {
    const { result, report } = scenarioResult(root, {
      branch: 'task/PT-1-x',
      action: (repo) => {
        const head = clone(standardHead())
        head.tasks[1].title = 'Tampered other'
        writeSnapshot(repo, recomputed(head))
        writeFile(repo, 'tests/fixtures/plan/ok.txt')
      },
    })
    assert.equal(result.status, 1)
    assert.deepEqual([...new Set(report.errors.map((entry) => entry.rule))], [13])
    assert.match(report.errors[0].message, /\$\.tasks\[1\]\.title/u)
  })
})

test('real git: first snapshot introduction passes with the first-snapshot warning', () => {
  withTemp((root) => {
    const { result, report } = scenarioResult(root, {
      baseSnapshot: null,
      branch: 'task/PT-1-x',
      action: (repo) => {
        writeSnapshot(repo, standardHead())
        writeFile(repo, 'tests/fixtures/plan/ok.txt')
      },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(report.taskKey, 'PT1')
    assert.ok(report.warnings.some((entry) => entry.message === FIRST_SNAPSHOT_WARNING))
  })
})

test('real git: after two parallel Task merges the second Task still passes', () => {
  withTemp((root) => {
    const baseTasks = [
      targetTask({ key: 'PT1', scope: ['tests/fixtures/plan/t1/'] }),
      targetTask({ key: 'PT2', title: 'Task two', scope: ['tests/fixtures/plan/t2/'] }),
    ]
    const repo = initPlanRepo(root, { baseSnapshot: snapshotOf(baseTasks) })
    const taskOne = snapshotOf([
      { ...baseTasks[0], finish: finishFor('PT', 'PT1') },
      baseTasks[1],
    ])
    const taskTwo = snapshotOf([
      baseTasks[0],
      { ...baseTasks[1], finish: finishFor('PT', 'PT2', { at: '2026-12-26T11:00:00.000Z' }) },
    ])
    git(['checkout', '-q', '-b', 'task/PT-1-a'], repo)
    writeSnapshot(repo, taskOne)
    writeFile(repo, 'tests/fixtures/plan/t1/a.txt')
    commitAll(repo, 'task one')
    git(['checkout', '-q', 'plan/PT-tooling'], repo)
    git(['checkout', '-q', '-b', 'task/PT-2-b'], repo)
    writeSnapshot(repo, taskTwo)
    writeFile(repo, 'tests/fixtures/plan/t2/b.txt')
    commitAll(repo, 'task two')
    mergeTask(repo, 'task/PT-1-a', 'merge task one')
    mergeTask(repo, 'task/PT-2-b', 'merge task two')
    const clone = shallowClone(root, repo)
    const result = runCheck(clone, 'task/PT-2-b')
    assert.equal(result.status, 0, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.taskKey, 'PT2')
    assert.ok(report.changed.includes('tests/fixtures/plan/t2/b.txt'))
  })
})

test('real git: package.json version fails rule 16 while scripts change passes', () => {
  const baseSnapshot = snapshotOf([
    targetTask({ scope: ['package.json'], sensitivity: 'low', approval: null }),
    otherTask(),
  ])
  const headSnapshot = snapshotOf([
    targetTask({ scope: ['package.json'], sensitivity: 'low', approval: null, finish: finishFor('PT', 'PT1') }),
    otherTask(),
  ])
  for (const [label, packageJson, expectedStatus] of [
    ['version', { name: 'fixture', version: '1.0.1', scripts: { test: 'a' } }, 1],
    ['scripts', { name: 'fixture', version: '1.0.0', scripts: { test: 'b' } }, 0],
  ]) {
    withTemp((root) => {
      const basePackage = { name: 'fixture', version: '1.0.0', scripts: { test: 'a' } }
      const { result, report } = scenarioResult(root, {
        baseSnapshot,
        beforeBase: (repo) => writeFileSync(join(repo, 'package.json'), `${JSON.stringify(basePackage, null, 2)}\n`),
        branch: 'task/PT-1-x',
        action: (repo) => {
          writeSnapshot(repo, headSnapshot)
          writeFileSync(join(repo, 'package.json'), `${JSON.stringify(packageJson, null, 2)}\n`)
        },
      })
      assert.equal(result.status, expectedStatus, `${label}: ${result.stderr}`)
      if (expectedStatus === 1) {
        assert.deepEqual([...new Set(report.errors.map((entry) => entry.rule))], [16])
        assert.match(report.errors[0].message, /package\.json/u)
      }
    })
  }
})
