import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
    'GITHUB_EVENT_NAME', 'PLAN_CHECK_HEAD_REF', 'PLAN_CHECK_BASE_REF',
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
test('rules 17-18: quoted script names and run keyword still check later tokens', () => {
  for (const [text, pattern] of [
    ['npm run "gates" -- made-up-mode', /mode/u],
    ['npm run gates -- "run" made-up-gate', /gate/u],
    ["npm run 'dev:plan' -- made-up-command", /dev:plan 命令/u],
  ]) {
    const refs = extractReferences(text)
    assert.equal(refs.length, 1, text)
    const missing = checkReferences(refs, { scripts: new Set(['gates', 'dev:plan']), existingPaths: new Set() })
    assert.equal(missing.length, 1, text)
    assert.match(missing[0].reasons.join('；'), pattern, text)
  }
  const wrapped = extractReferences('`npm run gates -- quick`')
  assert.equal(wrapped.length, 1)
  assert.equal(wrapped[0].mode, 'quick')
  assert.deepEqual(checkReferences(wrapped, { scripts: new Set(['gates']), existingPaths: new Set() }), [])
})
test('rules 17-18: gates non-mode commands check only the npm script', () => {
  const facts = { scripts: new Set(['gates']), existingPaths: new Set() }
  for (const text of ['npm run gates -- report', 'npm run gates -- report --since HEAD', 'npm run gates -- heavy:rerun 123']) {
    const refs = extractReferences(text)
    assert.deepEqual(refs.map((ref) => ref.kind), ['npm-script'], text)
    assert.equal(refs[0].name, 'gates', text)
    assert.deepEqual(checkReferences(refs, facts), [], text)
  }
  const missingScript = checkReferences(extractReferences('npm run gates -- report'), { scripts: new Set() })
  assert.equal(missingScript.length, 1)
  assert.match(missingScript[0].reasons.join('；'), /scripts 没有 "gates"/u)
  const missingGate = checkReferences(extractReferences('npm run gates -- run made-up-gate'), facts)
  assert.equal(missingGate.length, 1)
  assert.match(missingGate[0].reasons.join('；'), /gate/u)
  const unknownMode = checkReferences(extractReferences('npm run gates -- made-up-mode'), facts)
  assert.equal(unknownMode.length, 1)
  assert.match(unknownMode[0].reasons.join('；'), /mode/u)
})
test('rules 17-18: test paths allow non-ASCII content and stop at boundaries', () => {
  const paths = (text) => extractReferences(text).filter((ref) => ref.kind === 'test-path').map((ref) => ref.path)
  assert.deepEqual(paths('tests/验收.test.mjs'), ['tests/验收.test.mjs'])
  assert.deepEqual(paths('tests/input+output.test.mjs'), ['tests/input+output.test.mjs'])
  assert.deepEqual(paths('tests/x.test.mjs，和tests/y.test.mjs'), ['tests/x.test.mjs', 'tests/y.test.mjs'])
  assert.deepEqual(paths('tests/x.test.mjs。'), ['tests/x.test.mjs'])
  assert.deepEqual(paths('tests/x.test.mjs5 tests/x.test.mjs-bak tests/x.test.mjs_x tests/x.test.mjs.bak'), [])
  assert.deepEqual(extractReferences('tests/<name>.test.mjs tests/*.test.mjs tests/$x.test.mjs tests/….test.mjs'), [])
  const facts = {
    scripts: new Set(),
    existingPaths: new Set(['tests/验收.test.mjs', 'tests/input+output.test.mjs']),
  }
  assert.deepEqual(checkReferences(extractReferences('tests/验收.test.mjs'), facts), [])
  assert.equal(checkReferences(extractReferences('tests/未写.test.mjs'), facts).length, 1)
})
test('rules 17-18: markdown bold after a name is a boundary, not a placeholder', () => {
  const one = (text) => extractReferences(text).map((ref) => ref.text)
  assert.deepEqual(one('**npm run build**'), ['npm run build'])
  assert.deepEqual(one('**npm test**'), ['npm test'])
  assert.deepEqual(one('npm run build** also'), ['npm run build'])
  assert.deepEqual(one('npm run build* npm run test:* npm run <script>'), [])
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
test('rule 7: importing check.mjs from stdin works without runnable CLI side effects', () => {
  const code = `import { evaluatePlanCheck } from ${JSON.stringify(pathToFileURL(CHECK).href)}\nconsole.log(typeof evaluatePlanCheck)\n`
  const result = spawnSync(process.execPath, ['--input-type=module', '-'], {
    cwd: ROOT, input: code, encoding: 'utf8', env: GIT_ENV, timeout: 60_000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^function$/mu)
})
// --- rule 20: naming-dimension content --------------------------------------
function naming(oldText, newText, overrides = {}) {
  return {
    status: 'M', oldMode: '100644', newMode: '100644',
    oldPath: 'tests/fixtures/plan/a.mjs', newPath: 'tests/fixtures/plan/a.mjs',
    oldBytes: Buffer.from(oldText ?? ''), newBytes: Buffer.from(newText ?? ''), ...overrides,
  }
}
function textFile(oldText, newText, overrides = {}) {
  return naming(oldText, newText, {
    oldPath: 'tests/fixtures/plan/a.md', newPath: 'tests/fixtures/plan/a.md', ...overrides,
  })
}
test('rule 20: code files allow identifier, import, template, JSX, comment, and type renames', () => {
  const cases = [
    ['local variable', 'const oldName = 1\nconsole.log(oldName)\n', 'const newName = 1\nconsole.log(newName)\n', [{ oldName: 'oldName', newName: 'newName' }]],
    ['import path', "import x from './old.mjs'\n", "import x from './new.mjs'\n", [{ oldName: './old.mjs', newName: './new.mjs' }]],
    ['template identifier', 'const t = `hi ${oldName}`\n', 'const t = `hi ${newName}`\n', [{ oldName: 'oldName', newName: 'newName' }]],
    ['comment name', '// oldName\nconst x = 1\n', '// newName\nconst x = 1\n', [{ oldName: 'oldName', newName: 'newName' }]],
    ['JSDoc name', '/** oldName */\nconst x = 1\n', '/** newName */\nconst x = 1\n', [{ oldName: 'oldName', newName: 'newName' }]],
    ['JSX component', 'const view = <OldBox title="x" />\n', 'const view = <NewBox title="x" />\n', [{ oldName: 'OldBox', newName: 'NewBox' }], { suffix: '.jsx' }],
    ['TS type name', 'type OldType = string\nconst x: OldType = "a"\n', 'type NewType = string\nconst x: NewType = "a"\n', [{ oldName: 'OldType', newName: 'NewType' }], { suffix: '.ts' }],
  ]
  for (const [label, oldText, newText, renames, options = {}] of cases) {
    const suffix = options.suffix ?? '.mjs'
    const result = evaluateNamingEntries([
      naming(oldText, newText, {
        oldPath: `tests/fixtures/plan/a${suffix}`, newPath: `tests/fixtures/plan/a${suffix}`,
      }),
    ])
    assert.equal(result.ok, true, `${label}: ${JSON.stringify(result.problems)}`)
    assert.deepEqual(result.renames, renames, label)
  }
  assert.equal(evaluateNamingEntries([
    naming('const a = 1\nconst b = 2\n', 'const x = 1\nconst b = 2\n'),
  ]).ok, true)
  assert.equal(evaluateNamingEntries([naming('const  x = 1\n', 'const x = 1\n')]).ok, true)
})
test('rule 20: code files reject syntax errors and non-identifier token changes', () => {
  const cases = [
    ['division to subtraction', 'export const result = value/2\n', 'export const result = value-2\n', /记号种类不同/u],
    ['ternary swap', 'export const result = flag?this:obj\n', 'export const result = flag?obj:this\n', /记号种类不同/u],
    ['logical operator', 'export const ok = a&&b\n', 'export const ok = a||b\n', /记号种类不同/u],
    ['string whitespace', 'export const s = "a  b"\n', 'export const s = "a b"\n', /其他字符不同/u],
    ['regex content', 'export const r = /old/g\n', 'export const r = /new/g\n', /其他记号内容不同/u],
    ['number change', 'export const n = 1\n', 'export const n = 2\n', /其他记号内容不同/u],
    ['optional chain', 'export const v = a.b\n', 'export const v = a?.b\n', /记号种类不同|记号数量不同/u],
    ['equality operator', 'export const e = a == b\n', 'export const e = a === b\n', /记号种类不同/u],
    ['syntax error', 'export const x = (\n', 'export const x = 1\n', /无法解析/u],
    ['quote kind', "export const q = 'a'\n", 'export const q = "a"\n', /引号种类不同/u],
    ['line added', 'export const x = 1\n', 'export const x = 1\nexport const y = 2\n', /行数不同/u],
    ['indent changed', '  const x = 1\n', '\tconst x = 1\n', /缩进不同/u],
  ]
  for (const [label, oldText, newText, pattern] of cases) {
    const result = evaluateNamingEntries([naming(oldText, newText)])
    assert.equal(result.ok, false, label)
    assert.ok(result.problems.some((problem) => pattern.test(problem.reason)), `${label}: ${JSON.stringify(result.problems)}`)
  }
})
test('rule 20: non-code text files allow renames and same-name local edits', () => {
  assert.equal(evaluateNamingEntries([textFile('const a = 1\nconst b = 2\n', 'const x = 1\nconst b = 2\n')]).ok, true)
  assert.equal(evaluateNamingEntries([textFile('const  x = 1\n', 'const x = 1\n')]).ok, true)
  assert.equal(evaluateNamingEntries([textFile('const x = check-import\n', 'const x = check-imports\n')]).ok, true)
  assert.equal(evaluateNamingEntries([textFile('const p = docs/v1/a\n', 'const p = docs/v2/a\n')]).ok, true)
})
test('rule 20: every forbidden text, entry, and mapping change fails with a reason', () => {
  const cases = [
    ['number change', [textFile('const x = 1\n', 'const x = 2\n')], /数字和标点/u],
    ['keyword change', [textFile('const x = true\n', 'const x = false\n')], /关键字/u],
    ['line added', [textFile('const x = 1\n', 'const x = 1\nconst y = 2\n')], /行数不同/u],
    ['indent changed', [textFile('  const x = 1\n', '\tconst x = 1\n')], /缩进不同/u],
    ['operator changed', [textFile('const x = a + b\n', 'const x = a * b\n')], /其他字符不同/u],
    ['name count changed', [textFile('const x = a + b\n', 'const x = a - b\n')], /名称数量不同/u],
    ['object number change', [textFile('const x = {timeout:300}\n', 'const x = {timeout:600}\n')], /数值或字面量变化/u],
    ['object literal change', [textFile('const x = {ok:true}\n', 'const x = {ok:false}\n')], /数值或字面量变化/u],
    ['ternary literal swap', [textFile('const y = a?true:false\n', 'const y = a?false:true\n')], /数值或字面量变化/u],
    ['numeric suffix change', [textFile('const d = y-1\n', 'const d = y-2\n')], /数值或字面量变化/u],
    ['version change', [textFile('const v = left@1.2.3\n', 'const v = left@2.0.0\n')], /数值或字面量变化/u],
    ['name swap', [textFile('f(a, b)\n', 'f(b, a)\n')], /名称互换或连锁改名，机器分不清/u],
    ['rename chain', [textFile('const a = 1\nconst b = 2\n', 'const b = 1\nconst c = 2\n')], /名称互换或连锁改名，机器分不清/u],
    ['same old two new', [
      textFile('const a = 1\n', 'const b = 1\n'),
      textFile('const a = 2\n', 'const c = 2\n', { oldPath: 'tests/fixtures/plan/b.md', newPath: 'tests/fixtures/plan/b.md' }),
    ], /同时改成/u],
    ['added file', [textFile('', 'x = 1\n', { status: 'A', oldMode: '000000' })], /新增文件/u],
    ['deleted file', [textFile('x = 1\n', '', { status: 'D', newMode: '000000' })], /删除文件/u],
    ['copied file', [textFile('x = 1\n', 'x = 1\n', {
      status: 'C100', oldPath: 'tests/fixtures/plan/a.md', newPath: 'tests/fixtures/plan/b.md',
    })], /复制文件/u],
    ['type change', [textFile('x = 1\n', 'x = 1\n', { status: 'T' })], /文件类型变化/u],
    ['permission change', [textFile('x = 1\n', 'x = 1\n', { newMode: '100755' })], /权限/u],
    ['submodule change', [textFile('', '', { oldMode: '160000', newMode: '160000' })], /submodule/u],
    ['binary change', [textFile('', '', { oldBytes: Buffer.from([0, 1]), newBytes: Buffer.from([0, 2]) })], /二进制/u],
  ]
  for (const [label, entries, pattern] of cases) {
    const result = evaluateNamingEntries(entries)
    assert.equal(result.ok, false, label)
    assert.ok(result.problems.some((problem) => pattern.test(problem.reason)), `${label}: ${JSON.stringify(result.problems)}`)
  }
})
test('rule 20: non-ASCII-letter identifiers rename in code while the text-rule name charset stays unchanged', () => {
  const code = evaluateNamingEntries([
    naming('export const 名称 = 1\nconsole.log(名称)\n', 'export const 新名称 = 1\nconsole.log(新名称)\n'),
  ])
  assert.equal(code.ok, true, JSON.stringify(code.problems))
  assert.deepEqual(code.renames, [{ oldName: '名称', newName: '新名称' }])
  assert.equal(evaluateNamingEntries([naming('export const 名称 = 1\n', 'export const 名称 = 2\n')]).ok, false)
  const text = evaluateNamingEntries([textFile('const 名称 = 1\n', 'const 新名称 = 1\n')])
  assert.equal(text.ok, false)
  assert.ok(text.problems.some((problem) => /其他字符不同/u.test(problem.reason)))
})

test('rule 20: the check reports only rule 20 and the warning caps at twenty pairs', () => {
  const invalid = evaluatePlanCheck(pairInput({ dimension: 'naming' }, ['.plan/PT.lock.json'], {
    namingEntries: [naming('const x = true\n', 'const x = false\n')],
  }))
  assertOnlyRule(invalid, 20)
  const oldLine = Array.from({ length: 22 }, (_, index) => `old${String(index)}`).join(' ')
  const newLine = Array.from({ length: 22 }, (_, index) => `next${String(index)}`).join(' ')
  const pass = evaluatePlanCheck(pairInput({ dimension: 'naming' }, ['.plan/PT.lock.json'], {
    namingEntries: [textFile(`${oldLine}\n`, `${newLine}\n`)],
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
    namingEntries: [textFile(`${oldLine}\n`, `${newLine}\n`)],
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
    ['export const result = value/2\n', 'export const result = value-2\n', 1, false],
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
test('real git: rule 20 naming reads ignore a nonexistent GIT_DIR', () => {
  const namingTask = task({ dimension: 'naming' })
  withTemp((root) => {
    const repo = initRepo(root, {
      baseSnapshot: snapshotOf([namingTask]),
      baseFiles: { 'tests/fixtures/plan/a.mjs': 'export const oldName = 1\nconsole.log(oldName)\n' },
    })
    git(['checkout', '-q', '-b', 'task/PT-1-x'], repo)
    writeSnapshot(repo, snapshotOf([{ ...namingTask, finish: finishFor('PT1') }]))
    writeFiles(repo, { 'tests/fixtures/plan/a.mjs': 'export const newName = 1\nconsole.log(newName)\n' })
    git(['add', '-A'], repo)
    git(['commit', '-q', '-m', 'task'], repo)
    const baseSha = git(['rev-parse', 'HEAD^'], repo).stdout.trim()
    const headSha = git(['rev-parse', 'HEAD'], repo).stdout.trim()
    const script = `
      import { evaluatePlanCheck } from ${JSON.stringify(pathToFileURL(CHECK).href)}
      const input = ${JSON.stringify(pairInput({ dimension: 'naming' }, ['.plan/PT.lock.json', 'tests/fixtures/plan/a.mjs']))}
      input.gitContext = { root: process.cwd(), baseSha: '${baseSha}', headSha: '${headSha}', env: process.env }
      const result = evaluatePlanCheck(input)
      console.log(JSON.stringify(result))
      process.exitCode = result.ok ? 0 : 1
    `
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: repo, encoding: 'utf8', timeout: 60_000,
      env: { ...GIT_ENV, GIT_DIR: join(root, 'missing-git-dir') },
    })
    assert.equal(child.status, 0, child.stdout + child.stderr)
    assert.match(child.stdout, /naming_renames/u)
  })
})

test('real git: rule 20 lists Git file renames and fails when similarity is too low', () => {
  const namingTask = task({ dimension: 'naming' })
  withTemp((root) => {
    const { result, report } = mergeScenario(root, {
      baseSnapshot: snapshotOf([namingTask]),
      baseFiles: { 'tests/fixtures/plan/old-file.mjs': 'export const kept = 1\n' },
      action: (repo) => {
        writeSnapshot(repo, snapshotOf([{ ...namingTask, finish: finishFor('PT1') }]))
        renameSync(join(repo, 'tests/fixtures/plan/old-file.mjs'), join(repo, 'tests/fixtures/plan/new-file.mjs'))
      },
    })
    assert.equal(result.status, 0, result.stderr)
    const warning = report.warnings.find((entry) => entry.rule === 20 && entry.code === 'naming_renames')
    assert.ok(warning)
    assert.match(warning.message, /old-file\.mjs/u)
    assert.match(warning.message, /new-file\.mjs/u)
  })
  withTemp((root) => {
    const { result, report } = mergeScenario(root, {
      baseSnapshot: snapshotOf([namingTask]),
      baseFiles: {
        'tests/fixtures/plan/old-mod.mjs': 'export const kept = 1\n',
        'tests/fixtures/plan/consumer.mjs': "import { kept } from './old-mod.mjs'\n",
      },
      action: (repo) => {
        writeSnapshot(repo, snapshotOf([{ ...namingTask, finish: finishFor('PT1') }]))
        renameSync(join(repo, 'tests/fixtures/plan/old-mod.mjs'), join(repo, 'tests/fixtures/plan/new-mod.mjs'))
        writeFiles(repo, { 'tests/fixtures/plan/consumer.mjs': "import { kept } from './new-mod.mjs'\n" })
      },
    })
    assert.equal(result.status, 0, result.stderr)
    const warning = report.warnings.find((entry) => entry.rule === 20 && entry.code === 'naming_renames')
    assert.ok(warning)
    assert.match(warning.message, /old-mod\.mjs/u)
    assert.match(warning.message, /new-mod\.mjs/u)
    assert.match(warning.message, /\.\/old-mod\.mjs/u)
  })
  withTemp((root) => {
    const oldNames = Array.from({ length: 19 }, (_, index) => `old${String(index)}`).join(' ')
    const newNames = Array.from({ length: 19 }, (_, index) => `next${String(index)}`).join(' ')
    const { result, report } = mergeScenario(root, {
      baseSnapshot: snapshotOf([namingTask]),
      baseFiles: {
        'tests/fixtures/plan/names.md': `${oldNames}\n`,
        'tests/fixtures/plan/one.md': 'one\n',
        'tests/fixtures/plan/two.md': 'two\n',
      },
      action: (repo) => {
        writeSnapshot(repo, snapshotOf([{ ...namingTask, finish: finishFor('PT1') }]))
        writeFiles(repo, { 'tests/fixtures/plan/names.md': `${newNames}\n` })
        renameSync(join(repo, 'tests/fixtures/plan/one.md'), join(repo, 'tests/fixtures/plan/one-new.md'))
        renameSync(join(repo, 'tests/fixtures/plan/two.md'), join(repo, 'tests/fixtures/plan/two-new.md'))
      },
    })
    assert.equal(result.status, 0, result.stderr)
    const warning = report.warnings.find((entry) => entry.rule === 20 && entry.code === 'naming_renames')
    assert.ok(warning)
    assert.match(warning.message, /另有 1 对未列出/u)
  })
  withTemp((root) => {
    const { result, report } = mergeScenario(root, {
      baseSnapshot: snapshotOf([namingTask]),
      baseFiles: { 'tests/fixtures/plan/tiny-a.mjs': 'alpha\nbeta\ngamma\ndelta\nepsilon\nzeta\neta\ntheta\n' },
      action: (repo) => {
        writeSnapshot(repo, snapshotOf([{ ...namingTask, finish: finishFor('PT1') }]))
        rmSync(join(repo, 'tests/fixtures/plan/tiny-a.mjs'))
        writeFiles(repo, { 'tests/fixtures/plan/tiny-b.mjs': 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n' })
      },
    })
    assert.equal(result.status, 1, result.stderr)
    assert.deepEqual(errorRules(report), [20])
    assert.ok(report.errors.some((entry) => /新增文件/u.test(entry.message)))
    assert.ok(report.errors.some((entry) => /删除文件/u.test(entry.message)))
    assert.ok(report.errors.every((entry) => /两个 PR/u.test(entry.message) && /structure/u.test(entry.message)))
  })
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
test('rule 21: paths with the same lossy decoding stay distinct', () => {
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
      ['100644', 'blob', oid, Buffer.from('bad-\ufffd.txt')],
    ])
    const readmeOid = git(['rev-parse', `${base}:README.md`], repo).stdout.trim()
    const tree = rawTree(repo, [['100644', 'blob', readmeOid, 'README.md'], ['040000', 'tree', srcTree, 'src']])
    const commit = git(['commit-tree', tree, '-p', base, '-m', 'head'], repo).stdout.trim()
    git(['update-ref', 'refs/heads/plan/PT-tooling', commit], repo)
    const managed = runCheck(repo, ['--base', 'main', '--head', commit], {
      [HEAD_REF_ENV]: 'plan/PT-tooling', [BASE_REF_ENV]: 'main',
    })
    assert.equal(managed.status, 1, managed.stderr)
    const report = JSON.parse(managed.stdout)
    assert.deepEqual(errorRules(report), [21])
    assert.equal(report.changed.length, 2)
    assert.equal(new Set(report.changed).size, 2)
    assert.ok(report.changed.some((path) => path.includes('0x')))
    assert.ok(report.changed.some((path) => path.includes('\ufffd')))
  })
})
test('rule 1: leading U+FEFF is preserved in changed, renamed, scope, and snapshot paths', () => {
  const namingTask = task({ dimension: 'naming' })
  const bomContent = evaluateNamingEntries([textFile('\uFEFFconst oldName = 1\n', 'const oldName = 1\n')])
  assert.equal(bomContent.ok, false)
  withTemp((root) => {
    const { result, report } = mergeScenario(root, {
      baseSnapshot: snapshotOf([namingTask]),
      action: (repo) => {
        writeSnapshot(repo, snapshotOf([{ ...namingTask, finish: finishFor('PT1') }]))
        writeFiles(repo, { '\uFEFF.plan/PT.lock.json': 'x\n' })
      },
    })
    assert.equal(result.status, 1, result.stderr)
    assert.ok(report.changed.includes('\uFEFF.plan/PT.lock.json'))
    assert.ok(report.errors.some((entry) => entry.rule === 20 && entry.message.includes('\uFEFF.plan/PT.lock.json')))
  })
  withTemp((root) => {
    const { result, report } = mergeScenario(root, {
      baseSnapshot: snapshotOf([task({ scope: ['src/'] })]),
      action: (repo) => {
        writeSnapshot(repo, snapshotOf([task({ scope: ['src/'], finish: finishFor('PT1') })]))
        writeFiles(repo, { '\uFEFFsrc/a.mjs': 'x\n' })
      },
    })
    assert.equal(result.status, 1, result.stderr)
    assert.deepEqual(errorRules(report), [15])
    assert.ok(report.changed.includes('\uFEFFsrc/a.mjs'))
    assert.match(report.errors[0].message, /\uFEFFsrc\/a\.mjs/u)
    assert.match(report.errors[0].message, /不在 scope/u)
  })
  withTemp((root) => {
    const { result, report } = mergeScenario(root, {
      baseSnapshot: snapshotOf([namingTask]),
      baseFiles: { 'tests/fixtures/plan/\uFEFFold-file.mjs': 'export const kept = 1\n' },
      action: (repo) => {
        writeSnapshot(repo, snapshotOf([{ ...namingTask, finish: finishFor('PT1') }]))
        renameSync(
          join(repo, 'tests/fixtures/plan/\uFEFFold-file.mjs'),
          join(repo, 'tests/fixtures/plan/\uFEFFnew-file.mjs'),
        )
      },
    })
    assert.equal(result.status, 0, result.stderr)
    const warning = report.warnings.find((entry) => entry.rule === 20 && entry.code === 'naming_renames')
    assert.ok(warning)
    assert.match(warning.message, /\uFEFFold-file\.mjs/u)
    assert.match(warning.message, /\uFEFFnew-file\.mjs/u)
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
  for (const [headBranch, baseBranch, baseRef, expectedStatus] of [
    ['plan/PT-tooling', 'main', 'main', 0],
    ['sync/PT-20261226', 'plan/PT-tooling', 'plan/PT-tooling', 1],
  ]) {
    withTemp((root) => {
      const repo = baseWithSnapshotEntry(root, 'gitlink')
      const mainSha = git(['rev-parse', 'HEAD'], repo).stdout.trim()
      if (baseRef !== 'main') {
        git(['branch', baseRef, 'main'], repo)
        git(['update-ref', 'refs/remotes/origin/main', mainSha], repo)
      }
      git(['checkout', '-q', '-b', headBranch], repo)
      writeSnapshot(repo, snapshotOf([task({ finish: finishFor('PT1') })]))
      git(['add', '-A'], repo)
      git(['commit', '-q', '-m', 'head'], repo)
      const result = runCheck(repo, ['--base', baseRef, '--head', 'HEAD'], { [HEAD_REF_ENV]: headBranch, [BASE_REF_ENV]: baseBranch })
      assert.equal(result.status, expectedStatus, result.stderr)
      const report = JSON.parse(result.stdout)
      if (expectedStatus === 0) assert.equal(report.ok, true)
      else {
        assert.equal(report.errors.some((entry) => entry.rule === 12), false)
        assert.ok(report.errors.some((entry) => entry.rule === 27))
      }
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
