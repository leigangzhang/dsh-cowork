import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { symlinkSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  authCookieFrom,
  hostChecks,
  profilePatch,
  readyUrlFrom,
} from '../../scripts/lanes/host-smoke.mjs'
import { hostEnvironment, hostLayout, startDshHost, verifyInstalledPackage } from '../../scripts/lib/dsh-host-session.mjs'

test('readyUrlFrom extracts only the printed dsh web URL', () => {
  const url = 'http://127.0.0.1:50978/?token=abc_DEF-123'
  assert.equal(readyUrlFrom(`booting...\ndsh web: ${url}\n`), url)
  assert.equal(readyUrlFrom('dsh web: not-a-url'), null)
  assert.equal(readyUrlFrom('no URL here'), null)
})

test('authCookieFrom folds Set-Cookie headers into one Cookie header', () => {
  const headers = new Headers()
  headers.append('set-cookie', 'dsh-auth-one=v1; Path=/; HttpOnly')
  headers.append('set-cookie', 'dsh-auth-two=v2; Path=/; SameSite=Strict')
  assert.equal(authCookieFrom(headers), 'dsh-auth-one=v1; dsh-auth-two=v2')
})

test('profilePatch quotes the repo path and enables only the dev smoke surface', () => {
  const patch = profilePatch('/tmp/a path/with spaces')
  assert.match(patch, /^- id: dsh-cowork$/m)
  assert.match(patch, /^    repoPath: "\/tmp\/a path\/with spaces"$/m)
  assert.match(patch, /^    enableDevRoutes: true$/m)
  assert.match(patch, /^    routing:$/m)
  assert.match(patch, /^      enabled: false$/m)
  assert.equal(patch.includes('superAgent'), false)
  assert.match(profilePatch('/tmp/repo', { superAgent: true }), /^    superAgent: true$/m)
})

test('hostChecks accepts the expected health shape and rejects each mismatch', () => {
  const expected = {
    expectedPlugin: 'dsh-project-cowork',
    expectedVersion: '0.2.1',
    expectedRepoPath: '/tmp/repo',
  }
  const health = {
    ok: true,
    plugin: expected.expectedPlugin,
    version: expected.expectedVersion,
    repoPath: expected.expectedRepoPath,
  }
  assert.deepEqual(
    hostChecks({ ...expected, healthStatus: 200, health, unauthApiStatus: 401, unauthPlanApiStatus: 401 }).map((check) => check.passed),
    [true, true, true, true, true, true],
  )
  assert.equal(hostChecks({ ...expected, healthStatus: 200, health: { ...health, version: '0.0.0' }, unauthApiStatus: 401, unauthPlanApiStatus: 401 })[2].passed, false)
  assert.equal(hostChecks({ ...expected, healthStatus: 200, health: { ...health, repoPath: '/tmp/other' }, unauthApiStatus: 401, unauthPlanApiStatus: 401 })[3].passed, false)
  assert.equal(hostChecks({ ...expected, healthStatus: 200, health, unauthApiStatus: 200, unauthPlanApiStatus: 401 })[4].passed, false)
  assert.equal(hostChecks({ ...expected, healthStatus: 200, health, unauthApiStatus: 401, unauthPlanApiStatus: 200 })[5].passed, false)
})

test('health results contain no repository paths on success or failure', () => {
  const sentinel = '/tmp/rr3-path-sentinel'
  for (const repoPath of [sentinel, sentinel + '/other']) {
    const result = hostChecks({ expectedRepoPath: sentinel, health: { repoPath } })
    assert.equal(result[3].passed, repoPath === sentinel)
    assert.equal(JSON.stringify(result).includes(sentinel), false)
  }
})

test('installed packages reject added files, missing chunks, links, and changed bytes or modes', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-installed-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'root')
  const installed = join(dir, 'installed')
  const files = ['package.json', 'README.md', 'LICENSE', 'cordis.patch.yml', 'lib/client.js', 'lib/client.pele.js']
  for (const tree of [root, installed]) {
    mkdirSync(join(tree, 'lib'), { recursive: true })
    for (const file of files) writeFileSync(join(tree, file), file)
  }
  const verify = () => verifyInstalledPackage(root, installed, files)
  verify()
  for (const file of ['extra.js', 'client.js.map']) {
    const path = join(installed, 'lib', file)
    writeFileSync(path, 'extra')
    assert.throws(verify)
    rmSync(path)
  }
  const chunk = join(installed, 'lib/client.pele.js')
  rmSync(chunk)
  assert.throws(verify)
  writeFileSync(chunk, 'different')
  assert.throws(verify)
  writeFileSync(chunk, 'lib/client.pele.js')
  chmodSync(chunk, 0o755)
  assert.throws(verify)
  chmodSync(chunk, 0o644)
  rmSync(join(installed, 'lib'), { recursive: true })
  symlinkSync(join(root, 'lib'), join(installed, 'lib'))
  assert.throws(verify)
})

test('hostLayout places the profile, home, and cache under one temporary root', () => {
  const layout = hostLayout({ prefix: 'cowork-layout-test-', profileName: 'cowork-test' }, '/repo')
  try {
    assert.equal(layout.root, '/repo')
    assert.equal(layout.patchRepoPath, '/repo')
    assert.equal(layout.cwd, '/repo')
    assert.equal(layout.profileName, 'cowork-test')
    assert.ok(layout.tempRoot.startsWith(join(tmpdir(), 'cowork-layout-test-')))
    assert.equal(layout.dshHome, join(layout.tempRoot, 'dsh-home'))
    assert.equal(layout.npmCache, join(layout.tempRoot, 'npm-cache'))
    assert.equal(layout.patchPath, join(layout.tempRoot, 'profile-patch.yml'))
  } finally {
    rmSync(layout.tempRoot, { recursive: true, force: true })
  }
})

test('hostEnvironment keeps caller values but isolates DSH_HOME and npm cache', () => {
  const env = hostEnvironment(
    { dshHome: '/tmp/lane-home', npmCache: '/tmp/lane-cache' },
    { env: { DSH_BIN: '/opt/dsh' } },
  )
  assert.equal(env.DSH_HOME, '/tmp/lane-home')
  assert.equal(env.npm_config_cache, '/tmp/lane-cache')
  assert.equal(env.DSH_BIN, '/opt/dsh')
  assert.equal(env.PATH, process.env.PATH)
})

function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code !== 'ESRCH'
  }
}

/** Wait briefly for a killed pid to disappear, so the assertion is not a race. */
async function waitUntilGone(pid, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
  return !processAlive(pid)
}

test('startDshHost stops a spawned host when the token exchange fails', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'cowork-host-failure-'))
  const pidFile = join(fixture, 'host.pid')
  let server
  let pid
  try {
    // Accept the connection and destroy it before any HTTP response, so the
    // token fetch rejects while the spawned host is still alive.
    server = createServer()
    server.on('connection', (socket) => { socket.destroy() })
    await new Promise((resolveListen) => { server.listen(0, '127.0.0.1', resolveListen) })
    const { port } = server.address()
    const fakeDsh = join(fixture, 'fake-dsh.sh')
    writeFileSync(fakeDsh, [
      '#!/bin/sh',
      'case "$*" in',
      '  *--version*) echo "0.2.1-rc.2"; exit 0 ;;',
      '  *--dump-config*) exit 0 ;;',
      '  *"plugin"*"add"*) exit 0 ;;',
      'esac',
      'echo $$ > "$PID_FILE"',
      `echo "dsh web: http://127.0.0.1:${port}/?token=test"`,
      "trap 'exit 0' TERM INT",
      'while :; do sleep 0.2; done',
      '',
    ].join('\n'))
    chmodSync(fakeDsh, 0o755)
    writeFileSync(
      join(fixture, 'package.json'),
      `${JSON.stringify({ name: 'cowork-host-failure', version: '0.0.0', private: true, engines: { dsh: '>=0.2.1-rc.2' } })}\n`,
    )
    mkdirSync(join(fixture, 'lib'))
    writeFileSync(join(fixture, 'lib/index.js'), '')
    writeFileSync(join(fixture, 'lib/client.js'), '')

    await assert.rejects(
      startDshHost({
        packageRoot: fixture,
        patchRepoPath: fixture,
        cwd: fixture,
        profileName: 'cowork-test',
        prefix: 'cowork-host-failure-',
        // Clear the matrix variables so the fake binary wins over an ambient
        // DSH_BIN_LATEST and this test never boots a real host.
        env: { DSH_BIN: fakeDsh, DSH_BIN_LATEST: '', DSH_BIN_FLOOR: '', PID_FILE: pidFile },
      }),
      /fetch failed/,
    )
    pid = Number(readFileSync(pidFile, 'utf8'))
    assert.equal(processAlive(pid), false, 'a failed token exchange must stop the spawned host')
  } finally {
    if (server !== undefined) await new Promise((resolveClose) => { server.close(resolveClose) })
    if (pid !== undefined && processAlive(pid)) process.kill(pid, 'SIGKILL')
    rmSync(fixture, { recursive: true, force: true })
  }
})


/** Build the throwaway package fixture a fake host binary runs against. */
function fakeHostFixture(prefix, { port, scriptTail }) {
  const fixture = mkdtempSync(join(tmpdir(), prefix))
  const pidFile = join(fixture, 'host.pid')
  const childPidFile = join(fixture, 'child.pid')
  const fakeDsh = join(fixture, 'fake-dsh.sh')
  writeFileSync(fakeDsh, [
    '#!/bin/sh',
    'case "$*" in',
    '  *--version*) echo "0.2.1-rc.2"; exit 0 ;;',
    '  *--dump-config*) exit 0 ;;',
    '  *"plugin"*"add"*) exit 0 ;;',
    'esac',
    'echo $$ > "$PID_FILE"',
    scriptTail,
    `echo "dsh web: http://127.0.0.1:${port}/?token=test"`,
    'while :; do sleep 0.2; done',
    '',
  ].join('\n'))
  chmodSync(fakeDsh, 0o755)
  writeFileSync(
    join(fixture, 'package.json'),
    `${JSON.stringify({ name: 'cowork-host-fixture', version: '0.0.0', private: true, engines: { dsh: '>=0.2.1-rc.2' } })}\n`,
  )
  mkdirSync(join(fixture, 'lib'))
  writeFileSync(join(fixture, 'lib/index.js'), '')
  writeFileSync(join(fixture, 'lib/client.js'), '')
  return { fixture, fakeDsh, pidFile, childPidFile }
}

test('startDshHost stops every process in the host group when setup fails', async () => {
  const server = createServer((socket) => { socket.destroy() })
  await new Promise((resolveListen) => { server.on('connection', (socket) => { socket.destroy() }); server.listen(0, '127.0.0.1', resolveListen) })
  const { port } = server.address()
  const { fixture, fakeDsh, pidFile, childPidFile } = fakeHostFixture('cowork-host-group-', {
    port,
    scriptTail: [
      'sleep 300 &',
      'echo $! > "$CHILD_PID_FILE"',
      "trap 'exit 0' TERM INT",
    ].join('\n'),
  })
  let hostPid
  let childPid
  try {
    await assert.rejects(
      startDshHost({
        packageRoot: fixture,
        patchRepoPath: fixture,
        cwd: fixture,
        profileName: 'cowork-test',
        prefix: 'cowork-host-group-',
        shutdownTimeoutMs: 100,
        env: { DSH_BIN: fakeDsh, DSH_BIN_LATEST: '', DSH_BIN_FLOOR: '', PID_FILE: pidFile, CHILD_PID_FILE: childPidFile },
      }),
      /fetch failed/u,
    )
    hostPid = Number(readFileSync(pidFile, 'utf8'))
    childPid = Number(readFileSync(childPidFile, 'utf8'))
    assert.equal(await waitUntilGone(hostPid), true, 'host leader survived failed setup')
    assert.equal(await waitUntilGone(childPid), true, `host grandchild ${String(childPid)} survived failed setup`)
  } finally {
    if (hostPid !== undefined && processAlive(hostPid)) process.kill(hostPid, 'SIGKILL')
    if (childPid !== undefined && processAlive(childPid)) process.kill(childPid, 'SIGKILL')
    await new Promise((resolveClose) => { server.close(resolveClose) })
    rmSync(fixture, { recursive: true, force: true })
  }
})

test('startDshHost escalates to SIGKILL when the host group ignores SIGTERM', async () => {
  const server = createServer((socket) => { socket.destroy() })
  await new Promise((resolveListen) => { server.on('connection', (socket) => { socket.destroy() }); server.listen(0, '127.0.0.1', resolveListen) })
  const { port } = server.address()
  const { fixture, fakeDsh, pidFile, childPidFile } = fakeHostFixture('cowork-host-kill-', {
    port,
    scriptTail: [
      "trap '' TERM INT",
      'sleep 300 &',
      'echo $! > "$CHILD_PID_FILE"',
    ].join('\n'),
  })
  let hostPid
  let childPid
  try {
    await assert.rejects(
      startDshHost({
        packageRoot: fixture,
        patchRepoPath: fixture,
        cwd: fixture,
        profileName: 'cowork-test',
        prefix: 'cowork-host-kill-',
        shutdownTimeoutMs: 100,
        env: { DSH_BIN: fakeDsh, DSH_BIN_LATEST: '', DSH_BIN_FLOOR: '', PID_FILE: pidFile, CHILD_PID_FILE: childPidFile },
      }),
      /fetch failed/u,
    )
    hostPid = Number(readFileSync(pidFile, 'utf8'))
    childPid = Number(readFileSync(childPidFile, 'utf8'))
    assert.equal(await waitUntilGone(hostPid, 2_000), true, 'SIGTERM-ignoring host survived the grace period')
    assert.equal(await waitUntilGone(childPid, 2_000), true, 'SIGTERM-ignoring grandchild survived the grace period')
  } finally {
    if (hostPid !== undefined && processAlive(hostPid)) process.kill(hostPid, 'SIGKILL')
    if (childPid !== undefined && processAlive(childPid)) process.kill(childPid, 'SIGKILL')
    await new Promise((resolveClose) => { server.close(resolveClose) })
    rmSync(fixture, { recursive: true, force: true })
  }
})

/** Start a loopback server that accepts the fake host's token exchange. */
async function startTokenServer() {
  const server = createServer((request, response) => {
    response.writeHead(303, { location: '/', 'set-cookie': 'dsh-auth-test=1; Path=/' })
    response.end()
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  return { server, port: server.address().port }
}

/** Resolve when a child closes, or kill it after the bound. */
function waitChildClose(child, timeoutMs = 10_000) {
  return new Promise((resolveClose, rejectClose) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      rejectClose(new Error('child did not exit within its bound'))
    }, timeoutMs)
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      resolveClose({ code, signal })
    })
  })
}

test('installSignalCleanup still stops active host children when cleanup throws', { timeout: 20_000 }, async () => {
  const { server, port } = await startTokenServer()
  const { fixture, fakeDsh, pidFile, childPidFile } = fakeHostFixture('cowork-host-signal-throw-', {
    port,
    scriptTail: [
      'sleep 300 &',
      'echo $! > "$CHILD_PID_FILE"',
      "trap 'exit 0' TERM INT",
    ].join('\n'),
  })
  const scriptDir = mkdtempSync(join(tmpdir(), 'cowork-signal-child-'))
  const readyFile = join(scriptDir, 'ready')
  const scriptPath = join(scriptDir, 'signal-child.mjs')
  const dshSessionUrl = new URL('../../scripts/lib/dsh-host-session.mjs', import.meta.url).href
  writeFileSync(scriptPath, `
import { writeFileSync } from 'node:fs'
import { installSignalCleanup, startDshHost } from ${JSON.stringify(dshSessionUrl)}

const host = await startDshHost({
  packageRoot: process.env.FIXTURE_ROOT,
  patchRepoPath: process.env.FIXTURE_ROOT,
  cwd: process.env.FIXTURE_ROOT,
  profileName: 'cowork-test',
  prefix: 'cowork-host-signal-throw-',
  shutdownTimeoutMs: 200,
})
void host
installSignalCleanup(() => { throw new Error('cleanup exploded') }, { forceExitMs: 5_000 })
writeFileSync(process.env.READY_FILE, 'ready')
setInterval(() => {}, 1000)
`, 'utf8')
  const child = spawn(process.execPath, [scriptPath], {
    cwd: fixture,
    env: {
      ...process.env,
      FIXTURE_ROOT: fixture,
      DSH_BIN: fakeDsh,
      DSH_BIN_LATEST: '',
      DSH_BIN_FLOOR: '',
      PID_FILE: pidFile,
      CHILD_PID_FILE: childPidFile,
      READY_FILE: readyFile,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += String(chunk) })
  let hostPid
  let grandchildPid
  try {
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline && !existsSync(readyFile)) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 50))
    }
    assert.equal(existsSync(readyFile), true, `signal child did not start: ${stderr}`)
    hostPid = Number(readFileSync(pidFile, 'utf8'))
    grandchildPid = Number(readFileSync(childPidFile, 'utf8'))
    child.kill('SIGTERM')
    const result = await waitChildClose(child)
    assert.equal(result.code, 143, `expected signal exit code 143, got code=${String(result.code)} signal=${String(result.signal)}`)
    assert.match(stderr, /cleanup after SIGTERM failed: cleanup exploded/u)
    assert.equal(await waitUntilGone(hostPid), true, 'host leader survived a throwing cleanup callback')
    assert.equal(await waitUntilGone(grandchildPid), true, `host grandchild ${String(grandchildPid)} survived a throwing cleanup callback`)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    if (hostPid !== undefined && processAlive(hostPid)) process.kill(hostPid, 'SIGKILL')
    if (grandchildPid !== undefined && processAlive(grandchildPid)) process.kill(grandchildPid, 'SIGKILL')
    await new Promise((resolveClose) => { server.close(resolveClose) })
    rmSync(fixture, { recursive: true, force: true })
    rmSync(scriptDir, { recursive: true, force: true })
  }
})
