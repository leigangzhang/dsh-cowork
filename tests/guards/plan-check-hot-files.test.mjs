import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  EXIT_OK,
  EXIT_RULE,
  checkRepository,
  evaluatePlanCheck,
} from '../../tools/plan/check.mjs'
import { cappedList } from '../../tools/plan/format.mjs'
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

function withGitCallLog(root, run) {
  const bin = join(root, 'bin')
  mkdirSync(bin, { recursive: true })
  const realGit = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8', env: GIT_ENV }).stdout.trim()
  assert.ok(realGit !== '')
  const log = join(root, 'git-calls.log')
  const wrapper = join(bin, 'git')
  writeFileSync(wrapper, '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$GIT_CALL_LOG"\nexec "$REAL_GIT" "$@"\n')
  chmodSync(wrapper, 0o755)
  const saved = { PATH: process.env.PATH, REAL_GIT: process.env.REAL_GIT, GIT_CALL_LOG: process.env.GIT_CALL_LOG }
  process.env.PATH = `${bin}:${saved.PATH}`
  process.env.REAL_GIT = realGit
  process.env.GIT_CALL_LOG = log
  try {
    return run(log)
  } finally {
    if (saved.PATH === undefined) delete process.env.PATH
    else process.env.PATH = saved.PATH
    if (saved.REAL_GIT === undefined) delete process.env.REAL_GIT
    else process.env.REAL_GIT = saved.REAL_GIT
    if (saved.GIT_CALL_LOG === undefined) delete process.env.GIT_CALL_LOG
    else process.env.GIT_CALL_LOG = saved.GIT_CALL_LOG
  }
}

function ownSnapshot() {
  return snapshotOf([task({ scope: [HOT_PATH], finish: finishFor('PT', 'PT1') })])
}

function otherSnapshotText(key = 'OT', taskKey = 'OT1') {
  return `${JSON.stringify(snapshotOf([task({ key: taskKey, scope: [HOT_PATH] })], key), null, 2)}\n`
}

function setupHotRepo(root, { other = null, others = null, mainSame = false, planFiles = { [HOT_PATH]: 'plan change\n' }, planTaskScope = [HOT_PATH] } = {}) {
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
  const specs = others ?? (other === null ? [] : [{ key: 'OT', slug: 'other', content: other, mainSame }])
  for (const spec of specs) {
    git(['checkout', '-q', '-b', `other-plan-${spec.key}`, baseSha], repo)
    const snapshotPath = `.plan/${spec.key}.lock.json`
    if (spec.kind === 'directory') {
      writeFiles(repo, { [`${snapshotPath}/nested.txt`]: 'nested\n' })
      commitAll(repo, `other plan ${spec.key}`)
    } else if (spec.kind === 'submodule') {
      const gitlink = git(['rev-parse', 'HEAD'], repo).stdout.trim()
      git(['update-index', '--add', '--cacheinfo', `160000,${gitlink},${snapshotPath}`], repo)
      git(['commit', '-q', '-m', `other plan ${spec.key}`], repo)
    } else {
      writeFiles(repo, { [snapshotPath]: spec.content })
      commitAll(repo, `other plan ${spec.key}`)
    }
    const otherSha = git(['rev-parse', 'HEAD'], repo).stdout.trim()
    git(['update-ref', `refs/remotes/origin/plan/${spec.key}-${spec.slug}`, otherSha], repo)
    if (spec.mainSame ?? mainSame) {
      git(['checkout', '-q', 'main'], repo)
      writeFiles(repo, { [snapshotPath]: spec.content })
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

test('rule 29 turns an oversized other snapshot into a warning on hot changes and skips it on non-hot changes', () => {
  const huge = 'x'.repeat(2048)
  withTemp((root) => {
    const { repo, baseSha, planHead } = setupHotRepo(root, { other: huge })
    const result = checkRepository({
      root: repo, base: baseSha, head: planHead,
      env: { GITHUB_EVENT_NAME: 'pull_request', PLAN_CHECK_HEAD_REF: 'plan/PT-tooling', PLAN_CHECK_BASE_REF: 'main' },
      hotFileMaxBuffer: 1024,
    }).result
    assert.equal(result.exitCode, EXIT_OK, result.errors.map((entry) => entry.message).join('; '))
    const warning = hotCheck(result).warnings.find((entry) => entry.code === 'other_plan_unreadable')
    assert.ok(warning)
    assert.match(warning.message, /"OT"/u)
    assert.match(warning.message, /输出过大/u)
    assert.doesNotMatch(warning.message, /ENOBUFS|spawnSync|stdout maxBuffer|fatal:/u)
    assert.ok(warning.message.length < 200, warning.message)
  })
  withTemp((root) => {
    const { repo, baseSha, planHead } = setupHotRepo(root, {
      other: huge,
      planFiles: { 'src/app/change.ts': 'changed\n' },
      planTaskScope: ['src/app/'],
    })
    const result = checkRepository({
      root: repo, base: baseSha, head: planHead,
      env: { GITHUB_EVENT_NAME: 'pull_request', PLAN_CHECK_HEAD_REF: 'plan/PT-tooling', PLAN_CHECK_BASE_REF: 'main' },
      hotFileMaxBuffer: 1024,
    }).result
    assert.equal(result.exitCode, EXIT_OK, result.errors.map((entry) => entry.message).join('; '))
    assert.deepEqual(hotCheck(result).warnings, [])
    assert.deepEqual(hotCheck(result).errors, [])
  })
})

test('rule 29 warns when an other Plan snapshot path is a directory or submodule', () => {
  for (const kind of ['directory', 'submodule']) {
    withTemp((root) => {
      const { repo, baseSha, planHead } = setupHotRepo(root, {
        others: [{ key: 'OT', slug: 'other', kind }],
      })
      const result = checkRepository({
        root: repo, base: baseSha, head: planHead,
        env: { GITHUB_EVENT_NAME: 'pull_request', PLAN_CHECK_HEAD_REF: 'plan/PT-tooling', PLAN_CHECK_BASE_REF: 'main' },
      }).result
      assert.equal(result.exitCode, EXIT_OK, result.errors.map((entry) => entry.message).join('; '))
      const warning = hotCheck(result).warnings.find((entry) => entry.code === 'other_plan_unreadable')
      assert.ok(warning, `${kind}: ${result.warnings.map((entry) => entry.message).join('\n')}`)
      assert.match(warning.message, /"OT"/u)
    })
  }
})

test('rule 29 still compares a valid Plan when another Plan is unreadable', () => {
  withTemp((root) => {
    const { repo, baseSha, planHead } = setupHotRepo(root, {
      others: [
        { key: 'BAD', slug: 'bad', content: 'x'.repeat(2048) },
        { key: 'OK', slug: 'ok', content: otherSnapshotText('OK', 'OK1') },
      ],
    })
    const result = checkRepository({
      root: repo, base: baseSha, head: planHead,
      env: { GITHUB_EVENT_NAME: 'pull_request', PLAN_CHECK_HEAD_REF: 'plan/PT-tooling', PLAN_CHECK_BASE_REF: 'main' },
      hotFileMaxBuffer: 1024,
    }).result
    assert.equal(result.exitCode, EXIT_OK, result.errors.map((entry) => entry.message).join('; '))
    const warnings = hotCheck(result).warnings
    const bad = warnings.find((entry) => entry.code === 'other_plan_unreadable')
    assert.ok(bad)
    assert.match(bad.message, /"BAD"/u)
    const shared = warnings.find((entry) => entry.code === 'hot_file_shared')
    assert.ok(shared, result.warnings.map((entry) => entry.message).join('\n'))
    assert.match(shared.message, /"OK"/u)
    assert.match(shared.message, /"OK1"/u)
  })
})

test('rule 29 treats an unreadable main snapshot as absent and still compares the other Plan', () => {
  withTemp((root) => {
    const { repo, baseSha, planHead } = setupHotRepo(root, { other: otherSnapshotText() })
    git(['checkout', '-q', 'main'], repo)
    writeFiles(repo, { '.plan/OT.lock.json': 'x'.repeat(2048) })
    commitAll(repo, 'main oversized other snapshot')
    const mainTip = git(['rev-parse', 'HEAD'], repo).stdout.trim()
    git(['update-ref', 'refs/remotes/origin/main', mainTip], repo)
    git(['checkout', '-q', 'plan/PT-tooling'], repo)
    const result = checkRepository({
      root: repo, base: baseSha, head: planHead,
      env: { GITHUB_EVENT_NAME: 'pull_request', PLAN_CHECK_HEAD_REF: 'plan/PT-tooling', PLAN_CHECK_BASE_REF: 'main' },
      hotFileMaxBuffer: 1024,
    }).result
    assert.equal(result.exitCode, EXIT_OK, result.errors.map((entry) => entry.message).join('; '))
    const warnings = hotCheck(result).warnings
    assert.equal(warnings.some((entry) => entry.code === 'other_plan_unreadable'), false)
    const shared = warnings.find((entry) => entry.code === 'hot_file_shared')
    assert.ok(shared, result.warnings.map((entry) => entry.message).join('\n'))
    assert.match(shared.message, /"OT"/u)
  })
})

test('rule 29 makes no git calls when no hotspot file changes', () => {
  withTemp((root) => {
    const { repo, baseSha, planHead } = setupHotRepo(root, {
      other: otherSnapshotText(),
      planFiles: { 'src/app/change.ts': 'changed\n' },
      planTaskScope: ['src/app/'],
    })
    withGitCallLog(root, (log) => {
      const result = checkRepository({
        root: repo, base: baseSha, head: planHead,
        env: { GITHUB_EVENT_NAME: 'pull_request', PLAN_CHECK_HEAD_REF: 'plan/PT-tooling', PLAN_CHECK_BASE_REF: 'main' },
      }).result
      assert.equal(result.exitCode, EXIT_OK, result.errors.map((entry) => entry.message).join('; '))
      const calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean)
      assert.ok(calls.length > 0, 'the wrapper must observe the ordinary git calls')
      assert.equal(
        calls.some((line) => /for-each-ref|refs\/remotes\/origin\/plan/u.test(line)),
        false,
        calls.join('\n'),
      )
    })
  })
})

test('rule 29 warns when listing other Plan branches fails', () => {
  withTemp((root) => {
    const { repo, baseSha, planHead } = setupHotRepo(root, { other: otherSnapshotText() })
    const result = checkRepository({
      root: repo, base: baseSha, head: planHead,
      env: { GITHUB_EVENT_NAME: 'pull_request', PLAN_CHECK_HEAD_REF: 'plan/PT-tooling', PLAN_CHECK_BASE_REF: 'main' },
      hotFileMaxBuffer: 1,
    }).result
    assert.equal(result.exitCode, EXIT_OK, result.errors.map((entry) => entry.message).join('; '))
    const warning = hotCheck(result).warnings.find((entry) => entry.code === 'other_plans_unlistable')
    assert.ok(warning)
    assert.equal(warning.message, '规则 29：无法列出其他 Plan 分支，没有比对热点文件')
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

test('shared capped list keeps the exact quoted truncation text', () => {
  assert.equal(cappedList(['a', 'b']), '"a"、"b"')
  const many = Array.from({ length: 12 }, (_, index) => `x${index}`)
  assert.equal(
    cappedList(many),
    '"x0"、"x1"、"x2"、"x3"、"x4"、"x5"、"x6"、"x7"、"x8"、"x9"；另有 2 个未列出',
  )
  assert.equal(cappedList(['a', 'b'], { quote: false }), 'a、b')
})
