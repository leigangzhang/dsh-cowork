import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const workflow = readFileSync(resolve(root, '.github/workflows/release.yml'), 'utf8')
const releaseSha = 'f'.repeat(40)

test('release workflow requires a head-bound heavy-gate before it publishes', () => {
  assert.match(workflow, /^name: Publish plugin$/m)
  assert.match(workflow, /^on:\n  push:\n    tags:\n      - 'v\*'$/m)
  assert.match(workflow, /^permissions:\n  contents: write\n  id-token: write\n  statuses: read$/m)
  assert.match(workflow, /- name: Require a passing heavy-gate on the release head/)
  assert.match(workflow, /RELEASE_SHA: \$\{\{ github\.sha \}\}/)
  assert.match(workflow, /gh api "repos\/\$\{GITHUB_REPOSITORY\}\/commits\/\$\{RELEASE_SHA\}\/statuses\?per_page=100"/)
  assert.match(workflow, /status\.context === "heavy-gate"/)
  assert.match(workflow, /has no successful heavy-gate status/)
  assert.match(workflow, /exit 1/)
  assert.doesNotMatch(workflow, /secrets\./)
  // Action versions stay fixed; the new step adds no action.
  assert.match(workflow, /- uses: actions\/checkout@v4/)
  assert.match(workflow, /- uses: actions\/setup-node@v4/)
  const verifyEvidence = workflow.indexOf('name: Verify release evidence')
  const verifyRelease = workflow.indexOf('name: Verify the release gate')
  const heavyCheck = workflow.indexOf('name: Require a passing heavy-gate on the release head')
  const packCheck = workflow.indexOf('name: Check publish artifact')
  const publish = workflow.indexOf('name: Publish to npm')
  assert.ok(
    verifyEvidence >= 0 && verifyRelease > verifyEvidence && heavyCheck > verifyRelease && packCheck > heavyCheck && publish > packCheck,
    'the heavy-gate requirement must sit between the release gate and the pack/publish steps',
  )
})

test('the release heavy-gate step fails when the release head has no heavy status', async () => {
  const fixture = await fakeGhFixture([])
  try {
    const result = runStep(fixture)
    assert.equal(result.status, 1, result.stdout)
    assert.match(`${result.stdout}\n${result.stderr}`, /has no successful heavy-gate status \(latest: missing\)/)
    const calls = await readFile(fixture.log, 'utf8')
    assert.match(calls, new RegExp(`/commits/${releaseSha}/statuses\\?per_page=100`))
  } finally {
    await fixture.cleanup()
  }
})

test('the release heavy-gate step fails on a non-success heavy status', async () => {
  const fixture = await fakeGhFixture([
    { context: 'heavy-gate', state: 'failure', description: 'blocked: dirty worktree', created_at: '2026-12-04T00:00:00Z' },
  ])
  try {
    const result = runStep(fixture)
    assert.equal(result.status, 1, result.stdout)
    assert.match(`${result.stdout}\n${result.stderr}`, /has no successful heavy-gate status \(latest: failure\)/)
  } finally {
    await fixture.cleanup()
  }
})

test('the release heavy-gate step passes on a successful status for the release head', async () => {
  const fixture = await fakeGhFixture([
    { context: 'heavy-gate', state: 'failure', created_at: '2026-12-03T00:00:00Z' },
    { context: 'heavy-gate', state: 'success', description: 'heavy: passed', created_at: '2026-12-04T00:00:00Z' },
    { context: 'other', state: 'failure', created_at: '2026-12-04T01:00:00Z' },
  ])
  try {
    const result = runStep(fixture)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, new RegExp(`heavy-gate on ${releaseSha}: success`))
  } finally {
    await fixture.cleanup()
  }
})

async function fakeGhFixture(statuses) {
  const tmp = await mkdtemp(join(tmpdir(), 'cowork-release-workflow-'))
  const bin = join(tmp, 'bin')
  await mkdir(bin)
  const statusesFile = join(tmp, 'statuses.json')
  await writeFile(statusesFile, JSON.stringify(statuses))
  const gh = join(bin, 'gh')
  await writeFile(gh, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'printf "%s\\n" "$*" >> "$FAKE_GH_LOG"',
    'cat "$FAKE_GH_STATUSES"',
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
      FAKE_GH_STATUSES: statusesFile,
      GH_TOKEN: 'test-token',
      GITHUB_REPOSITORY: 'owner/repo',
      RELEASE_SHA: releaseSha,
    },
    cleanup: () => rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  }
}

function runStep(fixture) {
  const script = stepRun(workflow, 'Require a passing heavy-gate on the release head')
  assert.notEqual(script, '', 'the heavy-gate step has no run block')
  return spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: { ...process.env, ...fixture.env },
  })
}

function stepBlock(source, name) {
  const lines = source.split('\n')
  const start = lines.indexOf(`      - name: ${name}`)
  if (start === -1) return ''
  const end = lines.findIndex((line, index) => index > start && line.startsWith('      - name:'))
  return lines.slice(start, end === -1 ? undefined : end).join('\n')
}

function stepRun(source, name) {
  const lines = stepBlock(source, name).split('\n')
  const runAt = lines.findIndex((line) => /^\s+run: \|\s*$/.test(line))
  if (runAt === -1) return ''
  const run = []
  for (let index = runAt + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line === '') continue
    if (!line.startsWith('          ')) break
    run.push(line.slice(10))
  }
  return run.join('\n')
}
