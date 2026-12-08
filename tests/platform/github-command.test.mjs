/**
 * Behavior tests for the bounded `gh` port.
 *
 * The subject is one probe invocation: the option contract passed to spawn, and
 * how a non-zero exit, a thrown spawn, a spawn error, and oversized output are
 * turned into a value the wait loop can retry. The real binary is never run.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import '../support/ts-hook.mjs'

const { createGitHubCommandPort, GH_MAX_BUFFER_BYTES } = await import('../../src/platform/github-command.ts')

/** The options every successful call must carry. */
function assertOptions(options, timeoutMs) {
  assert.equal(options.encoding, 'utf8')
  assert.equal(options.timeout, timeoutMs)
  assert.equal(options.maxBuffer, GH_MAX_BUFFER_BYTES)
}

test('a successful call maps status and output', () => {
  const seen = []
  const port = createGitHubCommandPort((command, args, options) => {
    seen.push({ command, args, options })
    return { status: 0, stdout: '{"status":"completed"}', stderr: '' }
  })
  const result = port.run(['run', 'view', '1', '--json', 'status'], 1_000)
  assert.deepEqual(result, { ok: true, stdout: '{"status":"completed"}', stderr: '', code: 0 })
  assert.deepEqual(seen[0].args, ['run', 'view', '1', '--json', 'status'])
  assertOptions(seen[0].options, 1_000)
})

test('a non-zero exit is a value, not an exception', () => {
  const port = createGitHubCommandPort(() => ({ status: 8, stdout: '[]', stderr: 'pending' }))
  assert.deepEqual(port.run(['pr', 'checks', '1'], 2_000), {
    ok: false,
    stdout: '[]',
    stderr: 'pending',
    code: 8,
  })
})

test('a missing binary or a thrown spawn is contained', () => {
  const missing = createGitHubCommandPort(() => ({ status: null, stdout: '', stderr: '' }))
  const missingResult = missing.run(['run', 'view', '1'], 1_000)
  assert.equal(missingResult.ok, false)
  assert.equal(missingResult.code, null)
  assert.equal(missingResult.stderr, '')

  const thrown = createGitHubCommandPort(() => {
    throw new Error('spawn ENOENT')
  })
  const thrownResult = thrown.run(['run', 'view', '1'], 1_000)
  assert.equal(thrownResult.ok, false)
  assert.match(thrownResult.stderr, /spawn ENOENT/u)
})

test('a spawn error object is attached to the stderr text', () => {
  const port = createGitHubCommandPort(() => ({
    status: null,
    stdout: '',
    stderr: 'stderr text',
    error: new Error('timeout'),
  }))
  const result = port.run(['run', 'view', '1'], 1_000)
  assert.equal(result.ok, false)
  assert.equal(result.stderr, 'stderr text; spawn error: timeout')
})

test('oversized stderr is cut while stdout stays whole and parseable', () => {
  const rows = Array.from({ length: 40 }, (_, index) => ({ bucket: 'pass', name: `check-${String(index)}`, state: 'SUCCESS' }))
  const payload = JSON.stringify(rows)
  assert.ok(payload.length > 2_000, 'the fixture must exceed the model-facing stderr cap')
  const port = createGitHubCommandPort(() => ({ status: 0, stdout: payload, stderr: Buffer.from('y'.repeat(5_000)) }))
  const result = port.run(['pr', 'checks', '1', '--json', 'bucket,name,state'], 1_000)
  assert.equal(result.ok, true)
  assert.equal(result.stdout, payload)
  assert.equal(result.stderr.length, 2_000)
  assert.ok(result.stderr.endsWith('…'))
  assert.equal(JSON.parse(result.stdout).length, 40)
})

test('a Buffer stdout is decoded before the wait tool parses it', () => {
  const port = createGitHubCommandPort(() => ({ status: 0, stdout: Buffer.from('{"status":"completed"}'), stderr: '' }))
  assert.equal(port.run(['run', 'view', '1', '--json', 'status'], 1_000).stdout, '{"status":"completed"}')
})


test('the default spawn runs the gh binary found on PATH', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cowork-gh-bin-'))
  const previousPath = process.env.PATH
  try {
    const executable = join(directory, 'gh')
    await writeFile(executable, '#!/bin/sh\nprintf \'%s\' \'{"status":"completed"}\'\n')
    await chmod(executable, 0o755)
    process.env.PATH = `${directory}:${previousPath ?? ''}`
    const result = createGitHubCommandPort().run(['run', 'view', '1'], 5_000)
    assert.equal(result.ok, true)
    assert.equal(result.code, 0)
    assert.equal(result.stdout, '{"status":"completed"}')
  } finally {
    process.env.PATH = previousPath
    await rm(directory, { recursive: true, force: true })
  }
})
