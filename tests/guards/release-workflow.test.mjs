import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { latestNightlyState, requireHeavyNightly } from '../../scripts/ci/require-heavy-nightly.mjs'
import { requiredCheckState } from '../../scripts/ci/release-precheck.mjs'
import { publishAllowed } from '../../scripts/release/publish-guard.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const workflow = readFileSync(resolve(root, '.github/workflows/release.yml'), 'utf8')
const script = resolve(root, 'scripts/ci/require-heavy-nightly.mjs')
const precheckScript = resolve(root, 'scripts/ci/release-precheck.mjs')
const publishGuardScript = resolve(root, 'scripts/release/publish-guard.mjs')
const releaseSha = 'f'.repeat(40)

function assertReleaseStructure(source) {
  assert.match(source, /^name: Publish plugin$/m)
  assert.match(
    source,
    /^on:\n  push:\n    tags:\n      - 'v\*'\n  workflow_dispatch:\n    inputs:\n      dry_run:\n        description: .+\n        type: boolean\n        default: true$/m,
  )
  assert.match(source, /^permissions:\n  contents: write\n  id-token: write\n  actions: read$/m)
  assert.doesNotMatch(source, /statuses:|heavy-gate|checks: write/)
  const precheck = source.indexOf('run: node scripts/ci/release-precheck.mjs')
  const precheckStep = source.slice(source.lastIndexOf('      - name: Precheck the release head', precheck))
  assert.match(precheckStep, /GH_TOKEN: \$\{\{ github\.token \}\}/)
  assert.match(precheckStep, /GITHUB_REPOSITORY: \$\{\{ github\.repository \}\}/)
  assert.match(precheckStep, /RELEASE_SHA: \$\{\{ github\.sha \}\}/)
  assert.doesNotMatch(source, /secrets\./)
  const uses = [...source.matchAll(/^\s+(?:- )?uses:\s+(\S+)(?:\s+#.*)?$/gm)].map((match) => match[1])
  assert.ok(uses.length >= 2, 'expected checkout and setup-node')
  for (const use of uses) assert.match(use, /^[^@]+@[0-9a-f]{40}$/u, `action is not pinned: ${use}`)
  assert.match(source, /node-version-file: \.node-version/)
  assert.match(source, /fetch-depth: 0/)
  const gates = source.indexOf('run: npm run gates -- release')
  const publish = source.indexOf('name: Publish to npm')
  assert.ok(precheck >= 0 && gates > precheck && publish > gates, 'precheck must precede gates release and publish')
  for (const removed of ['npm run check:typescript', 'npm test', 'npm run check:repo-rules', 'npm run evidence:verify', 'npm run release:verify']) {
    assert.equal(source.includes(removed), false, `release workflow must not rerun ${removed}`)
  }
}

/** Steps in the release job, split on six-space list markers. */
function releaseStepBlocks(source) {
  const start = source.indexOf('    steps:\n')
  assert.ok(start >= 0, 'release workflow has no steps block')
  const lines = source.slice(start + '    steps:\n'.length).split('\n')
  const steps = []
  let current = null
  for (const line of lines) {
    if (/^      - /.test(line)) {
      if (current !== null) steps.push(current)
      current = line
      continue
    }
    if (/^\S/.test(line)) break
    if (current !== null) current += `\n${line}`
  }
  if (current !== null) steps.push(current)
  return steps
}

function dryRunDefaultProblems(source) {
  return /^  workflow_dispatch:\n    inputs:\n      dry_run:\n(?:        .+\n)*?        default: true$/m.test(source)
    ? []
    : ['release.yml: workflow_dispatch dry_run must default to true']
}

function publishStepProblems(step) {
  if (!/npm publish|gh release create|--provenance|npm pack/u.test(step)) return []
  const name = /-\s*name:\s*(.+)$/m.exec(step)?.[1] ?? 'publish step'
  const condition = /^\s*if:\s*(.+)$/m.exec(step)?.[1] ?? ''
  const guarded = /github\.event_name == 'push'/u.test(condition) && /inputs\.dry_run == false/u.test(condition)
  return guarded ? [] : [`release.yml: ${name} can run during dry-run`]
}

/** Problems that would let a dry-run dispatch execute publishing steps. */
function dryRunPublishProblems(source) {
  return [
    ...dryRunDefaultProblems(source),
    ...releaseStepBlocks(source).flatMap(publishStepProblems),
  ]
}

test('release validates the release head before running release gates', () => {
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

test('release dry-run skips every publish step, and the guard turns red without the condition', () => {
  assert.deepEqual(dryRunPublishProblems(workflow), [])
  assert.ok(dryRunPublishProblems(workflow.replace(
    '      - name: Publish to npm\n        if: github.event_name == \'push\' || inputs.dry_run == false\n',
    '      - name: Publish to npm\n',
  )).some((problem) => problem.includes('Publish to npm can run during dry-run')))
  assert.ok(dryRunPublishProblems(workflow.replace('        default: true', '        default: false'))
    .some((problem) => problem.includes('dry_run must default to true')))
})

test('requiredCheckState picks the newest required check for the release head', () => {
  const sha = 'f'.repeat(40)
  assert.equal(requiredCheckState(undefined, sha), 'missing')
  assert.equal(requiredCheckState({ check_runs: [] }, sha), 'missing')
  assert.equal(requiredCheckState({
    check_runs: [{ name: 'Require all checks to pass', head_sha: sha, status: 'in_progress', conclusion: null, started_at: '2026-12-04T00:00:00Z' }],
  }, sha), 'in_progress')
  assert.equal(requiredCheckState({
    check_runs: [
      { name: 'Require all checks to pass', head_sha: sha, status: 'completed', conclusion: 'failure', started_at: '2026-12-03T00:00:00Z' },
      { name: 'Require all checks to pass', head_sha: sha, status: 'completed', conclusion: 'success', started_at: '2026-12-04T00:00:00Z' },
      { name: 'Require all checks to pass', head_sha: 'e'.repeat(40), status: 'completed', conclusion: 'failure', started_at: '2026-12-05T00:00:00Z' },
    ],
  }, sha), 'success')
  assert.equal(requiredCheckState({
    check_runs: [{ name: 'Require all checks to pass', head_sha: sha, status: 'completed', conclusion: null, started_at: '2026-12-04T00:00:00Z' }],
  }, sha), 'unknown')
})

async function gitReleaseFixture({ main = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'cowork-release-precheck-'))
  const git = (args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
  await writeFile(join(dir, 'README.md'), '# fixture\n')
  git(['init', '-q', '-b', 'main'])
  git(['add', 'README.md'])
  git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'base'])
  const mainSha = git(['rev-parse', 'HEAD']).stdout.trim()
  git(['update-ref', 'refs/remotes/origin/main', mainSha])
  let releaseSha = mainSha
  if (!main) {
    git(['checkout', '-q', '-b', 'feature'])
    await writeFile(join(dir, 'feature.txt'), 'feature\n')
    git(['add', 'feature.txt'])
    git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'feature'])
    releaseSha = git(['rev-parse', 'HEAD']).stdout.trim()
  }
  return { dir, releaseSha, cleanup: () => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) }
}

async function fakePrecheckGh({ checks, pulls, ciRuns, heavyRuns, failPath = '' }) {
  const tmp = await mkdtemp(join(tmpdir(), 'cowork-release-precheck-gh-'))
  const bin = join(tmp, 'bin')
  await mkdir(bin)
  const files = {
    checks: join(tmp, 'checks.json'),
    pulls: join(tmp, 'pulls.json'),
    ciRuns: join(tmp, 'ci-runs.json'),
    heavyRuns: join(tmp, 'heavy-runs.json'),
  }
  await writeFile(files.checks, JSON.stringify(checks))
  await writeFile(files.pulls, JSON.stringify(pulls))
  await writeFile(files.ciRuns, JSON.stringify(ciRuns))
  await writeFile(files.heavyRuns, JSON.stringify(heavyRuns))
  const gh = join(bin, 'gh')
  await writeFile(gh, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'if [ -n "${FAKE_GH_FAIL_PATH:-}" ] && [[ "$*" == *"$FAKE_GH_FAIL_PATH"* ]]; then echo boom >&2; exit 1; fi',
    'case "$*" in',
    '  *"/commits/"*"/pulls"*) cat "$FAKE_GH_PULLS" ;;',
    '  *"/check-runs"*) cat "$FAKE_GH_CHECKS" ;;',
    '  *"/actions/workflows/ci.yml/runs"*) cat "$FAKE_GH_CI_RUNS" ;;',
    '  *) cat "$FAKE_GH_HEAVY_RUNS" ;;',
    'esac',
    '',
  ].join('\n'))
  await chmod(gh, 0o755)
  return {
    env: {
      PATH: `${bin}${process.env.PATH === undefined ? '' : `:${process.env.PATH}`}`,
      FAKE_GH_CHECKS: files.checks,
      FAKE_GH_PULLS: files.pulls,
      FAKE_GH_CI_RUNS: files.ciRuns,
      FAKE_GH_HEAVY_RUNS: files.heavyRuns,
      FAKE_GH_FAIL_PATH: failPath,
      GH_TOKEN: 'test-token',
      GITHUB_REPOSITORY: 'owner/repo',
    },
    cleanup: () => rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  }
}

function mergedPull(releaseSha, headSha) {
  return {
    number: 7,
    state: 'closed',
    merged_at: '2026-12-04T00:00:00Z',
    merge_commit_sha: releaseSha,
    head: { sha: headSha },
    base: { ref: 'main' },
  }
}

function successPrecheckGh(sha, headSha = 'e'.repeat(40)) {
  return fakePrecheckGh({
    pulls: [mergedPull(sha, headSha)],
    checks: {
      check_runs: [{ name: 'Require all checks to pass', head_sha: headSha, status: 'completed', conclusion: 'success', started_at: '2026-12-04T00:00:00Z' }],
    },
    ciRuns: {
      workflow_runs: [{ head_sha: sha, event: 'push', status: 'completed', conclusion: 'success', created_at: '2026-12-04T00:00:00Z' }],
    },
    heavyRuns: {
      workflow_runs: [{ head_sha: sha, status: 'completed', conclusion: 'success', created_at: '2026-12-04T00:00:00Z' }],
    },
  })
}

test('the release precheck requires main ancestry, required check success, and Heavy Nightly success', async () => {
  const repo = await gitReleaseFixture()
  const gh = await successPrecheckGh(repo.releaseSha)
  try {
    const ok = spawnSync(process.execPath, [precheckScript], {
      cwd: repo.dir,
      encoding: 'utf8',
      env: { ...process.env, ...gh.env, RELEASE_SHA: repo.releaseSha },
    })
    assert.equal(ok.status, 0, ok.stderr)
    assert.match(ok.stdout, new RegExp(`Release precheck for ${repo.releaseSha}: on main, merged PR required check success, main push CI success, Heavy Nightly success`))
  } finally {
    await gh.cleanup()
    await repo.cleanup()
  }

  const offMainRepo = await gitReleaseFixture({ main: false })
  const offMainGh = await successPrecheckGh(offMainRepo.releaseSha)
  try {
    const result = spawnSync(process.execPath, [precheckScript], {
      cwd: offMainRepo.dir,
      encoding: 'utf8',
      env: { ...process.env, ...offMainGh.env, RELEASE_SHA: offMainRepo.releaseSha },
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /is not on origin\/main/u)
    assert.match(result.stderr, /Merge the commit to main/u)
  } finally {
    await offMainGh.cleanup()
    await offMainRepo.cleanup()
  }
})

test('the release precheck names how to fix missing required checks or Heavy Nightly', async () => {
  const repo = await gitReleaseFixture()
  const headSha = 'e'.repeat(40)
  const noCheckGh = await fakePrecheckGh({
    pulls: [mergedPull(repo.releaseSha, headSha)],
    checks: { check_runs: [] },
    ciRuns: { workflow_runs: [{ head_sha: repo.releaseSha, event: 'push', status: 'completed', conclusion: 'success', created_at: '2026-12-04T00:00:00Z' }] },
    heavyRuns: { workflow_runs: [{ head_sha: repo.releaseSha, status: 'completed', conclusion: 'success', created_at: '2026-12-04T00:00:00Z' }] },
  })
  try {
    const result = spawnSync(process.execPath, [precheckScript], {
      cwd: repo.dir,
      encoding: 'utf8',
      env: { ...process.env, ...noCheckGh.env, RELEASE_SHA: repo.releaseSha },
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /required check "Require all checks to pass" is missing/u)
    assert.match(result.stderr, /rerun CI on that PR head/u)
  } finally {
    await noCheckGh.cleanup()
  }

  const noNightlyGh = await fakePrecheckGh({
    pulls: [mergedPull(repo.releaseSha, headSha)],
    checks: {
      check_runs: [{ name: 'Require all checks to pass', head_sha: headSha, status: 'completed', conclusion: 'success', started_at: '2026-12-04T00:00:00Z' }],
    },
    ciRuns: { workflow_runs: [{ head_sha: repo.releaseSha, event: 'push', status: 'completed', conclusion: 'success', created_at: '2026-12-04T00:00:00Z' }] },
    heavyRuns: { workflow_runs: [] },
  })
  try {
    const result = spawnSync(process.execPath, [precheckScript], {
      cwd: repo.dir,
      encoding: 'utf8',
      env: { ...process.env, ...noNightlyGh.env, RELEASE_SHA: repo.releaseSha },
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /has no successful Heavy Nightly run \(latest: missing\)/u)
    assert.match(result.stderr, /dispatch heavy-nightly\.yml/u)
  } finally {
    await noNightlyGh.cleanup()
    await repo.cleanup()
  }
})

test('the release precheck fails closed when the merge commit has no merged PR', async () => {
  const repo = await gitReleaseFixture()
  const gh = await fakePrecheckGh({
    pulls: [],
    checks: { check_runs: [] },
    ciRuns: { workflow_runs: [{ head_sha: repo.releaseSha, event: 'push', status: 'completed', conclusion: 'success', created_at: '2026-12-04T00:00:00Z' }] },
    heavyRuns: { workflow_runs: [{ head_sha: repo.releaseSha, status: 'completed', conclusion: 'success', created_at: '2026-12-04T00:00:00Z' }] },
  })
  try {
    const result = spawnSync(process.execPath, [precheckScript], {
      cwd: repo.dir,
      encoding: 'utf8',
      env: { ...process.env, ...gh.env, RELEASE_SHA: repo.releaseSha },
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /was not produced by a merged pull request/u)
    assert.match(result.stderr, /release only publishes PR merge commits/u)
  } finally {
    await gh.cleanup()
    await repo.cleanup()
  }
})

test('the release precheck rejects a merged PR whose head required check is red', async () => {
  const repo = await gitReleaseFixture()
  const headSha = 'e'.repeat(40)
  const gh = await fakePrecheckGh({
    pulls: [mergedPull(repo.releaseSha, headSha)],
    checks: {
      check_runs: [{ name: 'Require all checks to pass', head_sha: headSha, status: 'completed', conclusion: 'failure', started_at: '2026-12-04T00:00:00Z' }],
    },
    ciRuns: { workflow_runs: [{ head_sha: repo.releaseSha, event: 'push', status: 'completed', conclusion: 'success', created_at: '2026-12-04T00:00:00Z' }] },
    heavyRuns: { workflow_runs: [{ head_sha: repo.releaseSha, status: 'completed', conclusion: 'success', created_at: '2026-12-04T00:00:00Z' }] },
  })
  try {
    const result = spawnSync(process.execPath, [precheckScript], {
      cwd: repo.dir,
      encoding: 'utf8',
      env: { ...process.env, ...gh.env, RELEASE_SHA: repo.releaseSha },
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /merged PR head .* required check "Require all checks to pass" is failure/u)
  } finally {
    await gh.cleanup()
    await repo.cleanup()
  }
})

test('the release precheck fails closed when the PR lookup API fails', async () => {
  const repo = await gitReleaseFixture()
  const gh = await fakePrecheckGh({
    pulls: [],
    checks: { check_runs: [] },
    ciRuns: { workflow_runs: [] },
    heavyRuns: { workflow_runs: [] },
    failPath: '/pulls',
  })
  try {
    const result = spawnSync(process.execPath, [precheckScript], {
      cwd: repo.dir,
      encoding: 'utf8',
      env: { ...process.env, ...gh.env, RELEASE_SHA: repo.releaseSha },
    })
    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}${result.stderr}`, /failed: boom/u)
  } finally {
    await gh.cleanup()
    await repo.cleanup()
  }
})

test('the release precheck rejects a failed main push CI run on the merge commit', async () => {
  const repo = await gitReleaseFixture()
  const headSha = 'e'.repeat(40)
  const gh = await fakePrecheckGh({
    pulls: [mergedPull(repo.releaseSha, headSha)],
    checks: {
      check_runs: [{ name: 'Require all checks to pass', head_sha: headSha, status: 'completed', conclusion: 'success', started_at: '2026-12-04T00:00:00Z' }],
    },
    ciRuns: { workflow_runs: [{ head_sha: repo.releaseSha, event: 'push', status: 'completed', conclusion: 'failure', created_at: '2026-12-04T00:00:00Z' }] },
    heavyRuns: { workflow_runs: [{ head_sha: repo.releaseSha, status: 'completed', conclusion: 'success', created_at: '2026-12-04T00:00:00Z' }] },
  })
  try {
    const result = spawnSync(process.execPath, [precheckScript], {
      cwd: repo.dir,
      encoding: 'utf8',
      env: { ...process.env, ...gh.env, RELEASE_SHA: repo.releaseSha },
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /main push CI \(ci\.yml\) is failure/u)
  } finally {
    await gh.cleanup()
    await repo.cleanup()
  }
})

test('publish guard refuses local publish and allows only the release workflow', () => {
  assert.equal(publishAllowed({}), false)
  assert.equal(publishAllowed({ GITHUB_ACTIONS: 'true', GITHUB_WORKFLOW_REF: 'owner/repo/.github/workflows/ci.yml@refs/heads/main' }), false)
  assert.equal(publishAllowed({ GITHUB_ACTIONS: 'true', GITHUB_WORKFLOW_REF: 'owner/repo/.github/workflows/release.yml@refs/tags/v0.2.1' }), true)
  const baseEnv = { ...process.env, GITHUB_ACTIONS: '', GITHUB_WORKFLOW_REF: '', GITHUB_WORKFLOW: '' }
  const local = spawnSync(process.execPath, [publishGuardScript], { cwd: root, encoding: 'utf8', env: baseEnv })
  assert.equal(local.status, 1)
  assert.match(local.stderr, /local publishing is forbidden/u)
  assert.match(local.stderr, /release workflow/u)
  const release = spawnSync(process.execPath, [publishGuardScript], {
    cwd: root,
    encoding: 'utf8',
    env: { ...baseEnv, GITHUB_ACTIONS: 'true', GITHUB_WORKFLOW_REF: 'owner/repo/.github/workflows/release.yml@refs/tags/v0.2.1' },
  })
  assert.equal(release.status, 0, release.stderr)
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
