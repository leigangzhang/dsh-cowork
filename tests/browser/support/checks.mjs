/**
 * Named check ledger for the real-browser lane.
 *
 * A scenario module records one named check per behavioural claim with
 * `check('<name>', conditionOrThunk, detail)`. The name is a stable evidence id:
 * `tests/acceptance/invariants.json` cites `browser:<scenario>#<check>` and the
 * runner records the same name. `scenarioCheckNames` scans module source
 * instead of executing it, so `npm run check:repo-rules` can reject a citation of a name
 * that no longer exists.
 *
 * Only a quoted string literal counts as a name. A template literal or variable
 * is a dynamic name: it has no static identity, so it is reported rather than
 * silently disappearing from the ledger. The runner also compares the recorded
 * names with this scan for every scenario it runs, so a call the scan cannot
 * read fails the lane instead of becoming invisible.
 *
 * The ledger also collects the timing samples the browser lane publishes:
 * `recordTiming` appends one measured duration to the active scenario record.
 */

/** The `check(` prefix, used to count calls the literal pattern skipped. */
const CHECK_CALL = /(?<![.\w])check\(/g

/** A `check(` call whose first argument is a single or double quoted literal. */
const CHECK_LITERAL = /(?<![.\w])check\(\s*(['"])([^'"]+)\1/g

/**
 * Remove comments before scanning, so a commented-out assertion is not a
 * declared check. Full-line `//` comments and every block comment are removed;
 * a `//` inside a string is left alone because it is not at line start.
 *
 * @param {string} source Scenario module source.
 * @returns {string} Source without comments.
 */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

/**
 * Occurrence counts of the literal check names.
 *
 * @param {RegExpMatchArray[]} matches Literal call matches.
 * @returns {Map<string, number>} Name to occurrence count.
 */
function countCheckNames(matches) {
  const names = new Map()
  for (const [, , name] of matches) names.set(name, (names.get(name) ?? 0) + 1)
  return names
}

/**
 * Problems where a `check` call has no readable string literal.
 *
 * @param {number} calls Every `check(` occurrence.
 * @param {number} literals Calls whose first argument is a quoted literal.
 * @returns {string[]} Violations.
 */
function dynamicNameProblems(calls, literals) {
  if (calls === literals) return []
  return [`the module has ${calls}>${literals} check call(s) that do not start with a quoted literal; a check name must be a stable string literal`]
}

/**
 * Problems where a module declares the same check name twice.
 *
 * @param {Map<string, number>} names Occurrence counts.
 * @returns {string[]} Violations.
 */
function duplicateNameProblems(names) {
  return [...names]
    .filter(([, count]) => count > 1)
    .map(([name, count]) => `the module declares check name ${JSON.stringify(name)} ${count} times; a check name is a unique evidence id`)
}

/**
 * The stable check names one browser scenario module declares.
 *
 * @param {string} source Scenario module source.
 * @returns {{ names: Map<string, number>, problems: string[] }} Names with their occurrence count, and every dynamic or duplicated name.
 */
export function scenarioCheckNames(source) {
  const code = stripComments(source)
  const calls = code.match(CHECK_CALL)?.length ?? 0
  const matches = [...code.matchAll(CHECK_LITERAL)]
  const names = countCheckNames(matches)
  return {
    names,
    problems: [...dynamicNameProblems(calls, matches.length), ...duplicateNameProblems(names)],
  }
}

/**
 * Every scenario's static ledger, keyed by browser manifest scenario id.
 *
 * The manifest names the module path, so the guard and the runner resolve the
 * same file. A module that cannot be read is a problem, not a silent skip.
 *
 * @param {{ scenarios: Array<{ id: string, module: string }>, readText: (path: string) => string }} input
 * @returns {{ ledger: Map<string, { names: Map<string, number>, problems: string[] }>, problems: string[] }} Ledgers and their problems.
 */
export function scenarioCheckLedger({ scenarios, readText }) {
  const ledger = new Map()
  const problems = []
  for (const scenario of scenarios) {
    let source
    try {
      source = readText(scenario.module)
    } catch {
      problems.push(`browser scenario ${scenario.id} has no module at ${scenario.module}`)
      continue
    }
    const parsed = scenarioCheckNames(source)
    ledger.set(scenario.id, parsed)
    problems.push(...parsed.problems.map((problem) => `browser scenario ${scenario.id}: ${problem}`))
  }
  return { ledger, problems }
}

/**
 * Problems in the browser manifest's structure and declared checks.
 *
 * The executable registry check stays in the lane (it imports the modules);
 * this part is shared so `npm run check:repo-rules` can validate the manifest without
 * booting Chromium.
 *
 * @param {object} manifest Parsed `tests/browser/manifest.json`.
 * @param {Map<string, { names: Map<string, number>, problems: string[] }>} ledger Static ledgers.
 * @returns {string[]} Violations.
 */
export function browserManifestProblems(manifest, ledger) {
  if (manifest === null || typeof manifest !== 'object') return ['browser manifest: must be an object']
  const header = manifestHeaderProblems(manifest)
  if (!Array.isArray(manifest.scenarios)) return [...header, 'browser manifest: scenarios must be an array']
  const rows = manifest.scenarios.flatMap((scenario) => manifestScenarioProblems(scenario, manifest.env, ledger))
  return [...header, ...duplicateIdProblems(manifest.scenarios), ...rows]
}

/** Problems in the manifest's version, environment, and scenario list. */
function manifestHeaderProblems(manifest) {
  const problems = []
  if (manifest.formatVersion !== 1) problems.push('browser manifest: formatVersion must be 1')
  if (typeof manifest.env !== 'string' || manifest.env === '') problems.push('browser manifest: env must name the browser environment')
  if (manifest.scenarios !== undefined && !Array.isArray(manifest.scenarios)) problems.push('browser manifest: scenarios must be an array')
  return problems
}

/** Problems where two scenarios share an id. */
function duplicateIdProblems(scenarios) {
  const seen = new Set()
  const problems = []
  for (const scenario of scenarios) {
    if (typeof scenario?.id !== 'string') continue
    if (seen.has(scenario.id)) problems.push(`browser manifest: duplicate scenario id ${scenario.id}`)
    seen.add(scenario.id)
  }
  return problems
}

/** Problems in one scenario entry; a malformed entry is one violation. */
function manifestScenarioProblems(scenario, env, ledger) {
  if (scenario === null || typeof scenario !== 'object') return ['browser manifest: every scenario must be an object']
  if (typeof scenario.id !== 'string' || scenario.id === '') return ['browser manifest: every scenario needs an id']
  return [...scenarioShapeProblems(scenario, env), ...scenarioDeclaredProblems(scenario, ledger)]
}

function scenarioEnvProblems(scenario, env) {
  if (scenario.env !== env) return [`browser scenario ${scenario.id}: env must be ${String(env)}`]
  return []
}

function scenarioModuleProblems(scenario) {
  if (typeof scenario.module !== 'string' || scenario.module === '') return [`browser scenario ${scenario.id}: module must be a path`]
  return []
}

function scenarioPhaseProblems(scenario) {
  if (scenario.phase !== 'before-reload' && scenario.phase !== 'after-reload') {
    return [`browser scenario ${scenario.id}: phase must be before-reload or after-reload`]
  }
  return []
}

function scenarioHostProblems(scenario) {
  if (scenario.host === undefined || scenario.host === 'legacy' || scenario.host === 'plan') return []
  return [`browser scenario ${scenario.id}: host must be legacy or plan when declared`]
}

function scenarioPlanHostProblems(scenario) {
  if (scenario.host === 'plan' && scenario.phase !== 'before-reload') {
    return [`browser scenario ${scenario.id}: plan-host scenarios run in the before-reload phase`]
  }
  return []
}

function scenarioJourneyProblems(scenario) {
  if (!Array.isArray(scenario.journeys) || scenario.journeys.length === 0) {
    return [`browser scenario ${scenario.id}: journeys must be a non-empty array`]
  }
  return []
}

/** Problems in one scenario's fields. */
function scenarioShapeProblems(scenario, env) {
  return [
    ...scenarioEnvProblems(scenario, env),
    ...scenarioModuleProblems(scenario),
    ...scenarioPhaseProblems(scenario),
    ...scenarioHostProblems(scenario),
    ...scenarioPlanHostProblems(scenario),
    ...scenarioJourneyProblems(scenario),
  ]
}

/** Problems where one scenario module declares no named check. */
function scenarioDeclaredProblems(scenario, ledger) {
  const declared = ledger.get(scenario.id)
  if (declared !== undefined && declared.names.size > 0) return []
  return [`browser scenario ${scenario.id}: declares no named check`]
}

/**
 * Compare the static names of one scenario module with its executed names.
 *
 * @param {{ names: Map<string, number> }} declared Static ledger.
 * @param {string[]} executed Names recorded while the scenario ran.
 * @returns {string[]} Violations.
 */
export function checkNameProblems(declared, executed) {
  const problems = []
  const recorded = new Set(executed)
  for (const name of declared.names.keys()) {
    if (!recorded.has(name)) problems.push(`declared check ${JSON.stringify(name)} did not run`)
  }
  const known = new Set(declared.names.keys())
  for (const name of executed) {
    if (!known.has(name)) problems.push(`recorded check ${JSON.stringify(name)} is not a static check name`)
  }
  return problems
}

// ---------------------------------------------------------------------------
// run ledger
// ---------------------------------------------------------------------------

/** The ledger of the scenario that is currently running, or undefined. */
let activeRun

/**
 * Start the ledger for one scenario. Starting a second run before the first
 * finished is a harness bug, not a scenario failure.
 *
 * @param {string} scenarioId Manifest scenario id.
 * @returns {{ scenarioId: string, checks: Array<{ name: string, passed: boolean, detail: string }>, timings: Map<string, number[]> }} The new run record.
 */
export function beginCheckRun(scenarioId) {
  if (activeRun !== undefined) {
    throw new Error(`a browser check run for ${activeRun.scenarioId} is already active`)
  }
  activeRun = { scenarioId, checks: [], timings: new Map() }
  return activeRun
}

/**
 * Finish the active run and return its record.
 *
 * @returns {{ scenarioId: string, checks: Array<{ name: string, passed: boolean, detail: string }>, timings: Map<string, number[]> }} The finished run record.
 */
export function finishCheckRun() {
  if (activeRun === undefined) throw new Error('no browser check run is active')
  const finished = activeRun
  activeRun = undefined
  return finished
}

/**
 * Record one named check.
 *
 * `condition` is a boolean, a promise of a boolean, or a thunk that returns
 * either. A thunk lets one named claim group its detailed assertions; a thrown
 * assertion still fails the check and keeps its message in `detail`, so the
 * failure names the claim and the exact assertion.
 *
 * A name that repeats inside the scenario is red: names are evidence ids, and a
 * duplicate would make `browser:<scenario>#<check>` ambiguous.
 *
 * @param {string} name Stable check name.
 * @param {boolean | Promise<boolean> | (() => boolean | undefined | Promise<boolean | undefined>)} condition Check condition.
 * @param {string} [detail] Evidence recorded on success, or the failure description.
 * @returns {Promise<void>}
 */
export async function check(name, condition, detail = '') {
  if (activeRun === undefined) throw new Error('check() ran outside an active browser check run')
  if (typeof name !== 'string' || name.trim() === '') throw new Error('a browser check needs a non-empty string name')
  if (activeRun.checks.some((entry) => entry.name === name)) {
    throw new Error(`browser scenario ${activeRun.scenarioId}: duplicate check name ${JSON.stringify(name)}; a check name is a unique evidence id`)
  }
  try {
    const outcome = typeof condition === 'function' ? await condition() : await condition
    if (outcome === false) throw new Error(typeof detail === 'string' && detail !== '' ? detail : 'the check condition is false')
    activeRun.checks.push({ name, passed: true, detail: String(detail ?? '') })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    activeRun.checks.push({ name, passed: false, detail: message })
    throw new Error(`${activeRun.scenarioId}: ${name}: ${message}`, { cause: error })
  }
}

/**
 * Append one timing sample to the active scenario.
 *
 * @param {string} metric Stable metric name, e.g. `overviewMs`.
 * @param {number} milliseconds Measured duration.
 * @returns {void}
 */
export function recordTiming(metric, milliseconds) {
  if (activeRun === undefined) throw new Error('recordTiming() ran outside an active browser check run')
  if (typeof metric !== 'string' || metric.trim() === '') throw new Error('a timing sample needs a metric name')
  if (!Number.isFinite(milliseconds) || milliseconds < 0) throw new Error(`timing sample ${metric} must be a non-negative number`)
  if (!activeRun.timings.has(metric)) activeRun.timings.set(metric, [])
  activeRun.timings.get(metric).push(milliseconds)
}

/**
 * Merge every scenario's timing samples by metric.
 *
 * @param {Array<{ timings: Map<string, number[]> }>} runs Finished run records.
 * @returns {Record<string, number[]>} Samples by metric.
 */
export function mergedTimings(runs) {
  const merged = {}
  for (const run of runs) {
    for (const [metric, samples] of run.timings) {
      if (!Array.isArray(merged[metric])) merged[metric] = []
      merged[metric].push(...samples)
    }
  }
  return merged
}
