#!/usr/bin/env node
/**
 * Write the head-bound heavy result to `heavy-result.json` and stage its
 * supporting files beside it.
 *
 * The heavy workflow records one `{name, exitCode}` row per command in a JSONL
 * file, then invokes this writer. It recomputes the current gate-artifact
 * identity, compares it with the identity captured before the lane started,
 * and records current `main`. The result file is its only GitHub-visible
 * output: it writes no commit status or check run, so the workflow uploads the
 * artifact instead of publishing a gate context. The command ledger and gap
 * report are copied next to the result under fixed names so the uploaded
 * artifact has one clean directory layout.
 *
 * A blocked result is still a successful writer run: the result file owns the
 * verdict. Only an unexpected writer failure exits non-zero.
 *
 * The writer never checks out or executes pull-request code.
 */
import { closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectGateArtifact, isAncestor } from '../review/gate-artifact.mjs'
import { fetchCurrentMainSha } from './github-response.mjs'
import { HEAVY_COMMANDS } from '../lib/heavy-contract.mjs'
import { writeJobSummary } from '../lib/job-summary.mjs'
import { renderHeavySummary } from './heavy-summary.mjs'

const COMMIT_SHA = /^[0-9a-f]{40}$/
const RUN_ID = /^[1-9][0-9]*$/u
const UNIT_SOURCES = new Set(['ci-run', 'local'])
const GAP_REPORT_MAX_BYTES = 64 * 1024
const GAP_REPORT_MAX_CHARS = 12_000
const GAP_REPORT_MAX_LINES = 300
const ANSI_ESCAPE = /\u001B\[[0-?]*[ -/]*[@-~]/g
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g

/** Result shape used when no observational gap report is available. */
export const MISSING_COVERAGE_GAPS = Object.freeze({
  available: false,
  reason: 'coverage gap report was not produced',
  text: '',
  truncated: false,
})

function requiredEnv(name) {
  const value = process.env[name]
  if (value === undefined || value === '') throw new Error(`${name} is not set`)
  return value
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function readOptionalJson(path) {
  if (path === '') return null
  try {
    return readJson(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw new Error(`${path} is not readable JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Normalize untrusted terminal output into a bounded, comment-safe text block.
 *
 * The heavy step runs pull-request code, so the file may contain ANSI control
 * sequences or arbitrary bytes. The comment publisher never treats this text as
 * Markdown structure: it is capped and later placed inside a code fence.
 *
 * @param {string} raw Raw report text.
 * @returns {{text: string, truncated: boolean}} Sanitized text and truncation flag.
 */
export function sanitizeCoverageGapText(raw) {
  const normalized = String(raw)
    .replace(/\r\n?/g, '\n')
    .replace(ANSI_ESCAPE, '')
    .replace(CONTROL_CHARACTERS, '')
  const allLines = normalized.replace(/\n$/, '').split('\n')
  let text = allLines.slice(0, GAP_REPORT_MAX_LINES).join('\n').trimEnd()
  let truncated = allLines.length > GAP_REPORT_MAX_LINES
  if (text.length > GAP_REPORT_MAX_CHARS) {
    text = text.slice(0, GAP_REPORT_MAX_CHARS).trimEnd()
    truncated = true
  }
  return { text, truncated }
}

/**
 * Read the optional coverage-gap report written by the heavy workflow.
 *
 * A missing or unreadable file is recorded as an unavailable observational
 * section; it never changes the heavy verdict or blocks publication.
 *
 * @param {string} path Report path.
 * @returns {{available: boolean, reason?: string, text: string, truncated: boolean}}
 *   Bounded report data or the reason it is unavailable.
 */
export function readCoverageGapReport(path) {
  if (typeof path !== 'string' || path === '') {
    return { ...MISSING_COVERAGE_GAPS, reason: 'coverage gap report path is not configured' }
  }
  if (!existsSync(path)) return { ...MISSING_COVERAGE_GAPS }
  let descriptor
  try {
    if (!lstatSync(path).isFile()) {
      return { ...MISSING_COVERAGE_GAPS, reason: 'coverage gap report is not a regular file' }
    }
    const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
    descriptor = openSync(path, constants.O_RDONLY | noFollow)
    const size = fstatSync(descriptor).size
    const buffer = Buffer.alloc(GAP_REPORT_MAX_BYTES)
    const bytesRead = readSync(descriptor, buffer, 0, buffer.length, 0)
    const sanitized = sanitizeCoverageGapText(buffer.subarray(0, bytesRead).toString('utf8'))
    return {
      available: true,
      text: sanitized.text,
      truncated: sanitized.truncated || size > bytesRead,
    }
  } catch (error) {
    return {
      ...MISSING_COVERAGE_GAPS,
      reason: `coverage gap report is not readable: ${error instanceof Error ? error.message : String(error)}`,
    }
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

function isCommandRowObject(row) {
  return row !== null && typeof row === 'object' && !Array.isArray(row)
}

function commandRowNameProblem(row, index) {
  if (typeof row.name === 'string' && row.name.trim() !== '') return null
  return `command result row ${String(index)} needs a name`
}

function commandRowSignalProblem(row) {
  if (row.signal === undefined || row.signal === null) return null
  if (typeof row.signal === 'string') return null
  return `command result ${row.name}.signal must be a string or null`
}

function commandRowProblem(row, index) {
  if (!isCommandRowObject(row)) return `command result row ${String(index)} must be an object`
  const nameProblem = commandRowNameProblem(row, index)
  if (nameProblem !== null) return nameProblem
  if (!Number.isInteger(row.exitCode)) return `command result ${row.name}.exitCode must be an integer`
  return commandRowSignalProblem(row)
}

function commandEntry(row) {
  const signal = typeof row.signal === 'string' && row.signal !== '' ? row.signal : null
  return { exitCode: row.exitCode, signal }
}

function commandMap(rows) {
  const byName = new Map()
  for (const [index, row] of rows.entries()) {
    const problem = commandRowProblem(row, index)
    if (problem !== null) throw new Error(problem)
    if (byName.has(row.name)) throw new Error(`command result ${row.name} appears more than once`)
    byName.set(row.name, commandEntry(row))
  }
  return byName
}

/**
 * Parse one JSONL command-result file.
 *
 * A missing file means the workflow stopped before the first command; it is
 * represented as no rows so the publisher can still write and publish a
 * `fail` result that names every missing command.
 *
 * @param {string} path JSONL path.
 * @returns {Map<string, {exitCode: number, signal: string|null}>} Command name to exit and signal.
 */
export function readCommandResults(path) {
  if (!existsSync(path)) return new Map()
  const rows = []
  for (const [index, raw] of readFileSync(path, 'utf8').split('\n').entries()) {
    const line = raw.trim()
    if (line === '') continue
    try {
      rows.push(JSON.parse(line))
    } catch (error) {
      throw new Error(`${path}:${String(index + 1)} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return commandMap(rows)
}

/**
 * Join the expected command list with the exits the workflow recorded.
 *
 * Unknown names are an error instead of silently disappearing: a renamed
 * workflow step must fail the publisher, not produce a green result with a
 * missing check.
 *
 * @param {Map<string, {exitCode: number, signal: string|null}|number>} exits Recorded command exits.
 * @param {typeof HEAVY_COMMANDS} specs Expected commands.
 * @returns {Array<{name: string, command: string, blocking: boolean, exitCode: number|null, signal: string|null}>}
 *   One merged row per expected command.
 */
export function mergeCommandResults(exits, specs = HEAVY_COMMANDS) {
  const expected = new Set(specs.map((spec) => spec.name))
  for (const name of exits.keys()) {
    if (!expected.has(name)) throw new Error(`command result names unknown command: ${name}`)
  }
  return specs.map((spec) => {
    const recorded = exits.get(spec.name)
    const value = typeof recorded === 'number' ? { exitCode: recorded, signal: null } : recorded
    return {
      ...spec,
      exitCode: value?.exitCode ?? null,
      signal: value?.signal ?? null,
    }
  })
}

const PIPELINE_OUTCOMES = Object.freeze([
  ['PREPARE_RUNNER_OUTCOME', 'prepare runner'],
  ['INSTALL_DEPS_OUTCOME', 'install dependencies'],
  ['PREPARE_VISUAL_OUTCOME', 'prepare visual baselines'],
  ['PRE_IDENTITY_OUTCOME', 'prepare pre-run identity'],
  ['DOWNLOAD_UNIT_OUTCOME', 'download test-unit'],
  ['PREPARE_UNIT_OUTCOME', 'prepare unit coverage reuse'],
  ['UNIT_LANE_OUTCOME', 'run unit mode'],
  ['HEAVY_LANE_OUTCOME', 'run heavy mode'],
])

/**
 * Turn failed/cancelled heavy workflow step outcomes into heavy-result reasons.
 *
 * @param {Record<string, string|undefined>} [environment] Workflow step outcomes.
 * @returns {string[]} One reason per failed or cancelled step.
 */
export function heavyPipelineReasons(environment = process.env) {
  const reasons = []
  for (const [key, label] of PIPELINE_OUTCOMES) {
    const outcome = environment[key]
    if (typeof outcome === 'string' && outcome !== '' && outcome !== 'success' && outcome !== 'skipped') {
      reasons.push(`${label} step outcome ${outcome}`)
    }
  }
  return reasons
}

function commandState(command, gate) {
  if (gate !== undefined && gate.state !== undefined) return gate.state
  if (command.exitCode === 0) return 'passed'
  if (command.exitCode === null) return 'missing'
  return 'failed'
}

function summaryExitCode(command, gate) {
  if (gate !== undefined && Object.hasOwn(gate, 'exitCode')) return gate.exitCode
  return command.exitCode
}

function summarySignal(command, gate) {
  if (gate !== undefined && gate.signal !== undefined && gate.signal !== null) return gate.signal
  if (command.signal !== undefined && command.signal !== null) return command.signal
  return null
}

function summaryGateField(gate, key, fallback) {
  if (gate !== undefined && gate[key] !== undefined) return gate[key]
  return fallback
}

function summaryCommand(command, gate, detail) {
  return {
    ...command,
    exitCode: summaryExitCode(command, gate),
    signal: summarySignal(command, gate),
    state: commandState(command, gate),
    durationMs: summaryGateField(gate, 'durationMs', null),
    reason: summaryGateField(gate, 'skipReason', null),
    detail,
  }
}

function porcelainSummary(porcelain) {
  if (!Array.isArray(porcelain) || porcelain.length === 0) return ''
  return porcelain.slice(0, 3).join('; ')
}

/**
 * Decide whether a heavy result may be published as success.
 *
 * The pre-run artifact is the identity captured before npm ci or any test ran.
 * Comparing it with the post-run artifact proves the commands measured the
 * same head and diff; a dirty worktree at either edge is a failure.
 *
 * @param {object} input Decision inputs.
 * @param {object} input.artifact Post-run gate artifact.
 * @param {object|null} input.beforeArtifact Pre-run gate artifact, when available.
 * @param {string} input.expectedHead Head the workflow was dispatched to test.
 * @param {string} input.currentMain Current main SHA fetched from GitHub.
 * @param {Array<{name: string, blocking: boolean, exitCode: number|null}>} input.commands Merged commands.
 * @param {boolean} input.baseIsAncestor Whether the tested base is an ancestor of the head.
 * @returns {{pass: boolean, reasons: string[]}} Publishable verdict.
 */
function headIdentityReasons(artifact, expectedHead) {
  if (typeof expectedHead !== 'string' || !COMMIT_SHA.test(expectedHead)) {
    return ['HEAD_SHA is not a full commit SHA']
  }
  if (artifact?.resolved?.headSha !== expectedHead) {
    return [`checked-out head ${String(artifact?.resolved?.headSha)} does not match HEAD_SHA ${expectedHead}`]
  }
  return []
}

function beforeArtifactIdentityReasons(beforeArtifact, artifact) {
  if (beforeArtifact === null || typeof beforeArtifact !== 'object') {
    return ['pre-run gate artifact is missing']
  }
  const reasons = []
  if (beforeArtifact.resolved?.headSha !== artifact?.resolved?.headSha) {
    reasons.push('pre-run head does not match the post-run head')
  }
  if (beforeArtifact.resolved?.baseSha !== artifact?.resolved?.baseSha) {
    reasons.push('pre-run base does not match the post-run base')
  }
  if (beforeArtifact.diff?.sha256 !== artifact?.diff?.sha256) {
    reasons.push('pre-run diff SHA-256 does not match the post-run diff')
  }
  return reasons
}

function beforeArtifactDirtyReason(beforeArtifact) {
  return Array.isArray(beforeArtifact?.porcelain) && beforeArtifact.porcelain.length > 0
    ? [`pre-run worktree was dirty: ${porcelainSummary(beforeArtifact.porcelain)}`]
    : []
}

function commandReasons(commands) {
  const reasons = []
  for (const command of commands) {
    if (!command.blocking) continue
    if (command.exitCode === null) reasons.push(`blocking command ${command.name} has no exit code`)
    else if (command.exitCode !== 0) reasons.push(`blocking command ${command.name} exited ${String(command.exitCode)}`)
  }
  return reasons
}

export function heavyDecision({ artifact, beforeArtifact, expectedHead, currentMain, commands, baseIsAncestor }) {
  const reasons = [
    ...headIdentityReasons(artifact, expectedHead),
    ...beforeArtifactIdentityReasons(beforeArtifact, artifact),
    ...beforeArtifactDirtyReason(beforeArtifact),
  ]
  if (!Array.isArray(artifact?.porcelain) || artifact.porcelain.length > 0) {
    reasons.push(`post-run worktree is dirty: ${porcelainSummary(artifact?.porcelain)}`)
  }
  if (!baseIsAncestor) reasons.push('tested base is no longer an ancestor of the head')
  if (typeof currentMain !== 'string' || !COMMIT_SHA.test(currentMain)) {
    reasons.push('current main is not a full commit SHA')
  }
  reasons.push(...commandReasons(commands))
  return { pass: reasons.length === 0, reasons }
}

/**
 * Build the machine-readable result written to `heavy-result.json`.
 *
 * @param {{artifact: object, currentMain: string, commands: Array<object>,
 *   decision: {pass: boolean, reasons: string[]}, baseIsAncestor: boolean,
 *   coverageGaps?: {available: boolean, reason?: string, text: string, truncated: boolean},
 *   unitCoverage?: {source: string, runId: string|null, reason: string|null}|null}} input Result inputs.
 * @returns {object} Versioned heavy result.
 */
export function buildHeavyResult(input) {
  return {
    formatVersion: 1,
    head: input.artifact.resolved.headSha,
    base: input.artifact.resolved.baseSha,
    currentMain: input.currentMain,
    diffSha256: input.artifact.diff.sha256,
    porcelain: input.artifact.porcelain,
    clean: input.artifact.porcelain.length === 0,
    baseIsAncestor: input.baseIsAncestor,
    coverageGaps: input.coverageGaps ?? MISSING_COVERAGE_GAPS,
    unitCoverage: input.unitCoverage ?? null,
    commands: input.commands.map((command) => ({
      name: command.name,
      command: command.command,
      blocking: command.blocking,
      exitCode: command.exitCode,
      signal: command.signal ?? null,
    })),
    result: input.decision.pass ? 'pass' : 'fail',
    reasons: input.decision.reasons,
  }
}

/**
 * Write the result file with one trailing newline.
 *
 * @param {string} path Result path.
 * @param {object} result Versioned result.
 */
export function writeHeavyResult(path, result) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(result, null, 2)}\n`)
}

/** Copy one optional regular file to the artifact directory, skipping a missing source. */
function copyIfPresent(source, destination) {
  if (typeof source !== 'string' || source === '') return
  let stat
  try {
    stat = lstatSync(source)
  } catch (error) {
    if (/** @type {{code?: string}} */ (error).code === 'ENOENT') return
    throw error
  }
  if (!stat.isFile()) return
  if (resolve(source) === resolve(destination)) return
  mkdirSync(dirname(destination), { recursive: true })
  copyFileSync(source, destination)
}

/**
 * Stage the command ledger and coverage gap report next to the result file.
 *
 * @param {{resultPath: string, commandsPath: string, gapReportPath: string}} input Paths.
 * @returns {void}
 */
export function stageHeavyResultFiles({ resultPath, commandsPath, gapReportPath }) {
  const directory = dirname(resultPath)
  copyIfPresent(commandsPath, join(directory, 'heavy-commands.jsonl'))
  copyIfPresent(gapReportPath, join(directory, 'coverage-gaps.txt'))
}


function latestHeavyLedger(workspace) {
  const directory = resolve(workspace, '.dsh-cowork', 'gates')
  let names
  try {
    names = readdirSync(directory).filter((name) => name.endsWith('.json')).sort().reverse()
  } catch {
    return null
  }
  for (const name of names) {
    try {
      const ledger = JSON.parse(readFileSync(join(directory, name), 'utf8'))
      if (ledger?.mode === 'heavy') {
        return { ledger, logDir: join(directory, String(ledger.runId ?? '')) }
      }
    } catch {
      // A half-written ledger is not this run's result; try the next one.
    }
  }
  return null
}

function extractGateCount(logText, name) {
  const patterns = {
    'e2e': /^(?:PASS|FAIL)\s+e2e[^:]*:\s+.*\bscenarios\b.*\bchecks\b.*$/mu,
    'test-browser': /^(?:PASS\s+)?browser-panel:.*\bscenarios\b.*\bchecks\b.*$/mu,
    'test-visual': /^visual:\s+\d+ passed,.*$/mu,
  }
  const pattern = patterns[name]
  if (pattern === undefined) return null
  const matches = [...String(logText).matchAll(new RegExp(pattern.source, `${pattern.flags.replace('u', '')}gu`))]
  if (matches.length === 0) return null
  const line = matches[matches.length - 1][0].trim()
  return name === 'test-browser' && line.startsWith('PASS browser-panel:') ? null : line
}

function gateCountDetails(ledgerInfo) {
  if (ledgerInfo === null) return {}
  const details = {}
  for (const name of ['e2e', 'test-browser', 'test-visual']) {
    const path = join(ledgerInfo.logDir, `${name}.log`)
    if (!existsSync(path)) continue
    const line = extractGateCount(readFileSync(path, 'utf8'), name)
    if (line !== null) details[name] = line
  }
  return details
}

/** The unit lane source the heavy workflow recorded before the aggregate ran. */
function unitCoverageConfig() {
  const source = process.env.HEAVY_UNIT_COVERAGE_SOURCE ?? ''
  const reason = process.env.HEAVY_UNIT_COVERAGE_REASON ?? null
  if (source === '') return { source: 'local', runId: null, reason: reason ?? 'the workflow recorded no unit coverage source' }
  if (!UNIT_SOURCES.has(source)) throw new Error(`HEAVY_UNIT_COVERAGE_SOURCE must be ci-run or local, got ${JSON.stringify(source)}`)
  if (source === 'local') return { source, runId: null, reason }
  const runId = process.env.HEAVY_UNIT_COVERAGE_RUN_ID ?? ''
  if (!RUN_ID.test(runId)) throw new Error('HEAVY_UNIT_COVERAGE_RUN_ID must be the triggering CI run id')
  return { source, runId, reason }
}

function publisherConfig() {
  const workspace = process.env.HEAVY_WORKSPACE ?? process.env.GATE_WORKSPACE ?? process.cwd()
  return {
    unitCoverage: unitCoverageConfig(),
    token: requiredEnv('GH_TOKEN'),
    repository: requiredEnv('GITHUB_REPOSITORY'),
    expectedHead: requiredEnv('HEAD_SHA'),
    apiUrl: process.env.GITHUB_API_URL ?? 'https://api.github.com',
    workspace,
    baseRef: process.env.HEAVY_BASE_REF ?? 'origin/main',
    commandsPath: requiredEnv('HEAVY_COMMANDS_FILE'),
    beforePath: process.env.HEAVY_BEFORE_ARTIFACT ?? '',
    gapReportPath: process.env.HEAVY_GAP_REPORT ?? '',
    resultPath: process.env.HEAVY_RESULT_PATH ?? resolve(workspace, 'heavy-result.json'),
  }
}

async function publishFromGit(config) {
  const artifact = collectGateArtifact(['--base', config.baseRef, '--head', config.expectedHead], config.workspace)
  const beforeArtifact = readOptionalJson(config.beforePath)
  const currentMain = await fetchCurrentMainSha({
    token: config.token,
    repository: config.repository,
    apiUrl: config.apiUrl,
  })
  const commands = mergeCommandResults(readCommandResults(config.commandsPath))
  const coverageGaps = readCoverageGapReport(config.gapReportPath)
  const unitCoverage = config.unitCoverage
  const baseIsAncestor = isAncestor(config.workspace, artifact.resolved.baseSha, artifact.resolved.headSha)
  const decision = heavyDecision({
    artifact,
    beforeArtifact,
    expectedHead: config.expectedHead,
    currentMain,
    commands,
    baseIsAncestor,
  })
  const pipelineReasons = heavyPipelineReasons()
  const finalDecision = pipelineReasons.length > 0
    ? { pass: false, reasons: [...decision.reasons, ...pipelineReasons] }
    : decision
  const result = buildHeavyResult({ artifact, currentMain, commands, decision: finalDecision, baseIsAncestor, coverageGaps, unitCoverage })
  writeHeavyResult(config.resultPath, result)
  stageHeavyResultFiles({
    resultPath: config.resultPath,
    commandsPath: config.commandsPath,
    gapReportPath: config.gapReportPath,
  })
  const ledgerInfo = latestHeavyLedger(config.workspace)
  const ledgerGates = new Map((ledgerInfo?.ledger?.gates ?? []).map((gate) => [gate.id, gate]))
  const details = gateCountDetails(ledgerInfo)
  const summaryCommands = commands.map((command) => summaryCommand(command, ledgerGates.get(command.name), details[command.name] ?? null))
  writeJobSummary(renderHeavySummary({
    result,
    ledger: ledgerInfo?.ledger ?? null,
    commands: summaryCommands,
    unitCoverage,
    event: process.env.GITHUB_EVENT_NAME ?? 'local',
  }), { environment: process.env })
  return { decision, resultPath: config.resultPath }
}

async function main() {
  try {
    const config = publisherConfig()
    const output = await publishFromGit(config)
    process.stdout.write(`${JSON.stringify(output)}\n`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`publish-heavy: ${message}\n`)
    process.exitCode = 1
  }
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  await main()
}
