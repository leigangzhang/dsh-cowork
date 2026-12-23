import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createLaneResources, runBrowserLane } from '../../scripts/evidence/browser-panel.mjs'

/**
 * Cleanup contracts of `scripts/evidence/browser-panel.mjs`.
 *
 * The reported hang was a setup failure after the host and browser were
 * started: the lane rethrew the error, never closed Chromium, and left the
 * detached host process alive. These checks inject a fake browser, hosts, and
 * model so the failure and SIGTERM paths prove every tracked resource is
 * released without booting Chromium or a real DSH host.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const browserPanelUrl = pathToFileURL(resolve(root, 'scripts/evidence/browser-panel.mjs')).href

/** A fake host Remote API answering the two RPCs fixture setup makes. */
async function startFakeHostServer() {
  const server = createServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const value = rpc.method === 'workspace/create'
        ? { workspace: { workspaceId: 'ws-fake' } }
        : { sessionId: 'session-fake' }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ result: { ok: true, value } }))
    })
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  return { server, origin: `http://127.0.0.1:${String(server.address().port)}` }
}

/** Wait until a child writes a marker into the shared event log. */
async function waitForEvent(path, marker, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path) && readFileSync(path, 'utf8').split('\n').includes(marker)) return
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
  throw new Error(`timed out waiting for ${marker}`)
}

/** Read the event log as an array. */
function readEvents(path) {
  return readFileSync(path, 'utf8').split('\n').filter(Boolean)
}

/** Wait until a pid disappears so kill assertions are not racy. */
async function waitUntilGone(pid, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if (error.code === 'ESRCH') return true
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
  return false
}

/** An executable symlink whose basename is a Chromium name. */
function chromiumBinary(dir) {
  const path = join(dir, 'chromium')
  symlinkSync(process.execPath, path)
  return path
}

/** Resolve when the child exits, or reject after its bound. */
function childExit(child, timeoutMs = 8_000) {
  return new Promise((resolveExit, rejectExit) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      rejectExit(new Error('child did not exit within its bound'))
    }, timeoutMs)
    child.once('error', (error) => {
      clearTimeout(timer)
      rejectExit(error)
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      resolveExit({ code, signal })
    })
  })
}

test('a failure after host and browser start closes the browser and stops the started host', async () => {
  const { server, origin } = await startFakeHostServer()
  const events = []
  const model = {
    setHandler() {},
    close: async () => { events.push('model.close') },
  }
  const host = {
    origin,
    cookie: 'fake-cookie',
    packageJson: { version: '0.0.0' },
    stop: async () => { events.push('host.stop') },
    logTail: () => '',
  }
  const browser = {
    newContext: async () => {
      events.push('browser.newContext')
      throw new Error('fake browser failure after host start')
    },
    close: async () => { events.push('browser.close') },
  }
  try {
    await assert.rejects(
      runBrowserLane({
        chromium: { launch: async () => { events.push('browser.launch'); return browser } },
        probe: { stdout: '0.2.1-rc.2' },
        manifest: { scenarios: [] },
        ledger: new Map(),
        options: { detail: false },
        deps: {
          startModel: async () => { events.push('model.start'); return model },
          startHost: async () => { events.push('host.start'); return host },
        },
      }),
      /fake browser failure after host start/u,
    )
    assert.deepEqual(events.slice(0, 4), [
      'model.start',
      'host.start',
      'browser.launch',
      'browser.newContext',
    ])
    for (const marker of ['browser.close', 'host.stop', 'model.close']) {
      assert.ok(events.includes(marker), `missing cleanup marker ${marker}: ${events.join(', ')}`)
    }
  } finally {
    await new Promise((resolveClose) => { server.close(resolveClose) })
  }
})

test('disposing a lane resource keeps closing the others when one close rejects', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'browser-resources-'))
  const events = []
  const warnings = []
  const originalError = console.error
  writeFileSync(join(dir, 'marker'), 'x')
  const resources = createLaneResources(dir)
  resources.browser = { close: async () => { throw new Error('browser close failed') } }
  resources.host = { stop: async () => { events.push('host.stop') } }
  resources.model = { close: async () => { events.push('model.close') } }
  const previousExitCode = process.exitCode
  process.exitCode = 0
  console.error = (...args) => { warnings.push(args.join(' ')) }
  try {
    await resources.dispose()
    await resources.dispose()
    assert.deepEqual([...events].sort(), ['host.stop', 'model.close'], 'the failing browser close blocked another resource')
    assert.equal(existsSync(dir), false, 'the temporary lane root survived cleanup')
    assert.ok(warnings.some((line) => line.includes('browser close failed')), 'the close failure was not reported')
    assert.ok(warnings.some((line) => line.includes('failed to force-terminate the browser process')), 'the force-kill failure was not reported')
    assert.equal(process.exitCode, 1, 'an unforced browser close failure must fail the lane')
  } finally {
    console.error = originalError
    process.exitCode = previousExitCode
    rmSync(dir, { recursive: true, force: true })
  }
})

test('browser.close failure force-terminates the browser process group and keeps a passing lane green', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'browser-force-kill-'))
  const warnings = []
  const originalError = console.error
  const child = spawn(chromiumBinary(dir), ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  })
  child.unref()
  const pid = child.pid
  const resources = createLaneResources(dir)
  resources.browser = {
    pid,
    close: async () => { throw new Error('browser close hung') },
  }
  const previousExitCode = process.exitCode
  process.exitCode = 0
  console.error = (...args) => { warnings.push(args.join(' ')) }
  try {
    await resources.dispose()
    assert.equal(process.exitCode, 0, 'a successful forced termination must keep the lane verdict')
    assert.equal(await waitUntilGone(pid), true, `Chromium fixture ${String(pid)} survived forced termination`)
    assert.ok(warnings.some((line) => line.includes('browser close hung')))
    assert.ok(warnings.some((line) => line.includes('force-terminated the browser process group')))
  } finally {
    console.error = originalError
    process.exitCode = previousExitCode
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      // The fixture process group already exited.
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('disposing after a lane failure keeps the non-zero exit code', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'browser-resources-failed-'))
  const events = []
  const resources = createLaneResources(dir)
  resources.browser = { close: async () => { throw new Error('browser close failed') } }
  resources.host = { stop: async () => { events.push('host.stop') } }
  const previousExitCode = process.exitCode
  process.exitCode = 1
  try {
    await resources.dispose()
    assert.deepEqual(events, ['host.stop'])
    assert.equal(process.exitCode, 1, 'the lane failure verdict must survive cleanup warnings')
  } finally {
    process.exitCode = previousExitCode
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a non-Chromium pid is never force-killed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'browser-non-chromium-'))
  const warnings = []
  const originalError = console.error
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  })
  child.unref()
  const pid = child.pid
  const resources = createLaneResources(dir)
  resources.browser = {
    pid,
    close: async () => { throw new Error('browser close hung') },
  }
  const previousExitCode = process.exitCode
  process.exitCode = 0
  console.error = (...args) => { warnings.push(args.join(' ')) }
  try {
    await resources.dispose()
    assert.equal(process.exitCode, 1, 'a refused force-kill must fail the lane')
    assert.equal(existsSync(`/proc/${String(pid)}`) || processAlive(pid), true, 'a non-Chromium process must survive')
    assert.ok(warnings.some((line) => line.includes('failed to force-terminate the browser process')))
  } finally {
    console.error = originalError
    process.exitCode = previousExitCode
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      // The fixture process group already exited.
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('force-kill waits for the whole Chromium process group to empty', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'browser-group-kill-'))
  const childPidFile = join(dir, 'child.pid')
  const warnings = []
  const originalError = console.error
  const script = `import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
writeFileSync(process.env.CHILD_PID_FILE, String(child.pid))
setInterval(() => {}, 1000)
`
  writeFileSync(join(dir, 'runner.mjs'), script)
  const leader = spawn(chromiumBinary(dir), [join(dir, 'runner.mjs')], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, CHILD_PID_FILE: childPidFile },
  })
  leader.unref()
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline && !existsSync(childPidFile)) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
  const childPid = Number(readFileSync(childPidFile, 'utf8'))
  const resources = createLaneResources(dir)
  resources.browser = {
    pid: leader.pid,
    close: async () => { throw new Error('browser close hung') },
  }
  const previousExitCode = process.exitCode
  process.exitCode = 0
  console.error = (...args) => { warnings.push(args.join(' ')) }
  try {
    await resources.dispose()
    assert.equal(process.exitCode, 0, 'killing the whole Chromium group keeps the lane verdict')
    assert.equal(await waitUntilGone(leader.pid), true, 'the Chromium leader survived')
    assert.equal(await waitUntilGone(childPid), true, 'a Chromium group child survived when only the leader was checked')
    assert.ok(warnings.some((line) => line.includes('force-terminated the browser process group')))
  } finally {
    console.error = originalError
    process.exitCode = previousExitCode
    try {
      process.kill(-leader.pid, 'SIGKILL')
    } catch {
      // The fixture process group already exited.
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a hanging browser.close times out and force-terminates Chromium', { timeout: 15_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'browser-close-timeout-'))
  const warnings = []
  const originalError = console.error
  const child = spawn(chromiumBinary(dir), ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  })
  child.unref()
  const pid = child.pid
  const resources = createLaneResources(dir)
  resources.browser = {
    pid,
    close: () => new Promise(() => {}),
  }
  const previousExitCode = process.exitCode
  process.exitCode = 0
  console.error = (...args) => { warnings.push(args.join(' ')) }
  try {
    const started = Date.now()
    await resources.dispose()
    const elapsed = Date.now() - started
    assert.equal(process.exitCode, 0, 'a successful forced termination after timeout keeps the lane verdict')
    assert.equal(await waitUntilGone(pid), true, `Chromium fixture ${String(pid)} survived after close timeout`)
    assert.ok(elapsed >= 4_500, `close timeout fired too early: ${String(elapsed)}ms`)
    assert.ok(warnings.some((line) => line.includes('browser.close timed out')))
    assert.ok(warnings.some((line) => line.includes('force-terminated the browser process group')))
  } finally {
    console.error = originalError
    process.exitCode = previousExitCode
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      // The fixture process group already exited.
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SIGTERM closes the browser, stops the host, and exits non-zero', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'browser-signal-'))
  const eventsPath = join(dir, 'events.log')
  const scriptPath = join(dir, 'fake-lane.mjs')
  writeFileSync(scriptPath, `
import { appendFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { runBrowserLane } from ${JSON.stringify(browserPanelUrl)}

const record = (event) => appendFileSync(process.env.EVENTS, event + '\\n')
const server = createServer((request, response) => {
  const chunks = []
  request.on('data', (chunk) => chunks.push(chunk))
  request.on('end', () => {
    const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const value = rpc.method === 'workspace/create'
      ? { workspace: { workspaceId: 'ws-fake' } }
      : { sessionId: 'session-fake' }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ result: { ok: true, value } }))
  })
})
await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
const origin = 'http://127.0.0.1:' + String(server.address().port)
const model = { setHandler() {}, close: async () => record('model.close') }
const host = {
  origin,
  cookie: 'fake-cookie',
  packageJson: { version: '0.0.0' },
  stop: async () => record('host.stop'),
  logTail: () => '',
}
const browser = {
  newContext: () => new Promise(() => {}),
  close: async () => record('browser.close'),
}
const chromium = { launch: async () => { record('browser.launch'); return browser } }
runBrowserLane({
  chromium,
  probe: { stdout: '0.2.1-rc.2' },
  manifest: { scenarios: [] },
  ledger: new Map(),
  options: { detail: false },
  deps: {
    startModel: async () => { record('model.start'); return model },
    startHost: async () => { record('host.start'); return host },
  },
}).catch((error) => {
  record('error:' + error.message)
  process.exitCode = 1
})
`, 'utf8')
  const child = spawn(process.execPath, [scriptPath], {
    cwd: root,
    env: { ...process.env, EVENTS: eventsPath },
    stdio: 'ignore',
  })
  try {
    await waitForEvent(eventsPath, 'browser.launch')
    child.kill('SIGTERM')
    const result = await childExit(child)
    assert.equal(result.code, 143, `expected non-zero signal exit, got code=${String(result.code)} signal=${String(result.signal)}`)
    assert.equal(result.signal, null)
    const events = readEvents(eventsPath)
    for (const marker of ['browser.close', 'host.stop', 'model.close']) {
      assert.ok(events.includes(marker), `missing ${marker} after SIGTERM: ${events.join(', ')}`)
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    rmSync(dir, { recursive: true, force: true })
  }
})
