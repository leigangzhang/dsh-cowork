/**
 * 面板接口与 SSE 事件。
 *
 * 面板（浏览器端）只读投影、只经下面的 HTTP 路由改状态；实时刷新走一条 SSE 流
 * （参照 dsh-context 插件与工作项已有的 cowork.artifact.events）。每条请求都带宿主给的
 * sessionId，插件据此找到项目。
 *
 * 宿主适配器实现同一组接口（V0.7 L7/L10）；面板只读投影、只经这些路由改状态。
 */
import type {
  Assignment,
  Feature,
  HostSuspension,
  InboxItemId,
  IsoTime,
  Message,
  MessagePriority,
  Plan,
  PlanId,
  PolicyCheck,
  ProjectId,
  RunParams,
  SessionId,
  Task,
  TaskId,
  DocumentId,
} from './model.js'
import type { DomainEvent } from './events.js'
import type { PatchProposal } from './patch.js'
import type { GeneratedDocSummary, GeneratedDocView, NotificationsView, PlanTimeline, ProjectMemoryView, RuntimeView } from './observe.js'
import type { ActivityCategory, ExportFormat, LibraryItem, StudioAsset, StudioAssetRole, StudioEntry, StudioTarget } from './studio.js'
import type { CommentAttachmentInput, ElementAnchor, TextAnchor, DocumentView } from './document.js'

/** 2026-12-06 冻结为 1.0.0（P7）；之后按语义化版本，历史见 `docs/plan/v0.7/design/super-agent/protocol.md`。1.1.0：转为画布；1.2.0：规划器出整份计划与批准模式；1.3.0：插话分类与撤回；1.4.0：决策记录；1.5.0：会话巡检与项目级运行参数默认；1.6.0：运行参数补全；1.7.0：运行态、计划时间线、项目记忆（P8）；1.8.0：规则检查、通知、进度与合并队列、分钟估时、只读文档（P8）；1.9.0：图表与画布导出进工作室、素材库、Markdown 编辑工具（P8）；1.10.0：收件箱权限审批条目与处理结果；1.11.0：评审结果事件；1.12.0：批注附件；2.0.0：work item 改名为 document，只读文档改名为 generated doc（P8）。 */
export const PROTOCOL_VERSION = '2.0.0'

// ---------------------------------------------------------------------------
// 收件箱：所有审核项只进收件箱，一行一项，原位展开一项。
// ---------------------------------------------------------------------------

export const INBOX_KINDS = ['plan-approval', 'question', 'blocker', 'conflict', 'replan', 'merge-high-risk', 'alert', 'approval'] as const
export type InboxKind = (typeof INBOX_KINDS)[number]

export interface InboxAction {
  readonly actionId: string
  readonly label: string
  /** 主操作只有一个。 */
  readonly primary: boolean
}

/** 1.10.0：会话挂着的一次宿主审批。 */
export interface ApprovalRequest {
  readonly requestId: string
  /** 请求权限的工具名。 */
  readonly tool: string
  /** shell 类工具要跑的命令；其他工具为 null。 */
  readonly command: string | null
}

/** 1.10.0：用户对审批条目能做的两个决定；插件只在用户点了之后转给宿主，从不自动代答。 */
export const APPROVAL_DECISIONS = ['allow_once', 'reject'] as const
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number]

/** 1.10.0：条目是怎么处理掉的。 */
export interface InboxResolution {
  readonly actionId: string
  /** 用户写的话；没写为 null。 */
  readonly note: string | null
}

export interface InboxItem {
  readonly itemId: InboxItemId
  readonly kind: InboxKind
  readonly priority: MessagePriority
  /** 一行标题。 */
  readonly title: string
  /** 原位展开后的正文（Markdown）。 */
  readonly body: string
  readonly planId: PlanId | null
  readonly taskId: TaskId | null
  /** 来源消息。 */
  readonly msgId: Message['msgId'] | null
  /** 会话直达入口（P2，看门狗告警用）；没有时缺省或为 null。 */
  readonly sessionId?: SessionId | null
  readonly actions: readonly InboxAction[]
  readonly createdAt: IsoTime
  readonly resolvedAt: IsoTime | null
  /** 1.10.0：kind = approval 时带着这次审批；其他条目没有这个字段。 */
  readonly approval?: ApprovalRequest
  /** 1.10.0：已处理的条目记下用户的选择（由 inbox.item_resolved 折叠）；未处理时没有。 */
  readonly resolution?: InboxResolution
}

// ---------------------------------------------------------------------------
// 投影视图
// ---------------------------------------------------------------------------

/** 面板首屏需要的全部数据；SSE 断线重连后也先拉一次快照。 */
export interface PanelSnapshot {
  readonly protocolVersion: typeof PROTOCOL_VERSION
  readonly projectId: ProjectId
  /** 快照对应的最后一条事件 seq；SSE 从它之后续传。 */
  readonly seq: number
  readonly plans: readonly Plan[]
  readonly features: readonly Feature[]
  readonly tasks: readonly Task[]
  readonly assignments: readonly Assignment[]
  readonly inbox: readonly InboxItem[]
  readonly runParams: RunParams
  /** P5：全部补丁提案（含已结束的），按 createdAt 升序；DAG 补丁预览叠加 status = open 的那份。 */
  readonly patchProposals: readonly PatchProposal[]
  /** P7（1.4.0）：宿主睡眠区间（host.suspended），按 seq 顺序；运行观测按活跃时间算。 */
  readonly suspensions: readonly HostSuspension[]
  /** P7（1.5.0）：项目级运行参数默认（覆盖 DEFAULT_RUN_PARAMS 的部分）；runParams 已按它与计划覆盖合并。 */
  readonly projectRunParams: Partial<RunParams>
}

/** 活动流的一行（P6 补充按设计稿扩展：类别、小标题、详情行、可点的目标）。由核心 activity.ts 从事件生成。 */
export interface ActivityEntry {
  readonly seq: number
  readonly at: IsoTime
  readonly category: ActivityCategory
  /** 时间旁的小标题，例如「计划 · 重规划」「规则」「资料 · 工作项」。 */
  readonly label: string
  /** 主行。 */
  readonly text: string
  /** 第三行：谁做的 · 补充说明；没有为空串。 */
  readonly detail: string
  readonly planId: PlanId | null
  readonly taskId: TaskId | null
  /** 详情行末尾可点的入口（查看 / 收件箱 / 打开计划）；没有为 null。 */
  readonly target: StudioTarget | null
  /** P7（1.3.0）：可撤回的插话条目带上 id，面板显示「撤回」；不可撤回时缺省。 */
  readonly revoke?: { readonly interjectionId: string }
}

// ---------------------------------------------------------------------------
// HTTP 路由（相对插件的 webserver 前缀）
// ---------------------------------------------------------------------------

export interface PanelRoutes {
  'GET /snapshot': { readonly query: { readonly sessionId: SessionId }; readonly response: PanelSnapshot }
  'GET /plans/:planId': {
    readonly query: { readonly sessionId: SessionId }
    readonly response: { readonly plan: Plan; readonly features: readonly Feature[]; readonly tasks: readonly Task[] }
  }
  'GET /activity': {
    readonly query: { readonly sessionId: SessionId; readonly before?: number; readonly limit?: number }
    readonly response: { readonly entries: readonly ActivityEntry[] }
  }
  'POST /inbox/:itemId/resolve': {
    readonly body: { readonly sessionId: SessionId; readonly actionId: string; readonly note?: string }
    readonly response: { readonly ok: boolean }
  }
  /** P7（1.5.0）：项目级运行参数默认，整体替换；不合格回 issues，不写事件。 */
  'POST /run-params/defaults': {
    readonly body: { readonly sessionId: SessionId; readonly runParams: Partial<RunParams> }
    readonly response: { readonly ok: boolean; readonly issues: readonly { readonly field: string; readonly code: string }[] }
  }
  'POST /plans/:planId/run-params': {
    readonly body: { readonly sessionId: SessionId; readonly runParams: Partial<RunParams> }
    readonly response: { readonly ok: boolean; readonly rev: number }
  }
  /** P4：工作项在宿主右侧栏标签里打开时读一次，之后靠 SSE 的工作项事件折叠。 */
  'GET /documents/:documentId': { readonly query: { readonly sessionId: SessionId }; readonly response: DocumentView }
  'POST /documents/:documentId/annotations': {
    readonly body: {
      readonly sessionId: SessionId
      readonly anchor: TextAnchor
      readonly body: string
      readonly attachments?: readonly CommentAttachmentInput[]
    }
    readonly response: { readonly threadId: string }
  }
  'POST /annotations/:threadId/replies': {
    readonly body: { readonly sessionId: SessionId; readonly body: string; readonly attachments?: readonly CommentAttachmentInput[] }
    readonly response: { readonly commentId: string }
  }
  'POST /annotations/:threadId/resolve': {
    readonly body: { readonly sessionId: SessionId; readonly resolved: boolean }
    readonly response: { readonly ok: boolean }
  }
  /** 「让主题修改」：把批注排队投给产出这个工作项的主题会话。 */
  'POST /annotations/:threadId/ask': {
    readonly body: { readonly sessionId: SessionId }
    readonly response: { readonly sessionId: SessionId }
  }
  'POST /suggestions/:suggestionId/resolve': {
    readonly body: { readonly sessionId: SessionId; readonly accept: boolean }
    readonly response: { readonly revision: number }
  }
  /** 用户在编辑态保存（块内编辑）；baseRevision 不是当前版本时拒绝。 */
  'POST /documents/:documentId/revise': {
    readonly body: { readonly sessionId: SessionId; readonly baseRevision: number; readonly text: string }
    readonly response: { readonly revision: number }
  }
  /** P6 补充：左侧主区 Artifact 工作室的条目（studio.ts 的 studioEntries），按 at 降序。 */
  'GET /studio': { readonly query: { readonly sessionId: SessionId }; readonly response: { readonly entries: readonly StudioEntry[] } }
  /** P6 补充：登记资料（拖文件上传为未绑定输入、贴链接）。上传的文件内容由宿主先存进仓库，这里只登记。 */
  'POST /studio/assets': {
    readonly body: {
      readonly sessionId: SessionId
      readonly asset: Pick<StudioAsset, 'role' | 'source' | 'title' | 'location' | 'sessionId' | 'taskId'>
    }
    readonly response: { readonly assetId: string }
  }
  /** P6 补充：资料卡「编辑」——改角色、标题、地址。 */
  'POST /studio/assets/:assetId/update': {
    readonly body: { readonly sessionId: SessionId; readonly changes: Pick<StudioAsset, 'role' | 'title' | 'location'> }
    readonly response: { readonly ok: boolean }
  }
  'POST /studio/assets/:assetId/remove': {
    readonly body: { readonly sessionId: SessionId }
    readonly response: { readonly ok: boolean }
  }
  /** 1.9.0：图表 / 画布的当前版导出进工作室（规则随文档内核迁回，V0.7 L5）。role 缺省 output。 */
  'POST /documents/:documentId/export': {
    readonly body: { readonly sessionId: SessionId; readonly format: ExportFormat; readonly role?: StudioAssetRole }
    readonly response: { readonly assetId: string }
  }
  /** 1.9.0：素材库。 */
  'GET /studio/library': { readonly query: { readonly sessionId: SessionId }; readonly response: { readonly items: readonly LibraryItem[] } }
  /** P7（1.3.0）：活动流里撤回一条插话；可撤回的范围见迁回后的计划内核（V0.7 L4）。 */
  'POST /interjections/:interjectionId/revoke': {
    readonly body: { readonly sessionId: SessionId }
    readonly response: { readonly ok: boolean }
  }
  /** P6 补充：工作项标签上的「确认」；revision 不是当前版本时拒绝。 */
  'POST /documents/:documentId/confirm': {
    readonly body: { readonly sessionId: SessionId; readonly revision: number }
    readonly response: { readonly ok: boolean }
  }
  /**
   * P7（1.1.0）：图表「转为画布」。Mermaid → Excalidraw 在面板里换算，text 是 Excalidraw 场景 JSON；
   * baseRevision 不是图表当前版本时拒绝。回新建的 canvas 工作项 id。
   */
  'POST /documents/:documentId/convert-to-canvas': {
    readonly body: { readonly sessionId: SessionId; readonly baseRevision: number; readonly text: string }
    readonly response: { readonly documentId: DocumentId }
  }
  /** P6：在图表或画布上点元素批注。 */
  'POST /documents/:documentId/element-annotations': {
    readonly body: { readonly sessionId: SessionId; readonly element: ElementAnchor; readonly body: string; readonly attachments?: readonly CommentAttachmentInput[] }
    readonly response: { readonly threadId: string }
  }
  /**
   * P6：画布保存。baseRevision 落后时按元素三方合并（基准 = baseRevision 的场景），不拒绝；
   * 两边都改了的元素取用户这边，id 列进 conflicts。mergedFrom 是合并用的基准版本，没合并为 null。
   */
  'POST /documents/:documentId/revise-canvas': {
    readonly body: { readonly sessionId: SessionId; readonly baseRevision: number; readonly text: string }
    readonly response: { readonly revision: number; readonly mergedFrom: number | null; readonly conflicts: readonly string[] }
  }
  /** P8（1.7.0）：主题与会话运行态（主题页、列表上下文列、DAG 选中详情、运行总览健康）。之后靠 SSE 的 runtime 推送。 */
  'GET /runtime': { readonly query: { readonly sessionId: SessionId }; readonly response: RuntimeView }
  /**
   * P8（1.7.0）：计划时间线（甘特区间、截止、轮换刻度；运行总览 token 时间线与按主题时间线）。
   * token 桶覆盖 [from, to)，缺省 from = 计划第一次派发（没有则 now − 60 分钟）、to = now、bucketMinutes = 5。
   * 面板在收到本计划的 task.status_changed、assignment.*、session.observed、plan.deadline_changed 后重拉。
   */
  'GET /plans/:planId/timeline': {
    readonly query: { readonly sessionId: SessionId; readonly from?: string; readonly to?: string; readonly bucketMinutes?: number }
    readonly response: PlanTimeline
  }
  /** P8（1.7.0）：改计划截止时间；null 取消。计划已结束或时间不是合法 ISO 时 ok false。 */
  'POST /plans/:planId/deadline': {
    readonly body: { readonly sessionId: SessionId; readonly deadline: string | null }
    readonly response: { readonly ok: boolean; readonly rev: number }
  }
  /** P8（1.7.0）：项目记忆的规则（带来源、送达、违反）、约定与所有权、计划摘要。收到 plan.policy_changed、project.convention_changed、plan.status_changed 后重拉。 */
  'GET /memory': { readonly query: { readonly sessionId: SessionId }; readonly response: ProjectMemoryView }
  /** P8（1.7.0）：项目记忆「新增规则」：加到指定计划（不给则加到最近更新的未结束计划）；来源记为 panel。 */
  'POST /memory/policies': {
    /** P8（1.8.0）：可带 check（机械检查，见 PolicyCheck）。 */
    readonly body: { readonly sessionId: SessionId; readonly planId?: PlanId; readonly text: string; readonly enforcedBy?: string | null; readonly check?: PolicyCheck }
    readonly response: { readonly ok: boolean; readonly policyId: string | null; readonly rev: number | null }
  }
  /** P8（1.7.0）：项目记忆移除一条规则。 */
  'POST /memory/policies/:policyId/remove': {
    readonly body: { readonly sessionId: SessionId }
    readonly response: { readonly ok: boolean }
  }
  /** P8（1.7.0）：新增项目约定。 */
  'POST /memory/conventions': {
    readonly body: { readonly sessionId: SessionId; readonly text: string; readonly paths?: readonly string[]; readonly topicId?: string | null }
    readonly response: { readonly conventionId: string }
  }
  'POST /memory/conventions/:conventionId/remove': {
    readonly body: { readonly sessionId: SessionId }
    readonly response: { readonly ok: boolean }
  }
  /** P8（1.8.0）：通知流（新的在前，limit 缺省 20）。收到会生成通知的事件后重拉。 */
  'GET /notifications': {
    readonly query: { readonly sessionId: SessionId; readonly limit?: number }
    readonly response: NotificationsView
  }
  /** P8（1.8.0）：把 seq ≤ upToSeq 的通知标为已读；upToSeq 不大于当前游标时不写事件。 */
  'POST /notifications/read': {
    readonly body: { readonly sessionId: SessionId; readonly upToSeq: number }
    readonly response: { readonly ok: boolean; readonly readUpToSeq: number }
  }
  /** P8（1.8.0）：只读文档列表（计划全文、补丁差异、任务契约、交接），按 at 降序；可按 planId、taskId、kind 过滤。 */
  'GET /generated-docs': {
    readonly query: { readonly sessionId: SessionId; readonly planId?: PlanId; readonly taskId?: TaskId; readonly kind?: string }
    readonly response: { readonly docs: readonly GeneratedDocSummary[] }
  }
  'GET /generated-docs/:docId': { readonly query: { readonly sessionId: SessionId }; readonly response: GeneratedDocView }
  'GET /events': {
    readonly query: { readonly sessionId: SessionId; readonly after?: number }
    /** text/event-stream，每条 data 是一个 {@link PanelStreamEvent}。 */
    readonly response: never
  }
}
export type PanelRoute = keyof PanelRoutes

// ---------------------------------------------------------------------------
// SSE
// ---------------------------------------------------------------------------

/** SSE 的 event 名字：浏览器端用 addEventListener 订阅。 */
export const PANEL_STREAM_NAME = 'cowork.plan.events'

export type PanelStreamEvent =
  /** 连接建立后第一条；面板据此判断是否需要重拉快照。 */
  | { readonly type: 'hello'; readonly protocolVersion: typeof PROTOCOL_VERSION; readonly seq: number }
  /** 领域事件原样推送；面板自己合进本地投影。 */
  | { readonly type: 'event'; readonly event: DomainEvent }
  /** P8（1.7.0）：运行态有变化（每个看门狗 tick 后算一次，和上次不同才推）。 */
  | { readonly type: 'runtime'; readonly runtime: RuntimeView }
  /** 服务端认为客户端落后太多，要求重拉快照。 */
  | { readonly type: 'resync'; readonly reason: string }
  /** 心跳，默认 15 秒一次。 */
  | { readonly type: 'heartbeat'; readonly at: IsoTime }

export const PANEL_HEARTBEAT_SECONDS = 15
