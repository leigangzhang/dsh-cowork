/**
 * Mode composition: base gate sets, the aggregates they compose into, and the
 * graph object the validator and scheduler consume.
 *
 * `graph.mjs` owns each gate's declaration; this module owns which gates an
 * aggregate runs. A mode is always the union of named base sets — no mode
 * hand-lists gate ids — and `MUTATION_GATES_ENABLED` removes the mutation gates
 * from the modes that include them when it is off. `defaultFailFast` owns the
 * mode-level fail-fast default.
 */

import {
  GATES,
  MUTATION_GATES_ENABLED,
  RELEASE_GATES,
  RELEASE_LANES,
  RESOURCES,
  mutationGatesFor,
} from './graph.mjs'

/**
 * The base gate sets every mode composes from.
 *
 * Each gate belongs to exactly one base set or the release-dedicated set; no
 * mode hand-lists gate ids. A mode expression is the union of named sets, with
 * the order below serving as the scheduling preference order. `change` holds the diff-dependent gates, `floor`
 * holds the expanded floor host instances, `observe` holds the observation
 * gates, and `evidence` holds the record-only lanes; `evidence-verify` belongs to the
 * release-dedicated set because R1 runs it after the evidence-only commit.
 */
export const BASE_SETS = Object.freeze({
  static: Object.freeze(['check-repo-rules', 'check-rules-self-test', 'check-invariant-delta', 'check-typescript', 'check-plan-check']),
  health: Object.freeze(['check-code-health']),
  unit: Object.freeze(['test-unit']),
  host: Object.freeze(['build', 'test-host-smoke', 'test-e2e', 'check-transcripts']),
  ui: Object.freeze(['test-browser', 'test-visual', 'coverage-layered']),
  change: Object.freeze(['test-mutation', 'coverage-gaps']),
  floor: Object.freeze(['test-host-smoke-floor', 'test-e2e-floor']),
  observe: Object.freeze(['test-e2e-bash']),
  evidence: Object.freeze(['test-negative-controls', 'test-reproductions', 'test-e2e-live', 'test-budget', 'release-build', 'evidence-compose']),
})

/** The base sets every `pr`-composed mode starts from. */
const PR_BASE_SETS = Object.freeze(['static', 'health', 'unit', 'host', 'ui', 'change'])

/**
 * The base-set names each mode composes, in scheduling preference order.
 *
 * `nightly` lists `host` before `unit` so `build` starts before
 * `test-unit`; `release` is the one explicit expression because its first
 * gate is `build` and the rest is the release-dedicated set. `record` repeats
 * the `pr` sets so it keeps `pr` as an ordered prefix and still ends at
 * `evidence-compose`.
 */
const MODE_COMPOSITIONS = Object.freeze({
  quick: Object.freeze(['static', 'health']),
  pr: PR_BASE_SETS,
  record: Object.freeze([...PR_BASE_SETS, 'floor', 'evidence']),
  static: Object.freeze(['static']),
  unit: Object.freeze(['unit']),
  release: Object.freeze([]),
  // The nightly backstop owns the host matrix (PLAN-V0.4 §7 E10): static plus
  // the unit, latest host, ui, floor host, and observation sets. `nightly`
  // omits `change` because mutation-nightly.yml owns mutation and the checkout
  // pins `origin/main` to the tested commit itself, so `coverage-gaps` would
  // have an empty changed-line list.
  heavy: Object.freeze(['host', 'ui', 'change', 'observe']),
  nightly: Object.freeze(['static', 'host', 'unit', 'ui', 'floor', 'observe']),
})

/** Compose one mode from its declared base sets for a mutation-switch state. */
function composeMode(mode, enabled) {
  if (mode === 'release') return ['build', ...RELEASE_GATES]
  const ids = []
  for (const setName of MODE_COMPOSITIONS[mode]) {
    const set = BASE_SETS[setName]
    if (set === undefined) throw new Error(`mode "${mode}" references unknown base set "${setName}"`)
    for (const id of set) if (!ids.includes(id)) ids.push(id)
  }
  const switched = new Set(enabled ? [] : mutationGatesFor(mode, true))
  return ids.filter((id) => !switched.has(id))
}

/**
 * The aggregate map for one mutation-switch state.
 *
 * `MODES` uses the committed constant; tests and `--dry-run` build the other
 * state from the same compositions, so flipping `MUTATION_GATES_ENABLED` needs
 * no mode edit.
 *
 * @param {boolean} [enabled] Mutation switch state.
 * @returns {Record<string, readonly string[]>} Aggregate name to gate ids.
 */
export function buildModes(enabled = MUTATION_GATES_ENABLED) {
  return Object.freeze(Object.fromEntries(
    Object.keys(MODE_COMPOSITIONS).map((mode) => [mode, Object.freeze(composeMode(mode, enabled))]),
  ))
}

/**
 * Aggregate name to the gate ids it runs, in scheduling preference order.
 *
 * A mode may name a gate whose `needs` reference gates outside that mode (for
 * example `unit` runs `test-unit`, whose `build` dependency is not part of
 * that mode); the runner treats an upstream that is not part of the run as
 * satisfied instead of skipping the downstream gate.
 *
 * `record` runs the whole `pr` aggregate, including `coverage-layered`, plus its floor
 * and evidence sets, and ends at `evidence-compose`; `evidence-verify` runs in `release` after
 * the evidence-only commit, not inside `record`. `change` gates are filtered
 * out by the switch when it is off (`MUTATION_GATES_ENABLED`), so the lists
 * here carry the on shape.
 */
export const MODES = buildModes()

/** The one object `validateGraph` and the runner consume. */
export const GRAPH = Object.freeze({
  gates: GATES,
  modes: MODES,
  resources: RESOURCES,
  releaseLanes: RELEASE_LANES,
})

/**
 * Whether a mode enables fail-fast unless the caller overrides it.
 *
 * `quick` is the local inner loop, where one failing gate is information, not a
 * reason to abandon the others; every aggregate that reports to CI keeps it on.
 *
 * @param {string} mode Aggregate name.
 * @returns {boolean} True when a blocking failure stops the run.
 */
export function defaultFailFast(mode) {
  return mode !== 'quick'
}
