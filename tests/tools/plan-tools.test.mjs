import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * The five plan-layer tool wrappers (V0.7 L8): the runtime bridge in
 * `src/platform/plan-tools.ts`, the `cowork_plan`/`cowork_plan_submit`
 * argument parsing, and the tool wrappers for task reporting, messaging, and
 * document work.
 *
 * The bridge runs against the real L4-L7 runtime over the in-memory ports
 * fixture; the tool-definition tests use a recording PlanToolRuntime so the
 * exact protocol params each wrapper forwards are pinned.
 */
const { createMemoryPorts, MemoryMergeHost } = await import('../fixtures/plan-memory.mjs')
const { FakeTopicDirectory } = await import('../fixtures/plan-topics.mjs')
const { plan: planFixture, feature, task: taskFixture, contract, NOW } = await import('../fixtures/plan-builders.mjs')
const { createPlanStore } = await import('../../src/domains/plan/index.ts')
const { TaskReportError } = await import('../../src/domains/plan/errors.ts')
const { anchorFromRange } = await import('../../src/domains/document/index.ts')
const { createPlanPanelPublisher } = await import('../../src/platform/plan-publisher.ts')
const { createPlanTaskBranches } = await import('../../src/platform/plan-topics.ts')
const { createPlanRuntime } = await import('../../src/platform/plan-runtime.ts')
const {
  createPlanToolRuntime,
  PlanToolError,
  assignmentSessionForTask,
  resolveDocumentSession,
} = await import('../../src/platform/plan-tools.ts')
const { parsePlanParams, parseSubmitParams, registerPlanTools } = await import('../../src/tools/plan.ts')
const { registerTaskTools } = await import('../../src/tools/task.ts')
const { registerMessageTools } = await import('../../src/tools/message.ts')
const { registerDocumentTools } = await import('../../src/tools/document.ts')
const { ERROR_CODES, PLAN_TOOL_ERROR_CODES } = await import('../../src/platform/tool-model.ts')
const { MESSAGE_BODY_MAX_CHARS, VERBATIM_USER_MARK } = await import('../../src/protocol/index.ts')

const MASTER_CALLER = { role: 'master', sessionId: 'S-master', delegationDepth: 0, topicId: null }
const PLANNER_CALLER = { role: 'subagent', sessionId: 'S-planner', delegationDepth: 1, topicId: null }
const TOPIC_CALLER = { role: 'topic', sessionId: 'S-topic', delegationDepth: 0, topicId: 'topic-a' }

const masterExec = (id = 'S-master') => ({
  agent: { id, session: { header: { agentPreset: 'cowork-master', cwd: '/repo' } } },
})
const topicExec = (id = 'S-topic') => ({
  agent: { id, session: { header: { agentPreset: 'cowork-topic', cwd: '/repo' } } },
})
const plannerExec = (id = 'S-planner') => ({
  agent: { id, session: { header: { origin: 'subagent', delegationDepth: 1, cwd: '/repo' } } },
})

function draft(goal = 'ship it') {
  const { policiesRev: _policiesRev, ...taskContract } = contract({
    inScope: ['src/a.ts'],
    reviewPolicy: 'independent',
  })
  return {
    goal,
    features: [{ featureId: 'F1', title: 'Feature One', dependsOn: [], ownedScope: ['src/'] }],
    tasks: [{ taskId: 'T1', featureId: 'F1', title: 'Task One', dependsOn: [], contract: taskContract }],
  }
}

function memoryRuntime(options = {}) {
  const memory = createMemoryPorts(NOW)
  const publisher = createPlanPanelPublisher()
  const ports = { ...memory, publisher }
  let planSeq = 0
  const store = createPlanStore('proj', ports, {
    pathExists: options.pathExists ?? (() => true),
    newPlanId: () => `plan-${++planSeq}`,
  })
  let next = 0
  const newId = () => `id-${++next}`
  const topics = new FakeTopicDirectory()
  const mergeHost = new MemoryMergeHost()
  const repoPath = options.repoPath ?? '/repo'
  const branches = createPlanTaskBranches({ kv: memory.kv, repoPath })
  const runtime = createPlanRuntime({
    projectId: 'proj',
    repoPath,
    ports,
    store,
    topics,
    mergeHost,
    branches,
    resolveMasterSessionId: async () => 'master-1',
    newId,
  })
  return { memory, publisher, ports, store, topics, runtime }
}

async function dispatch(runtime) {
  const imported = await runtime.importPlan({ draft: draft() })
  await runtime.approvePlan(imported.planId)
  const round = await runtime.runRound()
  assert.equal(round.dispatched.length, 1)
  return round.dispatched[0]
}

test('createPlanToolRuntime bridges propose and plan submit through the mounted runtime', async () => {
  const { runtime } = memoryRuntime()
  const tools = createPlanToolRuntime(runtime)
  const proposed = await tools.plan(MASTER_CALLER, { action: 'propose', goal: 'ship it' })
  assert.equal(proposed.ok, true)
  assert.equal(typeof proposed.planId, 'string')
  assert.match(proposed.plannerBrief ?? '', /ship it/)

  const submitted = await tools.planSubmit(PLANNER_CALLER, {
    kind: 'plan',
    planId: proposed.planId,
    draft: draft('ship it'),
  })
  assert.equal(submitted.ok, true)
  assert.equal(submitted.planId, proposed.planId)

  const status = await tools.plan(MASTER_CALLER, { action: 'status' })
  assert.equal(status.ok, true)
})

test('planSubmit validates a patch against paths that exist in the repository', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'cowork-l8-plan-'))
  try {
    mkdirSync(join(repo, 'src'))
    writeFileSync(join(repo, 'src', 'a.ts'), 'export {}\n')
    const { runtime } = memoryRuntime({
      repoPath: repo,
      pathExists: (path) => existsSync(join(repo, path)),
    })
    const tools = createPlanToolRuntime(runtime)
    const imported = await tools.plan(MASTER_CALLER, {
      action: 'import',
      draft: draft(),
      sourceRef: 'notes/plan.md',
    })
    assert.equal(imported.ok, true)
    assert.equal(imported.planId, 'plan-1')

    const addedTask = { ...draft().tasks[0], taskId: 'T2', title: 'Task Two' }
    const patch = {
      planId: imported.planId,
      baseRev: 1,
      reason: 'add a follow-up task',
      ops: [{ op: 'add', tasks: [addedTask] }],
    }
    const result = await tools.planSubmit(PLANNER_CALLER, { kind: 'patch', patch })
    assert.equal(result.ok, true)
    assert.equal(result.planId, imported.planId)
    const events = await runtime.ports.events.read()
    assert.equal(events.some((event) => event.type === 'plan.patch_proposed' || event.type === 'plan.patched'), true)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('topicIdForSession prefers the live assignment mapping and falls back to topic profiles', async () => {
  const { runtime, topics } = memoryRuntime()
  const tools = createPlanToolRuntime(runtime)
  const dispatched = await dispatch(runtime)
  assert.equal(await tools.topicIdForSession(dispatched.sessionId), dispatched.topicId)

  const topicId = await topics.create({ title: 'Fallback topic', scope: 'fallback', ownedPaths: [] })
  await topics.bindSession(topicId, 'session-fallback')
  assert.equal(await tools.topicIdForSession('session-fallback'), topicId)
  assert.equal(await tools.topicIdForSession('session-unknown'), null)
})

test('assignmentSessionForTask ignores released and sessionless assignments; resolveDocumentSession follows the task', async () => {
  const snapshot = {
    assignments: new Map([
      ['a-released', { taskId: 'T1', state: 'released', sessionId: 's-old' }],
      ['a-no-session', { taskId: 'T1', state: 'running', sessionId: null }],
      ['a-live', { taskId: 'T1', state: 'running', sessionId: 's-live' }],
    ]),
  }
  assert.equal(assignmentSessionForTask(snapshot, 'T1'), 's-live')
  assert.equal(assignmentSessionForTask(snapshot, 'T2'), null)
  assert.equal(
    assignmentSessionForTask({ assignments: new Map([['r', { taskId: 'T1', state: 'released', sessionId: 's' }]]) }, 'T1'),
    null,
  )

  const fakeRuntime = { store: { snapshot: async () => snapshot } }
  assert.equal(await resolveDocumentSession(fakeRuntime, { taskId: null }), null)
  assert.equal(await resolveDocumentSession(fakeRuntime, { taskId: 'T1' }), 's-live')
  assert.equal(await resolveDocumentSession(fakeRuntime, { taskId: 'T9' }), null)
})

test('taskReport rejects callers without a topic binding and forwards live reports', async () => {
  const { runtime } = memoryRuntime()
  const tools = createPlanToolRuntime(runtime)
  const report = { kind: 'progress', taskId: 'T1', planRev: 1, body: 'halfway' }

  await assert.rejects(
    tools.taskReport(MASTER_CALLER, report),
    (error) => error instanceof PlanToolError && error.code === PLAN_TOOL_ERROR_CODES.taskNotAssigned,
  )
  await assert.rejects(
    tools.taskReport({ ...TOPIC_CALLER, topicId: null }, report),
    (error) => error instanceof PlanToolError && error.code === PLAN_TOOL_ERROR_CODES.taskNotAssigned,
  )

  const dispatched = await dispatch(runtime)
  const result = await tools.taskReport(
    { role: 'topic', sessionId: dispatched.sessionId, delegationDepth: 0, topicId: dispatched.topicId },
    report,
  )
  assert.equal(result.ok, true)
})

test('message validates the caller, kind, body, task, and live assignment', async () => {
  const { runtime } = memoryRuntime()
  const imported = await runtime.importPlan({ draft: draft() })
  assert.ok(imported.planId !== null)
  const tools = createPlanToolRuntime(runtime)

  await assert.rejects(
    tools.message(TOPIC_CALLER, { kind: 'answer', taskId: 'T1', body: 'x' }),
    (error) => error instanceof PlanToolError && error.code === PLAN_TOOL_ERROR_CODES.invalidArgs,
  )
  await assert.rejects(
    tools.message(MASTER_CALLER, { kind: 'bogus', taskId: 'T1', body: 'x' }),
    (error) => error instanceof PlanToolError && error.code === PLAN_TOOL_ERROR_CODES.invalidArgs,
  )
  await assert.rejects(
    tools.message(MASTER_CALLER, { kind: 'answer', taskId: 'T1', body: 'x'.repeat(MESSAGE_BODY_MAX_CHARS + 1) }),
    (error) => error instanceof PlanToolError && error.code === PLAN_TOOL_ERROR_CODES.invalidArgs,
  )
  await assert.rejects(
    tools.message(MASTER_CALLER, { kind: 'answer', taskId: 'T9', body: 'x' }),
    (error) => error instanceof PlanToolError && error.code === PLAN_TOOL_ERROR_CODES.taskNotFound,
  )
  await assert.rejects(
    tools.message(MASTER_CALLER, { kind: 'answer', taskId: 'T1', body: 'x' }),
    (error) => error instanceof PlanToolError && error.code === PLAN_TOOL_ERROR_CODES.noLiveSession,
  )
})

test('message queues, steers, retracts queued messages on cancel, and reports prompt failures', async () => {
  const { runtime } = memoryRuntime()
  const dispatched = await dispatch(runtime)
  const tools = createPlanToolRuntime(runtime)

  const first = await tools.message(MASTER_CALLER, {
    kind: 'answer',
    taskId: 'T1',
    body: 'do this',
    priority: 'high',
    verbatimUserQuote: true,
  })
  assert.deepEqual({ ok: first.ok, delivery: first.delivery }, { ok: true, delivery: 'queue' })
  assert.equal(typeof first.msgId, 'string')
  let events = await runtime.ports.events.read()
  let posted = events.filter((event) => event.type === 'message.posted').at(-1)
  assert.equal(posted.payload.message.body, `${VERBATIM_USER_MARK}do this`)
  assert.equal(posted.payload.message.priority, 'high')
  assert.equal(posted.payload.message.to.sessionId, dispatched.sessionId)
  assert.equal(events.filter((event) => event.type === 'message.delivered').at(-1).payload.mode, 'queue')

  const cancel = await tools.message(MASTER_CALLER, { kind: 'cancel', taskId: 'T1', body: 'stop' })
  assert.deepEqual({ ok: cancel.ok, delivery: cancel.delivery }, { ok: true, delivery: 'retracted' })
  events = await runtime.ports.events.read()
  assert.equal(events.filter((event) => event.type === 'message.retracted').at(-1).payload.msgId, first.msgId)
  posted = events.filter((event) => event.type === 'message.posted').at(-1)
  assert.equal(posted.payload.message.priority, 'normal')
  assert.equal(posted.payload.message.body, 'stop')

  const second = await tools.message(MASTER_CALLER, { kind: 'answer', taskId: 'T1', body: 'queue me' })
  assert.equal(second.delivery, 'queue')
  runtime.ports.sessions.retract = async () => false
  const cancel2 = await tools.message(MASTER_CALLER, { kind: 'cancel', taskId: 'T1', body: 'stop 2' })
  assert.equal(cancel2.delivery, 'steer')

  const third = await tools.message(MASTER_CALLER, { kind: 'answer', taskId: 'T1', body: 'queue again' })
  assert.equal(third.delivery, 'queue')
  runtime.ports.sessions.retract = async () => {
    throw new Error('retract failed')
  }
  const cancel3 = await tools.message(MASTER_CALLER, { kind: 'cancel', taskId: 'T1', body: 'stop 3' })
  assert.equal(cancel3.delivery, 'steer')

  runtime.ports.sessions.prompt = async () => {
    throw new Error('prompt failed')
  }
  const failed = await tools.message(MASTER_CALLER, { kind: 'answer', taskId: 'T1', body: 'will fail' })
  assert.equal(failed.ok, false)
  assert.equal(failed.delivery, 'failed')
  assert.equal(typeof failed.msgId, 'string')
})

test('document projects events and routes topic suggestions through the document domain', async () => {
  const { runtime } = memoryRuntime()
  const docText = '# 方案\n\n第一段：苹果很好。\n\n第二段：香蕉很甜。\n'
  const apple = anchorFromRange(docText, docText.indexOf('苹果'), docText.indexOf('苹果') + 2, 1)
  const item = {
    documentId: 'W1',
    planId: 'P1',
    taskId: 'T1',
    title: '方案',
    path: 'docs/W1.md',
    kind: 'markdown',
    text: docText,
    revision: 1,
    createdAt: NOW,
    updatedAt: NOW,
  }
  await runtime.ports.events.append([
    {
      at: NOW,
      projectId: 'proj',
      type: 'plan.created',
      actor: 'plugin',
      payload: {
        plan: planFixture({ planId: 'P1' }),
        features: [feature('F1', { topicId: 'topic-a' })],
        tasks: [taskFixture('T1', 'F1', { status: 'done' })],
      },
    },
    {
      at: NOW,
      projectId: 'proj',
      type: 'document.created',
      actor: 'plugin',
      payload: { item },
    },
  ])
  const tools = createPlanToolRuntime(runtime)
  const result = await tools.document(TOPIC_CALLER, {
    action: 'suggest',
    documentId: 'W1',
    suggestions: [{ anchor: apple, replacement: '梨', rationale: '更准确', threadId: null }],
  })
  assert.equal(result.ok, true)
  assert.equal(result.results.length, 1)
  assert.equal(typeof result.results[0].id, 'string')
})

function recordingRuntime() {
  const calls = []
  const runtime = {
    calls,
    topicId: 'topic-1',
    plan: async (caller, params) => {
      calls.push({ method: 'plan', caller, params })
      return { ok: true, planId: 'P1', rev: 1, status: 'draft', summary: 'planned', issues: [] }
    },
    planSubmit: async (caller, params) => {
      calls.push({ method: 'planSubmit', caller, params })
      return { ok: true, planId: 'P1', rev: 1, issues: [], summary: 'submitted' }
    },
    taskReport: async (caller, params) => {
      calls.push({ method: 'taskReport', caller, params })
      return { ok: true, taskId: 'T1', kind: 'progress', inboxItemId: null, wakeMaster: false, summary: 'reported', issues: [] }
    },
    message: async (caller, params) => {
      calls.push({ method: 'message', caller, params })
      return { ok: true, msgId: 'm-1', delivery: 'queue' }
    },
    document: async (caller, params) => {
      calls.push({ method: 'document', caller, params })
      return { ok: true, results: [], summary: 'done' }
    },
    topicIdForSession: async (sessionId) => {
      calls.push({ method: 'topicIdForSession', sessionId })
      return runtime.topicId
    },
  }
  return runtime
}

function toolRegistry(runtime) {
  const registry = new Map()
  const host = {
    tools: {
      register(definition) {
        registry.set(definition.name, definition)
        return () => registry.delete(definition.name)
      },
    },
  }
  registerPlanTools(host, runtime)
  registerTaskTools(host, runtime)
  registerMessageTools(host, runtime)
  registerDocumentTools(host, runtime)
  return registry
}

const VALID_SUBMIT_ARGS = { kind: 'plan', planId: 'P1', draft: { goal: 'g' } }
const VALID_TASK_REPORT_ARGS = { kind: 'progress', taskId: 'T1', planRev: 1, body: 'half' }
const VALID_MESSAGE_ARGS = { kind: 'answer', taskId: 'T1', body: 'hi' }
const VALID_DOCUMENT_ARGS = { action: 'reply', threadId: 'H1', body: 'hi' }

test('parsePlanParams accepts every action shape and rejects each invalid path', () => {
  assert.deepEqual(parsePlanParams({ action: 'propose', goal: 'g' }), { action: 'propose', goal: 'g' })
  assert.deepEqual(
    parsePlanParams({ action: 'propose', goal: 'g', autonomy: 'auto', approval: 'auto' }),
    { action: 'propose', goal: 'g', autonomy: 'auto', approval: 'auto' },
  )
  assert.deepEqual(parsePlanParams({ action: 'import', draft: { goal: 'd' }, sourceRef: 'src' }), {
    action: 'import',
    draft: { goal: 'd' },
    sourceRef: 'src',
  })
  assert.deepEqual(parsePlanParams({ action: 'policy', planId: 'P1' }), { action: 'policy', planId: 'P1' })
  assert.deepEqual(
    parsePlanParams({ action: 'policy', planId: 'P1', add: { text: 'rule' }, removePolicyId: 'R1' }),
    { action: 'policy', planId: 'P1', add: { text: 'rule' }, removePolicyId: 'R1' },
  )
  assert.deepEqual(parsePlanParams({ action: 'replan', planId: 'P1', reason: 'why' }), {
    action: 'replan',
    planId: 'P1',
    reason: 'why',
  })
  assert.deepEqual(parsePlanParams({ action: 'replan', planId: 'P1', reason: 'why', taskIds: ['T1'] }), {
    action: 'replan',
    planId: 'P1',
    reason: 'why',
    taskIds: ['T1'],
  })
  assert.deepEqual(parsePlanParams({ action: 'interject', planId: 'P1', kind: 'decision', text: 'hi' }), {
    action: 'interject',
    planId: 'P1',
    kind: 'decision',
    text: 'hi',
  })
  assert.deepEqual(
    parsePlanParams({ action: 'interject', planId: 'P1', kind: 'request', text: 'hi', taskId: 'T1' }),
    { action: 'interject', planId: 'P1', kind: 'request', text: 'hi', taskId: 'T1' },
  )
  assert.deepEqual(
    parsePlanParams({ action: 'decision_propose', title: 'T', class: 'architecture', body: 'b' }),
    { action: 'decision_propose', title: 'T', class: 'architecture', body: 'b' },
  )
  assert.deepEqual(
    parsePlanParams({
      action: 'decision_propose',
      title: 'T',
      class: 'feature',
      body: 'b',
      planId: 'P1',
      taskId: 'T1',
      supersedes: 'D0',
    }),
    {
      action: 'decision_propose',
      title: 'T',
      class: 'feature',
      body: 'b',
      planId: 'P1',
      taskId: 'T1',
      supersedes: 'D0',
    },
  )
  assert.deepEqual(
    parsePlanParams({ action: 'decision_resolve', decisionId: 'D1', status: 'implemented', body: 'b' }),
    { action: 'decision_resolve', decisionId: 'D1', status: 'implemented', body: 'b' },
  )
  assert.deepEqual(
    parsePlanParams({ action: 'decision_resolve', decisionId: 'D1', status: 'rejected', body: 'b' }),
    { action: 'decision_resolve', decisionId: 'D1', status: 'rejected', body: 'b' },
  )
  assert.deepEqual(parsePlanParams({ action: 'approve', planId: 'P1', rev: 2 }), {
    action: 'approve',
    planId: 'P1',
    rev: 2,
  })
  assert.deepEqual(parsePlanParams({ action: 'pause', planId: 'P1', reason: 'r' }), {
    action: 'pause',
    planId: 'P1',
    reason: 'r',
  })
  assert.deepEqual(parsePlanParams({ action: 'resume', planId: 'P1' }), { action: 'resume', planId: 'P1' })
  assert.deepEqual(parsePlanParams({ action: 'cancel', planId: 'P1', reason: 'r' }), {
    action: 'cancel',
    planId: 'P1',
    reason: 'r',
  })
  assert.deepEqual(parsePlanParams({ action: 'status' }), { action: 'status' })
  assert.deepEqual(parsePlanParams({ action: 'status', planId: 'P1' }), { action: 'status', planId: 'P1' })

  const invalidCases = [
    { action: 'propose' },
    { action: 'propose', goal: '   ' },
    { action: 'propose', goal: 5 },
    { action: 'propose', goal: 'g', autonomy: 'bogus' },
    { action: 'propose', goal: 'g', approval: 'never' },
    { action: 'import', draft: [], sourceRef: 's' },
    { action: 'import', draft: { goal: 'd' }, sourceRef: '' },
    { action: 'policy', planId: 'P1', add: [] },
    { action: 'policy', planId: 'P1', add: { text: 7 } },
    { action: 'replan', planId: 'P1', reason: 'r', taskIds: ['T1', 2] },
    { action: 'replan', planId: 'P1' },
    { action: 'interject', planId: 'P1', kind: 'bogus', text: 't' },
    { action: 'decision_propose', title: 'T', class: 'bogus', body: 'b' },
    { action: 'decision_resolve', decisionId: 'D1', status: 'proposed', body: 'b' },
    { action: 'approve', planId: 'P1', rev: -1 },
    { action: 'approve', planId: 'P1', rev: 1.5 },
    { action: 'approve', planId: 'P1' },
    { action: 'pause', planId: 'P1' },
    { action: 'unknown-action' },
    {},
  ]
  for (const args of invalidCases) {
    assert.throws(() => parsePlanParams(args), (error) => error instanceof PlanToolError && error.code === PLAN_TOOL_ERROR_CODES.invalidArgs, JSON.stringify(args))
  }
})

test('parseSubmitParams accepts plan and patch shapes and rejects an unknown kind', () => {
  assert.deepEqual(parseSubmitParams({ kind: 'plan', planId: 'P1', draft: { goal: 'g' } }), {
    kind: 'plan',
    planId: 'P1',
    draft: { goal: 'g' },
  })
  assert.deepEqual(parseSubmitParams({ kind: 'patch', patch: { planId: 'P1' } }), {
    kind: 'patch',
    patch: { planId: 'P1' },
  })
  assert.throws(
    () => parseSubmitParams({ kind: 'other' }),
    (error) => error instanceof PlanToolError && error.code === PLAN_TOOL_ERROR_CODES.invalidArgs,
  )
  assert.throws(
    () => parseSubmitParams({ kind: 'plan', draft: {} }),
    (error) => error instanceof PlanToolError && error.code === PLAN_TOOL_ERROR_CODES.invalidArgs,
  )
  assert.throws(
    () => parseSubmitParams({}),
    (error) => error instanceof PlanToolError && error.code === PLAN_TOOL_ERROR_CODES.invalidArgs,
  )
})

test('cowork_plan forwards every action and maps identity and runtime failures', async () => {
  const runtime = recordingRuntime()
  const registry = toolRegistry(runtime)
  const tool = registry.get('cowork_plan')

  const cases = [
    [{ action: 'propose', goal: 'g' }, { action: 'propose', goal: 'g' }],
    [{ action: 'propose', goal: 'g', autonomy: 'auto', approval: 'auto' }, { action: 'propose', goal: 'g', autonomy: 'auto', approval: 'auto' }],
    [{ action: 'import', draft: { goal: 'd' }, sourceRef: 'src' }, { action: 'import', draft: { goal: 'd' }, sourceRef: 'src' }],
    [{ action: 'policy', planId: 'P1' }, { action: 'policy', planId: 'P1' }],
    [{ action: 'policy', planId: 'P1', add: { text: 'rule' }, removePolicyId: 'R1' }, { action: 'policy', planId: 'P1', add: { text: 'rule' }, removePolicyId: 'R1' }],
    [{ action: 'replan', planId: 'P1', reason: 'why' }, { action: 'replan', planId: 'P1', reason: 'why' }],
    [{ action: 'replan', planId: 'P1', reason: 'why', taskIds: ['T1'] }, { action: 'replan', planId: 'P1', reason: 'why', taskIds: ['T1'] }],
    [{ action: 'interject', planId: 'P1', kind: 'decision', text: 'hi' }, { action: 'interject', planId: 'P1', kind: 'decision', text: 'hi' }],
    [{ action: 'interject', planId: 'P1', kind: 'request', text: 'hi', taskId: 'T1' }, { action: 'interject', planId: 'P1', kind: 'request', text: 'hi', taskId: 'T1' }],
    [{ action: 'decision_propose', title: 'T', class: 'architecture', body: 'b' }, { action: 'decision_propose', title: 'T', class: 'architecture', body: 'b' }],
    [{ action: 'decision_propose', title: 'T', class: 'feature', body: 'b', planId: 'P1', taskId: 'T1', supersedes: 'D0' }, { action: 'decision_propose', title: 'T', class: 'feature', body: 'b', planId: 'P1', taskId: 'T1', supersedes: 'D0' }],
    [{ action: 'decision_resolve', decisionId: 'D1', status: 'implemented', body: 'b' }, { action: 'decision_resolve', decisionId: 'D1', status: 'implemented', body: 'b' }],
    [{ action: 'approve', planId: 'P1', rev: 2 }, { action: 'approve', planId: 'P1', rev: 2 }],
    [{ action: 'pause', planId: 'P1', reason: 'r' }, { action: 'pause', planId: 'P1', reason: 'r' }],
    [{ action: 'resume', planId: 'P1' }, { action: 'resume', planId: 'P1' }],
    [{ action: 'cancel', planId: 'P1', reason: 'r' }, { action: 'cancel', planId: 'P1', reason: 'r' }],
    [{ action: 'status' }, { action: 'status' }],
    [{ action: 'status', planId: 'P1' }, { action: 'status', planId: 'P1' }],
  ]
  for (const [args, expected] of cases) {
    const before = runtime.calls.length
    const result = await tool.execute(args, masterExec())
    assert.equal(result.ok, true, JSON.stringify(args))
    assert.deepEqual(runtime.calls[before].params, expected)
    assert.equal(runtime.calls[before].caller.role, 'master')
  }

  const invalid = await tool.execute({ action: 'propose' }, masterExec())
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error.code, PLAN_TOOL_ERROR_CODES.invalidArgs)

  const noIdentity = await tool.execute({ action: 'status' }, {})
  assert.equal(noIdentity.error.code, ERROR_CODES.agentUnavailable)
  const noRole = await tool.execute({ action: 'status' }, { agent: { id: 's-1', session: { header: { cwd: '/repo' } } } })
  assert.equal(noRole.error.code, ERROR_CODES.roleForbidden)

  runtime.plan = async () => {
    throw new PlanToolError('plan/custom', 'custom failure')
  }
  const custom = await tool.execute({ action: 'status' }, masterExec())
  assert.deepEqual(custom.error, { code: 'plan/custom', message: 'custom failure' })

  runtime.plan = async () => {
    throw new Error('boom')
  }
  const generic = await tool.execute({ action: 'status' }, masterExec())
  assert.equal(generic.error.code, 'tool/internal')
  assert.equal(generic.error.message, 'boom')
})

test('cowork_plan_submit forwards plan and patch kinds and maps failures', async () => {
  const runtime = recordingRuntime()
  const registry = toolRegistry(runtime)
  const tool = registry.get('cowork_plan_submit')

  const result = await tool.execute(VALID_SUBMIT_ARGS, plannerExec())
  assert.equal(result.ok, true)
  assert.deepEqual(runtime.calls.at(-1).params, {
    kind: 'plan',
    planId: 'P1',
    draft: { goal: 'g' },
  })
  assert.equal(runtime.calls.at(-1).caller.role, 'subagent')

  const patch = { planId: 'P1', baseRev: 1, reason: 'r', ops: [] }
  const patched = await tool.execute({ kind: 'patch', patch }, plannerExec())
  assert.equal(patched.ok, true)
  assert.deepEqual(runtime.calls.at(-1).params, { kind: 'patch', patch })

  const missingDraft = await tool.execute({ kind: 'plan', planId: 'P1' }, plannerExec())
  assert.equal(missingDraft.ok, false)
  assert.equal(missingDraft.error.code, PLAN_TOOL_ERROR_CODES.invalidArgs)

  const noIdentity = await tool.execute(VALID_SUBMIT_ARGS, {})
  assert.equal(noIdentity.error.code, ERROR_CODES.agentUnavailable)
  const noRole = await tool.execute(VALID_SUBMIT_ARGS, { agent: { id: 's-1', session: { header: { cwd: '/repo' } } } })
  assert.equal(noRole.error.code, ERROR_CODES.roleForbidden)

  runtime.planSubmit = async () => {
    throw new PlanToolError('plan/custom', 'custom failure')
  }
  const custom = await tool.execute(VALID_SUBMIT_ARGS, plannerExec())
  assert.deepEqual(custom.error, { code: 'plan/custom', message: 'custom failure' })

  runtime.planSubmit = async () => {
    throw new Error('boom')
  }
  const generic = await tool.execute(VALID_SUBMIT_ARGS, plannerExec())
  assert.equal(generic.error.code, 'tool/internal')
})

test('cowork_task_report forwards params, resolves the topic, and maps every TaskReportError code', async () => {
  const runtime = recordingRuntime()
  const registry = toolRegistry(runtime)
  const tool = registry.get('cowork_task_report')

  const full = await tool.execute({
    ...VALID_TASK_REPORT_ARGS,
    refs: [{ kind: 'file', path: 'a' }],
    handoff: { summary: 'done', head: 'h1' },
    conflictWith: { taskIds: ['T2'], paths: ['src/a.ts'] },
    progress: 0.5,
  }, topicExec())
  assert.equal(full.ok, true)
  assert.equal(runtime.calls.at(-1).caller.topicId, 'topic-1')
  assert.deepEqual(runtime.calls.at(-1).params, {
    ...VALID_TASK_REPORT_ARGS,
    refs: [{ kind: 'file', path: 'a' }],
    handoff: { summary: 'done', head: 'h1' },
    conflictWith: { taskIds: ['T2'], paths: ['src/a.ts'] },
    progress: 0.5,
  })

  const minimal = await tool.execute(VALID_TASK_REPORT_ARGS, topicExec())
  assert.equal(minimal.ok, true)
  assert.deepEqual(runtime.calls.at(-1).params, VALID_TASK_REPORT_ARGS)

  const noIdentity = await tool.execute(VALID_TASK_REPORT_ARGS, {})
  assert.equal(noIdentity.error.code, ERROR_CODES.agentUnavailable)
  const master = await tool.execute(VALID_TASK_REPORT_ARGS, masterExec())
  assert.equal(master.error.code, ERROR_CODES.roleForbidden)
  assert.match(master.error.message, /cowork_task_report is restricted to a topic session/)

  const lookup = runtime.topicIdForSession
  runtime.topicIdForSession = async () => {
    throw new Error('lookup failed')
  }
  const lookupFailed = await tool.execute(VALID_TASK_REPORT_ARGS, topicExec())
  assert.equal(lookupFailed.error.code, 'tool/internal')
  assert.equal(lookupFailed.error.message, 'lookup failed')
  runtime.topicIdForSession = lookup

  runtime.taskReport = async () => {
    throw new PlanToolError(PLAN_TOOL_ERROR_CODES.taskNotAssigned, 'no topic')
  }
  const planError = await tool.execute(VALID_TASK_REPORT_ARGS, topicExec())
  assert.deepEqual(planError.error, { code: PLAN_TOOL_ERROR_CODES.taskNotAssigned, message: 'no topic' })

  const mappings = {
    body_too_long: PLAN_TOOL_ERROR_CODES.taskBodyTooLong,
    unknown_task: PLAN_TOOL_ERROR_CODES.taskNotFound,
    task_not_active: PLAN_TOOL_ERROR_CODES.taskNotActive,
    not_assigned: PLAN_TOOL_ERROR_CODES.taskNotAssigned,
    missing_handoff: PLAN_TOOL_ERROR_CODES.taskMissingHandoff,
  }
  for (const [code, wire] of Object.entries(mappings)) {
    runtime.taskReport = async () => {
      throw new TaskReportError(code, `detail ${code}`)
    }
    const mapped = await tool.execute(VALID_TASK_REPORT_ARGS, topicExec())
    assert.equal(mapped.error.code, wire)
    assert.equal(mapped.error.message, `detail ${code}`)
  }
  runtime.taskReport = async () => {
    throw new TaskReportError('unlisted', 'fallback')
  }
  const fallback = await tool.execute(VALID_TASK_REPORT_ARGS, topicExec())
  assert.equal(fallback.error.code, PLAN_TOOL_ERROR_CODES.taskNotActive)

  runtime.taskReport = async () => {
    throw new Error('boom')
  }
  const generic = await tool.execute(VALID_TASK_REPORT_ARGS, topicExec())
  assert.equal(generic.error.code, 'tool/internal')
})

test('cowork_message forwards params and maps identity and runtime failures', async () => {
  const runtime = recordingRuntime()
  const registry = toolRegistry(runtime)
  const tool = registry.get('cowork_message')

  const full = await tool.execute({
    ...VALID_MESSAGE_ARGS,
    replyTo: 'm-0',
    verbatimUserQuote: true,
    priority: 'high',
  }, masterExec())
  assert.equal(full.ok, true)
  assert.deepEqual(runtime.calls.at(-1).params, {
    ...VALID_MESSAGE_ARGS,
    replyTo: 'm-0',
    verbatimUserQuote: true,
    priority: 'high',
  })

  const minimal = await tool.execute(VALID_MESSAGE_ARGS, masterExec())
  assert.equal(minimal.ok, true)
  assert.deepEqual(runtime.calls.at(-1).params, VALID_MESSAGE_ARGS)

  const noIdentity = await tool.execute(VALID_MESSAGE_ARGS, {})
  assert.equal(noIdentity.error.code, ERROR_CODES.agentUnavailable)
  const noRole = await tool.execute(VALID_MESSAGE_ARGS, { agent: { id: 's-1', session: { header: { cwd: '/repo' } } } })
  assert.equal(noRole.error.code, ERROR_CODES.roleForbidden)

  runtime.message = async () => {
    throw new PlanToolError('plan/custom', 'custom failure')
  }
  const custom = await tool.execute(VALID_MESSAGE_ARGS, masterExec())
  assert.deepEqual(custom.error, { code: 'plan/custom', message: 'custom failure' })

  runtime.message = async () => {
    throw new Error('boom')
  }
  const generic = await tool.execute(VALID_MESSAGE_ARGS, masterExec())
  assert.equal(generic.error.code, 'tool/internal')
})

test('cowork_document forwards all actions, resolves the topic, and maps failures', async () => {
  const runtime = recordingRuntime()
  const registry = toolRegistry(runtime)
  const tool = registry.get('cowork_document')

  const suggestion = { anchor: { kind: 'text', start: 0, end: 1, line: 1, quote: 'a' }, replacement: 'b', rationale: 'r', threadId: null }
  const suggest = await tool.execute({
    action: 'suggest',
    documentId: 'W1',
    suggestions: [suggestion],
  }, topicExec())
  assert.equal(suggest.ok, true)
  assert.equal(runtime.calls.at(-1).caller.topicId, 'topic-1')
  assert.deepEqual(runtime.calls.at(-1).params, {
    action: 'suggest',
    documentId: 'W1',
    suggestions: [suggestion],
  })

  const reply = await tool.execute({ action: 'reply', threadId: 'H1', body: 'hi' }, topicExec())
  assert.equal(reply.ok, true)
  assert.deepEqual(runtime.calls.at(-1).params, { action: 'reply', threadId: 'H1', body: 'hi' })

  const change = { kind: 'update', elementId: 'e1', patch: {} }
  const elements = await tool.execute({
    action: 'suggest_elements',
    documentId: 'W1',
    changes: [change],
    rationale: 'why',
  }, topicExec())
  assert.equal(elements.ok, true)
  assert.deepEqual(runtime.calls.at(-1).params, {
    action: 'suggest_elements',
    documentId: 'W1',
    changes: [change],
    rationale: 'why',
    threadId: null,
  })

  const linked = await tool.execute({
    action: 'suggest_elements',
    documentId: 'W1',
    changes: [change],
    rationale: 'why',
    threadId: 'H1',
  }, topicExec())
  assert.equal(linked.ok, true)
  assert.equal(runtime.calls.at(-1).params.threadId, 'H1')

  const noIdentity = await tool.execute(VALID_DOCUMENT_ARGS, {})
  assert.equal(noIdentity.error.code, ERROR_CODES.agentUnavailable)
  const master = await tool.execute(VALID_DOCUMENT_ARGS, masterExec())
  assert.equal(master.error.code, ERROR_CODES.roleForbidden)
  assert.match(master.error.message, /cowork_document is restricted to a topic session/)

  runtime.document = async () => {
    throw new Error('boom')
  }
  const generic = await tool.execute(VALID_DOCUMENT_ARGS, topicExec())
  assert.equal(generic.error.code, 'tool/internal')
})
