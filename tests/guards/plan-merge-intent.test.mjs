import '../support/ts-hook.mjs'
import { fakeApi, fakeGit } from './plan-merge-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { snapshotChecksum } from '../../tools/plan/snapshot.mjs'
import { runCli as runPlanCli } from '../../tools/plan/cli.mjs'
import { openReadOnlyStore } from '../../tools/plan/store.mjs'
const T0 = Date.parse('2026-12-26T06:00:00.000Z')
const T1 = 'a'.repeat(40), T2 = 'c'.repeat(40), BASE = 'b'.repeat(40), MERGE_COMMIT = 'f'.repeat(40), DIFF = 'd'.repeat(64)
const ROOT = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/u, '')
const CLEAN_ENV = (() => {
  const env = { ...process.env }
  for (const key of ['GITHUB_EVENT_NAME', 'PLAN_CHECK_HEAD_REF', 'PLAN_CHECK_BASE_REF']) delete env[key]
  return env
})()
const fixedClock = (startMs) => { let current = startMs; return { clock: () => new Date(current), advance(minutes) { current += minutes * 60_000 }, now() { return new Date(current).toISOString() } } }
const snapshotTask = (key) => ({ key, title: `Task ${key}`, brief: 'Do the thing', dependsOn: [], scope: [], outOfScope: [], dimension: 'structure', acceptance: ['done'], sensitivity: 'low', resources: [], approval: null, finish: null })
const snapshotWith = (tasks) => { const body = { schemaVersion: 1, key: 'PT', title: 'Plan gate merge', goal: 'Gate and merge writes', source: { kind: 'itsaplan', project: 'proj', initiativeId: 2, documentId: 9, documentVersion: 3, exportedAt: '2026-12-25T10:00:00.000Z' }, approval: null, tasks }; return { ...body, checksum: snapshotChecksum(body) } }
const writeSnapshot = (directory, tasks) => { mkdirSync(join(directory, '.plan'), { recursive: true }); writeFileSync(join(directory, '.plan', 'PT.lock.json'), `${JSON.stringify(snapshotWith(tasks), null, 2)}\n`) }
const runtimeDb = (directory) => join(directory, '.dsh-cowork', 'plan', 'PT.db')
const withTempDir = async (run) => { const directory = mkdtempSync(join(tmpdir(), 'cowork-plan-intent-')); try { return await run(directory) } finally { rmSync(directory, { recursive: true, force: true }) } }
async function cli(directory, args, clock, gh) {
  let stdout = '', stderr = ''
  const status = await runPlanCli(args, { cwd: directory, stdout: { write: (text) => { stdout += text } }, stderr: { write: (text) => { stderr += text } }, resolveCheckoutRoot: (root) => root, clock: clock.clock, git: fakeGit, gh })
  return { status, stdout, stderr }
}
const jsonOf = (result) => JSON.parse(result.stdout)
const assertStatus = (result, status) => { assert.equal(result.status, status, result.stderr || result.stdout); return result }
const assertRejected = (result, code) => { assertStatus(result, 1); assert.equal(jsonOf(result).code, code); return result }
const TABLES = ['meta', 'events', 'task_state', 'assignment_state', 'leases', 'command_log', 'submissions', 'reviews', 'gates', 'merges', 'merge_intents']
const stateOf = (dbPath) => { const db = openReadOnlyStore(dbPath); try { return Object.fromEntries(TABLES.map((name) => [name, db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()])) } finally { db.close() } }
const tamper = (dbPath, sql) => { const raw = new Database(dbPath); try { raw.exec(sql) } finally { raw.close() } }
const indexNoErrors = async (directory, clock) => assert.deepEqual(jsonOf(assertStatus(await cli(directory, ['index', 'PT', '--json'], clock), 0)).issues.filter((issue) => issue.severity === 'error'), [])
const dispatchArgs = (taskId, session) => ['dispatch', 'PT', '--task', taskId, '--session', session, '--plan-session', 'S1', '--plan-generation', '1', '--json']
const doneArgs = (taskId, session, generation, head) => ['done', 'PT', '--task', taskId, '--session', session, '--generation', String(generation), '--head', head, '--base', BASE, '--json']
const reviewArgs = (taskId, head) => ['review', 'PT', '--task', taskId, '--head', head, '--base', BASE, '--verdict', 'pass', '--model', 'gpt-test', '--reviewer-session', 'R1', '--plan-session', 'S1', '--plan-generation', '1', '--json']
const mergeArgs = (taskId, pr, extra = []) => ['merge', 'PT', '--task', taskId, '--pr', String(pr), '--plan-session', 'S1', '--plan-generation', '1', ...extra, '--json']
const abandonArgs = (taskId, reason, extra = []) => ['merge', 'abandon', 'PT', '--task', taskId, '--reason', reason, '--plan-session', 'S1', '--plan-generation', '1', ...extra, '--json']
const reopenArgs = (taskId, reason, extra = []) => ['reopen', 'PT', '--task', taskId, '--reason', reason, '--plan-session', 'S1', '--plan-generation', '1', ...extra, '--json']
const planGateArgs = (extra = []) => ['gate', 'open', 'PT', '--question', 'Q', '--option', 'a', '--option', 'b', '--plan-session', 'S1', '--plan-generation', '1', ...extra, '--json']
const prView = (overrides = {}) => ({
  number: 12, headRefName: 'task/PT-1-example', isCrossRepository: false, headRepository: { name: 'project' }, headRepositoryOwner: { login: 'test' }, state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', baseRefName: 'plan/PT-tooling', headRefOid: T1, mergedAt: null, mergeCommit: null,
  reviews: [{ state: 'COMMENTED', commit: { oid: T1 }, body: `<!-- review-verdict:v2 head=${T1} base=${BASE} diffSha=${DIFF} verdict=pass reviewer=agentteam model=gpt-test -->`, submittedAt: '2026-12-26T06:00:00.000Z' }],
  ...overrides,
})
function makeGh(initial, mergeResult = { status: 0, stdout: '', stderr: '' }) {
  const state = { pr: JSON.parse(JSON.stringify(initial)), mergeCalls: 0, viewCalls: 0 }
  const gh = (args) => {
    if (args[0] === 'api') return fakeApi(args, state)
    if (args[0] === 'pr' && args[1] === 'view') { state.viewCalls += 1; return { status: 0, stdout: JSON.stringify(state.pr), stderr: '' } }
    if (args[0] === 'pr' && args[1] === 'merge') { state.mergeCalls += 1; if (mergeResult.status === 0) state.pr = { ...state.pr, state: 'MERGED', mergedAt: '2026-12-26T06:00:00.000Z', mergeCommit: { oid: MERGE_COMMIT } }; return mergeResult }
    throw new Error(`unexpected gh call: ${args.join(' ')}`)
  }
  return { gh, state }
}
const unreadableGh = () => ({ status: null, stdout: '', stderr: '', error: { code: 'ETIMEDOUT' } })
async function prepareMergeReady(directory, clock) {
  writeSnapshot(directory, [snapshotTask('PT-1')]); assertStatus(await cli(directory, ['lease', 'acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--json'], clock), 0)
  assertStatus(await cli(directory, dispatchArgs('PT-1', 'W1'), clock), 0); assertStatus(await cli(directory, doneArgs('PT-1', 'W1', 1, T1), clock), 0); assertStatus(await cli(directory, reviewArgs('PT-1', T1), clock), 0)
}
async function leaveIntent(directory, clock, extra = []) {
  await prepareMergeReady(directory, clock); const base = makeGh(prView(), { status: 1, stdout: '', stderr: 'network failed' }); let views = 0
  const gh = (args) => (args[1] === 'view' && (views += 1) === 2 ? unreadableGh() : base.gh(args))
  assert.equal(jsonOf(assertStatus(await cli(directory, mergeArgs('PT-1', 12, extra), clock, gh), 2)).code, 'gh_failed')
  return stateOf(runtimeDb(directory))
}
test('intent write is compare-and-write and only one caller takes over a stale intent', async () => {
  const { mergeTask } = await import('../../tools/plan/merge.mjs')
  const snapshot = snapshotWith([snapshotTask('PT-1')])
  const baseOptions = { git: fakeGit, planKey: 'PT', taskId: 'PT-1', pr: 12, planSession: 'S1', planGeneration: 1, snapshot, snapshotFailure: null, idempotencyKey: null }
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    const dbPath = runtimeDb(directory), callOptions = { ...baseOptions, clock: clock.clock }
    let aError = null, aState = null, bMergeCalls = 0, injected = false
    const baseB = makeGh(prView())
    const ghB = (args) => {
      if (args[1] === 'view' && !injected) {
        injected = true
        const baseA = makeGh(prView(), { status: 1, stdout: '', stderr: 'network failed' })
        let views = 0
        const ghA = (call) => (call[1] === 'view' && (views += 1) === 2 ? unreadableGh() : baseA.gh(call))
        try { mergeTask(dbPath, { ...callOptions, gh: ghA }) } catch (error) { aError = error }
        aState = stateOf(dbPath)
      }
      if (args[1] === 'merge') bMergeCalls += 1
      return baseB.gh(args)
    }
    assertRejected(await cli(directory, mergeArgs('PT-1', 12), clock, ghB), 'merge_in_progress')
    assertRejected(await cli(directory, planGateArgs(), clock), 'merge_in_progress')
    assert.deepEqual([aError.code, injected, bMergeCalls, baseB.state.mergeCalls, stateOf(dbPath), aState.merge_intents.length], ['gh_failed', true, 0, 0, aState, 1])
  })
  await withTempDir(async directory => {
    const clock = fixedClock(T0)
    const before = await leaveIntent(directory, clock)
    clock.advance(4)
    const db = runtimeDb(directory)
    const remote = makeGh(prView())
    for (let i = 0; i < 2; i++) {
      assert.throws(() => mergeTask(db, { ...baseOptions, clock: clock.clock, gh: remote.gh }), { code: 'pr_not_merged' })
    }
    assert.deepEqual([remote.state.mergeCalls, stateOf(db)], [0, before])
  })
})
test('two CLI processes released after the first PR read issue one merge command and clear the intent', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    const script = join(directory, 'child-merge.mjs')
    writeFileSync(script, `
import { readSync, writeSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const [directory, root, head, base, mergeCommit, clockIso] = process.argv.slice(2)
const { runCli } = await import(pathToFileURL(root + '/tools/plan/cli.mjs').href)
const { fakeGit, fakeApi } = await import(pathToFileURL(root + '/tests/guards/plan-merge-fixture.mjs').href)
const marker = '<!-- review-verdict:v2 head=' + head + ' base=' + base + ' diffSha=' + 'd'.repeat(64) + ' verdict=pass reviewer=agentteam model=gpt-test -->'
let pr = { number: 12, headRefName: 'task/PT-1-example', isCrossRepository: false, headRepository: { name: 'project' }, headRepositoryOwner: { login: 'test' }, state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', baseRefName: 'plan/PT-tooling', headRefOid: head, mergedAt: null, mergeCommit: null, reviews: [{ state: 'COMMENTED', commit: { oid: head }, body: marker, submittedAt: clockIso }] }
let views = 0, mergeCalls = 0
const gh = (args) => {
  if (args[0] === 'api') return fakeApi(args, { pr })
  if (args[1] === 'view') {
    views += 1
    if (views === 1) { writeSync(3, 'ready'); readSync(0, Buffer.alloc(16), 0, 16, null) }
    return { status: 0, stdout: JSON.stringify(pr), stderr: '' }
  }
  mergeCalls += 1
  pr = { ...pr, state: 'MERGED', mergedAt: clockIso, mergeCommit: { oid: mergeCommit } }
  return { status: 0, stdout: '', stderr: '' }
}
let stdout = '', stderr = ''
const status = await runCli(['merge', 'PT', '--task', 'PT-1', '--pr', '12', '--plan-session', 'S1', '--plan-generation', '1', '--json'], {
  cwd: directory, stdout: { write: (t) => { stdout += t } }, stderr: { write: (t) => { stderr += t } },
  resolveCheckoutRoot: (root) => root, clock: () => new Date(clockIso), git: fakeGit, gh,
})
process.stdout.write(JSON.stringify({ status, mergeCalls, stdout, stderr }))
process.exitCode = status
`)
    const spawnChild = () => spawn(process.execPath, [script, directory, ROOT, T1, BASE, MERGE_COMMIT, '2026-12-26T06:00:00.000Z'], { env: CLEAN_ENV, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] })
    const children = [spawnChild(), spawnChild()], outputs = [null, null]
    let ready = 0
    await new Promise((resolve, reject) => {
      children.forEach((child, index) => {
        let out = '', released = false
        child.stdio[3].on('data', () => {
          if (released) return
          released = true; ready += 1
          if (ready === 2) children.forEach((entry) => entry.stdin.end('go\n'))
        })
        child.stdout.on('data', (chunk) => { out += chunk })
        child.on('error', reject)
        child.on('close', (code) => {
          if (!released) { reject(new Error(`child ${String(code)} exited before handshake`)); return }
          outputs[index] = { code, out }
          if (outputs.every((entry) => entry !== null)) resolve()
        })
      })
    })
    const results = outputs.map((entry) => JSON.parse(entry.out)), after = stateOf(runtimeDb(directory))
    assert.deepEqual([results.reduce((sum, entry) => sum + entry.mergeCalls, 0), results.map((entry) => entry.status).sort(), after.merge_intents.length, after.task_state[0].status], [1, [0, 1], 0, 'done'])
  })
})
test('mismatched outcomes retain the intent and block reopening and Plan gates', async () => {
  for (const [view, code] of [
    [prView({ headRefOid: T2 }), 'pr_head_mismatch'],
    [prView({ baseRefName: 'main' }), 'pr_base_mismatch'],
    [prView({ state: 'CLOSED' }), 'pr_not_merged'],
  ]) {
    await withTempDir(async directory => {
      const clock = fixedClock(T0)
      const before = await leaveIntent(directory, clock)
      const remote = makeGh(view)
      clock.advance(3)
      assertRejected(await cli(directory, mergeArgs('PT-1', 12), clock, remote.gh), 'merge_in_progress')
      clock.advance(1)
      assertRejected(await cli(directory, mergeArgs('PT-1', 12), clock, remote.gh), code)
      assertRejected(await cli(directory, reopenArgs('PT-1', 'mismatch'), clock), 'merge_in_progress')
      assertRejected(await cli(directory, planGateArgs(), clock), 'merge_in_progress')
      assert.deepEqual([remote.state.mergeCalls, stateOf(runtimeDb(directory))], [0, before])
    })
  }
})
test('abandon requires confirmed CLOSED and revalidates the original audit record on replay', async () => {
  await withTempDir(async directory => {
    const clock = fixedClock(T0)
    const before = await leaveIntent(directory, clock)
    clock.advance(4)
    const args = abandonArgs('PT-1', 'stuck', ['--key', 'ab1'])
    assertRejected(await cli(directory, args, clock, makeGh(prView()).gh), 'pr_not_closed')
    assert.equal(jsonOf(assertStatus(await cli(directory, args, clock, unreadableGh), 2)).code, 'gh_timeout')
    assert.deepEqual(stateOf(runtimeDb(directory)), before)
    const remote = makeGh(prView({ state: 'CLOSED' }))
    const first = jsonOf(assertStatus(await cli(directory, args, clock, remote.gh), 0))
    const after = stateOf(runtimeDb(directory))
    assert.deepEqual([first.prState, first.original, after.merge_intents], ['CLOSED', before.merge_intents[0], []])
    const replay = jsonOf(assertStatus(await cli(directory, args, clock, remote.gh), 0))
    assert.deepEqual([replay, stateOf(runtimeDb(directory)), remote.state.viewCalls, remote.state.mergeCalls], [first, after, 2, 0])
    await indexNoErrors(directory, clock)
  })
})
test('merge abandon rejects no Plan lease, an active intent, a missing intent, and an expected merged PR', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await leaveIntent(directory, clock); clock.advance(4)
    assertStatus(await cli(directory, ['lease', 'release', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock), 0)
    const before = stateOf(runtimeDb(directory)), gh = makeGh(prView())
    assertRejected(await cli(directory, abandonArgs('PT-1', 'stuck'), clock, gh.gh), 'plan_lease_not_held')
    assert.deepEqual([stateOf(runtimeDb(directory)), gh.state.mergeCalls, gh.state.viewCalls], [before, 0, 0])
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await leaveIntent(directory, clock); clock.advance(1)
    const before = stateOf(runtimeDb(directory)), gh = makeGh(prView())
    assertRejected(await cli(directory, abandonArgs('PT-1', 'too soon'), clock, gh.gh), 'merge_in_progress')
    assert.deepEqual([stateOf(runtimeDb(directory)), gh.state.mergeCalls, gh.state.viewCalls], [before, 0, 0])
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    const before = stateOf(runtimeDb(directory)), gh = makeGh(prView())
    assertRejected(await cli(directory, abandonArgs('PT-1', 'none'), clock, gh.gh), 'merge_intent_not_found')
    assert.deepEqual([stateOf(runtimeDb(directory)), gh.state.mergeCalls, gh.state.viewCalls], [before, 0, 0])
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await leaveIntent(directory, clock); clock.advance(4)
    const before = stateOf(runtimeDb(directory)), gh = makeGh(prView({ state: 'MERGED', mergedAt: '2026-12-26T06:00:00.000Z', mergeCommit: { oid: MERGE_COMMIT } }))
    const rejected = assertRejected(await cli(directory, abandonArgs('PT-1', 'already'), clock, gh.gh), 'merge_already_merged')
    assert.match(rejected.stdout, /仅登记/u)
    assert.deepEqual([stateOf(runtimeDb(directory)), gh.state.mergeCalls, gh.state.viewCalls], [before, 0, 1])
  })
})
test('a merge idempotency key is reserved before gh merge and conflicts with other commands while the intent exists', async () => {
  const { openGate } = await import('../../tools/plan/gate.mjs')
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    const dbPath = runtimeDb(directory), base = makeGh(prView()), snapshot = snapshotWith([snapshotTask('PT-1')])
    let used = false
    const gh = (args) => {
      if (args[1] === 'view' && !used) {
        used = true
        openGate(dbPath, { planKey: 'PT', question: 'Q', options: ['a', 'b'], planSession: 'S1', planGeneration: 1, idempotencyKey: 'K', clock: clock.clock, snapshot, snapshotFailure: null })
      }
      return base.gh(args)
    }
    assertRejected(await cli(directory, mergeArgs('PT-1', 12, ['--key', 'K']), clock, gh), 'idempotency_conflict')
    const after = stateOf(dbPath)
    assert.deepEqual([base.state.mergeCalls, after.merge_intents.length, after.gates.length, after.command_log.map((row) => row.idempotency_key)], [0, 0, 1, ['K']])
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0), before = await leaveIntent(directory, clock, ['--key', 'K']), dbPath = runtimeDb(directory)
    assert.equal(before.merge_intents[0].idempotency_key, 'K')
    assertRejected(await cli(directory, planGateArgs(['--key', 'K']), clock), 'idempotency_conflict')
    assertRejected(await cli(directory, reopenArgs('PT-1', 'x', ['--key', 'K']), clock), 'idempotency_conflict')
    assert.deepEqual(stateOf(dbPath), before)
    clock.advance(4)
    const gh = makeGh(prView({ state: 'MERGED', mergedAt: clock.now(), mergeCommit: { oid: MERGE_COMMIT } })), merged = assertStatus(await cli(directory, mergeArgs('PT-1', 12, ['--key', 'K']), clock, gh.gh), 0), after = stateOf(dbPath)
    assert.deepEqual([jsonOf(merged).status, gh.state.mergeCalls, after.merge_intents.length, after.command_log.at(-1).idempotency_key], ['done', 0, 0, 'K'])
  })
})
test('active and expired intent outcomes preserve every row until verified registration', async () => {
  const cases = [
    [prView(), 'pr_not_merged'], [prView({ state: 'CLOSED' }), 'pr_not_merged'],
    [prView({ headRefOid: T2 }), 'pr_head_mismatch'], [null, 'gh_timeout'],
    [prView({ state: 'MERGED', mergedAt: new Date(T0).toISOString(), mergeCommit: { oid: MERGE_COMMIT } }), 'done'],
  ]
  for (const [view, expected] of cases) {
    await withTempDir(async directory => {
      const clock = fixedClock(T0)
      const before = await leaveIntent(directory, clock)
      const remote = makeGh(view ?? prView())
      const gh = view ? remote.gh : unreadableGh
      const args = mergeArgs('PT-1', 12)
      assertRejected(await cli(directory, args, clock, gh), 'merge_in_progress')
      clock.advance(4)
      const result = await cli(directory, args, clock, gh)
      assert.equal(result.status === 0 ? 'done' : jsonOf(result).code, expected)
      const after = stateOf(runtimeDb(directory))
      if (expected === 'done') assert.deepEqual([after.merges.length, after.merge_intents.length], [1, 0])
      else assert.deepEqual(after, before)
      assert.equal(remote.state.mergeCalls, 0)
    })
  }
})
test('index rejects malformed intent_id and idempotency_key rows and duplicates', async () => {
  const cases = [
    ['merge_intent_id_invalid', "UPDATE merge_intents SET intent_id = '' WHERE task_id = 'PT-1';"],
    ['merge_intent_idempotency_key_invalid', "UPDATE merge_intents SET idempotency_key = '' WHERE task_id = 'PT-1';"],
    ['merge_intent_id_duplicate', "INSERT INTO merge_intents SELECT 'PT-2', intent_id, pr, head, review_marker, review_submitted_at, plan_session, started_at, idempotency_key, binding FROM merge_intents WHERE task_id = 'PT-1';"],
    ['merge_intent_idempotency_key_duplicate', "INSERT INTO merge_intents SELECT 'PT-2', 'copy-intent', pr, head, review_marker, review_submitted_at, plan_session, started_at, idempotency_key, binding FROM merge_intents WHERE task_id = 'PT-1';"],
    ['merge_intent_idempotency_conflict', "UPDATE merge_intents SET idempotency_key = 'used'; INSERT INTO command_log (idempotency_key, command, request_hash, result_json, created_at) VALUES ('used', 'x', 'h', '{}', '2026-12-26T06:00:00.000Z');"],
  ]
  for (const [code, sql] of cases) {
    await withTempDir(async (directory) => {
      const clock = fixedClock(T0)
      await leaveIntent(directory, clock, ['--key', 'K'])
      tamper(runtimeDb(directory), sql)
      const codes = new Set(jsonOf(assertStatus(await cli(directory, ['index', 'PT', '--json'], clock), 1)).issues.map((issue) => issue.code))
      assert.ok(codes.has(code), `${code}: got ${[...codes].join(', ')}`)
    })
  }
})

test('register requires a single matching target and consistent GitHub evidence', async () => {
  const merged = { state: 'MERGED', mergedAt: new Date(T0).toISOString(), mergeCommit: null }
  const cases = [
    [{ number: 13 }, 'pr_identity_mismatch'],
    [{ isCrossRepository: true }, 'pr_identity_mismatch'],
    [{ headRepository: null }, 'pr_identity_mismatch'],
    [{ headRefName: 'task/PT-2-other' }, 'pr_task_mismatch'],
    [{ headRefName: 'task/OTHER-1-other' }, 'pr_task_mismatch'],
    [{ mergedAt: '2026-02-30T00:00:00Z' }, 'pr_state_invalid'],
    [{ state: 'OPEN' }, 'pr_state_invalid'],
    [{ state: 'OPEN', mergedAt: null }, 'pr_not_merged'],
    [{}, 'merge_commit_missing'],
  ]
  await withTempDir(async directory => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    const before = stateOf(runtimeDb(directory))
    const args = ['merge', 'register', ...mergeArgs('PT-1', 12).slice(1)]
    for (const [patch, code] of cases) {
      const remote = makeGh(prView({ ...merged, ...patch }))
      assertRejected(await cli(directory, args, clock, remote.gh), code)
      assert.deepEqual([stateOf(runtimeDb(directory)), remote.state.mergeCalls], [before, 0])
    }
    for (const sha of ['0'.repeat(40), T1, 'bad']) {
      const remote = makeGh(prView(merged))
      remote.state.restSha = sha
      assertRejected(await cli(directory, args, clock, remote.gh), 'merge_commit_missing')
      assert.deepEqual(stateOf(runtimeDb(directory)), before)
    }
  })
})

test('registration verifies REST, parent order, and reachability from the pinned tip', async () => {
  await withTempDir(async directory => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    const db = runtimeDb(directory)
    const before = stateOf(db)
    const remote = makeGh(prView({ state: 'MERGED', mergedAt: clock.now(), mergeCommit: { oid: MERGE_COMMIT } }))
    const args = ['merge', 'register', ...mergeArgs('PT-1', 12, ['--key', 'reg']).slice(1)]
    const cases = [
      ['/pulls/', pr => { pr.head.repo = null }, 'pr_identity_mismatch'],
      ['/pulls/', pr => { pr.base.repo.id++ }, 'pr_identity_mismatch'],
      ['/pulls/', pr => { pr.merged_at = '2026-12-26T06:01:00Z' }, 'pr_identity_mismatch'],
      ['/pulls/', pr => { pr.merge_commit_sha = T2 }, 'merge_commit_conflict'],
      ['/commits/', commit => { commit.parents.reverse() }, 'merge_commit_invalid'],
      ['/commits/', commit => { commit.parents.pop() }, 'merge_commit_invalid'],
      ['/git/ref/', ref => { ref.object.sha = T2 }, 'merge_commit_invalid'],
    ]
    for (const [path, change, code] of cases) {
      const gh = input => {
        const result = remote.gh(input)
        if (!input.at(-1).includes(path)) return result
        const data = JSON.parse(result.stdout)
        change(data)
        return { ...result, stdout: JSON.stringify(data) }
      }
      assertRejected(await cli(directory, args, clock, gh), code)
      assert.deepEqual([stateOf(db), remote.state.mergeCalls], [before, 0])
    }
    const done = jsonOf(assertStatus(await cli(directory, args, clock, remote.gh), 0))
    const after = stateOf(db)
    assert.equal(done.command, 'merge.register')
    assert.deepEqual(jsonOf(assertStatus(await cli(directory, args, clock, remote.gh), 0)), done)
    assertRejected(await cli(directory, mergeArgs('PT-1', 12, ['--key', 'reg']), clock, remote.gh), 'idempotency_conflict')
    assert.deepEqual([stateOf(db), remote.state.mergeCalls], [after, 0])
  })
})

test('legacy intents and SHA failures leave the old database and reserved keys untouched', async () => {
  const { legacyStore } = await import('./plan-merge-fixture.mjs')
  for (const version of [4, 5]) {
    await withTempDir(async directory => {
      const clock = fixedClock(T0)
      await prepareMergeReady(directory, clock)
      const path = runtimeDb(directory)
      const db = new Database(path)
      try { legacyStore(db, version) } finally { db.close() }
      const remote = makeGh(prView({ state: 'MERGED', mergedAt: clock.now() }))
      const args = ['merge', 'register', ...mergeArgs('PT-1', 12, ['--key', 'K']).slice(1)]
      const before = stateOf(path)
      assertRejected(await cli(directory, args, clock, remote.gh), 'merge_commit_missing')
      assert.deepEqual(stateOf(path), before)
      tamper(path, "INSERT INTO merge_intents VALUES ('PT-1','legacy',12,'"+T1+"','m','"+clock.now()+"','S1','"+clock.now()+"','K')")
      clock.advance(4)
      const legacy = stateOf(path)
      assertRejected(await cli(directory, args, clock, remote.gh), 'merge_binding_invalid')
      assertRejected(await cli(directory, abandonArgs('PT-1', 'closed'), clock, remote.gh), 'merge_binding_invalid')
      assert.deepEqual(stateOf(path), legacy)
      const read = openReadOnlyStore(path)
      try {
        assert.equal(read.pragma('user_version', { simple: true }), version)
        assert.equal(read.pragma('table_info(merge_intents)').length, 9)
      } finally { read.close() }
    })
  }
})

test('missing, null, and malformed initial SHAs recover only from a matching REST response', async () => {
  for (const value of [undefined, null, { oid: 'invalid' }]) {
    await withTempDir(async directory => {
      const clock = fixedClock(T0)
      await prepareMergeReady(directory, clock)
      const remote = makeGh(prView({ state: 'MERGED', mergedAt: clock.now(), mergeCommit: value }))
      remote.state.restSha = MERGE_COMMIT
      const args = mergeArgs('PT-1', 12)
      const done = jsonOf(assertStatus(await cli(directory, args, clock, remote.gh), 0))
      assert.deepEqual([done.mergeCommit, remote.state.mergeCalls], [MERGE_COMMIT, 0])
    })
  }
})

test('a failed remote merge with missing SHA preserves the error and the original key', async () => {
  await withTempDir(async directory => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    const remote = makeGh(prView(), { status: 1, stdout: '', stderr: 'failed' })
    const gh = args => {
      const result = remote.gh(args)
      if (args[1] === 'merge') Object.assign(remote.state.pr, { state: 'MERGED', mergedAt: clock.now() })
      return result
    }
    const args = mergeArgs('PT-1', 12, ['--key', 'K'])
    const failed = jsonOf(assertStatus(await cli(directory, args, clock, gh), 2))
    assert.deepEqual([failed.code, failed.details.checkCode], ['gh_failed', 'merge_commit_missing'])
    const before = stateOf(runtimeDb(directory))
    clock.advance(4)
    assertRejected(await cli(directory, abandonArgs('PT-1', 'uncertain'), clock, gh), 'merge_commit_missing')
    remote.state.pr = prView()
    assertRejected(await cli(directory, args, clock, gh), 'pr_not_merged')
    assert.deepEqual([stateOf(runtimeDb(directory)), remote.state.mergeCalls], [before, 1])
  })
})

test('a v6 migration and registration roll back together when the merge insert fails', async () => {
  const { legacyStore } = await import('./plan-merge-fixture.mjs')
  await withTempDir(async directory => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    const path = runtimeDb(directory)
    const db = new Database(path)
    try {
      legacyStore(db, 5)
      db.exec("CREATE TRIGGER fail_register BEFORE INSERT ON merges BEGIN SELECT RAISE(ABORT,'interrupted'); END")
    } finally { db.close() }
    const before = stateOf(path)
    const remote = makeGh(prView({ state: 'MERGED', mergedAt: clock.now(), mergeCommit: { oid: MERGE_COMMIT } }))
    const args = ['merge', 'register', ...mergeArgs('PT-1', 12).slice(1)]
    assert.match(assertStatus(await cli(directory, args, clock, remote.gh), 2).stderr, /interrupted/u)
    assert.deepEqual(stateOf(path), before)
    const read = openReadOnlyStore(path)
    try {
      assert.equal(read.pragma('user_version', { simple: true }), 5)
      assert.equal(read.pragma('table_info(merges)').length, 7)
    } finally { read.close() }
    tamper(path, 'DROP TRIGGER fail_register')
    assertStatus(await cli(directory, args, clock, remote.gh), 0)
    assert.equal(remote.state.mergeCalls, 0)
  })
})

test('a bound key cannot be transferred to a new generation or used for abandon', async () => {
  await withTempDir(async directory => {
    const clock = fixedClock(T0)
    await leaveIntent(directory, clock, ['--key', 'K'])
    clock.advance(61)
    const path = runtimeDb(directory)
    const before = stateOf(path)
    const acquire = ['lease', 'acquire', 'PT', '--scope', 'plan', '--session', 'S2', '--json']
    assertRejected(await cli(directory, acquire, clock), 'merge_in_progress')
    assert.deepEqual(stateOf(path), before)
    // Simulate a lease already advanced by an external coordinator, without
    // invoking any real takeover or operating on a live database.
    tamper(path, "UPDATE leases SET holder_session='S2',generation=2,expires_at='2026-12-26T09:00:00Z' WHERE lease_key='plan'")
    const after = stateOf(path)
    const remote = makeGh(prView({ state: 'MERGED', mergedAt: clock.now(), mergeCommit: { oid: MERGE_COMMIT } }))
    const next = args => args.map(item => item === 'S1' ? 'S2' : item === '1' ? '2' : item)
    for (const extra of [[], ['--key', 'K'], ['--key', 'other']]) {
      const result = await cli(directory, next(mergeArgs('PT-1', 12, extra)), clock, remote.gh)
      assert.equal(result.status, 1)
      assert.deepEqual(stateOf(path), after)
    }
    assertRejected(await cli(directory, next(abandonArgs('PT-1', 'stuck')), clock, remote.gh), 'merge_generation_mismatch')
    assert.equal(remote.state.mergeCalls, 0)
    assert.deepEqual(stateOf(path), after)
  })
})

function directOptions(clock, gh, key = null) {
  return {
    planKey: 'PT', taskId: 'PT-1', pr: 12, planSession: 'S1', planGeneration: 1,
    snapshot: snapshotWith([snapshotTask('PT-1')]), clock: clock.clock, git: fakeGit,
    gh, idempotencyKey: key, reason: 'verify closed PR',
  }
}

function mergedRemote(clock) {
  return makeGh(prView({ state: 'MERGED', mergedAt: clock.now(), mergeCommit: { oid: MERGE_COMMIT } }))
}

test('direct managed calls reject before remote reads, including registration and cleanup', async () => {
  const { mergeTask, registerMerge, abandonMerge } = await import('../../tools/plan/merge.mjs')
  await withTempDir(async directory => {
    const clock = fixedClock(T0)
    const before = await leaveIntent(directory, clock, ['--key', 'K'])
    clock.advance(4)
    const db = runtimeDb(directory)
    const remote = mergedRemote(clock)
    const options = { ...directOptions(clock, remote.gh, 'K'), managed: true }
    for (const execute of [mergeTask, registerMerge, abandonMerge]) {
      const input = execute === abandonMerge ? { ...options, idempotencyKey: 'cleanup' } : options
      assert.throws(() => execute(db, input), { code: 'merge_managed_unsupported' })
      assert.deepEqual(stateOf(db), before)
    }
    assert.deepEqual([remote.state.viewCalls, remote.state.mergeCalls], [0, 0])
  })
})

test('expired intents and completed registrations reject old holders and new generations with or without K', async () => {
  const { mergeTask, registerMerge, abandonMerge } = await import('../../tools/plan/merge.mjs')
  for (const key of [null, 'K']) {
    for (const registered of [false, true]) {
      await withTempDir(async directory => {
        const clock = fixedClock(T0)
        const db = runtimeDb(directory)
        const before = await leaveIntent(directory, clock, key ? ['--key', key] : [])
        clock.advance(4)
        const remote = mergedRemote(clock)
        const options = directOptions(clock, remote.gh, key)
        if (registered) registerMerge(db, options)
        clock.advance(61)
        if (!registered) {
          for (const session of ['S1', 'S2']) {
            const acquire = ['lease', 'acquire', 'PT', '--scope', 'plan', '--session', session, '--json']
            assertRejected(await cli(directory, acquire, clock), 'merge_in_progress')
            assert.deepEqual(stateOf(db), before)
          }
        }
        // An externally advanced lease is a fixture, not authorization to consume the intent.
        tamper(db, "UPDATE leases SET holder_session='S2',generation=2,expires_at='2026-12-26T09:00:00Z' WHERE lease_key='plan'")
        const current = stateOf(db)
        const views = remote.state.viewCalls
        for (const execute of [mergeTask, registerMerge]) {
          assert.throws(() => execute(db, options), { code: 'plan_lease_not_held' })
          for (const supplied of [key, null, 'other']) {
            const next = { ...options, planSession: 'S2', planGeneration: 2, idempotencyKey: supplied }
            const code = supplied === key ? 'merge_generation_mismatch' : 'idempotency_conflict'
            assert.throws(() => execute(db, next), { code })
            assert.deepEqual(stateOf(db), current)
          }
        }
        if (!registered) {
          const next = { ...options, planSession: 'S2', planGeneration: 2, idempotencyKey: 'cleanup' }
          assert.throws(() => abandonMerge(db, next), { code: 'merge_generation_mismatch' })
          const gate = planGateArgs().map(value => value === 'S1' ? 'S2' : value === '1' ? '2' : value)
          assertRejected(await cli(directory, gate, clock), 'merge_in_progress')
        }
        assert.deepEqual(stateOf(db), current)
        assert.deepEqual([remote.state.viewCalls, remote.state.mergeCalls], [views, 0])
      })
    }
  }
})

test('same-generation registration preserves original evidence and unlocks Plan gates only after success', async () => {
  for (const key of [null, 'K']) {
    await withTempDir(async directory => {
      const clock = fixedClock(T0)
      const db = runtimeDb(directory)
      const before = await leaveIntent(directory, clock, key ? ['--key', key] : [])
      const args = ['merge', 'register', ...mergeArgs('PT-1', 12, key ? ['--key', key] : []).slice(1)]
      const remote = mergedRemote(clock)
      clock.advance(3)
      assertRejected(await cli(directory, args, clock, remote.gh), 'merge_in_progress')
      clock.advance(1)
      remote.state.pr.mergeCommit = null
      assertRejected(await cli(directory, args, clock, remote.gh), 'merge_commit_missing')
      assertRejected(await cli(directory, planGateArgs(), clock), 'merge_in_progress')
      assert.deepEqual(stateOf(db), before)
      remote.state.restSha = MERGE_COMMIT
      const result = jsonOf(assertStatus(await cli(directory, args, clock, remote.gh), 0))
      const after = stateOf(db)
      const original = JSON.parse(before.merge_intents[0].binding)
      const recorded = JSON.parse(after.merges[0].binding)
      for (const field of ['intentId', 'key', 'request', 'requestHash', 'review', 'target', 'seq']) {
        assert.deepEqual(recorded[field], original[field])
      }
      assert.equal(result.mergeCommit, MERGE_COMMIT)
      assert.deepEqual([after.merge_intents.length, after.merges.length, after.command_log.length], [0, 1, key ? 1 : 0])
      const events = after.events.slice(before.events.length)
      assert.equal(events.filter(event => event.type === 'assignment.released').length, 1)
      assert.equal(events.filter(event => event.type === 'task.status_changed' && JSON.parse(event.payload).to === 'done').length, 1)
      assert.deepEqual(jsonOf(assertStatus(await cli(directory, args, clock, remote.gh), 0)), result)
      assert.deepEqual(stateOf(db), after)
      assert.equal(remote.state.mergeCalls, 0)
      assertStatus(await cli(directory, planGateArgs(), clock), 0)
      await indexNoErrors(directory, clock)
    })
  }
})

test('first OPEN merge requires a successful pr-gate for the submitted head', async () => {
  await withTempDir(async directory => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    const db = runtimeDb(directory)
    const before = stateOf(db)
    const remote = makeGh(prView())
    const gate = { name: 'pr-gate', head_sha: T1, status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } }
    for (const runs of [[], [{ ...gate, conclusion: 'failure' }], [{ ...gate, head_sha: T2 }]]) {
      const gh = args => args.at(-1).includes('/check-runs')
        ? { status: 0, stdout: JSON.stringify({ total_count: runs.length, check_runs: runs }) }
        : remote.gh(args)
      assertRejected(await cli(directory, mergeArgs('PT-1', 12, ['--key', 'K']), clock, gh), 'pr_gate_failed')
      assert.deepEqual(stateOf(db), before)
    }
    assert.equal(remote.state.mergeCalls, 0)
  })
})
