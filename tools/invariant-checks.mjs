/**
 * Evidence, check, and reproduction rules for the verification contract.
 *
 * One check's evidence must resolve to a literal test registration or a named
 * E2E check in a keyless scenario's own ledger; a reproduction is current wrong
 * behaviour, not proof. Every `passing` check declares a negative control whose
 * shape matches its lane, so a check that cannot be made to fail is visible in
 * the contract rather than assumed. Every function is small enough for the
 * reviewed complexity baseline.
 */

import {
  BUDGET_METRICS,
  BUDGET_RATCHET,
  CHECK_SOURCES,
  CHECK_STATES,
  CONTROL_KIND_BY_LANE,
  CONTROL_KINDS,
  KI_ID,
  LANES,
  SEAM_SIDES,
  addProblems,
  isNonEmptyString,
  isObject,
  isPositiveNumber,
  isStringArray,
  oneOf,
  ownerList,
  ownerTargetProblems,
  registersTest,
  rule,
  ruleProblems,
} from './invariant-rules.mjs'

/**
 * The transcript evidence reference: one claim in the static suite registry.
 *
 * @param {string} ref `transcript:<suite>#<claim>`.
 * @returns {{ suite: string, claim: string } | null} Its parts, or null when malformed.
 */
function transcriptReference(ref) {
  const match = /^transcript:([^#]+)#([^#]+)$/.exec(ref)
  if (match === null) return null
  return { suite: match[1], claim: match[2] }
}

/**
 * Problems in one transcript claim reference.
 *
 * The suite and claim must appear exactly once in
 * `tests/acceptance/transcripts/suites.mjs`; the registry is supplied by the
 * caller so this module stays pure.
 *
 * @param {string} label Check or reproduction label.
 * @param {string} ref Evidence reference.
 * @param {object} ctx Transcript claim counts by `suite#claim`.
 * @returns {string[]} Violations.
 */
function transcriptEvidenceProblems(label, ref, ctx) {
  const parsed = transcriptReference(ref)
  if (parsed === null) return [`${label}: evidence ${ref} must be transcript:<suite>#<claim>`]
  const key = `${parsed.suite}#${parsed.claim}`
  const count = ctx.transcriptClaims.get(key) ?? 0
  if (count !== 1) {
    return [`${label}: transcript evidence ${ref} must name exactly one claim in tests/acceptance/transcripts/suites.mjs (found ${count})`]
  }
  return []
}

/**
 * Problems in one `<file>#<test>` reference.
 *
 * @param {string} label Check or reproduction label.
 * @param {string} ref Evidence reference.
 * @param {{ fileExists: (path: string) => boolean, readText: (path: string) => string }} ctx Probes.
 * @returns {string[]} Violations.
 */
function testEvidenceProblems(label, ref, ctx) {
  const hash = ref.indexOf('#')
  if (hash <= 0 || hash === ref.length - 1) {
    return [`${label}: evidence ${ref} must be <test file>#<test name> or e2e:<scenario>#<check>`]
  }
  const file = ref.slice(0, hash)
  const name = ref.slice(hash + 1)
  if (!ctx.fileExists(file)) return [`${label}: evidence file ${file} does not exist`]
  if (!registersTest(ctx.readText(file), name)) return [`${label}: ${file} registers no test named ${JSON.stringify(name)}`]
  return []
}

/**
 * The scenario a named-lane evidence reference selects.
 *
 * @param {string} ref `e2e:<scenario>#<check>` or a `browser:`/`live:` form.
 * @returns {{ lane: string, id: string, check: string } | null} The parsed reference, or null when malformed.
 */
function namedReference(ref) {
  const match = /^(e2e|browser|live):([^#]+)#([^#]+)$/.exec(ref)
  if (match === null) return null
  return { lane: match[1], id: match[2], check: match[3] }
}

/**
 * Problems in one named-lane E2E check reference.
 *
 * The scenario must be a keyless manifest scenario and the check name must
 * appear exactly once in the scenario module's static ledger. A scenario-level
 * `e2e:<scenario>` reference is the retired V1/V2 form and is red.
 *
 * @param {string} label Check or reproduction label.
 * @param {string} ref Evidence reference.
 * @param {object} ctx Probes, ledger, environment, and scenario sets.
 * @returns {string[]} Violations.
 */
function namedEvidenceProblems(label, ref, ctx) {
  const parsed = namedReference(ref)
  if (parsed === null) {
    return [`${label}: evidence ${ref} must be e2e:<scenario>#<check>, browser:<scenario>#<check>, or live:<scenario>#<check>; the scenario-level form is retired`]
  }
  if (parsed.lane === 'browser') return browserEvidenceProblems(label, ref, parsed, ctx)
  const known = parsed.lane === 'e2e' ? ctx.keylessIds : ctx.liveIds
  if (!known.has(parsed.id)) {
    return [`${label}: evidence ${ref} is not a ${parsed.lane === 'e2e' ? 'keyless' : 'live-model'} scenario in tests/e2e/manifest.json`]
  }
  const ledger = ctx.scenarioChecks.get(parsed.id)
  if (ledger === undefined) {
    return [`${label}: scenario ${parsed.id} has no check ledger`]
  }
  const count = ledger.names.get(parsed.check) ?? 0
  if (count !== 1) {
    return [`${label}: scenario ${parsed.id} declares check ${JSON.stringify(parsed.check)} ${count} times, but a passing check needs exactly one stable name`]
  }
  return []
}

/**
 * Problems in one browser evidence reference.
 *
 * The scenario must be registered in `tests/browser/manifest.json`, and the
 * named check must appear exactly once in that scenario's module source.
 *
 * @param {string} label Check or reproduction label.
 * @param {string} ref Evidence reference.
 * @param {{ id: string, check: string }} parsed Its parts.
 * @param {object} ctx Browser scenario ids, environments, and static ledgers.
 * @returns {string[]} Violations.
 */
function browserEvidenceProblems(label, ref, parsed, ctx) {
  if (!ctx.browserIds.has(parsed.id)) {
    return [`${label}: evidence ${ref} is not a scenario in tests/browser/manifest.json`]
  }
  const ledger = ctx.browserChecks.get(parsed.id)
  if (ledger === undefined) {
    return [`${label}: browser scenario ${parsed.id} has no check ledger`]
  }
  const count = ledger.names.get(parsed.check) ?? 0
  if (count !== 1) {
    return [`${label}: browser scenario ${parsed.id} declares check ${JSON.stringify(parsed.check)} ${count} times, but a passing check needs exactly one stable name`]
  }
  return []
}

/**
 * Problems in one `budget:<check-id>` reference.
 *
 * The reference must name a passing budget check in the same catalog; the
 * budget lane's runner and release rows then have one identity to match.
 *
 * @param {string} label Check label for messages.
 * @param {string} ref `budget:<check-id>` reference.
 * @param {object} ctx Budget checks by id.
 * @returns {string[]} Violations.
 */
function budgetEvidenceProblems(label, ref, ctx) {
  const match = /^budget:([^#]+)$/u.exec(ref)
  if (match === null) return [`${label}: evidence ${ref} must be budget:<check-id>`]
  const check = ctx.budgetChecks.get(match[1])
  if (check === undefined) return [`${label}: evidence ${ref} is not a budget check in tests/acceptance/invariants.json`]
  if (check.state !== 'passing') return [`${label}: evidence ${ref} must cite a passing budget check, not ${String(check.state)}`]
  return []
}

/**
 * Problems where a check's declared environment disagrees with the scenario it
 * cites. Environment is part of the evidence identity, so a scenario moving to
 * another environment cannot leave a stale row behind.
 *
 * @param {string} label Check or reproduction label.
 * @param {object} record Check or reproduction record.
 * @param {object} ctx Scenario environment map and the parsed named references.
 * @returns {string[]} Violations.
 */
function envAlignmentProblems(label, record, ctx) {
  const problems = []
  for (const ref of record.evidence) {
    const parsed = namedReference(ref)
    if (parsed === null) continue
    const scenarioEnv = (parsed.lane === 'browser' ? ctx.browserEnvs : ctx.scenarioEnvs).get(parsed.id)
    if (scenarioEnv !== undefined && record.env !== scenarioEnv) {
      problems.push(`${label}: env ${String(record.env)} must equal the ${parsed.id} scenario env ${scenarioEnv}`)
    }
  }
  return problems
}

/**
 * Problems in one evidence reference plus its environment agreement.
 *
 * @param {string} label Check or reproduction label.
 * @param {string} ref Evidence reference.
 * @param {object} ctx Probes and scenario ledgers.
 * @returns {string[]} Violations.
 */
function evidenceProblems(label, ref, ctx) {
  if (!isNonEmptyString(ref)) return [`${label}: evidence must be a non-empty string`]
  if (ref.startsWith('budget:')) return budgetEvidenceProblems(label, ref, ctx)
  if (/^(?:e2e|browser|live):/.test(ref)) return namedEvidenceProblems(label, ref, ctx)
  if (ref.startsWith('transcript:')) return transcriptEvidenceProblems(label, ref, ctx)
  return testEvidenceProblems(label, ref, ctx)
}

/**
 * The negative-control kind a lane requires.
 *
 * @param {string} lane Check lane.
 * @returns {string | null} The kind, or null when the lane has no runner shape.
 */
function controlKindForLane(lane) {
  return CONTROL_KIND_BY_LANE[lane] ?? null
}

/**
 * Problems in a declared `negativeControl` body.
 *
 * @param {string} label Check label for messages.
 * @param {object} control Declared negative control.
 * @returns {string[]} Violations.
 */
function controlBodyProblems(label, control) {
  return ruleProblems(label, [
    rule(oneOf(control.kind, CONTROL_KINDS), `negativeControl.kind ${String(control.kind)} must be one of ${CONTROL_KINDS.join('|')}`),
    rule(isNonEmptyString(control.description), 'negativeControl needs a description'),
    rule(isNonEmptyString(control.expectedFailure), 'negativeControl needs an expectedFailure fragment'),
  ])
}

/**
 * Problems in an E2E fault control.
 *
 * @param {string} label Check label for messages.
 * @param {object} control Declared negative control.
 * @param {object} check The owning check.
 * @param {object} ctx Fault registry, scenario environments, and scenario modes.
 * @returns {string[]} Violations.
 */
function faultControlProblems(label, control, check, ctx) {
  if (!isNonEmptyString(control.fault)) return [`${label}: a fault negative control needs a registered fault id`]
  if (check.lane === 'transcript') return transcriptFaultProblems(label, control, check, ctx)
  if (check.lane === 'browser') return browserFaultProblems(label, control, check, ctx)
  return e2eFaultProblems(label, control, check, ctx)
}

/**
 * Problems in a keyless E2E fault control.
 *
 * @param {string} label Check label for messages.
 * @param {object} control Declared negative control.
 * @param {object} check The owning check.
 * @param {object} ctx Fault registry, scenario environments, and scenario ledgers.
 * @returns {string[]} Violations.
 */
function e2eFaultProblems(label, control, check, ctx) {
  const fault = ctx.faults.get(control.fault)
  if (fault === undefined) return [`${label}: negativeControl.fault ${control.fault} is not registered in tests/e2e/support/faults.mjs`]
  return [
    ...faultNameProblems(label, control, fault),
    ...faultScenarioProblems(label, control, check, fault, ctx, 'e2e'),
  ]
}

/**
 * Problems in a browser fault control.
 *
 * The fault must be registered in `tests/browser/faults.mjs`, its scenario must
 * be a manifest browser scenario the check cites, and its named check must be
 * declared exactly once by that scenario's module.
 *
 * @param {string} label Check label for messages.
 * @param {object} control Declared negative control.
 * @param {object} check The owning check.
 * @param {object} ctx Browser scenario ids, ledgers, and faults.
 * @returns {string[]} Violations.
 */
function browserFaultProblems(label, control, check, ctx) {
  const fault = ctx.browserFaults.get(control.fault)
  if (fault === undefined) return [`${label}: negativeControl.fault ${control.fault} is not registered in tests/browser/faults.mjs`]
  return [
    ...faultNameProblems(label, control, fault),
    ...faultScenarioProblems(label, control, check, fault, ctx, 'browser'),
  ]
}

/**
 * Problems where a fault's check name and the declared fragment disagree.
 *
 * @param {string} label Check label for messages.
 * @param {object} control Declared negative control.
 * @param {object} fault Registered fault.
 * @returns {string[]} Violations.
 */
function faultNameProblems(label, control, fault) {
  if (fault.check === control.expectedFailure) return []
  return [`${label}: negativeControl.expectedFailure must equal the fault's check name ${JSON.stringify(fault.check)}`]
}

/**
 * Problems where a fault's scenario, the citing check, and the scenario ledger
 * disagree.
 *
 * @param {string} label Check label for messages.
 * @param {object} control Declared negative control.
 * @param {object} check The owning check.
 * @param {object} fault Registered fault.
 * @param {object} ctx Scenario environments and ledgers.
 * @param {string} lane `e2e` or `browser`, selecting the maps to consult.
 * @returns {string[]} Violations.
 */
function faultScenarioProblems(label, control, check, fault, ctx, lane) {
  const ledgerMap = lane === 'browser' ? ctx.browserChecks : ctx.scenarioChecks
  const envMap = lane === 'browser' ? ctx.browserEnvs : ctx.scenarioEnvs
  const problems = []
  if (!envMap.has(fault.scenario)) {
    problems.push(`${label}: fault ${control.fault} names unregistered scenario ${fault.scenario}`)
  }
  problems.push(...faultCitationProblems(label, control, check, fault, ctx, lane))
  const count = ledgerMap.get(fault.scenario)?.names.get(fault.check) ?? 0
  if (count !== 1) {
    problems.push(`${label}: fault check ${JSON.stringify(fault.check)} is not declared exactly once by ${fault.scenario}`)
  }
  return problems
}

/**
 * Problems where a fault runs in a scenario the owning check does not cite.
 *
 * @param {string} label Check label for messages.
 * @param {object} control Declared negative control.
 * @param {object} check The owning check.
 * @param {object} fault Registered fault.
 * @param {object} ctx Keyless scenario ids.
 * @param {string} lane `e2e` or `browser`.
 * @returns {string[]} Violations.
 */
function faultCitationProblems(label, control, check, fault, ctx, lane) {
  if (check.lane === 'live') return liveControlScenarioProblems(label, fault, ctx)
  const scenarios = check.evidence
    .map(namedReference)
    .filter((parsed) => parsed !== null && parsed.lane === lane)
    .map((parsed) => parsed.id)
  if (scenarios.includes(fault.scenario)) return []
  return [`${label}: fault ${control.fault} runs in ${fault.scenario}, but the check cites ${scenarios.join(', ') || `no ${lane} scenario`}`]
}

/**
 * Problems where a live check's control would need a provider to run.
 *
 * `test:negative-controls` runs without a key, so the control replays the assertion in
 * a keyless scenario instead of the live one.
 *
 * @param {string} label Check label for messages.
 * @param {object} fault Registered fault.
 * @param {object} ctx Keyless scenario ids.
 * @returns {string[]} Violations.
 */
function liveControlScenarioProblems(label, fault, ctx) {
  if (ctx.keylessIds.has(fault.scenario)) return []
  return [`${label}: a live check's fault must run in a keyless control scenario, not ${fault.scenario}`]
}

/**
 * Problems in a transcript fault control.
 *
 * The fault must be registered in the transcript registry (not the E2E one),
 * must break the claim the check cites, and its `claim` key is the fragment the
 * faulted capture must report.
 *
 * @param {string} label Check label for messages.
 * @param {object} control Declared negative control.
 * @param {object} check The owning check.
 * @param {object} ctx Transcript fault registry and claim counts.
 * @returns {string[]} Violations.
 */
function transcriptFaultProblems(label, control, check, ctx) {
  const fault = ctx.transcriptFaults.get(control.fault)
  if (fault === undefined) {
    return [`${label}: negativeControl.fault ${control.fault} is not registered in tests/acceptance/transcripts/faults.mjs`]
  }
  const problems = []
  const key = `${fault.suite}#${fault.claim}`
  if (control.expectedFailure !== key) {
    problems.push(`${label}: a transcript fault's expectedFailure must equal its claim key ${JSON.stringify(key)}`)
  }
  if (!check.evidence.includes(`transcript:${key}`)) {
    problems.push(`${label}: fault ${control.fault} breaks ${key}, but the check does not cite transcript:${key}`)
  }
  if ((ctx.transcriptClaims.get(key) ?? 0) !== 1) {
    problems.push(`${label}: fault claim ${key} is not registered exactly once in tests/acceptance/transcripts/suites.mjs`)
  }
  return problems
}

/**
 * Problems in a budget-fixture control.
 *
 * The fault must be registered by the budget lane and must measure the same
 * metric as the check; the fragment the faulted run prints is the metric id.
 *
 * @param {string} label Check label for messages.
 * @param {object} control Declared negative control.
 * @param {object} check The owning check.
 * @param {object} ctx Budget fault registry.
 * @returns {string[]} Violations.
 */
function budgetFixtureControlProblems(label, control, check, ctx) {
  if (!isNonEmptyString(control.fault)) return [`${label}: a budget-fixture control needs a registered fault id`]
  const fault = ctx.budgetFaults?.get(control.fault)
  if (fault === undefined) return [`${label}: negativeControl.fault ${control.fault} is not registered in scripts/evidence/budget.mjs`]
  const problems = []
  if (fault.metric !== check.id) {
    problems.push(`${label}: budget fault ${control.fault} measures ${fault.metric}, not ${check.id}`)
  }
  if (control.expectedFailure !== check.id) {
    problems.push(`${label}: a budget-fixture expectedFailure must equal the metric id ${JSON.stringify(check.id)}`)
  }
  return problems
}

/**
 * Problems in a mutation control.
 *
 * @param {string} label Check label for messages.
 * @param {object} control Declared negative control.
 * @param {object} check The owning check.
 * @param {object} ctx File probe.
 * @returns {string[]} Violations.
 */
function mutationControlProblems(label, control, check, ctx) {
  const path = `tests/acceptance/negative/${check.id}.test.mjs`
  return ruleProblems(label, [
    rule(ctx.fileExists(path), `a mutation negative control needs ${path}`),
  ])
}

/**
 * Problems in a negative control declared by a check that does not pass.
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @returns {string[]} Violations.
 */
function nonPassingControlProblems(label, check) {
  if (check.negativeControl === undefined || check.negativeControl === null) return []
  return [`${label}: only a passing check may declare a negativeControl`]
}

/**
 * Problems in a declared control's kind and lane-specific body.
 *
 * @param {string} label Check label for messages.
 * @param {object} control Declared negative control.
 * @param {object} check The owning check.
 * @param {object} ctx Fault registry and file probe.
 * @param {string} expectedKind The kind this lane requires.
 * @returns {string[]} Violations.
 */
function declaredControlProblems(label, control, check, ctx, expectedKind) {
  const problems = controlBodyProblems(label, control)
  if (control.kind !== expectedKind) {
    problems.push(`${label}: a ${check.lane} check needs negativeControl.kind ${expectedKind}, not ${String(control.kind)}`)
  }
  if (expectedKind === 'fault') addProblems(problems, faultControlProblems(label, control, check, ctx))
  if (expectedKind === 'mutation') addProblems(problems, mutationControlProblems(label, control, check, ctx))
  if (expectedKind === 'budget-fixture') addProblems(problems, budgetFixtureControlProblems(label, control, check, ctx))
  return problems
}

/**
 * Problems in a passing check's negative control.
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @param {object} ctx Fault registry and file probe.
 * @returns {string[]} Violations.
 */
function passingControlProblems(label, check, ctx) {
  const expectedKind = controlKindForLane(check.lane)
  if (expectedKind === null) return [`${label}: lane ${String(check.lane)} has no negative-control runner yet`]
  const control = check.negativeControl
  if (control === undefined || control === null) return [`${label}: a passing check must declare a ${expectedKind} negativeControl`]
  if (!isObject(control)) return [`${label}: negativeControl must be an object or null`]
  return declaredControlProblems(label, control, check, ctx, expectedKind)
}

/**
 * Problems in a check's negative control: required on a passing check, absent
 * from a missing or blocked one.
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @param {object} ctx Fault registry and file probe.
 * @returns {string[]} Violations.
 */
function negativeControlProblems(label, check, ctx) {
  return check.state === 'passing'
    ? passingControlProblems(label, check, ctx)
    : nonPassingControlProblems(label, check)
}

/**
 * Problems in a check's lane.
 *
 * @param {object} check The check record.
 * @returns {string | null} A problem, or null when the lane is allowed.
 */
function checkLaneRule(check) {
  return rule(oneOf(check.lane, LANES), `lane ${String(check.lane)} is not allowed`)
}

/**
 * Problems in a check's state.
 *
 * @param {object} check The check record.
 * @returns {string | null} A problem, or null when the state is allowed.
 */
function checkStateRule(check) {
  return rule(oneOf(check.state, CHECK_STATES), `state ${String(check.state)} is not allowed; record current wrong behaviour as a reproduction`)
}

/**
 * Problems in a check's source field.
 *
 * @param {object} check The check record.
 * @returns {string | null} A problem, or null when the source is allowed.
 */
function checkSourceRule(check) {
  return rule(check.source === undefined || oneOf(check.source, CHECK_SOURCES), `source ${String(check.source)} is not allowed`)
}

/**
 * Problems in a check's `ki` field.
 *
 * @param {object} check The check record.
 * @returns {string | null} A problem, or null when the reference is valid.
 */
function checkKiRule(check) {
  return rule(check.ki === undefined || check.ki === null || KI_ID.test(String(check.ki)), 'ki must be KI-<n> or null')
}

/**
 * Problems in a check's lane, state, description, source, and ki.
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @returns {string[]} Violations.
 */
function checkFieldProblems(label, check) {
  return ruleProblems(label, [
    checkLaneRule(check),
    checkStateRule(check),
    rule(isNonEmptyString(check.description), 'description is required'),
    checkSourceRule(check),
    checkKiRule(check),
  ])
}

/**
 * Problems in the state/evidence agreement of a check with an evidence array.
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @returns {string[]} Violations.
 */
function evidenceStateProblems(label, check) {
  return ruleProblems(label, [
    rule(check.state !== 'passing' || check.evidence.length > 0, 'a passing check needs evidence'),
    rule(check.state === 'passing' || check.evidence.length === 0, `a ${check.state} check cites no evidence`),
  ])
}

/**
 * Problems in a check's evidence list and its state/evidence agreement.
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @param {object} ctx Probes and scenario ledgers.
 * @returns {string[]} Violations.
 */
function checkEvidenceProblems(label, check, ctx) {
  if (!isStringArray(check.evidence)) return [`${label}: evidence must be an array of references`]
  const problems = evidenceStateProblems(label, check)
  for (const ref of check.evidence) addProblems(problems, evidenceProblems(label, ref, ctx))
  addProblems(problems, envAlignmentProblems(label, check, ctx))
  return problems
}

/**
 * Problems in one side of a seam check.
 *
 * @param {string} label Check label for messages.
 * @param {string} side `producer` or `consumer`.
 * @param {unknown} path Declared module path.
 * @param {(path: string) => boolean} fileExists Repo-relative file probe.
 * @returns {string | null} A problem, or null when the side is valid.
 */
function seamSideProblem(label, side, path, fileExists) {
  if (!isNonEmptyString(path)) return `${label}: a seam check needs a ${side} module path`
  return fileExists(path) ? null : `${label}: ${side} ${path} does not exist`
}

/**
 * Problems in a seam check's producer and consumer modules.
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @param {(path: string) => boolean} fileExists Repo-relative file probe.
 * @returns {string[]} Violations.
 */
function seamProblems(label, check, fileExists) {
  if (check.lane !== 'seam') return []
  return SEAM_SIDES
    .map((side) => seamSideProblem(label, side, check[side], fileExists))
    .filter((problem) => problem !== null)
}

/**
 * Whether a budget baseline is present and measured.
 *
 * @param {object} check The check record.
 * @returns {boolean} True when every baseline value is a positive number.
 */
function hasMeasuredBaseline(check) {
  return isObject(check.baselineMs) && Object.keys(check.baselineMs).length > 0 && Object.values(check.baselineMs).every(isPositiveNumber)
}

/** A positive number, or an object whose every value is a positive number. */
function positiveOrPositiveMap(value) {
  if (isPositiveNumber(value)) return true
  return isObject(value) && Object.keys(value).length > 0 && Object.values(value).every(isPositiveNumber)
}

/**
 * Problems where a latency target keeps more than {@link BUDGET_RATCHET} times
 * its measured baseline.
 *
 * The rule is per key: `targetMs[k] <= baselineMs[k] * BUDGET_RATCHET`. A
 * scalar target applies to every baseline key, so it must satisfy the strictest
 * one. A check without a measured baseline has nothing to ratchet against and
 * is skipped.
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @returns {string[]} Violations.
 */
function budgetRatchetProblems(label, check) {
  if (check.metric !== 'latency-ms' || !hasMeasuredBaseline(check)) return []
  const entries = isObject(check.targetMs)
    ? Object.entries(check.targetMs)
    : isPositiveNumber(check.targetMs)
      ? Object.keys(check.baselineMs).map((key) => [key, check.targetMs])
      : []
  const problems = []
  for (const [key, target] of entries) {
    const baseline = check.baselineMs[key]
    if (!isPositiveNumber(target) || !isPositiveNumber(baseline)) continue
    const limit = baseline * BUDGET_RATCHET
    if (target > limit) {
      problems.push(`${label}: targetMs ${key} ${target} exceeds baselineMs ${key} ${baseline} × BUDGET_RATCHET ${BUDGET_RATCHET} = ${limit}; lower the target or record a new decision`)
    }
  }
  return problems
}

/**
 * Problems in a budget check's metric, baseline, and target.
 *
 * A latency check uses `baselineMs`/`targetMs` (one number or one object with
 * matching keys); a count/bytes check uses `baseline`/`target` numbers. A
 * blocked check may omit its baseline: it has no honest measurement yet, and
 * inventing one would be the promotion the rule exists to prevent.
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @returns {string[]} Violations.
 */
function budgetProblems(label, check) {
  const problems = []
  if (!oneOf(check.metric, BUDGET_METRICS)) {
    problems.push(`${label}: a budget check needs metric from ${BUDGET_METRICS.join('|')}`)
    return problems
  }
  if (check.metric === 'latency-ms') {
    problems.push(...ruleProblems(label, [
      rule(check.state === 'blocked' || hasMeasuredBaseline(check), 'a latency budget check needs baselineMs with positive measured values'),
      rule(check.state === 'passing' || check.targetMs === null || positiveOrPositiveMap(check.targetMs), `targetMs must be a positive number, a positive map, or null for a non-passing check, not ${JSON.stringify(check.targetMs)}`),
      rule(isObject(check.targetMs) ? sameBudgetKeys(check.baselineMs, check.targetMs) : true, 'targetMs keys must match baselineMs keys'),
    ]))
    addProblems(problems, budgetRatchetProblems(label, check))
    return problems
  }
  problems.push(...ruleProblems(label, [
    rule(check.state === 'blocked' || isPositiveNumber(check.baseline), 'a count/bytes budget check needs a positive measured baseline'),
    rule(isPositiveNumber(check.target), `target must be a positive number, not ${JSON.stringify(check.target)}`),
    rule(check.targetMs === undefined || check.targetMs === null, 'a count/bytes budget check must not declare targetMs'),
  ]))
  return problems
}

/**
 * Whether two budget maps name the same keys.
 *
 * @param {object} baseline Baseline map.
 * @param {object} target Target map.
 * @returns {boolean} True when the key sets agree.
 */
function sameBudgetKeys(baseline, target) {
  if (!isObject(baseline) || !isObject(target)) return false
  return JSON.stringify(Object.keys(baseline).sort()) === JSON.stringify(Object.keys(target).sort())
}

/**
 * Problems in one check, including its optional negative control.
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @param {object} ctx Probes, registered environments, scenario ledgers, and faults.
 * @returns {string[]} Violations.
 */
function checkProblems(label, check, ctx) {
  const problems = []
  addProblems(problems, checkFieldProblems(label, check))
  addProblems(problems, checkEvidenceProblems(label, check, ctx))
  if (!ctx.envIds.has(check.env)) problems.push(`${label}: env ${String(check.env)} is not registered in environments.json`)
  addProblems(problems, seamProblems(label, check, ctx.fileExists))
  if (check.lane === 'budget') addProblems(problems, budgetProblems(label, check))
  addProblems(problems, negativeControlProblems(label, check, ctx))
  return problems
}

// ---------------------------------------------------------------------------
// reproductions
// ---------------------------------------------------------------------------

/**
 * Problems in a reproduction's lane.
 *
 * @param {object} reproduction The reproduction record.
 * @returns {string | null} A problem, or null when the lane is allowed.
 */
function reproductionLaneRule(reproduction) {
  return rule(oneOf(reproduction.lane, LANES), `lane ${String(reproduction.lane)} is not allowed`)
}

/**
 * Problems in a reproduction's optional ki reference.
 *
 * @param {object} reproduction The reproduction record.
 * @returns {string | null} A problem, or null when the reference is valid.
 */
function reproductionKiRule(reproduction) {
  return rule(reproduction.ki === undefined || reproduction.ki === null || KI_ID.test(String(reproduction.ki)), 'ki must be KI-<n> or null')
}

/**
 * Problems in a reproduction's evidence list.
 *
 * @param {string} label Reproduction label for messages.
 * @param {object} reproduction The reproduction record.
 * @param {object} ctx Probes and scenario ledgers.
 * @returns {string[]} Violations.
 */
function reproductionEvidenceProblems(label, reproduction, ctx) {
  if (!isStringArray(reproduction.evidence) || reproduction.evidence.length === 0) {
    return [`${label}: evidence must be a non-empty array`]
  }
  const problems = []
  for (const ref of reproduction.evidence) addProblems(problems, evidenceProblems(label, ref, ctx))
  addProblems(problems, envAlignmentProblems(label, reproduction, ctx))
  return problems
}

/**
 * Problems in one active reproduction.
 *
 * @param {string} label Reproduction label for messages.
 * @param {object} reproduction The reproduction record.
 * @param {object} ctx Probes, registered environments, and scenario ledgers.
 * @returns {string[]} Violations.
 */
function reproductionProblems(label, reproduction, ctx) {
  const problems = ruleProblems(label, [
    reproductionLaneRule(reproduction),
    rule(isNonEmptyString(reproduction.description), 'description is required'),
    rule(isNonEmptyString(reproduction.expectedFailure), 'expectedFailure is required'),
    rule(ownerList(reproduction.owner), 'owner must be a non-empty array of v0.<minor>/<step>'),
    reproductionKiRule(reproduction),
  ])
  addProblems(problems, ownerTargetProblems(reproduction.owner, ctx.readText).map((problem) => `${label}: ${problem}`))
  if (!ctx.envIds.has(reproduction.env)) problems.push(`${label}: env ${String(reproduction.env)} is not registered in environments.json`)
  return addProblems(problems, reproductionEvidenceProblems(label, reproduction, ctx))
}

// ---------------------------------------------------------------------------
// invariant checks and reproductions
// ---------------------------------------------------------------------------

/**
 * Problems in one named check, including duplicate detection.
 *
 * @param {string} label Check label.
 * @param {object} check The check record.
 * @param {{ checkIds: Set<string>, ctx: object }} ids Shared check ids and probes.
 * @returns {string[]} Violations.
 */
function namedCheckProblems(label, check, ids) {
  const duplicate = rule(!ids.checkIds.has(check.id), 'duplicate check id')
  ids.checkIds.add(check.id)
  const problems = duplicate === null ? [] : [`${label}: ${duplicate}`]
  return addProblems(problems, checkProblems(label, check, ids.ctx))
}

/**
 * The result for one check row, valid or malformed.
 *
 * @param {string} id Invariant id for messages.
 * @param {unknown} check The declared check.
 * @param {number} index Position for malformed rows.
 * @param {{ checkIds: Set<string>, ctx: object }} ids Shared check ids and probes.
 * @returns {string[]} Violations.
 */
function checkRowProblems(id, check, index, ids) {
  if (!isObject(check) || !isNonEmptyString(check.id)) return [`${id}: checks[${index}] id must be a non-empty string`]
  return namedCheckProblems(`${id}/${check.id}`, check, ids)
}

/**
 * Problems in an invariant's checks list.
 *
 * @param {string} id Invariant id for messages.
 * @param {unknown} checks Declared checks.
 * @param {{ checkIds: Set<string>, ctx: object }} ids Shared check ids and probes.
 * @returns {string[]} Violations.
 */
function checksProblems(id, checks, ids) {
  if (!Array.isArray(checks)) return [`${id}: checks must be an array`]
  return checks.flatMap((check, index) => checkRowProblems(id, check, index, ids))
}

/**
 * Problems in one reproduction row.
 *
 * @param {string} id Invariant id for messages.
 * @param {unknown} reproduction The declared reproduction.
 * @param {number} index Position for malformed rows.
 * @param {{ reproductionIds: Set<string>, ctx: object }} ids Shared ids and probes.
 * @returns {string[]} Violations.
 */
function reproductionRowProblems(id, reproduction, index, ids) {
  if (!isObject(reproduction) || !isNonEmptyString(reproduction.id)) {
    return [`${id}: reproductions[${index}] id must be a non-empty string`]
  }
  const label = `${id}/reproduction:${reproduction.id}`
  const duplicate = rule(!ids.reproductionIds.has(reproduction.id), 'duplicate reproduction id')
  ids.reproductionIds.add(reproduction.id)
  const problems = duplicate === null ? [] : [`${label}: ${duplicate}`]
  return addProblems(problems, reproductionProblems(label, reproduction, ids.ctx))
}

/**
 * Problems in an invariant's reproductions list.
 *
 * @param {string} id Invariant id for messages.
 * @param {unknown} reproductions Declared reproductions.
 * @param {{ reproductionIds: Set<string>, ctx: object }} ids Shared ids and probes.
 * @returns {string[]} Violations.
 */
function reproductionsProblems(id, reproductions, ids) {
  if (!Array.isArray(reproductions)) return [`${id}: reproductions must be an array`]
  return reproductions.flatMap((reproduction, index) => reproductionRowProblems(id, reproduction, index, ids))
}

/**
 * Problems in one invariant's checks and reproductions, including id
 * uniqueness across the catalog.
 *
 * @param {string} id Invariant id for messages.
 * @param {object} invariant The invariant record.
 * @param {{ checkIds: Set<string>, reproductionIds: Set<string>, ctx: object }} ids Shared ids and probes.
 * @returns {string[]} Violations.
 */
function rowsProblems(id, invariant, ids) {
  const checks = checksProblems(id, invariant.checks, ids)
  return addProblems(checks, reproductionsProblems(id, invariant.reproductions, ids))
}

// ---------------------------------------------------------------------------
// lane coverage
// ---------------------------------------------------------------------------

/**
 * Problems where a `ui` invariant has no browser-layer evidence.
 *
 * A `ui` promise is only proven in the real installed client; a unit, seam, or
 * E2E reference never drives the rendered panel. Every such invariant therefore
 * needs at least one `browser:` check or reproduction.
 *
 * @param {string} label Invariant label for messages.
 * @param {object} invariant The invariant record.
 * @returns {string[]} Violations.
 */
export function uiBrowserEvidenceProblems(label, invariant) {
  if (!Array.isArray(invariant.reach) || !invariant.reach.includes('ui')) return []
  const rows = [...(Array.isArray(invariant.checks) ? invariant.checks : []), ...(Array.isArray(invariant.reproductions) ? invariant.reproductions : [])]
  const refs = rows.flatMap((row) => (Array.isArray(row?.evidence) ? row.evidence : []))
  if (refs.some((ref) => typeof ref === 'string' && ref.startsWith('browser:'))) return []
  return [`${label}: a ui invariant needs at least one browser: check or reproduction`]
}

export { rowsProblems }
