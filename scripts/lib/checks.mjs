/**
 * Static check-name ledger for the versioned E2E scenarios.
 *
 * A scenario's `ctx.check('<name>', …)` call makes `name` a stable evidence id:
 * the invariant catalog cites `e2e:<scenario>#<check>`, and the runner records
 * the same name. The scan reads the module source instead of executing it, so
 * `npm run check:repo-rules` can reject a citation of a name that no longer exists.
 *
 * Only a quoted string literal counts. A template literal or a variable is a
 * dynamic name: it has no static identity, so it is reported instead of
 * silently disappearing from the ledger. The runner also compares the recorded
 * names with this scan on every green scenario, so a call the scan cannot read
 * fails the lane rather than becoming invisible.
 */

/** The `ctx.check(` prefix, used to count calls the literal pattern skipped. */
const CHECK_CALL = /ctx\.check\(/g

/** A `ctx.check(` call whose first argument is a single or double quoted literal. */
const CHECK_LITERAL = /ctx\.check\(\s*(['"])([^'"]+)\1/g

/**
 * Remove comments before scanning, so a commented-out assertion is not a
 * declared check. Full-line `//` comments and every `/* … *\/` block are
 * removed; a `//` inside a string is left alone because it is not at line start.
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
 * Problems where a `ctx.check` call has no readable string literal.
 *
 * @param {number} calls Every `ctx.check(` occurrence.
 * @param {number} literals Calls whose first argument is a quoted literal.
 * @returns {string[]} Violations.
 */
function dynamicNameProblems(calls, literals) {
  if (calls === literals) return []
  return [`the scenario has ${calls}>${literals} ctx.check call(s) that do not start with a quoted literal; a check name must be a stable string literal`]
}

/**
 * Problems where a scenario declares the same check name twice.
 *
 * @param {Map<string, number>} names Occurrence counts.
 * @returns {string[]} Violations.
 */
function duplicateNameProblems(names) {
  return [...names]
    .filter(([, count]) => count > 1)
    .map(([name, count]) => `the scenario declares check name ${JSON.stringify(name)} ${count} times; a check name is a unique evidence id`)
}

/**
 * The stable check names one scenario module declares.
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
 * Every scenario's ledger, keyed by manifest scenario id.
 *
 * A scenario module is `tests/e2e/scenarios/<id>.mjs`; the runner and the
 * contract guard both resolve the file by that convention.
 *
 * @param {{ scenarioIds: string[], readText: (path: string) => string }} input
 * @returns {{ ledger: Map<string, { names: Map<string, number>, problems: string[] }>, problems: string[] }} Ledgers and their problems.
 */
export function scenarioCheckLedger({ scenarioIds, readText }) {
  const ledger = new Map()
  const problems = []
  for (const id of scenarioIds) {
    const path = `tests/e2e/scenarios/${id}.mjs`
    let source
    try {
      source = readText(path)
    } catch {
      problems.push(`scenario ${id} has no module at ${path}`)
      continue
    }
    const parsed = scenarioCheckNames(source)
    ledger.set(id, parsed)
    problems.push(...parsed.problems.map((problem) => `scenario ${id}: ${problem}`))
  }
  return { ledger, problems }
}
