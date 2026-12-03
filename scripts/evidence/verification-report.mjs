#!/usr/bin/env node
/**
 * Generate and verify the release evidence.
 *
 * `--record` runs the evidence lanes and writes
 * `tests/acceptance/evidence/release.json`: the identity, commands, every
 * passing check's measured row and negative control, the live evaluation and
 * budget sections, every reproduction's result, and the summary recomputed from
 * those rows. It requires a clean
 * worktree and a working `dsh`, rebuilds `lib/` in the release build mode
 * (`DSH_COWORK_SOURCEMAP=0`) so the recorded tarball digest is the one the
 * release workflow reproduces, and never records a red lane.
 *
 * `--verify` applies the full contract in `tools/invariant-evidence.mjs`:
 * structure and exact references, then freshness (recorded HEAD is an ancestor
 * of HEAD, only evidence-only paths changed after it, the worktree diff,
 * catalog, and packed tarball still match). `npm run check` runs only the
 * structure part.
 *
 * Usage:
 *   node scripts/evidence/verification-report.mjs --record [--out <path>]
 *   node scripts/evidence/verification-report.mjs --verify
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { evidenceSummary, releaseEvidenceProblems } from '../../tools/invariant-evidence.mjs'
import { run, writeJsonFile } from '../../tests/acceptance/support/cli.mjs'
import { catalogSha256 } from '../../tests/e2e/support/catalog.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const EVIDENCE_PATH = 'tests/acceptance/evidence/release.json'
const REPORT_COMMAND = 'npm run evidence:record'

/**
 * Read one repository JSON file.
 *
 * @param {string} rel Repo-relative path.
 * @returns {unknown} Parsed JSON.
 */
function readJson(rel) {
  return JSON.parse(readFileSync(join(root, rel), 'utf8'))
}

/** SHA-256 of bytes. */
function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Run a command and fail with its output when it exits non-zero.
 *
 * @param {string} command Executable.
 * @param {string[]} args Arguments.
 * @param {string} label What the command proves.
 * @returns {{ command: string, exitCode: number, startedAt: string, finishedAt: string }} Command record.
 */
function runOrFail(command, args, label, options = {}) {
  const outcome = run(command, args, { timeoutMs: 900_000, maxBuffer: 128 * 1024 * 1024, ...options })
  if (outcome.exitCode !== 0) {
    throw new Error(`${label} failed (exit ${String(outcome.exitCode)}):\n${outcome.output.slice(-4000)}`)
  }
  return { command: outcome.command, exitCode: outcome.exitCode, startedAt: outcome.startedAt, finishedAt: outcome.finishedAt }
}

/**
 * Git output, failing when the command fails.
 *
 * @param {string[]} args Git arguments.
 * @returns {string} Trimmed stdout.
 */
function git(args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${String(result.stderr).trim()}`)
  return result.stdout
}

/** The SHA-256 of the current worktree diff against HEAD. */
function worktreeDiffSha256() {
  const diff = spawnSync('git', ['-C', root, 'diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD'], { maxBuffer: 64 * 1024 * 1024 })
  if (diff.status !== 0) throw new Error(`git diff HEAD failed with ${String(diff.status)}`)
  return sha256(diff.stdout)
}

/** The current repository porcelain lines. */
function porcelain() {
  return git(['status', '--porcelain', '--untracked-files=all']).split('\n').filter((line) => line !== '')
}

/** The current HEAD. */
function headSha() {
  return git(['rev-parse', 'HEAD']).trim()
}

/**
 * The base commit the evidence is compared against: `origin/main` when
 * resolvable, otherwise null. It is informational; freshness binds HEAD.
 *
 * @returns {string | null} Full commit SHA or null.
 */
function baseSha() {
  const result = spawnSync('git', ['-C', root, 'rev-parse', '--verify', '--quiet', 'origin/main'], { encoding: 'utf8' })
  return result.status === 0 ? result.stdout.trim() : null
}

/**
 * Pack the current tree and return the tarball digest.
 *
 * @returns {{ artifactSha256: string, tarball: string }} Packed artifact identity.
 */
function packArtifact() {
  assertBuilt()
  const directory = mkdtempSync(join(tmpdir(), 'cowork-pack-'))
  try {
    const name = packTarball(directory)
    return { artifactSha256: sha256(readFileSync(join(directory, name))), tarball: name }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/**
 * Fail before packing when the local build output is missing.
 *
 * @returns {void}
 */
function assertBuilt() {
  for (const path of ['lib/index.js', 'lib/client.js']) {
    if (!existsSync(join(root, path))) throw new Error(`${path} is missing; run \`npm run build\` before recording evidence`)
  }
}

/**
 * Pack the current tree into `directory` and return the tarball name.
 *
 * @param {string} directory Pack destination, also the private npm cache.
 * @returns {string} Tarball file name.
 */
function packTarball(directory) {
  const result = spawnSync('npm', [
    'pack',
    '--ignore-scripts',
    '--cache',
    join(directory, 'cache'),
    '--pack-destination',
    directory,
  ], {
    cwd: root,
    encoding: 'utf8',
    timeout: 300_000,
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.status !== 0) throw new Error(`npm pack failed: ${String(result.stderr).slice(-2000)}`)
  return tarballName(result.stdout)
}

/**
 * The tarball name npm printed last.
 *
 * @param {string} stdout `npm pack` output.
 * @returns {string} Tarball file name.
 */
function tarballName(stdout) {
  const name = stdout.trim().split('\n').filter(Boolean).pop()
  if (name === undefined) throw new Error('npm pack printed no tarball name')
  return name
}

/**
 * The installed DSH version.
 *
 * @returns {string} `dsh --version` output.
 */
function dshVersion() {
  const command = process.env.DSH_BIN ?? 'dsh'
  const result = spawnSync(command, ['--version'], { encoding: 'utf8', timeout: 15_000 })
  if (result.status !== 0) throw new Error(`'${command} --version' is unavailable; release evidence needs a tested host`)
  return result.stdout.trim()
}

/**
 * Split one unit evidence reference into its file and test name.
 *
 * @param {string} ref `<file>#<test name>` reference.
 * @returns {{ file: string, name: string }} Its parts.
 */
function unitRefParts(ref) {
  const hash = ref.indexOf('#')
  return { file: ref.slice(0, hash), name: ref.slice(hash + 1) }
}

/**
 * The node:test evidence references grouped by test file; the unit and seam
 * lanes run the same way, so they share one measured run per file.
 *
 * @param {Array<{ invariant: object, check: object }>} passing Catalog passing checks.
 * @returns {Map<string, Array<{ id: string, name: string, lane: string }>>} Entries by file.
 */
function unitRefsByFile(passing) {
  const byFile = new Map()
  const rows = passing.filter((row) => row.check.lane === 'unit' || row.check.lane === 'seam')
  for (const row of rows) {
    for (const ref of row.check.evidence) {
      const { file, name } = unitRefParts(ref)
      if (!byFile.has(file)) byFile.set(file, [])
      byFile.get(file).push({ id: row.check.id, name, lane: row.check.lane })
    }
  }
  return byFile
}

/**
 * The pass/fail status of every top-level test in a TAP stream.
 *
 * @param {string} output Child output.
 * @returns {Map<string, boolean>} Test name to status.
 */
function tapStatuses(output) {
  const status = new Map()
  for (const line of output.split('\n')) {
    const match = /^(not ok|ok) \d+ - (.+)$/.exec(line)
    if (match !== null) status.set(match[2], match[1] === 'ok')
  }
  return status
}

/**
 * Run one unit evidence file and map its cited tests.
 *
 * @param {string} file Test file.
 * @param {Array<{ id: string, name: string, lane: string }>} entries Cited tests.
 * @returns {{ command: object, rows: Array<{ id: string, row: object }> }} Command record and measured rows.
 */
function runUnitFile(file, entries) {
  const outcome = run('node', ['--test', '--test-reporter=tap', file])
  if (outcome.exitCode !== 0) {
    throw new Error(`test evidence ${file} failed (exit ${String(outcome.exitCode)}):
${outcome.output.slice(-4000)}`)
  }
  const status = tapStatuses(outcome.output)
  const rows = entries.map((entry) => {
    const passed = status.get(entry.name)
    if (passed === undefined) throw new Error(`test evidence ${file} did not run ${JSON.stringify(entry.name)}`)
    return { id: entry.id, row: { passed, evidence: `${file}#${entry.name} ran in the measured ${entry.lane} lane` } }
  })
  return {
    command: { command: outcome.command, exitCode: outcome.exitCode, startedAt: outcome.startedAt, finishedAt: outcome.finishedAt },
    rows,
  }
}

/**
 * Run the unit evidence files and map every cited test to its result.
 *
 * @param {Array<{ invariant: object, check: object }>} passing Catalog passing checks.
 * @returns {{ results: Map<string, { passed: boolean, evidence: string }>, commands: object[] }} Results and commands.
 */
function unitEvidence(passing) {
  const results = new Map()
  const commands = []
  for (const [file, entries] of unitRefsByFile(passing)) {
    const measured = runUnitFile(file, entries)
    commands.push(measured.command)
    for (const { id, row } of measured.rows) results.set(id, row)
  }
  return { results, commands }
}

/**
 * The scenario a named keyless evidence reference selects.
 *
 * @param {string} checkId Owning check id for messages.
 * @param {string} ref `e2e:<scenario>#<check>` reference.
 * @returns {{ scenario: string, check: string }} Its parts.
 */
function e2eRefParts(checkId, ref) {
  const parsed = /^e2e:([^#]+)#(.+)$/.exec(ref)
  if (parsed === null) throw new Error(`${checkId}: evidence ${ref} is not an exact E2E reference`)
  return { scenario: parsed[1], check: parsed[2] }
}

/**
 * The measured rows of one keyless scenario's cited checks.
 *
 * @param {string} checkId Owning check id.
 * @param {object[]} refs Reported evidence refs.
 * @param {Map<string, object>} byScenario Scenario results by id.
 * @returns {Array<{ id: string, row: object }>} Measured rows.
 */
function e2eRowsForCheck(checkId, refs, byScenario) {
  return refs.map((ref) => {
    const { scenario, check } = e2eRefParts(checkId, ref)
    const result = byScenario.get(scenario)
    if (result === undefined) throw new Error(`${checkId}: scenario ${scenario} did not run`)
    const recorded = result.checks.find((entry) => entry.name === check)
    if (recorded === undefined) throw new Error(`${checkId}: scenario ${scenario} recorded no check named ${JSON.stringify(check)}`)
    if (!recorded.passed) throw new Error(`${checkId}: keyless check ${ref} failed: ${String(recorded.detail)}`)
    return { id: checkId, row: { passed: true, evidence: `${ref} passed in the measured keyless lane` } }
  })
}

/**
 * The keyless E2E run that measured the passing e2e checks.
 *
 * @param {Array<{ invariant: object, check: object }>} passing Catalog passing checks.
 * @returns {{ results: Map<string, { passed: boolean, evidence: string }>, commands: object[] }} Results and commands.
 */
function e2eEvidence(passing) {
  const e2eRows = passing.filter((row) => row.check.lane === 'keyless-e2e')
  if (e2eRows.length === 0) return { results: new Map(), commands: [] }
  const directory = mkdtempSync(join(tmpdir(), 'cowork-evidence-e2e-'))
  try {
    const outPath = join(directory, 'run.json')
    const command = runOrFail('node', ['scripts/evidence/e2e.mjs', '--out', outPath], 'the keyless E2E lane')
    const summary = JSON.parse(readFileSync(outPath, 'utf8'))
    const byScenario = new Map(summary.scenarios.map((scenario) => [scenario.id, scenario]))
    const results = new Map()
    for (const row of e2eRows) {
      for (const { id, row: measured } of e2eRowsForCheck(row.check.id, row.check.evidence, byScenario)) {
        results.set(id, measured)
      }
    }
    return { results, commands: [command] }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/**
 * The scenario a named browser evidence reference selects.
 *
 * @param {string} checkId Owning check id for messages.
 * @param {string} ref `browser:<scenario>#<check>` reference.
 * @returns {{ scenario: string, check: string }} Its parts.
 */
function browserRefParts(checkId, ref) {
  const parsed = /^browser:([^#]+)#(.+)$/.exec(ref)
  if (parsed === null) throw new Error(`${checkId}: evidence ${ref} is not an exact browser reference`)
  return { scenario: parsed[1], check: parsed[2] }
}

/**
 * The measured rows of one browser scenario's cited checks.
 *
 * @param {string} checkId Owning check id.
 * @param {string[]} refs Reported evidence refs.
 * @param {Map<string, object>} byScenario Scenario results by id.
 * @returns {Array<{ id: string, row: object }>} Measured rows.
 */
function browserRowsForCheck(checkId, refs, byScenario) {
  return refs.map((ref) => {
    const { scenario, check } = browserRefParts(checkId, ref)
    const result = byScenario.get(scenario)
    if (result === undefined) throw new Error(`${checkId}: browser scenario ${scenario} did not run`)
    const recorded = result.checks.find((entry) => entry.name === check)
    if (recorded === undefined) throw new Error(`${checkId}: browser scenario ${scenario} recorded no check named ${JSON.stringify(check)}`)
    if (!recorded.passed) throw new Error(`${checkId}: browser check ${ref} failed: ${String(recorded.detail)}`)
    return { id: checkId, row: { passed: true, evidence: `${ref} passed in the measured browser lane` } }
  })
}

/**
 * The browser lane run that measured the passing browser checks.
 *
 * The run file is kept until the reproduction runner has reused it: the
 * browser reproductions cite the same named checks, so a second Chromium run
 * would measure the same behaviour twice.
 *
 * @param {Array<{ invariant: object, check: object }>} passing Catalog passing checks.
 * @returns {{ results: Map<string, { passed: boolean, evidence: string }>, commands: object[], runPath: string | null, cleanup: () => void }} Results, commands, and the reusable run file.
 */
/** Run the browser lane and return its command record and parsed run file. */
function runBrowserMeasurement(outPath) {
  const command = runOrFail('node', ['scripts/evidence/browser-panel.mjs', '--json', outPath], 'the browser lane', { env: { DSH_BROWSER_STRICT: '1' } })
  return { command, summary: JSON.parse(readFileSync(outPath, 'utf8')) }
}

/** Every passing browser check's measured row, keyed by check id. */
function browserRowResults(rows, byScenario) {
  const results = new Map()
  for (const row of rows) {
    for (const { id, row: measured } of browserRowsForCheck(row.check.id, row.check.evidence, byScenario)) results.set(id, measured)
  }
  return results
}

/**
 * The browser lane run that measured the passing browser checks.
 *
 * The run file is kept until the reproduction runner has reused it: the
 * browser reproductions cite the same named checks, so a second Chromium run
 * would measure the same behaviour twice.
 *
 * @param {Array<{ invariant: object, check: object }>} passing Catalog passing checks.
 * @returns {{ results: Map<string, { passed: boolean, evidence: string }>, commands: object[], runPath: string | null, cleanup: () => void }} Results, commands, and the reusable run file.
 */
function browserEvidence(passing) {
  const rows = passing.filter((row) => row.check.lane === 'browser')
  if (rows.length === 0) return { results: new Map(), commands: [], runPath: null, cleanup: () => {} }
  const directory = mkdtempSync(join(tmpdir(), 'cowork-evidence-browser-'))
  const outPath = join(directory, 'run.json')
  try {
    const { command, summary } = runBrowserMeasurement(outPath)
    const byScenario = new Map(summary.scenarios.map((scenario) => [scenario.id, scenario]))
    return { results: browserRowResults(rows, byScenario), commands: [command], runPath: outPath, cleanup: () => rmSync(directory, { recursive: true, force: true }) }
  } catch (error) {
    rmSync(directory, { recursive: true, force: true })
    throw error
  }
}

/**
 * The transcript capture that measured the passing transcript checks.
 *
 * @param {Array<{ invariant: object, check: object }>} passing Catalog passing checks.
 * @returns {{ results: Map<string, { passed: boolean, evidence: string }>, commands: object[] }} Results and commands.
 */
function transcriptEvidence(passing) {
  const rows = passing.filter((row) => row.check.lane === 'transcript')
  if (rows.length === 0) return { results: new Map(), commands: [] }
  const directory = mkdtempSync(join(tmpdir(), 'cowork-evidence-transcripts-'))
  const outPath = join(directory, 'transcripts.json')
  try {
    const command = runOrFail('node', ['scripts/evidence/transcripts.mjs', '--json', outPath], 'the transcript capture')
    const byId = new Map(JSON.parse(readFileSync(outPath, 'utf8')).claims.map((claim) => [claim.id, claim]))
    const results = new Map()
    for (const row of rows) {
      for (const ref of row.check.evidence) results.set(row.check.id, transcriptClaimRow(row.check, ref, byId))
    }
    return { results, commands: [command] }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/**
 * The measured row one transcript evidence reference selects.
 *
 * @param {object} check Owning catalog check.
 * @param {string} ref `transcript:<suite>#<claim>` reference.
 * @param {Map<string, object>} byId Captured claims by id.
 * @returns {{ passed: boolean, evidence: string }} The measured row.
 */
function transcriptClaimRow(check, ref, byId) {
  const parsed = /^transcript:([^#]+)#(.+)$/.exec(ref)
  if (parsed === null) throw new Error(`${check.id}: evidence ${ref} is not an exact transcript reference`)
  const claim = byId.get(`${parsed[1]}#${parsed[2]}`)
  if (claim === undefined) throw new Error(`${check.id}: the transcript capture reported no claim ${parsed[1]}#${parsed[2]}`)
  return {
    passed: claim.passed,
    evidence: `transcript:${claim.id} ${claim.passed ? 'holds' : 'failed'}: ${claim.detail}`,
  }
}

/**
 * Split one `live:<scenario>#<check>` reference.
 *
 * @param {string} checkId Owning check id for messages.
 * @param {string} ref Live evidence reference.
 * @returns {{ scenario: string, check: string }} Its parts.
 */
function liveRefParts(checkId, ref) {
  const parsed = /^live:([^#]+)#(.+)$/u.exec(ref)
  if (parsed === null) throw new Error(`${checkId}: evidence ${ref} is not an exact live reference`)
  return { scenario: parsed[1], check: parsed[2] }
}

/**
 * The measured rows of one live check's cited trial ledger.
 *
 * @param {string} checkId Owning check id.
 * @param {string[]} refs Reported evidence refs.
 * @param {object} live Live section of the run summary.
 * @returns {Array<{ id: string, row: object }>} Measured rows.
 */
function liveRowsForCheck(checkId, refs, live) {
  return refs.map((ref) => {
    const { scenario, check } = liveRefParts(checkId, ref)
    const row = (live.checks ?? []).find((entry) => entry.scenario === scenario && entry.check === check)
    if (row === undefined) throw new Error(`${checkId}: the live run reported no row for ${ref}`)
    if (row.met !== true) throw new Error(`${checkId}: live check ${ref} did not meet its declared pass threshold`)
    return { id: checkId, row: { passed: true, evidence: `${ref} met ${String(row.passedTrials)}/${String(row.attempted)} trials` } }
  })
}

/** The measured results map for every passing live check. */
function liveResultsMap(passing, live) {
  const results = new Map()
  const rows = passing.filter((entry) => entry.check.lane === 'live')
  for (const row of rows) {
    for (const { id, row: measured } of liveRowsForCheck(row.check.id, row.check.evidence, live)) results.set(id, measured)
  }
  return results
}

/**
 * The live evaluation lane and its section for the release report.
 *
 * @param {Array<{ invariant: object, check: object }>} passing Catalog passing checks.
 * @returns {Promise<{ results: Map<string, object>, live: object, commands: object[] }>} Results, section, and command.
 */
async function liveEvidence(passing) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-evidence-live-'))
  try {
    const outPath = join(directory, 'live.json')
    const command = runOrFail('node', ['scripts/evidence/e2e.mjs', '--mode', 'live', '--out', outPath], 'the live evaluation lane')
    const summary = JSON.parse(readFileSync(outPath, 'utf8'))
    if (summary.live === null || typeof summary.live !== 'object') throw new Error('the live lane wrote no live section')
    return { results: liveResultsMap(passing, summary.live), live: summary.live, commands: [command] }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/** Fail when a passing budget check has no passing metric row. */
function assertBudgetMeasured(measured, checkId) {
  if (measured === undefined) throw new Error(`${checkId}: the budget lane reported no metric row`)
  if (measured.passed !== true) throw new Error(`${checkId}: the budget lane did not pass the metric`)
}

/** The sample count one budget row reports, or n/a. */
function budgetSamplesOf(measured) {
  return measured.samples?.overview ?? measured.samples ?? 'n/a'
}

/** The measured row of one passing budget check, or a hard failure. */
function budgetRowOf(measured, checkId) {
  assertBudgetMeasured(measured, checkId)
  const samples = budgetSamplesOf(measured)
  return { passed: true, evidence: `budget:${checkId} passed in the measured budget lane (${String(samples)} samples)` }
}

/** The measured results map for every passing budget check. */
function budgetResultsMap(passing, report) {
  const results = new Map()
  const rows = passing.filter((entry) => entry.check.lane === 'budget')
  for (const row of rows) results.set(row.check.id, budgetRowOf(report.metrics[row.check.id], row.check.id))
  return results
}

/**
 * The budget lane and its section for the release report.
 *
 * @param {Array<{ invariant: object, check: object }>} passing Catalog passing checks.
 * @returns {Promise<{ results: Map<string, object>, budgets: object, commands: object[] }>} Results, section, and command.
 */
async function budgetEvidence(passing) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-evidence-budget-'))
  try {
    const outPath = join(directory, 'budget.json')
    const command = runOrFail('node', ['scripts/evidence/budget.mjs', '--json', outPath], 'the budget lane')
    const report = JSON.parse(readFileSync(outPath, 'utf8'))
    return { results: budgetResultsMap(passing, report), budgets: report, commands: [command] }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/**
 * The negative-control run.
 *
 * @returns {{ results: Map<string, object>, commands: object[] }} Results by check id.
 */
function negativeEvidence() {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-evidence-negative-'))
  const outPath = join(directory, 'negative.json')
  try {
    const command = runOrFail('node', ['scripts/evidence/negative-controls.mjs', '--json', outPath], 'the negative-control runner')
    const report = JSON.parse(readFileSync(outPath, 'utf8'))
    const results = new Map(report.controls.map((control) => [control.id, control]))
    return { results, commands: [command] }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/**
 * The reproduction run.
 *
 * @returns {{ results: Map<string, object>, commands: object[] }} Results by reproduction id.
 */
function reproductionEvidence(browserRunPath) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-evidence-repro-'))
  const outPath = join(directory, 'reproduce.json')
  try {
    const args = ['tests/acceptance/reproductions/index.mjs', '--json', outPath]
    if (browserRunPath !== null) args.push('--browser-run', browserRunPath)
    const command = runOrFail('node', args, 'the reproduction runner')
    const report = JSON.parse(readFileSync(outPath, 'utf8'))
    const results = new Map(report.reproductions.map((reproduction) => [reproduction.id, reproduction]))
    return { results, commands: [command] }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/**
 * Compose one measured check row.
 *
 * @param {object} invariant The owning invariant.
 * @param {object} check The catalog check.
 * @param {{ units: Map<string, object>, e2e: Map<string, object>, browser: Map<string, object>, transcripts: Map<string, object>, controls: Map<string, object> }} measured Measured rows.
 * @returns {object} The report row.
 */
function composeCheckRow(invariant, check, measured) {
  const measuredResult = measuredRowFor(check, measured)
  if (measuredResult === undefined) throw new Error(`${check.id}: lane ${check.lane} produced no measured evidence`)
  const control = assertedControl(measured.controls, check.id)
  return {
    id: check.id,
    invariant: invariant.id,
    lane: check.lane,
    env: check.env,
    status: measuredResult.passed ? 'passing' : 'failing',
    evidence: check.evidence,
    negativeControl: {
      kind: check.negativeControl.kind,
      expectedFailure: check.negativeControl.expectedFailure,
      passed: true,
      evidence: control.evidence,
    },
  }
}

/**
 * The measured row for one check's lane, or a hard failure when the lane has no
 * runner.
 *
 * @param {object} check Catalog check.
 * @param {{ units: Map<string, object>, e2e: Map<string, object>, browser: Map<string, object>, transcripts: Map<string, object> }} measured Measured rows.
 * @returns {{ passed: boolean, evidence: string }} The measured result.
 */
/** Which measured map owns each lane's passing rows. */
const MEASURED_LANE = {
  unit: 'units',
  seam: 'units',
  'keyless-e2e': 'e2e',
  browser: 'browser',
  transcript: 'transcripts',
  live: 'live',
  budget: 'budgets',
}

function measuredRowFor(check, measured) {
  return measured[MEASURED_LANE[check.lane]]?.get(check.id)
}

/**
 * The executed negative control for one check, or a hard failure.
 *
 * @param {Map<string, object>} controls Negative-control results.
 * @param {string} checkId Check id.
 * @returns {object} The passed control.
 */
function assertedControl(controls, checkId) {
  const control = controls.get(checkId)
  if (control === undefined) throw new Error(`${checkId}: no negative control was executed`)
  if (!control.passed) throw new Error(`${checkId}: the negative control failed`)
  return control
}

/**
 * Compose the report.
 *
 * @param {object} input
 * @param {object} input.catalog Parsed invariant catalog.
 * @param {object} input.identity Identity fields.
 * @param {object[]} input.commands Command records.
 * @param {Map<string, object>} input.units Unit evidence results.
 * @param {Map<string, object>} input.e2e Keyless E2E evidence results.
 * @param {Map<string, object>} input.browser Browser-lane evidence results.
 * @param {Map<string, object>} input.transcripts Transcript claim results.
 * @param {Map<string, object>} input.live Live trial results.
 * @param {Map<string, object>} input.budgets Budget metric results.
 * @param {Map<string, object>} input.controls Negative-control results.
 * @param {Map<string, object>} input.reproductions Reproduction results.
 * @param {object} input.liveSection Live section written by the live lane.
 * @param {object} input.budgetSection Budget section written by the budget lane.
 * @returns {object} The release report.
 */
function composeReport({ catalog, identity, commands, units, e2e, browser, transcripts, live, budgets, controls, reproductions, liveSection, budgetSection }) {
  const checks = catalog.invariants.flatMap((invariant) => invariant.checks
    .filter((check) => check.state === 'passing')
    .map((check) => composeCheckRow(invariant, check, { units, e2e, browser, transcripts, live, budgets, controls })))
  const reproductionsRows = catalog.invariants.flatMap((invariant) => (invariant.reproductions ?? []).map((reproduction) => {
    const measured = reproductions.get(reproduction.id)
    if (measured === undefined) throw new Error(`${reproduction.id}: no reproduction result was measured`)
    return {
      id: reproduction.id,
      invariant: invariant.id,
      lane: reproduction.lane,
      env: reproduction.env,
      evidence: reproduction.evidence,
      expectedFailure: reproduction.expectedFailure,
      passed: measured.passed,
      matched: measured.matched,
      detail: measured.detail,
    }
  }))
  const draft = {
    formatVersion: 1,
    generatedAt: new Date().toISOString(),
    command: REPORT_COMMAND,
    ...identity,
    pluginVersion: readJson('package.json').version,
    dshVersion: dshVersion(),
    nodeVersion: process.version,
    commands,
    checks,
    reproductions: reproductionsRows,
    live: liveSection,
    budgets: budgetSection,
    notRun: [],
  }
  return { ...draft, summary: evidenceSummary(catalog, draft) }
}

/** Record mode: run every lane and write the report. */
async function record(outPath) {
  if (porcelain().length > 0) {
    throw new Error('refusing to record release evidence from a dirty worktree; commit the tested tree first')
  }
  const catalog = readJson('tests/acceptance/invariants.json')
  const passing = catalog.invariants.flatMap((invariant) => invariant.checks
    .filter((check) => check.state === 'passing')
    .map((check) => ({ invariant, check })))
  // The browser lane maps its coverage through lib/client.js.map, so the
  // measurement build keeps sourcemaps. The packed artifact is rebuilt in the
  // release mode afterwards, which is what verify:evidence re-packs on the tag.
  const build = runOrFail('npm', ['run', 'build'], 'the evidence build')
  const unit = unitEvidence(passing)
  const e2e = e2eEvidence(passing)
  const transcripts = transcriptEvidence(passing)
  const browserLane = browserEvidence(passing)
  const live = await liveEvidence(passing)
  const budget = await budgetEvidence(passing)
  const negative = negativeEvidence()
  const reproduction = reproductionEvidence(browserLane.runPath)
  const releaseBuild = runOrFail('npm', ['run', 'build'], 'the release build', { env: { DSH_COWORK_SOURCEMAP: '0' } })
  const head = headSha()
  const identity = {
    headSha: head,
    baseSha: baseSha(),
    diffSha256: worktreeDiffSha256(),
    porcelain: porcelain(),
    artifactSha256: packArtifact().artifactSha256,
    catalogSha256: await catalogSha256(join(root, 'tests/e2e')),
  }
  const commands = [
    build,
    ...unit.commands,
    ...e2e.commands,
    ...transcripts.commands,
    ...browserLane.commands,
    ...live.commands,
    ...budget.commands,
    ...negative.commands,
    ...reproduction.commands,
    releaseBuild,
  ]
  try {
    const report = composeReport({
      catalog,
      identity,
      commands,
      units: unit.results,
      e2e: e2e.results,
      browser: browserLane.results,
      transcripts: transcripts.results,
      live: live.results,
      budgets: budget.results,
      controls: negative.results,
      reproductions: reproduction.results,
      liveSection: live.live,
      budgetSection: budget.budgets,
    })
    const problems = releaseEvidenceProblems({
      report,
      catalog,
      packageVersion: readJson('package.json').version,
      mode: 'structure',
    })
    if (problems.length > 0) throw new Error(`the recorded report is not valid:\n${problems.join('\n')}`)
    const target = resolve(root, outPath)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    console.log(`RECORDED ${outPath}`)
    console.log(`  head ${report.headSha}; ${String(report.checks.length)} checks, ${String(report.reproductions.length)} reproductions; summary ${JSON.stringify(report.summary.invariants)}`)
  } finally {
    browserLane.cleanup()
  }
}

/**
 * Git facts for the freshness check.
 *
 * @param {string} recordedHead The report's headSha.
 * @returns {{ headSha: string, headAncestor: boolean, changedPathsSinceHead: string[] }} HEAD facts.
 */
function headFacts(recordedHead) {
  const head = headSha()
  if (recordedHead === head) return { headSha: head, headAncestor: true, changedPathsSinceHead: [] }
  const ancestor = spawnSync('git', ['-C', root, 'merge-base', '--is-ancestor', recordedHead, head])
  const changed = spawnSync('git', ['-C', root, 'diff', '--name-only', `${recordedHead}..${head}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return {
    headSha: head,
    headAncestor: ancestor.status === 0,
    changedPathsSinceHead: changed.status === 0 ? changed.stdout.split('\n').filter(Boolean) : [],
  }
}

/** Verify mode: apply the structure and freshness contract to the committed report. */
async function verify() {
  const catalog = readJson('tests/acceptance/invariants.json')
  const packageVersion = readJson('package.json').version
  let report = null
  try {
    report = readJson(EVIDENCE_PATH)
  } catch {
    report = null
  }
  if (report === null) throw new Error(`${EVIDENCE_PATH} is missing; run \`${REPORT_COMMAND}\` from a clean tested worktree`)
  const facts = headFacts(String(report.headSha))
  const problems = releaseEvidenceProblems({
    report,
    catalog,
    packageVersion,
    mode: 'full',
    ...facts,
    catalogSha256: await catalogSha256(join(root, 'tests/e2e')),
    currentDiffSha256: worktreeDiffSha256(),
    currentArtifactSha256: packArtifact().artifactSha256,
  })
  if (problems.length > 0) throw new Error(`${String(problems.length)} release evidence violation(s):\n${problems.join('\n')}`)
  console.log(`PASS verify:evidence: ${EVIDENCE_PATH} is current at ${facts.headSha}`)
  console.log(`  ${String(report.checks.length)} passing checks, ${String(report.reproductions.length)} reproductions, summary ${JSON.stringify(report.summary.invariants)}`)
}

async function main() {
  const { values } = parseArgs({
    options: {
      record: { type: 'boolean', default: false },
      verify: { type: 'boolean', default: false },
      out: { type: 'string', default: EVIDENCE_PATH },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  await dispatch(values)
}

/**
 * Dispatch the record and verify modes.
 *
 * @param {{ help: boolean, record: boolean, verify: boolean, out: string }} values Parsed CLI values.
 * @returns {Promise<void>}
 */
async function dispatch(values) {
  if (usageRequested(values)) {
    console.log('usage: node scripts/evidence/verification-report.mjs --record [--out <path>] | --verify')
    return
  }
  assertModeCombination(values)
  if (values.verify) await verify()
  else await record(values.out)
}

/**
 * Whether the invocation asked for usage rather than a mode.
 *
 * @param {{ help: boolean, record: boolean, verify: boolean }} values Parsed CLI values.
 * @returns {boolean} True when no mode was selected.
 */
function usageRequested(values) {
  return values.help || (!values.record && !values.verify)
}

/**
 * Reject mutually exclusive modes before any work runs.
 *
 * @param {{ record: boolean, verify: boolean, out: string }} values Parsed CLI values.
 * @returns {void}
 */
function assertModeCombination(values) {
  assertExclusiveModes(values)
  assertVerifyDestination(values)
}

/**
 * Reject `--record` together with `--verify`.
 *
 * @param {{ record: boolean, verify: boolean }} values Parsed CLI values.
 * @returns {void}
 */
function assertExclusiveModes(values) {
  if (values.record && values.verify) throw new Error('--record and --verify are separate modes')
}

/**
 * Reject `--out` together with `--verify`.
 *
 * @param {{ verify: boolean, out: string }} values Parsed CLI values.
 * @returns {void}
 */
function assertVerifyDestination(values) {
  if (values.verify && values.out !== EVIDENCE_PATH) throw new Error('--verify reads the committed release evidence; --out is record-only')
}

try {
  await main()
} catch (error) {
  console.error(`FAIL ${process.argv.includes('--verify') ? 'verify:evidence' : 'evidence:record'}: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
