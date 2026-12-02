import test from 'node:test'
import assert from 'node:assert/strict'
import { makeSeedProject, makeSeedRequest, makeTopicFixture, withRepo } from '../../support/inbox-fixtures.mjs'

/**
 * The inbox-actor seam: the real panel client produces the request, the real
 * panel route and request service consume it, and only the host, the network
 * hop, and the clock are replaced.
 *
 * The L3 failure this pins: the panel remembers one "current" session, so an
 * inbox card opened while the main area sits in another topic is resolved as
 * that other topic. The service's membership rule then refuses it with
 * `403 inbox/not-member`, and the user has to switch back to the card's topic
 * before the button works.
 */
const api = await import('../../../src/panel/api.ts')
const client = await import('../../../src/client/api.ts')
const contract = await import('../../../src/panel/inbox-contract.ts')
const { ProjectStore } = await import('../../../src/store/project-store.ts')

const NOW = new Date('2026-12-01T09:00:00.000Z')
const HOST = '127.0.0.1:3080'
const MASTER = 'session-master'
const CARD_TOPIC = 'session-topic-card'
const MAIN_TOPIC = 'session-topic-main'

const topicRecord = makeTopicFixture({ scope: 'seam' })
const topic = (topicId, title) => topicRecord({ topicId, title })
const seedProject = makeSeedProject({ clock: () => NOW })
const seedRequest = makeSeedRequest({ now: NOW, topic: (input) => topic(input.topicId ?? CARD_TOPIC, 'Seam card topic') })

/** Host ports with three real sessions; nothing here is part of the seam. */
function fakePorts(repoPath) {
  const state = { prompts: [], logs: [] }
  const sessions = [
    { sessionId: MASTER, cwd: repoPath },
    { sessionId: CARD_TOPIC, cwd: repoPath },
    { sessionId: MAIN_TOPIC, cwd: repoPath },
  ]
  return {
    state,
    ports: {
      listSessions: async () => ({ items: sessions }),
      findProjectRoot: async () => repoPath,
      createStore: (path) => new ProjectStore({ repoPath: path, clock: () => NOW }),
      now: () => NOW,
      log: (message) => state.logs.push(message),
      promptSession: async (sessionId, text) => {
        state.prompts.push({ sessionId, text })
        return { accepted: true }
      },
      noticePort: {
        capabilities: () => ({ supported: true, actions: true, updates: true }),
        append: async () => 'delivered',
        update: async () => 'delivered',
      },
      kickNotices: () => {},
    },
  }
}

/** A Cordis-like host that records the real shipped routes. */
function registerRoutes(ports) {
  const routes = new Map()
  const connection = {
    fetch: {
      register(route) {
        routes.set(route.path, route.fetch)
        return async () => routes.delete(route.path)
      },
    },
  }
  api.registerCoworkApi({
    get: (name) => (name === 'connection' ? connection : undefined),
    effect: (execute) => execute(),
    logger: { warn() {} },
  }, ports)
  return routes
}

/**
 * Send the real client's request through the real route and return both the
 * route's status and the client's rejection.
 *
 * @param {Map<string, Function>} routes Registered routes.
 * @param {object} payload Client payload.
 * @returns {Promise<{ status: number, error: object }>} Observed wire result.
 */
async function resolveThroughSeam(routes, payload) {
  const originalFetch = globalThis.fetch
  let status = 0
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url)
    const route = routes.get(path.split('?')[0])
    assert.ok(route !== undefined, `no panel route for ${path}`)
    // A real transport supplies the Host header; the replaced network is the
    // only part of this hop the seam may stand in for.
    const response = await route(new Request(`http://${HOST}${path}`, { ...init, headers: { ...init.headers, host: HOST } }))
    status = response.status
    return response
  }
  try {
    await assert.rejects(
      () => client.resolveInboxRequest(payload),
      (error) => error instanceof client.PanelApiError && error.code === 'inbox/not-member',
    )
  } finally {
    globalThis.fetch = originalFetch
  }
  return { status, error: { code: 'inbox/not-member' } }
}

test('a card resolved from another topic is refused with 403 inbox/not-member', async () => {
  await withRepo(async (repoPath) => {
    const store = await seedProject(repoPath, [topic(CARD_TOPIC, 'Card topic'), topic(MAIN_TOPIC, 'Main topic')], { master: MASTER })
    await seedRequest(repoPath, store, {
      requestId: 'req-seam-card',
      topic: topic(CARD_TOPIC, 'Card topic'),
      kind: 'user-review',
      payload: { purpose: 'approve the seam card' },
    })
    const { ports } = fakePorts(repoPath)
    const routes = registerRoutes(ports)
    const outcome = await resolveThroughSeam(routes, {
      sessionId: MAIN_TOPIC,
      requestId: 'req-seam-card',
      action: 'pass',
    })
    assert.equal(outcome.status, 403)
    assert.equal(outcome.error.code, 'inbox/not-member')
  }, 'cowork-seam-inbox-')
})

test('the same resolution succeeds when the card topic session sends it', async () => {
  await withRepo(async (repoPath) => {
    const store = await seedProject(repoPath, [topic(CARD_TOPIC, 'Card topic'), topic(MAIN_TOPIC, 'Main topic')], { master: MASTER })
    await seedRequest(repoPath, store, {
      requestId: 'req-seam-own',
      topic: topic(CARD_TOPIC, 'Card topic'),
      kind: 'user-review',
      payload: { purpose: 'approve from the owning session' },
    })
    const { ports } = fakePorts(repoPath)
    const routes = registerRoutes(ports)
    const originalFetch = globalThis.fetch
    let status = 0
    globalThis.fetch = async (url, init = {}) => {
      const path = String(url)
      const route = routes.get(path.split('?')[0])
      const response = await route(new Request(`http://${HOST}${path}`, { ...init, headers: { ...init.headers, host: HOST } }))
      status = response.status
      return response
    }
    try {
      const body = await client.resolveInboxRequest({
        sessionId: CARD_TOPIC,
        requestId: 'req-seam-own',
        action: 'pass',
      })
      assert.equal(status, 200)
      assert.equal(body.item.status, 'passed')
      assert.match(body.item.resolutionMessage, /已通过评审/)
    } finally {
      globalThis.fetch = originalFetch
    }
  }, 'cowork-seam-inbox-')
})

test('the seam cites the route path the client actually posts to', () => {
  assert.equal(contract.INBOX_RESOLVE_PATH, '/api/cowork.inbox.resolve')
})
