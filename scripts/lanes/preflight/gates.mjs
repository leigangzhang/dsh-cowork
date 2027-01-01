import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readCoverage } from '../../../tools/gates/coverage-bundle.mjs'
import { LEDGER_HOME, ledgerStructureProblems } from '../../../tools/gates/ledger.mjs'
import { runChild } from './process.mjs'

const DIAGNOSTIC = /not ok|\bFAIL\b|fallow-gate|CRAP|error|over \d+|budget/i
const HEALTH = ['tools/code-health/fallow-health.mjs', '--baseline', 'tools/fallow-health-baseline.json']
const AUDIT_FLAGS = ['--worsened', 'error', '--dupes-baseline', 'tools/fallow-dupes-baseline.json']
export const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))
const sha256 = (data) => createHash('sha256').update(data).digest('hex')

export function ledgerRows(mode, ledger) {
  const rows = (ledger?.gates ?? []).map(({ id, state, skipReason }) => ({
    id, status: { passed: 'PASS', failed: 'FAIL', cancelled: 'FAIL' }[state] ?? '未验证',
    detail: skipReason === 'no change scope (base equals HEAD)'
      ? `${skipReason}，先提交改动或传 --base <改动前提交>`
      : skipReason,
  }))
  const missingUnit = mode === 'unit' && !rows.some(({ id }) => id === 'test-unit')
  if (!rows.length || missingUnit) rows.push({ id: mode, status: '未验证', detail: '本次 ledger 缺少门禁结果' })
  return rows
}

function freshLedger(ctx, mode, log) {
  const runId = new RegExp(`^gates ${mode}: .* \\(run ([\\w-]+)\\)$`, 'm')
    .exec(readFileSync(log, 'utf8'))?.[1]
  if (!runId) return null
  const ledger = readJson(join(ctx.cwd, ...LEDGER_HOME, `${runId}.json`))
  if (ledgerStructureProblems(ledger).length) return null
  return matchesLedger(ledger, { ctx, runId, mode }) ? ledger : null
}

function matchesLedger(ledger, { ctx, runId, mode }) {
  return ledger.runId === runId && ledger.mode === mode
    && ledger.identity?.headSha === ctx.head && ledger.identity?.baseSha === ctx.base
}

export function coverageOwner(meta, gate, { head, runId, files, digest }) {
  const offset = Date.parse(meta.startedAt) - Date.parse(gate.startedAt)
  const remaining = Date.parse(gate.finishedAt) - Date.parse(meta.startedAt)
  if (!(offset >= 0 && offset <= 30_000)) return null
  if (!(meta.durationMs >= 0 && meta.durationMs <= remaining)) return null
  if (meta.artifact?.head !== head || meta.istanbul?.files !== files) return null
  return bindingOwner(meta, runId, digest)
}

function bindingOwner(meta, runId, digest) {
  if (!Object.hasOwn(meta, 'gateRun') && !Object.hasOwn(meta.istanbul, 'sha256')) return 'historical'
  if (meta.gateRun === runId && meta.istanbul.sha256 === digest) return 'run'
  return null
}

function coverageSnapshot(ctx, ledger) {
  const gate = ledger?.gates.find(({ id }) => id === 'test-unit')
  if (!gate?.startedAt) throw new Error('unit 未产出本次覆盖率')
  if (gate.state !== 'passed' || gate.coverageRef?.runId !== ledger.runId) throw new Error('unit 未产出本次覆盖率')
  const { files } = readCoverage(ctx.cwd, gate.coverageRef)
  const before = files['unit.json']
  const snapshot = join(ctx.temp, 'coverage-final.json')
  writeFileSync(join(ctx.temp, 'unit.lcov'), files['unit.lcov'])
  writeFileSync(snapshot, files['istanbul/coverage-final.json'])
  const evidence = snapshotEvidence(snapshot, files['istanbul/coverage-final.json'])
  const owner = coverageOwner(JSON.parse(before), gate, { head: ctx.head, runId: ledger.runId, ...evidence })
  if (!owner) throw new Error('覆盖率无法绑定到本次 unit')
  if (owner === 'historical') console.log('旧版覆盖率报告，归属按时间窗判断')
  writeFileSync(join(ctx.temp, 'unit.json'), before)
  return snapshot
}

function snapshotEvidence(snapshot, istanbul) {
  const digest = sha256(readFileSync(snapshot))
  if (sha256(istanbul) !== digest) {
    throw new Error('复制时覆盖率发生变化')
  }
  const coverage = readJson(snapshot)
  if (coverage === null || Array.isArray(coverage) || typeof coverage !== 'object') {
    throw new Error('无效的 Istanbul 覆盖率')
  }
  return { digest, files: Object.keys(coverage).length }
}

function showFailures(log) {
  if (!existsSync(log)) {
    console.log(`日志缺失 ${log}`)
    return
  }
  const lines = readFileSync(log, 'utf8').split('\n').filter((line) => !line.includes('<launching>'))
  const matches = lines.filter((line) => DIAGNOSTIC.test(line))
  for (const line of (matches.length ? matches : lines).slice(-35)) console.log(line)
  console.log(`日志 ${log}`)
}

async function gateMode(ctx, mode, env) {
  const log = join(ctx.logs, `${mode}.log`)
  await runChild(ctx, ['tools/gates/cli.mjs', mode, '--base', ctx.base, '--no-fail-fast', '--no-reuse'],
    { log, runner: true, env })
  let ledger = null
  if (!ctx.signal.aborted) {
    try {
      ledger = freshLedger(ctx, mode, log)
    } catch (error) {
      console.error(`${log}: ${error.message}`)
    }
  }
  for (const row of ledgerRows(mode, ledger)) {
    ctx.rows.push(row)
    if (row.status === 'FAIL') showFailures(join(ctx.cwd, ...LEDGER_HOME, ledger.runId, `${row.id}.log`))
  }
  if (!ledger) showFailures(log)
  return ledger
}

export async function healthStep(ctx, id, args, env = ctx.env) {
  const result = await runChild(ctx, args, { log: join(ctx.logs, `${id}.log`), env })
  const passed = result.code === 0 && !ctx.signal.aborted
  ctx.rows.push({ id, status: passed ? 'PASS' : 'FAIL', detail: result.log })
  if (!passed && !ctx.signal.aborted) showFailures(result.log)
  return result
}

export function codeHealth(ctx, coverage) {
  return healthStep(ctx, 'code-health', ['tools/code-health/cli.mjs', '--base', ctx.base, '--coverage', coverage])
}

export function fallowHealth(ctx) {
  return healthStep(ctx, 'fallow-health', HEALTH, {
    ...ctx.env, GITHUB_STEP_SUMMARY: join(ctx.temp, 'fallow-summary.md'),
  })
}

export function fallowAudit(ctx, extra = []) {
  const args = ['node_modules/fallow/bin/fallow', 'audit', ...AUDIT_FLAGS, '--base', ctx.base, '--format', 'json', ...extra]
  return runChild(ctx, args, { log: join(ctx.logs, extra.length ? 'code-health-audit.json' : 'check-code-health-estimate.log'), separateStderr: true })
}

async function estimate(ctx) {
  const { log } = await fallowAudit(ctx)
  ctx.rows.push({ id: 'code-health', status: '估算', detail: log })
  try {
    const report = readJson(log)
    if (report.error) throw new Error(report.message)
    for (const item of report.complexity?.findings ?? []) {
      console.log(`估算 ${item.name} ${item.path}:${item.line} CC=${item.cyclomatic} CRAP=${item.crap}`)
    }
  } catch (error) {
    console.error(`无法读取估算报告 ${log}: ${error.message}`)
  }
}

async function measuredHealth(ctx, ledger) {
  let coverage
  try {
    coverage = coverageSnapshot(ctx, ledger)
  } catch (error) {
    const detail = `${error.message}，可能有别的 unit 在同一 worktree 运行`
    ctx.rows.push({ id: 'code-health', status: '未验证', detail })
    await estimate(ctx)
    return
  }
  if (ledger.gates.some(({ state }) => state !== 'passed')) console.log('unit 有失败，覆盖率可能不全')
  await codeHealth(ctx, coverage)
}

export async function fullPreflight(ctx) {
  await gateMode(ctx, 'static', { ...ctx.env, HOME: join(ctx.temp, 'home') })
  if (ctx.signal.aborted) return
  if (ctx.docsOnly) {
    console.log('CI 同样跳过（docs-only）：unit、code-health、fallow-health')
    return
  }
  console.log('本地按 CODE_HEALTH=on 执行')
  const unit = await gateMode(ctx, 'unit', ctx.env)
  if (ctx.signal.aborted) return
  await measuredHealth(ctx, unit)
  if (ctx.signal.aborted) return
  if (ctx.rows.some(({ status }) => status === 'FAIL' || status === '未验证')) {
    console.log('预检继续运行 fallow-health，即使 CI 的前置检查失败')
  }
  await fallowHealth(ctx)
}
