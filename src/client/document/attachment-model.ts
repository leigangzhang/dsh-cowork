/**
 * Comment-attachment validation and labels (protocol 1.12.0): accepted names,
 * the size/count ceilings, preview detection, size copy and the pure
 * file-list check the comment tray calls before uploading.
 *
 * The upload itself happens per file in comment-attachments.tsx; everything
 * that decides which files are eligible lives here so it is unit-tested.
 */
import {
  COMMENT_ATTACHMENT_MAX_BYTES,
  COMMENT_ATTACHMENT_MAX_COUNT,
} from '../../protocol/index.ts'

export { COMMENT_ATTACHMENT_MAX_BYTES, COMMENT_ATTACHMENT_MAX_COUNT }

/** The file-picker filter; mirrors the names `ALLOWED_NAME` accepts. */
export const ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,.txt,.md,.markdown,.csv,.tsv,.json'

/** Accepted file extensions (images and plain-text formats). */
export const ALLOWED_NAME = /\.(png|jpe?g|webp|gif|txt|md|markdown|csv|tsv|json)$/i

export const UNSUPPORTED_ATTACHMENT_TEXT = '只支持图片和文本类文件，单个不超过 2 MB'
export const TOO_MANY_ATTACHMENTS_TEXT = `最多 ${COMMENT_ATTACHMENT_MAX_COUNT} 个附件`

/** The file-shaped value the preview check needs (an upload or a stored attachment). */
export interface AttachmentMedia {
  readonly mediaType: string
}

/** Whether an attachment previews as an image (png / jpeg / webp / gif). */
export function isImage(file: AttachmentMedia): boolean {
  return /^image\/(png|jpeg|webp|gif)$/.test(file.mediaType)
}

/** Size copy: MB with one decimal at or above 1 MiB, otherwise KB (at least 1). */
export function sizeLabel(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

export interface AttachmentValidation {
  /** Files to read/upload, in input order, never more than the remaining room. */
  readonly accepted: readonly File[]
  /** The one error line to show, or null when the accepted list is exactly the input. */
  readonly error: string | null
}

/**
 * Split the picked files into the ones to upload and the error to show.
 * Unsupported/oversized files produce the type/size line; files beyond the
 * remaining room produce the count line. The accepted list is already capped
 * at the room left by `currentCount` and `inFlightCount` — files from an
 * earlier pick whose upload has not finished already occupy that room even
 * though they are not in the stored list yet.
 */
export function validateAttachmentFiles(
  files: readonly File[],
  currentCount: number,
  inFlightCount = 0,
): AttachmentValidation {
  const accepted = files.filter((file) => ALLOWED_NAME.test(file.name) && file.size <= COMMENT_ATTACHMENT_MAX_BYTES)
  const room = Math.max(0, COMMENT_ATTACHMENT_MAX_COUNT - currentCount - Math.max(0, inFlightCount))
  const error = accepted.length < files.length
    ? UNSUPPORTED_ATTACHMENT_TEXT
    : accepted.length > room
      ? TOO_MANY_ATTACHMENTS_TEXT
      : null
  return { accepted: accepted.slice(0, room), error }
}
