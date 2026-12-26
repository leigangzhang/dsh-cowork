import '../support/ts-hook.mjs'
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
  const status = await runPlanCli(args, { cwd: directory, stdout: { write: (text) => { stdout += text } }, stderr: { write: (text) => { stderr += text } }, resolveCheckoutRoot: (root) => root, clock: clock.clock, gh })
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
  state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', baseRefName: 'plan/PT-tooling', headRefOid: T1, mergedAt: '', mergeCommit: null,
  reviews: [{ state: 'COMMENTED', commit: { oid: T1 }, body: `<!-- review-verdict:v2 head=${T1} base=${BASE} diffSha=${DIFF} verdict=pass reviewer=agentteam model=gpt-test -->`, submittedAt: '2026-12-26T06:00:00.000Z' }],
  ...overrides,
})
function makeGh(initial, mergeResult = { status: 0, stdout: '', stderr: '' }) {
  const state = { pr: JSON.parse(JSON.stringify(initial)), mergeCalls: 0, viewCalls: 0 }
  const gh = (args) => {
    if (args[0] === 'pr' && args[1] === 'view') { state.viewCalls += 1; return { status: 0, stdout: JSON.stringify(state.pr), stderr: '' } }
    if (args[0] === 'pr' && args[1] === 'merge') { state.mergeCalls += 1; if (mergeResult.status === 0) state.pr = { ...state.pr, state: 'MERGED', mergedAt: '2026-12-26T06:00:00.000Z', mergeCommit: { oid: MERGE_COMMIT } }; return mergeResult }
    throw new Error(`unexpected gh call: ${args.join(' ')}`)
  }
  return { gh, state }
}
const unreadableGh = () => ({ status: null, stdout: '', stderr: '', error: { code: 'ETIMEDOUT' } })
async function prepareMergeReady(directory, clock) {
  writeSnapshot(directory, [snapshotTask('T1')]); assertStatus(await cli(directory, ['lease', 'acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--json'], clock), 0)
  assertStatus(await cli(directory, dispatchArgs('T1', 'W1'), clock), 0); assertStatus(await cli(directory, doneArgs('T1', 'W1', 1, T1), clock), 0); assertStatus(await cli(directory, reviewArgs('T1', T1), clock), 0)
}
async function leaveIntent(directory, clock, extra = []) {
  await prepareMergeReady(directory, clock); const base = makeGh(prView(), { status: 1, stdout: '', stderr: 'network failed' }); let views = 0
  const gh = (args) => (args[1] === 'view' && (views += 1) === 2 ? unreadableGh() : base.gh(args))
  assert.equal(jsonOf(assertStatus(await cli(directory, mergeArgs('T1', 12, extra), clock, gh), 2)).code, 'gh_failed')
  return stateOf(runtimeDb(directory))
}
test('intent write is compare-and-write and only one caller takes over a stale intent', async () => {
  const { mergeTask } = await import('../../tools/plan/merge.mjs')
  const snapshot = snapshotWith([snapshotTask('T1')])
  const baseOptions = { planKey: 'PT', taskId: 'T1', pr: 12, planSession: 'S1', planGeneration: 1, snapshot, snapshotFailure: null, idempotencyKey: null }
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
    assertRejected(await cli(directory, mergeArgs('T1', 12), clock, ghB), 'merge_in_progress')
    assertRejected(await cli(directory, planGateArgs(), clock), 'merge_in_progress')
    assert.deepEqual([aError.code, injected, bMergeCalls, baseB.state.mergeCalls, stateOf(dbPath), aState.merge_intents.length], ['gh_failed', true, 0, 0, aState, 1])
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const before = await leaveIntent(directory, clock)
    clock.advance(4)
    const dbPath = runtimeDb(directory), callOptions = { ...baseOptions, clock: clock.clock }
    let secondError = null, firstError = null, firstMergeCalls = 0, ranSecond = false, views = 0
    const ghSecond = (args) => (args[1] === 'view' ? ((views += 1) === 2 ? unreadableGh() : { status: 0, stdout: JSON.stringify(prView()), stderr: '' }) : { status: 1, stdout: '', stderr: 'second failed' })
    const ghFirst = (args) => {
      if (args[1] === 'view') {
        if (!ranSecond) {
          ranSecond = true
          try { mergeTask(dbPath, { ...callOptions, gh: ghSecond }) } catch (error) { secondError = error }
        }
        return { status: 0, stdout: JSON.stringify(prView()), stderr: '' }
      }
      firstMergeCalls += 1
      return { status: 0, stdout: '', stderr: '' }
    }
    try { mergeTask(dbPath, { ...callOptions, gh: ghFirst }) } catch (error) { firstError = error }
    const after = stateOf(dbPath)
    assert.deepEqual([secondError.code, firstError.code, firstMergeCalls, after.merge_intents.length, after.merge_intents[0].started_at], ['gh_failed', 'merge_in_progress', 0, 1, clock.now()])
    assert.notEqual(after.merge_intents[0].intent_id, before.merge_intents[0].intent_id)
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
const marker = '<!-- review-verdict:v2 head=' + head + ' base=' + base + ' diffSha=' + 'd'.repeat(64) + ' verdict=pass reviewer=agentteam model=gpt-test -->'
let pr = { state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', baseRefName: 'plan/PT-tooling', headRefOid: head, mergedAt: '', mergeCommit: null, reviews: [{ state: 'COMMENTED', commit: { oid: head }, body: marker, submittedAt: clockIso }] }
let views = 0, mergeCalls = 0
const gh = (args) => {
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
const status = await runCli(['merge', 'PT', '--task', 'T1', '--pr', '12', '--plan-session', 'S1', '--plan-generation', '1', '--json'], {
  cwd: directory, stdout: { write: (t) => { stdout += t } }, stderr: { write: (t) => { stderr += t } },
  resolveCheckoutRoot: (root) => root, clock: () => new Date(clockIso), gh,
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
test('a differing remote outcome reports merge_outcome_mismatch after the takeover window and allows reopen and Plan gate open', async () => {
  const cases = [
    [prView({ state: 'MERGED', mergedAt: '2026-12-26T06:00:00.000Z', mergeCommit: { oid: MERGE_COMMIT }, headRefOid: T2 }), 'MERGED', T2, 'plan/PT-tooling', MERGE_COMMIT],
    [prView({ state: 'MERGED', mergedAt: '2026-12-26T06:00:00.000Z', mergeCommit: { oid: MERGE_COMMIT }, baseRefName: 'main' }), 'MERGED', T1, 'main', MERGE_COMMIT],
    [prView({ state: 'CLOSED' }), 'CLOSED', T1, 'plan/PT-tooling', null],
  ]
  for (const [view, state, actualHead, base, mergeCommit] of cases) {
    await withTempDir(async (directory) => {
      const clock = fixedClock(T0), before = await leaveIntent(directory, clock)
      clock.advance(1)
      const within = makeGh(view)
      assertRejected(await cli(directory, mergeArgs('T1', 12), clock, within.gh), 'merge_in_progress')
      assert.deepEqual([within.state.mergeCalls, stateOf(runtimeDb(directory))], [0, before])
      clock.advance(3)
      const gh = makeGh(view), failed = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh.gh), 2), payload = jsonOf(failed)
      assert.deepEqual([payload.code, payload.details.state, payload.details.intentHead, payload.details.actualHead, payload.details.base, payload.details.mergeCommit], ['merge_outcome_mismatch', state, T1, actualHead, base, mergeCommit])
      const after = stateOf(runtimeDb(directory))
      assert.deepEqual([gh.state.mergeCalls, after.merge_intents, after.task_state.map((row) => row.status), after.merges.length], [0, [], ['merge_ready'], 0])
      assert.equal(jsonOf(assertStatus(await cli(directory, reopenArgs('T1', 'mismatch'), clock), 0)).status, 'running')
      assert.equal(jsonOf(assertStatus(await cli(directory, planGateArgs(), clock), 0)).gateId, 'G1')
    })
  }
})
test('merge abandon clears an expired intent with reason and intent details, allows unreadable PR, and replays idempotently', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0), before = await leaveIntent(directory, clock)
    clock.advance(4)
    const gh = makeGh(prView()), result = assertStatus(await cli(directory, abandonArgs('T1', 'stuck'), clock, gh.gh), 0), payload = jsonOf(result)
    assert.deepEqual([payload.ok, payload.reason, payload.prState, payload.intent.taskId, payload.intent.pr, payload.intent.intentId], [true, 'stuck', 'OPEN', 'T1', 12, before.merge_intents[0].intent_id])
    const after = stateOf(runtimeDb(directory))
    assert.deepEqual([gh.state.mergeCalls, after.merge_intents, after.task_state.map((row) => row.status)], [0, [], ['merge_ready']])
    await indexNoErrors(directory, clock)
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await leaveIntent(directory, clock); clock.advance(4)
    const result = assertStatus(await cli(directory, abandonArgs('T1', 'pr gone'), clock, unreadableGh), 0), after = stateOf(runtimeDb(directory))
    assert.deepEqual([jsonOf(result).prState, after.merge_intents.length, after.task_state[0].status], ['unknown', 0, 'merge_ready'])
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await leaveIntent(directory, clock); clock.advance(4)
    let views = 0
    const gh = () => { views += 1; return { status: 0, stdout: JSON.stringify(prView()), stderr: '' } }
    const first = assertStatus(await cli(directory, abandonArgs('T1', 'stuck', ['--key', 'ab1']), clock, gh), 0), afterFirst = stateOf(runtimeDb(directory))
    const replay = assertStatus(await cli(directory, abandonArgs('T1', 'stuck', ['--key', 'ab1']), clock, gh), 0)
    assert.deepEqual([jsonOf(replay), stateOf(runtimeDb(directory)), views], [jsonOf(first), afterFirst, 1])
  })
})
test('merge abandon rejects no Plan lease, an active intent, a missing intent, and an expected merged PR', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await leaveIntent(directory, clock); clock.advance(4)
    assertStatus(await cli(directory, ['lease', 'release', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock), 0)
    const before = stateOf(runtimeDb(directory)), gh = makeGh(prView())
    assertRejected(await cli(directory, abandonArgs('T1', 'stuck'), clock, gh.gh), 'plan_lease_not_held')
    assert.deepEqual([stateOf(runtimeDb(directory)), gh.state.mergeCalls, gh.state.viewCalls], [before, 0, 0])
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await leaveIntent(directory, clock); clock.advance(1)
    const before = stateOf(runtimeDb(directory)), gh = makeGh(prView())
    assertRejected(await cli(directory, abandonArgs('T1', 'too soon'), clock, gh.gh), 'merge_in_progress')
    assert.deepEqual([stateOf(runtimeDb(directory)), gh.state.mergeCalls, gh.state.viewCalls], [before, 0, 0])
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    const before = stateOf(runtimeDb(directory)), gh = makeGh(prView())
    assertRejected(await cli(directory, abandonArgs('T1', 'none'), clock, gh.gh), 'merge_intent_not_found')
    assert.deepEqual([stateOf(runtimeDb(directory)), gh.state.mergeCalls, gh.state.viewCalls], [before, 0, 0])
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await leaveIntent(directory, clock); clock.advance(4)
    const before = stateOf(runtimeDb(directory)), gh = makeGh(prView({ state: 'MERGED', mergedAt: '2026-12-26T06:00:00.000Z', mergeCommit: { oid: MERGE_COMMIT } }))
    const rejected = assertRejected(await cli(directory, abandonArgs('T1', 'already'), clock, gh.gh), 'merge_already_merged')
    assert.match(rejected.stdout, /重跑 merge/u)
    assert.deepEqual([stateOf(runtimeDb(directory)), gh.state.mergeCalls, gh.state.viewCalls], [before, 0, 1])
  })
})
test('a merge idempotency key is reserved before gh merge and conflicts with other commands while the intent exists', async () => {
  const { openGate } = await import('../../tools/plan/gate.mjs')
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    const dbPath = runtimeDb(directory), base = makeGh(prView()), snapshot = snapshotWith([snapshotTask('T1')])
    let used = false
    const gh = (args) => {
      if (args[1] === 'view' && !used) {
        used = true
        openGate(dbPath, { planKey: 'PT', question: 'Q', options: ['a', 'b'], planSession: 'S1', planGeneration: 1, idempotencyKey: 'K', clock: clock.clock, snapshot, snapshotFailure: null })
      }
      return base.gh(args)
    }
    assertRejected(await cli(directory, mergeArgs('T1', 12, ['--key', 'K']), clock, gh), 'idempotency_conflict')
    const after = stateOf(dbPath)
    assert.deepEqual([base.state.mergeCalls, after.merge_intents.length, after.gates.length, after.command_log.map((row) => row.idempotency_key)], [0, 0, 1, ['K']])
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0), before = await leaveIntent(directory, clock, ['--key', 'K']), dbPath = runtimeDb(directory)
    assert.equal(before.merge_intents[0].idempotency_key, 'K')
    assertRejected(await cli(directory, planGateArgs(['--key', 'K']), clock), 'idempotency_conflict')
    assertRejected(await cli(directory, reopenArgs('T1', 'x', ['--key', 'K']), clock), 'idempotency_conflict')
    assert.deepEqual(stateOf(dbPath), before)
    clock.advance(4)
    const gh = makeGh(prView()), merged = assertStatus(await cli(directory, mergeArgs('T1', 12, ['--key', 'K']), clock, gh.gh), 0), after = stateOf(dbPath)
    assert.deepEqual([jsonOf(merged).status, gh.state.mergeCalls, after.merge_intents.length, after.command_log.at(-1).idempotency_key], ['done', 1, 0, 'K'])
  })
})
const ghFor = (view) => (view === null ? unreadableGh : makeGh(view).gh)
async function setupCombo(directory, clock, dbPath, intentState) {
  if (intentState === 'none') return await prepareMergeReady(directory, clock)
  await leaveIntent(directory, clock)
  if (intentState === 'otherNew') tamper(dbPath, "UPDATE merge_intents SET intent_id = 'other-caller', plan_session = 'S2' WHERE task_id = 'T1'")
  if (intentState === 'expired') tamper(dbPath, "UPDATE merge_intents SET started_at = '2026-12-26T05:56:00.000Z' WHERE task_id = 'T1'")
}
async function recoverCombo(directory, clock, dbPath, view) {
  if (stateOf(dbPath).merge_intents.length === 0) return
  clock.advance(4)
  await cli(directory, mergeArgs('T1', 12), clock, ghFor(view))
  if (stateOf(dbPath).merge_intents.length === 0) return
  await cli(directory, reopenArgs('T1', 'recover'), clock)
  if (stateOf(dbPath).merge_intents.length > 0) assertStatus(await cli(directory, abandonArgs('T1', 'recover'), clock, ghFor(view)), 0)
}
test('intent state, PR state, and takeover-window combinations all reach a clean state', async () => {
  const prStates = {
    open: prView(), merged: prView({ state: 'MERGED', mergedAt: '2026-12-26T06:00:00.000Z', mergeCommit: { oid: MERGE_COMMIT } }),
    headDiff: prView({ state: 'MERGED', mergedAt: '2026-12-26T06:00:00.000Z', mergeCommit: { oid: MERGE_COMMIT }, headRefOid: T2 }),
    closed: prView({ state: 'CLOSED' }), unreadable: null,
  }
  const outcomes = {
    none: { open: 'done', merged: 'done', headDiff: 'pr_head_mismatch', closed: 'pr_not_open', unreadable: 'gh_timeout' },
    active: { open: 'merge_in_progress', merged: 'done', headDiff: 'merge_in_progress', closed: 'merge_in_progress', unreadable: 'gh_timeout' },
    expired: { open: 'done', merged: 'done', headDiff: 'merge_outcome_mismatch', closed: 'merge_outcome_mismatch', unreadable: 'gh_timeout' },
  }
  // Table: intent state {none, own fresh, other-new fresh, expired} x PR state {open, merged, headDiff, closed, unreadable} x overWindow {false, true}.
  const table = []
  for (const intentState of ['none', 'own', 'otherNew', 'expired']) for (const [prState, view] of Object.entries(prStates)) for (const over of [false, true]) table.push([intentState, prState, view, over])
  for (const [intentState, prState, view, over] of table) {
    await withTempDir(async (directory) => {
      const clock = fixedClock(T0), dbPath = runtimeDb(directory), label = `${intentState}/${prState}/${String(over)}`
      const kind = intentState === 'none' ? 'none' : (intentState === 'expired' || over) ? 'expired' : 'active'
      await setupCombo(directory, clock, dbPath, intentState)
      if (over) clock.advance(4)
      const first = await cli(directory, mergeArgs('T1', 12), clock, ghFor(view))
      assert.equal(first.status === 0 ? 'done' : jsonOf(first).code, outcomes[kind][prState], label)
      await recoverCombo(directory, clock, dbPath, view)
      const after = stateOf(dbPath)
      assert.deepEqual(after.merge_intents, [], label)
      assert.ok(['done', 'merge_ready', 'running'].includes(after.task_state.find((row) => row.task_id === 'T1').status), label)
    })
  }
})
test('index rejects malformed intent_id and idempotency_key rows and duplicates', async () => {
  const cases = [
    ['merge_intent_id_invalid', "UPDATE merge_intents SET intent_id = '' WHERE task_id = 'T1';"],
    ['merge_intent_idempotency_key_invalid', "UPDATE merge_intents SET idempotency_key = '' WHERE task_id = 'T1';"],
    ['merge_intent_id_duplicate', "INSERT INTO merge_intents SELECT 'T2', intent_id, pr, head, review_marker, review_submitted_at, plan_session, started_at, idempotency_key FROM merge_intents WHERE task_id = 'T1';"],
    ['merge_intent_idempotency_key_duplicate', "INSERT INTO merge_intents SELECT 'T2', 'copy-intent', pr, head, review_marker, review_submitted_at, plan_session, started_at, idempotency_key FROM merge_intents WHERE task_id = 'T1';"],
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
