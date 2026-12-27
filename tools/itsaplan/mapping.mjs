/**
 * ItsaPlan board mapping and its validation.
 *
 * The mapping file pins the ids the plan tooling reads from ItsaPlan. Every
 * value is required; malformed or unresolved ids fail validation instead of
 * falling back to a guessed default.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { boundedQuote, planKeyProblem } from '../plan/format.mjs'
import { decodeJsonText } from '../plan/decode.mjs'

export const MAPPING_PATH = fileURLToPath(new URL('./mapping.json', import.meta.url))
const SCHEMA_VERSION = 1
const COLUMN_NAMES = ['draft', 'ready', 'inflight', 'finish', 'archived']
const FIELD_NAMES = [
  'branch',
  'worktree',
  'base_sha',
  'head_sha',
  'pr',
  'exec_session',
  'review',
  'sensitivity',
  'paths',
  'resources',
]
const SENSITIVITY_NAMES = ['low', 'high']
const RESOURCE_NAMES = ['heavy', 'live', 'record', 'visual']
const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/u
const IMAGE_SERVICES = ['api', 'bot', 'web', 'worker', 'postgres', 'rustfs']
const IMAGE_SERVICE_FIELDS = new Set(['service', 'repository', 'tag', 'digest'])

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPositiveInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function pushIssue(issues, severity, code, path, message) {
  issues.push({ severity, code, path, message })
}

function requireField(object, field, path, issues) {
  if (Object.hasOwn(object, field)) return true
  pushIssue(issues, 'error', 'missing_field', `${path}.${field}`, 'missing required field')
  return false
}

function checkPositiveInteger(value, path, issues) {
  if (isPositiveInteger(value)) return true
  pushIssue(issues, 'error', 'invalid_value', path, `expected a positive integer, got ${boundedQuote(value)}`)
  return false
}

function checkRequiredId(object, field, path, issues) {
  if (!requireField(object, field, path, issues)) return
  checkPositiveInteger(object[field], `${path}.${field}`, issues)
}

function checkUnknownKeys(object, allowed, path, issues) {
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) {
      pushIssue(issues, 'error', 'unknown_field', `${path}.${key}`, `unknown field ${boundedQuote(key)}`)
    }
  }
}

function checkUniqueId(seen, id, path, issues) {
  if (!isPositiveInteger(id)) return
  if (seen.has(id)) {
    pushIssue(issues, 'error', 'duplicate_id', path, `duplicate id: ${String(id)}`)
    return
  }
  seen.add(id)
}

function checkUniqueIds(ids, label, issues) {
  const seen = new Set()
  for (const [name, id] of ids.entries()) {
    checkUniqueId(seen, id, `$.${label}.${name}`, issues)
  }
}

function checkSchemaVersion(mapping, issues) {
  if (!requireField(mapping, 'schemaVersion', '$', issues)) return
  if (mapping.schemaVersion === SCHEMA_VERSION) return
  pushIssue(
    issues,
    'error',
    'schema_version',
    '$.schemaVersion',
    `expected ${String(SCHEMA_VERSION)}, got ${boundedQuote(mapping.schemaVersion)}`,
  )
}

function checkProject(mapping, issues) {
  if (!requireField(mapping, 'project', '$', issues)) return
  const project = mapping.project
  if (!isPlainObject(project)) {
    pushIssue(issues, 'error', 'invalid_type', '$.project', 'expected an object')
    return
  }
  checkUnknownKeys(project, new Set(['key', 'id']), '$.project', issues)
  if (requireField(project, 'key', '$.project', issues)) {
    const problem = planKeyProblem(project.key)
    if (problem !== null) pushIssue(issues, 'error', 'invalid_value', '$.project.key', problem)
  }
  checkRequiredId(project, 'id', '$.project', issues)
}

function checkColumn(columns, name, issues) {
  if (!requireField(columns, name, '$.columns', issues)) return
  const column = columns[name]
  if (!isPlainObject(column)) {
    pushIssue(issues, 'error', 'invalid_type', `$.columns.${name}`, 'expected an object')
    return
  }
  checkUnknownKeys(column, new Set(['id', 'name']), `$.columns.${name}`, issues)
  checkRequiredId(column, 'id', `$.columns.${name}`, issues)
  if (requireField(column, 'name', `$.columns.${name}`, issues)) {
    if (typeof column.name !== 'string' || column.name.trim() === '') {
      pushIssue(issues, 'error', 'invalid_value', `$.columns.${name}.name`, 'expected a non-empty string')
    }
  }
}

function checkColumnIds(columns, issues) {
  const seen = new Set()
  for (const [name, column] of Object.entries(columns)) {
    if (!isPlainObject(column)) continue
    checkUniqueId(seen, column.id, `$.columns.${name}`, issues)
  }
}

function checkColumns(mapping, issues) {
  if (!requireField(mapping, 'columns', '$', issues)) return
  const columns = mapping.columns
  if (!isPlainObject(columns)) {
    pushIssue(issues, 'error', 'invalid_type', '$.columns', 'expected an object')
    return
  }
  checkUnknownKeys(columns, new Set(COLUMN_NAMES), '$.columns', issues)
  for (const name of COLUMN_NAMES) checkColumn(columns, name, issues)
  checkColumnIds(columns, issues)
}

function checkFieldIds(mapping, issues) {
  if (!requireField(mapping, 'fields', '$', issues)) return
  const fields = mapping.fields
  if (!isPlainObject(fields)) {
    pushIssue(issues, 'error', 'invalid_type', '$.fields', 'expected an object')
    return
  }
  const ids = new Map()
  for (const name of FIELD_NAMES) {
    if (!requireField(fields, name, '$.fields', issues)) continue
    checkPositiveInteger(fields[name], `$.fields.${name}`, issues)
    ids.set(name, fields[name])
  }
  checkUnknownKeys(fields, new Set(FIELD_NAMES), '$.fields', issues)
  checkUniqueIds(ids, 'fields', issues)
}

function checkOptionGroup(options, group, names, issues) {
  if (!requireField(options, group, '$.options', issues)) return
  const values = options[group]
  if (!isPlainObject(values)) {
    pushIssue(issues, 'error', 'invalid_type', `$.options.${group}`, 'expected an object')
    return
  }
  checkUnknownKeys(values, new Set(names), `$.options.${group}`, issues)
  const ids = new Map()
  for (const name of names) {
    const path = `$.options.${group}.${name}`
    if (!requireField(values, name, `$.options.${group}`, issues)) continue
    checkPositiveInteger(values[name], path, issues)
    ids.set(name, values[name])
  }
  checkUniqueIds(ids, `options.${group}`, issues)
}

function checkOptions(mapping, issues) {
  if (!requireField(mapping, 'options', '$', issues)) return
  const options = mapping.options
  if (!isPlainObject(options)) {
    pushIssue(issues, 'error', 'invalid_type', '$.options', 'expected an object')
    return
  }
  checkUnknownKeys(options, new Set(['sensitivity', 'resources']), '$.options', issues)
  checkOptionGroup(options, 'sensitivity', SENSITIVITY_NAMES, issues)
  checkOptionGroup(options, 'resources', RESOURCE_NAMES, issues)
}

function checkApprover(mapping, issues) {
  if (!requireField(mapping, 'approverUserId', '$', issues)) return
  const value = mapping.approverUserId
  if (typeof value !== 'string' || value.trim() === '') {
    pushIssue(issues, 'error', 'invalid_value', '$.approverUserId', 'expected a non-empty string')
  }
}

function checkPlanEntry(key, entry, issues) {
  const path = `$.plans.${key}`
  if (!isPlainObject(entry)) {
    pushIssue(issues, 'error', 'invalid_type', path, 'expected an object')
    return null
  }
  checkUnknownKeys(entry, new Set(['initiativeId', 'documentId']), path, issues)
  checkRequiredId(entry, 'initiativeId', path, issues)
  checkRequiredId(entry, 'documentId', path, issues)
  return entry
}

function checkPlans(mapping, issues) {
  if (!requireField(mapping, 'plans', '$', issues)) return
  const plans = mapping.plans
  if (!isPlainObject(plans)) {
    pushIssue(issues, 'error', 'invalid_type', '$.plans', 'expected an object')
    return
  }
  const keys = Object.keys(plans)
  if (keys.length === 0) {
    pushIssue(issues, 'error', 'invalid_value', '$.plans', 'expected at least one plan')
    return
  }
  const initiatives = new Set()
  const documents = new Set()
  for (const key of keys) {
    const problem = planKeyProblem(key)
    if (problem !== null) pushIssue(issues, 'error', 'invalid_value', `$.plans.${key}`, problem)
    const entry = checkPlanEntry(key, plans[key], issues)
    if (entry === null) continue
    checkUniqueId(initiatives, entry.initiativeId, `$.plans.${key}.initiativeId`, issues)
    checkUniqueId(documents, entry.documentId, `$.plans.${key}.documentId`, issues)
  }
}

function checkImageDigest(entry, path, issues) {
  if (Object.hasOwn(entry, 'digest') && (typeof entry.digest !== 'string' || !IMAGE_DIGEST.test(entry.digest))) {
    pushIssue(issues, 'error', 'invalid_value', `${path}.digest`, 'expected sha256:<64 lowercase hex>')
  }
}
function checkServiceName(entry, path, seen, issues) {
  const name = entry.service
  if (typeof name !== 'string' || name.trim() === '') return pushIssue(issues, 'error', 'invalid_value', `${path}.service`, 'expected a non-empty string')
  if (!IMAGE_SERVICES.includes(name)) return pushIssue(issues, 'error', 'unknown_service', `${path}.service`, `unknown service: ${boundedQuote(name)}`)
  if (seen.has(name)) return pushIssue(issues, 'error', 'duplicate_service', `${path}.service`, `duplicate service: ${name}`)
  seen.add(name)
}
function checkServiceText(entry, field, path, issues) {
  if (Object.hasOwn(entry, field) && (typeof entry[field] !== 'string' || entry[field].trim() === '')) {
    pushIssue(issues, 'error', 'invalid_value', `${path}.${field}`, 'expected a non-empty string')
  }
}
function checkImageService(entry, index, seen, issues) {
  const path = `$.image.services[${index}]`
  if (!isPlainObject(entry)) return pushIssue(issues, 'error', 'invalid_type', path, 'expected an object')
  checkUnknownKeys(entry, IMAGE_SERVICE_FIELDS, path, issues)
  for (const field of IMAGE_SERVICE_FIELDS) requireField(entry, field, path, issues)
  if (Object.hasOwn(entry, 'service')) checkServiceName(entry, path, seen, issues)
  checkServiceText(entry, 'repository', path, issues)
  checkServiceText(entry, 'tag', path, issues)
  checkImageDigest(entry, path, issues)
}
function checkImageServices(services, issues) {
  if (!Array.isArray(services)) return pushIssue(issues, 'error', 'invalid_type', '$.image.services', 'expected an array')
  const seen = new Set()
  for (const [index, entry] of services.entries()) checkImageService(entry, index, seen, issues)
  for (const name of IMAGE_SERVICES) {
    if (!seen.has(name)) pushIssue(issues, 'error', 'missing_service', '$.image.services', `missing service: ${name}`)
  }
}
function checkImage(mapping, issues) {
  if (!requireField(mapping, 'image', '$', issues)) return
  const image = mapping.image
  if (!isPlainObject(image)) return pushIssue(issues, 'error', 'invalid_type', '$.image', 'expected an object')
  checkUnknownKeys(image, new Set(['services']), '$.image', issues)
  if (requireField(image, 'services', '$.image', issues)) checkImageServices(image.services, issues)
}

/**
 * Validate one parsed mapping document.
 *
 * @param {unknown} mapping Parsed JSON value.
 * @returns {{ ok: boolean, issues: Array<{ severity: string, code: string, path: string, message: string }> }}
 *   `ok` is true when no error-severity issue exists; unset optional values warn.
 */
export function validateMapping(mapping) {
  const issues = []
  if (!isPlainObject(mapping)) {
    pushIssue(issues, 'error', 'invalid_type', '$', 'expected an object')
    return { ok: false, issues }
  }
  checkUnknownKeys(mapping, new Set([
    'schemaVersion', 'project', 'plans', 'issueTypeId',
    'columns', 'fields', 'options', 'approverUserId', 'image',
  ]), '$', issues)
  checkSchemaVersion(mapping, issues)
  checkProject(mapping, issues)
  checkPlans(mapping, issues)
  checkRequiredId(mapping, 'issueTypeId', '$', issues)
  checkColumns(mapping, issues)
  checkFieldIds(mapping, issues)
  checkOptions(mapping, issues)
  checkApprover(mapping, issues)
  checkImage(mapping, issues)
  return { ok: !issues.some((issue) => issue.severity === 'error'), issues }
}

/**
 * Read and validate one mapping file.
 *
 * @param {string} [path] Mapping path, defaulting to the module mapping.json.
 * @returns {{ ok: boolean, value: unknown, issues: object[] }}
 */
export function loadMapping(path = MAPPING_PATH) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return {
      ok: false,
      value: null,
      issues: [{
        severity: 'error',
        code: 'read_failed',
        path: '$',
        message: `无法读取 mapping：${error instanceof Error ? error.message : String(error)}`,
      }],
    }
  }
  const decoded = decodeJsonText(text)
  if (!decoded.ok) return { ok: false, value: null, issues: [decoded.issue] }
  const result = validateMapping(decoded.value)
  return { ...result, value: decoded.value }
}
