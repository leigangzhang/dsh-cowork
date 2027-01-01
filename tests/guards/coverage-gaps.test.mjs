import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cleanupGraceMs, runCoverageChild, TIMEOUT_EXIT_FALLBACK_MS } from '../../tools/gates/process.mjs'
import { DEFAULT_GATE_CLEANUP_BUDGET_MS } from '../../tools/gates/graph.mjs'
import { parseProcessTable } from '../../tools/gates/process-tree.mjs'
import { once } from 'node:events'
import { createConnection, createServer } from 'node:net'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { withBuildLock } from '../../scripts/lib/build-record.mjs'
import { beginCoverage, finishCoverage, publishIndex, coverageSources, readCoverage, UNIT, BROWSER, LAYER, gateSources, prepareCoverageEndpoint, claimCoverage, coverageIndex } from '../../tools/gates/coverage-bundle.mjs'
import { claimRun, publishStandalone, trackMembers, resourceAlive } from '../../tools/gates/coverage-bundle.mjs'
import { laneResultPath, writeLaneResult } from '../../scripts/lib/lane-result.mjs'
import { gitState, sha256 } from '../../scripts/lib/identity.mjs'
import { parseLcov } from '../../scripts/lib/coverage-lcov.mjs'
import { istanbulCoverageFromRecords } from '../../scripts/lib/coverage-istanbul.mjs'
import { acceptBuildResult } from '../../tools/gates/ledger.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  browserFloorFileProblems,
  changedFileGaps,
  changedSurfaceKeys,
  collectCoverageGaps,
  coverageContractProblems,
  emitCoverageGaps,
  formatCoverageGaps,
  missingManifestCovers,
  reportsMatchArtifact,
} from '../../tools/coverage-gaps.mjs'

const artifact = {
  formatVersion: 1,
  resolved: { baseSha: 'b'.repeat(40), headSha: 'a'.repeat(40) },
  diff: { sha256: 'c'.repeat(64) },
  porcelain: [],
  scope: {},
}

function tempRepo() {
  const root = mkdtempSync(join(tmpdir(), 'cowork-coverage-gaps-'))
  mkdirSync(join(root, 'coverage'), { recursive: true })
  mkdirSync(join(root, 'tests', 'e2e'), { recursive: true })
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, '.gitignore'), 'coverage/\n.dsh-cowork/\n')
  const git = args => execFileSync('git', args, { cwd: root })
  git(['init', '-q', '-b', 'main'])
  git(['add', '.gitignore'])
  git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base'])
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

function writeReusableReports(root, identity, publish = true) {
  const unit = beginCoverage(root, UNIT, {})
  const lcov = 'TN:\nSF:src/a.ts\nDA:1,1\nDA:2,0\nend_of_record\n'
  const istanbul = JSON.stringify(istanbulCoverageFromRecords(parseLcov(lcov), { root }))
  mkdirSync(join(unit.dir, 'istanbul'))
  writeFileSync(join(unit.dir, 'istanbul/coverage-final.json'), istanbul)
  writeFileSync(join(unit.dir, 'unit.lcov'), lcov)
  writeJson(join(unit.dir, 'unit.json'), {
    lane: 'unit', exitCode: 0, gateRun: unit.ref.runId, formatVersion: 1,
    artifact: gitState(root), gateArtifact: identity,
    istanbul: { files: 1, functions: 0, sha256: sha256(istanbul) },
  })
  const browser = beginCoverage(root, BROWSER, {})
  writeFileSync(join(browser.dir, 'browser.lcov'), 'TN:\nSF:src/b.tsx\nDA:1,1\nend_of_record\n')
  writeJson(join(browser.dir, 'client.json'), {
    formatVersion: 1, files: [{ file: 'src/b.tsx' }],
    artifact: { ...gitState(root), gateArtifact: identity, build: { generation: 'fixture' } },
  })
  const sources = { [UNIT]: finishCoverage(unit).ref, [BROWSER]: finishCoverage(browser).ref }
  const stamp = new Date().toISOString()
  for (const ref of Object.values(sources)) {
    writeLaneResult({
      cwd: root, runId: ref.runId, gateId: ref.gateId, results: { coverageRef: ref },
      command: { command: 'node fixture.mjs', exitCode: 0, startedAt: stamp, finishedAt: stamp },
    })
  }
  const layer = beginCoverage(root, LAYER, {})
  writeJson(join(layer.dir, 'layered.json'), { artifact: identity, ok: true, sources })
  const ref = finishCoverage(layer, sources).ref
  if (publish) publishIndex(root, [...Object.values(sources), ref])
  return { ref, browser }
}

test('an independent layer requires both successful lane records and its own proof', t => {
  const project = tempRepo()
  t.after(project.cleanup)
  const { root } = project
  const { ref } = writeReusableReports(root, artifact)
  const sources = coverageSources(root)
  assert.deepEqual(sources[LAYER], ref)
  const proof = join(readCoverage(root, ref).dir, 'success.json')
  const bytes = readFileSync(proof)
  writeFileSync(proof, '{}')
  assert.throws(() => coverageSources(root), /success proof changed/u)
  writeFileSync(proof, bytes)
  const lane = join(root, '.dsh-cowork/lanes', sources[UNIT].runId, UNIT + '.json')
  rmSync(lane)
  assert.throws(() => coverageSources(root), /ENOENT/u)
})

async function childFixture(t, mode) {
  const project = tempRepo()
  t.after(project.cleanup)
  const { root: cwd } = project
  const runId = randomUUID()
  claimRun(cwd, runId)
  const attemptId = randomUUID()
  const socketPath = join(cwd, 'watch')
  const server = createServer()
  server.listen(socketPath)
  await once(server, 'listening')
  let peer
  server.once('connection', socket => { peer = socket })
  t.after(() => {
    server.close()
    peer?.end()
  })
  writeFileSync(join(cwd, 'host.mjs'), `
    import { createConnection } from 'node:net'
    import { writeFileSync } from 'node:fs'
    const socket = createConnection('watch')
    socket.on('end', () => process.exit(0))
    process.once('SIGTERM', () => {
      writeFileSync('host-closed', 'yes')
      if (process.env.FIXTURE_MODE === 'stubborn') return
      socket.end()
    })
    socket.once('connect', () => process.send('ready'))
  `)
  writeFileSync(join(cwd, 'browser.mjs'), `
    import { spawn } from 'node:child_process'
    import { once } from 'node:events'
    import { writeFileSync } from 'node:fs'
    import { startCoverage, BROWSER } from '${new URL('../../tools/gates/coverage-bundle.mjs', import.meta.url)}'
    import { coverageResources, withCoverageControl } from '${new URL('../../tools/gates/process.mjs', import.meta.url)}'
    import { installSignalCleanup } from '${new URL('../../scripts/lib/dsh-host-session.mjs', import.meta.url)}'
    const attempt = await startCoverage(process.cwd(), BROWSER)
    await withCoverageControl(attempt, async control => {
    const resources = coverageResources(attempt, control)
    if (process.env.FIXTURE_MODE === 'pending') {
      await resources.browser.reserve()
      process.exit(0)
    }
    const owner = resources.host('host')
    await owner.reserve()
    const host = spawn(process.execPath, ['host.mjs'], {
      detached: true, stdio: ['ignore', process.env.FIXTURE_MODE === 'pipe' ? 'inherit' : 'ignore', 'ignore', 'ipc'],
    })
    const ready = once(host, 'message')
    installSignalCleanup(async () => {
      writeFileSync('browser-term', 'yes')
      await owner.stop(5000)
      writeFileSync('confirmed', 'yes')
    }, { signal: control.signal })
    await owner.start(host)
    await ready
    if (process.env.FIXTURE_MODE === 'orphan' || process.env.FIXTURE_MODE === 'pipe') process.exit(1)
    if (process.env.FIXTURE_MODE === 'stubborn') process.stdout.write(Buffer.alloc(4097))
    if (process.env.FIXTURE_MODE === 'output') process.stdout.write(Buffer.alloc(4097))
    if (process.env.FIXTURE_MODE === 'error') process.stderr.write(Buffer.alloc(4097))
    await new Promise(() => { setInterval(() => {}, 1000) })
    })
  `)
  const result = runCoverageChild({
    cwd, runId, gateId: BROWSER, attemptId, args: ['browser.mjs'],
    env: { PATH: process.env.PATH, TMPDIR: cwd, FIXTURE_MODE: mode },
    timeout: mode === 'timeout' ? 1_000 : 15_000, maxBuffer: 4096, nested: 'browser',
  })
  return { cwd, result }
}

for (const mode of ['timeout', 'output', 'error', 'stubborn']) {
  test('coverage child closes its host on ' + mode, { timeout: 25_000 }, async t => {
    const { cwd, result } = await childFixture(t, mode)
    await assert.rejects(result, /timed out|output limit exceeded/u)
    assert.equal(readFileSync(join(cwd, 'browser-term'), 'utf8'), 'yes')
    assert.equal(readFileSync(join(cwd, 'host-closed'), 'utf8'), 'yes')
    assert.equal(readFileSync(join(cwd, 'confirmed'), 'utf8'), 'yes')
  })
}

test('a browser exiting before Chromium startup confirmation leaves an unresolved resource', async t => {
  const { cwd, result } = await childFixture(t, 'pending')
  await assert.rejects(result, /resources remain unconfirmed/u)
  assert.deepEqual(coverageSources(cwd), { [UNIT]: null, [BROWSER]: null, [LAYER]: null })
})

test('a browser that exits before its detached host closes cannot publish', { timeout: 25_000 }, async t => {
  const { cwd, result } = await childFixture(t, 'orphan')
  await assert.rejects(result, /resources remain unconfirmed/u)
  assert.deepEqual(coverageSources(cwd), { [UNIT]: null, [BROWSER]: null, [LAYER]: null })
})

test('a detached child holding a pipe cannot delay coverage exit indefinitely', { timeout: 10_000 }, async t => {
  const { cwd, result } = await childFixture(t, 'pipe')
  await assert.rejects(result, /pipes remained open/u)
  assert.deepEqual(coverageSources(cwd), { [UNIT]: null, [BROWSER]: null, [LAYER]: null })
})

function ipcFixture(t, mode, body = '', path = process.env.PATH) {
  const project = tempRepo()
  t.after(project.cleanup)
  const cwd = project.root
  const runId = randomUUID()
  claimRun(cwd, runId)
  writeFileSync(join(cwd, 'child.mjs'), `
    import { startCoverage, BROWSER } from '${new URL('../../tools/gates/coverage-bundle.mjs', import.meta.url)}'
    import { withCoverageControl, coverageResources } from '${new URL('../../tools/gates/process.mjs', import.meta.url)}'
    import { spawn } from 'node:child_process'
    import { once } from 'node:events'
    import { writeFileSync } from 'node:fs'
    const attempt = await startCoverage(process.cwd(), BROWSER)
    const mode = process.env.FIXTURE_MODE
    if (mode === 'no-terminal') process.exit(0)
    await withCoverageControl(attempt, async control => {
      if (mode === 'disconnect') process.disconnect()
      if (mode === 'sync-error') process.send = () => { throw new Error('IPC send failed') }
      if (mode === 'bad-send') process.send = (_, callback) => callback(new Error('IPC send failed'))
      if (mode === 'pending-ack') {
        const send = process.send.bind(process)
        process.send = (message, done) => send(message, error => {
          process.disconnect()
          done(error)
        })
      }
      if (mode === 'after-ack') process.on('message', message => {
        if (message.type === 'ack') setImmediate(() => process.disconnect())
      })
      ${body}
    })
  `)
  const result = runCoverageChild({
    cwd, runId, gateId: BROWSER, attemptId: randomUUID(), args: ['child.mjs'],
    env: { PATH: path, TMPDIR: cwd, FIXTURE_MODE: mode },
    timeout: mode === 'sample' ? 15_000 : 5_000, maxBuffer: 4096, nested: 'browser',
  })
  return { cwd, result }
}

test('a nested child with only IPC listeners exits naturally after the final ACK', async t => {
  const { result } = ipcFixture(t, 'normal')
  assert.equal((await result).status, 0)
})

for (const mode of ['no-terminal', 'disconnect', 'pending-ack', 'after-ack', 'bad-send', 'sync-error']) {
  test('coverage rejects premature IPC termination: ' + mode, async t => {
    const { result, cwd } = ipcFixture(t, mode)
    await assert.rejects(result, /IPC|disconnect|terminal|confirmation/u)
    assert.deepEqual(coverageSources(cwd), { [UNIT]: null, [BROWSER]: null, [LAYER]: null })
  })
}

async function terminalProtocol(t, mode) {
  const { root: cwd, cleanup } = tempRepo()
  t.after(cleanup)
  writeFileSync(join(cwd, 'terminal.mjs'), `
    import { withCoverageControl } from '${new URL('../../tools/gates/process.mjs', import.meta.url)}'
    const ref = { runId: 'fixture', attemptId: 'attempt' }
    const watchdog = setTimeout(() => { process.exitCode = 2 }, 5000)
    const release = message => {
      if (message.release) clearTimeout(watchdog)
    }
    process.on('message', release)
    try {
      await withCoverageControl({ nested: 'private', ref }, async () => {})
      process.send({ ready: true })
    } catch {
      clearTimeout(watchdog)
      process.off('message', release)
      process.exitCode = 1
    }
  `)
  const child = spawn(process.execPath, ['terminal.mjs'], { cwd, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  const exit = once(child, 'close')
  const sent = []
  child.on('message', message => {
    const reply = { channel: 'coverage-child', type: 'ack', sequence: 1 }
    if (message.type === 'terminal') {
      child.send(reply)
      if (mode === 'duplicate') child.send(reply)
    }
    if (message.ready) {
      if (mode === 'late') child.send(reply)
      if (mode === 'cancel') child.send({ channel: reply.channel, type: 'cancel', started: String(process.hrtime.bigint()) })
      if (mode === 'extra') child.send({ channel: reply.channel, type: 'resource' })
      child.send({ release: true })
    }
    sent.push(message.type ?? 'ready')
  })
  const [code] = await exit
  assert.equal(sent[0], 'terminal')
  assert.equal(code, mode === 'normal' ? 0 : 1)
}

for (const mode of ['normal', 'duplicate', 'late', 'cancel', 'extra']) {
  test('coverage terminal handoff checks subsequent IPC: ' + mode, async t => {
    await terminalProtocol(t, mode)
  })
}

test('a lost parent process sample cannot be cleared by a successful refresh', { timeout: 25_000 }, async t => {
  const bin = mkdtempSync(join(tmpdir(), 'cowork-sample-'))
  const path = process.env.PATH
  t.after(() => {
    process.env.PATH = path
    rmSync(bin, { recursive: true, force: true })
  })
  const ps = execFileSync('which', ['ps'], { encoding: 'utf8' }).trim()
  writeFileSync(join(bin, 'ps'), `#!/bin/sh
if test -f "${bin}/armed" && ! test -f "${bin}/failed"; then
  : > "${bin}/failed"
  exit 1
fi
if test -f "${bin}/failed"; then : > "${bin}/recovered"; fi
exec "${ps}" "$@"
`, { mode: 0o700 })
  process.env.PATH = bin + ':' + path
  const { result, cwd } = ipcFixture(t, 'sample', `
    const { watch, existsSync } = await import('node:fs')
    const owner = coverageResources(attempt, control).host('host')
    await owner.reserve()
    const child = spawn(process.execPath, ['-e', 'process.once("message", () => process.exit(0))'], {
      detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    try {
      await owner.start(child)
      const observed = Promise.withResolvers()
      const watcher = watch('${bin}', () => {
        if (existsSync('${bin}/failed')) observed.resolve()
      })
      writeFileSync('${bin}/armed', 'yes')
      await observed.promise
      watcher.close()
    } finally {
      const exited = once(child, 'close')
      child.send('close')
      await exited
    }
    await owner.stop(5000)
  `, path)
  await assert.rejects(result, /enumeration|sample|unconfirmed/u)
  assert.equal(fs.existsSync(join(bin, 'failed')), true)
  assert.equal(fs.existsSync(join(bin, 'recovered')), true)
  assert.deepEqual(coverageSources(cwd), { [UNIT]: null, [BROWSER]: null, [LAYER]: null })
})

for (const mode of ['early', 'late', 'sample', 'cancel', 'relay']) {
  test('coverage claim startup: ' + mode, { timeout: 25_000 }, async t => {
    const { root: cwd, cleanup } = tempRepo()
    t.after(cleanup)
    const path = process.env.PATH
    const file = name => join(cwd, name)
    const ps = execFileSync('which', ['ps'], { encoding: 'utf8' }).trim()
    writeFileSync(file('ps'), `#!/bin/sh
if mkdir "${cwd}/blocked" 2>/dev/null; then
  while ! test -f "${cwd}/release"; do sleep 0.01; done
  if test "${mode}" = sample; then exit 1; fi
fi
exec "${ps}" "$@"
`, { mode: 0o700 })
    const runId = randomUUID()
    claimRun(cwd, runId)
    writeFileSync(file('child.mjs'), `
      import { startCoverage, BROWSER } from '${new URL('../../tools/gates/coverage-bundle.mjs', import.meta.url)}'
      import { withCoverageControl } from '${new URL('../../tools/gates/process.mjs', import.meta.url)}'
      import { writeFileSync, existsSync, watch } from 'node:fs'
      process.on('exit', () => writeFileSync('exit', String(process.hrtime.bigint())))
      const barrier = '${mode}' === 'late' ? 'ready' : 'blocked'
      if (!existsSync(barrier)) await new Promise(resolve => {
        const watcher = watch('.', () => { if (existsSync(barrier)) { watcher.close(); resolve() } })
        if (existsSync(barrier)) { watcher.close(); resolve() }
      })
      const attempt = await startCoverage(process.cwd(), BROWSER)
      writeFileSync('response', String(process.hrtime.bigint()))
      if (!existsSync('ready')) throw Error('authorization before registration')
      await withCoverageControl(attempt, async () => {})
    `)
    const controller = new AbortController()
    const events = []
    const release = () => writeFileSync(file('release'), '')
    const control = { signal: controller.signal, deadline: Infinity, stopAt: Infinity,
      relay(name, phase) {
        if (phase !== 'started') return
        if (mode === 'relay') throw Error('relay refused')
        writeFileSync(file('ready'), '')
      },
    }
    process.env.PATH = cwd + ':' + path
    let outcome
    let blocked = false
    try {
      if (mode === 'late') release()
      const result = runCoverageChild({
        cwd, runId, gateId: BROWSER, attemptId: randomUUID(), args: ['child.mjs'],
        env: { PATH: path, TMPDIR: cwd }, timeout: 5_000, maxBuffer: 4096, nested: 'browser', control,
        onClaim(event) {
          events.push([event, String(process.hrtime.bigint())])
          if (event !== 'pending') return
          blocked = fs.existsSync(file('blocked')) && !fs.existsSync(file('release'))
          if (mode === 'cancel') controller.abort(Error('cancelled'))
          release()
        },
      })
      const settled = await Promise.allSettled([result])
      outcome = settled[0]
    } finally {
      release()
      process.env.PATH = path
    }
    assert.equal(blocked, mode !== 'late')
    assert.equal(fs.readdirSync(cwd).some(name => name.startsWith('coverage-')), false)
    const success = mode === 'early' || mode === 'late'
    assert.equal(fs.existsSync(file('response')), success)
    const times = events.map(([, time]) => time)
    if (success) {
      assert.equal(outcome.value?.status, 0)
      times.push(readFileSync(file('response'), 'utf8'))
    } else {
      assert.match(outcome.reason?.message, /enumeration|cancelled|relay refused/u)
      assert.deepEqual(coverageSources(cwd), { [UNIT]: null, [BROWSER]: null, [LAYER]: null })
    }
    times.push(readFileSync(file('exit'), 'utf8'))
    assert.ok(times.every((time, i) => !i || BigInt(time) >= BigInt(times[i - 1])))
    assert.deepEqual(events.map(([event]) => event), mode === 'late' ? ['issued'] : success ? ['pending', 'issued'] : ['pending'])
    t.diagnostic(times.join(' '))
  })
}

for (const mode of ['duplicate', 'second', 'disconnect', 'revoke', 'expiry']) {
  test('pending coverage claim: ' + mode, { timeout: 5000 }, async t => {
    const gate = { id: BROWSER }
    const entry = { gate }
    const accepted = Promise.withResolvers()
    const ctx = { cwd: process.cwd(), mode: 'nested', nested: 'browser', runId: randomUUID(), records: new Map(),
      running: new Map([[BROWSER, entry]]), buildAbort: new AbortController(), onClaim: accepted.resolve }
    const endpoint = await prepareCoverageEndpoint(ctx, gate, mode === 'expiry' ? performance.now() + 500 : Infinity)
    t.after(() => endpoint.close())
    endpoint.activate(entry)
    const { path, context } = JSON.parse(endpoint.environment.DSH_COVERAGE_CLAIM)
    const socket = createConnection(path)
    t.after(() => socket.destroy())
    const closed = once(socket, 'close')
    const frame = JSON.stringify({ context, challenge: randomUUID() }) + '\n'
    let bytes = 0
    socket.on('data', chunk => { bytes += chunk.length })
    socket.write(frame)
    assert.equal(await accepted.promise, 'pending')
    if (mode === 'duplicate') socket.write(frame)
    if (mode === 'disconnect') socket.end()
    if (mode === 'revoke') endpoint.revoke()
    if (mode === 'second') {
      await assert.rejects(claimCoverage(ctx.cwd, BROWSER, { ...endpoint.environment }), /unavailable/u)
      endpoint.release()
    }
    await closed
    if (mode === 'revoke' || mode === 'expiry') assert.throws(() => endpoint.release(), /deadline/u)
    else endpoint.release()
    assert.equal(endpoint.completed, mode === 'second')
    assert.equal(bytes > 0, mode === 'second')
  })
}

const chromiumFixture = `
  const owner = coverageResources(attempt, control).browser
  const spawnBrowser = () => spawn(process.execPath, ['-e', 'process.once("message", () => process.exit(0))'], {
    detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  const close = async child => {
    const exit = once(child, 'close')
    child.send('close')
    await exit
  }
  const browser = child => ({
    newBrowserCDPSession: async () => ({
      send: async () => ({ processInfo: [{ type: 'browser', id: child.pid }] }),
      detach: async () => {},
    }),
    close: () => close(child),
  })
  await owner.reserve()
  let child
  try {
    const launch = async () => {
      child = spawnBrowser()
      return browser(child)
    }
    if (mode === 'stranger') child = spawnBrowser()
    const active = mode === 'stranger' ? browser(child) : await owner.launch(launch)
    if (mode === 'mismatch') active.newBrowserCDPSession = async () => ({
      send: async () => ({ processInfo: [{ type: 'browser', id: process.pid }] }),
      detach: async () => {},
    })
    await owner.start(active)
    if (mode === 'lost') active.newBrowserCDPSession = async () => { throw new Error('Chromium unconfirmed') }
    await owner.beforeClose(active)
    await active.close()
    await owner.closed()
  } finally {
    if (child?.connected) await close(child)
    writeFileSync('fixture-closed', 'yes')
  }
`

test('a matching launch handle and browser session allow confirmed exit', async t => {
  const { result } = ipcFixture(t, 'matched', chromiumFixture)
  assert.equal((await result).status, 0)
})

for (const mode of ['stranger', 'mismatch', 'lost']) {
  test('a unique process cannot substitute for verified Chromium: ' + mode, async t => {
    const { result, cwd } = ipcFixture(t, mode, chromiumFixture)
    await assert.rejects(result, /unconfirmed|Chromium|identity/u)
    assert.equal(readFileSync(join(cwd, 'fixture-closed'), 'utf8'), 'yes')
    assert.deepEqual(coverageSources(cwd), { [UNIT]: null, [BROWSER]: null, [LAYER]: null })
  })
}

test('a known child cannot disappear from the closure check by leaving its group', () => {
  const owner = { pid: 21, ppid: 20, pgid: 21, stat: 'S', startTime: 'first' }
  const child = { pid: 22, ppid: 21, pgid: 21, stat: 'S', startTime: 'second' }
  const resource = { owner, members: new Map() }
  trackMembers(resource, [owner, child])
  const moved = { ...child, ppid: 1, pgid: 22 }
  trackMembers(resource, [moved])
  assert.equal(resourceAlive(resource, [moved]), true)
  assert.equal(resourceAlive(resource, []), true)
})

test('an unrelated group member cannot confirm a browser child identity', () => {
  const owner = { pid: 21, ppid: 20, pgid: 21, stat: 'S', startTime: 'first' }
  const other = { pid: 22, ppid: 19, pgid: 21, stat: 'S', startTime: 'second' }
  const resource = { owner, members: new Map() }
  trackMembers(resource, [owner, other])
  assert.equal(resource.members.has(other.pid), false)
  assert.equal(resourceAlive(resource, []), true)
})

function observedProcess(pid) {
  const rows = parseProcessTable(execFileSync('ps', ['-axo', 'pid=,ppid=,pgid=,stat=,lstart='], { encoding: 'utf8' }))
  return rows.find(row => row.pid === pid && !row.stat.startsWith('Z'))
}

function assertUnitCleanup({ survivors, stubborn, terms, nested, cwd, stopped, child, state, recovered, sockets }) {
  assert.deepEqual(survivors, [], 'unit workers survived until monitor cleanup')
  if (stubborn) assert.equal(terms.size, 2)
  if (nested && stubborn) {
    const drained = BigInt(readFileSync(join(cwd, 'drained'), 'utf8'))
    const grace = cleanupGraceMs({ cleanupBudgetMs: DEFAULT_GATE_CLEANUP_BUDGET_MS })
    const outerUpgrade = stopped + BigInt(grace - 2 * TIMEOUT_EXIT_FALLBACK_MS) * 1_000_000n
    assert.ok(drained < outerUpgrade, 'unit cleanup must finish before outer escalation')
  }
  if (child) assert.notEqual(state.value[0], 0)
  else assert.match(state.reason.message, /cancelled/u)
  assert.equal(recovered, false)
  assert.equal(sockets.every(socket => socket.destroyed), true)
  assert.equal(fs.existsSync(join(cwd, 'late-start')), false)
  assert.deepEqual(coverageSources(cwd), { [UNIT]: null, [BROWSER]: null, [LAYER]: null })
}

async function unitCancellation(t, nested, stubborn = false) {
  const project = tempRepo()
  t.after(project.cleanup)
  const cwd = project.root
  const server = createServer()
  server.listen(join(cwd, 'watch'))
  await once(server, 'listening')
  const sockets = []
  const observed = []
  const terms = new Set()
  t.after(() => {
    for (const socket of sockets) socket.end()
    server.close()
  })
  const ready = Promise.withResolvers()
  let started = 0
  server.on('connection', socket => {
    sockets.push(socket)
    socket.once('data', data => {
      const pid = Number(data)
      assert.ok(Number.isSafeInteger(pid) && pid > 1)
      observed.push(observedProcess(pid))
      socket.on('data', () => terms.add(pid))
      if (++started === 2) ready.resolve()
    })
  })
  const testFiles = ['a', 'b', 'c'].map(name => join(cwd, 'tests', name + '.test.mjs'))
  for (const file of testFiles.slice(0, 2)) writeFileSync(file, `
    import { createConnection } from 'node:net'
    import { once } from 'node:events'
    const socket = createConnection('watch')
    if (${stubborn}) process.on('SIGTERM', () => {
      socket.write('term')
    })
    socket.once('connect', () => socket.write(String(process.pid)))
    socket.once('end', () => process.exit(1))
    await once(socket, 'close')
  `)
  writeFileSync(testFiles[2], "import { writeFileSync } from 'node:fs'; writeFileSync('late-start', 'yes')")
  writeFileSync(join(cwd, 'unit.mjs'), `
    import { withCoverageControl } from '${new URL('../../tools/gates/process.mjs', import.meta.url)}'
    import { startCoverage, LAYER } from '${new URL('../../tools/gates/coverage-bundle.mjs', import.meta.url)}'
    import { runUnitCoverage } from '${new URL('../../scripts/lanes/test-coverage.mjs', import.meta.url)}'
    import { writeFileSync } from 'node:fs'
    const cwd = process.cwd()
    const attempt = await startCoverage(cwd, LAYER)
    await withCoverageControl(attempt, control => runUnitCoverage({
      cwd, control, testFiles: ${JSON.stringify(testFiles)}, jobs: 2, outputDir: 'coverage',
    })).catch(() => {
      writeFileSync('drained', String(process.hrtime.bigint()))
      process.exitCode = 1
    })
  `)
  const env = { PATH: process.env.PATH, TMPDIR: cwd }
  const runId = randomUUID()
  claimRun(cwd, runId)
  const controller = new AbortController()
  const child = nested ? null : spawn(process.execPath, ['unit.mjs'], { cwd, env, stdio: 'ignore' })
  const result = child ? once(child, 'close') : runCoverageChild({
    cwd, runId, gateId: LAYER, attemptId: randomUUID(), args: ['unit.mjs'], env,
    timeout: 15_000, nested: 'private', control: { signal: controller.signal, deadline: Infinity, stopAt: Infinity },
  })
  const exits = ready.promise.then(() => Promise.all(sockets.map(socket => once(socket, 'close'))))
  const outcome = Promise.allSettled([result])
  let recovered = false
  const watchdog = setTimeout(() => {
    recovered = true
    for (const socket of sockets) socket.end()
  }, 20_000)
  t.after(() => clearTimeout(watchdog))
  await ready.promise
  assert.equal(observed.length, 2)
  assert.ok(observed.every(row => row?.startTime))
  const stopped = process.hrtime.bigint()
  if (child) child.kill('SIGTERM')
  else controller.abort(new Error('coverage unit cancelled'))
  const [state] = await outcome
  const survivors = observed.filter(row => observedProcess(row.pid)?.startTime === row.startTime)
  if (survivors.length) {
    recovered = true
    for (const socket of sockets) socket.end()
  }
  await exits
  assertUnitCleanup({ survivors, stubborn, terms, nested, cwd, stopped, child, state, recovered, sockets })
}

for (const nested of [false, true]) {
  test('unit cancellation stops queued and running files in ' + (nested ? 'gaps' : 'layered'), { timeout: 25_000 }, async t => {
    await unitCancellation(t, nested)
  })
}

for (const nested of [false, true]) {
  test('unit reaps a TERM-resistant test process in ' + (nested ? 'gaps' : 'layered'), { timeout: 25_000 }, async t => {
    await unitCancellation(t, nested, true)
  })
}

function writeLateUnitFixture(cwd, nested, initial) {
  writeFileSync(join(cwd, 'leaf.mjs'), `
    import { createConnection } from 'node:net'
    const socket = createConnection('watch')
    socket.once('connect', () => socket.write(String(process.pid)))
    socket.once('end', () => process.exit(0))
  `)
  writeFileSync(join(cwd, 'runner.mjs'), `
    import { spawn } from 'node:child_process'
    import { createConnection } from 'node:net'
    const startLeaf = () => spawn(process.execPath, ['leaf.mjs'], { stdio: ['ignore', 'inherit', 'inherit'] })
    if (${initial}) startLeaf()
    process.once('SIGTERM', startLeaf)
    const socket = createConnection('watch')
    socket.once('end', () => process.exit(0))
    process.once('message', () => socket.write(String(process.pid)))
  `)
  writeFileSync(join(cwd, 'layer.mjs'), `
    import { spawn } from 'node:child_process'
    import { writeFileSync } from 'node:fs'
    import { withCoverageControl, superviseUnit } from '${new URL('../../tools/gates/process.mjs', import.meta.url)}'
    import { startCoverage, LAYER } from '${new URL('../../tools/gates/coverage-bundle.mjs', import.meta.url)}'
    const attempt = await startCoverage(process.cwd(), LAYER)
    await withCoverageControl(attempt, async control => {
      await control.relay?.('unit:0', 'reserve')
      const child = spawn(process.execPath, ['runner.mjs'], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
      if (${nested}) process.once('message', () => child.send('ready'))
      const running = superviseUnit(control, child, 'unit:0')
      if (!${nested}) child.send('ready')
      await running
    }).catch(() => {
      writeFileSync('drained', String(process.hrtime.bigint()))
      process.exitCode = 1
    })
  `)
}

function assertLateUnitExit({ survivors, nested, state, cwd, stopped }) {
  assert.deepEqual(survivors, [], 'a late unit member survived until monitor cleanup')
  if (nested) {
    assert.match(state.reason.message, /cancelled/u)
    const drained = BigInt(readFileSync(join(cwd, 'drained'), 'utf8'))
    const grace = cleanupGraceMs({ cleanupBudgetMs: DEFAULT_GATE_CLEANUP_BUDGET_MS })
    assert.ok(drained < stopped + BigInt(grace - 2 * TIMEOUT_EXIT_FALLBACK_MS) * 1_000_000n)
  } else assert.notEqual(state.value[0], 0)
  assert.deepEqual(coverageSources(cwd), { [UNIT]: null, [BROWSER]: null, [LAYER]: null })
}

async function lateUnitCancellation(t, nested, initial) {
  const project = tempRepo()
  t.after(project.cleanup)
  const cwd = project.root
  const server = createServer()
  server.listen(join(cwd, 'watch'))
  await once(server, 'listening')
  const sockets = []
  const reports = []
  const ready = Promise.withResolvers()
  t.after(() => {
    for (const socket of sockets) socket.end()
    server.close()
  })
  server.on('connection', socket => {
    sockets.push(socket)
    socket.once('data', data => {
      const pid = Number(data)
      assert.ok(Number.isSafeInteger(pid) && pid > 1)
      reports.push(observedProcess(pid))
      if (reports.length === (initial ? 2 : 1)) ready.resolve()
    })
  })
  writeLateUnitFixture(cwd, nested, initial)
  const runId = randomUUID()
  claimRun(cwd, runId)
  const env = { PATH: process.env.PATH, TMPDIR: cwd }
  const controller = new AbortController()
  const child = nested ? null : spawn(process.execPath, ['layer.mjs'], { cwd, env, stdio: 'ignore' })
  const result = child ? once(child, 'close') : runCoverageChild({
    cwd, runId, gateId: LAYER, attemptId: randomUUID(), args: ['layer.mjs'], env,
    timeout: 15_000, nested: 'private', control: { signal: controller.signal, deadline: Infinity, stopAt: Infinity },
  })
  const outcome = Promise.allSettled([result])
  await ready.promise
  const runner = reports.find(row => reports.every(other => other.pid !== row.ppid))
  assert.ok(runner?.startTime)
  const initialMembers = reports.filter(row => row.ppid === runner.pid)
  assert.equal(initialMembers.length, initial ? 1 : 0)
  const stopped = process.hrtime.bigint()
  if (child) child.kill('SIGTERM')
  else controller.abort(new Error('coverage unit cancelled'))
  const [state] = await outcome
  const late = reports.filter(row => row.ppid === runner.pid && !initialMembers.includes(row))
  assert.equal(late.length, 1)
  const survivors = reports.filter(row => observedProcess(row.pid)?.startTime === row.startTime)
  for (const socket of sockets) socket.end()
  assertLateUnitExit({ survivors, nested, state, cwd, stopped })
}

for (const nested of [false, true]) {
  test('unit upgrade checks descendants launched after TERM in ' + (nested ? 'gaps' : 'layered'), { timeout: 25_000 }, async t => {
    await lateUnitCancellation(t, nested, false)
  })
}

test('unit upgrade rechecks descendants created after the first wave', { timeout: 25_000 }, async t => {
  await lateUnitCancellation(t, false, true)
})

test('a unit owner exiting early leaves an inherited pipe and an unverified descendant', { timeout: 25_000 }, async t => {
  const project = tempRepo()
  t.after(project.cleanup)
  const cwd = project.root
  const server = createServer()
  server.listen(join(cwd, 'watch'))
  await once(server, 'listening')
  t.after(() => server.close())
  const connected = once(server, 'connection')
  writeFileSync(join(cwd, 'leaf.mjs'), `
    import { createConnection } from 'node:net'
    const socket = createConnection('watch')
    socket.on('connect', () => { socket.write(String(process.pid)); process.send('ready') })
    socket.on('end', () => process.exit(0))
    process.on('SIGTERM', () => socket.write('unexpected TERM'))
  `)
  writeFileSync(join(cwd, 'runner.mjs'), `
    import { spawn } from 'node:child_process'
    import { once } from 'node:events'
    const leaf = spawn(process.execPath, ['leaf.mjs'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
    await Promise.all([once(leaf, 'message'), once(process, 'message')])
    process.exit(0)
  `)
  writeFileSync(join(cwd, 'layer.mjs'), `
    import { spawn } from 'node:child_process'
    import { withCoverageControl, superviseUnit } from '${new URL('../../tools/gates/process.mjs', import.meta.url)}'
    import { startCoverage, LAYER } from '${new URL('../../tools/gates/coverage-bundle.mjs', import.meta.url)}'
    const attempt = await startCoverage(process.cwd(), LAYER)
    await withCoverageControl(attempt, async control => {
      await control.relay('unit:0', 'reserve')
      const child = spawn(process.execPath, ['runner.mjs'], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
      process.once('message', message => {
        if (message.type === 'ack' && message.sequence === 2) child.send('exit')
      })
      await superviseUnit(control, child, 'unit:0')
    }).catch(() => { process.exitCode = 1 })
  `)
  const runId = randomUUID()
  claimRun(cwd, runId)
  const result = runCoverageChild({
    cwd, runId, gateId: LAYER, attemptId: randomUUID(), args: ['layer.mjs'],
    env: { PATH: process.env.PATH, TMPDIR: cwd }, timeout: 15_000, nested: 'private',
  })
  const rejected = assert.rejects(result, /unconfirmed|disconnect|pipes/u)
  const [socket] = await connected
  t.after(() => socket.end())
  const [data] = await once(socket, 'data')
  const member = observedProcess(Number(data))
  assert.ok(member?.startTime)
  let signalled = false
  socket.on('data', () => { signalled = true })
  await rejected
  const surviving = observedProcess(member.pid)
  assert.equal(surviving?.startTime, member.startTime)
  assert.equal(signalled, false)
  const closed = once(socket, 'close')
  socket.end()
  await closed
  assert.deepEqual(coverageSources(cwd), { [UNIT]: null, [BROWSER]: null, [LAYER]: null })
})

test('cancelling a coverage publication during lock acquisition preserves the old index', async t => {
  const { cwd } = gapFixture(t)
  const path = join(cwd, '.dsh-cowork/gates/coverage-index/current.json')
  const before = readFileSync(path)
  const replacement = writeReusableReports(cwd, artifact, false)
  const controller = new AbortController()
  await withBuildLock(cwd, async () => {
    const pending = publishStandalone(cwd, [replacement.ref], undefined, { signal: controller.signal })
    await new Promise(resolve => setImmediate(resolve))
    controller.abort()
    await assert.rejects(pending, /cancel|abort/u)
  })
  assert.deepEqual(readFileSync(path), before)
})

test('a stopped publication removes its staged index without replacing the original', async t => {
  const { cwd } = gapFixture(t)
  const dir = join(cwd, '.dsh-cowork/gates/coverage-index')
  const path = join(dir, 'current.json')
  const before = readFileSync(path)
  const controller = new AbortController()
  const original = fs.fsyncSync
  const cancel = fd => {
    original(fd)
    if (fs.readdirSync(dir).some(name => name.startsWith('current.json.'))) controller.abort()
  }
  fs.fsyncSync = cancel
  syncBuiltinESMExports()
  try {
    await assert.rejects(publishStandalone(cwd, [], undefined, { signal: controller.signal }), /cancelled/u)
    assert.deepEqual(readFileSync(path), before)
    assert.deepEqual(fs.readdirSync(dir), ['current.json'])
  } finally {
    fs.fsyncSync = original
    syncBuiltinESMExports()
  }
})

test('a directory sync failure after rename reports a committed index', async t => {
  const { cwd } = gapFixture(t)
  const path = join(cwd, '.dsh-cowork/gates/coverage-index/current.json')
  const before = readFileSync(path)
  const sync = fs.fsyncSync
  let committed = false
  fs.fsyncSync = fd => {
    if (!readFileSync(path).equals(before)) {
      committed = true
      throw new Error('directory sync fixture')
    }
    sync(fd)
  }
  syncBuiltinESMExports()
  try {
    await assert.rejects(publishStandalone(cwd, []), /publication committed/u)
    assert.equal(committed, true)
    assert.equal(coverageSources(cwd)[LAYER], null)
  } finally {
    fs.fsyncSync = sync
    syncBuiltinESMExports()
  }
})

function gapFixture(t) {
  const project = tempRepo()
  t.after(project.cleanup)
  const cwd = project.root
  writeJson(join(cwd, 'tests/e2e/manifest.json'), { scenarios: [] })
  const { ref } = writeReusableReports(cwd, artifact)
  const gate = { id: 'coverage-gaps' }
  const entry = { gate }
  const ctx = {
    cwd, mode: 'quick', runId: 'gaps', env: {}, records: new Map(), coverageIndex: coverageIndex(cwd),
    running: new Map([[gate.id, entry]]), buildAbort: new AbortController(),
  }
  const proof = join(readCoverage(cwd, ref).dir, 'success.json')
  const start = async () => {
    const endpoint = await prepareCoverageEndpoint(ctx, gate, Infinity)
    endpoint.activate(entry)
    t.after(() => endpoint.close())
    return () => claimCoverage(cwd, gate.id, {
      ...endpoint.environment, DSH_GATE_RUN: ctx.runId, DSH_GATE_MODE: ctx.mode, DSH_GATE_ID: gate.id,
    })
  }
  return { cwd, ctx, proof, start }
}

test('only passed or reused rows supply a current coverage reference', t => {
  const { cwd, ctx } = gapFixture(t)
  const sources = coverageSources(cwd)
  for (const state of ['failed', 'skipped', 'pending', 'running']) {
    ctx.records.set(LAYER, { state, coverageRef: sources[LAYER] })
    assert.equal(gateSources(ctx, 'coverage-gaps')[LAYER], null, state)
  }
  for (const state of ['passed', 'reused', 'not-selected']) {
    ctx.records.set(LAYER, { state, coverageRef: sources[LAYER] })
    assert.deepEqual(gateSources(ctx, 'coverage-gaps')[LAYER], sources[LAYER])
  }
})

test('an explicitly skipped unit cannot inherit a matching old layer', async t => {
  const { cwd, ctx, start } = gapFixture(t)
  ctx.records.set(UNIT, { state: 'skipped' })
  const authorization = await (await start())()
  assert.equal(authorization.sources[UNIT], null)
  assert.equal(authorization.participates, true)
  let runs = 0
  await assert.rejects(collectCoverageGaps({
    cwd, base: 'main', artifact, changedPaths: [], surfaceKeys: [], authorization,
    runLayered: () => { runs++ },
  }), /current layered coverage unavailable/u)
  assert.equal(runs, 0)
})

test('a missing historical layer proof permits one private fallback only without participants', async t => {
  const { cwd, proof, start } = gapFixture(t)
  rmSync(proof)
  const authorization = await (await start())()
  assert.equal(authorization.participates, false)
  assert.equal(authorization.sources[LAYER], null)
  let runs = 0
  const report = await collectCoverageGaps({
    cwd, base: 'main', artifact, changedPaths: [], surfaceKeys: [], authorization,
    runLayered: () => {
      runs++
      return { status: 0, ref: writeReusableReports(cwd, artifact, false).ref }
    },
  })
  assert.equal(report.reused, false)
  assert.equal(runs, 1)
})

test('a coverage lane cannot replace a previous result in the same run', t => {
  const { cwd } = gapFixture(t)
  const ref = coverageSources(cwd)[UNIT]
  const path = laneResultPath(cwd, ref.runId, UNIT)
  const before = readFileSync(path)
  const lane = JSON.parse(before)
  assert.throws(() => writeLaneResult({ ...lane, cwd, results: { ...lane.results, marker: 1 } }), /EEXIST/u)
  assert.deepEqual(readFileSync(path), before)
})

test('a final deadline failure leaves the accepted layer unavailable to gaps', async t => {
  const { cwd, ctx, start } = gapFixture(t)
  const sources = coverageSources(cwd)
  const layer = sources[LAYER]
  ctx.runId = layer.runId
  const current = { id: LAYER, state: 'running', coverageAttempt: layer.attemptId }
  ctx.records.set(LAYER, current)
  writeJson(join(cwd, '.dsh-cowork/gates', layer.runId, 'layered-ref.json'), layer)
  const original = performance.now.bind(performance)
  const deadline = original() + 60_000
  t.mock.method(performance, 'now', () => current.coverageRef ? deadline : original())
  assert.throws(() => acceptBuildResult(ctx, { id: LAYER }, deadline), /build deadline exceeded/u)
  t.mock.restoreAll()
  assert.deepEqual(current.coverageRef, layer)
  current.state = 'failed'
  const authorization = await (await start())()
  assert.equal(authorization.participates, true)
  assert.equal(authorization.sources[LAYER], null)
  let runs = 0
  await assert.rejects(collectCoverageGaps({
    cwd, base: 'main', artifact, changedPaths: [], surfaceKeys: [], authorization,
    runLayered: () => { runs++ },
  }), /current layered coverage unavailable/u)
  assert.equal(runs, 0)
})

test('unavailable historical proof stays unavailable when restored before the claim', async t => {
  const { proof, start } = gapFixture(t)
  const bytes = readFileSync(proof)
  writeFileSync(proof, '{}')
  const request = await start()
  writeFileSync(proof, bytes)
  const authorization = await request()
  assert.equal(authorization.participates, false)
  assert.equal(authorization.sources[LAYER], null)
})

test('a damaged historical layer never overrides an explicitly missing producer', async t => {
  const { cwd, ctx, proof, start } = gapFixture(t)
  writeFileSync(proof, '{}')
  ctx.records.set(UNIT, { state: 'skipped' })
  const authorization = await (await start())()
  assert.equal(authorization.participates, true)
  assert.equal(authorization.sources[UNIT], null)
  let runs = 0
  await assert.rejects(collectCoverageGaps({
    cwd, base: 'main', artifact, changedPaths: [], surfaceKeys: [], authorization,
    runLayered: () => { runs++ },
  }), /current layered coverage unavailable/u)
  assert.equal(runs, 0)
})

test('the static browser floor contract accepts complete floors and rejects every gap shape', () => {
  const byPath = new Map([
    ['src/client/a.tsx', { lane: 'browser' }],
    ['src/client/blocked.tsx', { lane: 'browser' }],
    ['src/client/model.ts', { lane: 'unit' }],
  ])
  const blocked = { 'src/client/blocked.tsx': { reason: 'host capability missing' } }
  const complete = {
    version: 1,
    files: {
      'src/client/a.tsx': { lineCoverage: 100, functionCoverage: 90 },
    },
  }
  assert.deepEqual(browserFloorFileProblems(complete, byPath, { blocked }).failures, [])

  const missing = browserFloorFileProblems({ version: 1, files: {} }, byPath, { blocked })
  assert.ok(missing.failures.some((failure) => failure.includes('reviewed browser floors are missing src/client/a.tsx')))
  assert.equal(missing.failures.some((failure) => failure.includes('blocked.tsx')), false)

  const malformed = browserFloorFileProblems({
    version: 1,
    files: {
      'src/client/a.tsx': { lineCoverage: 101, extra: true },
      'src/client/model.ts': { lineCoverage: 100 },
    },
  }, byPath, { blocked })
  assert.ok(malformed.failures.some((failure) => failure.includes('floor src/client/a.tsx.lineCoverage must be a number in 0..100')))
  assert.ok(malformed.failures.some((failure) => failure.includes('floor for src/client/a.tsx has unknown key extra')))
  assert.ok(malformed.failures.some((failure) => failure.includes('floor names no browser source file: src/client/model.ts')))
})

test('the real repository passes the static coverage contract', () => {
  assert.deepEqual(coverageContractProblems(resolve(import.meta.dirname, '../..')), [])
})

test('changed-file gaps union declared lanes, name missing records, and skip type-only files', () => {
  const project = tempRepo()
  try {
    writeFileSync(join(project.root, 'src', 'a.ts'), 'export const a = 1\nexport const b = 2\n')
    writeFileSync(join(project.root, 'src', 'type-only.ts'), 'export interface Shape { read(): number }\n')
    const unitRecords = new Map([
      ['src/a.ts', { lines: new Map([[1, 1], [2, 0], [5, 0]]) }],
    ])
    const browserRecords = new Map([
      ['src/a.ts', { lines: new Map([[5, 0], [6, 1]]) }],
    ])
    const gaps = changedFileGaps({
      cwd: project.root,
      changedPaths: ['src/a.ts', 'src/type-only.ts', 'src/missing.tsx', 'docs/testing.md'],
      unitRecords,
      browserRecords,
    })
    assert.deepEqual(gaps, [
      { file: 'src/a.ts', hasRecord: true, lines: [2, 5] },
      { file: 'src/missing.tsx', hasRecord: false, lines: [] },
    ])
  } finally {
    project.cleanup()
  }
})

test('report reuse requires the exact gate-artifact identity and both LCOV files', () => {
  const project = tempRepo()
  try {
    const { browser } = writeReusableReports(project.root, artifact)
    assert.equal(reportsMatchArtifact({ cwd: project.root, artifact }), true)
    assert.equal(reportsMatchArtifact({
      cwd: project.root,
      artifact: { ...artifact, porcelain: ['?? src/a.ts'] },
    }), false)
    rmSync(join(browser.dir, 'browser.lcov'))
    assert.equal(reportsMatchArtifact({ cwd: project.root, artifact }), false)
  } finally {
    project.cleanup()
  }
})

test('the gap report reuses matching reports, prints both lists, and only runs the lane when identity changes', async () => {
  const project = tempRepo()
  try {
    writeFileSync(join(project.root, 'src', 'a.ts'), 'export const a = 1\nexport const b = 2\n')
    writeJson(join(project.root, 'tests', 'e2e', 'manifest.json'), {
      scenarios: [{ id: 'covered', mode: 'keyless', covers: ['tool:covered'] }],
    })
    writeReusableReports(project.root, artifact)
    let runs = 0
    const reused = await collectCoverageGaps({
      base: 'main',
      cwd: project.root,
      artifact,
      changedPaths: ['src/a.ts'],
      surfaceKeys: ['tool:covered', 'tool:missing'],
      runLayered: () => {
        runs += 1
        return { status: 0 }
      },
    })
    assert.equal(runs, 0)
    assert.equal(reused.reused, true)
    assert.equal(reused.exitCode, 0)
    assert.equal(reused.coverageOk, true)
    assert.deepEqual(reused.fileGaps, [{ file: 'src/a.ts', hasRecord: true, lines: [2] }])
    assert.deepEqual(reused.missingSurfaces, ['tool:missing'])
    const rendered = formatCoverageGaps(reused)
    assert.match(rendered, /reused existing reports/)
    assert.match(rendered, /src\/a\.ts: 2/)
    assert.match(rendered, /tool:missing/)

    const changedIdentity = { ...artifact, porcelain: ['?? src/a.ts'] }
    const fresh = await collectCoverageGaps({
      base: 'main',
      cwd: project.root,
      artifact: changedIdentity,
      changedPaths: ['src/a.ts'],
      surfaceKeys: ['tool:covered'],
      runLayered: () => {
        runs += 1
        return { status: 0, ref: writeReusableReports(project.root, changedIdentity).ref }
      },
    })
    assert.equal(runs, 1)
    assert.equal(fresh.reused, false)
  } finally {
    project.cleanup()
  }
})

test('manifest coverage is a set-membership check over every scenario mode', () => {
  const manifest = {
    scenarios: [
      { mode: 'keyless', covers: ['tool:a'] },
      { mode: 'live-model', covers: ['tool:b'] },
    ],
  }
  assert.deepEqual(missingManifestCovers(manifest, ['tool:a', 'tool:b', 'tool:c']), ['tool:c'])
})

test('a changed tool owner maps to its public surface key', async () => {
  const keys = await changedSurfaceKeys(['src/tools/route.ts'])
  assert.ok(keys.includes('tool:cowork_route'))
})

test('the gap report reaches HEAVY_GAP_REPORT only when the heavy workflow sets it', () => {
  const project = tempRepo()
  try {
    const report = {
      artifact: { resolved: { baseSha: 'b'.repeat(40), headSha: 'a'.repeat(40) } },
      reused: false,
      coverageOk: true,
      fileGaps: [],
      missingSurfaces: [],
    }
    const path = join(project.root, 'coverage-gaps.txt')
    const printed = []
    emitCoverageGaps(report, { env: { HEAVY_GAP_REPORT: path }, stdout: (text) => printed.push(text) })
    assert.equal(printed.length, 1)
    assert.equal(readFileSync(path, 'utf8'), printed[0])
    assert.match(printed[0], /coverage gaps: base bbbbbbbbbbbb head aaaaaaaaaaaa/u)

    const refuse = () => {
      throw new Error('must not write without HEAVY_GAP_REPORT')
    }
    emitCoverageGaps(report, { env: {}, stdout: () => {}, write: refuse })
    emitCoverageGaps(report, { env: { HEAVY_GAP_REPORT: '' }, stdout: () => {}, write: refuse })
  } finally {
    project.cleanup()
  }
})
