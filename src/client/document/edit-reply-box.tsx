/** 编辑态批注栏的回复框：输入框加附件；回车发送。 */
import { useState, type ReactElement } from 'react'
import type { CommentAttachmentInput } from '../../protocol/index.ts'
import { AttachmentTray, useAttachments } from './comment-attachments.tsx'
import { CommentInput } from './comment-input.tsx'
import type { UploadAttachment } from './document-actions.ts'

export function EditReplyBox({ disabled, upload, onSend }: {
  readonly disabled: boolean
  /** 上传入口；工作项动作不可用（或没有附件接口）时为 null，附件按钮禁用。 */
  readonly upload: UploadAttachment | null
  /** done 在发送成功后调用，清空输入。 */
  readonly onSend: (body: string, attachments: readonly CommentAttachmentInput[], done: () => void) => void
}): ReactElement {
  const [reply, setReply] = useState('')
  const att = useAttachments(upload)

  const canSend = !att.reading && (reply.trim() !== '' || att.list.length > 0)
  const send = (): void => {
    if (!canSend) return
    onSend(reply.trim(), att.list, () => {
      setReply('')
      att.clear()
    })
  }

  return (
    <div className="cwl-att-compose" onPaste={att.onPaste} onClick={(event) => event.stopPropagation()}>
      <CommentInput
        label="回复批注"
        className="cwl-edit-reply-input"
        placeholder="让主题修改，或回复…"
        value={reply}
        disabled={disabled}
        onValue={setReply}
        onSubmit={send}
      />
      <AttachmentTray pending={att} disabled={disabled} testId="edit-reply" />
    </div>
  )
}
