/**
 * 计划状态机：draft → approved → active ⇄ paused → done；任何非终态都能 cancelled。
 * 状态变化不改 plan.rev（rev 只随补丁和 policy 变化）。
 */
import type { PlanStatus } from './model.js'

export const PLAN_TRANSITIONS: Readonly<Record<PlanStatus, readonly PlanStatus[]>> = Object.freeze({
  draft: ['approved', 'cancelled'],
  approved: ['active', 'cancelled'],
  active: ['paused', 'done', 'cancelled'],
  paused: ['active', 'cancelled'],
  done: [],
  cancelled: [],
})
