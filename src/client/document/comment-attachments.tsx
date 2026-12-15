/**
 * Comment attachments (protocol 1.12.0): paste or pick files, upload them one
 * by one in order, and render the pending tray and the stored attachments.
 *
 * The list holds uploaded `CommentAttachmentInput` values (name, mediaType,
 * size, url), never data URLs: the upload route stores the bytes and returns
 * the reference. With no upload function the tray is disabled and no file is
 * read.
 */
import { useRef, useState, type ChangeEvent, type ClipboardEvent, type ReactElement } from 'react'
import {
  type CommentAttachment,
  type CommentAttachmentInput,
} from '../../protocol/index.ts'
import { Button } from '../ui/button.tsx'
import {
  ACCEPT,
  isImage,
  sizeLabel,
  validateAttachmentFiles,
} from './attachment-model.ts'
import { documentErrorText, type UploadAttachment } from './document-actions.ts'

export interface PendingAttachments {
  readonly list: readonly CommentAttachmentInput[]
  readonly reading: boolean
  readonly error: string | null
  readonly add: (files: readonly File[]) => void
  readonly remove: (index: number) => void
  readonly clear: () => void
  /** 挂在输入框外层：剪贴板里有文件时收进清单。 */
  readonly onPaste: (event: ClipboardEvent) => void
}

/** Upload the accepted files one at a time so the tray keeps the pick order. */
async function uploadInOrder(
  upload: UploadAttachment,
  files: readonly File[],
): Promise<readonly CommentAttachmentInput[]> {
  const uploaded: CommentAttachmentInput[] = []
  for (const file of files) uploaded.push(await upload(file))
  return uploaded
}

export function useAttachments(upload: UploadAttachment | null): PendingAttachments {
  const [list, setList] = useState<readonly CommentAttachmentInput[]>([])
  const [reading, setReading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The list state lags a pick by a render; the refs hold the synchronous room
  // accounting so a second pick while an upload is in flight cannot exceed the cap.
  const listRef = useRef<readonly CommentAttachmentInput[]>([])
  const inFlightRef = useRef(0)

  const replaceList = (next: readonly CommentAttachmentInput[]): void => {
    listRef.current = next
    setList(next)
  }

  const add = (files: readonly File[]): void => {
    if (upload === null || files.length === 0) return
    const { accepted, error: invalid } = validateAttachmentFiles(
      files,
      listRef.current.length,
      inFlightRef.current,
    )
    setError(invalid)
    if (accepted.length === 0) return
    inFlightRef.current += accepted.length
    setReading(true)
    void uploadInOrder(upload, accepted).then(
      (uploaded) => {
        inFlightRef.current -= accepted.length
        replaceList([...listRef.current, ...uploaded])
        if (inFlightRef.current === 0) setReading(false)
      },
      (reason: unknown) => {
        inFlightRef.current -= accepted.length
        setError(documentErrorText(reason))
        if (inFlightRef.current === 0) setReading(false)
      },
    )
  }

  return {
    list,
    reading,
    error,
    add,
    remove: (index) => replaceList(listRef.current.filter((_, at) => at !== index)),
    clear: () => {
      replaceList([])
      setError(null)
    },
    onPaste: (event) => {
      const files = Array.from(event.clipboardData.files)
      if (files.length === 0) return
      event.preventDefault()
      add(files)
    },
  }
}

function PendingChip(props: {
  readonly file: CommentAttachmentInput
  readonly index: number
  readonly disabled: boolean
  readonly testId: string
  readonly onRemove: (index: number) => void
}): ReactElement {
  return (
    <span className="cwl-att-chip" data-testid={props.testId}>
      {isImage(props.file) ? <img src={props.file.url} alt="" /> : null}
      <span className="cwl-att-name" title={props.file.name}>{props.file.name}</span>
      <button
        type="button"
        aria-label={`移除附件 ${props.file.name}`}
        disabled={props.disabled}
        onClick={() => props.onRemove(props.index)}
      >
        ✕
      </button>
    </span>
  )
}

/** 输入框下面的「附件」按钮和待发清单。 */
export function AttachmentTray({ pending, disabled, testId }: {
  readonly pending: PendingAttachments
  readonly disabled: boolean
  readonly testId: string
}): ReactElement {
  const inputRef = useRef<HTMLInputElement>(null)
  const openPicker = (): void => {
    inputRef.current?.click()
  }
  const onFileChange = (event: ChangeEvent<HTMLInputElement>): void => {
    pending.add(Array.from(event.target.files ?? []))
    event.target.value = ''
  }
  return (
    <div className="cwl-att-tray" onClick={(event) => event.stopPropagation()}>
      <Button
        variant="ghost"
        className="cwl-btn cwl-att-pick"
        testId={`${testId}-attach`}
        disabled={disabled}
        onClick={openPicker}
      >
        ＋ 图片 / 文件
      </Button>
      <input
        ref={inputRef}
        type="file"
        multiple
        hidden
        accept={ACCEPT}
        data-testid={`${testId}-file`}
        onChange={onFileChange}
      />
      {pending.list.map((file, index) => (
        <PendingChip
          key={`${file.name}-${index}`}
          file={file}
          index={index}
          disabled={disabled}
          testId={`${testId}-pending`}
          onRemove={pending.remove}
        />
      ))}
      {pending.reading ? <span className="cwl-att-note">读取中…</span> : null}
      {pending.error === null ? null : <span className="cwl-att-note" role="alert">{pending.error}</span>}
    </div>
  )
}

function hasAttachments(items: readonly CommentAttachment[] | undefined): items is readonly CommentAttachment[] {
  return items !== undefined && items.length > 0
}

function AttachmentThumb({ file, onPreview }: {
  readonly file: CommentAttachment
  readonly onPreview: (file: CommentAttachment) => void
}): ReactElement {
  return (
    <button
      type="button"
      className="cwl-att-thumb"
      aria-label={`查看图片 ${file.name}`}
      onClick={() => onPreview(file)}
    >
      <img src={file.url} alt={file.name} />
    </button>
  )
}

function AttachmentLink({ file }: { readonly file: CommentAttachment }): ReactElement {
  return (
    <a className="cwl-att-chip" href={file.url} download={file.name}>
      <span className="cwl-att-name" title={file.name}>{file.name}</span>
      <span className="cwl-att-note">{sizeLabel(file.size)}</span>
    </a>
  )
}

function AttachmentPreview({ preview, onClose }: {
  readonly preview: CommentAttachment
  readonly onClose: () => void
}): ReactElement {
  return (
    <dialog
      className="cwl-att-preview"
      aria-label={preview.name}
      ref={(node) => {
        if (node !== null && !node.open) node.showModal()
      }}
      onClose={onClose}
      onClick={onClose}
    >
      <img src={preview.url} alt={preview.name} />
      <p>{preview.name} · {sizeLabel(preview.size)}</p>
    </dialog>
  )
}

/** 评论里的附件：图片给缩略图（点开看大图），其他文件点了下载。 */
export function AttachmentList({ items }: {
  readonly items: readonly CommentAttachment[] | undefined
}): ReactElement | null {
  const [preview, setPreview] = useState<CommentAttachment | null>(null)
  const close = (): void => setPreview(null)
  if (!hasAttachments(items)) return null
  return (
    <div className="cwl-att-list" data-testid="comment-attachments" onClick={(event) => event.stopPropagation()}>
      {items.map((file) => isImage(file) ? (
        <AttachmentThumb key={file.attachmentId} file={file} onPreview={setPreview} />
      ) : (
        <AttachmentLink key={file.attachmentId} file={file} />
      ))}
      {preview === null ? null : <AttachmentPreview preview={preview} onClose={close} />}
    </div>
  )
}
