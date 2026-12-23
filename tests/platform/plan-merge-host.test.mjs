import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import '../support/ts-hook.mjs'

const { createMemoryPorts } = await import('../../tests/fixtures/plan-memory.mjs')
const { createPlanStore } = await import('../../src/domains/plan/index.ts')
const { createPlanTaskBranches } = await import('../../src/platform/plan-topics.ts')
const { buildMergeRequest, createPlanMergeHost } = await import('../../src/platform/plan-merge-host.ts')
const { NOW, assignment, contract, feature, plan, task } = await import('../../tests/fixtures/plan-builders.mjs')

const BRANCH = 'cowork/topic-topic-1'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function write(dir, path, content) {
  mkdirSync(dirname(join(dir, path)), { recursive: true })
  writeFileSync(join(dir, path), content)
}

function repository(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-plan-merge-host-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  git(dir, ['init', '-q', '-b', 'main'])
  git(dir, ['config', 'user.email', 'cowork-test@example.invalid'])
  git(dir, ['config', 'user.name', 'Cowork Test'])
  write(dir, '.gitignore', '.dsh-cowork/\n')
  write(dir, 'README.md', 'base\n')
  git(dir, ['add', '.gitignore', 'README.md'])
  git(dir, ['commit', '-q', '-m', 'base'])
  return dir
}

/** A real topic clone at `.dsh-cowork/topics/topic-1` with one commit. */
function topicClone(dir, branch, file = 'src/a/x.ts', content = 'topic\n') {
  const clone = join(dir, '.dsh-cowork', 'topics', 'topic-1')
  mkdirSync(dirname(clone), { recursive: true })
  git(dir, ['clone', '-q', dir, clone])
  git(clone, ['config', 'user.email', 'cowork-test@example.invalid'])
  git(clone, ['config', 'user.name', 'Cowork Test'])
  git(clone, ['checkout', '-q', '-b', branch])
  write(clone, file, content)
  git(clone, ['add', file])
  git(clone, ['commit', '-q', '-m', 'topic work'])
  return git(clone, ['rev-parse', 'HEAD'])
}

function messageEvent(seq, taskId, handoff) {
  return {
    seq,
    at: NOW,
    projectId: 'proj',
    type: 'message.posted',
    actor: 'topic',
    payload: {
      message: {
        msgId: `M-${taskId}-${seq}`,
        from: { role: 'topic', topicId: 'topic-1', sessionId: 'S1' },
        to: { role: 'master' },
        kind: 'done',
        taskId,
        planRev: 1,
        priority: 'normal',
        needsReply: false,
        body: 'done',
        refs: [],
        dedupeKey: null,
        createdAt: NOW,
      },
      ...(handoff === undefined ? {} : { handoff }),
    },
  }
}

function handoffOf(head, overrides = {}) {
  return {
    summary: 'done',
    head,
    changedPaths: ['src/a/x.ts'],
    commands: [{ command: 'npm run check:repo-rules', exitCode: 0 }],
    openQuestions: [],
    outputs: [],
    ...overrides,
  }
}

async function setup(t, options = {}) {
  const dir = repository(t)
  const head = options.noBranch === true
    ? null
    : topicClone(dir, options.branch ?? BRANCH, options.file, options.content)
  const ports = createMemoryPorts(NOW)
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'P9' })
  const branches = createPlanTaskBranches({ kv: ports.kv, repoPath: dir })
  if (options.noMapping !== true && head !== null) await branches.record('T1', 'topic-1')

  const F1 = feature('F1', { ownedScope: options.ownedScope ?? ['src/a/x.ts'] })
  const F2 = feature('F2', { ownedScope: ['src/b/'] })
  const taskOverrides = { status: 'merge_ready', contract: { inScope: ['src/a/x.ts'], reviewPolicy: 'independent' }, ...options.task }
  const T1 = task('T1', 'F1', taskOverrides)
  const features = options.missingFeature === true ? [F2] : [F1, F2]
  const events = [
    {
      at: NOW,
      projectId: 'proj',
      type: 'plan.created',
      actor: 'plugin',
      payload: {
        plan: plan({ planId: 'P1' }),
        features,
        tasks: [T1],
      },
    },
  ]
  const release = assignment('A-old', 'T1', { state: 'released', lockedPaths: ['src/old.ts'] })
  const missingTask = assignment('A-missing', 'T9', { state: 'running', lockedPaths: ['src/z.ts'] })
  const live = assignment('A-live', 'T2', { state: 'running', lockedPaths: ['src/b/y.ts'] })
  const T2 = task('T2', 'F2', { status: 'running' })
  events.push(
    { at: NOW, projectId: 'proj', type: 'plan.created', actor: 'plugin', payload: { plan: plan({ planId: 'P2' }), features: [], tasks: [T2] } },
    { at: NOW, projectId: 'proj', type: 'assignment.reserved', actor: 'plugin', payload: { assignment: release } },
    { at: NOW, projectId: 'proj', type: 'assignment.reserved', actor: 'plugin', payload: { assignment: missingTask } },
    { at: NOW, projectId: 'proj', type: 'assignment.reserved', actor: 'plugin', payload: { assignment: live } },
  )
  const otherMessage = messageEvent(events.length + 1, 'T2', undefined)
  events.push(otherMessage)
  if (options.reviewFirst === true) {
    events.push({
      at: NOW,
      projectId: 'proj',
      type: 'review.recorded',
      actor: 'plugin',
      payload: { taskId: 'T1', verdict: 'pass', note: 'ok', topicId: null, topicName: null, sessionId: null },
    })
  }
  if (options.handoff !== false) {
    events.push(messageEvent(events.length + 1, 'T1', handoffOf(options.head ?? head, options.handoff ?? {})))
  }
  if (options.review !== null && options.reviewFirst !== true) {
    events.push({
      at: NOW,
      projectId: 'proj',
      type: 'review.recorded',
      actor: 'plugin',
      payload: { taskId: 'T1', verdict: options.review ?? 'pass', note: 'ok', topicId: null, topicName: null, sessionId: null },
    })
  }
  events.push({
    at: NOW,
    projectId: 'proj',
    type: 'review.recorded',
    actor: 'plugin',
    payload: { taskId: 'T2', verdict: 'needs_revision', note: 'no', topicId: null, topicName: null, sessionId: null },
  })
  const ordered = events.map((event, index) => ({ ...event, seq: index + 1 }))
  // Seed through the memory log so the store snapshot and the read agree.
  const seededPorts = createMemoryPorts(NOW)
  const seededStore = createPlanStore('proj', seededPorts, { pathExists: () => true, newPlanId: () => 'P9' })
  await seededPorts.events.append(ordered.map(({ seq: _seq, ...event }) => event))
  return { dir, head, ports: seededPorts, store: seededStore, branches }
}

function hostFor(fixture, options = {}) {
  return createPlanMergeHost({
    repoPath: fixture.dir,
    store: fixture.store,
    events: fixture.ports.events,
    branches: fixture.branches,
    requiredGates: options.requiredGates ?? [],
    ...(options.runGit === undefined ? {} : { runGit: options.runGit }),
  })
}

test('a permitted merge holds the lease, lands a merge commit and releases the lock', async (t) => {
  const fixture = await setup(t)
  const host = hostFor(fixture, { requiredGates: ['npm run check:repo-rules'] })
  assert.equal(await host.acquire('T1'), true)
  assert.equal(await host.acquire('T1'), true)
  assert.equal(await host.acquire('T2'), false)
  await host.release('T1')
  assert.equal(await host.acquire('T2'), true)
  await host.release('T2')

  assert.equal(await host.acquire('T1'), true)
  const outcome = await host.merge({ taskId: 'T1', head: fixture.head })
  await host.release('T1')
  assert.equal(outcome.ok, true)
  assert.equal(git(fixture.dir, ['rev-parse', 'HEAD']), outcome.commit)
  assert.equal(git(fixture.dir, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ').length, 3)
  assert.equal(git(fixture.dir, ['show', 'HEAD:src/a/x.ts']), 'topic')
})

test('the adapter refuses a request the host permit rejects or a moved handoff head', async (t) => {
  const noReview = await setup(t, { review: null })
  assert.deepEqual(
    await hostFor(noReview).merge({ taskId: 'T1', head: noReview.head }),
    { ok: false, refused: 'merge permit refused: review_missing' },
  )

  const revision = await setup(t, { review: 'needs_revision' })
  assert.deepEqual(
    await hostFor(revision).merge({ taskId: 'T1', head: revision.head }),
    { ok: false, refused: 'merge permit refused: review_not_pass' },
  )

  const reviewFirst = await setup(t, { reviewFirst: true })
  assert.deepEqual(
    await hostFor(reviewFirst).merge({ taskId: 'T1', head: reviewFirst.head }),
    { ok: false, refused: 'merge permit refused: review_missing' },
  )

  const outOfScope = await setup(t, {
    ownedScope: ['src/b/'],
    handoff: { changedPaths: ['src/c/other.ts'] },
  })
  assert.deepEqual(
    await hostFor(outOfScope).merge({ taskId: 'T1', head: outOfScope.head }),
    { ok: false, refused: 'merge permit refused: out_of_scope' },
  )

  const failedGate = await setup(t, { handoff: { commands: [{ command: 'npm run check:repo-rules', exitCode: 1 }] } })
  assert.deepEqual(
    await hostFor(failedGate).merge({ taskId: 'T1', head: failedGate.head }),
    { ok: false, refused: 'merge permit refused: gates_failed' },
  )

  const missingGate = await setup(t)
  assert.deepEqual(
    await hostFor(missingGate, { requiredGates: ['npm run lint'] }).merge({ taskId: 'T1', head: missingGate.head }),
    { ok: false, refused: 'merge permit refused: gates_missing' },
  )

  const noHandoff = await setup(t, { handoff: false })
  assert.deepEqual(
    await hostFor(noHandoff).merge({ taskId: 'T1', head: noHandoff.head }),
    { ok: false, refused: 'no handoff head is recorded for task T1' },
  )

  const nullHead = await setup(t, { handoff: { head: null } })
  assert.deepEqual(
    await hostFor(nullHead).merge({ taskId: 'T1', head: nullHead.head }),
    { ok: false, refused: 'no handoff head is recorded for task T1' },
  )

  const movedHead = await setup(t)
  assert.deepEqual(
    await hostFor(movedHead).merge({ taskId: 'T1', head: 'a'.repeat(40) }),
    { ok: false, refused: `the reported handoff head ${movedHead.head} is not the requested head ${'a'.repeat(40)}` },
  )
})

test('the adapter refuses missing ledger entries and an unrecorded topic branch', async (t) => {
  const fixture = await setup(t)
  const snapshot = await fixture.store.snapshot()
  const events = await fixture.ports.events.read()
  assert.deepEqual(
    buildMergeRequest({ taskId: 'T9', events, projection: snapshot, requiredGates: [] }),
    { ok: false, refused: 'no task is recorded for T9' },
  )
  const missingFeature = await setup(t, { missingFeature: true })
  const missingSnapshot = await missingFeature.store.snapshot()
  assert.deepEqual(
    buildMergeRequest({
      taskId: 'T1',
      events: await missingFeature.ports.events.read(),
      projection: missingSnapshot,
      requiredGates: [],
    }),
    { ok: false, refused: 'no feature is recorded for task T1' },
  )

  const noMapping = await setup(t, { noMapping: true })
  assert.deepEqual(
    await hostFor(noMapping).merge({ taskId: 'T1', head: noMapping.head }),
    { ok: false, refused: 'no topic branch is recorded for task T1' },
  )
})

test('the repository preconditions refuse before any git write', async (t) => {
  const offMain = await setup(t)
  git(offMain.dir, ['checkout', '-q', '-b', 'elsewhere'])
  const mainBefore = git(offMain.dir, ['rev-parse', 'main'])
  const offMainOutcome = await hostFor(offMain).merge({ taskId: 'T1', head: offMain.head })
  assert.equal(offMainOutcome.ok, false)
  assert.match(offMainOutcome.refused, /not on main/)
  assert.equal(git(offMain.dir, ['rev-parse', 'main']), mainBefore)
  git(offMain.dir, ['checkout', '-q', 'main'])

  const dirty = await setup(t)
  write(dirty.dir, 'README.md', 'uncommitted\n')
  const dirtyOutcome = await hostFor(dirty).merge({ taskId: 'T1', head: dirty.head })
  assert.equal(dirtyOutcome.ok, false)
  assert.match(dirtyOutcome.refused, /uncommitted changes/)
  git(dirty.dir, ['checkout', '-q', '--', 'README.md'])

  const moved = await setup(t)
  const movedClone = join(moved.dir, '.dsh-cowork', 'topics', 'topic-1')
  write(movedClone, 'src/a/y.ts', 'extra\n')
  git(movedClone, ['add', 'src/a/y.ts'])
  git(movedClone, ['commit', '-q', '-m', 'move the branch'])
  const movedOutcome = await hostFor(moved).merge({ taskId: 'T1', head: moved.head })
  assert.equal(movedOutcome.ok, false)
  assert.match(movedOutcome.refused, /moved/)
})

test('a conflicting merge reports its paths and leaves main unchanged', async (t) => {
  const fixture = await setup(t, { file: 'README.md', content: 'topic change\n' })
  write(fixture.dir, 'README.md', 'main change\n')
  git(fixture.dir, ['add', 'README.md'])
  git(fixture.dir, ['commit', '-q', '-m', 'main change'])
  const mainBefore = git(fixture.dir, ['rev-parse', 'main'])
  const outcome = await hostFor(fixture).merge({ taskId: 'T1', head: fixture.head })
  assert.deepEqual(outcome, { ok: false, conflicts: ['README.md'] })
  assert.equal(git(fixture.dir, ['rev-parse', 'main']), mainBefore)
  assert.equal(git(fixture.dir, ['status', '--porcelain']), '')
})

test('a non-conflict git failure throws instead of becoming a refusal', async (t) => {
  const fixture = await setup(t)
  const host = hostFor(fixture, {
    runGit: async () => ({ code: 1, stdout: '', stderr: 'git is unavailable' }),
  })
  await assert.rejects(
    () => host.merge({ taskId: 'T1', head: fixture.head }),
    /cannot read the current branch: git is unavailable/,
  )
})
