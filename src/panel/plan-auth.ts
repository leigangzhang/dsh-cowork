/**
 * Host-authenticated session → project membership for the V0.7 panel routes.
 *
 * The host connection service authenticates the browser (cookie/launch token)
 * before our handler runs; the `sessionId` a request carries is only a project
 * locator. It must name a live host session whose working directory sits inside
 * the configured project repository: the master, a plan topic session (its
 * clone lives under `.dsh-cowork/topics/`) or another session opened in the
 * same project. A session from another project, an unknown id or a session
 * without a working directory is refused before any state is read or written.
 */
import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { PlanApiError } from './plan-route-kit.js'

/** The one host session-list row shape this module reads. */
export interface PlanSessionRow {
  readonly sessionId: string
  readonly cwd?: string
}

/** The session listing the host exposes, in either of its two documented shapes. */
export type PlanSessionListing =
  | { readonly items?: readonly PlanSessionRow[] }
  | readonly PlanSessionRow[]

/** Options for the membership resolver. */
export interface PlanMemberAuthOptions {
  readonly repoPath: string
  readonly listSessions: () => Promise<PlanSessionListing>
  /** Bound on the host listing call; production uses the route default. */
  readonly listSessionsTimeoutMs?: number
}

/** Default bound for the session metadata read, matching the existing panel API. */
export const PLAN_SESSION_LIST_TIMEOUT_MS = 30_000

/** Resolve one session id against the project; throws a stable route error on refusal. */
export interface PlanMemberAuth {
  assertMember(sessionId: string): Promise<{ readonly sessionId: string; readonly cwd: string }>
}

/** Canonical path when it exists, otherwise the resolved spelling. */
function canonicalPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/** Whether `cwd` equals or sits inside `root`. */
function isWithinProject(root: string, cwd: string): boolean {
  const rel = relative(canonicalPath(root), canonicalPath(cwd))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${'/'}`) && !isAbsolute(rel))
}

/** Read the session listing with a bounded wait; a hung host becomes a named timeout. */
async function listSessionsBounded(
  listSessions: () => Promise<PlanSessionListing>,
  timeoutMs: number,
): Promise<readonly PlanSessionRow[]> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await Promise.race([
      listSessions(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new PlanApiError('session/list-timeout', `宿主会话列表在 ${timeoutMs} 毫秒内没有响应`))
        }, timeoutMs)
        timer.unref?.()
      }),
    ])
    if (Array.isArray(result)) return result as readonly PlanSessionRow[]
    return (result as { readonly items?: readonly PlanSessionRow[] }).items ?? []
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Build the project membership check over the host session listing. */
export function createPlanMemberAuth(options: PlanMemberAuthOptions): PlanMemberAuth {
  const timeoutMs = options.listSessionsTimeoutMs ?? PLAN_SESSION_LIST_TIMEOUT_MS
  return {
    async assertMember(sessionId: string): Promise<{ readonly sessionId: string; readonly cwd: string }> {
      if (sessionId.trim() === '') {
        throw new PlanApiError('request/session-required', '缺少 sessionId')
      }
      const rows = await listSessionsBounded(options.listSessions, timeoutMs)
      const row = rows.find((item) => item.sessionId === sessionId)
      if (row === undefined) {
        throw new PlanApiError('session/unknown', `未知会话：${sessionId}`)
      }
      if (row.cwd === undefined || row.cwd.trim() === '') {
        throw new PlanApiError('session/cwd-unavailable', `会话没有工作目录：${sessionId}`)
      }
      if (!isWithinProject(options.repoPath, row.cwd)) {
        throw new PlanApiError('project/not-member', `会话 ${sessionId} 不属于本项目：${row.cwd}`)
      }
      return { sessionId, cwd: row.cwd }
    },
  }
}
