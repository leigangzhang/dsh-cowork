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
  REMAINING_RULES_WARNING,
  SYNC_WARNING,
  evaluatePlanCheck,
  isManagedChange,
} from '../../tools/plan/check.mjs'

/**
 * The `check:plan-check` gate: rule table, pure management/direction matrices,
 * real shallow-clone git scenarios, the hook's base resolution, shell-safety
 * of unusual branch names, and the live repository branch pair.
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

test('rule 9: head snapshot is validated, warnings pass through, errors fail, and the later-PR warning is attached', () => {
  for (const baseSnapshotExists of [false, true]) {
    const valid = check(validHead({ baseSnapshotExists }))
    assert.equal(valid.exitCode, EXIT_OK)
    assert.ok(warningRules(valid).includes(9))
    assert.ok(valid.warnings.some((entry) => entry.message.includes(REMAINING_RULES_WARNING)))
  }
  const warned = check(validHead({ pathExists: () => false }))
  assert.equal(warned.ok, true)
  assert.ok(warned.warnings.some((entry) => entry.rule === 9 && entry.code === 'path_missing'), 'validation warnings are preserved verbatim')
  const broken = check(validHead({ headSnapshot: invalidSnapshot() }))
  assert.equal(broken.exitCode, EXIT_RULE)
  assert.deepEqual(errorRules(broken), [9])
  assert.match(broken.errors[0].message, /checksum_mismatch/u)
  const decodeFailure = check({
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
  const allowed = check({ changed: ['.plan/PT.lock.json'], ...validHead() })
  assert.equal(allowed.exitCode, EXIT_OK)
  assert.ok(warningRules(allowed).includes(9))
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

function makeShallowScenario({ root, baseSnapshot = true, action }) {
  const repo = join(root, 'repo')
  mkdirSync(repo, { recursive: true })
  git(['init', '-q', '-b', 'main'], repo)
  writeFileSync(join(repo, 'README.md'), '# fixture\n')
  if (baseSnapshot) {
    mkdirSync(join(repo, '.plan'), { recursive: true })
    writeFileSync(join(repo, '.plan', 'PT.lock.json'), FIXTURE_TEXT)
  }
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
    const clone = makeShallowScenario({
      root,
      action: (repo) => writeFileSync(join(repo, 'README.md'), '# changed\n'),
    })
    assert.equal(git(['rev-parse', '--is-shallow-repository'], clone).stdout.trim(), 'true')
    const result = runCheck(clone, ['--base', 'HEAD^1', '--json'], prEnv('task/PT-1-x', 'plan/PT-tooling'))
    assert.equal(result.status, 0, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.ok, true)
    assert.equal(report.managed, true)
    assert.equal(report.direction, 'task-to-plan')
    assert.equal(report.base, git(['rev-parse', 'HEAD^1'], clone).stdout.trim())
    assert.equal(report.head, git(['rev-parse', 'HEAD'], clone).stdout.trim())
    assert.ok(report.changed.includes('README.md'))
    assert.ok(report.warnings.some((entry) => entry.message.includes(REMAINING_RULES_WARNING)))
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

test('the live repository task/PT-3-plan-check-gate -> plan/PT-tooling run passes with the rule 7 warning', () => {
  const baseResult = git(['rev-parse', '--verify', 'origin/plan/PT-tooling'], ROOT, { allowFail: true })
  const baseRef = baseResult.status === 0 ? 'origin/plan/PT-tooling' : 'HEAD'
  const result = runCheck(ROOT, ['--base', baseRef], prEnv('task/PT-3-plan-check-gate', 'plan/PT-tooling'))
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, new RegExp(MISSING_SNAPSHOT_WARNING, 'u'))
  assert.match(result.stdout, /PASS plan-check/u)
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
    'const args = process.argv.slice(2)',
    "const i = args.indexOf('--base')",
    'appendFileSync(process.env.GATE_LOG, `${JSON.stringify({ args, base: args[i + 1] })}\\n`)',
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

test('pre-push: task/* uses the unique origin/plan/<KEY>-* on first push and with an upstream', () => {
  withTemp((root) => {
    const fixture = setupPrePushFixture(root)
    git(['checkout', '-q', '-b', 'task/PT-1-x'], fixture.repo)
    commitFile(fixture.repo, 'one.txt')
    const first = push(fixture.repo, ['origin', 'task/PT-1-x'], fixture.log)
    assert.equal(first.status, 0, `${first.stdout}${first.stderr}`)
    assert.deepEqual(readLog(fixture.log).map((entry) => entry.base), ['origin/plan/PT-tooling'])
    clearLog(fixture.log)
    git(['branch', '--set-upstream-to=origin/task/PT-1-x'], fixture.repo)
    commitFile(fixture.repo, 'two.txt')
    const second = push(fixture.repo, ['origin', 'task/PT-1-x'], fixture.log)
    assert.equal(second.status, 0, `${second.stdout}${second.stderr}`)
    assert.deepEqual(readLog(fixture.log).map((entry) => entry.base), ['origin/plan/PT-tooling'])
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
    const planPush = push(fixture.repo, ['origin', 'plan/PT-new'], fixture.log)
    assert.equal(planPush.status, 0, `${planPush.stdout}${planPush.stderr}`)
    assert.deepEqual(readLog(fixture.log).map((entry) => entry.base), ['origin/main'])
    clearLog(fixture.log)
    git(['checkout', '-q', '-b', 'agent/topic'], fixture.repo)
    commitFile(fixture.repo, 'agent.txt')
    const agentPush = push(fixture.repo, ['origin', 'agent/topic'], fixture.log)
    assert.equal(agentPush.status, 0, `${agentPush.stdout}${agentPush.stderr}`)
    assert.deepEqual(readLog(fixture.log).map((entry) => entry.base), ['origin/main'])
  })
})

test('pre-push: pushing two branches checks each, and deleting a remote branch skips the check', () => {
  withTemp((root) => {
    const fixture = setupPrePushFixture(root)
    git(['checkout', '-q', '-b', 'task/PT-1-x'], fixture.repo)
    commitFile(fixture.repo, 'one.txt')
    git(['checkout', '-q', '-b', 'plan/PT-new'], fixture.repo)
    commitFile(fixture.repo, 'plan.txt')
    const both = push(fixture.repo, ['origin', 'task/PT-1-x', 'plan/PT-new'], fixture.log)
    assert.equal(both.status, 0, `${both.stdout}${both.stderr}`)
    const bases = readLog(fixture.log).map((entry) => entry.base).sort()
    assert.deepEqual(bases, ['origin/main', 'origin/plan/PT-tooling'])
    clearLog(fixture.log)
    const removed = push(fixture.repo, ['origin', ':task/PT-1-x'], fixture.log)
    assert.equal(removed.status, 0, `${removed.stdout}${removed.stderr}`)
    assert.deepEqual(readLog(fixture.log), [])
    assert.notEqual(git(['--git-dir', fixture.remote, 'rev-parse', '--verify', 'refs/heads/task/PT-1-x'], root, { allowFail: true }).status, 0)
  })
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
