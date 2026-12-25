import '../support/ts-hook.mjs'

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  canonicalJson,
  convertScopePath,
  snapshotChecksum,
  validateSnapshot,
} from '../../tools/plan/snapshot.mjs'
import { boardColumn } from '../../tools/plan/board.mjs'
import { validateEvents } from '../../tools/plan/events.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
const CLI = join(ROOT, 'tools', 'plan', 'cli.mjs')
const FIXTURES = join(ROOT, 'tests', 'fixtures', 'plan')
const FIXTURE_CHECKSUM = 'sha256:d929e9c4580d553b4a4a14fa24ea1e8ce751c0ee48c805d183ee2aaebf59501d'

const { TASK_STATUSES, EVENT_TYPES } = await import('../../src/protocol/index.ts')

function fixture(name) {
  return JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'))
}

function task(overrides = {}) {
  return {
    key: 'T1',
    title: 'Task one',
    brief: 'Do the thing',
    dependsOn: [],
    scope: [],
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

function body(overrides = {}) {
  return {
    schemaVersion: 1,
    key: 'MIN',
    title: 'Minimal plan',
    goal: 'Prove the schema',
    source: {
      kind: 'itsaplan',
      project: 'dsh-cowork',
      initiativeId: 'INIT-1',
      documentId: 'DOC-1',
      documentVersion: '1',
      exportedAt: '2026-12-25T10:00:00.000Z',
    },
    approval: null,
    tasks: [task()],
    ...overrides,
  }
}

function withChecksum(snapshotBody) {
  return { ...snapshotBody, checksum: snapshotChecksum(snapshotBody) }
}

function snapshot(overrides = {}) {
  return withChecksum(body(overrides))
}

function issueOf(result, code) {
  const issue = result.issues.find((entry) => entry.code === code)
  assert.ok(issue, `expected issue ${code}, got ${result.issues.map((entry) => entry.code).join(', ') || 'none'}`)
  return issue
}

function assertRed(overrides, code, path) {
  const result = validateSnapshot(snapshot(overrides), { pathExists: () => true })
  assert.equal(result.ok, false)
  const issue = issueOf(result, code)
  if (path !== undefined) assert.equal(issue.path, path)
  return result
}

function runCli(cwd, args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
  })
}

function withTempDir(run) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-plan-test-'))
  try {
    return run(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function installFixture(directory, name = 'PT') {
  mkdirSync(join(directory, '.plan'), { recursive: true })
  const target = join(directory, '.plan', `${name}.lock.json`)
  copyFileSync(join(FIXTURES, 'PT.lock.json'), target)
  return target
}

// --- pure snapshot layer ----------------------------------------------------

test('minimal legal snapshot and the committed fixture validate', () => {
  assert.deepEqual(validateSnapshot(snapshot(), { pathExists: () => true }), { ok: true, issues: [] })
  const pt = fixture('PT.lock.json')
  assert.equal(pt.checksum, FIXTURE_CHECKSUM)
  assert.equal(snapshotChecksum(pt), FIXTURE_CHECKSUM)
  const result = validateSnapshot(pt, { pathExists: () => true })
  assert.equal(result.ok, true)
  assert.deepEqual(result.issues, [])
})

test('key order and whitespace do not change the checksum', () => {
  const ordered = fixture('PT.lock.json')
  const reordered = fixture('PT.reordered.lock.json')
  assert.notEqual(
    readFileSync(join(FIXTURES, 'PT.lock.json'), 'utf8'),
    readFileSync(join(FIXTURES, 'PT.reordered.lock.json'), 'utf8'),
  )
  assert.equal(canonicalJson(reordered), canonicalJson(ordered))
  assert.equal(snapshotChecksum(reordered), snapshotChecksum(ordered))
  assert.deepEqual(validateSnapshot(reordered, { pathExists: () => true }), { ok: true, issues: [] })
  assert.equal(canonicalJson({ z: 1, a: { y: 2, b: 3 } }), '{"a":{"b":3,"y":2},"z":1}')
  assert.equal(canonicalJson({ tasks: [{ b: 1, a: 2 }] }), '{"tasks":[{"a":2,"b":1}]}')
})

test('dependency chains pass and each task keeps its dependencies and completion', () => {
  const chained = snapshot({
    tasks: [
      task({ key: 'T1' }),
      task({ key: 'T2', dependsOn: ['T1'] }),
      task({
        key: 'T3',
        dependsOn: ['T2'],
        finish: { at: '2026-12-26T10:00:00.000Z', by: 'session', headSha: 'a'.repeat(40) },
      }),
    ],
  })
  const result = validateSnapshot(chained, { pathExists: () => true })
  assert.equal(result.ok, true)
  assert.deepEqual(result.issues, [])
})

test('directory/** converts to a directory and every other glob is rejected', () => {
  assert.equal(convertScopePath('src/**'), 'src/')
  assert.equal(convertScopePath('src/'), 'src/')
  assert.equal(convertScopePath('src/a.ts'), 'src/a.ts')
  const probed = []
  const result = validateSnapshot(
    snapshot({
      tasks: [task({ scope: ['docs/**'], outOfScope: ['generated/**'] })],
    }),
    {
      pathExists: (path) => {
        probed.push(path)
        return true
      },
    },
  )
  assert.equal(result.ok, true)
  assert.deepEqual(probed, ['docs/'])
  for (const glob of ['src/*.ts', 'src/**/x', '*.md', 'src/[ab]', 'src/?']) {
    const invalid = validateSnapshot(snapshot({ tasks: [task({ scope: [glob] })] }), { pathExists: () => true })
    assert.equal(invalid.ok, false, `${glob} must be rejected`)
    assert.equal(issueOf(invalid, 'invalid_scope').path, '$.tasks[0].scope[0]')
  }
})

test('path_missing is a warning and high_risk_gate becomes a warning unless approved', () => {
  const missing = validateSnapshot(snapshot({ tasks: [task({ scope: ['missing/'] })] }), { pathExists: () => false })
  assert.equal(missing.ok, true)
  const missingIssue = issueOf(missing, 'path_missing')
  assert.equal(missingIssue.severity, 'warning')
  assert.equal(missingIssue.path, '$.tasks[0].scope')

  const high = validateSnapshot(snapshot({ tasks: [task({ sensitivity: 'high' })] }), { pathExists: () => true })
  assert.equal(high.ok, true)
  const highIssue = issueOf(high, 'high_risk_gate')
  assert.equal(highIssue.severity, 'warning')

  const approved = validateSnapshot(
    snapshot({
      tasks: [
        task({
          sensitivity: 'high',
          approval: { decision: 'approved', by: 'user', at: '2026-12-24T09:00:00.000Z', note: '' },
        }),
      ],
    }),
    { pathExists: () => true },
  )
  assert.equal(approved.ok, true)
  assert.equal(approved.issues.some((entry) => entry.code === 'high_risk_gate'), false)
})

test('boardColumn maps all 13 protocol statuses and throws on an unknown status', () => {
  const expected = {
    pending: 'Draft',
    replanning: 'Draft',
    ready: 'Ready',
    reserved: 'Inflight',
    dispatched: 'Inflight',
    running: 'Inflight',
    reported: 'Inflight',
    in_review: 'Inflight',
    merge_ready: 'Inflight',
    blocked: 'Inflight',
    suspect: 'Inflight',
    done: 'Finish',
    cancelled: 'Archived',
  }
  assert.equal(TASK_STATUSES.length, 13)
  assert.deepEqual([...TASK_STATUSES].sort(), Object.keys(expected).sort())
  for (const status of TASK_STATUSES) assert.equal(boardColumn(status), expected[status])
  assert.throws(() => boardColumn('unknown_status'), /unknown task status/u)
})

test('runtime events validate envelope, strict seq order, type and actor', () => {
  const valid = [
    { seq: 1, at: '2026-12-25T10:00:00.000Z', projectId: 'P', type: 'plan.validated', actor: 'user', payload: {} },
    { seq: 2, at: '2026-12-25T10:01:00.000Z', projectId: 'P', type: EVENT_TYPES[0], actor: 'plugin', payload: { a: 1 } },
  ]
  assert.deepEqual(validateEvents(valid), { ok: true, issues: [] })

  const notArray = validateEvents({})
  assert.equal(notArray.ok, false)
  assert.equal(issueOf(notArray, 'invalid_type').path, '$')

  const { projectId: _projectId, ...withoutProjectId } = valid[0]
  const missing = validateEvents([withoutProjectId])
  assert.equal(missing.ok, false)
  assert.equal(issueOf(missing, 'missing_field').path, '$[0].projectId')

  const badSeq = validateEvents([valid[0], { ...valid[1], seq: 1 }])
  assert.equal(badSeq.ok, false)
  assert.equal(issueOf(badSeq, 'seq_order').path, '$[1].seq')

  const unknownType = validateEvents([{ ...valid[0], type: 'not.a.type' }])
  assert.equal(unknownType.ok, false)
  assert.equal(issueOf(unknownType, 'unknown_event_type').path, '$[0].type')

  const badActor = validateEvents([{ ...valid[0], actor: 'nobody' }])
  assert.equal(badActor.ok, false)
  assert.equal(issueOf(badActor, 'invalid_value').path, '$[0].actor')

  const badPayload = validateEvents([{ ...valid[0], payload: [] }])
  assert.equal(badPayload.ok, false)
  assert.equal(issueOf(badPayload, 'invalid_type').path, '$[0].payload')
})

// --- negative controls ------------------------------------------------------

test('structure negatives each fail red with a JSON path', () => {
  assertRed({ tasks: [task({ key: 'T1', dependsOn: ['T2'] }), task({ key: 'T2', dependsOn: ['T1'] })] }, 'cycle')
  assertRed({ tasks: [task({ key: 'T1', dependsOn: ['T1'] })] }, 'cycle', '$.tasks[0]')
  assertRed({ tasks: [task({ key: 'T1', dependsOn: ['NOPE'] })] }, 'unknown_dependency', '$.tasks[0].dependsOn')
  assertRed({ tasks: [task({ key: 'T1' }), task({ key: 'T1' })] }, 'duplicate_key', '$.tasks[1].key')
  assertRed({ tasks: [task({ scope: ['src/*.ts'] })] }, 'invalid_scope', '$.tasks[0].scope[0]')
  assertRed({ tasks: [task({ scope: ['src/**/x'] })] }, 'invalid_scope', '$.tasks[0].scope[0]')
  assertRed({ tasks: [task({ outOfScope: ['src/[ab]'] })] }, 'invalid_scope', '$.tasks[0].outOfScope[0]')

  const wrongChecksum = snapshot()
  wrongChecksum.checksum = `sha256:${'0'.repeat(64)}`
  const checksumResult = validateSnapshot(wrongChecksum, { pathExists: () => true })
  assert.equal(checksumResult.ok, false)
  assert.equal(issueOf(checksumResult, 'checksum_mismatch').path, '$.checksum')

  assertRed({ extra: true }, 'unknown_field', '$.extra')
  assertRed({ source: { ...body().source, extra: true } }, 'unknown_field', '$.source.extra')
  assertRed({ tasks: [task({ extra: true })] }, 'unknown_field', '$.tasks[0].extra')

  const missingTitle = body()
  delete missingTitle.title
  const missingTop = validateSnapshot(withChecksum(missingTitle), { pathExists: () => true })
  assert.equal(missingTop.ok, false)
  assert.equal(issueOf(missingTop, 'missing_field').path, '$.title')

  const missingTaskField = body({ tasks: [task()] })
  delete missingTaskField.tasks[0].brief
  const missingNested = validateSnapshot(withChecksum(missingTaskField), { pathExists: () => true })
  assert.equal(missingNested.ok, false)
  assert.equal(issueOf(missingNested, 'missing_field').path, '$.tasks[0].brief')

  for (const version of [0, 2, '1']) {
    const result = validateSnapshot(snapshot({ schemaVersion: version }), { pathExists: () => true })
    assert.equal(result.ok, false)
    assert.equal(issueOf(result, 'schema_version').path, '$.schemaVersion')
  }
  const missingVersion = body()
  delete missingVersion.schemaVersion
  const missingVersionResult = validateSnapshot(withChecksum(missingVersion), { pathExists: () => true })
  assert.equal(missingVersionResult.ok, false)
  assert.equal(issueOf(missingVersionResult, 'schema_version').path, '$.schemaVersion')

  assertRed({ tasks: [task({ sensitivity: 'medium' })] }, 'invalid_value', '$.tasks[0].sensitivity')
  assertRed({ tasks: [task({ resources: ['heavy', 'gpu'] })] }, 'invalid_value', '$.tasks[0].resources[1]')
  assertRed({ tasks: [task({ resources: ['heavy', 'heavy'] })] }, 'invalid_value', '$.tasks[0].resources[1]')
  assertRed(
    { tasks: [task({ approval: { decision: 'maybe', by: 'u', at: 't', note: '' } })] },
    'invalid_value',
    '$.tasks[0].approval.decision',
  )
  assertRed(
    { tasks: [task({ approval: { decision: 'approved', by: 'u', at: 't' } })] },
    'missing_field',
    '$.tasks[0].approval.note',
  )
  assertRed({ tasks: [task({ approval: 'approved' })] }, 'invalid_type', '$.tasks[0].approval')
  assertRed({ tasks: [task({ finish: { at: 't', by: 'u' } })] }, 'missing_field', '$.tasks[0].finish.headSha')
  assertRed({ source: { ...body().source, documentVersion: 3 } }, 'invalid_type', '$.source.documentVersion')
  assertRed({ tasks: [task({ dimension: '' })] }, 'invalid_value', '$.tasks[0].dimension')
  assertRed({ tasks: [task({ dependsOn: [''] })] }, 'invalid_value', '$.tasks[0].dependsOn[0]')
})

// --- CLI --------------------------------------------------------------------

test('validate and show are deterministic and exit 0 on a valid snapshot', () => {
  withTempDir((directory) => {
    installFixture(directory)
    const first = runCli(directory, ['validate', 'PT'])
    assert.equal(first.status, 0, first.stderr)
    assert.match(first.stdout, /^通过 PT$/mu)
    const again = runCli(directory, ['validate', 'PT'])
    assert.equal(again.status, 0)
    assert.equal(again.stdout, first.stdout)
    assert.equal(again.stderr, first.stderr)

    const byFile = runCli(directory, ['validate', join(directory, '.plan', 'PT.lock.json')])
    assert.equal(byFile.status, 0)
    assert.equal(byFile.stdout, first.stdout)

    const all = runCli(directory, ['validate'])
    assert.equal(all.status, 0)
    assert.equal(all.stdout, first.stdout)

    const show = runCli(directory, ['show', 'PT'])
    assert.equal(show.status, 0, show.stderr)
    assert.match(show.stdout, /^快照 PT$/mu)
    assert.match(show.stdout, /^- PT1: Data model$/mu)
    assert.match(show.stdout, /^  依赖: 无$/mu)
    assert.match(show.stdout, /^  状态: 未完成$/mu)
    assert.match(show.stdout, /^  依赖: PT1$/mu)
    assert.match(show.stdout, /^  状态: 已完成 2026-12-26T10:00:00\.000Z 由 session head /mu)
    const showAgain = runCli(directory, ['show', 'PT'])
    assert.equal(showAgain.status, 0)
    assert.equal(showAgain.stdout, show.stdout)

    const json = runCli(directory, ['show', 'PT', '--json'])
    assert.equal(json.status, 0, json.stderr)
    const parsed = JSON.parse(json.stdout)
    assert.equal(parsed.key, 'PT')
    assert.deepEqual(parsed.tasks.map((entry) => [entry.key, entry.dependsOn, entry.finish !== null]), [
      ['PT1', [], false],
      ['PT2', ['PT1'], true],
    ])
    assert.equal(parsed.tasks[1].finish.headSha, '0123456789abcdef0123456789abcdef01234567')
    const jsonAgain = runCli(directory, ['show', '--json', 'PT'])
    assert.equal(jsonAgain.status, 0)
    assert.equal(jsonAgain.stdout, json.stdout)
  })
})

test('validate reports 没有快照 when .plan has no snapshot and commands write nothing', () => {
  withTempDir((directory) => {
    const absent = runCli(directory, ['validate'])
    assert.equal(absent.status, 0)
    assert.equal(absent.stdout, '没有快照\n')
    assert.equal(absent.stderr, '')

    mkdirSync(join(directory, '.plan'))
    const empty = runCli(directory, ['validate'])
    assert.equal(empty.status, 0)
    assert.equal(empty.stdout, '没有快照\n')

    const fixturePath = installFixture(directory)
    const beforeBytes = readFileSync(fixturePath, 'utf8')
    const beforeEntries = readdirSync(directory, { recursive: true }).sort()
    assert.equal(runCli(directory, ['validate', 'PT']).status, 0)
    assert.equal(runCli(directory, ['validate']).status, 0)
    assert.equal(runCli(directory, ['show', 'PT', '--json']).status, 0)
    assert.equal(readFileSync(fixturePath, 'utf8'), beforeBytes)
    assert.deepEqual(readdirSync(directory, { recursive: true }).sort(), beforeEntries)
  })
})

test('CLI usage, IO, and validation failures use exit codes 2, 2, and 1', () => {
  withTempDir((directory) => {
    installFixture(directory)
    assert.equal(runCli(directory, []).status, 2)
    assert.equal(runCli(directory, ['nope']).status, 2)
    assert.equal(runCli(directory, ['show']).status, 2)
    assert.equal(runCli(directory, ['show', 'PT', '--bogus']).status, 2)
    assert.equal(runCli(directory, ['validate', 'PT', 'extra']).status, 2)

    const missingKey = runCli(directory, ['validate', 'NOPE'])
    assert.equal(missingKey.status, 2)
    const missingFile = runCli(directory, ['show', 'missing.json'])
    assert.equal(missingFile.status, 2)
    assert.equal(runCli(directory, ['show', 'NOPE']).status, 2)

    const corrupted = join(directory, '.plan', 'BAD.lock.json')
    writeFileSync(corrupted, '{"schemaVersion": 1,')
    const validateBad = runCli(directory, ['validate', 'BAD'])
    assert.equal(validateBad.status, 1)
    assert.match(validateBad.stdout, /失败 BAD/u)
    assert.match(validateBad.stdout, /invalid_json/u)
    const showBad = runCli(directory, ['show', 'BAD'])
    assert.equal(showBad.status, 1)
    assert.match(showBad.stderr, /invalid_json/u)

    const badVersion = snapshot({ key: 'OLD', schemaVersion: 2 })
    writeFileSync(join(directory, '.plan', 'OLD.lock.json'), `${JSON.stringify(badVersion, null, 2)}\n`)
    const validateOld = runCli(directory, ['validate', 'OLD'])
    assert.equal(validateOld.status, 1)
    assert.match(validateOld.stdout, /schema_version/u)

    const allWithBad = runCli(directory, ['validate'])
    assert.equal(allWithBad.status, 1)
    assert.match(allWithBad.stdout, /失败 BAD/u)
    assert.match(allWithBad.stdout, /失败 OLD/u)
    assert.match(allWithBad.stdout, /通过 PT/u)
  })
})
