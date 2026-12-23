import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectFloorChanges, debtFileProblems, floorDiffProblems } from '../../tools/coverage-floors.mjs'

/**
 * The browser coverage floor ratchet.
 *
 * `--check` and `--diff` run against temporary repositories shaped like this
 * one, so a regression in the debt rules goes red without touching the
 * committed floor file. The raised and matching-debt cases also prove the
 * guard can stay green.
 */

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const TOOL = join(root, 'tools/coverage-floors.mjs')
const FLOORS = 'tools/coverage-browser-floors.json'
const DEBT = 'tools/coverage-browser-floor-debt.json'
const SOURCE = 'src/client/a.tsx'
const DIRTY_ENTRY = {
  file: SOURCE,
  key: 'lineCoverage',
  floor: 90,
  kind: 'host-boundary',
  scope: 'the host hides the capability',
  reason: 'the current DSH host cannot execute the callback',
  exitWhen: 'the host provides the capability and the scenario runs',
}

/** Write one JSON file. */
function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

/** One temporary repository tree plus a legal empty debt file. */
function fixture({ floors, debt = { formatVersion: 1, entries: [] }, files = [SOURCE] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-coverage-floors-'))
  mkdirSync(join(dir, 'tools'), { recursive: true })
  for (const file of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), 'export const a = 1\n')
  }
  writeJson(join(dir, FLOORS), floors)
  writeJson(join(dir, DEBT), debt)
  return dir
}

/** Run the ratchet CLI inside one fixture. */
function cli(args, cwd) {
  return spawnSync('node', [TOOL, ...args], { cwd, encoding: 'utf8', timeout: 60_000 })
}

/** Fail the test when a git fixture command fails. */
function git(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout
}

/** Commit the base floors, then let the test edit the worktree as the head. */
function committedFixture(options) {
  const dir = fixture(options)
  git(['init', '-q', '-b', 'main'], dir)
  git(['add', '-A'], dir)
  git(['-c', 'user.email=guard@example.com', '-c', 'user.name=guard', 'commit', '-qm', 'base'], dir)
  return dir
}

/** Replace the worktree floors and debt with a head state. */
function head(dir, floors, debt = { formatVersion: 1, entries: [] }) {
  writeJson(join(dir, FLOORS), floors)
  writeJson(join(dir, DEBT), debt)
}

test('--check accepts a host-boundary entry that matches the floor and source file', () => {
  const dir = fixture({
    floors: { version: 1, files: { [SOURCE]: { lineCoverage: 90, functionCoverage: 100 } } },
    debt: { formatVersion: 1, entries: [DIRTY_ENTRY] },
  })
  try {
    const result = cli(['--check', '--root', dir], root)
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stdout, /PASS coverage-floors:check/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('--check rejects an illegal kind, a missing reason, and a missing exitWhen', () => {
  const dir = fixture({
    floors: { version: 1, files: { [SOURCE]: { lineCoverage: 90 } } },
    debt: {
      formatVersion: 1,
      entries: [
        { ...DIRTY_ENTRY, kind: 'test-debt' },
        { ...DIRTY_ENTRY, reason: ' ' },
        { ...DIRTY_ENTRY, exitWhen: '' },
      ],
    },
  })
  try {
    const result = cli(['--check', '--root', dir], root)
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stdout, /kind must be one of host-boundary\|measurement-noise/)
    assert.match(result.stdout, /reason must be a non-empty string/)
    assert.match(result.stdout, /exitWhen must be a non-empty string/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('--check rejects stale debt, duplicate entries, and a deleted source file', () => {
  const dir = fixture({
    floors: { version: 1, files: { [SOURCE]: { lineCoverage: 90 } } },
    debt: { formatVersion: 1, entries: [{ ...DIRTY_ENTRY, floor: 80 }, DIRTY_ENTRY] },
  })
  try {
    const stale = cli(['--check', '--root', dir], root)
    assert.equal(stale.status, 1, `${stale.stdout}\n${stale.stderr}`)
    assert.match(stale.stdout, /debt floor 80 does not match the current 90/)
    assert.match(stale.stdout, /duplicate debt entry/)
    head(dir, { version: 1, files: { [SOURCE]: { lineCoverage: 90 } } }, { formatVersion: 1, entries: [DIRTY_ENTRY] })
    rmSync(join(dir, SOURCE))
    const missing = cli(['--check', '--root', dir], root)
    assert.equal(missing.status, 1, `${missing.stdout}\n${missing.stderr}`)
    assert.match(missing.stdout, /source file src\/client\/a\.tsx does not exist/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('--diff rejects a lowered floor without debt and names file, key, and both values', () => {
  const dir = committedFixture({ floors: { version: 1, files: { [SOURCE]: { lineCoverage: 100 } } } })
  try {
    head(dir, { version: 1, files: { [SOURCE]: { lineCoverage: 90 } } })
    const result = cli(['--diff', '--base', 'HEAD', '--root', dir], root)
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stdout, /lowered src\/client\/a\.tsx lineCoverage: 100 → 90/)
    assert.match(result.stdout, /without a matching debt entry/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('--diff accepts a lowered floor backed by a matching host-boundary entry', () => {
  const dir = committedFixture({ floors: { version: 1, files: { [SOURCE]: { lineCoverage: 100 } } } })
  try {
    head(dir, { version: 1, files: { [SOURCE]: { lineCoverage: 90 } } }, { formatVersion: 1, entries: [DIRTY_ENTRY] })
    const result = cli(['--diff', '--base', 'HEAD', '--root', dir], root)
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stdout, /PASS coverage-floors:diff --base HEAD/)
    assert.match(result.stdout, /lowered src\/client\/a\.tsx lineCoverage: 100 → 90/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('--diff rejects a new floor below 100 without debt and accepts a raised floor', () => {
  const dir = committedFixture({ floors: { version: 1, files: { [SOURCE]: { lineCoverage: 80 } } } })
  try {
    head(dir, { version: 1, files: { [SOURCE]: { lineCoverage: 80, functionCoverage: 90 } } })
    const added = cli(['--diff', '--base', 'HEAD', '--root', dir], root)
    assert.equal(added.status, 1, `${added.stdout}\n${added.stderr}`)
    assert.match(added.stdout, /added src\/client\/a\.tsx functionCoverage: missing → 90/)
    head(dir, { version: 1, files: { [SOURCE]: { lineCoverage: 90 } } })
    const raised = cli(['--diff', '--base', 'HEAD', '--root', dir], root)
    assert.equal(raised.status, 0, `${raised.stdout}\n${raised.stderr}`)
    assert.match(raised.stdout, /raised src\/client\/a\.tsx lineCoverage: 80 → 90/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('--diff rejects a removed floor when the source file still exists', () => {
  const dir = committedFixture({ floors: { version: 1, files: { [SOURCE]: { lineCoverage: 90 } } } })
  try {
    head(dir, { version: 1, files: {} })
    const result = cli(['--diff', '--base', 'HEAD', '--root', dir], root)
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stdout, /removed src\/client\/a\.tsx lineCoverage: 90 → missing/)
    assert.match(result.stdout, /still exists/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('--diff accepts a removed floor once the source file is gone', () => {
  const dir = committedFixture({ floors: { version: 1, files: { [SOURCE]: { lineCoverage: 90 } } } })
  try {
    head(dir, { version: 1, files: {} })
    rmSync(join(dir, SOURCE))
    const result = cli(['--diff', '--base', 'HEAD', '--root', dir], root)
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stdout, /removed src\/client\/a\.tsx lineCoverage: 90 → missing/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('--diff rejects stale debt even when no floor moved', () => {
  const dir = committedFixture({ floors: { version: 1, files: { [SOURCE]: { lineCoverage: 90 } } } })
  try {
    head(dir, { version: 1, files: { [SOURCE]: { lineCoverage: 90 } } }, { formatVersion: 1, entries: [{ ...DIRTY_ENTRY, floor: 80 }] })
    const result = cli(['--diff', '--base', 'HEAD', '--root', dir], root)
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stdout, /debt floor 80 does not match the current 90/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the pure helpers classify added, raised, lowered, and removed floors', () => {
  const base = { 'src/client/a.tsx': { lineCoverage: 90, functionCoverage: 100 }, 'src/client/gone.tsx': { lineCoverage: 80 } }
  const next = { 'src/client/a.tsx': { lineCoverage: 95, functionCoverage: 90 }, 'src/client/new.tsx': { lineCoverage: 70 } }
  assert.deepEqual(collectFloorChanges(base, next), [
    { kind: 'lowered', file: 'src/client/a.tsx', key: 'functionCoverage', base: 100, head: 90 },
    { kind: 'raised', file: 'src/client/a.tsx', key: 'lineCoverage', base: 90, head: 95 },
    { kind: 'removed', file: 'src/client/gone.tsx', key: 'lineCoverage', base: 80, head: null },
    { kind: 'added', file: 'src/client/new.tsx', key: 'lineCoverage', base: null, head: 70 },
  ])
})

test('debtFileProblems rejects an unknown floor key and a wildcard file', () => {
  const floors = { version: 1, files: { [SOURCE]: { lineCoverage: 90 } } }
  const problems = debtFileProblems({
    debt: {
      formatVersion: 1,
      entries: [
        { ...DIRTY_ENTRY, key: 'branchCoverage' },
        { ...DIRTY_ENTRY, file: '*' },
      ],
    },
    floors,
    fileExists: () => true,
  })
  assert.ok(problems.some((problem) => problem.includes('key must be one of lineCoverage|functionCoverage')))
  assert.ok(problems.some((problem) => problem.includes('names no floor in the floor file')))
})

test('floorDiffProblems keeps a malformed base floor file red instead of silently passing', () => {
  const result = floorDiffProblems({
    baseFloors: { version: 2, files: {} },
    headFloors: { version: 1, files: { [SOURCE]: { lineCoverage: 90 } } },
    debt: { formatVersion: 1, entries: [DIRTY_ENTRY] },
    fileExists: () => true,
  })
  assert.ok(result.problems.some((problem) => problem.includes('must be an object with version 1 and a files map')))
})
