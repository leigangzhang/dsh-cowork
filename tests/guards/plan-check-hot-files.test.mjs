import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  EXIT_OK,
  EXIT_RULE,
  checkRepository,
  evaluatePlanCheck,
} from '../../tools/plan/check.mjs'
import { finishChecksum, snapshotChecksum } from '../../tools/plan/snapshot.mjs'

/**
 * Hot-file rules 28-29: exact scope entries for Task and integration PRs, and
 * cross-Plan warnings from real local refs.
 */
const SHA = '1'.repeat(40)
const HOT_PATH = 'docs/KNOWN_ISSUES.md'
const MERGED_FACTS = {
  otherPlans: [{ key: 'OTHER', ref: 'refs/remotes/origin/plan/OTHER-other', mergedIntoMain: true }],
}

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
  env.GIT_AUTHOR_NAME = 'Plan Hot Files Guard'
  env.GIT_AUTHOR_EMAIL = 'plan-hot-files@example.invalid'
  env.GIT_COMMITTER_NAME = 'Plan Hot Files Guard'
  env.GIT_COMMITTER_EMAIL = 'plan-hot-files@example.invalid'
  return env
})()

function git(args, cwd, options = {}) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: options.env ?? GIT_ENV })
  if (result.error !== undefined) throw result.error
  if (!options.allowFail && result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stdout}\n${result.stderr}`)
  }
  return result
}

function withTemp(run) {
  const root = mkdtempSync(join(tmpdir(), 'cowork-plan-hot-files-'))
  try {
    return run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function finishFor(planKey, taskKey, overrides = {}) {
  const fields = { at: '2026-12-26T10:00:00.000Z', by: 'session', headSha: SHA, ...overrides }
  return { ...fields, checksum: finishChecksum(planKey, taskKey, fields) }
}

function task(overrides = {}) {
  return {
    key: 'PT1', title: 'Task', brief: 'Task one', dependsOn: [], scope: ['src/app/'], outOfScope: [],
    dimension: 'behavior', acceptance: ['done'], sensitivity: 'low', resources: [], approval: null,
    finish: null, ...overrides,
  }
}

function snapshotOf(tasks, key = 'PT', overrides = {}) {
  const body = {
    schemaVersion: 1,
    key,
    title: 'Hot files plan',
    goal: 'Verify hot-file rules',
    source: {
      kind: 'itsaplan', project: 'dsh-cowork', initiativeId: 2, documentId: 9,
      documentVersion: 3, exportedAt: '2026-12-25T10:00:00.000Z',
    },
    approval: null,
    tasks,
    ...overrides,
  }
  return { ...body, checksum: snapshotChecksum(body) }
}

function errorRules(result) {
  return [...new Set(result.errors.map((entry) => entry.rule))]
}

function assertOnlyRule(result, rule) {
  assert.equal(result.ok, false, `rule ${String(rule)} must be red`)
  assert.equal(result.exitCode, EXIT_RULE)
  assert.deepEqual(errorRules(result), [rule])
  for (const error of result.errors) assert.match(error.message, new RegExp(`规则 ${String(rule)}`, 'u'))
}

function taskInput({ scope, outOfScope = [], changed, facts = MERGED_FACTS }) {
  const baseTask = task({ scope, outOfScope })
  const headTask = task({ scope, outOfScope, finish: finishFor('PT', 'PT1') })
  return {
    prContext: true,
    eventName: 'pull_request',
    headBranch: 'task/PT-1-x',
    baseBranch: 'plan/PT-tooling',
    headSnapshotExists: true,
    headSnapshot: snapshotOf([headTask]),
    baseSnapshotExists: true,
    baseSnapshot: snapshotOf([baseTask]),
    changed: ['.plan/PT.lock.json', ...changed],
    pathExists: () => true,
    basePathExists: () => true,
    hotFileFacts: facts,
  }
}

function integrationInput({ tasks, changed, facts = MERGED_FACTS }) {
  return {
    prContext: true,
    eventName: 'pull_request',
    headBranch: 'plan/PT-tooling',
    baseBranch: 'main',
    headSnapshotExists: true,
    headSnapshot: snapshotOf(tasks),
    baseSnapshotExists: false,
    changed: ['.plan/PT.lock.json', ...changed],
    pathExists: () => true,
    hotFileFacts: facts,
  }
}

function finishedTask(overrides = {}) {
  return task({ finish: finishFor('PT', overrides.key ?? 'PT1'), ...overrides })
}

function writeFiles(repo, files) {
  for (const [relative, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, relative)), { recursive: true })
    writeFileSync(join(repo, relative), text)
  }
}

function commitAll(repo, message) {
  git(['add', '-A'], repo)
  git(['commit', '-q', '-m', message], repo)
}

function ownSnapshot() {
  return snapshotOf([task({ scope: [HOT_PATH], finish: finishFor('PT', 'PT1') })])
}

function otherSnapshotText() {
  return `${JSON.stringify(snapshotOf([task({ key: 'OT1', scope: [HOT_PATH] })], 'OT'), null, 2)}\n`
}

function setupHotRepo(root, { other = null, mainSame = false, planFiles = { [HOT_PATH]: 'plan change\n' }, planTaskScope = [HOT_PATH] } = {}) {
  const repo = join(root, 'repo')
  mkdirSync(repo)
  git(['init', '-q', '-b', 'main'], repo)
  writeFiles(repo, { 'README.md': '# base\n' })
  commitAll(repo, 'base')
  const baseSha = git(['rev-parse', 'HEAD'], repo).stdout.trim()
  git(['checkout', '-q', '-b', 'plan/PT-tooling'], repo)
  writeFiles(repo, {
    '.plan/PT.lock.json': `${JSON.stringify(snapshotOf([task({ scope: planTaskScope, finish: finishFor('PT', 'PT1') })]), null, 2)}\n`,
    ...planFiles,
  })
  commitAll(repo, 'plan change')
  const planHead = git(['rev-parse', 'HEAD'], repo).stdout.trim()
  if (other !== null) {
    git(['checkout', '-q', '-b', 'other-plan', baseSha], repo)
    writeFiles(repo, { '.plan/OT.lock.json': other })
    commitAll(repo, 'other plan')
    const otherSha = git(['rev-parse', 'HEAD'], repo).stdout.trim()
    git(['update-ref', 'refs/remotes/origin/plan/OT-other', otherSha], repo)
    if (mainSame) {
      git(['checkout', '-q', 'main'], repo)
      writeFiles(repo, { '.plan/OT.lock.json': other })
      commitAll(repo, 'main merged other plan')
      const mainTip = git(['rev-parse', 'HEAD'], repo).stdout.trim()
      git(['update-ref', 'refs/remotes/origin/main', mainTip], repo)
    }
    git(['checkout', '-q', 'plan/PT-tooling'], repo)
  }
  return { repo, baseSha, planHead }
}

function hotCheck(result) {
  const warnings = result.warnings.filter((entry) => entry.rule === 29)
  const errors = result.errors.filter((entry) => entry.rule === 28)
  return { warnings, errors }
}

// --- rule 28 ---------------------------------------------------------------

test('rule 28 passes when the Task scope has the exact hotspot path', () => {
  const result = evaluatePlanCheck(taskInput({
    scope: [HOT_PATH],
    changed: [HOT_PATH],
  }))
  assert.equal(result.ok, true, result.errors.map((entry) => entry.message).join('; '))
  assert.deepEqual(errorRules(result).filter((rule) => rule === 28), [])
})

test('rule 28 fails for directory coverage only and runs alone', () => {
  const result = evaluatePlanCheck(taskInput({
    scope: ['docs/'],
    changed: [HOT_PATH],
  }))
  assertOnlyRule(result, 28)
  assert.match(result.errors[0].message, /docs\/KNOWN_ISSUES\.md/u)
  assert.match(result.errors[0].message, /scope/u)
})

test('rule 28 passes for integration when another covering Task has the exact path', () => {
  const result = evaluatePlanCheck(integrationInput({
    tasks: [
      finishedTask({ key: 'PT1', scope: ['docs/'] }),
      finishedTask({ key: 'PT2', scope: [HOT_PATH] }),
    ],
    changed: [HOT_PATH],
  }))
  assert.equal(result.ok, true, result.errors.map((entry) => entry.message).join('; '))
})

test('rule 28 fails for integration when only directory coverage exists', () => {
  const result = evaluatePlanCheck(integrationInput({
    tasks: [finishedTask({ key: 'PT1', scope: ['docs/'] })],
    changed: [HOT_PATH],
  }))
  assertOnlyRule(result, 28)
  assert.match(result.errors[0].message, /docs\/KNOWN_ISSUES\.md/u)
})

test('an out-of-scope hotspot reports only rule 15, not rule 28', () => {
  const result = evaluatePlanCheck(taskInput({
    scope: ['docs/'],
    outOfScope: [HOT_PATH],
    changed: [HOT_PATH],
  }))
  assertOnlyRule(result, 15)
})

test('an integration hotspot with no covering Task reports only rule 23, not rule 28', () => {
  const result = evaluatePlanCheck(integrationInput({
    tasks: [finishedTask({ key: 'PT1', scope: ['src/app/'] })],
    changed: [HOT_PATH],
  }))
  assertOnlyRule(result, 23)
})

// --- rule 29 (real git) ----------------------------------------------------

test('rule 29 warns when another Plan covers the changed hotspot', () => {
  withTemp((root) => {
    const { repo, baseSha, planHead } = setupHotRepo(root, { other: otherSnapshotText() })
    const result = checkRepository({ root: repo, base: baseSha, head: planHead, env: { GITHUB_EVENT_NAME: 'pull_request', PLAN_CHECK_HEAD_REF: 'plan/PT-tooling', PLAN_CHECK_BASE_REF: 'main' } }).result
    assert.equal(result.exitCode, EXIT_OK, result.errors.map((entry) => entry.message).join('; '))
    const shared = hotCheck(result).warnings.find((entry) => entry.code === 'hot_file_shared')
    assert.ok(shared, result.warnings.map((entry) => entry.message).join('\n'))
    assert.match(shared.message, /docs\/KNOWN_ISSUES\.md/u)
    assert.match(shared.message, /"OT"/u)
    assert.match(shared.message, /"OT1"/u)
  })
})

test('rule 29 skips an other Plan whose snapshot is already on main', () => {
  withTemp((root) => {
    const { repo, baseSha, planHead } = setupHotRepo(root, { other: otherSnapshotText(), mainSame: true })
    const result = checkRepository({ root: repo, base: baseSha, head: planHead, env: { GITHUB_EVENT_NAME: 'pull_request', PLAN_CHECK_HEAD_REF: 'plan/PT-tooling', PLAN_CHECK_BASE_REF: 'main' } }).result
    assert.equal(result.exitCode, EXIT_OK, result.errors.map((entry) => entry.message).join('; '))
    assert.deepEqual(hotCheck(result).warnings, [])
  })
})

test('rule 29 warns for an unreadable or invalid other Plan snapshot and does not fail', () => {
  withTemp((root) => {
    const { repo, baseSha, planHead } = setupHotRepo(root, { other: '{broken\n' })
    const result = checkRepository({ root: repo, base: baseSha, head: planHead, env: { GITHUB_EVENT_NAME: 'pull_request', PLAN_CHECK_HEAD_REF: 'plan/PT-tooling', PLAN_CHECK_BASE_REF: 'main' } }).result
    assert.equal(result.exitCode, EXIT_OK, result.errors.map((entry) => entry.message).join('; '))
    const warning = hotCheck(result).warnings.find((entry) => entry.code === 'other_plan_unreadable')
    assert.ok(warning)
    assert.match(warning.message, /"OT"/u)
  })
})

test('rule 29 warns when no other Plan branch is visible', () => {
  withTemp((root) => {
    const { repo, baseSha, planHead } = setupHotRepo(root)
    const result = checkRepository({ root: repo, base: baseSha, head: planHead, env: { GITHUB_EVENT_NAME: 'pull_request', PLAN_CHECK_HEAD_REF: 'plan/PT-tooling', PLAN_CHECK_BASE_REF: 'main' } }).result
    assert.equal(result.exitCode, EXIT_OK, result.errors.map((entry) => entry.message).join('; '))
    const warning = hotCheck(result).warnings.find((entry) => entry.code === 'no_other_plans')
    assert.ok(warning)
    assert.equal(warning.message, '规则 29：看不到其他 Plan 分支，没有比对热点文件')
  })
})

test('rules 28 and 29 stay silent when no hotspot file changes', () => {
  withTemp((root) => {
    const { repo, baseSha, planHead } = setupHotRepo(root, {
      planFiles: { 'src/app/change.ts': 'changed\n' },
      planTaskScope: ['src/app/'],
    })
    const result = checkRepository({ root: repo, base: baseSha, head: planHead, env: { GITHUB_EVENT_NAME: 'pull_request', PLAN_CHECK_HEAD_REF: 'plan/PT-tooling', PLAN_CHECK_BASE_REF: 'main' } }).result
    assert.equal(result.exitCode, EXIT_OK, result.errors.map((entry) => entry.message).join('; '))
    const hot = hotCheck(result)
    assert.deepEqual(hot.warnings, [])
    assert.deepEqual(hot.errors, [])
  })
})

test('sync PRs do not run rules 28 and 29', () => {
  const result = evaluatePlanCheck({
    prContext: true,
    eventName: 'pull_request',
    headBranch: 'sync/PT-20261231',
    baseBranch: 'plan/PT-tooling',
    changed: [HOT_PATH],
    allowMissingSnapshot: true,
  })
  assert.equal(result.exitCode, EXIT_OK)
  assert.deepEqual(errorRules(result).filter((rule) => rule === 28 || rule === 29), [])
})
