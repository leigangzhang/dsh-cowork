import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  latestNightlyLedger,
  main,
  requireNightlyGreen,
  requireRunnerVariables,
  writeNightlySummary,
} from '../../scripts/ci/heavy-nightly.mjs'
import { parseStepOutcomes } from '../../scripts/ci/nightly-common.mjs'

test('requireRunnerVariables needs a set, executable DSH_BIN_PATH', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-heavy-nightly-vars-'))
  try {
    const binary = join(dir, 'dsh')
    const githubEnv = join(dir, 'github-env')
    writeFileSync(githubEnv, '')
    writeFileSync(binary, '#!/bin/sh\n')
    chmodSync(binary, 0o755)
    assert.doesNotThrow(() => requireRunnerVariables({ environment: { DSH_BIN_PATH: binary, GITHUB_ENV: githubEnv } }))
    assert.equal(
      readFileSync(githubEnv, 'utf8'),
      `DSH_BIN_PATH=${binary}\nDSH_BIN_LATEST=${binary}\nDSH_BIN_FLOOR=${binary}\nDSH_BIN=${binary}\n`,
    )
    assert.throws(
      () => requireRunnerVariables({ environment: { DSH_BIN_PATH: binary } }),
      /GITHUB_ENV is not set/u,
    )
    assert.throws(
      () => requireRunnerVariables({ environment: {} }),
      /repository variable DSH_BIN_PATH is not set/,
    )
    const plain = join(dir, 'plain')
    writeFileSync(plain, 'not executable\n')
    chmodSync(plain, 0o644)
    assert.throws(
      () => requireRunnerVariables({ environment: { DSH_BIN_PATH: plain } }),
      /DSH_BIN_PATH is not executable/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('requireNightlyGreen passes only when the job and aggregate both succeeded', () => {
  assert.doesNotThrow(() => requireNightlyGreen({ jobStatus: 'success', heavyOutcome: 'success' }))
  assert.throws(
    () => requireNightlyGreen({ jobStatus: 'success', heavyOutcome: 'failure' }),
    /the nightly heavy workflow failed on main/,
  )
  assert.throws(
    () => requireNightlyGreen({ jobStatus: 'failure', heavyOutcome: 'success' }),
    /the nightly heavy workflow failed on main/,
  )
})

test('the heavy-nightly CLI dispatches known commands and rejects an unknown one', () => {
  assert.throws(
    () => main(['not-a-command'], { environment: {} }),
    /unknown command not-a-command/,
  )
  assert.throws(
    () => main(['require-vars'], { environment: {} }),
    /DSH_BIN_PATH is not set/,
  )
})

test('writeNightlySummary renders one unified summary with the gate ledger detail', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-heavy-nightly-summary-'))
  try {
    const gates = join(dir, '.dsh-cowork', 'gates')
    mkdirSync(gates, { recursive: true })
    writeFileSync(join(gates, 'run-1.json'), JSON.stringify({
      mode: 'nightly',
      gates: [
        { id: 'check-typescript', state: 'passed', durationMs: 500, command: { exitCode: 0 } },
        { id: 'test-unit', state: 'passed', durationMs: 2500, command: { exitCode: 0 } },
        { id: 'test-visual', state: 'passed', durationMs: 4000, command: { exitCode: 0 } },
        {
          id: 'test-host-smoke-floor',
          state: 'reused',
          durationMs: 0,
          skipReason: 'floor == latest (dsh 0.2.1-rc.2); covered by test-host-smoke',
          reusedFrom: { runId: 'run-1', headSha: 'a'.repeat(40), gateId: 'test-host-smoke' },
          command: { exitCode: 0 },
        },
        { id: 'test-host-smoke', state: 'failed', durationMs: 1500, command: { exitCode: 1 } },
      ],
    }))
    writeFileSync(join(gates, 'run-2.json'), JSON.stringify({ mode: 'heavy', gates: [] }))
    writeFileSync(join(gates, 'run-3.json'), '{broken')
    assert.equal(latestNightlyLedger(dir).gates.length, 5)
    assert.equal(latestNightlyLedger(join(dir, 'absent')), null)

    const summary = join(dir, 'summary.md')
    const environment = {
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_EVENT_NAME: 'schedule',
      HEAD_SHA: 'a'.repeat(40),
      RUN_ID: '4242',
      JOB_STATUS: 'success',
      HEAVY_OUTCOME: 'failure',
      STEP_OUTCOMES: JSON.stringify({
        install: { outcome: 'success' },
        visual_baselines: { outcome: 'success' },
        heavy: { outcome: 'failure' },
      }),
    }
    assert.equal(writeNightlySummary({ environment, cwd: dir }), true)
    const document = readFileSync(summary, 'utf8')
    assert.match(document, /^## Run the heavy nightly checks$/m)
    assert.match(document, /^❌ failed — /m)
    assert.match(document, /^- base: origin\/main$/m)
    assert.match(document, /^- head: aaaaaaaa$/m)
    assert.match(document, /^- run: 4242$/m)
    assert.match(document, /^\| Prepare visual baselines \| success \|/m)
    assert.match(document, /^\| Run nightly mode \| failure \|/m)
    assert.doesNotMatch(document, /^\| Run unit mode \|/mu)
    assert.match(document, /<details><summary>Gates \(5\)<\/summary>/u)
    assert.match(document, /\| test-unit \| passed \| 2\.5s \| exit 0 \|/u)
    assert.match(document, /\| test-visual \| passed \| 4\.0s \| exit 0 \|/u)
    assert.match(document, /\| test-host-smoke-floor \| reused \| 0ms \| floor == latest \(dsh 0\.2\.1-rc\.2\); covered by test-host-smoke \|/u)
    assert.match(document, /\| test-host-smoke \| failed \| 1\.5s \| exit 1 \|/u)
    assert.match(document, /^### Artifacts$/m)
    assert.match(document, /^- none$/m)

    const passed = join(dir, 'passed.md')
    assert.equal(writeNightlySummary({
      environment: {
        ...environment,
        GITHUB_STEP_SUMMARY: passed,
        JOB_STATUS: 'success',
        HEAVY_OUTCOME: 'success',
        STEP_OUTCOMES: JSON.stringify({ install: { outcome: 'success' }, heavy: { outcome: 'success' } }),
      },
      cwd: dir,
    }), true)
    assert.match(readFileSync(passed, 'utf8'), /^✅ passed — all heavy nightly checks passed$/m)

    const baselineFailed = join(dir, 'baseline-failed.md')
    assert.equal(writeNightlySummary({
      environment: {
        ...environment,
        GITHUB_STEP_SUMMARY: baselineFailed,
        JOB_STATUS: 'failure',
        HEAVY_OUTCOME: 'skipped',
        STEP_OUTCOMES: JSON.stringify({
          visual_baselines: { outcome: 'failure' },
          heavy: { outcome: 'skipped' },
        }),
      },
      cwd: dir,
    }), true)
    const failedDocument = readFileSync(baselineFailed, 'utf8')
    assert.match(failedDocument, /^❌ failed — Prepare visual baselines \(failure\)$/m)
    assert.match(failedDocument, /^\| Prepare visual baselines \| failure \|/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('writeNightlySummary skips silently without a summary path and warns on malformed step outcomes', () => {
  assert.equal(writeNightlySummary({ environment: {}, cwd: '/nonexistent' }), false)

  const dir = mkdtempSync(join(tmpdir(), 'cowork-heavy-nightly-malformed-'))
  try {
    const summary = join(dir, 'summary.md')
    const originalError = console.error
    const errors = []
    console.error = (line) => errors.push(String(line))
    try {
      writeNightlySummary({
        environment: {
          GITHUB_STEP_SUMMARY: summary,
          JOB_STATUS: 'failure',
          STEP_OUTCOMES: '{not json',
        },
        cwd: dir,
      })
    } finally {
      console.error = originalError
    }
    assert.match(errors.join('\n'), /::warning::STEP_OUTCOMES is not valid JSON/u)
    assert.match(readFileSync(summary, 'utf8'), /^❌ failed — job status failure/m)
    assert.equal(existsSync(join(dir, 'absent.md')), false)
    assert.deepEqual(parseStepOutcomes(''), {})
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
