/**
 * Convert one ItsaPlan issue into a snapshot Task object.
 *
 * Structure comes from the description's `plan-task` block; title and fields
 * come from the board; dependencies come only from inward `blocks` links whose
 * target is another Task of the same Plan. Output is canonical regardless of
 * API array order.
 */
import { boundedQuote, describeValue } from '../plan/format.mjs'
import { compareCodePoints } from '../plan/snapshot.mjs'
import { parsePlanTaskBlock } from './plan-task.mjs'

const RESOURCE_NAMES = new Set(['heavy', 'live', 'record', 'visual'])
const SENSITIVITY_NAMES = new Set(['low', 'high'])

function pushIssue(issues, severity, code, path, message) {
  issues.push({ severity, code, path, message })
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function failure(issues) {
  return { ok: false, task: null, issues }
}

function issueIdKey(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'string' && value !== '') return value
  return null
}

function fieldRows(issue) {
  const rows = issue.fields ?? issue.fieldValues
  return Array.isArray(rows) ? rows : []
}

function findField(issue, fieldId) {
  return fieldRows(issue).find((row) => isPlainObject(row) && row.fieldId === fieldId)
}

function checkDuplicateFields(issue, issues) {
  const seen = new Set()
  for (const row of fieldRows(issue)) {
    if (!isPlainObject(row)) continue
    const id = issueIdKey(row.fieldId)
    if (id === null) continue
    if (seen.has(id)) {
      pushIssue(issues, 'error', 'duplicate_field', '$.fields', `字段 ${describeValue(row.fieldId)} 出现多行`)
      continue
    }
    seen.add(id)
  }
}

function optionIdsOf(row) {
  if (!isPlainObject(row)) return null
  if (!Array.isArray(row.optionIds)) return null
  return row.optionIds
}

function sensitivityOf(issue, mapping, issues) {
  const id = mapping.fields.sensitivity
  const row = findField(issue, id)
  const optionIds = optionIdsOf(row)
  const options = mapping.options.sensitivity
  const names = new Map(Object.entries(options).map(([name, optionId]) => [optionId, name]))
  if (optionIds === null || optionIds.length === 0) {
    pushIssue(issues, 'error', 'missing_sensitivity', '$.sensitivity', 'issue 缺少 sensitivity 字段值')
    return null
  }
  if (optionIds.length !== 1) {
    pushIssue(
      issues,
      'error',
      'invalid_sensitivity',
      '$.sensitivity',
      `sensitivity 必须恰好一个选项，实际 ${String(optionIds.length)} 个`,
    )
    return null
  }
  const name = names.get(optionIds[0])
  if (!SENSITIVITY_NAMES.has(name)) {
    pushIssue(
      issues,
      'error',
      'invalid_sensitivity',
      '$.sensitivity',
      `未知 sensitivity 选项 id：${describeValue(optionIds[0])}`,
    )
    return null
  }
  return name
}

function resourcesOf(issue, mapping, issues) {
  const id = mapping.fields.resources
  const row = findField(issue, id)
  if (row === undefined) return []
  const optionIds = optionIdsOf(row)
  if (optionIds === null) {
    pushIssue(issues, 'error', 'invalid_resources', '$.resources', 'resources 字段格式无效：需要 optionIds 数组')
    return []
  }
  const names = new Map(
    Object.entries(mapping.options.resources)
      .filter(([, optionId]) => optionId !== null)
      .map(([name, optionId]) => [optionId, name]),
  )
  const selected = new Set()
  for (const optionId of optionIds) {
    const name = names.get(optionId)
    if (!RESOURCE_NAMES.has(name)) {
      pushIssue(
        issues,
        'error',
        'invalid_resource',
        '$.resources',
        `未知 resources 选项 id：${describeValue(optionId)}`,
      )
      continue
    }
    selected.add(name)
  }
  return [...selected].sort(compareCodePoints)
}

function planEntry(item) {
  if (!isPlainObject(item)) return null
  const issueId = issueIdKey(item.issueId ?? item.issue?.id ?? item.id)
  if (issueId === null || typeof item.key !== 'string') return null
  return { ...item, issueId, key: item.key }
}

function planEntries(planTasks) {
  if (planTasks instanceof Map) return [...planTasks].map(([issueId, key]) => ({ issueId, key }))
  if (!Array.isArray(planTasks)) return []
  return planTasks.map(planEntry).filter((entry) => entry !== null)
}

/**
 * Report plan task entries whose normalized issue id maps to different keys.
 *
 * @param {Array<{ issueId?: unknown, key?: string }> | Map} planTasks Plan entries.
 * @returns {object[]} Error issues for each conflicting issue id.
 */
export function planTaskConflicts(planTasks) {
  const issues = []
  const seen = new Map()
  for (const entry of planEntries(planTasks)) {
    const id = issueIdKey(entry.issueId)
    if (id === null || typeof entry.key !== 'string') continue
    const previous = seen.get(id)
    if (previous === undefined) {
      seen.set(id, entry.key)
      continue
    }
    if (previous !== entry.key) {
      pushIssue(
        issues,
        'error',
        'duplicate_plan_issue',
        '$',
        `planTasks 中 issue ${boundedQuote(id)} 同时对应 KEY ${boundedQuote(previous)} 和 ${boundedQuote(entry.key)}`,
      )
    }
  }
  return issues
}

function buildPlanLookup(planTasks, ownIssue, ownKey, issues) {
  const lookup = new Map()
  issues.push(...planTaskConflicts(planTasks))
  for (const entry of planEntries(planTasks)) {
    const id = issueIdKey(entry.issueId)
    if (id !== null && typeof entry.key === 'string' && !lookup.has(id)) lookup.set(id, entry.key)
  }
  const ownId = issueIdKey(ownIssue.id)
  if (ownId !== null && !lookup.has(ownId)) lookup.set(ownId, ownKey)
  return lookup
}

function dependencyIssue(link) {
  const target = isPlainObject(link?.issue) ? link.issue : null
  if (target === null) return null
  const id = target.id
  if (typeof id !== 'number' && typeof id !== 'string') return null
  return target
}

function linkLabel(target) {
  if (typeof target.identifier === 'string' && target.identifier !== '') return target.identifier
  return String(target.id)
}

function dependencyKey(link, issue, ownKey, lookup, issues) {
  if (!isPlainObject(link)) return null
  if (link.kind !== 'blocks' || link.direction !== 'inward') return null
  const target = dependencyIssue(link)
  if (target === null) {
    pushIssue(issues, 'warning', 'malformed_link', '$.dependsOn', 'inward blocks 链接缺少目标 issue，已忽略')
    return null
  }
  const targetId = issueIdKey(target.id)
  if (targetId === null) {
    pushIssue(issues, 'warning', 'malformed_link', '$.dependsOn', 'inward blocks 链接缺少目标 issue，已忽略')
    return null
  }
  const key = lookup.get(targetId)
  if (key === undefined) return { external: target }
  if (targetId === issueIdKey(issue.id) || key === ownKey) {
    pushIssue(issues, 'error', 'self_dependency', '$.dependsOn', `Task ${boundedQuote(ownKey)} 依赖自己`)
    return null
  }
  return { key }
}

function collectDependencies(issue, ownKey, lookup, issues) {
  const dependencies = new Set()
  const links = Array.isArray(issue.links) ? issue.links : []
  const external = []
  for (const link of links) {
    const found = dependencyKey(link, issue, ownKey, lookup, issues)
    if (found === null) continue
    if (found.external !== undefined) external.push(found.external)
    else dependencies.add(found.key)
  }
  external.sort((left, right) => compareCodePoints(linkLabel(left), linkLabel(right)))
  for (const target of external) {
    pushIssue(
      issues,
      'warning',
      'external_dependency',
      '$.dependsOn',
      `阻塞项 ${linkLabel(target)} 不在本 Plan 的 Task 内，未写入 dependsOn`,
    )
  }
  return [...dependencies].sort(compareCodePoints)
}

function graphFrom(planTasks, ownKey, dependencies) {
  const graph = new Map()
  for (const entry of planEntries(planTasks)) {
    if (Array.isArray(entry.dependsOn)) graph.set(entry.key, entry.dependsOn)
  }
  graph.set(ownKey, dependencies)
  return graph
}

function findCycle(start, graph) {
  const visiting = new Set()
  const visited = new Set()
  const stack = []
  function visit(key) {
    if (visiting.has(key)) {
      const at = stack.indexOf(key)
      return [...stack.slice(at), key]
    }
    if (visited.has(key)) return null
    visiting.add(key)
    stack.push(key)
    for (const next of graph.get(key) ?? []) {
      const cycle = visit(next)
      if (cycle !== null) return cycle
    }
    stack.pop()
    visiting.delete(key)
    visited.add(key)
    return null
  }
  return visit(start)
}

function validateIssueBasics(issue, issues) {
  if (!isPlainObject(issue)) {
    pushIssue(issues, 'error', 'invalid_issue', '$', 'issue 必须是对象')
    return false
  }
  if (issue.id === undefined || issue.id === null) {
    pushIssue(issues, 'error', 'invalid_issue', '$.id', 'issue 缺少 id')
    return false
  }
  if (issueIdKey(issue.id) === null) {
    pushIssue(issues, 'error', 'invalid_issue', '$.id', 'issue id 必须是数字或非空字符串')
    return false
  }
  if (typeof issue.title !== 'string' || issue.title.trim() === '') {
    pushIssue(issues, 'error', 'invalid_value', '$.title', 'issue 标题必须是非空字符串')
    return false
  }
  return true
}

function buildTask(issue, block, dependencies, sensitivity, resources, options) {
  return {
    key: block.key,
    title: issue.title,
    brief: block.brief,
    dependsOn: dependencies,
    scope: block.scope,
    outOfScope: block.outOfScope,
    dimension: block.dimension,
    acceptance: block.acceptance,
    sensitivity,
    resources,
    approval: options.approval ?? null,
    finish: options.finish ?? null,
  }
}

/**
 * Convert one issue to a snapshot Task plus diagnostic issues.
 *
 * @param {object} issue Issue detail (`id`, `title`, `description`, `links`, `fields`).
 * @param {{
 *   mapping: object,
 *   planTasks?: Array<{ key: string, issueId: number|string, dependsOn?: string[] }> | Map,
 *   approval?: object | null,
 *   finish?: object | null,
 * }} options Mapping, plan task lookup, and optional approval/finish values.
 * @returns {{ ok: boolean, task: object | null, issues: object[] }}
 */
export function issueToSnapshotTask(issue, options = {}) {
  const issues = []
  if (!validateIssueBasics(issue, issues)) return failure(issues)
  const parsed = parsePlanTaskBlock(issue.description)
  issues.push(...parsed.issues)
  if (!parsed.ok) return failure(issues)
  const block = parsed.block
  const mapping = options.mapping
  if (!isPlainObject(mapping) || !isPlainObject(mapping.fields)) {
    pushIssue(issues, 'error', 'invalid_mapping', '$', 'mapping 缺少 fields')
    return failure(issues)
  }
  checkDuplicateFields(issue, issues)
  const sensitivity = sensitivityOf(issue, mapping, issues)
  const resources = resourcesOf(issue, mapping, issues)
  const lookup = buildPlanLookup(options.planTasks ?? [], issue, block.key, issues)
  const dependencies = collectDependencies(issue, block.key, lookup, issues)
  const graph = graphFrom(options.planTasks ?? [], block.key, dependencies)
  const cycle = findCycle(block.key, graph)
  if (cycle !== null) {
    pushIssue(issues, 'error', 'cycle', '$.dependsOn', `Task 依赖成环：${cycle.join(' → ')}`)
  }
  const errors = issues.filter((found) => found.severity === 'error')
  if (errors.length > 0) return failure(issues)
  return {
    ok: true,
    task: buildTask(issue, block, dependencies, sensitivity, resources, options),
    issues,
  }
}
