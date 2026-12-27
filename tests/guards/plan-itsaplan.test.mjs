import test from 'node:test'
import assert from 'node:assert/strict'
import { loadMapping, MAPPING_PATH, validateMapping } from '../../tools/itsaplan/mapping.mjs'
import { parsePlanTaskBlock } from '../../tools/itsaplan/plan-task.mjs'
import { issueToSnapshotTask } from '../../tools/itsaplan/task.mjs'
import { approvalFingerprint, evaluateApproval, UNCONFIRMED_REASON } from '../../tools/itsaplan/approval.mjs'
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
test('mapping: default file is valid with all required values', () => {
  const result = validateMapping(BASE_MAPPING)
  assert.equal(result.ok, true)
  assert.deepEqual(result.issues, [])
  assert.equal(BASE_MAPPING.issueTypeId, 4)
  assert.equal(BASE_MAPPING.approverUserId, '9p2CNkyX78CpVRhDDEDbZqQKRDVddmmU')
  assert.deepEqual(BASE_MAPPING.plans, { PT: { initiativeId: 2, documentId: 9 } })
  assert.deepEqual(BASE_MAPPING.options.resources, { heavy: 3, live: 4, record: 5, visual: 6 })
  assert.equal(loadMapping(MAPPING_PATH).ok, true)
})
test('mapping: each invalid shape has a red counterpart', () => {
  const cases = [
    ['schema', (m) => { m.schemaVersion = 2 }, 'schema_version'],
    ['missing field', (m) => { delete m.project }, 'missing_field'],
    ['project key', (m) => { m.project.key = 'bad-key' }, 'invalid_value'],
    ['project id', (m) => { m.project.id = 0 }, 'invalid_value'],
    ['issue type missing', (m) => { delete m.issueTypeId }, 'missing_field'],
    ['issue type null', (m) => { m.issueTypeId = null }, 'invalid_value'],
    ['plans missing', (m) => { delete m.plans }, 'missing_field'],
    ['plans not object', (m) => { m.plans = [] }, 'invalid_type'],
    ['plans empty', (m) => { m.plans = {} }, 'invalid_value'],
    ['plan key invalid', (m) => { m.plans['bad-key'] = { initiativeId: 3, documentId: 10 } }, 'invalid_value'],
    ['plan entry missing initiative', (m) => { delete m.plans.PT.initiativeId }, 'missing_field'],
    ['plan entry missing document', (m) => { delete m.plans.PT.documentId }, 'missing_field'],
    ['plan entry unknown field', (m) => { m.plans.PT.extra = 1 }, 'unknown_field'],
    ['duplicate initiative id', (m) => { m.plans.PT2 = { initiativeId: 2, documentId: 10 } }, 'duplicate_id'],
    ['duplicate document id', (m) => { m.plans.PT2 = { initiativeId: 3, documentId: 9 } }, 'duplicate_id'],
    ['legacy top-level initiative', (m) => { m.initiativeId = 2 }, 'unknown_field'],
    ['duplicate ids', (m) => { m.columns.ready.id = m.columns.draft.id }, 'duplicate_id'],
    ['unknown column', (m) => { m.columns.extra = { id: 30, name: 'extra' } }, 'unknown_field'],
    ['unknown column field', (m) => { m.columns.ready.extra = true }, 'unknown_field'],
    ['unknown column duplicate id', (m) => { m.columns.extra = { id: m.columns.ready.id, name: 'extra' } }, 'duplicate_id'],
    ['column missing', (m) => { delete m.columns.archived }, 'missing_field'],
    ['column name', (m) => { m.columns.draft.name = '  ' }, 'invalid_value'],
    ['extra field key', (m) => { m.fields.extra = 1 }, 'unknown_field'],
    ['extra option group', (m) => { m.options.extra = {} }, 'unknown_field'],
    ['field id missing', (m) => { delete m.fields.branch }, 'missing_field'],
    ['field id bad', (m) => { m.fields.branch = -1 }, 'invalid_value'],
    ['option id bad', (m) => { m.options.sensitivity.high = 'x' }, 'invalid_value'],
    ['resource null', (m) => { m.options.resources.heavy = null }, 'invalid_value'],
    ['resource missing', (m) => { delete m.options.resources.visual }, 'missing_field'],
    ['resource unknown', (m) => { m.options.resources.other = 1 }, 'unknown_field'],
    ['approver missing', (m) => { delete m.approverUserId }, 'missing_field'],
    ['approver null', (m) => { m.approverUserId = null }, 'invalid_value'],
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
test('mapping: an extra column and an unknown column field are both rejected', () => {
  const mapping = structuredClone(MAPPING)
  mapping.columns.extra = { id: mapping.columns.ready.id, name: '额外' }
  mapping.columns.ready.extra = true
  const result = validateMapping(mapping)
  assert.equal(result.ok, false)
  assert.ok(codes(result).includes('unknown_field'))
  assert.ok(codes(result).includes('duplicate_id'))
  assert.ok(result.issues.some((found) => found.path === '$.columns.extra'))
  assert.ok(result.issues.some((found) => found.path === '$.columns.ready.extra'))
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
  assert.equal(parsePlanTaskBlock(description().replace(/\n/g, '\r')).ok, true)
  assert.equal(parsePlanTaskBlock(description(blockText().replace(/^  /gm, '\t'))).ok, true)
  const surrogate = parsePlanTaskBlock(description(blockText().replace('"做一件事。"', '"x\ud800y"')))
  assert.equal(surrogate.ok, true)
  assert.equal(surrogate.block.brief, 'x\ud800y')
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
    ['raw nul', description(blockText().replace('做一件事。', '做\u0000一件事')), 'nul_in_description'],
    ['nul outside block', `${description()}\u0000`, 'nul_in_description'],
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
  assert.ok(result.issues.find((found) => found.code === 'external_dependency').message.includes('OTHER-1'))
  const emptyIdentifier = issueToSnapshotTask(makeIssue({
    links: [{ kind: 'blocks', direction: 'inward', issue: { id: 99, identifier: '' } }],
  }), { mapping: MAPPING, planTasks, approval, finish })
  assert.ok(emptyIdentifier.issues.find((found) => found.code === 'external_dependency').message.includes('99'))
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
test('issue to task: duplicate rows, malformed resources and mixed issue ids', () => {
  const resourceRow = { fieldId: MAPPING.fields.resources, optionIds: [501] }
  const sensitivityRow = { fieldId: MAPPING.fields.sensitivity, optionIds: [1] }
  const duplicateSensitivity = makeIssue({ fields: [sensitivityRow, sensitivityRow, resourceRow] })
  assert.ok(codes(issueToSnapshotTask(duplicateSensitivity, { mapping: MAPPING })).includes('duplicate_field'))
  const duplicateOther = makeIssue({ fields: [
    sensitivityRow, resourceRow,
    { fieldId: 1, optionIds: [] }, { fieldId: 1, optionIds: [] },
  ] })
  assert.ok(codes(issueToSnapshotTask(duplicateOther, { mapping: MAPPING })).includes('duplicate_field'))
  const malformed = makeIssue({ fields: [sensitivityRow, { fieldId: MAPPING.fields.resources, optionIds: 'heavy' }] })
  assert.ok(codes(issueToSnapshotTask(malformed, { mapping: MAPPING })).includes('invalid_resources'))
  const absentResult = issueToSnapshotTask(makeIssue({ fields: [sensitivityRow] }), { mapping: MAPPING })
  assert.equal(absentResult.ok, true)
  assert.deepEqual(absentResult.task.resources, [])
  const emptyResult = issueToSnapshotTask(makeIssue({ fields: [sensitivityRow, { fieldId: MAPPING.fields.resources, optionIds: [] }] }), { mapping: MAPPING })
  assert.equal(emptyResult.ok, true)
  assert.deepEqual(emptyResult.task.resources, [])
  const linkToId = (id) => makeIssue({ links: [{ kind: 'blocks', direction: 'inward', issue: { id, identifier: 'PT-2' } }] })
  const mixedLookup = issueToSnapshotTask(linkToId('11'), {
    mapping: MAPPING, planTasks: [{ key: 'PT-2', issueId: 11 }],
  })
  assert.equal(mixedLookup.ok, true)
  assert.deepEqual(mixedLookup.task.dependsOn, ['PT-2'])
  assert.equal(codes(mixedLookup).includes('external_dependency'), false)
  const reverseMixed = issueToSnapshotTask(linkToId(11), {
    mapping: MAPPING, planTasks: [{ key: 'PT-2', issueId: '11' }],
  })
  assert.equal(reverseMixed.ok, true)
  assert.deepEqual(reverseMixed.task.dependsOn, ['PT-2'])
  const mapMixed = issueToSnapshotTask(linkToId(11), {
    mapping: MAPPING, planTasks: new Map([['11', 'PT-2']]),
  })
  assert.equal(mapMixed.ok, true)
  assert.deepEqual(mapMixed.task.dependsOn, ['PT-2'])
  const selfNumeric = makeIssue({ id: 10, links: [{ kind: 'blocks', direction: 'inward', issue: { id: '10' } }] })
  assert.ok(codes(issueToSnapshotTask(selfNumeric, { mapping: MAPPING })).includes('self_dependency'))
  const selfString = makeIssue({ id: '10', links: [{ kind: 'blocks', direction: 'inward', issue: { id: 10 } }] })
  assert.ok(codes(issueToSnapshotTask(selfString, { mapping: MAPPING })).includes('self_dependency'))
  const selfMappedElsewhere = issueToSnapshotTask(selfNumeric, {
    mapping: MAPPING, planTasks: [{ key: 'PT-2', issueId: 10 }],
  })
  assert.ok(codes(selfMappedElsewhere).includes('self_dependency'))
  const selfByKey = issueToSnapshotTask(linkToId(11), {
    mapping: MAPPING, planTasks: [{ key: 'PT-1', issueId: 11 }],
  })
  assert.ok(codes(selfByKey).includes('self_dependency'))
  const malformedGraphEntry = issueToSnapshotTask(linkToId(11), {
    mapping: MAPPING,
    planTasks: [
      { key: 'PT-2', issueId: 11 },
      { key: 'PT-2', issueId: {}, dependsOn: ['PT-2'] },
    ],
  })
  assert.equal(malformedGraphEntry.ok, true)
  assert.equal(codes(malformedGraphEntry).includes('cycle'), false)
  assert.equal(issueToSnapshotTask(makeIssue({ id: {} }), { mapping: MAPPING }).ok, false)
  assert.equal(issueToSnapshotTask(makeIssue({ id: '' }), { mapping: MAPPING }).ok, false)
})
const ISSUE_TITLE = 'PT1 映射与解析'
const SENSITIVITY = MAPPING.fields.sensitivity
const T = (seconds) => `2026-01-01T00:00:${String(seconds).padStart(2, '0')}.000Z`
function comment(id, body, time, overrides = {}) {
  return { kind: 'comment', id, action: null, actorUserId: 'user-approver', body, createdAt: time, ...overrides }
}
function activity(id, action, time, payload, overrides = {}) {
  return { kind: 'activity', id, action, actorUserId: 'user-approver', payload, createdAt: time, ...overrides }
}
function approvalIssue(overrides = {}) {
  return {
    id: 10,
    title: ISSUE_TITLE,
    description: description(),
    links: [],
    fields: [{ fieldId: SENSITIVITY, name: 'sensitivity', fieldType: 'select', optionIds: [] }],
    ...overrides,
  }
}
function created(overrides = {}, time = T(0), id = 100) {
  return activity(id, 'created', time, {
    title: { value: ISSUE_TITLE },
    description: { value: description() },
    ...overrides,
  })
}
function sensitivityEventRecord(id, time, optionId) {
  return activity(id, 'field', time, {
    subject: { id: SENSITIVITY },
    to: optionId === null ? {} : { id: optionId, value: '选项' },
  })
}
function evaluate(records, options = {}) {
  const mapping = options.mapping ?? MAPPING
  const issue = Object.hasOwn(options, 'issue') ? options.issue : approvalIssue()
  const complete = options.complete ?? true
  return evaluateApproval(records, { mapping, issue, complete })
}
test('approval: only approver comments with exact first line count', () => {
  assert.equal(evaluate([created()]).status, 'none')
  assert.equal(evaluate([created(), comment(1, ' 批准 ', T(1))]).status, 'approved')
  assert.equal(evaluate([created(), comment(1, '批准\n备注', T(1))]).status, 'approved')
  assert.equal(evaluate([created(), comment(1, '批准', T(1), { actorUserId: 'claudecode' })]).status, 'none')
  for (const body of ['不批准', '批准吗？', '> 批准', '同意', '']) {
    assert.equal(evaluate([created(), comment(1, body, T(1))]).status, 'none', body)
  }
  const result = evaluate([created(), comment(7, '批准', T(2))])
  assert.deepEqual(result.approval, {
    decision: 'approved',
    by: 'user-approver',
    at: T(2),
    note: 'ItsaPlan 评论 #7：普通批准',
  })
})
test('approval: editedAt controls effective time and ties sort by id', () => {
  const titleB = approvalIssue({ title: 'b' })
  const changed = [created(), activity(2, 'title', T(3), { from: { value: ISSUE_TITLE }, to: { value: 'b' } })]
  const editedBefore = comment(1, '批准', T(2), { editedAt: T(1) })
  assert.equal(evaluate([...changed, editedBefore], { issue: titleB }).status, 'invalidated')
  const editedAfter = comment(1, '批准', T(2), { editedAt: T(4) })
  assert.equal(evaluate([...changed, editedAfter], { issue: titleB }).status, 'approved')
  const tie = [created(), comment(1, '批准', T(2)), comment(2, '撤回批准', T(2))]
  assert.equal(evaluate(tie).status, 'withdrawn')
  assert.equal(evaluate([...tie].reverse()).status, 'withdrawn')
  const reverseIds = [created(), comment(2, '批准', T(2)), comment(1, '撤回批准', T(2))]
  assert.equal(evaluate(reverseIds).status, 'approved')
  const ten = [created(), comment(2, '批准', T(2)), comment(10, '撤回批准', T(2))]
  assert.equal(evaluate(ten).status, 'withdrawn')
  assert.equal(evaluate([...ten].reverse()).status, 'withdrawn')
  const strings = [created(), comment('a', '批准', T(2)), comment('b', '撤回批准', T(2))]
  assert.equal(evaluate(strings).status, 'withdrawn')
  assert.equal(evaluate([...strings].reverse()).status, 'withdrawn')
})
test('approval: withdrawal then re-approval uses the last action', () => {
  const withdrawn = evaluate([created(), comment(1, '批准', T(1)), comment(2, '撤回批准', T(2))])
  assert.equal(withdrawn.status, 'withdrawn')
  assert.deepEqual(withdrawn.approval, {
    decision: 'rejected',
    by: 'user-approver',
    at: T(2),
    note: 'ItsaPlan 评论 #2：撤回批准',
  })
  const again = evaluate([
    created(),
    comment(1, '批准', T(1)),
    comment(2, '撤回批准', T(2)),
    comment(3, '批准', T(3)),
  ])
  assert.equal(again.status, 'approved')
  assert.equal(again.approval.at, T(3))
})
test('approval: changes after approval invalidate with reasons', () => {
  const approve = comment(12, '批准', T(2))
  const changedBlock = description(blockText({ brief: '改过' }))
  const createdTitle = activity(100, 'created', T(0), {
    title: { value: 't' },
    description: { value: description() },
  })
  const cases = [
    ['标题', [created(), approve, activity(2, 'title', T(3), { from: { value: ISSUE_TITLE }, to: { value: 'b' } })], { title: 'b' }],
    ['标题', [createdTitle, approve, activity(2, 'title', T(3), { from: { value: 't' }, to: { value: 'b' } })], { title: 'b' }],
  ]
  for (const [name, records, issue] of cases) {
    const result = evaluate(records, { issue: approvalIssue(issue) })
    assert.equal(result.status, 'invalidated', name)
    assert.equal(result.approval, null)
    assert.ok(result.reason.includes(name), `${name}: ${result.reason}`)
  }
  const addIssue = approvalIssue({ links: [{ kind: 'blocks', direction: 'inward', issue: { id: 11 } }] })
  const add = [created(), approve, activity(2, 'link_add', T(3), { subject: { value: 'blocked_by' }, to: { value: 'DSHC-2', id: 11 } })]
  assert.equal(evaluate(add, { issue: addIssue }).status, 'invalidated')
  const remove = [
    created(),
    activity(2, 'link_add', T(1), { subject: { value: 'blocked_by' }, to: { value: 'DSHC-2', id: 11 } }),
    approve,
    activity(3, 'link_remove', T(3), { subject: { value: 'blocked_by' }, to: { value: 'DSHC-2', id: 11 } }),
  ]
  const removed = evaluate(remove)
  assert.equal(removed.status, 'invalidated')
  assert.ok(removed.reason.includes('依赖'))
  const proseText = description(blockText(), '只是正文变了')
  const proseIssue = approvalIssue({ description: proseText })
  const prose = [created(), approve, activity(2, 'description', T(3), { to: { value: proseText } })]
  const proseResult = evaluate(prose, { issue: proseIssue })
  assert.equal(proseResult.status, 'unconfirmed')
  assert.ok(proseResult.reason.includes(`\n批准 ${approvalFingerprint(proseIssue, MAPPING)}`))
  const changedBlockResult = evaluate(
    [created(), approve, activity(2, 'description', T(3), { to: { value: changedBlock } })],
    { issue: approvalIssue({ description: changedBlock }) },
  )
  assert.equal(changedBlockResult.status, 'unconfirmed')
  assert.ok(changedBlockResult.reason.includes('描述改动记录'))
  const sameSensitivity = [created(), sensitivityEventRecord(11, T(1), 1), approve, sensitivityEventRecord(13, T(3), 1)]
  const sameSensitivityIssue = approvalIssue({ fields: [{ fieldId: SENSITIVITY, optionIds: [1] }] })
  const sameSensitivityResult = evaluate(sameSensitivity, { issue: sameSensitivityIssue })
  assert.equal(sameSensitivityResult.status, 'unconfirmed')
  assert.ok(sameSensitivityResult.reason.includes('sensitivity 改动记录'))
  assert.ok(sameSensitivityResult.reason.includes(`\n批准 ${approvalFingerprint(sameSensitivityIssue, MAPPING)}`))
  const changedSensitivity = [created(), sensitivityEventRecord(11, T(1), 1), approve, sensitivityEventRecord(13, T(3), 2)]
  assert.equal(evaluate(changedSensitivity, {
    issue: approvalIssue({ fields: [{ fieldId: SENSITIVITY, optionIds: [2] }] }),
  }).status, 'unconfirmed')
  const ignored = [
    created(),
    sensitivityEventRecord(11, T(1), 1),
    approve,
    activity(2, 'link_add', T(3), { subject: { value: 'blocks' }, to: { value: 'DSHC-3', id: 12 } }),
    activity(3, 'field', T(3), { subject: { id: MAPPING.fields.branch }, to: { id: 2 } }),
  ]
  assert.equal(evaluate(ignored, {
    issue: approvalIssue({ fields: [{ fieldId: SENSITIVITY, optionIds: [1] }] }),
  }).approval.decision, 'approved')
  const reapprove = evaluate([
    created(),
    comment(11, '批准', T(1)),
    activity(2, 'title', T(2), { to: { value: 'b' } }),
    comment(12, '批准', T(3)),
  ], { issue: approvalIssue({ title: 'b' }) })
  assert.equal(reapprove.status, 'approved')
  const reapproveDescription = evaluate([
    created(),
    comment(11, '批准', T(1)),
    activity(2, 'description', T(2), { to: { value: changedBlock } }),
    comment(12, '批准', T(3)),
  ], { issue: approvalIssue({ description: changedBlock }) })
  assert.equal(reapproveDescription.status, 'approved')
  const multi = [created(), approve,
    activity(2, 'title', T(3), { from: { value: ISSUE_TITLE }, to: { value: 'b' } }),
    activity(3, 'link_remove', T(3), { subject: { value: 'blocked_by' }, to: { value: 'DSHC-2', id: 11 } }),
  ]
  assert.ok(evaluate(multi, { issue: approvalIssue({ title: 'b' }) }).reason.includes('依赖、标题'))
  const changedCreated = activity(2, 'created', T(3), {
    title: { value: ISSUE_TITLE },
    description: { value: changedBlock },
  })
  assert.equal(evaluate([created(), approve, changedCreated], {
    issue: approvalIssue({ description: changedBlock }),
  }).status, 'invalidated')
  const changedCreatedTitle = activity(2, 'created', T(3), {
    title: { value: 'b' },
    description: { value: description() },
  })
  const titleAfterCreated = evaluate([created(), approve, changedCreatedTitle], {
    issue: approvalIssue({ title: 'b' }),
  })
  assert.equal(titleAfterCreated.status, 'invalidated')
  assert.ok(titleAfterCreated.reason.includes('标题'))
})
test('approval: an unlogged rewrite before approval is not repaired by a later description record', () => {
  const issue = approvalIssue()
  const result = evaluate([
    created(),
    comment(1, '批准', T(1)),
    activity(2, 'description', T(2), { to: { value: description() } }),
  ], { issue })
  assert.equal(result.status, 'unconfirmed')
  assert.ok(result.reason.includes('描述改动记录'))
  assert.ok(result.reason.includes(`\n批准 ${approvalFingerprint(issue, MAPPING)}`))
})
test('approval: title from must match the replayed title', () => {
  const titleB = approvalIssue({ title: 'b' })
  const missingAfter = evaluate([
    created(),
    comment(1, '批准', T(1)),
    activity(2, 'title', T(2), { to: { value: 'b' } }),
  ], { issue: titleB })
  assert.equal(missingAfter.status, 'unconfirmed')
  assert.ok(missingAfter.reason.includes('from'))
  const wrongAfter = evaluate([
    created(),
    comment(1, '批准', T(1)),
    activity(2, 'title', T(2), { from: { value: 'other' }, to: { value: 'b' } }),
  ], { issue: titleB })
  assert.equal(wrongAfter.status, 'unconfirmed')
  assert.ok(wrongAfter.reason.includes('from'))
  const missingWithoutApproval = evaluate([
    created(),
    activity(2, 'title', T(2), { to: { value: 'b' } }),
  ], { issue: titleB })
  assert.equal(missingWithoutApproval.status, 'unconfirmed')
  const wrongBeforeApproval = evaluate([
    created(),
    activity(2, 'title', T(1), { from: { value: 'other' }, to: { value: 'b' } }),
    comment(1, '批准', T(2)),
  ], { issue: titleB })
  assert.equal(wrongBeforeApproval.status, 'approved')
})
test('approval: string issue ids are comparable', () => {
  const records = [
    created(),
    activity(2, 'link_add', T(1), { subject: { value: 'blocked_by' }, to: { value: 'OTHER-1', id: 'ext-1' } }),
    comment(3, '批准', T(2)),
  ]
  const issue = approvalIssue({ links: [{ kind: 'blocks', direction: 'inward', issue: { id: 'ext-1' } }] })
  assert.equal(evaluate(records, { issue }).status, 'approved')
})
test('approval: changed then reverted still needs fresh approval', () => {
  const result = evaluate([
    created(),
    comment(12, '批准', T(1)),
    activity(2, 'title', T(2), { from: { value: ISSUE_TITLE }, to: { value: 'b' } }),
    activity(3, 'title', T(3), { from: { value: 'b' }, to: { value: ISSUE_TITLE } }),
  ])
  assert.equal(result.status, 'invalidated')
  assert.ok(result.reason.includes('标题'))
})
test('approval: comment deletion after approval needs fresh approval', () => {
  const after = evaluate([
    created(),
    comment(1, '批准', T(1)),
    activity(2, 'comment_deleted', T(2), {}),
  ])
  assert.equal(after.status, 'unconfirmed')
  assert.ok(after.reason.includes('评论删除'))
  const deletedWithdrawal = evaluate([
    created(),
    comment(1, '批准', T(1)),
    comment(2, '撤回批准', T(2)),
    activity(3, 'comment_deleted', T(3), {}),
  ])
  assert.equal(deletedWithdrawal.status, 'unconfirmed')
  const before = evaluate([
    created(),
    activity(2, 'comment_deleted', T(1), {}),
    comment(3, '批准', T(2)),
  ])
  assert.equal(before.status, 'approved')
})
test('approval: unlogged current-state changes need fresh approval', () => {
  const changedBlock = description(blockText({ brief: '附件移除后' }))
  const base = [created(), comment(1, '批准', T(1))]
  const cases = [
    ['attachment embed removal', base, approvalIssue({ description: changedBlock }), 'plan-task 块'],
    ['git sync rewrite', base, approvalIssue({ description: description(blockText({ brief: '同步重写' })) }), 'plan-task 块'],
    ['title', base, approvalIssue({ title: '外部改写' }), '标题'],
    ['sensitivity', base, approvalIssue({ fields: [{ fieldId: SENSITIVITY, optionIds: [2] }] }), 'sensitivity'],
  ]
  for (const [label, records, issue, expected] of cases) {
    const result = evaluate(records, { issue })
    assert.equal(result.status, 'unconfirmed', label)
    assert.ok(result.reason.includes(expected), `${label}: ${result.reason}`)
  }
  const linkRecords = [
    created(),
    activity(2, 'link_add', T(1), { subject: { value: 'blocked_by' }, to: { value: 'DSHC-2', id: 11 } }),
    comment(3, '批准', T(2)),
  ]
  const cascade = evaluate(linkRecords, { issue: approvalIssue({ links: [] }) })
  assert.equal(cascade.status, 'unconfirmed')
  assert.ok(cascade.reason.includes('依赖'))
  const linkIssue = approvalIssue({ links: [{ kind: 'blocks', direction: 'inward', issue: { id: 11 } }] })
  const removed = evaluate([
    created(),
    activity(2, 'link_add', T(1), { subject: { value: 'blocked_by' }, to: { value: 'DSHC-2', id: 11 } }),
    comment(3, '批准', T(2)),
    activity(4, 'field', T(3), { subject: { id: MAPPING.fields.branch }, to: { id: 2 } }),
  ], { issue: linkIssue })
  assert.equal(removed.status, 'approved')
  const malformedLink = evaluate([
    created(),
    comment(1, '批准', T(1)),
  ], { issue: approvalIssue({ links: [{ kind: 'blocks', direction: 'inward', issue: {} }] }) })
  assert.equal(malformedLink.status, 'unconfirmed')
})
test('approval: sensitivity cleared without a to field is null, unreadable to stays unconfirmed', () => {
  const issueLow = approvalIssue({ fields: [{ fieldId: SENSITIVITY, optionIds: [1] }] })
  const issueEmpty = approvalIssue({ fields: [{ fieldId: SENSITIVITY, optionIds: [] }] })
  const cleared = activity(2, 'field', T(2), { subject: { id: SENSITIVITY } })
  const setAgain = activity(3, 'field', T(3), { subject: { id: SENSITIVITY }, to: { id: 1, value: '低' } })
  const base = [created(), sensitivityEventRecord(11, T(1), 1)]
  assert.equal(evaluate([...base, cleared, setAgain, comment(4, '批准', T(4))], { issue: issueLow }).status, 'approved')
  assert.equal(evaluate([...base, cleared, comment(4, '批准', T(4))], { issue: issueEmpty }).status, 'approved')
  for (const to of [null, {}, { id: null }, { id: {} }]) {
    const record = activity(2, 'field', T(2), { subject: { id: SENSITIVITY }, to })
    const result = evaluate([created(), record, comment(3, '批准', T(3))])
    assert.equal(result.status, 'unconfirmed', JSON.stringify(to))
    assert.ok(result.reason.includes('sensitivity'), JSON.stringify(to))
  }
})
test('approval: fingerprint normalizes content and changes with every covered field', () => {
  const make = (overrides = {}) => approvalIssue({
    links: [
      { kind: 'blocks', direction: 'inward', issue: { id: 11 } },
      { kind: 'blocks', direction: 'inward', issue: { id: 12 } },
    ],
    fields: [{ fieldId: SENSITIVITY, optionIds: [1] }],
    ...overrides,
  })
  const fp = approvalFingerprint(make(), MAPPING)
  assert.match(fp, /^[0-9a-f]{12}$/)
  const reordered = make({
    links: [
      { kind: 'blocks', direction: 'inward', issue: { id: 12 } },
      { kind: 'relates', direction: 'outward', issue: { id: 99 } },
      { kind: 'blocks', direction: 'inward', issue: { id: 11 } },
      { kind: 'blocks', direction: 'outward', issue: { id: 13 } },
    ],
    fields: [
      { fieldId: MAPPING.fields.resources, optionIds: [3] },
      { fieldId: SENSITIVITY, optionIds: [1] },
    ],
  })
  assert.equal(approvalFingerprint(reordered, MAPPING), fp)
  const different = [
    make({ description: description(blockText({ brief: '另一件事' })) }),
    make({ title: '另一个标题' }),
    make({ links: [
      { kind: 'blocks', direction: 'inward', issue: { id: 11 } },
      { kind: 'blocks', direction: 'inward', issue: { id: 12 } },
      { kind: 'blocks', direction: 'inward', issue: { id: 13 } },
    ] }),
    make({ fields: [{ fieldId: SENSITIVITY, optionIds: [2] }] }),
  ]
  for (const issue of different) assert.notEqual(approvalFingerprint(issue, MAPPING), fp)
  assert.equal(approvalFingerprint(make({ description: undefined }), MAPPING), null)
})
test('approval: fingerprinted comment approves matching current content despite history gaps', () => {
  const fp = approvalFingerprint(approvalIssue(), MAPPING)
  const blocker = activity(2, 'link_add', T(1), { subject: { value: 'blocked_by' }, to: { value: 'DSHC-2', id: 11 } })
  const records = [created(), blocker, comment(3, `批准 ${fp}`, T(2))]
  const approved = evaluate(records)
  assert.equal(approved.status, 'approved')
  assert.equal(approved.approval.decision, 'approved')
  assert.ok(approved.approval.note.includes('指纹批准'))
  assert.ok(approved.approval.note.includes(fp))
  const changed = evaluate(records, { issue: approvalIssue({ title: '改过' }) })
  assert.equal(changed.status, 'invalidated')
  assert.ok(changed.reason.includes('内容已变'))
  const multiline = evaluate([created(), comment(4, `批准 ${fp}\n备注`, T(2))])
  assert.equal(multiline.status, 'approved')
})
test('approval: last valid comment and withdrawal apply to both approval forms', () => {
  const fp = approvalFingerprint(approvalIssue(), MAPPING)
  const blocker = activity(2, 'link_add', T(1), { subject: { value: 'blocked_by' }, to: { value: 'DSHC-2', id: 11 } })
  const fpLast = evaluate([
    created(), blocker,
    comment(3, '批准', T(1)),
    comment(4, `批准 ${fp}`, T(2)),
  ])
  assert.equal(fpLast.status, 'approved')
  assert.ok(fpLast.approval.note.includes('指纹批准'))
  const plainLast = evaluate([
    created(), blocker,
    comment(3, `批准 ${fp}`, T(1)),
    comment(4, '批准', T(2)),
  ])
  assert.equal(plainLast.status, 'unconfirmed')
  assert.ok(plainLast.reason.includes(`批准 ${fp}`))
  const withdrawn = evaluate([
    created(),
    comment(3, `批准 ${fp}`, T(1)),
    comment(4, '撤回批准', T(2)),
  ])
  assert.equal(withdrawn.status, 'withdrawn')
  const deletedAfter = evaluate([
    created(),
    comment(3, `批准 ${fp}`, T(1)),
    activity(4, 'comment_deleted', T(2), {}),
  ])
  assert.equal(deletedAfter.status, 'unconfirmed')
  assert.ok(deletedAfter.reason.includes(`批准 ${fp}`))
  const deletedBefore = evaluate([
    created(),
    activity(4, 'comment_deleted', T(1), {}),
    comment(5, `批准 ${fp}`, T(2)),
  ])
  assert.equal(deletedBefore.status, 'approved')
})
test('approval: malformed fingerprint lines are not approvals', () => {
  const fp = approvalFingerprint(approvalIssue(), MAPPING)
  const upper = fp === fp.toUpperCase() ? 'ABCDEF012345' : fp.toUpperCase()
  for (const body of [
    `批准 ${upper}`,
    `批准 ${fp.slice(0, 11)}`,
    `批准 ${fp}0`,
    `批准 ${fp} 谢谢`,
    `批准\u3000${fp}`,
    `批准  ${fp}`,
  ]) {
    assert.equal(evaluate([created(), comment(1, body, T(1))]).status, 'none', body)
  }
})
test('approval: unconfirmed includes copyable fingerprint only when current state is readable', () => {
  const issue = approvalIssue({ title: '外部改写' })
  const fp = approvalFingerprint(issue, MAPPING)
  const mismatch = evaluate([created(), comment(1, '批准', T(1))], { issue })
  assert.equal(mismatch.status, 'unconfirmed')
  assert.ok(mismatch.reason.includes(`\n批准 ${fp}`))
  const cascade = evaluate([
    created(),
    activity(2, 'link_add', T(1), { subject: { value: 'blocked_by' }, to: { value: 'DSHC-2', id: 11 } }),
    comment(3, '批准', T(2)),
  ])
  assert.equal(cascade.status, 'unconfirmed')
  assert.ok(cascade.reason.includes(`\n批准 ${approvalFingerprint(approvalIssue(), MAPPING)}`))
  const incomplete = evaluate([created(), comment(1, '批准', T(1))], { complete: false })
  assert.ok(incomplete.reason.includes(`\n批准 ${approvalFingerprint(approvalIssue(), MAPPING)}`))
  const missing = evaluate([created(), comment(1, '批准', T(1))], {
    issue: approvalIssue({ description: undefined }),
  })
  assert.equal(missing.status, 'unconfirmed')
  assert.ok(!missing.reason.includes('重新批准：\n批准 '))
})
test('approval: incomplete records and missing current state need fresh approval', () => {
  const approve = comment(1, '批准', T(1))
  const base = [created(), approve]
  assert.equal(evaluate(base).status, 'approved')
  const completeFalse = evaluate(base, { complete: false })
  assert.equal(completeFalse.status, 'unconfirmed')
  assert.ok(completeFalse.reason.includes(UNCONFIRMED_REASON))
  const missingCreated = evaluate([approve])
  assert.equal(missingCreated.status, 'unconfirmed')
  assert.ok(missingCreated.reason.includes('created'))
  const badCases = [
    [created(), approve, activity(2, 'link_add', T(2), { subject: {} })],
    [created(), approve, activity(2, 'field', T(2), { subject: {}, to: { id: 2 } })],
    [created(), approve, sensitivityEventRecord(2, T(2), null)],
    [created(), approve, activity(2, 'description', T(2), {})],
    [created(), approve, activity(2, 'description', T(2), { to: { value: 3 } })],
    [created(), { ...approve, createdAt: 'nope' }],
    [created(), approve, activity(2, 'title', T(2), { to: {} })],
  ]
  for (const [index, records] of badCases.entries()) {
    const result = evaluate(records)
    assert.equal(result.status, 'unconfirmed', String(index))
    assert.ok(result.reason.includes(UNCONFIRMED_REASON))
  }
  const badTime = evaluate([created(), { ...approve, createdAt: 'nope' }])
  assert.ok(codes(badTime).includes('invalid_record_time'))
  for (const [label, issue] of [
    ['missing object', undefined],
    ['missing description', approvalIssue({ description: undefined })],
    ['missing title', approvalIssue({ title: undefined })],
    ['missing links', approvalIssue({ links: undefined })],
    ['missing fields', approvalIssue({ fields: undefined, fieldValues: undefined })],
    ['missing sensitivity', approvalIssue({ fields: [] })],
    ['multiple sensitivity', approvalIssue({ fields: [{ fieldId: SENSITIVITY, optionIds: [1, 2] }] })],
  ]) {
    const result = evaluate(base, { issue })
    assert.equal(result.status, 'unconfirmed', label)
    assert.ok(result.reason.includes(UNCONFIRMED_REASON), label)
  }
  const noApprover = structuredClone(MAPPING)
  noApprover.approverUserId = null
  assert.equal(evaluate([], { mapping: noApprover }).status, 'unconfirmed')
  assert.equal(evaluate([], { mapping: {} }).ok, false)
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
