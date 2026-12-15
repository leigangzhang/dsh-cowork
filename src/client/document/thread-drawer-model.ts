/**
 * 右侧批注列的纯逻辑：未解决批注、待处理建议数、作者标签与动作回调。
 * 不依赖 React 或 DOM，单测在 unit lane 覆盖。
 */
import type {
  AnnotationThread,
  CommentAttachmentInput,
  DocumentAuthor,
  DocumentView,
} from '../../protocol/index.ts'
import type { DocumentActions, UploadAttachment } from './document-actions.ts'

const AUTHOR_TEXT: Readonly<Record<DocumentAuthor, string>> = { user: '你', topic: '主题', master: '主会话' }

export function authorLabel(author: DocumentAuthor): string {
  return AUTHOR_TEXT[author]
}

/** 批注列只显示未解决的批注。 */
export function drawerThreads(view: DocumentView): readonly AnnotationThread[] {
  return view.threads.filter((thread) => !thread.resolved)
}

export function drawerSuggestionCount(view: DocumentView): number {
  return view.suggestions.filter((suggestion) => suggestion.status === 'open').length
}

/** 没有动作（只读）或正在提交时，回复框与「解决」都禁用。 */
export function drawerDisabled(actions: DocumentActions | null, busy: boolean): boolean {
  return actions === null || busy
}

/** 回复框的上传入口：没有动作时禁用附件按钮。 */
export function drawerUpload(actions: DocumentActions | null): UploadAttachment | null {
  return actions === null ? null : actions.uploadAttachment
}

/** 回复动作；没有动作时为 null，不发起调用。 */
export function drawerReplyCall(
  actions: DocumentActions | null,
  threadId: string,
  body: string,
  attachments: readonly CommentAttachmentInput[],
  done: () => void,
): (() => Promise<unknown>) | null {
  return actions === null
    ? null
    : () => actions.reply(threadId, body, attachments).then(done)
}

/** 解决动作；没有动作时为 null，不发起调用。 */
export function drawerResolveCall(
  actions: DocumentActions | null,
  threadId: string,
): (() => Promise<unknown>) | null {
  return actions === null ? null : () => actions.resolveThread(threadId, true)
}
