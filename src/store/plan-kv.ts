/**
 * Key-value storage for the plan layer.
 *
 * `PlanKvStore` implements the `KvStore` port on top of the repository's shared
 * atomic JSON primitives. Each document lives in its own versioned file under
 * `<repo>/.dsh-cowork/kv/`: the project partition is `project.json`, and a
 * document partition is `documents/<documentId>.json`, so two projects or two
 * documents never share a key space. Writers hold the shared project lock and
 * replace the whole document atomically; readers stay lock-free, so a read
 * never observes a half state even when a writer is replaced concurrently.
 *
 * `PlanDeliveryLedger` stores the delivery idempotency key (`<messageId>@<sessionId>`,
 * the one `src/domains/plan/bus.ts` defines) with its attempt count and delivery
 * mark. A replay asks {@link PlanDeliveryLedger.attempt} before prompting and
 * {@link PlanDeliveryLedger.markDelivered} after success; an already delivered
 * key is refused, which closes the KI-23 duplicate-delivery window in the new
 * layer. A crash between the prompt and the mark is still visible as an attempt
 * with no deliveredAt rather than being silently forgotten.
 *
 * Both documents carry the plan-store schema version registered in
 * `src/store/migration.ts`; a document newer than this plugin throws
 * `migration/newer-version` before any write, and an older document is migrated
 * once with its report appended to the storage event log (KI-19).
 */
import { join } from 'node:path'
import type { IsoTime } from '../protocol/index.js'
import { deliveryKey } from '../domains/plan/bus.js'
import type { KvStore } from '../domains/plan/ports.js'
import {
  LOCK_FILE_NAME,
  readTextIfPresent,
  withProjectLock,
  writeJsonAtomic,
  writeTextAtomic,
} from './atomic-json.js'
import { PLAN_STORE_SCHEMA_VERSION, migratePlanStoreDocument } from './migration.js'
import type { StoreMigrationReport } from './migration.js'
import { PlanAuditLog, isIsoTime, isRecord } from './plan-events.js'
import { isSafePathSegment } from './plan-paths.js'

/** Longest accepted key in one key-value document. */
const KV_KEY_MAX_CHARS = 256
/** Keys that would change a plain object's prototype when assigned. */
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'prototype', 'constructor'])
/** Project directory name inside the repository root. */
const PROJECT_DIR_NAME = '.dsh-cowork'
/** Versioned key-value directory inside the project directory. */
const KV_DIR_NAME = 'kv'
/** Per-document partition directory inside the key-value directory. */
const KV_DOCUMENTS_DIR_NAME = 'documents'
/** The one delivery ledger file. */
const DELIVERIES_FILE_NAME = 'deliveries.json'
/** Pre-migration backups live under this project subdirectory (PLAN §10). */
const BACKUP_DIR_NAME = 'backup'
/** Document field carrying migration reports that still need a storage event. */
const PENDING_REPORTS_KEY = 'pendingMigrationReports'

/** A key-value or delivery-ledger failure carrying a stable code. */
export type KvStoreErrorCode = 'kv/invalid-key' | 'kv/invalid-value' | 'kv/invalid-partition' | 'kv/corrupt'

/** One key-value or delivery-ledger failure. */
export class KvStoreError extends Error {
  readonly code: KvStoreErrorCode

  constructor(code: KvStoreErrorCode, message: string) {
    super(message)
    this.name = 'KvStoreError'
    this.code = code
  }
}

/** Validate one key shared by the key-value store's public methods. */
function assertKvKey(key: unknown): asserts key is string {
  if (
    typeof key !== 'string'
    || key.trim() === ''
    || key.length > KV_KEY_MAX_CHARS
    || FORBIDDEN_KEYS.has(key)
  ) {
    throw new KvStoreError('kv/invalid-key', `kv key must be a non-empty string of at most ${KV_KEY_MAX_CHARS} characters`)
  }
}

/** Round-trip one value through JSON so what is stored is what a read returns. */
function normalizeKvValue(value: unknown): unknown {
  let serialized: string | undefined
  try {
    serialized = JSON.stringify(value)
  } catch {
    serialized = undefined
  }
  if (serialized === undefined) {
    throw new KvStoreError('kv/invalid-value', 'kv value must be JSON-serializable and not undefined')
  }
  return JSON.parse(serialized) as unknown
}

/** One parsed versioned document: the version, entries, and any envelope fields. */
interface VersionedEntries {
  readonly version: number
  readonly entries: Record<string, unknown>
  readonly [key: string]: unknown
}

/** One migration report waiting to be appended to the storage event log. */
interface PendingMigrationReport {
  readonly migrationId: string
  readonly source: string
  readonly fromVersion: number
  readonly toVersion: number
  readonly steps: string[]
}

/** Deterministic identity of one schema migration of one store document. */
function migrationIdOf(source: string, report: StoreMigrationReport): string {
  return `${source}:${String(report.fromVersion)}->${String(report.toVersion)}:${report.steps.join('+')}`
}

/** Validate one pending migration report persisted in a document envelope. */
function pendingReportOf(value: unknown, label: string): PendingMigrationReport {
  if (
    !isRecord(value)
    || typeof value.migrationId !== 'string'
    || typeof value.source !== 'string'
    || !Number.isSafeInteger(value.fromVersion)
    || !Number.isSafeInteger(value.toVersion)
    || !Array.isArray(value.steps)
    || !value.steps.every((step) => typeof step === 'string')
  ) {
    throw new KvStoreError('kv/corrupt', `${label}: invalid pending migration report`)
  }
  return {
    migrationId: value.migrationId,
    source: value.source,
    fromVersion: value.fromVersion as number,
    toVersion: value.toVersion as number,
    steps: value.steps as string[],
  }
}

/** Read and validate the pending migration reports of one document envelope. */
function pendingReportsOf(document: VersionedEntries, filePath: string): PendingMigrationReport[] {
  const value = document[PENDING_REPORTS_KEY]
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new KvStoreError('kv/corrupt', `${filePath}: ${PENDING_REPORTS_KEY} must be an array`)
  }
  return value.map((entry, index) => pendingReportOf(entry, `${filePath}: ${PENDING_REPORTS_KEY}[${String(index)}]`))
}

/** Return the document envelope with no pending-report field. */
function withoutPendingReports(document: VersionedEntries): VersionedEntries {
  const next = { ...document }
  delete next[PENDING_REPORTS_KEY]
  return next
}

/** Parse one versioned key-value document and apply the registered migration. */
function parseVersionedEntries(text: string, filePath: string): {
  document: VersionedEntries
  report: StoreMigrationReport
} {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new KvStoreError('kv/corrupt', `${filePath}: invalid JSON (${(error as Error).message})`)
  }
  if (!isRecord(parsed)) {
    throw new KvStoreError('kv/corrupt', `${filePath}: document must be a JSON object`)
  }
  const entries = parsed.entries === undefined ? {} : parsed.entries
  if (!isRecord(entries)) {
    throw new KvStoreError('kv/corrupt', `${filePath}: entries must be a JSON object`)
  }
  const migrated = migratePlanStoreDocument(parsed)
  return {
    document: { ...migrated.document, version: migrated.document.version, entries: { ...entries } } as VersionedEntries,
    report: migrated.report,
  }
}

/** An empty current-version document. */
function emptyEntries(): VersionedEntries {
  return { version: PLAN_STORE_SCHEMA_VERSION, entries: {} }
}

/**
 * One versioned JSON file shared by the key-value store and the delivery
 * ledger. Lock-free reads migrate in memory; the first write or an explicit
 * `ensureMigrated` persists the migration and records its report once.
 */
class VersionedEntriesFile {
  readonly filePath: string
  private readonly lockFile: string
  private readonly audit: PlanAuditLog
  private readonly source: string
  private readonly backupRoot: string
  private readonly backupSegments: readonly string[]
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    filePath: string,
    lockFile: string,
    audit: PlanAuditLog,
    source: string,
    backupRoot: string,
    backupSegments: readonly string[],
  ) {
    this.filePath = filePath
    this.lockFile = lockFile
    this.audit = audit
    this.source = source
    this.backupRoot = backupRoot
    this.backupSegments = backupSegments
  }

  /** Persist an older document at the current schema version, or flush a pending report. */
  async ensureMigrated(): Promise<void> {
    const text = await readTextIfPresent(this.filePath)
    if (text === undefined) return
    const parsed = parseVersionedEntries(text, this.filePath)
    if (!parsed.report.migrated && pendingReportsOf(parsed.document, this.filePath).length === 0) return
    await this.enqueue(() => withProjectLock(this.lockFile, async () => {
      await this.readCurrentLocked()
    }))
  }

  /** Read the current document lock-free (a legacy version migrates in memory). */
  async read(): Promise<VersionedEntries> {
    const text = await readTextIfPresent(this.filePath)
    if (text === undefined) return emptyEntries()
    return parseVersionedEntries(text, this.filePath).document
  }

  /** Read-modify-write one document under the project lock. */
  async mutate<T>(
    mutator: (entries: Record<string, unknown>) => { changed: boolean; value: T },
  ): Promise<T> {
    return this.enqueue(() => withProjectLock(this.lockFile, async () => {
      const current = await this.readCurrentLocked()
      const outcome = mutator(current.entries)
      if (outcome.changed) await writeJsonAtomic(this.filePath, current)
      return outcome.value
    }))
  }

  /** Serialize writes from this instance before they contend for the cross-process lock. */
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation, operation)
    this.queue = next.catch(() => undefined)
    return next
  }

  /**
   * Read the document under the write lock, persisting a needed migration and
   * flushing any migration report whose storage event has not been written.
   *
   * The report is stored in the document envelope before the migrated document
   * is committed; the storage event is appended from that pending report, so an
   * audit failure or crash between the two steps is recovered on the next
   * operation. The event carries a deterministic migration id, so a retry that
   * already appended it does not append it twice.
   */
  private async readCurrentLocked(): Promise<VersionedEntries> {
    const text = await readTextIfPresent(this.filePath)
    if (text === undefined) return emptyEntries()
    const parsed = parseVersionedEntries(text, this.filePath)
    let document = parsed.document
    if (parsed.report.migrated) {
      await this.writeBackup(parsed.report.fromVersion, text)
      const pending: PendingMigrationReport = {
        migrationId: migrationIdOf(this.source, parsed.report),
        source: this.source,
        fromVersion: parsed.report.fromVersion,
        toVersion: parsed.report.toVersion,
        steps: [...parsed.report.steps],
      }
      document = await this.addPendingReport(document, pending)
    }
    const pending = pendingReportsOf(document, this.filePath)
    if (pending.length === 0) return document
    await this.flushMigrationReports(pending)
    const cleared = withoutPendingReports(document)
    await writeJsonAtomic(this.filePath, cleared)
    return cleared
  }

  /** Write the original document once to `.dsh-cowork/backup/<fromVersion>/`. */
  private async writeBackup(fromVersion: number, originalText: string): Promise<void> {
    const backupPath = join(this.backupRoot, String(fromVersion), ...this.backupSegments)
    if ((await readTextIfPresent(backupPath)) !== undefined) return
    await writeTextAtomic(backupPath, originalText)
  }

  /** Persist the pending report in the envelope before the event is appended. */
  private async addPendingReport(
    document: VersionedEntries,
    report: PendingMigrationReport,
  ): Promise<VersionedEntries> {
    const next = {
      ...document,
      [PENDING_REPORTS_KEY]: [...pendingReportsOf(document, this.filePath), report],
    }
    await writeJsonAtomic(this.filePath, next)
    return next
  }

  /** Append each pending migration report once, keyed by its migration id. */
  private async flushMigrationReports(reports: readonly PendingMigrationReport[]): Promise<void> {
    const recorded = new Set(
      (await this.audit.read())
        .filter((event) => event.type === 'store.migrated')
        .map((event) => String(event.payload.migrationId)),
    )
    for (const report of reports) {
      if (recorded.has(report.migrationId)) continue
      await this.audit.append('store.migrated', {
        migrationId: report.migrationId,
        source: report.source,
        fromVersion: report.fromVersion,
        toVersion: report.toVersion,
        steps: report.steps,
      })
    }
  }
}

/** The path and backup-relative segments of one key-value partition. */
function kvLocation(projectDir: string, partition: string): { filePath: string; backupSegments: string[] } {
  if (partition === 'project') {
    return {
      filePath: join(projectDir, KV_DIR_NAME, 'project.json'),
      backupSegments: [KV_DIR_NAME, 'project.json'],
    }
  }
  const prefix = 'document:'
  if (partition.startsWith(prefix)) {
    const documentId = partition.slice(prefix.length)
    if (!isSafePathSegment(documentId)) {
      throw new KvStoreError('kv/invalid-partition', `document partition id is not a safe path segment: ${documentId}`)
    }
    return {
      filePath: join(projectDir, KV_DIR_NAME, KV_DOCUMENTS_DIR_NAME, `${documentId}.json`),
      backupSegments: [KV_DIR_NAME, KV_DOCUMENTS_DIR_NAME, `${documentId}.json`],
    }
  }
  throw new KvStoreError('kv/invalid-partition', `unknown kv partition: ${partition}`)
}

/** Construction options for {@link PlanKvStore}. */
export interface PlanKvStoreOptions {
  repoPath: string
  /** `project` (default) or `document:<documentId>`. */
  partition?: string
  clock?: () => Date
}

/** File-backed `KvStore` partitioned by project or document. */
export class PlanKvStore implements KvStore {
  readonly repoPath: string
  readonly partition: string
  readonly filePath: string
  readonly audit: PlanAuditLog
  private readonly file: VersionedEntriesFile

  constructor(options: PlanKvStoreOptions) {
    const projectDir = join(options.repoPath, PROJECT_DIR_NAME)
    this.repoPath = options.repoPath
    this.partition = options.partition ?? 'project'
    const location = kvLocation(projectDir, this.partition)
    this.filePath = location.filePath
    this.audit = new PlanAuditLog({ repoPath: options.repoPath, clock: options.clock })
    this.file = new VersionedEntriesFile(
      this.filePath,
      join(projectDir, LOCK_FILE_NAME),
      this.audit,
      `kv:${this.partition}`,
      join(projectDir, BACKUP_DIR_NAME),
      location.backupSegments,
    )
  }

  /** Read one key; an absent key is undefined and a damaged document fails closed. */
  async get<T>(key: string): Promise<T | undefined> {
    assertKvKey(key)
    await this.file.ensureMigrated()
    const document = await this.file.read()
    return document.entries[key] as T | undefined
  }

  /** Write one key atomically under the project lock. */
  async set<T>(key: string, value: T): Promise<void> {
    assertKvKey(key)
    const normalized = normalizeKvValue(value)
    await this.file.ensureMigrated()
    await this.file.mutate<void>((entries) => {
      entries[key] = normalized
      return { changed: true, value: undefined }
    })
  }

  /** Remove one key; removing an absent key writes nothing. */
  async delete(key: string): Promise<void> {
    assertKvKey(key)
    await this.file.ensureMigrated()
    await this.file.mutate<void>((entries) => {
      if (!Object.hasOwn(entries, key)) return { changed: false, value: undefined }
      delete entries[key]
      return { changed: true, value: undefined }
    })
  }
}

/** One persisted delivery attempt for a message and target session. */
export interface DeliveryRecord {
  readonly messageId: string
  readonly sessionId: string
  readonly attempts: number
  readonly deliveredAt: IsoTime | null
}

/** What one delivery attempt may do next. */
export interface DeliveryAttemptResult {
  /** False when the key is already delivered; the caller must not prompt again. */
  readonly allowed: boolean
  readonly attempts: number
  readonly deliveredAt: IsoTime | null
}

/** Validate the two identifiers that form a delivery key. */
function assertDeliveryIds(messageId: unknown, sessionId: unknown): void {
  if (
    typeof messageId !== 'string'
    || messageId.trim() === ''
    || typeof sessionId !== 'string'
    || sessionId.trim() === ''
  ) {
    throw new KvStoreError('kv/invalid-key', 'delivery messageId and sessionId must be non-empty strings')
  }
}

/** Validate one persisted delivery record. */
function deliveryRecordOf(value: unknown, key: string, filePath: string): DeliveryRecord {
  if (
    !isRecord(value)
    || typeof value.messageId !== 'string'
    || typeof value.sessionId !== 'string'
    || !Number.isSafeInteger(value.attempts)
    || (value.attempts as number) < 0
    || !(value.deliveredAt === null || isIsoTime(value.deliveredAt))
  ) {
    throw new KvStoreError('kv/corrupt', `${filePath}: invalid delivery record ${key}`)
  }
  return {
    messageId: value.messageId,
    sessionId: value.sessionId,
    attempts: value.attempts as number,
    deliveredAt: value.deliveredAt as IsoTime | null,
  }
}

/** Construction options for {@link PlanDeliveryLedger}. */
export interface PlanDeliveryLedgerOptions {
  repoPath: string
  clock?: () => Date
}

/**
 * Cross-restart delivery idempotency ledger (KI-23). The key is the protocol's
 * `deliveryKey(messageId, sessionId)`; a delivered key refuses further
 * attempts, while an attempt without a delivery mark remains visible for
 * replay and audit.
 */
export class PlanDeliveryLedger {
  readonly filePath: string
  readonly audit: PlanAuditLog
  private readonly file: VersionedEntriesFile
  private readonly clock: () => Date

  constructor(options: PlanDeliveryLedgerOptions) {
    const projectDir = join(options.repoPath, PROJECT_DIR_NAME)
    this.clock = options.clock ?? ((): Date => new Date())
    this.audit = new PlanAuditLog({ repoPath: options.repoPath, clock: this.clock })
    this.filePath = join(projectDir, DELIVERIES_FILE_NAME)
    this.file = new VersionedEntriesFile(
      this.filePath,
      join(projectDir, LOCK_FILE_NAME),
      this.audit,
      'delivery-ledger',
      join(projectDir, BACKUP_DIR_NAME),
      [DELIVERIES_FILE_NAME],
    )
  }

  /** Claim one delivery attempt; an already delivered key is refused. */
  async attempt(messageId: string, sessionId: string): Promise<DeliveryAttemptResult> {
    const key = await this.prepareDelivery(messageId, sessionId)
    return this.file.mutate<DeliveryAttemptResult>((entries) => {
      const value = entries[key]
      const existing = value === undefined ? null : deliveryRecordOf(value, key, this.filePath)
      if (existing !== null && existing.deliveredAt !== null) {
        return {
          changed: false,
          value: { allowed: false, attempts: existing.attempts, deliveredAt: existing.deliveredAt },
        }
      }
      const attempts = (existing?.attempts ?? 0) + 1
      entries[key] = { messageId, sessionId, attempts, deliveredAt: null }
      return { changed: true, value: { allowed: true, attempts, deliveredAt: null } }
    })
  }

  /** Mark a delivery successful; an unclaimed key still gets a record. */
  async markDelivered(messageId: string, sessionId: string): Promise<DeliveryRecord> {
    const key = await this.prepareDelivery(messageId, sessionId)
    return this.file.mutate<DeliveryRecord>((entries) => {
      const value = entries[key]
      const existing = value === undefined ? null : deliveryRecordOf(value, key, this.filePath)
      const record: DeliveryRecord = {
        messageId,
        sessionId,
        attempts: existing?.attempts ?? 0,
        deliveredAt: this.clock().toISOString(),
      }
      entries[key] = record
      return { changed: true, value: record }
    })
  }

  /** The persisted record for one key, or undefined when it was never attempted. */
  async record(messageId: string, sessionId: string): Promise<DeliveryRecord | undefined> {
    const key = await this.prepareDelivery(messageId, sessionId)
    const document = await this.file.read()
    const value = document.entries[key]
    return value === undefined ? undefined : deliveryRecordOf(value, key, this.filePath)
  }

  /** Validate the delivery ids, derive the protocol key and apply a pending migration. */
  private async prepareDelivery(messageId: string, sessionId: string): Promise<string> {
    assertDeliveryIds(messageId, sessionId)
    const key = deliveryKey(messageId, sessionId)
    await this.file.ensureMigrated()
    return key
  }
}
