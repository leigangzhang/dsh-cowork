import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { heavyNightlyStepLabels } from '../../scripts/ci/nightly-issue-steps.mjs'
import {
  classifyFailure,
  issueBody,
  ledgerGateFault,
  ledgerGates,
  reportDecision,
} from '../../scripts/ci/nightly-issue-render.mjs'
import { reportNightly } from '../../scripts/ci/nightly-issue.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const read = (rel) => readFileSync(resolve(root, rel), 'utf8')
const EXPECTED_HEADINGS = ['### Failed steps', '### Gates', '### Reused / skipped by design', '### Reproduce']

/** Extract the section headings a shared-template body must carry. */
function sectionHeadings(body) {
  return body.split('\n').filter((line) => line.startsWith('### '))
}

/** Assert the unified issue template shape; throws so negative controls can prove it red. */
function assertUnifiedBody(body) {
  const headings = sectionHeadings(body)
  assert.deepEqual(headings, EXPECTED_HEADINGS, `unexpected section headings: ${headings.join(', ')}`)
  assert.match(body, /^## [a-z-]+ failed on main$/m)
  assert.match(body, /^\*\*Result:\*\* ❌ failed — \d+ step\(s\) failed, \d+ gate\(s\) failed$/m)
  assert.match(body, /^\*\*Failure class:\*\* (?:product|gate fault|infrastructure)$/m)
  assert.match(body, /^\| Commit \| Run \| Trigger \| Started \|$/m)
}

test('heavy and mutation issue bodies use the same shared section structure', () => {
  const steps = { heavy: { outcome: 'failure' }, run: { outcome: 'failure' } }
  const make = (workflow) => issueBody({
    workflow,
    headSha: 'a'.repeat(40),
    runUrl: 'https://github.com/owner/repo/actions/runs/1',
    trigger: 'schedule',
    startedAt: '2026-01-01T00:00:00.000Z',
    failures: [{ id: 'lane', label: 'Run lane', outcome: 'failure' }],
    gates: [{ id: 'floor', status: 'reused', reason: 'same host' }],
    steps,
    labels: { heavy: 'Run nightly mode', run: 'Run mutation mode' },
    repo: 'owner/repo',
  })
  const heavy = make('heavy-nightly')
  const mutation = make('mutation-nightly')
  assertUnifiedBody(heavy)
  assertUnifiedBody(mutation)
  assert.deepEqual(sectionHeadings(heavy), sectionHeadings(mutation))
  assert.match(heavy, /^### Reproduce\n- Run: `npm run gates -- nightly --base origin\/main`/m)
  assert.match(mutation, /^### Reproduce\n- Run: `gh workflow run mutation-nightly\.yml --ref main`/m)
  assert.match(heavy, /\[docs\/heavy-run\.md\]\(https:\/\/github\.com\/owner\/repo\/blob\/main\/docs\/heavy-run\.md\)/u)
  assert.match(mutation, /\[tests\/mutation\.md\]\(https:\/\/github\.com\/owner\/repo\/blob\/main\/tests\/mutation\.md\)/u)

  assert.throws(
    () => assertUnifiedBody(heavy.replace('### Gates\n', '')),
    /unexpected section headings|### Gates/u,
    'dropping a section must turn the structure guard red',
  )
  assert.throws(
    () => assertUnifiedBody(heavy.replace('**Result:** ❌ failed', '**Result:** ✅ passed')),
    /Result:/u,
    'a success conclusion must turn the result guard red',
  )
})

test('both nightly helpers delegate issue rendering to nightly-issue.mjs', () => {
  for (const file of ['scripts/ci/heavy-nightly.mjs', 'scripts/ci/mutation-nightly.mjs']) {
    const source = read(file)
    assert.match(source, /from '\.\/nightly-issue\.mjs'/u, `${file} must import the shared module`)
    assert.match(source, /reportNightly\(/u, `${file} must call reportNightly`)
  }
})

test('job.status success cannot mask a failed step or a failed gate', () => {
  const steps = {
    ...Object.fromEntries(Object.keys(heavyNightlyStepLabels()).map((id) => [id, { outcome: 'success' }])),
    heavy: { outcome: 'failure' },
  }
  const decision = reportDecision({ steps })
  assert.equal(decision.red, true)
  assert.equal(decision.failures.length, 1)
  const body = issueBody({
    workflow: 'heavy-nightly',
    headSha: 'a'.repeat(40),
    runUrl: 'https://github.com/owner/repo/actions/runs/1',
    failures: decision.failures,
    gates: [{ id: 'test-visual', status: 'failed', reason: 'exit 1', fault: false }],
    steps,
    ledgerStatus: { state: 'ok' },
  })
  assert.match(body, /\*\*Result:\*\* ❌ failed — 1 step\(s\) failed, 1 gate\(s\) failed/u)
  assert.doesNotMatch(body, /\*\*Result:\*\*[^\n]*success|passed/u)
  assert.doesNotMatch(body, /Job status:/u)
  assert.equal(reportDecision({ steps: { heavy: { outcome: 'success' } } }).red, false)

  const fixture = nightlyGhFixture()
  try {
    reportNightly({
      options: { label: 'heavy-nightly', title: 'heavy-nightly: main is red', workflow: 'heavy-nightly' },
      env: {
        ...fixture.env,
        JOB_STATUS: 'success',
        STEP_OUTCOMES: JSON.stringify(steps),
      },
    })
    const calls = readFileSync(fixture.log, 'utf8')
    assert.match(calls, /issue create --title heavy-nightly: main is red/u)
    assert.match(calls, /\*\*Result:\*\* ❌ failed — 1 step\(s\) failed, 0 gate\(s\) failed/u)
    assert.doesNotMatch(calls, /Job status:|Result:\*\* ❌ failed[^\n]*success|passed/u)
  } finally {
    fixture.cleanup()
  }
})

test('a passed ledger verdict or allowFailure gate stays green', () => {
  const passedLedger = {
    summary: { verdict: 'passed' },
    gates: [{ id: 'test-e2e-bash', state: 'failed', exitCode: 1, command: { exitCode: 1 } }],
  }
  const fromVerdict = ledgerGates(passedLedger)
  assert.equal(reportDecision({ steps: {}, gates: fromVerdict }).red, false)
  const body = issueBody({
    workflow: 'heavy-nightly',
    headSha: 'a'.repeat(40),
    runUrl: 'https://github.com/owner/repo/actions/runs/1',
    failures: [],
    gates: fromVerdict,
    ledgerStatus: { state: 'ok' },
  })
  assert.match(body, /\*\*Result:\*\* ❌ failed — 0 step\(s\) failed, 0 gate\(s\) failed/u)
  assert.match(body, /#### Non-blocking\n- test-e2e-bash \(failed\): exit 1 \(non-blocking\)/u)
  const fromGraph = ledgerGates({
    gates: [{ id: 'coverage-gaps', state: 'failed', exitCode: 1, command: { exitCode: 1 } }],
  })
  assert.equal(reportDecision({ steps: {}, gates: fromGraph }).red, false)
  const blocking = ledgerGates({ gates: [{ id: 'normal', state: 'failed', exitCode: 1 }] })
  assert.equal(reportDecision({ steps: {}, gates: blocking }).red, true)
})

test('the issue lifecycle updates the newest duplicate, warns, and records duplicates in the body', () => {
  const fixture = nightlyGhFixture({
    issues: [
      { number: 52, author: { login: 'github-actions[bot]' }, createdAt: '2026-01-02T00:00:00Z' },
      { number: 41, author: { login: 'github-actions[bot]' }, createdAt: '2026-01-01T00:00:00Z' },
    ],
  })
  const logs = []
  try {
    const outcome = reportNightly({
      options: { label: 'heavy-nightly', title: 'heavy-nightly: main is red', workflow: 'heavy-nightly' },
      env: { ...fixture.env, STEP_OUTCOMES: JSON.stringify({ heavy: { outcome: 'failure' } }) },
      log: (line) => logs.push(line),
    })
    assert.equal(outcome, 'updated')
    assert.ok(logs.some((line) => line.includes('::warning::duplicate open heavy-nightly issue #41; using #52')), logs.join('\n'))
    const calls = readFileSync(fixture.log, 'utf8')
    assert.match(calls, /issue list --label heavy-nightly --state open --limit 1000 --json number,author,createdAt/u)
    assert.match(calls, /issue edit 52 --title heavy-nightly: main is red --body /u)
    assert.match(calls, /issue comment 52 --body /u)
    assert.match(calls, /\*\*Duplicate open issues:\*\* #41/u)
    assert.doesNotMatch(calls, /issue create/u)
    assert.doesNotMatch(calls, /issue edit 41|issue comment 41/u)
  } finally {
    fixture.cleanup()
  }
})

test('recovery closes only bot or current-token issues and leaves human issues open', () => {
  const fixture = nightlyGhFixture({
    login: 'current-token-bot',
    issues: [
      { number: 60, author: { login: 'github-actions[bot]' }, createdAt: '2026-01-03T00:00:00Z' },
      { number: 59, author: { login: 'alice' }, createdAt: '2026-01-02T00:00:00Z' },
      { number: 58, author: { login: 'current-token-bot' }, createdAt: '2026-01-01T00:00:00Z' },
    ],
  })
  const logs = []
  try {
    const outcome = reportNightly({
      options: { label: 'heavy-nightly', title: 'heavy-nightly: main is red', workflow: 'heavy-nightly' },
      env: { ...fixture.env, STEP_OUTCOMES: JSON.stringify({ heavy: { outcome: 'success' } }), JOB_STATUS: 'success' },
      log: (line) => logs.push(line),
    })
    assert.equal(outcome, 'recovered')
    const calls = readFileSync(fixture.log, 'utf8')
    assert.match(calls, /api user --jq \.login/u)
    assert.match(calls, /issue comment 60 --body /u)
    assert.match(calls, /issue close 60 --reason completed/u)
    assert.match(calls, /issue comment 58 --body /u)
    assert.match(calls, /issue close 58 --reason completed/u)
    assert.doesNotMatch(calls, /issue comment 59|issue close 59/u)
    assert.ok(logs.some((line) => line.includes('::warning::leaving heavy-nightly issue #59 open: author alice is not the nightly bot')), logs.join('\n'))
  } finally {
    fixture.cleanup()
  }
})

test('gh failures in issue list and issue edit surface instead of being swallowed', () => {
  const listFixture = nightlyGhFixture()
  try {
    assert.throws(() => reportNightly({
      options: { label: 'heavy-nightly', title: 'heavy-nightly: main is red', workflow: 'heavy-nightly' },
      env: { ...listFixture.env, FAKE_GH_FAIL: 'issue list', STEP_OUTCOMES: JSON.stringify({ heavy: { outcome: 'failure' } }) },
    }), /gh issue failed: boom/u)
  } finally {
    listFixture.cleanup()
  }
  const editFixture = nightlyGhFixture({
    issues: [{ number: 42, author: { login: 'github-actions[bot]' }, createdAt: '2026-01-01T00:00:00Z' }],
  })
  try {
    assert.throws(() => reportNightly({
      options: { label: 'heavy-nightly', title: 'heavy-nightly: main is red', workflow: 'heavy-nightly' },
      env: { ...editFixture.env, FAKE_GH_FAIL: 'issue edit', STEP_OUTCOMES: JSON.stringify({ heavy: { outcome: 'failure' } }) },
    }), /gh issue failed: boom/u)
  } finally {
    editFixture.cleanup()
  }
})

/** Fake gh fixture for the shared issue lifecycle tests. */
function nightlyGhFixture({ issues = [], login = 'github-actions[bot]' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-nightly-issue-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  const gh = join(bin, 'gh')
  writeFileSync(gh, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'printf "%s\\n" "$*" >> "$FAKE_GH_LOG"',
    'if [ -n "${FAKE_GH_FAIL:-}" ] && [ "${1:-} ${2:-}" = "$FAKE_GH_FAIL" ]; then echo boom >&2; exit 1; fi',
    'if [ "${1:-}" = "api" ] && [ "${2:-}" = "user" ]; then printf "%s" "${FAKE_GH_LOGIN:-github-actions[bot]}"; exit 0; fi',
    'if [ "${1:-}" = "issue" ] && [ "${2:-}" = "list" ]; then printf "%s" "${FAKE_GH_ISSUES:-[]}"; exit 0; fi',
    'exit 0',
    '',
  ].join('\n'))
  chmodSync(gh, 0o755)
  const log = join(dir, 'gh.log')
  writeFileSync(log, '')
  return {
    dir,
    log,
    env: {
      PATH: `${bin}${process.env.PATH === undefined ? '' : `:${process.env.PATH}`}`,
      FAKE_GH_LOG: log,
      FAKE_GH_ISSUES: JSON.stringify(issues),
      FAKE_GH_LOGIN: login,
      GH_TOKEN: 'test-token',
      GH_REPO: 'owner/repo',
      HEAD_SHA: 'a'.repeat(40),
      RUN_URL: 'https://github.com/owner/repo/actions/runs/1',
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

test('missing ledger data renders a diagnostic body with failed Result and step outcomes', () => {
  const steps = { checkout: { outcome: 'success' }, install: { outcome: 'success' }, heavy: { outcome: 'success' } }
  const labels = { checkout: 'Checkout main', install: 'Install dependencies', heavy: 'Run nightly mode' }
  const body = issueBody({
    workflow: 'heavy-nightly',
    headSha: 'a'.repeat(40),
    runUrl: 'https://github.com/owner/repo/actions/runs/1',
    failures: [],
    gates: [],
    diagnostics: ['ledger missing: no nightly ledger under .dsh-cowork/gates'],
    steps,
    labels,
    ledgerStatus: { state: 'missing', reason: 'no nightly ledger under .dsh-cowork/gates' },
  })
  assertUnifiedBody(body)
  assert.match(body, /\*\*Result:\*\* ❌ failed — 0 step\(s\) failed, 0 gate\(s\) failed/u)
  assert.match(body, /\*\*Failure class:\*\* gate fault/u)
  assert.match(body, /ledger missing: no nightly ledger under \.dsh-cowork\/gates/u)
  assert.match(body, /Step results: Checkout main=success; Install dependencies=success; Run nightly mode=success/u)
  assert.match(body, /### Gates\n- ledger missing/u)
})

test('failure classification covers infrastructure, gate fault, and product', () => {
  const ledger = {
    mode: 'nightly',
    gates: [
      { id: 'normal', state: 'failed', exitCode: 1, command: { exitCode: 1 } },
      { id: 'timed-out', state: 'failed', skipReason: 'timeout after 60000ms', command: { exitCode: null } },
      { id: 'signalled', state: 'failed', signal: 'SIGKILL', command: { exitCode: null, signal: 'SIGKILL' } },
      { id: 'hub-exit', state: 'failed', exitCode: 2, command: { exitCode: 2 } },
    ],
  }
  assert.equal(ledgerGateFault(ledger.gates[0]), false, 'a plain non-zero gate exit stays product')
  assert.equal(ledgerGateFault(ledger.gates[1]), true, 'a timeout is a gate fault')
  assert.equal(ledgerGateFault(ledger.gates[2]), true, 'a signalled gate is a gate fault')
  assert.equal(ledgerGateFault(ledger.gates[3]), true, 'exit 2 carries the hub gate-fault semantics')

  assert.equal(classifyFailure({
    workflow: 'heavy-nightly',
    failures: [{ id: 'install', label: 'Install dependencies', outcome: 'failure' }],
    gates: ledgerGates(ledger),
    ledgerStatus: { state: 'ok' },
  }), 'infrastructure')
  assert.equal(classifyFailure({
    workflow: 'heavy-nightly',
    failures: [{ id: 'heavy', label: 'Run nightly mode', outcome: 'failure' }],
    gates: ledgerGates(ledger),
    ledgerStatus: { state: 'ok' },
  }), 'gate fault')
  assert.equal(classifyFailure({
    workflow: 'heavy-nightly',
    failures: [{ id: 'heavy', label: 'Run nightly mode', outcome: 'failure' }],
    gates: ledgerGates({ mode: 'nightly', gates: [ledger.gates[0]] }),
    ledgerStatus: { state: 'ok' },
  }), 'product')
  assert.equal(classifyFailure({
    workflow: 'mutation-nightly',
    failures: [{ id: 'floors', label: 'Require mutation floors', outcome: 'failure' }],
    gates: [{ id: 'floors', status: 'failed', reason: 'src/x.ts: mutation score 50 is below the floor 80', fault: false }],
    ledgerStatus: { state: 'ok' },
  }), 'product')
  assert.equal(classifyFailure({
    workflow: 'heavy-nightly',
    failures: [{ id: 'checkout', label: 'Checkout main', outcome: 'failure' }],
    gates: ledgerGates(ledger),
    ledgerStatus: { state: 'missing', reason: 'no ledger after checkout failure' },
  }), 'infrastructure', 'infrastructure must win over the missing ledger')
})
