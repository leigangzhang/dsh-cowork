#!/usr/bin/env node
/**
 * `npm run dev:plan -- <command>` entry.
 *
 * Read-only commands over `.plan/<KEY>.lock.json` snapshots and the optional
 * runtime SQLite store under `.dsh-cowork/plan/<KEY>.db`:
 *   validate [KEY|file]  schemaVersion, structure, checksum, validatePlanDraft
 *   show <KEY|file> [--json]  validated tasks, dependencies, completion, runtime status
 *   render <KEY|file>  static HTML with an embedded dependency graph
 *   index <KEY|file> [--db file] [--json]  compare events, state tables and snapshot
 *
 * Write commands (`lease`, `dispatch`, `done`, `review`, `gate`, `merge`, `reopen`) are parsed and run by
 * `cli-write.mjs` and `cli-gate.mjs`; `snapshot --write` is the only command that writes a snapshot. A bare KEY always resolves to `.plan/<KEY>.lock.json`; an
 * argument is a file path only when it contains `/` or `\`, or ends with `.json`.
 * Exit codes: 0 pass, 1 validation or consistency failure, 2 usage or IO error.
 * Other commands never write a snapshot; `index`, `show` and `render` never create,
 * migrate, or modify the database main file or any table, but SQLite may create
 * `-wal` and `-shm` sidecars when opening a WAL-mode store read-only.
 */
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { printRender, render } from './cli-render.mjs'
import { fileURLToPath } from 'node:url'
import { boardColumn } from './board.mjs'
import {
  EXIT_INVALID, EXIT_OK, EXIT_USAGE, formatIssue, issueView, isUsableKey,
  collectOptions, rejectUnexpectedOptions, labelOf, mainCheckoutRoot, parseLeaseArgs, parseWorkflowArgs, reportErrors, reportWriteExecuteError,
  reportWriteParseError, resolveSnapshotPath, runLease, runWorkflowCli, runtimeDbPath, validateFile,
} from './cli-write.mjs'
import { PLAN_KEY_PATTERN, planKeyProblem } from './format.mjs'
import { boundedQuote } from './format.mjs'
import { parseGateArgs, parseMergeArgs, runGateCli, runMergeCli } from './cli-gate.mjs'
import { handoff, runHandoff } from './cli-handoff.mjs'
import { PLAN_COMMANDS } from './commands.mjs'
import { parseSnapshotArgs } from './snapshot-args.mjs'

const USAGE = '用法: npm run dev:plan -- <validate [KEY|文件] | show <KEY|文件> [--json] | index <KEY|文件> [--db 文件] [--json] | doctor <KEY> [--offline] [--images 文件] [--json] | inbox <KEY> [--ack <游标>] [--all] [--json] | sync <KEY> [--force] [--apply --plan-session <会话> --plan-generation <代次>] [--json] | snapshot <KEY> [--finish <TASK> --by <名称>] [--write] [--json] | lease <acquire|renew|release|revoke|show> ... | dispatch|done|review <KEY> ... | gate <open|answer|list> ... | merge <KEY> ... | merge register <KEY> --task <TASK> --pr <PR> --plan-session <SESSION> --plan-generation <N> [--key <KEY>] [--json] | merge abandon <KEY> ... | reopen <KEY> ...>'

function isFilePathArgument(target) {
  return target.includes('/') || target.includes('\\') || target.endsWith('.json')
}

function validateTargetArgument(target) {
  if (target === null) return null
  if (isFilePathArgument(target)) return target
  if (!PLAN_KEY_PATTERN.test(target)) throw new Error(`KEY 格式无效: ${boundedQuote(target)}（${planKeyProblem(target)}）`)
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

// Parser function names are the command words; PLAN_COMMANDS stays the only
// list of command names. Pair by name and fail at load time when they differ.
function validate(rest) {
  return parseValidateArgs(rest)
}

function show(rest) {
  return parseShowArgs(rest)
}

function index(rest) {
  return parseIndexArgs(rest)
}

function lease(rest) {
  return parseLeaseArgs(rest)
}

function gate(rest) {
  return parseGateArgs(rest)
}

function merge(rest) {
  if (rest[0] === 'register') return parseMergeArgs('merge.register', rest.slice(1))
  return rest[0] === 'abandon' ? parseMergeArgs('merge.abandon', rest.slice(1)) : parseMergeArgs('merge', rest)
}

function reopen(rest) {
  return parseMergeArgs('reopen', rest)
}

function dispatch(rest) {
  return parseWorkflowArgs('dispatch', rest)
}

function done(rest) {
  return parseWorkflowArgs('done', rest)
}

function review(rest) {
  return parseWorkflowArgs('review', rest)
}

function snapshot(rest) {
  return parseSnapshotArgs(rest)
}

function sync(rest) {
  const args = rest.filter((arg) => !['--apply', '--force', '--json'].includes(arg))
  const key = args.shift()
  const names = rest.filter((arg) => arg.startsWith('--')).map((arg) => arg.split('=')[0])
  if (new Set(names).size !== names.length || !PLAN_KEY_PATTERN.test(key)) {
    throw new Error('sync 需要一个 KEY，每个选项只能提供一次')
  }
  const options = collectOptions(args)
  rejectUnexpectedOptions('sync', new Set(['planSession', 'planGeneration']), options)
  const apply = rest.includes('--apply')
  if (apply !== Boolean(options.planSession) || apply !== (options.planGeneration !== null)) {
    throw new Error('sync --apply 必须同时提供 --plan-session 和 --plan-generation')
  }
  return { command: 'sync', key, apply, force: rest.includes('--force'), ...options, json: rest.includes('--json') }
}

function doctor(rest) {
  const [key, ...args] = rest
  const invalid = 'doctor 需要 KEY，可选 --offline、--images <文件>、--json'
  if (!PLAN_KEY_PATTERN.test(key)) throw new Error(invalid)
  const flags = new Set()
  let images
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (flags.has(arg) || !['--offline', '--json', '--images'].includes(arg)) throw new Error(invalid)
    flags.add(arg)
    if (arg === '--images') {
      images = args[++i]
      if (!images?.trim() || images.startsWith('-')) throw new Error(invalid)
    }
  }
  return { command: 'doctor', key, offline: flags.has('--offline'), json: flags.has('--json'), images }
}

function inbox(rest) {
  const [key, ...args] = rest
  const invalid = 'inbox 需要一个 KEY 和可选的 --ack、--all、--json\n' +
    'Initiative 直接评论缺少回复或编辑信息时无法签发游标。--all 只读展示并标记信息未知。'
  if (!PLAN_KEY_PATTERN.test(key)) throw new Error(invalid)
  const flags = new Set(args.filter((arg) => arg === '--json' || arg === '--all'))
  const remaining = args.filter((arg) => !flags.has(arg))
  const ack = remaining.length === 2 && remaining[0] === '--ack' && /^[a-f0-9]{64}$/u.test(remaining[1])
  if (args.length !== flags.size + remaining.length || (remaining.length && !ack)) throw new Error(invalid)
  if (ack && flags.has('--all')) throw new Error(invalid)
  return { command: 'inbox', key, all: flags.has('--all'), json: flags.has('--json'), ack: remaining[1] }
}

const COMMAND_PARSER_FUNCTIONS = Object.freeze([
  doctor, inbox,
  render,
  validate, show, index, lease, gate, merge, reopen, dispatch, done, review, snapshot, sync,
  handoff,
])

function buildCommandParsers() {
  const byName = new Map(COMMAND_PARSER_FUNCTIONS.map((parser) => [parser.name, parser]))
  if (byName.size !== COMMAND_PARSER_FUNCTIONS.length) {
    throw new Error('PLAN_COMMANDS and CLI parsers have duplicate parser names')
  }
  const missing = PLAN_COMMANDS.filter((command) => !byName.has(command))
  const extra = [...byName.keys()].filter((name) => !PLAN_COMMANDS.includes(name))
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(`PLAN_COMMANDS and CLI parsers are out of sync; missing: ${missing.join(', ') || 'none'}; extra: ${extra.join(', ') || 'none'}`)
  }
  return byName
}

const COMMAND_PARSERS = buildCommandParsers()

function parseCommand(argv) {
  const [command, ...rest] = argv
  const parser = COMMAND_PARSERS.get(command)
  if (parser === undefined) throw new Error('未知命令')
  return parser(rest)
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

function taskStatusLabel(status) {
  if (status === 'in_review') return '评审中'
  if (status === 'merge_ready') return '待合并'
  return status
}

function taskEntryFor(task, runtime) {
  if (runtime.state !== 'present') return null
  return runtime.tasks.get(task.key) ?? null
}
function entryField(entry, field) {
  if (entry === null) return null
  return entry[field]
}
function nullableLabel(status, label) {
  if (status === null) return null
  return label(status)
}
function showTaskEntry(task, runtime) {
  const entry = taskEntryFor(task, runtime)
  const status = entryField(entry, 'status')
  return {
    key: task.key,
    title: task.title,
    dependsOn: task.dependsOn,
    finish: canonicalFinish(task.finish),
    status,
    statusLabel: nullableLabel(status, taskStatusLabel),
    boardColumn: nullableLabel(status, boardColumn),
    latestHead: entryField(entry, 'head'),
    reviewVerdict: entryField(entry, 'verdict'),
    pr: entryField(entry, 'pr'),
    mergeCommit: entryField(entry, 'mergeCommit'),
  }
}
function showPayload(snapshot, runtime) {
  return {
    key: snapshot.key,
    title: snapshot.title,
    goal: snapshot.goal,
    runtimeDatabase: runtime.state,
    openGates: runtime.gates ?? [],
    tasks: snapshot.tasks.map((task) => showTaskEntry(task, runtime)),
  }
}

function runtimeText(runtime) {
  if (runtime.state === 'present') return '存在'
  if (runtime.state === 'unreadable') return '不可读'
  return '没有运行数据库'
}

function taskRuntimeLines(task, runtime) {
  if (runtime.state !== 'present') return []
  const entry = runtime.tasks.get(task.key)
  if (entry === undefined) return ['  运行状态: 未记录']
  const lines = [
    `  运行状态: ${taskStatusLabel(entry.status)}`,
    `  看板: ${boardColumn(entry.status)}`,
  ]
  if (entry.head !== null) lines.push(`  最新提交: ${entry.head}`)
  if (entry.verdict !== null) lines.push(`  评审结论: ${entry.verdict}`)
  if (entry.pr !== null && entry.pr !== undefined) lines.push(`  PR: #${entry.pr}`)
  if (entry.mergeCommit !== null && entry.mergeCommit !== undefined) lines.push(`  合并提交: ${entry.mergeCommit}`)
  return lines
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
  for (const gateEntry of runtime.gates ?? []) {
    const scope = gateEntry.taskId === null ? 'Plan' : gateEntry.taskId
    lines.push(`未回答 gate ${gateEntry.gateId} (${scope}): ${gateEntry.question} [${gateEntry.options.join(' / ')}]`)
  }
  for (const task of snapshot.tasks) {
    lines.push(`- ${task.key}: ${task.title}`)
    lines.push(`  依赖: ${task.dependsOn.length === 0 ? '无' : task.dependsOn.join(', ')}`)
    lines.push(`  状态: ${finishText(task.finish)}`)
    lines.push(...taskRuntimeLines(task, runtime))
  }
  stdout.write(`${lines.join('\n')}\n`)
}

function missingRuntime() {
  return { state: 'missing', tasks: new Map(), gates: [] }
}

function showRuntimeKey(snapshot) {
  if (!isUsableKey(snapshot)) return null
  return PLAN_KEY_PATTERN.test(snapshot.key) ? snapshot.key : null
}

async function loadStoreRuntime(dbPath) {
  try {
    const store = await import('./store.mjs')
    const runtime = store.readTaskShowStates(dbPath)
    return { state: 'present', tasks: runtime.tasks, gates: runtime.gates }
  } catch (error) {
    if (error?.code === 'STORE_SCHEMA_UNSUPPORTED') {
      return { state: 'unsupported', message: error.message, tasks: new Map(), gates: [] }
    }
    return { state: 'unreadable', tasks: new Map(), gates: [] }
  }
}

async function loadShowRuntime(root, snapshot, io) {
  const key = showRuntimeKey(snapshot)
  if (key === null) return missingRuntime()
  const dbPath = runtimeDbPath(root, key, null, io.resolveCheckoutRoot)
  if (!existsSync(dbPath)) return missingRuntime()
  return loadStoreRuntime(dbPath)
}

async function runView(root, parsed, io) {
  const checked = checkTarget(root, parsed.target, io)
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
  if (parsed.command === 'render') await printRender(checked.parsed, runtime, io.stdout)
  else printShow(checked.parsed, parsed.json, runtime, io.stdout)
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

const COMMAND_RUNNERS = new Map([
  ['validate', (root, parsed, io) => runValidate(root, parsed.target, io)],
  ['show', runView],
  ['render', runView],
  ['index', runIndex],
  ['lease', runLease],
  ['gate', runGateCli],
  ['handoff', runHandoff],
  ['merge', runMergeCli],
  ['merge.abandon', runMergeCli],
  ['merge.register', runMergeCli],
  ['reopen', runMergeCli],
  ['dispatch', runWorkflowCli],
  ['done', runWorkflowCli],
  ['review', runWorkflowCli],
  ['snapshot', runSnapshotCommand],
  ['doctor', async (root, parsed, io) => {
    const { runDoctor } = await import('../itsaplan/doctor.mjs')
    return runDoctor(root, parsed, io)
  }],
  ['inbox', async (root, parsed, io) => {
    const { runInboxCli } = await import('../itsaplan/inbox.mjs')
    return runInboxCli(root, parsed, io)
  }],
  ['sync', async (root, parsed, io) => {
    const { runSync } = await import('../itsaplan/sync.mjs')
    return runSync(root, parsed, io)
  }],
])
async function runSnapshotCommand(root, parsed, io) {
  if (parsed.finish !== undefined) {
    const { runSnapshotFinish } = await import('../itsaplan/finish.mjs')
    return await runSnapshotFinish(root, parsed, io)
  }
  const { runSnapshot } = await import('../itsaplan/export.mjs')
  return await runSnapshot(root, parsed, io)
}
async function executeCommand(root, parsed, io) {
  return await COMMAND_RUNNERS.get(parsed.command)(root, parsed, io)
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
    stdin: options.stdin,
    stdout: options.stdout ?? process.stdout,
    stderr: options.stderr ?? process.stderr,
    resolveCheckoutRoot: options.resolveCheckoutRoot ?? mainCheckoutRoot,
    clock: options.clock ?? (() => new Date()),
    env: options.env ?? process.env,
    gh: options.gh, git: options.git,
    doctorDiagnostics: options.doctorDiagnostics,
  }
  let parsed
  try {
    parsed = parseCommand(argv)
  } catch (error) {
    io.stderr.write(`dev:plan: ${error.message}\n${USAGE}\n用法: npm run dev:plan -- render <KEY|文件>\n`)
    reportWriteParseError(argv, error, io)
    return EXIT_USAGE
  }
  try {
    return await executeCommand(io.cwd, parsed, io)
  } catch (error) {
    io.stderr.write(`dev:plan: ${error.message}\n`)
    reportWriteExecuteError(parsed, error, io)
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
