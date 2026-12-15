/**
 * 工作项编辑态的右栏：批注卡片、建议卡片、已解决/已脱离归档与页脚。
 *
 * 卡片按锚点所在块的纵坐标绝对定位（`top` 由 editable-aside 的排布算出）；
 * 每张批注卡自带宽度的回复框，附件上传走工作项动作的 uploadAttachment。
 */
import type { MouseEvent, ReactElement, ReactNode, RefObject } from 'react'
import type { AnnotationComment, AnnotationThread, CommentAttachmentInput } from '../../protocol/index.ts'
import { formatClock } from '../plan/plan-view-data.ts'
import { AttachmentList } from './comment-attachments.tsx'
import { EditReplyBox } from './edit-reply-box.tsx'
import type { DocumentActions, UploadAttachment } from './document-actions.ts'
import { authorBadge, authorLabel } from './editable-blocks.ts'
import {
  archiveVisible,
  cardDisabled,
  suggestionBody,
  type AsideCard,
  type SuggestionCard,
  type ThreadCard,
} from './editable-aside.ts'

/** 侧栏每张卡片共用的动作与展示上下文。 */
interface CardCommon {
  readonly topicName: string | null
  readonly utcOffsetMinutes: number
  readonly actions: DocumentActions | null
  readonly upload: UploadAttachment | null
  readonly busyCard: string | null
  readonly onActivate: (id: string) => void
  readonly onRegister: (id: string, el: HTMLElement | null) => void
  readonly onCardAction: (cardId: string, fn: () => Promise<unknown>) => void
}

interface ThreadHeadProps {
  readonly comment: AnnotationComment
  readonly topicName: string | null
  readonly utcOffsetMinutes: number
  readonly disabled: boolean
  readonly onResolve: () => void
}

interface AuthorMetaProps {
  readonly comment: AnnotationComment
  readonly topicName: string | null
  readonly utcOffsetMinutes: number
}

/** 评论头部的作者徽标、名称与时间。 */
function AuthorMeta(props: AuthorMetaProps): ReactElement {
  const { comment } = props
  return (
    <>
      <span className="cwl-edit-avatar" data-author={comment.author}>{authorBadge(comment.author)}</span>
      <span className="cwl-edit-card-author">{authorLabel(comment.author, props.topicName)}</span>
      <span className="cwl-edit-card-time">{formatClock(comment.createdAt, props.utcOffsetMinutes)}</span>
    </>
  )
}

interface CardShellCoreProps {
  readonly active: boolean
  readonly top: number
  readonly onRegister: (el: HTMLElement | null) => void
  readonly onActivate: () => void
}

interface CardShellProps extends CardShellCoreProps {
  readonly testId: string
  readonly children: ReactNode
}

/** 批注卡与建议卡共用的定位外壳。 */
function CardShell(props: CardShellProps): ReactElement {
  return (
    <div
      className="cwl-edit-card"
      data-active={props.active ? 'true' : undefined}
      style={{ top: props.top }}
      data-testid={props.testId}
      ref={props.onRegister}
      onClick={props.onActivate}
    >
      {props.children}
    </div>
  )
}

interface ShellSourceProps extends CardCommon {
  readonly card: { readonly id: string }
  readonly active: boolean
  readonly top: number
}

/** 把卡片的激活态与注册回调整理成外壳参数。 */
function cardShellProps(props: ShellSourceProps): CardShellCoreProps {
  return {
    active: props.active,
    top: props.top,
    onRegister: (el) => props.onRegister(props.card.id, el),
    onActivate: () => props.onActivate(props.card.id),
  }
}

/** 批注卡的第一条评论：作者、时间与解决按钮。 */
function ThreadHead(props: ThreadHeadProps): ReactElement {
  const { comment } = props
  const resolve = (event: MouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation()
    props.onResolve()
  }
  return (
    <>
      <div className="cwl-edit-card-who">
        <AuthorMeta comment={comment} topicName={props.topicName} utcOffsetMinutes={props.utcOffsetMinutes} />
        <span className="cwl-edit-card-tools">
          <button
            type="button"
            className="cwl-edit-card-icon"
            aria-label="表情回应"
            disabled
            title="表情回应暂未接入协议"
          >
            ☺
          </button>
          <button
            type="button"
            className="cwl-edit-card-icon"
            aria-label="解决"
            disabled={props.disabled}
            title="解决此批注"
            onClick={resolve}
          >
            ✓
          </button>
        </span>
      </div>
      <div className="cwl-edit-card-body">{comment.body}<AttachmentList items={comment.attachments} /></div>
    </>
  )
}

interface ThreadReplyProps {
  readonly comment: AnnotationComment
  readonly topicName: string | null
  readonly utcOffsetMinutes: number
}

/** 批注卡里的后续回复。 */
function ThreadReply(props: ThreadReplyProps): ReactElement {
  const { comment } = props
  return (
    <div className="cwl-edit-card-reply">
      <div className="cwl-edit-card-who cwl-edit-card-who-sep">
        <AuthorMeta comment={comment} topicName={props.topicName} utcOffsetMinutes={props.utcOffsetMinutes} />
      </div>
      <div className="cwl-edit-card-body">{comment.body}<AttachmentList items={comment.attachments} /></div>
    </div>
  )
}

export interface EditThreadCardProps extends CardCommon {
  readonly card: ThreadCard
  readonly active: boolean
  readonly top: number
}

/** 一张批注卡：第一条评论、后续回复与回复框。 */
function EditThreadCard(props: EditThreadCardProps): ReactElement {
  const { thread } = props.card
  const actions = props.actions
  const first = thread.comments[0]
  const rest = thread.comments.slice(1)
  const disabled = cardDisabled(actions, props.busyCard)
  const resolve = (): void => {
    if (actions !== null) props.onCardAction(props.card.id, () => actions.resolveThread(thread.threadId, true))
  }
  const send = (body: string, attachments: readonly CommentAttachmentInput[], done: () => void): void => {
    if (actions !== null) {
      props.onCardAction(thread.threadId, () => actions.reply(thread.threadId, body, attachments).then(done))
    }
  }
  return (
    <CardShell {...cardShellProps(props)} testId={`edit-thread-card-${props.card.id}`}>
      {first === undefined ? null : (
        <ThreadHead
          comment={first}
          topicName={props.topicName}
          utcOffsetMinutes={props.utcOffsetMinutes}
          disabled={disabled}
          onResolve={resolve}
        />
      )}
      {rest.map((comment) => (
        <ThreadReply
          key={comment.commentId}
          comment={comment}
          topicName={props.topicName}
          utcOffsetMinutes={props.utcOffsetMinutes}
        />
      ))}
      <EditReplyBox disabled={disabled} upload={props.upload} onSend={send} />
    </CardShell>
  )
}

export interface EditSuggestionCardProps extends CardCommon {
  readonly card: SuggestionCard
  readonly active: boolean
  readonly top: number
}

/** 一张建议卡：理由/替换文本与接受、拒绝按钮。 */
function EditSuggestionCard(props: EditSuggestionCardProps): ReactElement {
  const { suggestion } = props.card
  const actions = props.actions
  const disabled = cardDisabled(actions, props.busyCard)
  const reject = (event: MouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation()
    if (actions !== null) props.onCardAction(props.card.id, () => actions.resolveSuggestion(suggestion.suggestionId, false))
  }
  const accept = (event: MouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation()
    if (actions !== null) props.onCardAction(props.card.id, () => actions.resolveSuggestion(suggestion.suggestionId, true))
  }
  return (
    <CardShell {...cardShellProps(props)} testId={`edit-suggestion-card-${props.card.id}`}>
      <div className="cwl-edit-card-who">
        <span className="cwl-edit-avatar" data-author={suggestion.author}>{authorBadge(suggestion.author)}</span>
        <span className="cwl-edit-card-author">{authorLabel(suggestion.author, props.topicName)} · 建议</span>
        <span className="cwl-edit-card-time">{formatClock(suggestion.createdAt, props.utcOffsetMinutes)}</span>
      </div>
      <div className="cwl-edit-card-body">{suggestionBody(suggestion)}</div>
      <div className="cwl-edit-card-actions">
        <button
          type="button"
          className="cwl-edit-card-btn cwl-edit-card-btn-secondary"
          disabled={disabled}
          onClick={reject}
        >
          拒绝
        </button>
        <button
          type="button"
          className="cwl-edit-card-btn cwl-edit-card-btn-primary"
          disabled={disabled}
          onClick={accept}
        >
          接受
        </button>
      </div>
    </CardShell>
  )
}

interface EditArchiveProps {
  readonly resolved: readonly AnnotationThread[]
  readonly stale: readonly AnnotationThread[]
  readonly showAllThreads: boolean
}

/** 已解决/已脱离的批注归档；只在「全部批注」打开且非空时显示。 */
function EditArchive(props: EditArchiveProps): ReactElement | null {
  if (!archiveVisible(props.showAllThreads, props.resolved, props.stale)) return null
  return (
    <div className="cwl-edit-aside-archive" data-testid="edit-aside-archive">
      {[...props.resolved, ...props.stale].map((thread) => (
        <div key={thread.threadId} className="cwl-edit-archive-row">
          <span className="cwl-edit-archive-tag">{thread.resolved ? '已解决' : '已脱离'}</span>
          <span className="cwl-edit-archive-text">{thread.comments[0]?.body ?? ''}</span>
        </div>
      ))}
    </div>
  )
}

interface EditAsideFooterProps {
  readonly resolved: readonly AnnotationThread[]
  readonly stale: readonly AnnotationThread[]
  readonly onToggleAll: () => void
}

/** 侧栏页脚：已解决/已脱离计数与「全部批注」开关。 */
function EditAsideFooter(props: EditAsideFooterProps): ReactElement {
  return (
    <div className="cwl-edit-aside-foot" data-testid="edit-aside-foot">
      <span>已解决 {props.resolved.length} · 已脱离 {props.stale.length}</span>
      <button
        type="button"
        className="cwl-edit-aside-all"
        data-testid="edit-aside-all"
        onClick={props.onToggleAll}
      >
        全部批注
      </button>
    </div>
  )
}

interface AsideCardViewProps extends CardCommon {
  readonly card: AsideCard
  readonly effectiveActiveCard: string | null
  readonly cardTops: ReadonlyMap<string, number>
}

/** 按卡片种类渲染批注卡或建议卡，并算出激活态与纵坐标。 */
function AsideCardView({ card, effectiveActiveCard, cardTops, ...common }: AsideCardViewProps): ReactElement {
  const active = effectiveActiveCard === card.id
  const top = cardTops.get(card.id) ?? 0
  if (card.kind === 'thread') return <EditThreadCard {...common} card={card} active={active} top={top} />
  return <EditSuggestionCard {...common} card={card} active={active} top={top} />
}

export interface EditAsideProps extends CardCommon {
  readonly wide: boolean
  readonly showThreads: boolean
  readonly asideListRef: RefObject<HTMLDivElement>
  readonly asideMinHeight: number
  readonly cards: readonly AsideCard[]
  readonly effectiveActiveCard: string | null
  readonly cardTops: ReadonlyMap<string, number>
  readonly cardError: string | null
  readonly resolved: readonly AnnotationThread[]
  readonly stale: readonly AnnotationThread[]
  readonly showAllThreads: boolean
  readonly onToggleAll: () => void
}

/** 右侧批注/建议栏的滚动列表。 */
function AsideList(props: EditAsideProps): ReactElement {
  const common: CardCommon = {
    topicName: props.topicName,
    utcOffsetMinutes: props.utcOffsetMinutes,
    actions: props.actions,
    upload: props.upload,
    busyCard: props.busyCard,
    onActivate: props.onActivate,
    onRegister: props.onRegister,
    onCardAction: props.onCardAction,
  }
  return (
    <div
      className="cwl-edit-aside-list"
      data-testid="edit-aside-list"
      ref={props.asideListRef}
      style={{ minHeight: props.asideMinHeight }}
    >
      {props.cards.map((card) => (
        <AsideCardView
          key={card.id}
          {...common}
          card={card}
          effectiveActiveCard={props.effectiveActiveCard}
          cardTops={props.cardTops}
        />
      ))}
    </div>
  )
}

/** 右侧批注/建议栏：卡片、错误、归档与页脚。 */
export function EditAside(props: EditAsideProps): ReactElement | null {
  if (!props.wide || !props.showThreads) return null
  return (
    <aside className="cwl-edit-aside" aria-label="批注" data-testid="edit-aside">
      <AsideList {...props} />
      {props.cardError === null ? null : <p className="cwl-anno-error" role="alert">{props.cardError}</p>}
      <EditArchive resolved={props.resolved} stale={props.stale} showAllThreads={props.showAllThreads} />
      <EditAsideFooter resolved={props.resolved} stale={props.stale} onToggleAll={props.onToggleAll} />
    </aside>
  )
}
