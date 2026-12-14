#!/usr/bin/env node
/**
 * The visual harness server (test-only).
 *
 * Playwright's `webServer` starts this process before the shell spec runs. It
 * bundles `main.tsx` with the repository's esbuild, serves the built client
 * bundle from `lib/client.js`, and answers the two panel routes with the
 * in-memory fixtures. There is no host, no session service and no network: the
 * page is a component-layer fixture (PLAN-V0.7 §4.6, D5).
 *
 * The port is fixed so the Playwright config can declare its URL; override it
 * with `VISUAL_HARNESS_PORT` when the default is taken. `test:visual` builds
 * `lib/client.js` first when it is missing; the heavy aggregate's `build` gate
 * already produced it.
 */
import { mkdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { INBOX, OVERVIEW } from './fixtures.mjs'
import { PLAN_ID, PLAN_RUNTIME, PLAN_TIMELINE, applyPatchSnapshot, planSnapshot, rejectPatchSnapshot } from './plan-fixtures.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../../..')
const CLIENT_BUNDLE = join(ROOT, 'lib', 'client.js')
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

function respondPlanSnapshot(pathname, sessionId, response) {
  if (pathname !== '/api/cowork/snapshot') return null
  if (!isPlanSession(sessionId)) return false
  sendJson(response, planSnapshotFor(sessionId))
  return true
}

function respondPlanRuntime(pathname, sessionId, response) {
  if (pathname !== '/api/cowork/runtime') return null
  if (!isPlanSession(sessionId)) return false
  sendJson(response, PLAN_RUNTIME)
  return true
}

function respondPlanTimeline(pathname, sessionId, response) {
  if (pathname !== `/api/cowork/plans/${PLAN_ID}/timeline`) return null
  if (!isPlanSession(sessionId)) return false
  sendJson(response, PLAN_TIMELINE)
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

/** Serve an inbox resolve route; returns false when the pathname does not match. */
async function respondPlanResolve(request, response, url) {
  const resolveMatch = /^\/api\/cowork\/inbox\/([^/]+)\/resolve$/.exec(url.pathname)
  if (resolveMatch === null) return false
  if (request.method !== 'POST') {
    response.writeHead(405, { allow: 'POST' })
    response.end()
    return true
  }
  const body = await readJsonBody(request)
  const session = stringField(body.sessionId)
  if (!isPlanSession(session)) return false
  const actionId = stringField(body.actionId)
  const current = planSnapshotFor(session)
  planStates.set(session, resolveActionSnapshot(actionId, current))
  sendJson(response, { ok: true })
  return true
}

function sessionIdOf(url) {
  return url.searchParams.get('sessionId') ?? ''
}

/** Serve a plan-panel route for a plan session, or false when it does not match. */
async function respondPlanRoute(request, response, url) {
  const sessionId = sessionIdOf(url)
  const snapshot = respondPlanSnapshot(url.pathname, sessionId, response)
  if (snapshot !== null) return snapshot
  const runtime = respondPlanRuntime(url.pathname, sessionId, response)
  if (runtime !== null) return runtime
  const timeline = respondPlanTimeline(url.pathname, sessionId, response)
  if (timeline !== null) return timeline
  return respondPlanResolve(request, response, url)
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
    console.error(`visual harness: missing ${CLIENT_BUNDLE}; run "npm run build:client" first`)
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
    server.close(() => { process.exit(0) })
  }
  process.on('SIGTERM', close)
  process.on('SIGINT', close)
}

await main()
