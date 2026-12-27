import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  ALLOW_MISSING_SNAPSHOT,
  BASE_REF_ENV,
  EXIT_OK,
  EXIT_RULE,
  EXIT_USAGE,
  HEAD_REF_ENV,
  MISSING_SNAPSHOT_WARNING,
  STALE_BASE_SNAPSHOT_WARNING,
  SYNC_WARNING,
  checkRepository,
  evaluatePlanCheck,
  isManagedChange,
} from '../../tools/plan/check.mjs'
import { PLAN_KEY_PATTERN } from '../../tools/plan/format.mjs'
import { finishChecksum, snapshotChecksum } from '../../tools/plan/snapshot.mjs'

/**
 * The `check:plan-check` gate: rule table, pure management/direction matrices,
 * real shallow-clone git scenarios, the hook's base resolution, shell-safety
 * of unusual branch names, and the bash KEY expression parity.
 */
const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
const CHECK = join(ROOT, 'tools', 'plan', 'check.mjs')
const PRE_PUSH = join(ROOT, '.githooks', 'pre-push')
const FIXTURE_TEXT = readFileSync(join(ROOT, 'tests', 'fixtures', 'plan', 'PT.lock.json'), 'utf8')
const FIXTURE = JSON.parse(FIXTURE_TEXT)
const ZERO = '0'.repeat(40)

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
  env.GIT_AUTHOR_NAME = 'Plan Check Guard'
  env.GIT_AUTHOR_EMAIL = 'plan-check@example.invalid'
  env.GIT_COMMITTER_NAME = 'Plan Check Guard'
  env.GIT_COMMITTER_EMAIL = 'plan-check@example.invalid'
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
  const root = mkdtempSync(join(tmpdir(), 'cowork-plan-check-'))
  try {
    return run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function baseInput(overrides = {}) {
  return {
    prContext: true,
    eventName: 'pull_request',
    headBranch: 'task/PT-1-x',
    baseBranch: 'plan/PT-tooling',
    changed: [],
    ...overrides,
  }
}

function check(overrides = {}) {
  return evaluatePlanCheck(baseInput(overrides))
}

function errorRules(result) {
  return result.errors.map((entry) => entry.rule)
}

function warningRules(result) {
  return result.warnings.map((entry) => entry.rule)
}

function validHead(overrides = {}) {
  return { headSnapshotExists: true, headSnapshot: FIXTURE, pathExists: () => true, ...overrides }
}

function invalidSnapshot() {
  return { ...FIXTURE, checksum: `sha256:${'0'.repeat(64)}` }
}

function completedFixtureText() {
  const snapshot = JSON.parse(FIXTURE_TEXT)
  const task = snapshot.tasks[0]
  const fields = { at: '2026-12-26T10:00:00.000Z', by: 'session', headSha: 'a'.repeat(40) }
  task.finish = { ...fields, checksum: finishChecksum(snapshot.key, task.key, fields) }
  return `${JSON.stringify(snapshot, null, 2)}\n`
}

function completeTargetAction(repo) {
  writeFileSync(join(repo, '.plan', 'PT.lock.json'), completedFixtureText())
  mkdirSync(join(repo, 'tools', 'plan'), { recursive: true })
  writeFileSync(join(repo, 'tools', 'plan', 'touch.txt'), 'task change\n')
}

// --- pure rule table -------------------------------------------------------

test('rule 1: unmanaged and non-PR runs pass without warnings', () => {
  for (const input of [
    baseInput({ headBranch: 'agent/topic', baseBranch: 'main', changed: ['src/a.ts'] }),
    { prContext: false, eventName: 'schedule', headBranch: 'task/PT-1-x', baseBranch: 'plan/PT-tooling', changed: ['.plan/PT.lock.json'] },
  ]) {
    const result = evaluatePlanCheck(input)
    assert.equal(result.ok, true)
    assert.equal(result.exitCode, EXIT_OK)
    assert.equal(result.managed, false)
    assert.deepEqual(result.warnings, [])
    assert.deepEqual(result.errors, [])
    assert.ok(result.notes.length > 0, 'an unmanaged pass states its reason')
  }
})

test('rule 2: managed PR missing head or base branch name fails with exit 2 and names the env variable', () => {
  const missingHead = evaluatePlanCheck(baseInput({ headBranch: undefined }))
  assert.equal(missingHead.exitCode, EXIT_USAGE)
  assert.equal(missingHead.ok, false)
  assert.deepEqual(errorRules(missingHead), [2])
  assert.deepEqual(missingHead.missingEnv, [HEAD_REF_ENV])
  assert.match(missingHead.errors[0].message, new RegExp(HEAD_REF_ENV, 'u'))
  const missingBase = evaluatePlanCheck(baseInput({ baseBranch: '' }))
  assert.equal(missingBase.exitCode, EXIT_USAGE)
  assert.deepEqual(missingBase.missingEnv, [BASE_REF_ENV])
  assert.match(missingBase.errors[0].message, new RegExp(BASE_REF_ENV, 'u'))
  const missingBoth = evaluatePlanCheck(baseInput({ headBranch: '', baseBranch: '' }))
  assert.equal(missingBoth.exitCode, EXIT_USAGE)
  assert.deepEqual(missingBoth.missingEnv, [HEAD_REF_ENV, BASE_REF_ENV])
})

test('rules 3, 4, and 5 accept the three correct directions', () => {
  const task = check()
  assert.equal(task.ok, true)
  assert.equal(task.key, 'PT')
  assert.equal(task.direction, 'task-to-plan')
  const plan = check({ headBranch: 'plan/PT-tooling', baseBranch: 'main' })
  assert.equal(plan.exitCode, EXIT_OK)
  assert.equal(plan.direction, 'plan-to-main')
  const sync = check({ headBranch: 'sync/PT-20261225' })
  assert.equal(sync.exitCode, EXIT_OK)
  assert.equal(sync.direction, 'sync-to-plan')
  assert.deepEqual(warningRules(sync), [5, 7])
  assert.ok(sync.warnings[0].message.includes(SYNC_WARNING))
})

test('rule 6: every other managed direction fails and names the correct direction', () => {
  const cases = [
    ['task/PT-1-x', 'main'],
    ['task/PT-1-x', 'plan/OTHER-y'],
    ['plan/PT-tooling', 'plan/PT-tooling'],
    ['plan/PT-tooling', 'plan/OTHER-y'],
    ['sync/PT-20261225', 'plan/OTHER-y'],
    ['agent/topic', 'plan/PT-tooling'],
    ['feed', 'plan/PT-tooling'],
    ['main', 'plan/PT-tooling'],
    ['task/PT-x', 'plan/PT-tooling'],
    ['plan/PT', 'main'],
    ['agent/topic', 'main', ['.plan/PT.lock.json']],
  ]
  for (const [headBranch, baseBranch, changed = []] of cases) {
    const result = check({ headBranch, baseBranch, changed })
    assert.equal(result.ok, false, `${headBranch} -> ${baseBranch} must fail`)
    assert.equal(result.exitCode, EXIT_RULE)
    assert.deepEqual(errorRules(result), [6], `${headBranch} -> ${baseBranch}`)
    assert.match(result.errors[0].message, /规则 6/u)
    assert.match(result.errors[0].message, /task\/<KEY>-<n>-<slug>/u)
  }
  const mismatch = check({ headBranch: 'task/PT-1-x', baseBranch: 'plan/OTHER-y' })
  assert.match(mismatch.errors[0].message, /KEY 不一致/u)
})

test('rule 7: missing snapshot passes with the named warning or fails when the constant tightens', () => {
  assert.equal(ALLOW_MISSING_SNAPSHOT, true, 'rule 7 is controlled by one named constant')
  const result = check()
  assert.equal(result.ok, true)
  assert.equal(result.exitCode, EXIT_OK)
  assert.deepEqual(warningRules(result), [7])
  assert.equal(result.warnings[0].message, MISSING_SNAPSHOT_WARNING)
  const tightened = check({ allowMissingSnapshot: false })
  assert.equal(tightened.exitCode, EXIT_RULE)
  assert.deepEqual(errorRules(tightened), [7])
})

test('rule 8: base snapshot deleted in head fails and cannot delete a snapshot', () => {
  const result = check({ baseSnapshotExists: true })
  assert.equal(result.exitCode, EXIT_RULE)
  assert.deepEqual(errorRules(result), [8])
  assert.match(result.errors[0].message, /不能删除快照/u)
})

test('rule 9: head snapshot is validated, warnings pass through, errors fail, and no remaining-rules warning stays', () => {
  const plan = { headBranch: 'plan/PT-tooling', baseBranch: 'main' }
  const completed = JSON.parse(completedFixtureText())
  for (const baseSnapshotExists of [false, true]) {
    const valid = check({ ...plan, ...validHead({ baseSnapshotExists, headSnapshot: completed }) })
    assert.equal(valid.exitCode, EXIT_OK)
    assert.equal(valid.warnings.some((entry) => entry.code === 'not_implemented'), false)
    assert.equal(valid.warnings.some((entry) => entry.message.includes('其余快照规则')), false)
    if (baseSnapshotExists) {
      assert.ok(valid.warnings.some((entry) => entry.message === STALE_BASE_SNAPSHOT_WARNING))
    }
  }
  const warned = check({ ...plan, ...validHead({ pathExists: () => false, headSnapshot: completed }) })
  assert.equal(warned.ok, true)
  assert.ok(warned.warnings.some((entry) => entry.rule === 9 && entry.code === 'path_missing'), 'validation warnings are preserved verbatim')
  const broken = check({ ...plan, ...validHead({ headSnapshot: invalidSnapshot() }) })
  assert.equal(broken.exitCode, EXIT_RULE)
  assert.deepEqual(errorRules(broken), [9])
  assert.match(broken.errors[0].message, /checksum_mismatch/u)
  const decodeFailure = check({
    ...plan,
    headSnapshotExists: true,
    headDecodeIssues: [{ severity: 'error', code: 'invalid_json', path: '$', message: 'bad json' }],
  })
  assert.equal(decodeFailure.exitCode, EXIT_RULE)
  assert.deepEqual(errorRules(decodeFailure), [9])
})

test('rule 10: other KEY snapshots and non-snapshot .plan files fail; the own snapshot path is allowed', () => {
  for (const changed of [['.plan/OTHER.lock.json'], ['.plan/notes.txt'], ['.plan/PT.lock.json.bak'], ['.plan/pt.lock.json'], ['.plan/sub/PT.lock.json']]) {
    const result = check({ changed, ...validHead() })
    assert.equal(result.exitCode, EXIT_RULE, changed.join(','))
    assert.deepEqual(errorRules(result), [10], changed.join(','))
    assert.match(result.errors[0].message, /规则 10/u)
  }
  const allowed = check({
    headBranch: 'plan/PT-tooling', baseBranch: 'main', changed: ['.plan/PT.lock.json'],
    ...validHead({ headSnapshot: JSON.parse(completedFixtureText()) }),
  })
  assert.equal(allowed.exitCode, EXIT_OK)
})

test('rules 3-10 each have a red counterexample', () => {
  const red = [
    [3, check({ headBranch: 'task/PT-1-x', baseBranch: 'plan/OTHER-y' })],
    [4, check({ headBranch: 'plan/PT-tooling', baseBranch: 'plan/PT-tooling' })],
    [5, check({ headBranch: 'sync/PT-20261225', baseBranch: 'plan/OTHER-y' })],
    [6, check({ headBranch: 'task/PT-1-x', baseBranch: 'main' })],
    [7, check({ allowMissingSnapshot: false })],
    [8, check({ baseSnapshotExists: true })],
    [9, check(validHead({ headSnapshot: invalidSnapshot() }))],
    [10, check({ changed: ['.plan/OTHER.lock.json'], ...validHead() })],
  ]
  for (const [rule, result] of red) {
    assert.equal(result.ok, false, `rule ${String(rule)} counterexample must be red`)
    assert.equal(result.exitCode, EXIT_RULE)
    assert.ok(result.errors.length > 0, `rule ${String(rule)} has an error`)
  }
  // Rules 3-5 reach rule 6 when their own direction shape is wrong.
  for (const rule of [3, 4, 5]) {
    const [expected, result] = red.find(([candidate]) => candidate === rule)
    assert.equal(expected, rule)
    assert.deepEqual(errorRules(result), [6], `rule ${String(rule)} red path goes through direction rule 6`)
  }
})

test('management matrix covers base plan, head plan/task/sync, other head, and .plan changes', () => {
  const bases = [['main', false], ['plan/PT-tooling', true]]
  const heads = [
    ['agent/topic', false],
    ['task/PT-1-x', true],
    ['plan/PT-other', true],
    ['sync/PT-20261225', true],
    ['main', false],
  ]
  const changes = [[[], false], [['.plan/PT.lock.json'], true]]
  for (const [baseBranch, baseManaged] of bases) {
    for (const [headBranch, headManaged] of heads) {
      for (const [changed, planManaged] of changes) {
        const expected = baseManaged || headManaged || planManaged
        const actual = isManagedChange({ baseBranch, headBranch, changed })
        assert.equal(actual.managed, expected, `${baseBranch} <- ${headBranch} changed=${changed.join(',') || 'none'}`)
        if (expected) assert.ok(actual.reasons.length > 0)
      }
    }
  }
  for (const input of [
    { baseBranch: 'plan/PT-tooling', headBranch: 'feed', changed: [] },
    { baseBranch: 'main', headBranch: 'plan/PT-other', changed: [] },
    { baseBranch: 'main', headBranch: 'task/PT-1-x', changed: [] },
    { baseBranch: 'main', headBranch: 'sync/PT-20261225', changed: [] },
    { baseBranch: 'main', headBranch: 'feed', changed: ['.plan/PT.lock.json'] },
  ]) {
    assert.equal(isManagedChange(input).managed, true, `single management condition: ${JSON.stringify(input)}`)
  }
})

test('branch direction matrix covers all head and base branch shapes', () => {
  const cases = [
    ['task/PT-1-x', 'plan/PT-tooling', 0, 'task-to-plan'],
    ['task/PT-1-x', 'plan/OTHER-y', 1, null],
    ['task/PT-1-x', 'main', 1, null],
    ['task/PT-1-x', 'agent/topic', 1, null],
    ['plan/PT-tooling', 'main', 0, 'plan-to-main'],
    ['plan/PT-tooling', 'plan/PT-tooling', 1, null],
    ['plan/PT-tooling', 'plan/OTHER-y', 1, null],
    ['plan/PT-tooling', 'agent/topic', 1, null],
    ['sync/PT-20261225', 'plan/PT-tooling', 0, 'sync-to-plan'],
    ['sync/PT-20261225', 'plan/OTHER-y', 1, null],
    ['sync/PT-20261225', 'main', 1, null],
    ['agent/topic', 'plan/PT-tooling', 1, null],
    ['main', 'plan/PT-tooling', 1, null],
    ['feed', 'plan/PT-tooling', 1, null],
    ['task/PT-1-x', 'plan/pt-1-x', 1, null],
    ['plan/PT-tooling', 'main', 0, 'plan-to-main'],
  ]
  for (const [headBranch, baseBranch, exitCode, direction] of cases) {
    const result = check({ headBranch, baseBranch })
    assert.equal(result.exitCode, exitCode, `${headBranch} -> ${baseBranch}`)
    assert.equal(result.direction, direction, `${headBranch} -> ${baseBranch}`)
    assert.equal(result.managed, true)
  }
  const unmanaged = check({ headBranch: 'feed', baseBranch: 'main' })
  assert.equal(unmanaged.exitCode, 0)
  assert.equal(unmanaged.managed, false)
})

test('Plan KEY format rejects hyphenated keys in branch direction and snapshot validation', () => {
  for (const [headBranch, baseBranch] of [
    ['task/PT-OPS-3-cleanup', 'plan/PT-tooling'],
    ['sync/PT-OPS-20261226', 'plan/PT-tooling'],
  ]) {
    const result = check({ headBranch, baseBranch })
    assert.equal(result.exitCode, EXIT_RULE, `${headBranch} -> ${baseBranch}`)
    assert.deepEqual(errorRules(result), [6], `${headBranch} -> ${baseBranch}`)
    assert.match(result.errors[0].message, /连字符|hyphen/u)
  }
  const badSnapshot = { ...FIXTURE, key: 'PT-OPS' }
  const result = check({ headBranch: 'plan/PT-tooling', baseBranch: 'main', ...validHead({ headSnapshot: badSnapshot }) })
  assert.equal(result.exitCode, EXIT_RULE)
  assert.ok(errorRules(result).length > 0 && errorRules(result).every((rule) => rule === 9))
  assert.ok(result.errors.some((entry) => entry.code === 'invalid_plan_key'))
  assert.ok(result.errors.some((entry) => /连字符|hyphen/u.test(entry.message)))
  const good = check({ headBranch: 'plan/PT_OPS-tooling', baseBranch: 'main' })
  assert.equal(good.exitCode, EXIT_OK)
  assert.equal(good.direction, 'plan-to-main')
  assert.equal(good.key, 'PT_OPS')
})

// --- real git shallow-clone scenarios --------------------------------------

function runCheck(cwd, args, env = {}) {
  return spawnSync(process.execPath, [CHECK, '--root', cwd, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...GIT_ENV, ...env },
    timeout: 60_000,
  })
}

function prEnv(headBranch, baseBranch) {
  return {
    GITHUB_EVENT_NAME: 'pull_request',
    [HEAD_REF_ENV]: headBranch,
    [BASE_REF_ENV]: baseBranch,
  }
}

function makeShallowScenario({ root, baseSnapshot = true, baseSetup, action }) {
  const repo = join(root, 'repo')
  mkdirSync(repo, { recursive: true })
  git(['init', '-q', '-b', 'main'], repo)
  writeFileSync(join(repo, 'README.md'), '# fixture\n')
  if (baseSnapshot) {
    mkdirSync(join(repo, '.plan'), { recursive: true })
    writeFileSync(join(repo, '.plan', 'PT.lock.json'), FIXTURE_TEXT)
  }
  if (baseSetup !== undefined) baseSetup(repo)
  git(['add', '.'], repo)
  git(['commit', '-q', '-m', 'base'], repo)
  git(['checkout', '-q', '-b', 'plan/PT-tooling'], repo)
  git(['checkout', '-q', '-b', 'task/PT-1-x'], repo)
  action(repo)
  git(['add', '-A'], repo)
  git(['commit', '-q', '-m', 'task'], repo)
  git(['checkout', '-q', 'plan/PT-tooling'], repo)
  git(['merge', '-q', '--no-ff', '-m', 'merge task', 'task/PT-1-x'], repo)
  const clone = join(root, 'clone')
  const cloned = git(['clone', '-q', '--depth', '2', '--branch', 'plan/PT-tooling', pathToFileURL(repo).href, clone], root, { allowFail: true })
  assert.equal(cloned.status, 0, cloned.stderr)
  return clone
}

test('real git: shallow clone with a merge commit passes when the snapshot validates', () => {
  withTemp((root) => {
    const clone = makeShallowScenario({ root, action: completeTargetAction })
    assert.equal(git(['rev-parse', '--is-shallow-repository'], clone).stdout.trim(), 'true')
    const result = runCheck(clone, ['--base', 'HEAD^1', '--json'], prEnv('task/PT-1-x', 'plan/PT-tooling'))
    assert.equal(result.status, 0, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.ok, true)
    assert.equal(report.managed, true)
    assert.equal(report.direction, 'task-to-plan')
    assert.equal(report.taskKey, 'PT1')
    assert.equal(report.base, git(['rev-parse', 'HEAD^1'], clone).stdout.trim())
    assert.equal(report.head, git(['rev-parse', 'HEAD'], clone).stdout.trim())
    assert.ok(report.changed.includes('tools/plan/touch.txt'))
    assert.equal(report.warnings.some((entry) => entry.code === 'not_implemented'), false)
    assert.equal(report.warnings.some((entry) => entry.message.includes('其余快照规则')), false)
    assert.equal(report.warnings.some((entry) => entry.rule === 7), false, 'an existing snapshot never gets the rule 7 warning')
  })
})

test('real git: an isolated repository without a snapshot passes with the rule 7 warning', () => {
  withTemp((root) => {
    const clone = makeShallowScenario({
      root,
      baseSnapshot: false,
      action: (repo) => writeFileSync(join(repo, 'README.md'), '# changed\n'),
    })
    const result = runCheck(clone, ['--base', 'HEAD^1', '--json'], prEnv('task/PT-1-x', 'plan/PT-tooling'))
    assert.equal(result.status, 0, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.ok, true)
    assert.deepEqual(report.warnings.map((entry) => entry.rule), [7])
    assert.equal(report.warnings[0].message, MISSING_SNAPSHOT_WARNING)
  })
})

test('real git: tightened rule 7 still validates an existing snapshot and fails without one', () => {
  withTemp((root) => {
    const clone = makeShallowScenario({ root, action: completeTargetAction })
    const present = checkRepository({
      root: clone,
      base: 'HEAD^1',
      env: prEnv('task/PT-1-x', 'plan/PT-tooling'),
      allowMissingSnapshot: false,
    })
    assert.equal(present.result.exitCode, EXIT_OK)
    assert.equal(present.result.warnings.some((entry) => entry.rule === 7), false)
    assert.ok(present.result.warnings.some((entry) => entry.rule === 9))
  })
  withTemp((root) => {
    const clone = makeShallowScenario({
      root,
      baseSnapshot: false,
      action: (repo) => writeFileSync(join(repo, 'README.md'), '# changed\n'),
    })
    const absent = checkRepository({
      root: clone,
      base: 'HEAD^1',
      env: prEnv('task/PT-1-x', 'plan/PT-tooling'),
      allowMissingSnapshot: false,
    })
    assert.equal(absent.result.exitCode, EXIT_RULE)
    assert.deepEqual(absent.result.errors.map((entry) => entry.rule), [7])
  })
})

test('real git: a submodule ignored by configuration under .plan/ still fails rule 10 in a shallow clone', () => {
  withTemp((root) => {
    const sub = join(root, 'sub')
    mkdirSync(sub)
    git(['init', '-q', '-b', 'main'], sub)
    writeFileSync(join(sub, 'sub.txt'), 'sub\n')
    git(['add', '.'], sub)
    git(['commit', '-q', '-m', 'sub'], sub)
    const clone = makeShallowScenario({
      root,
      baseSnapshot: false,
      action: (repo) => {
        mkdirSync(join(repo, '.plan'), { recursive: true })
        git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, '.plan/sample'], repo)
        git(['config', '-f', '.gitmodules', 'submodule..plan/sample.ignore', 'all'], repo)
      },
    })
    const result = runCheck(clone, ['--base', 'HEAD^1', '--json'], prEnv('task/PT-1-x', 'plan/PT-tooling'))
    assert.equal(result.status, 1, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.deepEqual(report.errors.map((entry) => entry.rule), [10])
    assert.ok(report.changed.includes('.plan/sample'), 'the ignored gitlink must stay in the changed path list')
  })
})

test('real git: deleting the snapshot in a merge commit fails rule 8', () => {
  withTemp((root) => {
    const clone = makeShallowScenario({
      root,
      action: (repo) => rmSync(join(repo, '.plan', 'PT.lock.json')),
    })
    const result = runCheck(clone, ['--base', 'HEAD^1', '--json'], prEnv('task/PT-1-x', 'plan/PT-tooling'))
    assert.equal(result.status, 1)
    const report = JSON.parse(result.stdout)
    assert.deepEqual(report.errors.map((entry) => entry.rule), [8])
    assert.match(report.errors[0].message, /不能删除快照/u)
  })
})

test('real git: renaming the snapshot out of place is caught as both rule 10 and rule 8 failures', () => {
  withTemp((root) => {
    const clone = makeShallowScenario({
      root,
      action: (repo) => {
        const source = join(repo, '.plan', 'PT.lock.json')
        const target = join(repo, '.plan', 'OTHER.lock.json')
        writeFileSync(target, readFileSync(source, 'utf8'))
        rmSync(source)
      },
    })
    const renamed = runCheck(clone, ['--base', 'HEAD^1', '--json'], prEnv('task/PT-1-x', 'plan/PT-tooling'))
    assert.equal(renamed.status, 1)
    assert.deepEqual(JSON.parse(renamed.stdout).errors.map((entry) => entry.rule), [10])
  })
  withTemp((root) => {
    const clone = makeShallowScenario({
      root,
      action: (repo) => {
        const source = join(repo, '.plan', 'PT.lock.json')
        writeFileSync(join(repo, 'PT.snapshot'), readFileSync(source, 'utf8'))
        rmSync(source)
      },
    })
    const moved = runCheck(clone, ['--base', 'HEAD^1', '--json'], prEnv('task/PT-1-x', 'plan/PT-tooling'))
    assert.equal(moved.status, 1)
    assert.deepEqual(JSON.parse(moved.stdout).errors.map((entry) => entry.rule), [8])
  })
})

test('real git: another KEY snapshot in the merge diff fails rule 10', () => {
  withTemp((root) => {
    const clone = makeShallowScenario({
      root,
      action: (repo) => writeFileSync(join(repo, '.plan', 'OTHER.lock.json'), FIXTURE_TEXT),
    })
    const result = runCheck(clone, ['--base', 'HEAD^1', '--json'], prEnv('task/PT-1-x', 'plan/PT-tooling'))
    assert.equal(result.status, 1)
    assert.deepEqual(JSON.parse(result.stdout).errors.map((entry) => entry.rule), [10])
  })
})

test('real git: moving another KEY snapshot out of .plan/ fails rule 10 and names the old path', () => {
  withTemp((root) => {
    const clone = makeShallowScenario({
      root,
      baseSetup: (repo) => {
        mkdirSync(join(repo, '.plan'), { recursive: true })
        writeFileSync(join(repo, '.plan', 'OTHER.lock.json'), FIXTURE_TEXT)
      },
      action: (repo) => {
        const source = join(repo, '.plan', 'OTHER.lock.json')
        writeFileSync(join(repo, 'OTHER.snapshot'), readFileSync(source, 'utf8'))
        rmSync(source)
      },
    })
    const result = runCheck(clone, ['--base', 'HEAD^1', '--json'], prEnv('task/PT-1-x', 'plan/PT-tooling'))
    assert.equal(result.status, 1, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.deepEqual(report.errors.map((entry) => entry.rule), [10])
    assert.match(report.errors[0].message, /\.plan\/OTHER\.lock\.json/u)
  })
})

test('local PR comparison uses the merge base when the Plan branch advanced after the Task branch cut', () => {
  withTemp((root) => {
    const repo = join(root, 'repo')
    mkdirSync(repo)
    git(['init', '-q', '-b', 'main'], repo)
    writeFileSync(join(repo, 'README.md'), '# fixture\n')
    git(['add', '.'], repo)
    git(['commit', '-q', '-m', 'base'], repo)
    git(['checkout', '-q', '-b', 'plan/PT-tooling'], repo)
    const base = JSON.parse(FIXTURE_TEXT)
    const tasks = base.tasks.map((entry) => ({ ...entry, finish: null }))
    const snapshotText = (items) => {
      const body = { ...base, tasks: items }
      delete body.checksum
      return `${JSON.stringify({ ...body, checksum: snapshotChecksum(body) }, null, 2)}\n`
    }
    const finish = (taskKey, at) => {
      const fields = { at, by: 'session', headSha: 'a'.repeat(40) }
      return { ...fields, checksum: finishChecksum('PT', taskKey, fields) }
    }
    mkdirSync(join(repo, '.plan'), { recursive: true })
    writeFileSync(join(repo, '.plan', 'PT.lock.json'), snapshotText(tasks))
    git(['add', '.'], repo)
    git(['commit', '-q', '-m', 'plan base'], repo)
    const forkPoint = git(['rev-parse', 'HEAD'], repo).stdout.trim()
    git(['checkout', '-q', '-b', 'task/PT-1-x'], repo)
    const taskHead = tasks.map((entry, index) => (
      index === 0 ? { ...entry, finish: finish('PT1', '2026-12-26T10:00:00.000Z') } : entry
    ))
    writeFileSync(join(repo, '.plan', 'PT.lock.json'), snapshotText(taskHead))
    mkdirSync(join(repo, 'tools', 'plan'), { recursive: true })
    writeFileSync(join(repo, 'tools', 'plan', 'touch.txt'), 'task change\n')
    git(['add', '.'], repo)
    git(['commit', '-q', '-m', 'task change'], repo)
    git(['checkout', '-q', 'plan/PT-tooling'], repo)
    const advanced = tasks.map((entry, index) => (
      index === 1 ? { ...entry, finish: finish('PT2', '2026-12-27T10:00:00.000Z') } : entry
    ))
    writeFileSync(join(repo, '.plan', 'PT.lock.json'), snapshotText(advanced))
    git(['add', '.'], repo)
    git(['commit', '-q', '-m', 'plan advanced'], repo)
    git(['checkout', '-q', 'task/PT-1-x'], repo)
    const result = runCheck(repo, ['--base', 'plan/PT-tooling', '--json'], {
      [HEAD_REF_ENV]: 'task/PT-1-x',
      [BASE_REF_ENV]: 'plan/PT-tooling',
    })
    assert.equal(result.status, 0, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.ok, true)
    assert.equal(report.base, forkPoint)
    assert.deepEqual(report.errors, [])
  })
})

test('local PR comparison exits 2 without a unique merge base', () => {
  withTemp((root) => {
    const repo = join(root, 'repo')
    mkdirSync(repo)
    git(['init', '-q', '-b', 'main'], repo)
    writeFileSync(join(repo, 'README.md'), '# fixture\n')
    git(['add', '.'], repo)
    git(['commit', '-q', '-m', 'base'], repo)
    const base = git(['rev-parse', 'HEAD'], repo).stdout.trim()
    const tree = git(['rev-parse', `${base}^{tree}`], repo).stdout.trim()
    const orphan = git(['commit-tree', tree, '-m', 'orphan'], repo).stdout.trim()
    const localEnv = { [HEAD_REF_ENV]: 'task/PT-1-x', [BASE_REF_ENV]: 'plan/PT-tooling' }
    const none = runCheck(repo, ['--base', base, '--head', orphan, '--json'], localEnv)
    assert.equal(none.status, EXIT_USAGE, none.stderr)
    assert.match(none.stderr, /合并基/u)
    const x1 = git(['commit-tree', tree, '-p', base, '-m', 'x1'], repo).stdout.trim()
    const y1 = git(['commit-tree', tree, '-p', base, '-m', 'y1'], repo).stdout.trim()
    const x2 = git(['commit-tree', tree, '-p', x1, '-p', y1, '-m', 'x2'], repo).stdout.trim()
    const y2 = git(['commit-tree', tree, '-p', y1, '-p', x1, '-m', 'y2'], repo).stdout.trim()
    const many = runCheck(repo, ['--base', x2, '--head', y2, '--json'], localEnv)
    assert.equal(many.status, EXIT_USAGE, many.stderr)
    assert.match(many.stderr, /多个合并基/u)
  })
})

test('CLI exits 2 for a missing --base and for a git error, and passes an unmanaged non-PR run', () => {
  withTemp((root) => {
    const repo = join(root, 'repo')
    mkdirSync(repo)
    git(['init', '-q', '-b', 'main'], repo)
    writeFileSync(join(repo, 'README.md'), '# fixture\n')
    git(['add', '.'], repo)
    git(['commit', '-q', '-m', 'base'], repo)
    const missing = runCheck(repo, [], prEnv('task/PT-1-x', 'plan/PT-tooling'))
    assert.equal(missing.status, EXIT_USAGE)
    assert.match(missing.stderr, /--base is required/u)
    const badRef = runCheck(repo, ['--base', 'no-such-ref'], prEnv('task/PT-1-x', 'plan/PT-tooling'))
    assert.equal(badRef.status, EXIT_USAGE)
    const nonPr = runCheck(repo, ['--base', 'HEAD'], { GITHUB_EVENT_NAME: 'schedule' })
    assert.equal(nonPr.status, 0)
    assert.match(nonPr.stdout, /没有 PR 上下文/u)
  })
})

// --- pre-push hook ----------------------------------------------------------

function setupPrePushFixture(root) {
  const remote = join(root, 'remote.git')
  const repo = join(root, 'repo')
  mkdirSync(repo, { recursive: true })
  git(['init', '--quiet', '--bare', '--initial-branch=main', remote], root)
  git(['init', '--quiet', '-b', 'main', repo], root)
  writeFileSync(join(repo, 'package.json'), `${JSON.stringify({
    name: 'plan-check-hook-fixture',
    private: true,
    scripts: { gates: 'node record-gates.mjs' },
  }, null, 2)}\n`)
  writeFileSync(join(repo, 'record-gates.mjs'), [
    "import { appendFileSync } from 'node:fs'",
    "import { execFileSync } from 'node:child_process'",
    'const args = process.argv.slice(2)',
    "const i = args.indexOf('--base')",
    'const base = args[i + 1]',
    "const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()",
    "const baseSha = execFileSync('git', ['rev-parse', '--verify', `${base}^{commit}`], { encoding: 'utf8' }).trim()",
    "const headRef = process.env.PLAN_CHECK_HEAD_REF ?? null",
    "const baseRef = process.env.PLAN_CHECK_BASE_REF ?? null",
    'appendFileSync(process.env.GATE_LOG, `${JSON.stringify({ args, base, head, baseSha, headRef, baseRef })}\\n`)',
    "process.exit(Number(process.env.GATE_EXIT ?? 0))",
    '',
  ].join('\n'))
  writeFileSync(join(repo, 'README.md'), '# fixture\n')
  mkdirSync(join(repo, '.githooks'), { recursive: true })
  copyFileSync(PRE_PUSH, join(repo, '.githooks', 'pre-push'))
  chmodSync(join(repo, '.githooks', 'pre-push'), 0o755)
  git(['add', '.'], repo)
  git(['commit', '-q', '-m', 'base'], repo)
  git(['remote', 'add', 'origin', remote], repo)
  git(['push', '-q', '--set-upstream', 'origin', 'main'], repo)
  git(['branch', 'plan/PT-tooling'], repo)
  git(['push', '-q', 'origin', 'plan/PT-tooling'], repo)
  git(['fetch', '-q', 'origin'], repo)
  git(['config', 'core.hooksPath', '.githooks'], repo)
  return { root, repo, remote, log: join(root, 'gates.log') }
}

function readLog(logPath) {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

function clearLog(logPath) {
  rmSync(logPath, { force: true })
}

function push(repo, args, log, extraEnv = {}) {
  return git(['push', ...args], repo, {
    allowFail: true,
    env: { ...GIT_ENV, GATE_LOG: log, ...extraEnv },
  })
}

function pushWithoutHook(repo, args) {
  return git(['-c', 'core.hooksPath=/dev/null', 'push', ...args], repo)
}

function commitFile(repo, name, content = 'change\n') {
  writeFileSync(join(repo, name), content)
  git(['add', name], repo)
  git(['commit', '-q', '-m', `change ${name}`], repo)
}

function setupRealCheckFixture(root) {
  const remote = join(root, 'remote.git')
  const repo = join(root, 'repo')
  mkdirSync(repo, { recursive: true })
  git(['init', '--quiet', '--bare', '--initial-branch=main', remote], root)
  git(['init', '--quiet', '-b', 'main', repo], root)
  writeFileSync(join(repo, 'package.json'), `${JSON.stringify({
    name: 'plan-check-real-hook-fixture',
    private: true,
    scripts: { gates: 'node run-check.mjs' },
  }, null, 2)}\n`)
  writeFileSync(join(repo, 'run-check.mjs'), [
    "import { spawnSync } from 'node:child_process'",
    'const args = process.argv.slice(2)',
    "const base = args[args.indexOf('--base') + 1]",
    `const result = spawnSync(process.execPath, [${JSON.stringify(CHECK)}, '--root', process.cwd(), '--base', base], { stdio: 'inherit', env: process.env })`,
    'process.exit(result.status ?? 1)',
    '',
  ].join('\n'))
  writeFileSync(join(repo, 'README.md'), '# fixture\n')
  mkdirSync(join(repo, '.githooks'), { recursive: true })
  copyFileSync(PRE_PUSH, join(repo, '.githooks', 'pre-push'))
  chmodSync(join(repo, '.githooks', 'pre-push'), 0o755)
  git(['add', '.'], repo)
  git(['commit', '-q', '-m', 'base'], repo)
  git(['checkout', '-q', '-b', 'plan/PT-tooling'], repo)
  mkdirSync(join(repo, '.plan'), { recursive: true })
  writeFileSync(join(repo, '.plan', 'PT.lock.json'), FIXTURE_TEXT)
  git(['add', '.plan/PT.lock.json'], repo)
  git(['commit', '-q', '-m', 'plan snapshot'], repo)
  git(['remote', 'add', 'origin', remote], repo)
  git(['push', '-q', '--set-upstream', 'origin', 'main'], repo)
  git(['push', '-q', 'origin', 'plan/PT-tooling'], repo)
  git(['fetch', '-q', 'origin'], repo)
  git(['config', 'core.hooksPath', '.githooks'], repo)
  return { repo, remote }
}

test('pre-push: task/* uses the unique origin/plan/<KEY>-* on first push and with an upstream', () => {
  withTemp((root) => {
    const fixture = setupPrePushFixture(root)
    const planSha = git(['rev-parse', 'refs/remotes/origin/plan/PT-tooling'], fixture.repo).stdout.trim()
    git(['checkout', '-q', '-b', 'task/PT-1-x'], fixture.repo)
    commitFile(fixture.repo, 'one.txt')
    const firstHead = git(['rev-parse', 'HEAD'], fixture.repo).stdout.trim()
    const first = push(fixture.repo, ['origin', 'task/PT-1-x'], fixture.log)
    assert.equal(first.status, 0, `${first.stdout}${first.stderr}`)
    assert.deepEqual(readLog(fixture.log), [{
      args: ['quick', '--affected', '--base', 'refs/remotes/origin/plan/PT-tooling'],
      base: 'refs/remotes/origin/plan/PT-tooling',
      head: firstHead,
      baseSha: planSha,
      headRef: 'task/PT-1-x',
      baseRef: 'plan/PT-tooling',
    }])
    clearLog(fixture.log)
    git(['branch', '--set-upstream-to=origin/task/PT-1-x'], fixture.repo)
    commitFile(fixture.repo, 'two.txt')
    const secondHead = git(['rev-parse', 'HEAD'], fixture.repo).stdout.trim()
    const second = push(fixture.repo, ['origin', 'task/PT-1-x'], fixture.log)
    assert.equal(second.status, 0, `${second.stdout}${second.stderr}`)
    const entries = readLog(fixture.log)
    assert.equal(entries.length, 1)
    assert.equal(entries[0].base, 'refs/remotes/origin/plan/PT-tooling')
    assert.equal(entries[0].baseSha, planSha)
    assert.equal(entries[0].head, secondHead)
  })
})

test('pre-push: task/*, sync/* and snapshot/* set PLAN_CHECK vars while plan/* and agent/* clear caller values', () => {
  withTemp((root) => {
    const fixture = setupPrePushFixture(root)
    const stale = { PLAN_CHECK_HEAD_REF: 'stale/head', PLAN_CHECK_BASE_REF: 'stale/base' }
    git(['checkout', '-q', '-b', 'task/PT-1-x', 'plan/PT-tooling'], fixture.repo)
    commitFile(fixture.repo, 'task.txt')
    const taskPush = push(fixture.repo, ['origin', 'task/PT-1-x'], fixture.log, stale)
    assert.equal(taskPush.status, 0, `${taskPush.stdout}${taskPush.stderr}`)
    const taskEntry = readLog(fixture.log)[0]
    assert.equal(taskEntry.headRef, 'task/PT-1-x')
    assert.equal(taskEntry.baseRef, 'plan/PT-tooling')
    clearLog(fixture.log)

    git(['checkout', '-q', '-b', 'sync/PT-20261231', 'plan/PT-tooling'], fixture.repo)
    commitFile(fixture.repo, 'sync.txt')
    const syncPush = push(fixture.repo, ['origin', 'sync/PT-20261231'], fixture.log, stale)
    assert.equal(syncPush.status, 0, `${syncPush.stdout}${syncPush.stderr}`)
    const syncEntry = readLog(fixture.log)[0]
    assert.equal(syncEntry.headRef, 'sync/PT-20261231')
    assert.equal(syncEntry.baseRef, 'plan/PT-tooling')
    clearLog(fixture.log)

    git(['checkout', '-q', '-b', 'snapshot/PT-20261226', 'plan/PT-tooling'], fixture.repo)
    commitFile(fixture.repo, 'snapshot.txt')
    const snapshotPush = push(fixture.repo, ['origin', 'snapshot/PT-20261226'], fixture.log, stale)
    assert.equal(snapshotPush.status, 0, `${snapshotPush.stdout}${snapshotPush.stderr}`)
    const snapshotEntry = readLog(fixture.log)[0]
    assert.equal(snapshotEntry.headRef, 'snapshot/PT-20261226')
    assert.equal(snapshotEntry.baseRef, 'plan/PT-tooling')
    assert.equal(snapshotEntry.base, 'refs/remotes/origin/plan/PT-tooling')
    clearLog(fixture.log)

    git(['checkout', '-q', '-b', 'plan/PT-new', 'main'], fixture.repo)
    commitFile(fixture.repo, 'plan.txt')
    const planPush = push(fixture.repo, ['origin', 'plan/PT-new'], fixture.log, stale)
    assert.equal(planPush.status, 0, `${planPush.stdout}${planPush.stderr}`)
    const planEntry = readLog(fixture.log)[0]
    assert.equal(planEntry.headRef, null)
    assert.equal(planEntry.baseRef, null)
    clearLog(fixture.log)

    git(['checkout', '-q', '-b', 'agent/topic', 'main'], fixture.repo)
    commitFile(fixture.repo, 'agent.txt')
    const agentPush = push(fixture.repo, ['origin', 'agent/topic'], fixture.log, stale)
    assert.equal(agentPush.status, 0, `${agentPush.stdout}${agentPush.stderr}`)
    const agentEntry = readLog(fixture.log)[0]
    assert.equal(agentEntry.headRef, null)
    assert.equal(agentEntry.baseRef, null)
  })
})

test('pre-push: two managed refs each receive their own PLAN_CHECK values', () => {
  withTemp((root) => {
    const fixture = setupPrePushFixture(root)
    git(['checkout', '-q', '-b', 'task/PT-1-x', 'plan/PT-tooling'], fixture.repo)
    commitFile(fixture.repo, 'shared.txt')
    const head = git(['rev-parse', 'HEAD'], fixture.repo).stdout.trim()
    git(['branch', 'sync/PT-20261231'], fixture.repo)
    git(['branch', 'snapshot/PT-20261226-2'], fixture.repo)
    const both = push(fixture.repo, [
      'origin', 'task/PT-1-x', 'sync/PT-20261231', 'snapshot/PT-20261226-2',
    ], fixture.log)
    assert.equal(both.status, 0, `${both.stdout}${both.stderr}`)
    const entries = readLog(fixture.log)
    assert.equal(entries.length, 3)
    assert.deepEqual(
      entries.map((entry) => [entry.headRef, entry.baseRef]).sort(),
      [
        ['snapshot/PT-20261226-2', 'plan/PT-tooling'],
        ['sync/PT-20261231', 'plan/PT-tooling'],
        ['task/PT-1-x', 'plan/PT-tooling'],
      ].sort(),
    )
    assert.ok(entries.every((entry) => entry.head === head))
  })
})

test('pre-push: special branch characters are passed as env values without executing', () => {
  withTemp((root) => {
    const fixture = setupPrePushFixture(root)
    const marker = join(fixture.repo, 'pwned')
    const branch = 'task/PT-1-$(touch${IFS}pwned)'
    git(['checkout', '-q', '-b', branch, 'plan/PT-tooling'], fixture.repo)
    commitFile(fixture.repo, 'special.txt')
    const pushed = push(fixture.repo, ['origin', branch], fixture.log)
    assert.equal(pushed.status, 0, `${pushed.stdout}${pushed.stderr}`)
    assert.equal(existsSync(marker), false, 'the crafted branch name must not execute a command')
    const entry = readLog(fixture.log)[0]
    assert.equal(entry.headRef, branch)
    assert.equal(entry.baseRef, 'plan/PT-tooling')
  })
})

test('pre-push end to end blocks an out-of-scope Task push and allows a compliant one', () => {
  withTemp((root) => {
    const { repo, remote } = setupRealCheckFixture(root)
    git(['checkout', '-q', '-b', 'task/PT-1-bad', 'plan/PT-tooling'], repo)
    writeFileSync(join(repo, '.plan', 'PT.lock.json'), completedFixtureText())
    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'src', 'other.ts'), 'outside scope\n')
    git(['add', '-A'], repo)
    git(['commit', '-q', '-m', 'bad task'], repo)
    const blocked = push(repo, ['origin', 'task/PT-1-bad'], join(root, 'gates.log'))
    assert.notEqual(blocked.status, 0)
    assert.match(`${blocked.stdout}${blocked.stderr}`, /规则 15/u)
    const remoteRef = git(['--git-dir', remote, 'rev-parse', '--verify', 'refs/heads/task/PT-1-bad'], root, { allowFail: true })
    assert.notEqual(remoteRef.status, 0)
  })
  withTemp((root) => {
    const { repo, remote } = setupRealCheckFixture(root)
    git(['checkout', '-q', '-b', 'task/PT-1-good', 'plan/PT-tooling'], repo)
    writeFileSync(join(repo, '.plan', 'PT.lock.json'), completedFixtureText())
    mkdirSync(join(repo, 'tools', 'plan'), { recursive: true })
    writeFileSync(join(repo, 'tools', 'plan', 'ok.txt'), 'in scope\n')
    git(['add', '-A'], repo)
    git(['commit', '-q', '-m', 'good task'], repo)
    const head = git(['rev-parse', 'HEAD'], repo).stdout.trim()
    const pushed = push(repo, ['origin', 'task/PT-1-good'], join(root, 'gates.log'))
    assert.equal(pushed.status, 0, `${pushed.stdout}${pushed.stderr}`)
    const remoteRef = git(['--git-dir', remote, 'rev-parse', '--verify', 'refs/heads/task/PT-1-good'], root).stdout.trim()
    assert.equal(remoteRef, head)
  })
})

test('pre-push: task/* fails with git fetch origin when no or multiple plan branches match', () => {
  withTemp((root) => {
    const fixture = setupPrePushFixture(root)
    git(['checkout', '-q', '-b', 'task/NO-1-x'], fixture.repo)
    commitFile(fixture.repo, 'no.txt')
    const missing = push(fixture.repo, ['origin', 'task/NO-1-x'], fixture.log)
    assert.notEqual(missing.status, 0)
    assert.match(`${missing.stdout}${missing.stderr}`, /git fetch origin/u)
    assert.deepEqual(readLog(fixture.log), [])
    assert.notEqual(git(['--git-dir', fixture.remote, 'rev-parse', '--verify', 'refs/heads/task/NO-1-x'], root, { allowFail: true }).status, 0)
  })
  withTemp((root) => {
    const fixture = setupPrePushFixture(root)
    for (const name of ['plan/PT-one', 'plan/PT-two']) {
      git(['branch', name], fixture.repo)
      pushWithoutHook(fixture.repo, ['-q', 'origin', name])
    }
    git(['fetch', '-q', 'origin'], fixture.repo)
    git(['checkout', '-q', '-b', 'task/PT-1-x'], fixture.repo)
    commitFile(fixture.repo, 'many.txt')
    const many = push(fixture.repo, ['origin', 'task/PT-1-x'], fixture.log)
    assert.notEqual(many.status, 0)
    assert.match(`${many.stdout}${many.stderr}`, /multiple origin\/plan\/PT-\*/u)
    assert.match(`${many.stdout}${many.stderr}`, /git fetch origin/u)
    assert.deepEqual(readLog(fixture.log), [])
  })
})

test('pre-push: plan/* uses origin/main, agent/* keeps the upstream-or-origin/main behavior', () => {
  withTemp((root) => {
    const fixture = setupPrePushFixture(root)
    git(['checkout', '-q', '-b', 'plan/PT-new'], fixture.repo)
    commitFile(fixture.repo, 'plan.txt')
    const planHead = git(['rev-parse', 'HEAD'], fixture.repo).stdout.trim()
    const mainSha = git(['rev-parse', 'origin/main'], fixture.repo).stdout.trim()
    const planPush = push(fixture.repo, ['origin', 'plan/PT-new'], fixture.log)
    assert.equal(planPush.status, 0, `${planPush.stdout}${planPush.stderr}`)
    assert.deepEqual(readLog(fixture.log).map((entry) => [entry.base, entry.head, entry.baseSha]), [['origin/main', planHead, mainSha]])
    clearLog(fixture.log)
    git(['checkout', '-q', '-b', 'agent/topic'], fixture.repo)
    commitFile(fixture.repo, 'agent.txt')
    git(['checkout', '-q', 'main'], fixture.repo)
    const mainHead = git(['rev-parse', 'HEAD'], fixture.repo).stdout.trim()
    const agentPush = push(fixture.repo, ['origin', 'agent/topic'], fixture.log)
    assert.equal(agentPush.status, 0, `${agentPush.stdout}${agentPush.stderr}`)
    const entries = readLog(fixture.log)
    assert.equal(entries.length, 1)
    assert.equal(entries[0].base, 'origin/main')
    assert.equal(entries[0].baseSha, mainSha)
    assert.equal(entries[0].head, mainHead, 'a non-current agent/* push keeps the original current-checkout behavior')
  })
})

test('pre-push: managed refs must all be at HEAD and are validated before any gate runs', () => {
  withTemp((root) => {
    const fixture = setupPrePushFixture(root)
    git(['checkout', '-q', '-b', 'task/PT-1-x'], fixture.repo)
    commitFile(fixture.repo, 'task.txt')
    const taskHead = git(['rev-parse', 'HEAD'], fixture.repo).stdout.trim()
    git(['checkout', '-q', '-b', 'plan/PT-new'], fixture.repo)
    commitFile(fixture.repo, 'plan.txt')
    const planHead = git(['rev-parse', 'HEAD'], fixture.repo).stdout.trim()
    assert.notEqual(taskHead, planHead)
    const mismatch = push(fixture.repo, ['origin', 'task/PT-1-x', 'plan/PT-new'], fixture.log)
    assert.notEqual(mismatch.status, 0)
    assert.match(`${mismatch.stdout}${mismatch.stderr}`, /先检出这个分支，再单独推送/u)
    assert.deepEqual(readLog(fixture.log), [], 'no gate runs when any managed ref is not the current checkout')
    for (const ref of ['refs/heads/task/PT-1-x', 'refs/heads/plan/PT-new']) {
      assert.notEqual(git(['--git-dir', fixture.remote, 'rev-parse', '--verify', ref], root, { allowFail: true }).status, 0)
    }
  })
})

test('pre-push: two managed refs at the same HEAD are both checked; deleting skips the check', () => {
  withTemp((root) => {
    const fixture = setupPrePushFixture(root)
    const planSha = git(['rev-parse', 'refs/remotes/origin/plan/PT-tooling'], fixture.repo).stdout.trim()
    const mainSha = git(['rev-parse', 'origin/main'], fixture.repo).stdout.trim()
    git(['checkout', '-q', '-b', 'task/PT-1-x'], fixture.repo)
    commitFile(fixture.repo, 'one.txt')
    const head = git(['rev-parse', 'HEAD'], fixture.repo).stdout.trim()
    git(['branch', 'plan/PT-new'], fixture.repo)
    const both = push(fixture.repo, ['origin', 'task/PT-1-x', 'plan/PT-new'], fixture.log)
    assert.equal(both.status, 0, `${both.stdout}${both.stderr}`)
    const entries = readLog(fixture.log)
    assert.equal(entries.length, 2)
    assert.ok(entries.every((entry) => entry.head === head))
    assert.deepEqual(entries.map((entry) => entry.base).sort(), ['origin/main', 'refs/remotes/origin/plan/PT-tooling'])
    assert.equal(entries.find((entry) => entry.base === 'refs/remotes/origin/plan/PT-tooling').baseSha, planSha)
    assert.equal(entries.find((entry) => entry.base === 'origin/main').baseSha, mainSha)
    clearLog(fixture.log)
    const removed = push(fixture.repo, ['origin', ':task/PT-1-x'], fixture.log)
    assert.equal(removed.status, 0, `${removed.stdout}${removed.stderr}`)
    assert.deepEqual(readLog(fixture.log), [])
    assert.notEqual(git(['--git-dir', fixture.remote, 'rev-parse', '--verify', 'refs/heads/task/PT-1-x'], root, { allowFail: true }).status, 0)
  })
})

test('pre-push: missing plan tracking refs fail with the fetch hint under bash 3.2 without unbound variable', () => {
  withTemp((root) => {
    const fixture = setupPrePushFixture(root)
    git(['update-ref', '-d', 'refs/remotes/origin/plan/PT-tooling'], fixture.repo)
    const tracked = git(['for-each-ref', '--format=%(refname)', 'refs/remotes/origin/plan'], fixture.repo).stdout.trim()
    assert.equal(tracked, '')
    const head = git(['rev-parse', 'HEAD'], fixture.repo).stdout.trim()
    const line = `refs/heads/task/PT-1-x ${head} refs/heads/task/PT-1-x ${ZERO}\n`
    const direct = spawnSync('/bin/bash', [PRE_PUSH], {
      cwd: fixture.repo,
      encoding: 'utf8',
      input: line,
      env: { ...GIT_ENV, GATE_LOG: fixture.log, PATH: process.env.PATH },
      timeout: 30_000,
    })
    assert.notEqual(direct.status, 0)
    assert.match(direct.stderr, /git fetch origin/u)
    assert.doesNotMatch(direct.stderr, /unbound variable/u)
    assert.deepEqual(readLog(fixture.log), [])
    git(['checkout', '-q', '-b', 'task/PT-1-x'], fixture.repo)
    commitFile(fixture.repo, 'no-plan-ref.txt')
    const pushed = push(fixture.repo, ['origin', 'task/PT-1-x'], fixture.log)
    assert.notEqual(pushed.status, 0)
    const output = `${pushed.stdout}${pushed.stderr}`
    assert.match(output, /git fetch origin/u)
    assert.doesNotMatch(output, /unbound variable/u)
    assert.deepEqual(readLog(fixture.log), [])
  })
})

test('pre-push: a same-name tag cannot redirect the plan base', () => {
  withTemp((root) => {
    const fixture = setupPrePushFixture(root)
    git(['checkout', '-q', 'main'], fixture.repo)
    commitFile(fixture.repo, 'main.txt')
    const mainHead = git(['rev-parse', 'HEAD'], fixture.repo).stdout.trim()
    const planSha = git(['rev-parse', 'refs/remotes/origin/plan/PT-tooling'], fixture.repo).stdout.trim()
    git(['tag', 'origin/plan/PT-tooling', mainHead], fixture.repo)
    git(['checkout', '-q', '-b', 'task/PT-1-x', 'plan/PT-tooling'], fixture.repo)
    commitFile(fixture.repo, 'task.txt')
    const head = git(['rev-parse', 'HEAD'], fixture.repo).stdout.trim()
    const pushed = push(fixture.repo, ['origin', 'task/PT-1-x'], fixture.log)
    assert.equal(pushed.status, 0, `${pushed.stdout}${pushed.stderr}`)
    const entries = readLog(fixture.log)
    assert.equal(entries.length, 1)
    assert.equal(entries[0].base, 'refs/remotes/origin/plan/PT-tooling')
    assert.equal(entries[0].baseSha, planSha)
    assert.notEqual(entries[0].baseSha, mainHead)
    assert.equal(entries[0].head, head)
  })
})

test('pre-push: a deletion-only push succeeds in a repository with no commits', () => {
  withTemp((root) => {
    const remote = join(root, 'remote.git')
    git(['init', '-q', '--bare', '--initial-branch=main', remote], root)
    const seed = join(root, 'seed')
    mkdirSync(seed)
    git(['init', '-q', '-b', 'main'], seed)
    writeFileSync(join(seed, 'seed.txt'), 'seed\n')
    git(['add', '.'], seed)
    git(['commit', '-q', '-m', 'seed'], seed)
    git(['push', '-q', pathToFileURL(remote).href, 'main:refs/heads/doomed'], seed)
    const repo = join(root, 'empty-repo')
    mkdirSync(join(repo, '.githooks'), { recursive: true })
    git(['init', '-q', '-b', 'main'], repo)
    copyFileSync(PRE_PUSH, join(repo, '.githooks', 'pre-push'))
    chmodSync(join(repo, '.githooks', 'pre-push'), 0o755)
    git(['remote', 'add', 'origin', remote], repo)
    git(['config', 'core.hooksPath', '.githooks'], repo)
    const removed = git(['push', 'origin', ':doomed'], repo, { allowFail: true, env: GIT_ENV })
    assert.equal(removed.status, 0, `${removed.stdout}${removed.stderr}`)
    assert.match(`${removed.stdout}${removed.stderr}`, /deleted/u)
  })
})

test('pre-push: a fake npm that drains stdin still gets both managed refs checked', () => {
  withTemp((root) => {
    const fixture = setupPrePushFixture(root)
    git(['checkout', '-q', '-b', 'task/PT-1-x'], fixture.repo)
    commitFile(fixture.repo, 'one.txt')
    git(['branch', 'plan/PT-new'], fixture.repo)
    const bin = join(root, 'bin')
    mkdirSync(bin)
    const fakeNpm = join(bin, 'npm')
    writeFileSync(fakeNpm, '#!/bin/sh\ncat >/dev/null\nprintf "%s\\n" "$*" >> "$GATE_LOG"\n')
    chmodSync(fakeNpm, 0o755)
    const log = join(root, 'fake-npm.log')
    const pushed = push(fixture.repo, ['origin', 'task/PT-1-x', 'plan/PT-new'], log, {
      PATH: `${bin}:${process.env.PATH}`,
    })
    assert.equal(pushed.status, 0, `${pushed.stdout}${pushed.stderr}`)
    const lines = readFileSync(log, 'utf8').trim().split('\n')
    assert.equal(lines.length, 2)
    assert.ok(lines.some((line) => line.includes('refs/remotes/origin/plan/PT-tooling')))
    assert.ok(lines.some((line) => line.includes('origin/main')))
  })
})

test('pre-push: the bash key expression accepts the same KEY samples as the shared Plan KEY constant', () => {
  const source = readFileSync(PRE_PUSH, 'utf8')
  const match = /^PLAN_KEY_REGEX='([^']+)'$/mu.exec(source)
  assert.ok(match, 'the hook declares one PLAN_KEY_REGEX expression')
  const pattern = match[1]
  const samples = ['PT', 'PT1', 'PT_1', 'PT_OPS', '1PT', '_PT', 'PT-OPS', 'PT.1', 'PT OPS', 'PT/1', '']
  for (const sample of samples) {
    const result = spawnSync('/bin/bash', ['-c', 'pattern="$1"; [[ "$2" =~ $pattern ]]', 'bash', pattern, sample], { env: GIT_ENV })
    assert.equal(result.status === 0, PLAN_KEY_PATTERN.test(sample), `sample ${JSON.stringify(sample)}`)
  }
})

test('unusual branch names with quotes, spaces, $(), and newlines are never executed', () => {
  withTemp((root) => {
    const fixture = setupPrePushFixture(root)
    const marker = join(root, 'pwned')
    const crafted = [
      `refs/heads/task/PT"\$(touch \${IFS}${marker})"-1-x ${'a'.repeat(40)} refs/heads/task/PT"\$(touch \${IFS}${marker})"-1-x ${ZERO}`,
      `refs/heads/task/PT$(touch ${marker})-1-x ${'a'.repeat(40)} refs/heads/task/PT$(touch ${marker})-1-x ${ZERO}`,
    ]
    for (const line of crafted) {
      const direct = spawnSync('bash', [PRE_PUSH], {
        cwd: fixture.repo,
        encoding: 'utf8',
        input: `${line}\n`,
        env: { ...GIT_ENV, GATE_LOG: fixture.log, PATH: process.env.PATH },
        timeout: 30_000,
      })
      assert.ok(direct.status === 0 || direct.status === 1, `unexpected status ${String(direct.status)}`)
      assert.equal(existsSync(marker), false, 'a crafted ref name must not execute a command')
      clearLog(fixture.log)
    }
    const cli = runCheck(fixture.repo, ['--base', 'HEAD'], {
      GITHUB_EVENT_NAME: 'pull_request',
      [HEAD_REF_ENV]: `task/PT-1-x\n$(touch ${marker})`,
      [BASE_REF_ENV]: 'plan/PT-tooling',
    })
    assert.notEqual(cli.status, 0)
    assert.equal(existsSync(marker), false, 'a crafted env branch name must not execute a command')
  })
})
