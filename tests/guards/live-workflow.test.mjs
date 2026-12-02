import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The secret-bearing live workflow.
 *
 * The one lane that injects `DEEPSEEK_API_KEY` must be trusted-event only, must
 * fail when a secret is missing, and must never become a PR-blocking gate. The
 * other workflows must stay secret-free.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const read = (rel) => readFileSync(resolve(root, rel), 'utf8')
const live = read('.github/workflows/live.yml')

test('the live workflow runs only on trusted events', () => {
  assert.match(live, /^name: Live evaluation$/m)
  assert.match(live, /^on:\n  workflow_dispatch:\n  schedule:\n    - cron: '17 3 \* \* \*'\n  pull_request:\n    types: \[labeled\]$/m)
  assert.doesNotMatch(live, /pull_request_target/)
  assert.doesNotMatch(live, /^  push:/m)
  assert.match(live, /github\.event_name != 'pull_request' \|\| github\.event\.label\.name == 'live-eval'/)
})

test('the live workflow injects the provider secrets and fails a missing one', () => {
  for (const secret of ['DEEPSEEK_API_KEY', 'DEEPSEEK_MODE', 'DEEPSEEK_MODE_LEVEL']) {
    assert.match(live, new RegExp(`\\$\\{\\{ secrets\\.${secret} \\}\\}`), `missing secret ${secret}`)
  }
  assert.match(live, /live evaluation needs \$name; configure the repository secrets/)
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
  for (const path of ['ci.yml', 'pre-merge.yml', 'heavy.yml', 'release.yml', 'gate-artifact-v2.yml', 'base-recheck.yml']) {
    const text = read(`.github/workflows/${path}`)
    assert.doesNotMatch(text, /DEEPSEEK_API_KEY/, `${path} must not inject the live provider key`)
    assert.doesNotMatch(text, /DEEPSEEK_MODE/, `${path} must not inject the live model identity`)
  }
})
