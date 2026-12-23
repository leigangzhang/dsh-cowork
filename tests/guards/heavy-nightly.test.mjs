import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const workflow = readFileSync(resolve(root, '.github/workflows/heavy-nightly.yml'), 'utf8')

/** The lines of the heavy-nightly job block. */
function jobBlock(source) {
  const lines = source.split('\n')
  const start = lines.findIndex((line) => line === '  heavy-nightly:')
  assert.notEqual(start, -1, 'workflow has no heavy-nightly job')
  const end = lines.findIndex((line, index) => index > start && /^ {2}[a-z-]+:$/u.test(line))
  return lines.slice(start, end === -1 ? lines.length : end).join('\n')
}

/** Step names in workflow order. */
function stepNames(source) {
  return [...source.matchAll(/^      - name: (.+)$/gmu)].map((match) => match[1].trim())
}

test('heavy nightly runs daily on main and reports failures as one labeled issue', () => {
  assert.match(workflow, /^name: Heavy Nightly$/m)
  // 15:05 UTC is 07:05 PST / 08:05 PDT: after the local 02:00-06:00 mutation
  // window, which mutation-nightly.yml owns (see mutation-nightly-workflow.test).
  assert.match(workflow, /^on:\n  schedule:\n    - cron: '5 15 \* \* \*'\n  workflow_dispatch:$/m)
  assert.match(workflow, /^permissions:\n  contents: read\n  issues: write$/m)
  assert.match(workflow, /^concurrency:\n  group: heavy-nightly\n  cancel-in-progress: false$/m)
  assert.match(workflow, /^    runs-on: \[self-hosted, heavy\]$/m)
  assert.match(workflow, /timeout-minutes: 240/)
  assert.match(workflow, /run: npm run gates -- nightly --base origin\/main/)
  assert.match(workflow, /DSH_BIN_LATEST: \/Users\/ray\/bin\/dsh/)
  assert.match(workflow, /DSH_BIN_FLOOR: \/Users\/ray\/bin\/dsh/)
  assert.match(workflow, /run: npm run test:coverage/)
  assert.match(workflow, /DSH_HOST_SMOKE_STRICT: "1"/)
  assert.match(workflow, /DSH_COVERAGE_MERGE_ONLY: "1"/)
  assert.match(workflow, /id: heavy\n        continue-on-error: true/)
  assert.match(workflow, /if: steps\.heavy\.outcome == 'failure'/)
  assert.match(workflow, /if: steps\.heavy\.outcome == 'success'/)
  assert.match(workflow, /gh issue list --label heavy-nightly --state open/)
  assert.match(workflow, /gh issue create --title 'heavy-nightly: main is red' --body "\$body" --label heavy-nightly/)
  assert.match(workflow, /gh issue comment "\$existing" --body "\$body"/)
  assert.match(workflow, /gh issue close "\$existing" --reason completed/)
  assert.match(workflow, /exit 1/)
  assert.doesNotMatch(workflow, /secrets\./)
  assert.ok(!/^\s+uses:/mu.test(workflow), 'heavy-nightly must not download any action')
})

test('heavy nightly checks out the trigger commit inline from the local clone', () => {
  function assertCheckout(source) {
    assert.ok(!/^\s+uses:/mu.test(source), 'heavy-nightly must not use actions/checkout')
    const job = jobBlock(source)
    assert.match(job, /^      LOCAL_REPO: \$\{\{ vars\.HEAVY_REPO_PATH \}\}$/m)
    assert.equal(stepNames(job)[0], 'Checkout main', 'checkout must be the first heavy-nightly step')
    const stepsStart = job.indexOf('    steps:\n')
    const firstStepAt = job.indexOf('      - name: Checkout main')
    assert.ok(stepsStart >= 0 && firstStepAt > stepsStart)
    assert.equal(job.slice(stepsStart + '    steps:\n'.length, firstStepAt).trim(), '', 'nothing may run before checkout')
    const checkout = stepBlock(job, 'Checkout main')
    assert.match(checkout, /SOURCE_TOKEN: \$\{\{ github\.token \}\}/)
    assert.match(checkout, /test -d "\$LOCAL_REPO\/\.git" \|\|/)
    assert.match(checkout, /find "\$GITHUB_WORKSPACE" -mindepth 1 -maxdepth 1 -exec rm -rf \{\} \+/)
    assert.match(checkout, /git clone --no-hardlinks --no-checkout "\$LOCAL_REPO" \./)
    assert.match(checkout, /auth="\$\(printf 'x-access-token:%s' "\$SOURCE_TOKEN" \| base64 \| tr -d '\\n'\)"/)
    assert.match(checkout, /git -c "http\.extraheader=AUTHORIZATION: basic \$auth" \\\n\s+fetch --no-tags "https:\/\/github\.com\/\$\{\{ github\.repository \}\}\.git" "\$GITHUB_SHA"/)
    assert.match(checkout, /git checkout --detach FETCH_HEAD/)
    assert.match(checkout, /test "\$\(git rev-parse HEAD\)" = "\$GITHUB_SHA"/, 'the checked-out commit must equal the run github.sha')
    assert.match(checkout, /git update-ref refs\/remotes\/origin\/main FETCH_HEAD/, 'origin/main must resolve in the local clone for --base origin/main')
    assert.doesNotMatch(checkout, /scripts\//, 'checkout runs before any repository script exists')
  }
  assertCheckout(workflow)
  const checkoutStep = stepBlock(workflow, 'Checkout main')
  const actionCheckout = workflow.replace(checkoutStep, [
    '      - name: Checkout main',
    '        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
    '        with:',
    '          ref: main',
    '          fetch-depth: 0',
  ].join('\n'))
  assert.throws(() => assertCheckout(actionCheckout), /uses:|actions\/checkout/u, 'an action checkout must turn the guard red')
  const stepBefore = workflow.replace('      - name: Checkout main\n', '      - name: Prepare workspace\n        run: echo hi\n\n      - name: Checkout main\n')
  assert.throws(() => assertCheckout(stepBefore), /Checkout main|nothing may run before checkout/u, 'a step before checkout must turn the guard red')
  const fetchMain = workflow.replace('"$GITHUB_SHA"', 'main')
  assert.throws(() => assertCheckout(fetchMain), /\$GITHUB_SHA/u, 'fetching main instead of github.sha must turn the guard red')
  const withoutBaseRef = workflow.replace('          git update-ref refs/remotes/origin/main FETCH_HEAD\n', '')
  assert.throws(() => assertCheckout(withoutBaseRef), /origin\/main/u, 'dropping the origin/main pin must turn the guard red')
  const wrongHeadCheck = workflow.replace('          test "$(git rev-parse HEAD)" = "$GITHUB_SHA"\n', '')
  assert.throws(() => assertCheckout(wrongHeadCheck), /rev-parse HEAD|github\.sha/u, 'dropping the HEAD check must turn the guard red')
})

test('a failed nightly creates the heavy-nightly issue when none is open', async () => {
  const fixture = await fakeGhFixture()
  try {
    const result = runStep(workflow, 'Open or update the heavy-nightly issue', fixture, {})
    assert.equal(result.status, 0, result.stderr)
    const calls = await readFile(fixture.log, 'utf8')
    assert.match(calls, /issue list --label heavy-nightly --state open/)
    assert.match(calls, /issue create --title heavy-nightly: main is red/)
    assert.match(calls, /--label heavy-nightly/)
    assert.match(calls, /Commit: aabbccddeeff/)
    assert.doesNotMatch(calls, /issue comment/)
  } finally {
    await fixture.cleanup()
  }
})

test('a failed nightly updates the open heavy-nightly issue instead of opening another', async () => {
  const fixture = await fakeGhFixture()
  try {
    const result = runStep(workflow, 'Open or update the heavy-nightly issue', fixture, { FAKE_GH_OPEN_ISSUE: '42' })
    assert.equal(result.status, 0, result.stderr)
    const calls = await readFile(fixture.log, 'utf8')
    assert.match(calls, /issue comment 42 --body /)
    assert.doesNotMatch(calls, /issue create/)
  } finally {
    await fixture.cleanup()
  }
})

test('a recovered nightly comments the recovery and closes the open issue', async () => {
  const fixture = await fakeGhFixture()
  try {
    const result = runStep(workflow, 'Close the heavy-nightly issue after recovery', fixture, { FAKE_GH_OPEN_ISSUE: '42' })
    assert.equal(result.status, 0, result.stderr)
    const calls = await readFile(fixture.log, 'utf8')
    assert.match(calls, /issue comment 42 --body /)
    assert.match(calls, /issue close 42 --reason completed/)
    assert.match(calls, /passed again on `main`/)
  } finally {
    await fixture.cleanup()
  }
})

test('a recovered nightly with no open issue makes no issue mutation', async () => {
  const fixture = await fakeGhFixture()
  try {
    const result = runStep(workflow, 'Close the heavy-nightly issue after recovery', fixture, {})
    assert.equal(result.status, 0, result.stderr)
    const calls = await readFile(fixture.log, 'utf8')
    assert.match(calls, /issue list --label heavy-nightly --state open/)
    assert.doesNotMatch(calls, /issue (?:create|comment|close)/)
  } finally {
    await fixture.cleanup()
  }
})

async function fakeGhFixture() {
  const tmp = await mkdtemp(join(tmpdir(), 'cowork-heavy-nightly-'))
  const bin = join(tmp, 'bin')
  await mkdir(bin)
  const gh = join(bin, 'gh')
  await writeFile(gh, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'printf "%s\\n" "$*" >> "$FAKE_GH_LOG"',
    'if [ "${1:-}" = "issue" ] && [ "${2:-}" = "list" ]; then',
    '  printf "%s" "${FAKE_GH_OPEN_ISSUE:-}"',
    '  exit 0',
    'fi',
    'exit 0',
    '',
  ].join('\n'))
  await chmod(gh, 0o755)
  const log = join(tmp, 'gh.log')
  await writeFile(log, '')
  return {
    tmp,
    log,
    env: {
      PATH: `${bin}${process.env.PATH === undefined ? '' : `:${process.env.PATH}`}`,
      FAKE_GH_LOG: log,
    },
    cleanup: () => rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  }
}

function runStep(source, name, fixture, extraEnv) {
  const script = stepRun(source, name)
  assert.notEqual(script, '', `step has no run block: ${name}`)
  return spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      ...fixture.env,
      GH_TOKEN: 'test-token',
      GH_REPO: 'owner/repo',
      HEAD_SHA: 'aabbccddeeff',
      RUN_URL: 'https://github.com/owner/repo/actions/runs/1',
      ...extraEnv,
    },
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

test('the nightly unit coverage step does not write a unit job summary', () => {
  assert.match(workflow, /- name: Run unit coverage for the layered merge\n        env:\n          DSH_JOB_SUMMARY_EXTERNAL: "1"\n        run: npm run test:coverage/)
})
