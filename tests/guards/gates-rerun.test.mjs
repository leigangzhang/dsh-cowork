/**
 * Behavior tests for `gates heavy:rerun` and its approval ledger.
 *
 * The subject is contract PC5: one direct rerun per run id, a second rerun only
 * with a one-time approval bound to that run id, a spent approval unusable for
 * another run or a third attempt, and a distinct exit code for "approval
 * required". The `gh` subprocess is injected; the state files are real files in
 * a temporary repository.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withRepo } from '../support/inbox-fixtures.mjs'
import { main, parseGatesArgs } from '../../tools/gates/cli.mjs'
import {
  APPROVALS_RELATIVE_PATH,
  HEAVY_RERUN_DIRECT_LIMIT,
  RERUN_STATE_RELATIVE_PATH,
  actionForRun,
  describeHeavyRerun,
  readApprovals,
  readRerunState,
  runHeavyRerun,
} from '../../tools/gates/rerun.mjs'

/** A fixed clock. */
const NOW = new Date('2026-12-07T12:00:00.000Z')

/** A scripted `gh` spawn that records its calls. */
function spawnOf(...results) {
  const calls = []
  const queue = [...results]
  return {
    calls,
    spawn(command, args, options) {
      calls.push({ command, args, options })
      const next = queue.shift()
      return next ?? { status: 0, stdout: '', stderr: '' }
    },
  }
}

/** A successful `gh run rerun`. */
const OK = { status: 0, stdout: 'rerun requested\n', stderr: '' }

/** Read one state file as JSON. */
async function readJson(repo, relativePath) {
  return JSON.parse(await readFile(join(repo, relativePath), 'utf8'))
}

/** Mark the newest approval row for one action approved or rejected. */
async function decideOnDisk(repo, action, state) {
  const path = join(repo, APPROVALS_RELATIVE_PATH)
  const document = JSON.parse(await readFile(path, 'utf8'))
  const row = [...document.requests].reverse().find((candidate) => candidate.action === action)
  assert.ok(row, `no approval row for ${action}`)
  row.state = state
  row.decidedAt = NOW.toISOString()
  row.decidedBy = 'session-dispatcher'
  await writeFile(path, `${JSON.stringify(document, null, 2)}\n`)
  return row
}

/** Run one request with the fixed clock. */
function run(repo, runId, spawn) {
  return runHeavyRerun({ repoPath: repo, runId, now: () => NOW, spawn: spawn.spawn })
}

test('the first rerun of a run id is direct and counted', async () => {
  await withRepo(async (repo) => {
    const gh = spawnOf(OK)
    const result = run(repo, '123', gh)
    assert.equal(result.status, 'rerun')
    assert.equal(result.reruns, 1)
    assert.equal(result.maxDirect, HEAVY_RERUN_DIRECT_LIMIT)
    assert.deepEqual(gh.calls[0].args, ['run', 'rerun', '123'])
    assert.equal(gh.calls[0].command, 'gh')
    const state = await readJson(repo, RERUN_STATE_RELATIVE_PATH)
    assert.equal(state.runs['123'].reruns, 1)
    assert.equal(state.formatVersion, 1)
  })
})

test('the second rerun needs a pending one-time approval and does not run gh', async () => {
  await withRepo(async (repo) => {
    const first = spawnOf(OK)
    run(repo, '123', first)
    const gh = spawnOf(OK)
    const blocked = run(repo, '123', gh)
    assert.equal(blocked.status, 'approval-required')
    assert.equal(gh.calls.length, 0)
    const approvals = await readApprovals(repo)
    assert.equal(approvals.requests.length, 1)
    assert.equal(approvals.requests[0].state, 'pending')
    assert.equal(approvals.requests[0].action, actionForRun('123'))
    assert.equal(approvals.requests[0].id, blocked.requestId)

    // A retry while the row is pending resolves to the same request, not a new one.
    const again = run(repo, '123', gh)
    assert.equal(again.requestId, blocked.requestId)
    assert.equal((await readApprovals(repo)).requests.length, 1)
  })
})

test('a dispatcher approval releases exactly one second rerun', async () => {
  await withRepo(async (repo) => {
    run(repo, '123', spawnOf(OK))
    const blocked = run(repo, '123', spawnOf(OK))
    await decideOnDisk(repo, actionForRun('123'), 'approved')

    const approved = spawnOf(OK)
    const result = run(repo, '123', approved)
    assert.equal(result.status, 'rerun')
    assert.equal(result.reruns, 2)
    assert.equal(approved.calls.length, 1)
    const approvals = await readApprovals(repo)
    assert.equal(approvals.requests[0].state, 'consumed')
    assert.equal(approvals.requests[0].consumedAt, NOW.toISOString())
    assert.equal(blocked.requestId, approvals.requests[0].id)

    // The spent grant cannot be reused: the next attempt opens a new request.
    const third = run(repo, '123', spawnOf(OK))
    assert.equal(third.status, 'approval-required')
    assert.equal((await readApprovals(repo)).requests.length, 2)
    assert.notEqual(third.requestId, blocked.requestId)
  })
})

test('an approval decided by its own requester cannot release a rerun', async () => {
  await withRepo(async (repo) => {
    run(repo, '123', spawnOf(OK))
    const blocked = run(repo, '123', spawnOf(OK))
    // `cowork_approval_decide` refuses this decision; the executor also refuses
    // a hand-edited row so a self-approval never funds a second run.
    const path = join(repo, APPROVALS_RELATIVE_PATH)
    const document = JSON.parse(await readFile(path, 'utf8'))
    const row = document.requests.find((candidate) => candidate.id === blocked.requestId)
    row.state = 'approved'
    row.decidedAt = NOW.toISOString()
    row.decidedBy = row.requestedBy
    await writeFile(path, `${JSON.stringify(document, null, 2)}\n`)

    const gh = spawnOf(OK)
    const result = run(repo, '123', gh)
    assert.equal(result.status, 'error')
    assert.match(result.message, /decided by its requester/u)
    assert.equal(gh.calls.length, 0)
    const after = JSON.parse(await readFile(path, 'utf8'))
    assert.equal(after.requests.find((candidate) => candidate.id === blocked.requestId).state, 'approved')
  })
})

test('an approval for one run id does not release another run id', async () => {
  await withRepo(async (repo) => {
    run(repo, '111', spawnOf(OK))
    run(repo, '111', spawnOf(OK))
    run(repo, '222', spawnOf(OK))
    await decideOnDisk(repo, actionForRun('111'), 'approved')

    const gh = spawnOf(OK)
    const other = run(repo, '222', gh)
    assert.equal(other.status, 'approval-required')
    assert.equal(gh.calls.length, 0)
    assert.equal(other.requestId, (await readApprovals(repo)).requests.find((row) => row.action === actionForRun('222')).id)
  })
})

test('a dispatcher rejection stops the rerun and does not reopen the request', async () => {
  await withRepo(async (repo) => {
    run(repo, '123', spawnOf(OK))
    run(repo, '123', spawnOf(OK))
    await decideOnDisk(repo, actionForRun('123'), 'rejected')
    const gh = spawnOf(OK)
    const result = run(repo, '123', gh)
    assert.equal(result.status, 'rejected')
    assert.equal(gh.calls.length, 0)
    assert.equal((await readApprovals(repo)).requests.length, 1)
    assert.equal(readRerunState(repo).runs['123'].reruns, 1)
  })
})

test('a failed gh call does not increment the counter', async () => {
  await withRepo(async (repo) => {
    const gh = spawnOf({ status: 1, stdout: '', stderr: 'no such run' })
    const result = run(repo, '123', gh)
    assert.equal(result.status, 'error')
    assert.match(result.message, /exited 1/u)
    assert.match(result.message, /no such run/u)
    assert.equal(readRerunState(repo).runs['123'], undefined)
  })
})

test('a non-numeric run id and a malformed state file are reported', async () => {
  await withRepo(async (repo) => {
    assert.equal(run(repo, 'abc', spawnOf(OK)).status, 'error')
    assert.match(run(repo, 'abc', spawnOf(OK)).message, /numeric/u)
    await mkdir(join(repo, RERUN_STATE_RELATIVE_PATH, '..'), { recursive: true })
    await writeFile(join(repo, RERUN_STATE_RELATIVE_PATH), '{"formatVersion": 9}')
    const corrupted = run(repo, '123', spawnOf(OK))
    assert.equal(corrupted.status, 'error')
    assert.match(corrupted.message, /formatVersion/u)
  })
})

test('the CLI parses the rerun form and rejects every other shape', () => {
  assert.deepEqual(parseGatesArgs(['heavy:rerun', '42']), { command: 'heavy-rerun', runId: '42' })
  assert.throws(() => parseGatesArgs(['heavy:rerun']), /exactly one run id/u)
  assert.throws(() => parseGatesArgs(['heavy:rerun', '42', '43']), /exactly one run id/u)
  assert.throws(() => parseGatesArgs(['heavy:rerun', 'abc']), /numeric run id/u)
  assert.throws(() => parseGatesArgs(['heavy:rerun', '42', '--dry-run']), /takes no --dry-run/u)
})

test('the CLI exit code distinguishes rerun, approval-required, and rejection', async () => {
  await withRepo(async (repo) => {
    const lines = []
    const sink = (line) => lines.push(line)
    const first = spawnOf(OK)
    assert.equal(await main(['heavy:rerun', '123'], { cwd: repo, stdout: sink, stderr: sink, rerunSpawn: first.spawn }), 0)
    assert.match(lines.at(-1), /requested a rerun \(recorded reruns: 1/u)

    const second = spawnOf(OK)
    assert.equal(await main(['heavy:rerun', '123'], { cwd: repo, stdout: sink, stderr: sink, rerunSpawn: second.spawn }), 3)
    assert.match(lines.at(-1), /needs one-time approval/u)
    assert.match(lines.at(-1), /cowork_approval_list/u)
    assert.match(lines.at(-1), /allow-once/u)
    const requestId = (await readApprovals(repo)).requests[0].id
    assert.match(lines.at(-1), new RegExp(requestId, 'u'))

    await decideOnDisk(repo, actionForRun('123'), 'rejected')
    const third = spawnOf(OK)
    assert.equal(await main(['heavy:rerun', '123'], { cwd: repo, stdout: sink, stderr: sink, rerunSpawn: third.spawn }), 1)
    assert.match(lines.at(-1), /rejected approval/u)
  })
})

test('the CLI reports a usage error for a bad run id', async () => {
  const lines = []
  const errors = []
  const code = await main(['heavy:rerun', 'abc'], {
    cwd: process.cwd(),
    stdout: (line) => lines.push(line),
    stderr: (line) => errors.push(line),
  })
  assert.equal(code, 2)
  assert.match(errors[0], /numeric run id/u)
})

test('each result status renders an actionable line', () => {
  assert.match(describeHeavyRerun({ status: 'rerun', runId: '1', reruns: 1, maxDirect: 1 }), /recorded reruns: 1/u)
  assert.match(describeHeavyRerun({ status: 'approval-required', runId: '1', requestId: 'appr-a', reruns: 1 }), /appr-a/u)
  assert.match(describeHeavyRerun({ status: 'rejected', runId: '1', requestId: 'appr-a', reruns: 1 }), /rejected/u)
  assert.match(describeHeavyRerun({ status: 'error', message: 'boom' }), /boom/u)
  assert.match(describeHeavyRerun({ status: 'other' }), /unknown result/u)
})
