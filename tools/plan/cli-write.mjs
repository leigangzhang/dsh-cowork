/**
 * Write-command CLI support for plan tooling: shared CLI path/snapshot helpers,
 * `lease`/`dispatch`/`done`/`review` argument parsing, output, and exit-code
 * handling. Read-only commands stay in `cli.mjs`.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { decodeSnapshotBytes } from './decode.mjs'
import { MAX_TTL_MINUTES, MIN_TTL_MINUTES, parseLeaseScope } from './lease.mjs'
import { repoRelativeSegments } from './paths.mjs'
import { validateSnapshot } from './snapshot.mjs'
import { boundedQuote, PLAN_KEY_PATTERN, planKeyProblem } from './format.mjs'
export const EXIT_OK = 0
export const EXIT_INVALID = 1
export const EXIT_USAGE = 2
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
export function resolveSnapshotPath(root, target) {
  if (target.includes('/') || target.includes('\\') || target.endsWith('.json')) return resolve(root, target)
  return resolve(root, '.plan', `${target}.lock.json`)
}
function keyFromFileName(file) {
  const name = basename(file)
  if (!name.endsWith('.lock.json')) return null
  const key = name.slice(0, -'.lock.json'.length)
  return PLAN_KEY_PATTERN.test(key) ? key : null
}
function planSnapshotFileNameProblem(file) {
  if (basename(dirname(file)) !== '.plan') return null
  const name = basename(file)
  if (!name.endsWith('.lock.json')) return null
  const key = name.slice(0, -'.lock.json'.length)
  if (PLAN_KEY_PATTERN.test(key)) return null
  return `快照文件名 ${boundedQuote(name)} 不是合法 Plan KEY：${planKeyProblem(key)}`
}
function expectedKeyForFile(file) {
  if (basename(dirname(file)) !== '.plan') return undefined
  const key = keyFromFileName(file)
  return key === null ? undefined : key
}
function lstatOrNull(path) {
  try {
    return lstatSync(path)
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  }
}
function canDescend(stats) {
  return stats.isDirectory() && !stats.isSymbolicLink()
}
function probeSegments(root, segments) {
  let current = root
  const lastIndex = segments.length - 1
  for (let index = 0; index < lastIndex; index += 1) {
    current = join(current, segments[index])
    const stats = lstatOrNull(current)
    if (stats === null || !canDescend(stats)) return false
  }
  return lstatOrNull(join(current, segments[lastIndex])) !== null
}
function pathExistsInRepo(root, repoPath) {
  const segments = repoRelativeSegments(root, repoPath)
  if (segments === null) return false
  return probeSegments(root, segments)
}
export function formatIssue(issue) {
  const label = issue.severity === 'error' ? '错误' : '警告'
  return `${label} ${issue.code} ${issue.path}: ${issue.message}`
}
export function issueView(issues) {
  return {
    errors: issues.filter((issue) => issue.severity === 'error'),
    warnings: issues.filter((issue) => issue.severity === 'warning'),
  }
}
export function isUsableKey(parsed) {
  return isPlainObject(parsed) && typeof parsed.key === 'string' && parsed.key !== ''
}
export function labelOf(parsed, file) {
  return isUsableKey(parsed) ? parsed.key : basename(file)
}
export function validateFile(file, root) {
  const fileNameProblem = planSnapshotFileNameProblem(file)
  if (fileNameProblem !== null) {
    return { parsed: null, result: { ok: false, issues: [{ severity: 'error', code: 'invalid_plan_key', path: '$', message: fileNameProblem }] } }
  }
  let bytes
  try {
    bytes = readFileSync(file)
  } catch (error) {
    return { ioError: error }
  }
  const decoded = decodeSnapshotBytes(bytes)
  if (!decoded.ok) return { parsed: null, result: { ok: false, issues: [decoded.issue] } }
  const result = validateSnapshot(decoded.value, {
    pathExists: (repoPath) => pathExistsInRepo(root, repoPath),
    expectedKey: expectedKeyForFile(file),
  })
  return { parsed: decoded.value, result }
}
export function reportErrors(issues, stderr) {
  for (const issue of issues) stderr.write(`${formatIssue(issue)}\n`)
}
export function mainCheckoutRoot(cwd) {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (commonDir === '') return cwd
    const resolved = resolve(cwd, commonDir)
    return basename(resolved) === '.git' ? dirname(resolved) : resolved
  } catch {
    return cwd
  }
}
export function runtimeDbPath(cwd, key, dbOption, resolveCheckoutRoot = mainCheckoutRoot) {
  if (dbOption !== null) return resolve(cwd, dbOption)
  if (key === null || !PLAN_KEY_PATTERN.test(key)) throw new Error(`KEY 格式无效，无法定位运行数据库：${planKeyProblem(key)}`)
  return resolve(resolveCheckoutRoot(cwd), '.dsh-cowork', 'plan', `${key}.db`)
}
const LEASE_ACTIONS = new Set(['acquire', 'renew', 'release', 'revoke', 'show'])
export const GATE_ACTIONS = new Set(['open', 'answer', 'list'])
const WORKFLOW_COMMANDS = new Set(['dispatch', 'done', 'review'])
const OPTION_FIELDS = new Map(Object.entries({
  '--scope': 'scope', '--session': 'session', '--generation': 'generation',
  '--ttl-minutes': 'ttlMinutes', '--key': 'idempotencyKey',
  '--plan-session': 'planSession', '--plan-generation': 'planGeneration',
  '--task': 'taskId', '--branch': 'branch', '--head': 'head', '--base': 'base', '--verdict': 'verdict',
  '--model': 'model', '--reviewer-session': 'reviewerSession', '--review-url': 'reviewUrl',
  '--question': 'question', '--option': 'options', '--gate': 'gateId', '--answer': 'answer',
  '--by': 'answeredBy', '--pr': 'pr', '--reason': 'reason',
}))
const OPTION_FLAGS = new Map([...OPTION_FIELDS].map(([flag, field]) => [field, flag]))
const INITIAL_OPTIONS = {
  json: false, scope: null, session: null, generation: null, ttlMinutes: null,
  planSession: null, planGeneration: null, idempotencyKey: null, taskId: null, branch: null,
  head: null, base: null, verdict: null, model: null, reviewerSession: null, reviewUrl: null,
  question: null, options: null, gateId: null, answer: null, answeredBy: null, pr: null, reason: null,
}
function parsePositiveInteger(text, label) {
  const value = Number(text)
  if (!/^[1-9]\d*$/u.test(text) || !Number.isSafeInteger(value)) throw new Error(`${label} 需要正整数`)
  return value
}
function parseOptionValue(rest, index, name) {
  const argument = rest[index]
  const equals = argument.indexOf('=')
  if (equals >= 0) {
    const value = argument.slice(equals + 1)
    if (value === '') throw new Error(`${name} 需要一个值`)
    return { value, consumed: 1 }
  }
  const next = rest[index + 1]
  if (next === undefined || next.startsWith('-')) throw new Error(`${name} 需要一个值`)
  return { value: next, consumed: 2 }
}
function parseScopeOption(value) {
  const scopeInfo = parseLeaseScope(value)
  if (scopeInfo === null) throw new Error(`--scope 无效: ${value}`)
  return scopeInfo
}
function parseTtlOption(value) {
  const fail = (message) => { throw Object.assign(new Error(message), { code: 'ttl_out_of_range' }) }
  if (!/^[1-9]\d*$/u.test(value)) fail('--ttl-minutes 需要正整数')
  const ttl = Number(value)
  if (!Number.isSafeInteger(ttl)) fail('--ttl-minutes 需要正整数')
  if (ttl < MIN_TTL_MINUTES || ttl > MAX_TTL_MINUTES) {
    fail(`--ttl-minutes 必须在 ${MIN_TTL_MINUTES} 到 ${MAX_TTL_MINUTES} 之间`)
  }
  return ttl
}
function parseIdempotencyKeyOption(value) {
  if (value.includes('\u0000')) throw new Error('--key 不能包含 NUL')
  return value
}
const identity = (value) => value
const OPTION_PARSERS = new Map([
  ['scope', parseScopeOption], ['session', identity], ['generation', (value) => parsePositiveInteger(value, '--generation')],
  ['ttlMinutes', parseTtlOption], ['idempotencyKey', parseIdempotencyKeyOption],
  ['planSession', identity], ['planGeneration', (value) => parsePositiveInteger(value, '--plan-generation')],
  ['taskId', identity], ['branch', identity], ['head', identity], ['base', identity], ['verdict', identity],
  ['model', identity], ['reviewerSession', identity], ['reviewUrl', identity],
  ['question', identity], ['options', identity], ['gateId', identity], ['answer', identity],
  ['answeredBy', identity], ['pr', (value) => parsePositiveInteger(value, '--pr')], ['reason', identity],
])
const LEASE_ALLOWED_FIELDS = Object.freeze({
  acquire: new Set(['scope', 'session', 'ttlMinutes', 'planSession', 'planGeneration', 'idempotencyKey']),
  renew: new Set(['scope', 'session', 'generation', 'ttlMinutes']),
  release: new Set(['scope', 'session', 'generation', 'idempotencyKey']),
  revoke: new Set(['scope', 'planSession', 'planGeneration', 'idempotencyKey']),
  show: new Set(),
})
const WORKFLOW_ALLOWED_FIELDS = Object.freeze({
  dispatch: new Set(['taskId', 'branch', 'session', 'planSession', 'planGeneration', 'ttlMinutes', 'idempotencyKey']),
  done: new Set(['taskId', 'session', 'generation', 'head', 'base', 'idempotencyKey']),
  review: new Set([
    'taskId', 'head', 'base', 'verdict', 'model', 'reviewerSession', 'reviewUrl',
    'planSession', 'planGeneration', 'idempotencyKey',
  ]),
})
function applyOption(state, field, value) {
  if (field === 'options') {
    state.options ??= []
    state.options.push(value)
    return
  }
  state[field] = value
}
export function collectOptions(rest) {
  const state = { ...INITIAL_OPTIONS }
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index]
    if (argument === '--json') {
      state.json = true
      continue
    }
    const equals = argument.indexOf('=')
    const name = equals >= 0 ? argument.slice(0, equals) : argument
    const field = OPTION_FIELDS.get(name)
    if (field === undefined) throw new Error(`未知选项: ${argument}`)
    if (field === 'branch' && state.branch !== null) throw new Error('--branch 只能提供一次')
    const { value, consumed } = parseOptionValue(rest, index, name)
    index += consumed - 1
    applyOption(state, field, OPTION_PARSERS.get(field)(value))
  }
  return state
}
export function rejectUnexpectedOptions(label, allowed, state) {
  for (const [field, value] of Object.entries(state)) {
    if (field === 'json' || value === null) continue
    if (!allowed.has(field)) throw new Error(`${label} 不接受 ${OPTION_FLAGS.get(field)}`)
  }
}
export function requireFlag(value, flag, label) {
  if (value === null || value === '') throw new Error(`${label} 需要 ${flag}`)
}
function requireLeaseScope(action, state) {
  if (action === 'show') return
  if (state.scope === null) throw new Error(`${action} 需要 --scope`)
  const planCredsProvided = state.planSession !== null || state.planGeneration !== null
  if (state.scope.scope === 'plan' && planCredsProvided) throw new Error('Plan 范围不接受 Plan 持有者凭据')
}
function checkAcquireFlags(action, state) {
  requireFlag(state.session, '--session', action)
  if ((state.planSession === null) !== (state.planGeneration === null)) {
    throw new Error('--plan-session 与 --plan-generation 必须同时提供')
  }
}
function checkHeldLeaseFlags(action, state) {
  requireFlag(state.session, '--session', action)
  if (state.generation === null) throw new Error(`${action} 需要 --generation`)
}
function checkRevokeFlags(action, state) {
  if (state.scope.scope === 'plan') return
  requireFlag(state.planSession, '--plan-session', action)
  if (state.planGeneration === null) throw new Error(`${action} 需要 --plan-generation`)
}
const LEASE_FLAG_VALIDATORS = new Map([
  ['acquire', checkAcquireFlags],
  ['renew', checkHeldLeaseFlags],
  ['release', checkHeldLeaseFlags],
  ['revoke', checkRevokeFlags],
])
function validateLeaseActionFlags(action, state) {
  if (action === 'show') return
  requireLeaseScope(action, state)
  LEASE_FLAG_VALIDATORS.get(action)(action, state)
}
export function parseLeaseArgs(rest) {
  const [action, key, ...optionArgs] = rest
  if (!LEASE_ACTIONS.has(action)) throw new Error('未知 lease 子命令')
  try {
    if (typeof key !== 'string' || key.startsWith('-') || !PLAN_KEY_PATTERN.test(key)) {
      throw new Error(`lease ${action} 需要一个合法 KEY：${planKeyProblem(key)}`)
    }
    const state = collectOptions(optionArgs)
    rejectUnexpectedOptions(action, LEASE_ALLOWED_FIELDS[action], state)
    validateLeaseActionFlags(action, state)
    return { command: 'lease', action, key, json: state.json, scopeInfo: state.scope, ...state }
  } catch (error) {
    if (typeof error.code !== 'string') error.code = 'invalid_request'
    throw error
  }
}
const WORKFLOW_REQUIRED_FLAGS = Object.freeze({
  dispatch: [['taskId', '--task'], ['session', '--session'], ['planSession', '--plan-session'], ['planGeneration', '--plan-generation']],
  done: [['taskId', '--task'], ['session', '--session'], ['generation', '--generation'], ['head', '--head'], ['base', '--base']],
  review: [
    ['taskId', '--task'], ['head', '--head'], ['base', '--base'], ['verdict', '--verdict'],
    ['model', '--model'], ['reviewerSession', '--reviewer-session'], ['planSession', '--plan-session'],
    ['planGeneration', '--plan-generation'],
  ],
})
export function parseWorkflowArgs(command, rest) {
  const [key, ...optionArgs] = rest
  try {
    if (typeof key !== 'string' || key.startsWith('-') || !PLAN_KEY_PATTERN.test(key)) {
      throw new Error(`${command} 需要一个合法 KEY：${planKeyProblem(key)}`)
    }
    const state = collectOptions(optionArgs)
    rejectUnexpectedOptions(command, WORKFLOW_ALLOWED_FIELDS[command], state)
    for (const [field, flag] of WORKFLOW_REQUIRED_FLAGS[command]) requireFlag(state[field], flag, command)
    return { command, key, json: state.json, ...state }
  } catch (error) {
    if (typeof error.code !== 'string') error.code = 'invalid_request'
    throw error
  }
}
export function isWriteCommand(command) {
  return command === 'lease' || command === 'gate' || command === 'merge' || command === 'merge.abandon' || command === 'merge.register'
    || command === 'reopen' || WORKFLOW_COMMANDS.has(command)
}
export function writeJson(payload, stdout) {
  stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
}
function commandName(parsed) {
  if (parsed.command === 'lease') return `lease.${parsed.action}`
  if (parsed.command === 'gate') return `gate.${parsed.action}`
  return parsed.command
}
function writeErrorPayload(parsed, error) {
  const payload = { ok: false, command: commandName(parsed), code: error.code, message: error.message }
  if (error.details !== null && error.details !== undefined) payload.details = error.details
  return payload
}
function reportWriteUsageError(parsed, code, message, io) {
  io.stderr.write(`dev:plan: ${message}\n`)
  if (parsed.json) writeJson({ ok: false, command: commandName(parsed), code, message }, io.stdout)
  return EXIT_USAGE
}
function reportJsonError(command, error, fallbackCode, io) {
  const code = typeof error?.code === 'string' ? error.code : fallbackCode
  writeJson({ ok: false, command, code, message: error.message }, io.stdout)
}
const JSON_PREFIXED_ACTIONS = new Map([['lease', LEASE_ACTIONS], ['gate', GATE_ACTIONS], ['merge', new Set(['abandon', 'register'])]])
const JSON_PLAIN_COMMANDS = new Set(['merge', 'reopen', ...WORKFLOW_COMMANDS])
function writeJsonTarget(argv) {
  if (!argv.includes('--json')) return null
  const actions = JSON_PREFIXED_ACTIONS.get(argv[0])
  if (actions?.has(argv[1])) return `${argv[0]}.${argv[1]}`
  return JSON_PLAIN_COMMANDS.has(argv[0]) ? argv[0] : null
}
export function reportWriteParseError(argv, error, io) {
  const command = writeJsonTarget(argv)
  if (command !== null) reportJsonError(command, error, 'invalid_request', io)
}
export function reportWriteExecuteError(parsed, error, io) {
  if (isWriteCommand(parsed.command) && parsed.json) reportJsonError(commandName(parsed), error, 'unexpected_error', io)
}
function leaseActionText(action, result) {
  const lease = result.lease
  const tail = `持有者 ${lease.holderSession} generation ${lease.generation} 到期 ${lease.expiresAt}`
  if (action === 'acquire') return `${result.acquired ? '取得' : '续期'}租约 ${lease.leaseKey} ${tail}`
  if (action === 'renew') return `续期租约 ${lease.leaseKey} ${tail}`
  if (action === 'release') {
    return result.released ? `释放租约 ${lease.leaseKey} ${tail}` : `租约已释放 ${lease.leaseKey} ${tail}`
  }
  return `收回租约 ${lease.leaseKey} ${tail}`
}
function workflowActionText(command, result) {
  if (command === 'dispatch') {
    return `派发任务 ${result.taskId} 指派 ${result.assignmentId} generation ${result.generation} 持有者 ${result.lease.holderSession} 到期 ${result.lease.expiresAt}`
  }
  if (command === 'done') return `任务 ${result.taskId} 已提交 ${result.head}（序号 ${result.seq}）`
  return `评审 ${result.taskId} ${result.verdict} head ${result.head}（序号 ${result.seq}）`
}
function printLeaseShowText(outcome, dbPath, stdout) {
  if (outcome.database === 'missing') {
    stdout.write(`没有运行数据库: ${dbPath}\n`)
    return
  }
  if (outcome.leases.length === 0) {
    stdout.write('没有租约\n')
    return
  }
  for (const lease of outcome.leases) {
    const state = lease.releasedAt !== null ? `已释放 ${lease.releasedAt}` : lease.expired ? '已过期' : '有效'
    stdout.write(
      `${lease.leaseKey} 持有者 ${lease.holderSession} generation ${lease.generation} 到期 ${lease.expiresAt} ${state}\n`,
    )
  }
}
async function runLeaseShow(root, parsed, io) {
  const dbPath = runtimeDbPath(root, parsed.key, null, io.resolveCheckoutRoot)
  const write = await import('./write.mjs')
  let outcome
  try {
    outcome = write.showLeases(dbPath, io.clock)
  } catch (error) {
    if (error?.code === 'STORE_SCHEMA_UNSUPPORTED') {
      return reportWriteUsageError(parsed, 'store_schema_unsupported', error.message, io)
    }
    throw error
  }
  if (parsed.json) {
    writeJson({ ok: true, command: 'lease.show', key: parsed.key, database: outcome.database, leases: outcome.leases }, io.stdout)
  } else {
    printLeaseShowText(outcome, dbPath, io.stdout)
  }
  return EXIT_OK
}
const LEASE_WRITE_METHODS = new Map([
  ['acquire', 'acquireLease'],
  ['renew', 'renewLease'],
  ['release', 'releaseLease'],
  ['revoke', 'revokeLease'],
])
const WORKFLOW_METHODS = new Map([
  ['dispatch', 'dispatchTask'],
  ['done', 'submitDone'],
  ['review', 'recordReview'],
])
const PLAN_SNAPSHOT_COMMANDS = new Set(['merge', 'merge.register', 'merge.abandon', 'reopen', 'dispatch', 'review'])
function needsSnapshot(parsed) {
  if (parsed.command === 'lease') return parsed.scopeInfo.scope === 'plan' && parsed.action !== 'release'
  if (parsed.command === 'gate') {
    return parsed.action === 'answer' || parsed.action === 'open' && parsed.taskId === null
  }
  return PLAN_SNAPSHOT_COMMANDS.has(parsed.command)
}
function loadWriteSnapshot(write, root, parsed) {
  if (!needsSnapshot(parsed)) return { snapshot: null, failure: null, warnings: [] }
  const file = resolveSnapshotPath(root, parsed.key)
  const checked = validateFile(file, root)
  if (checked.ioError !== undefined) {
    const code = checked.ioError.code === 'ENOENT' ? 'snapshot_missing' : 'snapshot_io_error'
    const failure = new write.PlanSnapshotError(code, `${file}: ${checked.ioError.message}`, { exitCode: EXIT_USAGE })
    return { snapshot: null, failure, warnings: [] }
  }
  const { errors, warnings } = issueView(checked.result.issues)
  if (errors.length > 0) {
    const failure = new write.PlanSnapshotError('snapshot_invalid', '快照校验失败', { issues: errors })
    return { snapshot: null, failure, warnings }
  }
  return { snapshot: checked.parsed, failure: null, warnings }
}
function reportSnapshotFailure(parsed, failure, io) {
  if (failure.exitCode === EXIT_USAGE) return reportWriteUsageError(parsed, failure.code, failure.message, io)
  if (parsed.json) {
    writeJson({ ok: false, command: commandName(parsed), code: failure.code, message: failure.message, issues: failure.issues }, io.stdout)
  } else {
    reportErrors(failure.issues, io.stderr)
  }
  return EXIT_INVALID
}
function leaseCommandOptions(parsed, loaded, io) {
  return {
    planKey: parsed.key, scopeInfo: parsed.scopeInfo, snapshot: loaded.snapshot,
    snapshotFailure: loaded.failure, session: parsed.session, generation: parsed.generation,
    ttlMinutes: parsed.ttlMinutes, planSession: parsed.planSession,
    planGeneration: parsed.planGeneration, idempotencyKey: parsed.idempotencyKey, clock: io.clock,
  }
}
function workflowCommandOptions(parsed, loaded, io) {
  return {
    ...(parsed.branch === null ? {} : { branch: parsed.branch }),
    planKey: parsed.key, taskId: parsed.taskId, snapshot: loaded.snapshot, snapshotFailure: loaded.failure,
    session: parsed.session, generation: parsed.generation, planSession: parsed.planSession,
    planGeneration: parsed.planGeneration, ttlMinutes: parsed.ttlMinutes, head: parsed.head, base: parsed.base,
    verdict: parsed.verdict, model: parsed.model, reviewerSession: parsed.reviewerSession,
    reviewUrl: parsed.reviewUrl, idempotencyKey: parsed.idempotencyKey, clock: io.clock,
  }
}
function reportWriteError(write, parsed, error, io) {
  if (error instanceof write.PlanSnapshotError) return reportSnapshotFailure(parsed, error, io)
  if (error instanceof write.PlanWriteError) {
    if (parsed.json) writeJson(writeErrorPayload(parsed, error), io.stdout)
    else io.stderr.write(`dev:plan: ${error.message}\n`)
    return error.exitCode === EXIT_USAGE ? EXIT_USAGE : EXIT_INVALID
  }
  if (error?.code === 'STORE_SCHEMA_UNSUPPORTED') {
    return reportWriteUsageError(parsed, 'store_schema_unsupported', error.message, io)
  }
  throw error
}
function earlySnapshotFailure(parsed, loaded, dbPath) {
  if (loaded.failure === null) return false
  const idempotencyKey = parsed.idempotencyKey ?? null
  return idempotencyKey === null || !existsSync(dbPath)
}
export async function executeWriteCli(root, parsed, io, run, textFor) {
  const write = await import('./write.mjs')
  const loaded = loadWriteSnapshot(write, root, parsed)
  const dbPath = runtimeDbPath(root, parsed.key, null, io.resolveCheckoutRoot)
  if (earlySnapshotFailure(parsed, loaded, dbPath)) return reportSnapshotFailure(parsed, loaded.failure, io)
  reportErrors(loaded.warnings, io.stderr)
  try {
    const result = await run(write, loaded, dbPath)
    if (parsed.json) writeJson(result, io.stdout)
    else io.stdout.write(`${textFor(result)}\n`)
    return EXIT_OK
  } catch (error) {
    return reportWriteError(write, parsed, error, io)
  }
}
async function runLeaseWrite(root, parsed, io) {
  return await executeWriteCli(
    root, parsed, io,
    (write, loaded, dbPath) => write[LEASE_WRITE_METHODS.get(parsed.action)](dbPath, leaseCommandOptions(parsed, loaded, io)),
    (result) => leaseActionText(parsed.action, result),
  )
}
async function runWorkflow(root, parsed, io) {
  return await executeWriteCli(
    root, parsed, io,
    async (write, loaded, dbPath) => {
      const workflow = await import('./workflow.mjs')
      return workflow[WORKFLOW_METHODS.get(parsed.command)](dbPath, workflowCommandOptions(parsed, loaded, io))
    },
    (result) => workflowActionText(parsed.command, result),
  )
}
export async function runLease(root, parsed, io) {
  if (parsed.action === 'show') return await runLeaseShow(root, parsed, io)
  return await runLeaseWrite(root, parsed, io)
}
export async function runWorkflowCli(root, parsed, io) {
  return await runWorkflow(root, parsed, io)
}
