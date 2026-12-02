import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { BROWSER_SCENARIO_RUNNERS } from './scenarios.mjs'
import { BROWSER_FAULTS } from './faults.mjs'
import { browserManifestProblems, scenarioCheckLedger } from './support/checks.mjs'

/**
 * The browser manifest, registry, and fault registry name the same evidence.
 *
 * The lane repeats this contract at startup; this test catches drift in the
 * ordinary test run, before a PR needs a real host and Chromium.
 */
const root = new URL('../../', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('tests/browser/manifest.json', root), 'utf8'))
const ledger = scenarioCheckLedger({
  scenarios: manifest.scenarios,
  readText: (rel) => readFileSync(new URL(rel, root), 'utf8'),
})

test('the manifest is structurally valid and declares every check', () => {
  assert.deepEqual(browserManifestProblems(manifest, ledger.ledger), [])
  assert.deepEqual(ledger.problems, [])
})

test('the manifest and the executable registry name the same scenarios', () => {
  const manifestIds = manifest.scenarios.map((scenario) => scenario.id).sort()
  assert.deepEqual([...BROWSER_SCENARIO_RUNNERS.keys()].sort(), manifestIds)
})

test('every browser fault names a manifest scenario and one of its declared checks', () => {
  const byId = new Map(manifest.scenarios.map((scenario) => [scenario.id, scenario]))
  for (const fault of BROWSER_FAULTS.values()) {
    const scenario = byId.get(fault.scenario)
    assert.ok(scenario !== undefined, `${fault.id}: unknown scenario ${fault.scenario}`)
    const names = ledger.ledger.get(fault.scenario).names
    assert.equal(names.get(fault.check) ?? 0, 1, `${fault.id}: ${fault.check} must be declared exactly once`)
    assert.equal(typeof fault.configure, 'function', `${fault.id}: needs a page fault`)
  }
})
