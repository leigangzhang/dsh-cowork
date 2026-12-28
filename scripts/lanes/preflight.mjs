#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { classifyPaths } from '../ci/classify-change.mjs'
import { collectChangeScope } from '../review/change-scope.mjs'
import { runScript } from '../lib/cli-support.mjs'
import { complexityPreflight } from './preflight/complexity.mjs'
import { fullPreflight } from './preflight/gates.mjs'

const MINUTE = 60_000
const MODES = {
  full: { timeout: 20 * MINUTE, target: 6 * MINUTE },
  complexity: { timeout: 5 * MINUTE, target: MINUTE },
}
const TASK_BRANCH = /^task\/([A-Z]+)-\d+-/u
const SIGNAL_CODES = { SIGINT: 130, SIGTERM: 143 }
const HELP = 'usage: npm run dev:preflight -- [--base <ref>] [--complexity] [--timeout <ms>]'

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

export function parseOptions(args) {
  const { values } = parseArgs({ args, options: {
    base: { type: 'string' }, complexity: { type: 'boolean' },
    timeout: { type: 'string' }, help: { type: 'boolean' },
  } })
  const mode = values.complexity ? 'complexity' : 'full'
  const timeout = values.timeout === undefined ? MODES[mode].timeout : Number(values.timeout)
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2 ** 31 - 1) {
    throw new Error('--timeout 需要合法的正整数毫秒值')
  }
  if (values.base?.trim() === '') throw new Error('--base 需要 Git 引用')
  return { ...values, mode, timeout }
}

export function targetRef(branch, refs) {
  const key = TASK_BRANCH.exec(branch)?.[1]
  if (!key) return 'origin/main'
  const candidates = refs.filter((name) => name.startsWith(`origin/plan/${key}-`))
  if (candidates.length === 1) return candidates[0]
  throw new Error(`找不到唯一的 Plan 分支（候选：${candidates.join(', ') || '无'}），请传 --base <ref>`)
}

function preflightScope(cwd, options) {
  const ref = options.base ?? targetRef(
    git(cwd, 'branch', '--show-current'),
    git(cwd, 'for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin/plan').split('\n'),
  )
  const scope = collectChangeScope(['--base', ref], cwd)
  const { baseSha: tip, headSha: head, mergeBaseSha: base } = scope.resolved
  const ahead = Number(git(cwd, 'rev-list', '--count', `${base}..${tip}`))
  const { paths, docsOnly } = classifyPaths(Object.values(scope.paths).flat())
  console.log(`base ref=${ref} base=${base} head=${head} target tip=${tip} ahead=${ahead}`)
  if (ahead > 0) console.log(`目标分支领先 ${ahead} 个提交，CI 检查的是合并后的代码，结果只对当前 HEAD 有效`)
  if (scope.paths.staged.length + scope.paths.unstaged.length + scope.paths.untracked.length > 0) {
    console.log('工作区有未提交改动，CI 不包含这些改动')
  }
  return { cwd: scope.repositoryRoot, base, head, paths, docsOnly }
}

function createContext(scope, temp, signal) {
  const logs = mkdtempSync(join(scope.cwd, '.dsh-cowork', 'gates', 'preflight-'))
  const env = {
    ...process.env, TMPDIR: join(temp, 'tmp'), DSH_HOME: join(temp, 'dsh-home'),
    BASE_SHA: scope.base, HEAD_SHA: scope.head,
  }
  delete env.GITHUB_STEP_SUMMARY
  delete env.DSH_SUMMARY_DIR
  delete env.DSH_JOB_SUMMARY_EXTERNAL
  for (const dir of [env.TMPDIR, env.DSH_HOME, join(temp, 'home')]) mkdirSync(dir)
  return { ...scope, env, logs, temp, signal, rows: [] }
}

function summarize(ctx, options, started) {
  console.log('\n检查 | 结果 | 说明')
  for (const { id, status, detail } of ctx.rows) console.log(`${id} | ${status} | ${detail ?? ''}`)
  const duration = Date.now() - started
  if (duration > MODES[options.mode].target) console.log(`超过耗时目标：${(duration / 1000).toFixed(1)} 秒`)
  if (ctx.signal.reason === 'timeout') console.log('预检超时')
  if (ctx.retainTemp) return 1
  if (ctx.signal.aborted) return SIGNAL_CODES[ctx.signal.reason] ?? 1
  return Number(ctx.rows.some(({ status }) => status === 'FAIL' || status === '未验证'))
}

async function runWithSignals(scope, options, execute) {
  const started = Date.now()
  const controller = new AbortController()
  const interrupt = () => controller.abort('SIGINT')
  const terminate = () => controller.abort('SIGTERM')
  const timer = setTimeout(() => controller.abort('timeout'), options.timeout)
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', terminate)
  let temp
  let ctx
  try {
    temp = mkdtempSync('/tmp/hn8-preflight-')
    mkdirSync(join(scope.cwd, '.dsh-cowork', 'gates'), { recursive: true })
    ctx = createContext(scope, temp, controller.signal)
    await execute(ctx)
    return summarize(ctx, options, started)
  } catch (error) {
    console.error(`预检失败：${error.message}`)
    return 1
  } finally {
    clearTimeout(timer)
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', terminate)
    if (temp && !ctx?.retainTemp) rmSync(temp, { recursive: true, force: true })
  }
}

async function main() {
  let options
  let scope
  try {
    options = parseOptions(process.argv.slice(2))
    if (options.help) {
      console.log(HELP)
      return
    }
    scope = preflightScope(process.cwd(), options)
  } catch (error) {
    console.error(error.message)
    return 2
  }
  const code = await runWithSignals(scope, options, options.complexity ? complexityPreflight : fullPreflight)
  if (!options.complexity || code !== 0) {
    console.log(`整体：${code === 0 ? '通过' : '未通过'}。heavy 未覆盖（browser、e2e、host-smoke 等）。`)
  }
  return code
}

runScript(import.meta.url, async () => { process.exitCode = await main() }, 'preflight')
