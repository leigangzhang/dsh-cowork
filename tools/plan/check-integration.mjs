/**
 * Pure rules for Plan integration PRs (`plan/<KEY>-<slug>` → `main`): rules
 * 22-25. Git facts, snapshot decoding, and high-sensitivity predicates come
 * from `check.mjs`; scope and reference matching reuse `scope.mjs` and
 * `check-refs.mjs`.
 */
import { boundedQuote } from './format.mjs'
import { checkReferences, extractReferences } from './check-refs.mjs'
import { convertScopePath, scopeMatchesPath } from './scope.mjs'

const MAX_LISTED = 10

function cappedList(items, { quote = true } = {}) {
  const shown = items.slice(0, MAX_LISTED).map((item) => (quote ? boundedQuote(item) : item))
  const rest = items.length - shown.length
  return `${shown.join('、')}${rest > 0 ? `；另有 ${String(rest)} 个未列出` : ''}`
}

function cappedMessages(messages) {
  const shown = messages.slice(0, MAX_LISTED)
  const rest = messages.length - shown.length
  if (rest > 0) shown[shown.length - 1] = `${shown[shown.length - 1]}；另有 ${String(rest)} 条失败未列出`
  return shown
}

function convertedTask(task) {
  return {
    task,
    scope: task.scope.map(convertScopePath),
    outOfScope: task.outOfScope.map(convertScopePath),
  }
}

function covers(converted, path) {
  return scopeMatchesPath(converted.scope, path) && !scopeMatchesPath(converted.outOfScope, path)
}

function coveringTasks(convertedTasks, path) {
  return convertedTasks.filter((entry) => covers(entry, path)).map((entry) => entry.task)
}

function rule22Messages(snapshot) {
  const unfinished = snapshot.tasks.filter((task) => task.finish === null).map((task) => task.key)
  if (unfinished.length === 0) return []
  return [`规则 22：Plan 集成 PR 还有未完成的 Task：${cappedList(unfinished)}；下一步：先完成这些 Task（标 Finish）再合并 Plan 集成 PR`]
}

function rule23Messages(entries, convertedTasks, snapshotPath) {
  const uncovered = entries
    .filter((entry) => entry.matchPath !== snapshotPath)
    .filter((entry) => !convertedTasks.some((converted) => covers(converted, entry.matchPath)))
    .map((entry) => entry.display)
  if (uncovered.length === 0) return []
  return [`规则 23：以下改动路径没有被任何 Task 覆盖：${cappedList(uncovered)}；下一步：把路径纳入某个 Task 的 scope（且不在它的 outOfScope 内），或撤销这个改动`]
}

function rule24Message(path, covering, missingItems) {
  if (covering.length === 0) {
    return `规则 24：高敏感改动路径 ${boundedQuote(path)} 没有覆盖它的 Task；下一步：让覆盖它的 Task 同时具备 sensitivity: high 与 approval.decision: approved`
  }
  const details = covering.map((task) => {
    const missing = missingItems(task)
    return `${boundedQuote(task.key)}（${missing.length === 0 ? '已批准' : `缺少 ${missing.join('、')}`}）`
  })
  return `规则 24：高敏感改动路径 ${boundedQuote(path)} 缺少已批准的高敏感 Task 覆盖；覆盖它的 Task：${details.join('、')}；下一步：让其中一个覆盖它的 Task 同时具备 sensitivity: high 与 approval.decision: approved`
}

function rule24Messages(entries, convertedTasks, snapshotPath, packageJsonChanged, helpers) {
  const sensitive = entries
    .filter((entry) => entry.matchPath !== snapshotPath)
    .filter((entry) => helpers.isHighSensitivityPath(entry.matchPath, { packageJsonChanged }))
  const messages = []
  for (const entry of sensitive) {
    const covering = coveringTasks(convertedTasks, entry.matchPath)
    const approved = covering.some((task) => task.sensitivity === 'high' && task.approval?.decision === 'approved')
    if (!approved) messages.push(rule24Message(entry.display, covering, helpers.missingHighSensitivity))
  }
  return cappedMessages(messages)
}

function rule25Messages(snapshot, refFacts) {
  const refs = []
  for (const task of snapshot.tasks) {
    task.acceptance.forEach((item, index) => {
      for (const ref of extractReferences(item)) {
        refs.push({ ...ref, taskKey: task.key, acceptanceIndex: index + 1 })
      }
    })
  }
  const messages = checkReferences(refs, refFacts).map((missing) => (
    `规则 25：Task ${boundedQuote(missing.ref.taskKey)} 的 acceptance 第 ${missing.ref.acceptanceIndex} 条引用的 ${boundedQuote(missing.ref.text)} 不存在：${missing.reasons.join('；')}；下一步：改掉这个引用，或补上对应的脚本、gate、命令或测试文件`
  ))
  return cappedMessages(messages)
}

/**
 * Evaluate Plan integration rules 22-25 over a validated head snapshot.
 *
 * @param {{snapshot: object, entries: Array<object>, key: string, packageJsonChanged?: boolean, refFacts?: object}} facts
 * @param {{isHighSensitivityPath: Function, missingHighSensitivity: Function}} helpers
 * @returns {{errors: Array<{rule: number, message: string}>, warnings: Array<object>}}
 */
export function evaluateIntegrationRules(facts, helpers) {
  const snapshotPath = `.plan/${facts.key}.lock.json`
  const snapshot = facts.snapshot
  const entries = facts.entries
  const convertedTasks = snapshot.tasks.map(convertedTask)
  const errors = [
    ...rule22Messages(snapshot),
    ...rule23Messages(entries, convertedTasks, snapshotPath),
    ...rule24Messages(entries, convertedTasks, snapshotPath, facts.packageJsonChanged ?? true, helpers),
    ...rule25Messages(snapshot, facts.refFacts ?? {}),
  ].map((message) => ({ rule: Number(/^规则 (\d+)/u.exec(message)?.[1]), message }))
  return { errors, warnings: [] }
}
