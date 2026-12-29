import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { closeStore, openReadStore, readEvents, readHeader, readLeaseRows } from '../../tools/path-lease/store.mjs'
import { runCli } from '../../tools/path-lease/cli.mjs'

const TMP_REAL = realpathSync(tmpdir())
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
}

function tmpDir(t, prefix = 'pl-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  assert.ok(dir.startsWith(TMP_REAL + sep), 'temp directory must live under tmpdir')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' })
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

function commit(repo, message, files) {
  for (const [name, content] of files) {
    mkdirSync(dirname(join(repo, name)), { recursive: true })
    writeFileSync(join(repo, name), content)
    git(repo, ['add', name])
  }
  git(repo, [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    'commit', '-m', message,
  ])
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

async function cli(argv, options = {}) {
  let out = ''
  let err = ''
  const exitCode = await runCli(argv, {
    ...options,
    stdout: { write: (text) => { out += text } },
    stderr: { write: (text) => { err += text } },
  })
  return { exitCode, out, err }
}

test('clock-reset rejects invalid UTC timestamps without creating or mutating a store', async (t) => {
  const cwd = makeRepo(t)
  const dbPath = dbFor(cwd)
  const clock = clk('2026-12-28T12:00:00Z')
  const reset = (to) => cli(['clock-reset', '--to', to, '--yes', '--json'], { cwd, clock })
  const snapshot = () => {
    const db = openReadStore(dbPath)
    try {
      return { rows: readLeaseRows(db), events: readEvents(db), watermark: readHeader(db).maxSeenAt }
    } finally {
      closeStore(db)
    }
  }
  assert.equal((await reset('0')).exitCode, 2)
  assert.equal(existsSync(dbPath), false)
  const lease = await cli(['acquire', '--plan', 'RT', '--task', 'T1', '--session', 'S1',
    '--paths', 'src/a.ts'], { cwd, clock })
  assert.equal(lease.exitCode, 0, lease.err)
  const before = snapshot()
  for (const to of ['0', '2026-02-30T00:00:00.000Z', '2026-01-01T00:00:00',
    '2026-01-01T00:00:00+01:00', '2026-01-01T24:00:00Z', '2026-12-28T12:00:01Z']) {
    const result = await reset(to)
    assert.equal(result.exitCode, 2, to)
    assert.equal(JSON.parse(result.out).code, 'invalid_request', to)
    assert.deepEqual(snapshot(), before, to)
  }
  const valid = await reset('2024-02-29T00:00:00Z')
  assert.equal(valid.exitCode, 0, valid.err)
  assert.equal(snapshot().watermark, '2024-02-29T00:00:00.000Z')
})

test('CLI emits JSON only on stdout and Chinese errors on stderr', async (t) => {
  const root = makeRepo(t)
  const acquireArgs = [
    'acquire', '--plan', 'RT', '--task', 'T1', '--session', 'S1',
    '--paths', 'src/a.ts', '--json',
  ]
  const a = await cli(acquireArgs, { cwd: root })
  assert.equal(a.exitCode, 0, a.err)
  const acquired = JSON.parse(a.out)
  assert.equal(acquired.ok, true)
  assert.equal(acquired.acquired, true)
  const conflictArgs = [
    'acquire', '--plan', 'RT', '--task', 'T2', '--session', 'S2',
    '--paths', 'src/a.ts', '--json',
  ]
  const conflict = await cli(conflictArgs, { cwd: root })
  assert.equal(conflict.exitCode, 1)
  const parsed = JSON.parse(conflict.out)
  assert.equal(parsed.ok, false)
  assert.equal(parsed.code, 'lease_conflict')
  assert.match(parsed.message, /RT\/T1/)
  const textError = await cli(['who', '--path', '../bad'], { cwd: root })
  assert.equal(textError.exitCode, 2)
  assert.match(textError.err, /路径租约/)
  assert.equal(textError.out, '')
  const help = await cli(['--help'], { cwd: root })
  assert.equal(help.exitCode, 0)
  assert.match(help.out, /path-lease|路径租约/i)
  const listed = await cli(['list', '--json'], { cwd: root })
  assert.equal(JSON.parse(listed.out).leases.length, 1)
  const releaseArgs = [
    'release', '--plan', 'RT', '--task', 'T1', '--session', 'S1',
    '--generation', '1', '--json',
  ]
  const released = await cli(releaseArgs, { cwd: root })
  assert.equal(JSON.parse(released.out).released, true)
  const badArgs = [
    'acquire', '--plan', 'RT', '--task', 'T1', '--session', 'S1',
    '--paths', 'src/a.ts', '--ttl-minutes', '4', '--json',
  ]
  const bad = await cli(badArgs, { cwd: root })
  assert.equal(bad.exitCode, 2)
  assert.equal(JSON.parse(bad.out).code, 'invalid_request')
  const db = openReadStore(dbFor(root))
  try {
    assert.equal(readLeaseRows(db).length, 1)
  } finally {
    closeStore(db)
  }
})

test('CLI works from a linked worktree against the main checkout database', async (t) => {
  const root = makeRepo(t)
  const wt = join(tmpDir(t, 'pl-wt-'), 'tree')
  git(root, ['worktree', 'add', '-b', 'feature-wt', wt])
  const acquireArgs = [
    'acquire', '--plan', 'RT', '--task', 'T1', '--session', 'S1',
    '--paths', 'feature.txt', '--json',
  ]
  const a = await cli(acquireArgs, { cwd: wt })
  assert.equal(a.exitCode, 0, a.err)
  const listed = await cli(['list', '--json'], { cwd: root })
  const parsed = JSON.parse(listed.out)
  assert.equal(parsed.leases.length, 1)
  assert.equal(parsed.leases[0].paths[0].path, 'feature.txt')
  assert.equal(existsSync(dbFor(wt)), false)
})

test('CLI renders the lease layer reclaimed wording and check refusal', async (t) => {
  const root = makeRepo(t)
  const firstArgs = [
    'acquire', '--plan', 'RT', '--task', 'T1', '--session', 'S1',
    '--paths', 'src/a.ts', '--ttl-minutes', '5',
  ]
  const first = await cli(firstArgs, {
    cwd: root,
    clock: clk('2026-01-01T00:00:00.000Z'),
  })
  assert.equal(first.exitCode, 0, first.err)
  const takeoverArgs = [
    'acquire', '--plan', 'RT', '--task', 'T2', '--session', 'S2',
    '--paths', 'src/a.ts',
  ]
  const takeover = await cli(takeoverArgs, {
    cwd: root,
    clock: clk('2026-01-01T00:06:00.000Z'),
  })
  assert.equal(takeover.exitCode, 0, takeover.err)
  assert.match(
    takeover.out,
    /已回收过期租约：RT\/T1（会话 S1，generation 1，路径 src\/a\.ts，过期 1 分钟）/,
  )
  assert.doesNotMatch(takeover.out, /已回收过期租约 RT\/T1/)
  const db = new DatabaseSync(dbFor(root))
  db.exec(`UPDATE meta SET value = '999' WHERE key = 'fold_rule_version'`)
  db.close()
  const checkArgs = [
    'check', '--plan', 'RT', '--task', 'T2', '--session', 'S2',
    '--generation', '1', '--base', 'HEAD', '--json',
  ]
  const refused = await cli(checkArgs, { cwd: root })
  assert.equal(refused.exitCode, 2)
  assert.equal(JSON.parse(refused.out).code, 'rules_version_mismatch')
  const readable = await cli(['list', '--json'], { cwd: root })
  assert.equal(readable.exitCode, 0)
  assert.equal(JSON.parse(readable.out).rulesMismatch, true)
})

test('CLI treats a zero-byte store as no leases while check still fails', async (t) => {
  const root = makeRepo(t, 'pl-cli-zero-')
  const dbPath = dbFor(root)
  mkdirSync(dirname(dbPath), { recursive: true })
  writeFileSync(dbPath, '')
  const listed = await cli(['list', '--json'], { cwd: root })
  assert.equal(listed.exitCode, 0, listed.err)
  const parsed = JSON.parse(listed.out)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.command, 'list')
  assert.equal(parsed.database, 'missing')
  assert.deepEqual(parsed.leases, [])
  const checked = await cli([
    'check', '--plan', 'RT', '--task', 'T1', '--session', 'S1',
    '--generation', '1', '--base', 'HEAD', '--json',
  ], { cwd: root })
  assert.notEqual(checked.exitCode, 0, checked.err)
  const failure = JSON.parse(checked.out)
  assert.equal(failure.ok, false)
  assert.equal(failure.code, 'lease_not_held')
  assert.equal(statSync(dbPath).size, 0)
})

test('CLI runs when invoked through a symlinked entry path', (t) => {
  const dir = tmpDir(t, 'pl-cli-link-')
  const link = join(dir, 'cli-link.mjs')
  const target = fileURLToPath(new URL('../../tools/path-lease/cli.mjs', import.meta.url))
  symlinkSync(target, link)
  const result = spawnSync(process.execPath, [link, 'help'], {
    cwd: dir, env: GIT_ENV, encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /用法：node tools\/path-lease\/cli\.mjs/)
})

test('CLI check covers display spelling for files, dirs, and dotless paths', async (t) => {
  const root = makeRepo(t, 'pl-cli-spelling-')
  commit(root, 'seed paths', [
    ['README.md', 'old\n'],
    ['Src/a.ts', 'old\n'],
  ])
  const base = git(root, ['rev-parse', 'HEAD']).trim()
  const acquired = await cli([
    'acquire', '--plan', 'RT', '--task', 'T1', '--session', 'S1',
    '--paths', 'README.md', '--paths', 'Src/', '--json',
  ], { cwd: root })
  assert.equal(acquired.exitCode, 0, acquired.err)
  commit(root, 'change leased paths', [
    ['README.md', 'readme\n'],
    ['Src/a.ts', 'export const a = 1\n'],
  ])
  const checked = await cli([
    'check', '--plan', 'RT', '--task', 'T1', '--session', 'S1',
    '--generation', '1', '--base', base, '--json',
  ], { cwd: root })
  assert.equal(checked.exitCode, 0, checked.err)
  const body = JSON.parse(checked.out)
  assert.equal(body.ok, true)
  assert.equal(body.covered, true)
  assert.deepEqual([...body.changed].sort(), ['README.md', 'Src/a.ts'])

  const dotlessRoot = makeRepo(t, 'pl-cli-dotless-')
  const dotlessBase = git(dotlessRoot, ['rev-parse', 'HEAD']).trim()
  const dotlessAcquired = await cli([
    'acquire', '--plan', 'RT', '--task', 'T2', '--session', 'S2',
    '--paths', '\u0131', '--json',
  ], { cwd: dotlessRoot })
  assert.equal(dotlessAcquired.exitCode, 0, dotlessAcquired.err)
  commit(dotlessRoot, 'commit i under dotless lease', [['i', 'plain\n']])
  const refused = await cli([
    'check', '--plan', 'RT', '--task', 'T2', '--session', 'S2',
    '--generation', '1', '--base', dotlessBase, '--json',
  ], { cwd: dotlessRoot })
  assert.equal(refused.exitCode, 1, refused.err)
  const failure = JSON.parse(refused.out)
  assert.equal(failure.ok, false)
  assert.equal(failure.code, 'out_of_lease')
  assert.deepEqual(failure.details.outOfLease, ['i'])
  assert.equal(failure.details.outOfLeaseDetails[0].reason, 'spelling_mismatch')
})
