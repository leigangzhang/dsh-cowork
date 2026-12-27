/**
 * Parse the structured `plan-task` code block embedded in an ItsaPlan issue
 * description. Markdown parsing identifies candidate fences; field validation
 * reuses the snapshot validator so the embedded block and `.plan` snapshots
 * accept the same values.
 */
import MarkdownIt from 'markdown-it'
import { boundedQuote, describeValue } from '../plan/format.mjs'
import { decodeJsonText } from '../plan/decode.mjs'
import { SCHEMA_VERSION, snapshotChecksum, validateSnapshot } from '../plan/snapshot.mjs'

const MARKDOWN = new MarkdownIt({ html: true })
const BOM = '\uFEFF'
const NUL = '\u0000'
export const PLAN_TASK_LANGUAGE = 'plan-task'
export const PLAN_TASK_FIELDS = [
  'schemaVersion',
  'key',
  'brief',
  'dimension',
  'scope',
  'outOfScope',
  'acceptance',
]
const REQUIRED_SOURCE = {
  kind: 'itsaplan',
  project: 'PLAN',
  initiativeId: 1,
  documentId: 1,
  documentVersion: 1,
  exportedAt: '2000-01-01T00:00:00.000Z',
}

function issue(code, path, message) {
  return { severity: 'error', code, path, message }
}

function failure(issues) {
  return { ok: false, block: null, issues }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stripEncodingPrefix(description) {
  return description.startsWith(BOM) ? description.slice(1) : description
}

// markdown-it replaces a raw NUL with U+FFFD before JSON decoding, so the raw
// description is checked first. It normalizes CR/CRLF to LF and preserves tabs
// and lone surrogates; JSON strings reject raw CR/LF either way, and whitespace
// outside tokens is equivalent.
function planTaskFences(description) {
  const tokens = MARKDOWN.parse(stripEncodingPrefix(description), {})
  return tokens.filter(
    (token) => token.type === 'fence' && token.level === 0 && token.info === PLAN_TASK_LANGUAGE,
  )
}

function decodeFence(fence) {
  const decoded = decodeJsonText(fence.content)
  if (decoded.ok) return { ok: true, value: decoded.value }
  const { issue: decodedIssue } = decoded
  const path = decodedIssue.path.replace(/^\$/u, '$')
  return { ok: false, issues: [issue(decodedIssue.code, path, `plan-task JSON 无效：${decodedIssue.message}`)] }
}

function checkFieldSet(block) {
  const keys = Object.keys(block)
  const allowed = new Set(PLAN_TASK_FIELDS)
  const unknown = keys.filter((key) => !allowed.has(key))
  const missing = PLAN_TASK_FIELDS.filter((field) => !Object.hasOwn(block, field))
  const issues = []
  for (const field of unknown) {
    issues.push(issue('unknown_field', `$.${field}`, `plan-task 不允许字段 ${boundedQuote(field)}`))
  }
  for (const field of missing) {
    issues.push(issue('missing_field', `$.${field}`, `plan-task 缺少字段 ${boundedQuote(field)}`))
  }
  return issues
}

function checkSchemaVersion(block) {
  if (block.schemaVersion === SCHEMA_VERSION) return []
  return [issue(
    'schema_version',
    '$.schemaVersion',
    `plan-task schemaVersion 应为 ${String(SCHEMA_VERSION)}，实际 ${describeValue(block.schemaVersion)}`,
  )]
}

function syntheticSnapshot(block) {
  const snapshot = {
    schemaVersion: SCHEMA_VERSION,
    key: 'PLAN',
    title: 'plan',
    goal: 'plan',
    source: REQUIRED_SOURCE,
    approval: null,
    tasks: [{
      key: block.key,
      title: 'task',
      brief: block.brief,
      dependsOn: [],
      scope: block.scope,
      outOfScope: block.outOfScope,
      dimension: block.dimension,
      acceptance: block.acceptance,
      sensitivity: 'low',
      resources: [],
      approval: null,
      finish: null,
    }],
  }
  snapshot.checksum = snapshotChecksum(snapshot)
  return snapshot
}

function blockPath(snapshotPath) {
  if (snapshotPath === '$.tasks[0]') return '$'
  if (snapshotPath.startsWith('$.tasks[0].')) return `$.${snapshotPath.slice('$.tasks[0].'.length)}`
  return null
}

function validateBlockFields(block) {
  const synthetic = syntheticSnapshot(block)
  const checked = validateSnapshot(synthetic, { pathExists: () => true })
  const issues = []
  for (const found of checked.issues) {
    const path = blockPath(found.path)
    if (path === null) continue
    issues.push({
      severity: found.severity,
      code: found.code,
      path,
      message: found.message,
    })
  }
  return issues
}

function selectPlanTaskFence(description) {
  if (typeof description !== 'string') {
    return { fence: null, issues: [issue('invalid_description', '$', 'issue description 必须是字符串')] }
  }
  if (description.includes(NUL)) {
    return { fence: null, issues: [issue('nul_in_description', '$', '描述包含 NUL 字符')] }
  }
  const fences = planTaskFences(description)
  if (fences.length === 0) {
    return { fence: null, issues: [issue('missing_plan_task', '$', '描述里没有语言标记为 plan-task 的顶层代码块')] }
  }
  if (fences.length > 1) {
    const lines = fences.map((fence) => String(fence.map?.[0] ?? '?')).join('、')
    return {
      fence: null,
      issues: [issue('multiple_plan_tasks', '$', `描述里有 ${String(fences.length)} 个 plan-task 代码块（行 ${lines}）`)],
    }
  }
  return { fence: fences[0], issues: [] }
}

function decodePlanTaskBlock(fence) {
  const decoded = decodeFence(fence)
  if (!decoded.ok) return { block: null, issues: decoded.issues }
  if (!isPlainObject(decoded.value)) {
    return { block: null, issues: [issue('invalid_block', '$', 'plan-task 代码块必须是 JSON 对象')] }
  }
  return { block: decoded.value, issues: [] }
}

function checkPlanTaskBlock(block) {
  const fieldIssues = checkFieldSet(block)
  if (fieldIssues.length > 0) return { ok: false, block: null, issues: fieldIssues }
  const schemaIssues = checkSchemaVersion(block)
  if (schemaIssues.length > 0) return { ok: false, block: null, issues: schemaIssues }
  const validationIssues = validateBlockFields(block)
  const invalid = validationIssues.some((found) => found.severity === 'error')
  return {
    ok: !invalid,
    block: invalid ? null : block,
    issues: validationIssues,
  }
}

/**
 * Parse one issue description's `plan-task` code block.
 *
 * Only a top-level fence whose info string is exactly `plan-task` counts:
 * fences in quotes, lists, HTML comments, and outer fences are not candidates.
 *
 * @param {unknown} description Issue description text.
 * @returns {{ ok: boolean, block: object | null, issues: object[] }}
 */
export function parsePlanTaskBlock(description) {
  const selected = selectPlanTaskFence(description)
  if (selected.fence === null) return failure(selected.issues)
  const decoded = decodePlanTaskBlock(selected.fence)
  if (decoded.block === null) return failure(decoded.issues)
  return checkPlanTaskBlock(decoded.block)
}
