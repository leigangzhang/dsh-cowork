/**
 * 工作项、批注与建议（P4）。
 *
 * 工作项是主题产出的一份 Markdown 文档，在宿主右侧栏的独立标签里打开（每个文档一个标签）。
 * 阅读态由宿主渲染，Cowork 在上面叠一层批注：
 * - 批注锚点 = 原文 + 上下文 + 行号（TextAnchor）。文档改动后按原文与上下文重新找位置，
 *   找到就更新行号（moved），找不到就标为失效（stale），不丢批注。
 * - 模型（主题）对文档的修改走建议模式：先提出 Suggestion（锚点 + 替换文本），用户接受才改文档，拒绝就丢弃。
 *
 * 与本仓库已有工作项（`src/panel/artifact-contract.ts` 的 ArtifactAnchor line-range）的关系：
 * TextAnchor 对应 line-range 的 quote / contextBefore / contextAfter / startLine / endLine，
 * 迁回时 line-range 锚点按本文件的规则重定位；其他锚点种类（图表节点、画布元素）P4 不动。
 *
 * P6 加两种工作项（Document.kind）：
 * - diagram：Mermaid 源码，由 Pele 渲染成 SVG。SVG 里节点、分组、连线都带 data-id（节点 id），不带行号；
 *   源码行号与元素 id 的双向映射由核心 diagram-map.ts 从源码算。批注和建议仍用文字锚点（改源码）；
 *   在图上点节点批注时，批注同时记下元素锚点（element），文字锚点取该节点定义所在行。
 * - canvas：Excalidraw 场景 JSON（核心 canvas-scene.ts 的 serializeCanvasScene 输出）。批注只绑元素 id
 *   （anchor 为 null，element 非 null）；模型修改走按元素的建议（ElementSuggestion），不走文字建议；
 *   用户保存时按元素三方合并，取消整文件锁。
 *
 * 改动本文件属于协议变更，规则见 `docs/plan/v0.7/design/super-agent/protocol.md`。
 */
import type { IsoTime, PlanId, RepoPath, SessionId, TaskId, DocumentId } from './model.js'

/** 锚点两侧各保留的上下文长度（UTF-16 码元）。 */
export const ANCHOR_CONTEXT_CHARS = 32

/**
 * 文字锚点：选区在某个文档版本里的原文、前后文和行号。位置都按 UTF-16 码元算（JS 字符串下标）。
 * 只有原文是必须的：重定位先找原文，再用上下文和行号在多个候选里挑。
 */
export interface TextAnchor {
  /** 选中的原文；非空。 */
  readonly quote: string
  /** 原文之前最多 ANCHOR_CONTEXT_CHARS 个码元（文档开头处更短）。 */
  readonly prefix: string
  /** 原文之后最多 ANCHOR_CONTEXT_CHARS 个码元。 */
  readonly suffix: string
  /** 原文第一个字符所在行（从 1 开始）。 */
  readonly startLine: number
  /** 原文最后一个字符所在行。 */
  readonly endLine: number
  /** 锚点对应的文档版本。 */
  readonly revision: number
}

/** exact：位置和上下文都没变；moved：原文还在但位置或上下文变了；stale：原文找不到了。 */
export const ANCHOR_STATUSES = ['exact', 'moved', 'stale'] as const
export type AnchorStatus = (typeof ANCHOR_STATUSES)[number]

export type DocumentAuthor = 'user' | 'master' | 'topic'

/** 工作项种类（P6 加 diagram、canvas）。 */
export const DOCUMENT_KINDS = ['markdown', 'diagram', 'canvas'] as const
export type DocumentKind = (typeof DOCUMENT_KINDS)[number]

/**
 * 元素锚点（P6）：图表元素 id（Pele SVG 的 data-id：节点、分组、参与者；连线见 diagram-map.ts）
 * 或画布元素 id（Excalidraw element.id）。
 */
export interface ElementAnchor {
  readonly elementId: string
  /** 记下锚点时元素的显示文字（图表节点标签、画布文字）；给批注卡和提示词用，可以为空串。 */
  readonly label: string
  /** 锚点对应的文档版本。 */
  readonly revision: number
}

/** JSON 值（画布元素的字段）。 */
export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue }

/**
 * Excalidraw 元素：只约定 id 与 version，其余字段原样保留。
 * version 是 Excalidraw 的修改计数（每次改动 + 1），按元素合并靠它判断「改过没有」。
 */
export interface CanvasElement {
  readonly id: string
  readonly version: number
  readonly [field: string]: JsonValue
}

/** 按元素的一处修改。 */
export interface ElementChange {
  readonly elementId: string
  /** 提出修改时读到的元素 version；新增元素为 null。 */
  readonly baseVersion: number | null
  /** 改后的整个元素（id 必须等于 elementId；version 由应用时重写）；删除为 null。 */
  readonly element: CanvasElement | null
}

/** 画布的按元素建议（P6）：一条建议带一组元素修改，整体接受或拒绝。 */
export interface ElementSuggestion {
  readonly suggestionId: string
  readonly documentId: DocumentId
  readonly threadId: string | null
  /** 非空；同一 elementId 只出现一次。 */
  readonly changes: readonly ElementChange[]
  readonly author: DocumentAuthor
  readonly rationale: string
  readonly status: SuggestionStatus
  readonly createdAt: IsoTime
  readonly resolvedAt: IsoTime | null
}

export interface Document {
  readonly documentId: DocumentId
  /** 产出它的计划与任务；手动打开的文档为 null。 */
  readonly planId: PlanId | null
  readonly taskId: TaskId | null
  readonly title: string
  readonly path: RepoPath
  /** P4 只有 markdown；P6 加 diagram（Mermaid 源码）、canvas（Excalidraw 场景 JSON）。 */
  readonly kind: DocumentKind
  /** 当前全文（canvas 为场景 JSON 文本）。 */
  readonly text: string
  /** 版本号，从 1 开始，每次改动 + 1。 */
  readonly revision: number
  readonly createdAt: IsoTime
  readonly updatedAt: IsoTime
}

/** 一条批注评论最多带的附件数与单个附件的大小上限（1.12.0）。 */
export const COMMENT_ATTACHMENT_MAX_COUNT = 6
export const COMMENT_ATTACHMENT_MAX_BYTES = 2 * 1024 * 1024

/** 批注评论的附件（1.12.0）。 */
export interface CommentAttachment {
  readonly attachmentId: string
  readonly name: string
  readonly mediaType: string
  readonly size: number
  /** 可直接用于预览和下载的地址：宿主给上传后的文件地址，测试夹具用 data: URL。只收 data:、http(s): 和站内路径。 */
  readonly url: string
}

/** 发表时交给命令的附件；attachmentId 由命令分配。 */
export type CommentAttachmentInput = Omit<CommentAttachment, 'attachmentId'>

export interface AnnotationComment {
  readonly commentId: string
  readonly author: DocumentAuthor
  /** 有附件时可以是空串。 */
  readonly body: string
  readonly attachments?: readonly CommentAttachment[]
  readonly createdAt: IsoTime
}

/** 一条批注 = 锚点 + 讨论串。 */
export interface AnnotationThread {
  readonly threadId: string
  readonly documentId: DocumentId
  /**
   * 最近一次重定位后的文字锚点；stale 时保留最后一次找到的锚点。
   * markdown、diagram 非 null；canvas 为 null（P6）。
   */
  readonly anchor: TextAnchor | null
  /**
   * 元素锚点（P6）：markdown 为 null；diagram 在图上点元素批注时非 null（同时有文字锚点）；canvas 总是非 null。
   * stale 时保留最后一次找到的元素锚点。
   */
  readonly element: ElementAnchor | null
  readonly anchorStatus: AnchorStatus
  readonly comments: readonly AnnotationComment[]
  readonly resolved: boolean
  /** 最近一次「让主题修改」的时间与会话；没有为 null。 */
  readonly askedAt: IsoTime | null
  readonly askedSessionId: SessionId | null
  readonly createdAt: IsoTime
}

/** open：待处理；accepted / rejected：用户已处理；stale：文档改动后原文找不到了，不能再接受。 */
export const SUGGESTION_STATUSES = ['open', 'accepted', 'rejected', 'stale'] as const
export type SuggestionStatus = (typeof SUGGESTION_STATUSES)[number]

/** 建议模式的一处修改：把锚点原文替换为 replacement（删除即空串；插入用「原文 + 新增」表达）。 */
export interface Suggestion {
  readonly suggestionId: string
  readonly documentId: DocumentId
  /** 回应的批注；主题主动提出时为 null。 */
  readonly threadId: string | null
  readonly anchor: TextAnchor
  readonly replacement: string
  readonly author: DocumentAuthor
  /** 一句话说明为什么这样改；可以为空串。 */
  readonly rationale: string
  readonly status: SuggestionStatus
  readonly createdAt: IsoTime
  readonly resolvedAt: IsoTime | null
}

/** 文档改动的来源。 */
export const REVISION_SOURCES = ['user', 'suggestion', 'topic'] as const
export type RevisionSource = (typeof REVISION_SOURCES)[number]

/** 工作项事件的载荷；并入 events.ts 的 EventPayloads。 */
export interface DocumentEventPayloads {
  'document.created': { readonly item: Document }
  /** 整篇替换；revision 必须是当前 + 1。 */
  'document.revised': {
    readonly documentId: DocumentId
    readonly revision: number
    readonly text: string
    readonly source: RevisionSource
    /** P7（1.4.0）：同时移动到新路径（决策记录落地 / 驳回时换目录）；不给就不动。 */
    readonly path?: RepoPath
  }
  'annotation.added': { readonly thread: AnnotationThread }
  'annotation.replied': { readonly threadId: string; readonly comment: AnnotationComment }
  'annotation.resolved': { readonly threadId: string; readonly resolved: boolean }
  /** 「让主题修改」：批注已排队投给主题会话。 */
  'annotation.asked': { readonly threadId: string; readonly sessionId: SessionId }
  'suggestion.proposed': { readonly suggestion: Suggestion }
  /** 画布按元素的建议（P6）。 */
  'suggestion.elements_proposed': { readonly suggestion: ElementSuggestion }
  /** 文字建议和按元素建议共用（suggestionId 在两种之间也唯一）。 */
  'suggestion.resolved': { readonly suggestionId: string; readonly status: 'accepted' | 'rejected' }
}

/** 面板读一个工作项的视图。 */
export interface DocumentView {
  readonly item: Document
  /** 按锚点 startLine 升序（anchor 为 null 的按 0），同行按 createdAt。 */
  readonly threads: readonly AnnotationThread[]
  /** 文字建议，全部状态，按 createdAt。 */
  readonly suggestions: readonly Suggestion[]
  /** 按元素建议（P6，只有 canvas 有），全部状态，按 createdAt。 */
  readonly elementSuggestions: readonly ElementSuggestion[]
  /** P6 补充：最近一次「确认」的版本；没确认过为 null。等于 item.revision 才算已确认。 */
  readonly confirmedRevision: number | null
}

// ---------------------------------------------------------------------------
// 1.9.0：Markdown 编辑增强的纯文本工具（随文档内核迁回，V0.7 L5）
// ---------------------------------------------------------------------------

/** 目录的一项：ATX 标题（# 到 ######）。line 从 1 起；slug 用于正文内跳转，同名的加 -1、-2。 */
export interface OutlineEntry {
  readonly level: number
  readonly text: string
  readonly line: number
  readonly slug: string
}
