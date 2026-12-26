import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkReferences, extractReferences } from '../../tools/plan/check-refs.mjs'
import { evaluateNamingEntries } from '../../tools/plan/check-naming.mjs'
import { BASE_REF_ENV, EXIT_RULE, HEAD_REF_ENV, evaluatePlanCheck } from '../../tools/plan/check.mjs'
import { finishChecksum, snapshotChecksum, validateSnapshot } from '../../tools/plan/snapshot.mjs'
/**
 * Task PR rules 17-21: acceptance and skill reference checks, the dimension
 * enum, naming-dimension content rules, invalid UTF-8 paths, and the related
 * base-snapshot and filename fixes from review 6513611204.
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
  ]) delete env[key]
  env.GIT_CONFIG_GLOBAL = '/dev/null'
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_AUTHOR_NAME = 'Plan Refs Guard'
  env.GIT_AUTHOR_EMAIL = 'plan-refs@example.invalid'
  env.GIT_COMMITTER_NAME = 'Plan Refs Guard'
  env.GIT_COMMITTER_EMAIL = 'plan-refs@example.invalid'
  return env
})()
function task(overrides = {}) {
  return {
    key: 'PT1', title: 'Target', brief: 'Target one', dependsOn: [], scope: ['tests/fixtures/plan/'], outOfScope: [],
    dimension: 'structure', acceptance: ['done'], sensitivity: 'low', resources: [], approval: null, finish: null, ...overrides,
  }
}
function snapshotOf(tasks) {
  const source = { kind: 'itsaplan', project: 'dsh-cowork', initiativeId: 2, documentId: 9, documentVersion: 3, exportedAt: '2026-12-25T10:00:00.000Z' }
  const body = { schemaVersion: 1, key: 'PT', title: 'Refs', goal: 'Check refs', source, approval: null, tasks }
  return { ...body, checksum: snapshotChecksum(body) }
}
function finishFor(taskKey = 'PT1', overrides = {}) {
  const fields = { at: '2026-12-26T10:00:00.000Z', by: 'session', headSha: SHA, ...overrides }
  return { ...fields, checksum: finishChecksum('PT', taskKey, fields) }
}
function pair(taskOverrides = {}, changed = ['.plan/PT.lock.json']) {
  return {
    baseSnapshot: snapshotOf([task(taskOverrides)]),
    headSnapshot: snapshotOf([task({ ...taskOverrides, finish: finishFor('PT1') })]),
    changed,
  }
}
function pairInput(taskOverrides = {}, changed = ['.plan/PT.lock.json'], extra = {}) {
  return {
    prContext: true, eventName: 'pull_request', headBranch: 'task/PT-1-x', baseBranch: 'plan/PT-tooling',
    ...pair(taskOverrides, changed), baseSnapshotExists: true, headSnapshotExists: true,
    pathExists: () => true, basePathExists: () => true, ...extra,
  }
}
function errorRules(result) {
  return [...new Set(result.errors.map((entry) => entry.rule))]
}
function assertOnlyRule(result, rule) {
  assert.equal(result.ok, false)
  assert.equal(result.exitCode, EXIT_RULE)
  assert.deepEqual(errorRules(result), [rule])
  for (const error of result.errors) assert.match(error.message, new RegExp(`规则 ${String(rule)}`, 'u'))
}
// --- rules 17-18: reference recognition and checks --------------------------
test('rules 17-18: recognition rejects placeholders and trims punctuation while keeping script colons', () => {
  const good = extractReferences([
    '`npm run build`, `npm test`, `npm run --silent check:typescript`, `npm run gates -- static`,',
    '`npm run gates -- run check-plan-check`, `npm run dev:plan -- validate`,',
    '`gates:static/check-plan-check`, `gates:pr`, `tests/guards/a.test.mjs`。',
    '```',
    'npm run lint',
    'npm run build && npm run test:unit',
    '```',
  ].join('\n'))
  assert.deepEqual(
    good.map((ref) => ref.text),
    [
      'npm run build', 'npm test', 'npm run check:typescript', 'npm run gates -- static',
      'npm run gates -- run check-plan-check', 'npm run dev:plan -- validate',
      'gates:static/check-plan-check', 'gates:pr', 'tests/guards/a.test.mjs',
      'npm run lint', 'npm run build', 'npm run test:unit',
    ],
  )
  const punctuation = extractReferences(
    'npm run build. npm run build, (npm run build) `npm run build`: npm run build: npm run check:repo-rules: tests/a.test.mjs。 tests/b.test.ts',
  )
  assert.deepEqual(
    punctuation.filter((ref) => ref.kind === 'npm-script').map((ref) => ref.name),
    ['build', 'build', 'build', 'build', 'build', 'check:repo-rules'],
  )
  assert.deepEqual(
    punctuation.filter((ref) => ref.kind === 'test-path').map((ref) => ref.path),
    ['tests/a.test.mjs', 'tests/b.test.ts'],
  )
  assert.deepEqual(extractReferences([
    'npm run <script> npm run gates -- <mode> npm run gates -- run <gate> npm run dev:plan -- <cmd>',
    'npm run x$y gates:<mode> gates:<mode>/<gate> gates:pr/… tests/<name>.test.mjs tests/*.test.mjs tests/$x.test.mjs',
  ].join('\n')), [])
})
test('rules 17-18: names end at the first non-name character and keep adjacent references apart', () => {
  const one = (text) => extractReferences(text).map((ref) => ref.text)
  assert.deepEqual(one('运行 npm run build，然后看结果'), ['npm run build'])
  assert.deepEqual(one('`npm run build`和'), ['npm run build'])
  assert.deepEqual(one('先 npm run gates -- quick，再推送'), ['npm run gates -- quick'])
  assert.deepEqual(one('npm run dev:plan -- validate通过'), ['npm run dev:plan -- validate'])
  assert.deepEqual(one('npm run a&&npm run b'), ['npm run a', 'npm run b'])
  assert.deepEqual(one('npm run a/npm run b'), ['npm run a', 'npm run b'])
  assert.deepEqual(one('npm run a；npm run b'), ['npm run a', 'npm run b'])
  assert.deepEqual(one('npm run "build" npm run \'lint\' npm run `check:typescript`'), ['npm run build', 'npm run lint', 'npm run check:typescript'])
  const modes = extractReferences('npm run gates -- quick|pr')
  assert.deepEqual(modes.map((ref) => ref.mode), ['quick', 'pr'])
  assert.deepEqual(extractReferences('npm run dev:<name> npm run build$foo npm run build… npm run gates -- quick$ gates:pr…'), [])
})
test('rules 17-18: every reference form has an existing and a missing case', () => {
  const facts = {
    scripts: new Set(['build', 'test', 'gates', 'dev:plan']),
    existingPaths: new Set(['tests/a.test.mjs']),
  }
  for (const text of [
    'npm run build', 'npm test', 'npm run gates -- static', 'npm run gates -- run check-plan-check',
    'npm run dev:plan -- validate', 'gates:static/check-plan-check', 'gates:pr', 'tests/a.test.mjs',
  ]) {
    assert.deepEqual(checkReferences(extractReferences(text), facts), [], text)
  }
  const missingCases = [
    ['npm run nope', facts, /nope/u],
    ['npm test', { scripts: new Set() }, /test/u],
    ['npm run gates -- nope', { scripts: new Set(['gates']) }, /nope/u],
    ['npm run gates -- run nope', { scripts: new Set(['gates']) }, /nope/u],
    ['npm run dev:plan -- nope', { scripts: new Set(['dev:plan']) }, /nope/u],
    ['gates:nope', facts, /nope/u],
    ['gates:static/nope', facts, /nope/u],
    ['gates:unit/check-plan-check', facts, /不属于 mode/u],
    ['tests/missing.test.mjs', facts, /没有这个文件/u],
  ]
  for (const [text, caseFacts, pattern] of missingCases) {
    const missing = checkReferences(extractReferences(text), caseFacts)
    assert.equal(missing.length, 1, text)
    assert.match(missing[0].reasons.join('；'), pattern, text)
  }
})
test('rule 17 checks only target acceptance and warns when no reference is recognized', () => {
  const none = evaluatePlanCheck(pairInput())
  assert.equal(none.ok, true)
  assert.ok(none.warnings.some((entry) => entry.rule === 17 && entry.code === 'no_references'))
  const present = evaluatePlanCheck(pairInput(
    { acceptance: ['npm run build', 'tests/fixtures/plan/a.test.mjs'] },
    ['.plan/PT.lock.json'],
    { refFacts: { scripts: new Set(['build']), existingPaths: new Set(['tests/fixtures/plan/a.test.mjs']) } },
  ))
  assert.equal(present.ok, true)
  assert.equal(present.warnings.some((entry) => entry.rule === 17), false)
  const missing = evaluatePlanCheck(pairInput(
    { acceptance: ['done', 'npm run missing'] },
    ['.plan/PT.lock.json'],
    { refFacts: { scripts: new Set(), existingPaths: new Set() } },
  ))
  assertOnlyRule(missing, 17)
  assert.match(missing.errors[0].message, /第 2 条/u)
  assert.match(missing.errors[0].message, /npm run missing/u)
  const otherTask = { ...task({ key: 'PT2' }), acceptance: ['npm run missing-other'] }
  const base = snapshotOf([task(), otherTask])
  const head = snapshotOf([task({ finish: finishFor('PT1') }), otherTask])
  const ignored = evaluatePlanCheck({
    ...pairInput(), baseSnapshot: base, headSnapshot: head, refFacts: { scripts: new Set(), existingPaths: new Set() },
  })
  assert.equal(ignored.ok, true)
})
test('rule 18 reports the skill file, line, and missing reference', () => {
  const skillFiles = [{ path: '.agents/skills/demo/SKILL.md', text: '# Demo\nRun `npm run build`.\n' }]
  const pass = evaluatePlanCheck(pairInput({}, ['.plan/PT.lock.json'], {
    skillFiles, refFacts: { scripts: new Set(['build']), existingPaths: new Set() },
  }))
  assert.equal(pass.ok, true)
  const fail = evaluatePlanCheck(pairInput({}, ['.plan/PT.lock.json'], {
    skillFiles: [{ path: '.agents/skills/demo/SKILL.md', text: '# Demo\nRun `npm run missing`.\n' }],
    refFacts: { scripts: new Set(), existingPaths: new Set() },
  }))
  assertOnlyRule(fail, 18)
  assert.match(fail.errors[0].message, /\.agents\/skills\/demo\/SKILL\.md/u)
  assert.match(fail.errors[0].message, /第 2 行/u)
  assert.match(fail.errors[0].message, /npm run missing/u)
})
// --- rule 19: dimension enum ------------------------------------------------
test('rule 19: validateSnapshot accepts only behavior, structure, and naming for each Task', () => {
  for (const dimension of ['behavior', 'structure', 'naming']) {
    const result = validateSnapshot(snapshotOf([task({ dimension })]), { pathExists: () => true })
    assert.equal(result.ok, true, dimension)
  }
  const invalid = validateSnapshot(
    snapshotOf([task({ dimension: 'feature' }), task({ key: 'PT2', dimension: 'other' })]),
    { pathExists: () => true },
  )
  assert.equal(invalid.ok, false)
  assert.deepEqual(
    invalid.issues.filter((issue) => issue.code === 'invalid_value' && issue.path.endsWith('.dimension')).map((issue) => issue.path),
    ['$.tasks[0].dimension', '$.tasks[1].dimension'],
  )
  const check = evaluatePlanCheck({
    ...pairInput(),
    headSnapshot: snapshotOf([task({ dimension: 'feature', finish: finishFor('PT1') })]),
  })
  assertOnlyRule(check, 19)
  assert.match(check.errors[0].message, /invalid_value/u)
})
// --- rule 20: naming-dimension content --------------------------------------
function naming(oldText, newText, overrides = {}) {
  return {
    status: 'M', oldMode: '100644', newMode: '100644',
    oldPath: 'tests/fixtures/plan/a.mjs', newPath: 'tests/fixtures/plan/a.mjs',
    oldBytes: Buffer.from(oldText ?? ''), newBytes: Buffer.from(newText ?? ''), ...overrides,
  }
}
test('rule 20: identifier renames, file renames, and same-name local edits pass', () => {
  const identifier = evaluateNamingEntries([
    naming('const oldName = 1\nconsole.log(oldName)\n', 'const newName = 1\nconsole.log(newName)\n'),
  ])
  assert.equal(identifier.ok, true)
  assert.deepEqual(identifier.renames, [{ oldName: 'oldName', newName: 'newName' }])
  const importRename = evaluateNamingEntries([
    naming("import x from './old.mjs'\n", "import x from './new.mjs'\n", {
      status: 'R100', oldPath: 'tests/fixtures/plan/old.mjs', newPath: 'tests/fixtures/plan/new.mjs',
    }),
  ])
  assert.equal(importRename.ok, true)
  assert.deepEqual(importRename.renames, [{ oldName: './old.mjs', newName: './new.mjs' }])
  assert.equal(evaluateNamingEntries([
    naming('export const a = 1\n', 'export const a = 1\n', { status: 'R100', oldPath: 'a.mjs', newPath: 'b.mjs' }),
  ]).ok, true)
  assert.equal(evaluateNamingEntries([
    naming('const a = 1\nconst b = 2\n', 'const x = 1\nconst b = 2\n'),
  ]).ok, true)
  assert.equal(evaluateNamingEntries([naming('const  x = 1\n', 'const x = 1\n')]).ok, true)
  assert.equal(evaluateNamingEntries([naming('const x = check-import\n', 'const x = check-imports\n')]).ok, true)
  assert.equal(evaluateNamingEntries([naming('const p = docs/v1/a\n', 'const p = docs/v2/a\n')]).ok, true)
  assert.equal(evaluateNamingEntries([
    naming('', '', { status: 'R100', oldPath: 'a.bin', newPath: 'b.bin', oldBytes: Buffer.from([0, 1]), newBytes: Buffer.from([0, 1]) }),
  ]).ok, true)
})
test('rule 20: every forbidden content, entry, and mapping change fails with a reason', () => {
  const cases = [
    ['number change', [naming('const x = 1\n', 'const x = 2\n')], /数字和标点/u],
    ['keyword change', [naming('const x = true\n', 'const x = false\n')], /关键字/u],
    ['line added', [naming('const x = 1\n', 'const x = 1\nconst y = 2\n')], /行数不同/u],
    ['indent changed', [naming('  const x = 1\n', '\tconst x = 1\n')], /缩进不同/u],
    ['operator changed', [naming('const x = a + b\n', 'const x = a * b\n')], /其他字符不同/u],
    ['name count changed', [naming('const x = a + b\n', 'const x = a - b\n')], /名称数量不同/u],
    ['object number change', [naming('const x = {timeout:300}\n', 'const x = {timeout:600}\n')], /数值或字面量变化/u],
    ['object literal change', [naming('const x = {ok:true}\n', 'const x = {ok:false}\n')], /数值或字面量变化/u],
    ['ternary literal swap', [naming('const y = a?true:false\n', 'const y = a?false:true\n')], /数值或字面量变化/u],
    ['numeric suffix change', [naming('const d = y-1\n', 'const d = y-2\n')], /数值或字面量变化/u],
    ['version change', [naming('const v = left@1.2.3\n', 'const v = left@2.0.0\n')], /数值或字面量变化/u],
    ['name swap', [naming('f(a, b)\n', 'f(b, a)\n')], /名称互换或连锁改名，机器分不清/u],
    ['rename chain', [naming('const a = 1\nconst b = 2\n', 'const b = 1\nconst c = 2\n')], /名称互换或连锁改名，机器分不清/u],
    ['same old two new', [
      naming('const a = 1\n', 'const b = 1\n'),
      naming('const a = 2\n', 'const c = 2\n', { oldPath: 'b.mjs', newPath: 'b.mjs' }),
    ], /同时改成/u],
    ['added file', [naming('', 'x = 1\n', { status: 'A', oldMode: '000000' })], /新增文件/u],
    ['deleted file', [naming('x = 1\n', '', { status: 'D', newMode: '000000' })], /删除文件/u],
    ['copied file', [naming('x = 1\n', 'x = 1\n', { status: 'C100', oldPath: 'a.mjs', newPath: 'b.mjs' })], /复制文件/u],
    ['type change', [naming('x = 1\n', 'x = 1\n', { status: 'T' })], /文件类型变化/u],
    ['permission change', [naming('x = 1\n', 'x = 1\n', { newMode: '100755' })], /权限/u],
    ['submodule change', [naming('', '', { oldMode: '160000', newMode: '160000' })], /submodule/u],
    ['binary change', [naming('', '', { oldBytes: Buffer.from([0, 1]), newBytes: Buffer.from([0, 2]) })], /二进制/u],
  ]
  for (const [label, entries, pattern] of cases) {
    const result = evaluateNamingEntries(entries)
    assert.equal(result.ok, false, label)
    assert.ok(result.problems.some((problem) => pattern.test(problem.reason)), `${label}: ${JSON.stringify(result.problems)}`)
  }
})
test('rule 20: the check reports only rule 20 and the warning caps at twenty pairs', () => {
  const invalid = evaluatePlanCheck(pairInput({ dimension: 'naming' }, ['.plan/PT.lock.json'], {
    namingEntries: [naming('const x = true\n', 'const x = false\n')],
  }))
  assertOnlyRule(invalid, 20)
  const oldLine = Array.from({ length: 22 }, (_, index) => `old${String(index)}`).join(' ')
  const newLine = Array.from({ length: 22 }, (_, index) => `next${String(index)}`).join(' ')
  const pass = evaluatePlanCheck(pairInput({ dimension: 'naming' }, ['.plan/PT.lock.json'], {
    namingEntries: [naming(`${oldLine}\n`, `${newLine}\n`)],
  }))
  assert.equal(pass.ok, true)
  const warning = pass.warnings.find((entry) => entry.rule === 20)
  assert.ok(warning)
  assert.match(warning.message, /另有 2 对未列出/u)
})
test('rules 17, 18, and 20 cap itemized failures at ten with a remaining count', () => {
  const acceptance = Array.from({ length: 12 }, (_, index) => `npm run missing${String(index)}`)
  const r17 = evaluatePlanCheck(pairInput({ acceptance }, ['.plan/PT.lock.json'], {
    refFacts: { scripts: new Set(), existingPaths: new Set() },
  }))
  assertOnlyRule(r17, 17)
  assert.equal(r17.errors.length, 10)
  assert.match(r17.errors[9].message, /另有 2 条/u)
  const skillText = acceptance.join('\n')
  const r18 = evaluatePlanCheck(pairInput({}, ['.plan/PT.lock.json'], {
    skillFiles: [{ path: '.agents/skills/demo/SKILL.md', text: skillText }],
    refFacts: { scripts: new Set(), existingPaths: new Set() },
  }))
  assertOnlyRule(r18, 18)
  assert.equal(r18.errors.length, 10)
  assert.match(r18.errors[9].message, /另有 2 条/u)
  const oldLine = Array.from({ length: 12 }, (_, index) => `a.${String(index + 1)}`).join(' ')
  const newLine = Array.from({ length: 12 }, (_, index) => `a.${String(index + 101)}`).join(' ')
  const r20 = evaluatePlanCheck(pairInput({ dimension: 'naming' }, ['.plan/PT.lock.json'], {
    namingEntries: [naming(`${oldLine}\n`, `${newLine}\n`)],
  }))
  assertOnlyRule(r20, 20)
  assert.equal(r20.errors.length, 10)
  assert.match(r20.errors[9].message, /另有 2 条/u)
})
// --- real git: shallow-clone merges for rules 17, 18, and 20 ----------------
function git(args, cwd, options = {}) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: options.env ?? GIT_ENV })
  if (result.error !== undefined) throw result.error
  if (!options.allowFail && result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stdout}\n${result.stderr}`)
  }
  return result
}
function withTemp(run) {
  const root = mkdtempSync(join(tmpdir(), 'cowork-plan-refs-'))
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
function writeSnapshot(repo, snapshot) {
  writeFiles(repo, { '.plan/PT.lock.json': `${JSON.stringify(snapshot, null, 2)}\n` })
}
function initRepo(root, { baseSnapshot, baseFiles = {} } = {}) {
  const repo = join(root, 'repo')
  mkdirSync(repo, { recursive: true })
  git(['init', '-q', '-b', 'main'], repo)
  writeFiles(repo, { 'README.md': '# base\n', ...baseFiles })
  if (baseSnapshot !== null) writeSnapshot(repo, baseSnapshot)
  git(['add', '-A'], repo)
  git(['commit', '-q', '-m', 'base'], repo)
  git(['checkout', '-q', '-b', 'plan/PT-tooling'], repo)
  return repo
}
function mergeScenario(root, { baseSnapshot, baseFiles, branch = 'task/PT-1-x', action }) {
  const repo = initRepo(root, { baseSnapshot, baseFiles })
  git(['checkout', '-q', '-b', branch], repo)
  action(repo)
  git(['add', '-A'], repo)
  git(['commit', '-q', '-m', 'task'], repo)
  git(['checkout', '-q', 'plan/PT-tooling'], repo)
  git(['merge', '-q', '--no-ff', '-m', 'merge task', branch], repo)
  const clone = join(root, 'clone')
  const cloned = git(['clone', '-q', '--depth', '2', '--branch', 'plan/PT-tooling', pathToFileURL(repo).href, clone], root, { allowFail: true })
  assert.equal(cloned.status, 0, cloned.stderr)
  const result = spawnSync(process.execPath, [CHECK, '--root', clone, '--base', 'HEAD^1', '--json'], {
    cwd: clone,
    encoding: 'utf8',
    env: { ...GIT_ENV, GITHUB_EVENT_NAME: 'pull_request', [HEAD_REF_ENV]: branch, [BASE_REF_ENV]: 'plan/PT-tooling' },
    timeout: 60_000,
  })
  return { result, report: result.stdout.trim() === '' ? null : JSON.parse(result.stdout) }
}
test('real git: shallow clone covers rule 17 pass and fail', () => {
  for (const [acceptance, baseFiles, status, expected] of [
    [['npm run test:unit', 'tests/fixtures/plan/a.test.mjs'], { 'package.json': '{"name":"f","scripts":{"test:unit":"x"}}\n' }, 0, null],
    [['npm run missing-script'], {}, 1, [17]],
  ]) {
    withTemp((root) => {
      const { result, report } = mergeScenario(root, {
        baseSnapshot: snapshotOf([task({ acceptance })]),
        baseFiles,
        action: (repo) => {
          writeSnapshot(repo, snapshotOf([task({ acceptance, finish: finishFor('PT1') })]))
          writeFiles(repo, { 'tests/fixtures/plan/a.test.mjs': 'ok\n' })
        },
      })
      assert.equal(result.status, status, result.stderr)
      if (expected === null) assert.equal(report.warnings.some((entry) => entry.rule === 17), false)
      else assert.deepEqual(errorRules(report), expected)
    })
  }
})
test('real git: shallow clone covers rule 18 pass and fail', () => {
  const skill = (command) => `# Demo\nRun \`${command}\`.\n`
  for (const [files, status, expected] of [
    [{ 'package.json': '{"name":"f","scripts":{"build":"x"}}\n', '.agents/skills/demo/SKILL.md': skill('npm run build') }, 0, null],
    [{ '.agents/skills/demo/SKILL.md': skill('npm run missing-script') }, 1, [18]],
  ]) {
    withTemp((root) => {
      const { result, report } = mergeScenario(root, {
        baseSnapshot: snapshotOf([task()]), baseFiles: files,
        action: (repo) => writeSnapshot(repo, snapshotOf([task({ finish: finishFor('PT1') })])),
      })
      assert.equal(result.status, status, result.stderr)
      if (expected !== null) {
        assert.deepEqual(errorRules(report), expected)
        assert.match(report.errors[0].message, /第 2 行/u)
      }
    })
  }
})
test('real git: shallow clone covers rule 20 pass and fail', () => {
  const namingTask = task({ dimension: 'naming' })
  for (const [oldText, newText, status, warning] of [
    ['export const oldName = 1\nconsole.log(oldName)\n', 'export const newName = 1\nconsole.log(newName)\n', 0, true],
    ['export const flag = true\n', 'export const flag = false\n', 1, false],
  ]) {
    withTemp((root) => {
      const { result, report } = mergeScenario(root, {
        baseSnapshot: snapshotOf([namingTask]),
        baseFiles: { 'tests/fixtures/plan/a.mjs': oldText },
        action: (repo) => {
          writeSnapshot(repo, snapshotOf([{ ...namingTask, finish: finishFor('PT1') }]))
          writeFiles(repo, { 'tests/fixtures/plan/a.mjs': newText })
        },
      })
      assert.equal(result.status, status, result.stderr)
      if (warning) assert.ok(report.warnings.some((entry) => entry.rule === 20 && entry.code === 'naming_renames'))
      else assert.deepEqual(errorRules(report), [20])
    })
  }
})
// --- rule 21 and the base-snapshot/filename fixes ---------------------------
function rawTree(repo, entries) {
  const input = Buffer.concat(entries.flatMap(([mode, type, oid, name]) => [
    Buffer.from(`${mode} ${type} ${oid}\t`), Buffer.from(name), Buffer.from([0]),
  ]))
  const result = spawnSync('git', ['mktree', '-z'], { cwd: repo, input, encoding: 'utf8', env: GIT_ENV })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}
function runCheck(cwd, args, env) {
  return spawnSync(process.execPath, [CHECK, '--root', cwd, ...args, '--json'], {
    cwd, encoding: 'utf8', env: { ...GIT_ENV, GITHUB_EVENT_NAME: 'pull_request', ...env }, timeout: 60_000,
  })
}
test('rule 21: invalid UTF-8 paths fail managed PRs, stay distinct, and leave unmanaged PRs alone', () => {
  withTemp((root) => {
    const repo = join(root, 'repo')
    mkdirSync(repo)
    git(['init', '-q', '-b', 'main'], repo)
    writeFiles(repo, { 'README.md': '# base\n' })
    git(['add', '-A'], repo)
    git(['commit', '-q', '-m', 'base'], repo)
    const base = git(['rev-parse', 'HEAD'], repo).stdout.trim()
    const blob = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: 'x\n', encoding: 'utf8', env: GIT_ENV })
    assert.equal(blob.status, 0, blob.stderr)
    const oid = blob.stdout.trim()
    const srcTree = rawTree(repo, [
      ['100644', 'blob', oid, Buffer.concat([Buffer.from('bad-'), Buffer.from([0xff]), Buffer.from('.txt')])],
      ['100644', 'blob', oid, Buffer.from('good-\ufffd.txt')],
    ])
    const readmeOid = git(['rev-parse', `${base}:README.md`], repo).stdout.trim()
    const tree = rawTree(repo, [['100644', 'blob', readmeOid, 'README.md'], ['040000', 'tree', srcTree, 'src']])
    const commit = git(['commit-tree', tree, '-p', base, '-m', 'head'], repo).stdout.trim()
    git(['update-ref', 'refs/heads/plan/PT-tooling', commit], repo)
    const validTree = rawTree(repo, [
      ['100644', 'blob', readmeOid, 'README.md'],
      ['040000', 'tree', rawTree(repo, [['100644', 'blob', oid, 'ok.txt']]), 'src'],
    ])
    const validCommit = git(['commit-tree', validTree, '-p', base, '-m', 'valid'], repo).stdout.trim()
    git(['update-ref', 'refs/heads/plan/PT-valid', validCommit], repo)
    const valid = runCheck(repo, ['--base', 'main', '--head', validCommit], { [HEAD_REF_ENV]: 'plan/PT-valid', [BASE_REF_ENV]: 'main' })
    assert.equal(valid.status, 0, valid.stderr)
    assert.equal(JSON.parse(valid.stdout).errors.some((entry) => entry.rule === 21), false)
    const managed = runCheck(repo, ['--base', 'main', '--head', commit], { [HEAD_REF_ENV]: 'plan/PT-tooling', [BASE_REF_ENV]: 'main' })
    assert.equal(managed.status, 1, managed.stderr)
    const report = JSON.parse(managed.stdout)
    assert.deepEqual(errorRules(report), [21])
    assert.match(report.errors[0].message, /UTF-8/u)
    assert.match(report.errors[0].message, /文件名/u)
    assert.equal(report.changed.length, 2)
    assert.equal(new Set(report.changed).size, 2)
    assert.ok(report.changed.some((path) => path.includes('0x')))
    assert.ok(report.changed.some((path) => path.includes('\ufffd')))
    const unmanaged = runCheck(repo, ['--base', 'main', '--head', commit], { [HEAD_REF_ENV]: 'agent/topic', [BASE_REF_ENV]: 'main' })
    assert.equal(unmanaged.status, 0, unmanaged.stderr)
    const unmanagedReport = JSON.parse(unmanaged.stdout)
    assert.equal(unmanagedReport.managed, false)
    assert.deepEqual(unmanagedReport.errors, [])
    assert.equal(unmanagedReport.changed.length, 2)
  })
})
function baseWithSnapshotEntry(root, entry) {
  const repo = join(root, 'repo')
  mkdirSync(repo, { recursive: true })
  git(['init', '-q', '-b', 'main'], repo)
  writeFiles(repo, { 'README.md': '# base\n' })
  if (entry === 'symlink') {
    mkdirSync(join(repo, '.plan'), { recursive: true })
    symlinkSync('nowhere', join(repo, '.plan', 'PT.lock.json'))
    git(['add', '-A'], repo)
  } else {
    git(['add', 'README.md'], repo)
    git(['update-index', '--add', '--cacheinfo', `160000,${'9'.repeat(40)},.plan/PT.lock.json`], repo)
  }
  git(['commit', '-q', '-m', 'base'], repo)
  return repo
}
test('base snapshots are read only for task-to-plan and read failures fail rule 12', () => {
  for (const [headBranch, baseBranch, baseRef] of [
    ['plan/PT-tooling', 'main', 'main'],
    ['sync/PT-20261226', 'plan/PT-tooling', 'plan/PT-tooling'],
  ]) {
    withTemp((root) => {
      const repo = baseWithSnapshotEntry(root, 'gitlink')
      if (baseRef !== 'main') git(['branch', baseRef, 'main'], repo)
      git(['checkout', '-q', '-b', headBranch], repo)
      writeSnapshot(repo, snapshotOf([task()]))
      git(['add', '-A'], repo)
      git(['commit', '-q', '-m', 'head'], repo)
      const result = runCheck(repo, ['--base', baseRef, '--head', 'HEAD'], { [HEAD_REF_ENV]: headBranch, [BASE_REF_ENV]: baseBranch })
      assert.equal(result.status, 0, result.stderr)
      assert.equal(JSON.parse(result.stdout).ok, true)
    })
  }
  for (const kind of ['gitlink', 'symlink']) {
    withTemp((root) => {
      const repo = baseWithSnapshotEntry(root, kind)
      git(['checkout', '-q', '-b', 'plan/PT-tooling'], repo)
      const baseSha = git(['rev-parse', 'HEAD'], repo).stdout.trim()
      git(['checkout', '-q', '-b', 'task/PT-1-x'], repo)
      if (kind === 'symlink') rmSync(join(repo, '.plan', 'PT.lock.json'), { force: true })
      writeSnapshot(repo, snapshotOf([task({ finish: finishFor('PT1') })]))
      git(['add', '-A'], repo)
      git(['commit', '-q', '-m', 'task'], repo)
      const result = runCheck(repo, ['--base', baseSha, '--head', 'HEAD'], {
        [HEAD_REF_ENV]: 'task/PT-1-x', [BASE_REF_ENV]: 'plan/PT-tooling',
      })
      assert.equal(result.status, 1, result.stderr)
      const report = JSON.parse(result.stdout)
      assert.deepEqual(errorRules(report), [12])
      assert.match(report.errors[0].message, /base/u)
    })
  }
})