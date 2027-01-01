import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import {
  GATES,
  HEAVY_JOB_RESERVE_MS,
  HEAVY_JOB_TIMEOUT_MS,
  HOST_FLOOR_COVERING_GATE,
  HOST_MATRIX_GATES,
  HOST_ROLES,
  MUTATION_GATES_ENABLED,
  MUTATION_MODE_GATES,
  NIGHTLY_JOB_RESERVE_MS,
  NIGHTLY_JOB_TIMEOUT_MS,
  RELEASE_GATES,
  RELEASE_LANES,
  RESOURCES,
  STANDALONE_GATES,
} from '../../tools/gates/graph.mjs'
import {
  BASE_SETS,
  GRAPH,
  MODES,
  buildModes,
  defaultFailFast,
} from '../../tools/gates/modes.mjs'
import { patternMatches } from '../../tools/doc-gate-engine.mjs'
import { selectGates } from '../../tools/gates/selection.mjs'
import { validateGraph } from '../../tools/gates/graph-validation.mjs'
import { CLEANUP_GRACE_MARGIN_MS, TIMEOUT_EXIT_FALLBACK_MS, cleanupGraceMs } from '../../tools/gates/process.mjs'
import {
  graphSelfTestCases,
  graphSelfTestFailures,
  mutationSwitchSelfTestCases,
  mutationSwitchSelfTestFailures,
  syntheticGateGraph,
} from '../../tools/gates/self-test.mjs'

/**
 * The gate graph declaration owned by `tools/gates/graph.mjs`.
 *
 * These assertions are the contract PLAN-V0.4 §4.1 names: every gate declares
 * the same fields, every command is an existing npm script, every aggregate is
 * known, and the graph the scheduler validates is the graph the plan describes.
 * The E6 assertions pin the reuse fields: every reusable gate hashes its own
 * runner script and the shared modules that script imports, the machine-sensitive
 * gates can never be reused, and the V9 replay change set stays off the heavy
 * channels.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const packageJson = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
const REQUIRED_FIELDS = [
  'id',
  'label',
  'command',
  'args',
  'env',
  'needs',
  'after',
  'resource',
  'exclusive',
  'reach',
  'inputs',
  'reuse',
  'requiresBuild',
  'shards',
  'allowFailure',
  'retries',
  'releaseLane',
  'roles',
  'hostRole',
  'timeoutMs',
  'cleanupBudgetMs',
  'summary',
  'base',
]
const MODE_NAMES = ['quick', 'pr', 'record', 'static', 'unit', 'release', 'heavy', 'nightly']
/** The lanes `record` adds on top of the whole `pr` aggregate. */
const RECORD_EXTRAS = ['test-host-smoke-floor', 'test-e2e-floor', 'test-negative-controls', 'test-reproductions', 'test-e2e-live', 'test-budget', 'evidence-compose']

/** The pre-R2 mode sets; the composition guard pins every allowed delta. */
const PRE_R2_MODES = Object.freeze({
  quick: ['check-repo-rules', 'check-rules-self-test', 'check-invariant-delta', 'check-typescript', 'check-code-health'],
  pr: [
    'check-repo-rules', 'check-rules-self-test', 'check-invariant-delta', 'check-typescript', 'check-code-health',
    'test-unit', 'build', 'test-host-smoke', 'test-e2e', 'check-transcripts', 'test-browser', 'coverage-layered', 'test-mutation',
  ],
  record: [
    'check-repo-rules', 'check-rules-self-test', 'check-invariant-delta', 'check-typescript', 'check-code-health',
    'test-unit', 'build', 'test-host-smoke', 'test-e2e', 'check-transcripts', 'test-browser', 'coverage-layered', 'test-mutation',
    'test-visual', 'test-host-smoke-floor', 'test-e2e-floor', 'test-negative-controls', 'test-reproductions', 'test-e2e-live', 'test-budget', 'release-build', 'evidence-compose',
  ],
  static: ['check-repo-rules', 'check-rules-self-test', 'check-invariant-delta', 'check-typescript'],
  unit: ['test-unit'],
  release: ['build', 'evidence-verify', 'release-verify', 'release-pack-check'],
  heavy: ['build', 'test-host-smoke', 'test-e2e', 'check-transcripts', 'test-browser', 'test-visual', 'coverage-layered', 'test-mutation', 'coverage-gaps', 'test-e2e-bash'],
  nightly: [
    'check-typescript', 'build', 'test-unit', 'test-host-smoke', 'test-e2e', 'check-transcripts', 'test-browser', 'test-visual',
    'coverage-layered', 'test-e2e-bash', 'test-host-smoke-floor', 'test-e2e-floor',
  ],
})

/**
 * The gate-set deltas R2 allows against {@link PRE_R2_MODES}.
 *
 * PT adds check-plan-check to the static set. Release-build joins pr, heavy and nightly.
 * Visual joins pr and record,
 * nightly expands from check-typescript to the whole static set, and release
 * stays unchanged. `coverage-gaps` belongs to the `change` base set, so the
 * composed `pr` and `record` also gain it; the base-set table and the
 * `pr = static ∪ health ∪ unit ∪ (heavy − observe)` relation require that
 * consequence, and it is pinned here as an explicit delta instead of dropping
 * out of the comparison. Record already carried visual before R2.
 */
const ALLOWED_MODE_DELTAS = Object.freeze({
  quick: { added: ['check-plan-check'], removed: [] },
  pr: { added: ['check-plan-check', 'coverage-gaps', 'test-visual', 'release-build'], removed: [] },
  record: { added: ['check-plan-check', 'coverage-gaps'], removed: [] },
  static: { added: ['check-plan-check'], removed: [] },
  unit: { added: [], removed: [] },
  release: { added: [], removed: [] },
  heavy: { added: ['release-build'], removed: [] },
  nightly: { added: ['check-invariant-delta', 'check-plan-check', 'check-repo-rules', 'check-rules-self-test', 'release-build'], removed: [] },
})

/** Whether two id collections hold the same members. */
function sameIds(left, right) {
  const a = [...new Set(left)].sort()
  const b = [...new Set(right)].sort()
  return a.length === b.length && a.every((id, index) => id === b[index])
}

/**
 * Problems in the base-set composition of every mode.
 *
 * @param {{baseSets?: object, modes?: object, releaseGates?: readonly string[]}} [input] Composition inputs.
 * @returns {string[]} One message per mode that differs from its composed set.
 */
function modeCompositionProblems({ baseSets = BASE_SETS, modes = MODES, releaseGates = RELEASE_GATES } = {}) {
  const union = (...lists) => [...new Set(lists.flat())]
  const heavyWithoutObserve = modes.heavy.filter((id) => !baseSets.observe.includes(id))
  const expected = {
    quick: union(baseSets.static, baseSets.health),
    pr: union(baseSets.static, baseSets.health, baseSets.unit, heavyWithoutObserve),
    record: union(baseSets.static, baseSets.health, baseSets.unit, baseSets.host, baseSets.ui, baseSets.change, baseSets.floor, baseSets.evidence),
    static: union(baseSets.static),
    unit: union(baseSets.unit),
    release: union(['build'], releaseGates),
    heavy: union(baseSets.host, baseSets.ui, baseSets.change, baseSets.observe),
    nightly: union(baseSets.static, baseSets.unit, baseSets.host, baseSets.ui, baseSets.floor, baseSets.observe),
  }
  return Object.entries(expected)
    .filter(([mode, ids]) => !sameIds(modes[mode] ?? [], ids))
    .map(([mode]) => `mode ${mode} does not equal its base-set composition`)
}

/**
 * Problems in the difference between two mode maps.
 *
 * @param {object} modes New mode sets.
 * @param {object} [baseline] Previous mode sets.
 * @returns {string[]} One message per unexpected mode-set delta.
 */
function modeDeltaProblems(modes, baseline = PRE_R2_MODES) {
  const problems = []
  for (const mode of MODE_NAMES) {
    const before = new Set(baseline[mode])
    const after = new Set(modes[mode] ?? [])
    const added = [...after].filter((id) => !before.has(id)).sort()
    const removed = [...before].filter((id) => !after.has(id)).sort()
    const allowed = ALLOWED_MODE_DELTAS[mode]
    if (!sameIds(added, allowed.added)) problems.push(`${mode} added ${added.join(', ') || 'nothing'}`)
    if (!sameIds(removed, allowed.removed)) problems.push(`${mode} removed ${removed.join(', ') || 'nothing'}`)
  }
  return problems
}

/**
 * Missing and unexpected ids when `record` is compared with `pr` plus the
 * record-only lanes. The R1 order keeps `verify` out of `record`: `compose`
 * writes the evidence file and `evidence:verify` only passes after that
 * evidence-only change is committed.
 *
 * @param {readonly string[]} record Aggregate under test.
 * @returns {{missing: string[], unexpected: string[]}} Set-relation violations.
 */
function recordAggregateProblems(record) {
  const expected = new Set([...MODES.pr, ...RECORD_EXTRAS])
  return {
    missing: [...expected].filter((id) => !record.includes(id)),
    unexpected: record.filter((id) => !expected.has(id)),
  }
}

test('the graph validates through the same validateGraph the scheduler runs', () => {
  assert.doesNotThrow(() => validateGraph(GRAPH))
  assert.deepEqual(graphSelfTestFailures(), [])
})

/**
 * Every required field is declared, with the scalar shapes the scheduler reads.
 *
 * @param {object} gate Gate declaration.
 */
function assertGateDeclaredFields(gate) {
  for (const field of REQUIRED_FIELDS) {
    assert.ok(Object.hasOwn(gate, field), `${gate.id} is missing ${field}`)
  }
  assert.equal(typeof gate.id, 'string')
  assert.equal(typeof gate.label, 'string')
  assert.ok(gate.label.length > 0)
  assert.equal(typeof gate.command, 'string')
  assert.ok(Array.isArray(gate.args) && gate.args.every((arg) => typeof arg === 'string'))
  assert.equal(typeof gate.env, 'object')
  assert.ok(Object.values(gate.env).every((value) => typeof value === 'string'))
}

/**
 * The list-shaped fields are arrays and `resource` names a declared resource.
 *
 * @param {object} gate Gate declaration.
 */
function assertGateCollectionFields(gate) {
  for (const field of ['needs', 'after', 'reach', 'inputs', 'roles']) {
    assert.ok(Array.isArray(gate[field]), `${gate.id} ${field} must be an array`)
  }
  assert.ok(gate.resource === null || Object.hasOwn(RESOURCES, gate.resource))
}

/**
 * The scalar flags have their declared types and `releaseLane` names a lane.
 *
 * @param {object} gate Gate declaration.
 */
function assertGateScalarFlags(gate) {
  assert.equal(typeof gate.exclusive, 'boolean')
  assert.equal(typeof gate.shards, 'number')
  assert.equal(typeof gate.allowFailure, 'boolean')
  assert.equal(typeof gate.requiresBuild, 'boolean')
  assert.equal(typeof gate.retries, 'number')
  assert.equal(typeof gate.testGate, 'boolean')
  assert.ok(gate.releaseLane === null || RELEASE_LANES.includes(gate.releaseLane))
  assert.ok(gate.timeoutMs === null || (Number.isSafeInteger(gate.timeoutMs) && gate.timeoutMs > 0), `${gate.id} timeoutMs must be null or a positive integer`)
  assert.ok(['required', 'identity-only', 'none'].includes(gate.base), `${gate.id} base must be required, identity-only, or none`)
}

/**
 * The reuse policy is one of the two legal values and agrees with `inputs`.
 *
 * @param {object} gate Gate declaration.
 */
function assertGateReuse(gate) {
  assert.ok(gate.reuse === 'never' || gate.reuse === 'inputs', `${gate.id} reuse must be never or inputs`)
  if (gate.inputs.length === 0) assert.equal(gate.reuse, 'never', `${gate.id} declares no inputs and must not be reusable`)
  if (gate.reuse === 'inputs') assert.ok(gate.inputs.length > 0, `${gate.id} is reusable without inputs`)
}

test('GATES declares every field with a legal shape on every gate', () => {
  assert.ok(GATES.length > 0)
  for (const gate of GATES) {
    assertGateDeclaredFields(gate)
    assertGateCollectionFields(gate)
    assertGateScalarFlags(gate)
    assertGateReuse(gate)
  }
  assert.equal(new Set(GATES.map((gate) => gate.id)).size, GATES.length)
})

test('record rejects a missing or unrepresentable deadline for every gate, including live', () => {
  for (const enabled of [true, false]) {
    const modes = buildModes(enabled)
    for (const id of modes.record) {
      const gate = GATES.find(item => item.id === id)
      assert.ok(Number.isSafeInteger(gate.timeoutMs) && gate.timeoutMs > 0, id)
      for (const timeoutMs of [undefined, null, 0, -1, 0.5, NaN, Infinity, 2 ** 31]) {
        const gates = GATES.map(item => item === gate ? { ...item, timeoutMs } : item)
        assert.throws(() => validateGraph({ ...GRAPH, gates, modes }), /timeoutMs/u, id)
      }
    }
  }
})

test('every heavy gate declares a bounded timeout within the heavy job budget', () => {
  const byId = new Map(GATES.map((gate) => [gate.id, gate]))
  for (const id of MODES.heavy) {
    const gate = byId.get(id)
    assert.ok(Number.isSafeInteger(gate.timeoutMs) && gate.timeoutMs > 0, `heavy gate ${id} has no timeoutMs`)
  }
  assert.equal(byId.get('build').timeoutMs, 60_000)
  assert.equal(byId.get('release-build').timeoutMs, 60_000)
  assert.equal(byId.get('test-host-smoke').timeoutMs, 120_000)
  assert.equal(byId.get('test-e2e').timeoutMs, 240_000)
  assert.equal(byId.get('check-transcripts').timeoutMs, 90_000)
  assert.equal(byId.get('test-browser').timeoutMs, 480_000)
  assert.equal(byId.get('test-visual').timeoutMs, 90_000)
  assert.equal(byId.get('coverage-layered').timeoutMs, 45_000)
  assert.equal(byId.get('coverage-gaps').timeoutMs, 45_000)
  assert.equal(byId.get('test-e2e-bash').timeoutMs, 90_000)
  assert.equal(byId.get('test-mutation').timeoutMs, 1_200_000)
  const cleanupMs = cleanupGraceMs({ cleanupBudgetMs: 15_000 }) + TIMEOUT_EXIT_FALLBACK_MS
  const budgetMs = HEAVY_JOB_TIMEOUT_MS - HEAVY_JOB_RESERVE_MS
  for (const id of MODES.heavy) {
    const gate = byId.get(id)
    assert.ok(
      gate.timeoutMs + cleanupMs < budgetMs,
      `heavy gate ${id} timeout ${String(gate.timeoutMs)}ms plus cleanup ${String(cleanupMs)}ms must stay below the ${String(budgetMs)}ms job budget`,
    )
  }
  const totalMs = MODES.heavy.reduce((sum, id) => sum + byId.get(id).timeoutMs + cleanupMs, 0)
  assert.ok(totalMs < budgetMs, `heavy timeouts plus cleanup total ${String(totalMs)}ms must stay below the ${String(budgetMs)}ms job budget`)
})

test('every nightly gate declares a bounded timeout within the nightly job budget', () => {
  const byId = new Map(GATES.map((gate) => [gate.id, gate]))
  for (const id of MODES.nightly) {
    const gate = byId.get(id)
    assert.ok(Number.isSafeInteger(gate.timeoutMs) && gate.timeoutMs > 0, `nightly gate ${id} has no timeoutMs`)
  }
  assert.equal(byId.get('check-typescript').timeoutMs, 90_000)
  assert.equal(byId.get('check-repo-rules').timeoutMs, 90_000)
  assert.equal(byId.get('check-rules-self-test').timeoutMs, 90_000)
  assert.equal(byId.get('check-invariant-delta').timeoutMs, 90_000)
  assert.equal(byId.get('check-plan-check').timeoutMs, 90_000)
  assert.equal(byId.get('test-unit').timeoutMs, 375_000)
  assert.equal(byId.get('test-visual').timeoutMs, 90_000)
  assert.equal(byId.get('test-host-smoke-floor').timeoutMs, 120_000)
  assert.equal(byId.get('test-e2e-floor').timeoutMs, 240_000)
  const cleanupMs = cleanupGraceMs({ cleanupBudgetMs: 15_000 }) + TIMEOUT_EXIT_FALLBACK_MS
  const budgetMs = NIGHTLY_JOB_TIMEOUT_MS - NIGHTLY_JOB_RESERVE_MS
  for (const id of MODES.nightly) {
    const gate = byId.get(id)
    assert.ok(
      gate.timeoutMs + cleanupMs < budgetMs,
      `nightly gate ${id} timeout ${String(gate.timeoutMs)}ms plus cleanup ${String(cleanupMs)}ms must stay below the ${String(budgetMs)}ms job budget`,
    )
  }
  const totalMs = MODES.nightly.reduce((sum, id) => sum + byId.get(id).timeoutMs + cleanupMs, 0)
  assert.ok(totalMs < budgetMs, `nightly timeouts plus cleanup total ${String(totalMs)}ms must stay below the ${String(budgetMs)}ms job budget`)
})

test('every gate cleanup grace still equals the historical 20s grace', () => {
  const LEGACY_GRACE_MS = 20_000
  assert.equal(cleanupGraceMs({ cleanupBudgetMs: 15_000 }), LEGACY_GRACE_MS)
  assert.equal(CLEANUP_GRACE_MARGIN_MS, 5_000)
  for (const gate of GATES) {
    assert.equal(cleanupGraceMs(gate), LEGACY_GRACE_MS, `${gate.id} cleanup grace must stay ${String(LEGACY_GRACE_MS)}ms`)
  }
  assert.throws(() => cleanupGraceMs({ id: 'broken', cleanupBudgetMs: 0 }), /cleanupBudgetMs must be a positive integer/u)
  assert.notEqual(cleanupGraceMs({ id: 'mutated', cleanupBudgetMs: 14_000 }), LEGACY_GRACE_MS)
})

/**
 * The script files one gate's npm script runs.
 *
 * @param {object} gate Gate declaration.
 * @returns {string[]} Repo-relative script paths.
 */
function gateScriptFiles(gate) {
  const source = packageJson.scripts[gate.args[1]]
  return [...source.matchAll(/[A-Za-z0-9_./-]+\.(?:mjs|js|sh)/gu)].map((match) => match[0])
}

/** Parsed local import specifiers by absolute path, so each file is parsed once. */
const importCache = new Map()

/**
 * The local module specifiers one file imports.
 *
 * Static `import`/`export … from` and dynamic `import('…')` all count: a
 * channel runner may load a shared module lazily. Only relative specifiers are
 * returned; a bare package specifier names a dependency, not a repository file.
 * The TypeScript parser is used instead of a regular expression because fixture
 * strings in the browser lane contain import-shaped text that is not code.
 *
 * @param {string} file Absolute file path.
 * @returns {string[]} Raw relative specifiers.
 */
function localImports(file) {
  if (importCache.has(file)) return importCache.get(file)
  const parsed = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const specifiers = []
  const visit = (node) => {
    const specifier = nodeSpecifier(node)
    if (specifier !== null) specifiers.push(specifier)
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(parsed, visit)
  importCache.set(file, specifiers)
  return specifiers
}

/** The module specifier a static import declaration names, or null. */
function importDeclarationSpecifier(node) {
  return ts.isImportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)
    ? node.moduleSpecifier.text
    : null
}

/** The module specifier a re-export declaration names, or null. */
function exportDeclarationSpecifier(node) {
  return ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)
    ? node.moduleSpecifier.text
    : null
}

/** The specifier of a dynamic `import('…')` call, or null. */
function dynamicImportSpecifier(node) {
  return ts.isCallExpression(node)
    && node.expression.kind === ts.SyntaxKind.ImportKeyword
    && node.arguments.length === 1
    && ts.isStringLiteral(node.arguments[0])
    ? node.arguments[0].text
    : null
}

/**
 * The module specifier one syntax node names, or null when it names none.
 *
 * @param {import('typescript').Node} node Syntax node.
 * @returns {string | null} Raw specifier.
 */
function nodeSpecifier(node) {
  return importDeclarationSpecifier(node)
    ?? exportDeclarationSpecifier(node)
    ?? dynamicImportSpecifier(node)
}

/**
 * The local import closure of one runner script, as repo-relative POSIX paths.
 *
 * @param {string} entry Repo-relative entry script.
 * @returns {string[]} Sorted repo-relative files.
 */
function importClosure(entry) {
  const seen = new Set()
  const stack = [resolve(root, entry)]
  while (stack.length > 0) {
    const file = stack.pop()
    if (seen.has(file)) continue
    try {
      readFileSync(file)
    } catch {
      continue
    }
    seen.add(file)
    if (!/\.(?:mjs|js)$/u.test(file)) continue
    for (const specifier of localImports(file)) {
      if (specifier.startsWith('.')) stack.push(resolve(dirname(file), specifier))
    }
  }
  return [...seen].map((file) => relative(root, file).split(sep).join('/')).sort()
}

/**
 * Shared modules some reusable runner imports but its gate does not hash.
 *
 * @param {readonly object[]} gates Gate declarations.
 * @returns {string[]} One `gate: path` message per missing module.
 */
function importClosureProblems(gates) {
  const problems = []
  for (const gate of gates) {
    if (gate.reuse !== 'inputs') continue
    const files = new Set()
    for (const entry of gateScriptFiles(gate)) {
      files.add(entry)
      for (const file of importClosure(entry)) files.add(file)
    }
    for (const file of [...files].sort()) {
      if (!gate.inputs.some((pattern) => patternMatches(pattern, file))) problems.push(`${gate.id}: ${file}`)
    }
  }
  return problems
}

test('dispatcher-session scripts select check-typescript and test-unit under --affected', () => {
  const scriptPath = '.agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs'
  for (const id of ['check-typescript', 'test-unit']) {
    const gate = GATES.find((entry) => entry.id === id)
    assert.ok(gate.inputs.some((pattern) => patternMatches(pattern, scriptPath)), `${id} inputs must cover ${scriptPath}`)
  }
  const affected = { reach: new Set(), paths: [scriptPath] }
  assert.ok(selectGates(GRAPH, 'unit', { affected }).gates.some((gate) => gate.id === 'test-unit'))
  assert.ok(selectGates(GRAPH, 'pr', { affected }).gates.some((gate) => gate.id === 'test-unit'))
})

test('every reusable gate hashes its runner import closure through its inputs', () => {
  assert.deepEqual(importClosureProblems(GATES), [])
  // The exact regression t6 found: a shared runner outside the key. Dropping it
  // must turn the guard red, not merely shrink the list silently.
  const missingOwnership = GATES.map(gate => gate.id === 'test-e2e-live'
    ? { ...gate, inputs: gate.inputs.filter(path => path !== 'tools/gates/process-tree.mjs') }
    : gate)
  assert.deepEqual(importClosureProblems(missingOwnership), ['test-e2e-live: tools/gates/process-tree.mjs'])
  const droppedE2e = GATES.map((gate) => (gate.id === 'test-e2e-live'
    ? { ...gate, inputs: gate.inputs.filter((pattern) => pattern !== 'scripts/lib/lane-result.mjs') }
    : gate))
  assert.deepEqual(importClosureProblems(droppedE2e), ['test-e2e-live: scripts/lib/lane-result.mjs'])
  // The browser lane reaches store fixtures through the TS hook; a module that
  // is only visible in the closure must also be reported.
  const droppedBrowser = GATES.map((gate) => (gate.id === 'test-browser'
    ? { ...gate, inputs: gate.inputs.filter((pattern) => pattern !== 'src/store/activity.ts') }
    : gate))
  assert.deepEqual(importClosureProblems(droppedBrowser), ['test-browser: src/store/activity.ts'])
})

test('every reusable gate hashes its own runner script through its inputs', () => {
  for (const gate of GATES.filter((entry) => entry.reuse === 'inputs')) {
    const scripts = gateScriptFiles(gate)
    assert.ok(scripts.length > 0, `${gate.id} names no script to check`)
    assert.ok(
      scripts.some((file) => gate.inputs.some((pattern) => patternMatches(pattern, file))),
      `${gate.id} is reusable but none of its inputs match its runner script (${scripts.join(', ')})`,
    )
  }
})

test('the machine-sensitive gates can never be reused', () => {
  for (const id of ['test-host-smoke', 'test-e2e', 'test-budget', 'evidence-compose', 'release-build', 'coverage-layered', 'evidence-verify', 'check-invariant-delta', 'check-plan-check']) {
    const gate = GATES.find((entry) => entry.id === id)
    assert.equal(gate.reuse, 'never', `${id} must not be reusable`)
  }
  assert.ok(
    GATES.find((entry) => entry.id === 'check-invariant-delta').inputs.includes('tools/invariant-delta.mjs'),
    'the invariant-delta channel hashes its own runner script even though it always runs',
  )
  assert.ok(
    GATES.find((entry) => entry.id === 'check-plan-check').inputs.includes('tools/plan/**'),
    'the plan-check channel hashes its plan tooling inputs even though it always runs',
  )
  const budget = GATES.find((entry) => entry.id === 'test-budget')
  assert.equal(budget.exclusive, true)
  const mutated = {
    ...GRAPH,
    gates: GRAPH.gates.map((gate) => (gate.id === 'test-budget' ? { ...gate, reuse: 'inputs' } : gate)),
  }
  assert.throws(() => validateGraph(mutated), /is exclusive and must not be reusable/u, 'the budget guard must be able to go red')
})

test('the V9 replay change set reruns only the channels that own those files', () => {
  // PLAN-V0.4 §7 E6's acceptance experiment edits `tools/invariant-delta.mjs`
  // and `tests/guards/invariant-delta.test.mjs`, then records again: the heavy
  // channels must stay reusable or the second `gates record` cannot finish.
  // `check-typescript` reads `scripts/**`, `test-unit` reads `tests/**` and
  // `scripts/**`; every other reusable channel must stay outside the change set.
  const changed = ['tools/invariant-delta.mjs', 'tests/guards/invariant-delta.test.mjs']
  const touched = GATES
    .filter((gate) => gate.reuse === 'inputs')
    .filter((gate) => gate.inputs.some((pattern) => changed.some((path) => patternMatches(pattern, path))))
    .map((gate) => gate.id)
  assert.deepEqual(touched, ['check-typescript', 'test-unit'])
  for (const id of ['build', 'test-host-smoke', 'test-e2e', 'check-transcripts', 'test-browser', 'test-e2e-live', 'test-reproductions']) {
    assert.ok(!touched.includes(id), `${id} must reuse across the replay; its inputs must not cover the changed files`)
  }
  assert.ok(
    GATES.find((gate) => gate.id === 'check-invariant-delta').inputs.includes('tools/invariant-delta.mjs'),
    'the replayed channel hashes its own runner script',
  )
  // A guard anywhere under tests/ also invalidates the mutation controls; the
  // scheduler rule is covered in gates-runner, and this pins the file shape it
  // relies on.
  assert.ok(changed.some((path) => path.startsWith('tests/')), 'the replay includes a test file for the negative-control rule')
})

test('every gate command is an existing npm script', () => {
  for (const gate of GATES) {
    assert.equal(gate.command, 'npm', `${gate.id} must run an npm script`)
    assert.equal(gate.args[0], 'run')
    assert.ok(Object.hasOwn(packageJson.scripts, gate.args[1]), `${gate.id} runs missing script ${gate.args[1]}`)
    for (const arg of gate.args) assert.match(arg, /^\{?(?:base|runId)\}?$|^[^"'`;|&$><]+$/u)
  }
  assert.equal(packageJson.scripts.gates, 'node tools/gates/cli.mjs')
})

test('every gate belongs to one base set and every mode is its composed union', () => {
  const owners = new Map()
  for (const [name, ids] of [...Object.entries(BASE_SETS), ['release', RELEASE_GATES]]) {
    for (const id of ids) {
      assert.ok(GATES.some((gate) => gate.id === id), `base set ${name} names unknown gate ${id}`)
      assert.equal(owners.get(id), undefined, `${id} belongs to both ${owners.get(id) ?? '?'} and ${name}`)
      owners.set(id, name)
    }
  }
  for (const gate of GATES) assert.ok(owners.has(gate.id), `${gate.id} belongs to no base set`)
  assert.deepEqual(modeCompositionProblems(), [])
  assert.deepEqual(modeDeltaProblems(MODES), [])
  assert.deepEqual(modeCompositionProblems({
    modes: { ...MODES, pr: [...MODES.pr, 'rogue-gate'] },
  }), ['mode pr does not equal its base-set composition'], 'adding a gate to pr must turn the guard red')
  assert.deepEqual(modeCompositionProblems({
    modes: { ...MODES, nightly: MODES.nightly.filter((id) => !BASE_SETS.floor.includes(id)) },
  }), ['mode nightly does not equal its base-set composition'], 'dropping the floor set from nightly must turn the guard red')
  assert.ok(modeDeltaProblems({ ...MODES, pr: [...MODES.pr, 'rogue-gate'] }).some((problem) => problem.startsWith('pr added') && problem.includes('rogue-gate')), 'an unplanned mode delta must turn the guard red')
  assert.deepEqual(modeDeltaProblems({ ...MODES, heavy: MODES.heavy.filter((id) => id !== 'test-visual') }), ['heavy removed test-visual'], 'dropping a heavy gate must turn the guard red')
})

test('CI static, unit, and heavy cover pr except health, which the unit job runs separately', () => {
  const ciUnion = new Set([...MODES.static, ...MODES.unit, ...MODES.heavy])
  const prWithoutHealth = MODES.pr.filter((id) => !BASE_SETS.health.includes(id))
  for (const id of prWithoutHealth) assert.ok(ciUnion.has(id), `CI's mode union misses pr gate ${id}`)
  assert.deepEqual(
    [...ciUnion].sort(),
    [...new Set([...prWithoutHealth, ...BASE_SETS.observe])].sort(),
    'CI runs static, unit, and heavy, so the union is exactly pr without health plus observe',
  )
  const ci = readFileSync(resolve(root, '.github/workflows/ci.yml'), 'utf8')
  for (const pattern of [
    /npm run gates -- static /u,
    /npm run gates -- unit /u,
    /npm run gates -- heavy /u,
    /npm run gates -- run check-code-health /u,
  ]) assert.match(ci, pattern)
  for (const id of BASE_SETS.health) assert.ok(!ciUnion.has(id), `${id} is the health gate and runs outside the three mode invocations`)
})

test('MODES declares the eight aggregates and follows the mutation switch', () => {
  assert.deepEqual(Object.keys(MODES).sort(), [...MODE_NAMES].sort())
  assert.deepEqual(MODES, buildModes(MUTATION_GATES_ENABLED), 'MODES is the committed switch build')
  const known = new Set(GATES.map((gate) => gate.id))
  const mutationGates = new Set(Object.values(MUTATION_MODE_GATES).flat())
  const scheduled = new Set()
  for (const [mode, ids] of Object.entries(MODES)) {
    assert.ok(ids.length > 0, `${mode} is empty`)
    for (const id of ids) {
      assert.ok(known.has(id), `${mode} names unknown gate ${id}`)
      scheduled.add(id)
    }
  }
  for (const [mode, ids] of Object.entries(MUTATION_MODE_GATES)) {
    for (const id of ids) {
      assert.equal(MODES[mode].includes(id), MUTATION_GATES_ENABLED, `${mode} must follow MUTATION_GATES_ENABLED for ${id}`)
    }
  }
  for (const id of STANDALONE_GATES) {
    assert.ok(known.has(id), `standalone gate ${id} is not declared`)
    assert.ok(!scheduled.has(id), `standalone gate ${id} must not join an aggregate`)
  }
  const heldBySwitch = MUTATION_GATES_ENABLED ? [] : [...mutationGates]
  assert.deepEqual(
    [...scheduled, ...STANDALONE_GATES, ...heldBySwitch].sort(),
    [...known].sort(),
    'every declared gate is scheduled by an aggregate, declared standalone, or held by the mutation switch',
  )
  assert.deepEqual(MODES.static, ['check-repo-rules', 'check-rules-self-test', 'check-invariant-delta', 'check-typescript', 'check-plan-check'])
  assert.deepEqual(MODES.unit, ['test-unit'])
  assert.deepEqual(MODES.release, ['build', 'evidence-verify', 'release-verify', 'release-pack-check'])
  assert.ok(MODES.release.includes('evidence-verify'), 'verify belongs to the release aggregate')
  assert.ok(!MODES.heavy.includes('check-typescript'), 'check-typescript belongs to the static lane, not heavy')
  assert.ok(MODES.heavy.includes('coverage-layered'))
  assert.ok(!MODES.quick.includes('build'), 'quick stays the local inner loop')
})

test('nightly schedules visual after browser with the same build dependency as heavy', () => {
  function assertNightlyVisual(mode) {
    assert.ok(mode.includes('test-visual'), 'nightly must schedule visual')
    assert.ok(mode.indexOf('test-visual') > mode.indexOf('test-browser'), 'nightly places visual after browser')
    assert.ok(mode.indexOf('test-visual') < mode.indexOf('coverage-layered'), 'nightly places visual before layered')
  }
  assertNightlyVisual(MODES.nightly)
  assert.equal(MODES.nightly.indexOf('test-visual'), MODES.nightly.indexOf('test-browser') + 1, 'nightly places visual beside browser like heavy')
  assert.equal(MODES.heavy.indexOf('test-visual'), MODES.heavy.indexOf('test-browser') + 1, 'heavy keeps visual beside browser')
  assert.deepEqual(GATES.find((gate) => gate.id === 'test-visual').needs, ['build'], 'visual still depends on build')
  assert.equal(GATES.find((gate) => gate.id === 'test-visual').exclusive, true, 'visual must run exclusively')
  assert.throws(
    () => assertNightlyVisual(MODES.nightly.filter((id) => id !== 'test-visual')),
    /nightly must schedule visual/u,
    'dropping visual from nightly must turn the guard red',
  )
})

test('nightly runs test-unit in the aggregate, omits coverage-gaps, and keeps the dependency order', () => {
  function assertNightlyCoverage(mode, gates) {
    const byId = new Map(gates.map((gate) => [gate.id, gate]))
    assert.ok(mode.includes('test-unit'), 'nightly must schedule test-unit')
    assert.ok(!mode.includes('coverage-gaps'), 'nightly must not schedule coverage-gaps')
    assert.ok(byId.get('test-unit').needs.includes('build'), 'test-unit must depend on build')
    assert.ok(byId.get('coverage-layered').needs.includes('test-unit'), 'layered must depend on test-unit')
    assert.ok(mode.indexOf('build') < mode.indexOf('test-unit'), 'nightly places build before test-unit')
    assert.ok(mode.indexOf('test-unit') < mode.indexOf('coverage-layered'), 'nightly places test-unit before layered')
  }
  assertNightlyCoverage(MODES.nightly, GATES)
  assert.ok(MODES.heavy.includes('coverage-gaps'), 'PR heavy keeps coverage-gaps')
  assert.ok(!MODES.heavy.includes('test-unit'), 'PR heavy keeps reusing the CI unit artifact instead of scheduling test-unit')
  assert.throws(
    () => assertNightlyCoverage(MODES.nightly.filter((id) => id !== 'test-unit'), GATES),
    /nightly must schedule test-unit/u,
    'dropping test-unit from nightly must turn the guard red',
  )
  assert.throws(
    () => assertNightlyCoverage([...MODES.nightly, 'coverage-gaps'], GATES),
    /nightly must not schedule coverage-gaps/u,
    'adding coverage-gaps back to nightly must turn the guard red',
  )
  const withoutBuildDependency = GATES.map((gate) => (gate.id === 'test-unit' ? { ...gate, needs: [] } : gate))
  assert.throws(
    () => assertNightlyCoverage(MODES.nightly, withoutBuildDependency),
    /test-unit must depend on build/u,
    'a test-unit gate without its build dependency must turn the guard red',
  )
  const withoutLayeredDependency = GATES.map((gate) => (gate.id === 'coverage-layered' ? { ...gate, needs: ['test-browser'] } : gate))
  assert.throws(
    () => assertNightlyCoverage(MODES.nightly, withoutLayeredDependency),
    /layered must depend on test-unit/u,
    'a layered gate without test-unit must turn the guard red',
  )
  const outOfOrder = ['test-unit', ...MODES.nightly.filter((id) => id !== 'test-unit')]
  assert.throws(
    () => assertNightlyCoverage(outOfOrder, GATES),
    /nightly places build before test-unit/u,
    'placing test-unit before build must turn the guard red',
  )
})

test('the mutation switch schedules its gate in the on build and none in the off build', () => {
  const off = buildModes(false)
  const on = buildModes(true)
  for (const ids of Object.values(off)) {
    assert.ok(!ids.includes('test-mutation'), 'the off build schedules no mutation gate')
  }
  for (const [mode, gates] of Object.entries(MUTATION_MODE_GATES)) {
    for (const id of gates) assert.ok(on[mode].includes(id), `the on build schedules ${id} in ${mode}`)
  }
  // The full-scope run is not an aggregate in either state: the mutation
  // nightly workflow shards it and its collect job owns the floor judgment.
  for (const build of [off, on]) {
    assert.ok(!build.nightly.some((id) => id.startsWith('test-mutation')), 'nightly never schedules a mutation gate')
  }
  assert.deepEqual(mutationSwitchSelfTestCases().map((testCase) => testCase.name), [
    'switch off schedules no mutation gate',
    'switch on schedules mutation in pr, record, and heavy',
    'the committed aggregate map is the committed switch build',
    'the mutation gate declaration survives the switch',
  ])
  assert.deepEqual(mutationSwitchSelfTestFailures(), [])
  const verifySource = readFileSync(resolve(root, 'tools/verify-invariants.mjs'), 'utf8')
  assert.match(verifySource, /mutationSwitchSelfTestCases/u)
  assert.match(verifySource, /mutationSwitchSelfTestFailures/u)
  assert.match(verifySource, /label: 'mutation-switch'/u)
})

test('record is exactly the pr aggregate plus the record-only lanes', () => {
  assert.deepEqual(recordAggregateProblems(MODES.record), { missing: [], unexpected: [] })
  assert.deepEqual(MODES.record.slice(0, MODES.pr.length), [...MODES.pr], 'record starts with every pr gate in order')
  assert.ok(MODES.record.includes('coverage-layered'), 'record includes the layered coverage merge that pr runs')
  assert.equal(MODES.record.at(-1), 'evidence-compose', 'record ends at the evidence compose step')
  assert.ok(!MODES.record.includes('evidence-verify'), 'verify runs after the evidence-only commit, not inside record')
})

test('the record aggregate guard rejects a dropped pr gate and a re-added verify', () => {
  assert.deepEqual(recordAggregateProblems(MODES.record.filter((id) => id !== 'coverage-layered')).missing, ['coverage-layered'])
  assert.deepEqual(recordAggregateProblems([...MODES.record, 'evidence-verify']).unexpected, ['evidence-verify'])
})

test('the host matrix declares one gate family per role', () => {
  assert.deepEqual(HOST_ROLES, ['floor', 'latest'])
  for (const role of HOST_ROLES) {
    const gates = GATES.filter((gate) => gate.hostRole === role).map((gate) => gate.id)
    assert.deepEqual(gates, [...HOST_MATRIX_GATES[role]], `${role} host gates must match the matrix`)
    for (const gate of GATES.filter((entry) => entry.hostRole === role)) {
      assert.equal(gate.env.DSH_HOST_ROLE, role, `${gate.id} must export its role`)
      assert.equal(gate.resource, 'host', `${gate.id} must hold the host resource`)
    }
  }
  assert.ok(!MODES.pr.includes('test-host-smoke-floor'), 'pr never boots the floor host')
  assert.ok(!MODES.heavy.includes('test-e2e-floor'), 'PR heavy boots the latest host only')
  assert.ok(MODES.record.includes('test-host-smoke-floor') && MODES.record.includes('test-e2e-floor'), 'record boots both hosts')
  assert.ok(MODES.nightly.includes('test-host-smoke-floor') && MODES.nightly.includes('test-e2e-floor'), 'nightly boots both hosts')
  const mutated = {
    ...GRAPH,
    gates: GRAPH.gates.map((gate) => (gate.id === 'test-e2e-floor' ? { ...gate, env: { DSH_HOST_ROLE: 'latest' } } : gate)),
  }
  assert.throws(() => validateGraph(mutated), /gate "test-e2e-floor" hostRole floor must be exported as DSH_HOST_ROLE/u, 'the role guard must be able to go red')
})

test('host roles expand one declaration into latest and floor instances', () => {
  const byId = new Map(GATES.map((gate) => [gate.id, gate]))
  for (const latestId of ['test-host-smoke', 'test-e2e']) {
    const floorId = `${latestId}-floor`
    const latest = byId.get(latestId)
    const floor = byId.get(floorId)
    assert.deepEqual(latest.roles, ['latest', 'floor'], `${latestId} declares both roles`)
    assert.deepEqual(floor.roles, ['latest', 'floor'], `${floorId} keeps the declaration roles`)
    assert.equal(latest.hostRole, 'latest')
    assert.equal(floor.hostRole, 'floor')
    assert.deepEqual(floor.after, [latestId], `${floorId} waits for its expanded latest instance`)
    for (const field of ['command', 'args', 'needs', 'resource', 'reach', 'inputs', 'reuse', 'requiresBuild', 'timeoutMs', 'testGate', 'releaseLane']) {
      assert.deepEqual(floor[field], latest[field], `${floorId} shares ${field} with ${latestId}`)
    }
  }
  const badRole = {
    ...GRAPH,
    gates: GRAPH.gates.map((gate) => (gate.id === 'test-e2e' ? { ...gate, roles: ['latest', 'nope'] } : gate)),
  }
  assert.throws(() => validateGraph(badRole), /gate "test-e2e" roles must use floor\|latest/u, 'an unknown expanded role must turn the guard red')
  const missingHostRole = {
    ...GRAPH,
    gates: GRAPH.gates.map((gate) => (gate.id === 'test-e2e' ? { ...gate, hostRole: null } : gate)),
  }
  assert.throws(() => validateGraph(missingHostRole), /gate "test-e2e" roles require an expanded hostRole/u, 'a role declaration without its expanded instance must turn the guard red')
})

test('floor host gates pair with and wait for their latest gate', () => {
  function assertFloorPairs(gates) {
    const byId = new Map(gates.map((gate) => [gate.id, gate]))
    assert.deepEqual(Object.keys(HOST_FLOOR_COVERING_GATE), [...HOST_MATRIX_GATES.floor])
    assert.deepEqual(Object.values(HOST_FLOOR_COVERING_GATE), [...HOST_MATRIX_GATES.latest])
    for (const [floorId, latestId] of Object.entries(HOST_FLOOR_COVERING_GATE)) {
      const floor = byId.get(floorId)
      const latest = byId.get(latestId)
      assert.equal(floor.hostRole, 'floor', `${floorId} must declare the floor role`)
      assert.equal(latest.hostRole, 'latest', `${latestId} must declare the latest role`)
      assert.ok(floor.after.includes(latestId), `${floorId} must wait for ${latestId} to settle`)
    }
  }
  assertFloorPairs(GATES)
  const withoutAfter = GATES.map((gate) => (gate.id === 'test-host-smoke-floor' ? { ...gate, after: [] } : gate))
  assert.throws(
    () => assertFloorPairs(withoutAfter),
    /test-host-smoke-floor must wait for test-host-smoke/u,
    'dropping the latest ordering dependency must turn the guard red',
  )
  const swapped = GATES.map((gate) => (gate.id === 'test-e2e-floor' ? { ...gate, after: ['test-host-smoke'] } : gate))
  assert.throws(
    () => assertFloorPairs(swapped),
    /test-e2e-floor must wait for test-e2e/u,
    'pointing a floor gate at the wrong latest gate must turn the guard red',
  )
})

test('RESOURCES starts host and live at one, and release lanes cover every blocking lane', () => {
  assert.deepEqual(RESOURCES, { host: 1, live: 1 })
  const declared = new Set(GATES.map((gate) => gate.releaseLane).filter((lane) => lane !== null))
  assert.deepEqual([...declared].sort(), [...RELEASE_LANES].sort())
  assert.equal(GATES.find((gate) => gate.id === 'build').releaseLane, 'build')
  assert.equal(GATES.find((gate) => gate.id === 'test-unit').releaseLane, 'unit')
  assert.equal(GATES.find((gate) => gate.id === 'test-e2e').releaseLane, 'keyless-e2e')
  assert.equal(GATES.find((gate) => gate.id === 'test-e2e-live').releaseLane, 'live')
  assert.equal(GATES.find((gate) => gate.id === 'test-budget').releaseLane, 'budget')
})

test('fail-fast defaults on for CI aggregates and off for quick', () => {
  assert.equal(defaultFailFast('quick'), false)
  for (const mode of ['pr', 'record', 'static', 'unit', 'heavy', 'nightly', 'release']) assert.equal(defaultFailFast(mode), true)
})

test('code health waits for the selected unit gate but can run on its own', () => {
  const health = GATES.find((gate) => gate.id === 'check-code-health')
  assert.ok(health.after.includes('test-unit'))
  assert.ok(!health.needs.includes('test-unit'))
  assert.ok(selectGates(GRAPH, 'quick').gates.includes(health))
})

test('the layered gate merges the coverage lanes instead of rerunning them', () => {
  const layered = GATES.find((gate) => gate.id === 'coverage-layered')
  // Without this flag the command rebuilds `lib/` and reruns the unit and
  // browser lanes, which is exactly what a record run just reused.
  assert.equal(layered.env.DSH_COVERAGE_MERGE_ONLY, '1')
})

test('base-required gates are the change-range gates and every gate declares base', () => {
  const required = GATES.filter((gate) => gate.base === 'required').map((gate) => gate.id).sort()
  assert.deepEqual(required, ['check-code-health', 'check-invariant-delta', 'check-plan-check', 'coverage-gaps', 'test-mutation'])
  for (const gate of GATES) assert.ok(['required', 'identity-only', 'none'].includes(gate.base), `${gate.id} has an invalid base`)
  const releaseMode = MODES.release
  assert.deepEqual(releaseMode, ['build', 'evidence-verify', 'release-verify', 'release-pack-check'])
  assert.deepEqual(GATES.find((gate) => gate.id === 'evidence-verify').needs, ['build', 'evidence-compose'])
  assert.deepEqual(GATES.find((gate) => gate.id === 'release-verify').needs, ['build', 'evidence-verify'])
  assert.deepEqual(GATES.find((gate) => gate.id === 'release-pack-check').needs, ['build', 'release-verify'])
  assert.ok(!MODES.record.includes('evidence-verify'), 'verify still waits for the evidence-only commit')
})

test('every build-artifact consumer is ordered after build inside its modes', () => {
  const consumers = GATES.filter((gate) => gate.requiresBuild).map((gate) => gate.id).sort()
  assert.deepEqual(consumers, [
    'check-transcripts', 'coverage-layered', 'evidence-compose', 'evidence-verify', 'release-pack-check', 'release-verify',
    'test-browser', 'test-budget', 'test-e2e', 'test-e2e-bash', 'test-e2e-floor', 'test-e2e-live',
    'test-host-smoke', 'test-host-smoke-floor', 'test-negative-controls', 'test-reproductions', 'test-visual',
  ])
  for (const id of ['test-unit', 'coverage-gaps']) {
    assert.equal(GATES.find((gate) => gate.id === id).requiresBuild, false, `${id} does not read the build artifact`)
  }
  const withoutVerifyBuild = {
    ...GRAPH,
    gates: GRAPH.gates.map((gate) => (gate.id === 'evidence-verify' ? { ...gate, needs: ['evidence-compose'] } : gate)),
  }
  assert.throws(
    () => validateGraph(withoutVerifyBuild),
    /mode "release" schedules gate "evidence-verify" which requires the build artifact without a needs\/after path to "build" in the mode/u,
    'removing verify\'s build dependency must turn the guard red',
  )
  const withoutReleaseVerifyBuild = {
    ...GRAPH,
    gates: GRAPH.gates.map((gate) => (gate.id === 'release-verify' ? { ...gate, needs: ['evidence-verify'] } : gate)),
  }
  assert.doesNotThrow(
    () => validateGraph(withoutReleaseVerifyBuild),
    'an indirect path through verify still orders release-verify after build',
  )
})

test('the plan-named scheduling shape survives: budget alone, live on its own resource, outputs at the end', () => {
  const budget = GATES.find((gate) => gate.id === 'test-budget')
  assert.equal(budget.exclusive, true)
  assert.equal(budget.resource, 'host')
  assert.equal(GATES.find((gate) => gate.id === 'test-e2e-live').resource, 'live')
  assert.equal(GATES.find((gate) => gate.id === 'test-negative-controls').shards, 2)
  assert.equal(GATES.find((gate) => gate.id === 'evidence-verify').needs.includes('evidence-compose'), true)
  assert.equal(GATES.find((gate) => gate.id === 'evidence-compose').needs.includes('release-build'), true)
  assert.equal(GATES.find((gate) => gate.id === 'release-build').exclusive, false)
  assert.equal(GATES.find((gate) => gate.id === 'coverage-gaps').allowFailure, true)
  assert.equal(GATES.find((gate) => gate.id === 'test-e2e-bash').allowFailure, true)
})

test('observation gates wait for the input they read', () => {
  assert.deepEqual(GATES.find((gate) => gate.id === 'coverage-gaps').after, ['test-unit', 'test-browser', 'coverage-layered'])
  assert.deepEqual(GATES.find((gate) => gate.id === 'test-e2e-bash').needs, ['build'])
})

test('the graph counterexamples stay wired into check:rules-self-test through the shared validator', () => {
  const cases = graphSelfTestCases()
  assert.deepEqual(cases.map((testCase) => testCase.name), [
    'misspelled dependency name',
    'dependency cycle',
    'unknown resource',
    'test gate with retries',
    'reusable gate without inputs',
    'exclusive gate marked reusable',
    'input glob escaping the repository',
    'unknown reuse policy',
    'unknown base requirement',
    'non-boolean requiresBuild',
    'build consumer without a mode-local build dependency',
    'non-positive gate timeout',
    'non-positive cleanup budget',
    'unknown summary kind',
    'timeout plus cleanup grace beyond the job limit',
    'introduced complexity makes the local code-health gate red',
    'missing measured coverage degrades the local code-health gate to a warning',
  ])
  const verifySource = readFileSync(resolve(root, 'tools/verify-invariants.mjs'), 'utf8')
  assert.match(verifySource, /graphSelfTestCases/u)
  assert.match(verifySource, /graphSelfTestFailures/u)
  assert.match(verifySource, /label: 'gate-graph'/u)
  for (const testCase of cases) {
    if (typeof testCase.check === 'function') {
      assert.equal(testCase.check(), true, testCase.name)
      continue
    }
    const graph = syntheticGateGraph()
    testCase.mutate(graph)
    assert.throws(() => validateGraph(graph), testCase.pattern, testCase.name)
  }
})
