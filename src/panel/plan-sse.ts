/**
 * The `GET /events` SSE stream (`cowork.plan.events`) for one project (L10).
 *
 * First frame is always `hello` with the protocol version and the current event
 * head; a reconnect carrying `after` (the snapshot's seq) replays the missed
 * domain events from the file-backed log. A cursor farther behind than the
 * replay limit gets one `resync` frame instead of a huge replay. While the
 * connection is live, the project-partitioned publisher pushes new domain
 * events and runtime changes; a seq gap sends `resync` instead of folding a
 * broken projection. Heartbeats fire every 15 seconds. One subscription and one
 * timer belong to each connection and are released on close.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  PANEL_STREAM_NAME,
  PROTOCOL_VERSION,
  type DomainEvent,
  type PanelStreamEvent,
} from '../protocol/index.js'
import { formatPanelSseFrame } from '../platform/plan-publisher.js'
import type { PlanPanelApiContext } from './plan-api-context.js'
import { optionalNonNegativeInteger, requireQuery } from './plan-route-kit.js'

/** Write one SSE frame; frames use the protocol event name. */
function writeFrame(response: ServerResponse, event: PanelStreamEvent): void {
  if (response.writableEnded || response.destroyed) return
  response.write(formatPanelSseFrame(event))
}

/** Whether a frame is a domain event frame. */
function isEventFrame(frame: PanelStreamEvent): frame is Extract<PanelStreamEvent, { type: 'event' }> {
  return frame.type === 'event'
}

/**
 * Serve one `GET /events` request. Authentication and the same-origin fence
 * already ran; this validates the project membership, opens the stream, and
 * returns when the connection closes (the caller owns the response lifecycle).
 */
export async function handlePlanEvents(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const sessionId = requireQuery(url, 'sessionId', 'request/session-required')
  await context.auth.assertMember(sessionId)
  const after = optionalNonNegativeInteger(url, 'after')
  const events = context.runtime.ports.events
  const pending: PanelStreamEvent[] = []
  let ready = false
  let closed = false
  let lastSeq = after ?? 0

  const send = (frame: PanelStreamEvent): void => {
    if (closed) return
    if (isEventFrame(frame)) {
      const event: DomainEvent = frame.event
      if (event.seq <= lastSeq) return
      if (event.seq > lastSeq + 1) {
        writeFrame(response, { type: 'resync', reason: 'missing-events' })
        lastSeq = event.seq
        return
      }
      lastSeq = event.seq
      writeFrame(response, frame)
      return
    }
    writeFrame(response, frame)
  }

  const unsubscribe = context.runtime.publisher.subscribe(context.projectId, (frame) => {
    if (closed) return
    if (ready) send(frame)
    else pending.push(frame)
  })

  let stopHeartbeat: (() => void) | undefined
  const cleanup = (): void => {
    if (closed) return
    closed = true
    unsubscribe()
    stopHeartbeat?.()
  }
  request.once('aborted', cleanup)
  response.once('close', cleanup)

  try {
    const head = await events.head()
    if (closed) return
    response.writeHead(200, {
      'content-type': `text/event-stream; charset=utf-8`,
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'x-dsh-cowork-event': PANEL_STREAM_NAME,
    })
    response.flushHeaders?.()
    writeFrame(response, { type: 'hello', protocolVersion: PROTOCOL_VERSION, seq: head })
    if (after !== undefined && after > head) {
      writeFrame(response, { type: 'resync', reason: 'cursor-ahead' })
      lastSeq = head
    } else if (after !== undefined && head - after > context.replayLimit) {
      writeFrame(response, { type: 'resync', reason: 'too-far-behind' })
      lastSeq = head
    } else if (after !== undefined && head > after) {
      lastSeq = after
      for (const event of await events.read(after)) send({ type: 'event', event })
    } else {
      lastSeq = head
    }
    ready = true
    const buffered = pending.splice(0)
    for (const frame of buffered) send(frame)
    stopHeartbeat = context.scheduleHeartbeat(() => {
      if (closed) return
      writeFrame(response, { type: 'heartbeat', at: context.runtime.ports.clock.now() })
    }, context.heartbeatMs)
  } catch (error) {
    cleanup()
    if (!response.headersSent) throw error
    response.end()
  }
}
