import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { E2E_ENVIRONMENTS } from '../e2e/support/fixture.mjs'

/**
 * The product-invariant catalog and its environment registry, as executable
 * structure.
 *
 * `tests/acceptance/invariants.json` is the one home for what the plugin
 * promises its user; each invariant lists the checks that prove or will prove
 * it, and `tests/acceptance/environments.json` registers the environments those
 * checks run in. This guard proves the real catalog is well formed, that every
 * evidence reference resolves to a literally registered `test(...)` or a
 * keyless scenario in `tests/e2e/manifest.json`, that every check and every
 * scenario declares a registered environment, that the fixture's own
 * environment ids are registered too, that `violated` and `holds` carry what
 * their status claims, and that a `seam` check names an existing producer and
 * consumer module. Each rule is proven to reject a synthetic counterexample.
 * The rules come from the framework proposal
 * (`.agents/notes/proposed/testing/2026-11-30-invariant-first-verification.md`).
 */
const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')

const STATUSES = new Set(['holds', 'violated', 'unverified'])
const LANES = new Set(['unit', 'seam', 'keyless-e2e', 'browser', 'live', 'budget'])
const STATES = new Set(['passing', 'missing', 'failing-expected'])
const CHECK_SOURCES = new Set(['plan', 'homepage', 'livetest', 'ki'])
/** A responsible proposal (`R8`) or the known-issues list (`KI`). */
const OWNER = /^(R\d+|KI)$/
/** A finding id from a reconnaissance record, e.g. `H1` or `L12`. */
const FINDING = /^[A-Z]\d+$/
const KI_ID = /^KI-\d+$/
const DEFAULT_ENV = 'default'
const SEAM_SIDES = ['producer', 'consumer']

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== ''
const isStringArray = (value) => Array.isArray(value) && value.every(isNonEmptyString)
const isPositiveNumber = (value) => Number.isFinite(value) && value > 0

/**
 * Whether `text` registers a test whose name is exactly `name` as a string
 * literal; nested `t.test(...)` counts too.
 *
 * @param {string} text Test-file source.
 * @param {string} name The literal test name.
 * @returns {boolean} True when a `test(` call opens with that literal.
 */
function registersTest(text, name) {
  return ["'", '"', '`'].some((quote) => text.includes(`test(${quote}${name}${quote}`))
}

/**
 * Problems in one environment record.
 *
 * @param {string} label Position label for messages.
 * @param {unknown} env The environment record.
 * @param {Set<string>} ids Registered environment ids, updated in place.
 * @param {(path: string) => boolean} fileExists Repo-relative file probe.
 * @returns {string[]} Violations.
 */
function environmentRecordProblems(label, env, ids, fileExists) {
  if (!isObject(env) || !isNonEmptyString(env.id)) return [`${label}: id must be a non-empty string`]
  const problems = []
  if (ids.has(env.id)) problems.push(`environment ${env.id}: duplicate id`)
  ids.add(env.id)
  if (!isNonEmptyString(env.description)) problems.push(`environment ${env.id}: description is required`)
  if (env.id !== DEFAULT_ENV && !isNonEmptyString(env.reason)) {
    problems.push(`environment ${env.id}: a non-default environment must state its reason`)
  }
  problems.push(...environmentSourceProblems(env, fileExists))
  return problems
}

/**
 * Problems in one environment record's source list.
 *
 * @param {object} env The environment record.
 * @param {(path: string) => boolean} fileExists Repo-relative file probe.
 * @returns {string[]} Violations.
 */
function environmentSourceProblems(env, fileExists) {
  if (!isStringArray(env.sources) || env.sources.length === 0) {
    return [`environment ${env.id}: sources must be a non-empty array of paths`]
  }
  return env.sources
    .filter((path) => !fileExists(path))
    .map((path) => `environment ${env.id}: source ${path} does not exist`)
}

/**
 * Problems in the environment registry.
 *
 * @param {unknown} registry Parsed `environments.json`.
 * @param {(path: string) => boolean} fileExists Repo-relative file probe.
 * @returns {{ problems: string[], ids: Set<string> }} Violations and the registered ids.
 */
function environmentProblems(registry, fileExists) {
  if (!isObject(registry) || registry.formatVersion !== 1 || !Array.isArray(registry.environments)) {
    return { problems: ['environments: formatVersion must be 1 and environments an array'], ids: new Set() }
  }
  const problems = []
  const ids = new Set()
  for (const [index, env] of registry.environments.entries()) {
    problems.push(...environmentRecordProblems(`environments[${index}]`, env, ids, fileExists))
  }
  if (!ids.has(DEFAULT_ENV)) problems.push(`environments: the ${DEFAULT_ENV} environment is not registered`)
  return { problems, ids }
}

/**
 * Problems in the environment each E2E scenario declares.
 *
 * The manifest owns the scenario-to-environment declaration; a scenario that
 * names no environment cannot be checked against the registry and one that
 * names an unregistered id would run in an undeclared shape.
 *
 * @param {unknown} manifest Parsed `tests/e2e/manifest.json`.
 * @param {Set<string>} envIds Registered environment ids.
 * @returns {string[]} Violations.
 */
function scenarioEnvironmentProblems(manifest, envIds) {
  const scenarios = isObject(manifest) && Array.isArray(manifest.scenarios) ? manifest.scenarios : null
  if (scenarios === null || scenarios.length === 0) {
    return ['tests/e2e/manifest.json must declare a non-empty scenarios array']
  }
  return scenarios.flatMap((scenario, index) => {
    const where = `manifest.scenarios[${index}]`
    if (!isObject(scenario) || !isNonEmptyString(scenario.environment)) {
      return [`${where}: environment is required`]
    }
    return envIds.has(scenario.environment)
      ? []
      : [`${where}: environment ${scenario.environment} is not registered in environments.json`]
  })
}

/**
 * Problems in the environment ids the E2E fixture can declare.
 *
 * The fixture and the invariant catalog must agree on the registry: a fixture
 * environment that `environments.json` does not register is an undeclared test
 * environment even when no check names it yet.
 *
 * @param {unknown} fixtureEnvironments Environment ids the fixture declares.
 * @param {Set<string>} envIds Registered environment ids.
 * @returns {string[]} Violations.
 */
function fixtureEnvironmentProblems(fixtureEnvironments, envIds) {
  if (!isStringArray(fixtureEnvironments) || fixtureEnvironments.length === 0) {
    return ['fixture environments must be a non-empty array of environment ids']
  }
  return fixtureEnvironments
    .filter((id) => !envIds.has(id))
    .map((id) => `fixture environment ${id} is not registered in environments.json`)
}

/**
 * Problems in one evidence reference.
 *
 * @param {string} label Check label for messages.
 * @param {string} ref `<test file>#<test name>` or `e2e:<scenario id>`.
 * @param {object} ctx Probes and the manifest's keyless ids.
 * @returns {string[]} Violations.
 */
function evidenceProblems(label, ref, { fileExists, readText, keylessIds }) {
  if (ref.startsWith('e2e:')) {
    const id = ref.slice('e2e:'.length)
    return keylessIds.has(id) ? [] : [`${label}: evidence ${ref} is not a keyless scenario in tests/e2e/manifest.json`]
  }
  const hash = ref.indexOf('#')
  if (hash <= 0 || hash === ref.length - 1) return [`${label}: evidence ${ref} must be <test file>#<test name> or e2e:<id>`]
  const file = ref.slice(0, hash)
  const name = ref.slice(hash + 1)
  if (!fileExists(file)) return [`${label}: evidence file ${file} does not exist`]
  return registersTest(readText(file), name) ? [] : [`${label}: ${file} registers no test named ${JSON.stringify(name)}`]
}

/**
 * Problems in one check's fixed field set (lane, state, description, source, ki).
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @returns {string[]} Violations.
 */
function checkFieldProblems(label, check) {
  const problems = []
  if (!LANES.has(check.lane)) problems.push(`${label}: lane ${String(check.lane)} is not allowed`)
  if (!STATES.has(check.state)) problems.push(`${label}: state ${String(check.state)} is not allowed`)
  if (!isNonEmptyString(check.description)) problems.push(`${label}: description is required`)
  if (check.source !== undefined && !CHECK_SOURCES.has(check.source)) problems.push(`${label}: source ${String(check.source)} is not allowed`)
  if (check.ki !== undefined && check.ki !== null && !KI_ID.test(String(check.ki))) problems.push(`${label}: ki must be KI-<n> or null`)
  return problems
}

/**
 * Problems in one check's evidence list and its state/evidence agreement.
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @param {object} ctx Probes and the manifest's keyless ids.
 * @returns {string[]} Violations.
 */
function checkEvidenceProblems(label, check, ctx) {
  if (!isStringArray(check.evidence)) return [`${label}: evidence must be an array of references`]
  const problems = []
  if (check.state === 'missing' && check.evidence.length > 0) problems.push(`${label}: a missing check cites no evidence`)
  if (check.state !== 'missing' && check.evidence.length === 0) problems.push(`${label}: a ${check.state} check needs evidence`)
  for (const ref of check.evidence) problems.push(...evidenceProblems(label, ref, ctx))
  return problems
}

/**
 * Problems in one side of a seam check.
 *
 * @param {string} label Check label for messages.
 * @param {string} side `producer` or `consumer`.
 * @param {unknown} path Declared module path.
 * @param {(path: string) => boolean} fileExists Repo-relative file probe.
 * @returns {string[]} Violations.
 */
function seamSideProblems(label, side, path, fileExists) {
  if (!isNonEmptyString(path)) return [`${label}: a seam check needs a ${side} module path`]
  return fileExists(path) ? [] : [`${label}: ${side} ${path} does not exist`]
}

/**
 * Problems in a seam check's producer and consumer modules.
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @param {(path: string) => boolean} fileExists Repo-relative file probe.
 * @returns {string[]} Violations.
 */
function checkSeamProblems(label, check, fileExists) {
  if (check.lane !== 'seam') return []
  return SEAM_SIDES.flatMap((side) => seamSideProblems(label, side, check[side], fileExists))
}

/**
 * Problems in a budget check's measured baseline and target.
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @returns {string[]} Violations.
 */
function checkBudgetProblems(label, check) {
  if (check.lane !== 'budget') return []
  const problems = []
  const baseline = check.baselineMs
  if (!isObject(baseline) || Object.keys(baseline).length === 0
    || !Object.values(baseline).every(isPositiveNumber)) {
    problems.push(`${label}: a budget check needs baselineMs with positive measured values`)
  }
  if (check.targetMs !== null && !isPositiveNumber(check.targetMs)) {
    problems.push(`${label}: targetMs must be null or a positive number`)
  }
  return problems
}

/**
 * Problems in one check.
 *
 * @param {string} label `INV-x/check-id` for messages.
 * @param {object} check The check record.
 * @param {object} ctx Probes, registered environments, and keyless ids.
 * @returns {string[]} Violations.
 */
function checkProblems(label, check, ctx) {
  return [
    ...checkFieldProblems(label, check),
    ...(ctx.envIds.has(check.env) ? [] : [`${label}: env ${String(check.env)} is not registered in environments.json`]),
    ...checkEvidenceProblems(label, check, ctx),
    ...checkSeamProblems(label, check, ctx.fileExists),
    ...checkBudgetProblems(label, check),
  ]
}

/**
 * Read a string array, recording one problem when the value is not one.
 *
 * @param {unknown} value Candidate array.
 * @param {string} problem Message for a wrong shape.
 * @param {string[]} problems Problem accumulator.
 * @returns {string[] | null} The array, or null when malformed.
 */
function stringArrayOrNull(value, problem, problems) {
  if (isStringArray(value)) return value
  problems.push(problem)
  return null
}

/**
 * Problems in the `sources` references of one invariant.
 *
 * @param {string} id Invariant id for messages.
 * @param {string[] | null} sources Declared sources.
 * @param {(path: string) => boolean} fileExists Repo-relative file probe.
 * @returns {string[]} Violations.
 */
function invariantSourceProblems(id, sources, fileExists) {
  return (sources ?? [])
    .filter((source) => !FINDING.test(source) && !fileExists(source))
    .map((source) => `${id}: source ${source} is neither a finding id nor an existing file`)
}

/**
 * Problems in the `owner` values of one invariant.
 *
 * @param {string} id Invariant id for messages.
 * @param {string[] | null} owner Declared owners.
 * @returns {string[]} Violations.
 */
function invariantOwnerProblems(id, owner) {
  return (owner ?? [])
    .filter((name) => !OWNER.test(name))
    .map((name) => `${id}: owner ${name} must be R<n> or KI`)
}

/**
 * Problems a `violated` invariant owes its reader.
 *
 * @param {string} id Invariant id for messages.
 * @param {object} invariant The invariant record.
 * @param {string[] | null} sources Declared sources.
 * @param {string[] | null} owner Declared owners.
 * @returns {string[]} Violations.
 */
function invariantStatusProblems(id, invariant, sources, owner) {
  if (invariant.status !== 'violated') return []
  const problems = []
  if ((sources ?? []).length === 0) problems.push(`${id}: a violated invariant must cite its finding sources`)
  if ((owner ?? []).length === 0) problems.push(`${id}: a violated invariant must name its owner`)
  return problems
}

/**
 * Problems in one invariant's checks, including check id uniqueness.
 *
 * @param {string} id Invariant id for messages.
 * @param {unknown} checks Declared checks.
 * @param {Set<string>} checkIds Check ids seen across the catalog, updated in place.
 * @param {object} ctx Probes, registered environments, and keyless ids.
 * @returns {string[]} Violations.
 */
function invariantChecksProblems(id, checks, checkIds, ctx) {
  if (!Array.isArray(checks)) return [`${id}: checks must be an array`]
  const problems = []
  for (const [index, check] of checks.entries()) {
    if (!isObject(check) || !isNonEmptyString(check.id)) {
      problems.push(`${id}: checks[${index}] id must be a non-empty string`)
      continue
    }
    if (checkIds.has(check.id)) problems.push(`${id}/${check.id}: duplicate check id`)
    checkIds.add(check.id)
    problems.push(...checkProblems(`${id}/${check.id}`, check, ctx))
  }
  return problems
}

/**
 * Problems in one invariant's default-environment coverage.
 *
 * @param {string} id Invariant id for messages.
 * @param {object} invariant The invariant record.
 * @returns {string[]} Violations.
 */
function invariantDefaultProblems(id, invariant) {
  const checks = Array.isArray(invariant.checks) ? invariant.checks : []
  const inDefault = checks.filter((check) => isObject(check) && check.env === DEFAULT_ENV)
  const problems = []
  if (invariant.status === 'holds' && !inDefault.some((check) => check.state === 'passing')) {
    problems.push(`${id}: a holds invariant needs a passing check in the ${DEFAULT_ENV} environment`)
  }
  if (invariant.status !== 'unverified' && inDefault.length === 0) {
    problems.push(`${id}: no check runs in the ${DEFAULT_ENV} environment`)
  }
  return problems
}

/**
 * Problems in one invariant.
 *
 * @param {string} label Position label for messages.
 * @param {unknown} invariant The invariant record.
 * @param {{ invariants: Set<string>, checks: Set<string> }} ids Ids seen across the catalog.
 * @param {object} ctx Probes and registered environment ids.
 * @returns {string[]} Violations.
 */
function invariantProblems(label, invariant, ids, ctx) {
  if (!isObject(invariant) || !isNonEmptyString(invariant.id)) return [`${label}: id must be a non-empty string`]
  const id = invariant.id
  const problems = []
  if (ids.invariants.has(id)) problems.push(`${id}: duplicate invariant id`)
  ids.invariants.add(id)
  if (!isNonEmptyString(invariant.statement)) problems.push(`${id}: statement is required`)
  if (!isNonEmptyString(invariant.rationale)) problems.push(`${id}: rationale is required`)
  if (!STATUSES.has(invariant.status)) problems.push(`${id}: status ${String(invariant.status)} is not allowed`)
  const sources = stringArrayOrNull(invariant.sources, `${id}: sources must be an array of strings`, problems)
  const owner = stringArrayOrNull(invariant.owner, `${id}: owner must be an array of R<n> or KI`, problems)
  problems.push(...invariantSourceProblems(id, sources, ctx.fileExists))
  problems.push(...invariantOwnerProblems(id, owner))
  problems.push(...invariantStatusProblems(id, invariant, sources, owner))
  problems.push(...invariantChecksProblems(id, invariant.checks, ids.checks, ctx))
  problems.push(...invariantDefaultProblems(id, invariant))
  return problems
}

/**
 * Every violation in the invariant catalog.
 *
 * @param {object} input
 * @param {unknown} input.catalog Parsed `invariants.json`.
 * @param {unknown} input.environments Parsed `environments.json`.
 * @param {unknown} input.manifest Parsed `tests/e2e/manifest.json`.
 * @param {unknown} input.fixtureEnvironments Environment ids the E2E fixture declares.
 * @param {(path: string) => boolean} input.fileExists Repo-relative file probe.
 * @param {(path: string) => string} input.readText Repo-relative file reader.
 * @returns {string[]} One message per violation; empty when the catalog is green.
 */
function invariantCatalogProblems({ catalog, environments, manifest, fixtureEnvironments, fileExists, readText }) {
  const env = environmentProblems(environments, fileExists)
  const problems = [
    ...env.problems,
    ...scenarioEnvironmentProblems(manifest, env.ids),
    ...fixtureEnvironmentProblems(fixtureEnvironments, env.ids),
  ]
  const keylessIds = new Set((manifest?.scenarios ?? [])
    .filter((scenario) => scenario.mode === 'keyless')
    .map((scenario) => scenario.id))
  if (!isObject(catalog) || catalog.formatVersion !== 1 || !Array.isArray(catalog.invariants)) {
    return [...problems, 'invariants: formatVersion must be 1 and invariants an array']
  }
  const ctx = { fileExists, readText, keylessIds, envIds: env.ids }
  const ids = { invariants: new Set(), checks: new Set() }
  for (const [index, invariant] of catalog.invariants.entries()) {
    problems.push(...invariantProblems(`invariants[${index}]`, invariant, ids, ctx))
  }
  return problems
}

const readJson = (path) => JSON.parse(readFileSync(resolve(root, path), 'utf8'))

/** Repo-relative probe: true only for an existing regular file. */
function repoFileExists(path) {
  try {
    return statSync(resolve(root, path)).isFile()
  } catch {
    return false
  }
}

test('the repository invariant catalog is green', () => {
  assert.deepEqual(invariantCatalogProblems({
    catalog: readJson('tests/acceptance/invariants.json'),
    environments: readJson('tests/acceptance/environments.json'),
    manifest: readJson('tests/e2e/manifest.json'),
    fixtureEnvironments: Object.values(E2E_ENVIRONMENTS),
    fileExists: repoFileExists,
    readText: (path) => readFileSync(resolve(root, path), 'utf8'),
  }), [])
})

// ---------------------------------------------------------------------------
// synthetic counterexamples: every rule must go red
// ---------------------------------------------------------------------------

const FILES = new Map([
  ['tests/a.test.mjs', "test('a works', async () => {})\n"],
  ['src/producer.ts', ''],
  ['src/consumer.ts', ''],
  ['docs/PLAN.md', ''],
  ['tests/fixture.mjs', ''],
])
const MANIFEST = {
  scenarios: [
    { id: 'chain', mode: 'keyless', environment: 'work' },
    { id: 'live-chain', mode: 'live-model', environment: 'work' },
  ],
}
const FIXTURE_ENVIRONMENTS = ['default', 'work']
const ENVIRONMENTS = {
  formatVersion: 1,
  environments: [
    { id: 'default', description: 'only main', reason: null, sources: ['docs/PLAN.md'] },
    { id: 'work', description: 'work branch', reason: 'merge needs a non-protected branch', sources: ['tests/fixture.mjs'] },
  ],
}
const CATALOG = {
  formatVersion: 1,
  invariants: [
    {
      id: 'INV-A-1',
      statement: 's',
      rationale: 'r',
      sources: ['L1'],
      status: 'violated',
      owner: ['R8'],
      checks: [
        { id: 'a-missing', lane: 'unit', env: 'default', state: 'missing', description: 'd', evidence: [] },
        { id: 'a-e2e', lane: 'keyless-e2e', env: 'work', state: 'passing', description: 'd', evidence: ['e2e:chain'] },
        { id: 'a-seam', lane: 'seam', env: 'default', state: 'missing', description: 'd', evidence: [], producer: 'src/producer.ts', consumer: 'src/consumer.ts' },
      ],
    },
    {
      id: 'INV-B-1',
      statement: 's',
      rationale: 'r',
      sources: ['docs/PLAN.md'],
      status: 'holds',
      owner: [],
      checks: [
        { id: 'b-unit', lane: 'unit', env: 'default', state: 'passing', description: 'd', evidence: ['tests/a.test.mjs#a works'] },
      ],
    },
    {
      id: 'INV-C-1',
      statement: 's',
      rationale: 'r',
      sources: ['L12'],
      status: 'unverified',
      owner: ['KI'],
      checks: [
        { id: 'c-budget', lane: 'budget', env: 'work', state: 'missing', description: 'd', evidence: [], baselineMs: { overview: 850 }, targetMs: null },
      ],
    },
  ],
}

/** Evaluate a mutated copy of the synthetic catalog against the synthetic files. */
function synthetic(mutate = () => {}, overrides = {}) {
  const input = {
    catalog: structuredClone(CATALOG),
    environments: structuredClone(ENVIRONMENTS),
    manifest: structuredClone(MANIFEST),
    fixtureEnvironments: [...FIXTURE_ENVIRONMENTS],
    ...overrides,
  }
  mutate(input)
  return invariantCatalogProblems({
    ...input,
    fileExists: (path) => FILES.has(path),
    readText: (path) => FILES.get(path),
  })
}

/** Assert that `mutate` produces a problem matching `pattern`. */
function assertRed(mutate, pattern) {
  const problems = synthetic(mutate)
  assert.ok(problems.some((problem) => pattern.test(problem)), `expected ${pattern} in ${JSON.stringify(problems)}`)
}

const checkOf = (input, invariant, check) => input.catalog.invariants[invariant].checks[check]

test('the synthetic catalog is green before any mutation', () => {
  assert.deepEqual(synthetic(), [])
})

test('rule a: a malformed catalog, a duplicate id, or a value outside the allowed sets is red', () => {
  assertRed((input) => { input.catalog.formatVersion = 2 }, /formatVersion must be 1/)
  assertRed((input) => { input.catalog.invariants[1].id = 'INV-A-1' }, /INV-A-1: duplicate invariant id/)
  assertRed((input) => { checkOf(input, 1, 0).id = 'a-missing' }, /duplicate check id/)
  assertRed((input) => { input.catalog.invariants[0].status = 'broken' }, /status broken is not allowed/)
  assertRed((input) => { checkOf(input, 0, 0).lane = 'smoke' }, /lane smoke is not allowed/)
  assertRed((input) => { checkOf(input, 0, 0).state = 'green' }, /state green is not allowed/)
  assertRed((input) => { input.catalog.invariants[0].statement = '' }, /statement is required/)
  assertRed((input) => { input.catalog.invariants[0].owner = ['someone'] }, /owner someone must be R<n> or KI/)
  assertRed((input) => { checkOf(input, 0, 0).evidence = ['tests/a.test.mjs#a works'] }, /a missing check cites no evidence/)
  assertRed((input) => { checkOf(input, 1, 0).evidence = [] }, /a passing check needs evidence/)
  assertRed((input) => { checkOf(input, 2, 0).baselineMs = {} }, /needs baselineMs/)
  assertRed((input) => { checkOf(input, 2, 0).targetMs = 0 }, /targetMs must be null or a positive number/)
})

test('rule b: evidence must resolve to a literal test registration or a keyless scenario', () => {
  assertRed((input) => { checkOf(input, 1, 0).evidence = ['tests/gone.test.mjs#a works'] }, /evidence file tests\/gone\.test\.mjs does not exist/)
  assertRed((input) => { checkOf(input, 1, 0).evidence = ['tests/a.test.mjs#a work'] }, /registers no test named "a work"/)
  assertRed((input) => { checkOf(input, 1, 0).evidence = ['tests/a.test.mjs'] }, /must be <test file>#<test name>/)
  assertRed((input) => { checkOf(input, 0, 1).evidence = ['e2e:unknown'] }, /e2e:unknown is not a keyless scenario/)
  assertRed((input) => { checkOf(input, 0, 1).evidence = ['e2e:live-chain'] }, /e2e:live-chain is not a keyless scenario/)
  assertRed((input) => { input.catalog.invariants[1].sources = ['docs/gone.md'] }, /source docs\/gone\.md is neither a finding id nor an existing file/)
})

test('rule c: every check env and the default environment are registered', () => {
  assertRed((input) => { checkOf(input, 0, 1).env = 'e2e-elsewhere' }, /env e2e-elsewhere is not registered/)
  assertRed((input) => { input.environments.environments[0].id = 'fresh' }, /the default environment is not registered/)
  assertRed((input) => { input.environments.environments[1].reason = null }, /environment work: a non-default environment must state its reason/)
  assertRed((input) => { input.environments.environments.push(structuredClone(input.environments.environments[1])) }, /environment work: duplicate id/)
  assertRed((input) => { input.environments.environments[1].sources = ['tests/gone.mjs'] }, /source tests\/gone\.mjs does not exist/)
})

test('rule d: violated names its sources and owner; holds has a passing default check', () => {
  assertRed((input) => { input.catalog.invariants[0].sources = [] }, /INV-A-1: a violated invariant must cite its finding sources/)
  assertRed((input) => { input.catalog.invariants[0].owner = [] }, /INV-A-1: a violated invariant must name its owner/)
  assertRed((input) => { checkOf(input, 1, 0).env = 'work' }, /INV-B-1: a holds invariant needs a passing check in the default environment/)
  assertRed((input) => { checkOf(input, 1, 0).state = 'failing-expected' }, /INV-B-1: a holds invariant needs a passing check/)
  assertRed((input) => {
    for (const check of input.catalog.invariants[0].checks) check.env = 'work'
  }, /INV-A-1: no check runs in the default environment/)
})

test('rule e: a seam check names an existing producer and consumer', () => {
  assertRed((input) => { delete checkOf(input, 0, 2).producer }, /a seam check needs a producer module path/)
  assertRed((input) => { delete checkOf(input, 0, 2).consumer }, /a seam check needs a consumer module path/)
  assertRed((input) => { checkOf(input, 0, 2).consumer = 'src/gone.ts' }, /consumer src\/gone\.ts does not exist/)
})

test('rule f: every scenario and fixture environment is registered', () => {
  assertRed((input) => { input.manifest.scenarios[0].environment = 'e2e-elsewhere' }, /environment e2e-elsewhere is not registered/)
  assertRed((input) => { delete input.manifest.scenarios[0].environment }, /environment is required/)
  const problems = synthetic(() => {}, { fixtureEnvironments: ['e2e-elsewhere'] })
  assert.ok(
    problems.some((problem) => /fixture environment e2e-elsewhere is not registered/.test(problem)),
    JSON.stringify(problems),
  )
})
