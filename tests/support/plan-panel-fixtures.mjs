/**
 * Real-filesystem fixture for the V0.7 plan/document panel routes.
 *
 * The runtime uses the real `PlanEventLog`, `PlanKvStore` and
 * `PlanAttachmentStore` under a temporary repository so route tests exercise
 * the same persistence, locking and attachment directory guards as the host;
 * only the host session/topic/merge adapters are the shared in-memory fixtures.
 * The HTTP surface is a real node:http server over `createPlanPanelHandler`.
 */
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import './ts-hook.mjs'

const { ManualClock, MemoryMergeHost, MemorySessionHost, ManualTicker } = await import('../fixtures/plan-memory.mjs')
const { FakeTopicDirectory } = await import('../fixtures/plan-topics.mjs')
const { contract } = await import('../fixtures/plan-builders.mjs')
const { createPlanStore } = await import('../../src/domains/plan/index.ts')
const { createPlanRuntime } = await import('../../src/platform/plan-runtime.ts')
const { PlanEventLog } = await import('../../src/store/plan-events.ts')
const { PlanKvStore } = await import('../../src/store/plan-kv.ts')
const { PlanAttachmentStore } = await import('../../src/store/plan-attachments.ts')
const { createPlanPanelPublisher } = await import('../../src/platform/plan-publisher.ts')
const { createPlanTaskBranches } = await import('../../src/platform/plan-topics.ts')
const { createPlanPanelHandler } = await import('../../src/panel/plan-api.ts')

export const PROJECT_ID = 'plan-panel-test'
export const MASTER = 'session-master'
export const MEMBER = 'session-member'
export const TOPIC = 'session-topic'
export const NOW = '2026-12-14T12:00:00.000Z'

/** One valid plan draft for the runtime import path. */
export function planDraft(overrides = {}) {
  return {
    goal: '面板测试计划',
    features: [{ featureId: 'F1', title: 'Feature One', dependsOn: [], ownedScope: ['src/a.ts'] }],
    tasks: [{
      taskId: 'T1',
      featureId: 'F1',
      title: 'Task One',
      dependsOn: [],
      contract: contract({ inScope: ['src/a.ts'], reviewPolicy: 'independent' }),
    }],
    ...overrides,
  }
}

/** Build the real-repo fixture, not yet served over HTTP. */
export async function planPanelFixture(options = {}) {
  const repoPath = realpathSync(await mkdtemp(join(tmpdir(), 'cowork-plan-panel-')))
  const clock = new ManualClock(options.now ?? NOW)
  const events = new PlanEventLog({ repoPath })
  const kv = new PlanKvStore({ repoPath, clock })
  const sessions = new MemorySessionHost()
  const ticker = new ManualTicker()
  const publisher = createPlanPanelPublisher()
  const ports = { clock, events, sessions, ticker, kv, publisher }
  let planSeq = 0
  let idSeq = 0
  const store = createPlanStore(PROJECT_ID, ports, {
    pathExists: () => true,
    newPlanId: () => `plan-${++planSeq}`,
  })
  const topics = new FakeTopicDirectory()
  const mergeHost = new MemoryMergeHost()
  const branches = createPlanTaskBranches({ kv, repoPath })
  const runtime = createPlanRuntime({
    projectId: PROJECT_ID,
    repoPath,
    ports,
    store,
    topics,
    mergeHost,
    branches,
    resolveMasterSessionId: async () => MASTER,
    newId: () => `id-${++idSeq}`,
  })
  const attachments = options.attachments ?? new PlanAttachmentStore({
    repoPath,
    clock: () => new Date(clock.now()),
  })
  const rows = options.sessionRows ?? [
    { sessionId: MASTER, cwd: repoPath },
    { sessionId: MEMBER, cwd: join(repoPath, 'sub') },
    { sessionId: TOPIC, cwd: repoPath },
  ]
  const fixture = {
    repoPath,
    clock,
    events,
    kv,
    sessions,
    ticker,
    publisher,
    ports,
    store,
    topics,
    mergeHost,
    branches,
    runtime,
    attachments,
    rows,
    cleanup: () => rm(repoPath, { recursive: true, force: true }),
  }
  return fixture
}

/** Append a document.created event directly to the real event log. */
export async function appendDocument(fixture, overrides = {}) {
  const now = fixture.clock.now()
  const item = {
    documentId: 'doc-1',
    planId: 'P1',
    taskId: 'T1',
    title: '方案',
    path: 'docs/plan.md',
    kind: 'markdown',
    text: '# 方案\n\n第一段：苹果很好。\n',
    revision: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
  await fixture.events.append([{
    at: now,
    projectId: PROJECT_ID,
    type: 'document.created',
    actor: 'topic',
    payload: { item },
  }])
  return item
}

/** Append one inbox item to the real event log. */
export async function appendInboxItem(fixture, item) {
  await fixture.events.append([{
    at: fixture.clock.now(),
    projectId: PROJECT_ID,
    type: 'inbox.item_added',
    actor: 'plugin',
    payload: { item },
  }])
  return item
}

/** Handler options: defaults plus the caller's explicit overrides. */
function panelHandlerOptions(fixture, options, heartbeats) {
  const handlerOptions = {
    runtime: fixture.runtime,
    listSessions: async () => ({ items: fixture.rows }),
  }
  if (options.connection === undefined) {
    handlerOptions.connection = {
      requestRejection: (request) => (request.headers['x-test-auth'] === 'yes' ? undefined : 401),
    }
  } else if (options.connection !== null) {
    handlerOptions.connection = options.connection
  }
  if (options.scheduleHeartbeat === undefined) {
    handlerOptions.scheduleHeartbeat = (callback, ms) => {
      const entry = { callback, ms, stopped: false }
      heartbeats.push(entry)
      return () => { entry.stopped = true }
    }
  } else {
    handlerOptions.scheduleHeartbeat = options.scheduleHeartbeat
  }
  for (const key of [
    'listSessions', 'newId', 'heartbeatMs', 'replayLimit', 'listSessionsTimeoutMs', 'attachments', 'log',
  ]) {
    if (options[key] !== undefined) handlerOptions[key] = options[key]
  }
  return handlerOptions
}

/** Start a real HTTP server over the panel handler. */
export async function servePanel(fixture, options = {}) {
  const heartbeats = []
  const requested = []
  const handler = createPlanPanelHandler(panelHandlerOptions(fixture, options, heartbeats))
  const server = createServer((request, response) => {
    requested.push({ method: request.method, url: request.url })
    void handler(request, response, options.peer)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const origin = `http://127.0.0.1:${address.port}`
  const url = (path) => (path.startsWith('/') ? `${origin}${path}` : `${origin}/${path}`)
  const request = (path, init = {}) => fetch(url(path), init)
  const json = async (path, init = {}) => {
    const response = await request(path, init)
    const body = await response.json()
    return { status: response.status, headers: response.headers, body }
  }
  return {
    origin,
    url,
    request,
    json,
    heartbeats,
    requested,
    close: async () => {
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

/** JSON POST helper carrying the authenticated test header. */
export function post(body, headers = {}) {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-auth': 'yes', ...headers },
    body: JSON.stringify(body),
  }
}

/** JSON GET helper carrying the authenticated test header. */
export function get(path, headers = {}) {
  return { headers: { 'x-test-auth': 'yes', ...headers } }
}

/** Authenticated GET query string for the given session. */
export function withSession(path, sessionId = MASTER) {
  return `${path}${path.includes('?') ? '&' : '?'}sessionId=${encodeURIComponent(sessionId)}`
}
