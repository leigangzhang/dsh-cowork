import test from 'node:test'
import assert from 'node:assert/strict'
import {
  NOW,
  PROJECT_ID,
  SESSION,
  createHarness,
  jsonOf,
  makeComment,
  makeRecord,
  makeRepo,
} from '../../support/artifact-fixtures.mjs'
import { makeSeedProject, makeTopicFixture } from '../../support/inbox-fixtures.mjs'

/**
 * The annotation-delivery seam: the real comment route produces a dispatch
 * batch, the real dispatcher delivers it, and the real reply tool consumes the
 * ids it carries. Only the host prompt and the model are stand-ins.
 *
 * The H1 failure this pins: a user reply inside an existing thread is
 * dispatched under the reply's own id, while `cowork_artifact_reply` accepts
 * only root thread ids. The model therefore has no id it may pass: the tool
 * refuses every id in the batch, and the turn ends with the batch failed as
 * `artifact/reply-missing`.
 */
const { registerArtifactTools } = await import('../../../src/tools/artifact.ts')

const SPEC = '# Spec\n\nfirst paragraph\nsecond paragraph\n'
const ROOT = 'comment-root'
const topic = makeTopicFixture({ topicId: 'session-topic', title: 'Spec topic' })
const seedProject = makeSeedProject({ clock: () => NOW })

/** The tool registry a host would expose. */
function fakeToolHost() {
  const registry = new Map()
  return {
    registry,
    tools: {
      register(definition) {
        registry.set(definition.name, definition)
        return () => registry.delete(definition.name)
      },
    },
  }
}

/** The structured execution identity one tool call receives. */
function fakeExec(sessionId, cwd) {
  return { agent: { id: sessionId, session: { header: { cwd } } } }
}

/** Host ports the artifact tools need but this chain never exercises. */
function toolDeps(manager) {
  return {
    sessionController: {
      async create() { throw new Error('must not create sessions') },
      async rename() { throw new Error('must not rename sessions') },
      async prompt() { throw new Error('must not prompt sessions') },
      async list() { return { items: [] } },
      async inspect(sessionId) { return { meta: { id: sessionId } } },
    },
    workspaceRegistry: {
      async resolveByPath(path) { return { id: 'workspace-1', path } },
      async create(path) { return { id: 'workspace-1', path } },
      async delete() { return true },
      async archiveSession() {} },
    agentPresets: {},
    clock: () => NOW,
    log: () => {},
    artifactRuntime: { runtimeFor: (path) => manager.runtimeFor(path) },
  }
}

/** Poll until `predicate` holds or the deadline passes. */
async function waitUntil(predicate, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`timed out: ${label}`)
}

/**
 * One repository with a project index, a registered work item with two
 * threads, the real panel routes, and the real artifact tools on one runtime.
 */
async function withSeam(operation) {
  const repo = await makeRepo({ 'docs/spec.md': SPEC })
  const prompts = []
  const harness = await createHarness({
    repoPath: repo.repoPath,
    prompt: {
      async prompt(request) {
        prompts.push(request)
        return { accepted: true }
      },
    },
    dispatch: { windowMs: 5, retryDelaysMs: [], timeoutMs: 10_000, recoverOnCreate: false },
    sessionTitle: 'Spec topic',
  })
  try {
    await seedProject(repo.repoPath, [topic()], { master: SESSION, projectId: PROJECT_ID })
    const runtime = harness.runtime()
    const record = makeRecord({ ownerSessionId: SESSION })
    await runtime.store.createRecord(record)
    await runtime.store.appendComment(makeComment({
      artifactId: record.artifactId,
      eventId: 'comment-event-root',
      commentId: ROOT,
      threadId: ROOT,
      body: 'Please tighten the intro.',
    }))
    await runtime.store.mutateRecord(record.artifactId, (current) => ({ ...current, commentCount: 1 }))
    const host = fakeToolHost()
    registerArtifactTools(host, toolDeps(harness.manager))
    return await operation({
      artifactId: record.artifactId,
      harness,
      host,
      prompts,
      repoPath: repo.repoPath,
      runtime,
    })
  } finally {
    await harness.cleanup()
  }
}

/** Post one user reply inside an existing thread and return its response body. */
async function userReply(harness, artifactId, threadId, body) {
  const response = await harness.request('/api/cowork.artifact.comment', {
    method: 'POST',
    body: { sessionId: SESSION, artifactId, threadId, body },
  })
  assert.equal(response.status, 200)
  return jsonOf(response)
}

/** Wait for a batch to be accepted by the host prompt and reach `sent`. */
async function waitForSent(runtime, artifactId, prompts, count) {
  await waitUntil(() => prompts.length === count, 'dispatch prompt')
  await waitUntil(async () => (await runtime.store.readLatestDispatch(artifactId))?.state === 'sent', 'batch sent')
}

test('a reply inside a thread is dispatched under an id the reply tool refuses, and the batch fails', async () => {
  await withSeam(async ({ artifactId, harness, host, prompts, repoPath, runtime }) => {
    const submitted = await userReply(harness, artifactId, ROOT, 'Please also fix the intro.')
    assert.equal(submitted.ok, true)
    assert.equal(submitted.comment.type, 'reply')
    assert.equal(submitted.comment.threadId, ROOT)
    const replyId = submitted.comment.commentId
    // The batch names the reply's own id, not the root thread it belongs to.
    assert.deepEqual(submitted.dispatch.commentIds, [replyId])
    assert.equal(submitted.dispatch.commentIds.includes(ROOT), false)

    await waitForSent(runtime, artifactId, prompts, 1)
    const delivered = prompts[0].content[0].text
    assert.ok(delivered.includes(`--- annotation ${replyId} ---`))

    // The model can only pass the ids the delivery prompt printed, and the
    // reply tool accepts only root thread ids; a reply id is refused.
    const reply = host.registry.get('cowork_artifact_reply')
    const refused = await reply.execute(
      { artifactId, commentIds: [replyId], body: 'Tightened the intro.' },
      fakeExec(SESSION, repoPath),
    )
    assert.equal(refused.ok, false)
    // On the current code the reply id is not a known root thread, so the tool
    // refuses the only id the delivery prompt printed.
    assert.equal(refused.error.code, 'artifact/not-found')
    assert.equal((await runtime.store.readComments(artifactId))
      .filter((event) => event.type === 'reply' && event.author === 'model').length, 0)

    // With no acceptable id, the turn ends without a reply and the dispatcher
    // closes the batch as a missing reply.
    const dispatcher = runtime.dispatch
    assert.ok(dispatcher !== null)
    await dispatcher.onTurnStart(SESSION)
    await dispatcher.onTurnEnd(SESSION)
    const latest = await runtime.store.readLatestDispatch(artifactId)
    assert.equal(latest.state, 'failed')
    assert.equal(latest.errorCode, 'artifact/reply-missing')
  })
})
