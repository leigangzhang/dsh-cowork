/**
 * Plan handoff v1. The caller supplies trusted, independently checked facts
 * about paths and evidence. This module never opens paths or runs commands.
 */
import { createHash } from 'node:crypto'
import { sanitizeEvidenceText } from '../../scripts/lib/evidence-sanitize.mjs'
import { decodeJsonText } from './decode.mjs'
import { isLowerHexSha, isUtcTimestamp, PLAN_KEY_PATTERN } from './format.mjs'
import { scopePathProblem } from './scope.mjs'

export const MAX_HANDOFF_BYTES = 256 * 1024
const MAX_TEXT = 8192
const MAX_ITEMS = 256
const MAX_SESSION = 200
const MAX_ID = 128
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
const DIGEST = /^[a-f0-9]{64}$/
const SENSITIVE = /(?:\b(?:api[-_ ]?key|token|secret|pass(?:word|wd)?|credential|auth(?:orization)?)\s*[:=]|(?:密码|凭据|密钥|私钥|令牌)\s*[:：=]|-----BEGIN .*PRIVATE KEY-----|(?:^|[\/\s\p{P}])(?:\.env(?:\b|$)|\.ssh\b|auth\.json\b|\.dsh\/sessions\b))/iu
const ABSOLUTE_PATH = /(?:^|[\s\p{P}\p{S}])(?:~?\/|[A-Za-z]:[\\/]|\\\\)/u
// Stop at punctuation that can introduce a local path, even without whitespace.
const PUBLIC_URL_PREFIX = /\bhttps?:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[\p{L}\p{N}_-]+)*/giu
const PRIVATE_PATH = /(?:^|\/)(?:\.git|\.aws|\.config|\.codex|\.claude)(?:\/|$)/iu
const UNSAFE_CONTROL = /[^\P{Cc}\r\n\t]|[\u202a-\u202e\u2066-\u2069]/u
const INTERRUPTED = /\bSIG[A-Z]+\b|信号中断|截断|账本缺失|缺失账本|未知状态|truncated|missing ledger/iu
const SCRIPTS = [
  'check:repo-rules', 'check:rules-self-test', 'check:typescript', 'check:plan-check',
  'test:unit', 'test:browser', 'test:e2e', 'test:host-smoke', 'build',
]
const COMMANDS = new Set(['npm test', ...SCRIPTS, ...SCRIPTS.map((script) => 'npm run ' + script)])

class FieldError extends Error {
  constructor(field, message) {
    super(message)
    this.field = field
  }
}

function requireValue(condition, field, message) {
  if (!condition) throw new FieldError(field, message)
}

function safeText(value, field) {
  requireValue(typeof value === 'string' && value.trim() !== '', field, '请填写非空字符串')
  requireValue(value.length <= MAX_TEXT && value.isWellFormed(), field, '请使用合法 Unicode，长度不超过 ' + MAX_TEXT)
  requireValue(!UNSAFE_CONTROL.test(value), field, '请移除控制字符')
  requireValue(!SENSITIVE.test(value) && sanitizeEvidenceText(value) === value, field, '请移除敏感内容')
  return value
}

function checkFreeText(value, field) {
  requireValue(!ABSOLUTE_PATH.test(value.replace(PUBLIC_URL_PREFIX, 'URL')), field, '请移除绝对路径')
}

function text(value, field) {
  safeText(value, field)
  checkFreeText(value, field)
  return value
}

function segment(value, field) {
  text(value, field)
  requireValue(value.length <= MAX_ID && SEGMENT.test(value), field, '请使用安全的单段标识')
  return value
}

function session(value, field) {
  text(value, field)
  requireValue(value.length <= MAX_SESSION && !/\p{Cc}/u.test(value), field, '请填写单行会话标识')
  return value
}

function checkRepoPath(value, field) {
  requireValue(scopePathProblem(value) === null && !value.endsWith('/**'), field, '请使用仓库相对路径')
  requireValue(!PRIVATE_PATH.test(value), field, '请移除私有配置路径')
}

function repoPath(value, field) {
  safeText(value, field)
  checkRepoPath(value, field)
  return value
}

function choice(...allowed) {
  return (value, field) => {
    requireValue(allowed.includes(value), field, '请使用 ' + allowed.join('、'))
    return value
  }
}

function integer(value, field) {
  requireValue(Number.isSafeInteger(value), field, '请填写安全整数')
  return value
}

function nonnegative(value, field) {
  requireValue(integer(value, field) >= 0, field, '请填写非负整数')
  return value
}

function positive(value, field) {
  requireValue(integer(value, field) > 0, field, '请填写正整数')
  return value
}

function sha(value, field) {
  requireValue(isLowerHexSha(value), field, '请填写完整的小写 Git SHA')
  return value
}

function timestamp(value, field) {
  requireValue(isUtcTimestamp(value), field, '请使用 UTC ISO 时间')
  return value
}

function nullable(read) {
  return Object.assign((value, field) => value === null ? null : read(value, field), { fields: read.fields })
}

function list(read) {
  const readList = (value, field) => {
    requireValue(Array.isArray(value) && value.length <= MAX_ITEMS, field, '请填写至多 ' + MAX_ITEMS + ' 项的数组')
    return Array.from(value, (item, index) => read(item, field + '[' + index + ']'))
  }
  return Object.assign(readList, { item: read })
}

const noteList = list(text)
const notes = Object.assign((value, field) => noteList(typeof value === 'string' ? [value] : value, field), { item: text })

function record(required, optional = {}) {
  const readRecord = (value, field) => {
    requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), field, '请填写对象')
    const prefix = field === '$' ? '' : field + '.'
    const result = {}
    for (const [key, read] of Object.entries(required)) {
      requireValue(Object.hasOwn(value, key), prefix + key, '请补齐必填字段')
      result[key] = read(value[key], prefix + key)
    }
    for (const [key, read] of Object.entries(optional)) {
      if (Object.hasOwn(value, key)) result[key] = read(value[key], prefix + key)
    }
    requireValue(Reflect.ownKeys(value).length === Object.keys(result).length, field, '请移除未知字段')
    return result
  }
  return Object.assign(readRecord, { fields: { ...required, ...optional } })
}

const participant = record({
  sessionId: session,
  role: choice('coordinator', 'executor', 'reviewer'),
})
const git = record({
  branch: repoPath,
  worktree: repoPath,
  pr: nullable(positive),
  dirty: choice(true, false),
})
const finding = record({
  path: repoPath,
  line: nullable(positive),
  severity: choice('P0', 'P1', 'P2', 'P3'),
  summary: text,
  requiredFix: text,
  status: choice('open', 'resolved'),
})
const context = record({
  usedTokens: nonnegative,
  limitTokens: positive,
  pressureTokens: nonnegative,
})

function command(value, field) {
  text(value, field)
  requireValue(COMMANDS.has(value), field, '请使用已登记的检查命令，去掉未知参数和环境值')
  return value
}

const verificationRow = record({ command, exitCode: nullable(integer), evidence: safeText })
function verification(value, field) {
  const row = verificationRow(value, field)
  const check = row.exitCode === null ? checkFreeText : checkRepoPath
  check(row.evidence, field + '.evidence')
  return row
}
verification.fields = verificationRow.fields
const readHandoff = record({
  schemaVersion: choice(1),
  id: segment,
  planId: segment,
  taskId: segment,
  status: choice('done', 'blocked', 'needs-approval'),
  subject: text,
  summary: text,
  from: participant,
  to: nullable(participant),
  head: nullable(sha),
  base: nullable(sha),
  changedPaths: list(repoPath),
  done: list(text),
  undone: list(text),
  verification: list(verification),
  createdAt: timestamp,
}, {
  git,
  artifacts: list(repoPath),
  evidencePaths: list(repoPath),
  findings: list(finding),
  decisions: notes,
  openQuestions: notes,
  nextStep: notes,
  context,
  deliveredAt: timestamp,
})

function checkIdentity(value, identity) {
  requireValue(PLAN_KEY_PATTERN.test(value.planId), 'planId', '请使用 Plan KEY')
  if (!identity) return
  for (const key of ['planId', 'taskId', 'id']) {
    requireValue(value[key] === identity[key], key, '请核对交接单身份')
  }
}

function checkStatus(value) {
  if (value.deliveredAt) {
    requireValue(Date.parse(value.deliveredAt) >= Date.parse(value.createdAt), 'deliveredAt', '投递时间不能早于创建时间')
  }
  if (value.status === 'done') return
  requireValue(value.undone.length > 0, 'undone', '请说明阻碍或待批准的动作和范围')
  requireValue(value.nextStep?.length > 0, 'nextStep', '请填写恢复条件和下一步')
}

function checkVisible(value, visiblePaths) {
  for (const key of ['artifacts', 'evidencePaths']) {
    value[key]?.forEach((path, index) => {
      requireValue(visiblePaths?.has(path), key + '[' + index + ']', '请核对路径归属和可见范围')
    })
  }
}

function matchesTarget(value, row, proof) {
  return proof.id === value.id && proof.planId === value.planId && proof.taskId === value.taskId &&
    proof.head === value.head && proof.base === value.base && proof.command === row.command
}

function cleanEvidence(proof) {
  return proof.signal === null && Array.isArray(proof.porcelain) && proof.porcelain.length === 0 &&
    proof.state === (proof.exitCode === 0 ? 'passed' : 'failed') &&
    DIGEST.test(proof.sha256) && proof.sha256 === proof.checkedSha256 &&
    DIGEST.test(proof.diffSha256) && proof.diffSha256 === proof.checkedDiffSha256
}

function checkedRecord(value, row, records, field) {
  const matches = records?.filter((proof) => matchesTarget(value, row, proof))
  requireValue(matches?.length === 1, field, '请提供唯一的目标检查记录')
  const proof = matches[0]
  requireValue(proof.exitCode === row.exitCode && proof.evidence === row.evidence && proof.signal === null,
    field, '请核对退出码、证据及中断状态')
  return proof
}

function checkVerification(value, options) {
  requireValue(value.verification.length > 0, 'verification', '请至少填写一项检查')
  value.verification.forEach((row, index) => {
    const field = 'verification[' + index + ']'
    if (row.exitCode === null) {
      requireValue(!INTERRUPTED.test(row.evidence), field + '.evidence', '请单独报告中断或证据缺失')
      const proof = checkedRecord(value, row, options.evidence, field)
      requireValue(proof.state === 'planned' || proof.state === 'skipped', field, '请提供计划或明确跳过记录')
      return
    }
    requireValue(value.head && value.base && !value.git?.dirty, field, '请提供干净产物的完整 head 和 base')
    const proof = checkedRecord(value, row, options.evidence, field)
    requireValue(cleanEvidence(proof), field, '请核对执行结果、来源、工作区和证据摘要')
    requireValue(options.visiblePaths?.has(row.evidence), field + '.evidence', '请核对证据归属和可见范围')
  })
}

// Only schema members may appear in diagnostics, even for malformed JSON.
function diagnosticField(path) {
  let reader = readHandoff
  let field = ''
  for (const match of path.slice(1).matchAll(/\.([A-Za-z0-9_]+)|\[(\d+)\]/gy)) {
    const key = match[1]
    if (key && !Object.hasOwn(reader.fields ?? {}, key)) break
    reader = key ? reader.fields[key] : reader.item
    if (!reader) break
    field += field ? match[0] : key
  }
  return field || '$'
}

function decode(input) {
  if (typeof input !== 'string') return input
  requireValue(Buffer.byteLength(input) <= MAX_HANDOFF_BYTES, '$', '请缩减交接单体积')
  const result = decodeJsonText(input)
  if (result.ok) return result.value
  throw new FieldError(diagnosticField(result.issue.path), '请修正 JSON 格式并移除重复键')
}

/** Check the schema and target before using any input as a repository path. */
export function parseHandoff(input, identity) {
  try {
    const value = readHandoff(decode(input), '$')
    requireValue(Buffer.byteLength(JSON.stringify(value)) <= MAX_HANDOFF_BYTES, '$', '请缩减交接单体积')
    checkIdentity(value, identity)
    checkStatus(value)
    return { ok: true, value }
  } catch (error) {
    if (!(error instanceof FieldError)) throw error
    return { ok: false, errors: [{ field: error.field, message: error.message }] }
  }
}

/**
 * Validate JSON text or a decoded object, returning a fresh normalized value
 * or the first field error. Use JSON text to detect duplicate keys. The caller
 * supplies identity on reads, visiblePaths for artifacts and evidence, and
 * one checked evidence record per target and command. Planned and skipped
 * records carry the same identity, reason, null exitCode and null signal.
 */
export function validateHandoff(input, options = {}) {
  const parsed = parseHandoff(input, options.identity)
  if (!parsed.ok) return parsed
  const { value } = parsed
  try {
    checkVisible(value, options.visiblePaths)
    checkVerification(value, options)
    return { ok: true, value }
  } catch (error) {
    if (!(error instanceof FieldError)) throw error
    return { ok: false, errors: [{ field: error.field, message: error.message }] }
  }
}

/** Hash the normalized v1 value in schema order, retaining array order. */
export function handoffDigest(value) {
  return createHash('sha256').update(JSON.stringify(readHandoff(value, '$'))).digest('hex')
}

const MISSING = '未提供'

function escape(value) {
  return String(value).replace(/\s+/gu, ' ').replace(/[\\`*_{}\[\]()<>#+!|~&@$]/g, '\\$&')
    .replace(/:(?=\/\/)/g, '\\:').replace(/^(\d+)\.(?=\s)/, '$1\\.').replace(/^-(?=\s)/, '\\-')
}

// Code spans preserve runs of spaces and keep paths out of link syntax.
function pathSpan(path) {
  if (path === undefined) return MISSING
  const runs = path.match(/`+/g) ?? []
  const fence = '`'.repeat(Math.max(0, ...runs.map((run) => run.length)) + 1)
  return fence + ' ' + path + ' ' + fence
}

function lines(items, render = escape) {
  return items?.length ? items.map((item) => '- ' + render(item)).join('\n') : MISSING
}

function fields(entries) {
  return Object.entries(entries).map(([key, value]) => key + ' ' + escape(value ?? MISSING)).join('\n\n')
}

function participantLabel(entry) {
  return entry ? entry.role + ' ' + entry.sessionId : MISSING
}

function verificationLines(value) {
  return lines(value.verification, ({ command, exitCode, evidence }) => {
    const result = exitCode === null ? '未执行' : 'exit ' + exitCode
    const detail = exitCode === null ? escape(evidence) : pathSpan(evidence)
    return [escape(command), result, detail].join(' · ')
  })
}

function findingLines(value) {
  const open = value.findings?.filter((item) => item.status === 'open')
  return lines(open, (item) => [
    item.severity, pathSpan(item.path), item.line ?? MISSING, escape(item.summary), escape(item.requiredFix),
  ].join(' · '))
}

/** Render a validated value as local Markdown with plain-text evidence paths. */
export function renderHandoffMarkdown(value) {
  const sections = {
    元信息: fields({
      标题: value.subject, Plan: value.planId, Task: value.taskId, ID: value.id, 状态: value.status,
      来源: participantLabel(value.from), 接收: participantLabel(value.to),
      创建: value.createdAt, 投递: value.deliveredAt,
    }),
    摘要: escape(value.summary),
    'git 状态': fields({
      HEAD: value.head, base: value.base, 分支: value.git?.branch,
      PR: value.git?.pr, 未提交改动: value.git?.dirty,
    }) + '\n\n工作树 ' + pathSpan(value.git?.worktree),
    已完成: lines(value.done),
    未完成或阻塞: lines(value.undone),
    改动路径和产物: '改动路径\n\n' + lines(value.changedPaths, pathSpan) + '\n\n产物\n\n' + lines(value.artifacts, pathSpan),
    验证和证据: verificationLines(value) + '\n\n证据路径\n\n' + lines(value.evidencePaths, pathSpan),
    '未决 finding': findingLines(value),
    决策和开放问题: '决策\n\n' + lines(value.decisions) + '\n\n开放问题\n\n' + lines(value.openQuestions),
    下一步: lines(value.nextStep),
    上下文预算与风险: value.context ? fields(value.context) : MISSING,
  }
  return Object.entries(sections).map(([title, body]) => '## ' + title + '\n\n' + body).join('\n\n') + '\n'
}

/**
 * Project a validated handoff for an external attachment. Free text can
 * repeat private identifiers, so only explicitly public facts are included.
 * The caller may supply an independently verified review URL for this PR.
 */
export function projectHandoff(value, reviewUrl) {
  const review = /^https:\/\/github\.com\/leigangzhang\/dsh-cowork\/pull\/([1-9]\d*)#pullrequestreview-[1-9]\d*$/u
  const match = typeof reviewUrl === 'string' && review.exec(reviewUrl)
  requireValue(reviewUrl === undefined || (match && Number(match[1]) === value.git?.pr),
    'reviewUrl', '请核对公开评审链接及 PR 编号')
  return {
    schemaVersion: value.schemaVersion,
    planId: value.planId,
    taskId: value.taskId,
    status: value.status,
    from: { role: value.from.role },
    to: value.to && { role: value.to.role },
    head: value.head,
    base: value.base,
    pr: value.git?.pr ?? null,
    ...(match ? { reviewUrl } : {}),
    verification: value.verification.map(({ command, exitCode }) => ({ command, exitCode })),
    createdAt: value.createdAt,
  }
}
