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
  buildPlanProjection,
  fetchPlanRuntime,
  fetchPlanSnapshot,
  fetchPlanTimeline,
  pendingInboxCountOf,
  projectDefaultsOf,
  resolvePlanInbox,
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
