import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { latestNightlyState, requireHeavyNightly } from '../../scripts/ci/require-heavy-nightly.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const workflow = readFileSync(resolve(root, '.github/workflows/release.yml'), 'utf8')
const script = resolve(root, 'scripts/ci/require-heavy-nightly.mjs')
const releaseSha = 'f'.repeat(40)

function assertReleaseStructure(source) {
  assert.match(source, /^name: Publish plugin$/m)
  assert.match(source, /^on:\n  push:\n    tags:\n      - 'v\*'$/m)
  assert.match(source, /^permissions:\n  contents: write\n  id-token: write\n  actions: read$/m)
  assert.doesNotMatch(source, /statuses:|heavy-gate|checks: write/)
  const step = source.slice(source.indexOf('      - name: Require a passing Heavy Nightly on the release head'))
  assert.match(step, /GH_TOKEN: \$\{\{ github\.token \}\}/)
  assert.match(step, /GITHUB_REPOSITORY: \$\{\{ github\.repository \}\}/)
  assert.match(step, /RELEASE_SHA: \$\{\{ github\.sha \}\}/)
  assert.match(step, /run: node scripts\/ci\/require-heavy-nightly\.mjs/)
  assert.doesNotMatch(source, /secrets\./)
  const uses = [...source.matchAll(/^\s+(?:- )?uses:\s+(\S+)(?:\s+#.*)?$/gm)].map((match) => match[1])
  assert.ok(uses.length >= 2, 'expected checkout and setup-node')
  for (const use of uses) assert.match(use, /^[^@]+@[0-9a-f]{40}$/u, `action is not pinned: ${use}`)
  assert.match(source, /node-version-file: \.node-version/)
  const evidence = source.indexOf('npm run verify:evidence')
  const gate = source.indexOf('npm run verify:release')
  const nightly = source.indexOf('name: Require a passing Heavy Nightly on the release head')
  const packCheck = source.indexOf('name: Check publish artifact')
  const publish = source.indexOf('name: Publish to npm')
  assert.ok(
    evidence >= 0 && gate > evidence && nightly > gate && packCheck > nightly && publish > packCheck,
    'the Heavy Nightly requirement must sit between the release gate and pack/publish',
  )
}

test('release requires a successful Heavy Nightly on the release head before publishing', () => {
  assertReleaseStructure(workflow)
  assert.throws(
    () => assertReleaseStructure(workflow.replace(/uses: actions\/checkout@[0-9a-f]{40}/u, 'uses: actions/checkout@v4')),
    /pinned/u,
    'an unpinned action must turn the guard red',
  )
  assert.throws(
    () => assertReleaseStructure(workflow.replace('  id-token: write\n  actions: read\n', '  id-token: write\n  statuses: read\n')),
    /actions: read/u,
    'reading commit statuses instead of Actions runs must turn the guard red',
  )
})

async function fakeGhFixture(runs, { exitCode = 0, body = null, stderr = '' } = {}) {
  const tmp = await mkdtemp(join(tmpdir(), 'cowork-release-workflow-'))
  const bin = join(tmp, 'bin')
  await mkdir(bin)
  const runsFile = join(tmp, 'runs.json')
  await writeFile(runsFile, body ?? JSON.stringify({ total_count: runs.length, workflow_runs: runs }))
  const gh = join(bin, 'gh')
  await writeFile(gh, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'printf "%s\\n" "$*" >> "$FAKE_GH_LOG"',
    'cat "$FAKE_GH_RUNS"',
    'printf "%s" "$FAKE_GH_STDERR" >&2',
    `exit ${String(exitCode)}`,
    '',
  ].join('\n'))
  await chmod(gh, 0o755)
  const log = join(tmp, 'gh.log')
  await writeFile(log, '')
  return {
    log,
    env: {
      PATH: `${bin}${process.env.PATH === undefined ? '' : `:${process.env.PATH}`}`,
      FAKE_GH_LOG: log,
      FAKE_GH_RUNS: runsFile,
      FAKE_GH_STDERR: stderr,
      GH_TOKEN: 'test-token',
      GITHUB_REPOSITORY: 'owner/repo',
      RELEASE_SHA: releaseSha,
    },
    cleanup: () => rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  }
}

function runStep(fixture) {
  return spawnSync(process.execPath, [script], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...fixture.env },
  })
}

test('the release requirement fails when the release head has no Heavy Nightly run', async () => {
  const fixture = await fakeGhFixture([])
  try {
    const result = runStep(fixture)
    assert.equal(result.status, 1, result.stdout)
    assert.match(`${result.stdout}\n${result.stderr}`, /has no successful Heavy Nightly run \(latest: missing\)/)
    const calls = await readFile(fixture.log, 'utf8')
    assert.match(calls, new RegExp(`actions/workflows/heavy-nightly\\.yml/runs\\?head_sha=${releaseSha}&per_page=20`))
  } finally {
    await fixture.cleanup()
  }
})

test('the release requirement fails on a failed or unfinished latest Heavy Nightly run', async () => {
  const failed = await fakeGhFixture([
    { head_sha: releaseSha, status: 'completed', conclusion: 'failure', created_at: '2026-12-04T00:00:00Z' },
  ])
  try {
    const result = runStep(failed)
    assert.equal(result.status, 1, result.stdout)
    assert.match(`${result.stdout}\n${result.stderr}`, /has no successful Heavy Nightly run \(latest: failure\)/)
  } finally {
    await failed.cleanup()
  }

  const running = await fakeGhFixture([
    { head_sha: releaseSha, status: 'in_progress', conclusion: null, created_at: '2026-12-04T00:00:00Z' },
  ])
  try {
    const result = runStep(running)
    assert.equal(result.status, 1, result.stdout)
    assert.match(`${result.stdout}\n${result.stderr}`, /has no successful Heavy Nightly run \(latest: in_progress\)/)
  } finally {
    await running.cleanup()
  }
})

test('the release requirement passes only for the newest success on the release head', async () => {
  const fixture = await fakeGhFixture([
    { head_sha: releaseSha, status: 'completed', conclusion: 'failure', created_at: '2026-12-03T00:00:00Z' },
    { head_sha: releaseSha, status: 'completed', conclusion: 'success', created_at: '2026-12-04T00:00:00Z' },
    { head_sha: 'e'.repeat(40), status: 'completed', conclusion: 'failure', created_at: '2026-12-05T00:00:00Z' },
  ])
  try {
    const result = runStep(fixture)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, new RegExp(`Heavy Nightly on ${releaseSha}: success`))
  } finally {
    await fixture.cleanup()
  }

  const olderSuccess = await fakeGhFixture([
    { head_sha: releaseSha, status: 'completed', conclusion: 'success', created_at: '2026-12-03T00:00:00Z' },
    { head_sha: releaseSha, status: 'completed', conclusion: 'cancelled', created_at: '2026-12-04T00:00:00Z' },
  ])
  try {
    const result = runStep(olderSuccess)
    assert.equal(result.status, 1, result.stdout)
    assert.match(`${result.stdout}\n${result.stderr}`, /latest: cancelled/)
  } finally {
    await olderSuccess.cleanup()
  }
})

test('latestNightlyState reports missing, status, conclusion, and the newest matching run', () => {
  assert.equal(latestNightlyState(undefined, releaseSha), 'missing')
  assert.equal(latestNightlyState([], releaseSha), 'missing')
  const runs = [
    { head_sha: releaseSha, status: 'completed', conclusion: 'failure', created_at: '2026-12-03T00:00:00Z' },
    { head_sha: releaseSha, status: 'completed', conclusion: 'success', created_at: '2026-12-04T00:00:00Z' },
    { head_sha: 'e'.repeat(40), status: 'completed', conclusion: 'failure', created_at: '2026-12-05T00:00:00Z' },
    null,
  ]
  assert.equal(latestNightlyState(runs, releaseSha), 'success')
  assert.equal(
    latestNightlyState([{ head_sha: releaseSha, status: 'in_progress', created_at: '2026-12-04T00:00:00Z' }], releaseSha),
    'in_progress',
  )
  assert.equal(
    latestNightlyState([{ head_sha: releaseSha, status: 'completed', created_at: '2026-12-04T00:00:00Z' }], releaseSha),
    'unknown',
  )
  assert.equal(
    latestNightlyState([{ head_sha: releaseSha, created_at: '2026-12-04T00:00:00Z' }], releaseSha),
    'incomplete',
  )
  assert.equal(
    latestNightlyState([{ head_sha: 'e'.repeat(40), status: 'completed', conclusion: 'success', created_at: '2026-12-04T00:00:00Z' }], releaseSha),
    'missing',
    'a success on another commit must not satisfy the release head',
  )
})

test('requireHeavyNightly reads the workflow runs through gh and surfaces API failures', async () => {
  const fixture = await fakeGhFixture([
    { head_sha: releaseSha, status: 'completed', conclusion: 'success', created_at: '2026-12-04T00:00:00Z' },
  ])
  try {
    const outcome = requireHeavyNightly({
      repository: 'owner/repo',
      releaseSha,
      token: 'test-token',
      env: { ...process.env, ...fixture.env },
    })
    assert.equal(outcome.ok, true)
    assert.equal(outcome.state, 'success')
    assert.match(
      outcome.path,
      new RegExp(`^repos/owner/repo/actions/workflows/heavy-nightly\\.yml/runs\\?head_sha=${releaseSha}&per_page=20$`),
    )
    assert.match(await readFile(fixture.log, 'utf8'), /actions\/workflows\/heavy-nightly\.yml\/runs/)
  } finally {
    await fixture.cleanup()
  }

  const failed = await fakeGhFixture([], { exitCode: 1, stderr: 'boom' })
  try {
    assert.throws(
      () => requireHeavyNightly({
        repository: 'owner/repo',
        releaseSha,
        token: 'test-token',
        env: { ...process.env, ...failed.env },
      }),
      /gh api .* failed: boom/,
    )
  } finally {
    await failed.cleanup()
  }

  const invalid = await fakeGhFixture([], { body: '{not json' })
  try {
    assert.throws(
      () => requireHeavyNightly({
        repository: 'owner/repo',
        releaseSha,
        token: 'test-token',
        env: { ...process.env, ...invalid.env },
      }),
      /returned invalid JSON/,
    )
  } finally {
    await invalid.cleanup()
  }
})
