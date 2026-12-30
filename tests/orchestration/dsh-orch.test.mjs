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
import vm from 'node:vm'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_CALL_TIMEOUT_MS,
  MODEL_CATALOG_MAX_CHARS,
  EXIT,
  OrchestrationError,
  PERMISSION_LOG_RELATIVE_PATH,
  appendPermissionLog,
  assertModelSelection,
  assertPermissionApplied,
  buildModelExpression,
  buildModelRequest,
  buildPermissionExpression,
  buildPromptRequest,
  buildQueueRemoveExpression,
  buildQueueScanExpression,
  buildRenameRequest,
  buildSteerRequest,
  callController,
  collectQueuedItems,
  formatPermissionLogLine,
  permissionLogEntry,
  resolveCallTimeout,
  runCommand,
  stageIdOfTitle,
  summarizeInspection,
  summarizeModelCatalog,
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


test('inspect summary reports lastTurnEndSeq from all events, not the bounded tail', async () => {
  assert.equal(summarizeInspection({ events: [] }, 5).lastTurnEndSeq, 0)
  assert.equal(summarizeInspection({ events: [{ seq: 2, type: 'turn/start' }] }, 5).lastTurnEndSeq, 0)
  assert.equal(summarizeInspection({
    events: [
      { seq: 3, type: 'turn/end', time: 1 },
      { seq: 5, type: 'turn/end', time: 2 },
      { seq: 6, type: 'turn/start', time: 3 },
    ],
  }, 1).lastTurnEndSeq, 5)
  const events = [
    { seq: 5, type: 'turn/end', time: 1 },
    ...Array.from({ length: 201 }, (_, index) => ({ seq: index + 6, type: 'tool/call', time: index + 2 })),
  ]
  const summary = summarizeInspection({ meta: { id: 'session-1' }, events }, 20)
  assert.equal(summary.tail.length, 20)
  assert.equal(summary.lastTurnEndSeq, 5)
  const viaCommand = await runCommand('inspect', ['ws://host', 'session-1', '20'], {
    callController: async () => ({ meta: { id: 'session-1' }, events }),
  })
  assert.equal(viaCommand.lastTurnEndSeq, 5)
  assert.equal(viaCommand.tail.length, 20)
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

/* ------------------------------------------------------------------ */
/* Call timeout, steer, models, model, and queue-clear                  */
/* ------------------------------------------------------------------ */



test('an inspector call timeout closes the connection and exits 3 during initialization', async () => {
  const previous = globalThis.WebSocket
  const sockets = []
  class SilentWebSocket {
    constructor(url) {
      this.url = url
      this.closed = false
      this.sent = []
      sockets.push(this)
      queueMicrotask(() => this.onopen?.())
    }
    send(data) {
      this.sent.push(JSON.parse(data))
    }
    close() {
      this.closed = true
      this.onclose?.()
    }
  }
  globalThis.WebSocket = SilentWebSocket
  try {
    await assert.rejects(callController('ws://fake', 'return 1', 5), (error) => {
      assert.equal(error.exitCode, EXIT.callFailed)
      return true
    })
    assert.equal(sockets[0].closed, true)
    assert.equal(sockets[0].sent[0].method, 'Runtime.enable')

    class EnablingWebSocket extends SilentWebSocket {
      send(data) {
        const message = JSON.parse(data)
        super.send(data)
        if (message.method === 'Runtime.enable') {
          queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: message.id, result: {} }) }))
        }
      }
    }
    globalThis.WebSocket = EnablingWebSocket
    await assert.rejects(callController('ws://fake', 'return 1', 5), (error) => {
      assert.equal(error.exitCode, EXIT.callFailed)
      return true
    })
    assert.equal(sockets[1].closed, true)
    assert.ok(sockets[1].sent.some((message) => message.method === 'Runtime.evaluate'))
  } finally {
    globalThis.WebSocket = previous
  }
})

test('targets applies the call timeout to each fetch and reports the timed-out target', async () => {
  let abortedSignal = null
  const fakeFetch = async (url, init) => {
    if (url.includes(':1/')) {
      return { json: async () => [{ id: 'a', title: 't', type: 'page', webSocketDebuggerUrl: 'ws://x' }] }
    }
    abortedSignal = init?.signal ?? null
    return await new Promise((_resolve, reject) => {
      abortedSignal?.addEventListener('abort', () => reject(abortedSignal.reason ?? new Error('aborted')), { once: true })
    })
  }
  const result = await runCommand('targets', ['1', '2', '--timeout-ms', '20'], { fetch: fakeFetch })
  assert.equal(result.length, 3)
  assert.equal(result[0].id, 'a')
  assert.deepEqual(result[1], { port: '1', targets: [{ port: '1', id: 'a', title: 't', type: 'page', ws: 'ws://x' }] })
  assert.equal(typeof result[2].error, 'string')
  assert.ok(abortedSignal instanceof AbortSignal)
  assert.equal(abortedSignal.aborted, true)

  const started = Date.now()
  await assert.rejects(runCommand('targets', ['2', '--timeout-ms', '10'], {
    fetch: async (_url, init) => await new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal.reason ?? new Error('aborted')), { once: true })
    }),
  }), (error) => {
    assert.equal(error.exitCode, EXIT.callFailed)
    assert.match(error.message, /targets request timed out after 10ms/u)
    return true
  })
  assert.ok(Date.now() - started < 2000)

  await assert.rejects(runCommand('targets', ['1'], {
    fetch: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:1') },
  }), (error) => {
    assert.equal(error.exitCode, EXIT.usage)
    assert.match(error.message, /ECONNREFUSED/u)
    return true
  })
  await assert.rejects(runCommand('targets', ['1', '2', '--timeout-ms', '10'], {
    fetch: async (url, init) => {
      if (url.includes(':1/')) throw new Error('connect ECONNREFUSED 127.0.0.1:1')
      return await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal.reason ?? new Error('aborted')), { once: true })
      })
    },
  }), (error) => {
    assert.equal(error.exitCode, EXIT.usage)
    return true
  })

  const emptySuccessFetch = async (url, init) => {
    if (url.includes(':1/')) return { json: async () => [] }
    return await new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal.reason ?? new Error('aborted')), { once: true })
    })
  }
  const mixed = await runCommand('targets', ['1', '2', '--timeout-ms', '10'], { fetch: emptySuccessFetch })
  assert.equal(mixed.length, 2)
  assert.deepEqual(mixed[0], { port: '1', targets: [] })
  assert.equal(mixed[1].port, '2')
  assert.match(mixed[1].error, /timed out/u)

  const empty = await runCommand('targets', ['1'], { fetch: async () => ({ json: async () => [] }) })
  assert.deepEqual(empty, [{ port: '1', targets: [] }])

  const targetAndTimeout = await runCommand('targets', ['1', '2', '--timeout-ms', '10'], {
    fetch: async (url, init) => {
      if (url.includes(':1/')) return { json: async () => [{ id: 'a', title: 't', type: 'page', webSocketDebuggerUrl: 'ws://x' }] }
      return await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal.reason ?? new Error('aborted')), { once: true })
      })
    },
  })
  assert.equal(targetAndTimeout.length, 3)
  assert.equal(targetAndTimeout[0].id, 'a')
  assert.deepEqual(targetAndTimeout[1], { port: '1', targets: [{ port: '1', id: 'a', title: 't', type: 'page', ws: 'ws://x' }] })
  assert.equal(targetAndTimeout[2].port, '2')

  const refusedAndEmpty = await runCommand('targets', ['1', '2'], {
    fetch: async (url) => {
      if (url.includes(':1/')) throw new Error('connect ECONNREFUSED 127.0.0.1:1')
      return { json: async () => [] }
    },
  })
  assert.equal(refusedAndEmpty.length, 2)
  assert.equal(refusedAndEmpty[0].port, '1')
  assert.deepEqual(refusedAndEmpty[1], { port: '2', targets: [] })
})

test('call timeout defaults to 30s, the flag wins over the environment, and invalid values exit 1', async () => {
  assert.deepEqual(resolveCallTimeout([], {}), { args: [], timeoutMs: DEFAULT_CALL_TIMEOUT_MS })
  assert.deepEqual(
    resolveCallTimeout([], { DSH_ORCH_CALL_TIMEOUT_MS: '12000' }),
    { args: [], timeoutMs: 12_000 },
  )
  assert.deepEqual(
    resolveCallTimeout(['--timeout-ms', '1500', 'tail'], { DSH_ORCH_CALL_TIMEOUT_MS: '99999' }),
    { args: ['tail'], timeoutMs: 1_500 },
  )
  assert.deepEqual(resolveCallTimeout(['--timeout-ms=2500'], {}), { args: [], timeoutMs: 2_500 })
  for (const raw of ['0', '-5', 'abc', '1.5', '', ' ']) {
    assert.throws(() => resolveCallTimeout(['--timeout-ms', raw], {}), (error) => {
      assert.equal(error.exitCode, EXIT.usage)
      return true
    })
    assert.throws(() => resolveCallTimeout([], { DSH_ORCH_CALL_TIMEOUT_MS: raw }), (error) => {
      assert.equal(error.exitCode, EXIT.usage)
      return true
    })
  }
  let seen = null
  const listed = await runCommand('list', ['ws://host', '--timeout-ms', '700'], {
    env: { DSH_ORCH_CALL_TIMEOUT_MS: '99999' },
    callController: async (ws, body, timeoutMs) => {
      seen = { ws, body, timeoutMs }
      return []
    },
  })
  assert.deepEqual(listed, [])
  assert.equal(seen.ws, 'ws://host')
  assert.equal(seen.timeoutMs, 700)
  await assert.rejects(runCommand('list', ['ws://host'], { env: { DSH_ORCH_CALL_TIMEOUT_MS: 'bad' } }), (error) => {
    assert.equal(error.exitCode, EXIT.usage)
    return true
  })
})

test('steer shares prompt validation and idempotency while sending mode steer', async () => {
  assert.deepEqual(
    buildSteerRequest({ sessionId: 'session-1', text: 'stop now', requestId: 'req-1' }),
    {
      requestId: 'req-1',
      sessionId: 'session-1',
      mode: 'steer',
      content: [{ type: 'text', text: 'stop now' }],
    },
  )
  const first = buildSteerRequest({ sessionId: 'session-1', text: 'x' })
  const second = buildSteerRequest({ sessionId: 'session-1', text: 'x' })
  assert.ok(first.requestId.length > 0)
  assert.notEqual(first.requestId, second.requestId)
  assert.throws(() => buildSteerRequest({ sessionId: '', text: 'x' }), /sessionId is required/u)
  assert.throws(() => buildSteerRequest({ sessionId: 'session-1', text: '' }), /prompt text is empty/u)

  let body = null
  const result = await runCommand('steer', ['ws://host', 'session-1', 'task.txt', 'req-7'], {
    readFileSync: () => 'stop the turn',
    callController: async (_ws, requestBody, timeoutMs) => {
      assert.equal(timeoutMs, DEFAULT_CALL_TIMEOUT_MS)
      body = requestBody
      return { accepted: true }
    },
  })
  assert.equal(result.requestId, 'req-7')
  assert.deepEqual(result.result, { accepted: true })
  assert.match(body, /sc\.prompt\(/u)
  assert.match(body, /"requestId":"req-7"/u)
  assert.match(body, /"mode":"steer"/u)
  assert.match(body, /"text":"stop the turn"/u)
  await assert.rejects(runCommand('steer', ['ws://host', 'session-1'], {}), (error) => {
    assert.equal(error.exitCode, EXIT.usage)
    return true
  })
})

test('models output stays valid JSON, drops entries before exceeding the budget, and keeps strings whole', () => {
  const longName = 'A very long model name that must never be cut '.repeat(3)
  const catalog = {
    default: { provider: 'p1', model: 'm1', reasoningEffort: 'high' },
    routableProviders: ['p1'],
    failures: [{ id: 'p2', name: 'Broken', message: 'no credentials configured for this provider' }],
    groups: [
      {
        id: 'p1',
        name: 'Provider One',
        models: [
          {
            id: 'm1',
            name: longName,
            description: 'd'.repeat(120),
            reasoning: { efforts: [{ id: 'high', name: 'High', description: 'most thinking' }], defaultEffort: 'high' },
          },
          { id: 'm2', name: 'Model Two', reasoning: { efforts: [{ id: 'low', name: 'Low' }] } },
          { id: 'm3', name: 'Model Three' },
        ],
      },
      { id: 'p2', name: 'Provider Two', models: [{ id: 'm4', name: 'Model Four' }] },
    ],
  }
  const summary = summarizeModelCatalog(catalog, 900)
  const serialized = JSON.stringify(summary, null, 2)
  assert.deepEqual(JSON.parse(serialized), summary)
  assert.ok(serialized.length <= 900, `serialized length ${String(serialized.length)}`)
  assert.equal(summary.totalModels, 4)
  assert.equal(summary.truncated, true)
  assert.equal(summary.includedModels + summary.omittedModels, 4)
  assert.ok(summary.omittedModels > 0)
  if (summary.includedModels > 0) {
    assert.equal(summary.groups[0].models[0].description.length, 120)
    assert.equal(summary.groups[0].models[0].name, longName)
  }
  assert.throws(() => summarizeModelCatalog(catalog, 10), (error) => {
    assert.equal(error.exitCode, EXIT.callFailed)
    return true
  })
  assert.throws(() => summarizeModelCatalog({ groups: [] }), (error) => {
    assert.equal(error.exitCode, EXIT.callFailed)
    return true
  })
  assert.throws(() => summarizeModelCatalog({ default: { provider: 'p', model: 'm' }, routableProviders: [], failures: [], groups: [{ id: 'g', name: 'G' }] }), (error) => {
    assert.equal(error.exitCode, EXIT.callFailed)
    return true
  })
})


test('models bounds the whole output by dropping complete entries and exits 3 when the minimum structure cannot fit', () => {
  const failureCatalog = {
    default: { provider: 'p1', model: 'm1' },
    routableProviders: ['p1'],
    failures: [{ id: 'p2', name: 'Broken', message: 'f'.repeat(6200) }],
    groups: [{ id: 'p1', name: 'Provider', models: [] }],
  }
  const summary = summarizeModelCatalog(failureCatalog)
  const serialized = JSON.stringify(summary, null, 2)
  assert.ok(serialized.length <= MODEL_CATALOG_MAX_CHARS, `serialized length ${String(serialized.length)}`)
  assert.equal(summary.truncated, true)
  assert.equal(summary.failures.length, 0)
  assert.equal(summary.totalFailures, 1)
  assert.equal(summary.includedFailures, 0)
  assert.equal(summary.omittedFailures, 1)

  const mixed = {
    default: { provider: 'p1', model: 'm1' },
    routableProviders: ['p1'],
    failures: [{ id: 'p2', name: 'Broken', message: 'e'.repeat(6200) }],
    groups: [{ id: 'p1', name: 'Provider', models: [{ id: 'm1', name: 'Model One' }] }],
  }
  const mixedSummary = summarizeModelCatalog(mixed)
  assert.ok(JSON.stringify(mixedSummary, null, 2).length <= MODEL_CATALOG_MAX_CHARS)
  assert.equal(mixedSummary.failures.length, 0)
  assert.equal(mixedSummary.omittedFailures, 1)
  assert.equal(mixedSummary.includedModels, 1)
  assert.equal(mixedSummary.omittedModels, 0)

  const manyProviders = {
    default: { provider: 'p0', model: 'm0' },
    routableProviders: Array.from({ length: 200 }, (_, index) => `provider-${String(index)}`),
    failures: [],
    groups: [],
  }
  const bounded = summarizeModelCatalog(manyProviders, 500)
  const boundedJson = JSON.stringify(bounded, null, 2)
  assert.ok(boundedJson.length <= 500, `serialized length ${String(boundedJson.length)}`)
  assert.equal(bounded.truncated, true)
  assert.equal(bounded.totalProviders, 200)
  assert.equal(bounded.includedProviders + bounded.omittedProviders, 200)
  assert.ok(bounded.omittedProviders > 0)

  assert.throws(() => summarizeModelCatalog(manyProviders, 10), (error) => {
    assert.equal(error.exitCode, EXIT.callFailed)
    return true
  })
})

test('models command returns the bounded catalog and refuses a missing shape with exit 3', async () => {
  const catalog = {
    default: { provider: 'p1', model: 'm1' },
    routableProviders: ['p1'],
    failures: [],
    groups: [{ id: 'p1', name: 'Provider', models: [{ id: 'm1', name: 'Model' }] }],
  }
  const summary = await runCommand('models', ['ws://host'], {
    callController: async () => catalog,
  })
  assert.equal(summary.totalModels, 1)
  assert.equal(summary.groups[0].models[0].id, 'm1')
  await assert.rejects(runCommand('models', ['ws://host'], {
    callController: async () => ({ groups: [] }),
  }), (error) => {
    assert.equal(error.exitCode, EXIT.callFailed)
    return true
  })
})


/** Run a host expression in an isolated context with a fake sessionController. */
async function runHostExpression(expression, sc) {
  const context = vm.createContext({ sc, AbortController })
  return await new vm.Script(`(async () => {
    const signal = new AbortController().signal
    ${expression}
  })()`).runInContext(context)
}

test('model expression reads the newest model/selection event from raw inspect events', async () => {
  const request = buildModelRequest({ sessionId: 'session-1', provider: 'deepseek', model: 'deepseek-v4-pro', effort: 'high' })
  const sc = {
    async selectModel(selected) {
      return { selected: { provider: selected.provider, model: selected.model, reasoningEffort: selected.reasoningEffort } }
    },
    async inspect() {
      return {
        events: [
          { type: 'model/selection', seq: 1, data: { provider: 'deepseek', model: 'old-model', reasoningEffort: 'high' } },
          { type: 'model/selection', seq: 2, data: { provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: 'high' } },
          { type: 'turn/start', seq: 3 },
        ],
      }
    },
  }
  const value = JSON.parse(JSON.stringify(await runHostExpression(buildModelExpression(request), sc)))
  assert.deepEqual(value.selected, { provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: 'high' })
  assert.deepEqual(value.readback, { provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: 'high' })
})

test('model requires an explicit effort and rejects default, missing readback, and mismatches', async () => {
  const request = buildModelRequest({ sessionId: 'session-1', provider: 'deepseek', model: 'deepseek-v4-pro', effort: 'high' })
  assert.deepEqual(request, {
    sessionId: 'session-1',
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    reasoningEffort: 'high',
  })
  for (const effort of [undefined, '', '   ', 'default', 'Default']) {
    assert.throws(() => buildModelRequest({ sessionId: 'session-1', provider: 'deepseek', model: 'deepseek-v4-pro', effort }), (error) => {
      assert.equal(error.exitCode, EXIT.usage)
      return true
    })
  }
  const expression = buildModelExpression(request)
  assert.match(expression, /sc\.selectModel\(/u)
  assert.match(expression, /sc\.inspect\(/u)
  assert.match(expression, /'model\/selection'/u)
  const value = {
    selected: { provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: 'high' },
    readback: { provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: 'high' },
  }
  assert.equal(assertModelSelection(value, request), value)
  for (const broken of [
    { ...value, selected: { provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: 'low' } },
    { ...value, readback: { provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: 'low' } },
    { ...value, readback: { provider: 'deepseek', model: 'deepseek-v4-pro' } },
    { ...value, readback: null },
    { selected: value.selected },
    null,
  ]) {
    assert.throws(() => assertModelSelection(broken, request), (error) => {
      assert.equal(error.exitCode, EXIT.callFailed)
      return true
    })
  }
  const result = await runCommand('model', ['ws://host', 'session-1', 'deepseek', 'deepseek-v4-pro', 'high'], {
    callController: async () => value,
  })
  assert.deepEqual(result.selected, value.selected)
  assert.deepEqual(result.readback, value.readback)
  await assert.rejects(runCommand('model', ['ws://host', 'session-1', 'deepseek', 'deepseek-v4-pro'], {}), (error) => {
    assert.equal(error.exitCode, EXIT.usage)
    return true
  })
  await assert.rejects(runCommand('model', ['ws://host', 'session-1', 'deepseek', 'deepseek-v4-pro', 'default'], {}), (error) => {
    assert.equal(error.exitCode, EXIT.usage)
    return true
  })
  await assert.rejects(runCommand('model', ['ws://host', 'session-1', 'deepseek', 'deepseek-v4-pro', 'high'], {
    callController: async () => ({ ...value, readback: { provider: 'deepseek', model: 'deepseek-v4-pro' } }),
  }), (error) => {
    assert.equal(error.exitCode, EXIT.callFailed)
    return true
  })
})

test('queued items replay inbox splices, keep targets, and mark consumed requests', () => {
  const events = [
    {
      type: 'agent/inbox/spliced',
      seq: 1,
      data: {
        target: 'next-turn',
        start: 0,
        inserted: [
          { id: 'q1', source: { kind: 'user', rpcId: 'r1' } },
          { id: 'q2', source: { kind: 'user', rpcId: 'r2' } },
        ],
      },
    },
    {
      type: 'agent/inbox/spliced',
      seq: 2,
      data: { target: 'next-step', start: 0, inserted: [{ id: 's1', source: { kind: 'user', rpcId: 'r3' } }] },
    },
    { type: 'agent/inbox/spliced', seq: 3, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    { type: 'user/message', seq: 4, data: { id: 'q1', role: 'user', source: { kind: 'user', rpcId: 'r1' } } },
  ]
  assert.deepEqual(collectQueuedItems(events), {
    pending: [
      { itemId: 'q2', requestId: 'r2', target: 'next-turn' },
      { itemId: 's1', requestId: 'r3', target: 'next-step' },
    ],
    skipped: [],
  })
  assert.deepEqual(collectQueuedItems(events, 'r1'), {
    pending: [],
    skipped: [{ itemId: 'q1', requestId: 'r1', target: 'next-turn', reason: 'consumed' }],
  })
  assert.deepEqual(collectQueuedItems(events, 'r2'), {
    pending: [{ itemId: 'q2', requestId: 'r2', target: 'next-turn' }],
    skipped: [],
  })
  assert.throws(() => collectQueuedItems([{ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0 } }]), /inserted/u)
  assert.throws(() => collectQueuedItems([{ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{}] } }]), /id is missing/u)
  assert.throws(() => collectQueuedItems('not-an-array'), /events are missing/u)
})

test('queue-clear removes pending next-turn items for one request or all when explicitly selected', async () => {
  const scanExpression = buildQueueScanExpression('session-1', 'req-1')
  assert.match(scanExpression, /sc\.inspect\("session-1"/u)
  assert.match(scanExpression, /agent\/inbox\/spliced/u)
  const removeExpression = buildQueueRemoveExpression('session-1', 'q1')
  assert.match(removeExpression, /sc\.updateQueue\(\{ sessionId: "session-1", itemId: "q1", action: \{ kind: 'remove' \} \}/u)
  assert.match(removeExpression, /session\/queue-item-not-found/u)

  const emptyCalls = []
  const empty = await runCommand('queue-clear', ['ws://host', 'session-1', '--all'], {
    callController: async (ws, body) => {
      emptyCalls.push({ ws, body })
      return { pending: [], skipped: [] }
    },
  })
  assert.deepEqual(empty, { sessionId: 'session-1', requestId: null, cleared: [], skipped: [] })
  assert.equal(emptyCalls.length, 1)

  const calls = []
  const cleared = await runCommand('queue-clear', ['ws://host', 'session-1', '--request-id', 'r1'], {
    callController: async (_ws, body) => {
      calls.push(body)
      if (calls.length === 1) {
        return {
          pending: [
            { itemId: 'q1', requestId: 'r1', target: 'next-turn' },
            { itemId: 'q2', requestId: 'r1', target: 'next-turn' },
            { itemId: 's1', requestId: 'r1', target: 'next-step' },
          ],
          skipped: [],
        }
      }
      if (body.includes('itemId: "q1"')) return { accepted: true }
      if (body.includes('itemId: "q2"')) return { accepted: false, code: 'session/queue-item-not-found' }
      throw new Error(`unexpected item removal: ${body}`)
    },
  })
  assert.match(calls[0], /"r1"/u)
  assert.equal(calls.length, 3)
  assert.equal(calls.some((body) => body.includes('itemId: "s1"')), false)
  assert.deepEqual(cleared, {
    sessionId: 'session-1',
    requestId: 'r1',
    cleared: [{ itemId: 'q1', requestId: 'r1', target: 'next-turn' }],
    skipped: [{ itemId: 'q2', requestId: 'r1', target: 'next-turn', reason: 'consumed' }],
  })

  const allCalls = []
  const all = await runCommand('queue-clear', ['ws://host', 'session-1', '--all'], {
    callController: async (_ws, body) => {
      allCalls.push(body)
      if (allCalls.length === 1) {
        return {
          pending: [
            { itemId: 'q1', requestId: 'r1', target: 'next-turn' },
            { itemId: 'q2', requestId: 'r2', target: 'next-turn' },
            { itemId: 's1', requestId: 'r2', target: 'next-step' },
          ],
          skipped: [],
        }
      }
      if (body.includes('itemId: "q1"')) return { accepted: true }
      if (body.includes('itemId: "q2"')) return { accepted: true }
      throw new Error(`unexpected item removal: ${body}`)
    },
  })
  assert.match(allCalls[0], /collectQueuedItems\(inspection\.events, null\)/u)
  assert.equal(allCalls.length, 3)
  assert.equal(allCalls.some((body) => body.includes('itemId: "s1"')), false)
  assert.deepEqual(all, {
    sessionId: 'session-1',
    requestId: null,
    cleared: [
      { itemId: 'q1', requestId: 'r1', target: 'next-turn' },
      { itemId: 'q2', requestId: 'r2', target: 'next-turn' },
    ],
    skipped: [],
  })

  for (const id of ['--all', '--unknown', '--request-id=r2']) {
    const literal = await runCommand('queue-clear', ['ws://host', 'session-1', `--request-id=${id}`], {
      callController: async (_ws, body) => {
        assert.ok(body.includes(`collectQueuedItems(inspection.events, ${JSON.stringify(id)})`))
        return { pending: [], skipped: [] }
      },
    })
    assert.equal(literal.requestId, id)
  }

  const consumed = await runCommand('queue-clear', ['ws://host', 'session-1', '--request-id', 'r1'], {
    callController: async () => ({
      pending: [],
      skipped: [{ itemId: 'q1', requestId: 'r1', target: 'next-turn', reason: 'consumed' }],
    }),
  })
  assert.deepEqual(consumed.cleared, [])
  assert.deepEqual(consumed.skipped, [{ itemId: 'q1', requestId: 'r1', target: 'next-turn', reason: 'consumed' }])

  for (const args of [
    ['ws://host', 'session-1'],
    ['ws://host', 'session-1', '--all', '--request-id', 'r1'],
    ['ws://host', 'session-1', '--request-id', 'r1', '--all'],
    ['ws://host', 'session-1', '--all', '--all'],
    ['ws://host', 'session-1', '--request-id'],
    ['ws://host', 'session-1', '--request-id', ''],
    ['ws://host', 'session-1', '--request-id', '--all'],
    ['ws://host', 'session-1', '--request-id', '--unknown'],
    ['ws://host', 'session-1', '--request-id', '--timeout-ms', '50', 'r1'],
    ['ws://host', 'session-1', '--request-id', '--timeout-ms=50', 'r1'],
    ['ws://host', 'session-1', '--request-id', '--request-id=r2'],
    ['ws://host', 'session-1', '--request-id='],
    ['ws://host', 'session-1', '--request-id', 'r1', '--request-id', 'r2'],
    ['ws://host', 'session-1', '--unknown'],
  ]) {
    let touchedHost = false
    await assert.rejects(runCommand('queue-clear', args, {
      callController: async () => {
        touchedHost = true
        return { pending: [], skipped: [] }
      },
    }), (error) => {
      assert.equal(error.exitCode, EXIT.usage, args.join(' '))
      return true
    })
    assert.equal(touchedHost, false, `usage error must not touch the host: ${args.join(' ')}`)
  }

  await assert.rejects(runCommand('queue-clear', ['ws://host', 'session-1', '--all'], {
    callController: async () => ({ pending: [{ target: 'next-turn' }], skipped: [] }),
  }), (error) => {
    assert.equal(error.exitCode, EXIT.callFailed)
    return true
  })
  await assert.rejects(runCommand('queue-clear', ['ws://host', 'session-1', '--all'], {
    callController: async () => ({ pending: [{ itemId: 'q1', requestId: null, target: 'next-turn' }], skipped: [] }),
  }), (error) => {
    assert.equal(error.exitCode, EXIT.callFailed)
    return true
  })
  await assert.rejects(runCommand('queue-clear', ['ws://host', 'session-1', '--all'], {
    callController: async () => ({ pending: [] }),
  }), (error) => {
    assert.equal(error.exitCode, EXIT.callFailed)
    return true
  })
  await assert.rejects(runCommand('queue-clear', ['ws://host'], {}), (error) => {
    assert.equal(error.exitCode, EXIT.usage)
    return true
  })
})
