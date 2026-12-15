/**
 * Plan panel wire reads and the local projection: validation of untrusted
 * snapshot/runtime/timeline bodies, error envelopes, default plan selection
 * and projection indexing.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const { PanelApiError } = await import('../../../src/client/api.ts')
const {
  addMemoryPolicy,
  buildPlanProjection,
  fetchPlanActivity,
  fetchPlanMemory,
  fetchPlanNotifications,
  fetchPlanRuntime,
  fetchPlanSnapshot,
  fetchPlanStudio,
  fetchPlanTimeline,
  loadMemoryPanelData,
  loadTopicPanelData,
  pendingInboxCountOf,
  projectDefaultsOf,
  resolvePlanInbox,
  revokePlanInterjection,
  savePlanRunParams,
  saveProjectRunDefaults,
  selectPlan,
} = await import('../../../src/client/plan/plan-data.ts')
const { DEFAULT_RUN_PARAMS } = await import('../../../src/protocol/defaults.ts')
const { plan } = await import('../../fixtures/plan-builders.mjs')

function responseOf(status, body, { failJson = false } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      if (failJson) throw new Error('not json')
      return body
    },
  }
}

function withFetch(responses, run) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    return responses.shift()
  }
  return Promise.resolve(run(calls)).finally(() => {
    globalThis.fetch = original
  })
}

const signal = new AbortController().signal

test('fetchPlanSnapshot reads one session snapshot with a query string', async () => {
  const body = {
    plans: [], features: [], tasks: [], assignments: [], inbox: [], patchProposals: [],
    suspensions: [], projectRunParams: {}, seq: 7,
  }
  await withFetch([responseOf(200, body)], async (calls) => {
    const result = await fetchPlanSnapshot('session-1', signal)
    assert.equal(result, body)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, '/api/cowork/snapshot?sessionId=session-1')
    assert.equal(calls[0].init.method, 'GET')
    assert.equal(calls[0].init.cache, 'no-store')
    assert.equal(calls[0].init.credentials, 'same-origin')
    assert.equal(calls[0].init.signal, signal)
  })
})

test('fetchPlanSnapshot rejects a malformed body', async () => {
  await withFetch([responseOf(200, { plans: [], seq: 1 })], async () => {
    await assert.rejects(fetchPlanSnapshot('session-1', signal), (error) => {
      assert.ok(error instanceof PanelApiError)
      assert.equal(error.code, 'internal')
      assert.equal(error.path, '/api/cowork/snapshot')
      return true
    })
  })
})

test('fetchPlanRuntime validates topics, health and seq', async () => {
  const body = { topics: [], health: { inFlight: 0 }, seq: 3 }
  await withFetch([responseOf(200, body), responseOf(200, { topics: 'no', health: {}, seq: 3 })], async (calls) => {
    assert.equal(await fetchPlanRuntime('session-1', signal), body)
    assert.equal(calls[0].url, '/api/cowork/runtime?sessionId=session-1')
    await assert.rejects(fetchPlanRuntime('session-1', signal), (error) => {
      assert.ok(error instanceof PanelApiError)
      assert.equal(error.path, '/api/cowork/runtime')
      return true
    })
  })
})

test('fetchPlanTimeline validates spans, buckets and lanes', async () => {
  const body = { spans: [], tokenBuckets: [], lanes: [] }
  await withFetch([responseOf(200, body), responseOf(200, { spans: [], tokenBuckets: [], lanes: 'x' })], async (calls) => {
    assert.equal(await fetchPlanTimeline('session-1', 'plan/1', signal), body)
    assert.equal(calls[0].url, '/api/cowork/plans/plan%2F1/timeline?sessionId=session-1')
    await assert.rejects(fetchPlanTimeline('session-1', 'plan/1', signal), (error) => {
      assert.ok(error instanceof PanelApiError)
      assert.equal(error.path, '/api/cowork/plans/plan%2F1/timeline')
      return true
    })
  })
})

test('resolvePlanInbox posts the JSON action and reads the envelope', async () => {
  await withFetch([responseOf(200, { ok: true })], async (calls) => {
    await resolvePlanInbox('session-1', 'item/1', 'apply_patch', '备注')
    assert.equal(calls[0].url, '/api/cowork/inbox/item%2F1/resolve')
    assert.equal(calls[0].init.method, 'POST')
    assert.equal(calls[0].init.headers['content-type'], 'application/json')
    assert.deepEqual(JSON.parse(calls[0].init.body), { sessionId: 'session-1', actionId: 'apply_patch', note: '备注' })
  })
  await withFetch([responseOf(200, { ok: true })], async (calls) => {
    await resolvePlanInbox('session-1', 'item-2', 'reject_patch')
    assert.deepEqual(JSON.parse(calls[0].init.body), { sessionId: 'session-1', actionId: 'reject_patch', note: '' })
  })
})

test('readJson preserves contract errors and rejects non-JSON or non-object bodies', async () => {
  await withFetch([responseOf(404, { error: { code: 'unknown_plan', message: '计划不存在' } })], async () => {
    await assert.rejects(fetchPlanSnapshot('session-1', signal), (error) => {
      assert.ok(error instanceof PanelApiError)
      assert.equal(error.code, 'unknown_plan')
      assert.equal(error.message, '计划不存在')
      assert.equal(error.path, '/api/cowork/snapshot')
      return true
    })
  })
  await withFetch([responseOf(500, null)], async () => {
    await assert.rejects(fetchPlanSnapshot('session-1', signal), (error) => {
      assert.ok(error instanceof PanelApiError)
      assert.equal(error.code, 'unknown')
      assert.equal(error.message, '请求失败（500）')
      return true
    })
  })
  await withFetch([responseOf(200, [])], async () => {
    await assert.rejects(fetchPlanSnapshot('session-1', signal), /无法识别的内容/)
  })
  await withFetch([responseOf(200, null, { failJson: true })], async () => {
    await assert.rejects(fetchPlanSnapshot('session-1', signal), (error) => {
      assert.ok(error instanceof PanelApiError)
      assert.equal(error.code, 'internal')
      return true
    })
  })
})

test('selectPlan prefers the earliest plan and breaks ties by plan id', () => {
  assert.equal(selectPlan({ plans: [] }), null)
  const later = plan({ planId: 'P-b', projectId: 'proj', createdAt: '2026-12-05T07:00:00.000Z' })
  const earlier = plan({ planId: 'P-a', projectId: 'proj', createdAt: '2026-12-05T06:00:00.000Z' })
  const tie = plan({ planId: 'P-0', projectId: 'proj', createdAt: '2026-12-05T06:00:00.000Z' })
  assert.equal(selectPlan({ plans: [later, earlier, tie] }), tie)
})

test('buildPlanProjection indexes every slice and preserves suspensions', () => {
  const planOne = plan({ planId: 'P1', projectId: 'proj' })
  const feature = { featureId: 'F1' }
  const task = { taskId: 'T1' }
  const assignment = { assignmentId: 'A1', taskId: 'T1' }
  const inbox = { itemId: 'I1', resolvedAt: null }
  const proposal = { proposalId: 'PP1' }
  const suspensions = [{ from: '2026-12-05T05:00:00.000Z', to: '2026-12-05T05:10:00.000Z' }]
  const projection = buildPlanProjection({
    plans: [planOne],
    features: [feature],
    tasks: [task],
    assignments: [assignment],
    inbox: [inbox],
    patchProposals: [proposal],
    suspensions,
  })
  assert.equal(projection.plans.get('P1'), planOne)
  assert.equal(projection.features.get('F1'), feature)
  assert.equal(projection.tasks.get('T1'), task)
  assert.equal(projection.assignments.get('A1'), assignment)
  assert.equal(projection.inbox.get('I1'), inbox)
  assert.equal(projection.proposals.get('PP1'), proposal)
  assert.equal(projection.suspensions, suspensions)
})

test('projectDefaultsOf merges project overrides and pendingInboxCountOf counts open items', () => {
  const defaults = projectDefaultsOf({ projectRunParams: { maxActiveTopics: 9 } })
  assert.equal(defaults.maxActiveTopics, 9)
  assert.equal(defaults.featureBindsTopic, DEFAULT_RUN_PARAMS.featureBindsTopic)
  assert.equal(
    pendingInboxCountOf({ inbox: [{ resolvedAt: null }, { resolvedAt: '2026-12-05T06:00:00.000Z' }, { resolvedAt: null }] }),
    2,
  )
})


test('memory, notifications, activity and studio reads validate their arrays', async () => {
  const memory = { rules: [], runParamRules: [], conventions: [], planSummaries: [] }
  const notifications = { entries: [], unread: 0, readUpToSeq: 0 }
  const studio = { entries: [] }
  const activity = { entries: [] }
  await withFetch([
    responseOf(200, memory), responseOf(200, { rules: [] }),
    responseOf(200, notifications), responseOf(200, { entries: [], unread: 0 }),
    responseOf(200, activity), responseOf(200, { entries: 'no' }),
    responseOf(200, studio), responseOf(200, { entries: null }),
  ], async (calls) => {
    assert.equal(await fetchPlanMemory('session-1', signal), memory)
    assert.equal(calls[0].url, '/api/cowork/memory?sessionId=session-1')
    await assert.rejects(fetchPlanMemory('session-1', signal), /无法识别的内容/)
    assert.equal(await fetchPlanNotifications('session-1', signal), notifications)
    assert.equal(calls[2].url, '/api/cowork/notifications?sessionId=session-1&limit=200')
    await assert.rejects(fetchPlanNotifications('session-1', signal), /无法识别的内容/)
    assert.deepEqual(await fetchPlanActivity('session-1', signal), [])
    assert.equal(calls[4].url, '/api/cowork/activity?sessionId=session-1&limit=200')
    await assert.rejects(fetchPlanActivity('session-1', signal), /无法识别的内容/)
    assert.deepEqual(await fetchPlanStudio('session-1', signal), [])
    assert.equal(calls[6].url, '/api/cowork/studio?sessionId=session-1')
    await assert.rejects(fetchPlanStudio('session-1', signal), /无法识别的内容/)
  })
})

test('run-params writes return issues and preserve contract errors', async () => {
  await withFetch([
    responseOf(200, { ok: false, issues: [{ field: 'deadlines.heartbeatMinutes', code: 'out_of_range' }, { field: 'x', code: 'weird' }, 'junk'] }),
    responseOf(200, { ok: true }),
    responseOf(200, { ok: true, rev: 4, issues: [{ field: 'models.topic' }] }),
    responseOf(200, { ok: true }),
    responseOf(200, { rev: 1 }),
    responseOf(404, { error: { code: 'unknown_plan', message: '计划不存在' } }),
  ], async (calls) => {
    const defaults = await saveProjectRunDefaults('session-1', { maxActiveTopics: 4 })
    assert.deepEqual(defaults, {
      ok: false,
      rev: null,
      issues: [{ field: 'deadlines.heartbeatMinutes', code: 'out_of_range' }, { field: 'x', code: 'invalid' }],
    })
    assert.equal(calls[0].url, '/api/cowork/run-params/defaults')
    assert.deepEqual(JSON.parse(calls[0].init.body), { sessionId: 'session-1', runParams: { maxActiveTopics: 4 } })
    assert.deepEqual(await saveProjectRunDefaults('session-1', {}), { ok: true, rev: null, issues: [] })
    const planResult = await savePlanRunParams('session-1', 'plan/1', { maxActiveTopics: 2 })
    assert.deepEqual(planResult, { ok: true, rev: 4, issues: [{ field: 'models.topic', code: 'invalid' }] })
    assert.equal(calls[2].url, '/api/cowork/plans/plan%2F1/run-params')
    assert.deepEqual(await savePlanRunParams('session-1', 'plan/2', {}), { ok: true, rev: null, issues: [] })
    await assert.rejects(savePlanRunParams('session-1', 'plan/3', {}), /无法识别的内容/)
    await assert.rejects(savePlanRunParams('session-1', 'plan/1', {}), (error) => {
      assert.equal(error.code, 'unknown_plan')
      assert.equal(error.path, '/api/cowork/plans/plan%2F1/run-params')
      return true
    })
  })
})

test('memory policy add and interjection revoke post their bodies', async () => {
  await withFetch([
    responseOf(200, { ok: true, policyId: 'policy-9', rev: 3 }),
    responseOf(200, { ok: false }),
    responseOf(200, { rev: 3 }),
    responseOf(200, { ok: true }),
    responseOf(400, { error: { code: 'empty_text', message: '内容不能为空' } }),
  ], async (calls) => {
    assert.deepEqual(await addMemoryPolicy('session-1', '不要改协议'), { ok: true, policyId: 'policy-9', rev: 3 })
    assert.equal(calls[0].url, '/api/cowork/memory/policies')
    assert.deepEqual(JSON.parse(calls[0].init.body), { sessionId: 'session-1', text: '不要改协议' })
    assert.deepEqual(await addMemoryPolicy('session-1', ''), { ok: false, policyId: null, rev: null })
    await assert.rejects(addMemoryPolicy('session-1', ''), /无法识别的内容/)
    await revokePlanInterjection('session-1', 'ij/1')
    assert.equal(calls[3].url, '/api/cowork/interjections/ij%2F1/revoke')
    assert.deepEqual(JSON.parse(calls[3].init.body), { sessionId: 'session-1' })
    await assert.rejects(revokePlanInterjection('session-1', 'ij-2'), (error) => {
      assert.equal(error.code, 'empty_text')
      return true
    })
  })
})

test('panel loaders fetch every slice together', async () => {
  const snapshot = { plans: [], features: [], tasks: [], assignments: [], inbox: [], patchProposals: [], suspensions: [], projectRunParams: {}, seq: 1 }
  const runtime = { topics: [], health: {}, seq: 1 }
  const notifications = { entries: [{ seq: 1 }], unread: 1, readUpToSeq: 0 }
  const memory = { rules: [], runParamRules: [], conventions: [], planSummaries: [] }
  const activity = { entries: [{ seq: 1 }] }
  const studio = { entries: [{ entryId: 'decision:D1' }] }
  await withFetch([
    responseOf(200, snapshot), responseOf(200, runtime), responseOf(200, notifications),
    responseOf(200, snapshot), responseOf(200, memory), responseOf(200, studio), responseOf(200, activity),
  ], async (calls) => {
    const topic = await loadTopicPanelData('session-1', signal)
    assert.equal(topic.snapshot, snapshot)
    assert.equal(topic.runtime, runtime)
    assert.deepEqual(topic.notifications, [{ seq: 1 }])
    assert.equal(calls.length, 3)
    const memoryData = await loadMemoryPanelData('session-1', signal)
    assert.equal(memoryData.snapshot, snapshot)
    assert.equal(memoryData.memory, memory)
    assert.deepEqual(memoryData.studio, [{ entryId: 'decision:D1' }])
    assert.deepEqual(memoryData.activity, [{ seq: 1 }])
  })
})
