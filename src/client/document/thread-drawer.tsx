/**
 * 源码模式和窄栏编辑模式的批注侧栏：这两处正文旁没有批注栏，点「批注」在右侧打开这一列。
 * 只处理批注（看、回复、解决）；主题的建议要对着正文看，留在阅读里处理。
 */
import { useState, type ReactElement } from 'react'
import type {
  AnnotationComment,
  AnnotationThread,
  CommentAttachmentInput,
  DocumentView,
} from '../../protocol/index.ts'
import { formatClock } from '../plan/plan-view-data.ts'
import { Button } from '../ui/button.tsx'
import { AttachmentList } from './comment-attachments.tsx'
import { documentErrorText, type DocumentActions } from './document-actions.ts'
import { EditReplyBox } from './edit-reply-box.tsx'
import {
  authorLabel,
  drawerDisabled,
  drawerReplyCall,
  drawerResolveCall,
  drawerSuggestionCount,
  drawerThreads,
  drawerUpload,
} from './thread-drawer-model.ts'

interface ThreadActionState {
  readonly busy: boolean
  readonly error: string | null
  readonly run: (action: () => Promise<unknown>) => void
}

function useThreadAction(): ThreadActionState {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = (action: () => Promise<unknown>): void => {
    setBusy(true)
    setError(null)
    action().then(
      () => setBusy(false),
      (reason: unknown) => {
        setBusy(false)
        setError(documentErrorText(reason))
      },
    )
  }
  return { busy, error, run }
}

interface DrawerHandlers {
  readonly send: (body: string, attachments: readonly CommentAttachmentInput[], done: () => void) => void
  readonly resolve: () => void
}

function useDrawerHandlers(
  actions: DocumentActions | null,
  threadId: string,
  run: (action: () => Promise<unknown>) => void,
): DrawerHandlers {
  const send = (body: string, attachments: readonly CommentAttachmentInput[], done: () => void): void => {
    const action = drawerReplyCall(actions, threadId, body, attachments, done)
    if (action !== null) run(action)
  }
  const resolve = (): void => {
    const action = drawerResolveCall(actions, threadId)
    if (action !== null) run(action)
  }
  return { send, resolve }
}

function DrawerComment({ comment, utcOffsetMinutes }: {
  readonly comment: AnnotationComment
  readonly utcOffsetMinutes: number
}): ReactElement {
  return (
    <div>
      <p className="cwl-thread-drawer-who">{authorLabel(comment.author)} · {formatClock(comment.createdAt, utcOffsetMinutes)}</p>
      {comment.body === '' ? null : <p className="cwl-thread-drawer-body">{comment.body}</p>}
      <AttachmentList items={comment.attachments} />
    </div>
  )
}

function DrawerThread({ thread, actions, utcOffsetMinutes }: {
  readonly thread: AnnotationThread
  readonly actions: DocumentActions | null
  readonly utcOffsetMinutes: number
}): ReactElement {
  const { busy, error, run } = useThreadAction()
  const disabled = drawerDisabled(actions, busy)
  const { send, resolve } = useDrawerHandlers(actions, thread.threadId, run)
  return (
    <article className="cwl-thread-drawer-card" data-testid={`drawer-thread-${thread.threadId}`}>
      {thread.anchor === null ? null : <p className="cwl-thread-drawer-quote">{thread.anchor.quote}</p>}
      {thread.comments.map((comment) => (
        <DrawerComment key={comment.commentId} comment={comment} utcOffsetMinutes={utcOffsetMinutes} />
      ))}
      <EditReplyBox disabled={disabled} upload={drawerUpload(actions)} onSend={send} />
      <Button
        variant="ghost"
        className="cwl-btn cwl-thread-drawer-resolve"
        testId={`drawer-resolve-${thread.threadId}`}
        disabled={disabled}
        onClick={resolve}
      >
        解决
      </Button>
      {error === null ? null : <p className="cwl-anno-error" role="alert">{error}</p>}
    </article>
  )
}

export function ThreadDrawer({ view, actions, utcOffsetMinutes }: {
  readonly view: DocumentView
  readonly actions: DocumentActions | null
  readonly utcOffsetMinutes: number
}): ReactElement {
  const threads = drawerThreads(view)
  const suggestions = drawerSuggestionCount(view)
  return (
    <aside className="cwl-thread-drawer" aria-label="批注" data-testid="thread-drawer">
      {threads.length === 0 ? <p className="cwl-thread-drawer-note">没有未解决的批注。</p> : null}
      {threads.map((thread) => (
        <DrawerThread key={thread.threadId} thread={thread} actions={actions} utcOffsetMinutes={utcOffsetMinutes} />
      ))}
      {suggestions > 0 ? <p className="cwl-thread-drawer-note">另有 {suggestions} 处主题建议，切到「阅读」处理。</p> : null}
    </aside>
  )
}
