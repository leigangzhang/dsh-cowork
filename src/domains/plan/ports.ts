/** 宿主相关能力全部走这些接口；核心代码只依赖端口，不依赖宿主。 */
import type {
  ApprovalDecision,
  ApprovalRequest,
  DomainEvent,
  Feature,
  IsoTime,
  NewDomainEvent,
  PanelStreamEvent,
  ProjectId,
  RepoPath,
  SessionId,
  Task,
  TaskId,
  TopicId,
  TopicProfile,
  TopicRuntime,
} from '../../protocol/index.js'

/** 时钟端口：核心代码不直接读系统时间，测试用注入时钟，不用 sleep。 */
export interface Clock {
  /** 当前时间（ISO 8601 UTC）。 */
  now(): IsoTime
}

/**
 * 事件日志端口：只追加。宿主适配器落到 `.dsh-cowork/events.jsonl`（或 R2 事件日志），
 * 内存适配器放在数组里。
 */
export interface EventLog {
  /** 追加一批事件，原子地分配连续的 seq 并返回带 seq 的事件。 */
  append(events: readonly NewDomainEvent[]): Promise<readonly DomainEvent[]>
  /** 读出 seq 大于 `after` 的事件，按 seq 升序。 */
  read(after?: number): Promise<readonly DomainEvent[]>
  /** 当前最大 seq；空日志为 0。 */
  head(): Promise<number>
  /** 订阅新事件；返回取消订阅函数。 */
  subscribe(listener: (event: DomainEvent) => void): () => void
}

/**
 * 键值存储端口：定时器表、项目默认运行参数等小状态（宿主 storageDomain）。
 * 业务事实走 EventLog，不走这里。
 */
export interface KvStore {
  get<T>(key: string): Promise<T | undefined>
  set<T>(key: string, value: T): Promise<void>
  delete(key: string): Promise<void>
}

/** 面板推送端口：把 SSE 事件推给订阅了某个项目的面板。 */
export interface PanelPublisher {
  publish(projectId: ProjectId, event: PanelStreamEvent): void
}

/**
 * 周期回调端口：看门狗 tick 用宿主 ctx.interval（不持久，进程重启后由定时器表重新注册），
 * 需要 master 判断的计划定时用宿主 schedule。
 */
export interface Ticker {
  /** 每 `seconds` 秒调用一次；返回注销函数（由插件 disposer 调用）。 */
  every(seconds: number, callback: () => void | Promise<void>): () => void
  /** 在 `at` 唤醒 master 并附上 `prompt`；返回宿主侧的 schedule id。 */
  scheduleMasterWake(at: IsoTime, prompt: string): Promise<string>
  cancelMasterWake(scheduleId: string): Promise<void>
}

/**
 * 会话宿主端口：路由器投递、看门狗观察、消息总线唤醒都经这里，核心代码不碰宿主 API。
 *
 * 宿主适配器对应 DSH 的 sessionController / session/list / prompt(queue|steer) /
 * session/updateQueue / agent.inject；原型适配器可以内存模拟，或经调试端口连真实 DSH。
 */
/** session/list 里一行的观察值。 */
export interface ObservedSession {
  readonly sessionId: SessionId
  readonly running: boolean
  readonly archived: boolean
  /** 最近一次回合事件的时间。 */
  readonly lastEventAt: IsoTime | null
  /** 上下文用量（展示近似值）；没有 token-meter 时为 null。 */
  readonly contextTokens: number | null
  readonly contextWindow: number | null
  /** 会话累计 token 用量，用于按任务记账。 */
  readonly totalTokens: number | null
  /** 已排队、尚未被处理的消息 id。 */
  readonly queuedMessageIds: readonly string[]
  /** 会话正挂在宿主审批上时，审批开始的时间；没有待决审批为 null（P2 加）。 */
  readonly pendingApprovalSince: IsoTime | null
  /** 1.10.0：最早那条待决审批的内容；宿主给不出时缺省。 */
  readonly pendingApproval?: ApprovalRequest | null
}

export type DeliveryMode = 'queue' | 'steer'

/**
 * 会话的一次工具调用（P7，会话巡检用）。宿主适配器从 session/event 的工具调用记录整理；只给巡检要的字段。
 * output 只取尾部（适配器自己截断），巡检不回显它。
 */
export interface SessionToolCall {
  readonly at: IsoTime
  readonly tool: string
  /** shell 类工具的命令；其他工具为 null。 */
  readonly command: string | null
  /** 退出码；没有或还没结束为 null。 */
  readonly exitCode: number | null
  /** 这次调用写过的文件（仓库内路径）。 */
  readonly writtenPaths: readonly string[]
  readonly output: string
}

/**
 * 宿主的审批信号（P7）：适配器订阅 approval/asked、approval/decided 与宿主重启，按 core/approval-tracker.ts 折叠出
 * ObservedSession.pendingApprovalSince。
 */
export type ApprovalSignal =
  | { readonly kind: 'asked'; readonly sessionId: SessionId; readonly requestId: string; readonly at: IsoTime; readonly tool?: string; readonly command?: string | null }
  | { readonly kind: 'decided'; readonly sessionId: SessionId; readonly requestId: string; readonly at: IsoTime }
  | { readonly kind: 'host_restarted'; readonly at: IsoTime }

export interface SessionHost {
  listSessions(): Promise<readonly ObservedSession[]>
  /** 为主题新建会话；轮换时传入 handoff 作为种子。 */
  createTopicSession(input: { readonly topicId: TopicId; readonly title: string; readonly seed: string }): Promise<SessionId>
  /** 投递一条消息；返回宿主侧的消息 id，用于撤回。 */
  prompt(input: { readonly sessionId: SessionId; readonly text: string; readonly mode: DeliveryMode }): Promise<string>
  /** 撤回尚未开始处理的排队消息；已开始处理时返回 false。 */
  retract(input: { readonly sessionId: SessionId; readonly hostMessageId: string }): Promise<boolean>
  /** 静默并入 master 下一回合（agent.inject，best-effort，不唤醒）。 */
  injectIntoMaster(text: string): Promise<void>
  /** 唤醒 master 开一轮。 */
  wakeMaster(text: string): Promise<void>
  archiveSession(sessionId: SessionId): Promise<void>
  /**
   * 1.10.0：把用户的决定交给宿主。请求已不在挂起中返回 false。
   * 宿主不支持代为提交时不实现本方法，收件箱只给「打开会话」。
   */
  decideApproval?(input: { readonly sessionId: SessionId; readonly requestId: string; readonly decision: ApprovalDecision }): Promise<boolean>
  /** 最近的工具调用，按时间升序，最多 limit 条（P7，会话巡检用）。 */
  recentToolCalls(sessionId: SessionId, limit: number): Promise<readonly SessionToolCall[]>
}

/**
 * 主题目录端口：路由器要的主题画像、运行态与结构化匹配分数，以及建主题、绑会话。
 *
 * 宿主适配器对应 dsh-cowork 的 index.json 主题记录 + session/list + src/domains/routing/routing.ts 的结构化打分；
 * 原型里由测试夹具或内存适配器模拟。
 */
export interface TopicDirectory {
  list(): Promise<readonly TopicProfile[]>
  runtime(): Promise<readonly TopicRuntime[]>
  /** 现有结构化匹配器对任务的打分（ownedPaths/aliases +3，title/scope +2，digest +1，近期 +0.5）。 */
  score(task: Task, feature: Feature): Promise<readonly { readonly topicId: TopicId; readonly score: number }[]>
  create(profile: { readonly title: string; readonly scope: string; readonly ownedPaths: readonly RepoPath[] }): Promise<TopicId>
  bindSession(topicId: TopicId, sessionId: SessionId): Promise<void>
}

/**
 * 合并（P7，lab 里模拟）：R5 合并锁 + git 合并。真实实现迁回 dsh-cowork 时由宿主合并锁与 git 适配器提供。
 * 锁是项目级的：同一时刻只有一个任务在合并。
 */
export interface MergeHost {
  /** 拿锁；已被别的任务占用返回 false（不排队，调用方下一轮再试）。同一任务重复拿返回 true。 */
  acquire(taskId: TaskId): Promise<boolean>
  /** 放锁；不是持有者时什么也不做。 */
  release(taskId: TaskId): Promise<void>
  /**
   * 在锁内把 head 合进主干（main）。冲突时不落盘，回冲突路径。仓库状态不满足合并前提（当前不在 main、
   * 工作区不干净、分支 HEAD 已不是 head、宿主合并门禁未通过）时不合并，回 refused 与给人看的原因。
   */
  merge(input: { readonly taskId: TaskId; readonly head: string }): Promise<
    | { readonly ok: true; readonly commit: string }
    | { readonly ok: false; readonly conflicts: readonly RepoPath[] }
    | { readonly ok: false; readonly refused: string }
  >
}

/** 适配器一次性提供的全部端口。 */
export interface Ports {
  readonly clock: Clock
  readonly events: EventLog
  readonly sessions: SessionHost
  readonly ticker: Ticker
  readonly kv: KvStore
  readonly publisher: PanelPublisher
}
