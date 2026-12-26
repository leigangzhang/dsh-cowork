/**
 * Behavior tests for the dsh-orch CLI helpers.
 *
 * The subject is the pure layer: argument validation, the in-host permission
 * expression, and the result check. No inspector connection or host boots, so
 * the tests pin the request body and the failure codes the dispatcher relies
 * on.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  EXIT,
  OrchestrationError,
  PERMISSION_LOG_RELATIVE_PATH,
  appendPermissionLog,
  assertPermissionApplied,
  buildPermissionExpression,
  buildPromptRequest,
  buildRenameRequest,
  formatPermissionLogLine,
  permissionLogEntry,
  runCommand,
  stageIdOfTitle,
} from '../../.agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs'

test('an unknown command reports the command list with the usage code', async () => {
  await assert.rejects(runCommand('nope', []), (error) => {
    assert.ok(error instanceof OrchestrationError)
    assert.equal(error.exitCode, EXIT.usage)
    assert.match(error.message, /permission/u)
    return true
  })
})

test('permission requires a session id and a plain preset name', async () => {
  await assert.rejects(runCommand('permission', ['ws://host', 'session-1']), (error) => {
    assert.equal(error.exitCode, EXIT.usage)
    assert.match(error.message, /usage: permission <WS> <sessionId> <preset>/u)
    return true
  })
  assert.throws(() => buildPermissionExpression('', 'workspace-write'), (error) => {
    assert.equal(error.exitCode, EXIT.usage)
    return true
  })
  assert.throws(() => buildPermissionExpression('session-1', ''), (error) => {
    assert.equal(error.exitCode, EXIT.usage)
    return true
  })
  assert.throws(() => buildPermissionExpression('session-1', 'danger full access'), /lowercase preset name/u)
  assert.throws(() => buildPermissionExpression('session-1', "x') || ('1"), /lowercase preset name/u)
})

test('the permission expression applies the preset and reads the projection back', () => {
  const expression = buildPermissionExpression('session-abc', 'danger-full-access')
  assert.match(expression, /root\.reflect\.get\('permissionPresets'\)/u)
  assert.match(expression, /root\.reflect\.get\('sessions'\)/u)
  assert.match(expression, /sessions\?\.get\("session-abc"\)/u)
  assert.match(expression, /presets\.apply\(session, "danger-full-access"/u)
  assert.match(expression, /session\.append\('approval\/policy'/u)
  assert.match(expression, /root\.reflect\.get\('sessionProjections'\)/u)
  assert.match(expression, /snapshot\(session, \['permissions'\]\)/u)
  assert.match(expression, /permissions\?\.currentValue/u)
  assert.match(expression, /snapshot\(session, \['title'\]\)/u)
  assert.match(expression, /previousValue/u)
  assert.match(expression, /return \{ sessionId: "session-abc", preset: "danger-full-access", title, previousValue, currentValue \}/u)
})

test('a permission result must report the requested preset as current', () => {
  const applied = { sessionId: 'session-abc', preset: 'danger-full-access', currentValue: 'danger-full-access' }
  assert.equal(assertPermissionApplied(applied, 'danger-full-access'), applied)
  for (const result of [
    null,
    { preset: 'danger-full-access', currentValue: 'custom' },
    { preset: 'workspace-write', currentValue: 'workspace-write' },
    { currentValue: 'danger-full-access' },
  ]) {
    assert.throws(() => assertPermissionApplied(result, 'danger-full-access'), (error) => {
      assert.ok(error instanceof OrchestrationError)
      assert.equal(error.exitCode, EXIT.callFailed)
      return true
    })
  }
})

test('a rename request carries the session id and the marked title', () => {
  assert.deepEqual(
    buildRenameRequest('session-abc', '【执行】C2 fallow 进门禁图 (V0.5)'),
    { sessionId: 'session-abc', title: '【执行】C2 fallow 进门禁图 (V0.5)' },
  )
  assert.throws(() => buildRenameRequest('', 'title'), /sessionId is required/u)
  assert.throws(() => buildRenameRequest('session-abc', '   '), /title is empty/u)
})

test('a prompt request carries one queued text block and a stable id', () => {
  const request = buildPromptRequest({ sessionId: 'session-1', text: 'do the stage', requestId: 'req-1' })
  assert.deepEqual(request, {
    requestId: 'req-1',
    sessionId: 'session-1',
    mode: 'queue',
    content: [{ type: 'text', text: 'do the stage' }],
  })
  assert.throws(() => buildPromptRequest({ sessionId: '', text: 'x' }), /sessionId is required/u)
})

/* ------------------------------------------------------------------ */
/* The permission audit log                                             */
/* ------------------------------------------------------------------ */

test('a permission entry carries the seven audit fields in order', () => {
  const entry = permissionLogEntry({
    at: '2026-12-09T05:20:00.000Z',
    sessionId: 'session-exec',
    title: '【执行】S2 完全授权模式加固 (V0.6)',
    previousValue: 'workspace-write',
    newValue: 'danger-full-access',
    caller: 'session-dispatcher',
  })
  assert.deepEqual(entry, {
    at: '2026-12-09T05:20:00.000Z',
    sessionId: 'session-exec',
    title: '【执行】S2 完全授权模式加固 (V0.6)',
    previousValue: 'workspace-write',
    newValue: 'danger-full-access',
    stageId: 'S2',
    caller: 'session-dispatcher',
  })
  assert.equal(stageIdOfTitle('K5 运行时上下文与上限 hook (V0.5)'), 'K5')
  assert.equal(stageIdOfTitle('no stage here'), null)
  assert.equal(stageIdOfTitle(undefined), null)
})

test('an archive entry records nulls for the facts a closed session cannot report', () => {
  const entry = permissionLogEntry({
    at: '2026-12-09T06:00:00.000Z',
    sessionId: 'session-exec',
    newValue: 'archived',
  })
  assert.equal(entry.title, null)
  assert.equal(entry.previousValue, null)
  assert.equal(entry.stageId, null)
  assert.equal(entry.caller, 'unknown')
  assert.equal(formatPermissionLogLine(entry), `${JSON.stringify(entry)}\n`)
})

test('appending one entry writes one JSONL line under the repository', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'cowork-perm-log-'))
  try {
    const entry = permissionLogEntry({
      at: '2026-12-09T05:20:00.000Z',
      sessionId: 'session-exec',
      title: '【执行】S2 x',
      previousValue: 'workspace-write',
      newValue: 'danger-full-access',
      caller: 'session-dispatcher',
    })
    const first = appendPermissionLog(repo, entry)
    appendPermissionLog(repo, { ...entry, at: '2026-12-09T06:00:00.000Z', newValue: 'workspace-write' })
    assert.equal(first, join(repo, ...PERMISSION_LOG_RELATIVE_PATH.split('/')))
    const lines = (await readFile(first, 'utf8')).trim().split('\n')
    assert.equal(lines.length, 2)
    assert.equal(JSON.parse(lines[0]).newValue, 'danger-full-access')
    assert.equal(JSON.parse(lines[1]).newValue, 'workspace-write')
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})
