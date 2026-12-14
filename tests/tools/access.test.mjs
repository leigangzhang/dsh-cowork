import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'

/**
 * Caller admission for all `cowork_*` tool entrances (V0.7 L8, R3 / INV-COST-1).
 *
 * `src/platform/tool-access.ts` reads only the public host execution header;
 * these tests pin every identity shape it accepts, the frozen `TOOL_ACCESS`
 * role/depth matrix, and that the assembled tool surface passes all 34
 * entrances through the admission wrapper before any tool body runs.
 */
const {
  admissionFailure,
  isPlanTool,
  planToolCaller,
  readAccessCaller,
} = await import('../../src/platform/tool-access.ts')
const { registerCoworkTools } = await import('../../src/app/tools.ts')
const { ERROR_CODES } = await import('../../src/platform/tool-model.ts')
const { BUSINESS_TOOL_ORDER, LEGACY_TOOL_ORDER, PLAN_TOOL_ORDER } = await import('../support/public-surface.mjs')

function execOf(header, options = {}) {
  return {
    agent: {
      ...(options.agentId === undefined ? { id: 's-1' } : options.agentId === null ? {} : { id: options.agentId }),
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      session: {
        ...(options.sessionId === undefined ? {} : { id: options.sessionId }),
        ...(options.noHeader === true ? {} : { header }),
      },
    },
  }
}

const MASTER = { agentPreset: 'cowork-master', cwd: '/repo' }
const TOPIC = { agentPreset: 'cowork-topic', cwd: '/repo' }
const SUBAGENT = { origin: 'subagent', delegationDepth: 1, cwd: '/repo' }

test('readAccessCaller rejects every missing identity layer', () => {
  assert.equal(readAccessCaller(undefined), null)
  assert.equal(readAccessCaller('exec'), null)
  assert.equal(readAccessCaller({}), null)
  assert.equal(readAccessCaller({ agent: 'agent' }), null)
  assert.equal(readAccessCaller({ agent: {} }), null)
  assert.equal(readAccessCaller({ agent: { session: 'session' } }), null)
  assert.equal(readAccessCaller({ agent: { session: {} } }), null)
  assert.equal(readAccessCaller({ agent: { session: { header: 'header' } } }), null)
  assert.equal(readAccessCaller({ agent: { session: { header: {} } } }), null)
  assert.equal(readAccessCaller(execOf(MASTER, { agentId: null })), null)
  assert.equal(readAccessCaller(execOf(MASTER, { agentId: '' })), null)
  assert.equal(readAccessCaller(execOf(MASTER, { agentId: '   ' })), null)
})

test('readAccessCaller reads the session id from agent.id or session.id', () => {
  assert.equal(readAccessCaller(execOf(MASTER))?.sessionId, 's-1')
  const fromSession = readAccessCaller({
    agent: { session: { id: 'session-fallback', header: MASTER } },
  })
  assert.equal(fromSession?.sessionId, 'session-fallback')
  assert.equal(readAccessCaller(execOf(MASTER, { agentId: null, sessionId: 'session-id' }))?.sessionId, 'session-id')
})

test('readAccessCaller maps the master and topic presets and keeps unknown presets roleless', () => {
  assert.deepEqual(readAccessCaller(execOf(MASTER)), {
    sessionId: 's-1',
    role: 'master',
    delegationDepth: 0,
    isSubagent: false,
    agentPreset: 'cowork-master',
    cwd: '/repo',
  })
  assert.equal(readAccessCaller(execOf(TOPIC))?.role, 'topic')
  assert.equal(readAccessCaller(execOf({ agentPreset: 'unknown-preset' }))?.role, null)
  assert.equal(readAccessCaller(execOf({}))?.role, null)
})

test('readAccessCaller drops blank or non-string optional fields', () => {
  assert.equal(readAccessCaller(execOf({ agentPreset: ' ' }))?.agentPreset, undefined)
  assert.equal(readAccessCaller(execOf({ agentPreset: 7 }))?.agentPreset, undefined)
  assert.equal(readAccessCaller(execOf({ cwd: '  ' }))?.cwd, undefined)
  assert.equal(readAccessCaller(execOf({ cwd: 3 }))?.cwd, undefined)
})

test('readAccessCaller derives subagent depth from origin or delegationDepth', () => {
  const originSubagent = readAccessCaller(execOf({ origin: 'subagent' }))
  assert.equal(originSubagent?.role, 'subagent')
  assert.equal(originSubagent?.isSubagent, true)
  assert.equal(originSubagent?.delegationDepth, 1)

  const depth2 = readAccessCaller(execOf({ delegationDepth: 2.9 }))
  assert.equal(depth2?.role, 'subagent')
  assert.equal(depth2?.delegationDepth, 2)

  const originWins = readAccessCaller(execOf({ agentPreset: 'cowork-master', delegationDepth: 1 }))
  assert.equal(originWins?.delegationDepth, 1)
})

test('readAccessCaller treats non-positive and non-numeric depths as direct callers', () => {
  for (const depth of [-1, 0, Number.NaN, Number.POSITIVE_INFINITY, '2']) {
    const caller = readAccessCaller(execOf({ delegationDepth: depth }))
    assert.equal(caller?.isSubagent, false)
    assert.equal(caller?.delegationDepth, 0)
    assert.equal(caller?.role, null)
  }
})

test('isPlanTool names the five plan-layer tools only', () => {
  for (const name of PLAN_TOOL_ORDER) assert.equal(isPlanTool(name), true)
  for (const name of ['cowork_project_init', 'cowork_route', 'cowork_wait', 'bash']) {
    assert.equal(isPlanTool(name), false)
  }
})

test('admissionFailure fails closed without identity and for unknown roles', () => {
  const missing = admissionFailure('cowork_project_init', {})
  assert.equal(missing?.error.code, ERROR_CODES.agentUnavailable)
  assert.match(missing?.error.message ?? '', /no caller identity/)

  const noRole = admissionFailure('cowork_plan', execOf({}))
  assert.equal(noRole?.error.code, ERROR_CODES.roleForbidden)
  assert.match(noRole?.error.message ?? '', /requires a cowork master, topic, or planner identity/)
})

test('admissionFailure admits legacy tools only to non-subagents', () => {
  assert.equal(admissionFailure('cowork_project_init', execOf(MASTER)), null)
  assert.equal(admissionFailure('cowork_project_init', execOf(TOPIC)), null)
  assert.equal(admissionFailure('cowork_project_init', execOf({})), null)

  const denied = admissionFailure('cowork_project_init', execOf(SUBAGENT))
  assert.equal(denied?.error.code, ERROR_CODES.roleForbidden)
  assert.match(denied?.error.message ?? '', /may call only cowork_plan_submit/)
  assert.deepEqual(denied?.error.details, { tool: 'cowork_project_init', delegationDepth: 1, sessionId: 's-1' })

  const originOnly = admissionFailure('cowork_route', execOf({ origin: 'subagent' }))
  assert.equal(originOnly?.error.code, ERROR_CODES.roleForbidden)
})

test('admissionFailure enforces TOOL_ACCESS roles and maxDepth on the plan tools', () => {
  assert.equal(admissionFailure('cowork_plan', execOf(MASTER)), null)
  assert.equal(admissionFailure('cowork_message', execOf(MASTER)), null)
  assert.equal(admissionFailure('cowork_task_report', execOf(TOPIC)), null)
  assert.equal(admissionFailure('cowork_document', execOf(TOPIC)), null)
  assert.equal(admissionFailure('cowork_plan_submit', execOf(SUBAGENT)), null)

  const wrongRole = admissionFailure('cowork_plan_submit', execOf(MASTER))
  assert.equal(wrongRole?.error.code, ERROR_CODES.roleForbidden)
  assert.match(wrongRole?.error.message ?? '', /restricted to role subagent at delegationDepth <= 1/)
  assert.equal(wrongRole?.error.details?.role, 'master')

  const topicPlan = admissionFailure('cowork_plan', execOf(TOPIC))
  assert.equal(topicPlan?.error.code, ERROR_CODES.roleForbidden)

  const tooDeep = admissionFailure('cowork_plan_submit', execOf({ origin: 'subagent', delegationDepth: 2 }))
  assert.equal(tooDeep?.error.code, ERROR_CODES.roleForbidden)
  assert.equal(tooDeep?.error.details?.delegationDepth, 2)

  const masterDeep = admissionFailure('cowork_plan', execOf({ agentPreset: 'cowork-master', delegationDepth: 1 }))
  assert.equal(masterDeep?.error.code, ERROR_CODES.roleForbidden)
  assert.equal(masterDeep?.error.details?.role, 'subagent')
})

test('planToolCaller builds the protocol caller or fails closed', () => {
  const noIdentity = planToolCaller({}, null)
  assert.equal(noIdentity.error?.code, ERROR_CODES.agentUnavailable)

  const noRole = planToolCaller(execOf({}), null)
  assert.equal(noRole.error?.code, ERROR_CODES.roleForbidden)
  assert.match(noRole.error?.message ?? '', /has no cowork role/)

  assert.deepEqual(planToolCaller(execOf(MASTER), null), {
    role: 'master',
    sessionId: 's-1',
    delegationDepth: 0,
    topicId: null,
  })
  assert.deepEqual(planToolCaller(execOf({...TOPIC, ...SUBAGENT}), 'topic-1'), {
    role: 'subagent',
    sessionId: 's-1',
    delegationDepth: 1,
    topicId: 'topic-1',
  })
})

function recordingHost() {
  const registry = new Map()
  return {
    registry,
    tools: {
      register(definition) {
        registry.set(definition.name, definition)
        return () => registry.delete(definition.name)
      },
    },
  }
}

function assembledSurface(options = {}) {
  const host = recordingHost()
  const disposers = registerCoworkTools(host, {}, {
    superAgent: options.superAgent ?? true,
    planRuntime: 'planRuntime' in options ? options.planRuntime : {},
  })
  return { host, disposers }
}

test('registerCoworkTools registers the 34 tools and keeps the 29 legacy tools when superAgent is off', () => {
  const on = assembledSurface()
  assert.deepEqual([...on.host.registry.keys()], BUSINESS_TOOL_ORDER)
  assert.equal(on.host.registry.size, 34)
  for (const dispose of on.disposers) dispose()
  assert.equal(on.host.registry.size, 0)

  const off = assembledSurface({ superAgent: false })
  assert.deepEqual([...off.host.registry.keys()], LEGACY_TOOL_ORDER)
  assert.equal(off.host.registry.size, 29)

  const noRuntime = assembledSurface({ planRuntime: null })
  assert.deepEqual([...noRuntime.host.registry.keys()], LEGACY_TOOL_ORDER)
})

test('every one of the 34 tool entrances fails closed without caller identity', async () => {
  const { host } = assembledSurface()
  assert.equal(host.registry.size, 34)
  for (const [name, definition] of host.registry) {
    const result = await definition.execute({}, {})
    assert.equal(result.ok, false, `${name} must refuse an unreadable identity`)
    assert.equal(result.error.code, ERROR_CODES.agentUnavailable, `${name} must report exec/agent-unavailable`)
  }
})

test('every non-plan entrance refuses a delegated subagent; cowork_plan_submit reaches its body', async () => {
  const { host } = assembledSurface()
  const exec = execOf(SUBAGENT)
  for (const [name, definition] of host.registry) {
    if (name === 'cowork_plan_submit') continue
    const result = await definition.execute({}, exec)
    assert.equal(result.ok, false, `${name} must refuse a subagent`)
    assert.equal(result.error.code, ERROR_CODES.roleForbidden, `${name} must report role/forbidden`)
  }
  const submit = await host.registry.get('cowork_plan_submit').execute(
    { kind: 'plan', planId: 'P1', draft: { goal: 'g', features: [], tasks: [] } },
    exec,
  )
  assert.notEqual(submit.error?.code, ERROR_CODES.roleForbidden)
  assert.equal(submit.ok, false)
})

test('R3 regression: a subagent cannot take over the project through cowork_project_init', async () => {
  const { host } = assembledSurface()
  const result = await host.registry.get('cowork_project_init').execute(
    { takeOver: true },
    execOf({ origin: 'subagent', delegationDepth: 1, cwd: '/repo' }),
  )
  assert.equal(result.ok, false)
  assert.equal(result.error.code, ERROR_CODES.roleForbidden)
  assert.match(result.error.message, /cowork_plan_submit/)
})

test('admission runs before per-tool argument validation', async () => {
  const { host } = assembledSurface()
  const result = await host.registry.get('cowork_plan').execute(
    { action: 'not-a-real-action' },
    execOf(SUBAGENT),
  )
  assert.equal(result.ok, false)
  assert.equal(result.error.code, ERROR_CODES.roleForbidden)
})
