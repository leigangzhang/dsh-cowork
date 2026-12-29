#!/usr/bin/env node
import { consumerBuild } from '../../../scripts/build/build-artifact.mjs'
/**
 * The visual harness server (test-only).
 *
 * The visual runner starts this process in the gate's process group before the
 * shell spec runs, so terminating the gate also terminates this server. It
 * bundles `main.tsx` with the repository's esbuild, serves the built client
 * bundle from `lib/client.js`, and answers the two panel routes with the
 * in-memory fixtures. There is no host, no session service and no network: the
 * page is a component-layer fixture (PLAN-V0.7 §4.6, D5).
 *
 * The runner picks a free loopback port and passes it as `VISUAL_HARNESS_PORT`
 * (default 4174 when Playwright starts the server directly). `test:visual`
 * builds `lib/client.js` first when it is missing; the heavy aggregate's
 * `build` gate already produced it.
 */
import { mkdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { INBOX, OVERVIEW } from './fixtures.mjs'
import { PLAN_ID, PLAN_RUNTIME, PLAN_TIMELINE, applyPatchSnapshot, planSnapshot, rejectPatchSnapshot } from './plan-fixtures.mjs'
import { APP_SESSION_PREFIX, createAppState, runParamIssues } from './app-fixtures.mjs'
import {
  DocumentWriteError,
  addAnnotation,
  addReply,
  askThread,
  confirmDocument,
  createDocumentState,
  documentStudioEntries,
  documentView,
  resolveSuggestion,
  resolveThread,
  reviseDocument,
  uploadAttachment,
} from './document-fixtures.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../../..')
const measurement = await consumerBuild(ROOT)
const CLIENT_BUNDLE = join(measurement.packageRoot, 'lib', 'client.js')
const HARNESS_BUNDLE = join(ROOT, '.dsh-cowork', 'visual', 'harness.js')
const PORT = Number(process.env.VISUAL_HARNESS_PORT ?? 4174)
const HOST = '127.0.0.1'

const PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Cowork visual harness</title>
</head>
<body>
  <div id="root"></div>
  <script src="/harness.js"></script>
</body>
</html>
`

/** Bundle the harness entry; the client bundle is a separate built artifact. */
async function buildHarness() {
  await mkdir(dirname(HARNESS_BUNDLE), { recursive: true })
  await build({
    entryPoints: [join(HERE, 'main.tsx')],
    outfile: HARNESS_BUNDLE,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"development"' },
    logLevel: 'warning',
  })
}

/** Read methods the harness answers; everything else is a 405. */
const READ_METHODS = new Set(['GET', 'HEAD'])

/** Per-session plan snapshots; POST resolve mutates the session's copy. */
const planStates = new Map()

/** Per-session app-panel state for the L11b visual specs. */
const appStates = new Map()

/** Per-session document state (work items, annotations, suggestions, attachments). */
const documentStates = new Map()

/** Open SSE responses, ended when the harness shuts down. */
const sseClients = new Set()

/** The document state for one session; app sessions also serve the decision documents. */
function documentStateFor(sessionId) {
  const existing = documentStates.get(sessionId)
  if (existing !== undefined) return existing
  const created = createDocumentState({ decisions: isAppSession(sessionId) })
  documentStates.set(sessionId, created)
  return created
}

/** Whether a session id is served the extended app fixtures. */
function isAppSession(sessionId) {
  return typeof sessionId === 'string' && sessionId.startsWith(APP_SESSION_PREFIX)
}

/** The app state for one app session (created once per session id). */
function appStateFor(sessionId) {
  const existing = appStates.get(sessionId)
  if (existing !== undefined) return existing
  const created = createAppState()
  appStates.set(sessionId, created)
  return created
}

/** Whether a session id is served the plan fixtures (the rest keep the legacy panel). */
function isPlanSession(sessionId) {
  return typeof sessionId === 'string' && sessionId.startsWith('session-visual-plan')
}

/** The snapshot for one plan session (with the patch variant when asked). */
function planSnapshotFor(sessionId) {
  const existing = planStates.get(sessionId)
  if (existing !== undefined) return existing
  const created = planSnapshot({ patch: sessionId.startsWith('session-visual-plan-patch') })
  planStates.set(sessionId, created)
  return created
}

/** Read one JSON body from a harness request. */
function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      try {
        resolve(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        reject(error)
      }
    })
    request.on('error', reject)
  })
}

/** One route entry: the static page, a served file, or a JSON fixture. */
const ROUTES = new Map([
  ['/', { kind: 'page' }],
  ['/index.html', { kind: 'page' }],
  ['/harness.js', { kind: 'file', path: HARNESS_BUNDLE, type: 'text/javascript; charset=utf-8' }],
  ['/client.js', { kind: 'file', path: CLIENT_BUNDLE, type: 'text/javascript; charset=utf-8' }],
  ['/api/cowork.overview', { kind: 'json', body: OVERVIEW }],
  ['/api/cowork.inbox', { kind: 'json', body: INBOX }],
])

/** One JSON response with no caching, so a rerun never sees a stale fixture. */
function sendJson(response, value) {
  const body = JSON.stringify(value)
  response.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

/** The harness page itself. */
function sendPage(response, headOnly) {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  response.end(headOnly ? undefined : PAGE)
}

/** One lazy client chunk route (`/client.<name>.js` → `lib/client.<name>.js`). */
const CLIENT_CHUNK_PATTERN = /^\/client\.[a-z0-9-]+\.js$/u

/** Read one served file, or answer 404. */
async function sendFile(response, route) {
  let body
  try {
    body = await readFile(route.path)
  } catch {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    response.end('not found')
    return
  }
  response.writeHead(200, {
    'content-type': route.type,
    'cache-control': 'no-store',
    'content-length': body.length,
  })
  response.end(body)
}

/** Dispatch one matched route. */
async function respond(response, route, headOnly) {
  if (route.kind === 'page') {
    sendPage(response, headOnly)
    return
  }
  if (route.kind === 'json') {
    sendJson(response, route.body)
    return
  }
  await sendFile(response, route)
}

/** Write one SSE frame with the panel's named event. */
function sendStreamFrame(response, frame) {
  response.write(`event: cowork.plan.events\ndata: ${JSON.stringify(frame)}\n\n`)
}

/** `GET /events`: hello then keep the stream open (document hooks reload on `hello`/`resync`). */
function respondDocumentEvents(request, response, sessionId) {
  response.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
  })
  sseClients.add(response)
  request.on('close', () => sseClients.delete(response))
  sendStreamFrame(response, { type: 'hello', protocolVersion: '2.0.0', seq: 12 })
  void sessionId
  return true
}

const DOCUMENT_VIEW_PATTERN = /^\/api\/cowork\/documents\/([^/]+)$/

function isDocumentSession(sessionId) {
  return isPlanSession(sessionId) || isAppSession(sessionId)
}

function respondDocumentView(response, url, sessionId) {
  const viewMatch = DOCUMENT_VIEW_PATTERN.exec(url.pathname)
  if (viewMatch === null) return false
  const view = documentView(documentStateFor(sessionId), decodeURIComponent(viewMatch[1]))
  if (view === null) {
    sendJsonError(response, 404, 'doc_not_found', '工作项不存在')
    return true
  }
  sendJson(response, view)
  return true
}

function respondDocumentStudio(response, url, sessionId) {
  if (url.pathname !== '/api/cowork/studio') return false
  const decisions = isAppSession(sessionId) ? appStateFor(sessionId).studio.entries : []
  sendJson(response, { entries: [...decisions, ...documentStudioEntries(documentStateFor(sessionId))] })
  return true
}

/** Document reads for plan and app sessions: studio entries, one view, and the event stream. */
function respondDocumentRead(request, response, url, sessionId) {
  if (!isDocumentSession(sessionId)) return false
  if (url.pathname === '/api/cowork/events') return respondDocumentEvents(request, response, sessionId)
  if (respondDocumentView(response, url, sessionId)) return true
  return respondDocumentStudio(response, url, sessionId)
}

/** Read-only plan routes served by the plan fixtures. */
const PLAN_NOTIFICATIONS = { entries: [], unread: 0, readUpToSeq: 0 }

const PLAN_READ_ROUTES = new Map([
  ['/api/cowork/snapshot', (sessionId) => planSnapshotFor(sessionId)],
  ['/api/cowork/runtime', () => PLAN_RUNTIME],
  ['/api/cowork/notifications', () => PLAN_NOTIFICATIONS],
  [`/api/cowork/plans/${PLAN_ID}/timeline`, () => PLAN_TIMELINE],
])

/** Answer one plan-session GET route; false when it is not a plan read. */
function respondPlanRead(pathname, sessionId, response) {
  if (!isPlanSession(sessionId)) return false
  const read = PLAN_READ_ROUTES.get(pathname)
  if (read === undefined) return false
  sendJson(response, read(sessionId))
  return true
}

function stringField(value) {
  return typeof value === 'string' ? value : ''
}

function resolveActionSnapshot(actionId, current) {
  if (actionId === 'apply_patch') return applyPatchSnapshot(current)
  if (actionId === 'reject_patch') return rejectPatchSnapshot(current)
  return current
}

function sendJsonError(response, status, code, message) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  // The real host sends the shared PanelErrorBody envelope (`ok: false`); the
  // panel's readPanelBody only preserves the code when the envelope matches.
  response.end(JSON.stringify({ ok: false, error: { code, message } }))
}

/** Read-only app-panel routes, keyed by pathname. */
const APP_READ_ROUTES = [
  ['/api/cowork/snapshot', (state) => state.snapshot],
  ['/api/cowork/runtime', (state) => state.runtime],
  ['/api/cowork/notifications', (state) => state.notifications],
  ['/api/cowork/memory', (state) => state.memory],
  ['/api/cowork/studio', (state) => state.studio],
  ['/api/cowork/activity', (state) => ({ entries: state.activity })],
  [`/api/cowork/plans/${PLAN_ID}/timeline`, (state) => state.timeline],
]

/** Answer one app-panel GET route; false when the path is not handled. */
function respondAppRead(response, url, state) {
  const read = APP_READ_ROUTES.find(([path]) => path === url.pathname)
  if (read === undefined) return false
  sendJson(response, read[1](state))
  return true
}

/** Apply one inbox resolve on the app state. */
function resolveAppInbox(state, itemId, actionId, note) {
  const item = state.snapshot.inbox.find((candidate) => candidate.itemId === itemId)
  if (item === undefined) return
  item.resolvedAt = state.now
  item.resolution = { actionId, note: note.trim() === '' ? null : note }
}

const INBOX_RESOLVE_PATTERN = /^\/api\/cowork\/inbox\/([^/]+)\/resolve$/
const PLAN_RUN_PARAMS_PATTERN = /^\/api\/cowork\/plans\/([^/]+)\/run-params$/
const INTERJECTION_REVOKE_PATTERN = /^\/api\/cowork\/interjections\/([^/]+)\/revoke$/

/** `POST /inbox/:itemId/resolve` for an app-panel session. */
function respondAppInboxResolve(response, url, body, state) {
  const match = INBOX_RESOLVE_PATTERN.exec(url.pathname)
  if (match === null) return false
  resolveAppInbox(state, decodeURIComponent(match[1]), stringField(body.actionId), stringField(body.note))
  sendJson(response, { ok: true })
  return true
}

function applyProjectDefaults(state, patch) {
  state.snapshot.projectRunParams = { ...state.snapshot.projectRunParams, ...patch }
  state.activity.unshift({
    seq: state.nextSeq++,
    at: state.now,
    category: 'rule',
    label: '运行参数 · 项目默认',
    text: `项目默认运行参数已更新，覆盖 ${Object.keys(patch).length} 项`,
    detail: '',
    planId: null,
    taskId: null,
    target: null,
  })
}

function runParamsPatchOf(body) {
  return body.runParams ?? {}
}

/** `POST /run-params/defaults` for an app-panel session. */
function respondAppDefaults(response, url, body, state) {
  if (url.pathname !== '/api/cowork/run-params/defaults') return false
  const patch = runParamsPatchOf(body)
  const issues = runParamIssues(patch)
  if (issues.length > 0) {
    sendJson(response, { ok: false, issues })
    return true
  }
  applyProjectDefaults(state, patch)
  sendJson(response, { ok: true, issues: [] })
  return true
}

/** `POST /plans/:planId/run-params` for an app-panel session. */
function respondAppPlanRunParams(response, url, body, state) {
  const match = PLAN_RUN_PARAMS_PATTERN.exec(url.pathname)
  if (match === null) return false
  const planId = decodeURIComponent(match[1])
  const plan = state.snapshot.plans.find((candidate) => candidate.planId === planId)
  if (plan === undefined) {
    sendJsonError(response, 404, 'unknown_plan', '计划不存在')
    return true
  }
  const patch = runParamsPatchOf(body)
  const issues = runParamIssues(patch)
  if (issues.length > 0) {
    sendJson(response, { ok: false, rev: null, issues })
    return true
  }
  plan.runParams = { ...plan.runParams, ...patch }
  plan.rev += 1
  plan.updatedAt = state.now
  sendJson(response, { ok: true, rev: plan.rev, issues: [] })
  return true
}

/** `POST /memory/policies` for an app-panel session. */
function respondAppPolicy(response, url, body, state) {
  if (url.pathname !== '/api/cowork/memory/policies') return false
  const text = stringField(body.text)
  if (text.trim() === '') {
    sendJsonError(response, 400, 'empty_text', '内容不能为空')
    return true
  }
  const plan = state.snapshot.plans[0]
  const policy = {
    policyId: `policy-${state.nextPolicy++}`,
    text,
    enforcedBy: null,
    createdAt: state.now,
  }
  plan.policies = [...plan.policies, policy]
  plan.policiesRev += 1
  plan.rev += 1
  plan.updatedAt = state.now
  state.memory.rules.push({
    policy,
    planId: plan.planId,
    rev: plan.policiesRev,
    source: { kind: 'panel', sessionId: null, quote: null, interjectionId: null },
    delivered: 0,
    inFlight: 0,
    violations: 0,
  })
  sendJson(response, { ok: true, policyId: policy.policyId, rev: plan.rev })
  return true
}

function revokeActivityEntry(state, index) {
  const [entry] = state.activity.splice(index, 1)
  delete entry.revoke
  state.activity.unshift({
    ...entry,
    seq: state.nextSeq++,
    at: state.now,
    label: '插话 · 撤回',
    text: `已撤回：${entry.text}`,
    detail: '用户',
  })
}

/** `POST /interjections/:interjectionId/revoke` for an app-panel session. */
function respondAppRevoke(response, url, body, state) {
  const match = INTERJECTION_REVOKE_PATTERN.exec(url.pathname)
  if (match === null) return false
  const interjectionId = decodeURIComponent(match[1])
  const index = state.activity.findIndex((entry) => entry.revoke !== undefined && entry.revoke.interjectionId === interjectionId)
  if (index === -1) {
    sendJsonError(response, 409, 'already_revoked', '这条插话已撤回')
    return true
  }
  revokeActivityEntry(state, index)
  sendJson(response, { ok: true })
  return true
}

const DOCUMENT_POST_PATTERNS = {
  annotation: /^\/api\/cowork\/documents\/([^/]+)\/annotations$/,
  revise: /^\/api\/cowork\/documents\/([^/]+)\/revise$/,
  confirm: /^\/api\/cowork\/documents\/([^/]+)\/confirm$/,
  attachment: /^\/api\/cowork\/documents\/([^/]+)\/attachments$/,
  reply: /^\/api\/cowork\/annotations\/([^/]+)\/replies$/,
  resolve: /^\/api\/cowork\/annotations\/([^/]+)\/resolve$/,
  ask: /^\/api\/cowork\/annotations\/([^/]+)\/ask$/,
  suggestion: /^\/api\/cowork\/suggestions\/([^/]+)\/resolve$/,
}

const DOCUMENT_POST_HANDLERS = [
  { pattern: DOCUMENT_POST_PATTERNS.annotation, handle: (state, id, body, now) => addAnnotation(state, id, body, now) },
  { pattern: DOCUMENT_POST_PATTERNS.revise, handle: (state, id, body, now) => reviseDocument(state, id, body, now) },
  { pattern: DOCUMENT_POST_PATTERNS.confirm, handle: (state, id, body) => confirmDocument(state, id, body) },
  { pattern: DOCUMENT_POST_PATTERNS.attachment, handle: (state, id, body, now) => uploadAttachment(state, id, body, now) },
  { pattern: DOCUMENT_POST_PATTERNS.reply, handle: (state, id, body, now) => addReply(state, id, body, now) },
  { pattern: DOCUMENT_POST_PATTERNS.resolve, handle: (state, id, body) => resolveThread(state, id, body.resolved) },
  { pattern: DOCUMENT_POST_PATTERNS.ask, handle: (state, id, _body, now) => askThread(state, id, now) },
  {
    pattern: DOCUMENT_POST_PATTERNS.suggestion,
    handle: (state, id, body, now) => resolveSuggestion(state, id, body.accept === true, now),
  },
]

/** Route one document write to the fixture state and answer its JSON body. */
function applyDocumentPost(state, url, body, now) {
  for (const handler of DOCUMENT_POST_HANDLERS) {
    const match = handler.pattern.exec(url.pathname)
    if (match === null) continue
    return handler.handle(state, decodeURIComponent(match[1]), body, now)
  }
  return null
}

function isDocumentPostPath(pathname) {
  return Object.values(DOCUMENT_POST_PATTERNS).some((pattern) => pattern.test(pathname))
}

function sendDocumentPost(response, state, url, body) {
  try {
    sendJson(response, applyDocumentPost(state, url, body, state.now))
  } catch (error) {
    if (!(error instanceof DocumentWriteError)) throw error
    sendJsonError(response, error.status, error.code, error.message)
  }
}

/** Answer one document POST for a plan/app session; false when the path is not a document write. */
async function respondDocumentPost(request, response, url) {
  if (!isDocumentPostPath(url.pathname)) return false
  const body = await readJsonBody(request)
  const sessionId = stringField(body.sessionId)
  if (!isDocumentSession(sessionId)) return false
  sendDocumentPost(response, documentStateFor(sessionId), url, body)
  return true
}

const APP_POST_HANDLERS = [
  respondAppInboxResolve,
  respondAppDefaults,
  respondAppPlanRunParams,
  respondAppPolicy,
  respondAppRevoke,
]

/** Answer one app-panel POST route; false when the path is not handled. */
function respondAppPost(response, url, body, state) {
  for (const handler of APP_POST_HANDLERS) {
    if (handler(response, url, body, state)) return true
  }
  return false
}

const APP_POST_PATHS = [
  /^\/api\/cowork\/run-params\/defaults$/,
  /^\/api\/cowork\/memory\/policies$/,
  /^\/api\/cowork\/plans\/[^/]+\/run-params$/,
  /^\/api\/cowork\/interjections\/[^/]+\/revoke$/,
]

function isAppPostPath(pathname) {
  return APP_POST_PATHS.some((pattern) => pattern.test(pathname))
}

/** Answer one app-panel inbox resolve for an app session. */
async function respondResolvePost(request, response, itemId) {
  const body = await readJsonBody(request)
  const session = stringField(body.sessionId)
  if (isAppSession(session)) {
    resolveAppInbox(appStateFor(session), itemId, stringField(body.actionId), stringField(body.note))
    sendJson(response, { ok: true })
    return true
  }
  if (!isPlanSession(session)) return false
  const actionId = stringField(body.actionId)
  const current = planSnapshotFor(session)
  planStates.set(session, resolveActionSnapshot(actionId, current))
  sendJson(response, { ok: true })
  return true
}

async function respondAppPostFor(request, response, url) {
  const body = await readJsonBody(request)
  const session = stringField(body.sessionId)
  if (!isAppSession(session)) return false
  return respondAppPost(response, url, body, appStateFor(session))
}

/** Serve one POST route for plan or app sessions; false when unhandled. */
async function respondPlanPost(request, response, url) {
  if (await respondDocumentPost(request, response, url)) return true
  const resolveMatch = INBOX_RESOLVE_PATTERN.exec(url.pathname)
  if (resolveMatch !== null) return respondResolvePost(request, response, decodeURIComponent(resolveMatch[1]))
  if (!isAppPostPath(url.pathname)) return false
  return respondAppPostFor(request, response, url)
}

function sessionIdOf(url) {
  return url.searchParams.get('sessionId') ?? ''
}

/** Serve a plan-panel route for a plan session, or false when it does not match. */
async function respondPlanRoute(request, response, url) {
  if (request.method === 'POST') return respondPlanPost(request, response, url)
  const sessionId = sessionIdOf(url)
  if (respondDocumentRead(request, response, url, sessionId)) return true
  if (isAppSession(sessionId)) return respondAppRead(response, url, appStateFor(sessionId))
  return respondPlanRead(url.pathname, sessionId, response)
}

function methodNotAllowed(response) {
  response.writeHead(405, { allow: 'GET, HEAD' })
  response.end()
}

async function handlePost(request, response, url) {
  if (await respondPlanRoute(request, response, url)) return
  methodNotAllowed(response)
}

async function handleRead(request, response, url) {
  if (await respondPlanRoute(request, response, url)) return
  if (CLIENT_CHUNK_PATTERN.test(url.pathname)) {
    await sendFile(response, {
      kind: 'file',
      path: join(measurement.packageRoot, 'lib', url.pathname.slice(1)),
      type: 'text/javascript; charset=utf-8',
    })
    return
  }
  const route = ROUTES.get(url.pathname)
  if (route === undefined) {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    response.end('not found')
    return
  }
  await respond(response, route, request.method === 'HEAD')
}

/** Route one request. */
async function handle(request, response) {
  const url = new URL(request.url, `http://${HOST}:${String(PORT)}`)
  if (request.method === 'POST') {
    await handlePost(request, response, url)
    return
  }
  if (!READ_METHODS.has(request.method)) {
    methodNotAllowed(response)
    return
  }
  await handleRead(request, response, url)
}

/** Start the server, failing loudly when the built client bundle is missing. */
async function main() {
  try {
    await readFile(CLIENT_BUNDLE)
  } catch {
    console.error(`visual harness: missing ${CLIENT_BUNDLE}; run "npm run dev:build-client" first`)
    process.exitCode = 1
    return
  }
  await buildHarness()
  const server = createServer((request, response) => {
    void handle(request, response).catch((error) => {
      console.error('visual harness: request failed', error)
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('internal error')
    })
  })
  server.listen(PORT, HOST, () => {
    console.log(`visual harness: http://${HOST}:${String(PORT)}`)
  })
  const close = () => {
    for (const client of sseClients) client.end()
    sseClients.clear()
    server.close(() => { process.exit(0) })
    setTimeout(() => { process.exit(0) }, 1500).unref()
  }
  process.on('SIGTERM', close)
  process.on('SIGINT', close)
}

await main()
