import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import '../support/ts-hook.mjs'

const { createMemoryPorts, MemoryMergeHost } = await import('../../tests/fixtures/plan-memory.mjs')
const { FakeTopicDirectory } = await import('../../tests/fixtures/plan-topics.mjs')
const { createPlanStore } = await import('../../src/domains/plan/index.ts')
const { createPlanPanelPublisher } = await import('../../src/platform/plan-publisher.ts')
const { createPlanTaskBranches } = await import('../../src/platform/plan-topics.ts')
const {
  createHostPlanRuntime,
  createPlanRuntime,
  createProjectMasterResolver,
  mountPlanRuntime,
  PLAN_RUNTIME_SERVICE,
} = await import('../../src/platform/plan-runtime.ts')
const { ProjectStore } = await import('../../src/store/project-store.ts')
const { NOW, contract } = await import('../../tests/fixtures/plan-builders.mjs')

function draft(overrides = {}) {
  const { policiesRev: _policiesRev, ...taskContract } = contract({
    inScope: ['src/a.ts'],
    reviewPolicy: 'independent',
    ...(overrides.contract ?? {}),
  })
  return {
    goal: 'ship the runtime',
    features: [{ featureId: 'F1', title: 'Feature One', dependsOn: [], ownedScope: ['src/'] }],
    tasks: [{ taskId: 'T1', featureId: 'F1', title: 'Task One', dependsOn: [], contract: taskContract }],
  }
}

function memoryRuntime(options = {}) {
  const memory = createMemoryPorts(NOW)
  const publisher = createPlanPanelPublisher()
  const ports = { ...memory, publisher }
  let planSeq = 0
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => `plan-${++planSeq}` })
  let next = 0
  const newId = () => `id-${++next}`
  const branches = options.branches ?? createPlanTaskBranches({ kv: memory.kv, repoPath: '/repo' })
  const topics = new FakeTopicDirectory()
  const mergeHost = new MemoryMergeHost()
  const logs = []
  const runtime = createPlanRuntime({
    projectId: 'proj',
    repoPath: '/repo',
    ports,
    store,
    topics,
    mergeHost,
    branches,
    resolveMasterSessionId: async () => (options.noMaster === true ? null : 'master-1'),
    newId,
    requiredGates: options.requiredGates ?? [],
    log: (message) => logs.push(message),
    ...(options.attach === undefined ? {} : { attachSessionEvents: options.attach }),
  })
  return { memory, publisher, ports, store, topics, mergeHost, branches, runtime, logs }
}

test('the runtime imports and approves a plan, dispatches, reports, reviews and merges', async () => {
  const { ports, publisher, runtime, branches, logs } = memoryRuntime()
  const imported = await runtime.importPlan({ draft: draft() })
  assert.ok(imported.planId !== null)
  assert.deepEqual(imported.issues, [])
  await runtime.approvePlan(imported.planId)
  assert.equal((await runtime.view()).plans[0].status, 'active')

  const frames = []
  const unsubscribe = publisher.subscribe('proj', (event) => frames.push(event))
  const round = await runtime.runRound()
  assert.equal(round.dispatched.length, 1)
  const { taskId, topicId, sessionId, assignmentId } = round.dispatched[0]
  assert.equal(taskId, 'T1')
  assert.deepEqual(await branches.get('T1'), {
    topicId,
    path: `/repo/.dsh-cowork/topics/${topicId}`,
    branch: `cowork/topic-${topicId}`,
  })
  assert.ok(assignmentId !== '')

  const reported = await runtime.report(
    { topicId, sessionId },
    {
      kind: 'done',
      taskId: 'T1',
      planRev: 1,
      body: 'finished',
      handoff: {
        summary: 'finished',
        head: 'h1',
        changedPaths: ['src/a.ts'],
        commands: [{ command: 'npm run check:repo-rules', exitCode: 0 }],
        openQuestions: [],
        outputs: [],
      },
    },
  )
  assert.equal(reported.ok, true)
  await runtime.recordReview('T1', 'pass', 'looks good')
  const outcome = await runtime.merge('T1')
  assert.deepEqual(outcome, { status: 'merged', commit: 'merge-1' })
  const view = await runtime.view()
  assert.equal(view.tasks.find((task) => task.taskId === 'T1').status, 'done')
  assert.ok(view.events.length > 0)
  assert.ok(frames.some((frame) => frame.type === 'event'))
  unsubscribe()

  assert.deepEqual(await runtime.merge('missing-task'), { status: 'refused', reason: 'no task is recorded for missing-task' })
  await assert.rejects(() => runtime.resolveInbox({ itemId: 'missing', actionId: 'open' }), /收件箱条目不存在/)
  assert.equal(logs.length, 0)
})

test('approvePlan accepts a draft and an approved plan and rejects other states', async () => {
  const { runtime, store } = memoryRuntime()
  const first = await runtime.importPlan({ draft: draft() })
  await runtime.approvePlan(first.planId)
  await assert.rejects(() => runtime.approvePlan(first.planId), /only a draft or approved plan/)

  const secondDraft = structuredClone(draft())
  secondDraft.goal = 'second'
  secondDraft.features[0].featureId = 'F2'
  secondDraft.tasks[0].taskId = 'T2'
  secondDraft.tasks[0].featureId = 'F2'
  const second = await runtime.importPlan({ draft: secondDraft })
  await store.setPlanStatus(second.planId, 'approved', 'approved')
  await runtime.approvePlan(second.planId)
  assert.equal((await store.snapshot()).plans.get(second.planId).status, 'active')

  await assert.rejects(() => runtime.approvePlan('unknown'), /unknown plan: unknown/)
})

test('runRound refuses without a master and reports do not invent one', async () => {
  const { runtime } = memoryRuntime({ noMaster: true })
  const imported = await runtime.importPlan({ draft: draft() })
  await assert.rejects(() => runtime.runRound(), /no master session is bound/)
  assert.ok(imported.planId !== null)
})

test('tick records the last tick, publishes the runtime view and uses the now override', async () => {
  const { memory, publisher, runtime } = memoryRuntime()
  const imported = await runtime.importPlan({ draft: draft() })
  await runtime.approvePlan(imported.planId)
  const frames = []
  publisher.subscribe('proj', (event) => frames.push(event))

  const first = await runtime.tick()
  assert.equal(first.dryRun, true)
  assert.equal(first.resumed, true)
  assert.equal(first.runtime.at, memory.clock.now())
  assert.equal(frames.filter((frame) => frame.type === 'runtime').length, 1)
  assert.equal(await memory.kv.get('plan.lastTickAt'), memory.clock.now())

  const future = new Date(Date.parse(NOW) + 10_000).toISOString()
  const second = await runtime.tick({ now: future })
  assert.equal(second.dryRun, false)
  assert.equal(second.resumed, false)
  assert.equal(second.runtime.at, future)
  assert.equal(await memory.kv.get('plan.lastTickAt'), future)
  await runtime.tick({ dryRun: true })
  assert.equal(frames.filter((frame) => frame.type === 'runtime').length, 1)
})

test('start attaches the session fold and events, registers one ticker and releases everything once', async () => {
  let attached = 0
  let detached = 0
  const { memory, runtime } = memoryRuntime({
    attach: () => {
      attached += 1
      return () => {
        detached += 1
      }
    },
  })
  const promise = runtime.start()
  assert.equal(runtime.start(), promise)
  const stop = await promise
  assert.equal(attached, 1)
  await memory.ticker.tick()
  stop()
  stop()
  assert.equal(detached, 1)
  assert.equal(await runtime.listSessions().then((rows) => rows.length), 0)
})

test('a branch record failure on a live dispatch is logged, not thrown', async () => {
  const failing = {
    record: async () => {
      throw new Error('kv is down')
    },
    get: async () => undefined,
  }
  const { memory, runtime, logs } = memoryRuntime({ branches: failing })
  const stop = await runtime.start()
  await memory.events.append([
    {
      at: NOW,
      projectId: 'proj',
      type: 'assignment.reserved',
      actor: 'plugin',
      payload: {
        assignment: {
          assignmentId: 'A1',
          taskId: 'T1',
          topicId: null,
          sessionId: null,
          documentId: null,
          state: 'reserved',
          lockedPaths: [],
          reservedAt: NOW,
          dispatchedAt: null,
          startedAt: null,
          leaseUntil: NOW,
          deadlines: { dispatchToStartMinutes: 5, heartbeatMinutes: 15, startToDoneMinutes: 180, reportGraceMinutes: 10 },
          lastProgressAt: null,
          stalls: 0,
          resets: 0,
          tokensAtStart: null,
          tokensAtEnd: null,
          releasedAt: null,
        },
      },
    },
    {
      at: NOW,
      projectId: 'proj',
      type: 'assignment.dispatched',
      actor: 'plugin',
      payload: { assignmentId: 'A1', topicId: 'topic-1', sessionId: 'S1', route: 'create', sessionTokens: null },
    },
  ])
  await new Promise((resolve) => setImmediate(resolve))
  stop()
  assert.match(logs[0], /could not record the branch for a dispatched task: kv is down/)
})

function hostFixture(t, options = {}) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-plan-runtime-')))
  mkdirSync(join(repo, 'src'), { recursive: true })
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const listeners = []
  const intervals = []
  const logs = []
  let sessionEventCalls = 0
  let next = 0
  const deps = {
    repoPath: repo,
    projectId: 'proj',
    sessionController: {
      async list() {
        return { items: [] }
      },
      async create() {
        return { sessionId: 'session-1', agentPreset: 'cowork-topic' }
      },
      async rename(request) {
        return { title: request.title }
      },
      async prompt() {
        return { accepted: true }
      },
      async updateQueue() {
        return { accepted: true }
      },
    },
    workspaceRegistry: {
      archivedSessionIds: [],
      async resolveByPath() {
        return undefined
      },
      async create() {
        return { id: 'ws-1' }
      },
      async archiveSession() {},
    },
    sessionQuery: { async load() { return { events: [] } } },
    agents: { get: () => undefined },
    schedule: {
      async create() {
        return { id: 'sched-1' }
      },
      async delete() {
        return { id: 'sched-1', deleted: true }
      },
    },
    interval(callback, delayMs) {
      const entry = { callback, delayMs, stopped: false }
      intervals.push(entry)
      return () => {
        entry.stopped = true
      }
    },
    onSessionEvent(listener) {
      sessionEventCalls += 1
      listeners.push(listener)
      return () => {
        const index = listeners.indexOf(listener)
        if (index >= 0) listeners.splice(index, 1)
      }
    },
    resolveMasterSessionId: async () => 'master-1',
    newId: () => `id-${++next}`,
    ...(options.noQuery === true ? { sessionQuery: undefined } : {}),
    ...(options.noAgents === true ? { agents: undefined } : {}),
    ...(options.noSchedule === true ? { schedule: undefined } : {}),
    log: (message) => logs.push(message),
  }
  return { repo, deps, listeners, intervals, logs, sessionEventCalls: () => sessionEventCalls }
}

test('the host assembly builds the runtime over real file stores and host ports', async (t) => {
  const { repo, deps, listeners, intervals } = hostFixture(t)
  const runtime = createHostPlanRuntime(deps)
  assert.equal(runtime.projectId, 'proj')
  assert.equal(typeof runtime.publisher.subscribe, 'function')
  assert.deepEqual(await runtime.listSessions(), [])
  const imported = await runtime.importPlan({ draft: draft() })
  assert.ok(imported.planId !== null)
  const view = await runtime.view()
  assert.equal(view.plans.length, 1)
  await assert.rejects(
    () => runtime.report({ topicId: 'topic-1', sessionId: 'session-1' }, {
      kind: 'progress',
      taskId: 'missing',
      planRev: 1,
      body: 'status',
    }),
    /任务不存在/,
  )
  const stop = await runtime.start()
  assert.equal(listeners.length, 1)
  assert.equal(intervals.length, 1)
  assert.equal(intervals[0].delayMs, 60_000)
  stop()
  stop()
  assert.equal(listeners.length, 0)
  assert.equal(intervals[0].stopped, true)
  assert.match(repo, /cowork-plan-runtime-/)
})

test('the host assembly tolerates a host without optional services', async (t) => {
  const { deps } = hostFixture(t, { noQuery: true, noAgents: true, noSchedule: true })
  const runtime = createHostPlanRuntime({ ...deps, newId: undefined })
  const imported = await runtime.importPlan({ draft: draft() })
  assert.ok(imported.planId !== null)
  assert.equal((await runtime.listSessions()).length, 0)
})

test('the project master resolver reads the index and treats a missing index as unbound', async (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-plan-master-')))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const logs = []
  const resolver = createProjectMasterResolver({ repoPath: repo, log: (message) => logs.push(message) })
  assert.equal(await resolver(), null)
  assert.match(logs[0], /could not read the project index/)
  await new ProjectStore({ repoPath: repo, clock: () => new Date() }).initIndex('master-x')
  assert.equal(await resolver(), 'master-x')
})

test('mountPlanRuntime reads the host timer service without requiring it in inject', async (t) => {
  for (const serviceName of ['timer', 'std:timer']) {
    await t.test(serviceName, async (t) => {
      const repo = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-plan-mount-')))
      t.after(() => rmSync(repo, { recursive: true, force: true }))
      const effects = []
      const provided = new Map()
      const listeners = []
      const intervals = []
      const ctx = {
        get(name) {
          return name === serviceName
            ? {
                interval(callback, delayMs) {
                  const entry = { callback, delayMs, stopped: false }
                  intervals.push(entry)
                  return () => {
                    entry.stopped = true
                  }
                },
              }
            : undefined
        },
        effect(callback, label) {
          effects.push({ label, disposer: callback() })
          return () => {}
        },
        provide(name, value) {
          provided.set(name, value)
          return () => {
            provided.delete(name)
          }
        },
        on(name, handler) {
          const entry = { name, handler }
          listeners.push(entry)
          return () => {
            const index = listeners.indexOf(entry)
            if (index >= 0) listeners.splice(index, 1)
          }
        },
        get interval() {
          throw new Error('cannot get property "interval" without inject')
        },
      }
      mountPlanRuntime(ctx, {
        enabled: true,
        repoPath: repo,
        sessionController: {},
        workspaceRegistry: {},
        log: () => {},
      })
      assert.equal(effects.length, 1)
      assert.equal(effects[0].label, 'dsh-cowork: plan runtime')
      const dispose = await effects[0].disposer
      assert.equal(provided.has('coworkPlanRuntime'), true)
      assert.equal(intervals.length, 1)
      assert.equal(intervals[0].delayMs, 60_000)
      assert.equal(listeners.length, 1)
      assert.equal(listeners[0].name, 'session/event')
      await dispose()
      assert.equal(provided.has('coworkPlanRuntime'), false)
      assert.equal(intervals[0].stopped, true)
      assert.equal(listeners.length, 0)
    })
  }
})

test('mountPlanRuntime warns instead of mounting when the host timer cannot be read', () => {
  const logs = []
  const effects = []
  const ctx = {
    get: () => undefined,
    effect() {
      effects.push(1)
    },
    get interval() {
      throw new Error('cannot get property "interval" without inject')
    },
  }
  mountPlanRuntime(ctx, {
    enabled: true,
    repoPath: '/tmp/cowork-plan-no-timer',
    sessionController: {},
    workspaceRegistry: {},
    log: (message) => logs.push(message),
  })
  assert.match(logs[0], /host exposes no interval timer/)
  assert.equal(effects.length, 0)
})

test('the runtime service name is stable for the host probe and later steps', () => {
  assert.equal(PLAN_RUNTIME_SERVICE, 'coworkPlanRuntime')
  assert.equal(typeof createHash, 'function')
})
