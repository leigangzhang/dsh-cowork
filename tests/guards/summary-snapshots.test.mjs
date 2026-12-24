import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GRAPH } from '../../tools/gates/modes.mjs'
import { renderModeSummary } from '../../scripts/lib/job-summary.mjs'
import { renderBaseRecheckSummary } from '../../scripts/ci/base-recheck.mjs'
import { renderScopeSummary } from '../../scripts/ci/classify-change.mjs'
import { renderHeavyNightlySummary } from '../../scripts/ci/heavy-nightly-summary.mjs'
import { renderHeavySummary } from '../../scripts/ci/heavy-summary.mjs'
import {
  renderMutationCollectSummary,
  renderMutationPlanSummary,
  renderMutationShardSummary,
} from '../../scripts/ci/mutation-nightly-summary.mjs'
import { renderPrGateSummary } from '../../scripts/ci/require-jobs.mjs'
import { issueBody } from '../../scripts/ci/nightly-issue-render.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const dir = join(root, 'tests/fixtures/summary-snapshots')
const json = (name) => JSON.parse(readFileSync(join(dir, name), 'utf8'))
const snapshot = (name) => readFileSync(join(dir, name), 'utf8')

/** Compare one rendered document byte-for-byte with its golden snapshot. */
function assertSnapshot(actual, file) {
  assert.equal(actual, snapshot(file), `${file} differs from the golden snapshot`)
}

test('fixture-ledger gate summaries keep byte-identical output', () => {
  const ledger = json('ledger-static.json')
  assertSnapshot(renderModeSummary({
    mode: 'static',
    ledger,
    graph: GRAPH,
    invariantDelta: json('invariant-delta.json'),
    event: 'pull_request',
  }), 'static-summary.txt')
  assertSnapshot(renderModeSummary({
    mode: 'unit',
    ledger: { ...ledger, mode: 'unit' },
    graph: GRAPH,
    fragments: json('unit-fragments.json'),
    environment: json('unit-env.json'),
  }), 'unit-summary.txt')
})

test('fixture CI job summaries keep byte-identical output', () => {
  assertSnapshot(renderScopeSummary(json('scope-input.json')), 'scope-summary.txt')
  assertSnapshot(renderPrGateSummary(json('pr-gate-input.json')), 'pr-gate-summary.txt')
  assertSnapshot(renderBaseRecheckSummary(json('base-recheck-input.json')), 'base-recheck-summary.txt')
  assertSnapshot(renderHeavySummary(json('heavy-input.json')), 'heavy-summary.txt')
  assertSnapshot(renderHeavyNightlySummary(json('heavy-nightly-input.json')), 'heavy-nightly-summary.txt')
  assertSnapshot(renderMutationPlanSummary(json('mutation-plan-input.json')), 'mutation-plan-summary.txt')
  assertSnapshot(renderMutationShardSummary(json('mutation-shard-input.json')), 'mutation-shard-summary.txt')
  assertSnapshot(renderMutationCollectSummary(json('mutation-collect-input.json')), 'mutation-collect-summary.txt')
})

test('fixture nightly issue bodies keep byte-identical output', () => {
  assertSnapshot(issueBody(json('issue-heavy-input.json')), 'issue-heavy.txt')
  assertSnapshot(issueBody(json('issue-mutation-input.json')), 'issue-mutation.txt')
})
