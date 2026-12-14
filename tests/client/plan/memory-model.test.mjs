/**
 * Project-memory view models: counts, rule card fields, decisions, summaries
 * and the activity-derived change log.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const {
  MEMORY_CATEGORIES,
  addRuleFailureText,
  addRuleValidation,
  checkLabel,
  enforcedByLabel,
  formatUtc,
  hasAddRule,
  latestPoliciesRev,
  memoryChanges,
  memoryCounts,
  memoryDecisions,
  memoryIsEmpty,
  memorySummaryCounts,
  openSourceSession,
  orderedRules,
  planSummaryLine,
  ruleCardModel,
  ruleMetaTitle,
  ruleSourceText,
  runParamRuleModel,
  splitBlackoutRule,
} = await import('../../../src/client/plan/memory-model.ts')

const T0 = '2026-12-05T09:16:00.000Z'

function ruleView(overrides = {}) {
  return {
    policy: { policyId: 'policy-1', text: '不要改协议', enforcedBy: null, createdAt: T0 },
    planId: 'P1',
    rev: 1,
    source: { kind: 'plan', sessionId: null, quote: null, interjectionId: null },
    delivered: 1,
    inFlight: 2,
    violations: 0,
    ...overrides,
  }
}

function memoryView(overrides = {}) {
  return {
    rules: [],
    runParamRules: [],
    conventions: [],
    ownership: [],
    planSummaries: [],
    ...overrides,
  }
}

test('categories, counts and emptiness', () => {
  assert.deepEqual(MEMORY_CATEGORIES.map((entry) => entry.id), ['rules', 'decisions', 'conventions', 'plan-summary', 'changes'])
  const memory = memoryView({
    rules: [ruleView()],
    runParamRules: [{ field: 'blackoutWindows', text: '09:00–12:00 不开新会话', planId: null }],
    conventions: [{ conventionId: 'c1' }],
    planSummaries: [{ planId: 'P1' }],
  })
  assert.deepEqual(memoryCounts(memory, 2, 3), { rules: 2, decisions: 2, conventions: 1, 'plan-summary': 1, changes: 3 })
  assert.equal(memoryIsEmpty(memoryView(), 0, 0), true)
  assert.equal(memoryIsEmpty(memory, 0, 0), false)
  assert.equal(memoryIsEmpty(memoryView(), 1, 0), false)
  assert.equal(memoryIsEmpty(memoryView(), 0, 1), false)
  assert.equal(memoryIsEmpty(memoryView({ conventions: [{ conventionId: 'c1' }] }), 0, 0), false)
  assert.equal(memoryIsEmpty(memoryView({ planSummaries: [{ planId: 'P1' }] }), 0, 0), false)
  assert.equal(memorySummaryCounts({ ownership: [1, 2] }), 2)
})

test('policy metadata helpers', () => {
  assert.equal(enforcedByLabel('subagentModel'), '子代理模型配置')
  assert.equal(enforcedByLabel('unknownKey'), 'unknownKey')
  assert.equal(checkLabel(undefined), null)
  assert.equal(checkLabel({ kind: 'require_before', trigger: 'a', required: 'b' }), '合并许可检查项之一')
  assert.equal(checkLabel({ kind: 'forbid_path', paths: ['a', 'b'] }), '禁止改 2 个路径')
  assert.equal(checkLabel({ kind: 'forbid_command', pattern: 'rm -rf' }), '禁止匹配的命令')
  assert.equal(formatUtc(T0), '2026-12-05 09:16 UTC')
  assert.equal(splitBlackoutRule('09:00–12:00 不开新会话（UTC+8）'), '09:00–12:00 不开新会话')
  assert.equal(splitBlackoutRule('没有时区'), '没有时区')
})

test('rule provenance follows user, panel and plan sources', () => {
  const plan = { rev: 4, policiesRev: 2 }
  const user = ruleView({ source: { kind: 'user', sessionId: 's', quote: '原话', interjectionId: null } })
  assert.equal(ruleSourceText(user, 2, plan, 480), 'r2 · 来自你 · 主会话 17:16')
  const panel = ruleView({ source: { kind: 'panel', sessionId: null, quote: null, interjectionId: null } })
  assert.equal(ruleSourceText(panel, 1, plan, 480), 'r1 · 来自你在项目记忆')
  assert.equal(ruleSourceText(ruleView({ rev: 3 }), 1, plan, 480), 'r1 · 来自计划 v3')
  assert.equal(ruleSourceText(ruleView({ rev: 0 }), 1, plan, 480), 'r1 · 来自计划 v4')
  assert.equal(ruleSourceText(ruleView({ rev: 0 }), 1, undefined, 480), 'r1 · 来自计划 v1')
})

test('rule hover text includes only the applicable lines', () => {
  const user = ruleView({
    source: { kind: 'user', sessionId: 's', quote: '原话', interjectionId: null },
    policy: { policyId: 'p', text: 't', enforcedBy: 'subagentModel', createdAt: T0, check: { kind: 'forbid_path', paths: ['a'] } },
    rev: 2,
    inFlight: 2,
    delivered: 1,
  })
  assert.equal(
    ruleMetaTitle(user, true, '禁止改 1 个路径', true),
    '创建于 2026-12-05 09:16 UTC\n强制方式：子代理模型配置\n送达 1/2 个在跑会话\n禁止改 1 个路径\n原话：「原话」',
  )
  const bare = ruleView()
  assert.equal(ruleMetaTitle(bare, false, null, false), '创建于 2026-12-05 09:16 UTC')
})

test('ordered rules reverse display while keeping ordinals', () => {
  const ordered = orderedRules([ruleView({ policy: { policyId: 'a', text: 'A', enforcedBy: null, createdAt: T0 } }), ruleView({ policy: { policyId: 'b', text: 'B', enforcedBy: null, createdAt: T0 } })])
  assert.deepEqual(ordered.map((entry) => [entry.rule.policy.policyId, entry.ordinal]), [['b', 2], ['a', 1]])
})

test('rule card model assembles state, delivery, violations and links', () => {
  const plan = { rev: 2, policiesRev: 1 }
  const user = ruleView({
    source: { kind: 'user', sessionId: 's', quote: '原话', interjectionId: null },
    policy: { policyId: 'r2', text: '子代理用 flash', enforcedBy: 'subagentModel', createdAt: T0 },
    rev: 2,
    delivered: 1,
    inFlight: 2,
    violations: 3,
  })
  const card = ruleCardModel(user, 2, plan, 480)
  assert.deepEqual(card, {
    policyId: 'r2',
    title: '子代理用 flash',
    enforced: true,
    enforcedAttr: 'true',
    stateLabel: '已强制',
    stateTone: 'ok',
    sourceText: 'r2 · 来自你 · 主会话 17:16',
    metaTitle: '创建于 2026-12-05 09:16 UTC\n强制方式：子代理模型配置\n送达 1/2 个在跑会话\n原话：「原话」',
    deliveryText: '送达 1/2',
    hasDelivery: true,
    violationsText: '违反 3 次',
    hasViolations: true,
    sourceSessionId: 's',
    showQuoteLink: true,
    quoteTestId: 'project-memory-policy-quote-r2',
    metaTestId: 'project-memory-policy-meta-r2',
    stateTestId: 'project-memory-policy-state-r2',
    cardTestId: 'project-memory-policy-r2',
  })
  const plain = ruleCardModel(ruleView(), 1, plan, 480)
  assert.equal(plain.enforced, false)
  assert.equal(plain.stateLabel, '写在任务契约')
  assert.equal(plain.stateTone, 'neutral')
  assert.equal(plain.deliveryText, null)
  assert.equal(plain.hasDelivery, false)
  assert.equal(plain.violationsText, null)
  assert.equal(plain.hasViolations, false)
  assert.equal(plain.enforcedAttr, undefined)
  assert.equal(plain.showQuoteLink, false)
  assert.equal(plain.sourceSessionId, null)
  const noSession = ruleCardModel(
    ruleView({ source: { kind: 'user', sessionId: null, quote: '原话', interjectionId: null } }),
    1,
    plan,
    480,
  )
  assert.equal(noSession.showQuoteLink, false)
  const delivered = ruleCardModel(ruleView({ rev: 2, delivered: 2, inFlight: 2, violations: 0 }), 1, plan, 480)
  assert.equal(delivered.deliveryText, null)
  assert.equal(delivered.violationsText, null)
})

test('run-param rule model', () => {
  const project = runParamRuleModel({ field: 'blackoutWindows', text: '09:00–12:00 不开新会话（UTC+8）', planId: null }, 0)
  assert.equal(project.title, '09:00–12:00 不开新会话')
  assert.equal(project.sourceText, '来自运行参数')
  assert.equal(project.openTestId, 'project-memory-runparam-open-0')
  const planRule = runParamRuleModel({ field: 'blackoutWindows', text: '10:00–11:00 不开新会话', planId: 'P1' }, 2)
  assert.equal(planRule.sourceText, '来自本计划的运行参数')
  assert.equal(planRule.testId, 'project-memory-runparam-rule-2')
})

test('decision rows come from studio decision entries', () => {
  const decisions = memoryDecisions([
    {
      entryId: 'decision:D1',
      category: 'decision',
      subtype: '功能',
      title: '统一收件箱',
      subtitle: '已落地 · 2026-12-05',
      at: T0,
      linked: false,
      target: { kind: 'document', documentId: 'W1' },
      sessionId: null,
      removable: false,
    },
    {
      entryId: 'artifact:1',
      category: 'document',
      subtype: '文档',
      title: '无关',
      subtitle: '',
      at: T0,
      linked: false,
      target: { kind: 'asset', assetId: 'a' },
      sessionId: null,
      removable: false,
    },
    {
      entryId: 'raw-id',
      category: 'decision',
      subtype: '架构',
      title: '无前缀',
      subtitle: '已驳回 · 2026-12-04',
      at: T0,
      linked: false,
      target: { kind: 'plan', planId: 'P1' },
      sessionId: null,
      removable: false,
    },
  ])
  assert.equal(decisions.length, 2)
  assert.deepEqual(decisions[0], {
    decisionId: 'D1',
    title: '统一收件箱',
    classLabel: '功能',
    statusLine: '已落地 · 2026-12-05',
    metaLine: '已落地 · 2026-12-05 · 功能',
    at: T0,
    documentId: 'W1',
    testId: 'project-memory-decision-D1',
    openTestId: 'project-memory-decision-open-D1',
  })
  assert.equal(decisions[1].documentId, null)
  assert.equal(decisions[1].decisionId, 'raw-id')
})

test('plan summary line and activity-derived change rows', () => {
  const done = {
    planId: 'P1',
    goal: '目标',
    status: 'done',
    finishedAt: T0,
    activeMinutes: 12,
    tokensUsed: 42_000,
    replans: 2,
    tasksDone: 3,
    tasksCancelled: 1,
    openInboxItemIds: ['I1'],
  }
  assert.equal(planSummaryLine(done, 480), '已完成 · 完成于 17:16 · 活跃 12 分钟 · 42k token · 重规划 2 次 · 完成 3 / 取消 1')
  assert.equal(planSummaryLine({ ...done, status: 'cancelled', activeMinutes: null }, 480), '已取消 · 完成于 17:16 · 42k token · 重规划 2 次 · 完成 3 / 取消 1')
  const changes = memoryChanges([
    { seq: 1, at: T0, category: 'rule', label: '运行参数 · 项目默认', text: '项目默认运行参数已更新，覆盖 1 项', detail: '', planId: null, taskId: null, target: null },
    { seq: 2, at: T0, category: 'plan', label: '计划', text: '无关', detail: '', planId: null, taskId: null, target: null },
    { seq: 3, at: T0, category: 'rule', label: '运行参数 · 计划覆盖', text: '计划覆盖已更新', detail: '', planId: 'P1', taskId: null, target: null },
  ])
  assert.deepEqual(changes.map((change) => [change.key, change.scope, change.chipTone]), [['1', '项目默认', 'neutral']])
  assert.equal(changes[0].title, '项目默认运行参数已更新，覆盖 1 项')
  assert.equal(changes[0].label, '运行参数 · 项目默认')
  assert.equal(changes[0].testId, 'project-memory-run-params-0')
  assert.equal(changes[0].atText, '2026-12-05 09:16 UTC')
})

test('opening a rule source session reports success, unavailable and thrown failures', () => {
  const opened = []
  assert.equal(openSourceSession({ openSession: (id) => { opened.push(id) } }, 's1'), '已切换到引用来源会话。')
  assert.deepEqual(opened, ['s1'])
  assert.equal(openSourceSession(undefined, 's1'), '当前宿主没有提供会话导航服务，无法打开引用来源会话。')
  assert.equal(openSourceSession({}, 's1'), '当前宿主没有提供会话导航服务，无法打开引用来源会话。')
  assert.equal(openSourceSession({ openSession: () => { throw new Error('denied') } }, 's1'), '打开引用来源会话失败（denied）')
  assert.equal(openSourceSession({ openSession: () => { throw '' } }, 's1'), '打开引用来源会话失败')
  assert.equal(openSourceSession({ openSession: () => { throw 'boom' } }, 's1'), '打开引用来源会话失败（boom）')
})

test('add-rule helpers', () => {
  assert.equal(addRuleFailureText(), '没有可写入的未结束计划。')
  assert.equal(addRuleValidation('  '), '规则不能为空。')
  assert.equal(addRuleValidation('不要改协议'), null)
  assert.equal(hasAddRule(() => true), true)
  assert.equal(hasAddRule(undefined), false)
})

test('latest policies revision across plans', () => {
  assert.equal(latestPoliciesRev([]), 0)
  assert.equal(latestPoliciesRev([{ policiesRev: 2 }, { policiesRev: 5 }, { policiesRev: 1 }]), 5)
})
