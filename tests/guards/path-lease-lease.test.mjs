import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  acquireLease, checkLease, clockResetLeases, listLeases, releaseLease,
  renewLease, updateLease, whoLease,
} from '../../tools/path-lease/lease.mjs'
import {
  CONFLICT_RULE_VERSION, FOLD_RULE_VERSION, PathLeaseError, assertBaseRef,
  assertNodeVersion, foldPath, parseRequestPath, parseRequestPaths,
  readChangesForCheck, sanitizeText, uncoveredChanges,
} from '../../tools/path-lease/paths.mjs'
import { runCli } from '../../tools/path-lease/cli.mjs'
import {
  closeStore, insertLeaseRow, openReadStore, openStore, readEvents, readHeader,
  readLeasePaths, readLeaseRow, readLeaseRows, replaceLeasePaths,
  runWriteTransaction, writeEvent,
} from '../../tools/path-lease/store.mjs'
const HERE = dirname(fileURLToPath(import.meta.url))
const LEASE_MODULE = pathToFileURL(join(HERE, '../../tools/path-lease/lease.mjs')).href
const TMP_REAL = realpathSync(tmpdir())
const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-01-01T00:10:00.000Z'
const T2 = '2026-01-02T00:00:00.000Z'
const T3 = '2026-01-03T00:00:00.000Z'
function tmpDir(t, prefix = 'pl-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  assert.ok(dir.startsWith(TMP_REAL + sep), 'temp directory must live under tmpdir')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function git(cwd, args) {
  assert.ok(realpathSync(cwd).startsWith(TMP_REAL + sep), 'git must run inside a temp repository')
  const result = spawnSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' })
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

function commit(repo, message, files = [], options = {}) {
  for (const [name, content] of files) {
    mkdirSync(dirname(join(repo, name)), { recursive: true })
    if (options.symlink) symlinkSync(content, join(repo, name))
    else writeFileSync(join(repo, name), content)
    git(repo, ['add', name])
  }

  git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', message])
  return git(repo, ['rev-parse', 'HEAD']).trim()
}

function makeRepo(t, prefix = 'pl-repo-') {
  const repo = tmpDir(t, prefix)
  git(repo, ['init', '-b', 'main'])
  commit(repo, 'init', [['.gitignore', '.dsh-cowork/\n'], ['seed.txt', 'seed\n']])
  return repo
}

function clk(value) {
  return () => new Date(value)
}

function dbFor(root) {
  return join(root, '.dsh-cowork', 'plan-shared', 'path-leases.db')
}

function leaseInput(root, overrides = {}) {
  return { dbPath: dbFor(root), root, planKey: 'RT', taskKey: 'T1', session: 'S1', paths: ['src/a.ts'], clock: clk(T0), ...overrides, }
}

function assertCode(fn, code, exitCode = 1) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof PathLeaseError, `expected PathLeaseError, got ${error}`)
    assert.equal(error.code, code)
    assert.equal(error.exitCode, exitCode)
    return true
  })
}

function assertCodeMessage(fn, code, messagePattern, exitCode = 1) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof PathLeaseError, `expected PathLeaseError, got ${error}`)
    assert.equal(error.code, code)
    assert.equal(error.exitCode, exitCode)
    assert.match(error.message, messagePattern)
    return true
  })
}

async function cli(argv, options = {}) {
  let out = ''
  let err = ''
  const exitCode = await runCli(argv, { ...options, stdout: { write: (text) => {
    out += text
  }
  }, stderr: { write: (text) => {
    err += text
  }
  }, })
  return { exitCode, out, err }
}

function workerCode() {
  return `const mod = await import(${JSON.stringify(LEASE_MODULE)});
process.stdout.write('READY\\n');
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const { fn, input, now } = JSON.parse(Buffer.concat(chunks).toString());
input.clock = () => new Date(now);
try {
  const result = await mod[fn](input);
  process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n');
} catch (error) {
  process.stdout.write(JSON.stringify({
    ok: false, code: error.code, message: error.message, exitCode: error.exitCode,
  }) + '\\n');
}`
}

function startWorker(fn, input) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode()], { stdio: ['pipe', 'pipe', 'pipe'], env: GIT_ENV, })
  let out = ''
  let err = ''
  child.stdout.on('data', (chunk) => {
    out += chunk
  })
  child.stderr.on('data', (chunk) => {
    err += chunk
  })
  const exited = new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code, signal) => resolve({ code, signal }))
  })
  const send = () => {
    child.stdin.end(JSON.stringify({ fn, input, now: input.clock().toISOString() }))
  }

  return { child, exited, send, getOut: () => out, getErr: () => err }
}

async function waitReady(worker) {
  const started = Date.now()
  while (!worker.getOut().includes('READY\n')) {
    if (worker.child.exitCode !== null || Date.now() - started > 4000) {
      throw new Error(`worker failed to start: ${worker.getErr()}`)
    }

    await new Promise((resolve) => setTimeout(resolve, 10))
  }

  const [line] = worker.getOut().split('\n')
  assert.equal(line.trim(), 'READY')
}

const WORKER_EXIT_TIMEOUT_MS = 15_000

async function waitForExit(workers) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('lease workers did not exit')), WORKER_EXIT_TIMEOUT_MS)
  })
  try {
    await Promise.race([Promise.all(workers.map((worker) => worker.exited)), timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function race(fnInputs) {
  const workers = fnInputs.map(([fn, input]) => startWorker(fn, input))
  try {
    await Promise.all(workers.map(waitReady))
    for (const worker of workers) worker.send()
    await waitForExit(workers)
    return workers.map((worker) => {
      const lines = worker.getOut().trim().split('\n')
      assert.equal(lines[0].trim(), 'READY', worker.getErr())
      assert.equal(lines.length, 2, `unexpected worker output: ${worker.getOut()}\n${worker.getErr()}`)
      return JSON.parse(lines[1])
    })
  } finally {
    for (const { child } of workers) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    await waitForExit(workers)
  }
}

test('node version, text sanitization, and path syntax table', () => {
  assert.doesNotThrow(() => assertNodeVersion('22.19.0'))
  assert.throws(() => assertNodeVersion('22.18.0'), (error) => error.code === 'node_version_unsupported' && error.exitCode === 2)
  assert.equal(sanitizeText('a\nb\u001b[31m'), 'a\\u000ab\\u001b[31m')
  assert.equal(foldPath('CAFÉ'), foldPath('cafe\u0301'))
  const invalid = [ '', ' a', 'a ', '/abs', 'C:/abs', 'a\\b', 'a/*', 'a?b', 'a[0]', '{a,b}', '!a',
  '.', '..', './a', 'a/../b', 'a//b', 'a//', '/', './', 'a\u0001', 'a\nb',
  ]
  for (const input of invalid) {
    assert.throws(
      () => parseRequestPath(input),
      (error) => ['invalid_path', 'invalid_request'].includes(error.code) &&
        error.exitCode === 2,
      `expected invalid for ${JSON.stringify(input)}`,
    )
  }

  const root = mkdtempSync(join(tmpdir(), 'pl-syn-'))
  try {
    git(root, ['init', '-b', 'main'])
    const glob = parseRequestPath('src/**')
    assert.equal(glob.kind, 'dir')
    assert.equal(glob.display, 'src/')
    const parsed = parseRequestPaths(root, ['src/**', 'src/', 'src/b', 'src/a'])
    assert.deepEqual(parsed.map((item) => item.display), ['src/', 'src/a', 'src/b'])
    assert.throws(() => parseRequestPaths(root, []), (error) => error.code === 'invalid_path')
    mkdirSync(join(root, 'dir'))
    writeFileSync(join(root, 'file'), 'x')
    assert.throws(() => parseRequestPaths(root, ['dir']), (error) => error.code === 'path_kind_mismatch')
    assert.throws(() => parseRequestPaths(root, ['file/']), (error) => error.code === 'path_kind_mismatch')
    assert.equal(parseRequestPaths(root, ['missing/child']).length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test('identity and request validation reject malformed input without creating a database', () => {
  const root = mkdtempSync(join(tmpdir(), 'pl-val-'))
  try {
    const base = leaseInput(root)
    const cases = [
      [{ planKey: '-bad' }, '--plan'],
      [{ taskKey: 'bad key' }, '--task'],
      [{ session: ' s ' }, '--session'],
      [{ session: 's\t1' }, '--session'],
      [{ issue: 'DSHC-0' }, '--issue'],
      [{ issue: 'x' }, '--issue'],
      [{ ttlMinutes: 4 }, '--ttl-minutes'],
      [{ ttlMinutes: 10_081 }, '--ttl-minutes'],
      [{ ttlMinutes: 5.5 }, '--ttl-minutes'],
    ]
    for (const [patch, label] of cases) {
      assert.throws(
        () => acquireLease({ ...base, ...patch }),
        (error) => error.code === 'invalid_request' &&
          error.message.includes(label) && error.exitCode === 2,
      )
    }

    assert.equal(existsSync(dbFor(root)), false)
    assert.throws(() => acquireLease({ ...base, paths: [] }), (error) => error.code === 'invalid_path')
    assert.equal(existsSync(dbFor(root)), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test('path normalization, symlink prefixes, real filesystem kinds, and conflicts', () => {
  const root = mkdtempSync(join(tmpdir(), 'pl-paths-'))
  try {
    git(root, ['init', '-b', 'main'])
    mkdirSync(join(root, 'A'))
    mkdirSync(join(root, 'dir'))
    writeFileSync(join(root, 'z'), 'upper')
    writeFileSync(join(root, 'dir', 'x'), 'x')
    symlinkSync('dir/x', join(root, 'link'))
    assert.throws(() => parseRequestPaths(root, ['link']), (error) => error.code === 'symlink_in_path')
    assert.throws(() => parseRequestPaths(root, ['link/x']), (error) => error.code === 'symlink_in_path')
    assert.equal(parseRequestPaths(root, ['dir/x'])[0].kind, 'file')
    assert.throws(() => parseRequestPaths(root, ['dir/x/']), (error) => error.code === 'path_kind_mismatch')
    assert.throws(() => parseRequestPaths(root, ['dir']), (error) => error.code === 'path_kind_mismatch')
    assert.throws(() => parseRequestPaths(root, ['z/']), (error) => error.code === 'path_kind_mismatch')
    assert.deepEqual( parseRequestPaths(root, ['A/**']).map((p) => p.pathKey), parseRequestPaths(root, ['A/']).map((p) => p.pathKey), )
    assert.equal(parseRequestPath('A').pathKey, parseRequestPath('a').pathKey)
    assert.equal(parseRequestPath('caf\u00e9').pathKey, parseRequestPath('cafe\u0301').pathKey)
    const dbPath = dbFor(root)
    const missingWho = whoLease({ dbPath, path: 'src/a.ts', clock: clk(T0) })
    assert.equal(missingWho.database, 'missing')
    assert.equal(existsSync(dbPath), false)
    const first = acquireLease({ ...leaseInput(root, { dbPath }), paths: ['A/'], clock: clk(T0) })
    assert.equal(first.lease.generation, 1)
    assertCode(() => acquireLease({ ...leaseInput(root, { dbPath, taskKey: 'T2', session: 'S2' }), paths: ['a/'], clock: clk(T0), }), 'lease_conflict')
    const dirLease = acquireLease({ ...leaseInput(root, { dbPath, taskKey: 'T3', session: 'S3' }), paths: ['dir/'], clock: clk(T0), })
    assert.equal(dirLease.lease.paths[0].kind, 'dir')
    assertCode(() => acquireLease({ ...leaseInput(root, { dbPath, taskKey: 'T4', session: 'S4' }), paths: ['dir/x'], clock: clk(T0), }), 'lease_conflict')
    const uncovered = uncoveredChanges([parseRequestPath('a')], ['a/b'])
    assert.equal(uncovered.length, 1)
    const boundaryA = acquireLease({ ...leaseInput(root, { dbPath, taskKey: 'T5', session: 'S5' }), paths: ['src/a'], clock: clk(T0) })
    const boundaryAB = acquireLease({ ...leaseInput(root, { dbPath, taskKey: 'T6', session: 'S6' }), paths: ['src/ab'], clock: clk(T0) })
    assert.equal(boundaryA.lease.generation, 1)
    assert.equal(boundaryAB.lease.generation, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test('real temp filesystem folds NFC/NFD names and case variants to one lease key', () => {
  const root = mkdtempSync(join(tmpdir(), 'pl-fs-'))
  try {
    git(root, ['init', '-b', 'main'])
    const nfc = 'caf\u00e9'
    const nfd = 'cafe\u0301'
    writeFileSync(join(root, nfc), 'x')
    mkdirSync(join(root, 'A'))
    writeFileSync(join(root, 'A', 'f'), 'x')
    assert.equal(lstatSync(join(root, nfc)).isFile(), true)
    const parsedNfc = parseRequestPaths(root, [nfc])
    const parsedNfd = parseRequestPaths(root, [nfd])
    assert.equal(parsedNfc[0].pathKey, parsedNfd[0].pathKey)
    const dbPath = dbFor(root)
    const acquired = acquireLease({ ...leaseInput(root, { dbPath }), paths: [nfc], clock: clk(T0) })
    assert.equal(acquired.lease.paths[0].path, parsedNfd[0].display)
    assertCode(() => acquireLease({ ...leaseInput(root, { dbPath, taskKey: 'T2', session: 'S2' }), paths: [nfd], clock: clk(T0) }), 'lease_conflict')
    const upper = acquireLease({ ...leaseInput(root, { dbPath, taskKey: 'T3', session: 'S3' }), paths: ['A/'], clock: clk(T0) })
    assert.equal(upper.lease.paths[0].path, 'A/')
    assertCode(() => acquireLease({ ...leaseInput(root, { dbPath, taskKey: 'T4', session: 'S4' }), paths: ['a/'], clock: clk(T0) }), 'lease_conflict')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
function checkAliasPrefix(t, original) {
  const root = makeRepo(t)
  const base = git(root, ['rev-parse', 'HEAD']).trim()
  const nfc = original.normalize('NFC')
  const paths = [`${original}/file`, `${original}/`]
  const input = leaseInput(root, { paths })
  acquireLease(input)
  const link = join(root, 'link')
  symlinkSync('seed.txt', link)
  const originalStat = fs.lstatSync
  const originalRead = fs.readdirSync
  let hasDirectory = false
  let hasSymlink = true
  // Model a filesystem that distinguishes the two spellings even on macOS.
  t.mock.method(fs, 'lstatSync', (path, ...args) => {
    if (path === join(root, original)) return originalStat(hasSymlink ? link : root, ...args)
    if (path === join(root, nfc) && hasDirectory) return originalStat(root, ...args)
    return originalStat(path, ...args)
  })
  t.mock.method(fs, 'readdirSync', (path, ...args) => {
    const entries = originalRead(path, ...args)
    if (path !== root || args.length) return entries
    return [...entries, original, ...(hasDirectory ? [nfc] : [])]
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  for (hasDirectory of [false, true]) {
    for (const path of paths) {
      const request = { ...input, paths: [path] }
      assertCode(() => acquireLease(request), 'symlink_in_path', 2)
      assertCode(() => updateLease({ ...request, generation: 1 }), 'symlink_in_path', 2)
    }
    assertCode(() => checkLease({ ...input, base, generation: 1 }), 'symlink_in_lease')
  }
  hasSymlink = false
  assertCode(() => acquireLease(input), 'invalid_path', 2)
  assertCode(() => checkLease({ ...input, base, generation: 1 }), 'invalid_path', 2)
}

test('NFD prefixes in requests and stored leases cannot bypass symlink checks', (t) => {
  checkAliasPrefix(t, 'Cafe\u0301')
})

test('stored ASCII prefixes detect canonically equivalent Unicode symlinks', (t) => {
  checkAliasPrefix(t, '\u212a')
})

test('leased directory rejects symlinks, including tracked symlinks', () => {
  const plain = mkdtempSync(join(tmpdir(), 'pl-sym-'))
  try {
    git(plain, ['init', '-b', 'main'])
    mkdirSync(join(plain, 'src'))
    symlinkSync('../seed.txt', join(plain, 'src', 'local-link'))
    assert.throws(() => parseRequestPaths(plain, ['src/']), (error) => error.code === 'symlink_in_directory')
  } finally {
    rmSync(plain, { recursive: true, force: true })
  }

  const root = mkdtempSync(join(tmpdir(), 'pl-symrepo-'))
  try {
    git(root, ['init', '-b', 'main'])
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'src', 'a.ts'), 'a\n')
    symlinkSync('a.ts', join(root, 'src', 'tracked-link'))
    git(root, ['add', 'src/a.ts', 'src/tracked-link'])
    git(root, ['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-m', 'init'])
    assert.throws(() => parseRequestPaths(root, ['src/']), (error) => error.code === 'symlink_in_directory')
    const file = parseRequestPaths(root, ['src/a.ts'])
    assert.equal(file[0].kind, 'file')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test('lease lifecycle: acquire, conflict, renew, update, release, list, who', () => {
  const root = mkdtempSync(join(tmpdir(), 'pl-life-'))
  try {
    const dbPath = dbFor(root)
    assert.equal(listLeases({ dbPath, clock: clk(T0) }).database, 'missing')
    assert.equal(existsSync(dbPath), false)
    const acquired = acquireLease({ ...leaseInput(root, { dbPath }) })
    assert.equal(acquired.acquired, true)
    assert.equal(acquired.lease.leaseId, 'RT:T1')
    assert.equal(acquired.lease.expiresAt, '2026-01-01T12:00:00.000Z')
    const eventsBefore = readEvents(openReadStore(dbPath))
    assert.equal(eventsBefore.length, 1)
    const repeated = acquireLease({ ...leaseInput(root, { dbPath }), clock: clk(T0) })
    assert.equal(repeated.acquired, false)
    assert.equal(repeated.lease.generation, 1)
    assert.equal(repeated.lease.heartbeatAt, T0)
    assertCode(() => acquireLease({ ...leaseInput(root, { dbPath, session: 'S2' }), clock: clk(T0) }), 'lease_held')
    assertCode(() => acquireLease({ ...leaseInput(root, { dbPath }), paths: ['src/b.ts'], clock: clk(T0), }), 'path_set_changed')
    assertCode(() => acquireLease({ ...leaseInput(root, { dbPath }), paths: ['src/A.ts'] }), 'path_set_changed')
    assertCode(() => acquireLease({ ...leaseInput(root, { dbPath, taskKey: 'T2', session: 'S2' }), paths: ['src/a.ts'], clock: clk(T0), }), 'lease_conflict')
    const disjoint = acquireLease({ ...leaseInput(root, { dbPath, taskKey: 'T2', session: 'S2' }), paths: ['src/b.ts'], clock: clk(T0), })
    assert.equal(disjoint.acquired, true)
    const who = whoLease({ dbPath, path: 'src/a.ts', clock: clk(T0) })
    assert.deepEqual(who.occupants.map((item) => item.leaseId), ['RT:T1'])
    assert.equal(who.path, 'src/a.ts')
    const whoDir = whoLease({ dbPath, path: 'src/', clock: clk(T0) })
    assert.deepEqual(whoDir.occupants.map((item) => item.leaseId).sort(), ['RT:T1', 'RT:T2'])
    const renewed = renewLease({ dbPath, planKey: 'RT', taskKey: 'T1', session: 'S1', generation: 1, ttlMinutes: 10, clock: clk(T1) })
    assert.equal(renewed.lease.expiresAt, '2026-01-01T00:20:00.000Z')
    assertCode(() => renewLease({ dbPath, planKey: 'RT', taskKey: 'T1', session: 'S1', generation: 2, clock: clk(T1) }), 'lease_not_held')
    assertCode(() => renewLease({ dbPath, planKey: 'RT', taskKey: 'T1', session: 'S2', generation: 1, clock: clk(T1) }), 'lease_not_held')
    const renewedLong = renewLease({ dbPath, planKey: 'RT', taskKey: 'T1', session: 'S1', generation: 1, ttlMinutes: 5, clock: clk(T1) })
    assert.equal(renewedLong.lease.expiresAt, '2026-01-01T00:15:00.000Z')
    const updated = updateLease({
      dbPath, root, planKey: 'RT', taskKey: 'T1', session: 'S1',
      generation: 1, paths: ['src/c.ts'], ttlMinutes: 30, clock: clk(T1),
    })
    assert.equal(updated.lease.generation, 2)
    assert.deepEqual(updated.lease.paths.map((p) => p.path), ['src/c.ts'])
    assert.equal(updated.lease.expiresAt, '2026-01-01T00:40:00.000Z')
    assertCode(() => updateLease({
      dbPath, root, planKey: 'RT', taskKey: 'T1', session: 'S1',
      generation: 1, paths: ['src/d.ts'], clock: clk(T1),
    }), 'lease_not_held')
    assertCode(() => releaseLease({
      dbPath, planKey: 'RT', taskKey: 'T1', session: 'S1', generation: 1, clock: clk(T1),
    }), 'lease_not_held')
    assertCode(() => releaseLease({
      dbPath, planKey: 'RT', taskKey: 'T1', session: 'S2', generation: 2, clock: clk(T1),
    }), 'lease_not_held')
    const released = releaseLease({ dbPath, planKey: 'RT', taskKey: 'T1', session: 'S1', generation: 2, clock: clk(T1) })
    assert.equal(released.released, true)
    assert.equal(released.lease.releaseReason, 'released')
    assert.equal(releaseLease({ dbPath, planKey: 'RT', taskKey: 'T1', session: 'S1', generation: 2, clock: clk(T1) }).released, false)
    assertCode(() => renewLease({ dbPath, planKey: 'RT', taskKey: 'T1', session: 'S1', generation: 2, clock: clk(T1) }), 'lease_not_held')
    const listed = listLeases({ dbPath, clock: clk(T1) })
    assert.deepEqual(listed.leases.map((item) => item.leaseId), ['RT:T2'])
    assert.equal(listLeases({ dbPath, all: true, clock: clk(T1) }).leases.length, 2)
    assert.deepEqual(listLeases({ dbPath, planKey: 'RT', clock: clk(T1) }).leases.length, 1)
    const again = acquireLease({ ...leaseInput(root, { dbPath }), paths: ['src/e.ts'], clock: clk(T1) })
    assert.equal(again.lease.generation, 3)
    assert.equal(again.acquired, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test('expired leases are reclaimed and stale holders are refused', () => {
  const root = mkdtempSync(join(tmpdir(), 'pl-exp-'))
  try {
    const dbPath = dbFor(root)
    acquireLease({ ...leaseInput(root, { dbPath, ttlMinutes: 5 }), clock: clk(T0) })
    const reclaimAt = '2026-01-01T00:06:00.000Z'
    const acquired = acquireLease({
      ...leaseInput(root, {
        dbPath, taskKey: 'T2', session: 'S2', ttlMinutes: 10,
      }),
      paths: ['src/a.ts'], clock: clk(reclaimAt),
    })
    assert.equal(acquired.acquired, true)
    assert.equal(acquired.reclaimed.length, 1)
    assert.equal(acquired.reclaimed[0].planKey, 'RT')
    assert.equal(acquired.reclaimed[0].taskKey, 'T1')
    assert.equal(acquired.reclaimed[0].expiredForMs, 60_000)
    assert.equal(acquired.reclaimed[0].holderSession, 'S1')
    assert.deepEqual(acquired.reclaimed[0].paths, ['src/a.ts'])
    assert.match(acquired.message, /已回收过期租约/)
    assert.equal(acquired.message, '已回收过期租约：RT/T1（会话 S1，generation 1，路径 src/a.ts，过期 1 分钟）')
    const ledger = openReadStore(dbPath)
    let kinds = []
    try {
      kinds = readEvents(ledger).map((event) => event.kind)
    } finally {
      closeStore(ledger)
    }

    assert.deepEqual(kinds, ['acquired', 'reclaimed', 'acquired'])
    assertCodeMessage(
      () => renewLease({
        dbPath, planKey: 'RT', taskKey: 'T1', session: 'S1',
        generation: 1, clock: clk(reclaimAt),
      }),
      'lease_not_held',
      /请立即停止工作并重新执行 acquire 申请租约/,
    )
    const stale = '2026-01-01T00:20:00.000Z'
    assertCodeMessage(
      () => renewLease({
        dbPath, planKey: 'RT', taskKey: 'T2', session: 'S2',
        generation: 1, clock: clk(stale),
      }),
      'lease_expired',
      /请立即停止工作并重新执行 acquire 申请租约/,
    )
    assertCodeMessage(
      () => updateLease({
        dbPath, root, planKey: 'RT', taskKey: 'T2', session: 'S2',
        generation: 1, paths: ['x'], clock: clk(stale),
      }),
      'lease_expired',
      /请立即停止工作并重新执行 acquire 申请租约/,
    )
    const released = releaseLease({ dbPath, planKey: 'RT', taskKey: 'T2', session: 'S2', generation: 1, clock: clk(stale) })
    assert.equal(released.released, true)
    acquireLease({ ...leaseInput(root, { dbPath, ttlMinutes: 5 }), paths: ['y'], clock: clk('2026-01-01T00:30:00.000Z') })
    const own = acquireLease({ ...leaseInput(root, { dbPath, ttlMinutes: 5 }), paths: ['z'], clock: clk('2026-01-01T00:36:00.000Z') })
    assert.equal(own.acquired, true)
    assert.equal(own.reclaimed.length, 1)
    assert.equal(own.lease.generation, 3)
    assert.equal(own.lease.paths[0].path, 'z')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test('SIGKILL after acquire leaves a lease that is reclaimed once at expiry', async (t) => {
  const root = makeRepo(t)
  const input = leaseInput(root, { ttlMinutes: 5 })
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { acquireLease } from ${JSON.stringify(LEASE_MODULE)}
    const input = JSON.parse(process.argv[1])
    acquireLease({ ...input, clock: () => new Date(${JSON.stringify(T0)}) })
    process.stdin.resume()
    process.stdout.write('HELD')
  `, JSON.stringify(input)], { env: GIT_ENV, stdio: ['pipe', 'pipe', 'inherit'] })
  const exited = once(holder, 'close')
  try {
    const [ready] = await once(holder.stdout, 'data', { signal: AbortSignal.timeout(10_000) })
    assert.equal(ready.toString(), 'HELD')
  } finally {
    holder.kill('SIGKILL')
    assert.deepEqual(await exited, [null, 'SIGKILL'])
  }

  const next = { ...input, taskKey: 'T2', session: 'S2' }
  assertCode(() => acquireLease(next), 'lease_conflict')
  const clock = clk(T1)
  const result = acquireLease({ ...next, clock })
  assert.equal(result.acquired, true)
  assert.equal(result.reclaimed.length, 1)
  assertCode(() => renewLease({ ...input, clock, generation: 1 }), 'lease_not_held')
  const db = openReadStore(input.dbPath)
  try {
    assert.deepEqual(readEvents(db).map(({ kind, lease_id }) => [kind, lease_id]), [
      ['acquired', 'RT:T1'], ['reclaimed', 'RT:T1'], ['acquired', 'RT:T2'],
    ])
  } finally {
    closeStore(db)
  }
})
test('concurrent renew and acquire at expiry leave one active holder and reclaim once', async (t) => {
  const root = makeRepo(t)
  const dbPath = dbFor(root)
  acquireLease({ ...leaseInput(root, { dbPath, ttlMinutes: 5 }), clock: clk(T0) })
  const future = '2026-01-01T00:10:00.000Z'
  const results = await race([
    ['renewLease', {
      dbPath, planKey: 'RT', taskKey: 'T1', session: 'S1',
      generation: 1, clock: clk(future),
    }],
    ['acquireLease', {
      ...leaseInput(root, { dbPath, taskKey: 'T2', session: 'S2' }),
      paths: ['src/a.ts'], clock: clk(future),
    }],
  ])
  assert.equal(results[1].ok, true)
  assert.equal(results[0].ok, false)
  assert.equal(['lease_expired', 'lease_not_held'].includes(results[0].code), true)
  assert.equal(listLeases({ dbPath, clock: clk(future) }).leases[0].leaseId, 'RT:T2')
  const db = openReadStore(dbPath)
  try {
    assert.equal(readEvents(db).some((event) => event.kind === 'reclaimed'), true)
    assert.equal(readLeaseRow(db, 'RT:T1').release_reason, 'expired')
  } finally {
    closeStore(db)
  }
})
test('conflict failure leaves zero writes and the events ledger unchanged', () => {
  const root = mkdtempSync(join(tmpdir(), 'pl-zero-'))
  try {
    const dbPath = dbFor(root)
    acquireLease({ ...leaseInput(root, { dbPath }), clock: clk(T0) })
    const before = openReadStore(dbPath)
    const events = readEvents(before)
    const rows = readLeaseRows(before)
    const header = readHeader(before)
    closeStore(before)
    assertCode(() => acquireLease({ ...leaseInput(root, { dbPath, taskKey: 'T2', session: 'S2' }), paths: ['src/a.ts'], clock: clk(T1), }), 'lease_conflict')
    const after = openReadStore(dbPath)
    assert.equal(readEvents(after).length, events.length)
    assert.deepEqual(readLeaseRows(after), rows)
    assert.equal(readHeader(after).maxSeenAt, header.maxSeenAt)
    closeStore(after)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test('clock-reset rechecks the upper bound after acquiring the write lock', (t) => {
  const root = makeRepo(t)
  const dbPath = dbFor(root)
  acquireLease(leaseInput(root))
  const times = [T2, T0]
  assertCode(() => clockResetLeases({
    dbPath, to: T1, yes: true, clock: () => new Date(times.shift()),
  }), 'invalid_request', 2)
  const db = openReadStore(dbPath)
  try {
    assert.equal(readHeader(db).maxSeenAt, T0)
    assert.equal(readLeaseRow(db, 'RT:T1').released_at, null)
    assert.deepEqual(readEvents(db).map((event) => event.kind), ['acquired'])
  } finally {
    closeStore(db)
  }
})

test('clock guard, warnings, clock-reset, rules and schema versions', () => {
  const root = mkdtempSync(join(tmpdir(), 'pl-clock-'))
  try {
    const dbPath = dbFor(root)
    acquireLease({ ...leaseInput(root, { dbPath, ttlMinutes: 10_080 }), clock: clk(T0) })
    renewLease({ dbPath, planKey: 'RT', taskKey: 'T1', session: 'S1', generation: 1, ttlMinutes: 10_080, clock: clk(T3) })
    const nearBack = '2026-01-02T23:59:30.000Z'
    const near = renewLease({ dbPath, planKey: 'RT', taskKey: 'T1', session: 'S1', generation: 1, clock: clk(nearBack) })
    assert.equal(near.lease.heartbeatAt, T3)
    assert.equal(near.lease.expiresAt, '2026-01-10T00:00:00.000Z')
    const nearDb = openReadStore(dbPath)
    try {
      assert.equal(readHeader(nearDb).maxSeenAt, T3)
      assert.equal(readEvents(nearDb).at(-1).at, T3)
    } finally {
      closeStore(nearDb)
    }

    const regressedAt = '2026-01-01T01:00:00.000Z'
    const beforeRegress = (() => {
      const db = openReadStore(dbPath)
      try {
        return { rows: readLeaseRows(db), events: readEvents(db) }
      } finally {
        closeStore(db)
      }
    })()
    assertCode(() => renewLease({ dbPath, planKey: 'RT', taskKey: 'T1', session: 'S1', generation: 1, clock: clk(regressedAt) }), 'clock_regressed', 2)
    assertCode(() => releaseLease({ dbPath, planKey: 'RT', taskKey: 'T1', session: 'S1', generation: 1, clock: clk(regressedAt) }), 'clock_regressed', 2)
    assertCode(() => acquireLease({
      ...leaseInput(root, { dbPath, taskKey: 'T2', session: 'S2' }),
      paths: ['src/b'], clock: clk(regressedAt),
    }), 'clock_regressed', 2)
    assertCode(() => updateLease({
      dbPath, root, planKey: 'RT', taskKey: 'T1', session: 'S1',
      generation: 1, paths: ['src/c'], clock: clk(regressedAt),
    }), 'clock_regressed', 2)
    const afterRegress = (() => {
      const db = openReadStore(dbPath)
      try {
        return { rows: readLeaseRows(db), events: readEvents(db) }
      } finally {
        closeStore(db)
      }
    })()
    assert.deepEqual(afterRegress, beforeRegress)
    const listed = listLeases({ dbPath, clock: clk(regressedAt) })
    assert.equal(listed.clockRegressed, true)
    assert.equal(listed.maxSeenAt, T3)
    assert.equal(listed.warnings[0].code, 'clock_regressed')
    const who = whoLease({ dbPath, path: 'src/a.ts', clock: clk(regressedAt) })
    assert.equal(who.clockRegressed, true)
    assertCode(() => clockResetLeases({ dbPath, to: T1, yes: false, clock: clk(regressedAt) }), 'invalid_request', 2)
    const goodReset = clockResetLeases({ dbPath, to: T1, yes: true, clock: clk(regressedAt) })
    assert.equal(goodReset.maxSeenAt, T1)
    assert.equal(goodReset.affected.length, 1)
    assert.equal(goodReset.affected[0].leaseId, 'RT:T1')
    assert.equal(goodReset.affected[0].generation, 1)
    const resetDb = openReadStore(dbPath)
    try {
      assert.equal(readLeaseRow(resetDb, 'RT:T1').release_reason, 'clock_reset')
      assert.equal(readEvents(resetDb).filter((event) => event.kind === 'clock_reset').length, 1)
    } finally {
      closeStore(resetDb)
    }

    assertCode(() => renewLease({ dbPath, planKey: 'RT', taskKey: 'T1', session: 'S1', generation: 1, clock: clk(T1) }), 'lease_not_held')
    const reacquired = acquireLease({ ...leaseInput(root, { dbPath }), clock: clk(T1) })
    assert.equal(reacquired.lease.generation, 2)
    assertCode(() => clockResetLeases({ dbPath, to: T2, yes: true, clock: clk(T1) }), 'invalid_request', 2)
    const rulesDb = new DatabaseSync(dbPath)
    rulesDb.exec(`UPDATE meta SET value = '999' WHERE key = 'fold_rule_version'`)
    rulesDb.close()
    const mismatch = listLeases({ dbPath, clock: clk(T1) })
    assert.equal(mismatch.rulesMismatch, true)
    assert.equal(mismatch.warnings.some((item) => item.code === 'rules_version_mismatch'), true)
    assertCode(() => acquireLease({ ...leaseInput(root, { dbPath }), clock: clk(T1) }), 'rules_version_mismatch', 2)
    assertCode(() => clockResetLeases({ dbPath, to: T1, yes: true, clock: clk(T1) }), 'rules_version_mismatch', 2)
    const versionDb = new DatabaseSync(dbPath)
    versionDb.exec('PRAGMA user_version = 2')
    versionDb.close()
    const versionList = listLeases({ dbPath, clock: clk(T1) })
    assert.equal(versionList.storeVersionMismatch, true)
    assertCode(() => acquireLease({ ...leaseInput(root, { dbPath }), clock: clk(T1) }), 'store_version_unsupported', 2)
    assert.equal(readHeader(openReadStore(dbPath)).userVersion, 2)
    assert.equal(FOLD_RULE_VERSION, 1)
    assert.equal(CONFLICT_RULE_VERSION, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test('writes recheck rules and user_version inside the transaction and roll back atomically', () => {
  const root = mkdtempSync(join(tmpdir(), 'pl-tx-'))
  try {
    const dbPath = dbFor(root)
    acquireLease({ ...leaseInput(root, { dbPath }), clock: clk(T0) })
    const db = openStore(dbPath)
    try {
      const other = new DatabaseSync(dbPath)
      other.exec(`UPDATE meta SET value = '999' WHERE key = 'conflict_rule_version'`)
      other.close()
      assertCode(() => runWriteTransaction(db, { clock: clk(T1) }, () => assert.fail('must not run')), 'rules_version_mismatch', 2)
      const other2 = new DatabaseSync(dbPath)
      other2.exec(`UPDATE meta SET value = '1' WHERE key = 'conflict_rule_version'`)
      other2.exec('PRAGMA user_version = 2')
      other2.close()
      assertCode(() => runWriteTransaction(db, { clock: clk(T1) }, () => assert.fail('must not run')), 'store_version_unsupported', 2)
      const header = readHeader(db)
      const maxBefore = header.maxSeenAt
      const other3 = new DatabaseSync(dbPath)
      other3.exec('PRAGMA user_version = 1')
      other3.close()
      assert.throws(() => runWriteTransaction(db, { clock: clk(T1) }, () => {
        writeEvent(db, {
          at: T1, kind: 'released', leaseId: 'RT:T1', planKey: 'RT',
          taskKey: 'T1', holderSession: 'S1', generation: 1,
          paths: [], reason: 'test',
        })
        throw new Error('rollback probe')
      }), /rollback probe/)
      assert.equal(readEvents(db).length, 1)
      assert.equal(readLeaseRow(db, 'RT:T1').generation, 1)
      assert.equal(readHeader(db).maxSeenAt, maxBefore)
    } finally {
      closeStore(db)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test('schema triggers enforce append-only events, no deletion, and monotonic generations', () => {
  const root = mkdtempSync(join(tmpdir(), 'pl-trig-'))
  try {
    const dbPath = dbFor(root)
    acquireLease({ ...leaseInput(root, { dbPath }), clock: clk(T0) })
    const db = openStore(dbPath)
    try {
      assert.throws(() => db.exec(`DELETE FROM path_leases WHERE lease_id = 'RT:T1'`), /append-only|delete/i)
      assert.throws(() => db.exec(`DELETE FROM lease_events`), /append-only|delete/i)
      assert.throws(() => db.exec(`UPDATE lease_events SET reason = 'x'`), /append-only|update/i)
      assert.throws(() => db.exec(`UPDATE path_leases SET generation = 0 WHERE lease_id = 'RT:T1'`), /generation/i)
      assert.throws(() => db.exec(`UPDATE path_leases SET holder_session = 'S2' WHERE lease_id = 'RT:T1'`), /generation/i)
      assert.throws(() => db.exec(`UPDATE path_leases SET task_key = 'T9' WHERE lease_id = 'RT:T1'`), /generation/i)
      assert.throws(() => db.exec(`UPDATE path_leases SET plan_key = 'RT2' WHERE lease_id = 'RT:T1'`), /generation/i)
      const insert = db.prepare(
        'INSERT INTO path_leases (lease_id, plan_key, task_key, ' +
        'issue_identifier, holder_session, generation, acquired_at, ' +
        'heartbeat_at, expires_at, released_at, release_reason) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      assert.throws(() => insert.run('RT:T1', 'RT', 'T1', null, 'S2', 1, T0, T0, T1, null, null), /UNIQUE|constraint/i)
      assert.throws(() => insert.run('RT:T2', 'RT', 'T1', null, 'S2', 1, T0, T0, T1, null, null), /UNIQUE|constraint/i)
      assert.throws(() => insert.run('RT:T1', 'OTHER', 'T9', null, 'S2', 1, T0, T0, T1, null, null), /UNIQUE|PRIMARY|constraint/i)
      assert.throws(() => insert.run('RT:T2', 'RT', 'T2', null, 'S2', 1, T1, T0, T1, null, null), /CHECK|constraint/i)
    } finally {
      closeStore(db)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test('writes refuse persisted overlapping active leases as invariant violation', () => {
  const root = mkdtempSync(join(tmpdir(), 'pl-inv-'))
  try {
    const dbPath = dbFor(root)
    acquireLease({ ...leaseInput(root, { dbPath }), clock: clk(T0) })
    const db = openStore(dbPath)
    try {
      insertLeaseRow(db, {
        leaseId: 'RT:T2', planKey: 'RT', taskKey: 'T2',
        issueIdentifier: null, holderSession: 'S2', generation: 1,
        acquiredAt: T0, heartbeatAt: T0, expiresAt: T1,
        releasedAt: null, releaseReason: null,
      })
      replaceLeasePaths(db, 'RT:T2', [{ pathKey: foldPath('src/a.ts'), display: 'src/a.ts', kind: 'file' }])
      writeEvent(db, {
        at: T0, kind: 'acquired', leaseId: 'RT:T2', planKey: 'RT',
        taskKey: 'T2', holderSession: 'S2', generation: 1,
        paths: [{ display: 'src/a.ts', kind: 'file' }], reason: null,
      })
    } finally {
      closeStore(db)
    }

    assertCode(() => renewLease({ dbPath, planKey: 'RT', taskKey: 'T1', session: 'S1', generation: 1, clock: clk(T0) }), 'invariant_violation', 2)
    assertCode(() => acquireLease({ ...leaseInput(root, { dbPath }), paths: ['src/a.ts'], clock: clk(T0) }), 'invariant_violation', 2)
    const checkDb = openReadStore(dbPath)
    try {
      assert.equal(readEvents(checkDb).filter((event) => event.kind === 'renewed').length, 0)
    } finally {
      closeStore(checkDb)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test('check covers one-way paths, uncommitted hint, symlinks, and stale leases', (t) => {
  const root = makeRepo(t)
  const dbPath = dbFor(root)
  const base = commit(root, 'base', [['src/a.ts', 'a1\n'], ['src/sub/b.ts', 'b1\n']])
  const feature = git(root, ['checkout', '-b', 'feature']).trim()
  void feature
  acquireLease({ ...leaseInput(root, { dbPath, paths: ['src/'] }), clock: clk(T0) })
  commit(root, 'inside', [['src/sub/new.ts', 'new\n'], ['src/top.ts', 'top\n']])
  const ok = checkLease({ dbPath, root, planKey: 'RT', taskKey: 'T1', session: 'S1', generation: 1, base, clock: clk(T0), })
  assert.equal(ok.ok, true)
  assert.equal(ok.uncommittedChanges, false)
  assert.ok(ok.changed.includes('src/sub/new.ts'))
  assert.ok(ok.changed.includes('src/top.ts'))
  writeFileSync(join(root, 'src', 'sub', 'new.ts'), 'dirty\n')
  const dirty = checkLease({ dbPath, root, planKey: 'RT', taskKey: 'T1', session: 'S1', generation: 1, base, clock: clk(T0), })
  assert.equal(dirty.uncommittedChanges, true)
  assert.deepEqual(dirty.uncommittedPaths, ['src/sub/new.ts'])
  git(root, ['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-am', 'dirty'])
  assertCode(() => checkLease({
    dbPath, root, planKey: 'RT', taskKey: 'T1', session: 'S1',
    generation: 1, base: 'does-not-exist', clock: clk(T0),
  }), 'invalid_base', 2)
  const released = releaseLease({ dbPath, planKey: 'RT', taskKey: 'T1', session: 'S1', generation: 1, clock: clk(T0), })
  assert.equal(released.released, true)
  assertCode(() => checkLease({ dbPath, root, planKey: 'RT', taskKey: 'T1', session: 'S1', generation: 1, base, clock: clk(T0), }), 'lease_not_held', 1)
  assertBaseRef(root, base)
  assert.doesNotThrow(() => assertNodeVersion('22.19.0'))
})
test('check out_of_lease, symlink_in_lease, and file lease cannot cover children', (t) => {
  const root = makeRepo(t)
  const dbPath = dbFor(root)
  const base = git(root, ['rev-parse', 'HEAD']).trim()
  git(root, ['checkout', '-b', 'feature'])
  acquireLease({ ...leaseInput(root, { dbPath, paths: ['src/a.ts', 'a'] }), clock: clk(T0) })
  commit(root, 'covered', [['src/a.ts', 'a2\n']])
  const covered = checkLease({ dbPath, root, planKey: 'RT', taskKey: 'T1', session: 'S1', generation: 1, base, clock: clk(T0) })
  assert.equal(covered.ok, true)
  commit(root, 'outside', [['orders/x.ts', 'x\n'], ['a/b', 'child\n']])
  assertCode(() => checkLease({ dbPath, root, planKey: 'RT', taskKey: 'T1', session: 'S1', generation: 1, base, clock: clk(T0) }), 'out_of_lease', 1)
  const root2 = makeRepo(t)
  const dbPath2 = dbFor(root2)
  const base2 = git(root2, ['rev-parse', 'HEAD']).trim()
  git(root2, ['checkout', '-b', 'feature'])
  acquireLease({ ...leaseInput(root2, { dbPath: dbPath2, paths: ['src/'] }), clock: clk(T0) })
  mkdirSync(join(root2, 'src'), { recursive: true })
  symlinkSync('../seed.txt', join(root2, 'src', 'evil-link'))
  git(root2, ['add', 'src/evil-link'])
  git(root2, ['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-m', 'symlink'])
  assertCode(() => checkLease({
    dbPath: dbPath2, root: root2, planKey: 'RT', taskKey: 'T1',
    session: 'S1', generation: 1, base: base2, clock: clk(T0),
  }), 'symlink_in_lease', 1)
})
test('check reports spelling_mismatch when a committed path differs only by case', (t) => {
  const root = makeRepo(t)
  const dbPath = dbFor(root)
  const base = git(root, ['rev-parse', 'HEAD']).trim()
  git(root, ['checkout', '-b', 'feature'])
  acquireLease({ ...leaseInput(root, { dbPath, paths: ['src/a.ts'] }), clock: clk(T0) })
  commit(root, 'case variant', [['src/A.ts', 'case\n']])
  assert.throws(
    () => checkLease({
      dbPath, root, planKey: 'RT', taskKey: 'T1', session: 'S1',
      generation: 1, base, clock: clk(T0),
    }),
    (error) => {
      assert.ok(error instanceof PathLeaseError)
      assert.equal(error.code, 'out_of_lease')
      assert.equal(error.exitCode, 1)
      assert.match(error.message, /写法和租约不一致/)
      assert.equal(error.details.outOfLeaseDetails[0].reason, 'spelling_mismatch')
      assert.deepEqual(error.details.outOfLease, ['src/A.ts'])
      return true
    },
  )
})

test('real untracked symlink under a leased directory faults check', (t) => {
  const root = makeRepo(t)
  const dbPath = dbFor(root)
  const base = git(root, ['rev-parse', 'HEAD']).trim()
  git(root, ['checkout', '-b', 'feature'])
  acquireLease({ ...leaseInput(root, { dbPath, paths: ['src/'] }), clock: clk(T0) })
  mkdirSync(join(root, 'src'), { recursive: true })
  symlinkSync('../seed.txt', join(root, 'src', 'evil-link'))
  assertCode(() => checkLease({ dbPath, root, planKey: 'RT', taskKey: 'T1', session: 'S1', generation: 1, base, clock: clk(T0) }), 'symlink_in_lease', 1)
})
test('concurrent overlapping acquires produce one holder and one conflict', async (t) => {
  const root = makeRepo(t)
  const dbPath = dbFor(root)
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'a.ts'), 'a\n')
  const base = leaseInput(root, { dbPath })
  const results = await race([
    ['acquireLease', {
      ...base, taskKey: 'T1', session: 'S1', clock: clk(T0),
    }],
    ['acquireLease', {
      ...base, taskKey: 'T2', session: 'S2', clock: clk(T0),
    }],
  ])
  assert.equal(results.filter((item) => item.ok).length, 1)
  const failed = results.find((item) => !item.ok)
  assert.equal(failed.code, 'lease_conflict')
  assert.equal(failed.exitCode, 1)
  const list = listLeases({ dbPath, clock: clk(T0) })
  assert.equal(list.leases.length, 1)
  const db = openReadStore(dbPath)
  try {
    assert.equal(readEvents(db).filter((event) => event.kind === 'acquired').length, 1)
  } finally {
    closeStore(db)
  }
})
test('concurrent creates and disjoint acquires migrate once and both succeed', async (t) => {
  const root = makeRepo(t)
  const dbPath = dbFor(root)
  const base = leaseInput(root, { dbPath, paths: ['one.ts'] })
  const results = await race([
    ['acquireLease', {
      ...base, taskKey: 'T1', session: 'S1', paths: ['one.ts'],
      clock: clk(T0),
    }],
    ['acquireLease', {
      ...base, taskKey: 'T2', session: 'S2', paths: ['two.ts'],
      clock: clk(T0),
    }],
  ])
  assert.deepEqual(results.map((item) => item.ok), [true, true])
  const db = openReadStore(dbPath)
  try {
    assert.equal(readHeader(db).userVersion, 1)
    assert.equal(readLeaseRows(db).length, 2)
  } finally {
    closeStore(db)
  }
})
test('concurrent expired reclaim and release/acquire race keep one active holder', async (t) => {
  const root = makeRepo(t)
  const dbPath = dbFor(root)
  acquireLease({ ...leaseInput(root, { dbPath, ttlMinutes: 5 }), clock: clk(T0) })
  const future = '2026-01-01T00:10:00.000Z'
  const base = leaseInput(root, { dbPath, clock: clk(future) })
  const results = await race([
    ['acquireLease', {
      ...base, taskKey: 'T2', session: 'S2', paths: ['src/a.ts'],
    }],
    ['acquireLease', {
      ...base, taskKey: 'T3', session: 'S3', paths: ['src/a.ts'],
    }],
  ])
  assert.equal(results.filter((item) => item.ok).length, 1)
  assert.equal(results.find((item) => !item.ok).code, 'lease_conflict')
  const list = listLeases({ dbPath, clock: clk(future) })
  assert.equal(list.leases.length, 1)
  assert.equal(list.leases[0].leaseId === 'RT:T2' || list.leases[0].leaseId === 'RT:T3', true)
  assert.equal(list.leases[0].generation, 1)
})
test('concurrent update vs acquire never allows overlapping held paths', async (t) => {
  const root = makeRepo(t)
  const dbPath = dbFor(root)
  acquireLease({ ...leaseInput(root, { dbPath, paths: ['old.ts'] }), clock: clk(T0) })
  const results = await race([
    ['updateLease', {
      dbPath, root, planKey: 'RT', taskKey: 'T1', session: 'S1',
      generation: 1, paths: ['new.ts'], clock: clk(T1),
    }],
    ['acquireLease', {
      ...leaseInput(root, {
        dbPath, taskKey: 'T2', session: 'S2', paths: ['new.ts'],
      }),
      clock: clk(T1),
    }],
  ])
  const db = openReadStore(dbPath)
  try {
    const [update, acquire] = results
    assert.equal(update.ok, !acquire.ok)
    assert.equal((update.ok ? acquire : update).code, 'lease_conflict')
    const paths = readLeaseRows(db, { unreleasedOnly: true }).map((row) =>
      [row.lease_id, readLeasePaths(db, row.lease_id).map((path) => path.path_key)]).sort()
    assert.deepEqual(paths, update.ok ? [['RT:T1', ['new.ts']]] :
      [['RT:T1', ['old.ts']], ['RT:T2', ['new.ts']]])
    assert.deepEqual(readEvents(db).map((event) => event.kind),
      ['acquired', update.ok ? 'updated' : 'acquired'])
  } finally {
    closeStore(db)
  }
})
test('concurrent release vs acquire of an expired lease leaves the new holder intact', async (t) => {
  const root = makeRepo(t)
  const dbPath = dbFor(root)
  acquireLease({ ...leaseInput(root, { dbPath, ttlMinutes: 5 }), clock: clk(T0) })
  const future = '2026-01-01T00:10:00.000Z'
  const results = await race([
    ['releaseLease', {
      dbPath, planKey: 'RT', taskKey: 'T1', session: 'S1',
      generation: 1, clock: clk(future),
    }],
    ['acquireLease', {
      ...leaseInput(root, { dbPath, taskKey: 'T2', session: 'S2' }),
      clock: clk(future),
    }],
  ])
  assert.equal(results[1].ok, true)
  const release = results[0]
  if (release.ok) assert.equal(release.result.released, true)
  else assert.equal(release.code, 'lease_not_held')
  const db = openReadStore(dbPath)
  try {
    assert.deepEqual(readEvents(db).map((event) => event.kind),
      ['acquired', release.ok ? 'released' : 'reclaimed', 'acquired'])
  } finally {
    closeStore(db)
  }
  assert.equal(listLeases({ dbPath, clock: clk(future) }).leases[0].leaseId, 'RT:T2')
})
test('check refuses expired lease with stop guidance and non-git roots create no database', async (t) => {
  const root = makeRepo(t)
  const dbPath = dbFor(root)
  const base = git(root, ['rev-parse', 'HEAD']).trim()
  git(root, ['checkout', '-b', 'feature'])
  acquireLease({ ...leaseInput(root, { dbPath, ttlMinutes: 5 }), clock: clk(T0) })
  assertCodeMessage(
    () => checkLease({
      dbPath, root, planKey: 'RT', taskKey: 'T1', session: 'S1',
      generation: 1, base, clock: clk(T1),
    }),
    'lease_expired',
    /请立即停止工作并重新执行 acquire 申请租约/,
    1,
  )
  const dir = tmpDir(t, 'pl-nogit-')
  const noGit = await cli(['list', '--json'], { cwd: dir })
  assert.equal(noGit.exitCode, 2)
  assert.equal(JSON.parse(noGit.out).code, 'repo_root_unresolved')
  assert.equal(existsSync(join(dir, '.dsh-cowork')), false)
  const bare = tmpDir(t, 'pl-bare-')
  git(bare, ['init', '--bare', '-b', 'main'])
  const bareResult = await cli(['list', '--json'], { cwd: bare })
  assert.equal(bareResult.exitCode, 2)
  assert.equal(JSON.parse(bareResult.out).code, 'repo_root_unresolved')
})
test('check refuses rules and schema mismatch while list and who stay readable', (t) => {

  const root = makeRepo(t)
  const dbPath = dbFor(root)
  try {

    acquireLease({ ...leaseInput(root, { dbPath }), clock: clk(T0) })
    const rulesDb = new DatabaseSync(dbPath)
    rulesDb.exec(`UPDATE meta SET value = '999' WHERE key = 'fold_rule_version'`)
    rulesDb.close()
    const checkInput = { dbPath, root, planKey: 'RT', taskKey: 'T1', session: 'S1', generation: 1, base: 'HEAD', clock: clk(T1) }
    assertCode(() => checkLease(checkInput), 'rules_version_mismatch', 2)
    const rulesList = listLeases({ dbPath, clock: clk(T1) })
    assert.equal(rulesList.rulesMismatch, true)
    assert.equal(rulesList.warnings.some((item) => item.code === 'rules_version_mismatch'), true)
    assert.equal(whoLease({ dbPath, path: 'src/a.ts', clock: clk(T1) }).rulesMismatch, true)
    const versionDb = new DatabaseSync(dbPath)
    versionDb.exec('PRAGMA user_version = 2')
    versionDb.close()
    assertCode(() => checkLease(checkInput), 'store_version_unsupported', 2)
    const versionList = listLeases({ dbPath, clock: clk(T1) })
    assert.equal(versionList.storeVersionMismatch, true)
    assert.equal(versionList.warnings.some((item) => item.code === 'store_version_unsupported'), true)
    assert.equal(whoLease({ dbPath, path: 'src/a.ts', clock: clk(T1) }).storeVersionMismatch, true)
  } finally {

    rmSync(root, { recursive: true, force: true })
  }

})
