import test from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { mergeCommand } from '../../scripts/ci/mutation-nightly.mjs'

function tempDir(prefix = 'cowork-mutation-merge-log-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function mergeFixture(script) {
  const dir = tempDir()
  const bin = join(dir, 'bin')
  const npm = join(bin, 'npm')
  mkdirSync(bin)
  writeFileSync(npm, script)
  chmodSync(npm, 0o755)
  const runDir = join(dir, 'run')
  mkdirSync(runDir)
  writeFileSync(join(runDir, 'plan.json'), '{}\n')
  writeFileSync(join(runDir, 'shard-1.json'), '{}\n')
  const output = join(dir, 'github-output')
  writeFileSync(output, '')
  const environment = {
    ...process.env,
    HOME: dir,
    GITHUB_RUN_ID: '14',
    GITHUB_OUTPUT: output,
    RUNNER_TEMP: dir,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
  }
  return { dir, runDir, output, environment }
}

function runMergeWithoutStdout(input) {
  const originalWrite = process.stdout.write
  process.stdout.write = () => true
  try {
    return mergeCommand(input)
  } finally {
    process.stdout.write = originalWrite
  }
}

test('merge keeps output above 1 MiB on disk and preserves the child exit code', () => {
  const fixture = mergeFixture([
    `#!${process.execPath}`,
    "const { writeSync } = require('node:fs')",
    "writeSync(1, 'x'.repeat(1100000) + '\\n')",
    "writeSync(2, 'merge failed tail\\n')",
    'process.exit(7)',
    '',
  ].join('\n'))
  try {
    const code = runMergeWithoutStdout({
      environment: fixture.environment,
      home: fixture.dir,
      runDir: fixture.runDir,
      cwd: fixture.dir,
    })
    assert.equal(code, 7)
    const log = readFileSync(join(fixture.dir, 'merge.log'), 'utf8')
    assert.ok(log.length > 1_000_000, 'the merge log keeps output above the old 1 MiB buffer')
    assert.match(log, /merge failed tail/u)
    assert.match(readFileSync(fixture.output, 'utf8'), /^exit_code=7$/m)
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('merge logs captured output and a truncation notice when the child exceeds the buffer', () => {
  const fixture = mergeFixture([
    `#!${process.execPath}`,
    "const { writeSync } = require('node:fs')",
    "writeSync(1, 'captured-before-limit\\n')",
    "writeSync(1, 'y'.repeat(8192) + '\\n')",
    'process.exit(9)',
    '',
  ].join('\n'))
  try {
    let code
    assert.doesNotThrow(() => {
      code = runMergeWithoutStdout({
        environment: fixture.environment,
        home: fixture.dir,
        runDir: fixture.runDir,
        cwd: fixture.dir,
        maxLoggedOutputBytes: 1024,
      })
    })
    assert.notEqual(code, 0)
    const log = readFileSync(join(fixture.dir, 'merge.log'), 'utf8')
    assert.match(log, /captured-before-limit/u)
    assert.match(log, /exceeded the 1024-byte buffer; captured output was truncated/u)
    assert.match(readFileSync(fixture.output, 'utf8'), /^exit_code=[1-9]\d*$/m)
    assert.match(readFileSync(fixture.output, 'utf8'), /^signal=SIGTERM$/m)
    assert.equal(existsSync(join(fixture.dir, '.cache/dsh-cowork/mutation/latest-ledger.json')), false)
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})
