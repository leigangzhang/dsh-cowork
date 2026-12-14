/**
 * Shared plumbing for the V0.7 plan/document panel routes.
 *
 * The routes register on the host webserver as one prefix handler (the
 * `PanelRoutes` paths carry `:params`, which the host's exact-Fetch registry
 * cannot express). Every request therefore passes the plugin's same-origin
 * fence, the host's authenticated-request hook, bounded JSON parsing and the
 * shared error envelope here instead of re-implementing them per module.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isLoopbackHost } from './probe-model.js'
import {
  PLAN_PANEL_ERROR_STATUS,
  isPlanPanelErrorCode,
  type PlanPanelErrorCode,
} from './plan-contract.js'
import { MAX_REQUEST_BODY_BYTES } from './api-contract.js'

/** A route failure with a stable code and HTTP status. */
export class PlanApiError extends Error {
  readonly code: PlanPanelErrorCode
  readonly status: number

  constructor(code: PlanPanelErrorCode, message: string, status?: number) {
    super(message)
    this.name = 'PlanApiError'
    this.code = code
    this.status = status ?? PLAN_PANEL_ERROR_STATUS[code]
  }
}

/** The one error envelope every route answers with. */
export interface PlanErrorBody {
  readonly ok: false
  readonly error: {
    readonly code: string
    readonly message: string
  }
}

/** Whether a value is a plain JSON object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Translate one thrown failure into the shared envelope and status. */
export function planErrorResponse(error: unknown): { readonly status: number; readonly body: PlanErrorBody } {
  if (error instanceof PlanApiError) {
    return { status: error.status, body: { ok: false, error: { code: error.code, message: error.message } } }
  }
  const code = (error as { code?: unknown } | null)?.code
  const message = error instanceof Error ? error.message : String(error)
  if (isPlanPanelErrorCode(code)) {
    return { status: PLAN_PANEL_ERROR_STATUS[code], body: { ok: false, error: { code, message } } }
  }
  return { status: 500, body: { ok: false, error: { code: 'internal', message } } }
}

/** Write one JSON response with no-store caching. */
export function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

/** Write one failure envelope. */
export function sendPlanError(response: ServerResponse, error: unknown): void {
  const { status, body } = planErrorResponse(error)
  if (response.headersSent) {
    response.end()
    return
  }
  sendJson(response, status, body)
}

/**
 * Reject a request whose Host is not loopback or whose present Origin does not
 * match the request authority (DNS rebinding and cross-site request guard).
 * The host connection channel authenticates the browser; this repeats the
 * plugin-level fence every panel route has always applied.
 */
export function assertPlanSameOrigin(request: IncomingMessage): void {
  const host = request.headers.host ?? ''
  if (!isLoopbackHost(host)) {
    throw new PlanApiError('request/origin', `request host ${host === '' ? '(missing)' : host} is not a loopback authority`)
  }
  const origin = request.headers.origin
  if (origin === undefined || origin.trim() === '') return
  let originHost: string
  try {
    originHost = new URL(origin).host
  } catch {
    throw new PlanApiError('request/origin', `origin is not a valid URL: ${origin}`)
  }
  if (originHost !== host) {
    throw new PlanApiError('request/origin', `origin ${origin} does not match request host ${host}`)
  }
}

/** Read one bounded JSON object body from a Node request. */
export async function readPlanJsonBody(
  request: IncomingMessage,
  maxBytes: number = MAX_REQUEST_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const contentType = request.headers['content-type']
  if (contentType === undefined) {
    throw new PlanApiError('request/content-type', 'content-type 必须是 application/json')
  }
  const media = contentType.split(';', 1)[0]?.trim().toLowerCase()
  if (media !== 'application/json') {
    throw new PlanApiError('request/content-type', `content-type 必须是 application/json，收到 ${contentType}`)
  }
  const declared = Number(request.headers['content-length'] ?? '')
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new PlanApiError('request/body-too-large', `请求体不能超过 ${maxBytes} 字节`)
  }
  const buffer = await readBodyBytes(request, maxBytes)
  let parsed: unknown
  try {
    parsed = JSON.parse(buffer.toString('utf8'))
  } catch {
    throw new PlanApiError('request/invalid-body', '请求体不是合法 JSON')
  }
  if (!isRecord(parsed)) throw new PlanApiError('request/invalid-body', '请求体必须是 JSON 对象')
  return parsed
}

/** Read raw body bytes with a hard cap; an oversized stream stops early. */
export function readBodyBytes(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const fail = (error: PlanApiError): void => {
      if (settled) return
      settled = true
      request.removeListener('data', onData)
      reject(error)
    }
    const onData = (chunk: Buffer): void => {
      size += chunk.byteLength
      if (size > maxBytes) {
        fail(new PlanApiError('request/body-too-large', `请求体超过 ${maxBytes} 字节`))
        return
      }
      chunks.push(chunk)
    }
    request.on('data', onData)
    request.once('error', (error) => {
      if (settled) return
      settled = true
      reject(error)
    })
    request.once('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks))
    })
  })
}

/** Parse `request.url` and its query against a placeholder authority. */
export function requestUrl(request: IncomingMessage): URL {
  try {
    return new URL(request.url ?? '/', 'http://localhost')
  } catch {
    throw new PlanApiError('request/invalid-query', `请求地址不合法：${request.url ?? ''}`)
  }
}

/** Require one non-empty query parameter. */
export function requireQuery(url: URL, name: string, code: PlanPanelErrorCode = 'request/invalid-query'): string {
  const value = url.searchParams.get(name)
  if (value === null || value.trim() === '') {
    throw new PlanApiError(code, `缺少查询参数 ${name}`)
  }
  return value
}

/** Require one non-empty string field of a JSON body. */
export function requireBodyString(body: Record<string, unknown>, name: string): string {
  const value = body[name]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PlanApiError('request/invalid-body', `缺少字段 ${name}`)
  }
  return value
}

/** Require a non-empty session id field of a JSON body. */
export function requireBodySession(body: Record<string, unknown>): string {
  return requireBodyString(body, 'sessionId')
}

/** Parse an optional non-negative integer query parameter. */
export function optionalNonNegativeInteger(url: URL, name: string): number | undefined {
  const raw = url.searchParams.get(name)
  if (raw === null) return undefined
  if (!/^\d+$/.test(raw)) {
    throw new PlanApiError('request/invalid-query', `${name} 必须是非负整数`)
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) {
    throw new PlanApiError('request/invalid-query', `${name} 超出范围`)
  }
  return value
}

/** Parse an optional positive integer query parameter, bounded when a max is given. */
export function optionalPositiveInteger(url: URL, name: string, max?: number): number | undefined {
  const value = optionalNonNegativeInteger(url, name)
  if (value === undefined) return undefined
  if (value < 1 || (max !== undefined && value > max)) {
    throw new PlanApiError('request/invalid-query', `${name} 必须是 ${max === undefined ? '正整数' : `1 到 ${max} 之间的整数`}`)
  }
  return value
}

/** One matched route's decoded path parameters. */
export type RouteParams = Readonly<Record<string, string>>

/** Decode one `:name` path segment; an empty segment does not match. */
function matchPathParameter(name: string, actual: string): string | null {
  if (actual === '') return null
  let decoded: string
  try {
    decoded = decodeURIComponent(actual)
  } catch {
    throw new PlanApiError('request/invalid-query', `路径参数 ${name} 的编码不合法`)
  }
  if (decoded === '' || decoded.includes('/') || decoded.includes('\\')) {
    throw new PlanApiError('request/invalid-query', `路径参数 ${name} 不合法`)
  }
  return decoded
}

/**
 * Match one `/`-separated pattern with `:name` parameters against a request
 * pathname. Returns null when the shape does not match; malformed percent
 * encoding fails as an invalid query instead of reaching a handler.
 */
export function matchRoutePattern(pattern: string, pathname: string): RouteParams | null {
  const patternSegments = pattern.split('/')
  const pathSegments = pathname.split('/')
  if (patternSegments.length !== pathSegments.length) return null
  const params: Record<string, string> = {}
  for (let index = 0; index < patternSegments.length; index += 1) {
    const expected = patternSegments[index] ?? ''
    const actual = pathSegments[index] ?? ''
    if (!expected.startsWith(':')) {
      if (expected !== actual) return null
      continue
    }
    const value = matchPathParameter(expected.slice(1), actual)
    if (value === null) return null
    params[expected.slice(1)] = value
  }
  return params
}
