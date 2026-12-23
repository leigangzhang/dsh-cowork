import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PERMISSION_LOG_RELATIVE_PATH,
  closeoutRecordProblems,
  localCloseoutProblems,
  parsePermissionLog,
  permissionLogProblems,
} from '../../tools/closeout-verify.mjs'

/**
 * The `closeout-verify` guard.
 *
 * A closeout record is generated from gate ledgers and `dev:session-cost`, never
 * typed: the gate re-reads both sources so a mistyped failure count or a token
 * total quoted from the wrong session is red. The guard proves the record
 * format, the source comparisons (including a headless session without
 * `sessionStats`), the local-record scan over `.dsh-cowork/closeout/`, the CLI,
 * and that the recorder's own output re-verifies — the fixture under
 * `tests/fixtures/closeout/` is the shared sample.
 */
const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const FIXTURES = 'tests/fixtures/closeout'

const fixtureRecord = () => JSON.parse(readFileSync(resolve(root, `${FIXTURES}/record.json`), 'utf8'))
const fixtureLedger = () => JSON.parse(readFileSync(resolve(root, `${FIXTURES}/ledger.json`), 'utf8'))
const projcache = () => resolve(root, `${FIXTURES}/projcache`)
const ledgers = () => new Map([['fixture-pr', fixtureLedger()]])
const costs = (row = { id: 'session-k7', missing: false, tokens: 6200, steps: 7 }) => new Map([[row.id, row]])

/** Join a record's problems into one searchable string. */
const report = (record, options = {}) => closeoutRecordProblems({ record, ledgers: ledgers(), costs: costs(), ...options }).join('\n')

/** A temporary repository root holding one local closeout record and its ledger. */
async function closeoutHome({ record = fixtureRecord(), ledger = fixtureLedger() } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'cowork-closeout-'))
  await mkdir(join(dir, '.dsh-cowork', 'closeout'), { recursive: true })
  await mkdir(join(dir, 'tests', 'fixtures', 'closeout'), { recursive: true })
  await writeFile(join(dir, 'tests', 'fixtures', 'closeout', 'ledger.json'), JSON.stringify(ledger))
  await writeFile(join(dir, '.dsh-cowork', 'closeout', 'probe.json'), JSON.stringify(record))
  return dir
}

test('a record generated from its sources verifies, and its head binding is checked', () => {
  const record = fixtureRecord()
  assert.deepEqual(closeoutRecordProblems({ record, ledgers: ledgers(), costs: costs(), expectedHead: record.headSha }), [])

  const otherHead = 'd'.repeat(40)
  const bound = closeoutRecordProblems({ record, ledgers: ledgers(), costs: costs(), expectedHead: otherHead })
  assert.ok(bound.some((problem) => problem.includes('but HEAD is')), 'a record bound to another head must be red')
})

test('an edited failure count or token total is red against its sources', () => {
  const failures = fixtureRecord()
  failures.runs[0].failed = 1
  const failureReport = report(failures)
  assert.match(failureReport, /run fixture-pr records failed=1 but the ledger says 0/u)
  assert.match(failureReport, /totals failed=0 do not equal the rows \(1\)/u)

  const tokens = fixtureRecord()
  tokens.sessions[0].tokens = 1
  assert.match(report(tokens), /session session-k7 records tokens=1 but dev:session-cost says 6200/u)
})

test('a missing ledger or session row is a problem, never a zero', () => {
  assert.match(report(fixtureRecord(), { ledgers: new Map() }), /run fixture-pr has no loaded ledger/u)
  const missing = costs({ id: 'session-k7', missing: true })
  assert.match(report(fixtureRecord(), { costs: missing }), /session session-k7 is missing from the projection cache/u)
})

test('a record whose head or mode disagrees with its ledger is red', () => {
  const mode = fixtureRecord()
  mode.runs[0].mode = 'heavy'
  assert.match(report(mode), /mode is heavy but the ledger says pr/u)

  const head = fixtureRecord()
  head.headSha = 'd'.repeat(40)
  assert.match(report(head), /ledger is bound to/u)

  const base = fixtureRecord()
  base.baseSha = 'd'.repeat(40)
  assert.match(report(base), /ledger is bound to base/u)
})

test('a headless session records steps as null and the totals follow', () => {
  const record = fixtureRecord()
  record.sessions = [{ id: 'session-headless', tokens: 16645, steps: null }]
  record.totals = { totalMs: 1234, failed: 0, tokens: 16645, steps: null }
  const headlessCosts = costs({ id: 'session-headless', missing: false, tokens: 16645, steps: null })
  assert.deepEqual(closeoutRecordProblems({ record, ledgers: ledgers(), costs: headlessCosts }), [])

  const zero = { ...record, totals: { ...record.totals, steps: 0 } }
  assert.match(closeoutRecordProblems({ record: zero, ledgers: ledgers(), costs: headlessCosts }).join('\n'), /totals steps=0 do not equal the rows \(null\)/u)

  const typed = { ...record, sessions: [{ id: 'session-headless', tokens: 16645, steps: 3 }] }
  assert.match(closeoutRecordProblems({ record: typed, ledgers: ledgers(), costs: headlessCosts }).join('\n'), /records steps=3 but dev:session-cost says null/u)
})

test('a malformed record is rejected before any comparison', () => {
  assert.deepEqual(closeoutRecordProblems({ record: null }), ['closeout record must be an object'])
  assert.deepEqual(closeoutRecordProblems({ record: [] }), ['closeout record must be an object'])
  const old = fixtureRecord()
  old.formatVersion = 2
  assert.match(report(old), /formatVersion must be 1/u)
})

test('local records are verified against their ledgers and session projections', async () => {
  const clean = await closeoutHome()
  try {
    const result = localCloseoutProblems({ root: clean, headSha: fixtureRecord().headSha, projcacheDir: projcache() })
    assert.equal(result.applicable, true)
    assert.deepEqual(result.records, ['probe.json'])
    assert.deepEqual(result.problems, [])
  } finally {
    await rm(clean, { recursive: true, force: true })
  }

  const edited = fixtureRecord()
  edited.runs[0].failed = 1
  const dirty = await closeoutHome({ record: edited })
  try {
    const result = localCloseoutProblems({ root: dirty, headSha: fixtureRecord().headSha, projcacheDir: projcache() })
    assert.equal(result.applicable, true)
    assert.match(result.problems.join('\n'), /records failed=1 but the ledger says 0/u)
  } finally {
    await rm(dirty, { recursive: true, force: true })
  }

  const empty = await mkdtemp(join(tmpdir(), 'cowork-closeout-empty-'))
  try {
    assert.deepEqual(localCloseoutProblems({ root: empty }), { applicable: false, problems: [], records: [] })
  } finally {
    await rm(empty, { recursive: true, force: true })
  }
})

test('the CLI verifies the fixture and fails on an edited copy', async () => {
  const record = fixtureRecord()
  const ok = spawnSync(process.execPath, [
    'tools/closeout-verify.mjs', '--record', `${FIXTURES}/record.json`, '--projcache', `${FIXTURES}/projcache`, '--head', record.headSha,
  ], { cwd: root, encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  assert.match(ok.stdout, /PASS closeout-verify: fixture-k7/u)

  const dir = await mkdtemp(join(tmpdir(), 'cowork-closeout-cli-'))
  try {
    const edited = fixtureRecord()
    edited.runs[0].failed = 1
    const path = join(dir, 'record.json')
    await writeFile(path, JSON.stringify(edited))
    const bad = spawnSync(process.execPath, [
      'tools/closeout-verify.mjs', '--record', path, '--projcache', projcache(),
    ], { cwd: root, encoding: 'utf8' })
    assert.equal(bad.status, 1)
    assert.match(bad.stdout, /FAIL closeout-verify/u)
    assert.match(bad.stdout, /records failed=1 but the ledger says 0/u)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* The permission log                                                   */
/* ------------------------------------------------------------------ */

/** One permission-log entry in the shape `dsh-orch permission` writes. */
function permissionEntry(overrides = {}) {
  return {
    at: '2026-12-09T05:20:00.000Z',
    sessionId: 'session-k7',
    title: '【执行】K7 记录闸门与 headless dev:session-cost (V0.5)',
    previousValue: 'workspace-write',
    newValue: 'danger-full-access',
    stageId: 'K7',
    caller: 'session-dispatcher',
    ...overrides,
  }
}

test('a session left at danger-full-access fails the closeout', () => {
  const left = permissionLogProblems([permissionEntry()], ['session-k7'])
  assert.equal(left.length, 1)
  assert.match(left[0], /session-k7 was left at danger-full-access/u)
  assert.match(left[0], /switch it back to workspace-write or record it as archived/u)
})

test('only the last entry per session counts, and both closing records pass', () => {
  const switchedBack = permissionLogProblems([
    permissionEntry(),
    permissionEntry({ at: '2026-12-09T06:00:00.000Z', previousValue: 'danger-full-access', newValue: 'workspace-write' }),
  ], ['session-k7'])
  assert.deepEqual(switchedBack, [])

  const archived = permissionLogProblems([
    permissionEntry(),
    permissionEntry({ at: '2026-12-09T06:00:00.000Z', title: null, previousValue: null, newValue: 'archived' }),
  ], ['session-k7'])
  assert.deepEqual(archived, [])

  const reopened = permissionLogProblems([
    permissionEntry(),
    permissionEntry({ at: '2026-12-09T06:00:00.000Z', newValue: 'workspace-write' }),
    permissionEntry({ at: '2026-12-09T07:00:00.000Z', newValue: 'danger-full-access' }),
  ], ['session-k7'])
  assert.equal(reopened.length, 1, 'a session switched back and reopened must be checked again')
})

test('sessions the closeout record does not list are not audited', () => {
  assert.deepEqual(permissionLogProblems([permissionEntry({ sessionId: 'session-other' })], ['session-k7']), [])
  assert.deepEqual(permissionLogProblems([], ['session-k7']), [])
})

test('a malformed permission-log line is a problem, not a skipped row', () => {
  const parsed = parsePermissionLog([
    'not json',
    JSON.stringify({ at: '2026-12-09T05:20:00.000Z', newValue: 'danger-full-access' }),
    JSON.stringify({ at: '2026-12-09T05:20:00.000Z', sessionId: 'session-k7' }),
    JSON.stringify(permissionEntry()),
    '',
  ].join('\n'))
  assert.equal(parsed.entries.length, 1)
  assert.equal(parsed.problems.length, 3)
  assert.match(parsed.problems[0], /^permission log line 1 is not JSON/u)
  assert.equal(parsed.problems[1], 'permission log line 2 has no sessionId')
  assert.equal(parsed.problems[2], 'permission log line 3 has no newValue')
})

test('a local closeout with a super-mode session left open is red until it closes', async () => {
  const dir = await closeoutHome()
  try {
    await mkdir(join(dir, '.dsh-cowork', 'orchestration'), { recursive: true })
    const log = join(dir, ...PERMISSION_LOG_RELATIVE_PATH.split('/'))
    await writeFile(log, `${JSON.stringify(permissionEntry())}\n`)
    const open = localCloseoutProblems({ root: dir, headSha: fixtureRecord().headSha, projcacheDir: projcache() })
    assert.equal(open.problems.length, 1)
    assert.match(open.problems[0], /left at danger-full-access/u)

    await writeFile(log, `${JSON.stringify(permissionEntry())}\n${JSON.stringify(permissionEntry({ at: '2026-12-09T06:00:00.000Z', newValue: 'workspace-write' }))}\n`)
    const closed = localCloseoutProblems({ root: dir, headSha: fixtureRecord().headSha, projcacheDir: projcache() })
    assert.deepEqual(closed.problems, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the recorder writes a record that re-verifies against the same sources', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cowork-closeout-record-'))
  try {
    const ledger = fixtureLedger()
    ledger.identity.headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
    await writeFile(join(dir, 'fixture-pr.json'), JSON.stringify(ledger))
    const out = join(dir, 'record.json')
    const generated = spawnSync(process.execPath, [
      'scripts/dev/closeout-record.mjs', '--stage', 'probe', '--run', 'fixture-pr', '--session', 'session-k7',
      '--projcache', projcache(), '--ledger-dir', dir, '--out', out,
    ], { cwd: root, encoding: 'utf8', timeout: 120_000 })
    assert.equal(generated.status, 0, generated.stdout + generated.stderr)

    const record = JSON.parse(await readFile(out, 'utf8'))
    assert.equal(record.stage, 'probe')
    assert.equal(record.runs[0].failed, 0)
    assert.equal(record.runs[0].passed, 2)
    assert.deepEqual(record.sessions, [{ id: 'session-k7', tokens: 6200, steps: 7 }])
    assert.deepEqual(record.totals, { totalMs: 1234, failed: 0, tokens: 6200, steps: 7 })

    const verified = spawnSync(process.execPath, [
      'tools/closeout-verify.mjs', '--record', out, '--projcache', projcache(), '--head', record.headSha,
    ], { cwd: root, encoding: 'utf8' })
    assert.equal(verified.status, 0, verified.stdout + verified.stderr)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
