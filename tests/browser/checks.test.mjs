import test from 'node:test'
import assert from 'node:assert/strict'
import {
  beginCheckRun,
  browserManifestProblems,
  check,
  checkNameProblems,
  finishCheckRun,
  mergedTimings,
  recordTiming,
  scenarioCheckLedger,
  scenarioCheckNames,
} from './support/checks.mjs'

test('the scanner reads only literal check names and rejects dynamic or duplicate ones', () => {
  const parsed = scenarioCheckNames([
    "check('a literal name', true)",
    'check("a double-quoted name", true)',
    '// check(\'a commented name\', true)',
    'const name = "a variable name"',
    'check(name, true)',
  ].join('\n'))
  assert.deepEqual([...parsed.names.keys()], ['a literal name', 'a double-quoted name'])
  assert.deepEqual(parsed.problems, [
    'the module has 3>2 check call(s) that do not start with a quoted literal; a check name must be a stable string literal',
  ])
})

test('the scanner rejects a check name declared twice in one module', () => {
  const parsed = scenarioCheckNames("check('twice', true)\ncheck('twice', false)\n")
  assert.deepEqual(parsed.problems, ['the module declares check name "twice" 2 times; a check name is a unique evidence id'])
})

test('the ledger reports a missing module and keeps the readable ones', () => {
  const { ledger, problems } = scenarioCheckLedger({
    scenarios: [
      { id: 'a', module: 'tests/a.mjs' },
      { id: 'gone', module: 'tests/gone.mjs' },
    ],
    readText: (path) => {
      if (path !== 'tests/a.mjs') throw new Error('missing')
      return "check('a check', true)\n"
    },
  })
  assert.deepEqual([...ledger.get('a').names.keys()], ['a check'])
  assert.deepEqual(problems, ['browser scenario gone has no module at tests/gone.mjs'])
})

test('the manifest rejects duplicate ids, a mismatched env, a bad phase, and a missing check', () => {
  const ledger = new Map([['a', { names: new Map([['a check', 1]]), problems: [] }]])
  const problems = browserManifestProblems({
    formatVersion: 1,
    env: 'browser',
    scenarios: [
      { id: 'a', module: 'tests/a.mjs', phase: 'before-reload', env: 'browser', journeys: ['J-A'] },
      { id: 'a', module: 'tests/a.mjs', phase: 'after-load', env: 'default', journeys: [] },
      { id: 'b', module: 'tests/b.mjs', phase: 'before-reload', env: 'browser', journeys: ['J-A'] },
    ],
  }, ledger)
  assert.deepEqual(problems, [
    'browser manifest: duplicate scenario id a',
    'browser scenario a: env must be browser',
    'browser scenario a: phase must be before-reload or after-reload',
    'browser scenario a: journeys must be a non-empty array',
    'browser scenario b: declares no named check',
  ])
})

test('a scenario run reports a declared check that did not run and an unrecorded one', () => {
  assert.deepEqual(
    checkNameProblems({ names: new Map([['declared', 1]]) }, ['extra']),
    ['declared check "declared" did not run', 'recorded check "extra" is not a static check name'],
  )
})

test('the runtime ledger records pass, detail, thunk failures, duplicates, and timings', async () => {
  const run = beginCheckRun('panel-test')
  await check('a passing boolean', true, 'the visible detail')
  assert.deepEqual(run.checks, [{ name: 'a passing boolean', passed: true, detail: 'the visible detail' }])
  await assert.rejects(
    () => check('a failing condition', false, 'the missing value'),
    /a failing condition: the missing value/,
  )
  await assert.rejects(
    () => check('a failing thunk', () => { throw new Error('the inner assertion failed') }),
    /a failing thunk: the inner assertion failed/,
  )
  await assert.rejects(() => check('a passing boolean', true), /duplicate check name "a passing boolean"/)
  recordTiming('overviewMs', 12)
  recordTiming('overviewMs', 7)
  recordTiming('inboxMs', 4)
  const finished = finishCheckRun()
  assert.equal(finished.scenarioId, 'panel-test')
  assert.deepEqual(finished.checks.map((entry) => [entry.name, entry.passed]), [
    ['a passing boolean', true],
    ['a failing condition', false],
    ['a failing thunk', false],
  ])
  assert.deepEqual(mergedTimings([finished]), { overviewMs: [12, 7], inboxMs: [4] })
})

test('a check or timing outside an active run is a harness error', async () => {
  await assert.rejects(() => check('outside', true), /outside an active browser check run/)
  assert.throws(() => recordTiming('overviewMs', 1), /outside an active browser check run/)
  assert.throws(() => finishCheckRun(), /no browser check run is active/)
})
