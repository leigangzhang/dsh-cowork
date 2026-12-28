#!/usr/bin/env node
import { realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PathLeaseError, assertNodeVersion, resolveMainCheckoutRoot,
  resolveWorktreeRoot, sanitizeText,
} from './paths.mjs'

const USAGE = `用法：node tools/path-lease/cli.mjs <command> [options]
命令：
  acquire --plan KEY --task TaskKey --session SID --paths PATH [--paths PATH ...] [--ttl-minutes N] [--issue DSHC-n] [--json]
  update --plan KEY --task TaskKey --session SID --generation G --paths PATH [--paths PATH ...] [--ttl-minutes N] [--json]
  renew --plan KEY --task TaskKey --session SID --generation G [--ttl-minutes N] [--json]
  release --plan KEY --task TaskKey --session SID --generation G [--json]
  list [--plan KEY] [--all] [--json]
  who PATH [--json]
  check --plan KEY --task TaskKey --session SID --generation G --base REF [--json]
  clock-reset --to ISO_TIME --yes [--json]
`

const SPECS = Object.freeze({
  acquire: {
    values: ['plan', 'task', 'session', 'ttl-minutes', 'issue'],
    multi: ['paths'], bools: ['json'],
    required: ['plan', 'task', 'session', 'paths'], positionals: 0,
  },
  update: {
    values: ['plan', 'task', 'session', 'generation', 'ttl-minutes'],
    multi: ['paths'], bools: ['json'],
    required: ['plan', 'task', 'session', 'generation', 'paths'], positionals: 0,
  },
  renew: {
    values: ['plan', 'task', 'session', 'generation', 'ttl-minutes'],
    multi: [], bools: ['json'],
    required: ['plan', 'task', 'session', 'generation'], positionals: 0,
  },
  release: {
    values: ['plan', 'task', 'session', 'generation'],
    multi: [], bools: ['json'],
    required: ['plan', 'task', 'session', 'generation'], positionals: 0,
  },
  list: {
    values: ['plan'], multi: [], bools: ['all', 'json'],
    required: [], positionals: 0,
  },
  who: {
    values: [], multi: [], bools: ['json'],
    required: [], positionals: 1,
  },
  check: {
    values: ['plan', 'task', 'session', 'generation', 'base'],
    multi: [], bools: ['json'],
    required: ['plan', 'task', 'session', 'generation', 'base'], positionals: 0,
  },
  'clock-reset': {
    values: ['to'], multi: [], bools: ['yes', 'json'],
    required: ['to'], positionals: 0,
  },
})

function invalidRequest(message) {
  return new PathLeaseError('invalid_request', message, null, 2)
}

function splitOptionToken(token) {
  const raw = token.slice(2)
  const equals = raw.indexOf('=')
  if (equals < 0) return { name: raw, inline: null }
  return { name: raw.slice(0, equals), inline: raw.slice(equals + 1) }
}

function readOptionValue(tokens, index, name, inline) {
  if (inline !== null) return { value: inline, next: index }
  const value = tokens[index + 1]
  if (value === undefined || value.startsWith('--')) {
    throw invalidRequest(`--${name} 需要一个值`)
  }
  return { value, next: index + 1 }
}

function setOptionValue(options, name, value, multi) {
  if (multi.has(name)) {
    options[name] ??= []
    options[name].push(value)
    return
  }
  if (options[name] !== undefined) throw invalidRequest(`--${name} 只能出现一次`)
  options[name] = value
}

function readOption(tokens, index, name, inline, sets, options) {
  if (sets.bools.has(name)) {
    if (inline !== null) throw invalidRequest(`--${name} 不接受值`)
    options[name] = true
    return index
  }
  if (!sets.values.has(name) && !sets.multi.has(name)) {
    throw invalidRequest(`不支持的参数 --${name}`)
  }
  const read = readOptionValue(tokens, index, name, inline)
  setOptionValue(options, name, read.value, sets.multi)
  return read.next
}

function validateParsedOptions(options, spec, command) {
  if (spec.positionals === 0 && options._positionals.length > 0) {
    const first = sanitizeText(options._positionals[0])
    throw invalidRequest(`${command} 不接受位置参数：${first}`)
  }
  if (spec.positionals === 1 && options._positionals.length !== 1) {
    throw invalidRequest(`${command} 需要且只能提供一个路径参数`)
  }
  for (const name of spec.required) {
    const missing = options[name] === undefined ||
      (Array.isArray(options[name]) && options[name].length === 0)
    if (missing) throw invalidRequest(`缺少必需参数 --${name}`)
  }
}

function parseOptionTokens(tokens, spec, command) {
  const options = { _positionals: [] }
  const sets = {
    values: new Set(spec.values), multi: new Set(spec.multi),
    bools: new Set(spec.bools),
  }
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (!token.startsWith('--')) {
      options._positionals.push(token)
      continue
    }
    const { name, inline } = splitOptionToken(token)
    index = readOption(tokens, index, name, inline, sets, options)
  }
  validateParsedOptions(options, spec, command)
  return options
}

function parseArgv(argv) {
  if (argv.length === 0) {
    throw invalidRequest(
      '缺少命令；可用命令：acquire、update、renew、release、list、who、check、clock-reset')
  }
  if (argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    return { command: 'help', options: {} }
  }
  const command = argv[0]
  const spec = SPECS[command]
  if (spec === undefined) throw invalidRequest(`未知命令 ${sanitizeText(command)}`)
  return { command, options: parseOptionTokens(argv.slice(1), spec, command) }
}

function parseInteger(raw, flag) {
  const valid = typeof raw === 'string' && /^-?\d+$/u.test(raw) &&
    Number.isSafeInteger(Number(raw))
  if (!valid) throw invalidRequest(`${flag} 必须是整数：${sanitizeText(String(raw))}`)
  return Number(raw)
}

function optionalTtl(options) {
  if (options['ttl-minutes'] === undefined) return null
  return parseInteger(options['ttl-minutes'], '--ttl-minutes')
}

const ARG_BUILDERS = {
  acquire: (o) => ({
    planKey: o.plan, taskKey: o.task, issue: o.issue ?? null, session: o.session,
    paths: o.paths, ttlMinutes: optionalTtl(o),
  }),
  update: (o) => ({
    planKey: o.plan, taskKey: o.task, session: o.session,
    generation: parseInteger(o.generation, '--generation'), paths: o.paths,
    ttlMinutes: optionalTtl(o),
  }),
  renew: (o) => ({
    planKey: o.plan, taskKey: o.task, session: o.session,
    generation: parseInteger(o.generation, '--generation'), ttlMinutes: optionalTtl(o),
  }),
  release: (o) => ({
    planKey: o.plan, taskKey: o.task, session: o.session,
    generation: parseInteger(o.generation, '--generation'),
  }),
  list: (o) => ({ planKey: o.plan ?? null, all: o.all === true }),
  who: (o) => ({ path: o._positionals[0] }),
  check: (o) => ({
    planKey: o.plan, taskKey: o.task, session: o.session,
    generation: parseInteger(o.generation, '--generation'), base: o.base,
  }),
  'clock-reset': (o) => ({ to: o.to, yes: o.yes === true }),
}

function commandArguments(command, options) {
  const build = ARG_BUILDERS[command]
  if (build === undefined) throw invalidRequest(`未知命令 ${sanitizeText(command)}`)
  return build(options)
}

function rootContext(command, options, cwd) {
  const mainRoot = options.mainRoot ?? resolveMainCheckoutRoot(cwd)
  const needsWorktree = command === 'acquire' || command === 'update' || command === 'check'
  const worktreeRoot = needsWorktree
    ? options.worktreeRoot ?? resolveWorktreeRoot(cwd) : null
  return {
    mainRoot, worktreeRoot,
    dbPath: join(mainRoot, '.dsh-cowork', 'plan-shared', 'path-leases.db'),
  }
}

const COMMAND_RUNNERS = {
  acquire: (lease, base, roots) => lease.acquireLease({ ...base, root: roots.worktreeRoot }),
  update: (lease, base, roots) => lease.updateLease({ ...base, root: roots.worktreeRoot }),
  renew: (lease, base) => lease.renewLease(base),
  release: (lease, base) => lease.releaseLease(base),
  list: (lease, base) => lease.listLeases(base),
  who: (lease, base) => lease.whoLease(base),
  check: (lease, base, roots) => lease.checkLease({ ...base, root: roots.worktreeRoot }),
  'clock-reset': (lease, base) => lease.clockResetLeases(base),
}

async function execute(parsed, options) {
  const lease = await import('./lease.mjs')
  const cwd = options.cwd ?? process.cwd()
  const clock = options.clock ?? (() => new Date())
  const args = commandArguments(parsed.command, parsed.options)
  const roots = rootContext(parsed.command, options, cwd)
  const base = { ...args, dbPath: roots.dbPath, clock }
  return COMMAND_RUNNERS[parsed.command](lease, base, roots)
}

function leaseSummary(lease) {
  const paths = lease.paths.map((path) => sanitizeText(path.path)).join('、')
  const id = sanitizeText(lease.leaseId)
  const plan = sanitizeText(lease.planKey)
  const task = sanitizeText(lease.taskKey)
  const holder = sanitizeText(lease.holderSession)
  const expires = sanitizeText(lease.expiresAt)
  return `租约 ${id}（Plan ${plan}，Task ${task}，会话 ${holder}，` +
    `generation ${lease.generation}，到期 ${expires}），路径：${paths}`
}

function withLeaseMessage(headline, result) {
  if (typeof result.message !== 'string') return [headline]
  return [headline, sanitizeText(result.message)]
}

function renderAcquire(result) {
  const verb = result.acquired ? '已取得' : '已续期'
  return withLeaseMessage(`${verb}路径${leaseSummary(result.lease)}`, result)
}

function renderUpdate(result) {
  return withLeaseMessage(`已更新路径${leaseSummary(result.lease)}`, result)
}

function renderRelease(result) {
  if (result.released) return [`已释放路径${leaseSummary(result.lease)}`]
  return [`路径${leaseSummary(result.lease)} 已处于释放状态`]
}

function renderList(result) {
  if (result.database === 'missing') return ['共享租约库不存在（尚未有任务申请租约）']
  if (result.leases.length === 0) return ['没有匹配的租约']
  return result.leases.map((lease) => `[${lease.state}] ${leaseSummary(lease)}`)
}

function renderWho(result) {
  if (result.occupants.length === 0) {
    return [`路径 ${sanitizeText(result.path)} 当前没有占用者`]
  }
  return result.occupants.map((occupant) => {
    const overlaps = occupant.overlaps.map((pair) =>
      `${sanitizeText(pair.path)} ↔ ${sanitizeText(pair.holderPath)}`,
    ).join('、')
    return `[${occupant.state}] ${leaseSummary(occupant)}；重叠：${overlaps}`
  })
}

function renderCheck(result) {
  const count = result.changed.length
  return [`检查通过：${leaseSummary(result.lease)} 覆盖基以来全部提交改动（${count} 个文件）`]
}

function renderClockReset(result) {
  const lines = [
    `已重置最大时间到 ${sanitizeText(result.maxSeenAt)}，` +
      `释放 ${result.affected.length} 个租约`,
  ]
  for (const item of result.affected) {
    const plan = sanitizeText(item.planKey)
    const task = sanitizeText(item.taskKey)
    const holder = sanitizeText(item.holderSession)
    const paths = item.paths.map(sanitizeText).join('、')
    lines.push(`释放 ${plan}/${task}（会话 ${holder}，generation ${item.generation}，路径：${paths}）`)
  }
  return lines
}

const RENDERERS = {
  acquire: renderAcquire,
  update: renderUpdate,
  renew: (result) => [`已续期路径${leaseSummary(result.lease)}`],
  release: renderRelease,
  list: renderList,
  who: renderWho,
  check: renderCheck,
  'clock-reset': renderClockReset,
}

function renderText(result) {
  const render = RENDERERS[result.command]
  return render === undefined ? [] : render(result)
}

function sanitizeJson(value) {
  if (typeof value === 'string') return sanitizeText(value)
  if (Array.isArray(value)) return value.map(sanitizeJson)
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
    return Object.fromEntries(entries.map(([key, item]) => [key, sanitizeJson(item)]))
  }
  return value
}

function writeWarningMessages(result, stderr) {
  for (const warning of result.warnings ?? []) {
    stderr.write(`警告：${sanitizeText(warning.message)}\n`)
  }
  if (result.command === 'check' && result.uncommittedChanges === true) {
    const paths = (result.uncommittedPaths ?? []).map(sanitizeText).join('、')
    stderr.write(
      `提示：工作区有未提交改动（${paths}），check 只检查已提交改动\n`)
  }
}

function writeSuccess(parsed, result, stdout, stderr) {
  writeWarningMessages(result, stderr)
  if (parsed.options.json === true) {
    stdout.write(`${JSON.stringify(sanitizeJson(result), null, 2)}\n`)
    return
  }
  for (const line of renderText(result)) {
    stdout.write(`${sanitizeText(line)}\n`)
  }
}

function errorPayload(error, command) {
  if (error instanceof PathLeaseError) {
    return {
      ok: false, command, code: error.code,
      message: error.message, details: error.details,
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  return {
    ok: false, command, code: 'internal_error',
    message: `内部错误：${message}`, details: null,
  }
}

function handleError(error, parsed, argv, stdout, stderr) {
  const json = argv.includes('--json')
  const command = parsed?.command ?? null
  const payload = errorPayload(error, command)
  const exitCode = error instanceof PathLeaseError ? error.exitCode : 2
  if (json) {
    stdout.write(`${JSON.stringify(sanitizeJson(payload), null, 2)}\n`)
  } else {
    stderr.write(`路径租约：${sanitizeText(payload.message)}\n`)
  }
  return exitCode
}

export async function runCli(argv, options = {}) {
  const stdout = options.stdout ?? process.stdout
  const stderr = options.stderr ?? process.stderr
  let parsed = null
  try {
    assertNodeVersion()
    parsed = parseArgv(argv)
    if (parsed.command === 'help') {
      stdout.write(USAGE)
      return 0
    }
    const result = await execute(parsed, options)
    writeSuccess(parsed, result, stdout, stderr)
    return 0
  } catch (error) {
    return handleError(error, parsed, argv, stdout, stderr)
  }
}

function invokedRealPath() {
  if (process.argv[1] === undefined) return ''
  try {
    return realpathSync(resolve(process.argv[1]))
  } catch {
    return resolve(process.argv[1])
  }
}

if (invokedRealPath() === fileURLToPath(import.meta.url)) {
  const code = await runCli(process.argv.slice(2))
  process.exitCode = code
}
