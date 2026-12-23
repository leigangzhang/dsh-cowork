import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  main,
  requireNightlyGreen,
  requireRunnerVariables,
} from '../../scripts/ci/heavy-nightly.mjs'

test('requireRunnerVariables needs a set, executable DSH_BIN_PATH', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-heavy-nightly-vars-'))
  try {
    const binary = join(dir, 'dsh')
    writeFileSync(binary, '#!/bin/sh\n')
    chmodSync(binary, 0o755)
    assert.doesNotThrow(() => requireRunnerVariables({ environment: { DSH_BIN_PATH: binary } }))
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
