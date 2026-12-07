/**
 * Environment, user-journey, and source-coverage rules for the verification
 * contract.
 *
 * Every product source file under `src/` must belong to a user journey, every
 * journey must name an invariant and vice versa, and every check must run in a
 * registered environment. Every function is small enough for the reviewed
 * complexity baseline.
 */

import { patternMatches } from './doc-gate-engine.mjs'
import {
  CATCH_ALL_PATH,
  DEFAULT_ENV,
  DEFAULT_FIDELITY,
  ENVIRONMENT_FORMAT_VERSION,
  FIDELITIES,
  FORMAT_VERSION,
  JOURNEY_ID,
  addProblems,
  isNonEmptyString,
  isNonEmptyStringArray,
  isObject,
  isString,
  oneOf,
  rule,
  ruleProblems,
} from './invariant-rules.mjs'

// ---------------------------------------------------------------------------
// environment registry
// ---------------------------------------------------------------------------

/**
 * Problems in one environment's source list.
 *
 * @param {object} env The environment record.
 * @param {(path: string) => boolean} fileExists Repo-relative file probe.
 * @returns {string[]} Violations.
 */
function environmentSourceProblems(env, fileExists) {
  if (!isNonEmptyStringArray(env.sources)) return [`environment ${env.id}: sources must be a non-empty array of paths`]
  return env.sources
    .filter((path) => !fileExists(path))
    .map((path) => `environment ${env.id}: source ${path} does not exist`)
}

/**
 * The fixture factory names a module's `FIXTURE_FACTORIES` map declares.
 *
 * The map is the module's executable entry table; an anchor outside it names no
 * factory even when the file exists.
 *
 * @param {string} source Fixture module source.
 * @returns {Set<string>} Declared factory names.
 */
function fixtureFactoryNames(source) {
  const block = /FIXTURE_FACTORIES\s*=\s*new Map\(\[([\s\S]*?)\]\)/.exec(source)
  if (block === null) return new Set()
  const names = new Set()
  for (const match of block[1].matchAll(/\[\s*['"]([^'"]+)['"]\s*,/g)) names.add(match[1])
  return names
}

/**
 * Problems in one environment's fixture entry.
 *
 * The fixture is the executable entry that creates the environment's
 * repository, so a scenario cannot invent its own shape. It must be an existing
 * file; an anchor must name an entry of that module's `FIXTURE_FACTORIES` map.
 * A `null` fixture is allowed only with a reason naming the step that adds it.
 *
 * @param {object} env The environment record.
 * @param {(path: string) => boolean} fileExists Repo-relative file probe.
 * @param {(path: string) => string} readText Repo-relative file reader.
 * @returns {string[]} Violations.
 */
function environmentFixtureProblems(env, fileExists, readText) {
  if (env.fixture === null) return nullFixtureProblems(env)
  if (!isString(env.fixture) || env.fixture.trim() === '') return [`environment ${env.id}: fixture must be a file path or null`]
  const [path, anchor, extra] = env.fixture.split('#')
  const problems = fixturePathProblems(env, path, extra, fileExists)
  if (anchor === undefined || !isNonEmptyString(path) || !fileExists(path)) return problems
  return addProblems(problems, fixtureAnchorProblems(env, path, anchor, readText))
}

/**
 * Problems in a null fixture: it needs the step that will add the entry.
 *
 * @param {object} env The environment record.
 * @returns {string[]} Violations.
 */
function nullFixtureProblems(env) {
  return ruleProblems(`environment ${env.id}`, [
    rule(isNonEmptyString(env.reason), 'a null fixture needs a reason naming the step that adds it'),
  ])
}

/**
 * Problems in a fixture path and its anchor count.
 *
 * @param {object} env The environment record.
 * @param {string} path Declared file path.
 * @param {string | undefined} extra A second anchor, when present.
 * @param {(path: string) => boolean} fileExists Repo-relative file probe.
 * @returns {string[]} Violations.
 */
function fixturePathProblems(env, path, extra, fileExists) {
  return ruleProblems(`environment ${env.id}`, [
    rule(isNonEmptyString(path), 'fixture must name a file before the # anchor'),
    rule(isNonEmptyString(path) && fileExists(path), `fixture ${path} does not exist`),
    rule(extra === undefined, 'fixture may contain at most one # anchor'),
  ])
}

/**
 * Problems in an existing fixture anchor, which must name a declared factory.
 *
 * @param {object} env The environment record.
 * @param {string} path Existing fixture file.
 * @param {string} anchor Declared factory name.
 * @param {(path: string) => string} readText Repo-relative file reader.
 * @returns {string[]} Violations.
 */
function fixtureAnchorProblems(env, path, anchor, readText) {
  const source = readText(path)
  if (!source.includes('FIXTURE_FACTORIES')) {
    return [`environment ${env.id}: fixture ${path} does not own FIXTURE_FACTORIES, so anchor ${anchor} resolves to nothing`]
  }
  if (!fixtureFactoryNames(source).has(anchor)) {
    return [`environment ${env.id}: fixture ${path} has no FIXTURE_FACTORIES entry named ${anchor}`]
  }
  return []
}

/**
 * Problems in one environment's fidelity and fixture choice.
 *
 * @param {object} env The environment record.
 * @param {(path: string) => boolean} fileExists Repo-relative file probe.
 * @param {(path: string) => string} readText Repo-relative file reader.
 * @returns {string[]} Violations.
 */
function environmentFidelityProblems(env, fileExists, readText) {
  const problems = ruleProblems(`environment ${env.id}`, [
    rule(oneOf(env.fidelity, FIDELITIES), `fidelity ${String(env.fidelity)} must be one of ${FIDELITIES.join('|')}`),
    rule(env.fidelity === DEFAULT_FIDELITY || isNonEmptyString(env.reason), 'a variant or test-only environment must state its reason'),
    rule(env.id !== DEFAULT_ENV || env.fidelity === DEFAULT_FIDELITY, `the ${DEFAULT_ENV} environment must declare fidelity ${DEFAULT_FIDELITY}`),
  ])
  return addProblems(problems, environmentFixtureProblems(env, fileExists, readText))
}

/**
 * Problems in one environment's descriptive and environmental fields.
 *
 * @param {object} env The environment record.
 * @param {(path: string) => boolean} fileExists Repo-relative file probe.
 * @param {(path: string) => string} readText Repo-relative file reader.
 * @returns {string[]} Violations.
 */
function environmentFieldProblems(env, fileExists, readText) {
  const problems = ruleProblems(`environment ${env.id}`, [
    rule(isNonEmptyString(env.description), 'description is required'),
  ])
  addProblems(problems, environmentFidelityProblems(env, fileExists, readText))
  return addProblems(problems, environmentSourceProblems(env, fileExists))
}

/**
 * Problems in one environment record.
 *
 * @param {number} index Position for messages.
 * @param {unknown} env The environment record.
 * @param {Set<string>} ids Registered ids, updated in place.
 * @param {(path: string) => boolean} fileExists Repo-relative file probe.
 * @param {(path: string) => string} readText Repo-relative file reader.
 * @returns {string[]} Violations.
 */
function environmentRecordProblems(index, env, ids, fileExists, readText) {
  if (!isObject(env) || !isNonEmptyString(env.id)) return [`environments[${index}]: id must be a non-empty string`]
  if (ids.has(env.id)) return [`environment ${env.id}: duplicate id`]
  ids.add(env.id)
  return environmentFieldProblems(env, fileExists, readText)
}

/**
 * Problems with the required `default` environment.
 *
 * @param {Set<string>} ids Registered environment ids.
 * @returns {string[]} Violations.
 */
function defaultEnvironmentProblems(ids) {
  return ids.has(DEFAULT_ENV) ? [] : [`environments: the ${DEFAULT_ENV} environment is not registered`]
}

/**
 * Whether the registry has the supported shape.
 *
 * @param {unknown} registry Parsed `tests/acceptance/environments.json`.
 * @returns {boolean} True when the shape is usable.
 */
function environmentShape(registry) {
  return isObject(registry) && registry.formatVersion === ENVIRONMENT_FORMAT_VERSION && Array.isArray(registry.environments)
}

/**
 * Problems in the environment registry.
 *
 * @param {unknown} registry Parsed `tests/acceptance/environments.json`.
 * @param {(path: string) => boolean} fileExists Repo-relative file probe.
 * @param {(path: string) => string} readText Repo-relative file reader.
 * @returns {{ problems: string[], ids: Set<string>, defaultIds: Set<string> }} Violations, registered ids, and the ids whose fidelity is `default`.
 */
function environmentProblems(registry, fileExists, readText) {
  if (!environmentShape(registry)) {
    return {
      problems: [`environments: formatVersion must be ${ENVIRONMENT_FORMAT_VERSION} and environments an array`],
      ids: new Set(),
      defaultIds: new Set(),
    }
  }
  const ids = new Set()
  const problems = registry.environments.flatMap((env, index) => environmentRecordProblems(index, env, ids, fileExists, readText))
  const defaultIds = new Set(registry.environments
    .filter((env) => isObject(env) && isNonEmptyString(env.id) && env.fidelity === DEFAULT_FIDELITY)
    .map((env) => env.id))
  return { problems: addProblems(problems, defaultEnvironmentProblems(ids)), ids, defaultIds }
}

// ---------------------------------------------------------------------------
// user journeys
// ---------------------------------------------------------------------------

/**
 * Problems in one journey path glob.
 *
 * @param {string} id Journey id for messages.
 * @param {string} pattern Declared glob.
 * @param {string[]} sourceFiles Repo-relative product source files.
 * @returns {string | null} A problem, or null when the glob is usable.
 */
function journeyPathProblem(id, pattern, sourceFiles) {
  if (!pattern.startsWith('src/')) return `${id}: path ${pattern} must be under src/`
  if (CATCH_ALL_PATH.test(pattern)) return `${id}: path ${pattern} is the catch-all glob; name the product area instead`
  if (sourceFiles.some((file) => patternMatches(pattern, file))) return null
  return `${id}: path ${pattern} matches no product source file`
}

/**
 * Problems in one journey's declared path globs.
 *
 * @param {string} id Journey id for messages.
 * @param {string[]} paths Declared globs.
 * @param {string[]} sourceFiles Repo-relative product source files.
 * @returns {string[]} Violations.
 */
function journeyPathProblems(id, paths, sourceFiles) {
  if (!isNonEmptyStringArray(paths)) return [`${id}: paths must be a non-empty array of src globs`]
  return paths.map((pattern) => journeyPathProblem(id, pattern, sourceFiles)).filter((problem) => problem !== null)
}

/**
 * Problems in one journey's required environment list.
 *
 * @param {string} id Journey id for messages.
 * @param {unknown} requiredEnvs Declared environment ids.
 * @param {Set<string>} envIds Registered environment ids.
 * @returns {string[]} Violations.
 */
function journeyEnvProblems(id, requiredEnvs, envIds) {
  if (!isNonEmptyStringArray(requiredEnvs)) return [`${id}: requiredEnvs must be a non-empty array of registered environment ids`]
  return requiredEnvs
    .filter((env) => !envIds.has(env))
    .map((env) => `${id}: required env ${env} is not registered in environments.json`)
}

/**
 * Problems in one journey's source reference.
 *
 * @param {string} id Journey id for messages.
 * @param {unknown} source Declared source path, optionally with an anchor.
 * @param {(path: string) => boolean} fileExists Repo-relative file probe.
 * @returns {string | null} A problem, or null when the source exists.
 */
function journeySourceProblem(id, source, fileExists) {
  const path = isString(source) ? source.split('#')[0] : ''
  if (isNonEmptyString(path) && fileExists(path)) return null
  return `${id}: source ${String(source)} does not exist`
}

/**
 * Problems in one journey's invariant references.
 *
 * @param {string} id Journey id for messages.
 * @param {unknown} invariants Declared invariant ids.
 * @param {Map<string, object>} knownInvariants Catalog invariants by id.
 * @returns {string[]} Violations.
 */
function journeyInvariantProblems(id, invariants, knownInvariants) {
  if (!isNonEmptyStringArray(invariants)) return [`${id}: invariants must be a non-empty array of invariant ids`]
  return invariants
    .filter((invariantId) => !knownInvariants.has(invariantId))
    .map((invariantId) => `${id}: invariant ${invariantId} is not in tests/acceptance/invariants.json`)
}

/**
 * Problems in a journey's title, actor, and step lists.
 *
 * @param {string} id Journey id for messages.
 * @param {object} journey The journey record.
 * @returns {string[]} Violations.
 */
function journeyFieldProblems(id, journey) {
  return ruleProblems(id, [
    rule(isNonEmptyString(journey.title), 'title is required'),
    rule(isNonEmptyStringArray(journey.actors), 'actors must be a non-empty array of strings'),
    rule(isNonEmptyStringArray(journey.preconditions), 'preconditions must be a non-empty array of strings'),
    rule(isNonEmptyStringArray(journey.steps), 'steps must be a non-empty array of strings'),
    rule(isNonEmptyStringArray(journey.outcomes), 'outcomes must be a non-empty array of strings'),
  ])
}

/**
 * Problems in a journey's optional `core` marker.
 *
 * `core` marks a journey the current verification program must deliver. It is
 * optional and must be a boolean when present; a core journey also has to name
 * the `default` environment, because its evidence must stand on its own rather
 * than on a variant repository.
 *
 * @param {string} id Journey id for messages.
 * @param {object} journey The journey record.
 * @returns {string[]} Violations.
 */
function journeyCoreProblems(id, journey) {
  if (journey.core === undefined) return []
  return ruleProblems(id, [
    rule(typeof journey.core === 'boolean', 'core must be a boolean when present'),
    rule(
      journey.core !== true
        || (isNonEmptyStringArray(journey.requiredEnvs) && journey.requiredEnvs.includes(DEFAULT_ENV)),
      `a core journey's requiredEnvs must include ${DEFAULT_ENV}`,
    ),
  ])
}

/**
 * Problems in one journey's links, paths, environment, and source.
 *
 * @param {string} id Journey id for messages.
 * @param {object} journey The journey record.
 * @param {object} ctx Shared journey state.
 * @returns {string[]} Violations.
 */
function journeyBodyProblems(id, journey, ctx) {
  const problems = journeyFieldProblems(id, journey)
  addProblems(problems, journeyCoreProblems(id, journey))
  addProblems(problems, journeyPathProblems(id, journey.paths, ctx.sourceFiles))
  addProblems(problems, journeyEnvProblems(id, journey.requiredEnvs, ctx.envIds))
  const source = journeySourceProblem(id, journey.source, ctx.ctx.fileExists)
  if (source !== null) problems.push(source)
  addProblems(problems, journeyInvariantProblems(id, journey.invariants, ctx.knownInvariants))
  return problems
}

/**
 * Problems in one journey's identity fields.
 *
 * @param {string} id Journey id.
 * @param {Set<string>} seen Journey ids seen so far, updated in place.
 * @returns {string[]} Violations.
 */
function journeyIdProblems(id, seen) {
  const duplicate = rule(!seen.has(id), 'duplicate journey id')
  seen.add(id)
  const problems = duplicate === null ? [] : [`${id}: ${duplicate}`]
  return addProblems(problems, [rule(JOURNEY_ID.test(id), 'id must match J-<AREA>')].filter((problem) => problem !== null).map((problem) => `${id}: ${problem}`))
}

/**
 * Problems in one journey.
 *
 * @param {number} index Position label for messages.
 * @param {unknown} journey The journey record.
 * @param {object} ctx Shared journey state.
 * @returns {string[]} Violations.
 */
function journeyProblems(index, journey, ctx) {
  if (!isObject(journey) || !isNonEmptyString(journey.id)) return [`journeys[${index}]: id must be a non-empty string`]
  const problems = journeyIdProblems(journey.id, ctx.seen)
  return addProblems(problems, journeyBodyProblems(journey.id, journey, ctx))
}

// ---------------------------------------------------------------------------
// journeys bound to manifest scenarios
// ---------------------------------------------------------------------------

/**
 * The scenarios a manifest declares, keyed by id.
 *
 * A malformed row is skipped here: the E2E catalog checker owns the manifest
 * shape, so this module only reads what a valid row carries.
 *
 * @param {unknown} manifest Parsed `tests/e2e/manifest.json`.
 * @returns {Map<string, { mode: unknown, env: unknown, journeys: string[] }>} Scenario facts by id.
 */
function scenarioFacts(manifest) {
  const facts = new Map()
  for (const scenario of Array.isArray(manifest?.scenarios) ? manifest.scenarios : []) {
    if (!isObject(scenario) || !isNonEmptyString(scenario.id)) continue
    facts.set(scenario.id, {
      mode: scenario.mode,
      env: scenario.env,
      journeys: isNonEmptyStringArray(scenario.journeys) ? scenario.journeys : [],
    })
  }
  return facts
}

/**
 * Problems in one manifest scenario's `journeys` declaration.
 *
 * Every scenario names the journeys it executes, and each id resolves to the
 * journey catalog; without that binding a deleted or stopped scenario cannot
 * make a journey's evidence disappear.
 *
 * @param {number} index Position for messages.
 * @param {unknown} scenario The manifest scenario.
 * @param {Set<string>} knownJourneys Journey ids declared by the catalog.
 * @returns {string[]} Violations.
 */
function scenarioJourneyProblems(index, scenario, knownJourneys) {
  const where = `manifest.scenarios[${index}]`
  if (!isObject(scenario) || !isNonEmptyString(scenario.id)) return []
  if (!isNonEmptyStringArray(scenario.journeys)) {
    return [`${where} (${scenario.id}): journeys must be a non-empty array of journey ids`]
  }
  return scenario.journeys
    .filter((journeyId) => !knownJourneys.has(journeyId))
    .map((journeyId) => `manifest scenario ${scenario.id}: journey ${journeyId} is not in tests/acceptance/journeys.json`)
}

/**
 * Problems in every manifest scenario's journey binding.
 *
 * @param {unknown} manifest Parsed `tests/e2e/manifest.json`.
 * @param {Set<string>} knownJourneys Journey ids declared by the catalog.
 * @returns {string[]} Violations.
 */
function manifestJourneyProblems(manifest, knownJourneys) {
  const scenarios = Array.isArray(manifest?.scenarios) ? manifest.scenarios : []
  return scenarios.flatMap((scenario, index) => scenarioJourneyProblems(index, scenario, knownJourneys))
}

/**
 * The scenario an `e2e:<scenario>#<check>` evidence reference selects.
 *
 * @param {string} ref Evidence reference.
 * @returns {string | null} The scenario id, or null for another reference form.
 */
function e2eScenarioOf(ref) {
  const match = /^e2e:([^#]+)#[^#]+$/.exec(ref)
  return match === null ? null : match[1]
}

/** Every evidence reference the catalog's checks and reproductions declare. */
function catalogEvidenceRefs(invariants) {
  return invariants.flatMap((invariant) => [...(invariant.checks ?? []), ...(invariant.reproductions ?? [])]
    .flatMap((row) => (Array.isArray(row?.evidence) ? row.evidence : [])))
}

/** Add one count for each journey a scenario lists. */
function addJourneyCounts(counts, journeyIds) {
  for (const journeyId of journeyIds) counts.set(journeyId, (counts.get(journeyId) ?? 0) + 1)
}

/**
 * The scenario facts one evidence reference selects.
 *
 * @param {string} ref Evidence reference.
 * @param {Map<string, { mode: unknown, env: unknown, journeys: string[] }>} facts Scenario facts.
 * @returns {{ mode: unknown, env: unknown, journeys: string[] } | undefined} The scenario, or undefined.
 */
function evidenceScenario(ref, facts) {
  const scenarioId = e2eScenarioOf(ref)
  return scenarioId === null ? undefined : facts.get(scenarioId)
}

/**
 * Count the catalog's E2E evidence references by journey, once overall and once
 * restricted to the binding a core journey needs: a keyless scenario in the
 * `default` environment whose `journeys` lists that journey.
 *
 * @param {object[]} invariants Catalog invariants.
 * @param {Map<string, { mode: unknown, env: unknown, journeys: string[] }>} facts Scenario facts.
 * @returns {{ any: Map<string, number>, qualified: Map<string, number> }} Counts.
 */
function evidenceCountsByJourney(invariants, facts) {
  const any = new Map()
  const qualified = new Map()
  for (const ref of catalogEvidenceRefs(invariants)) {
    const scenario = evidenceScenario(ref, facts)
    if (scenario === undefined) continue
    addJourneyCounts(any, scenario.journeys)
    if (scenario.mode === 'keyless' && scenario.env === DEFAULT_ENV) addJourneyCounts(qualified, scenario.journeys)
  }
  return { any, qualified }
}

/**
 * Problems where one core journey lacks executable E2E evidence.
 *
 * A core journey is what V0.3 must deliver, so it needs a real-host keyless
 * scenario in the `default` environment that names the journey. A scenario whose
 * binding was removed leaves the first message; a variant-only or unbound
 * scenario leaves the second.
 *
 * @param {object} journey The journey record.
 * @param {{ any: Map<string, number>, qualified: Map<string, number> }} counts Evidence counts.
 * @returns {string[]} Violations.
 */
function coreJourneyProblems(journey, counts) {
  if (!counts.any.has(journey.id)) return [`core journey ${journey.id} has no E2E evidence`]
  if (counts.qualified.has(journey.id)) return []
  return [`core journey ${journey.id} has no keyless default E2E evidence from a scenario that declares it`]
}

/**
 * Problems in the E2E evidence every core journey owes.
 *
 * @param {object[]} journeys Declared journeys.
 * @param {object[]} invariants Catalog invariants.
 * @param {unknown} manifest Parsed `tests/e2e/manifest.json`.
 * @returns {string[]} Violations.
 */
function coreJourneyEvidenceProblems(journeys, invariants, manifest) {
  const counts = evidenceCountsByJourney(invariants, scenarioFacts(manifest))
  return journeys
    .filter((journey) => isObject(journey) && journey.core === true && isNonEmptyString(journey.id))
    .flatMap((journey) => coreJourneyProblems(journey, counts))
}

// ---------------------------------------------------------------------------
// two-way links and source coverage
// ---------------------------------------------------------------------------

/**
 * Problems where an invariant names a journey that does not name it back.
 *
 * @param {string} invariantId Invariant id for messages.
 * @param {object} invariant The invariant record.
 * @param {Map<string, object>} journeyById Journeys by id.
 * @returns {string[]} Violations.
 */
function invariantBackLinkProblems(invariantId, invariant, journeyById) {
  return (invariant.journeys ?? [])
    .map((journeyId) => journeyById.get(journeyId))
    .filter((journey) => isObject(journey) && !(journey.invariants ?? []).includes(invariantId))
    .map((journey) => `${invariantId}: journey ${journey.id} does not list this invariant back`)
}

/**
 * Problems where a journey names an invariant that does not name it back.
 *
 * @param {string} journeyId Journey id for messages.
 * @param {object} journey The journey record.
 * @param {Map<string, object>} invariantById Invariants by id.
 * @returns {string[]} Violations.
 */
function journeyBackLinkProblems(journeyId, journey, invariantById) {
  return (journey.invariants ?? [])
    .map((invariantId) => invariantById.get(invariantId))
    .filter((invariant) => isObject(invariant) && !(invariant.journeys ?? []).includes(journeyId))
    .map((invariant) => `${journeyId}: invariant ${invariant.id} does not list this journey back`)
}

/**
 * Problems from the two-way link between journeys and invariants.
 *
 * @param {Map<string, object>} invariantById Invariants by id.
 * @param {Map<string, object>} journeyById Journeys by id.
 * @returns {string[]} Violations.
 */
function backLinkProblems(invariantById, journeyById) {
  const problems = []
  for (const [invariantId, invariant] of invariantById) {
    addProblems(problems, invariantBackLinkProblems(invariantId, invariant, journeyById))
  }
  for (const [journeyId, journey] of journeyById) {
    addProblems(problems, journeyBackLinkProblems(journeyId, journey, invariantById))
  }
  return problems
}

/** A product module owes journey coverage; a directory rules file is not source. */
const PRODUCT_SOURCE = /\.(?:ts|tsx)$/

/**
 * Problems from product source files no journey claims.
 *
 * @param {Map<string, object>} journeyById Journeys by id.
 * @param {string[]} sourceFiles Repo-relative files below `src/`.
 * @returns {string[]} Violations.
 */
function uncoveredSourceProblems(journeyById, sourceFiles) {
  const patterns = [...journeyById.values()].flatMap((journey) => journey.paths ?? [])
  return sourceFiles
    .filter((file) => PRODUCT_SOURCE.test(file))
    .filter((file) => !patterns.some((pattern) => patternMatches(pattern, file)))
    .map((file) => `${file}: no journey path covers this product source file`)
}

/**
 * Problems from the journey/invariant links and from source coverage.
 *
 * @param {{ invariantById: Map<string, object>, journeyById: Map<string, object>, sourceFiles: string[] }} input Catalog maps and source files.
 * @returns {string[]} Violations.
 */
function coverageProblems({ invariantById, journeyById, sourceFiles }) {
  return [
    ...backLinkProblems(invariantById, journeyById),
    ...uncoveredSourceProblems(journeyById, sourceFiles),
  ]
}

/**
 * Whether the journey catalog has the V2 shape.
 *
 * @param {unknown} journeys Parsed `tests/acceptance/journeys.json`.
 * @returns {boolean} True when the shape is usable.
 */
function journeyShape(journeys) {
  return isObject(journeys) && journeys.formatVersion === FORMAT_VERSION && Array.isArray(journeys.journeys)
}

/**
 * Problems in the journey catalog, collected with shared state.
 *
 * @param {unknown} journeys Parsed `tests/acceptance/journeys.json`.
 * @param {object} ctx Shared journey state.
 * @returns {string[]} Violations.
 */
function journeysProblems(journeys, ctx) {
  if (!journeyShape(journeys)) return [`journeys: formatVersion must be ${FORMAT_VERSION} and journeys an array`]
  return journeys.journeys.flatMap((journey, index) => journeyProblems(index, journey, ctx))
}

/**
 * The journey list, empty when the catalog shape is wrong.
 *
 * @param {unknown} journeys Parsed `tests/acceptance/journeys.json`.
 * @returns {object[]} Declared journeys.
 */
function journeyList(journeys) {
  return journeyShape(journeys) ? journeys.journeys : []
}

/**
 * Problems where a browser manifest scenario names an unknown journey.
 *
 * Browser scenarios are journey evidence, so an id that is not in
 * `tests/acceptance/journeys.json` cannot be counted for any journey.
 *
 * @param {object} manifest Parsed `tests/browser/manifest.json`.
 * @param {Set<string>} knownJourneys Journey ids declared by the journey catalog.
 * @returns {string[]} Violations.
 */
export function browserJourneyProblems(manifest, knownJourneys) {
  const problems = []
  for (const scenario of manifest?.scenarios ?? []) {
    if (scenario?.id === undefined || !Array.isArray(scenario.journeys)) continue
    for (const journey of scenario.journeys) {
      if (!knownJourneys.has(journey)) {
        problems.push(`browser scenario ${scenario.id}: journey ${String(journey)} is not in tests/acceptance/journeys.json`)
      }
    }
  }
  return problems
}

export {
  coreJourneyEvidenceProblems,
  coverageProblems,
  environmentProblems,
  journeyList,
  journeysProblems,
  manifestJourneyProblems,
}