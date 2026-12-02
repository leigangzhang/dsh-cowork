import test from 'node:test'
import assert from 'node:assert/strict'
import { makeSeedProject, makeTopicFixture, withRepo } from '../../support/inbox-fixtures.mjs'

/**
 * The archive seam: the real panel client sends one resolve request, the real
 * panel route and store consume it, and only the network hop is replaced.
 *
 * The H11 failure this pins: the panel shows no confirmation before archiving a
 * topic and offers no undo afterwards. A topic that still has an unmerged work
 * item is archived by the same single request, and the response carries no
 * field that could drive a confirmation or an undo. The browser-level visual
 * check belongs to V7; this seam only proves the wire behaviour.
 */
const api = await import('../../../src/panel/api.ts')
const client = await import('../../../src/client/api.ts')
const { ProjectStore } = await import('../../../src/store/project-store.ts')

const NOW = new Date('2026-12-02T09:00:00.000Z')
const HOST = '127.0.0.1:3080'
const MASTER = 'session-master'
const TOPIC = 'session-topic-archive'

const topicFixture = makeTopicFixture({ scope: 'archive seam' })
const seedProject = makeSeedProject({ clock: () => NOW })

/** One unmerged work item that the archive request must leave untouched. */
function reviewingWorkItem(repoPath) {
  const stamp = NOW.toISOString()
  return {
    workItemId: 'wi-unmerged',
    topicId: TOPIC,
    path: `${repoPath}/.dsh-cowork/workitems/wi-unmerged`,
    branch: 'cowork/wi-unmerged',
    baseCommit: null,
    headCommit: null,
    status: 'reviewing',
    createdAt: stamp,
    updatedAt: stamp,
  }
}

/** Host ports with the one project session; nothing here is part of the seam. */
function fakePorts(repoPath) {
  const state = { logs: [] }
  return {
    state,
    ports: {
      listSessions: async () => ({ items: [{ sessionId: MASTER, cwd: repoPath }] }),
      findProjectRoot: async () => repoPath,
      createStore: (path) => new ProjectStore({ repoPath: path, clock: () => NOW }),
      now: () => NOW,
      log: (message) => state.logs.push(message),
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
 * Send the real client's resolve request through the real route.
 *
 * @param {Map<string, Function>} routes Registered routes.
 * @param {string} topicId Topic to archive.
 * @returns {Promise<{ response: object, requests: number }>} The client result and the request count.
 */
async function archiveThroughSeam(routes, topicId) {
  const originalFetch = globalThis.fetch
  let requests = 0
  globalThis.fetch = async (url, init = {}) => {
    requests += 1
    const path = String(url)
    const route = routes.get(path.split('?')[0])
    assert.ok(route !== undefined, `no panel route for ${path}`)
    // A real transport supplies the Host header; the replaced network is the
    // only part of this hop the seam may stand in for.
    return route(new Request(`http://${HOST}${path}`, { ...init, headers: { ...init.headers, host: HOST } }))
  }
  try {
    const response = await client.resolveTopic(MASTER, topicId)
    return { response, requests }
  } finally {
    globalThis.fetch = originalFetch
  }
}

test('archiving a topic with an unmerged work item takes effect in one request with no confirmation or undo', async () => {
  await withRepo(async (repoPath) => {
    const store = await seedProject(repoPath, [topicFixture({ topicId: TOPIC })], {
      master: MASTER,
      workItems: [reviewingWorkItem(repoPath)],
    })
    const { ports } = fakePorts(repoPath)
    const routes = registerRoutes(ports)

    const { response, requests } = await archiveThroughSeam(routes, TOPIC)

    assert.equal(requests, 1, 'one resolve request performs the archive')
    assert.equal(response.alreadyResolved, false, 'the first request changes the topic')
    assert.equal(response.topic.status, 'resolved', 'the topic is archived by that single request')
    const wire = JSON.stringify(response)
    assert.ok(
      !/\b(?:confirm\w*|undo|restore\w*)\b/i.test(wire),
      `no confirmation or undo field is present in the response: ${wire.slice(0, 300)}`,
    )
    const document = await store.readIndexDocument()
    assert.equal(document.topics[0].status, 'resolved', 'the store holds the archived topic')
    assert.equal(document.workItems[0].status, 'reviewing', 'the unmerged work item was not advanced or merged')
  }, 'cowork-seam-archive-')
})
