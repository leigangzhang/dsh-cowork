/**
 * The comment draft card (L12a, split out of the lab annotation layer). The
 * protocol has no route that creates a suggestion, so the lab's suggestion
 * draft is gone; only the comment draft (text + attachments) remains.
 */
import { useEffect, useRef, useState, type ReactElement, type RefObject } from 'react'
import type { CommentAttachmentInput } from '../../protocol/index.ts'
import { AttachmentTray, useAttachments, type PendingAttachments } from './comment-attachments.tsx'
import { CommentInput } from './comment-input.tsx'
import type { DocumentActions } from './document-actions.ts'
import { Button } from '../ui/button.tsx'
import { CardFrame, useBusy, type CardFrameProps } from './annotation-cards.tsx'
import { canSendComment } from './annotation-ui.ts'

function DraftHead(): ReactElement {
  return (
    <p className="cwl-anno-comment-head">
      <span className="cwl-anno-author">新批注</span>
    </p>
  )
}

function DraftInput(props: {
  readonly text: string
  readonly onText: (value: string) => void
  readonly busy: boolean
  readonly inputRef: RefObject<HTMLTextAreaElement>
  readonly onSubmit: () => void
  readonly pending: PendingAttachments
}): ReactElement {
  const { text, onText, busy, inputRef, onSubmit, pending } = props
  return (
    <div className="cwl-att-compose" onPaste={pending.onPaste}>
      <CommentInput
        label="批注内容"
        className="cwl-input"
        testId="annotation-draft-input"
        placeholder="写下批注…"
        value={text}
        disabled={busy}
        inputRef={inputRef}
        onValue={onText}
        onSubmit={onSubmit}
      />
      <AttachmentTray pending={pending} disabled={busy} testId="annotation-draft" />
    </div>
  )
}

function DraftError({ error }: { readonly error: string | null }): ReactElement | null {
  return error === null ? null : <p className="cwl-anno-error" role="alert">{error}</p>
}

function DraftActions(props: {
  readonly busy: boolean
  readonly canSubmit: boolean
  readonly error: string | null
  readonly onSubmit: () => void
  readonly onCancel: () => void
}): ReactElement {
  const { busy, canSubmit, error, onSubmit, onCancel } = props
  return (
    <>
      <div className="cwl-anno-actions">
        <Button variant="primary" className="cwl-btn" testId="annotation-draft-save" disabled={busy || !canSubmit} onClick={onSubmit}>
          批注
        </Button>
        <Button variant="ghost" className="cwl-btn" testId="annotation-draft-cancel" disabled={busy} onClick={onCancel}>
          取消
        </Button>
      </div>
      <DraftError error={error} />
    </>
  )
}

/** New comment card: focuses the input on open; Escape is handled by the layer root. */
export function DraftCard(
  props: CardFrameProps & {
    readonly actions: DocumentActions | null
    readonly onCancel: () => void
    readonly onSubmit: (text: string, attachments: readonly CommentAttachmentInput[]) => Promise<void>
  },
): ReactElement {
  const { actions, onCancel, onSubmit } = props
  const [text, setText] = useState('')
  const [busy, error, run] = useBusy()
  const inputRef = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    inputRef.current?.focus()
  }, [])
  const att = useAttachments(actions === null ? null : actions.uploadAttachment)
  const canSubmit = canSendComment(att.reading, text, att.list.length)
  const submit = (): void => {
    if (canSubmit) run(() => onSubmit(text.trim(), att.list))
  }
  return (
    <CardFrame testId="annotation-draft" kind="draft" frame={props}>
      <DraftHead />
      <DraftInput text={text} onText={setText} busy={busy} inputRef={inputRef} onSubmit={submit} pending={att} />
      <DraftActions busy={busy} canSubmit={canSubmit} error={error} onSubmit={submit} onCancel={onCancel} />
    </CardFrame>
  )
}
