import { once } from 'node:events'
import { createConnection } from 'node:net'
import { connectLiveRunner, prepareLiveEndpoint } from '../../scripts/lib/live-runner.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withoutLaneEnvironment } from '../../scripts/lib/lane-environment.mjs'

/**
 * The live lane's strict preflight.
 *
 * A missing provider identity is a preflight failure, never a skip: a green
 * exit code without a real provider would turn "not run" into evidence. The
 * test stops before any host boots, so it spends no provider budget.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

/**
 * Run the live lane with an explicit environment.
 *
 * @param {Record<string, string>} overrides Environment values.
 * @returns {{ status: number | null, output: string }} Exit status and combined output.
 */
function runLive(overrides) {
  const result = spawnSync('node', ['scripts/lanes/e2e.mjs', '--mode', 'live'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    env: withoutLaneEnvironment(process.env, {
      DEEPSEEK_API_KEY: '',
      DEEPSEEK_MODE: '',
      DEEPSEEK_MODE_LEVEL: '',
      ...overrides,
    }),
  })
  return { status: result.status, output: `${result.stdout}\n${result.stderr}` }
}

test('the live lane fails without a provider key instead of skipping', () => {
  const { status, output } = runLive({})
  assert.equal(status, 1)
  assert.match(output, /live-model scenarios need DEEPSEEK_API_KEY/)
  assert.doesNotMatch(output, /SKIP test-e2e/)
})

test('the live lane fails without the declared model identity', () => {
  const { status, output } = runLive({ DEEPSEEK_API_KEY: 'test-key' })
  assert.equal(status, 1)
  assert.match(output, /live-model scenarios need DEEPSEEK_MODE and DEEPSEEK_MODE_LEVEL/)
})

test('every live scenario declares its evaluation identity', () => {
  const manifest = JSON.parse(readFileSync(resolve(root, 'tests/e2e/manifest.json'), 'utf8'))
  const live = manifest.scenarios.filter((scenario) => scenario.mode === 'live-model')
  assert.ok(live.length >= 1)
  for (const scenario of live) {
    const evaluation = scenario.evaluation
    assert.ok(evaluation !== undefined, `${scenario.id} needs evaluation metadata`)
    assert.ok(Number.isSafeInteger(evaluation.trials) && evaluation.trials >= 1, `${scenario.id} trials`)
    assert.ok(evaluation.minPassRate > 0 && evaluation.minPassRate <= 1, `${scenario.id} minPassRate`)
    assert.equal(typeof evaluation.modelEnv, 'string')
    assert.equal(typeof evaluation.effortEnv, 'string')
    assert.ok(Number.isSafeInteger(evaluation.turnBudgetMs) && evaluation.turnBudgetMs > 0)
    assert.match(evaluation.promptVersion.source, /snapshots\.json$/)
    assert.match(evaluation.toolVersion.constant, /^[A-Z_]+$/)
  }
})

test('a rejected peer cannot consume the live runner handshake', async (t) => {
  const controller = new AbortController()
  const endpoint = await prepareLiveEndpoint(controller.signal)
  t.after(() => endpoint.close())
  const path = endpoint.environment.DSH_LIVE_RUNNER_SOCKET
  const invalid = createConnection(path)
  await once(invalid, 'connect')
  const closed = once(invalid, 'close')
  invalid.write('x'.repeat(257))
  await closed
  const env = { ...endpoint.environment, DSH_GATE_ID: 'test-e2e-live' }
  const lane = await connectLiveRunner(controller.signal, () => controller.abort(), env)
  assert.equal(env.DSH_LIVE_RUNNER_ATTEMPT, undefined)
  assert.equal(env.DSH_LIVE_RUNNER_SOCKET, undefined)
  await lane.finish()
  await endpoint.waitForEnd()
  assert.equal(endpoint.completed, true)
  await endpoint.close()
  assert.equal(existsSync(path), false)
})

test('an incomplete live runner configuration fails before connecting', async () => {
  const controller = new AbortController()
  const env = { DSH_GATE_ID: 'test-e2e-live' }
  await assert.rejects(connectLiveRunner(controller.signal, () => controller.abort(), env), /connection interrupted/)
})
