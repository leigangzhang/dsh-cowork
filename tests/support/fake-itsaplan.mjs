/**
 * Small in-process fake of the ItsaPlan HTTP API used by plan tooling tests.
 *
 * It listens only on 127.0.0.1 with an OS-assigned port. Requests are recorded
 * with method, path, query and parsed body; authentication is recorded only as a
 * boolean so no credential can leak into a test log or assertion diagnostic.
 */
import { createServer } from 'node:http'
import { once } from 'node:events'
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 500
const FEED_DEFAULT_LIMIT = 25
const FEED_MAX_LIMIT = 100
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function clone(value) {
  return value === undefined ? undefined : structuredClone(value)
}
function queryObject(url) {
  const result = {}
  for (const [key, value] of url.searchParams.entries()) {
    if (!Object.hasOwn(result, key)) result[key] = value
  }
  return result
}
function parseLimit(raw, fallback, max) {
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) return fallback
  return Math.min(value, max)
}
function parseBody(raw) {
  if (raw === '') return null
  try {
    return JSON.parse(raw)
  } catch {
    return { __raw: raw }
  }
}
function hasAuthHeader(headers) {
  const authorization = headers.authorization
  const apiKey = headers['x-api-key']
  return (typeof authorization === 'string' && authorization.trim() !== '') ||
    (typeof apiKey === 'string' && apiKey.trim() !== '')
}
function respondJson(res, status, body, headers = {}) {
  if (res.writableEnded || res.destroyed) return
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    ...headers,
  })
  res.end(text)
}
function respondText(res, status, text, headers = {}) {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    ...headers,
  })
  res.end(text)
}
function issueSummary(issue) {
  return {
    id: issue.id,
    projectId: issue.projectId,
    sequenceNumber: issue.sequenceNumber,
    identifier: issue.identifier,
    title: issue.title,
    columnId: issue.columnId,
    typeId: issue.typeId ?? null,
    assigneeUserId: issue.assigneeUserId ?? null,
    archived: issue.archived === true,
    updatedAt: issue.updatedAt ?? null,
    initiativeId: issue.initiativeId ?? null,
  }
}
function findIssue(state, rawId) {
  const id = Number(rawId)
  return state.issues.find((issue) => issue.id === id) ?? null
}
function filterValueMatches(value, expected) {
  if (expected === undefined || expected === '') return true
  return String(value ?? '') === String(expected)
}
function matchesFilter(issue, query) {
  if (!filterValueMatches(issue.initiativeId, query.initiativeId)) return false
  if (!filterValueMatches(issue.typeId, query.typeId)) return false
  if (query.includeArchived !== 'true' && issue.archived === true) return false
  return true
}
function listPage(state, query) {
  const limit = parseLimit(query.limit, DEFAULT_LIMIT, MAX_LIMIT)
  const after = query.startingAfter === undefined || query.startingAfter === ''
    ? null
    : Number(query.startingAfter)
  const hasAfter = after !== null && Number.isFinite(after)
  const sorted = [...state.issues].sort((left, right) => left.id - right.id)
  const filtered = sorted.filter((issue) => matchesFilter(issue, query))
  const paged = hasAfter ? filtered.filter((issue) => issue.id > after) : filtered
  const page = paged.slice(0, limit).map(issueSummary)
  return query.dir === 'desc' ? page.reverse() : page
}
function feedTime(item) {
  return typeof item.createdAt === 'string' ? Date.parse(item.createdAt) : 0
}
function sortFeed(items, ascending) {
  return [...items].sort((left, right) => {
    const byTime = feedTime(left) - feedTime(right)
    if (byTime !== 0) return ascending ? byTime : -byTime
    const byId = Number(left.id) - Number(right.id)
    return ascending ? byId : -byId
  })
}
function parseCursor(raw) {
  if (typeof raw !== 'string' || raw === '') return null
  try {
    const value = JSON.parse(raw)
    if (!isPlainObject(value) || typeof value.ts !== 'string' || typeof value.id !== 'number') return null
    return value
  } catch {
    return null
  }
}
function pastCursor(item, cursor, ascending) {
  const time = Date.parse(item.createdAt)
  const cursorTime = Date.parse(cursor.ts)
  if (time !== cursorTime) return ascending ? time > cursorTime : time < cursorTime
  return ascending ? item.id > cursor.id : item.id < cursor.id
}
function feedPage(state, issueId, query) {
  const limit = parseLimit(query.limit, FEED_DEFAULT_LIMIT, FEED_MAX_LIMIT)
  const ascending = query.order === 'asc'
  const cursor = parseCursor(query.cursor)
  const items = state.activity.filter((item) => item.issueId === issueId)
  const ordered = sortFeed(items, ascending)
  const afterCursor = cursor === null ? ordered : ordered.filter((item) => pastCursor(item, cursor, ascending))
  const page = afterCursor.slice(0, limit)
  const hasMore = afterCursor.length > limit
  const last = page[page.length - 1]
  return {
    items: clone(page),
    nextCursor: hasMore && last ? { ts: last.createdAt, id: last.id } : null,
  }
}
function setIssueField(issue, fieldId, body) {
  const list = Array.isArray(issue.fields) ? issue.fields : []
  if (!Array.isArray(issue.fields)) issue.fields = list
  let row = list.find((entry) => entry.fieldId === fieldId)
  if (row === undefined) {
    row = { fieldId, name: String(fieldId), fieldType: 'text', value: null, optionIds: [] }
    list.push(row)
  }
  if (Array.isArray(body.optionIds)) row.optionIds = clone(body.optionIds)
  if (Object.hasOwn(body, 'value')) row.value = body.value
  if (Array.isArray(body.userIds)) row.userIds = clone(body.userIds)
  if (Object.hasOwn(body, 'valueEnd')) row.valueEnd = body.valueEnd
  return row
}
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}
function delayFault(fault) {
  if (typeof fault.delayMs === 'number' && fault.delayMs > 0) {
    return new Promise((resolve) => setTimeout(resolve, fault.delayMs))
  }
  return Promise.resolve()
}
function applyRetryHeader(fault, headers) {
  if (fault.status === 429 && !Object.hasOwn(headers, 'retry-after')) headers['retry-after'] = '1'
  if (typeof fault.retryAfter === 'string' || typeof fault.retryAfter === 'number') {
    headers['retry-after'] = String(fault.retryAfter)
  }
}
function faultResponse(fault) {
  if (fault.drop === true) return { kind: 'drop' }
  if (fault.badJson === true) return { kind: 'badJson' }
  if (typeof fault.status !== 'number') return null
  const headers = { ...(fault.headers ?? {}) }
  applyRetryHeader(fault, headers)
  const body = fault.body ?? { error: `injected ${String(fault.status)}` }
  return { kind: 'json', status: fault.status, body, headers }
}
async function applyFault(fault, req, res) {
  await delayFault(fault)
  const response = faultResponse(fault)
  if (response === null) return false
  if (response.kind === 'drop') req.socket.destroy()
  else if (response.kind === 'badJson') respondText(res, 200, '{"broken":')
  else respondJson(res, response.status, response.body, response.headers)
  return true
}
function routeList(state, query) {
  return { status: 200, body: listPage(state, query) }
}
function routeIssue(state, rawId) {
  const issue = findIssue(state, rawId)
  if (issue === null) return { status: 404, body: { error: 'Issue not found' } }
  const detail = clone(issue)
  if (detail.initiative === undefined) {
    detail.initiative = detail.initiativeId == null ? null : { id: detail.initiativeId, title: 'Initiative', status: 'active' }
  }
  return { status: 200, body: detail }
}
function routeFeed(state, rawId, query) {
  const issue = findIssue(state, rawId)
  if (issue === null) return { status: 404, body: { error: 'Issue not found' } }
  return { status: 200, body: feedPage(state, issue.id, query) }
}
function findDocument(state, rawId) {
  const id = Number(rawId)
  return state.documents instanceof Map
    ? state.documents.get(id)
    : state.documents[id]
}
function routeDocument(state, rawId) {
  const document = findDocument(state, rawId)
  if (document === undefined) return { status: 404, body: { error: 'Document not found' } }
  return { status: 200, body: clone(document) }
}
function routeDocumentComments(state, rawId) {
  if (findDocument(state, rawId) === undefined) {
    return { status: 404, body: { error: 'Document not found' } }
  }
  const id = Number(rawId)
  const comments = state.documentComments instanceof Map
    ? state.documentComments.get(id)
    : state.documentComments[id]
  return { status: 200, body: clone(comments ?? []) }
}
function routeInitiative(state, rawId) {
  const id = Number(rawId)
  const initiative = state.initiatives instanceof Map
    ? state.initiatives.get(id)
    : state.initiatives[id]
  if (initiative === undefined) return { status: 404, body: { error: 'Initiative not found' } }
  return { status: 200, body: clone(initiative) }
}
function routeFieldWrite(state, issueId, fieldId, body) {
  const issue = findIssue(state, issueId)
  if (issue === null) return { status: 404, body: { error: 'Issue not found' } }
  if (!isPlainObject(body)) return { status: 400, body: { error: 'Invalid body' } }
  setIssueField(issue, Number(fieldId), body)
  return { status: 200, body: { ok: true } }
}
function routeIssuePatch(state, issueId, body) {
  const issue = findIssue(state, issueId)
  if (issue === null) return { status: 404, body: { error: 'Issue not found' } }
  if (!isPlainObject(body) || typeof body.columnId !== 'number') {
    return { status: 400, body: { error: 'columnId is required' } }
  }
  issue.columnId = body.columnId
  return { status: 200, body: clone(issue) }
}
const ROUTES = [
  {
    method: 'GET',
    pattern: /^\/projects\/([^/]+)$/u,
    handle: (state, query, body, match) => state.setup?.project.key === match[1]
      ? { status: 200, body: state.setup }
      : { status: 404, body: { error: 'Project not found' } },
  },
  { method: 'GET', pattern: /^\/projects\/[^/]+\/issues$/u, handle: (state, query) => routeList(state, query) },
  {
    method: 'GET',
    pattern: /^\/issues\/([^/]+)$/u,
    handle: (state, query, body, match) => routeIssue(state, match[1]),
  },
  {
    method: 'PATCH',
    pattern: /^\/issues\/([^/]+)$/u,
    handle: (state, query, body, match) => routeIssuePatch(state, match[1], body),
  },
  {
    method: 'GET',
    pattern: /^\/issues\/([^/]+)\/feed$/u,
    handle: (state, query, body, match) => routeFeed(state, match[1], query),
  },
  {
    method: 'PUT',
    pattern: /^\/issues\/([^/]+)\/fields\/([^/]+)$/u,
    handle: (state, query, body, match) => routeFieldWrite(state, match[1], match[2], body),
  },
  {
    method: 'GET',
    pattern: /^\/documents\/([^/]+)$/u,
    handle: (state, query, body, match) => routeDocument(state, match[1]),
  },
  {
    method: 'GET',
    pattern: /^\/documents\/([^/]+)\/comments$/u,
    handle: (state, query, body, match) => routeDocumentComments(state, match[1]),
  },
  {
    method: 'GET',
    pattern: /^\/initiatives\/([^/]+)$/u,
    handle: (state, query, body, match) => routeInitiative(state, match[1]),
  },
]
function routeRequest(state, method, pathname, query, body) {
  for (const route of ROUTES) {
    if (route.method !== method) continue
    const match = pathname.match(route.pattern)
    if (match !== null) return route.handle(state, query, body, match)
  }
  return { status: 404, body: { error: 'Not found' } }
}
function buildState(options) {
  return {
    setup: clone(options.setup ?? null),
    issues: clone(options.issues ?? []),
    initiatives: clone(options.initiatives ?? {}),
    documents: clone(options.documents ?? {}),
    documentComments: clone(options.documentComments ?? {}),
    activity: clone(options.activity ?? []),
  }
}
function recordRequest(requests, req, url, body) {
  requests.push({
    method: req.method,
    path: url.pathname,
    query: queryObject(url),
    hasAuth: hasAuthHeader(req.headers),
    body,
  })
}
function notifyAfterListPage(context, url) {
  if (context.afterListPage === null) return
  if (!url.pathname.startsWith('/projects/') || !url.pathname.endsWith('/issues')) return
  context.afterListPage(context.api)
}
function notifyAfterRoute(context, url) {
  if (context.afterRoute !== null) context.afterRoute(context.api, url.pathname)
}
function respondError(res, error) {
  if (!res.headersSent) respondJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
  else res.destroy()
}
async function handleRequest(context, req, res) {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const raw = await readRawBody(req)
    const body = parseBody(raw)
    recordRequest(context.requests, req, url, body)
    if (context.requireAuth && !hasAuthHeader(req.headers)) {
      respondJson(res, 401, { error: 'Authentication required' })
      return
    }
    const fault = context.faults.shift()
    if (fault !== undefined && await applyFault(fault, req, res)) return
    const result = routeRequest(context.state, req.method ?? 'GET', url.pathname, queryObject(url), body)
    respondJson(res, result.status, result.body)
    notifyAfterListPage(context, url)
    notifyAfterRoute(context, url)
  } catch (error) {
    respondError(res, error)
  }
}
/**
 * Start one fake ItsaPlan server.
 *
 * @param {{
 *   setup?: object,
 *   issues?: object[],
 *   initiatives?: object | Map<number, object>,
 *   documents?: object | Map<number, object>,
 *   documentComments?: object | Map<number, object[]>,
 *   activity?: object[],
 *   requireAuth?: boolean,
 *   faults?: object[],
 * }} [options]
 * @returns {Promise<{
 *   url: string, port: number,
 *   requests: object[], requestCount: number,
 *   state: { setup: object | null, issues: object[], initiatives: object, documents: object, documentComments: object, activity: object[] },
 *   queueFault: (fault: object) => void,
 *   setAfterListPage: (hook: ((server: object) => void) | null) => void,
 *   setAfterRoute: (hook: ((server: object, pathname: string) => void) | null) => void,
 *   close: () => Promise<void>,
 * }>}
 */
export async function createFakeItsaPlan(options = {}) {
  const state = buildState(options)
  const requests = []
  const context = {
    state,
    requests,
    faults: [...(options.faults ?? [])],
    requireAuth: options.requireAuth === true,
    afterListPage: null,
    afterRoute: null,
    api: null,
  }
  const server = createServer((req, res) => {
    void handleRequest(context, req, res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  const api = {
    url: `http://127.0.0.1:${String(port)}`,
    port,
    requests,
    get requestCount() {
      return requests.length
    },
    state,
    queueFault(fault) {
      context.faults.push(fault)
    },
    setAfterListPage(hook) {
      context.afterListPage = hook
    },
    setAfterRoute(hook) {
      context.afterRoute = hook
    },
    async close() {
      if (!server.listening) return
      server.close()
      server.closeAllConnections?.()
      await once(server, 'close')
    },
  }
  context.api = api
  return api
}
