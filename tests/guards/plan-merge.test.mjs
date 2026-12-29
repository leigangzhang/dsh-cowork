import '../support/ts-hook.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { canonicalJson, finishChecksum, snapshotChecksum } from '../../tools/plan/snapshot.mjs'
import { runCli as runPlanCli } from '../../tools/plan/cli.mjs'
import { openReadOnlyStore, openStore } from '../../tools/plan/store.mjs'
import {
  indexCases, fakeGit, T0, T1, BASE, fixedClock, snapshotTask, snapshotWith, writeSnapshot, finishTask, runtimeDb, withTempDir, runCli, cli, jsonOf, assertStatus, assertRejected, readOnlyState, stateOf, withoutIntents, tamper, indexOk, indexWarning, acquirePlan, refreshSnapshot, dispatchArgs, doneArgs, reviewArgs, mergeArgs, reopenArgs, gateOpenArgs, gateAnswerArgs, markerBody, prView, makeGh, prepareMergeReady, assertMergeRejected, withMergeReady, leaveIntent, T2, T3, MERGE_COMMIT, DIFF
} from './plan-merge-fixture.mjs'
test('lease, dispatch, done, pass, merge, downstream ready, and downstream dispatch keep index clean', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const tasks = [snapshotTask('PT-1'), snapshotTask('PT-2', { dependsOn: ['PT-1'] })]
    writeSnapshot(directory, snapshotWith(tasks))
    await acquirePlan(directory, clock)
    const initial = stateOf(runtimeDb(directory))
    assert.equal(initial.tasks.find((row) => row.task_id === 'PT-1').status, 'ready')
    assert.equal(initial.tasks.find((row) => row.task_id === 'PT-2').status, 'pending')
    assertStatus(await cli(directory, dispatchArgs('PT-1', 'W1'), clock), 0)
    assertStatus(await cli(directory, doneArgs('PT-1', 'W1', 1, T1, BASE), clock), 0)
    assertStatus(await cli(directory, reviewArgs('PT-1', T1, BASE, 'pass', 'R1'), clock), 0)
    await indexOk(directory, clock)
    const { gh, calls } = makeGh(prView())
    const merged = assertStatus(await cli(directory, mergeArgs('PT-1', 12), clock, gh), 0)
    const mergedJson = jsonOf(merged)
    assert.deepEqual(calls.filter((args) => args[1] === 'merge'), [['pr', 'merge', '12', '--repo', 'github.com/test/project', '--merge', '--match-head-commit', T1]])
    assert.deepEqual(calls.filter((args) => args[1] === 'merge')[0].slice(5), ['--merge', '--match-head-commit', T1])
    assert.equal(mergedJson.status, 'done')
    assert.equal(mergedJson.mergeCommit, MERGE_COMMIT)
    const state = stateOf(runtimeDb(directory))
    assert.equal(state.tasks.find((row) => row.task_id === 'PT-1').status, 'done')
    assert.equal(state.tasks.find((row) => row.task_id === 'PT-2').status, 'ready')
    assert.equal(state.assignments.find((row) => row.assignment_id === 'PT-1#1').state, 'released')
    assert.notEqual(state.leases.find((row) => row.lease_key === 'task:PT-1').released_at, null)
    assert.equal(state.merges.length, 1)
    assert.equal(state.merges[0].head, T1)
    assert.equal(state.merges[0].merge_commit, MERGE_COMMIT)
    const doneEvent = state.events.find((row) => row.type === 'task.status_changed'
      && JSON.parse(row.payload).to === 'done')
    assert.equal(JSON.parse(doneEvent.payload).cause, 'merged')
    assert.equal(JSON.parse(doneEvent.payload).note, MERGE_COMMIT)
    assert.equal(state.merges[0].merged_event_seq, doneEvent.seq)
    await indexWarning(directory, clock, undefined, 'finish_not_in_snapshot')
    finishTask(directory, tasks, 'PT-1', T1, clock.now())
    await refreshSnapshot(directory, clock)
    await indexOk(directory, clock)
    assertStatus(await cli(directory, dispatchArgs('PT-2', 'W2'), clock), 0)
    await indexOk(directory, clock)
    const shown = jsonOf(assertStatus(await cli(directory, ['show', 'PT', '--json'], clock), 0))
    assert.equal(shown.tasks.find((task) => task.key === 'PT-1').pr, 12)
    assert.equal(shown.tasks.find((task) => task.key === 'PT-1').mergeCommit, MERGE_COMMIT)
    const shownText = assertStatus(await cli(directory, ['show', 'PT'], clock), 0)
    assert.match(shownText.stdout, /^  PR: #12$/mu)
    assert.match(shownText.stdout, /^  合并提交: f{40}$/mu)
  })
})
test('reopen returns in_review and merge_ready tasks to running and allows new heads without continuous review seqs', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const tasks = [snapshotTask('PT-1')]
    writeSnapshot(directory, snapshotWith(tasks))
    await acquirePlan(directory, clock)
    assertStatus(await cli(directory, dispatchArgs('PT-1', 'W1'), clock), 0)
    assertStatus(await cli(directory, doneArgs('PT-1', 'W1', 1, T1, BASE), clock), 0)
    const reopened = assertStatus(await cli(directory, reopenArgs('PT-1', 'merge conflict'), clock), 0)
    assert.equal(jsonOf(reopened).status, 'running')
    let state = stateOf(runtimeDb(directory))
    assert.equal(state.tasks[0].status, 'running')
    const reopenEvents = state.events.slice(-2).map((row) => JSON.parse(row.payload))
    assert.equal(reopenEvents[0].from, 'in_review')
    assert.equal(reopenEvents[0].to, 'blocked')
    assert.equal(reopenEvents[0].cause, 'blocker')
    assert.equal(reopenEvents[0].note, 'merge conflict')
    assert.equal(reopenEvents[1].to, 'running')
    assert.equal(reopenEvents[1].cause, 'answered')
    assert.equal(reopenEvents[1].note, 'merge conflict')
    await indexOk(directory, clock)
    assertStatus(await cli(directory, doneArgs('PT-1', 'W1', 1, T2, BASE), clock), 0)
    assertStatus(await cli(directory, reviewArgs('PT-1', T2, BASE, 'pass', 'R1'), clock), 0)
    state = stateOf(runtimeDb(directory))
    assert.deepEqual(state.reviews.map((row) => row.seq), [2])
    await indexOk(directory, clock)
    assertStatus(await cli(directory, reopenArgs('PT-1', 'follow-up'), clock), 0)
    assertStatus(await cli(directory, doneArgs('PT-1', 'W1', 1, T3, BASE), clock), 0)
    assertStatus(await cli(directory, reviewArgs('PT-1', T3, BASE, 'pass', 'R1'), clock), 0)
    await indexOk(directory, clock)
    const { gh } = makeGh(prView({
      headRefOid: T3,
      reviews: [{ state: 'COMMENTED', commit: { oid: T3 }, body: markerBody('pass', T3), submittedAt: '2026-12-26T06:00:00.000Z' }],
    }))
    assertStatus(await cli(directory, mergeArgs('PT-1', 12), clock, gh), 0)
    finishTask(directory, tasks, 'PT-1', T3, clock.now())
    await refreshSnapshot(directory, clock)
    await indexOk(directory, clock)
    const afterDone = stateOf(runtimeDb(directory))
    assertRejected(await cli(directory, reopenArgs('PT-1', 'too late'), clock), 'invalid_transition')
    assert.deepEqual(stateOf(runtimeDb(directory)), afterDone)
  })
})
test('gates block dispatch and merge, answer once, list read-only, and show open gates', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('PT-1'), snapshotTask('PT-2')]))
    await acquirePlan(directory, clock)
    const beforeGate = stateOf(runtimeDb(directory))
    const opened = assertStatus(await cli(directory, gateOpenArgs({ taskId: 'PT-1', plan: { session: 'S1', generation: 1 } }), clock, undefined), 0)
    assert.equal(jsonOf(opened).gateId, 'G1')
    const state = stateOf(runtimeDb(directory))
    assert.equal(state.tasks.find((row) => row.task_id === 'PT-1').status, 'ready')
    assert.deepEqual(state.tasks, beforeGate.tasks)
    assert.deepEqual(state.events, beforeGate.events)
    const blocked = assertRejected(await cli(directory, dispatchArgs('PT-1', 'W1'), clock), 'gate_open')
    assert.deepEqual(jsonOf(blocked).details.gateIds, ['G1'])
    assertStatus(await cli(directory, dispatchArgs('PT-2', 'W2'), clock), 0)
    const taskGate = assertStatus(await cli(directory, gateOpenArgs({
      taskId: 'PT-2', task: { session: 'W2', generation: 1 }, question: 'Continue?', options: ['go', 'stop'],
    }), clock), 0)
    assert.equal(jsonOf(taskGate).gateId, 'G2')
    const planGate = assertStatus(await cli(directory, gateOpenArgs({ plan: { session: 'S1', generation: 1 }, question: 'Plan?' }), clock), 0)
    assert.equal(jsonOf(planGate).gateId, 'G3')
    const blockedAgain = assertRejected(await cli(directory, dispatchArgs('PT-1', 'W1'), clock), 'gate_open')
    assert.deepEqual(jsonOf(blockedAgain).details.gateIds, ['G1', 'G3'])
    const listed = assertStatus(await cli(directory, ['gate', 'list', 'PT', '--json'], clock), 0)
    assert.deepEqual(JSON.parse(listed.stdout).gates.map((gate) => gate.gateId), ['G1', 'G2', 'G3'])
    const shown = jsonOf(assertStatus(await cli(directory, ['show', 'PT', '--json'], clock), 0))
    assert.deepEqual(shown.openGates.map((gate) => gate.gateId), ['G1', 'G2', 'G3'])
    const shownText = assertStatus(await cli(directory, ['show', 'PT'], clock), 0)
    assert.match(shownText.stdout, /^未回答 gate G1 \(PT-1\): Ship\? \[yes \/ no\]$/mu)
    assertStatus(await cli(directory, ['lease', 'renew', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock), 0)
    assertStatus(await cli(directory, doneArgs('PT-2', 'W2', 1, T1, BASE), clock), 0)
    assertStatus(await cli(directory, reopenArgs('PT-2', 'still blocked'), clock), 0)
    assertStatus(await cli(directory, doneArgs('PT-2', 'W2', 1, T2, BASE), clock), 0)
    assertStatus(await cli(directory, reviewArgs('PT-2', T2, BASE, 'needs_revision', 'R1'), clock), 0)
    const beforeBadAnswer = stateOf(runtimeDb(directory))
    assertRejected(await cli(directory, gateAnswerArgs('G1', 'maybe'), clock), 'invalid_gate_answer')
    assert.deepEqual(stateOf(runtimeDb(directory)), beforeBadAnswer)
    assertStatus(await cli(directory, gateAnswerArgs('G1', 'yes'), clock), 0)
    const afterAnswer = stateOf(runtimeDb(directory))
    assert.equal(afterAnswer.gates.find((row) => row.gate_id === 'G1').answer, 'yes')
    assert.equal(afterAnswer.gates.find((row) => row.gate_id === 'G1').answered_by, 'user')
    assertRejected(await cli(directory, gateAnswerArgs('G1', 'yes'), clock), 'gate_already_answered')
    assert.deepEqual(stateOf(runtimeDb(directory)), afterAnswer)
    assertRejected(await cli(directory, dispatchArgs('PT-1', 'W1'), clock), 'gate_open')
    assertStatus(await cli(directory, gateAnswerArgs('G3', 'yes'), clock), 0)
    assertStatus(await cli(directory, dispatchArgs('PT-1', 'W1'), clock), 0)
    await indexOk(directory, clock)
  })
  await withTempDir(async (directory) => {
    const missingJson = assertStatus(await cli(directory, ['gate', 'list', 'PT', '--json'], fixedClock(T0)), 0)
    assert.equal(jsonOf(missingJson).database, 'missing')
    const missing = assertStatus(await cli(directory, ['gate', 'list', 'PT'], fixedClock(T0)), 0)
    assert.match(missing.stdout, /没有运行数据库/u)
  })
})
test('Plan-scope gate, merge, and reopen commands return snapshot failures before opening a v3 database', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    const dbPath = runtimeDb(directory)
    tamper(dbPath, "DROP TRIGGER gates_answer_once; DROP TRIGGER gates_no_delete; DROP TABLE gates; DROP TRIGGER merges_no_update; DROP TRIGGER merges_no_delete; DROP TABLE merges; DROP TABLE merge_intents; DROP TABLE inbox_state; DROP TABLE sync_run; DROP TABLE sync_state; DELETE FROM meta WHERE key = 'merge_rows_after_seq'; PRAGMA user_version = 3;")
    rmSync(join(directory, '.plan', 'PT.lock.json'))
    const beforeBytes = readFileSync(dbPath), gh = makeGh(prView())
    for (const args of [gateOpenArgs({ plan: { session: 'S1', generation: 1 } }), gateAnswerArgs('G1', 'yes'), mergeArgs('PT-1', 12), reopenArgs('PT-1', 'x')]) {
      const failed = assertStatus(await cli(directory, args, clock, gh.gh), 2)
      assert.equal(jsonOf(failed).code, 'snapshot_missing')
      assert.equal(readFileSync(dbPath).equals(beforeBytes), true)
      assert.equal(stateOf(dbPath).version, 3)
      assert.equal(gh.state.mergeCalls, 0)
    }
  })
})
test('gate open and answer reject invalid options, credentials, wrong task holder, and repeat answers', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('PT-1'), snapshotTask('PT-2')]))
    await acquirePlan(directory, clock)
    const plan = { session: 'S1', generation: 1 }
    for (const options of [[], ['only'], ['same', 'same'], ['ok', '']]) {
      const rejected = assertStatus(await cli(directory, gateOpenArgs({ plan, options }), clock), 1)
      assert.equal(jsonOf(rejected).code, 'invalid_request')
    }
    for (const args of [
      gateOpenArgs({ plan: null, task: null }),
      gateOpenArgs({ plan, task: { session: 'W1', generation: 1 } }),
      gateOpenArgs({ plan: null, task: { session: 'W1', generation: 1 } }),
    ]) {
      const rejected = assertStatus(await cli(directory, args, clock), 2)
      assert.equal(jsonOf(rejected).code, 'invalid_request')
    }
    assertStatus(await cli(directory, dispatchArgs('PT-1', 'W1'), clock), 0)
    assertStatus(await cli(directory, dispatchArgs('PT-2', 'W2'), clock), 0)
    const before = stateOf(runtimeDb(directory))
    assertRejected(await cli(directory, gateOpenArgs({ taskId: 'PT-2', task: { session: 'W1', generation: 1 } }), clock), 'lease_not_held')
    assertRejected(await cli(directory, gateOpenArgs({ taskId: 'PT-2', task: { session: 'W2', generation: 2 } }), clock), 'lease_not_held')
    assert.deepEqual(stateOf(runtimeDb(directory)), before)
    const opened = assertStatus(await cli(directory, gateOpenArgs({ plan }), clock), 0)
    const gateId = jsonOf(opened).gateId
    const afterOpen = stateOf(runtimeDb(directory))
    assertRejected(await cli(directory, gateAnswerArgs(gateId, 'wrong'), clock), 'invalid_gate_answer')
    assert.deepEqual(stateOf(runtimeDb(directory)), afterOpen)
    assertRejected(await cli(directory, gateAnswerArgs('G999', 'yes'), clock), 'gate_not_found')
    assert.deepEqual(stateOf(runtimeDb(directory)), afterOpen)
    assertStatus(await cli(directory, gateAnswerArgs(gateId, 'yes'), clock), 0)
    const afterAnswer = stateOf(runtimeDb(directory))
    assertRejected(await cli(directory, gateAnswerArgs(gateId, 'no'), clock), 'gate_already_answered')
    assert.deepEqual(stateOf(runtimeDb(directory)), afterAnswer)
  })
})
test('merge rejects every precondition without writing the database or calling gh merge', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('PT-1')]))
    await acquirePlan(directory, clock)
    assertStatus(await cli(directory, dispatchArgs('PT-1', 'W1'), clock), 0)
    assertStatus(await cli(directory, doneArgs('PT-1', 'W1', 1, T1, BASE), clock), 0)
    const gh = makeGh(prView())
    await assertMergeRejected(directory, clock, gh, 'task_not_merge_ready')
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    assertStatus(await cli(directory, ['lease', 'release', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock), 0)
    const gh = makeGh(prView())
    await assertMergeRejected(directory, clock, gh, 'plan_lease_not_held')
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    assertStatus(await cli(directory, gateOpenArgs({ plan: { session: 'S1', generation: 1 } }), clock), 0)
    const gh = makeGh(prView())
    const blocked = await assertMergeRejected(directory, clock, gh, 'gate_open')
    assert.deepEqual(jsonOf(blocked).details.gateIds, ['G1'])
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    assertStatus(await cli(directory, gateOpenArgs({ taskId: 'PT-1', plan: { session: 'S1', generation: 1 } }), clock), 0)
    const gh = makeGh(prView())
    const blocked = await assertMergeRejected(directory, clock, gh, 'gate_open')
    assert.deepEqual(jsonOf(blocked).details.gateIds, ['G1'])
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    tamper(runtimeDb(directory), "DROP TRIGGER reviews_no_update; UPDATE reviews SET verdict = 'needs_revision' WHERE task_id = 'PT-1' AND seq = 1;")
    const gh = makeGh(prView())
    await assertMergeRejected(directory, clock, gh, 'review_not_pass')
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    const cases = [
      ['pr_not_open', prView({ state: 'CLOSED' }), mergeArgs('PT-1', 12)],
      ['pr_draft', prView({ isDraft: true }), mergeArgs('PT-1', 12)],
      ['pr_not_clean', prView({ mergeStateStatus: 'DIRTY' }), mergeArgs('PT-1', 12)],
      ['pr_base_mismatch', prView({ baseRefName: 'main' }), mergeArgs('PT-1', 12)],
      ['pr_head_mismatch', prView({ headRefOid: T2 }), mergeArgs('PT-1', 12)],
      ['pr_review_not_pass', prView({ reviews: [{ state: 'COMMENTED', commit: { oid: T1 }, body: markerBody('needs_revision', T1), submittedAt: '2026-12-26T06:00:00.000Z' }] }), mergeArgs('PT-1', 12)],
      ['pr_review_missing', prView({ reviews: [{ state: 'COMMENTED', commit: { oid: T2 }, body: markerBody('pass', T2), submittedAt: '2026-12-26T06:00:00.000Z' }] }), mergeArgs('PT-1', 12)],
    ]
    for (const [code, view, args] of cases) {
      const gh = makeGh(view)
      await assertMergeRejected(directory, clock, gh, code, args)
      assert.deepEqual(gh.calls.filter((call) => call[1] === 'merge'), [])
    }
  })
})
test('merge recovery registers after registration failure, accepts an actually merged failed gh call, and rejects unmerged failures', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const { tasks } = await prepareMergeReady(directory, clock)
    const { gh, state } = makeGh(prView())
    tamper(runtimeDb(directory), "CREATE TRIGGER fail_merge BEFORE INSERT ON merges BEGIN SELECT RAISE(ABORT, 'injected merge failure'); END")
    const before = stateOf(runtimeDb(directory))
    const failed = assertStatus(await cli(directory, mergeArgs('PT-1', 12), clock, gh), 2)
    assert.match(failed.stderr, /injected merge failure/u)
    const failedState = stateOf(runtimeDb(directory))
    assert.deepEqual(withoutIntents(failedState), before)
    assert.equal(failedState.mergeIntents.length, 1)
    assert.equal(failedState.mergeIntents[0].task_id, 'PT-1')
    assert.equal(state.mergeCalls, 1)
    tamper(runtimeDb(directory), 'DROP TRIGGER fail_merge')
    clock.advance(4)
    const first = assertStatus(await cli(directory, mergeArgs('PT-1', 12), clock, gh), 0)
    assert.equal(state.mergeCalls, 1)
    const after = stateOf(runtimeDb(directory))
    assert.equal(after.tasks[0].status, 'done')
    assert.equal(after.mergeIntents.length, 0)
    const replay = assertStatus(await cli(directory, mergeArgs('PT-1', 12), clock, gh), 0)
    assert.deepEqual(jsonOf(replay), jsonOf(first))
    assert.deepEqual(stateOf(runtimeDb(directory)), after)
    assert.equal(state.mergeCalls, 1)
    const mismatch = assertRejected(await cli(directory, mergeArgs('PT-1', 13), clock, gh), 'merge_state_mismatch')
    assert.ok(mismatch)
    assert.deepEqual(stateOf(runtimeDb(directory)), after)
    finishTask(directory, tasks, 'PT-1', T1, clock.now())
    await refreshSnapshot(directory, clock)
    await indexOk(directory, clock)
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const { tasks } = await prepareMergeReady(directory, clock)
    const gh = makeGh(prView(), {
      mergeResult: { status: 1, stdout: '', stderr: 'network failed' },
      onMerge: (state) => { state.pr = { ...state.pr, state: 'MERGED', mergedAt: '2026-12-26T06:00:00.000Z', mergeCommit: { oid: MERGE_COMMIT } } },
    })
    const merged = assertStatus(await cli(directory, mergeArgs('PT-1', 12), clock, gh.gh), 0)
    assert.equal(jsonOf(merged).status, 'done')
    assert.equal(gh.state.mergeCalls, 1)
    finishTask(directory, tasks, 'PT-1', T1, clock.now())
    await refreshSnapshot(directory, clock)
    await indexOk(directory, clock)
  })
  for (const mergeResult of [{ status: 1, stdout: '', stderr: 'network failed' }, { status: null, stdout: '', stderr: '', error: { code: 'ETIMEDOUT' } }]) {
    await withTempDir(async (directory) => {
      const clock = fixedClock(T0)
      await prepareMergeReady(directory, clock)
      const gh = makeGh(prView(), { mergeResult })
      const before = stateOf(runtimeDb(directory))
      const failed = await cli(directory, mergeArgs('PT-1', 12), clock, gh.gh)
      assert.equal(failed.status, 2, failed.stderr || failed.stdout)
      assert.equal(jsonOf(failed).code, mergeResult.error === undefined ? 'gh_failed' : 'gh_timeout')
      const after = stateOf(runtimeDb(directory))
      assert.deepEqual(withoutIntents(after), before)
      assert.equal(after.mergeIntents.length, 1)
      assert.equal(gh.state.mergeCalls, 1)
    })
  }
})
test('Plan lease expiry during merge rejects registration and ambiguous takeover is refused', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    const base = makeGh(prView())
    const gh = (args) => { if (args[1] === 'view') clock.advance(61); return base.gh(args) }
    const before = stateOf(runtimeDb(directory))
    assertRejected(await cli(directory, mergeArgs('PT-1', 12), clock, gh), 'plan_lease_not_held')
    assert.deepEqual(stateOf(runtimeDb(directory)), before)
    assert.equal(base.state.mergeCalls, 0)
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const { tasks } = await prepareMergeReady(directory, clock)
    const gh = makeGh(prView(), { onMerge: () => clock.advance(61) })
    const before = stateOf(runtimeDb(directory))
    const rejected = assertRejected(await cli(directory, mergeArgs('PT-1', 12), clock, gh.gh), 'plan_lease_not_held')
    assert.ok(rejected)
    const failedState = stateOf(runtimeDb(directory))
    assert.deepEqual(withoutIntents(failedState), before)
    assert.equal(failedState.mergeIntents.length, 1)
    assert.equal(gh.state.mergeCalls, 1)
    const reacquired = assertRejected(await cli(directory, ['lease', 'acquire', 'PT', '--scope', 'plan', '--session', 'S2', '--json'], clock), 'merge_in_progress')
    assert.deepEqual(stateOf(runtimeDb(directory)), failedState)
    assert.equal(gh.state.mergeCalls, 1)
  })
})
indexCases(test)
test('a v3 database upgrades to v7 with unchanged data and historical done events stay valid', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('PT-1')]))
    await acquirePlan(directory, clock)
    assertStatus(await cli(directory, dispatchArgs('PT-1', 'W1'), clock), 0)
    assertStatus(await cli(directory, doneArgs('PT-1', 'W1', 1, T1, BASE), clock), 0)
    assertStatus(await cli(directory, reviewArgs('PT-1', T1, BASE, 'pass', 'R1'), clock), 0)
    const dbPath = runtimeDb(directory)
    tamper(dbPath, `
      DROP TRIGGER gates_answer_once; DROP TRIGGER gates_no_delete; DROP TABLE gates;
      DROP TRIGGER merges_no_update; DROP TRIGGER merges_no_delete; DROP TABLE merges;
      DROP TABLE merge_intents; DROP TABLE inbox_state; DROP TABLE sync_run; DROP TABLE sync_state;
      DELETE FROM meta WHERE key = 'merge_rows_after_seq';
      PRAGMA user_version = 3;
    `)
    const before = stateOf(dbPath)
    assert.equal(before.version, 3)
    const upgraded = openStore(dbPath)
    try {
      assert.equal(upgraded.pragma('user_version', { simple: true }), 7)
      assert.equal(upgraded.prepare('SELECT COUNT(*) AS count FROM gates').get().count, 0)
      assert.equal(upgraded.prepare('SELECT COUNT(*) AS count FROM merges').get().count, 0)
      assert.equal(upgraded.prepare('SELECT COUNT(*) AS count FROM merge_intents').get().count, 0)
    } finally { upgraded.close() }
    const after = stateOf(dbPath)
    assert.equal(after.version, 7)
    assert.deepEqual({ ...after, version: 3, meta: after.meta.filter((row) => row.key !== 'merge_rows_after_seq') }, before)
    await indexOk(directory, clock)
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const { tasks } = await prepareMergeReady(directory, clock)
    const dbPath = runtimeDb(directory)
    assertStatus(await cli(directory, mergeArgs('PT-1', 12), clock, makeGh(prView()).gh), 0)
    finishTask(directory, tasks, 'PT-1', T1, clock.now())
    await refreshSnapshot(directory, clock)
    const doneSeq = stateOf(dbPath).events.at(-1).seq
    tamper(dbPath, `
      DROP TRIGGER gates_answer_once; DROP TRIGGER gates_no_delete; DROP TABLE gates;
      DROP TRIGGER merges_no_update; DROP TRIGGER merges_no_delete; DROP TABLE merges;
      DROP TABLE merge_intents; DROP TABLE inbox_state; DROP TABLE sync_run; DROP TABLE sync_state;
      DELETE FROM meta WHERE key = 'merge_rows_after_seq';
      PRAGMA user_version = 3;
    `)
    openStore(dbPath).close()
    await indexOk(directory, clock)
    const meta = new Map(readOnlyState(dbPath, (db) => db.prepare('SELECT key, value FROM meta').all().map((row) => [row.key, row.value])))
    assert.equal(meta.get('merge_rows_after_seq'), String(doneSeq))
  })
})
test('a mid-write failure rolls back gate, merge, and reopen commands', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('PT-1')]))
    await acquirePlan(directory, clock)
    tamper(runtimeDb(directory), "CREATE TRIGGER fail_log BEFORE INSERT ON command_log BEGIN SELECT RAISE(ABORT, 'injected log failure'); END")
    const beforeOpen = stateOf(runtimeDb(directory))
    const failedOpen = assertStatus(await cli(directory, gateOpenArgs({ plan: { session: 'S1', generation: 1 }, extra: ['--key', 'ko'] }), clock), 2)
    assert.match(failedOpen.stderr, /injected log failure/u)
    assert.deepEqual(stateOf(runtimeDb(directory)), beforeOpen)
    tamper(runtimeDb(directory), 'DROP TRIGGER fail_log')
    assertStatus(await cli(directory, gateOpenArgs({ plan: { session: 'S1', generation: 1 }, extra: ['--key', 'ko'] }), clock), 0)
    tamper(runtimeDb(directory), "CREATE TRIGGER fail_log BEFORE INSERT ON command_log BEGIN SELECT RAISE(ABORT, 'injected log failure'); END")
    const beforeAnswer = stateOf(runtimeDb(directory))
    const failedAnswer = assertStatus(await cli(directory, gateAnswerArgs('G1', 'yes', 'user', ['--key', 'ka']), clock), 2)
    assert.match(failedAnswer.stderr, /injected log failure/u)
    assert.deepEqual(stateOf(runtimeDb(directory)), beforeAnswer)
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    tamper(runtimeDb(directory), "CREATE TRIGGER fail_log BEFORE INSERT ON command_log BEGIN SELECT RAISE(ABORT, 'injected log failure'); END")
    const before = stateOf(runtimeDb(directory))
    const failed = assertStatus(await cli(directory, mergeArgs('PT-1', 12, 'S1', 1, ['--key', 'km']), clock, makeGh(prView()).gh), 2)
    assert.match(failed.stderr, /injected log failure/u)
    const failedState = stateOf(runtimeDb(directory))
    assert.deepEqual(withoutIntents(failedState), before)
    assert.equal(failedState.mergeIntents.length, 1)
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('PT-1')]))
    await acquirePlan(directory, clock)
    assertStatus(await cli(directory, dispatchArgs('PT-1', 'W1'), clock), 0)
    assertStatus(await cli(directory, doneArgs('PT-1', 'W1', 1, T1, BASE), clock), 0)
    tamper(runtimeDb(directory), "CREATE TRIGGER fail_log BEFORE INSERT ON command_log BEGIN SELECT RAISE(ABORT, 'injected log failure'); END")
    const before = stateOf(runtimeDb(directory))
    const failed = assertStatus(await cli(directory, reopenArgs('PT-1', 'conflict', ['--key', 'kr']), clock), 2)
    assert.match(failed.stderr, /injected log failure/u)
    assert.deepEqual(stateOf(runtimeDb(directory)), before)
  })
})
test('merge records an intent before merging, blocks gates and reopen during the merge, and consumes stored review evidence', async () => {
  const { openGate } = await import('../../tools/plan/gate.mjs')
  const { reopenTask } = await import('../../tools/plan/merge.mjs')
  await withMergeReady(async (directory, clock) => {
    const before = stateOf(runtimeDb(directory))
    const base = makeGh(prView())
    let opened = null
    const gh = (args) => {
      if (args[1] === 'view' && opened === null) opened = openGate(runtimeDb(directory), { planKey: 'PT', taskId: 'PT-1', question: 'Open during view?', options: ['yes', 'no'], session: 'W1', generation: 1, clock: clock.clock })
      return base.gh(args)
    }
    const rejected = assertRejected(await cli(directory, mergeArgs('PT-1', 12), clock, gh), 'gate_open')
    assert.deepEqual([opened.gateId, jsonOf(rejected).details.gateIds, base.state.mergeCalls], ['G1', ['G1'], 0])
    const after = stateOf(runtimeDb(directory))
    assert.deepEqual([after.gates.length, after.mergeIntents.length], [1, 0])
    assert.deepEqual({ ...after, gates: [] }, before)
  })
  await withMergeReady(async (directory, clock) => {
    const snapshot = snapshotWith([snapshotTask('PT-1')])
    const attempts = []
    const attempt = (label, run) => { try { run(); attempts.push([label, 'opened']) } catch (error) { attempts.push([label, error.code]) } }
    const gh = makeGh(prView(), {
      onMerge: () => {
        const dbPath = runtimeDb(directory)
        attempt('taskGate', () => openGate(dbPath, { planKey: 'PT', taskId: 'PT-1', question: 'Q', options: ['a', 'b'], session: 'W1', generation: 1, clock: clock.clock }))
        attempt('planGate', () => openGate(dbPath, { planKey: 'PT', question: 'Q', options: ['a', 'b'], planSession: 'S1', planGeneration: 1, clock: clock.clock, snapshot, snapshotFailure: null }))
        attempt('reopen', () => reopenTask(dbPath, { planKey: 'PT', taskId: 'PT-1', reason: 'try', planSession: 'S1', planGeneration: 1, clock: clock.clock, snapshot, snapshotFailure: null }))
      },
    })
    const merged = assertStatus(await cli(directory, mergeArgs('PT-1', 12), clock, gh.gh), 0)
    assert.deepEqual(attempts, [['taskGate', 'merge_in_progress'], ['planGate', 'merge_in_progress'], ['reopen', 'merge_in_progress']])
    assert.deepEqual([jsonOf(merged).status, stateOf(runtimeDb(directory)).mergeIntents.length], ['done', 0])
  })
  await withMergeReady(async (directory, clock) => {
    const gh = makeGh(prView(), {
      onMerge: (state) => { state.pr = { ...state.pr, reviews: [{ state: 'COMMENTED', commit: { oid: T1 }, body: markerBody('needs_revision', T1), submittedAt: '2026-12-26T09:00:00.000Z' }] } },
    })
    const merged = assertStatus(await cli(directory, mergeArgs('PT-1', 12), clock, gh.gh), 0)
    assert.deepEqual([jsonOf(merged).status, gh.state.mergeCalls, stateOf(runtimeDb(directory)).mergeIntents.length], ['done', 1, 0])
  })
})
test('an expired intent never retries an OPEN PR, even after the review changes', async () => {
  await withTempDir(async directory => {
    const clock = fixedClock(T0)
    const before = await leaveIntent(directory, clock)
    clock.advance(4)
    for (const reviews of [prView().reviews, []]) {
      await assertMergeRejected(directory, clock, makeGh(prView({ reviews })), 'pr_not_merged')
      assert.deepEqual(stateOf(runtimeDb(directory)), before)
    }
  })
})
test('manual merge registration uses the latest review submitted no later than mergedAt', async () => {
  await withMergeReady(async (directory, clock) => {
    const gh = makeGh(prView({ state: 'MERGED', mergedAt: '2026-12-26T07:00:00.000Z', mergeCommit: { oid: MERGE_COMMIT }, reviews: [{ state: 'COMMENTED', commit: { oid: T1 }, body: markerBody('pass', T1), submittedAt: '2026-12-26T06:00:00.000Z' }, { state: 'COMMENTED', commit: { oid: T1 }, body: markerBody('needs_revision', T1), submittedAt: '2026-12-26T07:30:00.000Z' }] }))
    const merged = assertStatus(await cli(directory, mergeArgs('PT-1', 12), clock, gh.gh), 0)
    assert.deepEqual([jsonOf(merged).status, gh.state.mergeCalls, stateOf(runtimeDb(directory)).mergeIntents.length], ['done', 0, 0])
    await indexWarning(directory, clock, undefined, 'finish_not_in_snapshot')
  })
  await withMergeReady(async (directory, clock) => {
    const gh = makeGh(prView({ state: 'MERGED', mergedAt: '2026-12-26T05:00:00.000Z', mergeCommit: { oid: MERGE_COMMIT }, reviews: [{ state: 'COMMENTED', commit: { oid: T1 }, body: markerBody('pass', T1), submittedAt: '2026-12-26T06:00:00.000Z' }] }))
    await assertMergeRejected(directory, clock, gh, 'pr_review_missing')
  })
})
test('an already registered merge rejects a new key without recording it', async () => {
  await withMergeReady(async (directory, clock) => {
    const gh = makeGh(prView())
    const first = assertStatus(await cli(directory, mergeArgs('PT-1', 12), clock, gh.gh), 0)
    const before = stateOf(runtimeDb(directory))
    const keyed = mergeArgs('PT-1', 12, 'S1', 1, ['--key', 'fresh'])
    assertRejected(await cli(directory, keyed, clock, gh.gh), 'idempotency_conflict')
    const replay = assertStatus(await cli(directory, mergeArgs('PT-1', 12), clock, gh.gh), 0)
    assert.deepEqual([jsonOf(replay), stateOf(runtimeDb(directory)), gh.state.mergeCalls], [jsonOf(first), before, 1])
  })
})
test('a failed merge command that leaves the PR unmerged keeps exit code 2 and reports head changes in details', async () => {
  await withMergeReady(async (directory, clock) => {
    const gh = makeGh(prView(), {
      mergeResult: { status: 1, stdout: '', stderr: 'head moved' },
      onMerge: (state) => { state.pr = { ...state.pr, headRefOid: T2 } },
    })
    const before = stateOf(runtimeDb(directory))
    const failed = assertStatus(await cli(directory, mergeArgs('PT-1', 12), clock, gh.gh), 2)
    const payload = jsonOf(failed)
    assert.deepEqual([payload.code, payload.details.expectedHead, payload.details.checkCode], ['gh_failed', T1, 'pr_head_mismatch'])
    const after = stateOf(runtimeDb(directory))
    assert.deepEqual([gh.state.mergeCalls, withoutIntents(after), after.mergeIntents.length], [1, before, 1])
  })
})
test('merge, reopen, and gate reject a missing runtime database without creating it', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('PT-1')]))
    const gh = makeGh(prView())
    const commands = [mergeArgs('PT-1', 12), reopenArgs('PT-1', 'x'), gateOpenArgs({ plan: { session: 'S1', generation: 1 } }), gateOpenArgs({ taskId: 'PT-1', task: { session: 'W1', generation: 1 } }), gateAnswerArgs('G1', 'yes')]
    for (const args of commands) {
      assertRejected(await cli(directory, args, clock, gh.gh), 'snapshot_not_registered')
      assert.equal(existsSync(runtimeDb(directory)) || existsSync(join(directory, '.dsh-cowork')), false)
    }
    assert.equal(gh.state.mergeCalls, 0)
  })
})
test('index checks review event attribution between submissions and keeps legal review gaps valid', async () => {
  await withMergeReady(async (directory, clock) => {
    const reported = stateOf(runtimeDb(directory)).submissions[0].reported_event_seq
    tamper(runtimeDb(directory), `DROP TRIGGER reviews_no_update; UPDATE reviews SET recorded_event_seq = ${reported} WHERE task_id = 'PT-1' AND seq = 1;`)
    const codes = new Set(JSON.parse(assertStatus(await cli(directory, ['index', 'PT', '--json'], clock), 1).stdout).issues.map((issue) => issue.code))
    assert.ok(codes.has('review_event_before_submission'), [...codes].join(', '))
  })
  await withMergeReady(async (directory, clock) => {
    assertStatus(await cli(directory, reopenArgs('PT-1', 'second'), clock), 0)
    assertStatus(await cli(directory, doneArgs('PT-1', 'W1', 1, T2, BASE), clock), 0)
    await indexOk(directory, clock)
    assertStatus(await cli(directory, reviewArgs('PT-1', T2, BASE, 'pass', 'R1'), clock), 0)
    const state = stateOf(runtimeDb(directory))
    const next = state.submissions.find((row) => row.seq === 2).reported_event_seq
    const review2Seq = state.reviews.find((row) => row.seq === 2).recorded_event_seq; assert.ok(review2Seq >= next)
    tamper(runtimeDb(directory), `DROP TRIGGER reviews_no_update; UPDATE reviews SET recorded_event_seq = ${review2Seq} WHERE task_id = 'PT-1' AND seq = 1;`)
    const codes = new Set(JSON.parse(assertStatus(await cli(directory, ['index', 'PT', '--json'], clock), 1).stdout).issues.map((issue) => issue.code))
    assert.ok(codes.has('review_event_after_next_submission'), [...codes].join(', '))
  })
})
test('index validates merge intent rows and warns while a merge intent is pending', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0); assert.equal((await leaveIntent(directory, clock)).mergeIntents.length, 1)
    await indexWarning(directory, clock, undefined, 'merge_in_progress')
  })
  const cases = [
    ['merge_intent_task_status_invalid', "UPDATE task_state SET status = 'running' WHERE task_id = 'PT-1';"],
    ['merge_intent_pr_invalid', 'PRAGMA ignore_check_constraints = ON; UPDATE merge_intents SET pr = 0 WHERE task_id = \'PT-1\';'],
    ['merge_intent_head_invalid', "UPDATE merge_intents SET head = 'bad' WHERE task_id = 'PT-1';"],
    ['merge_intent_head_mismatch', `UPDATE merge_intents SET head = '${T2}' WHERE task_id = 'PT-1';`],
    ['merge_intent_marker_invalid', "UPDATE merge_intents SET review_marker = 'not-json' WHERE task_id = 'PT-1';"],
    ['merge_intent_submitted_at_invalid', "UPDATE merge_intents SET review_submitted_at = 'bad' WHERE task_id = 'PT-1';"],
    ['merge_intent_plan_session_invalid', "UPDATE merge_intents SET plan_session = '' WHERE task_id = 'PT-1';"],
    ['merge_intent_started_at_invalid', "UPDATE merge_intents SET started_at = 'bad' WHERE task_id = 'PT-1';"],
    ['merge_intent_task_missing', "UPDATE merge_intents SET task_id = 'NOPE' WHERE task_id = 'PT-1';"],
  ]
  for (const [code, sql] of cases) {
    await withTempDir(async (directory) => {
      const clock = fixedClock(T0); await leaveIntent(directory, clock)
      tamper(runtimeDb(directory), sql)
      const codes = new Set(JSON.parse(assertStatus(await cli(directory, ['index', 'PT', '--json'], clock), 1).stdout).issues.map((issue) => issue.code))
      assert.ok(codes.has(code), `${code}: got ${[...codes].join(', ')}`)
    })
  }
})
test('fault injection rolls back intent write and intent delete transactions', async () => {
  await withMergeReady(async (directory, clock) => {
    tamper(runtimeDb(directory), "CREATE TRIGGER fail_intent BEFORE INSERT ON merge_intents BEGIN SELECT RAISE(ABORT, 'injected intent failure'); END")
    const before = stateOf(runtimeDb(directory))
    const gh = makeGh(prView())
    const failed = assertStatus(await cli(directory, mergeArgs('PT-1', 12), clock, gh.gh), 2)
    assert.match(failed.stderr, /injected intent failure/u)
    assert.deepEqual([stateOf(runtimeDb(directory)), gh.state.mergeCalls], [before, 0])
  })
  await withMergeReady(async (directory, clock) => {
    tamper(runtimeDb(directory), "CREATE TRIGGER fail_intent_delete BEFORE DELETE ON merge_intents BEGIN SELECT RAISE(ABORT, 'injected intent delete'); END")
    const before = stateOf(runtimeDb(directory))
    const gh = makeGh(prView())
    const failed = assertStatus(await cli(directory, mergeArgs('PT-1', 12), clock, gh.gh), 2)
    assert.match(failed.stderr, /injected intent delete/u)
    assert.equal(gh.state.mergeCalls, 1)
    const after = stateOf(runtimeDb(directory))
    assert.deepEqual([withoutIntents(after), after.mergeIntents.length], [before, 1])
  })
})
test('a concurrent merge caller cannot delete an active intent or open gates', async () => {
  const { openGate } = await import('../../tools/plan/gate.mjs')
  const { mergeTask } = await import('../../tools/plan/merge.mjs')
  const snapshot = snapshotWith([snapshotTask('PT-1')])
  const runScenario = async (mode) => {
    await withMergeReady(async (directory, clock) => {
      const captures = {}
      const capture = (name, run) => { try { run() } catch (error) { captures[name] = error } }
      let fake
      fake = makeGh(prView(), {
        onMerge: (state) => {
          if (mode === 'repeat-unknown') state.pr = { ...state.pr, state: 'UNKNOWN' }
          const overrides = mode === 'no-lease' ? { planSession: 'S9' }
            : mode === 'pr-mismatch' ? { pr: 13 } : { gh: fake.gh }
          capture('second', () => mergeTask(runtimeDb(directory), {
            planKey: 'PT', taskId: 'PT-1', pr: 12, planSession: 'S1', planGeneration: 1,
            clock: clock.clock, snapshot, snapshotFailure: null, idempotencyKey: null,
            gh: () => { throw new Error('unexpected gh call') }, ...overrides,
          }))
          capture('gate', () => openGate(runtimeDb(directory), {
            planKey: 'PT', question: 'Q', options: ['a', 'b'], planSession: 'S1', planGeneration: 1,
            clock: clock.clock, snapshot, snapshotFailure: null,
          }))
        },
      })
      const first = assertStatus(await cli(directory, mergeArgs('PT-1', 12), clock, fake.gh), 0)
      assert.deepEqual([jsonOf(first).status, fake.state.mergeCalls, captures.gate?.code, stateOf(runtimeDb(directory)).mergeIntents.length], ['done', 1, 'merge_in_progress', 0])
      assert.equal(captures.second.code, mode === 'no-lease' ? 'plan_lease_not_held' : 'merge_in_progress')
      if (mode === 'pr-mismatch') assert.deepEqual([captures.second.details.pr, captures.second.details.head], [12, T1])
      if (mode === 'repeat-unknown') assert.equal(captures.second.details.retryAt, '2026-12-26T06:03:00.000Z')
    })
  }
  for (const mode of ['no-lease', 'pr-mismatch', 'repeat-unknown']) await runScenario(mode)
})
test('an active merge intent rejects reruns until the three-minute takeover window passes', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await leaveIntent(directory, clock)
    clock.advance(3)
    const active = await assertMergeRejected(directory, clock, makeGh(prView()), 'merge_in_progress')
    assert.match(jsonOf(active).message, /后重跑 merge/u)
    assert.equal(jsonOf(active).details.retryAt, '2026-12-26T06:03:00.000Z')
    clock.advance(0.001)
    const working = makeGh(prView())
    await assertMergeRejected(directory, clock, working, 'pr_not_merged')
  })
})
test('intent deletion revalidates the Plan lease and exact intent identity', async () => {
  await withMergeReady(async (directory, clock) => {
    const before = stateOf(runtimeDb(directory))
    const gh = makeGh(prView(), { mergeResult: { status: 1, stdout: '', stderr: 'failed' }, onMerge: () => clock.advance(61) })
    const failed = assertStatus(await cli(directory, mergeArgs('PT-1', 12), clock, gh.gh), 2)
    const after = stateOf(runtimeDb(directory))
    assert.equal(jsonOf(failed).code, 'gh_failed')
    assert.deepEqual([gh.state.mergeCalls, after.mergeIntents.length, withoutIntents(after)], [1, 1, before])
  })
  await withMergeReady(async (directory, clock) => {
    const before = stateOf(runtimeDb(directory))
    const gh = makeGh(prView(), {
      mergeResult: { status: 1, stdout: '', stderr: 'failed' },
      onMerge: () => { tamper(runtimeDb(directory), "UPDATE merge_intents SET intent_id = 'other-intent' WHERE task_id = 'PT-1'") },
    })
    const failed = assertStatus(await cli(directory, mergeArgs('PT-1', 12), clock, gh.gh), 2)
    const after = stateOf(runtimeDb(directory))
    assert.equal(jsonOf(failed).code, 'gh_failed')
    assert.deepEqual([gh.state.mergeCalls, after.mergeIntents.length, after.mergeIntents[0].intent_id, withoutIntents(after)], [1, 1, 'other-intent', before])
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const before = await leaveIntent(directory, clock)
    writeSnapshot(directory, snapshotWith([snapshotTask('PT-1', { title: 'Changed' })]))
    const gh = makeGh(prView())
    assertRejected(await cli(directory, mergeArgs('PT-1', 12), clock, gh.gh), 'snapshot_conflict')
    assert.deepEqual([gh.state.mergeCalls, stateOf(runtimeDb(directory))], [0, before])
  })
})
test('registration refuses an intent replaced or removed after the remote call', async () => {
  for (const sql of ["UPDATE merge_intents SET intent_id = 'replaced-intent'", 'DELETE FROM merge_intents']) {
    await withMergeReady(async (directory, clock) => {
      const db = runtimeDb(directory)
      let changed
      const gh = makeGh(prView(), { onMerge: () => {
        tamper(db, sql)
        changed = stateOf(db)
      } })
      const result = await cli(directory, mergeArgs('PT-1', 12), clock, gh.gh)
      assert.equal(result.status, 1)
      assert.deepEqual(stateOf(db), changed)
      assert.equal(gh.state.mergeCalls, 1)
    })
  }
})
test('two recoveries consume the same intent once and return the same registration', async () => {
  const { mergeTask } = await import('../../tools/plan/merge.mjs')
  await withTempDir(async directory => {
    const clock = fixedClock(T0)
    await leaveIntent(directory, clock)
    clock.advance(4)
    const db = runtimeDb(directory)
    const remote = makeGh(prView({ state: 'MERGED', mergedAt: clock.now(), mergeCommit: { oid: MERGE_COMMIT } }))
    const options = {
      git: fakeGit, planKey: 'PT', taskId: 'PT-1', pr: 12, planSession: 'S1', planGeneration: 1,
      clock: clock.clock, snapshot: snapshotWith([snapshotTask('PT-1')]), gh: remote.gh,
    }
    let second, after
    const first = mergeTask(db, { ...options, gh: args => {
      if (args[1] === 'view' && !second) {
        second = mergeTask(db, options)
        after = stateOf(db)
      }
      return remote.gh(args)
    } })
    assert.deepEqual([first, stateOf(db), remote.state.mergeCalls], [second, after, 0])
    assert.equal(after.mergeIntents.length, 0)
    assert.equal(after.merges.length, 1)
    assertStatus(await cli(directory, gateOpenArgs({ plan: { session: 'S1', generation: 1 } }), clock), 0)
  })
})
test('a new intent on a done Task blocks replay and remains visible to index', async () => {
  await withTempDir(async directory => {
    const clock = fixedClock(T0)
    const before = await leaveIntent(directory, clock)
    clock.advance(4)
    const db = runtimeDb(directory)
    const remote = makeGh(prView({ state: 'MERGED', mergedAt: clock.now(), mergeCommit: { oid: MERGE_COMMIT } }))
    const args = mergeArgs('PT-1', 12)
    assertStatus(await cli(directory, args, clock, remote.gh), 0)
    const row = before.mergeIntents[0]
    const raw = new Database(db)
    try {
      raw.prepare('INSERT INTO merge_intents VALUES (?,?,?,?,?,?,?,?,?,?)').run(...Object.values(row))
    } finally { raw.close() }
    const failed = assertStatus(await cli(directory, ['index', 'PT', '--json'], clock), 1)
    assert.ok(jsonOf(failed).issues.some(issue => issue.code === 'merge_intent_task_status_invalid'))
    const state = stateOf(db)
    assertRejected(await cli(directory, args, clock, remote.gh), 'merge_state_mismatch')
    assert.deepEqual(stateOf(db), state)
  })
})
test('register only recovers a missing SHA with the original key and never merges twice', async () => {
  await withMergeReady(async (directory, clock) => {
    const remote = makeGh(prView(), { mergeCommit: null })
    const args = mergeArgs('PT-1', 12, 'S1', 1, ['--key', 'original'])
    const register = ['merge', 'register', ...args.slice(1)]
    const db = runtimeDb(directory)
    const failed = await cli(directory, args, clock, remote.gh)
    assert.equal(jsonOf(failed).code, 'merge_commit_missing')
    const before = stateOf(db)
    assert.equal(before.mergeIntents.length, 1)
    clock.advance(4)
    for (const key of [[], ['--key', 'different']]) {
      assertRejected(await cli(directory, mergeArgs('PT-1', 12, 'S1', 1, key), clock, remote.gh), 'idempotency_conflict')
      assert.deepEqual(stateOf(db), before)
    }
    remote.state.restSha = MERGE_COMMIT
    const done = jsonOf(assertStatus(await cli(directory, register, clock, remote.gh), 0))
    assert.equal(done.mergeCommit, MERGE_COMMIT)
    const after = stateOf(db)
    for (const retry of [register, args]) {
      assert.deepEqual(jsonOf(assertStatus(await cli(directory, retry, clock, remote.gh), 0)), done)
      assert.deepEqual(stateOf(db), after)
    }
    assert.equal(remote.state.mergeCalls, 1)
    assert.equal(after.commandLog.filter(row => row.idempotency_key === 'original').length, 1)
  })
})
