/**
 * L4 夹具：L4 迁入的活动流用例引用了 activity 的三行投影。
 *
 * `activity.ts` 属于 L5（文档与活动流）；L4 的两条用例只用到
 * `interjection.classified`、`interjection.revoked`、`project.run_params_changed`
 * 与 `watchdog.signal` 四行。这里按 `src/core/activity.ts` 冻结标签的同一张表
 * 复制这四行，供 L4 用例保留原期望值；L5 迁入真实模块后，这两条用例改回导入
 * `src/domains/plan/index.ts` 的 `activityEntries`，本夹具随之删除。
 */
import { revocableIds } from '../../src/domains/plan/interjection.ts'

const ACTOR_NAMES = {
  user: '你',
  master: '主会话',
  planner: '规划器',
  topic: '主题',
  plugin: '调度器',
  watchdog: '看门狗',
}

const INTERJECTION_CATEGORY = { decision: 'topic', policy: 'rule', request: 'plan' }
const INTERJECTION_LABEL = { decision: '决定', policy: '规则', request: '新需求' }
const TITLE_CHARS = 40

function truncate(text) {
  return Array.from(text.replace(/\r\n|\r|\n/g, ' ')).slice(0, TITLE_CHARS).join('')
}

function detail(actor, supplement) {
  const name = ACTOR_NAMES[actor]
  return supplement === '' ? name : `${name} · ${supplement}`
}

function entry(event, fields) {
  return { seq: event.seq, at: event.at, ...fields }
}

function classified(event, revocable) {
  const { interjection } = event.payload
  const effect = interjection.effect
  const supplement = effect.kind === 'forwarded'
    ? `已转发给 ${effect.taskId}`
    : effect.kind === 'policy_added' ? '已记为规则' : '已交规划器'
  const row = entry(event, {
    category: INTERJECTION_CATEGORY[interjection.kind],
    label: `插话 · ${INTERJECTION_LABEL[interjection.kind]}`,
    text: truncate(interjection.text),
    detail: detail(event.actor, supplement),
    planId: interjection.planId,
    taskId: interjection.taskId,
    target: { kind: 'plan', planId: interjection.planId },
  })
  return revocable.has(interjection.interjectionId)
    ? { ...row, revoke: { interjectionId: interjection.interjectionId } }
    : row
}

function revoked(event, interjections) {
  const interjection = interjections.get(event.payload.interjectionId)
  if (interjection === undefined) return null
  return entry(event, {
    category: INTERJECTION_CATEGORY[interjection.kind],
    label: '插话 · 撤回',
    text: `已撤回：${truncate(interjection.text)}`,
    detail: detail(event.actor, ''),
    planId: interjection.planId,
    taskId: interjection.taskId,
    target: { kind: 'plan', planId: interjection.planId },
  })
}

function rule(event) {
  if (event.type === 'project.run_params_changed') {
    const count = Object.values(event.payload.runParams).filter((value) => value !== undefined).length
    return entry(event, {
      category: 'rule',
      label: '运行参数 · 项目默认',
      text: `项目默认运行参数已更新，覆盖 ${count} 项`,
      detail: detail(event.actor, ''),
      planId: null,
      taskId: null,
      target: null,
    })
  }
  const { kind, rule: ruleName, evidence, action, dryRun, inboxItemId, taskId } = event.payload
  if (kind !== 'session_pattern' || ruleName === undefined) return null
  return entry(event, {
    category: 'topic',
    label: `看门狗 · ${ruleName}`,
    text: truncate(evidence.split('\n')[0]?.trim() ?? ''),
    detail: detail(event.actor, dryRun ? '只记录' : action === 'hint' ? '已提醒会话' : '进收件箱'),
    planId: null,
    taskId,
    target: inboxItemId === null ? null : { kind: 'inbox', itemId: inboxItemId },
  })
}

/** 活动流：只折叠 L4 用例引用的四行；其余事件不生成。 */
export function activityEntries(events, ctx) {
  const revocable = revocableIds(events, ctx.plans.tasks)
  const interjections = new Map()
  for (const event of events) {
    if (event.type === 'interjection.classified') {
      interjections.set(event.payload.interjection.interjectionId, event.payload.interjection)
    }
  }
  const entries = []
  for (const event of events) {
    if (event.type === 'interjection.classified') entries.push(classified(event, revocable))
    else if (event.type === 'interjection.revoked') {
      const row = revoked(event, interjections)
      if (row !== null) entries.push(row)
    } else if (event.type === 'project.run_params_changed' || event.type === 'watchdog.signal') {
      const row = rule(event)
      if (row !== null) entries.push(row)
    }
  }
  return entries.sort((left, right) => right.seq - left.seq)
}

/** 文档投影的空值；L4 用例只把它传给活动流上下文。 */
export const EMPTY_DOCUMENTS = Object.freeze({})
