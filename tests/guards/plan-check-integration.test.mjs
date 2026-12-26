import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  BASE_REF_ENV,
  EXIT_OK,
  EXIT_RULE,
  EXIT_USAGE,
  HEAD_REF_ENV,
  STALE_BASE_SNAPSHOT_WARNING,
  checkRepository,
  evaluatePlanCheck,
} from '../../tools/plan/check.mjs'
import { finishChecksum, snapshotChecksum } from '../../tools/plan/snapshot.mjs'

/**
 * Plan integration rules 22-25 and sync rules 26-27: pure rule matrix,
 * integration warnings, and full-clone real git sync histories with hints.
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
  env.GIT_AUTHOR_NAME = 'Plan Integration Guard'
  env.GIT_AUTHOR_EMAIL = 'plan-integration@example.invalid'
  env.GIT_COMMITTER_NAME = 'Plan Integration Guard'
  env.GIT_COMMITTER_EMAIL = 'plan-integration@example.invalid'
  return env
})()

function finishFor(taskKey, overrides = {}) {
  const fields = { at: '2026-12-26T10:00:00.000Z', by: 'session', headSha: SHA, ...overrides }
  return { ...fields, checksum: finishChecksum('PT', taskKey, fields) }
}

function approvalObject() {
  return { decision: 'approved', by: 'user', at: '2026-12-24T09:00:00.000Z', note: 'ok' }
}

function task(overrides = {}) {
  return {
    key: 'PT1', title: 'Task', brief: 'Task one', dependsOn: [], scope: ['src/app/'], outOfScope: [],
    dimension: 'behavior', acceptance: ['done'], sensitivity: 'low', resources: [], approval: null,
    finish: finishFor('PT1'), ...overrides,
  }
}

function snapshotOf(tasks, overrides = {}) {
  const body = {
    schemaVersion: 1,
    key: 'PT',
    title: 'Integration plan',
    goal: 'Verify integration and sync rules',
    source: {
      kind: 'itsaplan', project: 'dsh-cowork', initiativeId: 2, documentId: 9,
      documentVersion: 3, exportedAt: '2026-12-25T10:00:00.000Z',
    },
    approval: approvalObject(),
    tasks,
    ...overrides,
  }
  return { ...body, checksum: snapshotChecksum(body) }
}

function integrationInput(overrides = {}) {
  const headTasks = overrides.headTasks ?? [task()]
  return {
    prContext: true, eventName: 'pull_request',
    headBranch: 'plan/PT-tooling', baseBranch: 'main',
    changed: ['.plan/PT.lock.json', 'src/app/feature.ts'],
    headSnapshotExists: true,
    headSnapshot: snapshotOf(headTasks),
    baseSnapshotExists: false,
    pathExists: () => true,
    ...overrides,
  }
}

function errorRules(result) {
  return [...new Set(result.errors.map((entry) => entry.rule))]
}

function assertOnlyRule(result, rule) {
  assert.equal(result.ok, false, `rule ${String(rule)} must be red`)
  assert.equal(result.exitCode, EXIT_RULE)
  assert.deepEqual(errorRules(result), [rule], `only rule ${String(rule)} should fire`)
  for (const error of result.errors) assert.match(error.message, new RegExp(`规则 ${String(rule)}`, 'u'))
}

// --- integration rules 22-25 ------------------------------------------------

test('integration rules 22-25 pass for finished, covered Tasks with existing references', () => {
  const result = evaluatePlanCheck(integrationInput({
    headTasks: [task({ acceptance: ['npm run build', 'tests/fixtures/plan/a.test.mjs'] })],
    refFacts: { scripts: new Set(['build']), existingPaths: new Set(['tests/fixtures/plan/a.test.mjs']) },
  }))
  assert.equal(result.ok, true, result.errors.map((entry) => entry.message).join('; '))
  assert.equal(result.exitCode, EXIT_OK)
  assert.equal(result.direction, 'plan-to-main')
})

test('rule 22 names unfinished Tasks and runs alone', () => {
  const pass = evaluatePlanCheck(integrationInput())
  assert.equal(pass.ok, true)
  const red = evaluatePlanCheck(integrationInput({
    headTasks: [task({ key: 'PT1', finish: null }), task({ key: 'PT2', finish: finishFor('PT2') })],
  }))
  assertOnlyRule(red, 22)
  assert.match(red.errors[0].message, /PT1/u)
})

test('rule 23 requires coverage inside scope and outside the same Task outOfScope', () => {
  const red = evaluatePlanCheck(integrationInput({
    headTasks: [task({ scope: ['src/app/'] })],
    changed: ['.plan/PT.lock.json', 'src/other/x.ts'],
  }))
  assertOnlyRule(red, 23)
  assert.match(red.errors[0].message, /src\/other\/x\.ts/u)
  const outOnly = evaluatePlanCheck(integrationInput({
    headTasks: [task({ scope: ['src/app/'], outOfScope: ['src/app/sub/'] })],
    changed: ['.plan/PT.lock.json', 'src/app/sub/x.ts'],
  }))
  assertOnlyRule(outOnly, 23)
  assert.match(outOnly.errors[0].message, /src\/app\/sub\/x\.ts/u)
})

test('rule 23 and rule 24 coverage combinations pass across Tasks', () => {
  const outOfScopeCovered = evaluatePlanCheck(integrationInput({
    headTasks: [
      task({ key: 'PT1', scope: ['src/app/'], outOfScope: ['src/app/sub/'] }),
      task({ key: 'PT2', scope: ['src/app/sub/'], finish: finishFor('PT2') }),
    ],
    changed: ['.plan/PT.lock.json', 'src/app/sub/x.ts'],
  }))
  assert.equal(outOfScopeCovered.ok, true, outOfScopeCovered.errors.map((entry) => entry.message).join('; '))

  const sensitiveCovered = evaluatePlanCheck(integrationInput({
    headTasks: [
      task({ key: 'PT1', scope: ['tools/plan/'] }),
      task({ key: 'PT2', scope: ['tools/plan/'], sensitivity: 'high', approval: approvalObject(), finish: finishFor('PT2') }),
    ],
    changed: ['.plan/PT.lock.json', 'tools/plan/a.mjs'],
  }))
  assert.equal(sensitiveCovered.ok, true, sensitiveCovered.errors.map((entry) => entry.message).join('; '))
})

test('rule 24 needs one covering high-sensitivity Task with an approved decision', () => {
  const lowOnly = evaluatePlanCheck(integrationInput({
    headTasks: [task({ scope: ['tools/plan/'] })],
    changed: ['.plan/PT.lock.json', 'tools/plan/a.mjs'],
  }))
  assertOnlyRule(lowOnly, 24)
  assert.match(lowOnly.errors[0].message, /tools\/plan\/a\.mjs/u)
  assert.match(lowOnly.errors[0].message, /PT1/u)
  assert.match(lowOnly.errors[0].message, /sensitivity=high/u)
  assert.match(lowOnly.errors[0].message, /approval\.decision=approved/u)

  const unapproved = evaluatePlanCheck(integrationInput({
    headTasks: [task({ scope: ['tools/plan/'], sensitivity: 'high', approval: null })],
    changed: ['.plan/PT.lock.json', 'tools/plan/a.mjs'],
  }))
  assertOnlyRule(unapproved, 24)
  assert.match(unapproved.errors[0].message, /approval\.decision=approved/u)
  assert.doesNotMatch(unapproved.errors[0].message, /缺少 sensitivity=high/u)
})

test('rule 25 reports Task, acceptance item, and missing reference for every Task', () => {
  const pass = evaluatePlanCheck(integrationInput({
    headTasks: [task({ key: 'PT1', acceptance: ['npm run build'] }), task({ key: 'PT2', acceptance: ['npm test'], finish: finishFor('PT2') })],
    refFacts: { scripts: new Set(['build', 'test']), existingPaths: new Set() },
  }))
  assert.equal(pass.ok, true)
  const red = evaluatePlanCheck(integrationInput({
    headTasks: [
      task({ key: 'PT1', acceptance: ['done', 'npm run missing-one'] }),
      task({ key: 'PT2', acceptance: ['npm run missing-two'], finish: finishFor('PT2') }),
    ],
    refFacts: { scripts: new Set(), existingPaths: new Set() },
  }))
  assertOnlyRule(red, 25)
  assert.equal(red.errors.length, 2)
  assert.match(red.errors[0].message, /"PT1"/u)
  assert.match(red.errors[0].message, /第 2 条/u)
  assert.match(red.errors[0].message, /npm run missing-one/u)
  assert.match(red.errors[1].message, /"PT2"/u)
  assert.match(red.errors[1].message, /第 1 条/u)
  assert.match(red.errors[1].message, /npm run missing-two/u)
})

test('rule 18 also runs on Plan integration PRs', () => {
  const pass = evaluatePlanCheck(integrationInput({
    skillFiles: [{ path: '.agents/skills/demo/SKILL.md', text: '# Demo\nRun `npm run build`.\n' }],
    refFacts: { scripts: new Set(['build']), existingPaths: new Set() },
  }))
  assert.equal(pass.ok, true)
  const red = evaluatePlanCheck(integrationInput({
    skillFiles: [{ path: '.agents/skills/demo/SKILL.md', text: '# Demo\nRun `npm run missing`.\n' }],
    refFacts: { scripts: new Set(), existingPaths: new Set() },
  }))
  assertOnlyRule(red, 18)
  assert.match(red.errors[0].message, /\.agents\/skills\/demo\/SKILL\.md/u)
  assert.match(red.errors[0].message, /第 2 行/u)
})

test('integration PR allows an old same-KEY snapshot on main and warns; another KEY unchanged passes', () => {
  const oldMain = evaluatePlanCheck(integrationInput({ baseSnapshotExists: true }))
  assert.equal(oldMain.ok, true, oldMain.errors.map((entry) => entry.message).join('; '))
  assert.equal(errorRules(oldMain).includes(13), false)
  assert.ok(oldMain.warnings.some((entry) => entry.message === STALE_BASE_SNAPSHOT_WARNING))

  const otherKey = evaluatePlanCheck(integrationInput({ changed: ['.plan/PT.lock.json', 'src/app/feature.ts'] }))
  assert.equal(otherKey.ok, true, otherKey.errors.map((entry) => entry.message).join('; '))
})

test('real git: plan integration passes with another KEY snapshot on main and warns on an old same-KEY snapshot', () => {
  const other = `${JSON.stringify(snapshotOf([task({ key: 'PT9' })], { key: 'OTHER' }), null, 2)}\n`
  withTemp((root) => {
    const repo = join(root, 'source')
    mkdirSync(repo)
    git(['init', '-q', '-b', 'main'], repo)
    writeFiles(repo, { 'README.md': '# base\n', '.plan/OTHER.lock.json': other })
    commitAll(repo, 'base main')
    const mainSha = git(['rev-parse', 'HEAD'], repo).stdout.trim()
    git(['checkout', '-q', '-b', 'plan/PT-tooling'], repo)
    writeSnapshot(repo, snapshotOf([task({ scope: ['src/app/'] })]))
    writeFiles(repo, { 'src/app/feature.ts': 'x\n' })
    commitAll(repo, 'plan')
    const planHead = git(['rev-parse', 'HEAD'], repo).stdout.trim()
    const tree = git(['rev-parse', `${planHead}^{tree}`], repo).stdout.trim()
    const mergeCommit = git(['commit-tree', tree, '-p', mainSha, '-p', planHead, '-m', 'merge PR'], repo).stdout.trim()
    git(['checkout', '-q', '--detach', mergeCommit], repo)
    const result = checkRepository({ root: repo, base: mainSha, head: 'HEAD', env: prEnv('plan/PT-tooling', 'main') }).result
    assert.equal(result.ok, true, result.errors.map((entry) => entry.message).join('; '))
    assert.equal(result.warnings.some((entry) => entry.message === STALE_BASE_SNAPSHOT_WARNING), false)
  })
  withTemp((root) => {
    const repo = join(root, 'source')
    mkdirSync(repo)
    git(['init', '-q', '-b', 'main'], repo)
    writeFiles(repo, { 'README.md': '# base\n', '.plan/PT.lock.json': `${JSON.stringify(snapshotOf([task()]), null, 2)}\n` })
    commitAll(repo, 'base main')
    const mainSha = git(['rev-parse', 'HEAD'], repo).stdout.trim()
    git(['checkout', '-q', '-b', 'plan/PT-tooling'], repo)
    writeSnapshot(repo, snapshotOf([task({ scope: ['src/app/'] })], { title: 'New plan title' }))
    writeFiles(repo, { 'src/app/feature.ts': 'x\n' })
    commitAll(repo, 'plan')
    const planHead = git(['rev-parse', 'HEAD'], repo).stdout.trim()
    const tree = git(['rev-parse', `${planHead}^{tree}`], repo).stdout.trim()
    const mergeCommit = git(['commit-tree', tree, '-p', mainSha, '-p', planHead, '-m', 'merge PR'], repo).stdout.trim()
    git(['checkout', '-q', '--detach', mergeCommit], repo)
    const result = checkRepository({ root: repo, base: mainSha, head: 'HEAD', env: prEnv('plan/PT-tooling', 'main') }).result
    assert.equal(result.ok, true, result.errors.map((entry) => entry.message).join('; '))
    assert.ok(result.warnings.some((entry) => entry.message === STALE_BASE_SNAPSHOT_WARNING))
  })
})

// --- real git sync rules 26-27 ---------------------------------------------

function git(args, cwd, options = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: options.env ?? GIT_ENV,
    input: options.input,
  })
  if (result.error !== undefined) throw result.error
  if (!options.allowFail && result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stdout}\n${result.stderr}`)
  }
  return result
}

function withTemp(run) {
  const root = mkdtempSync(join(tmpdir(), 'cowork-plan-integration-'))
  try {
    return run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function writeFiles(repo, files) {
  for (const [relative, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, relative)), { recursive: true })
    writeFileSync(join(repo, relative), text)
  }
}

function writeSnapshot(repo, snapshot = snapshotOf([task()]), name = 'PT.lock.json') {
  writeFiles(repo, { [`.plan/${name}`]: `${JSON.stringify(snapshot, null, 2)}\n` })
}

function commitAll(repo, message) {
  git(['add', '-A'], repo)
  git(['commit', '-q', '-m', message], repo)
}

function createSource(root, { ownSnapshot = snapshotOf([task()]), planFiles = {}, mainFiles = {} } = {}) {
  const repo = join(root, 'source')
  mkdirSync(repo)
  git(['init', '-q', '-b', 'main'], repo)
  writeFiles(repo, { 'README.md': '# base\n', ...mainFiles })
  commitAll(repo, 'base')
  git(['checkout', '-q', '-b', 'plan/PT-tooling'], repo)
  if (ownSnapshot !== null) writeSnapshot(repo, ownSnapshot)
  writeFiles(repo, planFiles)
  if (ownSnapshot !== null || Object.keys(planFiles).length > 0) commitAll(repo, 'plan')
  const planBase = git(['rev-parse', 'HEAD'], repo).stdout.trim()
  git(['checkout', '-q', 'main'], repo)
  return { repo, planBase }
}

function branchSync(repo, name = 'sync/PT-20261231') {
  git(['checkout', '-q', '-b', name, 'plan/PT-tooling'], repo)
  return name
}

function advanceMain(repo, files, message = 'main advance') {
  git(['checkout', '-q', 'main'], repo)
  writeFiles(repo, files)
  commitAll(repo, message)
  return git(['rev-parse', 'HEAD'], repo).stdout.trim()
}

function mergeMain(repo, branch) {
  git(['checkout', '-q', branch], repo)
  git(['merge', '-q', '--no-ff', '-m', 'merge main', 'main'], repo)
}

function prEnv(headBranch, baseBranch = 'plan/PT-tooling') {
  return {
    GITHUB_EVENT_NAME: 'pull_request',
    [HEAD_REF_ENV]: headBranch,
    [BASE_REF_ENV]: baseBranch,
  }
}

function cloneAndMergeCommit(root, repo, { baseSha, headSha }) {
  const clone = join(root, 'clone')
  git(['clone', '-q', pathToFileURL(repo).href, clone], root)
  const merged = git(['merge-tree', '--write-tree', baseSha, headSha], clone, { allowFail: true })
  assert.equal(merged.status, 0, merged.stderr)
  const tree = merged.stdout.split('\n')[0].trim()
  const commit = git(['commit-tree', tree, '-p', baseSha, '-p', headSha, '-m', 'merge PR'], clone).stdout.trim()
  git(['checkout', '-q', '--detach', commit], clone)
  return clone
}

function syncScenario(root, { branch = 'sync/PT-20261231', action, ownSnapshot, mainFiles = {}, planFiles = {} }) {
  const { repo, planBase } = createSource(root, { ownSnapshot, mainFiles, planFiles })
  git(['checkout', '-q', '-b', branch, planBase], repo)
  action(repo)
  const headSha = git(['rev-parse', branch], repo).stdout.trim()
  const baseSha = git(['rev-parse', 'plan/PT-tooling'], repo).stdout.trim()
  const clone = cloneAndMergeCommit(root, repo, { baseSha, headSha })
  const result = checkRepository({ root: clone, base: baseSha, head: 'HEAD', env: prEnv(branch) }).result
  return { result, clone, baseSha, headSha }
}

const CONFLICT_TITLE = '有冲突、手工解决的文件'
const MANUAL_TITLE = '没有冲突、但和自动合并结果不同的文件'

function hintCategories(message) {
  const conflictPrefix = `${CONFLICT_TITLE}：`
  const manualMarker = `；${MANUAL_TITLE}：`
  const start = message.indexOf(conflictPrefix)
  const middle = message.indexOf(manualMarker)
  assert.ok(start >= 0 && middle > start, `hint is missing both categories: ${message}`)
  return {
    conflicts: message.slice(start + conflictPrefix.length, middle),
    manual: message.slice(middle + manualMarker.length),
  }
}

function assertHintCategory(result, { conflicts = [], manual = [] }) {
  const hint = result.warnings.find((entry) => entry.code === 'sync_hints')
  assert.ok(hint, 'sync hint warning must be present')
  assert.doesNotMatch(hint.message, /和自动合并结果完全一致/u)
  const categories = hintCategories(hint.message)
  for (const name of conflicts) {
    assert.match(categories.conflicts, new RegExp(name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'))
    assert.doesNotMatch(categories.manual, new RegExp(name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'))
  }
  for (const name of manual) {
    assert.match(categories.manual, new RegExp(name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'))
    assert.doesNotMatch(categories.conflicts, new RegExp(name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'))
  }
  return hint
}

function resolveConflictWithOurs(repo, path, expected) {
  git(['checkout', '--ours', '--', path], repo)
  assert.deepEqual(readFileSync(join(repo, path)), expected)
}

function writeObject(repo, content) {
  return git(['hash-object', '-w', '--stdin'], repo, { input: content }).stdout.trim()
}

function treeWithEntries(repo, root, tag, baseCommit, entries) {
  const env = { ...GIT_ENV, GIT_INDEX_FILE: join(root, `index-${tag}`) }
  git(['read-tree', baseCommit], repo, { env })
  const chunks = entries.map(({ oid, path }) => Buffer.concat([
    Buffer.from(`100644 ${oid}\t`),
    Buffer.isBuffer(path) ? path : Buffer.from(path, 'utf8'),
    Buffer.from([0]),
  ]))
  git(['update-index', '-z', '--index-info'], repo, { env, input: Buffer.concat(chunks) })
  return git(['write-tree'], repo, { env }).stdout.trim()
}

function commitTree(repo, tree, parents, message) {
  const args = ['commit-tree', tree]
  for (const parent of parents) args.push('-p', parent)
  args.push('-m', message)
  return git(args, repo).stdout.trim()
}

function onlyRules(result) {
  return [...new Set(result.errors.map((entry) => entry.rule))]
}

test('sync clean merge passes and hints report an identical auto-merge result', () => {
  withTemp((root) => {
    const { result } = syncScenario(root, {
      action: (repo) => {
        advanceMain(repo, { 'main.txt': 'main\n' })
        mergeMain(repo, 'sync/PT-20261231')
      },
    })
    assert.equal(result.ok, true, result.errors.map((entry) => entry.message).join('; '))
    assert.equal(result.exitCode, EXIT_OK)
    assert.ok(result.warnings.some((entry) => entry.message.includes('和自动合并结果完全一致')))
  })
})

test('sync with conflict and manual resolution passes and names the conflicted file', () => {
  withTemp((root) => {
    const { result } = syncScenario(root, {
      planFiles: { 'conflict.txt': 'plan\n' },
      action: (repo) => {
        advanceMain(repo, { 'conflict.txt': 'main\n' })
        git(['checkout', '-q', 'sync/PT-20261231'], repo)
        const merged = git(['merge', '-q', '--no-ff', '-m', 'merge main', 'main'], repo, { allowFail: true })
        assert.notEqual(merged.status, 0)
        writeFiles(repo, { 'conflict.txt': 'manual\n' })
        commitAll(repo, 'resolve conflict')
      },
    })
    assert.equal(result.ok, true, result.errors.map((entry) => entry.message).join('; '))
    assertHintCategory(result, { conflicts: ['conflict.txt'] })
  })
})

test('sync with a clean merge but a manual edit passes and names the edited file', () => {
  withTemp((root) => {
    const { result } = syncScenario(root, {
      action: (repo) => {
        advanceMain(repo, { 'main.txt': 'main\n' })
        mergeMain(repo, 'sync/PT-20261231')
        writeFiles(repo, { 'manual.txt': 'edited\n' })
        commitAll(repo, 'manual edit')
      },
    })
    assert.equal(result.ok, true, result.errors.map((entry) => entry.message).join('; '))
    assertHintCategory(result, { manual: ['manual.txt'] })
  })
})

test('sync hints report binary conflicts solved to either side as conflicts', () => {
  const planBytes = Buffer.from([0, 1, 2, 3, 255])
  const mainBytes = Buffer.from([0, 1, 2, 3, 254])
  for (const [label, expected] of [
    ['plan side', planBytes],
    ['main side', mainBytes],
  ]) {
    withTemp((root) => {
      const { result } = syncScenario(root, {
        planFiles: { 'asset.bin': planBytes },
        action: (repo) => {
          advanceMain(repo, { 'asset.bin': mainBytes })
          git(['checkout', '-q', 'sync/PT-20261231'], repo)
          const merged = git(['merge', '-q', '--no-ff', '-m', 'merge main', 'main'], repo, { allowFail: true })
          assert.notEqual(merged.status, 0, `binary merge should conflict (${label})`)
          if (label === 'plan side') resolveConflictWithOurs(repo, 'asset.bin', planBytes)
          else {
            git(['checkout', '--theirs', '--', 'asset.bin'], repo)
            assert.deepEqual(readFileSync(join(repo, 'asset.bin')), expected)
          }
          commitAll(repo, `resolve binary conflict (${label})`)
        },
      })
      assert.equal(result.ok, true, result.errors.map((entry) => entry.message).join('; '))
      assertHintCategory(result, { conflicts: ['asset.bin'] })
    })
  }
})

test('sync hints report a text conflict whose result exactly equals one side as a conflict', () => {
  for (const [label, content] of [['plan', 'plan\n'], ['main', 'main\n']]) {
    withTemp((root) => {
      const { result } = syncScenario(root, {
        planFiles: { 'conflict.txt': 'plan\n' },
        action: (repo) => {
          advanceMain(repo, { 'conflict.txt': 'main\n' })
          git(['checkout', '-q', 'sync/PT-20261231'], repo)
          const merged = git(['merge', '-q', '--no-ff', '-m', 'merge main', 'main'], repo, { allowFail: true })
          assert.notEqual(merged.status, 0, `text merge should conflict (${label})`)
          writeFiles(repo, { 'conflict.txt': content })
          commitAll(repo, `resolve text conflict with ${label} side`)
        },
      })
      assert.equal(result.ok, true, result.errors.map((entry) => entry.message).join('; '))
      assertHintCategory(result, { conflicts: ['conflict.txt'] })
    })
  }
})

test('sync hints report a modify/delete conflict as a conflict', () => {
  withTemp((root) => {
    const { result } = syncScenario(root, {
      mainFiles: { 'modify-delete.txt': 'base version\n' },
      planFiles: { 'modify-delete.txt': 'plan version\n' },
      action: (repo) => {
        git(['checkout', '-q', 'main'], repo)
        git(['rm', '-q', 'modify-delete.txt'], repo)
        git(['commit', '-q', '-m', 'main deletes file'], repo)
        git(['checkout', '-q', 'sync/PT-20261231'], repo)
        const merged = git(['merge', '-q', '--no-ff', '-m', 'merge main', 'main'], repo, { allowFail: true })
        assert.notEqual(merged.status, 0)
        resolveConflictWithOurs(repo, 'modify-delete.txt', Buffer.from('plan version\n'))
        commitAll(repo, 'resolve modify/delete conflict')
      },
    })
    assert.equal(result.ok, true, result.errors.map((entry) => entry.message).join('; '))
    assertHintCategory(result, { conflicts: ['modify-delete.txt'] })
  })
})

test('sync may bring another Plan snapshot from main but fails when it changes it', () => {
  const otherSnapshot = `${JSON.stringify(snapshotOf([task({ key: 'PT9' })], { key: 'OTHER' }), null, 2)}\n`
  withTemp((root) => {
    const { result } = syncScenario(root, {
      action: (repo) => {
        advanceMain(repo, { '.plan/OTHER.lock.json': otherSnapshot })
        mergeMain(repo, 'sync/PT-20261231')
      },
    })
    assert.equal(result.ok, true, result.errors.map((entry) => entry.message).join('; '))
  })
  withTemp((root) => {
    const { result } = syncScenario(root, {
      action: (repo) => {
        advanceMain(repo, { '.plan/OTHER.lock.json': otherSnapshot })
        mergeMain(repo, 'sync/PT-20261231')
        writeFiles(repo, { '.plan/OTHER.lock.json': otherSnapshot.replace('Integration plan', 'Tampered plan') })
        commitAll(repo, 'tamper other snapshot')
      },
    })
    assert.equal(result.exitCode, EXIT_RULE)
    assert.deepEqual(onlyRules(result), [27])
    assert.match(result.errors[0].message, /\.plan\/OTHER\.lock\.json/u)
  })
})

test('sync fails rule 27 when it changes its own snapshot', () => {
  withTemp((root) => {
    const { result } = syncScenario(root, {
      action: (repo) => {
        advanceMain(repo, { 'main.txt': 'main\n' })
        mergeMain(repo, 'sync/PT-20261231')
        writeSnapshot(repo, snapshotOf([task()], { title: 'Changed title' }))
        commitAll(repo, 'edit own snapshot')
      },
    })
    assert.equal(result.exitCode, EXIT_RULE)
    assert.deepEqual(onlyRules(result), [27])
    assert.match(result.errors[0].message, /\.plan\/PT\.lock\.json/u)
  })
})

test('sync fails rule 26 when it brings no new main commit', () => {
  withTemp((root) => {
    const { result } = syncScenario(root, {
      action: (repo) => {
        advanceMain(repo, { 'main.txt': 'main\n' })
        writeFiles(repo, { 'sync-only.txt': 'no main merge\n' })
        commitAll(repo, 'sync without main')
      },
    })
    assert.equal(result.exitCode, EXIT_RULE)
    assert.deepEqual(onlyRules(result), [26])
    assert.match(result.errors[0].message, /没有带来 main 的新提交/u)
  })
})

test('sync head may be a main commit itself', () => {
  withTemp((root) => {
    const { repo, planBase } = createSource(root)
    const mainTip = advanceMain(repo, { 'main.txt': 'main\n' })
    const branch = 'sync/PT-20261231'
    git(['branch', branch, mainTip], repo)
    const clone = cloneAndMergeCommit(root, repo, { baseSha: planBase, headSha: mainTip })
    const result = checkRepository({ root: clone, base: planBase, head: 'HEAD', env: prEnv(branch) }).result
    assert.equal(result.ok, true, result.errors.map((entry) => entry.message).join('; '))
  })
})

test('sync still passes when the base moved after the PR opened', () => {
  withTemp((root) => {
    const { result } = syncScenario(root, {
      action: (repo) => {
        advanceMain(repo, { 'main.txt': 'main\n' })
        mergeMain(repo, 'sync/PT-20261231')
        git(['checkout', '-q', 'plan/PT-tooling'], repo)
        writeFiles(repo, { 'plan2.txt': 'later plan\n' })
        commitAll(repo, 'later plan')
      },
    })
    assert.equal(result.ok, true, result.errors.map((entry) => entry.message).join('; '))
  })
})

test('local sync PR compares whole HEAD with origin/main and reports the rule 26 merge bases', () => {
  withTemp((root) => {
    const repo = join(root, 'source')
    mkdirSync(repo)
    git(['init', '-q', '-b', 'main'], repo)
    writeFiles(repo, { 'README.md': '# base\n' })
    commitAll(repo, 'base')
    git(['checkout', '-q', '-b', 'side'], repo)
    writeFiles(repo, { 'side.txt': 'side\n' })
    commitAll(repo, 'side')
    const sideSha = git(['rev-parse', 'HEAD'], repo).stdout.trim()
    git(['checkout', '-q', 'main'], repo)
    writeFiles(repo, { 'main.txt': 'main line\n' })
    commitAll(repo, 'main line')
    git(['checkout', '-q', '-b', 'plan/PT-tooling'], repo)
    writeSnapshot(repo, snapshotOf([task()]))
    commitAll(repo, 'plan')
    const planBase = git(['rev-parse', 'HEAD'], repo).stdout.trim()
    git(['checkout', '-q', 'main'], repo)
    git(['merge', '-q', '--no-ff', '-m', 'merge side into main', 'side'], repo)
    const mainTip = git(['rev-parse', 'HEAD'], repo).stdout.trim()
    git(['update-ref', 'refs/remotes/origin/main', mainTip], repo)
    const branch = 'sync/PT-20261231'
    git(['checkout', '-q', '-b', branch, planBase], repo)
    git(['merge', '-q', '--no-ff', '-m', 'sync merge side', sideSha], repo)
    const syncHead = git(['rev-parse', 'HEAD'], repo).stdout.trim()
    const result = checkRepository({
      root: repo,
      base: planBase,
      head: syncHead,
      env: { [HEAD_REF_ENV]: branch, [BASE_REF_ENV]: 'plan/PT-tooling' },
    }).result
    assert.equal(result.exitCode, EXIT_RULE)
    assert.deepEqual(onlyRules(result), [26])
    assert.match(result.errors[0].message, /多个合并基/u)
    assert.equal(result.errors.some((entry) => entry.rule === 27), false)
  })
})

test('sync fails with exit 2 on a shallow clone or a missing origin/main', () => {
  withTemp((root) => {
    const { repo } = createSource(root)
    const branch = 'sync/PT-20261231'
    git(['checkout', '-q', 'plan/PT-tooling'], repo)
    for (const name of ['plan-extra-1.txt', 'plan-extra-2.txt']) {
      writeFiles(repo, { [name]: 'extra\n' })
      commitAll(repo, name)
    }
    git(['checkout', '-q', '-b', branch, 'plan/PT-tooling'], repo)
    writeFiles(repo, { 'sync.txt': 'sync\n' })
    commitAll(repo, 'sync')
    const clone = join(root, 'shallow')
    const cloned = git(['clone', '-q', '--depth', '2', '--no-single-branch', '--branch', branch, pathToFileURL(repo).href, clone], root, { allowFail: true })
    assert.equal(cloned.status, 0, cloned.stderr)
    assert.equal(git(['rev-parse', '--is-shallow-repository'], clone).stdout.trim(), 'true')
    assert.equal(git(['rev-parse', '--verify', 'refs/remotes/origin/main'], clone).status, 0)
    const result = spawnSync(process.execPath, [CHECK, '--root', clone, '--base', 'HEAD^1', '--json'], {
      cwd: clone, encoding: 'utf8', env: { ...GIT_ENV, ...prEnv(branch) }, timeout: 60_000,
    })
    assert.equal(result.status, EXIT_USAGE, result.stderr)
    assert.match(result.stderr, /完整历史/u)
    assert.match(result.stderr, /浅克隆/u)

    const full = join(root, 'full')
    git(['clone', '-q', pathToFileURL(repo).href, full], root)
    git(['update-ref', '-d', 'refs/remotes/origin/main'], full)
    git(['checkout', '-q', branch], full)
    const missing = spawnSync(process.execPath, [CHECK, '--root', full, '--base', 'HEAD^1', '--json'], {
      cwd: full, encoding: 'utf8', env: { ...GIT_ENV, ...prEnv(branch) }, timeout: 60_000,
    })
    assert.equal(missing.status, EXIT_USAGE, missing.stderr)
    assert.match(missing.stderr, /refs\/remotes\/origin\/main/u)
  })
})

test('sync without a snapshot still runs rules 26 and 27', () => {
  const otherSnapshot = `${JSON.stringify(snapshotOf([task({ key: 'PT9' })], { key: 'OTHER' }), null, 2)}\n`
  withTemp((root) => {
    const { result } = syncScenario(root, {
      ownSnapshot: null,
      action: (repo) => {
        advanceMain(repo, { 'main.txt': 'main\n' })
        mergeMain(repo, 'sync/PT-20261231')
      },
    })
    assert.equal(result.ok, true, result.errors.map((entry) => entry.message).join('; '))
    assert.ok(result.warnings.some((entry) => entry.rule === 7))
  })
  withTemp((root) => {
    const { result } = syncScenario(root, {
      ownSnapshot: null,
      action: (repo) => {
        advanceMain(repo, { '.plan/OTHER.lock.json': otherSnapshot })
        mergeMain(repo, 'sync/PT-20261231')
        writeFiles(repo, { '.plan/OTHER.lock.json': otherSnapshot.replace('Integration plan', 'Tampered plan') })
        commitAll(repo, 'tamper other')
      },
    })
    assert.equal(result.exitCode, EXIT_RULE)
    assert.deepEqual(onlyRules(result), [27])
  })
  withTemp((root) => {
    const { result } = syncScenario(root, {
      ownSnapshot: null,
      action: (repo) => {
        advanceMain(repo, { 'main.txt': 'main\n' })
        writeFiles(repo, { 'sync-only.txt': 'no main\n' })
        commitAll(repo, 'no main')
      },
    })
    assert.equal(result.exitCode, EXIT_RULE)
    assert.deepEqual(onlyRules(result), [26])
  })
})

test('rule 27 keys .plan entries by raw path bytes so an invalid UTF-8 path cannot hide a valid one', () => {
  withTemp((root) => {
    const repo = join(root, 'source')
    mkdirSync(repo)
    git(['init', '-q', '-b', 'main'], repo)
    writeFiles(repo, { 'README.md': '# base\n' })
    commitAll(repo, 'base')
    const base = git(['rev-parse', 'HEAD'], repo).stdout.trim()
    const legacyPath = Buffer.concat([Buffer.from('.plan/'), Buffer.from([0xff]), Buffer.from('.lock.json')])
    const legacyTree = treeWithEntries(repo, root, 'legacy', base, [
      { oid: writeObject(repo, 'legacy\n'), path: legacyPath },
    ])
    const legacyBase = commitTree(repo, legacyTree, [base], 'legacy invalid entry')
    const validPath = Buffer.from('.plan/\uFFFD.lock.json', 'utf8')
    const mainTree = treeWithEntries(repo, root, 'main-valid', legacyBase, [
      { oid: writeObject(repo, 'valid\n'), path: validPath },
    ])
    const mainTip = commitTree(repo, mainTree, [legacyBase], 'main adds valid path')
    const ownSnapshotText = `${JSON.stringify(snapshotOf([task()]), null, 2)}\n`
    const planTree = treeWithEntries(repo, root, 'plan-own', legacyBase, [
      { oid: writeObject(repo, ownSnapshotText), path: '.plan/PT.lock.json' },
    ])
    const planBase = commitTree(repo, planTree, [legacyBase], 'plan own snapshot')
    const syncHead = commitTree(repo, planTree, [planBase, mainTip], 'sync keeps legacy and drops valid')
    const prMerge = commitTree(repo, planTree, [planBase, syncHead], 'PR merge')
    git(['update-ref', 'refs/remotes/origin/main', mainTip], repo)
    const result = checkRepository({ root: repo, base: planBase, head: prMerge, env: prEnv('sync/PT-20261231') }).result
    assert.equal(result.exitCode, EXIT_RULE)
    assert.deepEqual(errorRules(result), [27])
    const message = result.errors.map((entry) => entry.message).join('\n')
    assert.match(message, /\.plan\/\uFFFD\.lock\.json/u)
    assert.doesNotMatch(message, /无效 UTF-8/u)
  })
})
