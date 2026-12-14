/**
 * Artifact 工作室与工作项阶段（P6 补充）。规则以 tests/domains/document/studio.test.mjs（模块 studio）为准。
 *
 * 一、documentStage(view, taskStatus) → DocumentStage：taskStatus 是工作项所属任务的当前状态（没有任务为 null）。
 *    按顺序，第一条命中的生效：
 *    1. view.confirmedRevision === view.item.revision → 'done'
 *    2. taskStatus === 'cancelled' → 'done'
 *    3. 有 status 为 open 的文字建议或按元素建议 → 'confirm'
 *    4. 有未解决（resolved = false）的批注，它最后一条评论的 author 不是 'user' → 'feedback'
 *    5. taskStatus 是 reported / in_review / merge_ready / done 之一 → 'confirm'
 *    6. 其他 → 'active'
 *
 * 二、projectStudioAssets(base, events)：严格折叠（同 plan-projection：对不上抛 ProjectionError，带 seq）。
 *    每条事件 seq 必须大于当前 seq；studio.asset_added：assetId 不能已存在，插入；studio.asset_removed：必须存在，删除；
 *    studio.asset_updated：assetId 必须存在，整条替换（模块 studio-update）；
 *    其他事件只推进 seq。
 *
 * 三、createStudioCommands(deps)：读整个事件日志折叠，校验，一次 append（at = clock.now()，actor 'user'），
 *    写入后逐条 publisher.publish(projectId, { type: 'event', event })。被拒抛 StudioError(code)，不写事件。
 *  - addAsset(input: Pick<StudioAsset, 'role' | 'source' | 'title' | 'location' | 'sessionId' | 'taskId'>)：
 *    title、location 去首尾空白后为空 → empty_field；source 为 link 且 location 不以 'http://' 或 'https://' 开头 → invalid_link；
 *    已有资料的 location 相同 → duplicate。asset = { assetId: newAssetId(), ...input（title、location 取去空白后）, createdAt: now }。
 *    事件 studio.asset_added。返回 { assetId }。
 *  - removeAsset({ assetId })：不存在 → unknown_asset。事件 studio.asset_removed。
 *  - updateAsset({ assetId, role, title, location })（模块 studio-update，用例 tests/domains/document/studio-update.test.mjs）：按顺序
 *    不存在 → unknown_asset；title、location 去首尾空白后为空 → empty_field；原资料 source 为 link 且新 location 不以
 *    'http://' 或 'https://' 开头 → invalid_link；另一条资料的 location 相同 → duplicate；role、title、location 都和原来一样 → no_change。
 *    asset = { ...原资料, role, title, location（去空白后） }，事件 studio.asset_updated。
 *
 * 四、studioEntries({ plans, documents, assets }) → StudioEntry[]：
 *  - 工作项：每个工作项一条。entryId `document:<documentId>`；subtype markdown → '文档'、diagram → '图表'、canvas → '画布'；
 *    title = item.title；task = plans.tasks.get(taskId)；stage = documentStage(documentView(...), task?.status ?? null)；
 *    subtitle = (task ? `${task.taskId} ${task.title}` : '手动打开') + ' · ' + 阶段名（confirm 待确认、feedback 需反馈、
 *    active 进行中、done 已完成）；at = item.updatedAt；linked = taskId !== null；target document；sessionId null；removable false。
 *  - 报告（重规划）：plans.proposals 里每份提案一条。entryId `report:<proposalId>`；subtype '重规划'；
 *    title = `重规划：<patch.reason 换行换成空格后取前 40 个码点>`；
 *    subtitle = `<状态名> · 取消 <cancelledTaskIds 数> 个任务 · 改动 <tasks 数> 个任务`，状态名 open 待审核、applied 已应用、
 *    rejected 已拒绝、stale 已失效；at = resolvedAt ?? createdAt；linked true；
 *    target：open → { kind: 'inbox', itemId: inboxItemId }，否则 { kind: 'plan', planId }；sessionId null；removable false。
 *  - 报告（评审，1.11.0）：input.reviews（可选，projectReviews 的结果）每次评审一条，任务不在投影里的跳过。
 *    entryId `report:review-<seq>`；subtype '评审'；title = `评审报告：<taskId> <任务标题>`；
 *    subtitle = `reviewer 子代理 · 主题「<topicName>」· <结论>`（topicName 为 null 时省掉主题一段；引号与后面的间隔号之间不空格，照设计稿），结论 pass → 'pass'、
 *    needs_revision → '退回'；at = 事件时间；linked = sessionId !== null；target { kind: 'plan', planId: task.planId }；
 *    sessionId；removable false。
 *  - 资料：每个资料一条。category = role；entryId `<role>:<assetId>`；subtype：link → '链接'，upload → '上传'，export → '导出'（1.9.0），
 *    file → location 最后一个 '/' 之后的部分里最后一个 '.' 之后的扩展名转大写（没有扩展名为 '文件'）；title；
 *    refs = plans.tasks 里状态不是 cancelled、contract.inputs 有 ref === location 的任务 id（字符串升序）；
 *    subtitle = (sessionId !== null ? '已关联会话' : '未绑定') + （refs 非空 → ` · ${refs.join('、')} 的契约输入`；
 *    refs 为空且 sessionId 为 null → ' · 等待被任务引用'；否则不加）；
 *    at = createdAt；linked = sessionId !== null；target asset；sessionId；removable true。
 *  - 决策记录（P7，1.4.0）：input.decisions（可选，projectDecisions 的结果）每条一条。entryId `decision:<decisionId>`；
 *    category 'decision'；subtype = 类别名（DECISION_CLASS_NAMES）；title = record.title；
 *    subtitle = `<状态名（提案 / 已落地 / 已驳回）> · <date>`，supersedes 非 null 时再加 ` · 推翻 <supersedes>`；
 *    at = updatedAt；linked = taskId !== null；target document（record.documentId）；sessionId null；removable false。
 *    记录正文的工作项不再单独出一条「工作项」。
 *  - 排序：at 降序，同时间按类别（decision / input / output / report / document）和 entryId 升序；document 排最后，保持改名前的列表顺序。
 */
import type {
  DecisionId,
  DecisionRecord,
  DomainEvent,
  IsoTime,
  ReviewVerdict,
  SessionId,
  TaskId,
  NewDomainEvent,
  ProjectId,
  StudioAsset,
  StudioEntry,
  TaskStatus,
  DocumentStage,
  DocumentView,
} from '../../protocol/index.js'
import type { Ports } from '../plan/ports.js'
import { DECISION_CLASS_NAMES, DECISION_STATUS_NAMES } from './decision.js'
import { ProjectionError } from '../plan/errors.js'
import type { Projection } from '../plan/plan-projection.js'
import { documentView, type DocumentProjection } from './document.js'

export interface StudioAssetProjection {
  readonly seq: number
  readonly assets: ReadonlyMap<string, StudioAsset>
}

export const EMPTY_STUDIO_ASSETS: StudioAssetProjection = Object.freeze({ seq: 0, assets: new Map() })

const STUDIO_ERROR_CODES = ['empty_field', 'invalid_link', 'duplicate', 'unknown_asset', 'no_change'] as const
export type StudioErrorCode = (typeof STUDIO_ERROR_CODES)[number]

export class StudioError extends Error {
  readonly code: StudioErrorCode
  constructor(code: StudioErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'StudioError'
    this.code = code
  }
}

export interface StudioCommandDeps {
  readonly projectId: ProjectId
  readonly ports: Pick<Ports, 'clock' | 'events' | 'publisher'>
  readonly newAssetId: () => string
}

export interface StudioCommands {
  addAsset(
    input: Pick<StudioAsset, 'role' | 'source' | 'title' | 'location' | 'sessionId' | 'taskId'>,
  ): Promise<{ readonly assetId: string }>
  removeAsset(input: { readonly assetId: string }): Promise<void>
  updateAsset(
    input: { readonly assetId: string } & Pick<StudioAsset, 'role' | 'title' | 'location'>,
  ): Promise<void>
}

const STAGE_NAMES: Record<DocumentStage, string> = {
  confirm: '待确认',
  feedback: '需反馈',
  active: '进行中',
  done: '已完成',
}

const DOCUMENT_SUBTYPES = {
  markdown: '文档',
  diagram: '图表',
  canvas: '画布',
} as const

const PROPOSAL_STATUS_NAMES = {
  open: '待审核',
  applied: '已应用',
  rejected: '已拒绝',
  stale: '已失效',
} as const

const TITLE_CHARS = 40

function truncate(text: string): string {
  return Array.from(text.replace(/\r\n|\r|\n/g, ' ')).slice(0, TITLE_CHARS).join('')
}

function assetSubtype(asset: StudioAsset): string {
  if (asset.source === 'link') return '链接'
  if (asset.source === 'upload') return '上传'
  if (asset.source === 'export') return '导出'
  const name = asset.location.slice(asset.location.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot === -1 ? '文件' : name.slice(dot + 1).toUpperCase()
}

/** 同 at 的类别顺序沿用改名前的 entryId 字典序；document 排最后，避免卡片换位。 */
const CATEGORY_SORT_ORDER: Readonly<Record<StudioEntry['category'], number>> = {
  decision: 0,
  input: 1,
  output: 2,
  report: 3,
  document: 4,
}

function compareEntries(left: StudioEntry, right: StudioEntry): number {
  if (left.at !== right.at) return left.at < right.at ? 1 : -1
  const byCategory = CATEGORY_SORT_ORDER[left.category] - CATEGORY_SORT_ORDER[right.category]
  if (byCategory !== 0) return byCategory
  return left.entryId < right.entryId ? -1 : left.entryId > right.entryId ? 1 : 0
}

export function documentStage(view: DocumentView, taskStatus: TaskStatus | null): DocumentStage {
  if (view.confirmedRevision === view.item.revision) return 'done'
  if (taskStatus === 'cancelled') return 'done'
  if (
    view.suggestions.some((suggestion) => suggestion.status === 'open')
    || view.elementSuggestions.some((suggestion) => suggestion.status === 'open')
  ) {
    return 'confirm'
  }
  if (view.threads.some((thread) => {
    if (thread.resolved) return false
    const last = thread.comments.at(-1)
    return last !== undefined && last.author !== 'user'
  })) {
    return 'feedback'
  }
  if (
    taskStatus === 'reported'
    || taskStatus === 'in_review'
    || taskStatus === 'merge_ready'
    || taskStatus === 'done'
  ) {
    return 'confirm'
  }
  return 'active'
}

export function projectStudioAssets(base: StudioAssetProjection, events: readonly DomainEvent[]): StudioAssetProjection {
  if (events.length === 0) return base

  const assets = new Map(base.assets)
  let seq = base.seq
  for (const event of events) {
    if (event.seq <= seq) {
      throw new ProjectionError(event.seq, `事件序号必须严格递增（当前 ${seq}）`)
    }
    seq = event.seq

    switch (event.type) {
      case 'studio.asset_added': {
        const { asset } = event.payload
        if (assets.has(asset.assetId)) {
          throw new ProjectionError(event.seq, `资料已存在：${asset.assetId}`)
        }
        assets.set(asset.assetId, asset)
        break
      }
      case 'studio.asset_removed': {
        if (!assets.has(event.payload.assetId)) {
          throw new ProjectionError(event.seq, `资料不存在：${event.payload.assetId}`)
        }
        assets.delete(event.payload.assetId)
        break
      }
      case 'studio.asset_updated': {
        const { asset } = event.payload
        if (!assets.has(asset.assetId)) {
          throw new ProjectionError(event.seq, `资料不存在：${asset.assetId}`)
        }
        assets.set(asset.assetId, asset)
        break
      }
      // 其他事件只推进 seq。
      default:
        break
    }
  }
  return { seq, assets }
}

export function createStudioCommands(deps: StudioCommandDeps): StudioCommands {
  const { projectId, ports } = deps

  const snapshot = async (): Promise<StudioAssetProjection> => projectStudioAssets(
    EMPTY_STUDIO_ASSETS,
    await ports.events.read(),
  )

  const append = async (events: readonly NewDomainEvent[]): Promise<void> => {
    const written = await ports.events.append(events)
    for (const event of written) ports.publisher.publish(projectId, { type: 'event', event })
  }

  return {
    async addAsset(input) {
      const projection = await snapshot()
      const title = input.title.trim()
      const location = input.location.trim()
      if (title === '' || location === '') {
        throw new StudioError('empty_field', '标题和位置不能为空')
      }
      if (input.source === 'link' && !location.startsWith('http://') && !location.startsWith('https://')) {
        throw new StudioError('invalid_link', '链接资料的位置必须以 http:// 或 https:// 开头')
      }
      if ([...projection.assets.values()].some((asset) => asset.location === location)) {
        throw new StudioError('duplicate', `资料位置已存在：${location}`)
      }

      const assetId = deps.newAssetId()
      const now = ports.clock.now()
      const asset: StudioAsset = {
        assetId,
        role: input.role,
        source: input.source,
        title,
        location,
        sessionId: input.sessionId,
        taskId: input.taskId,
        createdAt: now,
      }
      await append([{
        at: now,
        projectId,
        type: 'studio.asset_added',
        actor: 'user',
        payload: { asset },
      }])
      return { assetId }
    },

    async removeAsset(input) {
      const projection = await snapshot()
      if (!projection.assets.has(input.assetId)) {
        throw new StudioError('unknown_asset', `资料不存在：${input.assetId}`)
      }
      await append([{
        at: ports.clock.now(),
        projectId,
        type: 'studio.asset_removed',
        actor: 'user',
        payload: { assetId: input.assetId },
      }])
    },

    async updateAsset(input) {
      const projection = await snapshot()
      const current = projection.assets.get(input.assetId)
      if (current === undefined) {
        throw new StudioError('unknown_asset', `资料不存在：${input.assetId}`)
      }
      const title = input.title.trim()
      const location = input.location.trim()
      if (title === '' || location === '') {
        throw new StudioError('empty_field', '标题和位置不能为空')
      }
      if (current.source === 'link' && !location.startsWith('http://') && !location.startsWith('https://')) {
        throw new StudioError('invalid_link', '链接资料的位置必须以 http:// 或 https:// 开头')
      }
      if ([...projection.assets.values()].some((asset) => asset.assetId !== current.assetId && asset.location === location)) {
        throw new StudioError('duplicate', `资料位置已存在：${location}`)
      }
      if (input.role === current.role && title === current.title && location === current.location) {
        throw new StudioError('no_change', '没有改动')
      }

      const asset: StudioAsset = { ...current, role: input.role, title, location }
      await append([{
        at: ports.clock.now(),
        projectId,
        type: 'studio.asset_updated',
        actor: 'user',
        payload: { asset },
      }])
    },
  }
}

export interface ReviewReport {
  readonly seq: number
  readonly at: IsoTime
  readonly taskId: TaskId
  readonly verdict: ReviewVerdict
  readonly topicName: string | null
  readonly sessionId: SessionId | null
}

/** 从事件日志取出历次评审，按 seq 顺序。 */
export function projectReviews(events: readonly DomainEvent[]): ReviewReport[] {
  return events.flatMap((event) => event.type === 'review.recorded'
    ? [{
        seq: event.seq,
        at: event.at,
        taskId: event.payload.taskId,
        verdict: event.payload.verdict,
        topicName: event.payload.topicName,
        sessionId: event.payload.sessionId,
      }]
    : [])
}

function decisionEntries(decisions: ReadonlyMap<DecisionId, DecisionRecord>): StudioEntry[] {
  const entries: StudioEntry[] = []
  for (const record of decisions.values()) {
    entries.push({
      entryId: `decision:${record.decisionId}`,
      category: 'decision',
      subtype: DECISION_CLASS_NAMES[record.class],
      title: record.title,
      subtitle: `${DECISION_STATUS_NAMES[record.status]} · ${record.date}${record.supersedes === null ? '' : ` · 推翻 ${record.supersedes}`}`,
      at: record.updatedAt,
      linked: record.taskId !== null,
      target: { kind: 'document', documentId: record.documentId },
      sessionId: null,
      removable: false,
    })
  }
  return entries
}

function documentEntries(
  plans: Projection,
  documents: DocumentProjection,
  decisions: ReadonlyMap<DecisionId, DecisionRecord>,
): StudioEntry[] {
  const entries: StudioEntry[] = []
  const decisionDocuments = new Set([...decisions.values()].map((record) => record.documentId))

  for (const item of documents.items.values()) {
    if (decisionDocuments.has(item.documentId)) continue
    const view = documentView(documents, item.documentId)
    if (view === null) continue
    const task = item.taskId === null ? undefined : plans.tasks.get(item.taskId)
    entries.push({
      entryId: `document:${item.documentId}`,
      category: 'document',
      subtype: DOCUMENT_SUBTYPES[item.kind],
      title: item.title,
      subtitle: `${task === undefined ? '手动打开' : `${task.taskId} ${task.title}`} · ${STAGE_NAMES[documentStage(view, task?.status ?? null)]}`,
      at: item.updatedAt,
      linked: item.taskId !== null,
      target: { kind: 'document', documentId: item.documentId },
      sessionId: null,
      removable: false,
    })
  }
  return entries
}

function proposalEntries(plans: Projection): StudioEntry[] {
  const entries: StudioEntry[] = []
  for (const proposal of plans.proposals.values()) {
    entries.push({
      entryId: `report:${proposal.proposalId}`,
      category: 'report',
      subtype: '重规划',
      title: `重规划：${truncate(proposal.patch.reason)}`,
      subtitle: `${PROPOSAL_STATUS_NAMES[proposal.status]} · 取消 ${proposal.cancelledTaskIds.length} 个任务 · 改动 ${proposal.tasks.length} 个任务`,
      at: proposal.resolvedAt ?? proposal.createdAt,
      linked: true,
      target: proposal.status === 'open'
        ? { kind: 'inbox', itemId: proposal.inboxItemId }
        : { kind: 'plan', planId: proposal.planId },
      sessionId: null,
      removable: false,
    })
  }
  return entries
}

function reviewEntries(plans: Projection, reviews: readonly ReviewReport[]): StudioEntry[] {
  const entries: StudioEntry[] = []
  for (const review of reviews) {
    const task = plans.tasks.get(review.taskId)
    if (task === undefined) continue
    // 间隔号的空格照设计稿：主题名的引号后面紧跟间隔号。
    const topic = review.topicName === null ? ' ' : ` · 主题「${review.topicName}」`
    entries.push({
      entryId: `report:review-${review.seq}`,
      category: 'report',
      subtype: '评审',
      title: `评审报告：${task.taskId} ${task.title}`,
      subtitle: `reviewer 子代理${topic}· ${review.verdict === 'pass' ? 'pass' : '退回'}`,
      at: review.at,
      linked: review.sessionId !== null,
      target: { kind: 'plan', planId: task.planId },
      sessionId: review.sessionId,
      removable: false,
    })
  }
  return entries
}

function assetEntries(plans: Projection, assets: StudioAssetProjection): StudioEntry[] {
  const entries: StudioEntry[] = []
  for (const asset of assets.assets.values()) {
    const refs = [...plans.tasks.values()]
      .filter((task) => task.status !== 'cancelled' && task.contract.inputs.some((ref) => ref.ref === asset.location))
      .map((task) => task.taskId)
      .sort()
    const linked = asset.sessionId !== null
    const refsText = refs.length > 0
      ? ` · ${refs.join('、')} 的契约输入`
      : linked ? '' : ' · 等待被任务引用'
    entries.push({
      entryId: `${asset.role}:${asset.assetId}`,
      category: asset.role,
      subtype: assetSubtype(asset),
      title: asset.title,
      subtitle: `${linked ? '已关联会话' : '未绑定'}${refsText}`,
      at: asset.createdAt,
      linked,
      target: { kind: 'asset', assetId: asset.assetId },
      sessionId: asset.sessionId,
      removable: true,
    })
  }
  return entries
}

export function studioEntries(input: {
  readonly plans: Projection
  readonly documents: DocumentProjection
  readonly assets: StudioAssetProjection
  readonly decisions?: ReadonlyMap<DecisionId, DecisionRecord>
  readonly reviews?: readonly ReviewReport[]
}): StudioEntry[] {
  const decisions = input.decisions ?? new Map<DecisionId, DecisionRecord>()
  return [
    ...decisionEntries(decisions),
    ...documentEntries(input.plans, input.documents, decisions),
    ...proposalEntries(input.plans),
    ...reviewEntries(input.plans, input.reviews ?? []),
    ...assetEntries(input.plans, input.assets),
  ].sort(compareEntries)
}
