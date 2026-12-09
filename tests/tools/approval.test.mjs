/**
 * Behavior tests for the dispatcher-side approval tools.
 *
 * The subject is the two-call protocol: `cowork_approval_list` reads the
 * ledger, `cowork_approval_decide` records exactly one decision for one row.
 * The ledger is a real file under a temporary repository, so the tests observe
 * the bytes the executor (`gates heavy:rerun`) will read, not a mock.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import '../support/ts-hook.mjs'
import { withRepo } from '../support/inbox-fixtures.mjs'

const { registerApprovalTools, APPROVALS_RELATIVE_PATH } = await import('../../src/tools/approval.ts')

/** A fixed clock so decisions and ordering are deterministic. */
const NOW = new Date('2026-12-07T12:00:00.000Z')

/** Register both tools on a recording host. */
function toolsAt(deps = {}) {
  const tools = []
  const host = {
    tools: {
      register(definition) {
        tools.push(definition)
        return () => {}
      },
    },
  }
  registerApprovalTools(host, { clock: () => NOW, ...deps })
  return {
    list: tools[0],
    decide: tools[1],
  }
}

/** The caller envelope the host passes as `exec`. */
function execAt(cwd, id = 'session-dispatcher') {
  return { agent: { id, session: { id, header: { cwd } } } }
}

/** One pending row in the executor's format. */
function pendingRow(overrides = {}) {
  return {
    id: 'appr-a',
    action: 'heavy-rerun:123',
    toolName: 'bash',
    argumentsHash: 'a'.repeat(64),
    state: 'pending',
    requestedAt: '2026-12-07T10:00:00.000Z',
    requestedBy: 'gates:heavy:rerun',
    reason: 'second rerun',
    ...overrides,
  }
}

/** Write a ledger document for the repository under test. */
async function seed(repo, rows) {
  const path = join(repo, APPROVALS_RELATIVE_PATH)
  await mkdir(join(repo, '.dsh-cowork', 'gates'), { recursive: true })
  await writeFile(path, `${JSON.stringify({ formatVersion: 1, requests: rows }, null, 2)}\n`)
  return path
}

test('an absent ledger lists as empty', async () => {
  await withRepo(async (repo) => {
    const result = await toolsAt().list.execute({}, execAt(repo))
    assert.equal(result.ok, true)
    assert.equal(result.count, 0)
    assert.deepEqual(result.approvals, [])
    assert.equal(result.file, APPROVALS_RELATIVE_PATH)
  })
})

test('pending rows are listed newest first and state filters still apply', async () => {
  await withRepo(async (repo) => {
    await seed(repo, [
      pendingRow({ id: 'appr-old', requestedAt: '2026-12-07T09:00:00.000Z' }),
      pendingRow({ id: 'appr-new', requestedAt: '2026-12-07T11:00:00.000Z', action: 'heavy-rerun:456' }),
      pendingRow({ id: 'appr-done', state: 'approved', requestedAt: '2026-12-07T08:00:00.000Z' }),
    ])
    const tools = toolsAt()
    const pending = await tools.list.execute({}, execAt(repo))
    assert.deepEqual(pending.approvals.map((row) => row.id), ['appr-new', 'appr-old'])

    const approved = await tools.list.execute({ state: 'approved' }, execAt(repo))
    assert.deepEqual(approved.approvals.map((row) => row.id), ['appr-done'])

    const all = await tools.list.execute({ state: 'all', limit: 999 }, execAt(repo))
    assert.equal(all.count, 3)
    assert.equal(all.approvals.length, 3)
  })
})

test('a listed row carries only dispatcher-facing fields', async () => {
  await withRepo(async (repo) => {
    await seed(repo, [pendingRow()])
    const result = await toolsAt().list.execute({}, execAt(repo))
    assert.deepEqual(result.approvals[0], {
      id: 'appr-a',
      action: 'heavy-rerun:123',
      state: 'pending',
      requestedAt: '2026-12-07T10:00:00.000Z',
      requestedBy: 'gates:heavy:rerun',
    })
  })
})

test('allow-once writes the approved grant the executor consumes', async () => {
  await withRepo(async (repo) => {
    const path = await seed(repo, [pendingRow()])
    const tools = toolsAt()
    const result = await tools.decide.execute(
      { requestId: 'appr-a', decision: 'allow-once', note: 'one rerun' },
      execAt(repo, 'session-dispatcher'),
    )
    assert.equal(result.ok, true)
    assert.equal(result.approval.state, 'approved')
    assert.equal(result.approval.id, 'appr-a')

    const stored = JSON.parse(await readFile(path, 'utf8'))
    assert.equal(stored.requests[0].state, 'approved')
    assert.equal(stored.requests[0].decidedBy, 'session-dispatcher')
    assert.equal(stored.requests[0].note, 'one rerun')
    assert.equal(stored.requests[0].decidedAt, NOW.toISOString())
  })
})

test('reject writes a refused row', async () => {
  await withRepo(async (repo) => {
    const path = await seed(repo, [pendingRow()])
    const tools = toolsAt()
    const result = await tools.decide.execute({ requestId: 'appr-a', decision: 'reject' }, execAt(repo))
    assert.equal(result.ok, true)
    assert.equal(result.approval.state, 'rejected')
    assert.equal(JSON.parse(await readFile(path, 'utf8')).requests[0].state, 'rejected')
  })
})

test('one approval cannot be decided twice, and an unknown id is a named failure', async () => {
  await withRepo(async (repo) => {
    await seed(repo, [pendingRow()])
    const tools = toolsAt()
    assert.equal((await tools.decide.execute({ requestId: 'appr-a', decision: 'allow-once' }, execAt(repo))).ok, true)
    const second = await tools.decide.execute({ requestId: 'appr-a', decision: 'allow-once' }, execAt(repo))
    assert.equal(second.ok, false)
    assert.equal(second.error.code, 'approval/already-decided')
    assert.match(second.error.message, /approved/u)

    const missing = await tools.decide.execute({ requestId: 'appr-missing', decision: 'reject' }, execAt(repo))
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'approval/not-found')
  })
})

test('a malformed ledger is a failure, not an empty ledger', async () => {
  await withRepo(async (repo) => {
    await mkdir(join(repo, '.dsh-cowork', 'gates'), { recursive: true })
    await writeFile(join(repo, APPROVALS_RELATIVE_PATH), '{"formatVersion": 2, "requests": []}\n')
    const tools = toolsAt()
    const listed = await tools.list.execute({}, execAt(repo))
    assert.equal(listed.ok, false)
    assert.equal(listed.error.code, 'approval/corrupt')
    const decided = await tools.decide.execute({ requestId: 'appr-a', decision: 'allow-once' }, execAt(repo))
    assert.equal(decided.ok, false)
    assert.equal(decided.error.code, 'approval/corrupt')
  })
})

test('an empty request id is refused before the ledger is touched', async () => {
  await withRepo(async (repo) => {
    const result = await toolsAt().decide.execute({ requestId: '  ', decision: 'allow-once' }, execAt(repo))
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'approval/invalid')
  })
})

test('a note longer than the bound is cut', async () => {
  await withRepo(async (repo) => {
    const path = await seed(repo, [pendingRow()])
    const result = await toolsAt().decide.execute(
      { requestId: 'appr-a', decision: 'allow-once', note: 'x'.repeat(900) },
      execAt(repo),
    )
    assert.equal(result.ok, true)
    assert.equal(JSON.parse(await readFile(path, 'utf8')).requests[0].note.length, 500)
  })
})

test('a list read that cannot open the ledger is a tool failure', async () => {
  await withRepo(async (repo) => {
    await mkdir(join(repo, APPROVALS_RELATIVE_PATH), { recursive: true })
    const listed = await toolsAt().list.execute({}, execAt(repo))
    assert.equal(listed.ok, false)
    assert.equal(listed.error.code, 'tool/internal')
  })
})

test('a caller without a session is refused instead of guessing a repository', async () => {
  const result = await toolsAt().list.execute({}, {})
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'exec/agent-unavailable')
})

test('an unreadable ledger path is reported as a write failure', async () => {
  await withRepo(async (repo) => {
    // A directory where the ledger file belongs makes the read fail; the tool
    // must name the write failure instead of throwing through the boundary.
    await mkdir(join(repo, APPROVALS_RELATIVE_PATH), { recursive: true })
    const decided = await toolsAt().decide.execute({ requestId: 'appr-a', decision: 'allow-once' }, execAt(repo))
    assert.equal(decided.ok, false)
    assert.equal(decided.error.code, 'approval/write-failed')
  })
})

/* ------------------------------------------------------------------ */
/* PC4 — a decision is not self-service                                 */
/* ------------------------------------------------------------------ */

/** A projections seam reporting one session title. */
function titleProjections(title) {
  return { snapshot: () => ({ values: { title } }) }
}

/** One pending row requested by a session id. */
function selfRequested(overrides = {}) {
  return pendingRow({ requestedBy: 'session-self', ...overrides })
}

test('a requester cannot decide its own approval', async () => {
  await withRepo(async (repo) => {
    const path = await seed(repo, [selfRequested()])
    const result = await toolsAt().decide.execute(
      { requestId: 'appr-a', decision: 'allow-once' },
      execAt(repo, 'session-self'),
    )
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'approval/self-decision')
    const stored = JSON.parse(await readFile(path, 'utf8'))
    assert.equal(stored.requests[0].state, 'pending', 'a refused self-decision must not consume the row')
  })
})

test('an execution-titled session cannot decide an approval', async () => {
  await withRepo(async (repo) => {
    const path = await seed(repo, [pendingRow()])
    const tools = toolsAt({ sessionProjections: titleProjections('【执行】S2 完全授权模式加固 (V0.6)') })
    const result = await tools.decide.execute(
      { requestId: 'appr-a', decision: 'allow-once' },
      execAt(repo, 'session-exec'),
    )
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'approval/caller-not-allowed')
    assert.match(result.error.message, /execution session/u)
    assert.equal(JSON.parse(await readFile(path, 'utf8')).requests[0].state, 'pending')
  })
})

test('a delegated AgentTeam member cannot decide an approval', async () => {
  await withRepo(async (repo) => {
    await seed(repo, [pendingRow()])
    const member = {
      agent: { id: 'session-member', session: { id: 'session-member', header: { cwd: repo, origin: 'subagent', delegationDepth: 1 } } },
    }
    const result = await toolsAt().decide.execute({ requestId: 'appr-a', decision: 'allow-once' }, member)
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'approval/caller-not-allowed')
  })
})

test('a normal dispatcher still decides when the title projection is absent or unreadable', async () => {
  await withRepo(async (repo) => {
    const path = await seed(repo, [pendingRow(), pendingRow({ id: 'appr-b' })])
    const missing = await toolsAt().decide.execute({ requestId: 'appr-a', decision: 'allow-once' }, execAt(repo))
    assert.equal(missing.ok, true)
    const throwing = toolsAt({
      sessionProjections: {
        snapshot() {
          throw new Error('no projection service')
        },
      },
    })
    const unreadable = await throwing.decide.execute({ requestId: 'appr-b', decision: 'allow-once' }, execAt(repo))
    assert.equal(unreadable.ok, true)
    assert.equal(JSON.parse(await readFile(path, 'utf8')).requests[1].state, 'approved')
  })
})
