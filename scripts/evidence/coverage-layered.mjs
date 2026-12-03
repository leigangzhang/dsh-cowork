#!/usr/bin/env node
/**
 * Layered coverage evidence: run both lanes against one artifact identity.
 *
 * Usage:
 *   npm run test:coverage:layered -- --base <verified-base>
 *
 * The unit lane runs every test file in its own process. The browser lane packs
 * the current `lib/`, boots a temporary DSH host, drives Chromium, and maps the
 * served combo source map back to client sources. Both lanes receive the same
 * gate artifact (HEAD, base, binary diff SHA-256, porcelain) and write it into
 * their sidecars. The merge step then reads those sidecars, refuses a missing or
 * mismatched identity, applies the layered gate, and writes
 * `coverage/layered.json`; `npm run coverage:merge` runs the same merge over
 * reports another run produced.
 *
 * The browser lane is strict here: a missing `dsh`, Chromium, or Playwright is a
 * failure, never a skip that could be mistaken for a green layered gate.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { collectGateArtifact } from '../review/gate-artifact.mjs'
import { runScript, failureTail } from './cli-support.mjs'
import { buildLayeredReport, mergeCoverage, printLayeredSummary, writeLayeredReport } from './coverage-merge.mjs'
import { runCoverageCheck } from './coverage-check.mjs'
import { REPO_ROOT, resolveJobs, runUnitCoverage } from './test-coverage.mjs'

const BROWSER_TIMEOUT_MS = 15 * 60_000
const MAX_BUFFER = 64 * 1024 * 1024
const BUILD_TIMEOUT_MS = 5 * 60_000

function requireBase(values) {
  if (values.base === undefined || values.base.trim() === '') {
    throw new Error('missing required --base <verified-base>')
  }
  return values.base
}

/** Rebuild `lib/` so the browser lane measures the current source, not a stale artifact. */
function runBuild() {
  const result = spawnSync('bash', ['scripts/build/build.sh'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: BUILD_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER,
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`build failed (exit ${String(result.status)})\n${failureTail(result, 30)}`)
  }
}

function runBrowserLane(artifact) {
  const result = spawnSync(process.execPath, ['scripts/evidence/browser-panel.mjs'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: BROWSER_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER,
    env: {
      ...process.env,
      DSH_BROWSER_STRICT: '1',
      COVERAGE_GATE_ARTIFACT: JSON.stringify(artifact),
    },
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`browser lane failed (exit ${String(result.status)})\n${failureTail(result, 40)}`)
  }
}

function readBrowserClient() {
  try {
    return JSON.parse(readFileSync(resolve(REPO_ROOT, 'coverage/client.json'), 'utf8'))
  } catch {
    return null
  }
}

/** Report and fail when the unit gate itself is red; the browser cost is not paid. */
async function runUnitGate(artifact) {
  const unit = await runUnitCoverage({ cwd: REPO_ROOT, gateArtifact: artifact, jobs: resolveJobs() })
  const check = runCoverageCheck({ cwd: REPO_ROOT })
  if (check.ok) return { unit, check }
  const report = buildLayeredReport({ artifact, unitMeta: unit.meta, browserClient: null, check })
  writeLayeredReport(REPO_ROOT, report)
  printLayeredSummary(report)
  for (const failure of check.failures) console.error(`coverage: ${failure}`)
  throw new Error(`unit coverage gate failed (${String(check.failures.length)} findings)`)
}

/** Run the browser lane and keep its client report, or fail with the partial report written. */
function runBrowserGate(artifact, unit, unitCheck) {
  try {
    runBrowserLane(artifact)
    return readBrowserClient()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const check = { ok: false, files: unitCheck.files, failures: [`browser lane failed: ${message}`], browser: null }
    const report = buildLayeredReport({ artifact, unitMeta: unit.meta, browserClient: null, check })
    writeLayeredReport(REPO_ROOT, report)
    printLayeredSummary(report)
    for (const failure of check.failures) console.error(`coverage: ${failure}`)
    throw error
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      base: { type: 'string' },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  if (values.help) {
    console.log('usage: npm run test:coverage:layered -- --base <verified-base>')
    return
  }
  const artifact = collectGateArtifact(['--base', requireBase(values)], REPO_ROOT)
  process.env.COVERAGE_GATE_ARTIFACT = JSON.stringify(artifact)
  runBuild()
  const unitGate = await runUnitGate(artifact)
  runBrowserGate(artifact, unitGate.unit, unitGate.check)
  const merged = mergeCoverage({ cwd: REPO_ROOT, expectedArtifact: artifact })
  for (const failure of merged.failures) console.error(`coverage: ${failure}`)
  if (!merged.ok) process.exitCode = 1
}

runScript(import.meta.url, main, 'coverage-layered')
