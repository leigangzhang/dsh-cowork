/**
 * The plan store's append-only logs.
 *
 * `PlanEventLog` implements the `EventLog` port from `src/domains/plan/ports.ts`
 * and owns `<repo>/.dsh-cowork/events.jsonl`: one protocol `DomainEvent` per
 * line, a project-wide monotonically increasing `seq`, atomic batch appends
 * under the shared project lock, and repair of a crash-torn final line. Reads
 * stay lock-free and verify the file against the integrity marker written with
 * every append (`plan-store.json`); a content change the plugin did not write is
 * recorded as a store event and fails the read closed. The marker write uses a
 * pending/committed pair so a crash between the two writes is recovered as the
 * plugin's own commit instead of being reported as an external rewrite.
 *
 * `PlanAuditLog` owns `<repo>/.dsh-cowork/store-events.jsonl`. Storage
 * maintenance facts (schema migrations, attachment cleanup, external rewrite
 * detection) are not protocol `DomainEvent`s — `src/protocol/events.ts` is owned
 * by L3 and its event catalog is frozen — so they live in this separate,
 * storage-owned log. Business state transitions still go through `EventLog`.
 */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { EVENT_TYPES } from '../protocol/index.js'
import type { DomainEvent, IsoTime, NewDomainEvent } from '../protocol/index.js'
import type { EventLog } from '../domains/plan/ports.js'
import {
  readTextIfPresent,
  withProjectLock,
  writeJsonAtomic,
  writeTextAtomic,
} from './atomic-json.js'
import {
  PLAN_STORE_SCHEMA_VERSION,
  migratePlanStoreDocument,
} from './migration.js'

/** Storage event types recorded by {@link PlanAuditLog}. */
export const STORE_EVENT_TYPES = [
  'store.migrated',
  'attachments.cleaned',
  'state.external-write',
] as const
/** One kind of storage maintenance event. */
export type StoreEventType = (typeof STORE_EVENT_TYPES)[number]

/** One persisted storage maintenance event. */
export interface StoreEvent {
  readonly seq: number
  readonly at: IsoTime
  readonly type: StoreEventType
  readonly payload: Record<string, unknown>
}

/** A plan-store log failure carrying a stable code. */
export type PlanEventLogErrorCode = 'events/invalid' | 'events/corrupt' | 'events/external-write'

/** One plan-store log failure. */
export class PlanEventLogError extends Error {
  readonly code: PlanEventLogErrorCode

  constructor(code: PlanEventLogErrorCode, message: string) {
    super(message)
    this.name = 'PlanEventLogError'
    this.code = code
  }
}

/** Project directory name inside the repository root. */
const PROJECT_DIR_NAME = '.dsh-cowork'
/** Protocol domain events, one per line. */
const EVENTS_FILE_NAME = 'events.jsonl'
/** Storage maintenance events, one per line. */
const STORE_EVENTS_FILE_NAME = 'store-events.jsonl'
/** The integrity markers the event log keeps beside the log. */
const MANIFEST_FILE_NAME = 'plan-store.json'
/** The shared project writer lock. */
const LOCK_FILE_NAME = '.write.lock'
/** Storage events use their own lock so a read under the project lock cannot deadlock. */
const STORE_EVENTS_LOCK_FILE_NAME = '.store-events.lock'
/** Actors the protocol accepts on a domain event. */
const EVENT_ACTORS: ReadonlySet<string> = new Set(['plugin', 'master', 'planner', 'topic', 'user', 'watchdog'])
/** Protocol event types, as a set for membership checks. */
const EVENT_TYPE_SET: ReadonlySet<string> = new Set(EVENT_TYPES)
/** Store event types, as a set for membership checks. */
const STORE_EVENT_TYPE_SET: ReadonlySet<string> = new Set(STORE_EVENT_TYPES)

/** Whether a value is a JSON object (not null, not an array). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value is a non-empty ISO 8601 timestamp string. */
export function isIsoTime(value: unknown): value is IsoTime {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}

/** Whether a value is a positive safe integer sequence number. */
function isPositiveSeq(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0
}

/** Whether a persisted event carries its envelope fields. */
function isEventEnvelope(value: Record<string, unknown>): boolean {
  return isPositiveSeq(value.seq)
    && isIsoTime(value.at)
    && typeof value.projectId === 'string'
    && value.projectId !== ''
}

/** Whether a persisted event carries a known type, actor and payload object. */
function isEventBody(value: Record<string, unknown>): boolean {
  return typeof value.type === 'string'
    && EVENT_TYPE_SET.has(value.type)
    && typeof value.actor === 'string'
    && EVENT_ACTORS.has(value.actor)
    && isRecord(value.payload)
}

/** Whether a value has the complete shape of a persisted domain event. */
function isDomainEvent(value: unknown): value is DomainEvent {
  return isRecord(value) && isEventEnvelope(value) && isEventBody(value)
}

/** Whether a value is a writable domain event: complete, without a caller-supplied seq. */
function isNewDomainEvent(value: unknown): value is NewDomainEvent {
  return isRecord(value) && !Object.hasOwn(value, 'seq') && isDomainEvent({ ...value, seq: 1 })
}

/** Whether a value has the complete shape of a persisted storage event. */
function isStoreEvent(value: unknown): value is StoreEvent {
  return isRecord(value)
    && Number.isSafeInteger(value.seq)
    && (value.seq as number) > 0
    && isIsoTime(value.at)
    && typeof value.type === 'string'
    && STORE_EVENT_TYPE_SET.has(value.type)
    && isRecord(value.payload)
}

/** One JSON Lines log read: parsed rows plus the complete-line text they came from. */
interface ScannedLog<T> {
  readonly entries: T[]
  /** The prefix ending at the newest complete line; any torn tail is dropped. */
  readonly effectiveText: string
  readonly truncated: boolean
}

/**
 * Parse a complete-line prefix of a JSON Lines log. A trailing line without a
 * final newline is the crash-torn tail: it is dropped (the rest is preserved)
 * and reported as `truncated`. A damaged complete line fails closed.
 */
function scanJsonl<T>(text: string, label: string, validate: (value: unknown) => value is T): ScannedLog<T> {
  const lastNewline = text.lastIndexOf('\n')
  const effectiveText = lastNewline === -1 ? '' : text.slice(0, lastNewline + 1)
  const truncated = effectiveText.length !== text.length
  const lines = effectiveText.split('\n')
  const entries: T[] = []
  for (let index = 0; index < lines.length - 1; index += 1) {
    const line = lines[index]
    if (line.trim() === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      throw new PlanEventLogError('events/corrupt', `${label}:${String(index + 1)}: invalid JSON`)
    }
    if (!validate(parsed)) {
      throw new PlanEventLogError('events/corrupt', `${label}:${String(index + 1)}: invalid entry`)
    }
    entries.push(parsed)
  }
  return { entries, effectiveText, truncated }
}

/** Fail closed when persisted sequence numbers do not strictly increase. */
function assertMonotonicSeq(entries: readonly { seq: number }[], label: string): void {
  let previous = 0
  for (const entry of entries) {
    if (entry.seq <= previous) {
      throw new PlanEventLogError(
        'events/corrupt',
        `${label}: seq must increase (found ${String(entry.seq)} after ${String(previous)})`,
      )
    }
    previous = entry.seq
  }
}

/** SHA-256 of one complete log text, used as its integrity marker. */
function digestOf(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

/** The newest sequence number of one read log, or 0 when it is empty. */
function headSeq(events: readonly { seq: number }[]): number {
  return events.length === 0 ? 0 : events[events.length - 1].seq
}

/** Construction options for {@link PlanAuditLog}. */
export interface PlanAuditLogOptions {
  repoPath: string
  clock?: () => Date
}

/** The storage maintenance event log (`<repo>/.dsh-cowork/store-events.jsonl`). */
export class PlanAuditLog {
  readonly repoPath: string
  readonly projectDir: string
  readonly filePath: string
  readonly lockFile: string
  private readonly clock: () => Date

  constructor(options: PlanAuditLogOptions) {
    this.repoPath = options.repoPath
    this.projectDir = join(options.repoPath, PROJECT_DIR_NAME)
    this.filePath = join(this.projectDir, STORE_EVENTS_FILE_NAME)
    this.lockFile = join(this.projectDir, STORE_EVENTS_LOCK_FILE_NAME)
    this.clock = options.clock ?? ((): Date => new Date())
  }

  /** Append one storage event; seq is assigned from the persisted head. */
  async append(type: StoreEventType, payload: Record<string, unknown>): Promise<StoreEvent> {
    if (!STORE_EVENT_TYPE_SET.has(type) || !isRecord(payload)) {
      throw new PlanEventLogError('events/invalid', `invalid store event: ${String(type)}`)
    }
    return withProjectLock(this.lockFile, async () => {
      const raw = (await readTextIfPresent(this.filePath)) ?? ''
      const scanned = scanJsonl(raw, this.filePath, isStoreEvent)
      assertMonotonicSeq(scanned.entries, this.filePath)
      const seq = scanned.entries.length === 0 ? 1 : scanned.entries[scanned.entries.length - 1].seq + 1
      const event: StoreEvent = { seq, at: this.clock().toISOString(), type, payload }
      await writeTextAtomic(this.filePath, `${scanned.effectiveText}${JSON.stringify(event)}\n`)
      return event
    })
  }

  /** Read storage events with seq greater than `after`, ascending. */
  async read(after = 0): Promise<readonly StoreEvent[]> {
    const raw = (await readTextIfPresent(this.filePath)) ?? ''
    const scanned = scanJsonl(raw, this.filePath, isStoreEvent)
    assertMonotonicSeq(scanned.entries, this.filePath)
    return scanned.entries.filter((event) => event.seq > after)
  }

  /** Current highest seq; an empty log is 0. */
  async head(): Promise<number> {
    return headSeq(await this.read())
  }
}

/** One digest marker: the complete content hash and its last event seq. */
interface EventLogMarker {
  readonly digest: string
  readonly seq: number
}

/** Integrity markers for the event log, including an in-flight pending write. */
interface EventLogManifest {
  readonly events: EventLogMarker | null
  readonly pending: EventLogMarker | null
}

/** Read one integrity marker, or null when absent. */
function markerOf(value: unknown, manifestFile: string): EventLogMarker | null {
  if (value === undefined || value === null) return null
  if (
    !isRecord(value)
    || typeof value.digest !== 'string'
    || !Number.isSafeInteger(value.seq)
    || (value.seq as number) < 0
  ) {
    throw new PlanEventLogError('events/corrupt', `${manifestFile}: invalid integrity marker`)
  }
  return { digest: value.digest, seq: value.seq as number }
}

/** Construction options for {@link PlanEventLog}. */
export interface PlanEventLogOptions {
  repoPath: string
  /** Audit log used for external-write records; a default one is created when omitted. */
  audit?: PlanAuditLog
}

/**
 * File-backed `EventLog` for `<repo>/.dsh-cowork/events.jsonl`.
 *
 * Appends hold the shared project lock and replace the log atomically, so
 * concurrent writers cannot interleave or lose a batch, and readers see the
 * old or the new complete file. Integrity markers live in `plan-store.json`.
 */
export class PlanEventLog implements EventLog {
  readonly repoPath: string
  readonly projectDir: string
  readonly eventsFile: string
  readonly manifestFile: string
  readonly audit: PlanAuditLog
  private readonly lockFile: string
  private readonly listeners = new Set<(event: DomainEvent) => void>()
  private queue: Promise<unknown> = Promise.resolve()

  constructor(options: PlanEventLogOptions) {
    this.repoPath = options.repoPath
    this.projectDir = join(options.repoPath, PROJECT_DIR_NAME)
    this.eventsFile = join(this.projectDir, EVENTS_FILE_NAME)
    this.manifestFile = join(this.projectDir, MANIFEST_FILE_NAME)
    this.lockFile = join(this.projectDir, LOCK_FILE_NAME)
    this.audit = options.audit ?? new PlanAuditLog({ repoPath: options.repoPath })
  }

  /** Append a batch atomically, assigning consecutive seq values and returning it. */
  async append(events: readonly NewDomainEvent[]): Promise<readonly DomainEvent[]> {
    if (!events.every(isNewDomainEvent)) {
      throw new PlanEventLogError('events/invalid', 'append accepts only complete NewDomainEvent values without seq')
    }
    if (events.length === 0) return []
    const written = await this.enqueue(() => withProjectLock(this.lockFile, async () => {
      const raw = (await readTextIfPresent(this.eventsFile)) ?? ''
      const scanned = this.scan(raw)
      const manifest = await this.readManifest()
      const currentMarker = await this.trustedMarker(scanned.effectiveText, manifest, scanned.entries)
      const baseSeq = scanned.entries.length === 0 ? 0 : scanned.entries[scanned.entries.length - 1].seq
      const next = events.map((event, index) => ({ ...event, seq: baseSeq + index + 1 }) as DomainEvent)
      const nextText = `${scanned.effectiveText}${next.map((event) => `${JSON.stringify(event)}\n`).join('')}`
      const nextMarker: EventLogMarker = { digest: digestOf(nextText), seq: baseSeq + next.length }
      await this.writeManifest({ events: currentMarker, pending: nextMarker })
      await writeTextAtomic(this.eventsFile, nextText)
      await this.writeManifest({ events: nextMarker, pending: null })
      return next
    }))
    for (const event of written) for (const listener of this.listeners) listener(event)
    return written
  }

  /** Read events with seq greater than `after`, ascending; repairs a torn tail first. */
  async read(after = 0): Promise<readonly DomainEvent[]> {
    let raw = (await readTextIfPresent(this.eventsFile)) ?? ''
    let scanned = this.scan(raw)
    if (scanned.truncated) {
      await withProjectLock(this.lockFile, () => this.repairLocked())
      raw = (await readTextIfPresent(this.eventsFile)) ?? ''
      scanned = this.scan(raw)
    }
    const manifest = await this.readManifest()
    await this.trustedMarker(scanned.effectiveText, manifest, scanned.entries)
    return scanned.entries.filter((event) => event.seq > after)
  }

  /** Current highest seq; an empty log is 0. */
  async head(): Promise<number> {
    return headSeq(await this.read())
  }

  /** Subscribe to events appended through this instance; returns the unsubscribe function. */
  subscribe(listener: (event: DomainEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Serialize writes from this instance before they contend for the cross-process lock. */
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation, operation)
    this.queue = next.catch(() => undefined)
    return next
  }

  /** Parse the log with the domain-event validator and monotonic-seq check. */
  private scan(text: string): ScannedLog<DomainEvent> {
    const scanned = scanJsonl(text, this.eventsFile, isDomainEvent)
    assertMonotonicSeq(scanned.entries, this.eventsFile)
    return scanned
  }

  /** Read the integrity manifest and apply the plan-store schema migration. */
  private async readManifest(): Promise<EventLogManifest> {
    const text = await readTextIfPresent(this.manifestFile)
    if (text === undefined) return { events: null, pending: null }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new PlanEventLogError('events/corrupt', `${this.manifestFile}: invalid JSON`)
    }
    if (!isRecord(parsed)) {
      throw new PlanEventLogError('events/corrupt', `${this.manifestFile}: manifest must be a JSON object`)
    }
    const migrated = migratePlanStoreDocument(parsed).document
    return {
      events: markerOf(migrated.events, this.manifestFile),
      pending: markerOf(migrated.pending, this.manifestFile),
    }
  }

  /** Persist the current manifest with the registered schema version. */
  private async writeManifest(manifest: EventLogManifest): Promise<void> {
    await writeJsonAtomic(this.manifestFile, {
      version: PLAN_STORE_SCHEMA_VERSION,
      events: manifest.events,
      pending: manifest.pending,
    })
  }

  /**
   * Match one complete log text against the committed or pending marker. An
   * uninitialised manifest adopts the current content; anything else changed
   * outside the plugin is recorded and rejected.
   */
  private async trustedMarker(
    content: string,
    manifest: EventLogManifest,
    entries: readonly DomainEvent[],
  ): Promise<EventLogMarker> {
    const digest = digestOf(content)
    if (manifest.events?.digest === digest) return manifest.events
    if (manifest.pending?.digest === digest) return manifest.pending
    if (manifest.events === null) {
      return { digest, seq: entries.length === 0 ? 0 : entries[entries.length - 1].seq }
    }
    await this.audit.append('state.external-write', {
      file: EVENTS_FILE_NAME,
      expected: manifest.events.digest,
      actual: digest,
    })
    throw new PlanEventLogError(
      'events/external-write',
      `${this.eventsFile} was changed outside the plugin (expected digest ${manifest.events.digest}, found ${digest})`,
    )
  }

  /** Drop a crash-torn trailing line under the write lock and keep the rest. */
  private async repairLocked(): Promise<void> {
    const raw = (await readTextIfPresent(this.eventsFile)) ?? ''
    const scanned = this.scan(raw)
    if (!scanned.truncated) return
    const manifest = await this.readManifest()
    const marker = await this.trustedMarker(scanned.effectiveText, manifest, scanned.entries)
    await this.writeManifest({ events: manifest.events, pending: marker })
    await writeTextAtomic(this.eventsFile, scanned.effectiveText)
    await this.writeManifest({ events: marker, pending: null })
  }
}
