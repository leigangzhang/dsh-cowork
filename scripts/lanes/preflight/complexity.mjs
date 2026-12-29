import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { sourceFilesIn, validateOwnershipMap } from '../../lib/coverage-owners.mjs'
import { candidateTests } from '../mutation/project.mjs'
import { childTestEnvironment, testFilesIn, unitCoverageArgs } from '../test-coverage.mjs'
import { codeHealth, fallowAudit, fallowHealth, healthStep, readJson } from './gates.mjs'

const CODE = /\.(?:mjs|cjs|js|tsx?|jsx)$/u
const COVERAGE_HINT = '覆盖无法证明，请跑完整预检'
const THRESHOLDS = {
  CC: 'max_cyclomatic_threshold', 认知: 'max_cognitive_threshold',
  行数: 'max_unit_size_threshold', CRAP: 'max_crap_threshold',
}

export function selectTests(root, files, tests) {
  return candidateTests({ root, sourceFiles: files, testFiles: tests })
}

export function missingTests(selection, owners) {
  return Object.entries(selection).filter(([, tests]) => tests.length === 0).map(([id]) => ({
    id, status: owners.get(id)?.lane === 'unit' ? 'FAIL' : '提示', detail: COVERAGE_HINT,
  }))
}

function owningFiles(cwd) {
  const map = readJson(join(cwd, 'tools/coverage-map.json'))
  const { byPath } = validateOwnershipMap(map, sourceFilesIn(cwd), { cwd })
  return byPath
}

function executed(finding, coverage, cwd) {
  const entry = coverage[finding.path] ?? coverage[resolve(cwd, finding.path)]
  return Object.entries(entry?.fnMap ?? {}).some(([id, range]) =>
    range.decl.start.line === finding.line && entry.f[id] > 0)
}

export function findingTip(finding, coverage, cwd = process.cwd()) {
  if (finding.exceeded !== 'crap') return '拆小函数或用查表代替分支'
  if (!executed(finding, coverage, cwd)) return '覆盖不足，先跑完整预检确认'
  return '补覆盖未执行的分支，或降低复杂度'
}

function thresholds(summary) {
  return Object.entries(THRESHOLDS)
    .filter(([, field]) => Number.isFinite(summary?.[field]))
    .map(([label, field]) => `${label}≤${summary[field]}`).join(' ')
}

function showFinding(finding, coverage, cwd, limits) {
  const where = `${finding.path}:${finding.line}`
  const metrics = `CC=${finding.cyclomatic} CRAP=${finding.crap} 认知=${finding.cognitive} 行数=${finding.line_count}`
  console.log(`${finding.name} | ${where} | ${metrics} | ${limits} | ${findingTip(finding, coverage, cwd)}`)
}

function showAuditFindings(ctx, { audit, decision, coverage }) {
  const report = readJson(audit.log)
  const judged = readFileSync(decision.log, 'utf8')
  const findings = report.complexity?.findings ?? []
  for (const finding of findings) {
    const label = `${finding.path}:${finding.line} ${finding.name}`
    if (ctx.paths.includes(finding.path) && judged.includes(label)) {
      showFinding(finding, coverage, ctx.cwd, thresholds(report.complexity?.summary ?? report.summary))
    }
  }
}

async function quickCoverage(ctx, tests) {
  if (!tests.length) return null
  const lcov = join(ctx.temp, 'quick.lcov')
  const coverage = join(ctx.temp, 'quick-coverage.json')
  const [first, ...rest] = tests
  const args = [...unitCoverageArgs(first, lcov), ...rest]
  console.log(`运行 ${tests.length} 个相关测试文件`)
  const unit = await healthStep(ctx, '相关测试', args, childTestEnvironment(ctx.env))
  if (unit.code !== 0 || ctx.signal.aborted) return null
  const converted = await healthStep(ctx, '快速覆盖率', [
    'scripts/lib/coverage-istanbul.mjs', '--input', lcov, '--output', coverage,
  ])
  if (converted.code !== 0) return null
  if (Object.keys(readJson(coverage)).length === 0) {
    ctx.rows.push({ id: '快速覆盖率', status: '未验证', detail: COVERAGE_HINT })
    return null
  }
  return coverage
}

async function quickHealth(ctx, coverage) {
  if (!coverage) {
    ctx.rows.push({ id: 'code-health', status: '提示', detail: COVERAGE_HINT })
    return
  }
  const decision = await codeHealth(ctx, coverage)
  if (decision.code !== 0 && !ctx.signal.aborted) {
    const audit = await fallowAudit(ctx, ['--coverage', coverage])
    if (!ctx.signal.aborted && audit.code <= 1) {
      showAuditFindings(ctx, { audit, decision, coverage: readJson(coverage) })
    }
  }
}

function showHealthTips(ctx, health, coveragePath) {
  const coverage = coveragePath ? readJson(coveragePath) : {}
  for (const line of readFileSync(health.log, 'utf8').split('\n')) {
    const match = /^  ✗ (.+):(\d+) (.+?) \[.*?\].* exceeded=(\w+)/u.exec(line)
    if (!match) continue
    const [, path, lineNumber, name, exceeded] = match
    if (ctx.paths.includes(path)) {
      console.log(`${name} | ${findingTip({ path, line: Number(lineNumber), exceeded }, coverage, ctx.cwd)}`)
    }
  }
}

export async function complexityPreflight(ctx) {
  console.log('快速诊断：覆盖率只来自相关测试，CI 以完整预检的口径为准')
  const files = ctx.paths.filter((file) => CODE.test(file) && existsSync(join(ctx.cwd, file)))
  if (files.length === 0) {
    console.log('不适用：没有代码改动')
    return
  }
  const selection = selectTests(ctx.cwd, files, testFilesIn(join(ctx.cwd, 'tests')))
  ctx.rows.push(...missingTests(selection, owningFiles(ctx.cwd)))
  const tests = [...new Set(Object.values(selection).flat())]
  const coverage = await quickCoverage(ctx, tests)
  if (!ctx.signal.aborted) await quickHealth(ctx, coverage)
  if (!ctx.signal.aborted) {
    const health = await fallowHealth(ctx)
    if (health.code !== 0 && !ctx.signal.aborted) showHealthTips(ctx, health, coverage)
  }
}
