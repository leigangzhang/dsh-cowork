/**
 * Annotation cards (L12a, split out of the lab annotation layer): the shared
 * card frame, thread card (head/replies/tags/linked suggestions/compose) and
 * the standalone suggestion card. The draft card lives in
 * annotation-draft-card.tsx.
 */
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import type { AnnotationComment, AnnotationThread, DocumentAuthor, Suggestion } from '../../protocol/index.ts'
import { formatClock } from '../plan/plan-view-data.ts'
import { AttachmentList, AttachmentTray, useAttachments } from './comment-attachments.tsx'
import { CommentInput } from './comment-input.tsx'
import type { DocumentActions, UploadAttachment } from './document-actions.ts'
import { documentErrorText } from './document-actions.ts'
import { AUTHOR_LABEL, AVATAR_CHAR, SUGGESTION_STATUS_LABEL, shortQuote } from './annotation-summary.ts'
import { Button } from '../ui/button.tsx'
import { Chip } from '../ui/chip.tsx'
import { canSendComment } from './annotation-ui.ts'

/** Placement props every card frame needs. */
export interface CardFrameProps {
  readonly active: boolean
  readonly floating: boolean
  readonly cardRef?: ((el: HTMLElement | null) => void) | undefined
  readonly top?: number | undefined
  readonly onActivate: () => void
}

function activeFlag(active: boolean): 'true' | undefined {
  return active ? 'true' : undefined
}

function frameStyle(top: number | undefined): { top: number } | undefined {
  return top === undefined ? undefined : { top }
}

/** The `<article>` wrapper shared by all cards: test hooks, active state and placement. */
export function CardFrame({ testId, kind, frame, children }: {
  readonly testId: string
  readonly kind: string
  readonly frame: CardFrameProps
  readonly children: ReactNode
}): ReactElement {
  return (
    <article
      ref={frame.cardRef}
      className="cwl-anno-card"
      data-testid={testId}
      data-kind={kind}
      data-active={activeFlag(frame.active)}
      data-floating={activeFlag(frame.floating)}
      style={frameStyle(frame.top)}
      onClick={frame.active ? undefined : frame.onActivate}
    >
      {children}
    </article>
  )
}

/** Busy/error state for one card action; errors use the shared Chinese panel copy. */
export function useBusy(): [busy: boolean, error: string | null, run: (task: () => Promise<unknown>) => void] {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const alive = useRef(true)
  useEffect(() => () => {
    alive.current = false
  }, [])
  const run = (task: () => Promise<unknown>): void => {
    setBusy(true)
    setError(null)
    task().then(
      () => {
        if (alive.current) setBusy(false)
      },
      (reason: unknown) => {
        if (!alive.current) return
        setBusy(false)
        setError(documentErrorText(reason))
      },
    )
  }
  return [busy, error, run]
}

function ActionError({ error }: { readonly error: string | null }): ReactElement | null {
  return error === null ? null : <span className="cwl-anno-error" role="alert">{error}</span>
}

function ThreadError({ error }: { readonly error: string | null }): ReactElement | null {
  return error === null ? null : <p className="cwl-anno-error" role="alert">{error}</p>
}

function Quote({ text, struck = false }: { readonly text: string; readonly struck?: boolean }): ReactElement {
  const short = text.length > 60 ? `${text.slice(0, 60)}…` : text
  return <p className="cwl-anno-quote" data-struck={struck ? 'true' : undefined}>{short}</p>
}

function SuggestionDiff({ suggestion }: { readonly suggestion: Suggestion }): ReactElement {
  return (
    <p className="cwl-anno-diff" data-testid={`suggestion-diff-${suggestion.suggestionId}`}>
      <del className="cwl-anno-del">{suggestion.anchor.quote}</del>
      {suggestion.replacement === '' ? null : <ins className="cwl-anno-ins">{suggestion.replacement}</ins>}
    </p>
  )
}

function SuggestionStatusChip({ suggestion }: { readonly suggestion: Suggestion }): ReactElement {
  return (
    <Chip
      className="cwl-chip"
      tone={suggestion.status === 'accepted' ? 'ok' : 'neutral'}
      testId={`suggestion-status-${suggestion.suggestionId}`}
    >
      {SUGGESTION_STATUS_LABEL[suggestion.status]}
    </Chip>
  )
}

function actionsDisabled(busy: boolean, actions: DocumentActions | null): boolean {
  return busy || actions === null
}

function SuggestionActions({ suggestion, actions }: {
  readonly suggestion: Suggestion
  readonly actions: DocumentActions | null
}): ReactElement {
  const [busy, error, run] = useBusy()
  if (suggestion.status !== 'open') return <SuggestionStatusChip suggestion={suggestion} />
  return (
    <div className="cwl-anno-actions">
      <Button
        variant="primary"
        className="cwl-btn"
        testId={`suggestion-accept-${suggestion.suggestionId}`}
        disabled={actionsDisabled(busy, actions)}
        onClick={(event) => {
          event.stopPropagation()
          if (actions !== null) run(() => actions.resolveSuggestion(suggestion.suggestionId, true))
        }}
      >
        接受
      </Button>
      <Button
        variant="secondary"
        className="cwl-btn"
        testId={`suggestion-reject-${suggestion.suggestionId}`}
        disabled={actionsDisabled(busy, actions)}
        onClick={(event) => {
          event.stopPropagation()
          if (actions !== null) run(() => actions.resolveSuggestion(suggestion.suggestionId, false))
        }}
      >
        拒绝
      </Button>
      <ActionError error={error} />
    </div>
  )
}

export function Avatar({ author }: { readonly author: DocumentAuthor }): ReactElement {
  return <span className="cwl-anno-avatar" data-author={author} aria-hidden="true">{AVATAR_CHAR[author]}</span>
}


function StaleQuote({ stale, thread }: { readonly stale: boolean; readonly thread: AnnotationThread }): ReactElement | null {
  if (!stale) return null
  if (thread.anchor === null) return null
  return <Quote text={thread.anchor.quote} struck />
}

function ThreadHeadTitle({ first, thread, utcOffsetMinutes }: {
  readonly first: AnnotationComment | undefined
  readonly thread: AnnotationThread
  readonly utcOffsetMinutes: number
}): ReactElement | null {
  if (first === undefined) return null
  return (
    <div className="cwl-anno-thread-head" title={`${AUTHOR_LABEL[first.author]} · ${formatClock(first.createdAt, utcOffsetMinutes)}`}>
      <Avatar author={first.author} />
      <span className="cwl-anno-author">{AUTHOR_LABEL[first.author]}</span>
      {thread.anchor === null ? null : <span className="cwl-anno-quote-inline">{shortQuote(thread.anchor.quote)}</span>}
    </div>
  )
}

function ThreadBody({ first }: { readonly first: AnnotationComment | undefined }): ReactElement | null {
  if (first === undefined) return null
  if (first.body === '') return null
  return <p className="cwl-anno-body">{first.body}</p>
}

function ThreadAttachments({ first }: { readonly first: AnnotationComment | undefined }): ReactElement | null {
  if (first === undefined) return null
  return <AttachmentList items={first.attachments} />
}

/** Thread card head: stale quote, author, anchor quote, first body and attachments. */
function ThreadHead(props: {
  readonly thread: AnnotationThread
  readonly first: AnnotationComment | undefined
  readonly stale: boolean
  readonly utcOffsetMinutes: number
}): ReactElement {
  const { thread, first, stale, utcOffsetMinutes } = props
  return (
    <>
      <StaleQuote stale={stale} thread={thread} />
      <ThreadHeadTitle first={first} thread={thread} utcOffsetMinutes={utcOffsetMinutes} />
      <ThreadBody first={first} />
      <ThreadAttachments first={first} />
    </>
  )
}

/** Replies fold to a count unless the card is active or carries a single suggestion; the active card always lists them. */
function ThreadReplies(props: {
  readonly rest: readonly AnnotationComment[]
  readonly active: boolean
  readonly openCount: number
  readonly utcOffsetMinutes: number
}): ReactElement | null {
  const { rest, active, openCount, utcOffsetMinutes } = props
  if (active || openCount !== 1) {
    return (
      <>
        {rest.map((comment) => (
          <div className="cwl-anno-reply" key={comment.commentId} title={formatClock(comment.createdAt, utcOffsetMinutes)}>
            <Avatar author={comment.author} />
            <span>{comment.body}<AttachmentList items={comment.attachments} /></span>
          </div>
        ))}
      </>
    )
  }
  return rest.length > 0 ? <p className="cwl-anno-more">{rest.length} 条回复</p> : null
}

function ThreadResolvedChip({ resolved }: { readonly resolved: boolean }): ReactElement | null {
  return resolved ? <Chip className="cwl-chip" tone="ok">已解决</Chip> : null
}

function ThreadMovedChip({ thread }: { readonly thread: AnnotationThread }): ReactElement | null {
  return thread.anchorStatus === 'moved'
    ? <Chip className="cwl-chip" tone="neutral" testId={`annotation-moved-${thread.threadId}`}>位置已更新</Chip>
    : null
}

function ThreadStaleChip({ stale }: { readonly stale: boolean }): ReactElement | null {
  return stale ? <Chip className="cwl-chip" tone="warn">原文已改动</Chip> : null
}

function ThreadAskedChip({ thread, utcOffsetMinutes }: {
  readonly thread: AnnotationThread
  readonly utcOffsetMinutes: number
}): ReactElement | null {
  if (thread.askedAt === null) return null
  return (
    <Chip className="cwl-chip" tone="model" testId={`annotation-asked-${thread.threadId}`}>
      已请主题修改 · {formatClock(thread.askedAt, utcOffsetMinutes)}
    </Chip>
  )
}

function ThreadSuggestionChip({ active, openCount }: { readonly active: boolean; readonly openCount: number }): ReactElement | null {
  return !active && openCount === 1 ? <Chip className="cwl-chip" tone="accent">1 条建议</Chip> : null
}

/** Thread card status tags. */
function ThreadTags(props: {
  readonly thread: AnnotationThread
  readonly active: boolean
  readonly openCount: number
  readonly utcOffsetMinutes: number
}): ReactElement {
  const { thread, active, openCount, utcOffsetMinutes } = props
  const stale = thread.anchorStatus === 'stale'
  return (
    <div className="cwl-anno-tags">
      <ThreadResolvedChip resolved={thread.resolved} />
      <ThreadMovedChip thread={thread} />
      <ThreadStaleChip stale={stale} />
      <ThreadAskedChip thread={thread} utcOffsetMinutes={utcOffsetMinutes} />
      <ThreadSuggestionChip active={active} openCount={openCount} />
    </div>
  )
}

function SuggestionRationale({ suggestion, active }: {
  readonly suggestion: Suggestion
  readonly active: boolean
}): ReactElement | null {
  if (!active) return null
  if (suggestion.rationale === '') return null
  return <p className="cwl-anno-rationale">{suggestion.rationale}</p>
}

function LinkedSuggestion({ suggestion, actions }: {
  readonly suggestion: Suggestion
  readonly actions: DocumentActions | null
}): ReactElement {
  return (
    <div className="cwl-anno-linked" data-testid={`linked-suggestion-${suggestion.suggestionId}`}>
      <p className="cwl-anno-linked-head">{AUTHOR_LABEL[suggestion.author]}的建议</p>
      <SuggestionDiff suggestion={suggestion} />
      <SuggestionRationale suggestion={suggestion} active />
      <SuggestionActions suggestion={suggestion} actions={actions} />
    </div>
  )
}

/** Suggestions attached to the active thread card. */
function LinkedSuggestions(props: {
  readonly active: boolean
  readonly linked: readonly Suggestion[]
  readonly actions: DocumentActions | null
}): ReactElement | null {
  if (!props.active) return null
  return (
    <>
      {props.linked.map((suggestion) => (
        <LinkedSuggestion key={suggestion.suggestionId} suggestion={suggestion} actions={props.actions} />
      ))}
    </>
  )
}

function ThreadAskButton({ thread, stale, actions, busy, run }: {
  readonly thread: AnnotationThread
  readonly stale: boolean
  readonly actions: DocumentActions
  readonly busy: boolean
  readonly run: (task: () => Promise<unknown>) => void
}): ReactElement | null {
  if (thread.resolved || stale) return null
  return (
    <Button
      variant="secondary"
      className="cwl-btn"
      testId={`annotation-ask-${thread.threadId}`}
      disabled={busy}
      title="把这条批注排队发给产出文档的主题，请它用建议模式修改"
      onClick={() => run(() => actions.askTopic(thread.threadId))}
    >
      让主题修改
    </Button>
  )
}

function threadResolveLabel(resolved: boolean): string {
  return resolved ? '重新打开' : '解决'
}

function ThreadResolveButton({ thread, actions, busy, run }: {
  readonly thread: AnnotationThread
  readonly actions: DocumentActions
  readonly busy: boolean
  readonly run: (task: () => Promise<unknown>) => void
}): ReactElement {
  return (
    <Button
      variant="ghost"
      className="cwl-btn"
      testId={`annotation-resolve-${thread.threadId}`}
      disabled={busy}
      onClick={() => run(() => actions.resolveThread(thread.threadId, !thread.resolved))}
    >
      {threadResolveLabel(thread.resolved)}
    </Button>
  )
}

/** Reply box and thread actions (reply / ask topic / resolve). */
function ThreadCompose(props: {
  readonly thread: AnnotationThread
  readonly actions: DocumentActions
  readonly busy: boolean
  readonly canReply: boolean
  readonly error: string | null
  readonly reply: string
  readonly onReply: (value: string) => void
  readonly onSubmit: () => void
  readonly pending: ReturnType<typeof useAttachments>
  readonly run: (task: () => Promise<unknown>) => void
  readonly stale: boolean
}): ReactElement {
  const { thread, actions, busy, canReply, error, reply, onReply, onSubmit, pending, run, stale } = props
  return (
    <div className="cwl-anno-compose">
      <div className="cwl-att-compose" onPaste={pending.onPaste}>
        <CommentInput
          label="回复"
          className="cwl-input"
          testId={`annotation-reply-${thread.threadId}`}
          placeholder="回复…"
          value={reply}
          disabled={busy}
          onValue={onReply}
          onSubmit={onSubmit}
        />
        <AttachmentTray pending={pending} disabled={busy} testId={`annotation-reply-${thread.threadId}`} />
      </div>
      <div className="cwl-anno-actions">
        <Button variant="primary" className="cwl-btn" testId={`annotation-send-${thread.threadId}`} disabled={busy || !canReply} onClick={onSubmit}>
          回复
        </Button>
        <ThreadAskButton thread={thread} stale={stale} actions={actions} busy={busy} run={run} />
        <ThreadResolveButton thread={thread} actions={actions} busy={busy} run={run} />
      </div>
      <ThreadError error={error} />
    </div>
  )
}

function attachmentUploader(actions: DocumentActions | null): UploadAttachment | null {
  return actions === null ? null : actions.uploadAttachment
}

function sendThreadReply(
  actions: DocumentActions | null,
  canReply: boolean,
  threadId: string,
  reply: string,
  pending: ReturnType<typeof useAttachments>,
  run: (task: () => Promise<unknown>) => void,
  clearReply: () => void,
): void {
  if (!canReply || actions === null) return
  run(async () => {
    await actions.reply(threadId, reply.trim(), pending.list)
    clearReply()
  })
}

/** One thread card: head, folded replies, tags, linked suggestions and the compose box. */
export function ThreadCard(
  props: CardFrameProps & {
    readonly thread: AnnotationThread
    readonly linked: readonly Suggestion[]
    readonly actions: DocumentActions | null
    readonly utcOffsetMinutes: number
  },
): ReactElement {
  const { thread, linked, actions, active, utcOffsetMinutes } = props
  const [reply, setReply] = useState('')
  const [busy, error, run] = useBusy()
  const att = useAttachments(attachmentUploader(actions))
  const canReply = canSendComment(att.reading, reply, att.list.length)
  const first = thread.comments[0]
  const rest = thread.comments.slice(1)
  const openSuggestions = linked.filter((suggestion) => suggestion.status === 'open')
  const stale = thread.anchorStatus === 'stale'
  const clearReply = (): void => {
    setReply('')
    att.clear()
  }
  const sendReply = (): void => {
    sendThreadReply(actions, canReply, thread.threadId, reply, att, run, clearReply)
  }
  const showCompose = active && actions !== null
  return (
    <CardFrame testId={`annotation-card-${thread.threadId}`} kind="thread" frame={props}>
      <ThreadHead thread={thread} first={first} stale={stale} utcOffsetMinutes={utcOffsetMinutes} />
      <ThreadReplies rest={rest} active={active} openCount={openSuggestions.length} utcOffsetMinutes={utcOffsetMinutes} />
      <ThreadTags thread={thread} active={active} openCount={openSuggestions.length} utcOffsetMinutes={utcOffsetMinutes} />
      <LinkedSuggestions active={active} linked={linked} actions={actions} />
      {showCompose ? (
        <ThreadCompose
          thread={thread}
          actions={actions}
          busy={busy}
          canReply={canReply}
          error={error}
          reply={reply}
          onReply={setReply}
          onSubmit={sendReply}
          pending={att}
          run={run}
          stale={stale}
        />
      ) : null}
    </CardFrame>
  )
}

/** Standalone suggestion card (no thread); actions appear only when active. */
export function SuggestionCard(
  props: CardFrameProps & {
    readonly suggestion: Suggestion
    readonly actions: DocumentActions | null
    readonly utcOffsetMinutes: number
  },
): ReactElement {
  const { suggestion, actions, active, utcOffsetMinutes } = props
  return (
    <CardFrame testId={`suggestion-card-${suggestion.suggestionId}`} kind="suggestion" frame={props}>
      <p className="cwl-anno-comment-head">
        <span className="cwl-anno-author">{AUTHOR_LABEL[suggestion.author]}的建议</span>
        <span className="cwl-anno-time">{formatClock(suggestion.createdAt, utcOffsetMinutes)}</span>
      </p>
      <SuggestionDiff suggestion={suggestion} />
      <SuggestionRationale suggestion={suggestion} active={active} />
      {active ? <SuggestionActions suggestion={suggestion} actions={actions} /> : null}
    </CardFrame>
  )
}
