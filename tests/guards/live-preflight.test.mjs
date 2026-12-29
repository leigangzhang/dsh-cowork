import { once } from 'node:events'
import { createConnection } from 'node:net'
import { connectLiveRunner, prepareLiveEndpoint } from '../../scripts/lib/live-runner.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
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

async function rawLivePeer(t) {
  const endpoint = await prepareLiveEndpoint(new AbortController().signal)
  t.after(() => endpoint.close())
  const { DSH_LIVE_RUNNER_SOCKET: path, DSH_LIVE_RUNNER_ATTEMPT: attempt } = endpoint.environment
  const socket = createConnection(path)
  t.after(() => socket.destroy())
  const frame = type => `1 ${attempt} ${type}\n`
  await once(socket, 'connect')
  for (const type of ['HELLO', 'READY']) {
    socket.write(frame(type))
    await once(socket, 'data')
  }
  return { endpoint, socket, frame }
}

test('a live peer cannot acknowledge completion before receiving confirmation', async t => {
  const { endpoint, socket, frame } = await rawLivePeer(t)
  const closed = once(socket, 'close')
  socket.resume()
  socket.end(frame('DONE') + frame('RECEIVED'))
  await closed
  assert.equal(endpoint.completed, false)
})

test('live completion verifies a split receipt and refuses duplicate or stale receipts', async t => {
  for (const mode of ['split', 'duplicate', 'stale', 'truncated', 'missing']) {
    const { endpoint, socket, frame } = await rawLivePeer(t)
    socket.write(frame('DONE'))
    const [data] = await once(socket, 'data')
    const receipt = data.toString().trim().split(' ').at(-1)
    const response = frame(`RECEIVED ${receipt}`)
    const closed = once(socket, 'close')
    if (mode === 'split') {
      socket.write(response.slice(0, 5))
      socket.end(response.slice(5))
    } else if (mode === 'duplicate') socket.end(response + response)
    else if (mode === 'stale') socket.end(frame('RECEIVED 00000000-0000-0000-0000-000000000000'))
    else if (mode === 'truncated') socket.end(response.slice(0, -1))
    else socket.end()
    await closed
    assert.equal(endpoint.completed, mode === 'split', mode)
    await endpoint.close()
  }
})

test('a blocked authentication and proxy close cannot delay live host termination', { timeout: 25_000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'live-auth-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const session = pathToFileURL(resolve(root, 'scripts/lib/dsh-host-session.mjs')).href
  const protocol = pathToFileURL(resolve(root, 'scripts/lib/live-runner.mjs')).href
  const endpoint = await prepareLiveEndpoint(new AbortController().signal)
  t.after(() => endpoint.close())
  await mkdir(join(cwd, 'lib'))
  for (const file of ['lib/index.js', 'lib/client.js']) await writeFile(join(cwd, file), '')
  await writeFile(join(cwd, 'package.json'), JSON.stringify({
    name: 'fixture', version: '0.0.0', private: true, engines: { dsh: '>=0.2.1-rc.2' },
  }))
  await writeFile(join(cwd, 'host.mjs'), `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
if (process.argv.includes('--version')) { console.log('0.2.1-rc.2'); process.exit(0) }
if (process.argv.includes('--dump-config') || process.argv.includes('plugin')) process.exit(0)
appendFileSync(process.env.EVENTS, process.pid + '\\n')
process.on('SIGTERM', () => appendFileSync(process.env.EVENTS, 'TERM\\n'))
setTimeout(() => process.exit(2), 15_000)
console.log('dsh web: http://127.0.0.1:1/fixture')
`, { mode: 0o755 })
  await writeFile(join(cwd, 'lane.mjs'), `
import { resolve } from 'node:path'
import { appendFileSync } from 'node:fs'
import { installSignalCleanup, startDshHost } from '${session}'
import { connectLiveRunner } from '${protocol}'
const control = new AbortController()
const signal = control.signal
const cancel = () => control.abort()
installSignalCleanup(() => {
  appendFileSync('events', 'proxy-close\\n')
  return new Promise(() => {})
}, { signal, onCancel: cancel })
globalThis.fetch = () => {
  process.send('auth')
  return new Promise(() => {})
}
await connectLiveRunner(signal, cancel)
await startDshHost({
  signal, packageRoot: process.cwd(), cwd: process.cwd(), patchRepoPath: process.cwd(),
  env: { DSH_BIN: resolve('host.mjs'), DSH_BIN_LATEST: '', DSH_BIN_FLOOR: '', EVENTS: resolve('events') },
})
`)
  const child = spawn(process.execPath, ['lane.mjs'], {
    cwd, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: withoutLaneEnvironment(process.env, { ...endpoint.environment, DSH_GATE_ID: 'test-e2e-live', HOME: cwd, npm_config_offline: 'true' }),
  })
  const exited = once(child, 'exit')
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })
  const [event] = await Promise.race([once(child, 'message'), exited])
  assert.equal(event, 'auth')
  await endpoint.close()
  const [code] = await exited
  const [pid, ...events] = readFileSync(join(cwd, 'events'), 'utf8').trim().split('\n')
  assert.equal(code, 1)
  assert.deepEqual(events, ['proxy-close', 'TERM'])
  assert.throws(() => process.kill(Number(pid), 0), { code: 'ESRCH' })
})
