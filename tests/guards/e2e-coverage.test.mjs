import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  collectSurfaceKeys,
  e2eManifestProblems,
  WORK_ITEM_STORE_ONLY_STATUSES,
} from '../../tools/e2e-coverage.mjs'
import { SCENARIOS } from '../../tests/e2e/scenarios/index.mjs'
import { createTurnLedger, summarizeTurns } from '../../scripts/lib/turns.mjs'
import {
  LIVE_SCENARIO_SETUP_MS,
  LIVE_TURN_OBSERVATION_MS,
  LIVE_TURN_TIMEOUT_MS,
  liveScenarioTimeout,
  scenarioTimeoutOf,
} from '../../scripts/lib/lane-timeouts.mjs'
import { hostSupport, parseHostVersion } from '../../scripts/lib/versions.mjs'

/**
 * The E2E catalog is two homes that must agree: the manifest declares what the
 * suite runs and covers, and the live public surface says what exists. This test
 * proves the real repository agrees, that each scenario file exports the
 * manifest's id and mode, and that the checker's negatives really fail.
 */

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const manifestDir = resolve(root, 'tests/e2e')
const manifest = JSON.parse(readFileSync(resolve(manifestDir, 'manifest.json'), 'utf8'))
const debt = JSON.parse(readFileSync(resolve(manifestDir, 'coverage-debt.json'), 'utf8'))
const packageVersion = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).version
const environments = JSON.parse(readFileSync(resolve(root, 'tests/acceptance/environments.json'), 'utf8'))

const SURFACE_KEYS = ['preset:p', 'route:/x GET', 'tool:a', 'topic-status:active']
const SYNTHETIC_ENVIRONMENTS = { environments: [{ id: 'default', fidelity: 'default' }] }
const SCENARIO = {
  id: 's1',
  mode: 'keyless',
  env: 'default',
  summary: 'fixture',
  covers: [...SURFACE_KEYS],
}
const BASE_MANIFEST = {
  formatVersion: 1,
  pluginVersion: '1.0.0',
  host: { tested: ['1.0.0'], compatibleMajorMinor: '1.0' },
  scenarios: [SCENARIO],
}

/** Evaluate one synthetic catalog; every scenario file exists. */
function problems(overrides = {}) {
  return e2eManifestProblems({
    packageVersion: '1.0.0',
    manifest: BASE_MANIFEST,
    debt: { entries: [] },
    surfaceKeys: SURFACE_KEYS,
    environments: SYNTHETIC_ENVIRONMENTS,
    ...overrides,
  })
}

test('the matrix excludes only store-only work-item states', async () => {
  const schema = await import('../../src/store/schema.ts')
  assert.deepEqual(WORK_ITEM_STORE_ONLY_STATUSES, ['abandoned'])
  for (const status of WORK_ITEM_STORE_ONLY_STATUSES) assert.ok(schema.WORK_ITEM_STATUSES.includes(status))
  const surfaceKeys = await collectSurfaceKeys()
  for (const status of schema.WORK_ITEM_STATUSES) {
    assert.equal(
      surfaceKeys.includes(`work-item-status:${status}`),
      !WORK_ITEM_STORE_ONLY_STATUSES.includes(status),
      `matrix membership for ${status}`,
    )
  }
})

test('the live repository catalog is green against the derived public surface', async () => {
  const surfaceKeys = await collectSurfaceKeys()
  assert.equal(new Set(surfaceKeys).size, surfaceKeys.length, 'surface keys must be unique')
  assert.deepEqual(
    e2eManifestProblems({
      packageVersion,
      manifest,
      debt,
      surfaceKeys,
      environments,
    }),
    [],
  )
  assert.equal(hostSupport(manifest.host, '0.4.0-rc.1').tested, true)
})

test('every manifest scenario id resolves to the same static module', () => {
  const manifestIds = new Set(manifest.scenarios.map((scenario) => scenario.id))
  for (const entry of manifest.scenarios) {
    const module = SCENARIOS.get(entry.id)
    assert.ok(module !== undefined, `${entry.id} has a module`)
    assert.equal(module.id, entry.id, `${entry.id} module id`)
    assert.equal(typeof module.run, 'function', `${entry.id} run function`)
  }
  for (const id of SCENARIOS.keys()) assert.ok(manifestIds.has(id), `${id} is declared in the manifest`)
})

test('the V5 journey scenarios are keyless default evidence for their journeys', () => {
  const expected = new Map([
    ['route-delivery', ['J-ROUTE']],
    ['review-abort', ['J-WORK-ITEM']],
  ])
  for (const [id, journeys] of expected) {
    const scenario = manifest.scenarios.find((entry) => entry.id === id)
    assert.ok(scenario !== undefined, `${id} is declared in the manifest`)
    assert.equal(scenario.mode, 'keyless', `${id} runs keyless`)
    assert.equal(scenario.env, 'default', `${id} runs in the default environment`)
    assert.deepEqual(scenario.journeys, journeys, `${id} names its journey`)
    assert.ok(scenario.covers.length > 0, `${id} covers a public surface key`)
  }
})

test('a live scenario budget grows with its model turns', () => {
  assert.equal(
    liveScenarioTimeout(2),
    2 * (LIVE_TURN_TIMEOUT_MS + LIVE_TURN_OBSERVATION_MS) + LIVE_SCENARIO_SETUP_MS,
  )
  assert.ok(liveScenarioTimeout(7) > liveScenarioTimeout(2) + 300_000, 'more turns need a larger budget')
  assert.throws(() => liveScenarioTimeout(0), /positive integer/)
  assert.equal(scenarioTimeoutOf({ id: 'keyless' }, 300_000), 300_000)
  assert.equal(scenarioTimeoutOf({ id: 'live', timeoutMs: liveScenarioTimeout(7) }, 300_000), liveScenarioTimeout(7))
  assert.throws(() => scenarioTimeoutOf({ id: 'bad', timeoutMs: 0 }, 300_000), /positive integer/)
})

test('a failed live turn skips only its dependants and keeps independent turns running', async () => {
  const ledger = createTurnLedger()
  const ran = []
  assert.equal(await ledger.run('init', {}, async () => { ran.push('init'); return 1 }), 1)
  assert.equal(await ledger.run('register', { dependsOn: ['init'] }, async () => { throw new Error('model stalled') }), undefined)
  assert.equal(await ledger.run('dependent', { dependsOn: ['register'] }, async () => { ran.push('dependent'); return 2 }), undefined)
  assert.equal(await ledger.run('independent', {}, async () => { ran.push('independent'); return 3 }), 3)
  assert.deepEqual(ran, ['init', 'independent'])
  const stats = ledger.stats()
  assert.deepEqual(
    { passed: stats.passed, failed: stats.failed, skipped: stats.skipped, attempted: stats.attempted },
    { passed: 2, failed: 1, skipped: 1, attempted: 3 },
  )
  assert.equal(stats.rate, 2 / 3)
  assert.equal(stats.turns.find((turn) => turn.name === 'register').reason, 'model stalled')
  assert.match(stats.turns.find((turn) => turn.name === 'dependent').reason, /failed dependency "register"/)
})

test('a skipped turn is never counted as passed', () => {
  assert.deepEqual(summarizeTurns([{ status: 'skipped' }]), { passed: 0, failed: 0, skipped: 1, attempted: 0, rate: null })
  assert.deepEqual(summarizeTurns([{ status: 'passed' }, { status: 'skipped' }]), { passed: 1, failed: 0, skipped: 1, attempted: 1, rate: 1 })
})

test('the live scenarios declare their own per-turn budget', () => {
  for (const id of ['live-route-unrelated', 'live-master-claims', 'live-artifact-reply']) {
    const scenario = SCENARIOS.get(id)
    assert.ok(scenario !== undefined, `${id} is registered`)
    assert.ok(Number.isSafeInteger(scenario.timeoutMs) && scenario.timeoutMs > 0, `${id} declares timeoutMs`)
  }
  assert.equal(SCENARIOS.get('artifact-chain').timeoutMs, undefined, 'a keyless scenario keeps the flat budget')
})

test('the manifest covers the complete public tool and route surface', async () => {
  const surfaceKeys = await collectSurfaceKeys()
  const keyless = new Set(manifest.scenarios
    .filter((scenario) => scenario.mode === 'keyless')
    .flatMap((scenario) => scenario.covers))
  const uncovered = surfaceKeys.filter((key) => !keyless.has(key))
  const debtKeys = new Set(debt.entries.map((entry) => entry.key))
  assert.deepEqual(uncovered.filter((key) => !debtKeys.has(key)), [], 'every uncovered key needs reviewed debt')
  for (const key of debtKeys) assert.ok(surfaceKeys.includes(key), `debt ${key} names a live surface`)
})

test('the checker rejects a version mismatch', () => {
  assert.ok(problems({ packageVersion: '2.0.0' }).some((problem) => problem.includes('does not match package.json')))
})

test('the checker rejects an uncovered surface key', () => {
  assert.ok(problems({ surfaceKeys: [...SURFACE_KEYS, 'tool:new'] })
    .some((problem) => problem.includes('tool:new') && problem.includes('no keyless scenario')))
})

test('a live-model scenario does not satisfy keyless coverage', () => {
  const cases = problems({
    manifest: { ...BASE_MANIFEST, scenarios: [{ ...SCENARIO, mode: 'live-model', covers: ['tool:new'] }] },
    surfaceKeys: [...SURFACE_KEYS, 'tool:new'],
  })
  assert.ok(cases.some((problem) => problem.includes('public key has no keyless scenario') && problem.includes('tool:new')))
})

test('a covered or unknown debt entry is stale', () => {
  const covered = problems({ debt: { entries: [{ key: 'tool:a', reason: 'r', exitCondition: 'e' }] } })
  assert.ok(covered.some((problem) => problem.includes('already covered')))
  const unknown = problems({ debt: { entries: [{ key: 'tool:gone', reason: 'r', exitCondition: 'e' }] } })
  assert.ok(unknown.some((problem) => problem.includes('no live public surface')))
})

test('debt validation reports duplicate keys and missing fields before uncovered surfaces', () => {
  const entries = [{ key: 'tool:debt', reason: 'r', exitCondition: 'e' }, { key: 'tool:debt' }]
  assert.deepEqual(problems({ debt: { entries }, surfaceKeys: [...SURFACE_KEYS, 'tool:debt', 'tool:new'] }), [
    'coverage-debt.entries[1].key repeats tool:debt',
    'coverage-debt.entries[1].reason must be a non-empty string',
    'coverage-debt.entries[1].exitCondition must be a non-empty string',
    'public key has no keyless scenario and no reviewed debt entry: tool:new',
  ])
})

test('an unregistered scenario env is red', () => {
  const unregistered = problems({ manifest: { ...BASE_MANIFEST, scenarios: [{ ...SCENARIO, env: 'elsewhere' }] } })
  assert.ok(unregistered.some((problem) => problem.includes('env elsewhere is not registered')))
  const missing = { ...SCENARIO }
  delete missing.env
  assert.ok(problems({ manifest: { ...BASE_MANIFEST, scenarios: [missing] } })
    .some((problem) => problem.includes('.env must name a registered environment')))
})

test('an unknown cover is red', () => {
  const unknown = problems({ manifest: { ...BASE_MANIFEST, scenarios: [{ ...SCENARIO, covers: ['tool:gone'] }] } })
  assert.ok(unknown.some((problem) => problem.includes('unknown public key')))
})

test('host support accepts the tested patch and rejects another minor line', () => {
  const host = { tested: ['0.2.1-rc.2'], compatibleMajorMinor: '0.2' }
  assert.deepEqual(parseHostVersion('0.2.1-rc.2'), { major: 0, minor: 2, patch: 1, prerelease: ['rc', '2'], text: '0.2.1-rc.2' })
  assert.equal(hostSupport(host, '0.2.1-rc.2').supported, true)
  assert.equal(hostSupport(host, '0.2.1-rc.2').tested, true)
  assert.equal(hostSupport(host, '0.2.9').supported, true)
  assert.equal(hostSupport(host, '0.2.9').tested, false)
  assert.equal(hostSupport(host, '0.3.0').supported, false)
  assert.equal(hostSupport(host, 'unknown').supported, false)
  assert.equal(hostSupport(host, '0.4.0-rc.1').supported, false)
})

test('the catalog admits only the exact additional host and tracks verification separately', () => {
  const version = '0.4.0-rc.1'
  const host = { ...manifest.host, tested: ['0.2.1-rc.2'] }
  assert.equal(hostSupport(host, version).supported, true)
  assert.equal(hostSupport(host, version).tested, false)
  assert.equal(hostSupport({ ...host, tested: [...host.tested, version] }, version).tested, true)
  assert.equal(hostSupport(host, '0.2.1-rc.2').tested, true)
  assert.equal(hostSupport(host, '0.2.9').supported, true)
  for (const other of ['0.3.0', '0.4.0-rc.2', '0.4.0', '0.4.0-rc.1+build', '0.5.0', 'unknown']) {
    assert.equal(hostSupport(host, other).supported, false, other)
  }
})

test('host support rejects non-array exact versions even when a string contains the requested version', () => {
  for (const compatibleVersions of ['0.4.0-rc.1', null, { version: '0.4.0' }]) {
    const host = { ...manifest.host, compatibleVersions }
    for (const version of ['0.4.0', host.tested[0]]) {
      const support = hostSupport(host, version)
      assert.equal(support.supported, false)
      assert.equal(support.tested, false)
      assert.match(support.reason, /compatibleVersions must be an array/u)
    }
  }
})

test('the manifest guard rejects invalid exact host lists and unsupported tested versions', () => {
  const host = BASE_MANIFEST.host
  for (const compatibleVersions of ['0.4.0-rc.1', [], [null], ['invalid'], ['0.4.0-rc..1'], ['0.4.0', '0.4.0']]) {
    const invalid = { ...BASE_MANIFEST, host: { ...host, compatibleVersions } }
    assert.match(problems({ manifest: invalid }).join('\n'), /compatibleVersions/u)
  }
  const invalid = { ...BASE_MANIFEST, host: { ...host, tested: ['0.3.0'] } }
  assert.match(problems({ manifest: invalid }).join('\n'), /host\.tested/u)
})

test('the manifest rejects whitespace around tested versions', () => {
  const host = manifest.host
  for (const version of [' 0.2.1-rc.2', '0.2.1-rc.2 ', ' 0.2.1-rc.2 ']) {
    const invalid = { ...BASE_MANIFEST, host: { ...host, tested: [version] } }
    assert.match(problems({ manifest: invalid }).join('\n'), /host\.tested/u, JSON.stringify(version))
  }
})
