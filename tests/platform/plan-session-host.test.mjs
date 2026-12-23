import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import '../support/ts-hook.mjs'

const { createPlanSessionHost } = await import('../../src/platform/plan-session-host.ts')

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function repository(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-session-host-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  git(dir, ['init', '-q', '-b', 'main'])
  git(dir, ['config', 'user.email', 'cowork-test@example.invalid'])
  git(dir, ['config', 'user.name', 'Cowork Test'])
  writeFileSync(join(dir, 'app.ts'), 'export const value = 1\n')
  git(dir, ['add', 'app.ts'])
  git(dir, ['commit', '-q', '-m', 'base'])
  return dir
}

function createHostDeps(options = {}) {
  const state = {
    handlers: [],
    events: [],
    prompts: [],
    renames: [],
    creates: [],
    archives: [],
    workspaces: new Map(),
    workspaceCreates: [],
    rows: [],
    promptResult: { accepted: true },
    createPreset: 'cowork-topic',
    queryEvents: [],
    queryError: null,
    updateQueueError: null,
    agent: undefined,
    master: null,
  }
  const deps = {
    repoPath: '',
    sessionController: {
      async list(request) {
        state.events.push(['list', request])
        if (options.listAsArray) return state.rows
        return { items: state.rows }
      },
      async create(request) {
        state.creates.push(request)
        return { sessionId: `session-${state.creates.length}`, agentPreset: state.createPreset }
      },
      async rename(request) {
        state.renames.push(request)
        return { title: request.title }
      },
      async prompt(request, signal) {
        state.prompts.push(request)
        state.promptSignal = signal
        return state.promptResult
      },
      async updateQueue(request) {
        state.events.push(['updateQueue', request])
        if (state.updateQueueError !== null) throw state.updateQueueError
        return { accepted: true }
      },
    },
    workspaceRegistry: {
      archivedSessionIds: [],
      async resolveByPath(path) {
        const id = state.workspaces.get(path)
        return id === undefined ? undefined : { id }
      },
      async create(path, title) {
        state.workspaceCreates.push({ path, title })
        const id = `workspace-${state.workspaceCreates.length}`
        state.workspaces.set(path, id)
        return { id }
      },
      async archiveSession(sessionId) {
        state.archives.push(sessionId)
      },
    },
    sessionQuery: options.noQuery
      ? undefined
      : {
          async load() {
            if (state.queryError !== null) throw state.queryError
            return { events: state.queryEvents }
          },
        },
    agents: options.noAgents ? undefined : { get: () => state.agent },
    masterSessionId: () => state.master,
    onSessionEvent(listener) {
      state.handlers.push(listener)
      return () => {
        const index = state.handlers.indexOf(listener)
        if (index >= 0) state.handlers.splice(index, 1)
      }
    },
    log: options.log,
    createRequestId: options.createRequestId,
  }
  const emit = (sessionId, event) => {
    for (const handler of [...state.handlers]) handler({ id: sessionId }, event)
  }
  return { deps, state, emit }
}

const callEvent = (callId, name, args, time = 1_700_000_000_000) => ({
  type: 'tool/call',
  time,
  data: { callId, name, arguments: JSON.stringify(args) },
})
const resultEvent = (callId, text, meta, time = 1_700_000_001_000) => ({
  type: 'tool/result',
  time,
  data: { message: { toolCallId: callId, content: [{ type: 'text', text }] }, ...(meta === undefined ? {} : { meta }) },
})

test('a shell call and its result fold into one recent tool call with output, exit code and fs paths', async (t) => {
  const repo = repository(t)
  const { deps, state, emit } = createHostDeps({ createRequestId: () => 'req-fixed' })
  deps.repoPath = repo
  const host = createPlanSessionHost(deps)
  const detach = host.attach()
  assert.equal(host.attach(), detach)

  emit('s1', callEvent('c1', 'bash', { command: 'npm run check:repo-rules', description: 'check' }))
  emit('s1', callEvent('c2', 'write', { file_path: 'src/a.ts' }))
  emit('s1', callEvent('c3', 'write', { file_path: 'src/b.ts' }, 1_700_000_000_500))
  emit('s1', resultEvent('c1', 'all good\n[exit code: 0]'))
  emit('s1', resultEvent('c2', 'wrote', { diffs: [{ path: 'src/a.ts' }, { path: join(repo, 'src/c.ts') }, { path: '/other/x.ts' }, { path: repo }, { path: '' }, {}] }))
  emit('s1', resultEvent('c3', 'long', { diffs: [{ path: join(repo, 'src', 'd.ts') }] }))
  // A duplicate callId replaces the earlier call; an unknown result is ignored.
  emit('s1', callEvent('c1', 'bash', { command: 'echo again' }, 1_700_000_000_900))
  emit('s1', resultEvent('outside', 'ignored'))
  emit('s1', { type: 'tool/result', time: 1_700_000_002_000, data: { message: { content: [] } } })
  emit('s1', resultEvent('c1', `tail-${'x'.repeat(700)}[exit code: 2]`))
  // bash has no fs diff metadata: a shell command that wrote a file is invisible here.
  emit('s1', callEvent('c7', 'bash', { command: 'echo hi > src/a.ts' }, 1_700_000_004_000))
  emit('s1', resultEvent('c7', 'wrote src/a.ts\n[exit code: 0]', undefined, 1_700_000_005_000))
  emit('s1', { type: 'tool/call', time: 1_700_000_000_000, data: { name: 'bash' } })
  emit('s1', { type: 'tool/call', time: 1_700_000_000_000, data: null })
  emit('s1', callEvent('c4', 'bash', { command: 42 }))
  emit('s1', { type: 'tool/call', time: 1_700_000_000_000, data: { callId: 'c5', name: 'bash', arguments: '{bad' } })
  emit('s1', { type: 'tool/call', time: Number.NaN, data: { callId: 'c6', name: 'read', arguments: '"text"' } })
  emit('s1', { type: 'tool/result', time: 1_700_000_003_000, data: { message: { toolCallId: 'c4', content: 'not-an-array' } } })
  emit('s1', { type: 'user/message', data: {} })
  emit('s1', { type: 'unknown' })

  const calls = await host.recentToolCalls('s1', 50)
  const again = calls.find((call) => call.command === 'echo again')
  assert.ok(again, 'the replaced bash call keeps its new command')
  assert.equal(again.exitCode, 2)
  assert.ok(again.output.length === 500)
  assert.equal(calls.find((call) => call.tool === 'write')?.command, null)
  assert.equal(calls.filter((call) => call.tool === 'bash').at(-1).command, null)
  const writes = calls.filter((call) => call.tool === 'write')
  assert.deepEqual(writes[0].writtenPaths, ['src/a.ts', 'src/c.ts'])
  assert.deepEqual(writes[1].writtenPaths, ['src/d.ts'])
  // forbid_path is narrowed to fs tools: bash writes carry no writtenPaths.
  assert.deepEqual(calls.find((call) => call.command === 'echo hi > src/a.ts')?.writtenPaths, [])
  assert.equal((await host.recentToolCalls('s1', 0)).length, 0)
  assert.equal((await host.recentToolCalls('s1', 2)).length, 2)
  detach()
  detach()
  assert.equal(state.handlers.length, 0)
})

test('a cold session seeds recent tool calls from sessionQuery without inventing a last event time', async () => {
  const { deps, state } = createHostDeps()
  deps.repoPath = '/repo'
  state.queryEvents = [
    callEvent('c1', 'bash', { command: 'cat .env' }),
    resultEvent('c1', 'secret?\n[exit code: 0]'),
    { type: 'tool/call', time: 1_700_000_000_000, data: { callId: 'c2', name: 'bash', arguments: '{bad' } },
    resultEvent('c2', 'no marker'),
  ]
  state.queryError = null
  state.rows = [{ sessionId: 'cold', running: false, agentAvailable: false }]
  const host = createPlanSessionHost(deps)
  const calls = await host.recentToolCalls('cold', 5)
  assert.deepEqual(calls.map((call) => [call.tool, call.exitCode]), [['bash', 0], ['bash', null]])
  const listed = await host.listSessions()
  assert.equal(listed[0].lastEventAt, null)
  assert.equal(listed[0].running, false)
  assert.equal(listed[0].queuedMessageIds.length, 0)
  assert.equal(listed[0].contextTokens, null)
  assert.equal(listed[0].contextWindow, null)
  assert.equal(listed[0].totalTokens, null)
  assert.equal(listed[0].pendingApprovalSince, null)
  // A second read does not seed again.
  state.queryEvents = []
  assert.equal((await host.recentToolCalls('cold', 5)).length, 2)
})

test('a failed cold seed is logged and leaves an empty call list', async () => {
  const logs = []
  const { deps, state } = createHostDeps({ log: (message) => logs.push(message) })
  deps.repoPath = '/repo'
  state.queryError = new Error('no persistence')
  const host = createPlanSessionHost(deps)
  assert.deepEqual(await host.recentToolCalls('broken', 5), [])
  assert.match(logs[0], /could not seed/)
})

test('listSessions maps archived, context, token totals and observed event time', async () => {
  const { deps, state, emit } = createHostDeps({ listAsArray: true })
  deps.repoPath = '/repo'
  deps.workspaceRegistry.archivedSessionIds = ['archived']
  state.rows = [
    {
      sessionId: 's1',
      running: true,
      projections: {
        values: {
          contextPressure: { projectedTokens: 1200, pressureTokens: 1000, contextWindow: 200000 },
          tokenUsage: { uncachedInputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 3 },
        },
      },
    },
    {
      sessionId: 'archived',
      running: false,
      projections: { values: { contextPressure: { pressureTokens: 50 }, tokenUsage: {} } },
    },
    { sessionId: 'plain' },
  ]
  const host = createPlanSessionHost(deps)
  host.attach()
  emit('s1', { type: 'turn/end', time: 1_700_000_010_000 })
  const listed = await host.listSessions()
  assert.deepEqual(listed.map((row) => row.sessionId), ['s1', 'archived', 'plain'])
  assert.equal(listed[0].lastEventAt, new Date(1_700_000_010_000).toISOString())
  assert.equal(listed[0].contextTokens, 1200)
  assert.equal(listed[0].contextWindow, 200000)
  assert.equal(listed[0].totalTokens, 20)
  assert.equal(listed[1].archived, true)
  assert.equal(listed[1].contextTokens, 50)
  assert.equal(listed[1].totalTokens, null)
  assert.equal(listed[2].contextTokens, null)
})

test('listSessions returns the pending approval and folds asked, decided and request command lookup', async () => {
  const { deps, state, emit } = createHostDeps()
  deps.repoPath = '/repo'
  state.rows = [{ sessionId: 's1' }]
  const host = createPlanSessionHost(deps)
  host.attach()
  emit('s1', callEvent('call-1', 'bash', { command: 'rm -rf build' }))
  emit('s1', { type: 'approval/asked', time: 1_700_000_020_000, data: { id: 'a1', toolName: 'bash', callId: 'call-1' } })
  emit('s1', { type: 'approval/asked', time: 1_700_000_021_000, data: { id: 'a2', toolName: 'write' } })
  emit('s1', { type: 'approval/asked', time: 1_700_000_022_000, data: {} })
  emit('s1', { type: 'approval/asked', time: 1_700_000_022_000, data: { id: 'a3' } })
  emit('s1', { type: 'approval/asked', time: 1_700_000_023_000, data: { id: 'a4', toolName: 'bash', callId: 'missing' } })
  let listed = await host.listSessions()
  assert.equal(listed[0].pendingApprovalSince, new Date(1_700_000_020_000).toISOString())
  assert.deepEqual(listed[0].pendingApproval, { requestId: 'a1', tool: 'bash', command: 'rm -rf build' })
  emit('s1', { type: 'approval/decided', time: 1_700_000_024_000, data: { id: 'a1' } })
  emit('s1', { type: 'approval/decided', time: 1_700_000_024_000, data: {} })
  listed = await host.listSessions()
  assert.equal(listed[0].pendingApprovalSince, new Date(1_700_000_021_000).toISOString())
  assert.deepEqual(listed[0].pendingApproval, { requestId: 'a2', tool: 'write', command: null })
})

test('an event listener failure is logged and does not break other listeners', async () => {
  const logs = []
  const { deps, state, emit } = createHostDeps({ log: (message) => logs.push(message) })
  deps.repoPath = '/repo'
  const host = createPlanSessionHost(deps)
  host.attach()
  emit('s1', { type: 'tool/call', get time() { throw new Error('bad event') }, data: {} })
  assert.match(logs[0], /fold failed/)
})

test('a topic session gets one clone and workspace, then a native session in it', async (t) => {
  const repo = repository(t)
  const { deps, state } = createHostDeps()
  deps.repoPath = repo
  const host = createPlanSessionHost(deps)
  const sessionId = await host.createTopicSession({ topicId: 'topic-a', title: 'Topic A', seed: 'start work' })
  assert.equal(sessionId, 'session-1')
  assert.equal(state.workspaceCreates.length, 1)
  assert.equal(state.workspaceCreates[0].path, join(repo, '.dsh-cowork', 'topics', 'topic-a'))
  assert.equal(state.creates[0].agentPreset, 'cowork-topic')
  assert.equal(state.renames[0].title, 'Topic A')
  assert.equal(state.prompts[0].content[0].text, 'start work')
  assert.equal(state.prompts[0].mode, 'queue')
  assert.equal(git(join(repo, '.dsh-cowork', 'topics', 'topic-a'), ['rev-parse', '--abbrev-ref', 'HEAD']), 'cowork/topic-topic-a')

  // Rotating the same topic reuses the clone and workspace and an empty seed queues nothing.
  const rotated = await host.createTopicSession({ topicId: 'topic-a', title: 'Topic A again', seed: '  ' })
  assert.equal(rotated, 'session-2')
  assert.equal(state.workspaceCreates.length, 1)
  assert.equal(state.prompts.length, 1)

  state.createPreset = 'cowork-master'
  await assert.rejects(
    () => host.createTopicSession({ topicId: 'topic-b', title: 'Topic B', seed: 'x' }),
    /did not mount preset/,
  )

  await assert.rejects(
    () => host.createTopicSession({ topicId: '../evil', title: 'Bad', seed: 'x' }),
    /cannot create the topic clone/,
  )
})

test('prompt returns the request id and throws when the host refuses admission', async () => {
  const { deps, state } = createHostDeps({ createRequestId: () => 'req-1' })
  deps.repoPath = '/repo'
  const host = createPlanSessionHost(deps)
  assert.equal(await host.prompt({ sessionId: 's1', text: 'hello', mode: 'steer' }), 'req-1')
  assert.deepEqual(state.prompts[0], {
    requestId: 'req-1',
    sessionId: 's1',
    mode: 'steer',
    content: [{ type: 'text', text: 'hello' }],
  })
  // The installed host controller calls signal.throwIfAborted() on admission.
  assert.ok(state.promptSignal instanceof AbortSignal)
  assert.equal(state.promptSignal.aborted, false)
  state.promptResult = { accepted: false }
  await assert.rejects(() => host.prompt({ sessionId: 's1', text: 'hello', mode: 'queue' }), /did not accept/)
})

test('retract removes a pending queued message and returns false when it was consumed or unavailable', async () => {
  const { deps, state } = createHostDeps()
  deps.repoPath = '/repo'
  const host = createPlanSessionHost(deps)
  assert.equal(await host.retract({ sessionId: 's1', hostMessageId: 'req-1' }), false)

  state.queryEvents = [
    {
      type: 'agent/inbox/spliced',
      data: {
        inserted: [
          { id: 'msg-1', source: { kind: 'user', rpcId: 'req-1' } },
          { id: 'msg-2', source: { kind: 'user', rpcId: 'other' } },
          { source: {} },
        ],
      },
    },
    { type: 'agent/inbox/spliced', data: { inserted: 'bad' } },
    { type: 'user/message', data: { id: 'msg-other' } },
  ]
  assert.equal(await host.retract({ sessionId: 's1', hostMessageId: 'req-1' }), true)
  assert.deepEqual(state.events.at(-1), ['updateQueue', { sessionId: 's1', itemId: 'msg-1', action: { kind: 'remove' } }])

  state.queryEvents = [
    { type: 'agent/inbox/spliced', data: { inserted: [{ id: 'msg-1', source: { kind: 'user', rpcId: 'req-1' } }] } },
    { type: 'user/message', data: { id: 'msg-1' } },
  ]
  assert.equal(await host.retract({ sessionId: 's1', hostMessageId: 'req-1' }), false)

  state.updateQueueError = new Error('queue item gone')
  state.queryEvents = [
    { type: 'agent/inbox/spliced', data: { inserted: [{ id: 'msg-3', source: { kind: 'user', rpcId: 'req-2' } }] } },
  ]
  assert.equal(await host.retract({ sessionId: 's1', hostMessageId: 'req-2' }), false)

  state.queryError = new Error('cold read failed')
  const logs = []
  const second = createPlanSessionHost({ ...deps, log: (message) => logs.push(message), sessionQuery: deps.sessionQuery })
  assert.equal(await second.retract({ sessionId: 's1', hostMessageId: 'req-3' }), false)
  assert.match(logs[0], /could not read session/)

  const noQuery = createPlanSessionHost({ ...deps, sessionQuery: undefined })
  assert.equal(await noQuery.retract({ sessionId: 's1', hostMessageId: 'req-4' }), false)
})

test('injectIntoMaster is silent and best-effort; wakeMaster prompts the bound master', async () => {
  const { deps, state } = createHostDeps({ noAgents: true })
  deps.repoPath = '/repo'
  const host = createPlanSessionHost(deps)
  await host.injectIntoMaster('ignored without master')
  await host.wakeMaster('never')
    .then(() => assert.fail('wakeMaster should require a master'))
    .catch((error) => assert.match(error.message, /no master session/))

  const injected = []
  state.master = 'master-1'
  state.agent = undefined
  deps.agents = { get: () => state.agent }
  const withAgent = createPlanSessionHost(deps)
  await withAgent.injectIntoMaster('not delivered')
  state.agent = {}
  await withAgent.injectIntoMaster('not delivered')
  state.agent = { inject: (message) => injected.push(message) }
  await withAgent.injectIntoMaster('hello')
  assert.equal(injected.length, 1)
  assert.equal(injected[0].role, 'user')
  assert.equal(injected[0].content[0].text, 'hello')
  assert.equal(injected[0].source.kind, 'user')

  await withAgent.prompt({ sessionId: 's1', text: 'x', mode: 'queue' })
  state.prompts.length = 0
  await withAgent.wakeMaster('wake up')
  assert.equal(state.prompts[0].sessionId, 'master-1')
  assert.equal(state.prompts[0].content[0].text, 'wake up')
  await withAgent.archiveSession('s1')
  assert.deepEqual(state.archives, ['s1'])
})
