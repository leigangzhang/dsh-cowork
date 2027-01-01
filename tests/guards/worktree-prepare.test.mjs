import test, { after, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findResidualProcesses, main, parseNpmLsOutput, prepareWorktree, VISUAL_HARNESS_PORT } from '../../scripts/dev/worktree-prepare.mjs'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const scriptPath = join(repositoryRoot, 'scripts/dev/worktree-prepare.mjs')
const IDENTITY = ['-c', 'user.name=Worktree Guard', '-c', 'user.email=worktree-guard@example.invalid']
const GIT_ENV = (() => {
  const env = { ...process.env }
  for (const key of [
    'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_CONFIG_SYSTEM',
  ]) delete env[key]
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Worktree Guard',
    GIT_AUTHOR_EMAIL: 'worktree-guard@example.invalid',
    GIT_COMMITTER_NAME: 'Worktree Guard',
    GIT_COMMITTER_EMAIL: 'worktree-guard@example.invalid',
  })
  return env
})()
const OK_NPM = () => ({ status: 0, stdout: JSON.stringify({ name: 'worktree-prepare-fixture', version: '1.0.0' }), stderr: '' })
const FREE_PROBE = async () => ({ status: 'free' })
const OK_PROCESSES = async () => ({ ok: true, checked: true, stray: [] })

function assertTemp(cwd) {
  assert.ok(realpathSync(cwd).startsWith(`${realpathSync(tmpdir())}${sep}`), `git test directory must be temporary: ${cwd}`)
}

function git(args, cwd) {
  assertTemp(cwd)
  const result = spawnSync('git', ['-C', cwd, ...args], { cwd, encoding: 'utf8', env: GIT_ENV })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed with ${String(result.status)}\n${result.stdout}\n${result.stderr}`)
  return result
}

let templateRoot = null
function templateMain() {
  if (templateRoot !== null) return join(templateRoot, 'main')
  templateRoot = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-wt-prepare-template-')))
  const main = join(templateRoot, 'main')
  mkdirSync(main)
  writeFileSync(join(main, 'package.json'), `${JSON.stringify({ name: 'worktree-prepare-fixture', private: true })}\n`)
  writeFileSync(join(main, 'README.md'), '# worktree prepare fixture\n')
  git(['init', '--quiet', '--initial-branch=main', '.'], main)
  git(['add', '.'], main)
  git([...IDENTITY, 'commit', '--quiet', '-m', 'base'], main)
  return main
}

after(() => {
  if (templateRoot !== null) rmSync(templateRoot, { recursive: true, force: true })
})

function fixture(t, { mainName = 'main', worktreeName = 'wt', prepare = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-wt-prepare-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const main = join(root, mainName)
  const worktree = join(root, worktreeName)
  cpSync(templateMain(), main, { recursive: true })
  git(['worktree', 'add', '--quiet', '--detach', worktree], main)
  if (prepare) {
    mkdirSync(join(main, 'node_modules'), { recursive: true })
    const baselines = join(main, 'tests', 'visual', '__screenshots__')
    mkdirSync(baselines, { recursive: true })
    writeFileSync(join(baselines, 'shell.png'), 'baseline-v1')
  }
  return { root, main, worktree }
}

function optionsFor(f, extra = {}) {
  return { worktree: f.worktree, main: f.main, runNpmLs: OK_NPM, probePort: FREE_PROBE, inspectProcesses: OK_PROCESSES, ...extra }
}

function assertFailure(result, step, code) {
  assert.equal(result.ok, false)
  assert.equal(result.failure.step, step)
  assert.equal(result.failure.code, code)
  assert.equal(typeof result.failure.hint, 'string')
  assert.ok(result.failure.hint.length > 0)
}

function pathExists(path) {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

function listEntries(root, prefix = '') {
  const result = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const relativePath = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) result.push(...listEntries(join(root, entry.name), relativePath))
    else result.push(relativePath)
  }
  return result.sort()
}

function listenOn(host, port = 0) {
  return new Promise((resolveListening, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen({ host, port, exclusive: true }, () => resolveListening(server))
  })
}

function closeServer(server) {
  return new Promise((resolveClosed, reject) =>
    server.close((error) => (error === undefined || error === null ? resolveClosed() : reject(error))))
}

async function freeDualStackPort() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const v4 = await listenOn('127.0.0.1')
    const port = v4.address().port
    try {
      const v6 = await listenOn('::1', port)
      await closeServer(v6)
      await closeServer(v4)
      return port
    } catch {
      await closeServer(v4)
    }
  }
  throw new Error('could not allocate one free dual-stack loopback port')
}

function processFixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-wt-process-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const worktree = join(root, '工作 tree')
  mkdirSync(worktree)
  return { worktree }
}

function syntheticProcesses(rows, overrides = {}) {
  const rowFor = (pid) => rows.find((row) => row.pid === pid)
  const snapshot = () => rows.map(({ pid, ppid, comm, start }) => ({ pid, ppid, comm, start: start ?? String(pid) }))
  return {
    snapshot: overrides.snapshot ?? snapshot,
    cwd: overrides.cwd ?? ((pid) => rowFor(pid).cwd),
    read: overrides.read ?? ((pid) => {
      const args = rowFor(pid).args
      if (args === undefined) return undefined
      return Buffer.from((Array.isArray(args) ? args : [args]).join('\0') + '\0')
    }),
  }
}

describe('worktree-prepare', { concurrency: true }, () => {
  test('prepares a worktree idempotently with a node_modules link and baseline copy', async (t) => {
    const f = fixture(t)
    const first = await prepareWorktree(optionsFor(f))
    assert.equal(first.ok, true)
    assert.equal(first.failure, null)
    assert.equal(first.steps.dependencies.action, 'linked')
    assert.equal(first.steps.dependencies.extraneousCount, 0)
    assert.deepEqual(first.steps.screenshots, {
      ok: true,
      source: join(f.main, 'tests', 'visual', '__screenshots__'),
      destination: join(f.worktree, 'tests', 'visual', '__screenshots__'),
      added: 1,
      updated: 0,
      unchanged: 0,
      extraCount: 0,
      extraFiles: [],
    })
    assert.equal(first.steps.portsAndProcesses.ok, true)
    const linkPath = join(f.worktree, 'node_modules')
    assert.equal(lstatSync(linkPath).isSymbolicLink(), true)
    assert.equal(readlinkSync(linkPath), realpathSync(join(f.main, 'node_modules')))
    assert.equal(readFileSync(join(f.worktree, 'tests', 'visual', '__screenshots__', 'shell.png'), 'utf8'), 'baseline-v1')
    assert.deepEqual(listEntries(join(f.worktree, 'tests')), ['visual/__screenshots__/shell.png'])
    const second = await prepareWorktree(optionsFor(f))
    assert.equal(second.ok, true)
    assert.equal(second.steps.dependencies.action, 'unchanged')
    assert.deepEqual(
      [second.steps.screenshots.added, second.steps.screenshots.updated,
        second.steps.screenshots.unchanged, second.steps.screenshots.extraCount],
      [0, 0, 1, 0],
    )
    assert.equal(lstatSync(linkPath).isSymbolicLink(), true)
  })


  test('retains an existing temporary file when exclusive creation fails', async (t) => {
    const f = fixture(t)
    const dir = join(f.worktree, 'tests', 'visual', '__screenshots__')
    mkdirSync(dir, { recursive: true })
    const name = `${process.pid}-0`
    const occupied = join(dir, `.worktree-prepare-${name}.tmp`)
    writeFileSync(occupied, 'keep')
    const before = statSync(occupied)
    const result = await prepareWorktree(optionsFor(f, { temporaryId: () => name }))
    assertFailure(result, 'screenshots', 'screenshots-write-failed')
    assert.equal(readFileSync(occupied, 'utf8'), 'keep')
    assert.equal(statSync(occupied).ino, before.ino)
    assert.equal(statSync(occupied).mode, before.mode)
    assert.equal(pathExists(join(dir, 'shell.png')), false)
  })

  for (const parent of ['tests', 'tests/visual']) {
    test(`rejects linked source parent ${parent} before copying`, async (t) => {
      const f = fixture(t)
      const source = join(f.main, parent)
      const outside = join(f.root, 'outside')
      renameSync(source, outside)
      symlinkSync(outside, source, 'dir')
      const result = await prepareWorktree(optionsFor(f))
      assertFailure(result, 'screenshots', 'screenshots-source-symlink')
      assert.equal(pathExists(join(f.worktree, 'tests')), false)
      const original = join(f.main, 'tests', 'visual', '__screenshots__', 'shell.png')
      assert.equal(readFileSync(original, 'utf8'), 'baseline-v1')
    })
  }

  test('verifies independent dependencies without a main installation', async (t) => {
    const f = fixture(t)
    renameSync(join(f.main, 'node_modules'), join(f.worktree, 'node_modules'))
    const options = optionsFor(f, { runNpmLs: undefined })
    const installed = await prepareWorktree(options)
    assert.equal(installed.ok, true)
    assert.equal(installed.steps.dependencies.action, 'kept-directory')
    assert.equal(installed.steps.dependencies.target, undefined)
    writeFileSync(join(f.worktree, 'package.json'), JSON.stringify({ dependencies: { absent: '1.0.0' } }))
    const missing = await prepareWorktree(options)
    assertFailure(missing, 'dependencies', 'dependencies-problems')
    assert.deepEqual(missing.steps.dependencies.missing, ['absent'])
    assert.equal(missing.steps.screenshots, undefined)
  })

  test('rejects an independent npm error even with extra packages', () => {
    const extra = { dependencies: { extra: { extraneous: true } } }
    const error = { code: 'EIO', summary: 'diagnostic-sentinel' }
    const result = parseNpmLsOutput({ status: 1, stdout: JSON.stringify({ ...extra, error }) })
    assert.equal(result.ok, false)
    assert.doesNotMatch(JSON.stringify(result), /diagnostic-sentinel/)
    for (const raw of [
      { status: 1, stdout: JSON.stringify({ ...extra, error: { code: 'ELSPROBLEMS', summary: 'diagnostic-sentinel' } }) },
      { status: 0, signal: 'SIGTERM', stdout: JSON.stringify(extra) },
      { status: 2, stdout: JSON.stringify(extra) },
      { status: 0, stdout: JSON.stringify({ problems: ['diagnostic-sentinel'] }) },
      { status: 0, stdout: JSON.stringify({ dependencies: [] }) },
      { status: 1, stdout: 'invalid', stderr: 'diagnostic-sentinel' },
    ]) {
      const failure = parseNpmLsOutput(raw)
      assert.equal(failure.ok, false)
      assert.doesNotMatch(JSON.stringify(failure), /diagnostic-sentinel/)
    }
  })

  test('rejects incomplete inspection results', async (t) => {
    const f = fixture(t)
    const row = { pid: 2, name: 'node' }
    const bad = { ok: false, checked: true, error: { code: 'residual-process' }, stray: [row, row] }
    for (const result of [{}, { ok: true }, { ok: true, checked: true }, { ok: true, checked: true, stray: [row] }, bad]) {
      const failure = await prepareWorktree(optionsFor(f, { inspectProcesses: () => result }))
      assertFailure(failure, 'portsAndProcesses', 'process-check-unavailable')
    }
  })


  test('stops after the first process table failure', (t) => {
    const f = processFixture(t)
    const calls = []
    const fail = () => {
      calls.push('table')
      throw new Error('diagnostic-sentinel')
    }
    const result = findResidualProcesses({
      worktree: f.worktree, currentPid: 1,
      source: { snapshot: fail, cwd: fail, match: fail },
    })
    assert.equal(result.checked, false)
    assert.equal(calls.length, 1)
    assert.doesNotMatch(JSON.stringify(result), /diagnostic-sentinel/)
  })

  test('requires complete evidence for every active candidate', (t) => {
    const f = processFixture(t)
    const rows = [
      { pid: 1, ppid: 0, comm: 'init', cwd: '/', args: 'init' },
      { pid: 2, ppid: 1, comm: 'node', cwd: '/', args: 'node' },
      { pid: 3, ppid: 1, comm: 'worker' },
    ]
    const result = findResidualProcesses({
      worktree: f.worktree, currentPid: 2,
      source: syntheticProcesses(rows),
    })
    assert.equal(result.checked, false)
    assert.equal(result.error.code, 'process-check-unavailable')
  })

  test('distinguishes sibling paths with spaces and Chinese suffixes', (t) => {
    const f = processFixture(t)
    const rows = [
      { pid: 1, ppid: 0, comm: 'init', cwd: '/', args: 'init' },
      { pid: 2, ppid: 1, comm: 'node', cwd: '/', args: 'node' },
      { pid: 3, ppid: 1, comm: 'node', cwd: '/', args: ['node', `${f.worktree}中文`] },
      { pid: 4, ppid: 1, comm: 'node', cwd: '/', args: ['node', `${f.worktree} other`] },
      { pid: 5, ppid: 1, comm: 'node', cwd: '/', args: ['node', `${f.worktree}/file`] },
    ]
    const result = findResidualProcesses({ worktree: f.worktree, currentPid: 2, source: syntheticProcesses(rows) })
    assert.deepEqual(result.stray, [{ pid: 5, name: 'node' }])
  })

  test('cleans only a temporary file owned by the interrupted write', async (t) => {
    const f = fixture(t)
    const dir = join(f.worktree, 'tests', 'visual', '__screenshots__')
    mkdirSync(dir, { recursive: true })
    const target = join(dir, 'shell.png')
    const temp = join(dir, '.worktree-prepare-interrupted.tmp')
    writeFileSync(target, 'old')
    const old = statSync(target)
    for (const replace of [false, true]) {
      const result = await prepareWorktree(optionsFor(f, {
        temporaryId: () => 'interrupted',
        writeBaseline(fd) {
          writeSync(fd, 'partial')
          if (replace) {
            renameSync(temp, join(dir, 'displaced'))
            writeFileSync(temp, 'unrelated')
          }
          throw new Error('interrupted write')
        },
      }))
      assertFailure(result, 'screenshots', 'screenshots-write-failed')
      assert.equal(statSync(target).ino, old.ino)
      assert.equal(readFileSync(target, 'utf8'), 'old')
      assert.equal(pathExists(temp), replace)
      if (replace) {
        assert.equal(readFileSync(temp, 'utf8'), 'unrelated')
        assert.match(result.failure.message, /cleanup failed/)
      }
    }
  })

  test('limits matching to the candidates and returns only the matched program', (t) => {
    const f = processFixture(t)
    const rows = [
      { pid: 1, ppid: 0, comm: 'init', cwd: f.worktree },
      { pid: 2, ppid: 1, comm: 'node', cwd: f.worktree },
      { pid: 3, ppid: 1, comm: 'worker', cwd: '/' },
    ]
    const candidates = []
    const source = syntheticProcesses(rows, {
      read(pid) {
        candidates.push(pid)
        return Buffer.from('worker\0--root=' + f.worktree + '/child\0diagnostic-sentinel\0')
      },
    })
    const result = findResidualProcesses({ worktree: f.worktree, currentPid: 2, source })
    assert.deepEqual(candidates, [3])
    assert.deepEqual(result.stray, [{ pid: 3, name: 'worker' }])
    assert.doesNotMatch(JSON.stringify(result), /diagnostic-sentinel/)
  })

  test('matches exact paths and rejects ambiguous flattened text', (t) => {
    const f = processFixture(t)
    const scan = (value) => findResidualProcesses({
      worktree: f.worktree, currentPid: 1,
      source: syntheticProcesses([
        { pid: 1, ppid: 0, comm: 'init' },
        { pid: 2, ppid: 1, comm: 'node', cwd: '/', args: ['node', value] },
      ]),
    })
    for (const value of [f.worktree, f.worktree + '/file', '--root=' + f.worktree]) {
      assert.equal(scan(value).error.code, 'residual-process')
    }
    for (const value of [f.worktree + '中文', f.worktree + ' other', f.worktree + '/../other']) {
      assert.equal(scan(value).ok, true)
    }
    assert.equal(scan('node ' + f.worktree + ' other').error.code, 'process-check-unavailable')
  })

  test('matches relative arguments from the candidate cwd without exposing them', (t) => {
    const { worktree } = processFixture(t)
    const name = basename(worktree)
    const cwd = dirname(worktree)
    const scan = (value, directory = cwd) => findResidualProcesses({
      worktree, currentPid: 1,
      source: syntheticProcesses([
        { pid: 1, ppid: 0, comm: 'init' },
        { pid: 2, ppid: 1, comm: 'node', cwd: directory, args: ['node', value, 'diagnostic-sentinel'] },
      ]),
    })
    for (const value of [name + '/server.js', '--root=' + name, '--file=' + name + '/child', 'other/../' + name]) {
      const result = scan(value)
      assert.deepEqual(result.stray, [{ pid: 2, name: 'node' }])
      assert.doesNotMatch(JSON.stringify(result), /diagnostic-sentinel/)
      assert.equal(scan(value, null).error.code, 'process-check-unavailable')
    }
    for (const value of [name + ' other/file', name + '中文/file', name + '/../other', '--root=' + name + '-other']) {
      assert.equal(scan(value).ok, true)
    }
    assert.equal(scan('node ' + name + '/server.js').error.code, 'process-check-unavailable')
  })

  test('rechecks unknown candidates and rejects changing identities', (t) => {
    const f = processFixture(t)
    const self = { pid: 1, ppid: 0, comm: 'init', start: '1' }
    const worker = { pid: 2, ppid: 1, comm: 'worker', start: '2', cwd: '/' }
    const observe = (...snapshots) => {
      const source = syntheticProcesses([self, worker], { snapshot: () => snapshots.shift() })
      const result = findResidualProcesses({ worktree: f.worktree, currentPid: 1, source })
      assert.equal(snapshots.length, 0)
      return result
    }
    const rows = [self, worker]
    assert.equal(observe(rows, [self]).ok, true)
    assert.equal(observe(rows, rows).checked, false)
    const reused = [self, { ...worker, start: '3' }]
    assert.equal(observe(rows, reused, reused, rows).checked, false)
    assert.equal(observe([self], rows, rows, rows).checked, false)
    const changed = [self, { ...worker, ppid: 0 }]
    assert.equal(observe(rows, changed, changed, rows).checked, false)
  })

  test('synchronizes baselines atomically and keeps extras', async (t) => {
    const f = fixture(t)
    const mainDir = join(f.main, 'tests', 'visual', '__screenshots__')
    const worktreeDir = join(f.worktree, 'tests', 'visual', '__screenshots__')
    rmSync(mainDir, { recursive: true, force: true })
    mkdirSync(join(mainDir, 'nested'), { recursive: true })
    writeFileSync(join(mainDir, 'same.png'), 'same')
    writeFileSync(join(mainDir, 'changed.png'), 'new')
    writeFileSync(join(mainDir, 'nested', 'added.png'), 'added')
    mkdirSync(join(worktreeDir, 'extra'), { recursive: true })
    writeFileSync(join(worktreeDir, 'same.png'), 'same')
    writeFileSync(join(worktreeDir, 'changed.png'), 'old')
    writeFileSync(join(worktreeDir, 'extra', 'keep.png'), 'keep')
    const sameBefore = statSync(join(worktreeDir, 'same.png'))
    const changedBefore = statSync(join(worktreeDir, 'changed.png'))
    const result = await prepareWorktree(optionsFor(f))
    assert.equal(result.ok, true)
    assert.deepEqual(
      [result.steps.screenshots.added, result.steps.screenshots.updated,
        result.steps.screenshots.unchanged, result.steps.screenshots.extraCount],
      [1, 1, 1, 1],
    )
    assert.deepEqual(result.steps.screenshots.extraFiles, ['extra/keep.png'])
    assert.equal(readFileSync(join(worktreeDir, 'same.png'), 'utf8'), 'same')
    assert.equal(readFileSync(join(worktreeDir, 'changed.png'), 'utf8'), 'new')
    assert.equal(readFileSync(join(worktreeDir, 'nested', 'added.png'), 'utf8'), 'added')
    assert.equal(readFileSync(join(worktreeDir, 'extra', 'keep.png'), 'utf8'), 'keep')
    assert.equal(statSync(join(worktreeDir, 'same.png')).ino, sameBefore.ino)
    assert.notEqual(statSync(join(worktreeDir, 'changed.png')).ino, changedBefore.ino)
    assert.equal(listEntries(worktreeDir).some((entry) => entry.includes('.worktree-prepare-')), false)
  })

  test('discovers main and validates worktree targets', async (t) => {
    const f = fixture(t)
    const discovered = await prepareWorktree(optionsFor(f, { main: undefined }))
    assert.equal(discovered.ok, true)
    assert.equal(discovered.main, f.main)
    assert.equal(discovered.steps.dependencies.action, 'linked')
    const base = fixture(t, { prepare: false })
    const plain = join(base.root, 'plain-directory')
    mkdirSync(plain)
    const second = join(base.root, 'wt2')
    git(['worktree', 'add', '--quiet', '-b', 'other', second], base.main)
    const other = fixture(t, { prepare: false })
    const cases = [
      ['main checkout', { worktree: base.main, main: base.main }, 'target-is-main-checkout'],
      ['non-git directory', { worktree: plain, main: base.main }, 'not-git-worktree'],
      ['different repository', { worktree: other.worktree, main: base.main }, 'different-repository'],
      ['linked --main', { worktree: base.worktree, main: second }, 'main-not-main-checkout'],
    ]
    for (const [name, options, code] of cases) {
      const result = await prepareWorktree({ ...optionsFor(base), ...options })
      assertFailure(result, 'validation', code)
      assert.equal(pathExists(join(options.worktree, 'node_modules')), false, name)
      assert.equal(pathExists(join(options.worktree, 'tests')), false, name)
    }
  })

  test('manages node_modules without overwriting existing entries', async (t) => {
    const linkPath = (f) => join(f.worktree, 'node_modules')
    const removeModules = (f) => rmSync(join(f.main, 'node_modules'), { recursive: true, force: true })
    const cases = [
      ['keeps a real directory',
        (f) => { mkdirSync(linkPath(f)); writeFileSync(join(linkPath(f), 'marker.txt'), 'keep me') },
        'kept-directory', true, (f) => {
        assert.equal(lstatSync(linkPath(f)).isSymbolicLink(), false)
        assert.equal(readFileSync(join(linkPath(f), 'marker.txt'), 'utf8'), 'keep me')
      }],
      ['broken symlink', (f) => symlinkSync(join(f.root, 'missing-target'), linkPath(f), 'dir'), 'node-modules-link-broken', false, (f) => {
        assert.equal(lstatSync(linkPath(f)).isSymbolicLink(), true)
        assert.equal(readlinkSync(linkPath(f)), join(f.root, 'missing-target'))
      }],
      ['wrong target',
        (f) => { const elsewhere = join(f.root, 'elsewhere'); mkdirSync(elsewhere); symlinkSync(elsewhere, linkPath(f), 'dir') },
        'node-modules-link-wrong-target', false, (f) => assert.equal(lstatSync(linkPath(f)).isSymbolicLink(), true)],
      ['regular file', (f) => writeFileSync(linkPath(f), 'not a directory'),
        'node-modules-not-managed', false,
        (f) => assert.equal(readFileSync(linkPath(f), 'utf8'), 'not a directory')],
      ['missing main node_modules', removeModules, 'main-node-modules-missing', false, (f) => assert.equal(pathExists(linkPath(f)), false)],
      ['invalid main node_modules',
        (f) => { removeModules(f); writeFileSync(join(f.main, 'node_modules'), 'not a directory') },
        'main-node-modules-invalid', false, (f) => assert.equal(pathExists(linkPath(f)), false)],
    ]
    for (const [name, setup, expected, success, verify] of cases) {
      const f = fixture(t)
      setup(f)
      let npmCalls = 0
      const result = await prepareWorktree(optionsFor(f, { runNpmLs: () => { npmCalls += 1; return OK_NPM() } }))
      if (success) {
        assert.equal(result.ok, true)
        assert.equal(result.steps.dependencies.action, expected)
      } else {
        assertFailure(result, 'dependencies', expected)
        assert.equal(pathExists(join(f.worktree, 'tests')), false)
      }
      assert.equal(npmCalls, success ? 1 : 0, name)
      verify(f)
    }
  })

  test('parses npm reports and blocks dependency failures', async (t) => {
    const raw = (report, extra = {}) => ({ status: 1, stdout: JSON.stringify(report), stderr: '', ...extra })
    const names = Array.from({ length: 30 }, (_, index) => `pkg-${index}`)
    const capped = raw({
      problems: names.map((name) => `missing: ${name}@^1.0.0, required by x@1.0.0`),
      dependencies: Object.fromEntries(names.map((name) => [name, { missing: true }])),
    })
    const cases = [
      [raw({
        problems: ['missing: alpha@^1.0.0, required by x@1.0.0', 'invalid: gamma@2.0.0 /tmp/gamma'],
        dependencies: { alpha: { missing: true }, gamma: { invalid: '"^1.0.0" from the root project' } },
      }), 'dependencies-problems', /missing \(1\): alpha.*invalid \(1\): gamma/],
      [raw({ problems: ['extraneous: extra@1.0.0 /tmp/extra'], dependencies: { extra: { extraneous: true } } }), null, /^$/],
      [capped, 'dependencies-problems', /\(\+10 more\)/],
      [{ status: null, stdout: '', stderr: '', error: { message: 'spawn npm ENOENT' } }, 'dependencies-unverified', /could not run/],
      [{ status: 1, stdout: 'not json', stderr: 'npm failed' }, 'dependencies-unverified', /did not return JSON/],
      [{ status: 0, stdout: '{"name":"x"}', stderr: '' }, null, /^$/],
      [{ status: 0, stdout: 'not json', stderr: '' }, 'dependencies-unverified', /did not return JSON/],
    ]
    for (const [source, code, pattern] of cases) {
      const parsed = parseNpmLsOutput(source, { maxReported: 20 })
      assert.equal(parsed.ok, code === null)
      if (code === null) assert.equal(parsed.extraneousCount, source.stdout.includes('extra@') ? 1 : 0)
      else {
        assert.equal(parsed.error.code, code)
        assert.match(parsed.error.message, pattern)
        assert.ok(parsed.error.hint.length > 0)
      }
    }
    assert.equal(parseNpmLsOutput(capped, { maxReported: 20 }).missingCount, 30)
    const f = fixture(t)
    const missingReport = raw({ problems: ['missing: alpha@^1.0.0, required by x@1.0.0'], dependencies: { alpha: { missing: true } } })
    const blocked = await prepareWorktree(optionsFor(f, { runNpmLs: () => missingReport }))
    assertFailure(blocked, 'dependencies', 'dependencies-problems')
    assert.equal(blocked.steps.screenshots, undefined)
    assert.deepEqual(blocked.steps.dependencies.missing, ['alpha'])
    const crashed = await prepareWorktree(optionsFor(f, { runNpmLs: () => { throw new Error('spawn npm ENOENT') } }))
    assertFailure(crashed, 'dependencies', 'dependencies-unverified')
    assert.match(crashed.failure.message, /无法检查/)
    assert.doesNotMatch(crashed.failure.message, /spawn npm ENOENT/)
    const pkg = join(f.worktree, 'package.json')
    writeFileSync(pkg, `${JSON.stringify({ name: 'fixture', private: true, dependencies: { 'missing-dep': '^1.0.0' } })}\n`)
    const realMissing = await prepareWorktree(optionsFor(f, { runNpmLs: undefined }))
    assertFailure(realMissing, 'dependencies', 'dependencies-problems')
    assert.ok(realMissing.steps.dependencies.missing.includes('missing-dep'))
    assert.equal(realMissing.steps.screenshots, undefined)
    writeFileSync(pkg, `${JSON.stringify({ name: 'fixture', private: true })}\n`)
    const extra = join(f.main, 'node_modules', 'extra')
    mkdirSync(extra, { recursive: true })
    writeFileSync(join(extra, 'package.json'), `${JSON.stringify({ name: 'extra', version: '1.0.0' })}\n`)
    const realExtra = await prepareWorktree(optionsFor(f, { runNpmLs: undefined }))
    assert.equal(realExtra.ok, true)
    assert.ok(realExtra.steps.dependencies.extraneousCount >= 1)
    assert.equal(realExtra.steps.screenshots.added, 1)
  })

  test('rejects unsafe baseline sources and destinations', async (t) => {
    const source = (f) => join(f.main, 'tests', 'visual', '__screenshots__')
    const destination = (f) => join(f.worktree, 'tests', 'visual', '__screenshots__')
    const resetSource = (f, files = { 'shell.png': 'baseline-v1' }) => {
      rmSync(source(f), { recursive: true, force: true })
      mkdirSync(source(f), { recursive: true })
      for (const [name, content] of Object.entries(files)) writeFileSync(join(source(f), name), content)
    }
    const removeTests = (f) => rmSync(join(f.worktree, 'tests'), { recursive: true, force: true })
    const verifyAbsent = (f) => assert.equal(pathExists(join(f.worktree, 'tests')), false)
    const cases = [
      ['missing source', (f) => rmSync(source(f), { recursive: true, force: true }), 'screenshots-missing', verifyAbsent],
      ['empty source', (f) => resetSource(f, {}), 'screenshots-empty', verifyAbsent],
      ['nested symlink source',
        (f) => {
          resetSource(f)
          writeFileSync(join(f.root, 'outside.png'), 'secret')
          symlinkSync(join(f.root, 'outside.png'), join(source(f), 'linked.png'), 'file')
        },
        'screenshots-source-symlink', (f) => assert.equal(readFileSync(join(f.root, 'outside.png'), 'utf8'), 'secret')],
      ['symlink source root',
        (f) => {
          rmSync(source(f), { recursive: true, force: true })
          mkdirSync(join(f.root, 'real-baselines'))
          writeFileSync(join(f.root, 'real-baselines', 'shell.png'), 'baseline-v1')
          symlinkSync(join(f.root, 'real-baselines'), source(f), 'dir')
        },
        'screenshots-source-symlink', verifyAbsent],
      ['symlink destination file',
        (f) => {
          resetSource(f); removeTests(f); mkdirSync(destination(f), { recursive: true })
          const outside = join(f.root, 'outside-target')
          writeFileSync(outside, 'outside')
          symlinkSync(outside, join(destination(f), 'shell.png'), 'file')
        },
        'screenshots-destination-symlink',
        (f) => assert.equal(readFileSync(join(f.root, 'outside-target'), 'utf8'), 'outside')],
      ['symlink destination directory',
        (f) => {
          resetSource(f); removeTests(f); mkdirSync(join(f.worktree, 'tests'), { recursive: true })
          const outsideDir = join(f.root, 'outside-dir')
          mkdirSync(outsideDir)
          symlinkSync(outsideDir, join(f.worktree, 'tests', 'visual'), 'dir')
        },
        'screenshots-destination-symlink',
        (f) => assert.deepEqual(readdirSync(join(f.root, 'outside-dir')), [])],
      ['non-directory destination segment',
        (f) => {
          resetSource(f); removeTests(f); mkdirSync(join(f.worktree, 'tests'), { recursive: true })
          writeFileSync(join(f.worktree, 'tests', 'visual'), 'not a directory')
        },
        'screenshots-destination-conflict',
        (f) => assert.equal(readFileSync(join(f.worktree, 'tests', 'visual'), 'utf8'), 'not a directory')],
    ]
    for (const [name, setup, code, verify] of cases) {
      const f = fixture(t)
      setup(f)
      const result = await prepareWorktree(optionsFor(f))
      assertFailure(result, 'screenshots', code)
      verify(f)
    }
  })

  test('probes loopback ports including paths with spaces and Chinese', async (t) => {
    const f = fixture(t, { mainName: '主 checkout', worktreeName: '工作树 wt' })
    writeFileSync(join(f.main, 'tests', 'visual', '__screenshots__', '主题 图.png'), '主题 baseline')
    const port = await freeDualStackPort()
    const result = await prepareWorktree({ ...optionsFor(f), port, probePort: undefined })
    assert.equal(result.ok, true)
    assert.equal(result.steps.dependencies.action, 'linked')
    assert.equal(result.steps.screenshots.added, 2)
    assert.equal(readFileSync(join(f.worktree, 'tests', 'visual', '__screenshots__', '主题 图.png'), 'utf8'), '主题 baseline')
    assert.equal(readlinkSync(join(f.worktree, 'node_modules')), realpathSync(join(f.main, 'node_modules')))
    assert.deepEqual(
      result.steps.portsAndProcesses.port.checks.map((check) => [check.host, check.status]),
      [['127.0.0.1', 'free'], ['::1', 'free']],
    )
  })

  test('fails when a port is occupied or cannot be checked', async (t) => {
    const f = fixture(t)
    for (const host of ['127.0.0.1', '::1']) {
      const server = await listenOn(host)
      try {
        const port = server.address().port
        assert.notEqual(port, VISUAL_HARNESS_PORT)
        const result = await prepareWorktree(optionsFor(f, { port, probePort: undefined }))
        assertFailure(result, 'portsAndProcesses', 'port-occupied')
        assert.equal(result.failure.component, 'ports')
        assert.equal(result.steps.screenshots.ok, true)
        assert.deepEqual(result.steps.portsAndProcesses.port.occupied.map((check) => check.host), [host])
        assert.equal(result.steps.portsAndProcesses.port.checks.length, 2)
        assert.equal(result.steps.portsAndProcesses.processes.skipped, true)
      } finally {
        await closeServer(server)
      }
    }
    const unavailable = await prepareWorktree(optionsFor(f, { probePort: async (port, host) => {
      if (host === '127.0.0.1') return { status: 'free' }
      throw new Error('EACCES')
    } }))
    assertFailure(unavailable, 'portsAndProcesses', 'port-check-unavailable')
    assert.equal(unavailable.failure.component, 'ports')
    assert.match(unavailable.failure.message, /无法检查/)
    assert.match(unavailable.failure.message, /EACCES/)
    assert.deepEqual(unavailable.steps.portsAndProcesses.port.checks.map((check) => check.status), ['free', 'unchecked'])
    assert.equal(unavailable.steps.portsAndProcesses.processes.skipped, true)
  })

  test('detects stray processes and reports inspection failures', async (t) => {
    const { worktree } = processFixture(t)
    const root = dirname(worktree)
    const sibling = join(root, 'wt-other')
    mkdirSync(sibling)
    const rows = [
      { pid: 1, ppid: 0, comm: '/sbin/init', args: '/sbin/init', cwd: '/' },
      { pid: 100, ppid: 1, comm: '/usr/bin/codex', args: 'codex exec', cwd: worktree },
      { pid: 200, ppid: 100, comm: '/usr/bin/node', args: 'node /tmp/secret-token/run.sh', cwd: '/tmp' },
      { pid: 300, ppid: 200, comm: '/usr/bin/node', args: 'node /tmp/secret-token/run.sh', cwd: join(worktree, 'sub') },
      { pid: 301, ppid: 300, comm: '/bin/sh', args: 'sh /tmp/secret-token/run.sh', cwd: worktree },
      { pid: 302, ppid: 1, comm: '/usr/bin/git', args: 'git status', cwd: '/' },
      { pid: 303, ppid: 1, comm: '/usr/bin/codex', args: 'codex status', cwd: '/' },
      { pid: 400, ppid: 1, comm: '/usr/bin/node', args: 'node server', cwd: sibling },
      { pid: 500, ppid: 1, comm: '/usr/bin/ps', args: 'ps -axo pid=,ppid=,comm=', cwd: '/' },
    ]
    const detected = findResidualProcesses({ worktree, currentPid: 200, source: syntheticProcesses(rows) })
    assert.equal(detected.ok, false)
    assert.equal(detected.error.code, 'residual-process')
    assert.deepEqual(detected.stray, [{ pid: 300, name: 'node' }, { pid: 301, name: 'sh' }])
    assert.match(detected.error.message, /pid 300 \(node\)/)
    assert.equal(`${detected.error.message} ${detected.error.hint}`.includes('secret-token'), false)
    assert.equal(detected.checked, true)
    const ignoredRows = rows.map((row) => ({ ...row, cwd: row.cwd === worktree || row.cwd === join(worktree, 'sub') ? sibling : row.cwd }))
    const ignored = findResidualProcesses({ worktree, currentPid: 200, source: syntheticProcesses(ignoredRows) })
    assert.equal(ignored.ok, true)
    assert.deepEqual(ignored.stray, [])
    const baseRows = rows.slice(0, 4).map((row) => ({ ...row, cwd: '/' }))
    const unavailable = (source) => {
      const result = findResidualProcesses({ worktree, currentPid: 200, source })
      assert.equal(result.ok, false)
      assert.equal(result.checked, false)
      assert.equal(result.error.code, 'process-check-unavailable')
      assert.match(result.error.message, /无法检查/)
      assert.doesNotMatch(JSON.stringify(result), /diagnostic-sentinel/)
    }
    const denied = () => { throw new Error('diagnostic-sentinel') }
    for (const overrides of [
      { snapshot: denied }, { cwd: denied }, { read: denied }, { cwd: () => undefined },
      { read: () => Buffer.from('truncated') }, { read: () => Buffer.alloc(0) },
      { read: () => Buffer.from([255, 0]) }, { read: () => Buffer.from('ok\0'), cwd: () => undefined },
    ]) unavailable(syntheticProcesses(baseRows, overrides))
    unavailable(syntheticProcesses(baseRows.filter((row) => row.pid !== 200)))
    unavailable(syntheticProcesses(baseRows, { snapshot: () => [{ pid: 1 }] }))
    unavailable(syntheticProcesses(baseRows.filter((row) => row.pid !== 100)))
    unavailable(syntheticProcesses([...baseRows, baseRows[0]]))
    unavailable(syntheticProcesses(baseRows.map((row) => row.pid === 100 ? { ...row, ppid: 200 } : row)))
    const f = fixture(t)
    const failed = await prepareWorktree(optionsFor(f, {
      inspectProcesses: async () => ({
        ok: false, checked: true, stray: [{ pid: 42, name: 'sleep' }],
        error: { code: 'residual-process',
          message: `worktree ${f.worktree} still has process(es) using it: pid 42 (sleep)`,
          hint: 'stop them manually, then rerun; this script never kills processes' },
      }),
    }))
    assertFailure(failed, 'portsAndProcesses', 'residual-process')
    assert.equal(failed.failure.component, 'processes')
    assert.deepEqual(failed.steps.portsAndProcesses.processes.stray, [{ pid: 42, name: 'sleep' }])
    const thrown = await prepareWorktree(optionsFor(f, { inspectProcesses: async () => { throw new Error('process table unavailable') } }))
    assertFailure(thrown, 'portsAndProcesses', 'process-check-unavailable')
    assert.equal(thrown.failure.component, 'processes')
    assert.doesNotMatch(thrown.failure.message, /process table unavailable/)
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { cwd: f.worktree, stdio: ['pipe', 'ignore', 'ignore'] })
    try {
      await once(child, 'spawn')
      const pid = child.pid
      assert.equal(typeof pid, 'number')
      const liveRows = [
        { pid: 1, ppid: 0, comm: '/sbin/init', args: '/sbin/init', cwd: '/' },
        { pid: 999999, ppid: 1, comm: 'tester', cwd: '/' },
        { pid, ppid: 1, comm: process.execPath, args: `${process.execPath} -e setInterval`, cwd: f.worktree },
      ]
      const live = findResidualProcesses({ worktree: f.worktree, currentPid: 999999, source: syntheticProcesses(liveRows) })
      assert.equal(live.ok, false)
      assert.deepEqual(live.stray, [{ pid, name: basename(process.execPath) }])
      assert.doesNotThrow(() => process.kill(pid, 0))
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit')
        child.stdin.end()
        await exited
      }
    }
  })

  if (process.platform !== 'linux') {
    test('rejects unsupported process inspection before writing anything', async (t) => {
      const f = fixture(t)
      const before = readdirSync(f.worktree).sort()
      const result = await prepareWorktree({ main: f.main, worktree: f.worktree })
      assertFailure(result, 'validation', 'process-check-unavailable')
      assert.match(result.failure.message, /cannot check/)
      assert.deepEqual(result.steps, {})
      assert.deepEqual(readdirSync(f.worktree).sort(), before)
      assert.equal(pathExists(join(f.worktree, 'node_modules')), false)
      assert.equal(pathExists(join(f.worktree, 'tests')), false)
    })
  }

  test('prints help and reports validation failures through the CLI', async (t) => {
    const help = spawnSync(process.execPath, [scriptPath, '--help'], { encoding: 'utf8' })
    assert.equal(help.status, 0)
    assert.match(help.stdout, /^Usage:/)
    assert.match(help.stdout, /--worktree/)
    const f = fixture(t, { prepare: false })
    const failed = spawnSync(process.execPath, [scriptPath], { cwd: f.main, encoding: 'utf8' })
    assert.equal(failed.status, 1)
    assert.match(failed.stderr, /FAIL worktree-prepare \[validation\]:/)
    assert.match(failed.stderr, /target is the main checkout itself/)
  })

  test('reports successful step details through injected CLI', async () => {
    const logs = []
    const result = await main([], { log: (line) => logs.push(line), error: () => assert.fail('unexpected error') }, async () => ({
      ok: true, worktree: '/tmp/worktree', main: '/tmp/main', failure: null,
      steps: {
        dependencies: { ok: true, action: 'linked', target: '/tmp/main/node_modules', extraneousCount: 2 },
        screenshots: { ok: true, added: 1, updated: 2, unchanged: 3, extraCount: 1 },
        portsAndProcesses: { ok: true, port: { ok: true, port: 4174, checks: [{ host: '127.0.0.1', status: 'free' }] },
          processes: { ok: true } },
      },
    }))
    const output = logs.join('\n')
    assert.equal(result.ok, true)
    assert.match(output, /linked node_modules -> \/tmp\/main\/node_modules; npm ls passed \(2 extraneous ignored\)/)
    assert.match(output, /\[2\/3\] screenshots: added 1, updated 2, unchanged 3, extra kept 1/)
    assert.match(output, /\[3\/3\] ports and processes: 127\.0\.0\.1:4174 free; no residual processes/)
    assert.match(output, /worktree prepared: \/tmp\/worktree \(main checkout \/tmp\/main\)/)
  })
})
