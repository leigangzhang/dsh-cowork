import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  HEAVY_NIGHTLY_STEPS,
  classifyFailure,
  issueBody,
  ledgerGateFault,
  ledgerGates,
  reportDecision,
} from '../../scripts/ci/nightly-issue.mjs'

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
    labels: { heavy: 'Run nightly lane', run: 'Run mutation lane' },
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
    ...Object.fromEntries(Object.keys(HEAVY_NIGHTLY_STEPS).map((id) => [id, { outcome: 'success' }])),
    heavy: { outcome: 'failure' },
  }
  const decision = reportDecision({ jobStatus: 'success', steps })
  assert.equal(decision.red, true)
  assert.equal(decision.failures.length, 1)
  const body = issueBody({
    workflow: 'heavy-nightly',
    headSha: 'a'.repeat(40),
    runUrl: 'https://github.com/owner/repo/actions/runs/1',
    failures: decision.failures,
    gates: [{ id: 'visual', status: 'failed', reason: 'exit 1', fault: false }],
    steps,
    ledgerStatus: { state: 'ok' },
  })
  assert.match(body, /\*\*Result:\*\* ❌ failed — 1 step\(s\) failed, 1 gate\(s\) failed/u)
  assert.doesNotMatch(body, /\*\*Result:\*\*[^\n]*success|passed/u)
  assert.doesNotMatch(body, /Job status:/u)
  assert.equal(reportDecision({ steps: { heavy: { outcome: 'success' } } }).red, false)
})

test('missing ledger data renders a diagnostic body with failed Result and step outcomes', () => {
  const steps = { checkout: { outcome: 'success' }, install: { outcome: 'success' }, heavy: { outcome: 'success' } }
  const labels = { checkout: 'Checkout main', install: 'Install dependencies', heavy: 'Run nightly lane' }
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
  assert.match(body, /Step results: Checkout main=success; Install dependencies=success; Run nightly lane=success/u)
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
    failures: [{ id: 'heavy', label: 'Run nightly lane', outcome: 'failure' }],
    gates: ledgerGates(ledger),
    ledgerStatus: { state: 'ok' },
  }), 'gate fault')
  assert.equal(classifyFailure({
    workflow: 'heavy-nightly',
    failures: [{ id: 'heavy', label: 'Run nightly lane', outcome: 'failure' }],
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
