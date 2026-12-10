/**
 * The synchronous project read behind the master's `cowork:status` prompt
 * section (R12 A3).
 *
 * `src/platform/memory-prompt.ts` owns the section and the snapshot text and
 * stays free of IO; this module reads the project files the snapshot states:
 * the v2 index, the request files, and the activity stream. The section
 * provider is synchronous, so every read here is too.
 */
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { renderStatusSnapshot } from './memory-prompt.js'
import type { MemoryRender, StatusSnapshot } from './memory-prompt.js'
import { ProjectStore } from '../store/project-store.js'
import { RequestStore } from '../store/request-store.js'
import { activityEventProblems, normalizeProjectIndexV2, projectIndexV2Problems } from '../store/schema.js'
import type { ActivityEvent, ProjectIndexV2 } from '../store/schema.js'
import { REQUEST_FILE_SUFFIX, parseRequestRecordText } from '../domains/requests/request-schema.js'
import { isTerminalStatus } from '../panel/inbox-contract.js'

/** Newest activity events the master status section shows. */
const STATUS_ACTIVITY_EVENTS = 5

/** The valid events of one activity stream, oldest first; damaged lines are skipped like `readActivity`. */
function readActivitySync(file: string): ActivityEvent[] {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return text.split('\n').flatMap((line) => {
    if (line.trim() === '') return []
    try {
      const parsed: unknown = JSON.parse(line)
      return activityEventProblems(parsed).length === 0 ? [parsed as ActivityEvent] : []
    } catch {
      // A damaged line is skipped, the same rule ProjectStore.readActivity applies.
      return []
    }
  })
}

/** Request files that are not terminal; a damaged file is skipped like the inbox scan does. */
function pendingRequestCount(requestsDir: string): number {
  let names: string[]
  try {
    names = readdirSync(requestsDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw error
  }
  return names
    .filter((name) => name.endsWith(REQUEST_FILE_SUFFIX))
    .map((name) => parseRequestRecordText(readFileSync(join(requestsDir, name), 'utf8')))
    .filter((parsed) => parsed.ok && !isTerminalStatus(parsed.record.status)).length
}

/** Read the master's project snapshot; a read or validation failure throws. */
function readStatusSnapshot(repoPath: string): StatusSnapshot {
  const store = new ProjectStore({ repoPath })
  const index = normalizeProjectIndexV2(JSON.parse(readFileSync(store.indexFile, 'utf8'))) as ProjectIndexV2
  const problems = projectIndexV2Problems(index)
  if (problems.length > 0) throw new Error(`project index is invalid: ${problems.join('; ')}`)
  const passed = new Map(index.topics.filter((topic) => topic.reviewStatus === 'pass').map((topic) => [topic.topicId, topic.title]))
  return {
    topics: index.topics.map((topic) => ({ title: topic.title, status: topic.status, blocked: topic.blocked })),
    pendingRequests: pendingRequestCount(new RequestStore({ repoPath }).requestsDir),
    acceptedUnmerged: index.workItems.flatMap((item) => {
      const title = passed.get(item.topicId)
      const open = item.status === 'active' || item.status === 'reviewing'
      return title !== undefined && open ? [{ title, branch: item.branch }] : []
    }),
    recentActivity: readActivitySync(store.activityFile)
      .slice(-STATUS_ACTIVITY_EVENTS)
      .map((event) => ({ time: event.time, summary: event.summary })),
  }
}

/**
 * Render the master's `cowork:status` section for one repository (R12 A3).
 *
 * Synchronous by contract, like the memory renderer in src/app/apply.ts: the prompt
 * provider is synchronous, so the index, the request files, and the activity
 * stream are read with `readFileSync`. A read or validation failure renders
 * the explicit "unavailable" text, so the master is told not to state counts
 * instead of receiving a partial snapshot.
 */
export function renderProjectStatus(repoPath: string): MemoryRender {
  let text: string
  try {
    text = renderStatusSnapshot(readStatusSnapshot(repoPath))
  } catch (error) {
    text = renderStatusSnapshot({ error: error instanceof Error ? error.message : String(error) })
  }
  return { text, digest: createHash('sha1').update(text).digest('hex') }
}
