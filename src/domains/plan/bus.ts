/**
 * 消息总线：会话之间所有消息的通道。插件先消费，只有需要决定的消息才写成收件箱条目。纯函数；
 * 规则以 tests/domains/plan/bus.test.mjs 为准（P2）。
 *
 * 唤醒策略：urgent 立即投递；其余需要唤醒的在 WAKE_BATCH_WINDOW_SECONDS 窗口内合批；不唤醒的 normal 及以上
 * 经 agent.inject 静默并入 master 下一回合（best-effort，丢失由下一次摘要兜底）；low 只记账、并入周期摘要。
 * 每批 ≤ WAKE_BATCH_MAX 条。幂等：投递键 = msgId + 目标会话。
 *
 * 一、classifyMessage(message, context)：
 *  1. 发给主题（to.role = topic）：
 *     - 下行 kind → deliver；mode：steer、cancel、status-query 用 steer（插队到当前回合），assign、answer 用 queue。
 *     - 上行 kind → 抛 BusError('topic_to_topic')：主题之间不互发消息（主文档已定）。
 *  2. 发给插件（to.role = plugin）→ record。
 *  3. 发给 master：
 *     - 下行 kind → record（不该出现，只记账）。
 *     - 上行 kind 按下表；表里「唤醒」的时机 = priority 为 urgent 时 'now'，否则 'window'；
 *       「静默」= priority 为 low 时 record，否则 inject。
 *
 * | kind           | 处置                                                                 |
 * |----------------|----------------------------------------------------------------------|
 * | progress       | record（调度器更新进度账本，并入摘要）                               |
 * | done           | highRiskMerge → inbox merge-high-risk + 唤醒；否则 crossTopicConflict → 唤醒（wake）；否则静默 |
 * | question       | 唤醒（wake），master 回答                                            |
 * | blocker        | inbox blocker，wake = 'none'：用户在收件箱里回复，不唤醒 master（P1 ee194f02 已定：审批挂起只进收件箱） |
 * | conflict       | 唤醒（wake），master 二选一：排序或集成任务                          |
 * | replan-request | autonomy = auto → 静默（规划器自动批准）；否则唤醒（wake）           |
 *
 * 二、takeWakeBatch(pending, now)：从待唤醒队列里取出这一批。
 *  1. 去重：dedupeKey 相同（非 null）的只保留 createdAt 最晚的一条（相同时保留输入里靠后的），
 *     其余按输入顺序放进 superseded。
 *  2. 余下的排序：priority 高的在前（urgent > high > normal > low），再按 createdAt 早的在前，再按输入顺序。
 *  3. 到期 = 余下的里有 wake 为 'now' 的，或最早的 createdAt ≤ now − WAKE_BATCH_WINDOW_SECONDS。
 *     到期时 send = 排序后的前 WAKE_BATCH_MAX 条；否则 send 为空。
 *  4. nextDueAt：余下没发出的为空 → null；本次发了且还有剩 → now（下一 tick 继续发）；
 *     本次没发 → 余下最早的 createdAt + WAKE_BATCH_WINDOW_SECONDS。时间都写成 Date#toISOString() 的格式。
 */
import {
  DOWNLINK_KINDS,
  UPLINK_KINDS,
  type Autonomy,
  type DownlinkKind,
  type InboxKind,
  type IsoTime,
  type Message,
  type MessageId,
  type MessageKind,
  type MessagePriority,
  type UplinkKind,
} from '../../protocol/index.js'
import { BusError } from './errors.js'

const WAKE_BATCH_WINDOW_SECONDS = 60
const WAKE_BATCH_MAX = 5

export interface BusContext {
  readonly autonomy: Autonomy
  /** done 上报是否涉及高敏感合并。 */
  readonly highRiskMerge: boolean
  /** done 上报是否与其他主题的写集合冲突。 */
  readonly crossTopicConflict: boolean
}

export type WakeTiming = 'now' | 'window'

export type BusDisposition =
  | { readonly kind: 'record' }
  | { readonly kind: 'inject' }
  | { readonly kind: 'wake'; readonly batch: WakeTiming }
  | { readonly kind: 'inbox'; readonly inboxKind: InboxKind; readonly wake: WakeTiming | 'none' }
  | { readonly kind: 'deliver'; readonly mode: 'queue' | 'steer' }

const PRIORITY_RANK: Readonly<Record<MessagePriority, number>> = { low: 0, normal: 1, high: 2, urgent: 3 }

/** 下行里插队的 kind：插队到当前回合；其余（assign、answer）排队。 */
const STEER_DOWNLINK: ReadonlySet<DownlinkKind> = new Set(['steer', 'cancel', 'status-query'])

function isDownlink(kind: MessageKind): kind is DownlinkKind {
  return (DOWNLINK_KINDS as readonly string[]).includes(kind)
}

function isUplink(kind: MessageKind): kind is UplinkKind {
  return (UPLINK_KINDS as readonly string[]).includes(kind)
}

/** 唤醒时机：urgent 立即，其余在窗口内合批。 */
function wakeTiming(priority: MessagePriority): WakeTiming {
  return priority === 'urgent' ? 'now' : 'window'
}

/** 静默处置：low 只记账，其余经 inject 并入 master 下一回合。 */
function silentDisposition(priority: MessagePriority): BusDisposition {
  return priority === 'low' ? { kind: 'record' } : { kind: 'inject' }
}

export function classifyMessage(message: Message, context: BusContext): BusDisposition {
  if (message.to.role === 'topic') {
    if (!isDownlink(message.kind)) {
      // 主题之间不互发消息（主文档已定）。
      throw new BusError('topic_to_topic', `主题之间不互发消息：${message.from.role} → ${message.to.topicId}`)
    }
    return { kind: 'deliver', mode: STEER_DOWNLINK.has(message.kind) ? 'steer' : 'queue' }
  }

  if (message.to.role === 'plugin') return { kind: 'record' }

  // 发给 master：下行 kind 不该出现，只记账。
  if (!isUplink(message.kind)) return { kind: 'record' }

  switch (message.kind) {
    case 'progress':
      return { kind: 'record' }
    case 'done':
      if (context.highRiskMerge) {
        return { kind: 'inbox', inboxKind: 'merge-high-risk', wake: wakeTiming(message.priority) }
      }
      if (context.crossTopicConflict) return { kind: 'wake', batch: wakeTiming(message.priority) }
      return silentDisposition(message.priority)
    case 'question':
      return { kind: 'wake', batch: wakeTiming(message.priority) }
    case 'blocker':
      // 用户在收件箱里回复，不唤醒 master（P1 ee194f02 已定）。
      return { kind: 'inbox', inboxKind: 'blocker', wake: 'none' }
    case 'conflict':
      return { kind: 'wake', batch: wakeTiming(message.priority) }
    case 'replan-request':
      // auto 下由规划器自动批准，不需要 master。
      return context.autonomy === 'auto' ? silentDisposition(message.priority) : { kind: 'wake', batch: wakeTiming(message.priority) }
  }
}

/** 待唤醒队列里的一条：classifyMessage 判为唤醒（wake，或 inbox 且 wake ≠ none）的消息。 */
export interface PendingWake {
  readonly msgId: MessageId
  readonly priority: MessagePriority
  readonly dedupeKey: string | null
  readonly createdAt: IsoTime
  readonly wake: WakeTiming
}

export interface WakeBatch {
  /** 本批唤醒 master 时带上的消息，按排序。 */
  readonly send: readonly MessageId[]
  /** 被同 dedupeKey 的更新消息取代、不再发送的。 */
  readonly superseded: readonly MessageId[]
  /** 下一次需要检查的时间；队列空时为 null。 */
  readonly nextDueAt: IsoTime | null
}

function dedupePending(pending: readonly PendingWake[]): { survivors: PendingWake[]; superseded: MessageId[] } {
  // 同一 dedupeKey 只留 createdAt 最晚的一条，相同时留输入里靠后的。
  const latestByKey = new Map<string, PendingWake>()
  for (const item of pending) {
    if (item.dedupeKey === null) continue
    const current = latestByKey.get(item.dedupeKey)
    if (current === undefined || Date.parse(item.createdAt) >= Date.parse(current.createdAt)) {
      latestByKey.set(item.dedupeKey, item)
    }
  }
  const survivors = pending.filter(
    (item) => item.dedupeKey === null || latestByKey.get(item.dedupeKey) === item,
  )
  const survivorSet = new Set(survivors)
  const superseded = pending.filter((item) => !survivorSet.has(item)).map((item) => item.msgId)
  return { survivors, superseded }
}

function orderSurvivors(survivors: readonly PendingWake[]): PendingWake[] {
  // 优先级高的在前，再按 createdAt，再按输入顺序。
  return survivors
    .map((item, index) => ({ item, index }))
    .sort(
      (a, b) =>
        PRIORITY_RANK[b.item.priority] - PRIORITY_RANK[a.item.priority] ||
        Date.parse(a.item.createdAt) - Date.parse(b.item.createdAt) ||
        a.index - b.index,
    )
    .map(({ item }) => item)
}

function nextDueAtFor(remaining: readonly PendingWake[], sent: readonly PendingWake[], now: IsoTime): IsoTime | null {
  if (remaining.length === 0) return null
  if (sent.length > 0) return new Date(now).toISOString()
  const earliestRemaining = mostRecentCreatedAt(remaining, 'earliest')
  if (earliestRemaining === null) return null
  return new Date(Date.parse(earliestRemaining) + WAKE_BATCH_WINDOW_SECONDS * 1000).toISOString()
}

export function takeWakeBatch(pending: readonly PendingWake[], now: IsoTime): WakeBatch {
  const { survivors, superseded } = dedupePending(pending)
  const ordered = orderSurvivors(survivors)

  // 有要立即唤醒的，或最早一条已在窗口外。
  const earliestAt = mostRecentCreatedAt(ordered, 'earliest')
  const due =
    ordered.some((item) => item.wake === 'now') ||
    (earliestAt !== null && Date.parse(earliestAt) <= Date.parse(now) - WAKE_BATCH_WINDOW_SECONDS * 1000)
  const sent = due ? ordered.slice(0, WAKE_BATCH_MAX) : []
  const remaining = due ? ordered.slice(WAKE_BATCH_MAX) : ordered

  return { send: sent.map((item) => item.msgId), superseded, nextDueAt: nextDueAtFor(remaining, sent, now) }
}

/** 取最早或最晚的 createdAt。 */
function mostRecentCreatedAt(items: readonly PendingWake[], which: 'earliest' | 'latest'): IsoTime | null {
  let picked: IsoTime | null = null
  for (const item of items) {
    if (picked === null) {
      picked = item.createdAt
      continue
    }
    const diff = Date.parse(item.createdAt) - Date.parse(picked)
    if (which === 'earliest' ? diff < 0 : diff > 0) picked = item.createdAt
  }
  return picked
}

/** 投递键：同一消息对同一会话只投一次。 */
export function deliveryKey(msgId: MessageId, sessionId: string): string {
  return `${msgId}@${sessionId}`
}
