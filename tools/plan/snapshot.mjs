/**
 * PT snapshot schema and pure validation layer.
 *
 * A snapshot is `.plan/<KEY>.lock.json`, schemaVersion 1. Validation runs in
 * order: schemaVersion, structure, filename key, checksum, then the product
 * `validatePlanDraft` rules through one synthetic Feature per Task. The
 * snapshot stays a pure data document; path existence is injected by the caller.
 */
import { createHash } from 'node:crypto'
import './loader.mjs'
import { boundedPath, boundedQuote, describeValue, isLowerHexSha, isUtcTimestamp, memberPath } from './format.mjs'
import { convertScopePath, scopePathProblem } from './scope.mjs'
import { planKeyProblem } from './format.mjs'

export { convertScopePath }

const { validatePlanDraft } = await import(
  new URL('../../src/domains/plan/plan-validate.ts', import.meta.url).href
)

export const SCHEMA_VERSION = 1

export const SNAPSHOT_FIELDS = [
  'schemaVersion',
  'key',
  'title',
  'goal',
  'source',
  'approval',
  'tasks',
  'checksum',
]

const TOP_LEVEL_REQUIRED_FIELDS = ['key', 'title', 'goal', 'source', 'approval', 'tasks', 'checksum']
export const SOURCE_FIELDS = [
  'kind',
  'project',
  'initiativeId',
  'documentId',
  'documentVersion',
  'exportedAt',
]
const SOURCE_INTEGER_FIELDS = ['initiativeId', 'documentId', 'documentVersion']

export const TASK_FIELDS = [
  'key',
  'title',
  'brief',
  'dependsOn',
  'scope',
  'outOfScope',
  'dimension',
  'acceptance',
  'sensitivity',
  'resources',
  'approval',
  'finish',
]

export const APPROVAL_FIELDS = ['decision', 'by', 'at', 'note']
export const FINISH_FIELDS = ['at', 'by', 'headSha', 'checksum']
const SHA256_CHECKSUM = /^sha256:[0-9a-f]{64}$/u
const TASK_STRING_FIELDS = ['key', 'title', 'brief', 'dimension']
const TASK_STRING_LIST_FIELDS = ['dependsOn', 'acceptance']
const TASK_SCOPE_LIST_FIELDS = ['scope', 'outOfScope']
const TASK_LIST_FIELDS = [...TASK_STRING_LIST_FIELDS, ...TASK_SCOPE_LIST_FIELDS]
const APPROVAL_DECISIONS = new Set(['approved', 'rejected'])
const DIMENSIONS = new Set(['behavior', 'structure', 'naming'])
const SENSITIVITIES = new Set(['low', 'high'])
const RESOURCES = new Set(['heavy', 'live', 'record', 'visual'])

/** Statuses whose product plan issue is a warning or filtered by an approval. */
const DOMAIN_WARNINGS = new Set(['path_missing', 'scope_overlap', 'high_risk_gate'])

/** Suffix for a domain issue that names exactly one task. */
const DOMAIN_PATH_SUFFIX = new Map([
  ['duplicate_id', '.key'],
  ['unknown_dependency', '.dependsOn'],
  ['glob_in_scope', '.scope'],
  ['path_missing', '.scope'],
  ['high_risk_gate', '.sensitivity'],
])

/** Locale-independent code point order for strings. */
export function compareCodePoints(left, right) {
  const a = Array.from(left, (character) => character.codePointAt(0))
  const b = Array.from(right, (character) => character.codePointAt(0))
  const length = Math.min(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index]
  }
  return a.length - b.length
}

/**
 * Canonical JSON: object keys sorted recursively by code point, arrays keep
 * order, no whitespace and UTF-8 text. Used for the snapshot checksum.
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  const keys = Object.keys(value).sort(compareCodePoints)
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
}

function withoutFinish(task) {
  if (!isPlainObject(task)) return task
  const { finish: _finish, ...rest } = task
  return rest
}

/**
 * The checksum of a snapshot body: sha256 over its canonical JSON without the
 * top-level `checksum` field and every task's `finish` block, formatted as
 * `sha256:<hex>`. Parallel Task branches that only add a Finish therefore keep
 * the same top-level checksum and merge without a conflict; each Finish carries
 * its own checksum instead.
 */
export function snapshotChecksum(snapshot) {
  const { checksum: _checksum, ...body } = snapshot
  if (Array.isArray(body.tasks)) body.tasks = body.tasks.map(withoutFinish)
  const hex = createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex')
  return `sha256:${hex}`
}

/**
 * Checksum of one task Finish: sha256 over the canonical JSON of
 * `{ planKey, taskKey, at, by, headSha }`, formatted as `sha256:<hex>`.
 * Binding both keys prevents copying a Finish from another plan or task.
 */
export function finishChecksum(planKey, taskKey, finish) {
  const body = { planKey, taskKey, at: finish.at, by: finish.by, headSha: finish.headSha }
  const hex = createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex')
  return `sha256:${hex}`
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pushIssue(issues, severity, code, path, message) {
  issues.push({ severity, code, path: boundedPath(path), message })
}

function reportMissingFields(value, path, fields, issues) {
  for (const field of fields) {
    if (!Object.hasOwn(value, field)) {
      pushIssue(issues, 'error', 'missing_field', memberPath(path, field), 'missing required field')
    }
  }
}

function reportUnknownFields(value, path, fields, issues) {
  const allowed = new Set(fields)
  const unknown = Object.keys(value)
    .filter((key) => !allowed.has(key))
    .sort(compareCodePoints)
  for (const field of unknown) {
    pushIssue(issues, 'error', 'unknown_field', memberPath(path, field), 'unknown field')
  }
}

/** Report missing and unknown keys; returns false when value is not an object. */
function checkObjectShape(value, path, fields, issues) {
  if (!isPlainObject(value)) {
    pushIssue(issues, 'error', 'invalid_type', path, 'expected an object')
    return false
  }
  reportMissingFields(value, path, fields, issues)
  reportUnknownFields(value, path, fields, issues)
  return true
}

function checkString(value, path, issues, { nonEmpty = false } = {}) {
  if (typeof value !== 'string') {
    pushIssue(issues, 'error', 'invalid_type', path, 'expected a string')
    return false
  }
  if (nonEmpty && value.trim() === '') {
    pushIssue(issues, 'error', 'invalid_value', path, 'expected a non-empty string')
    return false
  }
  return true
}

function checkStringArray(value, path, issues) {
  if (!Array.isArray(value)) {
    pushIssue(issues, 'error', 'invalid_type', path, 'expected an array of strings')
    return
  }
  for (let index = 0; index < value.length; index += 1) {
    checkString(value[index], `${path}[${index}]`, issues, { nonEmpty: true })
  }
}

function checkPresentStrings(value, path, fields, issues, { nonEmpty = true } = {}) {
  for (const field of fields) {
    if (Object.hasOwn(value, field)) {
      checkString(value[field], `${path}.${field}`, issues, { nonEmpty })
    }
  }
}

function checkSchemaVersion(snapshot, issues) {
  if (!Object.hasOwn(snapshot, 'schemaVersion')) {
    pushIssue(issues, 'error', 'schema_version', '$.schemaVersion', `expected ${SCHEMA_VERSION}`)
    return
  }
  if (snapshot.schemaVersion !== SCHEMA_VERSION) {
    pushIssue(
      issues,
      'error',
      'schema_version',
      '$.schemaVersion',
      `expected ${SCHEMA_VERSION}, got ${describeValue(snapshot.schemaVersion)}`,
    )
  }
}

function checkTopLevelShape(snapshot, issues) {
  if (!isPlainObject(snapshot)) {
    pushIssue(issues, 'error', 'invalid_type', '$', 'expected an object')
    return false
  }
  reportMissingFields(snapshot, '$', TOP_LEVEL_REQUIRED_FIELDS, issues)
  reportUnknownFields(snapshot, '$', SNAPSHOT_FIELDS, issues)
  return true
}

function isPositiveInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function checkPositiveIntegerValue(value, path, issues) {
  if (isPositiveInteger(value)) return
  pushIssue(issues, 'error', 'invalid_value', path, 'expected a positive integer')
}

function checkTimestampField(object, path, field, issues) {
  if (!Object.hasOwn(object, field)) return
  const value = object[field]
  if (isUtcTimestamp(value)) return
  pushIssue(
    issues,
    'error',
    'invalid_value',
    `${path}.${field}`,
    `expected UTC timestamp YYYY-MM-DDTHH:mm:ss(.sss)?Z, got ${describeValue(value)}`,
  )
}

function checkSourceKind(source, issues) {
  if (!Object.hasOwn(source, 'kind')) return
  if (source.kind === 'itsaplan') return
  pushIssue(
    issues,
    'error',
    'invalid_value',
    '$.source.kind',
    `expected "itsaplan", got ${describeValue(source.kind)}`,
  )
}

function checkSourceProject(source, issues) {
  if (!Object.hasOwn(source, 'project')) return
  checkString(source.project, '$.source.project', issues, { nonEmpty: true })
}

function checkSourceIntegers(source, issues) {
  for (const field of SOURCE_INTEGER_FIELDS) {
    if (Object.hasOwn(source, field)) {
      checkPositiveIntegerValue(source[field], `$.source.${field}`, issues)
    }
  }
}

function checkSource(source, issues) {
  if (!checkObjectShape(source, '$.source', SOURCE_FIELDS, issues)) return
  checkSourceKind(source, issues)
  checkSourceProject(source, issues)
  checkSourceIntegers(source, issues)
  checkTimestampField(source, '$.source', 'exportedAt', issues)
}

function checkApprovalDecision(approval, path, issues) {
  if (!Object.hasOwn(approval, 'decision')) return
  if (APPROVAL_DECISIONS.has(approval.decision)) return
  pushIssue(
    issues,
    'error',
    'invalid_value',
    `${path}.decision`,
    `expected one of ${[...APPROVAL_DECISIONS].join(', ')}`,
  )
}

function checkApproval(approval, path, issues) {
  if (approval === null) return
  if (!checkObjectShape(approval, path, APPROVAL_FIELDS, issues)) return
  checkApprovalDecision(approval, path, issues)
  checkPresentStrings(approval, path, ['by'], issues)
  checkTimestampField(approval, path, 'at', issues)
  checkPresentStrings(approval, path, ['note'], issues, { nonEmpty: false })
}

function checkHeadSha(finish, path, issues) {
  if (!Object.hasOwn(finish, 'headSha')) return
  const value = finish.headSha
  if (typeof value !== 'string') {
    pushIssue(issues, 'error', 'invalid_type', `${path}.headSha`, 'expected a string')
    return
  }
  if (isLowerHexSha(value)) return
  pushIssue(
    issues,
    'error',
    'invalid_value',
    `${path}.headSha`,
    `expected a 40-character lowercase hex sha, got ${describeValue(value)}`,
  )
}

function checkFinishChecksum(finish, path, planKey, taskKey, issues) {
  const checksumPath = `${path}.checksum`
  if (!Object.hasOwn(finish, 'checksum')) {
    const expected = finishChecksum(planKey, taskKey, finish)
    pushIssue(
      issues,
      'error',
      'finish_checksum_mismatch',
      checksumPath,
      `finish checksum is missing; expected ${boundedQuote(expected)}`,
    )
    return
  }
  const value = finish.checksum
  if (typeof value !== 'string') {
    pushIssue(issues, 'error', 'invalid_type', checksumPath, 'expected a string')
    return
  }
  if (!SHA256_CHECKSUM.test(value)) {
    pushIssue(
      issues,
      'error',
      'invalid_value',
      checksumPath,
      `expected sha256:<64 lowercase hex>, got ${boundedQuote(value)}`,
    )
    return
  }
  const expected = finishChecksum(planKey, taskKey, finish)
  if (value === expected) return
  pushIssue(
    issues,
    'error',
    'finish_checksum_mismatch',
    checksumPath,
    `expected ${expected}, got ${boundedQuote(value)}`,
  )
}

function checkFinish(finish, path, issues, planKey, taskKey) {
  if (finish === null) return
  if (!isPlainObject(finish)) {
    pushIssue(issues, 'error', 'invalid_type', path, 'expected an object')
    return
  }
  reportMissingFields(finish, path, ['at', 'by', 'headSha'], issues)
  reportUnknownFields(finish, path, FINISH_FIELDS, issues)
  checkTimestampField(finish, path, 'at', issues)
  checkPresentStrings(finish, path, ['by'], issues)
  checkHeadSha(finish, path, issues)
  checkFinishChecksum(finish, path, planKey, taskKey, issues)
}

function checkScopeValue(entry, path, issues) {
  if (typeof entry !== 'string') {
    pushIssue(issues, 'error', 'invalid_type', path, 'expected a string')
    return
  }
  const problem = scopePathProblem(entry)
  if (problem !== null) pushIssue(issues, 'error', 'invalid_scope', path, problem)
}

function checkScopeList(value, path, issues) {
  if (!Array.isArray(value)) {
    pushIssue(issues, 'error', 'invalid_type', path, 'expected an array of paths')
    return
  }
  for (let index = 0; index < value.length; index += 1) {
    checkScopeValue(value[index], `${path}[${index}]`, issues)
  }
}

function checkResourceValue(value, itemPath, seen, issues) {
  if (typeof value !== 'string') {
    pushIssue(issues, 'error', 'invalid_type', itemPath, 'expected a string')
    return
  }
  if (!RESOURCES.has(value)) {
    pushIssue(issues, 'error', 'invalid_value', itemPath, `expected one of ${[...RESOURCES].join(', ')}`)
    return
  }
  if (seen.has(value)) {
    pushIssue(issues, 'error', 'invalid_value', itemPath, `duplicate resource: ${value}`)
  }
  seen.add(value)
}

function checkResources(resources, path, issues) {
  if (!Array.isArray(resources)) {
    pushIssue(issues, 'error', 'invalid_type', path, 'expected an array of resource names')
    return
  }
  const seen = new Set()
  resources.forEach((value, index) => checkResourceValue(value, `${path}[${index}]`, seen, issues))
}

function checkTaskStrings(task, path, issues) {
  for (const field of TASK_STRING_FIELDS) {
    if (Object.hasOwn(task, field)) {
      checkString(task[field], `${path}.${field}`, issues, { nonEmpty: true })
    }
  }
}

function checkTaskListField(field, value, path, issues) {
  if (TASK_SCOPE_LIST_FIELDS.includes(field)) checkScopeList(value, path, issues)
  else checkStringArray(value, path, issues)
}

function checkTaskLists(task, path, issues) {
  for (const field of TASK_LIST_FIELDS) {
    if (Object.hasOwn(task, field)) {
      checkTaskListField(field, task[field], `${path}.${field}`, issues)
    }
  }
}

function checkAcceptance(task, path, issues) {
  if (!Object.hasOwn(task, 'acceptance')) return
  const value = task.acceptance
  if (Array.isArray(value) && value.length === 0) {
    pushIssue(
      issues,
      'error',
      'invalid_value',
      `${path}.acceptance`,
      'expected at least one acceptance criterion',
    )
  }
}

function checkDimensionValue(task, path, issues) {
  if (!Object.hasOwn(task, 'dimension')) return
  if (typeof task.dimension !== 'string' || task.dimension.trim() === '') return
  if (DIMENSIONS.has(task.dimension)) return
  pushIssue(
    issues,
    'error',
    'invalid_value',
    `${path}.dimension`,
    `expected one of ${[...DIMENSIONS].join(', ')}`,
  )
}

function checkSensitivity(task, path, issues) {
  if (!Object.hasOwn(task, 'sensitivity')) return
  if (SENSITIVITIES.has(task.sensitivity)) return
  pushIssue(
    issues,
    'error',
    'invalid_value',
    `${path}.sensitivity`,
    `expected one of ${[...SENSITIVITIES].join(', ')}`,
  )
}

function checkTaskOptionalFields(task, path, issues, planKey) {
  if (Object.hasOwn(task, 'resources')) checkResources(task.resources, `${path}.resources`, issues)
  if (Object.hasOwn(task, 'approval')) checkApproval(task.approval, `${path}.approval`, issues)
  if (Object.hasOwn(task, 'finish')) checkFinish(task.finish, `${path}.finish`, issues, planKey, task.key)
}

function checkTaskFields(task, path, issues, planKey) {
  checkTaskStrings(task, path, issues)
  checkTaskLists(task, path, issues)
  checkAcceptance(task, path, issues)
  checkDimensionValue(task, path, issues)
  checkSensitivity(task, path, issues)
  checkTaskOptionalFields(task, path, issues, planKey)
}

function checkTaskKey(task, path, issues, seen) {
  if (typeof task.key !== 'string' || task.key === '') return
  if (seen.has(task.key)) {
    pushIssue(
      issues,
      'error',
      'duplicate_key',
      `${path}.key`,
      `duplicate task key: ${boundedQuote(task.key)}`,
    )
  }
  seen.add(task.key)
}

function checkTask(task, path, issues, seen, planKey) {
  if (!checkObjectShape(task, path, TASK_FIELDS, issues)) return
  checkTaskFields(task, path, issues, planKey)
  checkTaskKey(task, path, issues, seen)
}

function checkTasks(tasks, issues, planKey) {
  if (!Array.isArray(tasks)) {
    pushIssue(issues, 'error', 'invalid_type', '$.tasks', 'expected an array of tasks')
    return
  }
  const seen = new Set()
  tasks.forEach((task, index) => checkTask(task, `$.tasks[${index}]`, issues, seen, planKey))
}

function checkRequiredStrings(snapshot, issues) {
  for (const field of ['key', 'title', 'goal']) {
    if (Object.hasOwn(snapshot, field)) {
      checkString(snapshot[field], `$.${field}`, issues, { nonEmpty: true })
    }
  }
}

function checkPlanKeyFormat(snapshot, issues) {
  if (typeof snapshot.key !== 'string' || snapshot.key === '') return
  const problem = planKeyProblem(snapshot.key)
  if (problem !== null) pushIssue(issues, 'error', 'invalid_plan_key', '$.key', problem)
}

function checkOptionalSections(snapshot, issues) {
  if (Object.hasOwn(snapshot, 'source')) checkSource(snapshot.source, issues)
  if (Object.hasOwn(snapshot, 'approval')) checkApproval(snapshot.approval, '$.approval', issues)
  if (Object.hasOwn(snapshot, 'tasks')) checkTasks(snapshot.tasks, issues, snapshot.key)
}

function checkChecksumField(snapshot, issues) {
  if (Object.hasOwn(snapshot, 'checksum')) {
    checkString(snapshot.checksum, '$.checksum', issues, { nonEmpty: true })
  }
}

function checkStructure(snapshot, issues) {
  if (!checkTopLevelShape(snapshot, issues)) return
  checkRequiredStrings(snapshot, issues)
  checkPlanKeyFormat(snapshot, issues)
  checkOptionalSections(snapshot, issues)
  checkChecksumField(snapshot, issues)
}

export function featureIdOf(task) {
  return `feature:${task.key}`
}

function draftTask(task) {
  const featureId = featureIdOf(task)
  return {
    taskId: task.key,
    featureId,
    title: task.title,
    dependsOn: task.dependsOn,
    contract: {
      objective: task.brief,
      acceptance: task.acceptance,
      inScope: task.scope.map(convertScopePath),
      outOfScope: task.outOfScope.map(convertScopePath),
      inputs: [],
      outputs: [],
      estimate: { size: 'S', tokens: 0 },
      risk: task.sensitivity,
      affinity: { featureId, topicId: null },
      reviewPolicy: 'independent',
    },
  }
}

function draftFeature(task) {
  return {
    featureId: featureIdOf(task),
    title: task.title,
    dependsOn: [],
    ownedScope: [],
  }
}

export function snapshotToPlanDraft(snapshot) {
  return {
    goal: snapshot.goal,
    features: snapshot.tasks.map(draftFeature),
    tasks: snapshot.tasks.map(draftTask),
  }
}

function singleTaskPath(issue, taskIndex) {
  const index = taskIndex.get(issue.taskIds[0])
  if (index === undefined) return '$.tasks'
  return `$.tasks[${index}]${DOMAIN_PATH_SUFFIX.get(issue.code) ?? ''}`
}

function domainIssuePath(issue, taskIndex) {
  if (issue.taskIds.length === 0) return issue.code === 'too_many_tasks' ? '$.tasks' : '$'
  if (issue.taskIds.length > 1) return '$.tasks'
  return singleTaskPath(issue, taskIndex)
}

function taskByKey(snapshot, key) {
  return snapshot.tasks.find((task) => task.key === key)
}

function skipHighRiskApproved(issue, snapshot) {
  if (issue.code !== 'high_risk_gate') return false
  const task = taskByKey(snapshot, issue.taskIds[0])
  return task?.approval?.decision === 'approved'
}

function adaptDomainIssue(issue, taskIndex) {
  return {
    severity: DOMAIN_WARNINGS.has(issue.code) ? 'warning' : 'error',
    code: issue.code,
    path: domainIssuePath(issue, taskIndex),
    message: issue.message,
  }
}

function pathProbe(options) {
  return typeof options.pathExists === 'function' ? options.pathExists : () => false
}

function domainIssues(snapshot, options) {
  const pathExists = pathProbe(options)
  const draft = snapshotToPlanDraft(snapshot)
  const taskIndex = new Map(snapshot.tasks.map((task, index) => [task.key, index]))
  const adapted = []
  for (const issue of validatePlanDraft(draft, { pathExists })) {
    if (skipHighRiskApproved(issue, snapshot)) continue
    adapted.push(adaptDomainIssue(issue, taskIndex))
  }
  return adapted
}

function checkExpectedKey(snapshot, options, issues) {
  if (typeof options.expectedKey !== 'string') return
  if (snapshot.key === options.expectedKey) return
  pushIssue(
    issues,
    'error',
    'key_mismatch',
    '$.key',
    `expected key ${boundedQuote(options.expectedKey)}, got ${boundedQuote(snapshot.key)}`,
  )
}

function checkSnapshotChecksum(snapshot, issues) {
  const expected = snapshotChecksum(snapshot)
  if (snapshot.checksum === expected) return
  pushIssue(
    issues,
    'error',
    'checksum_mismatch',
    '$.checksum',
    `expected ${expected}, got ${boundedQuote(snapshot.checksum)}`,
  )
}

function validateDecodedSnapshot(snapshot, options, issues) {
  checkSchemaVersion(snapshot, issues)
  checkStructure(snapshot, issues)
  if (issues.length > 0) return
  checkExpectedKey(snapshot, options, issues)
  if (issues.length > 0) return
  checkSnapshotChecksum(snapshot, issues)
  if (issues.length > 0) return
  issues.push(...domainIssues(snapshot, options))
}

/**
 * Validate one parsed snapshot document.
 *
 * @param {unknown} snapshot Parsed JSON value.
 * @param {{ pathExists?: (path: string) => boolean, expectedKey?: string }} [options]
 *   Repository path probe and expected key from a `.plan/<KEY>.lock.json` filename.
 * @returns {{ ok: boolean, issues: Array<{ severity: string, code: string, path: string, message: string }> }}
 *   `ok` is true when no error-severity issue exists; warnings keep it true.
 */
export function validateSnapshot(snapshot, options = {}) {
  const issues = []
  if (!isPlainObject(snapshot)) {
    pushIssue(issues, 'error', 'invalid_type', '$', 'expected an object')
    return { ok: false, issues }
  }
  validateDecodedSnapshot(snapshot, options, issues)
  return { ok: !issues.some((issue) => issue.severity === 'error'), issues }
}
