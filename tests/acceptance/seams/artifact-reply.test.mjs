import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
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
 * ids it carries. Only the host prompt and the model are stand-ins: the
 * captured prompt is what a model would see, and the test calls the tool with
 * the ids such a model could pass.
 *
 * It covers the H1/L4 chain that neither module's unit suite can see: a user
 * reply inside an existing thread is dispatched under the reply's own id, while
 * the reply tool accepts any id inside a thread and normalizes it to the root.
 */
const { registerArtifactTools } = await import('../../../src/tools/artifact.ts')

const SPEC = '# Spec\n\nfirst paragraph\nsecond paragraph\n'
const ROOT = 'comment-root'
const OTHER = 'comment-other'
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
 * One repository with a project index, a registered work item, two existing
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
    await runtime.store.appendComment(makeComment({
      artifactId: record.artifactId,
      eventId: 'comment-event-other',
      commentId: OTHER,
      threadId: OTHER,
      body: 'A second thread.',
    }))
    await runtime.store.mutateRecord(record.artifactId, (current) => ({ ...current, commentCount: 2 }))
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

test('a user reply inside an existing thread is delivered and answered with any id of that thread', async () => {
  await withSeam(async ({ artifactId, harness, host, prompts, repoPath, runtime }) => {
    const submitted = await userReply(harness, artifactId, ROOT, 'Please also fix the intro.')
    assert.equal(submitted.ok, true)
    assert.equal(submitted.comment.type, 'reply')
    assert.equal(submitted.comment.threadId, ROOT)
    const replyId = submitted.comment.commentId
    // The batch names the trigger comment; the thread it belongs to stays in
    // the dispatcher's memory and is not part of the panel API's record.
    assert.deepEqual(submitted.dispatch.commentIds, [replyId])
    assert.equal('threadIds' in submitted.dispatch, false)

    await waitForSent(runtime, artifactId, prompts, 1)
    const delivered = prompts[0].content[0].text
    assert.ok(delivered.includes(`--- annotation ${replyId} ---`))

    const reply = host.registry.get('cowork_artifact_reply')
    const byReplyId = await reply.execute(
      { artifactId, commentIds: [replyId], body: 'Tightened the intro.' },
      fakeExec(SESSION, repoPath),
    )
    assert.equal(byReplyId.ok, true, `a reply id inside the thread must be accepted: ${JSON.stringify(byReplyId.error)}`)
    assert.equal(byReplyId.replied, 1)
    assert.equal(byReplyId.dispatchId, submitted.dispatch.dispatchId)
    assert.equal((await runtime.store.readLatestDispatch(artifactId)).state, 'replied')
    const firstReply = (await runtime.store.readComments(artifactId))
      .find((event) => event.type === 'reply' && event.author === 'model')
    assert.equal(firstReply.threadId, ROOT)

    // The root id is equally valid: both ids normalize to the same thread.
    const second = await userReply(harness, artifactId, ROOT, 'And the second paragraph.')
    await waitForSent(runtime, artifactId, prompts, 2)
    const byRootId = await reply.execute(
      { artifactId, commentIds: [ROOT], body: 'Fixed the second paragraph too.' },
      fakeExec(SESSION, repoPath),
    )
    assert.equal(byRootId.ok, true)
    assert.equal(byRootId.dispatchId, second.dispatch.dispatchId)
    const replies = (await runtime.store.readComments(artifactId))
      .filter((event) => event.type === 'reply' && event.author === 'model')
    assert.equal(replies.length, 2)
    assert.deepEqual(replies.map((event) => event.threadId), [ROOT, ROOT])

    // The stored dispatch format is unchanged: no row carries thread ids.
    const log = await readFile(join(repoPath, '.dsh-cowork', 'artifacts', artifactId, 'dispatch.jsonl'), 'utf8')
    const rows = log.split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line))
    assert.ok(rows.length > 0)
    for (const row of rows) assert.equal('threadIds' in row, false)
  })
})

test('a reply naming a thread outside the in-flight batch is refused', async () => {
  await withSeam(async ({ artifactId, harness, host, prompts, repoPath, runtime }) => {
    const submitted = await userReply(harness, artifactId, ROOT, 'One more look, please.')
    await waitForSent(runtime, artifactId, prompts, 1)

    const reply = host.registry.get('cowork_artifact_reply')
    const outside = await reply.execute(
      { artifactId, commentIds: [OTHER], body: 'Answering the wrong thread.' },
      fakeExec(SESSION, repoPath),
    )
    assert.equal(outside.ok, false)
    assert.equal(outside.error.code, 'artifact/anchor-invalid')
    // A refused reply writes nothing and leaves the batch waiting.
    const replies = await runtime.store.readComments(artifactId)
    assert.equal(replies.filter((event) => event.type === 'reply' && event.author === 'model').length, 0)
    assert.equal((await runtime.store.readLatestDispatch(artifactId)).state, 'sent')

    const valid = await reply.execute(
      { artifactId, commentIds: [submitted.comment.commentId], body: 'Handled.' },
      fakeExec(SESSION, repoPath),
    )
    assert.equal(valid.ok, true, `an id inside the delivered thread must be accepted: ${JSON.stringify(valid.error)}`)
    assert.equal((await runtime.store.readLatestDispatch(artifactId)).state, 'replied')
  })
})

test('a reply naming a comment id from another work item is refused as not found', async () => {
  await withSeam(async ({ artifactId, harness, host, prompts, repoPath, runtime }) => {
    const otherArtifactId = 'artifact-22222222-2222-4222-8222-222222222222'
    await runtime.store.createRecord(makeRecord({ artifactId: otherArtifactId, ownerSessionId: SESSION }))
    await runtime.store.appendComment(makeComment({
      artifactId: otherArtifactId,
      eventId: 'comment-event-foreign',
      commentId: 'comment-foreign',
      threadId: 'comment-foreign',
      body: 'A thread on another work item.',
    }))
    await userReply(harness, artifactId, ROOT, 'Please look again.')
    await waitForSent(runtime, artifactId, prompts, 1)

    const reply = host.registry.get('cowork_artifact_reply')
    const foreign = await reply.execute(
      { artifactId, commentIds: ['comment-foreign'], body: 'Answering the wrong work item.' },
      fakeExec(SESSION, repoPath),
    )
    assert.equal(foreign.ok, false)
    assert.equal(foreign.error.code, 'artifact/not-found')
    assert.equal((await runtime.store.readComments(otherArtifactId)).length, 1)
    assert.equal((await runtime.store.readLatestDispatch(artifactId)).state, 'sent')
  })
})
