import test from 'node:test'
import assert from 'node:assert/strict'
import { loadMapping, MAPPING_PATH, validateMapping } from '../../tools/itsaplan/mapping.mjs'
import { parsePlanTaskBlock } from '../../tools/itsaplan/plan-task.mjs'
import { issueToSnapshotTask } from '../../tools/itsaplan/task.mjs'
import { evaluateApproval, UNCONFIRMED_REASON } from '../../tools/itsaplan/approval.mjs'
import { createFakeItsaPlan } from '../support/fake-itsaplan.mjs'
const LOADED = loadMapping()
assert.equal(LOADED.ok, true)
const BASE_MAPPING = LOADED.value
const MAPPING = structuredClone(BASE_MAPPING)
MAPPING.approverUserId = 'user-approver'
MAPPING.options.resources = { heavy: 501, live: 502, record: 503, visual: 504 }
const BLOCK = {
  schemaVersion: 1,
  key: 'PT-1',
  brief: '做一件事。',
  dimension: 'behavior',
  scope: ['tools/itsaplan/**'],
  outOfScope: [],
  acceptance: ['测试通过'],
}
function blockText(overrides = {}) {
  return JSON.stringify({ ...BLOCK, ...overrides }, null, 2)
}
function description(raw = blockText(), before = '', after = '') {
  return `${before}${before === '' ? '' : '\n\n'}正文\n\n\`\`\`plan-task\n${raw}\n\`\`\`\n${after}`
}
function makeIssue(overrides = {}) {
  const fields = overrides.fields ?? [
    { fieldId: MAPPING.fields.sensitivity, optionIds: [1] },
    { fieldId: MAPPING.fields.resources, optionIds: [504, 501] },
  ]
  return {
    id: 10,
    title: 'PT1 映射与解析',
    description: description(),
    fields,
    links: [],
    ...overrides,
    ...(overrides.fields === undefined ? { fields } : {}),
  }
}
function codes(result) {
  return result.issues.map((found) => found.code)
}
test('mapping: default file is valid with null-value warnings only', () => {
  const result = validateMapping(BASE_MAPPING)
  assert.equal(result.ok, true)
  assert.deepEqual(result.issues.map((found) => [found.severity, found.code, found.path]), [
    ['warning', 'unset_value', '$.issueTypeId'],
    ['warning', 'unset_value', '$.options.resources.heavy'],
    ['warning', 'unset_value', '$.options.resources.live'],
    ['warning', 'unset_value', '$.options.resources.record'],
    ['warning', 'unset_value', '$.options.resources.visual'],
    ['warning', 'unset_value', '$.approverUserId'],
  ])
  assert.equal(loadMapping(MAPPING_PATH).ok, true)
})
test('mapping: each invalid shape has a red counterpart', () => {
  const cases = [
    ['schema', (m) => { m.schemaVersion = 2 }, 'schema_version'],
    ['missing field', (m) => { delete m.project }, 'missing_field'],
    ['project key', (m) => { m.project.key = 'bad-key' }, 'invalid_value'],
    ['project id', (m) => { m.project.id = 0 }, 'invalid_value'],
    ['duplicate ids', (m) => { m.columns.ready.id = m.columns.draft.id }, 'duplicate_id'],
    ['column missing', (m) => { delete m.columns.archived }, 'missing_field'],
    ['column name', (m) => { m.columns.draft.name = '  ' }, 'invalid_value'],
    ['field id missing', (m) => { delete m.fields.branch }, 'missing_field'],
    ['field id bad', (m) => { m.fields.branch = -1 }, 'invalid_value'],
    ['option id bad', (m) => { m.options.sensitivity.high = 'x' }, 'invalid_value'],
    ['resource unknown', (m) => { m.options.resources.other = 1 }, 'unknown_field'],
    ['approver id blank', (m) => { m.approverUserId = ' ' }, 'invalid_value'],
    ['image missing', (m) => { delete m.image }, 'missing_field'],
    ['image services missing', (m) => { delete m.image.services }, 'missing_field'],
    ['image services not array', (m) => { m.image.services = {} }, 'invalid_type'],
    ['image service not object', (m) => { m.image.services[0] = null }, 'invalid_type'],
    ['image service field missing', (m) => { delete m.image.services[0].digest }, 'missing_field'],
    ['image service digest null', (m) => { m.image.services[0].digest = null }, 'invalid_value'],
    ['image service digest bad', (m) => { m.image.services[0].digest = 'sha256:ABCD' }, 'invalid_value'],
    ['image service digest uppercase', (m) => { m.image.services[0].digest = m.image.services[0].digest.toUpperCase() }, 'invalid_value'],
    ['image service duplicate', (m) => { m.image.services.push(structuredClone(m.image.services[0])) }, 'duplicate_service'],
    ['image service missing', (m) => { m.image.services = m.image.services.filter((s) => s.service !== 'rustfs') }, 'missing_service'],
    ['image service unknown', (m) => { m.image.services.push({ ...m.image.services[0], service: 'other' }) }, 'unknown_service'],
    ['image service repo blank', (m) => { m.image.services[0].repository = ' ' }, 'invalid_value'],
    ['image service tag blank', (m) => { m.image.services[0].tag = '' }, 'invalid_value'],
    ['image service extra field', (m) => { m.image.services[0].extra = 1 }, 'unknown_field'],
    ['extra project key', (m) => { m.project.extra = 1 }, 'unknown_field'],
    ['duplicate project field ids', (m) => { m.fields.pr = m.fields.branch }, 'duplicate_id'],
  ]
  for (const [label, mutate, code] of cases) {
    const mapping = structuredClone(MAPPING)
    mutate(mapping)
    const result = validateMapping(mapping)
    assert.equal(result.ok, false, label)
    assert.ok(codes(result).includes(code), `${label}: ${JSON.stringify(result.issues)}`)
  }
})
test('plan-task parser: accepts a top-level block and keeps punctuation and invisible characters', () => {
  const brief = '保留：全角标点；零宽\u200B与\u00A0空格'
  const text = description(blockText({ brief }), '\u200B说明\u00A0')
  const result = parsePlanTaskBlock(text)
  assert.equal(result.ok, true)
  assert.equal(result.block.brief, brief)
  assert.deepEqual(result.issues, [])
  assert.equal(parsePlanTaskBlock(description()).ok, true)
  assert.equal(parsePlanTaskBlock('\uFEFF' + description()).ok, true)
  assert.equal(parsePlanTaskBlock(description().replace(/\n/g, '\r\n')).ok, true)
  assert.equal(parsePlanTaskBlock(description(blockText({ scope: ['package.json (scripts)'] }))).ok, true)
})
test('plan-task parser: rejects missing, hidden, duplicated, case-changed and malformed blocks', () => {
  const cases = [
    ['empty', '', 'missing_plan_task'],
    ['body only', '只有描述正文', 'missing_plan_task'],
    ['two blocks', `${description()}\n${description()}`, 'multiple_plan_tasks'],
    ['quote', `> \`\`\`plan-task\n> ${blockText().split('\n').join('\n> ')}\n> \`\`\``, 'missing_plan_task'],
    ['list', `- 项\n\n  \`\`\`plan-task\n${blockText().split('\n').map((line) => `  ${line}`).join('\n')}\n  \`\`\``, 'missing_plan_task'],
    ['html comment', `<!--\n\`\`\`plan-task\n${blockText()}\n\`\`\`\n-->`, 'missing_plan_task'],
    ['outer fence', `\`\`\`markdown\n\`\`\`plan-task\n${blockText()}\n\`\`\`\n\`\`\``, 'missing_plan_task'],
    ['upper language', description().replace('```plan-task', '```PLAN-TASK'), 'missing_plan_task'],
    ['nbspan language', description().replace('```plan-task', '```plan-task\u00A0'), 'missing_plan_task'],
    ['bad json', description('{bad'), 'invalid_json'],
    ['duplicate key', description(`{"schemaVersion":1,"schemaVersion":1}`), 'duplicate_member'],
    ['proto key', description(JSON.stringify(BLOCK).replace('"schemaVersion":1', '"__proto__":{"x":1},"schemaVersion":1')), 'unknown_field'],
    ['unknown field', description(blockText({ extra: true })), 'unknown_field'],
    ['missing field', description(blockText({ acceptance: undefined })), 'missing_field'],
    ['schema version', description(blockText({ schemaVersion: 2 })), 'schema_version'],
    ['not object', description('[1,2]'), 'invalid_block'],
    ['glob scope', description(blockText({ scope: ['plan-*.test.mjs'] })), 'invalid_scope'],
    ['bad dimension', description(blockText({ dimension: 'other' })), 'invalid_value'],
    ['empty acceptance', description(blockText({ acceptance: [] })), 'invalid_value'],
  ]
  for (const [label, text, code] of cases) {
    const result = parsePlanTaskBlock(text)
    assert.equal(result.ok, false, label)
    assert.ok(codes(result).includes(code), `${label}: ${JSON.stringify(result.issues)}`)
    assert.equal(result.block, null, label)
  }
  parsePlanTaskBlock(description(blockText({ extra: true })))
  assert.equal(Object.prototype.x, undefined)
  assert.ok(JSON.parse(JSON.stringify(parsePlanTaskBlock(description(blockText({ scope: ['package.json (scripts)'] }))))).block)
})
test('plan-task parser: 1 MB description still finds its block', () => {
  const result = parsePlanTaskBlock(description(blockText(), 'x'.repeat(1024 * 1024)))
  assert.equal(result.ok, true)
  assert.equal(result.block.key, 'PT-1')
})
test('issue to task: maps block, title, fields, inward blocks and deterministic order', () => {
  const issue = makeIssue({
    links: [
      { kind: 'relates', direction: 'inward', issue: { id: 12, identifier: 'PT-3' } },
      { kind: 'blocks', direction: 'inward', issue: { id: 11, identifier: 'PT-2' } },
      { kind: 'blocks', direction: 'inward', issue: { id: 99, identifier: 'OTHER-1' } },
      { kind: 'blocks', direction: 'outward', issue: { id: 12, identifier: 'PT-3' } },
      { kind: 'blocks', direction: 'inward' },
    ],
  })
  const planTasks = [
    { key: 'PT-2', issueId: 11 },
    { key: 'PT-3', issueId: 12 },
  ]
  const approval = { decision: 'approved', by: 'user-approver', at: '2026-01-01T00:00:00.000Z', note: 'n' }
  const finish = null
  const result = issueToSnapshotTask(issue, { mapping: MAPPING, planTasks, approval, finish })
  assert.equal(result.ok, true)
  assert.deepEqual(result.task, {
    key: 'PT-1',
    title: issue.title,
    brief: BLOCK.brief,
    dependsOn: ['PT-2'],
    scope: BLOCK.scope,
    outOfScope: [],
    dimension: 'behavior',
    acceptance: BLOCK.acceptance,
    sensitivity: 'low',
    resources: ['heavy', 'visual'],
    approval,
    finish,
  })
  assert.deepEqual(result.issues.map((found) => found.code), ['malformed_link', 'external_dependency'])
  const reordered = issueToSnapshotTask({
    ...issue,
    links: [...issue.links].reverse(),
    fields: [...issue.fields].reverse(),
  }, { mapping: MAPPING, planTasks, approval, finish })
  assert.equal(JSON.stringify(reordered.task), JSON.stringify(result.task))
})
test('issue to task: errors for invalid inputs, self-dependency, cycles and resource ids', () => {
  assert.equal(issueToSnapshotTask(null, { mapping: MAPPING }).ok, false)
  assert.equal(issueToSnapshotTask(makeIssue({ title: ' ' }), { mapping: MAPPING }).ok, false)
  assert.equal(issueToSnapshotTask(makeIssue(), {}).ok, false)
  assert.ok(codes(issueToSnapshotTask(makeIssue({ fields: [] }), { mapping: MAPPING })).includes('missing_sensitivity'))
  const two = makeIssue({ fields: [{ fieldId: MAPPING.fields.sensitivity, optionIds: [1, 2] }] })
  assert.ok(codes(issueToSnapshotTask(two, { mapping: MAPPING })).includes('invalid_sensitivity'))
  const unknown = makeIssue({ fields: [{ fieldId: MAPPING.fields.sensitivity, optionIds: [99] }] })
  assert.ok(codes(issueToSnapshotTask(unknown, { mapping: MAPPING })).includes('invalid_sensitivity'))
  const badResource = makeIssue({ fields: [
    { fieldId: MAPPING.fields.sensitivity, optionIds: [1] },
    { fieldId: MAPPING.fields.resources, optionIds: [99] },
  ] })
  assert.ok(codes(issueToSnapshotTask(badResource, { mapping: MAPPING })).includes('invalid_resource'))
  const self = makeIssue({ links: [{ kind: 'blocks', direction: 'inward', issue: { id: 10 } }] })
  assert.ok(codes(issueToSnapshotTask(self, { mapping: MAPPING })).includes('self_dependency'))
  const cycleIssue = makeIssue({ links: [{ kind: 'blocks', direction: 'inward', issue: { id: 11, identifier: 'PT-2' } }] })
  const cycle = issueToSnapshotTask(cycleIssue, {
    mapping: MAPPING,
    planTasks: [{ key: 'PT-2', issueId: 11, dependsOn: ['PT-1'] }],
  })
  assert.ok(codes(cycle).includes('cycle'))
  const map = new Map([[11, 'PT-2']])
  assert.equal(issueToSnapshotTask(cycleIssue, { mapping: MAPPING, planTasks: map }).ok, true)
})
function comment(id, body, time, overrides = {}) {
  return { kind: 'comment', id, action: null, actorUserId: 'user-approver', body, createdAt: time, ...overrides }
}
function activity(id, action, time, payload) {
  return { kind: 'activity', id, action, actorUserId: 'user-approver', payload, createdAt: time }
}
const T = (seconds) => `2026-01-01T00:00:${String(seconds).padStart(2, '0')}.000Z`
function evaluate(records, mapping = MAPPING) {
  return evaluateApproval(records, { mapping })
}
test('approval: only approver comments with exact first line count', () => {
  assert.equal(evaluate([]).status, 'none')
  assert.equal(evaluate([comment(1, ' 批准 ', T(1))]).status, 'approved')
  assert.equal(evaluate([comment(1, '批准\n备注', T(1))]).status, 'approved')
  assert.equal(evaluate([comment(1, '批准', T(1), { actorUserId: 'claudecode' })]).status, 'none')
  for (const body of ['不批准', '批准吗？', '> 批准', '同意', '']) {
    assert.equal(evaluate([comment(1, body, T(1))]).status, 'none', body)
  }
  const result = evaluate([comment(7, '批准', T(2))])
  assert.deepEqual(result.approval, {
    decision: 'approved',
    by: 'user-approver',
    at: T(2),
    note: 'ItsaPlan 评论 #7',
  })
})
test('approval: editedAt controls effective time and ties sort by id', () => {
  const changed = [activity(2, 'title', T(3), { from: 'a', to: 'b' })]
  const editedBefore = comment(1, '批准', T(2), { editedAt: T(1) })
  assert.equal(evaluate([...changed, editedBefore]).status, 'invalidated')
  const editedAfter = comment(1, '批准', T(2), { editedAt: T(4) })
  assert.equal(evaluate([...changed, editedAfter]).status, 'approved')
  const tie = [comment(1, '批准', T(2)), comment(2, '撤回批准', T(2))]
  assert.equal(evaluate(tie).status, 'withdrawn')
  assert.equal(evaluate([...tie].reverse()).status, 'withdrawn')
  const reverseIds = [comment(2, '批准', T(2)), comment(1, '撤回批准', T(2))]
  assert.equal(evaluate(reverseIds).status, 'approved')
})
test('approval: withdrawal then re-approval uses the last action', () => {
  const withdrawn = evaluate([comment(1, '批准', T(1)), comment(2, '撤回批准', T(2))])
  assert.equal(withdrawn.status, 'withdrawn')
  assert.deepEqual(withdrawn.approval, {
    decision: 'rejected',
    by: 'user-approver',
    at: T(2),
    note: 'ItsaPlan 评论 #2：撤回批准',
  })
  const again = evaluate([
    comment(1, '批准', T(1)),
    comment(2, '撤回批准', T(2)),
    comment(3, '批准', T(3)),
  ])
  assert.equal(again.status, 'approved')
  assert.equal(again.approval.at, T(3))
})
test('approval: changes after approval invalidate with reasons', () => {
  const approve = comment(1, '批准', T(1))
  const changedBlock = description(blockText({ brief: '改过' }))
  const changedCreated = activity(2, 'created', T(2), {
    title: 't',
    description: { value: changedBlock },
  })
  const created = activity(1, 'created', T(0), {
    title: 't',
    description: { value: description() },
  })
  const cases = [
    ['标题', [approve, activity(2, 'title', T(2), { from: 'a', to: 'b' })]],
    ['标题', [created, approve, activity(2, 'title', T(2), { from: 'a', to: 'b' })]],
    ['plan-task 块', [created, approve, activity(2, 'description', T(2), { to: { value: description(blockText({ brief: '改过' })) } })]],
    ['sensitivity', [created, approve, activity(2, 'field', T(2), {
      subject: { id: MAPPING.fields.sensitivity },
      to: { id: 2, value: '高' },
    })]],
  ]
  for (const [name, records] of cases) {
    const result = evaluate(records)
    assert.equal(result.status, 'invalidated', name)
    assert.equal(result.approval, null)
    assert.ok(result.reason.includes(name), `${name}: ${result.reason}`)
  }
  const add = [approve, activity(2, 'link_add', T(2), { subject: { value: 'blocked_by' } })]
  assert.equal(evaluate(add).status, 'invalidated')
  const remove = [approve, activity(2, 'link_remove', T(2), { subject: { value: 'blocked_by' } })]
  assert.equal(evaluate(remove).status, 'invalidated')
  const prose = [created, approve, activity(2, 'description', T(2), { to: { value: description(blockText(), '只是正文变了') } })]
  assert.equal(evaluate(prose).status, 'approved')
  const ignored = [
    activity(0, 'field', T(0), { subject: { id: MAPPING.fields.sensitivity }, to: { id: 1, value: '低' } }),
    approve,
    activity(2, 'link_add', T(2), { subject: { value: 'blocks' } }),
    activity(3, 'field', T(2), { subject: { id: MAPPING.fields.branch }, to: { id: 2 } }),
    activity(4, 'field', T(2), { subject: { id: MAPPING.fields.sensitivity }, to: { id: 1 } }),
  ]
  assert.equal(evaluate(ignored).approval.decision, 'approved')
  const reapprove = evaluate([
    approve,
    activity(2, 'title', T(2), { from: 'a', to: 'b' }),
    comment(3, '批准', T(3)),
  ])
  assert.equal(reapprove.status, 'approved')
  const multi = [created, approve,
    activity(2, 'title', T(2), { from: 'a', to: 'b' }),
    activity(3, 'link_remove', T(2), { subject: { value: 'blocked_by' } }),
  ]
  assert.ok(evaluate(multi).reason.includes('依赖、标题'))
  const changedCreatedInvalid = [created, approve, changedCreated]
  assert.equal(evaluate(changedCreatedInvalid).status, 'invalidated')
})
test('approval: unreadable or incomplete records need fresh approval', () => {
  const approve = comment(1, '批准', T(1))
  const created = activity(1, 'created', T(0), { title: 't', description: { value: description() } })
  const badCases = [
    [approve, activity(2, 'link_add', T(2), { subject: {} })],
    [approve, activity(2, 'field', T(2), { subject: {}, to: { id: 2 } })],
    [approve, activity(2, 'field', T(2), { subject: { id: MAPPING.fields.sensitivity }, to: {} })],
    [approve, activity(2, 'description', T(2), {})],
    [approve, activity(2, 'description', T(2), { to: { value: description() } })],
    [{ ...approve, createdAt: 'nope' }],
  ]
  for (const [index, records] of badCases.entries()) {
    const result = evaluate(records)
    if (index === badCases.length - 1) {
      assert.equal(result.status, 'unconfirmed')
      assert.ok(codes(result).includes('invalid_record_time'))
    } else {
      assert.equal(result.status, 'unconfirmed', String(index))
    }
    assert.ok(result.reason.includes(UNCONFIRMED_REASON))
  }
  const noApprover = structuredClone(MAPPING)
  noApprover.approverUserId = null
  assert.equal(evaluate([], noApprover).status, 'unconfirmed')
  assert.equal(evaluate([], {}).ok, false)
})
async function withServer(options, run) {
  const server = await createFakeItsaPlan(options)
  try {
    await run(server)
  } finally {
    await server.close()
  }
}
function serverState() {
  return {
    issues: [
      { id: 1, projectId: 2, sequenceNumber: 1, identifier: 'DSHC-1', title: '一', description: 'a', columnId: 6, fields: [] },
      { id: 2, projectId: 2, sequenceNumber: 2, identifier: 'DSHC-2', title: '二', description: 'b', columnId: 6, fields: [] },
      { id: 3, projectId: 2, sequenceNumber: 3, identifier: 'DSHC-3', title: '三', description: 'c', columnId: 6, fields: [] },
    ],
    documents: { 9: { id: 9, title: 'PLAN', content: '内容' } },
    activity: [
      { id: 1, issueId: 1, kind: 'activity', action: 'created', createdAt: T(1), payload: {} },
      { id: 2, issueId: 1, kind: 'activity', action: 'title', createdAt: T(2), payload: {} },
      { id: 3, issueId: 1, kind: 'activity', action: 'description', createdAt: T(3), payload: {} },
    ],
  }
}
test('fake ItsaPlan: reads paginate and writes record bodies without storing auth', async () => {
  await withServer(serverState(), async (server) => {
    const list = await (await fetch(`${server.url}/projects/DSHC/issues?limit=2`)).json()
    assert.deepEqual(list.map((issue) => issue.id), [1, 2])
    assert.equal(Object.hasOwn(list[0], 'description'), false)
    const page2 = await (await fetch(`${server.url}/projects/DSHC/issues?limit=2&startingAfter=2`)).json()
    assert.deepEqual(page2.map((issue) => issue.id), [3])
    assert.equal((await fetch(`${server.url}/projects/DSHC/issues`)).status, 200)
    assert.equal((await fetch(`${server.url}/projects/DSHC/issues?limit=0`)).status, 200)
    const issue = await (await fetch(`${server.url}/issues/1`)).json()
    assert.equal(issue.title, '一')
    assert.equal((await fetch(`${server.url}/issues/99`)).status, 404)
    const feed1 = await (await fetch(`${server.url}/issues/1/feed?limit=2`)).json()
    assert.deepEqual(feed1.items.map((item) => item.id), [3, 2])
    const feed2 = await (await fetch(`${server.url}/issues/1/feed?limit=2&cursor=${encodeURIComponent(JSON.stringify(feed1.nextCursor))}`)).json()
    assert.deepEqual(feed2.items.map((item) => item.id), [1])
    assert.equal(feed2.nextCursor, null)
    const ascending = await (await fetch(`${server.url}/issues/1/feed?order=asc&limit=2`)).json()
    assert.deepEqual(ascending.items.map((item) => item.id), [1, 2])
    assert.equal((await fetch(`${server.url}/issues/1/feed?cursor=bad`)).status, 200)
    assert.deepEqual(await (await fetch(`${server.url}/documents/9`)).json(), serverState().documents[9])
    assert.equal((await fetch(`${server.url}/documents/99`)).status, 404)
    const put = await fetch(`${server.url}/issues/1/fields/8`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret-value' },
      body: JSON.stringify({ optionIds: [1] }),
    })
    assert.equal(put.status, 200)
    assert.deepEqual(await put.json(), { ok: true })
    assert.deepEqual(server.state.issues[0].fields[0].optionIds, [1])
    const patch = await fetch(`${server.url}/issues/1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-api-key': 'secret-key' },
      body: JSON.stringify({ columnId: 7 }),
    })
    assert.equal((await patch.json()).columnId, 7)
    assert.equal((await fetch(`${server.url}/issues/1`, { method: 'PATCH', body: '{}' })).status, 400)
    assert.equal((await fetch(`${server.url}/issues/9`, { method: 'PATCH', body: '{"columnId":7}' })).status, 404)
    assert.equal((await fetch(`${server.url}/missing`)).status, 404)
    assert.equal(server.requestCount, server.requests.length)
    assert.equal(server.requests.find((request) => request.method === 'PUT').hasAuth, true)
    assert.equal(server.requests.find((request) => request.method === 'PUT').body.optionIds[0], 1)
    assert.equal(server.requests.find((request) => request.path === '/issues/1' && request.method === 'GET').hasAuth, false)
    const dump = JSON.stringify(server.requests)
    assert.equal(dump.includes('secret-value'), false)
    assert.equal(dump.includes('secret-key'), false)
  })
})
test('fake ItsaPlan: auth requirement and every injected fault', async () => {
  await withServer({ ...serverState(), requireAuth: true }, async (server) => {
    assert.equal((await fetch(`${server.url}/issues/1`)).status, 401)
    assert.equal(server.requests[0].hasAuth, false)
    const ok = await fetch(`${server.url}/issues/1`, { headers: { authorization: 'Bearer x' } })
    assert.equal(ok.status, 200)
    assert.equal(server.requests[1].hasAuth, true)
    const auth = { headers: { authorization: 'Bearer x' } }
    server.queueFault({ status: 429, retryAfter: 3 })
    const limited = await fetch(`${server.url}/issues/1`, auth)
    assert.equal(limited.status, 429)
    assert.equal(limited.headers.get('retry-after'), '3')
    server.queueFault({ status: 500 })
    assert.equal((await fetch(`${server.url}/issues/1`, auth)).status, 500)
    server.queueFault({ badJson: true })
    await assert.rejects((await fetch(`${server.url}/issues/1`, auth)).json())
    server.queueFault({ drop: true })
    await assert.rejects(fetch(`${server.url}/issues/1`, auth))
    server.queueFault({ delayMs: 25 })
    const started = Date.now()
    assert.equal((await fetch(`${server.url}/issues/1`, auth)).status, 200)
    assert.ok(Date.now() - started >= 15)
  })
})
test('fake ItsaPlan: a mid-pagination mutation is visible to the next page', async () => {
  await withServer(serverState(), async (server) => {
    let mutated = false
    server.setAfterListPage(() => {
      if (mutated) return
      mutated = true
      server.state.issues.push({ id: 4, projectId: 2, sequenceNumber: 4, identifier: 'DSHC-4', title: '四', columnId: 6 })
    })
    const first = await (await fetch(`${server.url}/projects/DSHC/issues?limit=1`)).json()
    assert.deepEqual(first.map((issue) => issue.id), [1])
    const second = await (await fetch(`${server.url}/projects/DSHC/issues?limit=2&startingAfter=1`)).json()
    assert.deepEqual(second.map((issue) => issue.id), [2, 3])
    const third = await (await fetch(`${server.url}/projects/DSHC/issues?limit=2&startingAfter=3`)).json()
    assert.deepEqual(third.map((issue) => issue.id), [4])
  })
})
