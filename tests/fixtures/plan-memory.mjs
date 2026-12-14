/**
 * 内存适配器：原型与单测用。全部状态在进程内，可以丢弃，不迁回 dsh-cowork。
 * 时钟手动推进；ticker 由测试或宿主模拟显式触发。
 */

import { EMPTY_APPROVALS, foldApprovalSignal, pendingApproval, pendingApprovalSince, } from '../../src/domains/plan/approval-tracker.ts'

export class ManualClock {
  #now
  constructor(start = '2026-12-05T00:00:00.000Z') {
    this.#now = Date.parse(start)
  }
  now() {
    return new Date(this.#now).toISOString()
  }
  advance(seconds) {
    this.#now += seconds * 1000
  }
  set(at) {
    this.#now = Date.parse(at)
  }
}

export class MemoryEventLog {
           #events = []
           #listeners = new Set ()

  async append(events) {
    const written = events.map((event, index) => ({ ...event, seq: this.#events.length + index + 1 }))
    this.#events.push(...written)
    for (const event of written) for (const listener of this.#listeners) listener(event)
    return written
  }
  async read(after = 0) {
    return this.#events.filter((event) => event.seq > after)
  }
  async head() {
    return this.#events.length
  }
  subscribe(listener) {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }
}

export class MemoryKvStore {
           #map = new Map ()
  async get (key) {
    return this.#map.get(key)
  }
  async set (key, value) {
    this.#map.set(key, value)
  }
  async delete(key) {
    this.#map.delete(key)
  }
}

export class MemoryPublisher {
           published = []
           #listeners = new Set ()
  publish(projectId, event) {
    this.published.push({ projectId, event })
    for (const listener of this.#listeners) listener(projectId, event)
  }
  subscribe(listener) {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }
}

/** 手动 ticker：`tick()` 一次调用所有已注册回调。 */
export class ManualTicker {
           #callbacks = new Set ()
           scheduled = new Map ()
  #nextId = 1
  every(_seconds, callback) {
    this.#callbacks.add(callback)
    return () => this.#callbacks.delete(callback)
  }
  async tick() {
    for (const callback of this.#callbacks) await callback()
  }
  async scheduleMasterWake(at, prompt) {
    const id = `sched-${this.#nextId++}`
    this.scheduled.set(id, { at, prompt })
    return id
  }
  async cancelMasterWake(scheduleId       )                {
    this.scheduled.delete(scheduleId)
  }
}

/** 会话模拟：只记录投递，不跑模型。测试直接改 `sessions` 模拟运行、空闲与上下文增长。 */
export class MemorySessionHost                        {
           sessions = new Map                          ()
           masterInjected           = []
           masterWakes           = []
  /** P7：每个会话的工具调用记录（测试与 live 演示直接 recordToolCall）。 */
           toolCalls = new Map                              ()
  #approvals                       = EMPTY_APPROVALS
  #nextId = 1

  recordToolCall(sessionId          , call                )       {
    const calls = this.toolCalls.get(sessionId) ?? []
    calls.push(call)
    this.toolCalls.set(sessionId, calls)
  }

  /** P7：宿主审批信号 → pendingApprovalSince（core/approval-tracker.ts）。 */
  approvalSignal(signal               )       {
    this.#approvals = foldApprovalSignal(this.#approvals, signal)
    for (const session of this.sessions.values()) {
      const since = pendingApprovalSince(this.#approvals, session.sessionId)
      const request = pendingApproval(this.#approvals, session.sessionId)
      if (since !== session.pendingApprovalSince || request?.requestId !== session.pendingApproval?.requestId) {
        this.sessions.set(session.sessionId, { ...session, pendingApprovalSince: since, pendingApproval: request })
      }
    }
  }

  /** 1.10.0：记下用户的决定（测试与演示用）。 */
           approvalDecisions                                                                            = []

  async decideApproval(input                                                                        )                   {
    const open = this.#approvals.open.get(input.requestId)
    if (open?.sessionId !== input.sessionId) return false
    this.approvalDecisions.push({ ...input })
    this.approvalSignal({ kind: 'decided', sessionId: input.sessionId, requestId: input.requestId, at: open.at })
    return true
  }

  async recentToolCalls(sessionId          , limit       )                                      {
    const calls = this.toolCalls.get(sessionId) ?? []
    return calls.slice(Math.max(0, calls.length - limit))
  }

  async listSessions()                                      {
    return [...this.sessions.values()]
  }
  async createTopicSession(input                                                  )                     {
    const sessionId = `mem-session-${this.#nextId++}`
    this.sessions.set(sessionId, {
      sessionId,
      topicId: input.topicId,
      running: false,
      archived: false,
      lastEventAt: null,
      contextTokens: 0,
      contextWindow: 1_000_000,
      totalTokens: 0,
      queuedMessageIds: [],
      pendingApprovalSince: null,
      inbox: [{ hostMessageId: `m-${this.#nextId++}`, text: input.seed, mode: 'queue' }],
    })
    return sessionId
  }
  async prompt(input                                                                )                  {
    const session = this.#require(input.sessionId)
    const hostMessageId = `m-${this.#nextId++}`
    session.inbox.push({ hostMessageId, text: input.text, mode: input.mode })
    if (input.mode === 'queue') {
      this.sessions.set(input.sessionId, { ...session, queuedMessageIds: [...session.queuedMessageIds, hostMessageId] })
    }
    return hostMessageId
  }
  async retract(input                                                )                   {
    const session = this.#require(input.sessionId)
    if (!session.queuedMessageIds.includes(input.hostMessageId)) return false
    this.sessions.set(input.sessionId, {
      ...session,
      queuedMessageIds: session.queuedMessageIds.filter((id) => id !== input.hostMessageId),
    })
    return true
  }
  async injectIntoMaster(text       )                {
    this.masterInjected.push(text)
  }
  async wakeMaster(text       )                {
    this.masterWakes.push(text)
  }
  async archiveSession(sessionId          )                {
    const session = this.#require(sessionId)
    this.sessions.set(sessionId, { ...session, archived: true, running: false })
  }
  #require(sessionId          )                {
    const session = this.sessions.get(sessionId)
    if (session === undefined) throw new Error(`未知会话：${sessionId}`)
    return session
  }
}

export function createMemoryPorts(start         )              {
  return {
    clock: new ManualClock(start),
    events: new MemoryEventLog(),
    sessions: new MemorySessionHost(),
    ticker: new ManualTicker(),
    kv: new MemoryKvStore(),
    publisher: new MemoryPublisher(),
  }
}

/** 合并端口的内存模拟（P7）：项目级锁；conflicts 里登记的 head 合并时报冲突，refusals 里登记的回拒绝原因，其余成功，提交号 merge-1、merge-2…。 */
export class MemoryMergeHost                      {
  holder                = null
           conflicts = new Map                             ()
           refusals = new Map                ()
           merged                                                                                     = []

  async acquire(taskId       )                   {
    if (this.holder !== null && this.holder !== taskId) return false
    this.holder = taskId
    return true
  }

  async release(taskId       )                {
    if (this.holder === taskId) this.holder = null
  }

  // fallow-ignore-next-line unused-class-member -- the fixture implements MergeHost and tests call it through the interface; fallow cannot see the cross-.mjs dispatch
  async merge(input                                                   )

    {
    if (this.holder !== input.taskId) throw new Error(`合并前要先拿锁：${input.taskId}`)
    const conflicts = this.conflicts.get(input.head)
    if (conflicts !== undefined) return { ok: false, conflicts }
    const refused = this.refusals.get(input.head)
    if (refused !== undefined) return { ok: false, refused }
    const commit = `merge-${this.merged.length + 1}`
    this.merged.push({ taskId: input.taskId, head: input.head, commit })
    return { ok: true, commit }
  }
}
