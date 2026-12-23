import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The secret-bearing live workflow.
 *
 * The one lane that injects the provider secrets must be trusted-event only,
 * must fail when a secret is missing, must scope each secret to the two steps
 * that consume it, and must never become a PR-blocking gate. The other
 * workflows must stay secret-free.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const read = (rel) => readFileSync(resolve(root, rel), 'utf8')
const live = read('.github/workflows/live.yml')
const SECRETS = ['DEEPSEEK_API_KEY', 'DEEPSEEK_MODE', 'DEEPSEEK_MODE_LEVEL']

/** The lines of the live job block. */
function jobBlock(source) {
  const lines = source.split('\n')
  const start = lines.findIndex((line) => line === '  live:')
  assert.notEqual(start, -1, 'workflow has no live job')
  const end = lines.findIndex((line, index) => index > start && /^ {2}[a-z-]+:$/u.test(line))
  return lines.slice(start, end === -1 ? lines.length : end).join('\n')
}

/** The lines of one named step. */
function stepBlock(job, name) {
  const lines = job.split('\n')
  const start = lines.findIndex((line) => line === `      - name: ${name}`)
  assert.notEqual(start, -1, `workflow has no step: ${name}`)
  const end = lines.findIndex((line, index) => index > start && line.startsWith('      - name:'))
  return lines.slice(start, end === -1 ? lines.length : end).join('\n')
}

test('the live workflow runs only on trusted events and excludes forks and dependabot', () => {
  assert.match(live, /^name: Live evaluation$/m)
  assert.match(live, /^on:\n  workflow_dispatch:\n  schedule:\n    - cron: '17 3 \* \* \*'\n  pull_request:\n    types: \[labeled\]$/m)
  assert.doesNotMatch(live, /^  pull_request_target:/m)
  assert.doesNotMatch(live, /^  push:/m)
  assert.match(live, /NEVER change the `pull_request` trigger to `pull_request_target`/)
  assert.match(live, /before making the repository public/)
  function assertTrustedJob(source) {
    const job = jobBlock(source)
    assert.match(job, /github\.event_name == 'schedule'/u)
    assert.match(job, /github\.event_name == 'workflow_dispatch'/u)
    assert.match(job, /github\.event_name == 'pull_request'/u)
    assert.match(job, /github\.event\.label\.name == 'live-eval'/u)
    assert.ok(job.includes('github.event.pull_request.head.repo.full_name == github.repository'), 'fork PRs must be excluded')
    assert.doesNotMatch(job, /!=/u, 'the job condition keeps the explicit == form')
    assert.ok(job.includes("!(github.event.pull_request.user.login == 'dependabot[bot]')"), 'dependabot PRs must be excluded by PR author')
    assert.doesNotMatch(job, /github\.actor/u, 'the dependabot check must not key on the run trigger actor')
  }
  assertTrustedJob(live)
  assert.throws(
    () => assertTrustedJob(live.replace('          && github.event.pull_request.head.repo.full_name == github.repository\n', '')),
    /fork PRs must be excluded/u,
    'dropping the fork exclusion must turn the guard red',
  )
  assert.throws(
    () => assertTrustedJob(live.replace("          && !(github.event.pull_request.user.login == 'dependabot[bot]')", '')),
    /dependabot PRs must be excluded/u,
    'dropping the dependabot exclusion must turn the guard red',
  )
  assert.throws(
    () => assertTrustedJob(live.replace("          && !(github.event.pull_request.user.login == 'dependabot[bot]')", "          && github.event.pull_request.user.login != 'dependabot[bot]'")),
    /explicit == form/u,
    'switching the condition to != must turn the guard red',
  )
})

test('the live workflow injects the provider secrets only in preflight and the live run', () => {
  function assertSecretIsolation(source) {
    const job = jobBlock(source)
    const stepsAt = job.indexOf('    steps:\n')
    assert.ok(stepsAt >= 0)
    assert.doesNotMatch(job.slice(0, stepsAt), /DEEPSEEK_(?:API_KEY|MODE|MODE_LEVEL)/, 'the job must not declare secrets at job level')
    const consumers = ['Preflight the live provider identity', 'Run the live evaluation']
    for (const name of consumers) {
      const step = stepBlock(job, name)
      for (const secret of SECRETS) {
        assert.ok(step.includes(`${secret}: \${{ secrets.${secret} }}`), `${name} must receive ${secret}`)
      }
    }
    for (const name of ['Checkout evaluated ref', 'Set up Node', 'Install dependencies', 'Build the artifact under test']) {
      const step = stepBlock(job, name)
      for (const secret of SECRETS) {
        assert.ok(!step.includes(secret), `${name} must not see ${secret}`)
      }
    }
    for (const secret of SECRETS) {
      const matches = source.match(new RegExp(`\\$\\{\\{ secrets\\.${secret} \\}\\}`, 'gu')) ?? []
      assert.equal(matches.length, 2, `${secret} must appear in exactly two steps`)
    }
  }
  assertSecretIsolation(live)
  assert.throws(
    () => assertSecretIsolation(live.replace('    timeout-minutes: 45\n', '    timeout-minutes: 45\n    env:\n      DEEPSEEK_API_KEY: ${{ secrets.DEEPSEEK_API_KEY }}\n')),
    /job must not declare secrets|job-level/u,
    'a job-level secret must turn the guard red',
  )
  assert.throws(
    () => assertSecretIsolation(live.replace('      - name: Install dependencies\n        run: npm ci\n', '      - name: Install dependencies\n        env:\n          DEEPSEEK_API_KEY: ${{ secrets.DEEPSEEK_API_KEY }}\n        run: npm ci\n')),
    /Install dependencies must not see DEEPSEEK_API_KEY/u,
    'a secret on npm ci must turn the guard red',
  )
  assert.throws(
    () => assertSecretIsolation(live.replace('      - name: Build the artifact under test\n        run: npm run build\n', '      - name: Build the artifact under test\n        env:\n          DEEPSEEK_MODE: ${{ secrets.DEEPSEEK_MODE }}\n        run: npm run build\n')),
    /Build the artifact under test must not see DEEPSEEK_MODE/u,
    'a secret on build must turn the guard red',
  )
})

test('the live run passes the CI-side budget limits', () => {
  const limits = [['LIVE_MAX_REQUESTS', '110'], ['LIVE_MAX_TOKENS', '2200000'], ['LIVE_MAX_RETRIES', '1']]
  function assertBudgetEnv(source) {
    const job = jobBlock(source)
    assert.doesNotMatch(job.slice(0, job.indexOf('    steps:\n')), /LIVE_MAX_/u, 'budget env must stay on the step, not the job')
    const step = stepBlock(job, 'Run the live evaluation')
    for (const [name, value] of limits) {
      assert.ok(step.includes(`${name}: '${value}'`), `Run the live evaluation must pass ${name}=${value}`)
      assert.equal(source.split(name).length - 1, 1, `${name} must appear in exactly one step`)
    }
  }
  assertBudgetEnv(live)
  for (const [name, value] of limits) {
    assert.throws(
      () => assertBudgetEnv(live.replace(`          ${name}: '${value}'\n`, '')),
      new RegExp(name, 'u'),
      `dropping ${name} must turn the guard red`,
    )
  }
  assert.throws(
    () => assertBudgetEnv(live.replace("          LIVE_MAX_TOKENS: '2200000'\n", "          LIVE_MAX_TOKENS: '0'\n")),
    /LIVE_MAX_TOKENS/u,
    'a zero token limit must turn the guard red',
  )
})

test('the preflight names missing variables and never prints values or lengths', () => {
  const preflight = stepBlock(jobBlock(live), 'Preflight the live provider identity')
  assert.match(preflight, /live evaluation needs \$name; configure the repository secrets/u)
  assert.match(preflight, /echo "\$name present"/u)
  assert.doesNotMatch(preflight, /echo[^\n]*\$\{!name/u, 'the preflight must not print a secret value')
  assert.doesNotMatch(preflight, /\$\{#/u, 'the preflight must not print a secret length')
  assert.match(live, /run: npm run test:e2e:live/)
  assert.match(live, /run: npm run build/)
  assert.match(live, /persist-credentials: false/)
})

test('every workflow action is pinned to a commit SHA', () => {
  for (const path of ['.github/workflows/live.yml']) {
    const uses = [...read(path).matchAll(/^\s+uses:\s+(\S+)(?:\s+#.*)?$/gm)].map((match) => match[1])
    assert.ok(uses.length >= 2, `${path} expected checkout and setup-node`)
    for (const use of uses) assert.match(use, /^[^@]+@[0-9a-f]{40}$/, `${path}: ${use} is not pinned`)
  }
})

test('only the live workflow carries the provider secrets', () => {
  for (const path of ['ci.yml', 'release.yml', 'heavy-nightly.yml', 'mutation-nightly.yml']) {
    const text = read(`.github/workflows/${path}`)
    assert.doesNotMatch(text, /DEEPSEEK_API_KEY/, `${path} must not inject the live provider key`)
    assert.doesNotMatch(text, /DEEPSEEK_MODE/, `${path} must not inject the live model identity`)
  }
})
