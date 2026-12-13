/**
 * Artifact 工作室、工作项阶段与活动流（P6 补充，2026-12-06 按设计稿「Artifact Studio 和工作流」定）。
 *
 * 布局（用户 2026-12-06 定）：
 * - 左侧主区（主会话的 Cowork 标签）只放 Artifact 工作室：项目里所有资料的卡片网格 / 列表——报告、决策记录、工作项、
 *   输出、输入；按种类和来源（已关联会话 / 未绑定）筛选；拖文件进来登记为未绑定的输入资料。
 * - 右侧 Cowork 面板「工作项」标签：工作项列表，按阶段分组（待确认 / 需反馈 / 进行中，已完成折叠）；点一项在右侧栏新标签打开。
 * - 右侧 Cowork 面板「活动」标签：活动流，只追加、只读；按类别筛选（计划 / 主题 / 合并 / 资料 / 规则）。
 *   收件箱只取其中需要用户处理的项。
 *
 * 改动本文件属于协议变更，规则见 `docs/plan/v0.7/design/super-agent/protocol.md`。
 */
import type { IsoTime, PlanId, SessionId, TaskId, DocumentId } from './model.js'

// ---------------------------------------------------------------------------
// 输入与输出资料
// ---------------------------------------------------------------------------

/** input：用户上传或贴的链接，等任务契约引用；output：主题产出的、不是工作项的文件（HTML、图片……）。 */
export const STUDIO_ASSET_ROLES = ['input', 'output'] as const
export type StudioAssetRole = (typeof STUDIO_ASSET_ROLES)[number]

/** upload：用户上传的文件；link：外部链接；file：主题产出的仓库文件；export（1.9.0）：图表 / 画布某一版导出的图片。 */
export const STUDIO_ASSET_SOURCES = ['upload', 'link', 'file', 'export'] as const
export type StudioAssetSource = (typeof STUDIO_ASSET_SOURCES)[number]

export interface StudioAsset {
  readonly assetId: string
  readonly role: StudioAssetRole
  readonly source: StudioAssetSource
  readonly title: string
  /** upload / file：仓库相对路径；link：URL。任务契约用 ArtifactRef { kind: 'path' | 'doc', ref: location } 引用它。 */
  readonly location: string
  /** 产出或上传它的会话；未绑定为 null。 */
  readonly sessionId: SessionId | null
  /** 产出它的任务；没有为 null。 */
  readonly taskId: TaskId | null
  readonly createdAt: IsoTime
  /** 1.9.0：source = export 时非空——从哪个工作项的哪一版、导出成什么格式。其他来源不带这个字段。 */
  readonly exportOf?: ExportRef
}

/** 1.9.0：图表导出 SVG，画布导出 SVG 或 PNG。图片由宿主在面板渲染后写到 location，协议只登记。 */
export const EXPORT_FORMATS = ['svg', 'png'] as const
export type ExportFormat = (typeof EXPORT_FORMATS)[number]

export interface ExportRef {
  readonly documentId: DocumentId
  readonly revision: number
  readonly format: ExportFormat
}

/**
 * 1.9.0：素材库——能插进文档正文的图片（编辑器「插入图片」和 / 菜单从这里选）。
 * 由迁回后的文档内核（V0.7 L5）从资料里挑出；markdown 是插入正文用的 `![标题](位置)`。
 */
export interface LibraryItem {
  readonly assetId: string
  readonly title: string
  readonly location: string
  readonly source: StudioAssetSource
  readonly exportOf: ExportRef | null
  readonly markdown: string
  readonly createdAt: IsoTime
}

/** 资料事件的载荷；并入 events.ts 的 EventPayloads。 */
export interface StudioEventPayloads {
  'studio.asset_added': { readonly asset: StudioAsset }
  'studio.asset_removed': { readonly assetId: string }
  /** 用户在资料卡上点「编辑」后保存：整条替换（assetId、source、sessionId、taskId、createdAt 不变）。 */
  'studio.asset_updated': { readonly asset: StudioAsset }
  /** 用户在工作项标签上点「确认」：确认的是这个版本；之后再改版就不再算已确认。 */
  'document.confirmed': { readonly documentId: DocumentId; readonly revision: number }
}

// ---------------------------------------------------------------------------
// 工作室条目
// ---------------------------------------------------------------------------

/** 工作室的种类筛选。decision（决策记录）由 decision.proposed / resolved 填（P7，1.4.0）。 */
export const STUDIO_CATEGORIES = ['report', 'decision', 'document', 'output', 'input'] as const
export type StudioCategory = (typeof STUDIO_CATEGORIES)[number]

/** 「查看」打开什么。 */
export type StudioTarget =
  | { readonly kind: 'document'; readonly documentId: DocumentId }
  | { readonly kind: 'plan'; readonly planId: PlanId }
  | { readonly kind: 'asset'; readonly assetId: string }
  | { readonly kind: 'inbox'; readonly itemId: string }

export interface StudioEntry {
  /** `<category>:<源 id>`，工作室内唯一。 */
  readonly entryId: string
  readonly category: StudioCategory
  /** 卡片左上角的细分标签，例如「重规划」「文档」「图表」「画布」「上传」「链接」「HTML」。 */
  readonly subtype: string
  readonly title: string
  /** 卡片第二行。 */
  readonly subtitle: string
  /** 卡片右上角时间。 */
  readonly at: IsoTime
  /** 来源筛选：已关联会话（true）/ 未绑定（false）。 */
  readonly linked: boolean
  readonly target: StudioTarget
  /** 「打开来源」：产出它的会话；没有为 null。 */
  readonly sessionId: SessionId | null
  /** 能否删除（只有资料可以删）。 */
  readonly removable: boolean
}

// ---------------------------------------------------------------------------
// 工作项阶段（右侧「工作项」列表的分组）
// ---------------------------------------------------------------------------

/** confirm：待确认；feedback：需反馈；active：进行中；done：已完成（列表里折叠）。 */
export const DOCUMENT_STAGES = ['confirm', 'feedback', 'active', 'done'] as const
export type DocumentStage = (typeof DOCUMENT_STAGES)[number]

// ---------------------------------------------------------------------------
// 活动流
// ---------------------------------------------------------------------------

/** 活动流的类别筛选；与设计稿「全部 / 计划 / 主题 / 合并 / 资料 / 规则」一致。 */
export const ACTIVITY_CATEGORIES = ['plan', 'topic', 'merge', 'asset', 'rule'] as const
export type ActivityCategory = (typeof ACTIVITY_CATEGORIES)[number]
