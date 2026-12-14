/**
 * Annotation attachment storage for the plan layer (V0.7 L6/L10).
 *
 * Attachment bytes live under `<repo>/.dsh-cowork/attachments/<documentId>/<attachmentId>`,
 * one directory per document. Annotation records keep their `CommentAttachment`
 * reference (name, mediaType, size, url); the store owns the bytes behind the
 * site URL the panel will serve. Every path segment is validated before use, so
 * a crafted document/comment/attachment id cannot escape the store directory.
 *
 * The protocol's limits are enforced at the storage boundary as well as in the
 * document domain: at most `COMMENT_ATTACHMENT_MAX_COUNT` attachments per
 * comment (attachment ids are `<commentId>-<n>`) and at most
 * `COMMENT_ATTACHMENT_MAX_BYTES` bytes per file. Writes are atomic (temp sibling
 * + rename + directory fsync) and hold the shared project lock, so a concurrent
 * upload cannot see or produce a half file.
 *
 * {@link PlanAttachmentStore.cleanup} is the one cleanup entry point used for
 * all three cases the plan names: a deleted document, a dereferenced attachment,
 * and the startup scan (call it with the complete live document reference set).
 * It removes files not referenced by the given documents, removes the
 * directories of documents that no longer exist, and records one storage event
 * with the full report.
 */
import type { Dirent } from 'node:fs'
import { readdir, readFile, rm, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import {
  COMMENT_ATTACHMENT_MAX_BYTES,
  COMMENT_ATTACHMENT_MAX_COUNT,
} from '../protocol/index.js'
import {
  DIR_MODE,
  FILE_MODE,
  LOCK_FILE_NAME,
  fsyncDirectory,
  withProjectLock,
} from './atomic-json.js'
import { PlanAuditLog } from './plan-events.js'
import { isSafePathSegment } from './plan-paths.js'

/** Project directory name inside the repository root. */
const PROJECT_DIR_NAME = '.dsh-cowork'
/** Attachment directory inside the project directory. */
const ATTACHMENTS_DIR_NAME = 'attachments'

/** One attachment-store failure carrying a stable code. */
export type AttachmentStoreErrorCode = 'attachment/invalid' | 'attachment/too-large' | 'attachment/too-many'

/** One attachment-store failure. */
export class AttachmentStoreError extends Error {
  readonly code: AttachmentStoreErrorCode

  constructor(code: AttachmentStoreErrorCode, message: string) {
    super(message)
    this.name = 'AttachmentStoreError'
    this.code = code
  }
}

/** One attachment write request. */
export interface SaveAttachmentInput {
  readonly documentId: string
  readonly commentId: string
  readonly attachmentId: string
  readonly bytes: Uint8Array
}

/** What a successful save persisted. */
export interface SavedAttachment {
  readonly documentId: string
  readonly attachmentId: string
  readonly size: number
}

/** One document's live attachment references (the cleanup input). */
export interface AttachmentReferenceSet {
  readonly documentId: string
  readonly attachmentIds: readonly string[]
}

/** What one cleanup pass removed and kept. */
export interface AttachmentCleanupReport {
  readonly removedFiles: string[]
  readonly removedDocuments: string[]
  readonly keptFiles: number
  readonly scannedDocuments: number
}

/** Reject a value that is not one safe path segment. */
function safeSegment(value: unknown, label: string): string {
  if (!isSafePathSegment(value)) {
    throw new AttachmentStoreError('attachment/invalid', `${label} is not a safe path segment`)
  }
  return value
}

/** Validate a document/comment/attachment triple before any filesystem call. */
function assertAttachmentIdentity(documentId: string, commentId: string, attachmentId: string): void {
  safeSegment(documentId, 'documentId')
  safeSegment(commentId, 'commentId')
  safeSegment(attachmentId, 'attachmentId')
  if (!attachmentId.startsWith(`${commentId}-`)) {
    throw new AttachmentStoreError('attachment/invalid', `attachmentId ${attachmentId} does not belong to comment ${commentId}`)
  }
}

/** Mutable report accumulator used while one cleanup pass scans directories. */
interface CleanupAccumulator {
  readonly removedFiles: string[]
  readonly removedDocuments: string[]
  keptFiles: number
  scannedDocuments: number
}

/** Validate and index the live attachment references by document. */
function referenceMap(references: readonly AttachmentReferenceSet[]): Map<string, Set<string>> {
  const referenced = new Map<string, Set<string>>()
  for (const reference of references) {
    safeSegment(reference.documentId, 'documentId')
    const ids = referenced.get(reference.documentId) ?? new Set<string>()
    for (const attachmentId of reference.attachmentIds) {
      safeSegment(attachmentId, 'attachmentId')
      ids.add(attachmentId)
    }
    referenced.set(reference.documentId, ids)
  }
  return referenced
}

/** Construction options for {@link PlanAttachmentStore}. */
export interface PlanAttachmentStoreOptions {
  repoPath: string
  clock?: () => Date
}

/** Per-document attachment byte store and cleanup entry point. */
export class PlanAttachmentStore {
  readonly repoPath: string
  readonly root: string
  readonly audit: PlanAuditLog
  private readonly lockFile: string

  constructor(options: PlanAttachmentStoreOptions) {
    const projectDir = join(options.repoPath, PROJECT_DIR_NAME)
    this.repoPath = options.repoPath
    this.root = join(projectDir, ATTACHMENTS_DIR_NAME)
    this.lockFile = join(projectDir, LOCK_FILE_NAME)
    this.audit = new PlanAuditLog({ repoPath: options.repoPath, clock: options.clock })
  }

  /**
   * Persist one attachment under its document directory. The size limit and
   * the per-comment count limit are checked before anything is written; an
   * existing attachment id may be replaced, and replacing it never increases
   * the comment's count.
   */
  async save(input: SaveAttachmentInput): Promise<SavedAttachment> {
    const { documentId, commentId, attachmentId, bytes } = input
    assertAttachmentIdentity(documentId, commentId, attachmentId)
    if (!(bytes instanceof Uint8Array)) {
      throw new AttachmentStoreError('attachment/invalid', 'attachment bytes must be a Uint8Array')
    }
    if (bytes.byteLength > COMMENT_ATTACHMENT_MAX_BYTES) {
      throw new AttachmentStoreError(
        'attachment/too-large',
        `attachment exceeds ${String(COMMENT_ATTACHMENT_MAX_BYTES)} bytes`,
      )
    }
    return withProjectLock(this.lockFile, async () => {
      const existing = await this.namesOf(documentId)
      const targetExists = existing.includes(attachmentId)
      const count = existing.filter((name) => name.startsWith(`${commentId}-`)).length
      if (!targetExists && count >= COMMENT_ATTACHMENT_MAX_COUNT) {
        throw new AttachmentStoreError(
          'attachment/too-many',
          `comment ${commentId} already has ${String(COMMENT_ATTACHMENT_MAX_COUNT)} attachments`,
        )
      }
      const directory = join(this.root, documentId)
      const filePath = join(directory, attachmentId)
      await writeFileAtomic(filePath, bytes, { mode: FILE_MODE, dirMode: DIR_MODE })
      await fsyncDirectory(directory)
      return { documentId, attachmentId, size: bytes.byteLength }
    })
  }

  /** Read one stored attachment, or null when it is not present. */
  async read(documentId: string, attachmentId: string): Promise<Uint8Array | null> {
    const filePath = this.filePath(documentId, attachmentId)
    try {
      return await readFile(filePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  /** Remove one stored attachment; true when a file was removed. */
  async remove(documentId: string, attachmentId: string): Promise<boolean> {
    const filePath = this.filePath(documentId, attachmentId)
    return withProjectLock(this.lockFile, async () => {
      try {
        await unlink(filePath)
        return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw error
      }
    })
  }

  /** The stored attachment ids of one document, sorted; an absent document is empty. */
  async list(documentId: string): Promise<string[]> {
    return (await this.namesOf(documentId)).sort()
  }

  /**
   * Delete every attachment file not referenced by `references`, plus every
   * document directory absent from it. Calling this with the current live
   * references at startup is the startup scan; calling it after a document
   * delete or an annotation edit applies the same rule to that change. One
   * `attachments.cleaned` storage event records the report.
   */
  async cleanup(references: readonly AttachmentReferenceSet[]): Promise<AttachmentCleanupReport> {
    const referenced = referenceMap(references)
    const report = await withProjectLock(this.lockFile, async () => {
      const accumulator: CleanupAccumulator = {
        removedFiles: [],
        removedDocuments: [],
        keptFiles: 0,
        scannedDocuments: 0,
      }
      for (const entry of await this.rootDirectories()) {
        if (!isSafePathSegment(entry.name)) continue
        accumulator.scannedDocuments += 1
        await this.cleanDirectory(entry.name, referenced.get(entry.name), accumulator)
      }
      return accumulator
    })
    await this.audit.append('attachments.cleaned', { ...report })
    return report
  }

  /** Remove one document directory or prune it to the referenced attachment names. */
  private async cleanDirectory(
    documentId: string,
    wanted: Set<string> | undefined,
    report: CleanupAccumulator,
  ): Promise<void> {
    const directory = join(this.root, documentId)
    if (wanted === undefined) {
      for (const name of await readdir(directory)) report.removedFiles.push(`${documentId}/${name}`)
      await rm(directory, { recursive: true, force: true })
      report.removedDocuments.push(documentId)
      return
    }
    for (const child of await readdir(directory, { withFileTypes: true })) {
      if (!child.isFile()) continue
      if (wanted.has(child.name)) {
        report.keptFiles += 1
        continue
      }
      await unlink(join(directory, child.name))
      report.removedFiles.push(`${documentId}/${child.name}`)
    }
  }

  /** Document directories under the attachments root; a missing root is empty. */
  private async rootDirectories(): Promise<Dirent[]> {
    try {
      return (await readdir(this.root, { withFileTypes: true })).filter((entry) => entry.isDirectory())
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  /** Validated path of one attachment file. */
  private filePath(documentId: string, attachmentId: string): string {
    return join(this.root, safeSegment(documentId, 'documentId'), safeSegment(attachmentId, 'attachmentId'))
  }

  /** Validated file names inside one document directory; a missing directory is empty. */
  private async namesOf(documentId: string): Promise<string[]> {
    const directory = join(this.root, safeSegment(documentId, 'documentId'))
    try {
      const entries = await readdir(directory, { withFileTypes: true })
      return entries
        .filter((entry) => entry.isFile() && isSafePathSegment(entry.name))
        .map((entry) => entry.name)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }
}
