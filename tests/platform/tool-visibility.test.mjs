import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'

/**
 * Per-role tool visibility (`src/platform/tool-visibility.ts`) and the subagent
 * admission boundary it complements (`INV-COST-1`, R3).
 *
 * The pure projections are pinned over the frozen `TOOL_ACCESS` table; the
 * registration tests drive the host-shaped agent registry with recording fakes
 * for the scoped `tools.schemas`/`tools.restrict` service, including every
 * degraded-host path (missing API, schema read failure, refused restriction).
 */
const {
  DEV_TOOL_PREFIX,
  REVIEWER_FORBIDDEN_TOOLS,
  ROLE_PRESETS,
  coworkRoleOfPreset,
  deniedToolsForRole,
  installRoleToolVisibility,
  registerToolVisibility,
  visibleToolsForRole,
} = await import('../../src/platform/tool-visibility.ts')
const { admissionFailure } = await import('../../src/platform/tool-access.ts')

const PLAN_TOOLS = [
  'cowork_plan',
  'cowork_plan_submit',
  'cowork_task_report',
  'cowork_message',
  'cowork_document',
]

const VISIBLE = [
  'bash',
  'dev_plugin_status',
  'dev_self_test',
  'cowork_route',
  'cowork_checkout_merge',
  'cowork_review_request',
  'cowork_review_verdict',
  ...PLAN_TOOLS,
]

function presetAgent(id, preset, tools) {
  return {
    id,
    session: { header: { agentPreset: preset } },
    ...(tools === undefined ? {} : { ctx: { tools } }),
  }
}

function visibleService(names, filters, options = {}) {
  return {
    schemas(agent) {
      if (options.schemasError !== undefined) throw options.schemasError
      return options.schemasValue === undefined
        ? names.map((name) => ({ name }))
        : options.schemasValue(agent)
    },
    restrict(filter) {
      filters.push(filter)
      if (options.restrictError !== undefined) throw options.restrictError
      return options.restrictDisposer
    },
  }
}

function fakeHost(initialAgents = []) {
  const listeners = []
  let offCalls = 0
  return {
    listeners,
    get offCalls() { return offCalls },
    onAgentCreated(listener) {
      listeners.push(listener)
      return () => {
        offCalls += 1
        const index = listeners.indexOf(listener)
        if (index >= 0) listeners.splice(index, 1)
      }
    },
    listAgents() {
      return initialAgents
    },
    emit(agent) {
      for (const listener of [...listeners]) listener({ agent })
    },
  }
}

test('coworkRoleOfPreset maps the three cowork presets and nothing else', () => {
  assert.deepEqual(ROLE_PRESETS, {
    master: 'cowork-master',
    topic: 'cowork-topic',
    reviewer: 'cowork-reviewer',
  })
  assert.equal(coworkRoleOfPreset('cowork-master'), 'master')
  assert.equal(coworkRoleOfPreset('cowork-topic'), 'topic')
  assert.equal(coworkRoleOfPreset('cowork-reviewer'), 'reviewer')
  assert.equal(coworkRoleOfPreset('another-preset'), null)
  assert.equal(coworkRoleOfPreset(undefined), null)
})

test('a reviewer visible tool set omits the merge, routing and review-request tools', () => {
  assert.deepEqual([...REVIEWER_FORBIDDEN_TOOLS], [
    'cowork_checkout_merge',
    'cowork_route',
    'cowork_review_request',
  ])
  const visible = visibleToolsForRole('reviewer', VISIBLE)
  for (const name of REVIEWER_FORBIDDEN_TOOLS) {
    assert.equal(visible.includes(name), false, `reviewer must not see ${name}`)
  }
  for (const name of PLAN_TOOLS) {
    assert.equal(visible.includes(name), false, `reviewer must not see plan tool ${name}`)
  }
  assert.deepEqual(visible, ['bash', 'dev_plugin_status', 'dev_self_test', 'cowork_review_verdict'])
  assert.deepEqual(deniedToolsForRole('reviewer', VISIBLE), [
    'cowork_route',
    'cowork_checkout_merge',
    'cowork_review_request',
    ...PLAN_TOOLS,
  ])
})

test('deniedToolsForRole trims master dev tools and role-inadmissible plan tools', () => {
  const denied = deniedToolsForRole('master', VISIBLE)
  assert.ok(denied.includes('dev_plugin_status'))
  assert.ok(denied.includes('dev_self_test'))
  assert.equal(denied.every((name) => name.startsWith('dev_') || PLAN_TOOLS.includes(name)), true)
  // cowork_plan and cowork_message admit the master; the other three do not.
  assert.deepEqual(denied.filter((name) => PLAN_TOOLS.includes(name)), [
    'cowork_plan_submit',
    'cowork_task_report',
    'cowork_document',
  ])
  assert.deepEqual(visibleToolsForRole('master', VISIBLE), [
    'bash',
    'cowork_route',
    'cowork_checkout_merge',
    'cowork_review_request',
    'cowork_review_verdict',
    'cowork_plan',
    'cowork_message',
  ])
  // Master keeps cowork_* review tools; only the dev prefix is trimmed.
  assert.equal(DEV_TOOL_PREFIX, 'dev_')
})

test('deniedToolsForRole trims topic plan tools while keeping its own and legacy tools', () => {
  const visible = visibleToolsForRole('topic', VISIBLE)
  assert.deepEqual(
    VISIBLE.filter((name) => !visible.includes(name)),
    ['cowork_plan', 'cowork_plan_submit', 'cowork_message'],
  )
  assert.ok(visible.includes('cowork_task_report'))
  assert.ok(visible.includes('cowork_document'))
  // Non-plan tools are never role-trimmed for a topic.
  assert.ok(visible.includes('cowork_checkout_merge'))
})

test('a delegated subagent is refused every non-plan tool by the admission gate', () => {
  const exec = {
    agent: {
      id: 'sub-1',
      session: { header: { origin: 'subagent', delegationDepth: 1, cwd: '/repo' } },
    },
  }
  for (const name of ['cowork_project_init', 'cowork_route', 'cowork_topic_create', 'cowork_wait']) {
    const failure = admissionFailure(name, exec)
    assert.equal(failure?.error.code, 'role/forbidden')
    assert.equal(failure?.ok, false)
  }
  const submit = admissionFailure('cowork_plan_submit', exec)
  assert.equal(submit, null)
})

test('registerToolVisibility restricts current and future cowork agents, skipping other presets', () => {
  const filters = []
  const initial = presetAgent('a-master', 'cowork-master', visibleService(VISIBLE, filters))
  const host = fakeHost([initial])
  const logs = []
  const registration = registerToolVisibility(host, { log: (message) => logs.push(message) })

  assert.deepEqual(registration.restricted(), ['a-master'])
  assert.deepEqual(registration.skipped(), [])
  assert.deepEqual(filters, [{
    deny: ['dev_plugin_status', 'dev_self_test', 'cowork_plan_submit', 'cowork_task_report', 'cowork_document'],
  }])

  const topic = presetAgent('a-topic', 'cowork-topic', visibleService(VISIBLE, filters))
  const reviewer = presetAgent('a-reviewer', 'cowork-reviewer', visibleService(VISIBLE, filters))
  const other = presetAgent('a-other', 'unrelated-preset', visibleService(VISIBLE, filters))
  host.emit(topic)
  host.emit(reviewer)
  host.emit(other)
  host.emit(topic)
  assert.deepEqual(registration.restricted(), ['a-master', 'a-topic', 'a-reviewer'])
  assert.equal(filters.length, 3)
  assert.deepEqual(filters[2].deny, [
    'cowork_route',
    'cowork_checkout_merge',
    'cowork_review_request',
    ...PLAN_TOOLS,
  ])
  assert.deepEqual(logs, [])

  registration.dispose()
  assert.equal(host.listeners.length, 0)
  assert.equal(host.offCalls, 1)
  host.emit(presetAgent('a-after-dispose', 'cowork-master', visibleService(VISIBLE, filters)))
  assert.equal(filters.length, 3)
  registration.dispose()
  assert.equal(host.offCalls, 1)
})

test('registerToolVisibility skips hosts without the scoped tools API and logs why', () => {
  const logs = []
  const host = fakeHost([
    presetAgent('no-tools', 'cowork-master', undefined),
    presetAgent('no-restrict', 'cowork-topic', { schemas: () => [{ name: 'cowork_route' }] }),
    presetAgent('no-schemas', 'cowork-reviewer', { restrict: () => undefined }),
  ])
  const registration = registerToolVisibility(host, { log: (message) => logs.push(message) })
  assert.deepEqual(registration.restricted(), [])
  assert.deepEqual(registration.skipped(), ['no-tools', 'no-restrict', 'no-schemas'])
  assert.equal(logs.length, 3)
  assert.match(logs[0], /no-tools \(master\) was not installed/)
  assert.match(logs[1], /no-restrict \(topic\) was not installed/)
  assert.match(logs[2], /no-schemas \(reviewer\) was not installed/)
})

test('registerToolVisibility falls back to the injected schema reader', () => {
  const filters = []
  const agent = presetAgent('fallback', 'cowork-master', { restrict: (filter) => { filters.push(filter); } })
  const host = fakeHost([agent])
  const registration = registerToolVisibility(host, {
    schemas: () => [{ name: 'dev_probe' }, { name: 'bash' }],
    restrict: () => undefined,
  })
  assert.deepEqual(registration.restricted(), ['fallback'])
  assert.deepEqual(filters, [{ deny: ['dev_probe'] }])
})

test('registerToolVisibility logs schema and restriction failures and skips without throwing', () => {
  const logs = []
  const filters = []
  const host = fakeHost([
    presetAgent('schema-error', 'cowork-master', visibleService([], filters, { schemasError: new Error('boom') })),
    presetAgent('schema-string-error', 'cowork-topic', visibleService([], filters, { schemasError: 'plain failure' })),
    presetAgent('refused', 'cowork-reviewer', visibleService(VISIBLE, filters, { restrictError: new Error('unknown tool') })),
  ])
  const registration = registerToolVisibility(host, { log: (message) => logs.push(message) })
  assert.deepEqual(registration.skipped(), ['schema-error', 'schema-string-error', 'refused'])
  assert.equal(logs.length, 3)
  assert.match(logs[0], /could not read the visible tools: boom/)
  assert.match(logs[1], /could not read the visible tools: plain failure/)
  assert.match(logs[2], /refused by the host: unknown tool/)
})

test('registerToolVisibility installs nothing when no visible tool is denied', () => {
  const filters = []
  const host = fakeHost([
    presetAgent('clean-master', 'cowork-master', {
      schemas: () => [{ name: '' }, { name: 7 }, null, { name: 'bash' }, { name: 'cowork_plan' }],
      restrict: (filter) => { filters.push(filter) },
    }),
    presetAgent('empty-schemas', 'cowork-topic', visibleService([], filters, { schemasValue: () => undefined })),
  ])
  const registration = registerToolVisibility(host)
  assert.deepEqual(registration.restricted(), [])
  assert.deepEqual(registration.skipped(), [])
  assert.deepEqual(filters, [])
})

test('registerToolVisibility records restrictions without a disposer and tolerates throwing disposers', () => {
  const logs = []
  const agent = presetAgent('no-disposer', 'cowork-master', {
    schemas: () => [{ name: 'dev_x' }],
    restrict: () => undefined,
  })
  const host = fakeHost([agent])
  const registration = registerToolVisibility(host, { log: (message) => logs.push(message) })
  assert.deepEqual(registration.restricted(), ['no-disposer'])
  assert.deepEqual(logs, [])
  registration.dispose()

  let disposed = 0
  const failing = presetAgent('throwing-disposer', 'cowork-reviewer', {
    schemas: () => [{ name: 'cowork_route' }],
    restrict: () => () => {
      disposed += 1
      throw new Error('dispose failed')
    },
  })
  const secondHost = fakeHost()
  const secondLogs = []
  const second = registerToolVisibility(secondHost, { log: (message) => secondLogs.push(message) })
  secondHost.emit(failing)
  second.dispose()
  assert.equal(disposed, 1)
  assert.match(secondLogs[0], /disposer for throwing-disposer failed: dispose failed/)
})

test('registerToolVisibility catches an install failure at the listener boundary', () => {
  const logs = []
  const host = fakeHost()
  const registration = registerToolVisibility(host, { log: (message) => logs.push(message) })
  const broken = { id: 'broken' }
  Object.defineProperty(broken, 'session', {
    get() { throw new Error('header exploded') },
  })
  host.emit(broken)
  assert.equal(logs.length, 1)
  assert.match(logs[0], /failed for an agent: header exploded/)
  registration.dispose()
})

test('installRoleToolVisibility owns one effect and forwards the ctx schema reader', () => {
  const effects = []
  const filters = []
  const logs = []
  const schemaCalls = []
  const ctx = {
    tools: {
      schemas(scope) {
        schemaCalls.push(scope)
        return [{ name: 'dev_ctx_tool' }, { name: 'cowork_route' }]
      },
    },
    logger: { warn: (message) => logs.push(message) },
    effect(callback, label) {
      effects.push({ callback, label })
      return () => {}
    },
  }
  const agent = presetAgent('ctx-agent', 'cowork-master', {
    restrict: (filter) => { filters.push(filter) },
  })
  const host = fakeHost()
  installRoleToolVisibility(ctx, host)
  assert.equal(effects.length, 1)
  assert.equal(effects[0].label, 'dsh-cowork: role tool visibility')
  const cleanup = effects[0].callback()
  host.emit(agent)
  assert.equal(schemaCalls.length, 1)
  assert.equal(schemaCalls[0], agent)
  assert.deepEqual(filters, [{ deny: ['dev_ctx_tool'] }])
  // A skipped agent flows through ctx.logger.warn with the plugin prefix.
  host.emit(presetAgent('ctx-skip', 'cowork-topic', undefined))
  assert.match(logs[0], /^cowork: cowork tool visibility for ctx-skip \(topic\) was not installed/)
  cleanup()
  assert.equal(host.listeners.length, 0)
})

test('installRoleToolVisibility works without ctx tools or logger', () => {
  const effects = []
  const filters = []
  const ctx = {
    effect(callback, label) {
      effects.push({ callback, label })
      return () => {}
    },
  }
  const agent = presetAgent('own-schemas', 'cowork-topic', {
    schemas: () => [{ name: 'cowork_plan' }, { name: 'bash' }],
    restrict: (filter) => { filters.push(filter) },
  })
  const host = fakeHost()
  installRoleToolVisibility(ctx, host)
  const cleanup = effects[0].callback()
  host.emit(agent)
  assert.deepEqual(filters, [{ deny: ['cowork_plan'] }])
  // A skipped agent without a logger must not throw.
  host.emit(presetAgent('no-logger-skip', 'cowork-topic', undefined))
  cleanup()
  assert.equal(host.listeners.length, 0)
})

test('registerToolVisibility reads visible tools through the DSH 0.4 getAll API', () => {
  const filters = []
  const seen = []
  const agent = presetAgent('dsh-04-reviewer', 'cowork-reviewer', {
    getAll(scope) {
      seen.push(scope)
      return VISIBLE.map((name) => ({ name }))
    },
    restrict: (filter) => { filters.push(filter) },
  })
  const host = fakeHost([agent])
  const logs = []
  const registration = registerToolVisibility(host, { log: (message) => logs.push(message) })
  assert.deepEqual(registration.restricted(), ['dsh-04-reviewer'])
  assert.deepEqual(registration.skipped(), [])
  assert.deepEqual(seen, [agent])
  assert.deepEqual(filters, [{
    deny: [
      'cowork_route',
      'cowork_checkout_merge',
      'cowork_review_request',
      ...PLAN_TOOLS,
    ],
  }])
  assert.deepEqual(logs, [])
})

test('installRoleToolVisibility forwards the DSH 0.4 ctx getAll reader', () => {
  const effects = []
  const filters = []
  const calls = []
  const ctx = {
    tools: {
      getAll(scope) {
        calls.push(scope)
        return [{ name: 'cowork_route' }, { name: 'bash' }]
      },
    },
    effect(callback, label) {
      effects.push({ callback, label })
      return () => {}
    },
  }
  const agent = presetAgent('dsh-04-ctx', 'cowork-reviewer', {
    restrict: (filter) => { filters.push(filter) },
  })
  const host = fakeHost()
  installRoleToolVisibility(ctx, host)
  const cleanup = effects[0].callback()
  host.emit(agent)
  assert.deepEqual(calls, [agent])
  assert.deepEqual(filters, [{ deny: ['cowork_route'] }])
  cleanup()
  assert.equal(host.listeners.length, 0)
})
