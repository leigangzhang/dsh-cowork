/**
 * 用户输入的投递生命周期（R13）。
 *
 * 每一种用户输入（派发给主题的需求、批注与讨论串回复、收件箱回答、计划决定、验收退回、授权决定）
 * 都走同一条状态机：`queued → delivered → answered`，任何未终结的状态都可以落到 `failed`。
 * 失败必须带一个稳定的 `code`，并由本模块判定它是否 `retryable`；超时是一种失败，不是
 * 「还在进行」。
 *
 * 为什么放在文档域：批注是 L5 拥有的那一类输入，而生命周期的规则与界面无关，是一条纯函数
 * 规则。宿主适配（L7）与面板展示（L10）只消费这里的结果，不各自发明状态。
 *
 * 约定：
 *  - `queued` 表示输入已接受、尚未交给目标会话；`delivered` 表示目标会话已接受这次投递；
 *    `answered` 表示收到了回应。`answered` 与 `failed` 是终结状态。
 *  - `answered` 只允许从 `delivered` 进入：没有送达就谈不上被回答。
 *  - `failed` 记录失败码；只有可重试的失败可以经 `retryDelivery` 回到 `queued`，且总尝试次数
 *    不超过 `DELIVERY_MAX_ATTEMPTS`。
 *  - 截止时间在开始时算定（默认 `DELIVERY_TIMEOUT_MS`，调用方可以按输入类别覆盖）。
 *    `expireDelivery` 只把到期的未终结记录转成 `timeout` 失败，不改已终结的记录。
 */

/** 投递记录的状态。`answered` 与 `failed` 是终结状态。 */
export const DELIVERY_STATES = ['queued', 'delivered', 'answered', 'failed'] as const
export type DeliveryState = (typeof DELIVERY_STATES)[number]

/** 失败码：超时、传输、目标不可用、被拒绝、输入不合法、过期。 */
export const DELIVERY_FAILURE_CODES = [
  'timeout',
  'transport',
  'session-unavailable',
  'rejected',
  'invalid-input',
  'expired',
] as const
export type DeliveryFailureCode = (typeof DELIVERY_FAILURE_CODES)[number]

/** 可重试的失败：同类投递再试一次有机会成功。 */
export const RETRYABLE_FAILURE_CODES: ReadonlySet<DeliveryFailureCode> = new Set([
  'timeout',
  'transport',
  'session-unavailable',
])

/** 默认的投递超时；与原派发通道的 10 分钟一致。 */
export const DELIVERY_TIMEOUT_MS = 10 * 60_000

/** 同一条输入最多尝试几次（首次 + 重试）。 */
export const DELIVERY_MAX_ATTEMPTS = 3

/** 一条输入的投递记录；字段全部不可变，转移返回新记录。 */
export interface DeliveryRecord {
  readonly inputId: string
  readonly state: DeliveryState
  /** 1 表示首次投递；重试后递增。 */
  readonly attempts: number
  /** 未终结状态的截止时间。 */
  readonly deadline: string
  /** 只有 `failed` 有值。 */
  readonly failureCode: DeliveryFailureCode | null
  /** 只有 `failed` 有值：这次失败是否允许重试。 */
  readonly retryable: boolean
  readonly createdAt: string
  readonly updatedAt: string
}

export type DeliveryErrorCode = 'invalid_transition' | 'not_retryable' | 'attempts_exhausted'

export class DeliveryError extends Error {
  readonly code: DeliveryErrorCode
  constructor(code: DeliveryErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'DeliveryError'
    this.code = code
  }
}

/** 时间戳统一写成 `Date#toISOString()` 的格式。 */
function iso(at: Date): string {
  return at.toISOString()
}

/** 记录是否已终结。 */
export function isDeliverySettled(record: DeliveryRecord): boolean {
  return record.state === 'answered' || record.state === 'failed'
}

/** 开始一条投递；截止时间 = 开始时间 + 超时。 */
export function beginDelivery(
  inputId: string,
  now: Date,
  timeoutMs: number = DELIVERY_TIMEOUT_MS,
): DeliveryRecord {
  const at = iso(now)
  return {
    inputId,
    state: 'queued',
    attempts: 1,
    deadline: iso(new Date(now.getTime() + timeoutMs)),
    failureCode: null,
    retryable: false,
    createdAt: at,
    updatedAt: at,
  }
}

/** 目标会话已接受这次投递；只有 `queued` 可以进入 `delivered`。 */
export function markDelivered(record: DeliveryRecord, now: Date): DeliveryRecord {
  if (record.state !== 'queued') throw new DeliveryError('invalid_transition', `投递状态是 ${record.state}，不能标记已送达`)
  return { ...record, state: 'delivered', updatedAt: iso(now) }
}

/** 收到回应；只有 `delivered` 可以进入 `answered`。 */
export function markAnswered(record: DeliveryRecord, now: Date): DeliveryRecord {
  if (record.state !== 'delivered') throw new DeliveryError('invalid_transition', `投递状态是 ${record.state}，不能标记已回答`)
  return { ...record, state: 'answered', updatedAt: iso(now) }
}

/** 记录一次失败；终结状态不能被改写。 */
export function failDelivery(record: DeliveryRecord, code: DeliveryFailureCode, now: Date): DeliveryRecord {
  if (isDeliverySettled(record)) throw new DeliveryError('invalid_transition', `投递状态是 ${record.state}，不能再失败`)
  return {
    ...record,
    state: 'failed',
    failureCode: code,
    retryable: RETRYABLE_FAILURE_CODES.has(code),
    updatedAt: iso(now),
  }
}

/**
 * 到截止时间仍未终结的投递转成 `timeout` 失败；未到期或已终结的原样返回。
 * 判断用 `now >= deadline`，所以边界时刻算超时。
 */
export function expireDelivery(record: DeliveryRecord, now: Date): DeliveryRecord {
  if (isDeliverySettled(record) || now.getTime() < Date.parse(record.deadline)) return record
  return failDelivery(record, 'timeout', now)
}

/**
 * 可重试的失败回到 `queued`，尝试次数 +1，并从当前时间重新计算截止时间。
 * 不可重试或已用尽尝试次数时抛错；其他状态调用是非法转移。
 */
export function retryDelivery(
  record: DeliveryRecord,
  now: Date,
  timeoutMs: number = DELIVERY_TIMEOUT_MS,
): DeliveryRecord {
  if (record.state !== 'failed') throw new DeliveryError('invalid_transition', `投递状态是 ${record.state}，只有失败可以重试`)
  if (!record.retryable) throw new DeliveryError('not_retryable', `失败码 ${record.failureCode ?? ''} 不可重试`)
  if (record.attempts >= DELIVERY_MAX_ATTEMPTS) throw new DeliveryError('attempts_exhausted', `已尝试 ${record.attempts} 次`)
  return {
    ...record,
    state: 'queued',
    attempts: record.attempts + 1,
    deadline: iso(new Date(now.getTime() + timeoutMs)),
    failureCode: null,
    retryable: false,
    updatedAt: iso(now),
  }
}
