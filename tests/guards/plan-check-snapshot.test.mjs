import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BASE_REF_ENV,
  EXIT_OK,
  EXIT_RULE,
  FIRST_SNAPSHOT_WARNING,
  HEAD_REF_ENV,
  checkRepository,
  evaluatePlanCheck,
  parseBranch,
} from '../../tools/plan/check.mjs'
import { evaluateSnapshotPrRules } from '../../tools/plan/check-snapshot-pr.mjs'
import { finishChecksum, snapshotChecksum } from '../../tools/plan/snapshot.mjs'

/**
 * Snapshot PR rules 30-33: branch direction, one-file diff, immutable source
 * fields, completed Task protection, Finish prohibition, review warnings, real
 * git mode/rename/symlink scenarios, and an independent random differential.
 */
const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
const MAX_RANDOM_CASES = 2000
const APPROVAL = { decision: 'approved', by: 'approver', at: '2026-12-24T09:00:00.000Z', note: 'ok' }
const SNAPSHOT_PATH = '.plan/PT.lock.json'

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
  env.GIT_AUTHOR_NAME = 'Snapshot PR Guard'
  env.GIT_AUTHOR_EMAIL = 'snapshot-pr@example.invalid'
  env.GIT_COMMITTER_NAME = 'Snapshot PR Guard'
  env.GIT_COMMITTER_EMAIL = 'snapshot-pr@example.invalid'
  return env
})()

function finishFor(key, overrides = {}) {
  const fields = { at: '2026-12-26T10:00:00.000Z', by: 'session', headSha: 'a'.repeat(40), ...overrides }
  return { ...fields, checksum: finishChecksum('PT', key, fields) }
}

function task(key, overrides = {}) {
  return {
    key, title: `Task ${key}`, brief: `Task ${key} brief`, dependsOn: [],
    scope: ['src/'], outOfScope: [], dimension: 'behavior', acceptance: ['done'],
    sensitivity: 'low', resources: [], approval: null, finish: null, ...overrides,
  }
}

function snapshotOf(tasks, overrides = {}) {
  const body = {
    schemaVersion: 1,
    key: 'PT',
    title: 'Snapshot channel plan',
    goal: 'Update snapshots through one-file PRs',
    source: {
      kind: 'itsaplan', project: 'dsh-cowork', initiativeId: 2, documentId: 9,
      documentVersion: 3, exportedAt: '2026-12-26T10:00:00.000Z',
    },
    approval: APPROVAL,
    tasks,
    ...overrides,
  }
  return { ...body, checksum: snapshotChecksum(body) }
}

function entry(path = SNAPSHOT_PATH, overrides = {}) {
  return {
    oldMode: '100644', newMode: '100644', oldOid: '1'.repeat(40), newOid: '2'.repeat(40),
    status: 'M', oldPath: path, newPath: path, ...overrides,
  }
}

function facts(base, head, overrides = {}) {
  return {
    baseSnapshotExists: base !== null,
    baseSnapshot: base ?? undefined,
    headSnapshot: head,
    diffEntries: [entry()],
    basePathExists: () => true,
    ...overrides,
  }
}

function resultOf(base, head, overrides = {}) {
  return evaluateSnapshotPrRules(facts(base, head, overrides), 'PT')
}

function errorCodes(result) {
  return result.errors.map((item) => item.code).sort()
}

function errorRules(result) {
  return [...new Set(result.errors.map((item) => item.rule))].sort((a, b) => a - b)
}

function warningCodes(result) {
  return result.warnings.map((item) => item.code).sort()
}

function assertRule(result, rule, code) {
  assert.ok(result.errors.some((item) => item.rule === rule && (code === undefined || item.code === code)),
    `expected rule ${String(rule)}${code === undefined ? '' : `/${code}`}: ${JSON.stringify(result.errors)}`)
}

// --- branch parsing and direction ------------------------------------------

test('snapshot branches parse with optional collision suffix and reject unknown forms', () => {
  assert.deepEqual(parseBranch('snapshot/PT-20261226'), { kind: 'snapshot', key: 'PT' })
  assert.deepEqual(parseBranch('snapshot/PT-20261226-2'), { kind: 'snapshot', key: 'PT' })
  assert.deepEqual(parseBranch('snapshot/OPS_1-20261226-10'), { kind: 'snapshot', key: 'OPS_1' })
  for (const branch of [
    'snapshot/PT-20261226-1', 'snapshot/PT-20261226-0', 'snapshot/PT-20261226-02',
    'snapshot/PT-2026122', 'snapshot/PT-20261226-x', 'snapshot/PT-20261226-2-3',
  ]) assert.equal(parseBranch(branch), null, branch)
})

test('snapshot PR direction requires the same Plan branch and accepts only valid suffixes', () => {
  const head = snapshotOf([task('PT1')])
  const baseInput = {
    prContext: true,
    eventName: 'pull_request',
    headBranch: 'snapshot/PT-20261226',
    baseBranch: 'plan/PT-tooling',
    changed: [SNAPSHOT_PATH],
    headSnapshotExists: true,
    headSnapshot: head,
    baseSnapshotExists: false,
    snapshotDiffEntries: [entry(SNAPSHOT_PATH, { oldMode: '000000', status: 'A' })],
    pathExists: () => true,
  }
  const pass = evaluatePlanCheck(baseInput)
  assert.equal(pass.exitCode, EXIT_OK, pass.errors.map((item) => item.message).join('; '))
  assert.equal(pass.direction, 'snapshot-to-plan')
  assert.ok(pass.warnings.some((item) => item.message === FIRST_SNAPSHOT_WARNING))
  for (const [headBranch, baseBranch, rule] of [
    ['snapshot/PT-20261226', 'plan/OTHER-y', 6],
    ['snapshot/PT-20261226', 'main', 6],
    ['snapshot/PT-20261226-1', 'plan/PT-tooling', 6],
    ['task/PT-1-x', 'main', 6],
  ]) {
    const result = evaluatePlanCheck({ ...baseInput, headBranch, baseBranch })
    assert.equal(result.ok, false, `${headBranch} -> ${baseBranch}`)
    assert.ok(result.errors.some((item) => item.rule === rule), result.errors.map((item) => item.rule).join(','))
  }
  const suffix = evaluatePlanCheck({ ...baseInput, headBranch: 'snapshot/PT-20261226-2' })
  assert.equal(suffix.exitCode, EXIT_OK, suffix.errors.map((item) => item.message).join('; '))
})

// --- rule 30 ---------------------------------------------------------------

test('rule 30 accepts add/modify and rejects empty, extra, delete, rename, symlink and mode changes', () => {
  assert.deepEqual(errorCodes(resultOf(null, snapshotOf([task('PT1')]))), [])
  assert.deepEqual(errorCodes(resultOf(null, snapshotOf([]), {
    diffEntries: [entry(SNAPSHOT_PATH, { oldMode: '000000', status: 'A' })],
  })), [])
  const empty = resultOf(snapshotOf([task('PT1')]), snapshotOf([task('PT1')]), { diffEntries: [] })
  assertRule(empty, 30, 'empty_snapshot_pr')
  const extra = resultOf(snapshotOf([task('PT1')]), snapshotOf([task('PT1')]),
    { diffEntries: [entry(), entry('src/file.ts', { status: 'A', oldMode: '000000' })] })
  assertRule(extra, 30, 'extra_paths')
  const deleted = resultOf(snapshotOf([task('PT1')]), snapshotOf([task('PT1')]),
    { diffEntries: [entry(SNAPSHOT_PATH, { status: 'D', newMode: '000000' })] })
  assertRule(deleted, 30, 'invalid_snapshot_change')
  assert.ok(deleted.errors.some((item) => item.message.includes('删除快照')))
  const renamed = resultOf(snapshotOf([task('PT1')]), snapshotOf([task('PT1')]),
    { diffEntries: [entry(SNAPSHOT_PATH, { status: 'R100', newPath: '.plan/OTHER.lock.json' })] })
  assertRule(renamed, 30, 'invalid_snapshot_change')
  assert.ok(renamed.errors.some((item) => item.message.includes('改名')))
  const symlink = resultOf(snapshotOf([task('PT1')]), snapshotOf([task('PT1')]),
    { diffEntries: [entry(SNAPSHOT_PATH, { newMode: '120000' })] })
  assertRule(symlink, 30, 'invalid_snapshot_change')
  assert.ok(symlink.errors.some((item) => item.message.includes('符号链接')))
  const executable = resultOf(snapshotOf([task('PT1')]), snapshotOf([task('PT1')]),
    { diffEntries: [entry(SNAPSHOT_PATH, { newMode: '100755' })] })
  assertRule(executable, 30, 'invalid_snapshot_change')
  assert.ok(executable.errors.some((item) => item.message.includes('可执行位')))
  const weird = resultOf(null, snapshotOf([task('PT1')]), {
    diffEntries: [entry(SNAPSHOT_PATH, { oldMode: '000000', newMode: '100644', status: 'T' })],
  })
  assertRule(weird, 30, 'invalid_snapshot_change')
})

test('rule 30 truncates the extra path list and keeps the total', () => {
  const extra = Array.from({ length: 12 }, (_, index) => entry(`src/file-${String(index)}.ts`, {
    status: 'A', oldMode: '000000',
  }))
  const result = resultOf(null, snapshotOf([task('PT1')]), { diffEntries: [entry(SNAPSHOT_PATH, { oldMode: '000000', status: 'A' }), ...extra] })
  const error = result.errors.find((item) => item.code === 'extra_paths')
  assert.ok(error)
  assert.match(error.message, /另有 2 条未列出/u)
  assert.match(error.message, /共 12 条/u)
})

// --- rule 31 ---------------------------------------------------------------

test('rule 31 protects identity fields, version/exportedAt ordering and requires real content change', () => {
  const base = snapshotOf([task('PT1')])
  for (const [label, changed] of [
    ['key', snapshotOf([task('PT1')], { key: 'OTHER' })],
    ['source.kind', snapshotOf([task('PT1')], { source: { ...base.source, kind: 'plane' } })],
    ['source.project', snapshotOf([task('PT1')], { source: { ...base.source, project: 'other' } })],
    ['source.initiativeId', snapshotOf([task('PT1')], { source: { ...base.source, initiativeId: 3 } })],
    ['source.documentId', snapshotOf([task('PT1')], { source: { ...base.source, documentId: 10 } })],
  ]) {
    const result = resultOf(base, changed)
    assertRule(result, 31)
    assert.ok(result.errors.some((item) => item.message.includes(label)), label)
  }
  const regressed = resultOf(base, snapshotOf([task('PT1')], {
    source: { ...base.source, documentVersion: 2, exportedAt: '2026-12-26T11:00:00.000Z' },
  }))
  assertRule(regressed, 31, 'document_version_regressed')
  const sameVersionChangedTask = resultOf(base, snapshotOf([task('PT1', { brief: 'changed' })], {
    source: { ...base.source, documentVersion: 3, exportedAt: '2026-12-26T11:00:00.000Z' },
  }))
  assert.deepEqual(errorRules(sameVersionChangedTask), [])
  const notLater = resultOf(base, snapshotOf([task('PT1', { brief: 'changed' })], {
    source: { ...base.source, exportedAt: base.source.exportedAt },
  }))
  assertRule(notLater, 31, 'exported_at_not_greater')
  const onlyTime = resultOf(base, snapshotOf([task('PT1')], {
    source: { ...base.source, exportedAt: '2026-12-26T11:00:00.000Z' },
  }))
  assertRule(onlyTime, 31, 'no_content_change')
  assert.deepEqual(errorRules(resultOf(null, snapshotOf([task('PT1')]))), [])
})

test('rule 31 treats a damaged base snapshot as red with repair guidance, never as first introduction', () => {
  const result = evaluateSnapshotPrRules({
    baseSnapshotExists: true,
    baseSnapshot: { broken: true },
    baseDecodeIssues: [{ code: 'invalid_json', path: '$', message: 'invalid JSON' }],
    headSnapshot: snapshotOf([task('PT1')]),
    diffEntries: [entry()],
  }, 'PT')
  assertRule(result, 31, 'base_snapshot_damaged')
  assert.match(result.errors[0].message, /不要.*首次引入|不要把损坏的快照当作首次引入/u)
  assert.equal(warningCodes(result).includes('first_snapshot'), false)
  const invalid = evaluateSnapshotPrRules({
    baseSnapshotExists: true,
    baseSnapshot: { ...snapshotOf([task('PT1')]), checksum: `sha256:${'0'.repeat(64)}` },
    headSnapshot: snapshotOf([task('PT1')]),
    diffEntries: [entry()],
  }, 'PT')
  assertRule(invalid, 31, 'base_snapshot_damaged')
})

// --- rule 32 ---------------------------------------------------------------

test('rule 32 blocks finished Task changes and deletion but allows approval updates with warnings', () => {
  const finished = task('PT1', { finish: finishFor('PT1'), approval: APPROVAL })
  const base = snapshotOf([finished])
  const changedFields = task('PT1', { finish: finishFor('PT1'), approval: APPROVAL, brief: 'changed' })
  assertRule(resultOf(base, snapshotOf([changedFields], {
    source: { ...base.source, exportedAt: '2026-12-26T11:00:00.000Z' },
  })), 32, 'finished_task_changed')
  const changedFinish = task('PT1', {
    finish: finishFor('PT1', { headSha: 'b'.repeat(40) }), approval: APPROVAL,
  })
  assertRule(resultOf(base, snapshotOf([changedFinish], {
    source: { ...base.source, exportedAt: '2026-12-26T11:00:00.000Z' },
  })), 32, 'finished_task_changed')
  const deleted = resultOf(base, snapshotOf([], {
    source: { ...base.source, exportedAt: '2026-12-26T11:00:00.000Z' },
  }))
  assertRule(deleted, 32, 'finished_task_deleted')

  const newApproval = { decision: 'rejected', by: 'reviewer', at: '2026-12-26T10:30:00.000Z', note: 'changed' }
  const approvalOnly = task('PT1', { finish: finishFor('PT1'), approval: newApproval })
  const allowed = resultOf(base, snapshotOf([approvalOnly], {
    source: { ...base.source, exportedAt: '2026-12-26T11:00:00.000Z' },
  }))
  assert.deepEqual(errorRules(allowed), [])
  assert.ok(warningCodes(allowed).includes('approval_changed'))
  const warning = allowed.warnings.find((item) => item.code === 'approval_changed')
  assert.match(warning.message, /PT1/u)
  assert.match(warning.message, /reviewer/u)
  assert.match(warning.message, /changed/u)
})

test('rule 32 warns on deleted unfinished Tasks, dependency/scope/sensitivity changes and truncates lists', () => {
  const base = snapshotOf([task('PT1'), task('PT2')])
  const dropped = resultOf(base, snapshotOf([task('PT1')], {
    source: { ...base.source, exportedAt: '2026-12-26T11:00:00.000Z' },
  }))
  assert.deepEqual(errorRules(dropped), [])
  assert.ok(dropped.warnings.some((item) => item.code === 'unfinished_task_deleted' && item.message.includes('PT2')))

  const changed = task('PT1', {
    dependsOn: ['PT0'], scope: ['tools/'], outOfScope: ['tools/x/'], sensitivity: 'high',
  })
  const changedResult = resultOf(base, snapshotOf([changed, task('PT2')], {
    source: { ...base.source, exportedAt: '2026-12-26T11:00:00.000Z' },
  }))
  for (const code of ['dependencies_changed', 'scope_changed', 'sensitivity_changed']) {
    assert.ok(warningCodes(changedResult).includes(code), code)
  }
  assert.equal(warningCodes(changedResult).includes('sensitivity_downgraded'), false)

  const highBase = snapshotOf([task('PT1', { sensitivity: 'high' })])
  const downgraded = resultOf(highBase, snapshotOf([task('PT1', { sensitivity: 'low' })], {
    source: { ...highBase.source, exportedAt: '2026-12-26T11:00:00.000Z' },
  }))
  assert.ok(warningCodes(downgraded).includes('sensitivity_downgraded'))
  assert.ok(downgraded.warnings.some((item) => item.code === 'sensitivity_downgraded' && item.message.includes('high') && item.message.includes('low')))

  const many = Array.from({ length: 12 }, (_, index) => task(`PT${String(index + 1)}`, { approval: APPROVAL }))
  const manyBase = snapshotOf(many)
  const manyHead = snapshotOf(many.map((item) => ({
    ...item, approval: { ...APPROVAL, note: `changed-${item.key}` },
  })), { source: { ...manyBase.source, exportedAt: '2026-12-26T11:00:00.000Z' } })
  const truncated = resultOf(manyBase, manyHead)
  const warning = truncated.warnings.find((item) => item.code === 'approval_changed')
  assert.ok(warning)
  assert.match(warning.message, /另有 2 条未列出/u)
  assert.match(warning.message, /共 12 条/u)
})

test('rule 32 also warns when the Plan top-level approval changes', () => {
  const base = snapshotOf([task('PT1')])
  const head = snapshotOf([task('PT1')], {
    approval: { ...APPROVAL, note: 'plan changed' },
    source: later(base.source),
  })
  const result = resultOf(base, head)
  assert.deepEqual(errorRules(result), [])
  const warning = result.warnings.find((item) => item.code === 'approval_changed')
  assert.ok(warning)
  assert.match(warning.message, /Plan 顶层批准/u)
  assert.match(warning.message, /批准变化/u)
})

// --- rule 33 ---------------------------------------------------------------

test('rule 33 prohibits Finish on unfinished or newly added Tasks', () => {
  const base = snapshotOf([task('PT1')])
  const finishAdded = resultOf(base, snapshotOf([task('PT1', { finish: finishFor('PT1') })], {
    source: { ...base.source, exportedAt: '2026-12-26T11:00:00.000Z' },
  }))
  assertRule(finishAdded, 33, 'finish_added_to_unfinished')
  const newFinished = resultOf(base, snapshotOf([
    task('PT1'),
    task('PT2', { finish: finishFor('PT2') }),
  ], {
    source: { ...base.source, exportedAt: '2026-12-26T11:00:00.000Z' },
  }))
  assertRule(newFinished, 33, 'new_task_has_finish')
  const newUnfinished = resultOf(base, snapshotOf([task('PT1'), task('PT2')], {
    source: { ...base.source, exportedAt: '2026-12-26T11:00:00.000Z' },
  }))
  assert.deepEqual(errorRules(newUnfinished), [])
  const first = resultOf(null, snapshotOf([task('PT1', { finish: finishFor('PT1') })], {
    source: { ...base.source, exportedAt: '2026-12-26T11:00:00.000Z' },
  }))
  assert.deepEqual(errorRules(first), [])
  assert.ok(warningCodes(first).includes('first_snapshot'))
  assert.ok(first.warnings.some((item) => item.message === FIRST_SNAPSHOT_WARNING))
})

test('rule 13 still forbids snapshot content changes other than the target Task Finish in Task PRs', () => {
  const base = snapshotOf([task('PT1')])
  const head = snapshotOf([task('PT1', { brief: 'changed', finish: finishFor('PT1') })])
  const result = evaluatePlanCheck({
    prContext: true,
    eventName: 'pull_request',
    headBranch: 'task/PT-1-x',
    baseBranch: 'plan/PT-tooling',
    changed: [SNAPSHOT_PATH, 'src/file.ts'],
    headSnapshotExists: true,
    baseSnapshotExists: true,
    headSnapshot: head,
    baseSnapshot: base,
    pathExists: () => true,
  })
  assert.equal(result.exitCode, EXIT_RULE)
  assert.ok(result.errors.some((item) => item.rule === 13), result.errors.map((item) => `${item.rule}:${item.code}`).join(','))
  assert.equal(result.errors.some((item) => item.rule === 30), false)
})

// --- real git end to end ---------------------------------------------------

function git(args, cwd, options = {}) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: options.env ?? GIT_ENV })
  if (result.error !== undefined) throw result.error
  if (!options.allowFail && result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stdout}\n${result.stderr}`)
  }
  return result
}

function withTemp(run) {
  const root = mkdtempSync(join(tmpdir(), 'cowork-plan-snapshot-'))
  try {
    return run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function prEnv(headBranch, baseBranch = 'plan/PT-tooling') {
  return {
    GITHUB_EVENT_NAME: 'pull_request',
    [HEAD_REF_ENV]: headBranch,
    [BASE_REF_ENV]: baseBranch,
  }
}

function initRepo(root, baseSnapshot) {
  const repo = join(root, 'source')
  mkdirSync(repo)
  git(['init', '-q', '-b', 'main'], repo)
  writeFileSync(join(repo, 'README.md'), '# base\n')
  git(['add', '.'], repo)
  git(['commit', '-q', '-m', 'base'], repo)
  git(['checkout', '-q', '-b', 'plan/PT-tooling'], repo)
  if (baseSnapshot !== null) {
    mkdirSync(join(repo, '.plan'), { recursive: true })
    writeFileSync(join(repo, SNAPSHOT_PATH), `${JSON.stringify(baseSnapshot, null, 2)}\n`)
    git(['add', SNAPSHOT_PATH], repo)
    git(['commit', '-q', '-m', 'snapshot'], repo)
  }
  const baseSha = git(['rev-parse', 'HEAD'], repo).stdout.trim()
  return { repo, baseSha }
}

function writeSnapshot(repo, snapshot) {
  mkdirSync(join(repo, '.plan'), { recursive: true })
  writeFileSync(join(repo, SNAPSHOT_PATH), `${JSON.stringify(snapshot, null, 2)}\n`)
}

function commitAll(repo, message) {
  git(['add', '-A'], repo)
  git(['commit', '-q', '-m', message], repo)
}

function checkRepo(repo, baseSha, headBranch = 'snapshot/PT-20261226') {
  return checkRepository({
    root: repo, base: baseSha, head: 'HEAD', env: prEnv(headBranch),
  }).result
}

function later(source) {
  return { ...source, exportedAt: '2026-12-26T11:00:00.000Z' }
}

test('real git: first snapshot may include Finish and warns; normal update passes with warnings', () => {
  withTemp((root) => {
    const { repo, baseSha } = initRepo(root, null)
    git(['checkout', '-q', '-b', 'snapshot/PT-20261226'], repo)
    writeSnapshot(repo, snapshotOf([task('PT1', { finish: finishFor('PT1') })]))
    commitAll(repo, 'first snapshot')
    const first = checkRepo(repo, baseSha)
    assert.equal(first.exitCode, EXIT_OK, first.errors.map((item) => item.message).join('; '))
    assert.ok(first.warnings.some((item) => item.message === FIRST_SNAPSHOT_WARNING))
  })
  withTemp((root) => {
    const base = snapshotOf([task('PT1', { finish: finishFor('PT1'), approval: APPROVAL }), task('PT2')])
    const { repo, baseSha } = initRepo(root, base)
    git(['checkout', '-q', '-b', 'snapshot/PT-20261226-2'], repo)
    const head = snapshotOf([
      task('PT1', { finish: finishFor('PT1'), approval: { ...APPROVAL, note: 'updated' } }),
      task('PT2', { dependsOn: ['PT1'], scope: ['src/', 'tools/'], outOfScope: ['tests/'], sensitivity: 'high' }),
      task('PT3'),
    ], { source: later(base.source) })
    writeSnapshot(repo, head)
    commitAll(repo, 'update snapshot')
    const result = checkRepo(repo, baseSha, 'snapshot/PT-20261226-2')
    assert.equal(result.exitCode, EXIT_OK, result.errors.map((item) => item.message).join('; '))
    const codes = warningCodes(result)
    for (const code of ['approval_changed', 'dependencies_changed', 'scope_changed', 'sensitivity_changed']) {
      assert.ok(codes.includes(code), code)
    }
  })
})

test('real git: finished Task edits/deletion, sneak Finish and new Task Finish are red', () => {
  withTemp((root) => {
    const base = snapshotOf([task('PT1', { finish: finishFor('PT1') }), task('PT2')])
    const { repo, baseSha } = initRepo(root, base)
    git(['checkout', '-q', '-b', 'snapshot/PT-20261226'], repo)
    writeSnapshot(repo, snapshotOf([task('PT1', { finish: finishFor('PT1'), brief: 'changed' }), task('PT2')], {
      source: later(base.source),
    }))
    commitAll(repo, 'edit finished')
    const edited = checkRepo(repo, baseSha)
    assert.equal(edited.exitCode, EXIT_RULE)
    assert.ok(edited.errors.some((item) => item.rule === 32 && item.code === 'finished_task_changed'))
  })
  withTemp((root) => {
    const base = snapshotOf([task('PT1', { finish: finishFor('PT1') })])
    const { repo, baseSha } = initRepo(root, base)
    git(['checkout', '-q', '-b', 'snapshot/PT-20261226'], repo)
    writeSnapshot(repo, snapshotOf([], { source: later(base.source) }))
    commitAll(repo, 'delete finished')
    const deleted = checkRepo(repo, baseSha)
    assert.equal(deleted.exitCode, EXIT_RULE)
    assert.ok(deleted.errors.some((item) => item.rule === 32 && item.code === 'finished_task_deleted'))
  })
  withTemp((root) => {
    const base = snapshotOf([task('PT1')])
    const { repo, baseSha } = initRepo(root, base)
    git(['checkout', '-q', '-b', 'snapshot/PT-20261226'], repo)
    writeSnapshot(repo, snapshotOf([task('PT1', { finish: finishFor('PT1') })], { source: later(base.source) }))
    commitAll(repo, 'sneak finish')
    const sneaked = checkRepo(repo, baseSha)
    assert.equal(sneaked.exitCode, EXIT_RULE)
    assert.ok(sneaked.errors.some((item) => item.rule === 33 && item.code === 'finish_added_to_unfinished'))
  })
  withTemp((root) => {
    const base = snapshotOf([task('PT1')])
    const { repo, baseSha } = initRepo(root, base)
    git(['checkout', '-q', '-b', 'snapshot/PT-20261226'], repo)
    writeSnapshot(repo, snapshotOf([task('PT1'), task('PT2', { finish: finishFor('PT2') })], { source: later(base.source) }))
    commitAll(repo, 'new finished')
    const added = checkRepo(repo, baseSha)
    assert.equal(added.exitCode, EXIT_RULE)
    assert.ok(added.errors.some((item) => item.rule === 33 && item.code === 'new_task_has_finish'))
  })
})

test('real git: extra file, delete snapshot, symlink, executable bit and KEY change are red', () => {
  const base = snapshotOf([task('PT1')])
  const next = snapshotOf([task('PT1', { brief: 'changed' })], { source: later(base.source) })
  for (const mutate of [
    (repo) => writeFileSync(join(repo, 'src.ts'), 'extra\n'),
    (repo) => rmSync(join(repo, SNAPSHOT_PATH)),
    (repo) => {
      const target = join(repo, '..', 'symlink-target.json')
      writeFileSync(target, `${JSON.stringify(next, null, 2)}\n`)
      rmSync(join(repo, SNAPSHOT_PATH))
      symlinkSync(target, join(repo, SNAPSHOT_PATH))
    },
    (repo) => chmodSync(join(repo, SNAPSHOT_PATH), 0o755),
  ]) {
    withTemp((root) => {
      const { repo, baseSha } = initRepo(root, base)
      git(['checkout', '-q', '-b', 'snapshot/PT-20261226'], repo)
      writeSnapshot(repo, next)
      mutate(repo)
      commitAll(repo, 'mutate')
      const result = checkRepo(repo, baseSha)
      assert.equal(result.exitCode, EXIT_RULE)
      assert.ok(result.errors.some((item) => item.rule === 30), result.errors.map((item) => `${item.rule}:${item.code}`).join(','))
    })
  }
  withTemp((root) => {
    const { repo, baseSha } = initRepo(root, base)
    git(['checkout', '-q', '-b', 'snapshot/PT-20261226'], repo)
    writeSnapshot(repo, snapshotOf([task('PT1', { brief: 'changed' })], {
      key: 'OTHER', source: later(base.source),
    }))
    commitAll(repo, 'change key')
    const result = checkRepo(repo, baseSha)
    assert.equal(result.exitCode, EXIT_RULE)
    assert.ok(result.errors.some((item) => item.rule === 9 || item.rule === 31), result.errors.map((item) => `${item.rule}:${item.code}`).join(','))
  })
})

test('real git: damaged base snapshot and branch target failures are red, and suffix -2 passes', () => {
  withTemp((root) => {
    const base = snapshotOf([task('PT1')])
    const { repo, baseSha } = initRepo(root, base)
    git(['checkout', '-q', '-b', 'snapshot/PT-20261226'], repo)
    // Corrupt the base commit after branching, then update only the head snapshot.
    git(['checkout', '-q', 'plan/PT-tooling'], repo)
    writeFileSync(join(repo, SNAPSHOT_PATH), '{ broken\n')
    commitAll(repo, 'damage base')
    const damagedBase = git(['rev-parse', 'HEAD'], repo).stdout.trim()
    git(['checkout', '-q', 'snapshot/PT-20261226'], repo)
    writeSnapshot(repo, snapshotOf([task('PT1', { brief: 'changed' })], {
      source: { ...base.source, exportedAt: '2026-12-26T11:00:00.000Z' },
    }))
    commitAll(repo, 'head update')
    const result = checkRepo(repo, damagedBase)
    assert.equal(result.exitCode, EXIT_RULE)
    assert.ok(result.errors.some((item) => item.rule === 31 && item.code === 'base_snapshot_damaged'))
    assert.equal(result.warnings.some((item) => item.message === FIRST_SNAPSHOT_WARNING), false)
    assert.ok(baseSha !== damagedBase)
  })
  withTemp((root) => {
    const base = snapshotOf([task('PT1')])
    const { repo, baseSha } = initRepo(root, base)
    git(['checkout', '-q', '-b', 'snapshot/PT-20261226-2'], repo)
    writeSnapshot(repo, snapshotOf([task('PT1', { brief: 'changed' })], { source: later(base.source) }))
    commitAll(repo, 'suffix update')
    const pass = checkRepo(repo, baseSha, 'snapshot/PT-20261226-2')
    assert.equal(pass.exitCode, EXIT_OK, pass.errors.map((item) => item.message).join('; '))
  })
  withTemp((root) => {
    const base = snapshotOf([task('PT1')])
    const { repo, baseSha } = initRepo(root, base)
    git(['checkout', '-q', '-b', 'snapshot/PT-20261226'], repo)
    writeSnapshot(repo, snapshotOf([task('PT1', { brief: 'changed' })], { source: later(base.source) }))
    commitAll(repo, 'update')
    const mainTarget = checkRepository({
      root: repo, base: baseSha, head: 'HEAD', env: prEnv('snapshot/PT-20261226', 'main'),
    }).result
    assert.equal(mainTarget.exitCode, EXIT_RULE)
    assert.ok(mainTarget.errors.some((item) => item.rule === 6))
    const otherPlan = checkRepository({
      root: repo, base: baseSha, head: 'HEAD', env: prEnv('snapshot/PT-20261226', 'plan/OTHER-x'),
    }).result
    assert.equal(otherPlan.exitCode, EXIT_RULE)
    assert.ok(otherPlan.errors.some((item) => item.rule === 6))
  })
})

// --- independent random differential --------------------------------------

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function same(a, b) {
  return stableStringify(a) === stableStringify(b)
}

const IDENTITY_FIELDS = ['key', 'kind', 'project', 'initiativeId', 'documentId']
const HEAD_ROLL_MUTATIONS = [
  [(roll) => roll < 0.08, (head, random) => { head.key = pick(random, ['OTHER', 'PT']) }],
  [(roll) => roll > 0.92, (head, random) => { head.source.kind = pick(random, ['itsaplan', 'plane']) }],
  [(roll) => roll > 0.88, (head, random) => { head.source.project = pick(random, ['dsh-cowork', 'other']) }],
  [(roll) => roll > 0.84, (head, random) => { head.source.initiativeId = pick(random, [2, 3]) }],
  [(roll) => roll > 0.80, (head, random) => { head.source.documentId = pick(random, [9, 10]) }],
]
const TASK_FIELD_MUTATIONS = [
  [0.25, 'brief', ['B1', 'B2', 'B3']],
  [0.2, 'dependsOn', [[], ['PT1'], ['PT2']]],
  [0.2, 'scope', [['src/'], ['tools/'], ['src/app/']]],
  [0.15, 'outOfScope', [[], ['tests/']]],
  [0.2, 'sensitivity', ['low', 'high']],
]

function isFinished(item) {
  return item.finish !== null && item.finish !== undefined
}

function identityFieldChanged(base, head) {
  for (const field of IDENTITY_FIELDS) {
    const before = field === 'key' ? base.key : base.source[field]
    const after = field === 'key' ? head.key : head.source[field]
    if (!same(before, after)) return true
  }
  return false
}

function versionInvalid(base, head) {
  const before = base.source.documentVersion
  const after = head.source.documentVersion
  if (!Number.isFinite(before) || !Number.isFinite(after)) return true
  return after < before
}

function exportedAtInvalid(base, head) {
  return !(Date.parse(head.source.exportedAt) > Date.parse(base.source.exportedAt))
}

function strippedSnapshot(snapshot) {
  const copy = JSON.parse(JSON.stringify(snapshot))
  delete copy.checksum
  delete copy.source.exportedAt
  return copy
}

function contentUnchanged(base, head) {
  return same(strippedSnapshot(base), strippedSnapshot(head))
}

function hasRule31Error(base, head) {
  return identityFieldChanged(base, head)
    || versionInvalid(base, head)
    || exportedAtInvalid(base, head)
    || contentUnchanged(base, head)
}

function beforeTaskChanged(before, after) {
  if (after === undefined) return true
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  for (const key of keys) {
    if (key === 'approval') continue
    if (!same(before[key], after[key])) return true
  }
  return false
}

function baseTaskRuleError(before, after) {
  if (isFinished(before)) return beforeTaskChanged(before, after) ? 32 : null
  return after !== undefined && isFinished(after) ? 33 : null
}

function sensitivityWarning(before, after) {
  return before.sensitivity === 'high' && after.sensitivity === 'low'
    ? 'sensitivity_downgraded'
    : 'sensitivity_changed'
}

function fieldWarnings(warnings, before, after) {
  if (!same(before.dependsOn, after.dependsOn)) warnings.add('dependencies_changed')
  if (!same(before.scope, after.scope) || !same(before.outOfScope, after.outOfScope)) warnings.add('scope_changed')
  if (!same(before.sensitivity, after.sensitivity)) warnings.add(sensitivityWarning(before, after))
}

function baseTaskWarnings(warnings, before, after) {
  if (after === undefined) {
    if (!isFinished(before)) warnings.add('unfinished_task_deleted')
    return
  }
  fieldWarnings(warnings, before, after)
}

function hasApproval(item) {
  return item.approval !== null && item.approval !== undefined
}

function headTaskRuleError(before, after) {
  if (before !== undefined) return null
  return isFinished(after) ? 33 : null
}

function headTaskWarnings(warnings, before, after) {
  if (before === undefined) {
    if (hasApproval(after)) warnings.add('approval_changed')
    return
  }
  if (!same(before.approval, after.approval)) warnings.add('approval_changed')
}

function referenceRules(base, head) {
  const errors = new Set()
  const warnings = new Set()
  if (hasRule31Error(base, head)) errors.add(31)
  const baseByKey = new Map(base.tasks.map((item) => [item.key, item]))
  const headByKey = new Map(head.tasks.map((item) => [item.key, item]))
  for (const before of base.tasks) {
    const after = headByKey.get(before.key)
    const rule = baseTaskRuleError(before, after)
    if (rule !== null) errors.add(rule)
    baseTaskWarnings(warnings, before, after)
  }
  for (const after of head.tasks) {
    const before = baseByKey.get(after.key)
    const rule = headTaskRuleError(before, after)
    if (rule !== null) errors.add(rule)
    headTaskWarnings(warnings, before, after)
  }
  return {
    rules: [...errors].sort((a, b) => a - b),
    warnings: [...warnings].sort(),
  }
}

function makeRandom(seed) {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
}

function pick(random, items) {
  return items[Math.floor(random() * items.length)]
}

function randomApproval(random) {
  if (random() < 0.5) return null
  return {
    decision: pick(random, ['approved', 'rejected']),
    by: pick(random, ['user', 'reviewer']),
    at: pick(random, ['2026-12-24T09:00:00.000Z', '2026-12-25T09:00:00.000Z']),
    note: pick(random, ['', 'ok', 'changed']),
  }
}

function randomTask(random, index) {
  const key = `PT${String(index)}`
  const finish = random() < 0.4 ? finishFor(key, { headSha: (random() < 0.5 ? 'a' : 'b').repeat(40) }) : null
  return task(key, {
    title: pick(random, ['T1', 'T2', 'T3']),
    brief: pick(random, ['B1', 'B2']),
    dependsOn: index === 1 ? [] : pick(random, [[], [`PT${String(index - 1)}`]]),
    scope: pick(random, [['src/'], ['src/app/'], ['tools/', 'src/']]),
    outOfScope: pick(random, [[], ['tests/'], ['src/hidden/']]),
    sensitivity: pick(random, ['low', 'high']),
    approval: randomApproval(random),
    finish,
  })
}

function applyHeadRollMutations(roll, head, random) {
  for (const [when, apply] of HEAD_ROLL_MUTATIONS) {
    if (when(roll)) apply(head, random)
  }
}

function mutateTaskDeletion(head, random) {
  if (!(random() < 0.25 && head.tasks.length > 0)) return
  head.tasks.splice(Math.floor(random() * head.tasks.length), 1)
}

function mutateTaskAddition(head, random) {
  if (!(random() < 0.25)) return
  const used = new Set(head.tasks.map((item) => item.key))
  let index = head.tasks.length + 1
  while (used.has(`PT${String(index)}`)) index += 1
  head.tasks.push(randomTask(random, index))
}

function mutateTaskFields(random, item) {
  for (const [threshold, field, values] of TASK_FIELD_MUTATIONS) {
    if (random() < threshold) item[field] = pick(random, values)
  }
}

function mutateTaskApproval(random, item) {
  if (!(random() < 0.25)) return
  const before = item.approval
  item.approval = random() < 0.5
    ? null
    : { ...randomApproval(random), note: before?.note === 'ok' ? 'changed' : 'ok' }
}

function mutateTaskFinish(random, item) {
  if (!(random() < 0.2)) return
  if (item.finish === null) {
    item.finish = finishFor(item.key)
    return
  }
  item.finish = random() < 0.5 ? null : finishFor(item.key, { headSha: 'b'.repeat(40) })
}

function mutateTitle(random, head) {
  if (random() < 0.15) head.title = pick(random, ['Snapshot channel plan', 'Changed title'])
}

function mutateHead(random, base) {
  const head = JSON.parse(JSON.stringify(base))
  applyHeadRollMutations(random(), head, random)
  head.source.documentVersion = Math.max(1, base.source.documentVersion + pick(random, [-1, 0, 0, 1]))
  head.source.exportedAt = pick(random, [
    '2026-12-25T10:00:00.000Z', base.source.exportedAt,
    '2026-12-26T11:00:00.000Z', '2026-12-26T12:00:00.000Z',
  ])
  mutateTaskDeletion(head, random)
  mutateTaskAddition(head, random)
  for (const item of head.tasks) {
    mutateTaskFields(random, item)
    mutateTaskApproval(random, item)
    mutateTaskFinish(random, item)
  }
  mutateTitle(random, head)
  return { ...head, checksum: snapshotChecksum(head) }
}

test('random differential: rules 30-33 and warnings match an independent judgment for >=2000 cases', () => {
  const random = makeRandom(0x5eed1234)
  for (let index = 0; index < MAX_RANDOM_CASES; index += 1) {
    const count = 1 + Math.floor(random() * 4)
    const tasks = Array.from({ length: count }, (_, taskIndex) => randomTask(random, taskIndex + 1))
    const base = snapshotOf(tasks)
    const head = mutateHead(random, base)
    const result = resultOf(base, head)
    const expected = referenceRules(base, head)
    assert.deepEqual(errorRules(result), expected.rules,
      `case ${String(index)} error rules: ${JSON.stringify(result.errors)}`)
    assert.deepEqual(warningCodes(result), expected.warnings,
      `case ${String(index)} warnings: ${JSON.stringify(result.warnings)}`)
    assert.equal(result.errors.length > 0, expected.rules.length > 0, `case ${String(index)} red state`)
  }
})
