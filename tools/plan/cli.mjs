#!/usr/bin/env node
/**
 * `npm run dev:plan -- <command>` entry.
 *
 * Read-only commands over `.plan/<KEY>.lock.json` snapshots and the optional
 * runtime SQLite store under `.dsh-cowork/plan/<KEY>.db`:
 *   validate [KEY|file]  schemaVersion, structure, checksum, validatePlanDraft
 *   show <KEY|file> [--json]  validated tasks, dependencies, completion, runtime status
 *   index <KEY|file> [--db file] [--json]  compare events, state tables and snapshot
 *
 * A bare KEY always resolves to `.plan/<KEY>.lock.json`; an argument is a file
 * path only when it contains `/` or `\`, or ends with `.json`.
 * Exit codes: 0 pass, 1 validation or consistency failure, 2 usage or IO error.
 * None of the commands writes a snapshot; `index` and `show` never create,
 * migrate, or modify the database main file or any table, but SQLite may create
 * `-wal` and `-shm` sidecars when opening a WAL-mode store read-only.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boardColumn } from './board.mjs'
import { decodeSnapshotBytes } from './decode.mjs'
import { boundedQuote } from './format.mjs'
import { MAX_TTL_MINUTES, MIN_TTL_MINUTES, parseLeaseScope } from './lease.mjs'
import { repoRelativeSegments } from './paths.mjs'
import { validateSnapshot } from './snapshot.mjs'

const EXIT_OK = 0
const EXIT_INVALID = 1
const EXIT_USAGE = 2
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
const USAGE = '用法: npm run dev:plan -- <validate [KEY|文件] | show <KEY|文件> [--json] | index <KEY|文件> [--db 文件] [--json] | lease <acquire|renew|release|revoke|show> ...>'

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFilePathArgument(target) {
  return target.includes('/') || target.includes('\\') || target.endsWith('.json')
}

function validateTargetArgument(target) {
  if (target === null) return null
  if (isFilePathArgument(target)) return target
  if (!KEY_PATTERN.test(target)) throw new Error(`KEY 格式无效: ${boundedQuote(target)}`)
  return target
}

function parseValidateArgs(rest) {
  const hasFlag = rest.some((argument) => argument.startsWith('-'))
  if (hasFlag || rest.length > 1) throw new Error('validate 只接受一个可选的 KEY 或文件参数')
  return { command: 'validate', target: validateTargetArgument(rest[0] ?? null), json: false }
}

function parseShowArgs(rest) {
  const json = rest.includes('--json')
  const unknown = rest.find((argument) => argument.startsWith('-') && argument !== '--json')
  if (unknown !== undefined) throw new Error(`未知选项: ${unknown}`)
  const positionals = rest.filter((argument) => !argument.startsWith('-'))
  if (positionals.length !== 1) throw new Error('show 需要一个 KEY 或文件参数')
  return { command: 'show', target: validateTargetArgument(positionals[0]), json }
}

function parseIndexArgs(rest) {
  const state = { json: false, db: null }
  const positionals = collectIndexPositionals(rest, state)
  if (positionals.length !== 1) throw new Error('index 需要一个 KEY 或文件参数')
  return { command: 'index', target: validateTargetArgument(positionals[0]), db: state.db, json: state.json }
}

function consumeIndexOption(rest, index, state) {
  const argument = rest[index]
  if (argument === '--json') {
    state.json = true
    return 1
  }
  if (argument === '--db') {
    state.db = dbOptionValue(rest[index + 1])
    return 2
  }
  if (argument.startsWith('--db=')) {
    state.db = inlineDbValue(argument)
    return 1
  }
  return 0
}

function dbOptionValue(value) {
  if (value === undefined || value.startsWith('-')) throw new Error('--db 需要一个文件路径')
  return value
}

function inlineDbValue(argument) {
  const value = argument.slice('--db='.length)
  if (value === '') throw new Error('--db 需要一个文件路径')
  return value
}

function collectIndexPositionals(rest, state) {
  const positionals = []
  for (let index = 0; index < rest.length; index += 1) {
    const consumed = consumeIndexOption(rest, index, state)
    if (consumed === 0) {
      const argument = rest[index]
      if (argument.startsWith('-')) throw new Error(`未知选项: ${argument}`)
      positionals.push(argument)
      continue
    }
    index += consumed - 1
  }
  return positionals
}

const LEASE_ACTIONS = new Set(['acquire', 'renew', 'release', 'revoke', 'show'])
const LEASE_OPTION_FIELDS = new Map(Object.entries({
  '--scope': 'scope', '--session': 'session', '--generation': 'generation',
  '--ttl-minutes': 'ttlMinutes', '--key': 'idempotencyKey',
  '--plan-session': 'planSession', '--plan-generation': 'planGeneration',
}))
const LEASE_OPTION_FLAGS = new Map([...LEASE_OPTION_FIELDS].map(([flag, field]) => [field, flag]))

function parsePositiveInteger(text, label) {
  const value = Number(text)
  if (!/^[1-9]\d*$/u.test(text) || !Number.isSafeInteger(value)) throw new Error(`${label} 需要正整数`)
  return value
}

function parseLeaseOptionValue(rest, index, name) {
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
const LEASE_VALUE_PARSERS = new Map([
  ['scope', parseScopeOption], ['session', identity], ['generation', (value) => parsePositiveInteger(value, '--generation')],
  ['ttlMinutes', parseTtlOption], ['idempotencyKey', parseIdempotencyKeyOption],
  ['planSession', identity], ['planGeneration', (value) => parsePositiveInteger(value, '--plan-generation')],
])

const LEASE_ALLOWED_FIELDS = Object.freeze({
  acquire: new Set(['scope', 'session', 'ttlMinutes', 'planSession', 'planGeneration', 'idempotencyKey']),
  renew: new Set(['scope', 'session', 'generation', 'ttlMinutes']),
  release: new Set(['scope', 'session', 'generation', 'idempotencyKey']),
  revoke: new Set(['scope', 'planSession', 'planGeneration', 'idempotencyKey']),
  show: new Set(),
})

function collectLeaseOptions(rest) {
  const state = {
    json: false, scope: null, session: null, generation: null,
    ttlMinutes: null, planSession: null, planGeneration: null, idempotencyKey: null,
  }
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index]
    if (argument === '--json') {
      state.json = true
      continue
    }
    const equals = argument.indexOf('=')
    const name = equals >= 0 ? argument.slice(0, equals) : argument
    const field = LEASE_OPTION_FIELDS.get(name)
    if (field === undefined) throw new Error(`未知选项: ${argument}`)
    const { value, consumed } = parseLeaseOptionValue(rest, index, name)
    index += consumed - 1
    state[field] = LEASE_VALUE_PARSERS.get(field)(value)
  }
  return state
}

function rejectUnexpectedLeaseOptions(action, state) {
  const allowed = LEASE_ALLOWED_FIELDS[action]
  for (const [field, value] of Object.entries(state)) {
    if (field === 'json' || value === null) continue
    if (!allowed.has(field)) throw new Error(`${action} 不接受 ${LEASE_OPTION_FLAGS.get(field)}`)
  }
}

function requireLeaseFlag(value, flag, action) {
  if (value === null || value === '') throw new Error(`${action} 需要 ${flag}`)
}

function requireLeaseScope(action, state) {
  if (action === 'show') return
  if (state.scope === null) throw new Error(`${action} 需要 --scope`)
  const planCredsProvided = state.planSession !== null || state.planGeneration !== null
  if (state.scope.scope === 'plan' && planCredsProvided) throw new Error('Plan 范围不接受 Plan 持有者凭据')
}

function checkAcquireFlags(action, state) {
  requireLeaseFlag(state.session, '--session', action)
  if ((state.planSession === null) !== (state.planGeneration === null)) {
    throw new Error('--plan-session 与 --plan-generation 必须同时提供')
  }
}

function checkHeldLeaseFlags(action, state) {
  requireLeaseFlag(state.session, '--session', action)
  if (state.generation === null) throw new Error(`${action} 需要 --generation`)
}

function checkRevokeFlags(action, state) {
  if (state.scope.scope === 'plan') return
  requireLeaseFlag(state.planSession, '--plan-session', action)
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

function parseLeaseArgs(rest) {
  const [action, key, ...optionArgs] = rest
  if (!LEASE_ACTIONS.has(action)) throw new Error('未知 lease 子命令')
  try {
    if (typeof key !== 'string' || key.startsWith('-') || !KEY_PATTERN.test(key)) {
      throw new Error(`lease ${action} 需要一个合法 KEY`)
    }
    const state = collectLeaseOptions(optionArgs)
    rejectUnexpectedLeaseOptions(action, state)
    validateLeaseActionFlags(action, state)
    return { command: 'lease', action, key, json: state.json, scopeInfo: state.scope, ...state }
  } catch (error) {
    if (typeof error.code !== 'string') error.code = 'invalid_request'
    throw error
  }
}

function parseCommand(argv) {
  const [command, ...rest] = argv
  if (command === 'validate') return parseValidateArgs(rest)
  if (command === 'show') return parseShowArgs(rest)
  if (command === 'index') return parseIndexArgs(rest)
  if (command === 'lease') return parseLeaseArgs(rest)
  throw new Error('未知命令')
}

function resolveSnapshotPath(root, target) {
  if (isFilePathArgument(target)) return resolve(root, target)
  return resolve(root, '.plan', `${target}.lock.json`)
}

function keyFromFileName(file) {
  const name = basename(file)
  if (!name.endsWith('.lock.json')) return null
  const key = name.slice(0, -'.lock.json'.length)
  return KEY_PATTERN.test(key) ? key : null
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

function formatIssue(issue) {
  const label = issue.severity === 'error' ? '错误' : '警告'
  return `${label} ${issue.code} ${issue.path}: ${issue.message}`
}

function issueView(issues) {
  return {
    errors: issues.filter((issue) => issue.severity === 'error'),
    warnings: issues.filter((issue) => issue.severity === 'warning'),
  }
}

function isUsableKey(parsed) {
  return isPlainObject(parsed) && typeof parsed.key === 'string' && parsed.key !== ''
}

function labelOf(parsed, file) {
  return isUsableKey(parsed) ? parsed.key : basename(file)
}

function validateFile(file, root) {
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

function snapshotFiles(root) {
  const directory = resolve(root, '.plan')
  let names
  try {
    names = readdirSync(directory)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  return names
    .filter((name) => name.endsWith('.lock.json'))
    .sort()
    .map((name) => resolve(directory, name))
}

function printIssueList(issues, stdout) {
  for (const issue of issues) stdout.write(`${formatIssue(issue)}\n`)
}

function printResult(label, result, stdout) {
  const { errors, warnings } = issueView(result.issues)
  if (errors.length === 0) stdout.write(`通过 ${label}\n`)
  else stdout.write(`失败 ${label}: ${errors.length} 个错误\n`)
  printIssueList(errors, stdout)
  printIssueList(warnings, stdout)
}

function checkTarget(root, target, io) {
  const file = resolveSnapshotPath(root, target)
  const checked = validateFile(file, root)
  if (checked.ioError !== undefined) {
    io.stderr.write(`dev:plan: ${file}: ${checked.ioError.message}\n`)
    return null
  }
  return { file, ...checked }
}

function validateSingle(root, target, io) {
  const checked = checkTarget(root, target, io)
  if (checked === null) return EXIT_USAGE
  printResult(labelOf(checked.parsed, checked.file), checked.result, io.stdout)
  return checked.result.ok ? EXIT_OK : EXIT_INVALID
}

function validateAll(files, root, io) {
  let failed = false
  for (const file of files) {
    const checked = validateFile(file, root)
    if (checked.ioError !== undefined) return { ioError: checked.ioError, file }
    printResult(labelOf(checked.parsed, file), checked.result, io.stdout)
    failed = failed || !checked.result.ok
  }
  return { failed }
}

function validateNoTarget(root, io) {
  const files = snapshotFiles(root)
  if (files.length === 0) {
    io.stdout.write('没有快照\n')
    return EXIT_OK
  }
  const result = validateAll(files, root, io)
  if (result.ioError !== undefined) {
    io.stderr.write(`dev:plan: ${result.file}: ${result.ioError.message}\n`)
    return EXIT_USAGE
  }
  return result.failed ? EXIT_INVALID : EXIT_OK
}

function runValidate(root, target, io) {
  return target === null ? validateNoTarget(root, io) : validateSingle(root, target, io)
}

function finishText(finish) {
  if (finish === null) return '未完成'
  return `已完成 ${finish.at} 由 ${finish.by} head ${finish.headSha}`
}

function canonicalFinish(finish) {
  if (finish === null) return null
  return { at: finish.at, by: finish.by, headSha: finish.headSha }
}

function showPayload(snapshot, runtime) {
  return {
    key: snapshot.key,
    title: snapshot.title,
    goal: snapshot.goal,
    runtimeDatabase: runtime.state,
    tasks: snapshot.tasks.map((task) => {
      const status = runtime.state === 'present' ? runtime.tasks.get(task.key) ?? null : null
      return {
        key: task.key,
        title: task.title,
        dependsOn: task.dependsOn,
        finish: canonicalFinish(task.finish),
        status,
        boardColumn: status === null ? null : boardColumn(status),
      }
    }),
  }
}

function runtimeText(runtime) {
  if (runtime.state === 'present') return '存在'
  if (runtime.state === 'unreadable') return '不可读'
  return '没有运行数据库'
}

function taskRuntimeLines(task, runtime) {
  if (runtime.state !== 'present') return []
  const status = runtime.tasks.get(task.key)
  if (status === undefined) return ['  运行状态: 未记录']
  return [`  运行状态: ${status}`, `  看板: ${boardColumn(status)}`]
}

function printShow(snapshot, json, runtime, stdout) {
  if (json) {
    stdout.write(`${JSON.stringify(showPayload(snapshot, runtime), null, 2)}\n`)
    return
  }
  const lines = [
    `快照 ${snapshot.key}`,
    `标题 ${snapshot.title}`,
    `目标 ${snapshot.goal}`,
    `任务 ${snapshot.tasks.length}`,
    `运行数据库: ${runtimeText(runtime)}`,
  ]
  for (const task of snapshot.tasks) {
    lines.push(`- ${task.key}: ${task.title}`)
    lines.push(`  依赖: ${task.dependsOn.length === 0 ? '无' : task.dependsOn.join(', ')}`)
    lines.push(`  状态: ${finishText(task.finish)}`)
    lines.push(...taskRuntimeLines(task, runtime))
  }
  stdout.write(`${lines.join('\n')}\n`)
}

function reportErrors(issues, stderr) {
  for (const issue of issues) stderr.write(`${formatIssue(issue)}\n`)
}

function mainCheckoutRoot(cwd) {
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

function runtimeDbPath(cwd, key, dbOption, resolveCheckoutRoot = mainCheckoutRoot) {
  if (dbOption !== null) return resolve(cwd, dbOption)
  if (key === null || !KEY_PATTERN.test(key)) throw new Error('KEY 格式无效，无法定位运行数据库')
  return resolve(resolveCheckoutRoot(cwd), '.dsh-cowork', 'plan', `${key}.db`)
}

function missingRuntime() {
  return { state: 'missing', tasks: new Map() }
}

function showRuntimeKey(snapshot) {
  if (!isUsableKey(snapshot)) return null
  return KEY_PATTERN.test(snapshot.key) ? snapshot.key : null
}

async function loadStoreRuntime(dbPath) {
  try {
    const store = await import('./store.mjs')
    return { state: 'present', tasks: store.readTaskStatuses(dbPath) }
  } catch (error) {
    if (error?.code === 'STORE_SCHEMA_UNSUPPORTED') {
      return { state: 'unsupported', message: error.message, tasks: new Map() }
    }
    return { state: 'unreadable', tasks: new Map() }
  }
}

async function loadShowRuntime(root, snapshot, io) {
  const key = showRuntimeKey(snapshot)
  if (key === null) return missingRuntime()
  const dbPath = runtimeDbPath(root, key, null, io.resolveCheckoutRoot)
  if (!existsSync(dbPath)) return missingRuntime()
  return loadStoreRuntime(dbPath)
}

async function runShow(root, target, json, io) {
  const checked = checkTarget(root, target, io)
  if (checked === null) return EXIT_USAGE
  const { errors, warnings } = issueView(checked.result.issues)
  if (errors.length > 0) {
    reportErrors(errors, io.stderr)
    return EXIT_INVALID
  }
  reportErrors(warnings, io.stderr)
  const runtime = await loadShowRuntime(root, checked.parsed, io)
  if (runtime.state === 'unsupported') {
    io.stderr.write(`dev:plan: ${runtime.message}\n`)
    return EXIT_USAGE
  }
  printShow(checked.parsed, json, runtime, io.stdout)
  return EXIT_OK
}

function writeIndexJson(key, outcome, stdout) {
  const payload = { ok: outcome.status === 'ok', key, issues: outcome.issues }
  stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
}

function writeIndexText(key, outcome, stdout) {
  const { errors, warnings } = issueView(outcome.issues)
  const head = outcome.status === 'ok' ? `通过 ${key}` : `失败 ${key}: ${errors.length} 个错误`
  stdout.write(`${head}\n`)
  printIssueList(errors, stdout)
  printIssueList(warnings, stdout)
}

function outputIndexResult(key, outcome, json, stdout) {
  if (json) writeIndexJson(key, outcome, stdout)
  else writeIndexText(key, outcome, stdout)
}

function prepareIndexTarget(root, parsed, io) {
  const checked = checkTarget(root, parsed.target, io)
  if (checked === null) return { exit: EXIT_USAGE }
  const key = labelOf(checked.parsed, checked.file)
  const { errors, warnings } = issueView(checked.result.issues)
  if (errors.length > 0) {
    reportErrors(errors, io.stderr)
    return { exit: EXIT_INVALID }
  }
  reportErrors(warnings, io.stderr)
  return { exit: null, checked, key }
}

function resolveIndexDb(root, parsed, checked, io) {
  try {
    return runtimeDbPath(
      root,
      isUsableKey(checked.parsed) ? checked.parsed.key : null,
      parsed.db,
      io.resolveCheckoutRoot,
    )
  } catch (error) {
    io.stderr.write(`dev:plan: ${error.message}\n`)
    return null
  }
}

function finishIndexOutcome(key, outcome, json, io) {
  if (outcome.status === 'io') {
    reportErrors(outcome.issues, io.stderr)
    return EXIT_USAGE
  }
  outputIndexResult(key, outcome, json, io.stdout)
  return outcome.status === 'ok' ? EXIT_OK : EXIT_INVALID
}

async function runIndex(root, parsed, io) {
  const prepared = prepareIndexTarget(root, parsed, io)
  if (prepared.exit !== null) return prepared.exit
  const dbPath = resolveIndexDb(root, parsed, prepared.checked, io)
  if (dbPath === null) return EXIT_USAGE
  if (!existsSync(dbPath)) {
    io.stderr.write(`dev:plan: 数据库不存在: ${dbPath}\n`)
    return EXIT_USAGE
  }
  const store = await import('./store.mjs')
  return finishIndexOutcome(prepared.key, store.verifyStore(prepared.checked.parsed, dbPath, { clock: io.clock }), parsed.json, io)
}

function leaseJson(payload, stdout) {
  stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
}

function leaseErrorPayload(action, error) {
  const payload = { ok: false, command: `lease.${action}`, code: error.code, message: error.message }
  if (error.details !== null && error.details !== undefined) payload.details = error.details
  return payload
}

function reportLeaseUsageError(parsed, code, message, io) {
  io.stderr.write(`dev:plan: ${message}\n`)
  if (parsed.json) leaseJson({ ok: false, command: `lease.${parsed.action}`, code, message }, io.stdout)
  return EXIT_USAGE
}

function reportLeaseJsonError(command, error, fallbackCode, io) {
  const code = typeof error?.code === 'string' ? error.code : fallbackCode
  leaseJson({ ok: false, command, code, message: error.message }, io.stdout)
}
function reportLeaseParseError(argv, error, io) {
  if (argv[0] === 'lease' && LEASE_ACTIONS.has(argv[1]) && argv.includes('--json')) reportLeaseJsonError(`lease.${argv[1]}`, error, 'invalid_request', io)
}
function reportLeaseExecuteError(parsed, error, io) {
  if (parsed.command === 'lease' && parsed.json) reportLeaseJsonError(`lease.${parsed.action}`, error, 'unexpected_error', io)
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
      return reportLeaseUsageError(parsed, 'store_schema_unsupported', error.message, io)
    }
    throw error
  }
  if (parsed.json) {
    leaseJson({ ok: true, command: 'lease.show', key: parsed.key, database: outcome.database, leases: outcome.leases }, io.stdout)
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

function loadLeaseSnapshot(write, root, parsed) {
  if (parsed.scopeInfo.scope !== 'plan' || parsed.action === 'release') {
    return { snapshot: null, failure: null, warnings: [] }
  }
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
  if (failure.exitCode === EXIT_USAGE) {
    return reportLeaseUsageError(parsed, failure.code, failure.message, io)
  }
  if (parsed.json) {
    leaseJson({ ok: false, command: `lease.${parsed.action}`, code: failure.code, message: failure.message, issues: failure.issues }, io.stdout)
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

function runLeaseAction(write, action, dbPath, options) {
  return write[LEASE_WRITE_METHODS.get(action)](dbPath, options)
}

function reportLeaseWriteError(write, parsed, error, io) {
  if (error instanceof write.PlanSnapshotError) return reportSnapshotFailure(parsed, error, io)
  if (error instanceof write.PlanWriteError) {
    if (parsed.json) leaseJson(leaseErrorPayload(parsed.action, error), io.stdout)
    else io.stderr.write(`dev:plan: ${error.message}\n`)
    return EXIT_INVALID
  }
  if (error?.code === 'STORE_SCHEMA_UNSUPPORTED') {
    return reportLeaseUsageError(parsed, 'store_schema_unsupported', error.message, io)
  }
  throw error
}

async function runLeaseWrite(root, parsed, io) {
  const write = await import('./write.mjs')
  const loaded = loadLeaseSnapshot(write, root, parsed)
  const dbPath = runtimeDbPath(root, parsed.key, null, io.resolveCheckoutRoot)
  if (loaded.failure !== null && !existsSync(dbPath)) return reportSnapshotFailure(parsed, loaded.failure, io)
  reportErrors(loaded.warnings, io.stderr)
  try {
    const result = runLeaseAction(write, parsed.action, dbPath, leaseCommandOptions(parsed, loaded, io))
    if (parsed.json) leaseJson(result, io.stdout)
    else io.stdout.write(`${leaseActionText(parsed.action, result)}\n`)
    return EXIT_OK
  } catch (error) {
    return reportLeaseWriteError(write, parsed, error, io)
  }
}

async function runLease(root, parsed, io) {
  if (parsed.action === 'show') return await runLeaseShow(root, parsed, io)
  return await runLeaseWrite(root, parsed, io)
}

async function executeCommand(root, parsed, io) {
  if (parsed.command === 'validate') return runValidate(root, parsed.target, io)
  if (parsed.command === 'index') return await runIndex(root, parsed, io)
  if (parsed.command === 'lease') return await runLease(root, parsed, io)
  return await runShow(root, parsed.target, parsed.json, io)
}

/**
 * Run one CLI command in this process against the given directory and output
 * streams. The executable entry below calls this with `process` defaults;
 * tests call it directly so only a few cases pay for a Node child process.
 *
 * `resolveCheckoutRoot` defaults to the git common-directory probe; tests in
 * temporary directories inject the root so they do not spawn git for a missing
 * repository.
 *
 * @param {string[]} argv Command arguments without `node` and the script path.
 * @param {{ cwd?: string, stdout?: { write: (text: string) => unknown }, stderr?: { write: (text: string) => unknown }, resolveCheckoutRoot?: (cwd: string) => string }} [options]
 * @returns {Promise<number>} Exit code: 0 pass, 1 validation/consistency failure, 2 usage or IO error.
 */
export async function runCli(argv, options = {}) {
  const io = {
    cwd: options.cwd ?? process.cwd(),
    stdout: options.stdout ?? process.stdout,
    stderr: options.stderr ?? process.stderr,
    resolveCheckoutRoot: options.resolveCheckoutRoot ?? mainCheckoutRoot,
    clock: options.clock ?? (() => new Date()),
  }
  let parsed
  try {
    parsed = parseCommand(argv)
  } catch (error) {
    io.stderr.write(`dev:plan: ${error.message}\n${USAGE}\n`)
    reportLeaseParseError(argv, error, io)
    return EXIT_USAGE
  }
  try {
    return await executeCommand(io.cwd, parsed, io)
  } catch (error) {
    io.stderr.write(`dev:plan: ${error.message}\n`)
    reportLeaseExecuteError(parsed, error, io)
    return EXIT_USAGE
  }
}

function isEntryPoint(scriptPath, moduleUrl) {
  if (scriptPath === undefined) return false
  return realpathSync(scriptPath) === realpathSync(fileURLToPath(moduleUrl))
}

if (isEntryPoint(process.argv[1], import.meta.url)) {
  process.exitCode = await runCli(process.argv.slice(2))
}
