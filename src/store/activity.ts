/**
 * Business activity events (M8.3).
 *
 * This module builds the events the lifecycle rules publish. The file layer
 * stays in `src/store/project-store.ts`: `appendActivity` validates the event, enforces the
 * 500-event / 512-KiB bounds and repairs damaged lines on its next rewrite, so
 * nothing here re-implements JSON Lines I/O. The event-type vocabulary has one
 * home, `ACTIVITY_TYPES` in `src/store/schema.ts`; this module does not copy it.
 */
import { randomUUID } from 'node:crypto'
import { noticeDescriptor } from '../domains/notices/notices.js'
import type { ActivityNoticeDescriptor, NoticeTarget } from '../domains/notices/notices.js'
import { NOTICE_SUMMARY_MAX_CHARS, NOTICE_TITLE_MAX_CHARS } from '../panel/notice-contract.js'
import type { NoticeStatus } from '../panel/notice-contract.js'
import { ACTIVITY_TYPES } from './schema.js'
import type { ActivityEvent, ActivityType, TopicRecordV2, TopicStatus } from './schema.js'
import type { RequestAction, RequestKind, RequestRecordV1 } from '../panel/inbox-contract.js'

/** Everything one business activity event is built from. */
export interface ActivityInput {
  type: ActivityType
  /** Topic the event belongs to, or null for project-level events. */
  topicId: string | null
  summary: string
  /** Structured detail for the panel; never free-form log text. Defaults to `{}`. */
  details?: Record<string, unknown>
}

/** Build one validated event stamped with the injected clock. */
export function buildActivityEvent(input: ActivityInput, now: Date): ActivityEvent {
  if (!(ACTIVITY_TYPES as readonly string[]).includes(input.type)) {
    throw new Error(`activity.type must be one of ${ACTIVITY_TYPES.join('|')}`)
  }
  if (input.summary.trim() === '') {
    throw new Error('activity.summary must be a non-empty string')
  }
  return {
    eventId: randomUUID(),
    time: now.toISOString(),
    type: input.type,
    topicId: input.topicId,
    summary: input.summary,
    details: input.details ?? {},
  }
}

/**
 * The event a manual reopen records. Pass the topic as it was resolved: the
 * reopen clears `resolvedAt`/`resolvedBy`, and the event keeps the resolution
 * it replaced so the history in activity.jsonl stays auditable.
 */
export function topicReopenedActivity(topic: TopicRecordV2, now: Date): ActivityEvent {
  return buildActivityEvent(
    {
      type: 'topic-reopened',
      topicId: topic.topicId,
      summary: `reopened topic ${topic.topicId}`,
      details: { topicId: topic.topicId, resolvedAt: topic.resolvedAt, resolvedBy: topic.resolvedBy },
    },
    now,
  )
}

/** The event one lifecycle transition records (`status-changed`). */
export function statusChangedActivity(
  topic: TopicRecordV2,
  change: { from: TopicStatus; to: TopicStatus },
  now: Date,
): ActivityEvent {
  return buildActivityEvent(
    {
      type: 'status-changed',
      topicId: topic.topicId,
      summary: `changed topic status from ${change.from} to ${change.to}`,
      details: { topicId: topic.topicId, from: change.from, to: change.to },
    },
    now,
  )
}

/** Both sides of an event; the archive notice goes to the master only. */
const BOTH_TARGETS: readonly NoticeTarget[] = ['master', 'topic']
/** The archive notice is the one event the topic session does not receive. */
const MASTER_ONLY: readonly NoticeTarget[] = ['master']

/** Cut text to at most `limit` code points without splitting a pair. */
function clip(text: string, limit: number): string {
  const points = Array.from(text)
  return points.length <= limit ? text : points.slice(0, limit).join('')
}

/**
 * The `topic-reported` event of one report. `kind` distinguishes a progress
 * report from a handoff-blocked report; both produce one notice per target.
 */
export function topicReportedActivity(
  topic: TopicRecordV2,
  input: { summary: string; kind: 'progress' | 'blocked' },
  now: Date,
): ActivityEvent {
  const summary = clip(input.summary, NOTICE_SUMMARY_MAX_CHARS)
  return buildActivityEvent({
    type: 'topic-reported',
    topicId: topic.topicId,
    summary: input.kind === 'blocked' ? `topic blocked: ${summary}` : `topic reported progress: ${summary}`,
    details: {
      topicId: topic.topicId,
      kind: input.kind,
      summary,
      notice: noticeDescriptor({
        kind: 'report',
        title: topic.title,
        summary,
        targets: BOTH_TARGETS,
      }),
    },
  }, now)
}

/** How long an identical report and handoff of one topic count as one delivery. */
const REPORT_MERGE_WINDOW_MS = 30_000

/**
 * The earlier `topic-reported` event that `event` repeats, or null (R12,
 * `INV-NOISE-1`). A repeat is the topic's newest `topic-reported` event when
 * it carries the same kind and clipped summary and is at most 30 seconds
 * older: a progress report followed by the handoff of the same result is one
 * delivery, so the caller appends nothing and keeps the earlier row. The row
 * format is unchanged; a merge only skips an append.
 *
 * @param previous Activity events, oldest first, read before `event` was built.
 * @param event The `topic-reported` event about to be recorded.
 * @returns The event it repeats, or null when it is a new delivery.
 */
export function repeatedTopicReport(previous: readonly ActivityEvent[], event: ActivityEvent): ActivityEvent | null {
  const latest = previous.findLast((entry) => entry.type === 'topic-reported' && entry.topicId === event.topicId)
  if (latest === undefined) return null
  const gap = Date.parse(event.time) - Date.parse(latest.time)
  if (gap < 0 || gap > REPORT_MERGE_WINDOW_MS) return null
  const same = latest.details.kind === event.details.kind && latest.details.summary === event.details.summary
  return same ? latest : null
}

/** The `decision-proposed` event of one decision proposal. */
export function decisionProposedActivity(
  topic: TopicRecordV2,
  input: { proposalId: string; proposalPath?: string; title: string; summary: string },
  now: Date,
): ActivityEvent {
  const summary = clip(input.summary, NOTICE_SUMMARY_MAX_CHARS)
  return buildActivityEvent({
    type: 'decision-proposed',
    topicId: topic.topicId,
    summary: `proposed decision ${clip(input.title, NOTICE_TITLE_MAX_CHARS)}`,
    details: {
      topicId: topic.topicId,
      proposalId: input.proposalId,
      ...(input.proposalPath === undefined ? {} : { proposalPath: input.proposalPath }),
      title: clip(input.title, NOTICE_TITLE_MAX_CHARS),
      summary,
      notice: noticeDescriptor({
        kind: 'proposal',
        title: topic.title,
        summary,
        targets: BOTH_TARGETS,
        actions: ['open-work-item'],
      }),
    },
  }, now)
}

/** The `authorization-requested` event; the notice is pending until resolved. */
export function authorizationRequestedActivity(
  topic: TopicRecordV2,
  input: { requestId: string; summary: string },
  now: Date,
): ActivityEvent {
  const summary = clip(input.summary, NOTICE_SUMMARY_MAX_CHARS)
  return buildActivityEvent({
    type: 'authorization-requested',
    topicId: topic.topicId,
    summary: `requested authorization: ${summary}`,
    details: {
      topicId: topic.topicId,
      requestId: input.requestId,
      notice: noticeDescriptor({
        kind: 'authorization',
        title: topic.title,
        summary,
        targets: BOTH_TARGETS,
        actions: ['allow', 'deny'],
        status: 'pending',
      }),
    },
  }, now)
}

/**
 * The `authorization-resolved` event. It updates the original notice instead of
 * creating one: `details.noticeId` is the `authorization-requested` event id,
 * and the descriptor carries the decision so `cowork_notices` and the port see
 * the same status the card gets updated to.
 */
export function authorizationResolvedActivity(
  topic: TopicRecordV2,
  input: { requestId: string; noticeId: string; decision: 'allow' | 'deny'; summary: string },
  now: Date,
): ActivityEvent {
  const status: NoticeStatus = input.decision === 'allow' ? 'allowed' : 'denied'
  return buildActivityEvent({
    type: 'authorization-resolved',
    topicId: topic.topicId,
    summary: `authorization ${input.decision === 'allow' ? 'allowed' : 'denied'}: ${clip(input.summary, NOTICE_SUMMARY_MAX_CHARS)}`,
    details: {
      topicId: topic.topicId,
      requestId: input.requestId,
      noticeId: input.noticeId,
      decision: input.decision,
      notice: noticeDescriptor({
        kind: 'authorization',
        title: topic.title,
        summary: input.summary,
        targets: BOTH_TARGETS,
        actions: ['allow', 'deny'],
        status,
      }),
    },
  }, now)
}

/** The `topic-archived` event; only the master is notified. */
export function topicArchivedActivity(
  topic: TopicRecordV2,
  input: { by: 'user' | 'master'; voidedAuthorizationNoticeId?: string | null },
  now: Date,
): ActivityEvent {
  return buildActivityEvent({
    type: 'topic-archived',
    topicId: topic.topicId,
    summary: `archived topic ${clip(topic.title, NOTICE_TITLE_MAX_CHARS)}`,
    details: {
      topicId: topic.topicId,
      by: input.by,
      resolvedAt: now.toISOString(),
      // Archiving invalidates a pending authorization; the listing needs the
      // withdrawn notice id because a delivered card keeps its delivery row.
      ...(input.voidedAuthorizationNoticeId === undefined || input.voidedAuthorizationNoticeId === null
        ? {}
        : { voidedAuthorizationNoticeId: input.voidedAuthorizationNoticeId }),
      notice: noticeDescriptor({
        kind: 'archive',
        title: topic.title,
        summary: topic.digest,
        targets: MASTER_ONLY,
        status: 'void',
      }),
    },
  }, now)
}

/** The assignment notice an already-built `topic-created` event carries. */
export function assignmentNotice(topic: TopicRecordV2, brief: string): ActivityNoticeDescriptor {
  return noticeDescriptor({
    kind: 'assignment',
    title: topic.title,
    summary: brief.trim() === '' ? topic.scope : brief,
    targets: BOTH_TARGETS,
  })
}

/** Short label per request kind, used by the two request activity rows. */
const REQUEST_KIND_LABEL: Readonly<Record<RequestKind, string>> = {
  'user-review': '用户评审',
  authorization: '授权',
  question: '提问',
  plan: '计划确认',
}

/**
 * The `request-created` event: one row per request a topic tool persisted. It
 * carries no notice descriptor on purpose — the inbox reads request files, not
 * notifications, so creating a request must not grow the notice ledger.
 */
export function requestCreatedActivity(record: RequestRecordV1, now: Date): ActivityEvent {
  return buildActivityEvent({
    type: 'request-created',
    topicId: record.topicId,
    summary: `requested ${REQUEST_KIND_LABEL[record.kind]} ${record.requestId}`,
    details: {
      requestId: record.requestId,
      topicId: record.topicId,
      kind: record.kind,
      status: record.status,
    },
  }, now)
}

/**
 * The `request-resolved` event of one committed decision (or an archive's
 * `void`). Like `request-created` it carries no notice descriptor: the card is
 * the request file, and the activity row is the audit trail.
 */
export function requestResolvedActivity(
  record: RequestRecordV1,
  input: { action: RequestAction | null },
  now: Date,
): ActivityEvent {
  return buildActivityEvent({
    type: 'request-resolved',
    topicId: record.topicId,
    summary: `resolved ${REQUEST_KIND_LABEL[record.kind]} request ${record.requestId} as ${record.status}`,
    details: {
      requestId: record.requestId,
      topicId: record.topicId,
      kind: record.kind,
      action: input.action,
      status: record.status,
      resolvedBy: record.resolvedBy,
    },
  }, now)
}
