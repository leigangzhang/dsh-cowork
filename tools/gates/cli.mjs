#!/usr/bin/env node
/**
 * `npm run gates` entry point: choose a mode, run it, and report the outcome.
 *
 * Usage:
 *   npm run gates -- <mode> [--base <ref>] [--affected] [--no-fail-fast]
 *                          [--max <n>] [--skip <id,...>] [--dry-run]
 *                          [--commands-file <path>] [--no-reuse]
 *   npm run gates -- run <gate> [--base <ref>] [--dry-run]
 *   npm run gates -- report --since <ref>
 *   npm run gates -- heavy:rerun <run-id>
 *
 * The graph is validated before anything runs, so an invalid graph costs no
 * process. `--dry-run` prints the selected gates and their scheduler layers
 * without writing a ledger; `report` aggregates the ledgers written since one
 * git ref. `record` reuses passing channel results from an ancestor HEAD by
 * default (PLAN-V0.4 §7 E6); `--no-reuse` forces every channel to run and also
 * records no reuse keys. Exit codes: 0 only when the verdict is `passed`, 1 when
 * a gate failed or a blocking gate was skipped, and 2 for a usage or graph error.
 */

import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { GRAPH, defaultFailFast } from './modes.mjs'
import { describeHeavyRerun, runHeavyRerun } from './rerun.mjs'
import { validateGraph } from './graph-validation.mjs'
import { defaultMaxGates, runGates } from './scheduler.mjs'
import { affectedFromChange, selectGates } from './selection.mjs'
import { readLedgers } from './ledger.mjs'

const LEDGER_HOME = ['.dsh-cowork', 'gates']
const USAGE = [
  'usage: npm run gates -- <mode> [--base <ref>] [--affected] [--no-fail-fast]',
  '                         [--max <n>] [--skip <id,...>] [--dry-run]',
  '                         [--commands-file <path>] [--no-reuse]',
  '       npm run gates -- run <gate> [--base <ref>] [--dry-run]',
  '       npm run gates -- report --since <ref>',
  '       npm run gates -- heavy:rerun <run-id>',
].join('\n')

/** Options `parseGatesArgs` accepts; anything else is a usage error. */
const GATES_OPTIONS = Object.freeze({
  base: { type: 'string' },
  affected: { type: 'boolean', default: false },
  'no-fail-fast': { type: 'boolean', default: false },
  max: { type: 'string' },
  skip: { type: 'string' },
  'dry-run': { type: 'boolean', default: false },
  'commands-file': { type: 'string' },
  'no-reuse': { type: 'boolean', default: false },
  since: { type: 'string' },
  help: { type: 'boolean', short: 'h', default: false },
})

/**
 * Parse the command line into a report request or a mode run.
 *
 * @param {string[]} argv Arguments after the script path.
 * @returns {{command: string, mode?: string, base?: string, affected?: boolean, failFast?: boolean, max?: number, skip?: string[], dryRun?: boolean, commandsFile?: string, since?: string, help?: boolean}} Parsed request.
 * @throws {Error} On an unknown flag, a missing mode, or a bad number.
 */
export function parseGatesArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: GATES_OPTIONS,
    strict: true,
  })
  if (values.help) return { command: 'help', help: true }
  if (positionals[0] === 'heavy:rerun') return heavyRerunRequest(positionals, values)
  if (positionals[0] === 'run') return singleGateRequest(positionals, values)
  const mode = onlyMode(positionals)
  if (mode === 'report') return reportRequest(values)
  return runRequest(mode, values)
}

/**
 * Validate `run <gate>`: exactly one gate id and the run flags that apply.
 *
 * @param {string[]} positionals Positional arguments, `run` first.
 * @param {object} values Parsed option values.
 * @returns {object} Single-gate run request.
 * @throws {Error} On a missing/extra gate, or a flag a single gate cannot use.
 */
function singleGateRequest(positionals, values) {
  if (positionals.length !== 2) {
    throw new Error('run takes exactly one gate id: npm run gates -- run <gate>')
  }
  const gate = positionals[1].trim()
  if (gate === '') throw new Error('run needs a non-empty gate id')
  if (values.affected) throw new Error('run does not take --affected')
  if (values.skip !== undefined) throw new Error('run does not take --skip')
  if (values.since !== undefined) throw new Error('--since is only valid for report')
  const max = values.max === undefined ? undefined : positiveMax(values.max)
  return {
    command: 'run-gate',
    gate,
    base: values.base ?? 'HEAD',
    failFast: !values['no-fail-fast'],
    max,
    skip: [],
    dryRun: values['dry-run'],
    commandsFile: values['commands-file'],
    reuse: values['no-reuse'] ? false : undefined,
  }
}

/**
 * The single positional mode, rejecting a missing or extra one.
 *
 * @param {string[]} positionals Positional arguments.
 * @returns {string} Mode name.
 * @throws {Error} When no mode or more than one is given.
 */
function onlyMode(positionals) {
  if (positionals.length === 0) throw new Error('missing mode')
  if (positionals.length > 1) throw new Error(`unexpected argument "${positionals[1]}"`)
  return positionals[0]
}

/**
 * Validate `heavy:rerun <run-id>`: exactly one numeric run id and no run flags.
 *
 * The subcommand never reads a gate graph; it exists so every heavy rerun goes
 * through one counter and one approval ledger.
 *
 * @param {string[]} positionals Positional arguments, mode first.
 * @param {object} values Parsed option values.
 * @returns {{command: 'heavy-rerun', runId: string}} Rerun request.
 * @throws {Error} On a missing/extra argument, a non-numeric id, or any flag.
 */
function heavyRerunRequest(positionals, values) {
  if (positionals.length !== 2) {
    throw new Error('heavy:rerun takes exactly one run id: npm run gates -- heavy:rerun <run-id>')
  }
  const runId = positionals[1].trim()
  if (!/^\d+$/u.test(runId)) throw new Error(`heavy:rerun needs a numeric run id, got "${positionals[1]}"`)
  for (const [name, value] of Object.entries(values)) {
    if (name === 'help') continue
    if (value !== undefined && value !== false) throw new Error(`heavy:rerun takes no --${name}`)
  }
  return { command: 'heavy-rerun', runId }
}

/**
 * Validate the flags of a `report` invocation and build its request.
 *
 * @param {object} values Parsed option values.
 * @returns {{command: 'report', since: string}} Report request.
 * @throws {Error} When a report-incompatible flag is present.
 */
function reportRequest(values) {
  if (values.since === undefined || values.since.trim() === '') throw new Error('report needs --since <ref>')
  assertReportOnlyFlags(values)
  return { command: 'report', since: values.since }
}

/**
 * Reject every flag a `report` invocation does not accept.
 *
 * @param {object} values Parsed option values.
 * @returns {void}
 * @throws {Error} On the first report-incompatible flag.
 */
function assertReportOnlyFlags(values) {
  if (values.base !== undefined) throw new Error('report does not take --base')
  if (values.max !== undefined) throw new Error('report does not take --max')
  if (values.skip !== undefined) throw new Error('report does not take --skip')
  if (values['commands-file'] !== undefined) throw new Error('report does not take --commands-file')
  if (values.affected || values['dry-run'] || values['no-fail-fast'] || values['no-reuse']) throw new Error('report takes no run flags')
}

/**
 * Validate the run-only flags and build a mode run request.
 *
 * @param {string} mode Mode name.
 * @param {object} values Parsed option values.
 * @returns {object} Run request.
 * @throws {Error} When a flag cannot apply to this mode or `--max` is invalid.
 */
function runRequest(mode, values) {
  if (mode === 'record' && values.affected) {
    throw new Error('record always runs the whole graph; --affected is not supported for record')
  }
  if (values.since !== undefined) throw new Error('--since is only valid for report')
  const max = values.max === undefined ? undefined : positiveMax(values.max)
  const skip = values.skip === undefined ? [] : values.skip.split(',').map((id) => id.trim()).filter((id) => id !== '')
  return {
    command: 'run',
    mode,
    base: values.base ?? 'HEAD',
    affected: values.affected,
    failFast: !values['no-fail-fast'] && defaultFailFast(mode),
    max,
    skip,
    dryRun: values['dry-run'],
    commandsFile: values['commands-file'],
    reuse: values['no-reuse'] ? false : undefined,
  }
}

/**
 * Parse `--max` as a positive safe integer.
 *
 * @param {string} raw Raw option value.
 * @returns {number} Positive integer.
 * @throws {Error} When the value is not a positive integer.
 */
function positiveMax(raw) {
  const max = Number(raw)
  if (!Number.isSafeInteger(max) || max < 1) throw new Error(`--max needs a positive integer, got "${raw}"`)
  return max
}

/**
 * Print a dry-run plan: the selected gates grouped by scheduler layer.
 *
 * @param {object} selection Selection from `selectGates`.
 * @param {{failFast: boolean, max: number}} settings Effective settings.
 * @param {(line: string) => void} stdout Line sink.
 * @returns {void}
 */
function printPlan(selection, settings, stdout) {
  stdout(`gates ${selection.mode} (dry run): ${String(selection.gates.length)} selected, ${String(selection.notSelected.length)} not-selected, ${String(selection.skippedByUser.length)} skipped`)
  stdout(`failFast=${settings.failFast ? 'on' : 'off'} max=${String(settings.max)}`)
  for (const [index, ids] of selection.layers.entries()) stdout(`layer ${String(index)}: ${ids.join(', ')}`)
  if (selection.notSelected.length > 0) stdout(`not-selected: ${selection.notSelected.join(', ')}`)
  if (selection.skippedByUser.length > 0) stdout(`skipped (user): ${selection.skippedByUser.join(', ')}`)
}

/**
 * Print the ledger verdict, one line per gate, and the skipped ids.
 *
 * @param {object} ledger Written run ledger.
 * @param {(line: string) => void} stdout Line sink.
 * @returns {void}
 */
function printSummary(ledger, stdout) {
  const { summary } = ledger
  stdout(`gates ${ledger.mode}: ${summary.verdict.toUpperCase()} in ${String(summary.totalMs)}ms (run ${ledger.runId})`)
  for (const gate of ledger.gates) {
    stdout(`  ${gate.state.padEnd(12)} ${gate.id}${gate.skipReason === null ? '' : ` (${gate.skipReason})`}`)
  }
  if (summary.reused.length > 0) stdout(`reused: ${summary.reused.join(', ')} — results taken from an ancestor run with unchanged inputs`)
  if (summary.skipped.length > 0) stdout(`skipped: ${summary.skipped.join(', ')} — the verdict does not count these as passed`)
  if (summary.notSelected.length > 0) stdout(`not-selected: ${summary.notSelected.join(', ')}`)
}

/**
 * Resolve one git ref to its committer time.
 *
 * @param {string} cwd Repository root.
 * @param {string} ref Git ref.
 * @returns {{iso: string, ms: number}} Committer time.
 * @throws {Error} When the ref does not resolve.
 */
function refTime(cwd, ref) {
  const result = spawnSync('git', ['-C', cwd, 'show', '-s', '--format=%cI', '--end-of-options', ref], { encoding: 'utf8' })
  const iso = result.stdout.trim()
  if (result.status !== 0 || iso === '') throw new Error(`--since ${JSON.stringify(ref)} is not a git ref`)
  return { iso, ms: Date.parse(iso) }
}

/** Gate states the report counts per id. */
const COUNTED_STATES = Object.freeze(['passed', 'reused', 'failed', 'skipped'])

/**
 * The ledgers written at or after a cutoff, oldest first.
 *
 * @param {{cwd: string, cutoff: number}} input Repository root and cutoff in ms.
 * @returns {object[]} Matching ledgers.
 */
function ledgersSince({ cwd, cutoff }) {
  return readLedgers(resolve(cwd, ...LEDGER_HOME))
    .filter((ledger) => Date.parse(ledger.summary?.startedAt ?? '') >= cutoff)
    .sort((left, right) => String(left.summary?.startedAt).localeCompare(String(right.summary?.startedAt)))
}

/**
 * Tally one ledger's gate states into the report counts.
 *
 * @param {object} ledger Run ledger.
 * @param {Map<string, object>} counts Counts by gate id.
 * @returns {void}
 */
function tallyGateStates(ledger, counts) {
  for (const gate of ledger.gates ?? []) {
    const entry = counts.get(gate.id) ?? { passed: 0, reused: 0, failed: 0, skipped: 0 }
    if (COUNTED_STATES.includes(gate.state)) entry[gate.state] += 1
    counts.set(gate.id, entry)
  }
}

/**
 * Print the aggregate counts, sorted by gate id.
 *
 * @param {Map<string, object>} counts Counts by gate id.
 * @param {(line: string) => void} stdout Line sink.
 * @returns {void}
 */
function printGateCounts(counts, stdout) {
  for (const [id, entry] of [...counts].sort(([left], [right]) => left.localeCompare(right))) {
    stdout(`  ${id}: ${String(entry.passed)} passed, ${String(entry.reused)} reused, ${String(entry.failed)} failed, ${String(entry.skipped)} skipped`)
  }
}

/**
 * Aggregate the ledgers written at or after one git ref.
 *
 * @param {{since: string, cwd: string, stdout: (line: string) => void}} options Report request.
 * @returns {number} Exit code.
 */
function report({ since, cwd, stdout }) {
  const cutoff = refTime(cwd, since)
  const ledgers = ledgersSince({ cwd, cutoff: cutoff.ms })
  stdout(`gates report since ${since} (${cutoff.iso}): ${String(ledgers.length)} run(s)`)
  if (ledgers.length === 0) return 0
  const counts = new Map()
  for (const ledger of ledgers) {
    stdout(`  ${ledger.runId} ${ledger.mode} ${ledger.summary?.verdict} ${String(ledger.summary?.totalMs ?? '?')}ms`)
    tallyGateStates(ledger, counts)
  }
  printGateCounts(counts, stdout)
  return 0
}

/**
 * Run one `heavy:rerun` request and map its status to an exit code.
 *
 * @param {{runId: string}} parsed Rerun request.
 * @param {string} cwd Repository root.
 * @param {(line: string) => void} stdout Line sink.
 * @param {{rerunSpawn?: Function}} options Test seam.
 * @returns {number} 0 rerun requested, 3 approval required, 1 refused/failed, 2 usage.
 */
function runRerunCommand(parsed, cwd, stdout, options) {
  const result = runHeavyRerun({
    repoPath: cwd,
    runId: parsed.runId,
    ...(options.rerunSpawn === undefined ? {} : { spawn: options.rerunSpawn }),
  })
  stdout(describeHeavyRerun(result))
  if (result.status === 'rerun') return 0
  if (result.status === 'approval-required') return 3
  if (result.status === 'rejected') return 1
  return result.status === 'error' && /run id must be numeric/u.test(result.message) ? 2 : 1
}

/**
 * Run one `report --since` request and map a failure to a usage exit.
 *
 * @param {{since: string}} parsed Report request.
 * @param {string} cwd Repository root.
 * @param {(line: string) => void} stdout Line sink.
 * @param {(line: string) => void} stderr Error sink.
 * @returns {number} Exit code.
 */
function runReportCommand(parsed, cwd, stdout, stderr) {
  try {
    return report({ since: parsed.since, cwd, stdout })
  } catch (error) {
    stderr(`gates: ${error.message}`)
    return 2
  }
}

/**
 * Run one non-mode command, or return null when the parsed command is a mode.
 *
 * @param {{command: string}} parsed Parsed command.
 * @param {string} cwd Repository root.
 * @param {(line: string) => void} stdout Line sink.
 * @param {(line: string) => void} stderr Error sink.
 * @param {object} options Test seams passed to the rerun command.
 * @returns {number | null} Exit code, or null for a mode run.
 */
function runBuiltinCommand(parsed, cwd, stdout, stderr, options) {
  if (parsed.command === 'report') return runReportCommand(parsed, cwd, stdout, stderr)
  if (parsed.command === 'heavy-rerun') return runRerunCommand(parsed, cwd, stdout, options)
  return null
}

/**
 * Resolve a mode or single-gate request to the graph view and mode to run.
 *
 * @param {object} parsed Parsed command.
 * @param {object} graph Validated graph.
 * @param {(line: string) => void} stderr Error sink.
 * @returns {{graph: object, mode: string} | null} Target, or null after reporting an unknown name.
 */
function resolveRunTarget(parsed, graph, stderr) {
  if (parsed.command === 'run-gate') {
    if (!graph.gates.some((gate) => gate.id === parsed.gate)) {
      stderr(`gates: unknown gate "${parsed.gate}"; known gates: ${graph.gates.map((gate) => gate.id).join(', ')}`)
      return null
    }
    return { graph: { ...graph, modes: { ...graph.modes, run: [parsed.gate] } }, mode: 'run' }
  }
  if (!Object.hasOwn(graph.modes, parsed.mode)) {
    stderr(`gates: unknown mode "${parsed.mode}"; known modes: ${Object.keys(graph.modes).join(', ')}`)
    return null
  }
  return { graph, mode: parsed.mode }
}

/**
 * Run one resolved mode or single gate, or print its dry-run plan.
 *
 * @param {{parsed: object, target: {graph: object, mode: string}, cwd: string,
 *   stdout: (line: string) => void, env?: object, argv: string[]}} input Run context.
 * @returns {Promise<number>} Exit code.
 */
async function executeModeRun({ parsed, target, cwd, stdout, env, argv }) {
  const affected = parsed.affected ? affectedFromChange({ cwd, base: parsed.base }) : null
  const selection = selectGates(target.graph, target.mode, { affected, skip: parsed.skip })
  if (parsed.dryRun) {
    printPlan(selection, { failFast: parsed.failFast, max: parsed.max ?? defaultMaxGates() }, stdout)
    return 0
  }
  const result = await runGates({
    graph: target.graph,
    mode: target.mode,
    cwd,
    base: parsed.base,
    max: parsed.max,
    failFast: parsed.failFast,
    affected,
    skip: parsed.skip,
    commandsFile: parsed.commandsFile,
    reuse: parsed.reuse,
    argv,
    env,
    log: stdout,
  })
  printSummary(result.ledger, stdout)
  return result.exitCode
}

/**
 * Run the CLI and return its exit code instead of setting it.
 *
 * @param {string[]} argv Arguments after the script path.
 * @param {{cwd?: string, graph?: object, env?: object, stdout?: (line: string) => void, stderr?: (line: string) => void}} [options] Overrides for tests.
 * @returns {Promise<number>} Exit code.
 */
export async function main(argv, options = {}) {
  const stdout = options.stdout ?? ((line) => console.log(line))
  const stderr = options.stderr ?? ((line) => console.error(line))
  const cwd = options.cwd ?? process.cwd()
  const graph = options.graph ?? GRAPH
  let parsed
  try {
    parsed = parseGatesArgs(argv)
  } catch (error) {
    stderr(`gates: ${error.message}`)
    stderr(USAGE)
    return 2
  }
  if (parsed.command === 'help') {
    stdout(USAGE)
    return 0
  }
  try {
    validateGraph(graph)
  } catch (error) {
    stderr(`FAIL gates: ${error.message}`)
    return 2
  }
  const builtin = runBuiltinCommand(parsed, cwd, stdout, stderr, options)
  if (builtin !== null) return builtin
  const target = resolveRunTarget(parsed, graph, stderr)
  if (target === null) return 2
  try {
    return await executeModeRun({ parsed, target, cwd, stdout, env: options.env, argv })
  } catch (error) {
    stderr(`gates: ${error.message}`)
    return 2
  }
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  }).catch((error) => {
    console.error(`gates: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
  })
}
