import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import '../support/ts-hook.mjs'

const kit = await import('../../src/panel/plan-route-kit.ts')
const contract = await import('../../src/panel/plan-contract.ts')
const authModule = await import('../../src/panel/plan-auth.ts')
const wiring = await import('../../src/panel/plan-api.ts')

test('plan-contract exposes one status per stable code and guards membership', () => {
  for (const code of contract.PLAN_PANEL_ERROR_CODES) {
    assert.equal(typeof contract.planPanelErrorStatus(code), 'number')
    assert.equal(contract.isPlanPanelErrorCode(code), true)
  }
  assert.equal(contract.PLAN_PANEL_ERROR_CODES.length, Object.keys(contract.PLAN_PANEL_ERROR_STATUS).length)
  assert.equal(contract.isPlanPanelErrorCode('nope'), false)
  assert.equal(contract.isPlanPanelErrorCode(3), false)
  assert.equal(contract.PLAN_PANEL_PREFIX, '/api/cowork')
  assert.equal(contract.PLAN_PANEL_REQUEST_BUDGET_MS, 2000)
})

test('planErrorResponse keeps a PlanApiError status and maps known/unknown codes', () => {
  const explicit = kit.planErrorResponse(new kit.PlanApiError('unknown_plan', 'missing', 418))
  assert.deepEqual(explicit, { status: 418, body: { ok: false, error: { code: 'unknown_plan', message: 'missing' } } })
  const coded = Object.assign(new Error('doc gone'), { code: 'doc_not_found' })
  assert.equal(kit.planErrorResponse(coded).status, 404)
  assert.equal(kit.planErrorResponse(Object.assign(new Error('x'), { code: 'unheard' })).body.error.code, 'internal')
  assert.equal(kit.planErrorResponse('raw string').body.error.message, 'raw string')
})

test('sendPlanError writes the envelope and closes an already-committed response', () => {
  const writes = []
  const response = {
    headersSent: false,
    writeHead(status, headers) { writes.push({ status, headers }) },
    end(body) { writes.push({ body }) },
  }
  kit.sendPlanError(response, new kit.PlanApiError('request/not-found', 'nope'))
  assert.equal(writes[0].status, 404)
  assert.equal(writes[1].body, JSON.stringify({ ok: false, error: { code: 'request/not-found', message: 'nope' } }))

  let ended = false
  const committed = { headersSent: true, end() { ended = true } }
  kit.sendPlanError(committed, new Error('late'))
  assert.equal(ended, true)
})

test('same-origin fence checks loopback host and matching origin', () => {
  assert.doesNotThrow(() => kit.assertPlanSameOrigin({ headers: { host: '127.0.0.1:3080' } }))
  assert.doesNotThrow(() => kit.assertPlanSameOrigin({ headers: { host: 'localhost:3080', origin: 'http://localhost:3080' } }))
  assert.throws(
    () => kit.assertPlanSameOrigin({ headers: {} }),
    (error) => error.code === 'request/origin',
  )
  assert.throws(
    () => kit.assertPlanSameOrigin({ headers: { host: '127.0.0.1', origin: 'not a url' } }),
    (error) => error.code === 'request/origin',
  )
  assert.throws(
    () => kit.assertPlanSameOrigin({ headers: { host: '127.0.0.1', origin: 'http://other.test' } }),
    (error) => error.code === 'request/origin',
  )
})

test('requestUrl and route pattern matching validate malformed input', () => {
  assert.equal(kit.requestUrl({ url: '/api/cowork/snapshot?sessionId=a' }).searchParams.get('sessionId'), 'a')
  assert.throws(() => kit.requestUrl({ url: 'http://[bad' }), (error) => error.code === 'request/invalid-query')
  assert.deepEqual(kit.matchRoutePattern('/plans/:planId', '/plans/plan%201'), { planId: 'plan 1' })
  assert.equal(kit.matchRoutePattern('/plans/:planId', '/plans/'), null)
  assert.equal(kit.matchRoutePattern('/plans', '/other'), null)
  assert.throws(() => kit.matchRoutePattern('/plans/:planId', '/plans/%E0%A4%A'), (error) => error.code === 'request/invalid-query')
  assert.throws(() => kit.matchRoutePattern('/plans/:planId', '/plans/a%2Fb'), (error) => error.code === 'request/invalid-query')
  assert.throws(() => kit.matchRoutePattern('/plans/:planId', '/plans/a%5Cb'), (error) => error.code === 'request/invalid-query')
})

test('query and body helpers reject malformed values with named messages', () => {
  const url = new URL('http://localhost/x?before=3&empty=&limit=0&big=99999999999999999999&word=abc')
  assert.equal(kit.optionalNonNegativeInteger(url, 'before'), 3)
  assert.equal(kit.optionalNonNegativeInteger(url, 'absent'), undefined)
  assert.throws(() => kit.optionalNonNegativeInteger(url, 'word'), (error) => error.code === 'request/invalid-query')
  assert.throws(() => kit.optionalNonNegativeInteger(url, 'empty'), (error) => error.code === 'request/invalid-query')
  assert.throws(() => kit.optionalNonNegativeInteger(url, 'big'), /超出范围/)
  assert.throws(() => kit.optionalPositiveInteger(url, 'limit'), /正整数/)
  assert.throws(() => kit.optionalPositiveInteger(new URL('http://localhost/x?limit=9'), 'limit', 5), /1 到 5/)
  assert.equal(kit.optionalPositiveInteger(new URL('http://localhost/x?limit=2'), 'limit', 5), 2)
  assert.equal(kit.requireQuery(new URL('http://localhost/x?sessionId=s'), 'sessionId'), 's')
  assert.throws(() => kit.requireQuery(new URL('http://localhost/x'), 'sessionId'), /缺少查询参数 sessionId/)
  assert.throws(
    () => kit.requireQuery(new URL('http://localhost/x'), 'sessionId', 'request/session-required'),
    (error) => error.code === 'request/session-required',
  )
  assert.equal(kit.requireBodyString({ text: 'a' }, 'text'), 'a')
  assert.throws(() => kit.requireBodyString({ text: ' ' }, 'text'), /缺少字段 text/)
  assert.throws(() => kit.requireBodyString({}, 'text'), /缺少字段 text/)
  assert.equal(kit.requireBodySession({ sessionId: 's' }), 's')
  assert.equal(kit.isRecord({}), true)
  assert.equal(kit.isRecord([]), false)
  assert.equal(kit.isRecord(null), false)
})

test('readPlanJsonBody enforces content-type, size cap and JSON object shape', async () => {
  const makeRequest = (overrides = {}) => {
    const stream = new PassThrough()
    Object.assign(stream, {
      headers: { 'content-type': 'application/json', ...(overrides.headers ?? {}) },
    })
    return stream
  }
  const okStream = makeRequest()
  const pending = kit.readPlanJsonBody(okStream, 100)
  okStream.end('{"a":1}')
  assert.deepEqual(await pending, { a: 1 })

  const noType = makeRequest({ headers: { 'content-type': undefined } })
  await assert.rejects(() => kit.readPlanJsonBody(noType), (error) => error.code === 'request/content-type')
  const textType = makeRequest({ headers: { 'content-type': 'text/plain' } })
  await assert.rejects(() => kit.readPlanJsonBody(textType), (error) => error.code === 'request/content-type')

  const declared = makeRequest({ headers: { 'content-length': '101' } })
  await assert.rejects(() => kit.readPlanJsonBody(declared, 100), (error) => error.code === 'request/body-too-large')

  const streamed = makeRequest({ headers: { 'content-length': 'not-a-number' } })
  const streamedPending = kit.readPlanJsonBody(streamed, 10)
  streamed.write('{"a":12345}')
  await assert.rejects(() => streamedPending, (error) => error.code === 'request/body-too-large')
  streamed.destroy()

  const badJson = makeRequest()
  const badJsonPending = kit.readPlanJsonBody(badJson)
  badJson.end('{bad')
  await assert.rejects(() => badJsonPending, (error) => error.code === 'request/invalid-body')

  const arrayBody = makeRequest()
  const arrayPending = kit.readPlanJsonBody(arrayBody)
  arrayBody.end('[1]')
  await assert.rejects(() => arrayPending, (error) => error.code === 'request/invalid-body')
})

test('readBodyBytes rejects when the request stream errors', async () => {
  const stream = new PassThrough()
  const pending = kit.readBodyBytes(stream, 100)
  stream.destroy(new Error('stream boom'))
  await assert.rejects(() => pending, /stream boom/)
})

test('plan-auth resolves listings in both shapes and canonicalizes missing paths', async () => {
  const rows = [{ sessionId: 's1', cwd: '/tmp/inside-project/sub' }]
  const listAuth = authModule.createPlanMemberAuth({
    repoPath: '/tmp/inside-project',
    listSessions: async () => rows,
    listSessionsTimeoutMs: 1000,
  })
  assert.deepEqual(await listAuth.assertMember('s1'), { sessionId: 's1', cwd: '/tmp/inside-project/sub' })
  await assert.rejects(() => listAuth.assertMember(' '), (error) => error.code === 'request/session-required')
  await assert.rejects(() => listAuth.assertMember('missing'), (error) => error.code === 'session/unknown')

  const itemsAuth = authModule.createPlanMemberAuth({
    repoPath: '/tmp/inside-project',
    listSessions: async () => ({ items: [{ sessionId: 's2' }, { sessionId: 's3', cwd: ' ' }, { sessionId: 's4', cwd: '/tmp/outside' }] }),
    listSessionsTimeoutMs: 1000,
  })
  await assert.rejects(() => itemsAuth.assertMember('s2'), (error) => error.code === 'session/cwd-unavailable')
  await assert.rejects(() => itemsAuth.assertMember('s3'), (error) => error.code === 'session/cwd-unavailable')
  await assert.rejects(() => itemsAuth.assertMember('s4'), (error) => error.code === 'project/not-member')

  const emptyAuth = authModule.createPlanMemberAuth({
    repoPath: '/tmp/inside-project',
    listSessions: async () => ({}),
    listSessionsTimeoutMs: 1000,
  })
  await assert.rejects(() => emptyAuth.assertMember('s1'), (error) => error.code === 'session/unknown')

  const timer = authModule.createPlanMemberAuth({
    repoPath: '/tmp/inside-project',
    listSessions: () => new Promise((resolve) => setTimeout(() => resolve(rows), 50)),
    listSessionsTimeoutMs: 5,
  })
  await assert.rejects(() => timer.assertMember('s1'), (error) => error.code === 'session/list-timeout')
})

test('wirePlanPanel mounts only with a runtime service and warns without a webserver', async () => {
  const labels = []
  const fakeCtx = (value) => ({
    get: () => value.runtime,
    effect(callback, label) { labels.push(label); return callback() },
    logger: { warn: (message) => labels.push(`warn:${message}`) },
    ...(value.webServer === undefined ? {} : { webServer: value.webServer }),
    ...(value.sessions === undefined ? {} : { sessionController: value.sessions }),
  })
  // No runtime service: the effect registers a no-op disposer.
  wiring.wirePlanPanel(fakeCtx({ runtime: undefined }))
  assert.deepEqual(labels, ['dsh-cowork: plan panel routes'])

  // Runtime present but no webserver: warns and stays inert.
  const noWeb = fakeCtx({ runtime: { repoPath: '/repo' } })
  wiring.wirePlanPanel(noWeb)
  assert.ok(labels.some((label) => label.includes('no webServer')))

  // Runtime and webserver present: registers one prefix route.
  const routes = []
  const registered = fakeCtx({
    runtime: { repoPath: '/repo' },
    webServer: { register: (route) => { routes.push(route); return () => {} } },
  })
  wiring.wirePlanPanel(registered)
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'prefix')
  assert.equal(routes[0].path, '/api/cowork')
  assert.equal(typeof routes[0].handler, 'function')

  // Invoke the registered handler to exercise the listSessions adapter.
  const invokeSnapshot = async (sessions) => {
    const localRoutes = []
    const host = {
      get: (name) => (name === 'coworkPlanRuntime' ? { repoPath: '/repo' } : { requestRejection: () => undefined }),
      effect(callback, label) { labels.push(label); return callback() },
      logger: { warn: (message) => labels.push(`warn:${message}`) },
      webServer: { register: (route) => { localRoutes.push(route); return () => {} } },
      ...(sessions === undefined ? {} : { sessionController: sessions }),
    }
    wiring.wirePlanPanel(host)
    let written = null
    const response = {
      headersSent: false,
      writeHead() { this.headersSent = true },
      end(body) { written = body },
    }
    await localRoutes[0].handler(
      { method: 'GET', url: '/api/cowork/snapshot?sessionId=s1', headers: { host: '127.0.0.1' } },
      response,
    )
    return { written, response }
  }
  const noSessions = await invokeSnapshot(undefined)
  assert.equal(JSON.parse(noSessions.written).error.code, 'session/unknown')
  const withSessions = await invokeSnapshot({ list: async () => ({ items: [] }) })
  assert.equal(JSON.parse(withSessions.written).error.code, 'session/unknown')
})
