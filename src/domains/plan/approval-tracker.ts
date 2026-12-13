/**
 * 审批挂起的数据源（P7，补 P2 的协议缺口）：宿主适配器把 approval/asked、approval/decided 与宿主重启折叠成
 * ObservedSession.pendingApprovalSince。纯函数；规则以 tests/domains/plan/approval-tracker.test.mjs（模块 approval-tracker）为准。
 *
 * foldApprovalSignal(state, signal)：
 * - asked：requestId 未在挂起表里 → 记 { sessionId, at }；已在 → 不变（同一请求重复推送只认第一次）。
 * - decided：从挂起表删掉 requestId；不在表里 → 不变（重启前的请求在重启后才裁决）。
 * - host_restarted：清空挂起表（重启后孤儿 approval/asked 不算挂起，P2 侦察结论）。
 * pendingApprovalSince(state, sessionId)：该会话挂起请求里最早的 at；没有为 null。
 * pendingApproval(state, sessionId)：最早那条挂起请求的 { requestId, tool, command }；asked 没带 tool 时为 null。
 */
import type { ApprovalSignal } from './ports.js'
import type { ApprovalRequest, IsoTime, SessionId } from '../../protocol/index.js'

export interface ApprovalTrackerState {
  readonly open: ReadonlyMap<string, {
    readonly sessionId: SessionId
    readonly at: IsoTime
    readonly tool: string | null
    readonly command: string | null
  }>
}

export const EMPTY_APPROVALS: ApprovalTrackerState = Object.freeze({ open: new Map() })

export function foldApprovalSignal(state: ApprovalTrackerState, signal: ApprovalSignal): ApprovalTrackerState {
  switch (signal.kind) {
    case 'asked': {
      if (state.open.has(signal.requestId)) return state
      const open = new Map(state.open)
      open.set(signal.requestId, {
        sessionId: signal.sessionId,
        at: signal.at,
        tool: signal.tool ?? null,
        command: signal.command ?? null,
      })
      return { open }
    }
    case 'decided': {
      if (!state.open.has(signal.requestId)) return state
      const open = new Map(state.open)
      open.delete(signal.requestId)
      return { open }
    }
    case 'host_restarted':
      return state.open.size === 0 ? state : { open: new Map() }
  }
}

export function pendingApprovalSince(state: ApprovalTrackerState, sessionId: SessionId): IsoTime | null {
  let earliest: IsoTime | null = null
  for (const entry of state.open.values()) {
    if (entry.sessionId !== sessionId) continue
    if (earliest === null || Date.parse(entry.at) < Date.parse(earliest)) earliest = entry.at
  }
  return earliest
}

export function pendingApproval(state: ApprovalTrackerState, sessionId: SessionId): ApprovalRequest | null {
  let found: { requestId: string; at: IsoTime; tool: string | null; command: string | null } | null = null
  for (const [requestId, entry] of state.open) {
    if (entry.sessionId !== sessionId) continue
    if (found === null || Date.parse(entry.at) < Date.parse(found.at)) found = { requestId, ...entry }
  }
  return found === null || found.tool === null ? null : { requestId: found.requestId, tool: found.tool, command: found.command }
}
