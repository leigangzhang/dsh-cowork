import test from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import '../support/ts-hook.mjs'
import {
  MASTER,
  MEMBER,
  NOW,
  PROJECT_ID,
  appendDocument,
  appendInboxItem,
  get,
  planDraft,
  planPanelFixture,
  post,
  servePanel,
  withSession,
} from '../support/plan-panel-fixtures.mjs'

async function withPanel(options, run, fixtureOptions = {}) {
  const fixture = await planPanelFixture(fixtureOptions)
  const server = await servePanel(fixture, options)
  try {
    return await run({ fixture, server })
  } finally {
    await server.close()
    await fixture.cleanup()
  }
}

async function importPlan(fixture, overrides = {}) {
  const result = await fixture.runtime.importPlan({ draft: planDraft(overrides) })
  return result.planId
}

/** Raw request with arbitrary Host/Origin headers (fetch forbids overriding Host). */
function rawRequest({ port, path, method = 'GET', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

test('GET /snapshot returns the protocol shape, effective run params, and sorted proposals', async () => {
  await withPanel({}, async ({ fixture, server }) => {
    const empty = await server.json(withSession('/api/cowork/snapshot'), get())
    assert.equal(empty.status, 200)
    assert.equal(empty.body.protocolVersion, '2.0.0')
    assert.equal(empty.body.projectId, PROJECT_ID)
    assert.equal(empty.body.seq, 0)
    assert.deepEqual(empty.body.plans, [])
    assert.equal(empty.body.runParams.maxActiveTopics, 3)

    await server.json('/api/cowork/run-params/defaults', post({ sessionId: MASTER, runParams: { maxActiveTopics: 4 } }))
    const first = await importPlan(fixture, { runParams: { maxActiveTopics: 6 } })
    fixture.clock.advance(60)
    const second = await importPlan(fixture, {
      goal: '第二个',
      features: [{ featureId: 'F2', title: 'F2', dependsOn: [], ownedScope: ['src/b.ts'] }],
      tasks: [{
        taskId: 'T2',
        featureId: 'F2',
        title: 'T2',
        dependsOn: [],
        contract: planDraft().tasks[0].contract,
      }],
    })
    // Two proposals exercise the createdAt sort comparator.
    for (const [index, planId] of [second, first].entries()) {
      const proposal = {
        proposalId: `proposal-${index}`,
        planId,
        patch: { planId, baseRev: 1, reason: `r${index}`, ops: [] },
        features: [],
        tasks: [],
        cancelledTaskIds: [],
        approvalReasons: [],
        issues: [],
        inboxItemId: `inbox-${index}`,
        status: 'open',
        createdAt: `2026-12-1${index}T00:00:00.000Z`,
        resolvedAt: null,
      }
      await fixture.events.append([{
        at: NOW,
        projectId: PROJECT_ID,
        type: 'plan.patch_proposed',
        actor: 'master',
        payload: { proposal },
      }])
    }
    await fixture.events.append([{
      at: NOW,
      projectId: PROJECT_ID,
      type: 'host.suspended',
      actor: 'plugin',
      payload: { from: '2026-12-14T00:00:00.000Z', to: '2026-12-14T01:00:00.000Z' },
    }])
    const snap = await server.json(withSession('/api/cowork/snapshot'), get())
    assert.equal(snap.status, 200)
    assert.equal(snap.body.plans.length, 2)
    assert.deepEqual(snap.body.patchProposals.map((entry) => entry.proposalId), ['proposal-0', 'proposal-1'])
    assert.equal(snap.body.runParams.maxActiveTopics, 6, 'the earliest plan override wins')
    assert.equal(snap.body.suspensions.length, 1)
    assert.deepEqual(snap.body.projectRunParams, { maxActiveTopics: 4 })
  })
})

test('GET /plans/:planId returns one plan with its features and tasks', async () => {
  await withPanel({}, async ({ fixture, server }) => {
    const planId = await importPlan(fixture)
    const ok = await server.json(withSession(`/api/cowork/plans/${planId}`), get())
    assert.equal(ok.status, 200)
    assert.equal(ok.body.plan.planId, planId)
    assert.equal(ok.body.features.length, 1)
    assert.equal(ok.body.tasks.length, 1)
    const missing = await server.json(withSession('/api/cowork/plans/nope'), get())
    assert.equal(missing.status, 404)
    assert.equal(missing.body.error.code, 'unknown_plan')
  })
})

test('GET /activity applies before and limit and validates integers', async () => {
  await withPanel({}, async ({ fixture, server }) => {
    const planId = await importPlan(fixture)
    await fixture.runtime.approvePlan(planId)
    const all = await server.json(withSession('/api/cowork/activity'), get())
    assert.equal(all.status, 200)
    assert.ok(all.body.entries.length >= 2)
    assert.ok(all.body.entries.every((entry) => typeof entry.seq === 'number'))
    const limited = await server.json(withSession('/api/cowork/activity?limit=1'), get())
    assert.equal(limited.body.entries.length, 1)
    const before = await server.json(withSession(`/api/cowork/activity?before=${all.body.entries[0].seq}`), get())
    assert.ok(before.body.entries.every((entry) => entry.seq < all.body.entries[0].seq))
    for (const query of ['before=-1', 'before=x', 'limit=0', 'limit=999']) {
      const bad = await server.json(withSession(`/api/cowork/activity?${query}`), get())
      assert.equal(bad.status, 400, query)
      assert.equal(bad.body.error.code, 'request/invalid-query')
    }
  })
})

test('GET /runtime and GET /memory return the observation views', async () => {
  await withPanel({}, async ({ fixture, server }) => {
    await importPlan(fixture)
    const runtime = await server.json(withSession('/api/cowork/runtime'), get())
    assert.equal(runtime.status, 200)
    assert.equal(runtime.body.seq, 2)
    assert.equal(runtime.body.at, NOW)
    const memory = await server.json(withSession('/api/cowork/memory'), get())
    assert.equal(memory.status, 200)
    assert.ok(Array.isArray(memory.body.rules))
    assert.ok(Array.isArray(memory.body.conventions))
  })
})

test('GET /plans/:planId/timeline validates window parameters and plan existence', async () => {
  await withPanel({}, async ({ fixture, server }) => {
    const planId = await importPlan(fixture)
    fixture.clock.advance(300)
    const plain = await server.json(withSession(`/api/cowork/plans/${planId}/timeline`), get())
    assert.equal(plain.status, 200)
    assert.equal(plain.body.planId, planId)
    assert.equal(plain.body.tokenBucketMinutes, 5)
    const windowed = await server.json(
      withSession(`/api/cowork/plans/${planId}/timeline?from=${encodeURIComponent('2026-12-14T11:00:00.000Z')}&to=${encodeURIComponent('2026-12-14T12:00:00.000Z')}&bucketMinutes=10`),
      get(),
    )
    assert.equal(windowed.status, 200)
    assert.equal(windowed.body.tokenBucketMinutes, 10)
    const badFrom = await server.json(withSession(`/api/cowork/plans/${planId}/timeline?from=not-a-time`), get())
    assert.equal(badFrom.status, 400)
    assert.equal(badFrom.body.error.code, 'request/invalid-query')
    const badBucket = await server.json(withSession(`/api/cowork/plans/${planId}/timeline?bucketMinutes=x`), get())
    assert.equal(badBucket.status, 400)
    const missing = await server.json(withSession('/api/cowork/plans/nope/timeline'), get())
    assert.equal(missing.status, 404)
    assert.equal(missing.body.error.code, 'unknown_plan')
  })
})

test('POST /plans/:planId/deadline sets, clears and validates the deadline', async () => {
  await withPanel({}, async ({ fixture, server }) => {
    const planId = await importPlan(fixture)
    const set = await server.json(
      `/api/cowork/plans/${planId}/deadline`,
      post({ sessionId: MASTER, deadline: '2026-12-20T00:00:00.000Z' }),
    )
    assert.equal(set.status, 200)
    assert.deepEqual(set.body, { ok: true, rev: 2 })
    const cleared = await server.json(`/api/cowork/plans/${planId}/deadline`, post({ sessionId: MASTER, deadline: null }))
    assert.deepEqual(cleared.body, { ok: true, rev: 3 })
    const invalid = await server.json(`/api/cowork/plans/${planId}/deadline`, post({ sessionId: MASTER, deadline: 'nope' }))
    assert.deepEqual(invalid.body, { ok: false, rev: 3 })
    const missing = await server.json(`/api/cowork/plans/${planId}/deadline`, post({ sessionId: MASTER }))
    assert.equal(missing.status, 400)
    assert.equal(missing.body.error.code, 'request/invalid-body')
    const wrong = await server.json(`/api/cowork/plans/${planId}/deadline`, post({ sessionId: MASTER, deadline: 5 }))
    assert.equal(wrong.status, 400)
    const unknown = await server.json('/api/cowork/plans/nope/deadline', post({ sessionId: MASTER, deadline: null }))
    assert.equal(unknown.status, 404)
    assert.equal(unknown.body.error.code, 'unknown_plan')
  })
})

test('run-params defaults and plan overrides return validation issues', async () => {
  await withPanel({}, async ({ fixture, server }) => {
    const planId = await importPlan(fixture)
    const badDefault = await server.json(
      '/api/cowork/run-params/defaults',
      post({ sessionId: MASTER, runParams: { maxActiveTopics: 99 } }),
    )
    assert.equal(badDefault.status, 200)
    assert.equal(badDefault.body.ok, false)
    assert.equal(badDefault.body.issues[0].field, 'maxActiveTopics')
    const goodDefault = await server.json(
      '/api/cowork/run-params/defaults',
      post({ sessionId: MASTER, runParams: { maxActiveTopics: 3 } }),
    )
    assert.deepEqual(goodDefault.body, { ok: true, issues: [] })
    const missingPatch = await server.json('/api/cowork/run-params/defaults', post({ sessionId: MASTER }))
    assert.equal(missingPatch.status, 400)

    const badPlan = await server.json(
      `/api/cowork/plans/${planId}/run-params`,
      post({ sessionId: MASTER, runParams: { maxActiveTopics: 99 } }),
    )
    assert.equal(badPlan.status, 200)
    assert.deepEqual(badPlan.body, {
      ok: false,
      rev: null,
      issues: [{ field: 'maxActiveTopics', code: 'out_of_range' }],
    })
    const goodPlan = await server.json(
      `/api/cowork/plans/${planId}/run-params`,
      post({ sessionId: MASTER, runParams: { maxActiveTopics: 2 } }),
    )
    assert.deepEqual(goodPlan.body, { ok: true, rev: 2, issues: [] })
    const unknownPlan = await server.json(
      '/api/cowork/plans/nope/run-params',
      post({ sessionId: MASTER, runParams: { maxActiveTopics: 2 } }),
    )
    assert.equal(unknownPlan.status, 404)
    assert.equal(unknownPlan.body.error.code, 'unknown_plan')
  })
})

test('memory policy and convention routes add, remove, and validate bodies', async () => {
  await withPanel({}, async ({ fixture, server }) => {
    const planId = await importPlan(fixture)
    const added = await server.json('/api/cowork/memory/policies', post({
      sessionId: MASTER,
      planId,
      text: '不要改 tests',
      enforcedBy: 'master',
      check: { kind: 'forbid_path', paths: ['tests/'] },
    }))
    assert.equal(added.status, 200)
    assert.equal(added.body.ok, true)
    assert.ok(added.body.policyId !== null)
    assert.equal(added.body.rev, 2)
    const minimal = await server.json('/api/cowork/memory/policies', post({
      sessionId: MASTER,
      text: '简洁优先',
      enforcedBy: null,
    }))
    assert.equal(minimal.body.ok, true)
    const badCheck = await server.json('/api/cowork/memory/policies', post({
      sessionId: MASTER, text: 'x', check: 'nope',
    }))
    assert.equal(badCheck.status, 400)
    const badEnforced = await server.json('/api/cowork/memory/policies', post({
      sessionId: MASTER, text: 'x', enforcedBy: 7,
    }))
    assert.equal(badEnforced.status, 400)
    const removed = await server.json(
      `/api/cowork/memory/policies/${added.body.policyId}/remove`,
      post({ sessionId: MASTER }),
    )
    assert.deepEqual(removed.body, { ok: true })
    const again = await server.json(
      `/api/cowork/memory/policies/${added.body.policyId}/remove`,
      post({ sessionId: MASTER }),
    )
    assert.deepEqual(again.body, { ok: false })

    const convention = await server.json('/api/cowork/memory/conventions', post({
      sessionId: MASTER, text: '中文回答', paths: ['src/'], topicId: 'topic-1',
    }))
    assert.equal(convention.status, 200)
    assert.ok(convention.body.conventionId !== undefined)
    const plainConvention = await server.json('/api/cowork/memory/conventions', post({
      sessionId: MASTER, text: '无路径', topicId: null,
    }))
    assert.equal(plainConvention.status, 200)
    const badPaths = await server.json('/api/cowork/memory/conventions', post({
      sessionId: MASTER, text: 'x', paths: [1],
    }))
    assert.equal(badPaths.status, 400)
    const removedConvention = await server.json(
      `/api/cowork/memory/conventions/${convention.body.conventionId}/remove`,
      post({ sessionId: MASTER }),
    )
    assert.deepEqual(removedConvention.body, { ok: true })
    const missingConvention = await server.json(
      '/api/cowork/memory/conventions/nope/remove',
      post({ sessionId: MASTER }),
    )
    assert.deepEqual(missingConvention.body, { ok: false })
  })
})

test('notification routes list and mark read', async () => {
  await withPanel({}, async ({ fixture, server }) => {
    await importPlan(fixture)
    const list = await server.json(withSession('/api/cowork/notifications?limit=5'), get())
    assert.equal(list.status, 200)
    assert.ok(Array.isArray(list.body.entries))
    const defaulted = await server.json(withSession('/api/cowork/notifications'), get())
    assert.equal(defaulted.status, 200)
    const badLimit = await server.json(withSession('/api/cowork/notifications?limit=0'), get())
    assert.equal(badLimit.status, 400)
    const read = await server.json('/api/cowork/notifications/read', post({ sessionId: MASTER, upToSeq: 1 }))
    assert.deepEqual(read.body, { ok: true, readUpToSeq: 1 })
    const badRead = await server.json('/api/cowork/notifications/read', post({ sessionId: MASTER, upToSeq: -1 }))
    assert.equal(badRead.status, 400)
    const missingRead = await server.json('/api/cowork/notifications/read', post({ sessionId: MASTER }))
    assert.equal(missingRead.status, 400)
  })
})

test('generated-doc routes list, filter and fetch documents', async () => {
  await withPanel({}, async ({ fixture, server }) => {
    const planId = await importPlan(fixture)
    const all = await server.json(withSession('/api/cowork/generated-docs'), get())
    assert.equal(all.status, 200)
    const docIds = all.body.docs.map((doc) => doc.docId)
    assert.ok(docIds.includes(`plan:${planId}`))
    const filtered = await server.json(
      withSession(`/api/cowork/generated-docs?planId=${planId}&taskId=T1&kind=contract`),
      get(),
    )
    assert.equal(filtered.status, 200)
    assert.ok(filtered.body.docs.every((doc) => doc.kind === 'contract'))
    const view = await server.json(withSession(`/api/cowork/generated-docs/${encodeURIComponent(`plan:${planId}`)}`), get())
    assert.equal(view.status, 200)
    assert.equal(view.body.kind, 'plan')
    assert.equal(typeof view.body.text, 'string')
    const missing = await server.json(withSession('/api/cowork/generated-docs/nope'), get())
    assert.equal(missing.status, 404)
    assert.equal(missing.body.error.code, 'doc_not_found')
  })
})

test('inbox resolve handles plan approval and domain errors', async () => {
  await withPanel({}, async ({ fixture, server }) => {
    const planId = await importPlan(fixture)
    await appendInboxItem(fixture, {
      itemId: 'inbox-plan',
      kind: 'plan-approval',
      priority: 'high',
      title: '批准计划',
      body: '请批准',
      planId,
      taskId: null,
      msgId: null,
      actions: [{ actionId: 'approve', label: '批准', primary: true }],
      createdAt: NOW,
      resolvedAt: null,
    })
    const ok = await server.json('/api/cowork/inbox/inbox-plan/resolve', post({ sessionId: MASTER, actionId: 'approve' }))
    assert.deepEqual(ok.body, { ok: true })
    const snapshot = await fixture.store.snapshot()
    assert.equal(snapshot.plans.get(planId).status, 'active')
    const again = await server.json('/api/cowork/inbox/inbox-plan/resolve', post({ sessionId: MASTER, actionId: 'approve' }))
    assert.equal(again.status, 409)
    assert.equal(again.body.error.code, 'already_resolved')
    const unknownItem = await server.json('/api/cowork/inbox/nope/resolve', post({ sessionId: MASTER, actionId: 'approve' }))
    assert.equal(unknownItem.status, 404)
    assert.equal(unknownItem.body.error.code, 'unknown_item')
    await appendInboxItem(fixture, {
      itemId: 'inbox-open',
      kind: 'question',
      priority: 'normal',
      title: '问题',
      body: '?',
      planId,
      taskId: null,
      msgId: null,
      actions: [{ actionId: 'answer', label: '回答', primary: true }],
      createdAt: NOW,
      resolvedAt: null,
    })
    const unknownAction = await server.json('/api/cowork/inbox/inbox-open/resolve', post({ sessionId: MASTER, actionId: 'nope' }))
    assert.equal(unknownAction.status, 400)
    assert.equal(unknownAction.body.error.code, 'unknown_action')
    const missingAction = await server.json('/api/cowork/inbox/inbox-open/resolve', post({ sessionId: MASTER }))
    assert.equal(missingAction.status, 400)
    const badNote = await server.json('/api/cowork/inbox/inbox-open/resolve', post({ sessionId: MASTER, actionId: 'answer', note: 5 }))
    assert.equal(badNote.status, 400)
  })
})

test('replan patch inbox actions resolve proposals and report missing proposals', async () => {
  await withPanel({}, async ({ fixture, server }) => {
    const planId = await importPlan(fixture)
    const baseProposal = {
      planId,
      patch: { planId, baseRev: 1, reason: '调整', ops: [] },
      features: [],
      tasks: [],
      cancelledTaskIds: [],
      approvalReasons: [],
      issues: [],
      status: 'open',
      createdAt: NOW,
      resolvedAt: null,
    }
    const replanItem = (itemId, extra = {}) => ({
      itemId,
      kind: 'replan',
      priority: 'normal',
      title: '重规划',
      body: '请审批',
      planId,
      taskId: null,
      msgId: null,
      actions: [
        { actionId: 'apply_patch', label: '批准', primary: true },
        { actionId: 'reject_patch', label: '驳回', primary: false },
      ],
      createdAt: NOW,
      resolvedAt: null,
      ...extra,
    })
    await fixture.events.append([
      {
        at: NOW,
        projectId: PROJECT_ID,
        type: 'plan.patch_proposed',
        actor: 'master',
        payload: { proposal: { ...baseProposal, proposalId: 'proposal-reject', inboxItemId: 'inbox-reject' } },
      },
      {
        at: NOW,
        projectId: PROJECT_ID,
        type: 'inbox.item_added',
        actor: 'master',
        payload: { item: replanItem('inbox-reject') },
      },
    ])
    const rejected = await server.json('/api/cowork/inbox/inbox-reject/resolve', post({
      sessionId: MASTER, actionId: 'reject_patch', note: '不改',
    }))
    assert.deepEqual(rejected.body, { ok: true })
    const snapshot = await fixture.store.snapshot()
    assert.equal(snapshot.proposals.get('proposal-reject').status, 'rejected')
    assert.equal(snapshot.inbox.get('inbox-reject').resolvedAt, NOW)

    await fixture.events.append([
      {
        at: NOW,
        projectId: PROJECT_ID,
        type: 'plan.patch_proposed',
        actor: 'master',
        payload: { proposal: { ...baseProposal, proposalId: 'proposal-apply', inboxItemId: 'inbox-apply' } },
      },
      {
        at: NOW,
        projectId: PROJECT_ID,
        type: 'inbox.item_added',
        actor: 'master',
        payload: { item: replanItem('inbox-apply') },
      },
    ])
    const applied = await server.json('/api/cowork/inbox/inbox-apply/resolve', post({
      sessionId: MASTER, actionId: 'apply_patch',
    }))
    assert.deepEqual(applied.body, { ok: true })

    // A closed proposal with an open inbox item maps to already_resolved.
    await fixture.events.append([
      {
        at: NOW,
        projectId: PROJECT_ID,
        type: 'plan.patch_proposed',
        actor: 'master',
        payload: { proposal: { ...baseProposal, proposalId: 'proposal-closed', inboxItemId: 'inbox-closed' } },
      },
      {
        at: NOW,
        projectId: PROJECT_ID,
        type: 'inbox.item_added',
        actor: 'master',
        payload: { item: replanItem('inbox-closed') },
      },
      {
        at: NOW,
        projectId: PROJECT_ID,
        type: 'plan.patch_resolved',
        actor: 'master',
        payload: { proposalId: 'proposal-closed', status: 'rejected', toRev: null },
      },
    ])
    const closed = await server.json('/api/cowork/inbox/inbox-closed/resolve', post({
      sessionId: MASTER, actionId: 'apply_patch',
    }))
    assert.equal(closed.status, 409)
    assert.equal(closed.body.error.code, 'already_resolved')

    // An open replan item without a proposal has no applicable action.
    await fixture.events.append([{
      at: NOW,
      projectId: PROJECT_ID,
      type: 'inbox.item_added',
      actor: 'master',
      payload: { item: replanItem('inbox-orphan') },
    }])
    const orphan = await server.json('/api/cowork/inbox/inbox-orphan/resolve', post({
      sessionId: MASTER, actionId: 'apply_patch',
    }))
    assert.equal(orphan.status, 400)
    assert.equal(orphan.body.error.code, 'unknown_action')

    const missing = await server.json('/api/cowork/inbox/inbox-missing/resolve', post({
      sessionId: MASTER, actionId: 'apply_patch',
    }))
    assert.equal(missing.status, 404)
    assert.equal(missing.body.error.code, 'unknown_item')

    // A non-patch failure inside resolveProposal is rethrown as an internal error.
    await fixture.events.append([
      {
        at: NOW,
        projectId: PROJECT_ID,
        type: 'plan.patch_proposed',
        actor: 'master',
        payload: { proposal: { ...baseProposal, proposalId: 'proposal-boom', inboxItemId: 'inbox-boom' } },
      },
      {
        at: NOW,
        projectId: PROJECT_ID,
        type: 'inbox.item_added',
        actor: 'master',
        payload: { item: replanItem('inbox-boom') },
      },
    ])
    const originalRead = fixture.events.read
    let reads = 0
    fixture.events.read = async (after = 0) => {
      reads += 1
      if (reads >= 2) throw new Error('patch read boom')
      return originalRead.call(fixture.events, after)
    }
    try {
      const logs = []
      const noisy = await servePanel(fixture, { log: (line) => logs.push(line) })
      try {
        const boom = await noisy.json('/api/cowork/inbox/inbox-boom/resolve', post({
          sessionId: MASTER, actionId: 'apply_patch',
        }))
        assert.equal(boom.status, 500)
        assert.equal(boom.body.error.code, 'internal')
        assert.ok(logs.some((line) => line.includes('patch read boom')))
      } finally {
        await noisy.close()
      }
    } finally {
      fixture.events.read = originalRead
    }
  })
})

test('interjection revoke succeeds once and maps domain errors', async () => {
  await withPanel({}, async ({ fixture, server }) => {
    const planId = await importPlan(fixture)
    const interjection = {
      interjectionId: 'interjection-1',
      planId,
      kind: 'policy',
      text: '规则',
      taskId: null,
      effect: { kind: 'policy_added', policyId: 'policy-1' },
      createdAt: NOW,
    }
    await fixture.events.append([{
      at: NOW,
      projectId: PROJECT_ID,
      type: 'interjection.classified',
      actor: 'master',
      payload: { interjection },
    }])
    const ok = await server.json('/api/cowork/interjections/interjection-1/revoke', post({ sessionId: MASTER }))
    assert.deepEqual(ok.body, { ok: true })
    const again = await server.json('/api/cowork/interjections/interjection-1/revoke', post({ sessionId: MASTER }))
    assert.equal(again.status, 409)
    assert.equal(again.body.error.code, 'already_revoked')
    const unknown = await server.json('/api/cowork/interjections/nope/revoke', post({ sessionId: MASTER }))
    assert.equal(unknown.status, 404)
    assert.equal(unknown.body.error.code, 'unknown')

    // A non-domain failure is logged and answered as an internal error.
    await fixture.events.append([{
      at: NOW,
      projectId: PROJECT_ID,
      type: 'interjection.classified',
      actor: 'master',
      payload: { interjection: { ...interjection, interjectionId: 'interjection-broken' } },
    }])
    const original = fixture.store.snapshot
    const logs = []
    const broken = await servePanel(fixture, { log: (message) => logs.push(message) })
    try {
      fixture.store.snapshot = async () => { throw new Error('snapshot boom') }
      const failed = await broken.json('/api/cowork/interjections/interjection-broken/revoke', post({ sessionId: MASTER }))
      assert.equal(failed.status, 500)
      assert.equal(failed.body.error.code, 'internal')
      assert.ok(logs.some((line) => line.includes('snapshot boom')))
    } finally {
      fixture.store.snapshot = original
      await broken.close()
    }
  })
})

test('authentication, membership, same-origin, routing and body limits are enforced', async () => {
  await withPanel({}, async ({ fixture, server }) => {
    const unauth = await server.json(withSession('/api/cowork/snapshot'), {})
    assert.equal(unauth.status, 401)
    assert.equal(unauth.body.error.code, 'request/unauthenticated')

    const missingSession = await server.json('/api/cowork/snapshot', get())
    assert.equal(missingSession.status, 400)
    assert.equal(missingSession.body.error.code, 'request/session-required')
    const unknownSession = await server.json(withSession('/api/cowork/snapshot', 'nope'), get())
    assert.equal(unknownSession.status, 403)
    assert.equal(unknownSession.body.error.code, 'session/unknown')
    fixture.rows.push({ sessionId: 'session-nocwd' }, { sessionId: 'session-foreign', cwd: '/tmp/outside-project' })
    const noCwd = await server.json(withSession('/api/cowork/snapshot', 'session-nocwd'), get())
    assert.equal(noCwd.status, 403)
    assert.equal(noCwd.body.error.code, 'session/cwd-unavailable')
    const foreign = await server.json(withSession('/api/cowork/snapshot', 'session-foreign'), get())
    assert.equal(foreign.status, 403)
    assert.equal(foreign.body.error.code, 'project/not-member')
    const member = await server.json(withSession('/api/cowork/snapshot', MEMBER), get())
    assert.equal(member.status, 200)

    const address = new URL(server.origin)
    const hostOnly = await server.json(withSession('/api/cowork/snapshot'), get({ origin: 'http://other.test' }))
    assert.equal(hostOnly.status, 200, 'fetch does not send the forbidden Origin header')
    const wrongOrigin = await rawRequest({
      port: address.port,
      path: withSession('/api/cowork/snapshot'),
      headers: { host: address.host, origin: 'http://other.test', 'x-test-auth': 'yes' },
    })
    assert.equal(wrongOrigin.status, 403)
    assert.equal(JSON.parse(wrongOrigin.body).error.code, 'request/origin')
    const badOrigin = await rawRequest({
      port: address.port,
      path: withSession('/api/cowork/snapshot'),
      headers: { host: address.host, origin: 'not a url', 'x-test-auth': 'yes' },
    })
    assert.equal(badOrigin.status, 403)
    const raw = await rawRequest({
      port: address.port,
      path: withSession('/api/cowork/snapshot'),
      headers: { host: 'evil.example', 'x-test-auth': 'yes' },
    })
    assert.equal(raw.status, 403)
    assert.equal(JSON.parse(raw.body).error.code, 'request/origin')

    const notFound = await server.json('/api/other', get())
    assert.equal(notFound.status, 404)
    const unknownRoute = await server.json('/api/cowork/nope', get())
    assert.equal(unknownRoute.status, 404)
    assert.equal(unknownRoute.body.error.code, 'request/not-found')
    const badMethod = await server.json(withSession('/api/cowork/snapshot'), post({ sessionId: MASTER }))
    assert.equal(badMethod.status, 405)
    assert.equal(badMethod.body.error.code, 'request/method-not-allowed')
    const badParam = await server.json('/api/cowork/plans/a%2Fb', get())
    assert.equal(badParam.status, 400)
    assert.equal(badParam.body.error.code, 'request/invalid-query')

    // Body content-type, JSON shape and size limits.
    const noType = await server.json('/api/cowork/notifications/read', {
      method: 'POST',
      headers: { 'x-test-auth': 'yes' },
      body: '{}',
    })
    assert.equal(noType.status, 415)
    assert.equal(noType.body.error.code, 'request/content-type')
    const wrongType = await server.json('/api/cowork/notifications/read', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'x-test-auth': 'yes' },
      body: '{}',
    })
    assert.equal(wrongType.status, 415)
    const badJson = await server.json('/api/cowork/notifications/read', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-auth': 'yes' },
      body: '{bad',
    })
    assert.equal(badJson.status, 400)
    assert.equal(badJson.body.error.code, 'request/invalid-body')
    const oversized = await server.json('/api/cowork/notifications/read', post({
      sessionId: MASTER,
      upToSeq: 1,
      pad: 'x'.repeat(9000),
    }))
    assert.equal(oversized.status, 413)
    assert.equal(oversized.body.error.code, 'request/body-too-large')
    const chunked = await rawRequest({
      port: address.port,
      path: '/api/cowork/notifications/read',
      method: 'POST',
      headers: {
        host: address.host,
        'content-type': 'application/json',
        'x-test-auth': 'yes',
        'transfer-encoding': 'chunked',
      },
      body: JSON.stringify({ sessionId: MASTER, upToSeq: 1, pad: 'x'.repeat(9000) }),
    })
    assert.equal(chunked.status, 413)
    const jsonArray = await server.json('/api/cowork/notifications/read', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-auth': 'yes' },
      body: '[1]',
    })
    assert.equal(jsonArray.status, 400)
    assert.equal(jsonArray.body.error.code, 'request/invalid-body')
  })
})

test('missing connection service fails closed and 403 rejections map to forbidden', async () => {
  await withPanel({ connection: null }, async ({ server }) => {
    const closed = await server.json(withSession('/api/cowork/snapshot'), get())
    assert.equal(closed.status, 401)
    assert.equal(closed.body.error.code, 'request/unauthenticated')
  })
  await withPanel({ connection: null, peer: { principal: 'admitted' } }, async ({ server }) => {
    const admitted = await server.json(withSession('/api/cowork/snapshot'), {})
    assert.equal(admitted.status, 200)
  })
  await withPanel({
    connection: { requestRejection: () => 403 },
  }, async ({ server }) => {
    const forbidden = await server.json(withSession('/api/cowork/snapshot'), get())
    assert.equal(forbidden.status, 403)
    assert.equal(forbidden.body.error.code, 'request/forbidden')
  })
})

test('session listing accepts a bare array and enforces the listing timeout', async () => {
  const fixture = await planPanelFixture()
  const arrayServer = await servePanel(fixture, { listSessions: async () => fixture.rows })
  try {
    const ok = await arrayServer.json(withSession('/api/cowork/snapshot'), get())
    assert.equal(ok.status, 200)
  } finally {
    await arrayServer.close()
  }
  const timeoutServer = await servePanel(fixture, {
    listSessions: () => new Promise(() => {}),
    listSessionsTimeoutMs: 5,
  })
  try {
    const timeout = await timeoutServer.json(withSession('/api/cowork/snapshot'), get())
    assert.equal(timeout.status, 504)
    assert.equal(timeout.body.error.code, 'session/list-timeout')
  } finally {
    await timeoutServer.close()
    await fixture.cleanup()
  }
})

test('document and studio routes are part of the same authenticated route table', async () => {
  await withPanel({}, async ({ fixture, server }) => {
    await appendDocument(fixture)
    const doc = await server.json(withSession('/api/cowork/documents/doc-1'), get())
    assert.equal(doc.status, 200)
    assert.equal(doc.body.item.documentId, 'doc-1')
    const studio = await server.json(withSession('/api/cowork/studio'), get())
    assert.equal(studio.status, 200)
    assert.ok(Array.isArray(studio.body.entries))
    const library = await server.json(withSession('/api/cowork/studio/library'), get())
    assert.equal(library.status, 200)
    assert.deepEqual(library.body, { items: [] })
  })
})

test('write routes reject malformed content before touching state', async () => {
  await withPanel({}, async ({ fixture, server }) => {
    await appendDocument(fixture)
    const thread = await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER,
      anchor: { quote: '苹果', prefix: '：', suffix: '很好。', startLine: 3, endLine: 3, revision: 1, start: 7, end: 9 },
      body: '看这里',
    }))
    assert.equal(thread.status, 200)
    assert.equal(typeof thread.body.threadId, 'string')
    const unknown = await server.json('/api/cowork/documents/nope/annotations', post({
      sessionId: MASTER,
      anchor: { quote: '苹果', prefix: '', suffix: '', startLine: 3, endLine: 3, revision: 1, start: 0, end: 2 },
      body: 'x',
    }))
    assert.equal(unknown.status, 404)
    const badAnchor = await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER, anchor: { quote: 1 }, body: 'x',
    }))
    assert.equal(badAnchor.status, 400)
    const badBody = await server.json('/api/cowork/documents/doc-1/annotations', post({
      sessionId: MASTER,
      anchor: { quote: '苹果', prefix: '：', suffix: '很好。', startLine: 3, endLine: 3, revision: 1, start: 7, end: 9 },
      body: 5,
    }))
    assert.equal(badBody.status, 400)
  })
})

test('attachment upload and read routes enforce membership, bounds and path guards', async () => {
  await withPanel({}, async ({ fixture, server }) => {
    await appendDocument(fixture)
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
    const uploaded = await server.json('/api/cowork/documents/doc-1/attachments', post({
      sessionId: MASTER,
      name: 'shot.png',
      mediaType: 'image/png',
      dataBase64: png.toString('base64'),
    }))
    assert.equal(uploaded.status, 200)
    assert.equal(uploaded.body.ok, true)
    assert.equal(uploaded.body.attachment.size, png.byteLength)
    assert.match(uploaded.body.attachment.url, /\/api\/cowork\/documents\/doc-1\/attachments\/upload-/)

    const read = await server.request(uploaded.body.attachment.url, get())
    assert.equal(read.status, 200)
    assert.equal(read.headers.get('content-type'), 'image/png')
    assert.equal(read.headers.get('x-content-type-options'), 'nosniff')
    assert.deepEqual([...new Uint8Array(await read.arrayBuffer())], [...png])

    const tooLarge = await server.json('/api/cowork/documents/doc-1/attachments', post({
      sessionId: MASTER,
      name: 'big.bin',
      mediaType: 'application/octet-stream',
      dataBase64: Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64'),
    }))
    assert.equal(tooLarge.status, 413)
    assert.equal(tooLarge.body.error.code, 'attachment/too-large')

    const badBase64 = await server.json('/api/cowork/documents/doc-1/attachments', post({
      sessionId: MASTER, name: 'x', mediaType: 'text/plain', dataBase64: '***',
    }))
    assert.equal(badBase64.status, 400)
    assert.equal(badBase64.body.error.code, 'request/invalid-body')

    const missingName = await server.json('/api/cowork/documents/doc-1/attachments', post({
      sessionId: MASTER, name: ' ', mediaType: 'text/plain', dataBase64: 'eA==',
    }))
    assert.equal(missingName.status, 400)

    const unknownDoc = await server.json('/api/cowork/documents/nope/attachments', post({
      sessionId: MASTER, name: 'x', mediaType: 'text/plain', dataBase64: 'eA==',
    }))
    assert.equal(unknownDoc.status, 404)
    assert.equal(unknownDoc.body.error.code, 'unknown_item')

    const missingRead = await server.json(withSession('/api/cowork/documents/doc-1/attachments/upload-missing-1'), get())
    assert.equal(missingRead.status, 404)
    assert.equal(missingRead.body.error.code, 'attachment/not-found')
    const traversal = await server.json(withSession('/api/cowork/documents/doc-1/attachments/a..b'), get())
    assert.equal(traversal.status, 404)
    assert.equal(traversal.body.error.code, 'attachment/not-found')
    const encodedSlash = await server.json(withSession('/api/cowork/documents/doc-1/attachments/a%2Fb'), get())
    assert.equal(encodedSlash.status, 400)
    const readUnknownDoc = await server.json(withSession('/api/cowork/documents/nope/attachments/upload-x-1'), get())
    assert.equal(readUnknownDoc.status, 404)
    assert.equal(readUnknownDoc.body.error.code, 'unknown_item')
  })
})
