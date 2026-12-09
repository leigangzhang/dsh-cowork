import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * M9.3b contract tests for `cowork_route`: the three layers wired to the
 * canonical v2 index, the read point, the model fallback, the bounded payload
 * and activity rows, and the correction write path M11 will call.
 *
 * The host ports and the LLM port are deterministic fakes; the project store is
 * the real one under `os.tmpdir()`. The structured router itself is covered by
 * `tests/domains/routing/routing.test.mjs` and the model module by `tests/domains/routing/router-model.test.mjs`;
 * these cases prove the wiring between them.
 */
import { makeSeedProject, makeTopicFixture, withRepo } from '../support/inbox-fixtures.mjs'

const { registerCoworkTools } = await import('../../src/app/tools.ts')
const { ProjectStore } = await import('../../src/store/project-store.ts')
const { applyRouteCorrectionToStore } = await import('../../src/tools/route.ts')
const { ERROR_CODES, TOPIC_ERROR_CODES } = await import('../../src/platform/tool-model.ts')

const NOW_ISO = '2026-11-07T10:00:00.000Z'
const NOW_MS = Date.parse(NOW_ISO)
const STALE_ISO = '2026-10-01T00:00:00.000Z'
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

const ROUTING = {
  enabled: true,
  provider: 'fake-provider',
  model: 'fake-model',
  effort: 'off',
  timeoutMs: 2000,
  maxTokens: 256,
}

function fakeHost() {
  const registry = new Map()
  return {
    tools: {
      register(definition) {
        registry.set(definition.name, definition)
        return () => registry.delete(definition.name)
      },
    },
    registry,
  }
}

function fakeExec(sessionId, cwd) {
  return { agent: { id: sessionId, session: { header: { cwd } } } }
}

/** Recording host ports; the LLM port is injected per test. */
function fakeDeps(overrides = {}) {
  const createCalls = []
  const promptCalls = []
  let created = 0
  const deps = {
    createCalls,
    promptCalls,
    sessionController: {
      async create(options) {
        createCalls.push(options)
        created += 1
        return { sessionId: `session-created-${created}`, workspaceId: 'workspace-1', agentPreset: options.agentPreset }
      },
      async rename({ title }) { return { title, seq: 1 } },
      async prompt(request) {
        promptCalls.push(request)
        return { accepted: true }
      },
      async list() { return { items: [] } },
      async inspect(sessionId) { return { meta: { id: sessionId } } },
    },
    workspaceRegistry: {
      async resolveByPath(path) { return { id: 'workspace-1', path } },
      async create(path) { return { id: 'workspace-1', path } },
      async delete() { return true },
      async archiveSession() {},
    },
    agentPresets: {},
    clock: () => new Date(NOW_ISO),
    routing: { ...ROUTING },
    ...overrides,
  }
  return deps
}

/** A deterministic LLM port that records every request. */
function llmPort(handler) {
  const calls = []
  return {
    calls,
    async run(request, signal) {
      calls.push(request)
      return handler(request, calls.length, signal)
    },
  }
}


const topic = makeTopicFixture({
  topicId: 'session-a',
  title: 'topic a',
  createdAt: STALE_ISO,
  updatedAt: STALE_ISO,
  lastActiveAt: NOW_ISO,
})

const seedProject = makeSeedProject({ clock: () => new Date(NOW_ISO) })

function routeTool(deps) {
  const host = fakeHost()
  registerCoworkTools(host, deps)
  const tool = host.registry.get('cowork_route')
  assert.ok(tool, 'the assembly must register cowork_route')
  return tool
}

const promptText = (call) => call.content[0].text

test('focus adds one point to a structured candidate and never calls the model', async () => {
  await withRepo(async (repoPath) => {
    const port = llmPort(() => '{"topicId":null,"confidence":0.1}')
    await seedProject(repoPath, [topic({ topicId: 'session-focus', title: '修复路由' })], {
      overrides: { masterFocusTopicId: 'session-focus' },
    })
    const deps = fakeDeps({ llmRoutingPort: port })
    const result = await routeTool(deps).execute({ intent: '修复路由' }, fakeExec('session-master', repoPath))

    assert.equal(result.ok, true)
    assert.equal(result.action, 'reuse')
    assert.equal(result.topicId, 'session-focus')
    assert.equal(result.reason, 'layer2:top-candidate(score=7,margin=7)')
    assert.equal(result.modelUsed, false)
    assert.equal(port.calls.length, 0, 'the focus bonus must not call the model')
    assert.equal(deps.promptCalls.length, 1)
    assert.equal(deps.promptCalls[0].sessionId, 'session-focus')
    assert.equal(promptText(deps.promptCalls[0]), '修复路由')

    const store = new ProjectStore({ repoPath, clock: () => new Date(NOW_ISO) })
    const activity = await store.readActivity()
    assert.ok(activity.events.some((event) => event.type === 'route-reused' && event.topicId === 'session-focus'))
    // Reuse is not an assignment: the card already exists, so no 1:1 notice is
    // emitted for the route-reused event.
    assert.equal(activity.events.some((event) => event.type === 'topic-created'), false)
    assert.equal(activity.events.some((event) => event.details?.notice !== undefined), false)
    assert.deepEqual(await store.readNotices(), { version: 1, notices: [] })
  })
})

test('an unrelated intent is not reused to the previous route target', async () => {
  await withRepo(async (repoPath) => {
    const port = llmPort(() => '{"topicId":null,"confidence":0.1}')
    await seedProject(repoPath, [topic({ topicId: 'session-a', title: 'static homepage' })])
    const deps = fakeDeps({ llmRoutingPort: port })
    const route = routeTool(deps)

    const first = await route.execute(
      { intent: '做静态主页', topicId: 'session-a' },
      fakeExec('session-master', repoPath),
    )
    assert.equal(first.action, 'reuse')

    const second = await route.execute({
      intent: '写 tools/wordcount.py 的字数统计',
      title: 'Word count tool',
      scope: 'Owns the word count script',
    }, fakeExec('session-master', repoPath))

    assert.equal(second.ok, true)
    assert.equal(second.action, 'create', 'the previous route target is not a locality fallback')
    assert.notEqual(second.topicId, 'session-a')
    assert.equal(port.calls.length, 0)

    const store = new ProjectStore({ repoPath, clock: () => new Date(NOW_ISO) })
    const document = await store.readIndexDocument()
    assert.equal('lastRouteTopicId' in document, false, 'the retired index field is never written')
  })
})

test('a routed topic appends a brief to the prompt when reusing', async () => {
  await withRepo(async (repoPath) => {
    const port = llmPort(() => '{"topicId":null,"confidence":0.1}')
    await seedProject(repoPath, [topic({ topicId: 'session-a', title: '修复路由' })])
    const deps = fakeDeps({ llmRoutingPort: port })
    const result = await routeTool(deps).execute(
      { intent: '修复路由', brief: '加个边界测试' },
      fakeExec('session-master', repoPath),
    )

    assert.equal(result.action, 'reuse')
    assert.equal(result.topicId, 'session-a')
    assert.equal(port.calls.length, 0)
    assert.equal(promptText(deps.promptCalls[0]), '修复路由\n\n加个边界测试')
  })
})

test('layer 2 reuses a clear structured winner', async () => {
  await withRepo(async (repoPath) => {
    const port = llmPort(() => '{"topicId":null,"confidence":0.1}')
    await seedProject(repoPath, [topic({ topicId: 'session-a', title: '修复路由' })])
    const deps = fakeDeps({ llmRoutingPort: port })
    const result = await routeTool(deps).execute({
      intent: '修复路由',
      title: 'Fix routing',
      scope: 'Owns the routing fix',
    }, fakeExec('session-master', repoPath))

    assert.equal(result.action, 'reuse')
    assert.equal(result.topicId, 'session-a')
    assert.match(result.reason, /^layer2:/)
    assert.equal(result.candidates[0].score, 6)
    assert.ok(result.candidates[0].reasons.some((reason) => reason.startsWith('title-overlap:')))
    assert.equal(port.calls.length, 0)
  })
})

test('a no-hit route creates a topic with the cowork-topic preset and both activities', async () => {
  await withRepo(async (repoPath) => {
    const port = llmPort(() => '{"topicId":null,"confidence":0.1}')
    await seedProject(repoPath, [topic({ topicId: 'session-a', title: 'unrelated english subject' })])
    const deps = fakeDeps({ llmRoutingPort: port })
    const result = await routeTool(deps).execute({
      intent: '写一个全新的部署脚本 alpha',
      title: 'Deploy script',
      scope: 'Owns the new deployment script',
      ownedPaths: ['tools/deploy.sh'],
    }, fakeExec('session-master', repoPath))

    assert.equal(result.action, 'create')
    assert.equal(port.calls.length, 0)
    assert.equal(result.title, 'Deploy script')
    assert.equal(result.scope, 'Owns the new deployment script')
    assert.deepEqual(result.ownedPaths, ['tools/deploy.sh'])
    assert.equal(deps.createCalls.length, 1)
    assert.equal(deps.createCalls[0].agentPreset, 'cowork-topic')
    assert.equal(deps.promptCalls.length, 1)
    assert.equal(deps.promptCalls[0].sessionId, result.topicId)
    assert.match(promptText(deps.promptCalls[0]), /写一个全新的部署脚本 alpha/)
    assert.ok(promptText(deps.promptCalls[0]).length <= 2000)

    const store = new ProjectStore({ repoPath, clock: () => new Date(NOW_ISO) })
    const document = await store.readIndexDocument()
    assert.equal('lastRouteTopicId' in document, false)
    const createdTopic = document.topics.find((entry) => entry.topicId === result.topicId)
    assert.equal(createdTopic.title, 'Deploy script')
    assert.equal(createdTopic.scope, 'Owns the new deployment script')
    assert.deepEqual(createdTopic.ownedPaths, ['tools/deploy.sh'])
    const activity = await store.readActivity()
    const types = activity.events.map((event) => event.type)
    assert.ok(types.includes('topic-created'))
    assert.ok(types.includes('route-created'))

    // Assignment is the same 1:1 event `cowork_topic_create` emits: one master
    // message and one topic card, recorded through the notice ledger.
    const created = activity.events.find((event) => event.type === 'topic-created')
    assert.equal(created.details.notice.kind, 'assignment')
    assert.deepEqual([...created.details.notice.targets], ['master', 'topic'])
    assert.match(created.details.notice.summary, /写一个全新的部署脚本 alpha/)
    const ledger = await store.readNotices()
    assert.deepEqual(
      ledger.notices.map((row) => row.target).sort(),
      ['master', 'topic'],
      'one ledger row per target',
    )
    assert.ok(ledger.notices.every((row) => row.noticeId === created.eventId))
    assert.ok(ledger.notices.every((row) => row.status === 'pending'), 'B mode stays pending')
  })
})

test('a routed topic stores the master-supplied title unchanged', async () => {
  await withRepo(async (repoPath) => {
    await seedProject(repoPath, [])
    const deps = fakeDeps()
    const result = await routeTool(deps).execute({
      intent: 'Start the billing export work',
      title: 'Billing export retry',
      scope: 'Owns the billing export retry',
    }, fakeExec('session-master', repoPath))

    assert.equal(result.action, 'create')
    assert.equal(result.title, 'Billing export retry')

    const store = new ProjectStore({ repoPath, clock: () => new Date(NOW_ISO) })
    const document = await store.readIndexDocument()
    const created = document.topics.find((entry) => entry.topicId === result.topicId)
    assert.equal(created.title, 'Billing export retry', 'the topic keeps the exact master title')
  })
})

test('a routed topic stores the master-supplied scope and ownedPaths', async () => {
  await withRepo(async (repoPath) => {
    await seedProject(repoPath, [])
    const deps = fakeDeps()
    const first = await routeTool(deps).execute({
      intent: 'Start the billing export retry work',
      title: 'Billing export retry',
      scope: 'Owns the billing export retry pipeline',
      ownedPaths: ['tools/billing.py'],
    }, fakeExec('session-master', repoPath))

    assert.equal(first.action, 'create')
    assert.equal(first.scope, 'Owns the billing export retry pipeline')
    assert.deepEqual(first.ownedPaths, ['tools/billing.py'])

    const store = new ProjectStore({ repoPath, clock: () => new Date(NOW_ISO) })
    const document = await store.readIndexDocument()
    const created = document.topics.find((entry) => entry.topicId === first.topicId)
    assert.equal(created.scope, 'Owns the billing export retry pipeline')
    assert.deepEqual(created.ownedPaths, ['tools/billing.py'])

    const second = await routeTool(deps).execute(
      { intent: 'billing export retry 的后续' },
      fakeExec('session-master', repoPath),
    )
    assert.equal(second.action, 'reuse', 'the new profile is a structured signal for the next intent')
    assert.equal(second.topicId, first.topicId)
  })
})

test('creating without a title or scope fails with route/profile-required and creates nothing', async () => {
  await withRepo(async (repoPath) => {
    await seedProject(repoPath, [])
    const deps = fakeDeps()

    const missingScope = await routeTool(deps).execute({
      intent: 'Start a billing export job',
      title: 'Billing export',
    }, fakeExec('session-master', repoPath))

    assert.equal(missingScope.ok, false)
    assert.equal(missingScope.error.code, TOPIC_ERROR_CODES.routeProfileRequired)
    assert.deepEqual(missingScope.error.details.missing, ['scope'])

    const missingTitle = await routeTool(deps).execute({
      intent: 'Start a billing export job',
      scope: 'Owns the billing export',
    }, fakeExec('session-master', repoPath))

    assert.equal(missingTitle.ok, false)
    assert.equal(missingTitle.error.code, TOPIC_ERROR_CODES.routeProfileRequired)
    assert.deepEqual(missingTitle.error.details.missing, ['title'])
    assert.equal(deps.createCalls.length, 0, 'no session is created without a profile')
    assert.equal(deps.promptCalls.length, 0, 'nothing is prompted without a profile')
  })
})

test('invalid ownedPaths fails with topic/invalid-owned-paths and creates nothing', async () => {
  await withRepo(async (repoPath) => {
    await seedProject(repoPath, [])
    const deps = fakeDeps()
    const result = await routeTool(deps).execute({
      intent: 'Start a billing export job',
      title: 'Billing export',
      scope: 'Owns the billing export',
      ownedPaths: [''],
    }, fakeExec('session-master', repoPath))

    assert.equal(result.ok, false)
    assert.equal(result.error.code, TOPIC_ERROR_CODES.topicInvalidOwnedPaths)
    assert.equal(deps.createCalls.length, 0)
    assert.equal(deps.promptCalls.length, 0)
  })
})

test('a short follow-up with no subject fails with route/profile-required', async () => {
  await withRepo(async (repoPath) => {
    await seedProject(repoPath, [topic({ topicId: 'session-a', title: 'billing export' })], {
      overrides: { masterFocusTopicId: 'session-a' },
    })
    const deps = fakeDeps()
    const result = await routeTool(deps).execute({
      intent: '继续',
      title: 'ignored',
      scope: 'ignored',
    }, fakeExec('session-master', repoPath))

    assert.equal(result.ok, false)
    assert.equal(result.error.code, TOPIC_ERROR_CODES.routeProfileRequired)
    assert.equal(result.error.details.focusTopicId, 'session-a')
    assert.equal(deps.createCalls.length, 0)
    assert.equal(deps.promptCalls.length, 0, 'the focus topic is not a fallback for a bare follow-up')
  })
})

test('needs_model sends at most three candidates and reuses the model choice', async () => {
  await withRepo(async (repoPath) => {
    const port = llmPort(() => '{"topicId":"session-b","confidence":0.9}')
    await seedProject(repoPath, [
      topic({ topicId: 'session-c', title: 'alpha beta' }),
      topic({ topicId: 'session-a', title: 'alpha beta' }),
      topic({ topicId: 'session-b', title: 'alpha beta' }),
      topic({ topicId: 'session-d', title: 'alpha beta' }),
      topic({ topicId: 'session-e', title: 'alpha beta' }),
    ])
    const deps = fakeDeps({ llmRoutingPort: port })
    const result = await routeTool(deps).execute({ intent: 'alpha beta' }, fakeExec('session-master', repoPath))

    assert.equal(port.calls.length, 1)
    const candidateLines = port.calls[0].userPrompt.split('\n').filter((line) => line.startsWith('- topicId:'))
    assert.ok(candidateLines.length <= 3, `the model received ${candidateLines.length} candidates`)
    assert.equal(result.action, 'reuse')
    assert.equal(result.topicId, 'session-b')
    assert.equal(result.modelUsed, true)
    assert.equal(result.prompted, true)
    assert.equal(result.candidates.length, 3, 'the payload is bounded to three candidates')
  })
})

test('a model choice of null creates a new topic', async () => {
  await withRepo(async (repoPath) => {
    const port = llmPort(() => '{"topicId":null,"confidence":0.6}')
    await seedProject(repoPath, [
      topic({ topicId: 'session-a', title: 'alpha beta' }),
      topic({ topicId: 'session-b', title: 'alpha beta' }),
    ])
    const deps = fakeDeps({ llmRoutingPort: port })
    const result = await routeTool(deps).execute({
      intent: 'alpha beta',
      title: 'Alpha beta',
      scope: 'Owns the alpha beta work',
    }, fakeExec('session-master', repoPath))

    assert.equal(result.action, 'create')
    assert.equal(result.modelUsed, true)
    assert.equal(result.topicId, 'session-created-1')
  })
})

test('a failing model port falls back to the highest structured candidate', async () => {
  await withRepo(async (repoPath) => {
    const port = llmPort(() => { throw new Error('provider offline') })
    await seedProject(repoPath, [
      topic({ topicId: 'session-a', title: 'alpha beta' }),
      topic({ topicId: 'session-b', title: 'alpha beta' }),
    ])
    const deps = fakeDeps({ llmRoutingPort: port })
    const result = await routeTool(deps).execute({ intent: 'alpha beta' }, fakeExec('session-master', repoPath))

    assert.equal(port.calls.length, 1)
    assert.equal(result.action, 'reuse')
    assert.equal(result.topicId, 'session-a', 'the deterministic tie-break is the fallback target')
    assert.equal(result.modelUsed, false)
    assert.match(result.modelError, /port-error/)
  })
})

test('routing.enabled=false keeps the port untouched and uses the fallback', async () => {
  await withRepo(async (repoPath) => {
    const port = llmPort(() => '{"topicId":null,"confidence":0.1}')
    await seedProject(repoPath, [
      topic({ topicId: 'session-a', title: 'alpha beta' }),
      topic({ topicId: 'session-b', title: 'alpha beta' }),
    ])
    const deps = fakeDeps({
      llmRoutingPort: port,
      routing: { ...ROUTING, enabled: false },
    })
    const result = await routeTool(deps).execute({ intent: 'alpha beta' }, fakeExec('session-master', repoPath))

    assert.equal(port.calls.length, 0)
    assert.equal(result.action, 'reuse')
    assert.equal(result.topicId, 'session-a')
    assert.equal(result.modelUsed, false)
    assert.match(result.modelError, /disabled/)
  })
})

test('an unconfigured model falls back without touching the port', async () => {
  await withRepo(async (repoPath) => {
    const port = llmPort(() => '{"topicId":null,"confidence":0.1}')
    await seedProject(repoPath, [
      topic({ topicId: 'session-a', title: 'alpha beta' }),
      topic({ topicId: 'session-b', title: 'alpha beta' }),
    ])
    const deps = fakeDeps({
      llmRoutingPort: port,
      routing: { ...ROUTING, provider: '', model: '' },
    })
    const result = await routeTool(deps).execute({ intent: 'alpha beta' }, fakeExec('session-master', repoPath))

    assert.equal(port.calls.length, 0)
    assert.equal(result.action, 'reuse')
    assert.equal(result.topicId, 'session-a')
    assert.equal(result.modelUsed, false)
    assert.match(result.modelError, /unconfigured/)
  })
})

test('a blank provider/model is filled from the host default model route', async () => {
  await withRepo(async (repoPath) => {
    const port = llmPort(() => '{"topicId":"session-b","confidence":0.8}')
    await seedProject(repoPath, [
      topic({ topicId: 'session-a', title: 'alpha beta' }),
      topic({ topicId: 'session-b', title: 'alpha beta' }),
    ])
    const deps = fakeDeps({
      llmRoutingPort: port,
      routing: { ...ROUTING, provider: '', model: '' },
      currentModelRoute: () => ({ provider: 'host-provider', model: 'host-model' }),
    })
    const result = await routeTool(deps).execute({ intent: 'alpha beta' }, fakeExec('session-master', repoPath))

    assert.equal(port.calls.length, 1)
    assert.equal(port.calls[0].provider, 'host-provider')
    assert.equal(port.calls[0].model, 'host-model')
    assert.equal(result.topicId, 'session-b')
    assert.equal(result.modelUsed, true)
  })
})

test('an explicit resolved topic returns resolved_match and never prompts the old topic', async () => {
  await withRepo(async (repoPath) => {
    await seedProject(repoPath, [
      topic({
        topicId: 'session-old',
        title: 'old resolved topic',
        status: 'resolved',
        resolvedAt: '2026-10-02T00:00:00.000Z',
        resolvedBy: 'master',
      }),
    ])
    const deps = fakeDeps()
    const result = await routeTool(deps).execute({
      intent: '继续旧主题的工作',
      topicId: 'session-old',
      title: 'Revived invoice preview',
      scope: 'Owns the revived invoice preview',
    }, fakeExec('session-master', repoPath))

    assert.equal(result.action, 'resolved_match')
    assert.deepEqual(result.resolvedMatch, { topicId: 'session-old', title: 'old resolved topic' })
    assert.notEqual(result.topicId, 'session-old')
    assert.equal(deps.promptCalls.length, 1)
    assert.equal(deps.promptCalls[0].sessionId, result.topicId)
    assert.ok(deps.promptCalls.every((call) => call.sessionId !== 'session-old'))
  })
})

test('an explicit missing topic, an over-long brief, and forceCreate+topicId fail closed', async () => {
  await withRepo(async (repoPath) => {
    await seedProject(repoPath, [topic({ topicId: 'session-a' })])
    const deps = fakeDeps()
    const route = routeTool(deps)

    const missing = await route.execute({ intent: 'x', topicId: 'session-missing' }, fakeExec('session-master', repoPath))
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, TOPIC_ERROR_CODES.topicNotFound)

    const longBrief = await route.execute({ intent: 'x', brief: 'y'.repeat(2001) }, fakeExec('session-master', repoPath))
    assert.equal(longBrief.ok, false)
    assert.equal(longBrief.error.code, TOPIC_ERROR_CODES.routeBriefTooLong)

    const conflict = await route.execute({
      intent: 'x',
      forceCreate: true,
      topicId: 'session-a',
    }, fakeExec('session-master', repoPath))
    assert.equal(conflict.ok, false)
    assert.equal(conflict.error.code, TOPIC_ERROR_CODES.routeArgsConflict)
  })
})

test('route activity details are bounded and never contain the intent', async () => {
  await withRepo(async (repoPath) => {
    const secretIntent = 'secret work'
    await seedProject(repoPath, [topic({ topicId: 'session-a', title: secretIntent })], {
      overrides: { masterFocusTopicId: 'session-a' },
    })
    const deps = fakeDeps()
    await routeTool(deps).execute({ intent: secretIntent }, fakeExec('session-master', repoPath))

    const store = new ProjectStore({ repoPath, clock: () => new Date(NOW_ISO) })
    const activity = await store.readActivity()
    const routed = activity.events.find((event) => event.type === 'route-reused')
    assert.ok(routed)
    const serialized = JSON.stringify(routed.details)
    assert.equal(serialized.includes(secretIntent), false, 'the intent is not persisted')
    assert.ok(Array.isArray(routed.details.candidates))
    assert.ok(routed.details.candidates.length <= 3)
    assert.equal(routed.details.modelUsed, false)
    assert.equal(routed.details.confidence, null)
  })
})

test('forceCreate skips the locality layers', async () => {
  await withRepo(async (repoPath) => {
    await seedProject(repoPath, [topic({ topicId: 'session-a', title: 'alpha beta' })], {
      overrides: { masterFocusTopicId: 'session-a' },
    })
    const deps = fakeDeps()
    const result = await routeTool(deps).execute({
      intent: 'alpha beta',
      forceCreate: true,
      title: 'Alpha beta',
      scope: 'Owns the alpha beta work',
    }, fakeExec('session-master', repoPath))

    assert.equal(result.action, 'create')
    assert.notEqual(result.topicId, 'session-a')
  })
})

test('applyRouteCorrectionToStore writes aliases and one route-corrected activity', async () => {
  await withRepo(async (repoPath) => {
    const store = await seedProject(repoPath, [
      topic({ topicId: 'session-a', title: 'billing', digest: 'invoice work' }),
    ])
    const before = (await store.readIndexDocument()).topics[0]

    const corrected = await applyRouteCorrectionToStore(
      store,
      { topicId: 'session-a', intent: '发票 对账' },
      new Date(NOW_ISO),
    )
    assert.equal(corrected.changed, true)
    assert.ok(corrected.added.length > 0)
    assert.deepEqual(corrected.aliases.slice(0, corrected.added.length), corrected.added)

    const after = (await store.readIndexDocument()).topics[0]
    assert.deepEqual(after.aliases, corrected.aliases)
    assert.deepEqual({ ...after, aliases: before.aliases }, before, 'only aliases change')
    const activity = await store.readActivity()
    const routed = activity.events.filter((event) => event.type === 'route-corrected')
    assert.equal(routed.length, 1)
    assert.equal(routed[0].topicId, 'session-a')

    const indexAfterFirst = await readFile(store.indexFile, 'utf8')
    const again = await applyRouteCorrectionToStore(
      store,
      { topicId: 'session-a', intent: '发票 对账' },
      new Date(NOW_MS + DAY_MS),
    )
    assert.equal(again.changed, false, 'a repeated correction adds nothing')
    assert.equal(await readFile(store.indexFile, 'utf8'), indexAfterFirst)
    const finalActivity = await store.readActivity()
    assert.equal(finalActivity.events.filter((event) => event.type === 'route-corrected').length, 1)
  })
})

test('cowork_route settles a >24h silent focus topic to idle before reuse (A5 read point)', async () => {
  await withRepo(async (repoPath) => {
    await seedProject(repoPath, [
      topic({
        topicId: 'session-idle',
        title: 'idle focus topic',
        status: 'active',
        lastActiveAt: new Date(NOW_MS - 25 * HOUR_MS).toISOString(),
      }),
    ], { overrides: { masterFocusTopicId: 'session-idle' } })
    const deps = fakeDeps()

    const result = await routeTool(deps).execute(
      { intent: '继续 idle focus topic 的工作' },
      fakeExec('session-master', repoPath),
    )

    assert.equal(result.ok, true)
    assert.equal(result.action, 'reuse')
    assert.equal(result.topicId, 'session-idle')

    const store = new ProjectStore({ repoPath, clock: () => new Date(NOW_ISO) })
    const document = await store.readIndexDocument()
    const settled = document.topics.find((entry) => entry.topicId === 'session-idle')
    assert.ok(settled, 'the focus topic is still in the index')
    assert.equal(settled.status, 'idle', 'the read point settles the silent topic before routing')
    assert.equal(settled.updatedAt, NOW_ISO)

    const activity = await store.readActivity()
    const changed = activity.events.find(
      (event) => event.type === 'status-changed' && event.topicId === 'session-idle',
    )
    assert.ok(changed, 'the transition records one status-changed event')
    assert.deepEqual(changed.details, { topicId: 'session-idle', from: 'active', to: 'idle' })
    assert.ok(
      activity.events.some((event) => event.type === 'route-reused' && event.topicId === 'session-idle'),
      'the route still reuses the focus topic after it settled to idle',
    )
  })
})

test('cowork_route force-creates beside a four-day silent topic and never archives it (A5 read point)', async () => {
  await withRepo(async (repoPath) => {
    const settledAt = new Date(NOW_MS - 4 * DAY_MS).toISOString()
    await seedProject(repoPath, [
      topic({
        topicId: 'session-stale',
        title: 'finished topic',
        status: 'active',
        lastActiveAt: settledAt,
        digest: 'done work',
        lastDeliveryConfirmedAt: settledAt,
      }),
    ])
    const deps = fakeDeps()

    const result = await routeTool(deps).execute({
      intent: '一个全新的任务',
      forceCreate: true,
      title: '全新的任务',
      scope: 'Owns the new task',
    }, fakeExec('session-master', repoPath))

    assert.equal(result.ok, true)
    assert.equal(result.action, 'create')
    assert.notEqual(result.topicId, 'session-stale')

    const store = new ProjectStore({ repoPath, clock: () => new Date(NOW_ISO) })
    const document = await store.readIndexDocument()
    const settled = document.topics.find((entry) => entry.topicId === 'session-stale')
    assert.ok(settled, 'the stale topic is still in the index')
    assert.equal(settled.status, 'idle', 'the read point only idles; archiving is a user action')
    assert.equal(settled.resolvedBy, null)

    const activity = await store.readActivity()
    const changed = activity.events.find(
      (event) => event.type === 'status-changed' && event.topicId === 'session-stale',
    )
    assert.ok(changed, 'the transition records one status-changed event')
    assert.deepEqual(changed.details, { topicId: 'session-stale', from: 'active', to: 'idle' })
  })
})

test('the read point will not auto-resolve a topic that still has in-flight work items', async () => {
  await withRepo(async (repoPath) => {
    const stale = new Date(NOW_MS - 4 * DAY_MS).toISOString()
    await seedProject(
      repoPath,
      [
        topic({
          topicId: 'session-busy',
          lastActiveAt: stale,
          lastDeliveryConfirmedAt: stale,
          digest: 'delivered work',
        }),
      ],
      {
        workItems: [{
          workItemId: 'wi-busy',
          topicId: 'session-busy',
          path: '/repo/.dsh-cowork/workitems/wi-busy',
          branch: 'cowork/wi-busy',
          baseCommit: 'a'.repeat(40),
          headCommit: 'b'.repeat(40),
          status: 'reviewing',
          createdAt: stale,
          updatedAt: stale,
        }],
      },
    )

    const result = await routeTool(fakeDeps()).execute(
      { intent: 'continue the work', topicId: 'session-busy' },
      fakeExec('session-master', repoPath),
    )

    assert.equal(result.ok, true)
    assert.equal(result.action, 'reuse')

    const store = new ProjectStore({ repoPath, clock: () => new Date(NOW_ISO) })
    const document = await store.readIndexDocument()
    assert.equal(document.topics[0].status, 'idle', 'a reviewing work item keeps the topic from resolving')
    assert.equal(document.topics[0].resolvedAt, null)
  })
})

test('a throwing host default-model lookup is treated as no default', async () => {
  await withRepo(async (repoPath) => {
    const port = llmPort(() => '{"topicId":null,"confidence":0.1}')
    await seedProject(repoPath, [
      topic({ topicId: 'session-a', title: 'alpha beta' }),
      topic({ topicId: 'session-b', title: 'alpha beta' }),
    ])
    const deps = fakeDeps({
      llmRoutingPort: port,
      routing: { ...ROUTING, provider: '', model: '' },
      currentModelRoute: () => {
        throw new Error('host route service unavailable')
      },
    })

    const result = await routeTool(deps).execute({ intent: 'alpha beta' }, fakeExec('session-master', repoPath))

    assert.equal(port.calls.length, 0)
    assert.equal(result.action, 'reuse')
    assert.equal(result.topicId, 'session-a')
    assert.equal(result.modelUsed, false)
    assert.match(result.modelError, /unconfigured/)
  })
})

test('a failed route activity write never rolls the reuse back', async () => {
  await withRepo(async (repoPath) => {
    await seedProject(repoPath, [topic({ topicId: 'session-a', title: 'alpha beta' })], {
      overrides: { masterFocusTopicId: 'session-a' },
    })
    // The activity sink is unusable; the prompt already stands and reuse has no
    // index write to roll back.
    await mkdir(join(repoPath, '.dsh-cowork', 'activity.jsonl'), { recursive: true })

    const result = await routeTool(fakeDeps()).execute({ intent: 'alpha beta' }, fakeExec('session-master', repoPath))

    assert.equal(result.ok, true)
    assert.equal(result.action, 'reuse')
    assert.equal(result.topicId, 'session-a')
    assert.equal(result.prompted, true)
  })
})

test('a failed index write after creating the session archives it and reports the cleanup', async () => {
  await withRepo(async (repoPath) => {
    await seedProject(repoPath, [])
    const storeDir = join(repoPath, '.dsh-cowork')
    const deps = fakeDeps()
    deps.workspaceRegistry.archiveSession = async () => {
      throw new Error('archive refused by host')
    }
    // The lifecycle read point has already run; the post-create index write is
    // the next one, so the project directory goes read-only at session creation.
    deps.sessionController.create = async () => {
      await chmod(storeDir, 0o555)
      return { sessionId: 'session-created-1', workspaceId: 'workspace-1', agentPreset: 'cowork-topic' }
    }
    try {
      const result = await routeTool(deps).execute(
        {
          intent: 'a brand new subject',
          forceCreate: true,
          title: 'A brand new subject',
          scope: 'Owns the brand new subject',
        },
        fakeExec('session-master', repoPath),
      )

      assert.equal(result.ok, false)
      assert.equal(result.error.code, 'tool/internal')
      assert.equal(result.error.details.topicId, 'session-created-1')
      assert.deepEqual(result.error.details.cleanup, {
        archived: false,
        error: 'archive refused by host',
      })
    } finally {
      await chmod(storeDir, 0o755)
    }
  })
})

test('a failed index write archives the fresh session when the host accepts it', async () => {
  await withRepo(async (repoPath) => {
    await seedProject(repoPath, [])
    const storeDir = join(repoPath, '.dsh-cowork')
    const deps = fakeDeps()
    deps.sessionController.create = async () => {
      await chmod(storeDir, 0o555)
      return { sessionId: 'session-created-1', workspaceId: 'workspace-1', agentPreset: 'cowork-topic' }
    }
    try {
      const result = await routeTool(deps).execute(
        {
          intent: 'a brand new subject',
          forceCreate: true,
          title: 'A brand new subject',
          scope: 'Owns the brand new subject',
        },
        fakeExec('session-master', repoPath),
      )

      assert.equal(result.ok, false)
      assert.equal(result.error.details.topicId, 'session-created-1')
      assert.deepEqual(result.error.details.cleanup, { archived: true, error: null })
    } finally {
      await chmod(storeDir, 0o755)
    }
  })
})

test('a corrupt index fails the route as a mapped store error', async () => {
  await withRepo(async (repoPath) => {
    await mkdir(join(repoPath, '.dsh-cowork'), { recursive: true })
    await writeFile(join(repoPath, '.dsh-cowork', 'index.json'), '{not json\n')

    const result = await routeTool(fakeDeps()).execute({ intent: 'alpha beta' }, fakeExec('session-master', repoPath))

    assert.equal(result.ok, false)
    assert.equal(result.error.code, ERROR_CODES.storeCorrupt)
  })
})
