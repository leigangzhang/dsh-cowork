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

/** Read one served file, or answer 404. */
async function sendFile(response, path, type) {
  let body
  try {
    body = await readFile(path)
  } catch {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    response.end(`not found: ${type}`)
    return
  }
  response.writeHead(200, {
    'content-type': type,
    'cache-control': 'no-store',
    'content-length': body.length,
  })
  response.end(body)
}

/** Route one request. */
async function handle(request, response) {
  const url = new URL(request.url ?? '/', `http://${HOST}:${String(PORT)}`)
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { allow: 'GET, HEAD' })
    response.end()
    return
  }
  switch (url.pathname) {
    case '/':
    case '/index.html':
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      response.end(request.method === 'HEAD' ? undefined : PAGE)
      return
    case '/harness.js':
      await sendFile(response, HARNESS_BUNDLE, 'text/javascript; charset=utf-8')
      return
    case '/client.js':
      await sendFile(response, CLIENT_BUNDLE, 'text/javascript; charset=utf-8')
      return
    case '/api/cowork.overview':
      sendJson(response, OVERVIEW)
      return
    case '/api/cowork.inbox':
      sendJson(response, INBOX)
      return
    default:
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('not found')
  }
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
