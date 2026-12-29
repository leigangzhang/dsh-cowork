// ItsaPlan client: key from ITSAPLAN_API_KEY only, sent only
// as x-api-key; no redirects; bounded responses; errors never include the key.
import { loadMapping } from './mapping.mjs'
import { SYNC_FIELDS } from './sync-rules.mjs'

const DEFAULT_URL = 'http://localhost:3010/'
const DEFAULT_TIMEOUT_MS = 15_000
const MAX_RESPONSE_BYTES = 20 * 1024 * 1024
const MAX_RETRIES = 2
const MAX_RETRY_AFTER_MS = 30_000
const DEFAULT_RETRY_AFTER_MS = 1_000
const DEFAULT_ISSUE_PAGE_SIZE = 500
const MAX_ISSUE_PAGE_SIZE = 500
const DEFAULT_FEED_PAGE_SIZE = 100
const MAX_FEED_PAGE_SIZE = 100
const MAX_INBOX_PAGES = 200
const MAX_INBOX_FEED_ITEMS = 10_000
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

export class ItsaPlanError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'ItsaPlanError'
    this.code = details.code ?? 'itsaplan_error'
    this.status = details.status ?? null
    this.retryAfterMs = details.retryAfterMs ?? null
  }
}

function isRetryable(error) {
  if (!(error instanceof ItsaPlanError)) return false
  if (error.code === 'rate_limit') return true
  if (error.code === 'network' || error.code === 'timeout') return true
  return error.code === 'server'
}

function envBaseUrl(env) {
  return typeof env.ITSAPLAN_URL === 'string' && env.ITSAPLAN_URL !== ''
    ? env.ITSAPLAN_URL
    : DEFAULT_URL
}
function parseBaseUrl(raw) {
  try {
    return new URL(raw)
  } catch {
    throw new ItsaPlanError('ITSAPLAN_URL 不是有效的 URL', { code: 'invalid_url' })
  }
}
function isLocalHostname(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1'
}
function checkBaseScheme(url) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ItsaPlanError('ITSAPLAN_URL 只接受 http 或 https', { code: 'invalid_url' })
  }
  if (url.username !== '' || url.password !== '') {
    throw new ItsaPlanError('ITSAPLAN_URL 不能包含用户名或密码', { code: 'invalid_url' })
  }
  if (url.protocol === 'http:' && !isLocalHostname(url.hostname)) {
    throw new ItsaPlanError('ITSAPLAN_URL 使用 http 时主机必须是 localhost 或 127.0.0.1', { code: 'invalid_url' })
  }
}
function hasQueryOrHash(url, raw) {
  return url.search !== '' || url.hash !== '' || raw.includes('?') || raw.includes('#')
}
function hasPathEscape(url, raw) {
  return raw.includes('\\') || url.pathname.includes('//') || /%2f|%5c/iu.test(url.pathname)
}
function validateBaseUrl(url, raw) {
  checkBaseScheme(url)
  if (hasQueryOrHash(url, raw)) {
    throw new ItsaPlanError('ITSAPLAN_URL 不能包含 query 或 hash', { code: 'invalid_url' })
  }
  if (hasPathEscape(url, raw)) {
    throw new ItsaPlanError('ITSAPLAN_URL 路径不能包含双斜杠、反斜杠或编码斜杠', { code: 'invalid_url' })
  }
}
function baseUrlFromEnv(env) {
  const raw = envBaseUrl(env)
  const url = parseBaseUrl(raw)
  validateBaseUrl(url, raw)
  if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`
  return url
}

function assertRequestUrl(base, url) {
  const basePath = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`
  if (url.origin !== base.origin || !url.pathname.startsWith(basePath) ||
    url.pathname.length <= basePath.length) {
    throw new ItsaPlanError('ItsaPlan 请求 URL 超出校验过的来源或基础路径', { code: 'invalid_request_url' })
  }
  return url
}

function apiKeyFromEnv(env) {
  const key = env.ITSAPLAN_API_KEY
  if (typeof key !== 'string' || key.trim() === '') {
    throw new ItsaPlanError(
      '缺少环境变量 ITSAPLAN_API_KEY；请先加载 ~/.config/dsh-cowork/itsaplan.env（set -a; . ~/.config/dsh-cowork/itsaplan.env; set +a）后重试',
      { code: 'missing_api_key' },
    )
  }
  return key
}

function requestUrl(base, path, query) {
  const url = new URL(path.replace(/^\/+/u, ''), base)
  for (const [name, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null || value === '') continue
    url.searchParams.set(name, String(value))
  }
  return url
}

function retryAfterMs(value, now) {
  if (typeof value !== 'string' || value.trim() === '') return DEFAULT_RETRY_AFTER_MS
  const trimmed = value.trim()
  let ms
  if (/^\d+$/u.test(trimmed)) {
    ms = Number(trimmed) * 1000
  } else {
    const parsed = Date.parse(trimmed)
    if (!Number.isFinite(parsed)) return DEFAULT_RETRY_AFTER_MS
    ms = parsed - now().getTime()
  }
  return Math.max(0, Math.min(MAX_RETRY_AFTER_MS, ms))
}

function timeoutError(path) {
  return new ItsaPlanError(`请求 ItsaPlan 超时（${path}）`, { code: 'timeout' })
}

async function readLimited(response, maxBytes, path) {
  if (response.body === null) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    const chunk = Buffer.from(value)
    total += chunk.length
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      throw new ItsaPlanError(`ItsaPlan 响应超过 ${String(maxBytes)} 字节（${path}）`, { code: 'too_large' })
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function parseJsonResponse(buffer, path) {
  let parsed
  try {
    parsed = JSON.parse(buffer.toString('utf8'))
  } catch {
    throw new ItsaPlanError(`ItsaPlan 返回了无效 JSON（${path}）`, { code: 'bad_json' })
  }
  return parsed
}

async function cancelResponse(response) {
  if (response.body === null) return
  await response.body.cancel().catch(() => {})
}

function statusError(response, path, now) {
  const status = response.status
  if (status === 401 || status === 403) {
    return new ItsaPlanError(`ItsaPlan 认证失败（HTTP ${String(status)}，${path}）`, { code: 'auth', status })
  }
  if (status === 429) {
    return new ItsaPlanError(`ItsaPlan 请求过于频繁（HTTP 429，${path}）`, {
      code: 'rate_limit',
      status,
      retryAfterMs: retryAfterMs(response.headers.get('retry-after'), now),
    })
  }
  if (status >= 500) {
    return new ItsaPlanError(`ItsaPlan 服务错误（HTTP ${String(status)}，${path}）`, { code: 'server', status })
  }
  return new ItsaPlanError(`ItsaPlan 请求失败（HTTP ${String(status)}，${path}）`, { code: 'http', status })
}

function redirectError(status, path) {
  return new ItsaPlanError(`ItsaPlan 返回重定向（HTTP ${String(status)}，${path}），已拒绝跟随`, { code: 'redirect', status })
}

function syncMapping({ ok, value: mapping }, issueId, field, value) {
  if (!ok || !SYNC_FIELDS.includes(field) || !Number.isSafeInteger(issueId) || issueId < 1 ||
      typeof value !== 'string' || value === '') {
    throw new ItsaPlanError('同步字段或目标无效', { code: 'invalid_argument' })
  }
  return mapping
}

function syncRequest(board, issueId, field, value) {
  const mapping = syncMapping(board, issueId, field, value)
  const path = `/issues/${issueId}`
  if (field === 'column') {
    const column = Object.values(mapping.columns).find(({ id }) => String(id) === value)
    if (!column) throw new ItsaPlanError('同步列无效', { code: 'invalid_argument' })
    return { path, method: 'PATCH', body: { columnId: column.id } }
  }
  if (field === 'startDate' || field === 'dueDate') return { path, method: 'PATCH', body: { [field]: value } }
  return { path: `${path}/fields/${mapping.fields[field]}`, method: 'PUT', body: { value } }
}

async function readResponse(response, path, context, signal, write) {
  if (REDIRECT_STATUSES.has(response.status) || response.type === 'opaqueredirect') {
    await cancelResponse(response)
    throw redirectError(response.status, path)
  }
  if (!response.ok) {
    await cancelResponse(response)
    throw statusError(response, path, context.now)
  }
  const bytes = await readLimited(response, context.maxResponseBytes, path)
  if (signal.aborted) throw timeoutError(path)
  if (!write) return parseJsonResponse(bytes, path)
}

function refused(write, error) {
  return Boolean(write) && ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(error.cause?.code)
}

async function fetchOnce(url, path, context, write) {
  assertRequestUrl(context.baseUrl, url)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), context.timeoutMs)
  let sent = false
  try {
    const headers = { accept: 'application/json', 'x-api-key': context.apiKey }
    if (write) headers['content-type'] = 'application/json'
    const response = await context.fetchImpl(url, {
      method: write?.method ?? 'GET',
      headers,
      body: write && JSON.stringify(write.body),
      redirect: 'manual',
      signal: controller.signal,
    })
    sent = true
    return await readResponse(response, path, context, controller.signal, write)
  } catch (error) {
    if (error instanceof ItsaPlanError) throw error
    if (controller.signal.aborted) throw timeoutError(path)
    const failure = new ItsaPlanError(`连接 ItsaPlan 失败（${path}）`, { code: 'network' })
    failure.notSent = !sent && refused(write, error)
    throw failure
  } finally {
    clearTimeout(timer)
  }
}

function waitForRetry(error, sleep) {
  return sleep(error.retryAfterMs ?? 0)
}

async function getJson(path, query, context) {
  context.beforeRead?.()
  const url = requestUrl(context.baseUrl, path, query)
  let attempt = 0
  for (;;) {
    try {
      return await fetchOnce(url, path, context)
    } catch (error) {
      if (context.singleAttempt || !isRetryable(error) || attempt >= MAX_RETRIES) throw error
      if (error.code === 'rate_limit') await waitForRetry(error, context.sleep)
      attempt += 1
    }
  }
}

function checkProjectKey(projectKey) {
  if (typeof projectKey !== 'string' || projectKey.trim() === '') {
    throw new ItsaPlanError('ItsaPlan 项目 KEY 不能为空', { code: 'invalid_argument' })
  }
  return encodeURIComponent(projectKey)
}

function checkId(id, label) {
  if ((typeof id !== 'number' || !Number.isFinite(id)) && (typeof id !== 'string' || id === '')) {
    throw new ItsaPlanError(`ItsaPlan ${label} id 无效`, { code: 'invalid_argument' })
  }
  return encodeURIComponent(String(id))
}

function queryWithoutEmpty(filters) {
  const query = {}
  for (const [name, value] of Object.entries(filters)) {
    if (value === undefined || value === null || value === '') continue
    query[name] = value
  }
  return query
}

function issueCursorId(page, path) {
  const last = page[page.length - 1]
  const id = last?.id
  if (!Number.isSafeInteger(id) || id < 0) {
    throw new ItsaPlanError(`ItsaPlan ${path} 分页缺少有效的 issue id`, { code: 'protocol' })
  }
  return id
}

function assertAdvancingCursor(previous, next, label) {
  if (next > previous) return
  if (next === previous) {
    throw new ItsaPlanError(`ItsaPlan ${label} 游标重复：${String(next)}`, { code: 'pagination_cursor' })
  }
  throw new ItsaPlanError(`ItsaPlan ${label} 游标没有前进：${String(previous)} → ${String(next)}`, { code: 'pagination_cursor' })
}

function issuePageSize(value) {
  if (!Number.isInteger(value) || value < 1) return DEFAULT_ISSUE_PAGE_SIZE
  return Math.min(value, MAX_ISSUE_PAGE_SIZE)
}

function feedPageSize(value) {
  if (!Number.isInteger(value) || value < 1) return DEFAULT_FEED_PAGE_SIZE
  return Math.min(value, MAX_FEED_PAGE_SIZE)
}

async function listIssues(projectKey, filters, context) {
  const project = checkProjectKey(projectKey)
  const limit = issuePageSize(context.issuePageSize)
  const issued = []
  let cursor = null
  let pages = 0
  for (;;) {
    checkPageBudget(context, ++pages)
    const query = queryWithoutEmpty({ ...filters, limit, ...(cursor === null ? {} : { startingAfter: cursor }) })
    const page = await getJson(`/projects/${project}/issues`, query, context)
    if (!Array.isArray(page)) {
      throw new ItsaPlanError('ItsaPlan issue 列表不是数组', { code: 'protocol' })
    }
    if (page.length === 0) break
    checkPageBudget(context, pages, page.length, limit)
    issued.push(...page)
    if (page.length < limit) break
    const next = issueCursorId(page, '/projects/:projectKey/issues')
    if (cursor !== null) assertAdvancingCursor(cursor, next, 'issue 列表')
    cursor = next
  }
  return issued
}

const CURSOR_TIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?)$/u
function cursorOffsetSeconds(zone) {
  if (zone === 'Z') return 0
  const digits = zone.slice(1).replace(':', '')
  const hours = Number(digits.slice(0, 2))
  const minutes = digits.length > 2 ? Number(digits.slice(2, 4)) : 0
  if (hours > 23 || minutes > 59) return null
  return (zone[0] === '+' ? 1 : -1) * (hours * 3600 + minutes * 60)
}
function utcPartsProbe(parts) {
  const probe = new Date(0)
  probe.setUTCFullYear(parts[0], parts[1] - 1, parts[2])
  probe.setUTCHours(parts[3], parts[4], parts[5], 0)
  return probe
}
function utcPartsMatch(probe, parts) {
  const actual = [
    probe.getUTCFullYear(), probe.getUTCMonth() + 1, probe.getUTCDate(),
    probe.getUTCHours(), probe.getUTCMinutes(), probe.getUTCSeconds(),
  ]
  return actual.every((value, index) => value === parts[index])
}
function parseCursorTime(value) {
  const match = typeof value === 'string' ? CURSOR_TIME_PATTERN.exec(value) : null
  if (match === null) return null
  const parts = match.slice(1, 7).map(Number)
  const offset = cursorOffsetSeconds(match[8])
  if (offset === null) return null
  const probe = utcPartsProbe(parts)
  if (!utcPartsMatch(probe, parts)) return null
  return {
    seconds: Math.floor(probe.getTime() / 1000) - offset,
    fraction: (match[7] ?? '').replace(/0+$/u, ''),
  }
}
function compareCursorTime(left, right) {
  if (left.seconds !== right.seconds) return left.seconds - right.seconds
  if (left.fraction === right.fraction) return 0
  return left.fraction < right.fraction ? -1 : 1
}
function parseFeedCursor(cursor) {
  if (typeof cursor !== 'object' || cursor === null || Array.isArray(cursor) ||
    typeof cursor.ts !== 'string' || !Number.isSafeInteger(cursor.id) || cursor.id < 0) {
    throw new ItsaPlanError('ItsaPlan 活动记录 nextCursor 格式无效', { code: 'protocol' })
  }
  const time = parseCursorTime(cursor.ts)
  if (time === null) {
    throw new ItsaPlanError('ItsaPlan 活动记录 nextCursor 时间无效', { code: 'protocol' })
  }
  return {
    key: `${String(time.seconds)}:${time.fraction}|${String(cursor.id)}`,
    time,
    id: cursor.id,
    cursor,
  }
}

function assertAdvancingFeedCursor(previous, next, direction = 1) {
  const parsed = parseFeedCursor(next)
  if (previous === null) return parsed
  if (parsed.key === previous.key) {
    throw new ItsaPlanError('ItsaPlan 活动记录游标重复，拒绝继续分页', { code: 'pagination_cursor' })
  }
  const order = compareCursorTime(parsed.time, previous.time)
  if (order * direction < 0 || (order === 0 && (parsed.id - previous.id) * direction <= 0)) {
    throw new ItsaPlanError('ItsaPlan 活动记录游标没有前进，拒绝继续分页', { code: 'pagination_cursor' })
  }
  return parsed
}

function feedPageQuery(cursor, limit) {
  return {
    order: 'asc',
    limit,
    ...(cursor === null ? {} : { cursor: JSON.stringify(cursor) }),
  }
}

function checkPageBudget(context, pages, length = 0, limit = 0) {
  if (context.inbox && (pages > MAX_INBOX_PAGES || length > limit)) throw incompletePage()
}

function incompletePage() {
  return new ItsaPlanError('ItsaPlan 分页不完整', { code: 'protocol' })
}

// Issue pages append replies after the top-level cursor anchor. Initiative pages
// are flat and run newest first. Cursor timestamps retain sub-millisecond digits.
function checkFeedPage(page, limit, initiative, previous) {
  const roots = initiative ? page.items : page.items.filter((item) => item?.replyToId === null)
  if (roots.length > limit || (previous && roots.length === 0)) throw incompletePage()
  checkFeedOrder(roots, previous, initiative ? -1 : 1)
  // Only explicit null ends a page. Missing or malformed cursors fail anchor validation.
  if (page.nextCursor !== null) checkFeedAnchor(page.nextCursor, roots, limit)
}

function checkFeedOrder(roots, previous, direction) {
  let last = previous
  for (const item of roots) {
    last = assertAdvancingFeedCursor(last, { ts: item?.createdAt, id: item?.id }, direction)
  }
}

function checkFeedAnchor(cursor, roots, limit) {
  if (roots.length !== limit || cursor?.id !== roots.at(-1).id) throw incompletePage()
  const parsed = parseFeedCursor(cursor)
  const stamp = parseCursorTime(roots.at(-1).createdAt)
  if (parsed.time.seconds !== stamp.seconds || parsed.time.fraction.slice(0, 3).padEnd(3, '0') !== stamp.fraction.slice(0, 3).padEnd(3, '0')) {
    throw incompletePage()
  }
}

async function fetchFeedPage(path, query, context) {
  const page = await getJson(path, query, context)
  if (page === null || typeof page !== 'object' || Array.isArray(page) || !Array.isArray(page.items)) {
    throw new ItsaPlanError('ItsaPlan 活动记录响应格式无效', { code: 'protocol' })
  }
  return page
}

async function listFeed(path, context, initiative = false) {
  const limit = feedPageSize(context.feedPageSize)
  const items = []
  let previous = null
  let cursor = null
  let pages = 0
  for (;;) {
    checkPageBudget(context, ++pages)
    const query = feedPageQuery(cursor, limit)
    if (initiative) delete query.order
    const page = await fetchFeedPage(path, query, context)
    if (context.inbox) checkFeedPage(page, limit, initiative, previous)
    checkPageBudget(context, pages, items.length + page.items.length, MAX_INBOX_FEED_ITEMS)
    items.push(...page.items)
    if (page.nextCursor === null || page.nextCursor === undefined) break
    const next = assertAdvancingFeedCursor(previous, page.nextCursor, initiative ? -1 : 1)
    previous = next
    cursor = next.cursor
  }
  return items
}

/** Build one client; options are injectable for tests, env is read once. */
export { assertRequestUrl }
export function prepareSyncClient(options) {
  const board = loadMapping()
  return { mapping: structuredClone(board), connect: (beforeRead) => createClient({ ...options, beforeRead, singleAttempt: true }, board) }
}

export function createItsaPlanClient(options = {}) {
  return createClient(options)
}

function createClient(options, board) {
  const env = options.env ?? process.env
  const mapping = () => board ??= loadMapping()
  const context = {
    inbox: options.inbox === true,
    beforeRead: options.beforeRead,
    singleAttempt: options.singleAttempt,
    baseUrl: baseUrlFromEnv(env),
    apiKey: apiKeyFromEnv(env),
    fetchImpl: options.fetchImpl ?? fetch,
    sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    now: options.now ?? (() => new Date()),
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxResponseBytes: options.maxResponseBytes ?? MAX_RESPONSE_BYTES,
    issuePageSize: options.issuePageSize,
    feedPageSize: options.feedPageSize,
  }
  return {
    writeSyncField(issueId, field, value) {
      const write = syncRequest(mapping(), issueId, field, value)
      return fetchOnce(requestUrl(context.baseUrl, write.path), write.path, context, write)
    },
    getCurrentUser() {
      return getJson('/me', {}, context)
    },
    getInitiativeFeed(initiativeId) {
      return listFeed(`/initiatives/${checkId(initiativeId, 'initiative')}/feed`, context, true)
    },
    getProject(projectKey) {
      return getJson(`/projects/${checkProjectKey(projectKey)}`, {}, context)
    },
    listIssues(projectKey, filters = {}) {
      return listIssues(projectKey, filters, context)
    },
    getIssue(issueId) {
      return getJson(`/issues/${checkId(issueId, 'issue')}`, {}, context)
    },
    getIssueFeed(issueId) {
      return listFeed(`/issues/${checkId(issueId, 'issue')}/feed`, context)
    },
    getDocument(documentId) {
      return getJson(`/documents/${checkId(documentId, 'document')}`, {}, context)
    },
    listDocumentComments(documentId) {
      return getJson(`/documents/${checkId(documentId, 'document')}/comments`, {}, context)
    },
    getInitiative(initiativeId) {
      return getJson(`/initiatives/${checkId(initiativeId, 'initiative')}`, {}, context)
    },
  }
}
