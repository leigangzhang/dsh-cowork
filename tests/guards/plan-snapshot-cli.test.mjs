import '../support/ts-hook.mjs'

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  canonicalJson,
  convertScopePath,
  finishChecksum,
  snapshotChecksum,
  validateSnapshot,
} from '../../tools/plan/snapshot.mjs'
import { boardColumn } from '../../tools/plan/board.mjs'
import { runCli as runPlanCli } from '../../tools/plan/cli.mjs'
import { validateEvents } from '../../tools/plan/events.mjs'
import { parseLeaseScope } from '../../tools/plan/lease.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
const CLI = join(ROOT, 'tools', 'plan', 'cli.mjs')
const CLEAN_ENV = (() => {
  const env = { ...process.env }
  for (const key of ['GITHUB_EVENT_NAME', 'PLAN_CHECK_HEAD_REF', 'PLAN_CHECK_BASE_REF']) delete env[key]
  return env
})()
const FIXTURES = join(ROOT, 'tests', 'fixtures', 'plan')
const FIXTURE_CHECKSUM = 'sha256:74fbf7ae93974a5da215484c09ee06e74580033487816808e4a446bc8933c27e'
const SHA = 'a'.repeat(40)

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
      initiativeId: 2,
      documentId: 9,
      documentVersion: 3,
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

function finishOf(planKey, taskKey, fields) {
  return { ...fields, checksum: finishChecksum(planKey, taskKey, fields) }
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

// End-to-end cases that prove the real executable boundary.
function runCli(cwd, args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env: CLEAN_ENV,
    timeout: 60_000,
  })
}

// In-process CLI runs keep every output and exit-code assertion without a Node
// child process; the e2e set above covers the real process entry.
async function runCliInProcess(cwd, args) {
  let stdout = ''
  let stderr = ''
  const status = await runPlanCli(args, {
    cwd,
    stdout: { write: (text) => { stdout += text } },
    stderr: { write: (text) => { stderr += text } },
    resolveCheckoutRoot: (root) => root,
  })
  return { status, stdout, stderr }
}

function withTempDir(run) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-plan-test-'))
  try {
    return run(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

async function withTempDirAsync(run) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-plan-test-'))
  try {
    return await run(directory)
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

function writePlanFile(directory, fileName, content) {
  mkdirSync(join(directory, '.plan'), { recursive: true })
  const path = join(directory, '.plan', fileName)
  const text = typeof content === 'string' || Buffer.isBuffer(content)
    ? content
    : `${JSON.stringify(content, null, 2)}\n`
  writeFileSync(path, text)
  return path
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

test('non-BMP keys sort by code point and array order changes the checksum', () => {
  const privateUse = '\uE000'
  const emoji = '\u{1F600}'
  assert.ok(emoji < privateUse, 'UTF-16 default ordering puts the surrogate pair first')
  assert.equal(
    canonicalJson({ [emoji]: 1, [privateUse]: 2 }),
    `{${JSON.stringify(privateUse)}:2,${JSON.stringify(emoji)}:1}`,
  )
  assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]))
  const forward = withChecksum(body({ tasks: [task({ key: 'A' }), task({ key: 'B' })] }))
  const reversed = withChecksum(body({ tasks: [task({ key: 'B' }), task({ key: 'A' })] }))
  assert.notEqual(snapshotChecksum(forward), snapshotChecksum(reversed))
  assert.equal(validateSnapshot(forward, { pathExists: () => true }).ok, true)
  assert.equal(validateSnapshot(reversed, { pathExists: () => true }).ok, true)
})

test('prototype-looking keys stay own properties in canonical JSON, checksum and spread', () => {
  const parsed = JSON.parse('{"__proto__":{"a":1},"key":"K"}')
  assert.equal(Object.hasOwn(parsed, '__proto__'), true)
  assert.ok(canonicalJson(parsed).includes('"__proto__":{"a":1}'))
  const other = JSON.parse('{"__proto__":{"a":2},"key":"K"}')
  assert.notEqual(snapshotChecksum(parsed), snapshotChecksum(other))
  const spread = { ...parsed }
  assert.equal(Object.hasOwn(spread, '__proto__'), true)
  assert.equal(Object.getPrototypeOf(spread), Object.prototype)
})

// --- finish snapshots and concurrent Task merges ----------------------------

const FINISH_HEADS = ['a', 'b', 'c', 'd', 'e']

function finishFor(taskKey, slot) {
  return finishOf('MIN', taskKey, {
    at: `2026-12-26T10:0${slot}:00.000Z`,
    by: `session-${taskKey}`,
    headSha: FINISH_HEADS[slot].repeat(40),
  })
}

function formatSnapshot(document) {
  return `${JSON.stringify(document, null, 2)}\n`
}

function withTaskFinish(document, taskKey, finish) {
  const copy = structuredClone(document)
  copy.tasks.find((entry) => entry.key === taskKey).finish = finish
  return copy
}

function mergeFile(directory, current, base, other) {
  const currentPath = join(directory, 'current.lock.json')
  const basePath = join(directory, 'base.lock.json')
  const otherPath = join(directory, 'other.lock.json')
  writeFileSync(currentPath, current)
  writeFileSync(basePath, base)
  writeFileSync(otherPath, other)
  return spawnSync('git', ['merge-file', '-p', currentPath, basePath, otherPath], {
    cwd: directory,
    encoding: 'utf8',
    env: CLEAN_ENV,
  })
}

test('snapshots finishing different tasks merge without conflicts and still validate', () => {
  withTempDir((directory) => {
    const base = snapshot({
      tasks: [task({ key: 'T1' }), task({ key: 'T2' }), task({ key: 'T3' }), task({ key: 'T4' })],
    })
    const baseText = formatSnapshot(base)
    const scenarios = [
      { name: 'adjacent tasks', edits: [['T1', 1], ['T2', 2]] },
      { name: 'separated tasks', edits: [['T1', 1], ['T3', 2]] },
      { name: 'first and last tasks', edits: [['T1', 1], ['T4', 2]] },
    ]
    for (const scenario of scenarios) {
      const sides = scenario.edits.map(([taskKey, slot]) => formatSnapshot(
        withTaskFinish(base, taskKey, finishFor(taskKey, slot)),
      ))
      const merged = mergeFile(directory, sides[0], baseText, sides[1])
      assert.equal(merged.status, 0, `${scenario.name}: ${merged.stderr}`)
      assert.equal(merged.stdout.includes('<<<<<<<'), false, scenario.name)
      const parsed = JSON.parse(merged.stdout)
      assert.equal(validateSnapshot(parsed, { pathExists: () => true }).ok, true, scenario.name)
      for (const [taskKey, slot] of scenario.edits) {
        assert.deepEqual(parsed.tasks.find((entry) => entry.key === taskKey).finish, finishFor(taskKey, slot))
      }
      const edited = new Set(scenario.edits.map(([taskKey]) => taskKey))
      for (const entry of parsed.tasks) {
        if (!edited.has(entry.key)) assert.equal(entry.finish, null)
      }
    }
    let current = baseText
    const sequential = [['T1', 1], ['T2', 2], ['T3', 3]]
    for (const [taskKey, slot] of sequential) {
      const branch = formatSnapshot(withTaskFinish(base, taskKey, finishFor(taskKey, slot)))
      const merged = mergeFile(directory, current, baseText, branch)
      assert.equal(merged.status, 0, `sequential ${taskKey}: ${merged.stderr}`)
      assert.equal(merged.stdout.includes('<<<<<<<'), false, `sequential ${taskKey}`)
      current = merged.stdout
    }
    const parsed = JSON.parse(current)
    assert.equal(validateSnapshot(parsed, { pathExists: () => true }).ok, true)
    for (const [taskKey, slot] of sequential) {
      assert.deepEqual(parsed.tasks.find((entry) => entry.key === taskKey).finish, finishFor(taskKey, slot))
    }
    assert.equal(parsed.tasks.find((entry) => entry.key === 'T4').finish, null)
  })
})

test('snapshots finishing the same task differently conflict instead of choosing a side', () => {
  withTempDir((directory) => {
    const base = snapshot({ tasks: [task({ key: 'T1' }), task({ key: 'T2' })] })
    const left = formatSnapshot(withTaskFinish(base, 'T1', finishFor('T1', 1)))
    const right = formatSnapshot(withTaskFinish(base, 'T1', finishFor('T1', 2)))
    const merged = mergeFile(directory, left, formatSnapshot(base), right)
    assert.notEqual(merged.status, 0)
    assert.match(merged.stdout, /^<<<<<<< /mu)
    assert.match(merged.stdout, /^>>>>>>> /mu)
  })
})

test('finish checksum binds plan, task and fields; snapshot checksum ignores finish', () => {
  const fields = { at: '2026-12-26T10:00:00.000Z', by: 'session', headSha: SHA }
  assert.equal(
    finishChecksum('MIN', 'T1', fields),
    finishChecksum('MIN', 'T1', { headSha: SHA, by: 'session', at: fields.at }),
  )
  assert.notEqual(finishChecksum('MIN', 'T1', fields), finishChecksum('OTHER', 'T1', fields))
  assert.notEqual(finishChecksum('MIN', 'T1', fields), finishChecksum('MIN', 'T2', fields))

  const base = snapshot({ tasks: [task({ key: 'T1' }), task({ key: 'T2' })] })
  const finished = finishOf('MIN', 'T1', fields)
  const first = snapshot({ tasks: [task({ key: 'T1', finish: finished }), task({ key: 'T2' })] })
  assert.equal(snapshotChecksum(first), snapshotChecksum(base))
  assert.deepEqual(validateSnapshot(first, { pathExists: () => true }), { ok: true, issues: [] })

  const otherPlan = snapshot({ key: 'OTHER', tasks: [task({ key: 'T1', finish: finished })] })
  const otherPlanResult = validateSnapshot(otherPlan, { pathExists: () => true })
  assert.equal(otherPlanResult.ok, false)
  assert.equal(issueOf(otherPlanResult, 'finish_checksum_mismatch').path, '$.tasks[0].finish.checksum')

  for (const [field, value] of [['at', '2026-12-27T10:00:00.000Z'], ['by', 'other'], ['headSha', 'b'.repeat(40)]]) {
    const tampered = structuredClone(first)
    tampered.tasks[0].finish[field] = value
    const result = validateSnapshot(tampered, { pathExists: () => true })
    assert.equal(result.ok, false, field)
    assert.equal(issueOf(result, 'finish_checksum_mismatch').path, '$.tasks[0].finish.checksum')
  }

  const copied = snapshot({
    tasks: [task({ key: 'T1', finish: finished }), task({ key: 'T2', finish: finished })],
  })
  const copiedResult = validateSnapshot(copied, { pathExists: () => true })
  assert.equal(copiedResult.ok, false)
  assert.equal(issueOf(copiedResult, 'finish_checksum_mismatch').path, '$.tasks[1].finish.checksum')

  const retitled = snapshot({ tasks: [task({ key: 'T1' })] })
  retitled.title = 'Changed title'
  const retitledResult = validateSnapshot(retitled, { pathExists: () => true })
  assert.equal(retitledResult.ok, false)
  assert.equal(issueOf(retitledResult, 'checksum_mismatch').path, '$.checksum')

  const missing = structuredClone(first)
  delete missing.tasks[0].finish.checksum
  const missingResult = validateSnapshot(missing, { pathExists: () => true })
  assert.equal(missingResult.ok, false)
  assert.equal(issueOf(missingResult, 'finish_checksum_mismatch').path, '$.tasks[0].finish.checksum')

  const malformed = structuredClone(first)
  malformed.tasks[0].finish.checksum = 'sha256:not-a-checksum'
  const malformedResult = validateSnapshot(malformed, { pathExists: () => true })
  assert.equal(malformedResult.ok, false)
  assert.equal(issueOf(malformedResult, 'invalid_value').path, '$.tasks[0].finish.checksum')

  const wrongType = structuredClone(first)
  wrongType.tasks[0].finish.checksum = 7
  const wrongTypeResult = validateSnapshot(wrongType, { pathExists: () => true })
  assert.equal(wrongTypeResult.ok, false)
  assert.equal(issueOf(wrongTypeResult, 'invalid_type').path, '$.tasks[0].finish.checksum')
})

test('dependency chains pass and each task keeps its dependencies and completion', () => {
  const chained = snapshot({
    tasks: [
      task({ key: 'T1' }),
      task({ key: 'T2', dependsOn: ['T1'] }),
      task({
        key: 'T3',
        dependsOn: ['T2'],
        finish: finishOf('MIN', 'T3', { at: '2026-12-26T10:00:00Z', by: 'session', headSha: SHA }),
      }),
    ],
  })
  const result = validateSnapshot(chained, { pathExists: () => true })
  assert.equal(result.ok, true)
  assert.deepEqual(result.issues, [])
})

test('directory/** converts to a directory and scope syntax is strict', () => {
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
  const valid = validateSnapshot(
    snapshot({
      tasks: [task({ scope: ['src/a.ts', 'src/', 'docs/**', '.github/**', 'a..b/'], outOfScope: [] })],
    }),
    { pathExists: () => true },
  )
  assert.equal(valid.ok, true)

  const invalidScopes = [
    '../sibling/',
    'src/../a.ts',
    '/absolute/source/',
    'C:/repo/',
    'C:\\repo\\',
    'src\\a.ts',
    './src/a.ts',
    'src//a.ts',
    'src//',
    ' src/a.ts',
    'src/a.ts ',
    'src/a\u0000.ts',
    'src/a\tb.ts',
    'src/{a,b}.ts',
    'src/[ab].ts',
    'src/a?.ts',
    'src/a!.ts',
    'src/**/x',
    'src/*/**',
    '**',
    'src/**/',
    '',
    ' ',
  ]
  for (const entry of invalidScopes) {
    for (const field of ['scope', 'outOfScope']) {
      let probedInvalid = false
      const invalid = validateSnapshot(
        snapshot({ tasks: [task({ [field]: [entry] })] }),
        {
          pathExists: () => {
            probedInvalid = true
            return true
          },
        },
      )
      assert.equal(invalid.ok, false, `${field} must reject ${JSON.stringify(entry)}`)
      const issue = issueOf(invalid, 'invalid_scope')
      assert.equal(issue.path, `$.tasks[0].${field}[0]`)
      assert.equal(probedInvalid, false, 'invalid scope must fail before probing')
    }
  }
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
          approval: { decision: 'approved', by: 'user', at: '2026-12-24T09:00:00Z', note: '' },
        }),
      ],
    }),
    { pathExists: () => true },
  )
  assert.equal(approved.ok, true)
  assert.equal(approved.issues.some((entry) => entry.code === 'high_risk_gate'), false)
})

test('independent overlapping tasks warn scope_overlap while dependent tasks do not', async () => {
  const overlapping = snapshot({
    tasks: [
      task({ key: 'T1', scope: ['tools/plan/'] }),
      task({ key: 'T2', scope: ['tools/plan/'] }),
    ],
  })
  const result = validateSnapshot(overlapping, { pathExists: () => true })
  assert.equal(result.ok, true)
  const warning = issueOf(result, 'scope_overlap')
  assert.equal(warning.severity, 'warning')
  assert.equal(warning.path, '$.tasks')

  const dependent = snapshot({
    tasks: [
      task({ key: 'T1', scope: ['tools/plan/'] }),
      task({ key: 'T2', dependsOn: ['T1'], scope: ['tools/plan/'] }),
    ],
  })
  const dependentResult = validateSnapshot(dependent, { pathExists: () => true })
  assert.equal(dependentResult.ok, true)
  assert.equal(dependentResult.issues.some((entry) => entry.code === 'scope_overlap'), false)

  await withTempDirAsync(async (directory) => {
    writePlanFile(directory, 'OVERLAP.lock.json', snapshot({
      key: 'OVERLAP',
      tasks: [
        task({ key: 'T1', scope: ['tools/plan/'] }),
        task({ key: 'T2', scope: ['tools/plan/'] }),
      ],
    }))
    const cli = await runCliInProcess(directory, ['validate', 'OVERLAP'])
    assert.equal(cli.status, 0, cli.stderr)
    assert.match(cli.stdout, /^通过 OVERLAP$/mu)
    assert.match(cli.stdout, /scope_overlap/u)
  })
})

test('40 tasks pass and 41 tasks fail too_many_tasks', () => {
  const tasks40 = Array.from({ length: 40 }, (_, index) => task({ key: `T${index + 1}` }))
  assert.deepEqual(
    validateSnapshot(snapshot({ tasks: tasks40 }), { pathExists: () => true }),
    { ok: true, issues: [] },
  )
  const tasks41 = Array.from({ length: 41 }, (_, index) => task({ key: `T${index + 1}` }))
  const result = validateSnapshot(snapshot({ tasks: tasks41 }), { pathExists: () => true })
  assert.equal(result.ok, false)
  assert.equal(issueOf(result, 'too_many_tasks').path, '$.tasks')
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

test('runtime events validate envelope, strict seq order, type, actor and timestamps', () => {
  const valid = [
    { seq: 1, at: '2026-12-25T10:00:00Z', projectId: 'P', type: 'plan.validated', actor: 'user', payload: {} },
    { seq: 2, at: '2026-12-25T10:01:00.123Z', projectId: 'P', type: EVENT_TYPES[0], actor: 'plugin', payload: { a: 1 } },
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

  for (const badAt of ['2026-02-30T00:00:00Z', '2026-12-25 10:00:00Z', '2026-12-25T10:00:00+00:00']) {
    const badTime = validateEvents([{ ...valid[0], at: badAt }])
    assert.equal(badTime.ok, false, `${badAt} must be rejected`)
    assert.equal(issueOf(badTime, 'invalid_value').path, '$[0].at')
  }
})

// --- negative controls ------------------------------------------------------

test('structure negatives each fail red with a JSON path', () => {
  assertRed({ tasks: [task({ key: 'T1', dependsOn: ['T2'] }), task({ key: 'T2', dependsOn: ['T1'] })] }, 'cycle')
  assertRed({ tasks: [task({ key: 'T1', dependsOn: ['T1'] })] }, 'cycle', '$.tasks[0]')
  assertRed({ tasks: [task({ key: 'T1', dependsOn: ['NOPE'] })] }, 'unknown_dependency', '$.tasks[0].dependsOn')
  assertRed({ tasks: [task({ key: 'T1' }), task({ key: 'T1' })] }, 'duplicate_key', '$.tasks[1].key')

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

  assertRed({ tasks: [task({ title: '' })] }, 'invalid_value', '$.tasks[0].title')
  assertRed({ tasks: [task({ title: '  ' })] }, 'invalid_value', '$.tasks[0].title')
  assertRed({ tasks: [task({ brief: '' })] }, 'invalid_value', '$.tasks[0].brief')
  assertRed({ tasks: [task({ dimension: '' })] }, 'invalid_value', '$.tasks[0].dimension')
  assertRed({ tasks: [task({ acceptance: [] })] }, 'invalid_value', '$.tasks[0].acceptance')
  assertRed({ tasks: [task({ acceptance: [''] })] }, 'invalid_value', '$.tasks[0].acceptance[0]')
  assertRed({ tasks: [task({ dependsOn: [''] })] }, 'invalid_value', '$.tasks[0].dependsOn[0]')
  assertRed({ tasks: [task({ sensitivity: 'medium' })] }, 'invalid_value', '$.tasks[0].sensitivity')
  assertRed({ tasks: [task({ resources: ['heavy', 'gpu'] })] }, 'invalid_value', '$.tasks[0].resources[1]')
  assertRed({ tasks: [task({ resources: ['heavy', 'heavy'] })] }, 'invalid_value', '$.tasks[0].resources[1]')
  assertRed(
    { tasks: [task({ approval: { decision: 'maybe', by: 'u', at: '2026-12-24T09:00:00Z', note: '' } })] },
    'invalid_value',
    '$.tasks[0].approval.decision',
  )
  assertRed(
    { tasks: [task({ approval: { decision: 'approved', by: 'u', at: '2026-12-24T09:00:00Z' } })] },
    'missing_field',
    '$.tasks[0].approval.note',
  )
  assertRed({ tasks: [task({ approval: 'approved' })] }, 'invalid_type', '$.tasks[0].approval')
  assertRed({ tasks: [task({ finish: { at: '2026-12-26T10:00:00Z', by: 'u' } })] }, 'missing_field', '$.tasks[0].finish.headSha')
  assertRed({ source: { ...body().source, documentVersion: '3' } }, 'invalid_value', '$.source.documentVersion')
  assertRed({ source: { ...body().source, kind: 'other' } }, 'invalid_value', '$.source.kind')
  for (const idField of ['initiativeId', 'documentId', 'documentVersion']) {
    for (const bad of [0, -1, 1.5, '3']) {
      assertRed({ source: { ...body().source, [idField]: bad } }, 'invalid_value', `$.source.${idField}`)
    }
  }
})

test('timestamp and headSha formats reject impossible dates and wrong shapes', () => {
  const valid = validateSnapshot(
    snapshot({
      source: { ...body().source, exportedAt: '2026-12-25T10:00:00Z' },
      tasks: [
        task({
          approval: { decision: 'approved', by: 'u', at: '2026-12-24T09:00:00Z', note: '' },
          finish: finishOf('MIN', 'T1', { at: '2026-12-26T10:00:00.123Z', by: 's', headSha: SHA }),
        }),
      ],
    }),
    { pathExists: () => true },
  )
  assert.equal(valid.ok, true)

  const badTimes = ['2026-02-30T10:00:00Z', '2026-12-25 10:00:00Z', '2026-12-25T10:00:00+00:00', '2026-12-25T24:00:00Z']
  for (const bad of badTimes) {
    assertRed({ source: { ...body().source, exportedAt: bad } }, 'invalid_value', '$.source.exportedAt')
    assertRed(
      { tasks: [task({ approval: { decision: 'approved', by: 'u', at: bad, note: '' } })] },
      'invalid_value',
      '$.tasks[0].approval.at',
    )
    assertRed(
      { tasks: [task({ finish: finishOf('MIN', 'T1', { at: bad, by: 's', headSha: SHA }) })] },
      'invalid_value',
      '$.tasks[0].finish.at',
    )
  }
  for (const badSha of ['a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), 'g'.repeat(40)]) {
    assertRed(
      { tasks: [task({ finish: finishOf('MIN', 'T1', { at: '2026-12-26T10:00:00Z', by: 's', headSha: badSha }) })] },
      'invalid_value',
      '$.tasks[0].finish.headSha',
    )
  }
})

test('schemaVersion diagnostics are bounded and never throw', () => {
  const huge = validateSnapshot(snapshot({ schemaVersion: 'x'.repeat(5000) }), { pathExists: () => true })
  assert.equal(huge.ok, false)
  const hugeIssue = issueOf(huge, 'schema_version')
  assert.equal(hugeIssue.path, '$.schemaVersion')
  assert.ok(hugeIssue.message.length < 200)
  assert.equal(hugeIssue.message.includes('x'.repeat(200)), false)
  const nested = validateSnapshot(snapshot({ schemaVersion: [[[0]]] }), { pathExists: () => true })
  assert.equal(nested.ok, false)
  assert.equal(issueOf(nested, 'schema_version').path, '$.schemaVersion')
  assert.match(issueOf(nested, 'schema_version').message, /array\(/u)
})

// --- CLI --------------------------------------------------------------------

test('validate and show are deterministic and exit 0 on a valid snapshot', async () => {
  await withTempDirAsync(async (directory) => {
    installFixture(directory)
    const first = runCli(directory, ['validate', 'PT'])
    assert.equal(first.status, 0, first.stderr)
    assert.match(first.stdout, /^通过 PT$/mu)
    const again = await runCliInProcess(directory, ['validate', 'PT'])
    assert.equal(again.status, 0)
    assert.equal(again.stdout, first.stdout)
    assert.equal(again.stderr, first.stderr)

    const byFile = await runCliInProcess(directory, ['validate', join(directory, '.plan', 'PT.lock.json')])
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
    const showAgain = await runCliInProcess(directory, ['show', 'PT'])
    assert.equal(showAgain.status, 0)
    assert.equal(showAgain.stdout, show.stdout)

    const json = await runCliInProcess(directory, ['show', 'PT', '--json'])
    assert.equal(json.status, 0, json.stderr)
    const parsed = JSON.parse(json.stdout)
    assert.equal(parsed.key, 'PT')
    assert.deepEqual(parsed.tasks.map((entry) => [entry.key, entry.dependsOn, entry.finish !== null]), [
      ['PT1', [], false],
      ['PT2', ['PT1'], true],
    ])
    assert.equal(parsed.tasks[1].finish.headSha, '0123456789abcdef0123456789abcdef01234567')
    const jsonAgain = await runCliInProcess(directory, ['show', '--json', 'PT'])
    assert.equal(jsonAgain.status, 0)
    assert.equal(jsonAgain.stdout, json.stdout)
  })
})

test('bare KEY ignores same-name files and directories while explicit paths still work', async () => {
  await withTempDirAsync(async (directory) => {
    installFixture(directory)
    mkdirSync(join(directory, 'PT'))
    const validate = runCli(directory, ['validate', 'PT'])
    assert.equal(validate.status, 0, validate.stderr)
    assert.match(validate.stdout, /^通过 PT$/mu)
    const show = await runCliInProcess(directory, ['show', 'PT'])
    assert.equal(show.status, 0, show.stderr)
    assert.match(show.stdout, /^快照 PT$/mu)
  })
  await withTempDirAsync(async (directory) => {
    installFixture(directory)
    writeFileSync(join(directory, 'PT'), 'not a snapshot')
    const validate = runCli(directory, ['validate', 'PT'])
    assert.equal(validate.status, 0, validate.stderr)
    assert.match(validate.stdout, /^通过 PT$/mu)
    const show = await runCliInProcess(directory, ['show', 'PT'])
    assert.equal(show.status, 0, show.stderr)
    assert.match(show.stdout, /^快照 PT$/mu)
  })
  await withTempDirAsync(async (directory) => {
    copyFileSync(join(FIXTURES, 'PT.lock.json'), join(directory, 'PT'))
    const validate = await runCliInProcess(directory, ['validate', './PT'])
    assert.equal(validate.status, 0, validate.stderr)
    assert.match(validate.stdout, /^通过 PT$/mu)
    const show = await runCliInProcess(directory, ['show', './PT'])
    assert.equal(show.status, 0, show.stderr)
    assert.match(show.stdout, /^快照 PT$/mu)
  })
})

test('invalid KEY arguments are usage errors', async () => {
  await withTempDirAsync(async (directory) => {
    installFixture(directory)
    for (const bad of ['PT.lock', '_PT', 'PT.extra', 'bad key']) {
      const validate = await runCliInProcess(directory, ['validate', bad])
      assert.equal(validate.status, 2, `validate ${bad} must be usage error`)
      const show = await runCliInProcess(directory, ['show', bad])
      assert.equal(show.status, 2, `show ${bad} must be usage error`)
    }
  })
})

test('Plan KEY format rejects PT-OPS in validate, index, and lease with the hyphen reason', async () => {
  const badSnapshot = snapshot({ key: 'PT-OPS' })
  const direct = validateSnapshot(badSnapshot, { pathExists: () => true })
  assert.equal(direct.ok, false)
  const issue = direct.issues.find((entry) => entry.code === 'invalid_plan_key')
  assert.ok(issue, `expected invalid_plan_key, got ${direct.issues.map((entry) => entry.code).join(', ')}`)
  assert.equal(issue.path, '$.key')
  assert.match(issue.message, /hyphen|连字符/u)
  await withTempDirAsync(async (directory) => {
    const file = writePlanFile(directory, 'PT-OPS.lock.json', badSnapshot)
    const validateBare = await runCliInProcess(directory, ['validate', 'PT-OPS'])
    assert.equal(validateBare.status, 2)
    assert.match(validateBare.stderr, /hyphen|连字符/u)
    const validateFile = await runCliInProcess(directory, ['validate', file])
    assert.equal(validateFile.status, 1)
    assert.match(validateFile.stdout, /invalid_plan_key/u)
    assert.match(validateFile.stdout, /hyphen|连字符/u)
    const indexBare = await runCliInProcess(directory, ['index', 'PT-OPS'])
    assert.equal(indexBare.status, 2)
    assert.match(indexBare.stderr, /hyphen|连字符/u)
    const showFile = await runCliInProcess(directory, ['show', file])
    assert.equal(showFile.status, 1)
    assert.match(showFile.stderr, /invalid_plan_key/u)
    assert.match(showFile.stderr, /hyphen|连字符/u)
    const indexFile = await runCliInProcess(directory, ['index', file, '--db', join(directory, 'missing.db')])
    assert.equal(indexFile.status, 1)
    assert.match(indexFile.stderr, /invalid_plan_key/u)
    assert.match(indexFile.stderr, /hyphen|连字符/u)
    const lease = await runCliInProcess(directory, ['lease', 'show', 'PT-OPS'])
    assert.equal(lease.status, 2)
    assert.match(lease.stderr, /hyphen|连字符/u)
    assert.deepEqual(parseLeaseScope('task:PT-1'), {
      scope: 'task:PT-1', leaseKey: 'task:PT-1', taskId: 'PT-1',
    })
    const taskHyphen = validateSnapshot(snapshot({ key: 'PT_2', tasks: [task({ key: 'PT-1' })] }), { pathExists: () => true })
    assert.equal(taskHyphen.ok, true, taskHyphen.issues.map((entry) => entry.code).join(', '))
  })
})

test('.plan/<KEY>.lock.json must match the snapshot key; invalid .plan filenames fail, other directories stay unchecked', async () => {
  await withTempDirAsync(async (directory) => {
    writePlanFile(directory, 'OTHER.lock.json', snapshot({ key: 'MIN' }))
    const validate = runCli(directory, ['validate', 'OTHER'])
    assert.equal(validate.status, 1)
    assert.match(validate.stdout, /key_mismatch/u)
    assert.match(validate.stdout, /\$\.key/u)
    const show = await runCliInProcess(directory, ['show', 'OTHER'])
    assert.equal(show.status, 1)
    assert.match(show.stderr, /key_mismatch/u)
    const all = await runCliInProcess(directory, ['validate'])
    assert.equal(all.status, 1)
    assert.match(all.stdout, /key_mismatch/u)

    writePlanFile(directory, 'renamed.lock.json', snapshot({ key: 'MIN' }))
    const direct = join(directory, '.plan', 'renamed.lock.json')
    const explicit = await runCliInProcess(directory, ['validate', direct])
    assert.equal(explicit.status, 1)

    const rootFile = join(directory, 'custom.json')
    writeFileSync(rootFile, `${JSON.stringify(snapshot({ key: 'MIN' }), null, 2)}\n`)
    const unchecked = await runCliInProcess(directory, ['validate', './custom.json'])
    assert.equal(unchecked.status, 0, unchecked.stderr)
  })
  await withTempDirAsync(async (directory) => {
    writePlanFile(directory, 'PT-OPS.lock.json', snapshot({ key: 'MIN' }))
    const invalidName = await runCliInProcess(directory, ['validate', '.plan/PT-OPS.lock.json'])
    assert.equal(invalidName.status, 1)
    assert.match(invalidName.stdout, /invalid_plan_key/u)
    assert.match(invalidName.stdout, /hyphen|连字符/u)
    mkdirSync(join(directory, 'plan'), { recursive: true })
    writeFileSync(join(directory, 'plan', 'PT.reordered.lock.json'), readFileSync(join(FIXTURES, 'PT.reordered.lock.json'), 'utf8'))
    const otherDir = await runCliInProcess(directory, ['validate', 'plan/PT.reordered.lock.json'])
    assert.equal(otherDir.status, 0, otherDir.stderr)
  })
})

test('an invalid .plan filename reports the hyphen error before any missing-file read', async () => {
  await withTempDirAsync(async (directory) => {
    const result = await runCliInProcess(directory, ['validate', '.plan/PT-OPS.lock.json'])
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stdout, /invalid_plan_key/u)
    assert.match(result.stdout, /hyphen|连字符/u)
    assert.doesNotMatch(result.stderr, /ENOENT/u)
  })
})

test('decode failures exit 1 for invalid UTF-8, BOM, duplicates, depth and bounded diagnostics', async () => {
  await withTempDirAsync(async (directory) => {
    writePlanFile(directory, 'UTF8.lock.json', Buffer.from([0x7b, 0xff, 0x7d]))
    const versioned = await runCliInProcess(directory, ['validate', 'UTF8'])
    assert.equal(versioned.status, 1)
    assert.match(versioned.stdout, /invalid_utf8/u)
    const versionedShow = await runCliInProcess(directory, ['show', 'UTF8'])
    assert.equal(versionedShow.status, 1)

    const bomBytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(`${JSON.stringify(snapshot(), null, 2)}\n`),
    ])
    writePlanFile(directory, 'BOM.lock.json', bomBytes)
    const bom = await runCliInProcess(directory, ['validate', 'BOM'])
    assert.equal(bom.status, 1)
    assert.match(bom.stdout, /bom/u)

    const dupText = readFileSync(join(FIXTURES, 'PT.lock.json'), 'utf8')
      .replace('"schemaVersion": 1,', '"schemaVersion": 1, "schemaVersion": 1,')
    writePlanFile(directory, 'DUP.lock.json', dupText)
    const duplicate = await runCliInProcess(directory, ['validate', 'DUP'])
    assert.equal(duplicate.status, 1)
    assert.match(duplicate.stdout, /duplicate_member/u)
    assert.match(duplicate.stdout, /\$\.schemaVersion/u)

    const dupNested = JSON.stringify(snapshot()).replace('"key":"T1"', '"key":"T1","key":"T1"')
    writePlanFile(directory, 'DUPNEST.lock.json', dupNested)
    const nested = await runCliInProcess(directory, ['validate', 'DUPNEST'])
    assert.equal(nested.status, 1)
    assert.match(nested.stdout, /duplicate_member/u)
    assert.match(nested.stdout, /\$\.tasks\[0\]\.key/u)

    const deep = `{"schemaVersion":${'['.repeat(12_000)}${']'.repeat(12_000)}}`
    writePlanFile(directory, 'DEEP.lock.json', deep)
    const deepResult = await runCliInProcess(directory, ['validate', 'DEEP'])
    assert.equal(deepResult.status, 1, deepResult.stderr)
    assert.match(deepResult.stdout, /too_deep/u)
    assert.match(deepResult.stdout, /\$\.schemaVersion/u)
    assert.match(deepResult.stdout, /…/u)
    assert.ok(deepResult.stdout.trimEnd().split('\n').every((line) => line.length <= 300))
    assert.equal(deepResult.stdout.includes('RangeError'), false)

    const hugeVersion = snapshot({ key: 'BIG', schemaVersion: 'x'.repeat(5000) })
    writePlanFile(directory, 'BIG.lock.json', hugeVersion)
    const big = await runCliInProcess(directory, ['validate', 'BIG'])
    assert.equal(big.status, 1)
    assert.match(big.stdout, /\$\.schemaVersion/u)
    assert.equal(big.stdout.includes('x'.repeat(200)), false)
    assert.ok(big.stdout.length < 2000)

    writePlanFile(directory, 'RANGE.lock.json', '{"schemaVersion":1e400}')
    const range = await runCliInProcess(directory, ['validate', 'RANGE'])
    assert.equal(range.status, 1)
    assert.match(range.stdout, /invalid_json/u)
    assert.match(range.stdout, /number out of range/u)
    assert.match(range.stdout, /\$\.schemaVersion/u)
  })
})

test('__proto__ and prototype-looking unknown fields are rejected with paths', async () => {
  await withTempDirAsync(async (directory) => {
    const inject = async (key, text) => {
      writePlanFile(directory, `${key}.lock.json`, text)
      return await runCliInProcess(directory, ['validate', key])
    }
    const invalidMember = async (key, text, fieldPath) => {
      const result = await inject(key, text)
      assert.equal(result.status, 1, result.stderr)
      assert.match(result.stdout, /unknown_field/u)
      assert.ok(result.stdout.includes(fieldPath), result.stdout)
    }

    const top = JSON.stringify(snapshot({ key: 'PROTO' }))
    await invalidMember('PROTO', `${top.slice(0, -1)},"__proto__":{"a":1}}`, '$.__proto__')

    const taskText = JSON.stringify(snapshot({ key: 'PROTOT' }))
      .replace('"tasks":[{', '"tasks":[{"__proto__":{"evil":true},')
    await invalidMember('PROTOT', taskText, '$.tasks[0].__proto__')

    const sourceText = JSON.stringify(snapshot({ key: 'PROTOS' }))
      .replace('"source":{', '"source":{"__proto__":{"a":1},')
    await invalidMember('PROTOS', sourceText, '$.source.__proto__')

    const approvalSnapshot = {
      decision: 'approved',
      by: 'u',
      at: '2026-12-24T09:00:00Z',
      note: '',
    }
    const approvalText = JSON.stringify(snapshot({ key: 'PROTOA', approval: approvalSnapshot }))
      .replace('"approval":{"decision"', '"approval":{"__proto__":{"a":1},"decision"')
    await invalidMember('PROTOA', approvalText, '$.approval.__proto__')

    for (const [name, key] of [['constructor', 'CTOR'], ['toString', 'TOSTR'], ['hasOwnProperty', 'HASOWN']]) {
      const text = JSON.stringify(snapshot({ key }))
        .replace('{', `{${JSON.stringify(name)}:1,`)
      await invalidMember(key, text, `$.${name}`)
    }

    const duplicate = JSON.stringify(snapshot({ key: 'DUPPROTO' }))
    const duplicateText = `${duplicate.slice(0, -1)},"__proto__":{"a":1},"__proto__":{"a":2}}`
    writePlanFile(directory, 'DUPPROTO.lock.json', duplicateText)
    const duplicateResult = await runCliInProcess(directory, ['validate', 'DUPPROTO'])
    assert.equal(duplicateResult.status, 1)
    assert.match(duplicateResult.stdout, /duplicate_member/u)
    assert.ok(duplicateResult.stdout.includes('$.__proto__'), duplicateResult.stdout)
  })
})

test('path probes do not follow symlinks outside the repository', () => {
  withTempDir((directory) => {
    const repo = join(directory, 'repo')
    const outside = join(directory, 'outside')
    mkdirSync(join(outside, 'present'), { recursive: true })
    mkdirSync(repo, { recursive: true })
    symlinkSync(outside, join(repo, 'linked'), 'dir')
    writeFileSync(join(repo, 'file'), 'not a directory')
    symlinkSync(join(outside, 'missing-target'), join(repo, 'dangling'), 'dir')

    const runScope = (scope) => {
      writePlanFile(repo, 'SYM.lock.json', snapshot({
        key: 'SYM',
        tasks: [task({ key: 'T1', scope: [scope] })],
      }))
      return runCli(repo, ['validate', 'SYM'])
    }

    const present = runScope('linked/present/')
    const absent = runScope('linked/absent/')
    assert.equal(present.status, 0, present.stderr)
    assert.equal(absent.status, 0, absent.stderr)
    assert.match(present.stdout, /path_missing/u)
    assert.match(absent.stdout, /path_missing/u)
    assert.equal(present.stdout.replaceAll('present', 'absent'), absent.stdout)

    const throughFile = runScope('file/child/')
    assert.equal(throughFile.status, 0, throughFile.stderr)
    assert.match(throughFile.stdout, /path_missing/u)

    const dangling = runScope('dangling/')
    assert.equal(dangling.status, 0, dangling.stderr)
    assert.equal(dangling.stdout.includes('path_missing'), false)
  })
})

test('unknown-field paths escape and truncate dynamic keys', async () => {
  await withTempDirAsync(async (directory) => {
    const longKey = 'x'.repeat(4000)
    const longText = JSON.stringify(snapshot({ key: 'LONGKEY' }))
      .replace('{', `{${JSON.stringify(longKey)}:1,`)
    writePlanFile(directory, 'LONGKEY.lock.json', longText)
    const longResult = await runCliInProcess(directory, ['validate', 'LONGKEY'])
    assert.equal(longResult.status, 1)
    assert.match(longResult.stdout, /unknown_field/u)
    assert.ok(longResult.stdout.includes('…'), longResult.stdout)
    assert.equal(longResult.stdout.includes('x'.repeat(200)), false)
    assert.ok(longResult.stdout.trimEnd().split('\n').every((line) => line.length <= 300))

    const newlineKey = 'bad\nkey'
    const newlineText = JSON.stringify(snapshot({ key: 'NLKEY' }))
      .replace('{', `{${JSON.stringify(newlineKey)}:1,`)
    writePlanFile(directory, 'NLKEY.lock.json', newlineText)
    const newlineResult = await runCliInProcess(directory, ['validate', 'NLKEY'])
    assert.equal(newlineResult.status, 1)
    assert.match(newlineResult.stdout, /unknown_field/u)
    assert.ok(newlineResult.stdout.includes('$["bad\\nkey"]'), newlineResult.stdout)
    assert.equal(newlineResult.stdout.trimEnd().split('\n').length, 2)
  })
})

test('validate reports 没有快照 when .plan has no snapshot and commands write nothing', async () => {
  await withTempDirAsync(async (directory) => {
    const absent = await runCliInProcess(directory, ['validate'])
    assert.equal(absent.status, 0)
    assert.equal(absent.stdout, '没有快照\n')
    assert.equal(absent.stderr, '')

    mkdirSync(join(directory, '.plan'))
    const empty = await runCliInProcess(directory, ['validate'])
    assert.equal(empty.status, 0)
    assert.equal(empty.stdout, '没有快照\n')

    const fixturePath = installFixture(directory)
    const beforeBytes = readFileSync(fixturePath, 'utf8')
    const beforeEntries = readdirSync(directory, { recursive: true }).sort()
    assert.equal((await runCliInProcess(directory, ['validate', 'PT'])).status, 0)
    assert.equal((await runCliInProcess(directory, ['validate'])).status, 0)
    assert.equal(runCli(directory, ['show', 'PT', '--json']).status, 0)
    assert.equal(readFileSync(fixturePath, 'utf8'), beforeBytes)
    assert.deepEqual(readdirSync(directory, { recursive: true }).sort(), beforeEntries)
  })
})

test('the CLI entry executes when invoked through a symlinked path', () => {
  withTempDir((directory) => {
    const linkedRoot = join(directory, 'linked-repo')
    symlinkSync(ROOT, linkedRoot, 'dir')
    const linkedCli = join(linkedRoot, 'tools', 'plan', 'cli.mjs')

    const usage = spawnSync(process.execPath, [linkedCli, 'nope'], {
      cwd: directory,
      encoding: 'utf8',
      env: CLEAN_ENV,
      timeout: 60_000,
    })
    assert.equal(usage.status, 2, usage.stderr)
    assert.match(usage.stderr, /未知命令/u)

    writePlanFile(directory, 'BAD.lock.json', '{"schemaVersion": 1,')
    const invalid = spawnSync(process.execPath, [linkedCli, 'validate', 'BAD'], {
      cwd: directory,
      encoding: 'utf8',
      env: CLEAN_ENV,
      timeout: 60_000,
    })
    assert.equal(invalid.status, 1, invalid.stderr)
    assert.match(invalid.stdout, /失败 BAD/u)
  })
})

test('CLI parser pairing is by name and fails at load time on a missing or extra command', () => {
  withTempDir((directory) => {
    const copy = join(directory, 'tools', 'plan')
    cpSync(join(ROOT, 'tools', 'plan'), copy, { recursive: true })
    symlinkSync(join(ROOT, 'src'), join(directory, 'src'), 'dir')
    const cliUrl = pathToFileURL(join(copy, 'cli.mjs')).href
    const load = () => spawnSync(process.execPath, [
      '--input-type=module', '-e', `await import(${JSON.stringify(cliUrl)})`,
    ], { encoding: 'utf8', env: CLEAN_ENV, timeout: 60_000 })
    assert.equal(load().status, 0)
    const commandsPath = join(copy, 'commands.mjs')
    const originalCommands = readFileSync(commandsPath, 'utf8')
    writeFileSync(commandsPath, originalCommands.replace("  'review',", "  'review',\n  'extra',"))
    const missingParser = load()
    assert.notEqual(missingParser.status, 0)
    assert.match(missingParser.stderr, /missing: extra/u)
    writeFileSync(commandsPath, originalCommands.replace("  'validate',\n", ''))
    const extraParser = load()
    assert.notEqual(extraParser.status, 0)
    assert.match(extraParser.stderr, /extra: validate/u)
    assert.doesNotMatch(readFileSync(join(ROOT, 'tools', 'plan', 'check-refs.mjs'), 'utf8'), /from '\.\/cli\.mjs'/u)
  })
})

test('CLI usage, IO, and validation failures use exit codes 2, 2, and 1', async () => {
  await withTempDirAsync(async (directory) => {
    installFixture(directory)
    assert.equal((await runCliInProcess(directory, [])).status, 2)
    assert.equal(runCli(directory, ['nope']).status, 2)
    assert.equal((await runCliInProcess(directory, ['show'])).status, 2)
    assert.equal((await runCliInProcess(directory, ['show', 'PT', '--bogus'])).status, 2)
    assert.equal((await runCliInProcess(directory, ['validate', 'PT', 'extra'])).status, 2)

    const missingKey = await runCliInProcess(directory, ['validate', 'NOPE'])
    assert.equal(missingKey.status, 2)
    const missingFile = runCli(directory, ['show', 'missing.json'])
    assert.equal(missingFile.status, 2)
    assert.equal((await runCliInProcess(directory, ['show', 'NOPE'])).status, 2)

    writePlanFile(directory, 'BAD.lock.json', '{"schemaVersion": 1,')
    const validateBad = await runCliInProcess(directory, ['validate', 'BAD'])
    assert.equal(validateBad.status, 1)
    assert.match(validateBad.stdout, /失败 BAD/u)
    assert.match(validateBad.stdout, /invalid_json/u)
    const showBad = await runCliInProcess(directory, ['show', 'BAD'])
    assert.equal(showBad.status, 1)
    assert.match(showBad.stderr, /invalid_json/u)

    const badVersion = snapshot({ key: 'OLD', schemaVersion: 2 })
    writePlanFile(directory, 'OLD.lock.json', badVersion)
    const validateOld = await runCliInProcess(directory, ['validate', 'OLD'])
    assert.equal(validateOld.status, 1)
    assert.match(validateOld.stdout, /schema_version/u)

    const allWithBad = await runCliInProcess(directory, ['validate'])
    assert.equal(allWithBad.status, 1)
    assert.match(allWithBad.stdout, /失败 BAD/u)
    assert.match(allWithBad.stdout, /失败 OLD/u)
    assert.match(allWithBad.stdout, /通过 PT/u)
  })
})
