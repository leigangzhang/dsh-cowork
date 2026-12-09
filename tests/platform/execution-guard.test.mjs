/**
 * Behavior tests for the execution-point tool guard.
 *
 * The subject is one pending host call: which refusals fire, in which order,
 * what the model reads, and what the guard deliberately lets through. The
 * read-only member signal is the public session header plus the public visible
 * tool view; the guard never reads AgentTeams state.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'

const { createDeniedRecorder, createExecutionGuard } = await import('../../src/platform/execution-guard.ts')
const { DeniedRequestStore } = await import('../../src/domains/context/denied-requests.ts')

/** One pending call for a normal top-level session. */
function execOf(name, args, options = {}) {
  const session = options.session ?? { id: 'session-abc', header: { cwd: '/repo' } }
  return { name, arguments: args, agent: options.agent ?? { id: session.id, session } }
}

/** Build a guard with one refusal memory and optional seams. */
function guardOf(options = {}) {
  const denied = options.denied ?? new DeniedRequestStore()
  const guard = createExecutionGuard({
    denied,
    ...(options.schemas === undefined ? {} : { schemas: options.schemas }),
    ...(options.duplicateDenials === undefined ? {} : { duplicateDenials: options.duplicateDenials }),
    ...(options.waitGuard === undefined ? {} : { waitGuard: options.waitGuard }),
    ...(options.rerunGuard === undefined ? {} : { rerunGuard: options.rerunGuard }),
    ...(options.readOnlyMembers === undefined ? {} : { readOnlyMembers: options.readOnlyMembers }),
    ...(options.supervisedSessions === undefined ? {} : { supervisedSessions: options.supervisedSessions }),
    ...(options.projections === undefined ? {} : { projections: options.projections }),
    log: options.log ?? (() => {}),
  })
  return { guard, denied }
}

/** A projections seam that reports one session title. */
function titleProjections(title) {
  return {
    snapshot: () => ({ values: { title } }),
  }
}

/** A delegated session header; both public fields mark a member. */
function memberSession(id = 'session-member', header = { origin: 'subagent', delegationDepth: 1 }) {
  return { id, header: { cwd: '/repo', ...header } }
}

/** The visible tools of a verify-only member: shell, no file writers. */
const VERIFY_ONLY_TOOLS = [{ name: 'read' }, { name: 'glob' }, { name: 'grep' }, { name: 'bash' }]

/* ------------------------------------------------------------------ */
/* PC6 — sleep and polling                                              */
/* ------------------------------------------------------------------ */

test('a sleep in a normal session is refused with the wait alternative', () => {
  const { guard } = guardOf()
  const reason = guard(execOf('bash', { command: 'sleep 60; gh run view 123' }))
  assert.equal(typeof reason, 'string')
  assert.match(reason, /^【cowork:execution-policy】/u)
  assert.match(reason, /sleep 等待/u)
  assert.match(reason, /cowork_wait/u)
  assert.match(reason, /gh run watch/u)
})

test('quoted sleep data is allowed', () => {
  const { guard } = guardOf()
  assert.equal(guard(execOf('bash', { command: 'echo "sleep 60"' })), undefined)
  assert.equal(guard(execOf('bash', { command: 'git status' })), undefined)
  assert.equal(guard(execOf('cowork_topic_report', { summary: 'sleep 60' })), undefined)
})

test('a sleeping polling loop is refused', () => {
  const { guard } = guardOf()
  const reason = guard(execOf('bash', { command: 'while true; do sleep 5; gh run view 1; done' }))
  assert.match(reason, /轮询循环/u)
})

test('the sleep switch disables only the wait rule', () => {
  const { guard } = guardOf({ waitGuard: false })
  assert.equal(guard(execOf('bash', { command: 'sleep 60' })), undefined)
})

/* ------------------------------------------------------------------ */
/* PC5 — direct rerun                                                   */
/* ------------------------------------------------------------------ */

test('a direct gh run rerun is refused and points at the counted subcommand', () => {
  const { guard } = guardOf()
  const reason = guard(execOf('bash', { command: 'gh run rerun 123 --failed' }))
  assert.match(reason, /gh run rerun 被拒绝/u)
  assert.match(reason, /npm run gates -- heavy:rerun <runId>/u)
})

test('the counted subcommand and other gh commands pass', () => {
  const { guard } = guardOf()
  assert.equal(guard(execOf('bash', { command: 'npm run gates -- heavy:rerun 123' })), undefined)
  assert.equal(guard(execOf('bash', { command: 'gh run view 123' })), undefined)
})

test('the rerun switch disables only the direct-rerun rule', () => {
  const { guard } = guardOf({ rerunGuard: false })
  assert.equal(guard(execOf('bash', { command: 'gh run rerun 123' })), undefined)
})

/* ------------------------------------------------------------------ */
/* PC15 — read-only members                                             */
/* ------------------------------------------------------------------ */

test('a read-only member cannot write, commit, or push', () => {
  const { guard } = guardOf({ schemas: () => VERIFY_ONLY_TOOLS })
  const session = memberSession()
  for (const command of ['echo hi > file.txt', 'git commit -m done', 'git push origin main']) {
    const reason = guard(execOf('bash', { command }, { session }))
    assert.equal(typeof reason, 'string', command)
    assert.match(reason, /只读\/verify-only 成员/u, command)
    assert.match(reason, /finding/u, command)
  }
  assert.equal(guard(execOf('bash', { command: 'git status' }, { session })), undefined)
  assert.match(guard(execOf('bash', { command: 'sleep 60' }, { session })), /sleep 等待/u, 'the wait rule applies to members too')
})

test('a read-only member cannot call the file writers either', () => {
  const { guard } = guardOf({ schemas: () => VERIFY_ONLY_TOOLS })
  const reason = guard(execOf('write', { path: '/repo/x', content: 'y' }, { session: memberSession() }))
  assert.match(reason, /只读\/verify-only 成员/u)
})

test('a member whose surface has write/edit is not read-only', () => {
  const { guard } = guardOf({
    schemas: () => [...VERIFY_ONLY_TOOLS, { name: 'write' }, { name: 'edit' }],
  })
  assert.equal(guard(execOf('bash', { command: 'git commit -m done' }, { session: memberSession() })), undefined)
})

test('a top-level session is never treated as a member', () => {
  const seen = []
  const { guard } = guardOf({
    schemas: (agent) => {
      seen.push(agent)
      return VERIFY_ONLY_TOOLS
    },
  })
  assert.equal(guard(execOf('bash', { command: 'git commit -m done' })), undefined)
  assert.deepEqual(seen, [], 'the schema view is only read for a delegated member')
})

test('the two public header fields can both mark a member', () => {
  const { guard } = guardOf({ schemas: () => VERIFY_ONLY_TOOLS })
  const byOrigin = guard(execOf('bash', { command: 'git push' }, { session: memberSession('a', { origin: 'subagent' }) }))
  const byDepth = guard(execOf('bash', { command: 'git push' }, { session: memberSession('b', { delegationDepth: 2 }) }))
  assert.equal(typeof byOrigin, 'string')
  assert.equal(typeof byDepth, 'string')
})

test('an unreadable member signal fails open and logs', () => {
  const messages = []
  const { guard } = guardOf({
    schemas: () => {
      throw new Error('no schema service')
    },
    log: (message) => messages.push(message),
  })
  assert.equal(guard(execOf('bash', { command: 'git push' }, { session: memberSession() })), undefined)
  assert.ok(messages.some((message) => message.includes('could not read the tool schemas')))
})

test('a host without the schema view allows the member command', () => {
  const { guard } = guardOf()
  assert.equal(guard(execOf('bash', { command: 'git push' }, { session: memberSession() })), undefined)
})

test('the read-only switch disables the member rule only', () => {
  const { guard } = guardOf({ schemas: () => VERIFY_ONLY_TOOLS, readOnlyMembers: false })
  assert.equal(guard(execOf('bash', { command: 'git push' }, { session: memberSession() })), undefined)
  assert.match(guard(execOf('bash', { command: 'sleep 60' }, { session: memberSession() })), /sleep 等待/u)
})

/* ------------------------------------------------------------------ */
/* PC9 — repeated refused request                                       */
/* ------------------------------------------------------------------ */

test('the same refused call is refused again with the earlier reason', () => {
  const { guard } = guardOf()
  const first = guard(execOf('bash', { command: 'sleep 60' }))
  assert.match(first, /sleep 等待/u)
  const second = guard(execOf('bash', { command: 'sleep 60' }))
  assert.match(second, /已经被拒绝过一次/u)
  assert.match(second, /上次原因/u)
  assert.match(second, /不要原样重提/u)
  assert.notEqual(second, first)
})

test('a changed argument is evaluated again instead of being called a repeat', () => {
  const { guard } = guardOf()
  assert.match(guard(execOf('bash', { command: 'sleep 60' })), /sleep 等待/u)
  const changed = guard(execOf('bash', { command: 'sleep 61' }))
  assert.match(changed, /sleep 等待/u)
  assert.doesNotMatch(changed, /已经被拒绝过一次/u)
})

test('the repeat memory is per session', () => {
  const { guard } = guardOf()
  guard(execOf('bash', { command: 'sleep 60' }))
  const other = guard(execOf('bash', { command: 'sleep 60' }, {
    session: { id: 'session-other', header: { cwd: '/repo' } },
  }))
  assert.doesNotMatch(other, /已经被拒绝过一次/u)
})

test('the duplicate switch evaluates the same call again', () => {
  const { guard } = guardOf({ duplicateDenials: false })
  guard(execOf('bash', { command: 'sleep 60' }))
  const second = guard(execOf('bash', { command: 'sleep 60' }))
  assert.doesNotMatch(second, /已经被拒绝过一次/u)
})

test('a denied call observed in the pre-execute waterfall feeds the repeat rule', async () => {
  const denied = new DeniedRequestStore()
  const recorder = createDeniedRecorder({ denied })
  const decision = await recorder(
    execOf('bash', { command: 'git push' }),
    async () => ({ kind: 'deny', reason: 'sandbox: write denied' }),
  )
  assert.equal(decision.kind, 'deny')
  const { guard } = guardOf({ denied })
  const reason = guard(execOf('bash', { command: 'git push' }))
  assert.match(reason, /已经被拒绝过一次/u)
  assert.match(reason, /sandbox: write denied/u)
})

test('an allowed call in the waterfall is not recorded', async () => {
  const denied = new DeniedRequestStore()
  const recorder = createDeniedRecorder({ denied })
  await recorder(execOf('bash', { command: 'git status' }), async () => ({ kind: 'allow' }))
  const { guard } = guardOf({ denied })
  assert.equal(guard(execOf('bash', { command: 'git status' })), undefined)
})

test('a recorder failure is logged and the host decision stands', async () => {
  const messages = []
  const recorder = createDeniedRecorder({
    denied: {
      record() {
        throw new Error('store broken')
      },
    },
    log: (message) => messages.push(message),
  })
  const decision = await recorder(execOf('bash', { command: 'x' }), async () => ({ kind: 'deny', reason: 'refused' }))
  assert.deepEqual(decision, { kind: 'deny', reason: 'refused' })
  assert.match(messages[0], /denied-call recorder failed: store broken/u)
})

test('the recorder never changes or swallows the host decision', async () => {
  const recorder = createDeniedRecorder({ denied: new DeniedRequestStore() })
  const allow = await recorder(execOf('bash', { command: 'ls' }), async () => ({ kind: 'allow' }))
  assert.deepEqual(allow, { kind: 'allow' })
  await assert.rejects(
    recorder(execOf('bash', { command: 'ls' }), async () => {
      throw new Error('downstream listener failed')
    }),
    /downstream listener failed/u,
  )
})

/* ------------------------------------------------------------------ */
/* Supervised sessions: title marker and delegated members              */
/* ------------------------------------------------------------------ */

test('a 【执行】 session title selects the hard refusals', () => {
  const { guard } = guardOf({ projections: titleProjections('【执行】S2 完全授权模式加固 (V0.6)') })
  const session = { id: 'session-exec', header: { cwd: '/repo' } }
  const reason = guard(execOf('bash', { command: 'gh pr merge 12 --merge' }, { session }))
  assert.match(reason, /gh pr merge` 被拒绝/u)
  assert.match(reason, /调度会话/u)
  assert.equal(guard(execOf('bash', { command: 'git status' }, { session })), undefined)
})

test('a session without the title marker keeps the full surface', () => {
  const { guard } = guardOf({ projections: titleProjections('S2 完全授权模式加固 (V0.6)') })
  const session = { id: 'session-plain', header: { cwd: '/repo' } }
  assert.equal(guard(execOf('bash', { command: 'gh pr merge 12 --merge' }, { session })), undefined)
})

test('a delegated member gets the hard refusals without a title', () => {
  const { guard } = guardOf({ schemas: () => [...VERIFY_ONLY_TOOLS, { name: 'write' }, { name: 'edit' }] })
  const reason = guard(execOf('bash', { command: 'git push --force origin agent/x' }, { session: memberSession() }))
  assert.match(reason, /强制推送/u)
  assert.match(reason, /调度会话|用户/u)
})

test('the hard refusals read the session cwd for the removal boundary', () => {
  const { guard } = guardOf({ projections: titleProjections('【执行】S2 x') })
  const session = { id: 'session-exec', header: { cwd: '/repo/worktree' } }
  assert.match(guard(execOf('bash', { command: 'rm -rf /tmp/outside' }, { session })), /工作目录以外/u)
  assert.equal(guard(execOf('bash', { command: 'rm -rf dist' }, { session })), undefined)
})

test('the file tools refuse the approval ledger and credential paths in a supervised session', () => {
  const { guard } = guardOf({ projections: titleProjections('【执行】S2 x') })
  const session = { id: 'session-exec', header: { cwd: '/repo' } }
  assert.match(guard(execOf('write', { file_path: '/repo/.dsh-cowork/gates/approvals.json' }, { session })), /approval/u)
  assert.match(guard(execOf('read', { file_path: '/repo/.env' }, { session })), /凭据/u)
})

test('a throwing title projection fails open and logs', () => {
  const messages = []
  const { guard } = guardOf({
    projections: {
      snapshot() {
        throw new Error('no projection service')
      },
    },
    log: (message) => messages.push(message),
  })
  const session = { id: 'session-exec', header: { cwd: '/repo' } }
  assert.equal(guard(execOf('bash', { command: 'gh pr merge 12 --merge' }, { session })), undefined)
  assert.ok(messages.some((message) => message.includes('session projection snapshot failed')))
})

test('the supervised switch disables the hard refusals only', () => {
  const { guard } = guardOf({
    projections: titleProjections('【执行】S2 x'),
    supervisedSessions: false,
  })
  const session = { id: 'session-exec', header: { cwd: '/repo' } }
  assert.equal(guard(execOf('bash', { command: 'gh pr merge 12 --merge' }, { session })), undefined)
  assert.match(guard(execOf('bash', { command: 'sleep 60' }, { session })), /sleep 等待/u)
})

test('a supervised member still gets the read-only rule for its own writes', () => {
  const { guard } = guardOf({
    projections: titleProjections('member'),
    schemas: () => VERIFY_ONLY_TOOLS,
  })
  const session = memberSession()
  assert.match(guard(execOf('bash', { command: 'git commit -m done' }, { session })), /只读\/verify-only 成员/u)
  assert.match(guard(execOf('bash', { command: 'gh pr merge 1' }, { session })), /gh pr merge` 被拒绝/u)
})

/* ------------------------------------------------------------------ */
/* Failure containment                                                  */
/* ------------------------------------------------------------------ */

test('an unreadable call fails open and logs', () => {
  const messages = []
  const { guard } = guardOf({ log: (message) => messages.push(message) })
  const broken = {
    get name() {
      throw new Error('name getter broke')
    },
    arguments: {},
    agent: { id: 'session-abc', session: { id: 'session-abc', header: {} } },
  }
  assert.equal(guard(broken), undefined)
  assert.match(messages[0], /execution guard failed: name getter broke/u)
})

test('a guard without a session still applies the stateless rules', () => {
  const { guard } = guardOf()
  assert.match(guard({ name: 'bash', arguments: { command: 'sleep 60' } }), /sleep 等待/u)
  assert.equal(guard({ name: 'bash', arguments: { command: 'git status' } }), undefined)
})
