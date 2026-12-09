/**
 * Shared primitives for the executable verification contract.
 *
 * Constants, small predicates, and the rule-list helpers every contract module
 * uses. Keeping them here prevents the rule modules from importing each other
 * and keeps each file under the single-read size limit.
 */

/** Catalog format owned by PLAN-V0.3 V1. */
export const FORMAT_VERSION = 2
/** Environment registry format owned by PLAN-V0.3 V2. */
export const ENVIRONMENT_FORMAT_VERSION = 2
/** How closely one environment matches a real user's repository; only `default` counts as proof on its own. */
export const FIDELITIES = ['default', 'variant', 'test-only']
/** The `fidelity` value whose passing checks can support a `holds` claim. */
export const DEFAULT_FIDELITY = 'default'

export const STATUSES = ['holds', 'violated', 'unverified']
export const SEVERITIES = ['critical', 'high', 'medium', 'low']
export const REACH = ['state', 'external-boundary', 'user-flow', 'cross-process', 'ui', 'model', 'nonfunctional']
export const LANES = ['unit', 'seam', 'keyless-e2e', 'browser', 'live', 'budget', 'transcript']
export const CHECK_STATES = ['passing', 'missing', 'blocked']
export const CHECK_SOURCES = ['plan', 'homepage', 'livetest', 'ki']
/** How a check's negative control is executed. */
export const CONTROL_KINDS = ['mutation', 'fault', 'budget-fixture']
/** The metrics a budget check may declare. */
export const BUDGET_METRICS = ['latency-ms', 'count', 'bytes']
/**
 * The largest per-key ratio a latency budget target may keep over its measured
 * baseline. Raising a target beyond it needs a new decision record with three
 * same-environment measurements (PLAN-V0.4 §4.7).
 */
export const BUDGET_RATCHET = 3
/** The negative-control kind each lane's runner implements. */
export const CONTROL_KIND_BY_LANE = {
  unit: 'mutation',
  seam: 'mutation',
  'keyless-e2e': 'fault',
  browser: 'fault',
  live: 'fault',
  transcript: 'fault',
  budget: 'budget-fixture',
}

/**
 * A responsible plan step: `v0.<minor>/<step id>`, e.g. `v0.6/T2` or `v0.3/V8`.
 *
 * The step id is an uppercase letter, a number, and at most one lowercase
 * suffix (`L2b`). PLAN-V0.6 §4.2 owns the format; the retired `R<n>` and bare
 * `V<n>` forms are rejected so an owner always names the version it belongs to.
 */
export const OWNER = /^v0\.(\d+)\/([A-Z]\d+[a-z]?)$/
/** A reconnaissance finding id, e.g. `H1` or `L12`. */
export const FINDING = /^[A-Z]\d+$/
/** A known-issue row id, e.g. `KI-26`. */
export const KI_ID = /^KI-\d+$/
export const INVARIANT_ID = /^INV-[A-Z]+-\d+$/
export const JOURNEY_ID = /^J-[A-Z0-9-]+$/

/** The one glob a journey may not use: it would prove nothing about ownership. */
export const CATCH_ALL_PATH = /^src(?:\/\*\*|\/\*\*\/\*)$/
/** A token that promises no product change without listing an invariant. */
export const NO_CHANGE_STATEMENT = /不改变(?:任何)?产品承诺|不新增(?:任何)?产品不变量|does not change a product invariant|no product invariant/i
export const INVARIANT_REF = /\bINV-[A-Z]+-\d+\b/g
export const FAILING_EXPECTED = 'failing-expected'
export const DEFAULT_ENV = 'default'
export const SEAM_SIDES = ['producer', 'consumer']

export const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
export const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== ''
export const isString = (value) => typeof value === 'string'
export const isStringArray = (value) => Array.isArray(value) && value.every(isString)
export const isNonEmptyStringArray = (value) => Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString)
export const isPositiveNumber = (value) => Number.isFinite(value) && value > 0
export const oneOf = (value, allowed) => allowed.includes(value)
export const hasHeading = (text, heading) => text.split('\n').some((line) => line.trim() === heading)
export const ownerList = (value) => isNonEmptyStringArray(value) && value.every((name) => OWNER.test(name))
export const rule = (ok, message) => (ok ? null : message)

/**
 * The version plan an owner names, or null when the owner is malformed.
 *
 * @param {string} owner Declared owner.
 * @returns {string | null} Repo-relative `PLAN.md` path.
 */
export function ownerPlanPath(owner) {
  const match = OWNER.exec(String(owner))
  return match === null ? null : `docs/plan/v0.${match[1]}/PLAN.md`
}

/**
 * The step id an owner names, or null when the owner is malformed.
 *
 * @param {string} owner Declared owner.
 * @returns {string | null} Step id such as `T2`.
 */
export function ownerStepId(owner) {
  const match = OWNER.exec(String(owner))
  return match === null ? null : match[2]
}

/**
 * Problems in well-formed owners that name no step in their version plan.
 *
 * Malformed names stay with {@link ownerList}; this rule only judges names that
 * already match `OWNER`, so one bad value is reported once. PLAN-V0.6 G2 wants
 * every owner to point at a step that exists, which a shape check cannot prove.
 *
 * @param {unknown} value Declared owner list.
 * @param {(path: string) => string} readText Repo-relative file reader.
 * @returns {string[]} One message per missing plan or missing step heading.
 */
export function ownerTargetProblems(value, readText) {
  if (!Array.isArray(value)) return []
  const problems = []
  for (const name of value) {
    if (!isNonEmptyString(name) || !OWNER.test(name)) continue
    const plan = ownerPlanPath(name)
    let text = null
    try {
      text = readText(plan)
    } catch {
      text = null
    }
    if (typeof text !== 'string') {
      problems.push(`owner ${name} needs ${plan}, which does not exist`)
      continue
    }
    const step = ownerStepId(name)
    if (!new RegExp(`^###\\s+${step}\\.`, 'm').test(text)) problems.push(`owner ${name} names no step ${step} in ${plan}`)
  }
  return problems
}

/**
 * Apply a list of field rules to one record.
 *
 * @param {string} label Record label for messages.
 * @param {Array<string | null>} outcomes One entry per rule; null when accepted.
 * @returns {string[]} One message per violated rule.
 */
export function ruleProblems(label, outcomes) {
  const problems = []
  for (const problem of outcomes) {
    if (problem !== null) problems.push(`${label}: ${problem}`)
  }
  return problems
}

/**
 * Append problems to an accumulator.
 *
 * @param {string[]} problems Accumulator.
 * @param {string[]} nested More problems.
 * @returns {string[]} The same accumulator.
 */
export function addProblems(problems, nested) {
  problems.push(...nested)
  return problems
}

/**
 * Whether `text` registers a test whose name is exactly `name` as a string
 * literal; nested `t.test(...)` counts too.
 *
 * @param {string} text Test-file source.
 * @param {string} name The literal test name.
 * @returns {boolean} True when a `test(` call opens with that literal.
 */
export function registersTest(text, name) {
  return ["'", '"', '`'].some((quote) => text.includes(`test(${quote}${name}${quote}`))
}
