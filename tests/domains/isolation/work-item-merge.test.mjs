import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import '../../support/ts-hook.mjs'
import { installMergeBarrier, mergeLockRecord, settleOrWait, signalingMergeLockHost } from '../../support/merge-lock-fixtures.mjs'

/**
 * The work-item tool surface (M10.2b): `cowork_work_item_create` and
 * `cowork_checkout_merge` driven against real temporary git repositories and
 * the canonical project store, including the deprecated thread-clone alias and
 * both tools' refusal paths. The pure model lives in
 * `work-item-model.test.mjs`; the in-process creation flow in
 * `work-item-create.test.mjs`.
 */
const { nodeGitRunner } = await import('../../../src/domains/isolation/checkout.ts')
const isolationTools = await import('../../../src/tools/isolation.ts')
const { registerCheckoutTools, registerWorkItemTools } = isolationTools
const { ProjectStore } = await import('../../../src/store/project-store.ts')
const {
  buildReviewRequestRecord,
  reviewRequestFileName,
  serializeReviewRequestRecord,
  validateReviewRequestInput,
} = await import('../../../src/domains/review/review-request.ts')

function makeRepo(t) {
  const repo = mkdtempSync(join(tmpdir(), 'cowork-work-item-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  return realpathSync(repo)
}

// ---------------------------------------------------------------------------
// the work-item tool surface (M10.2b)
// ---------------------------------------------------------------------------

const TOOL_NOW = new Date('2026-11-08T04:00:00.000Z')

/** Run git synchronously in a test repository; throws on a non-zero exit. */
function gitSync(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/** A real temporary repository whose one commit is checked out on `main`. */
function initGitProject(t) {
  const repo = makeRepo(t)
  gitSync(repo, ['init', '-q', '-b', 'main'])
  gitSync(repo, ['config', 'user.email', 'cowork-test@example.invalid'])
  gitSync(repo, ['config', 'user.name', 'Cowork Test'])
  writeFileSync(join(repo, '.gitignore'), '.dsh-cowork/\n')
  writeFileSync(join(repo, 'app.ts'), 'export const value = 1\n')
  gitSync(repo, ['add', '.gitignore', 'app.ts'])
  gitSync(repo, ['commit', '-q', '-m', 'base'])
  return { repo, base: gitSync(repo, ['rev-parse', 'HEAD']) }
}

/** A clone at the canonical work-item path, with one commit on cowork/<id>. */
function makeWorkItemClone(repo, workItemId, base) {
  const path = join(repo, '.dsh-cowork', 'workitems', workItemId)
  mkdirSync(dirname(path), { recursive: true })
  gitSync(repo, ['clone', '-q', '--local', repo, path])
  gitSync(path, ['checkout', '-q', '-b', `cowork/${workItemId}`, base])
  writeFileSync(join(path, 'work.ts'), 'export const work = 1\n')
  gitSync(path, ['add', 'work.ts'])
  gitSync(path, ['commit', '-q', '-m', 'work item change'])
  return { path, head: gitSync(path, ['rev-parse', 'HEAD']) }
}

/** Commit one more change inside the clone (moves its head). */
function commitInClone(path, file, content) {
  writeFileSync(join(path, file), content)
  gitSync(path, ['add', file])
  gitSync(path, ['commit', '-q', '-m', `change ${file}`])
  return gitSync(path, ['rev-parse', 'HEAD'])
}

/** A canonical v2 topic. */
function toolTopic(repo, overrides = {}) {
  const stamp = TOOL_NOW.toISOString()
  return {
    topicId: 'session-topic',
    title: 'wire the work item',
    status: 'active',
    awaitingReview: false,
    blocked: false,
    scope: '',
    ownedPaths: [],
    aliases: [],
    digest: '',
    cwd: repo,
    legacyCheckoutPath: null,
    createdAt: stamp,
    updatedAt: stamp,
    lastActiveAt: stamp,
    lastDeliveryConfirmedAt: null,
    resolvedAt: null,
    resolvedBy: null,
    latestReviewRequestId: null,
    reviewStatus: null,
    reviewerSessionId: null,
    ...overrides,
  }
}

/** A canonical v2 work item. */
function toolWorkItem(repo, base, overrides = {}) {
  const stamp = TOOL_NOW.toISOString()
  return {
    workItemId: 'wi-1',
    topicId: 'session-topic',
    path: join(repo, '.dsh-cowork', 'workitems', 'wi-1'),
    branch: 'cowork/wi-1',
    baseCommit: base,
    headCommit: base,
    status: 'reviewing',
    createdAt: stamp,
    updatedAt: stamp,
    ...overrides,
  }
}

/** Seed the canonical index for one project. */
async function seedToolStore(repo, options = {}) {
  const store = new ProjectStore({ repoPath: repo, clock: () => TOOL_NOW })
  await store.initIndex('session-master')
  await store.mutateIndexDocument((doc) => ({
    ...doc,
    topics: options.topics ?? [toolTopic(repo)],
    workItems: options.workItems ?? [],
  }))
  return store
}

/** A tool registry that keeps every definition the assembly registers. */
function toolHost() {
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
function toolExec(sessionId, cwd) {
  return { agent: { id: sessionId, session: { header: { cwd } } } }
}

/** The host ports a tool call needs, recorded so tests can assert on them. */
function toolDeps(overrides = {}) {
  const calls = []
  const deps = {
    sessionController: {
      list: async () => ({ items: [] }),
    },
    workspaceRegistry: {
      resolveByPath: async (path) => overrides.workspaceId === undefined
        ? undefined
        : { id: overrides.workspaceId, path },
      create: async () => ({ id: 'workspace-created', path: '/repo' }),
      delete: async (id) => {
        calls.push({ type: 'delete-workspace', id })
        return true
      },
      archiveSession: async (id, options) => {
        calls.push({ type: 'archive-session', id, options })
      },
    },
    agentPresets: { register: async () => async () => {} },
    clock: () => TOOL_NOW,
    ...overrides.extra,
  }
  return { deps, calls }
}

/** Register both isolation tools against one dependency bag. */
function registerToolSet(deps) {
  const host = toolHost()
  registerWorkItemTools(host, deps)
  registerCheckoutTools(host, deps)
  return { create: host.registry.get('cowork_work_item_create'), merge: host.registry.get('cowork_checkout_merge') }
}

/** Write one stored review request for the work item. */
function writeStoredRequest(repo, options = {}) {
  const workItemId = options.workItemId ?? 'wi-1'
  const itemPath = join(repo, '.dsh-cowork', 'workitems', workItemId)
  const scope = {
    topicId: 'session-topic',
    workItemId,
    repoPath: repo,
    workItemPath: itemPath,
    branch: `cowork/${workItemId}`,
    changedPaths: ['work.ts'],
  }
  const input = {
    purpose: 'review the work item change',
    baseCommit: options.baseCommit,
    headCommit: options.headCommit,
    path: itemPath,
    verification: [{ command: 'git diff --stat', exitCode: 0, evidence: 'work.ts changed' }],
  }
  const validated = validateReviewRequestInput(input, scope)
  assert.equal(validated.ok, true, JSON.stringify(validated.ok ? {} : validated.errors))
  const pending = buildReviewRequestRecord(validated.value, {
    requestId: options.requestId ?? 'req-1',
    reviewerSessionId: 'session-reviewer',
    requestedAt: TOOL_NOW,
  })
  const status = options.status ?? 'pass'
  const record = status === 'pending'
    ? pending
    : {
        ...pending,
        status,
        reviewedAt: TOOL_NOW.toISOString(),
        summary: 'reviewed',
        findings: status === 'pass'
          ? []
          : [{ id: 'F1', severity: 'medium', problem: 'p', requiredFix: 'f' }],
      }
  const directory = join(repo, '.dsh-cowork', 'reviews')
  mkdirSync(directory, { recursive: true })
  const fileName = reviewRequestFileName('session-topic', record.requestId)
  writeFileSync(join(directory, fileName), serializeReviewRequestRecord(record))
  return record
}

/** A mergeable project: clone + reviewing record + passed request for its head. */
async function seedMergeableProject(t, options = {}) {
  const { repo, base } = initGitProject(t)
  const clone = makeWorkItemClone(repo, 'wi-1', base)
  const store = await seedToolStore(repo, {
    workItems: [toolWorkItem(repo, base, {
      headCommit: clone.head,
      status: options.workItemStatus ?? 'reviewing',
    })],
  })
  if (options.request !== false) {
    writeStoredRequest(repo, {
      baseCommit: base,
      headCommit: clone.head,
      status: options.requestStatus ?? 'pass',
    })
  }
  return { repo, base, clone, store }
}

/**
 * A store wrapper that replaces named methods and delegates every other call to
 * the real store, so one specific write can fail deterministically.
 */
function storeWith(store, overrides) {
  return new Proxy(store, {
    get(target, property) {
      if (Object.hasOwn(overrides, property)) return overrides[property]
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

/** A legacy thread clone at `.dsh-cowork/threads/<id>` with one commit. */
function makeLegacyClone(repo, threadId, base) {
  const path = join(repo, '.dsh-cowork', 'threads', threadId)
  mkdirSync(dirname(path), { recursive: true })
  gitSync(repo, ['clone', '-q', '--local', repo, path])
  gitSync(path, ['checkout', '-q', '-b', `cowork/${threadId}`, base])
  writeFileSync(join(path, 'legacy.ts'), 'export const legacy = 1\n')
  gitSync(path, ['add', 'legacy.ts'])
  gitSync(path, ['commit', '-q', '-m', 'legacy change'])
  return path
}

/** A v2 topic the legacy view exposes as a `done` thread with a passed review. */
function legacyTopic(repo, overrides = {}) {
  return toolTopic(repo, {
    topicId: 'legacy-1',
    status: 'resolved',
    reviewStatus: 'pass',
    legacyCheckoutPath: null,
    ...overrides,
  })
}

// --- work_item_create -------------------------------------------------------

test('cowork_work_item_create clones, records, and activates a work item', async (t) => {
  const { repo, base } = initGitProject(t)
  const store = await seedToolStore(repo)
  const { deps } = toolDeps()
  const tools = registerToolSet(deps)

  const result = await tools.create.execute({}, toolExec('session-topic', repo))

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.match(result.workItemId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.equal(result.topicId, 'session-topic')
  assert.equal(result.path, join(repo, '.dsh-cowork', 'workitems', result.workItemId))
  assert.equal(result.branch, `cowork/${result.workItemId}`)
  assert.equal(result.baseCommit, base)
  assert.equal(result.status, 'active')
  assert.equal(existsSync(result.path), true, 'the clone exists on disk')

  const document = await store.readIndexDocument()
  const row = document.workItems.find((entry) => entry.workItemId === result.workItemId)
  assert.equal(row.status, 'active')
  assert.equal(row.baseCommit, base)
  assert.equal(row.headCommit, base)
  assert.equal(row.topicId, 'session-topic')

  const activity = await store.readActivity()
  assert.ok(activity.events.some(
    (event) => event.type === 'work-item-created' && event.details.workItemId === result.workItemId,
  ))
})

test('the master must name an existing topic; a topic creates only for itself', async (t) => {
  const { repo } = initGitProject(t)
  await seedToolStore(repo)
  const { deps } = toolDeps()
  const tools = registerToolSet(deps)

  const noTopic = await tools.create.execute({}, toolExec('session-master', repo))
  assert.equal(noTopic.ok, false)
  assert.equal(noTopic.error.code, 'workitem/create-failed')
  assert.match(noTopic.error.message, /must pass the topicId/)

  const unknownTopic = await tools.create.execute({ topicId: 'session-missing' }, toolExec('session-master', repo))
  assert.equal(unknownTopic.ok, false)
  assert.equal(unknownTopic.error.code, 'topic/not-found')

  const foreignTopic = await tools.create.execute({ topicId: 'session-other' }, toolExec('session-topic', repo))
  assert.equal(foreignTopic.ok, false)
  assert.equal(foreignTopic.error.code, 'role/forbidden')

  const stranger = await tools.create.execute({}, toolExec('session-stranger', repo))
  assert.equal(stranger.ok, false)
  assert.equal(stranger.error.code, 'role/forbidden')

  // The master names the topic explicitly and succeeds.
  const created = await tools.create.execute({ topicId: 'session-topic' }, toolExec('session-master', repo))
  assert.equal(created.ok, true, JSON.stringify(created))
  assert.equal(created.topicId, 'session-topic')
})

test('an unsupported isolation provider is refused before any work', async (t) => {
  const { repo } = initGitProject(t)
  await seedToolStore(repo)
  const { deps } = toolDeps()
  const tools = registerToolSet({ ...deps, isolationProvider: 'worktree' })

  const result = await tools.create.execute({}, toolExec('session-topic', repo))

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'workitem/provider-unsupported')
  assert.equal(existsSync(join(repo, '.dsh-cowork', 'workitems')), false)
})

test('a duplicate work-item id is refused without a second clone', async (t) => {
  const { repo, base } = initGitProject(t)
  await seedToolStore(repo, {
    workItems: [toolWorkItem(repo, base, {
      workItemId: 'wi-fixed',
      path: join(repo, '.dsh-cowork', 'workitems', 'wi-fixed'),
      branch: 'cowork/wi-fixed',
    })],
  })
  const { deps } = toolDeps()
  const tools = registerToolSet({ ...deps, newWorkItemId: () => 'wi-fixed' })

  const result = await tools.create.execute({}, toolExec('session-topic', repo))

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'workitem/already-exists')
  assert.equal(existsSync(join(repo, '.dsh-cowork', 'workitems', 'wi-fixed')), false)
})

test('an unusable generated id is refused before any clone', async (t) => {
  for (const generated of ['../wi', 'wi.1']) {
    const { repo } = initGitProject(t)
    const store = await seedToolStore(repo)
    const { deps } = toolDeps()
    const tools = registerToolSet({ ...deps, newWorkItemId: () => generated })

    const result = await tools.create.execute({}, toolExec('session-topic', repo))

    assert.equal(result.ok, false, generated)
    assert.equal(result.error.code, 'checkout/path-guard', generated)
    assert.match(result.error.message, /not usable as a directory and branch name/)
    const document = await store.readIndexDocument()
    assert.deepEqual(document.workItems, [])
    assert.equal(existsSync(join(repo, '.dsh-cowork', 'workitems')), false)
  }
})

test('a clone failure leaves no clone and no index record', async (t) => {
  const { repo } = initGitProject(t)
  const store = await seedToolStore(repo)
  const { deps } = toolDeps()
  const tools = registerToolSet({
    ...deps,
    runGit: async (args, cwd) => (args[0] === 'clone'
      ? { code: 128, stdout: '', stderr: 'clone refused by the test' }
      : nodeGitRunner(args, cwd)),
  })

  const result = await tools.create.execute({}, toolExec('session-topic', repo))

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'workitem/create-failed')
  assert.match(result.error.message, /clone refused by the test/)
  const document = await store.readIndexDocument()
  assert.deepEqual(document.workItems, [])
  const workitemsDir = join(repo, '.dsh-cowork', 'workitems')
  assert.deepEqual(existsSync(workitemsDir) ? readdirNames(workitemsDir) : [], [])
})

/** Names inside a directory ([] when it is missing). */
function readdirNames(directory) {
  try {
    return execFileSync('ls', ['-A', directory], { encoding: 'utf8' }).split('\n').filter((name) => name !== '')
  } catch {
    return []
  }
}

// --- checkout_merge on a work item -----------------------------------------

test('a passed work item merges into the current branch and is torn down', async (t) => {
  const { repo, clone, store } = await seedMergeableProject(t)
  const { deps } = toolDeps({ workspaceId: 'workspace-1' })
  const tools = registerToolSet(deps)

  const result = await tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo))

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.merged, true)
  assert.equal(result.workItemId, 'wi-1')
  assert.equal(result.headCommit, clone.head)
  assert.equal(result.reviewRequestId, 'req-1')
  assert.deepEqual(result.cleanupErrors, [])
  assert.equal(result.cleanup.removed, true)
  assert.equal(result.cleanup.branchDeleted, true)
  assert.equal(result.cleanup.workspaceId, 'workspace-1')
  assert.equal(result.workItem.status, 'merged')

  assert.equal(gitSync(repo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main')
  assert.equal(existsSync(join(repo, 'work.ts')), true)
  assert.throws(() => gitSync(repo, ['rev-parse', '--verify', 'refs/heads/cowork/wi-1']))

  // The clone is gone, and the index says merged.
  assert.equal(existsSync(clone.path), false)
  const document = await store.readIndexDocument()
  assert.equal(document.workItems[0].status, 'merged')
  assert.equal(document.workItems[0].headCommit, clone.head)

  const activity = await store.readActivity()
  assert.ok(activity.events.some(
    (event) => event.type === 'work-item-merged' && event.details.workItemId === 'wi-1',
  ))
})

test('a head that moved after the review is refused without merging', async (t) => {
  const { repo, base, clone } = await seedMergeableProject(t)
  const moved = commitInClone(clone.path, 'later.ts', 'export const later = 1\n')
  const { deps } = toolDeps()
  const tools = registerToolSet(deps)

  const result = await tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo))

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'checkout/head-mismatch')
  assert.deepEqual(result.error.details.reviewedHeads, [clone.head])
  assert.equal(result.error.details.headCommit, moved)
  assert.equal(existsSync(join(repo, 'work.ts')), false, 'nothing was merged')
  assert.equal(existsSync(clone.path), true, 'the clone stays')
})

test('a work item without a passed review cannot be merged', async (t) => {
  for (const request of [false, 'pending']) {
    const { repo } = await seedMergeableProject(t, request === false ? { request: false } : { requestStatus: 'pending' })
    const { deps } = toolDeps()
    const tools = registerToolSet(deps)

    const result = await tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo))

    assert.equal(result.ok, false, String(request))
    assert.equal(result.error.code, 'review/not-passed')
    assert.equal(existsSync(join(repo, 'work.ts')), false)
  }
})

test('a dirty work-item clone is refused before the merge', async (t) => {
  const { repo, clone } = await seedMergeableProject(t)
  writeFileSync(join(clone.path, 'uncommitted.ts'), 'export const wip = 1\n')
  const { deps } = toolDeps()
  const tools = registerToolSet(deps)

  const result = await tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo))

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'review/dirty-worktree')
  assert.equal(existsSync(join(repo, 'work.ts')), false)
})

test('the merge requires main and refuses a non-main or detached checkout', async (t) => {
  for (const checkout of [['checkout', '-q', '-b', 'feature'], ['checkout', '-q', '--detach']]) {
    const { repo, base } = await seedMergeableProject(t)
    gitSync(repo, checkout)
    const result = await registerToolSet(toolDeps().deps).merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo))
    assert.equal(result.ok, false, checkout.join(' '))
    assert.equal(result.error.code, 'checkout/main-required')
    assert.equal(result.error.details.requiredBranch, 'main')
    assert.equal(gitSync(repo, ['rev-parse', 'main']), base, 'main is unchanged')
    assert.equal(existsSync(join(repo, 'work.ts')), false)
  }
})

test('a dirty repository work tree is refused before the merge', async (t) => {
  const { repo, clone } = await seedMergeableProject(t)
  const mainBefore = gitSync(repo, ['rev-parse', 'main'])
  writeFileSync(join(repo, 'app.ts'), 'export const value = 2\n')
  const result = await registerToolSet(toolDeps().deps).merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo))
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'checkout/dirty')
  assert.deepEqual(result.error.details.entries, [' M app.ts'])
  assert.equal(gitSync(repo, ['rev-parse', 'main']), mainBefore, 'main is unchanged')
  assert.equal(existsSync(join(repo, 'work.ts')), false, 'nothing was merged')
  assert.equal(existsSync(clone.path), true, 'the clone stays')
})

test('a conflicting merge keeps the clone and reports the conflict files', async (t) => {
  const { repo, clone } = await seedMergeableProject(t)
  writeFileSync(join(repo, 'work.ts'), 'export const conflict = 2\n')
  gitSync(repo, ['add', 'work.ts'])
  gitSync(repo, ['commit', '-q', '-m', 'conflicting change'])
  const { deps } = toolDeps()
  const tools = registerToolSet(deps)

  const result = await tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo))

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'checkout/merge-conflict')
  assert.deepEqual(result.error.details.conflictFiles, ['work.ts'])
  assert.equal(result.error.details.conflictFilesTotal, 1)
  assert.equal(result.error.details.status, 'reviewing')
  assert.equal(existsSync(clone.path), true, 'the clone is kept for the resolution')
  // The failed merge was aborted; the repository is not left mid-merge.
  assert.throws(() => gitSync(repo, ['rev-parse', '--verify', '-q', 'MERGE_HEAD']))
  assert.equal(gitSync(repo, ['status', '--porcelain']), '')
})

test('a cleanup failure is reported without failing the finished merge', async (t) => {
  const { repo } = await seedMergeableProject(t)
  const { deps } = toolDeps()
  const tools = registerToolSet({
    ...deps,
    runGit: async (args, cwd) => (args[0] === 'branch' && args[1] === '-D'
      ? { code: 1, stdout: '', stderr: 'branch cannot be deleted' }
      : nodeGitRunner(args, cwd)),
  })

  const result = await tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo))

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.merged, true)
  // The directory removal and the branch deletion are one domain outcome: the
  // failed branch delete is reported in cleanupErrors, and the merge stands.
  assert.equal(result.cleanup.removed, false)
  assert.equal(result.cleanup.branchDeleted, false)
  assert.ok(
    result.cleanupErrors.some((entry) => entry.includes('branch cannot be deleted')),
    JSON.stringify(result.cleanupErrors),
  )
  assert.equal(result.workItem.status, 'merged')
  assert.equal(existsSync(join(repo, 'work.ts')), true)
})

test('the merge gate refuses unknown, non-reviewing, and non-master work items', async (t) => {
  {
    const { repo } = await seedMergeableProject(t)
    const { deps } = toolDeps()
    const tools = registerToolSet(deps)
    const missing = await tools.merge.execute({ workItemId: 'wi-404' }, toolExec('session-master', repo))
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'workitem/not-found')
  }
  {
    const { repo } = await seedMergeableProject(t, { workItemStatus: 'active' })
    const { deps } = toolDeps()
    const tools = registerToolSet(deps)
    const notReady = await tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo))
    assert.equal(notReady.ok, false)
    assert.equal(notReady.error.code, 'workitem/not-ready')
  }
  {
    const { repo } = await seedMergeableProject(t)
    const { deps } = toolDeps()
    const tools = registerToolSet(deps)
    const denied = await tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-topic', repo))
    assert.equal(denied.ok, false)
    assert.equal(denied.error.code, 'role/forbidden')
  }
  {
    const { repo } = await seedMergeableProject(t)
    const { deps } = toolDeps()
    const tools = registerToolSet(deps)
    const noSelector = await tools.merge.execute({}, toolExec('session-master', repo))
    assert.equal(noSelector.ok, false)
    assert.equal(noSelector.error.code, 'checkout/not-ready')
  }
})

test('the work-item id wins over the deprecated threadId', async (t) => {
  const { repo } = await seedMergeableProject(t)
  const { deps } = toolDeps()
  const tools = registerToolSet(deps)

  const result = await tools.merge.execute(
    { workItemId: 'wi-1', threadId: 'legacy-thread' },
    toolExec('session-master', repo),
  )

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.workItemId, 'wi-1')
})

// --- refusal and failure paths of both tools --------------------------------

test('an unreadable current branch is refused before any clone is inspected', async (t) => {
  for (const stderr of ['fatal: not a git repository', '']) {
    const { repo, clone } = await seedMergeableProject(t)
    const { deps } = toolDeps()
    const tools = registerToolSet({
      ...deps,
      runGit: async (args, cwd) => (args[0] === 'rev-parse' && args[1] === '--abbrev-ref'
        ? { code: 128, stdout: '', stderr }
        : nodeGitRunner(args, cwd)),
    })

    const result = await tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo))

    assert.equal(result.ok, false, stderr)
    assert.equal(result.error.code, 'checkout/git-failed')
    assert.match(result.error.message, /cannot read the current branch/)
    // Empty stderr still names the exit code so the failure is diagnosable.
    assert.ok(
      result.error.message.endsWith(stderr === '' ? 'exit 128' : stderr),
      result.error.message,
    )
    assert.equal(result.error.details.repoPath, repo)
    assert.equal(existsSync(join(repo, 'work.ts')), false, 'nothing was merged')
    assert.equal(existsSync(clone.path), true, 'the clone is untouched')
  }
})

test('an unreadable reviews directory aborts the merge as an internal error', async (t) => {
  const { repo, clone } = await seedMergeableProject(t, { request: false })
  // A self-referential symlink makes readdir fail with ELOOP, which is neither
  // "the review directory is absent" nor "it is not a directory".
  symlinkSync('reviews', join(repo, '.dsh-cowork', 'reviews'))
  const { deps } = toolDeps()
  const tools = registerToolSet(deps)

  const result = await tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo))

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'tool/internal')
  assert.match(result.error.message, /ELOOP/)
  assert.equal(existsSync(join(repo, 'work.ts')), false, 'nothing was merged')
  assert.equal(existsSync(clone.path), true)
})

test('an unexpected store failure while creating a work item maps to tool/internal', async (t) => {
  const { repo } = initGitProject(t)
  await seedToolStore(repo)
  const { deps } = toolDeps()
  const tools = registerToolSet({
    ...deps,
    createProjectStore: () => ({
      readIndex: async () => { throw new Error('index read exploded by test') },
    }),
  })

  const result = await tools.create.execute({}, toolExec('session-topic', repo))

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'tool/internal')
  assert.match(result.error.message, /index read exploded by test/)
  assert.equal(existsSync(join(repo, '.dsh-cowork', 'workitems')), false, 'no clone was attempted')
})

test('a work-items root that resolves outside the repository is refused as a path guard failure', async (t) => {
  const { repo, base } = initGitProject(t)
  const outside = mkdtempSync(join(tmpdir(), 'cowork-outside-'))
  t.after(() => rmSync(outside, { recursive: true, force: true }))
  await seedToolStore(repo, { workItems: [toolWorkItem(repo, base)] })
  symlinkSync(outside, join(repo, '.dsh-cowork', 'workitems'))
  const { deps } = toolDeps()
  const tools = registerToolSet(deps)

  const result = await tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo))

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'checkout/path-guard')
  assert.match(result.error.message, /resolves outside its expected location/)
  assert.equal(result.error.details.workItemId, 'wi-1')
  assert.equal(existsSync(join(outside, 'wi-1')), false, 'the guard refuses before touching the target')
})

test('a work item whose clone directory is missing is refused as not found', async (t) => {
  const { repo, clone } = await seedMergeableProject(t)
  rmSync(clone.path, { recursive: true, force: true })
  const { deps } = toolDeps()
  const tools = registerToolSet(deps)

  const result = await tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo))

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'checkout/not-found')
  assert.match(result.error.message, /no work-item clone at/)
  assert.deepEqual(result.error.details, { workItemId: 'wi-1', path: clone.path })
  assert.equal(existsSync(join(repo, 'work.ts')), false)
})

test('a work item recorded without a head commit merges on the clone current head', async (t) => {
  const { repo, base } = initGitProject(t)
  const clone = makeWorkItemClone(repo, 'wi-1', base)
  const store = await seedToolStore(repo, {
    workItems: [toolWorkItem(repo, base, { headCommit: null, status: 'reviewing' })],
  })
  writeStoredRequest(repo, { baseCommit: base, headCommit: clone.head, status: 'pass' })
  const { deps } = toolDeps()
  const tools = registerToolSet(deps)

  const result = await tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo))

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.headCommit, clone.head, 'the clone HEAD fills the missing record head')
  const document = await store.readIndexDocument()
  assert.equal(document.workItems[0].status, 'merged')
  assert.equal(document.workItems[0].headCommit, clone.head)
})

test('a failed merge-base check is reported as checkout/git-failed without merging', async (t) => {
  const { repo, clone } = await seedMergeableProject(t)
  const { deps } = toolDeps()
  const tools = registerToolSet({
    ...deps,
    runGit: async (args, cwd) => (args[0] === 'merge-base'
      ? { code: 3, stdout: '', stderr: 'merge-base failed by test' }
      : nodeGitRunner(args, cwd)),
  })

  const result = await tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo))

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'checkout/git-failed')
  assert.equal(result.error.details.exitCode, 3)
  assert.match(result.error.message, /git merge-base --is-ancestor failed/)
  assert.match(result.error.message, /merge-base failed by test/)
  assert.equal(existsSync(join(repo, 'work.ts')), false, 'nothing was merged')
  assert.equal(existsSync(clone.path), true)
})

test('a non-conflicting merge failure is reported as checkout/merge-failed and keeps the clone', async (t) => {
  const { repo, clone } = await seedMergeableProject(t)
  const { deps } = toolDeps()
  const tools = registerToolSet({
    ...deps,
    runGit: async (args, cwd) => (args[0] === 'merge' && args[1] === '--no-ff'
      ? { code: 2, stdout: '', stderr: 'merge refused by test' }
      : nodeGitRunner(args, cwd)),
  })

  const result = await tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo))

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'checkout/merge-failed')
  assert.equal(result.error.details.workItemId, 'wi-1')
  assert.equal(result.error.details.stage, 'merge')
  assert.equal(result.error.details.exitCode, 2)
  assert.match(result.error.message, /git merge --no-ff cowork\/wi-1 failed: merge refused by test/)
  assert.equal(existsSync(join(repo, 'work.ts')), false, 'nothing was merged')
  assert.equal(existsSync(clone.path), true, 'the clone is kept')
  assert.equal(gitSync(repo, ['status', '--porcelain']), '', 'the repository is not left mid-merge')
})

test('a failed merge activity write is reported without failing the merge', async (t) => {
  const { repo, clone, store } = await seedMergeableProject(t)
  const { deps } = toolDeps({ workspaceId: 'workspace-1' })
  deps.createProjectStore = () => storeWith(store, {
    appendActivity: async () => { throw new Error('activity ledger is read-only') },
  })
  const tools = registerToolSet(deps)

  const result = await tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo))

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.merged, true)
  assert.match(result.activityError, /activity ledger is read-only/)
  assert.equal(result.workItem.status, 'merged')
  assert.equal(result.cleanup.removed, true)
  assert.equal(existsSync(join(repo, 'work.ts')), true)
  assert.equal(existsSync(clone.path), false)
})

test('the deprecated thread merge refuses a missing thread, a missing clone, and an unready status', async (t) => {
  {
    const { repo } = initGitProject(t)
    await seedToolStore(repo)
    const { deps } = toolDeps()
    const result = await registerToolSet(deps).merge.execute(
      { threadId: 'legacy-missing' },
      toolExec('session-master', repo),
    )
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'thread/not-found')
    assert.deepEqual(result.error.details, { threadId: 'legacy-missing' })
  }
  {
    const { repo } = initGitProject(t)
    await seedToolStore(repo, { topics: [legacyTopic(repo)] })
    const { deps } = toolDeps()
    const result = await registerToolSet(deps).merge.execute(
      { threadId: 'legacy-1' },
      toolExec('session-master', repo),
    )
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'checkout/not-found')
    assert.deepEqual(result.error.details, { threadId: 'legacy-1' })
  }
  {
    const { repo } = initGitProject(t)
    await seedToolStore(repo, {
      topics: [legacyTopic(repo, {
        status: 'active',
        legacyCheckoutPath: join(repo, '.dsh-cowork', 'threads', 'legacy-1'),
      })],
    })
    const { deps } = toolDeps()
    const result = await registerToolSet(deps).merge.execute(
      { threadId: 'legacy-1' },
      toolExec('session-master', repo),
    )
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'checkout/not-ready')
    assert.equal(result.error.details.threadId, 'legacy-1')
    assert.equal(result.error.details.status, 'active')
    assert.match(result.error.message, /merging is allowed for awaiting_review or done/)
  }
})

test('a conflicting legacy thread merge keeps the clone and marks the thread blocked', async (t) => {
  const { repo, base } = initGitProject(t)
  const clonePath = makeLegacyClone(repo, 'legacy-1', base)
  writeFileSync(join(repo, 'legacy.ts'), 'export const conflict = 2\n')
  gitSync(repo, ['add', 'legacy.ts'])
  gitSync(repo, ['commit', '-q', '-m', 'conflicting change'])
  const store = await seedToolStore(repo, { topics: [legacyTopic(repo, { legacyCheckoutPath: clonePath })] })
  const { deps } = toolDeps()
  const tools = registerToolSet(deps)

  const result = await tools.merge.execute({ threadId: 'legacy-1' }, toolExec('session-master', repo))

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'checkout/merge-conflict')
  assert.deepEqual(result.error.details.conflictFiles, ['legacy.ts'])
  assert.equal(result.error.details.threadId, 'legacy-1')
  assert.equal(result.error.details.status, 'blocked')
  assert.equal(result.error.details.thread.status, 'blocked')
  assert.equal('statusUpdateError' in result.error.details, false)
  assert.equal(existsSync(clonePath), true, 'the clone is kept for the resolution')
  assert.throws(() => gitSync(repo, ['rev-parse', '--verify', '-q', 'MERGE_HEAD']))
  assert.equal(gitSync(repo, ['status', '--porcelain']), '')
  const index = await store.readIndex()
  assert.equal(index.threads[0].status, 'blocked', 'the blocked status is persisted')
})

test('a conflicting legacy merge whose blocked-status write fails still reports the conflict', async (t) => {
  const { repo, base } = initGitProject(t)
  const clonePath = makeLegacyClone(repo, 'legacy-1', base)
  writeFileSync(join(repo, 'legacy.ts'), 'export const conflict = 2\n')
  gitSync(repo, ['add', 'legacy.ts'])
  gitSync(repo, ['commit', '-q', '-m', 'conflicting change'])
  const store = await seedToolStore(repo, { topics: [legacyTopic(repo, { legacyCheckoutPath: clonePath })] })
  const { deps } = toolDeps()
  deps.createProjectStore = () => storeWith(store, {
    updateThread: async () => { throw new Error('status write refused by test') },
  })
  const tools = registerToolSet(deps)

  const result = await tools.merge.execute({ threadId: 'legacy-1' }, toolExec('session-master', repo))

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'checkout/merge-conflict')
  assert.equal(result.error.details.status, 'blocked')
  assert.equal(result.error.details.thread, null)
  assert.match(result.error.details.statusUpdateError, /status write refused by test/)
  assert.equal(existsSync(clonePath), true)
  const index = await store.readIndex()
  assert.equal(index.threads[0].status, 'done', 'the failed write left the index unchanged')
})

test('a dirty legacy thread clone is refused without merging or changing the index', async (t) => {
  const { repo, base } = initGitProject(t)
  const clonePath = makeLegacyClone(repo, 'legacy-1', base)
  writeFileSync(join(clonePath, 'legacy.ts'), 'export const legacy = 3\n')
  const store = await seedToolStore(repo, { topics: [legacyTopic(repo, { legacyCheckoutPath: clonePath })] })
  const { deps } = toolDeps()
  const tools = registerToolSet(deps)

  const result = await tools.merge.execute({ threadId: 'legacy-1' }, toolExec('session-master', repo))

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'checkout/dirty')
  assert.equal(result.error.details.threadId, 'legacy-1')
  assert.equal(result.error.details.path, clonePath)
  assert.match(result.error.message, /has uncommitted changes/)
  assert.equal(existsSync(join(repo, 'legacy.ts')), false, 'nothing was merged')
  assert.equal(existsSync(join(clonePath, 'legacy.ts')), true, 'the clone keeps the uncommitted work')
  const index = await store.readIndex()
  assert.equal(index.threads[0].status, 'done', 'the index is unchanged')
})


// --- the cross-process merge lock (R5, v0.6/T2) --------------------------------

/** The two-child harness that runs one merge per OS process. */
const MERGE_CHILD = fileURLToPath(new URL('../../support/merge-child.mjs', import.meta.url))

/**
 * Start one merge in its own process and wait until it is ready to contend.
 * The child blocks on stdin after registering the tool, so the caller releases
 * two children at the same instant.
 */
function spawnMergeChild(t, repo, extraArgs = []) {
  const child = spawn(process.execPath, [MERGE_CHILD, repo, 'wi-1', ...extraArgs], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })
  const exited = once(child, 'exit')
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      if (stdout.includes('READY')) resolve()
    })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (!stdout.includes('READY')) reject(new Error(`merge child exited before READY (${String(code)}): ${stderr}`))
    })
  })
  return {
    async start() {
      await ready
      child.stdin.write('go\n')
    },
    async result() {
      await ready
      const [code, signal] = await exited
      assert.equal(code, 0, `merge child failed (${String(signal)}): ${stderr}`)
      const line = stdout.split('\n').find((entry) => entry.startsWith('RESULT '))
      assert.ok(line !== undefined, `merge child printed no RESULT line: ${stdout}\n${stderr}`)
      return JSON.parse(line.slice('RESULT '.length))
    },
  }
}

/** The lock primitive the tool uses, resolved for a child process. */
const ATOMIC_WRITE_URL = import.meta.resolve('@deepseek-ai/dsh-atomic-write')

/**
 * A separate node process that holds the merge lock through the same primitive
 * until it reads a command: `release`, or `commit` to first write a commit on
 * the repository's checked-out branch (standing in for another merge's state).
 */
const LOCK_HOLDER_SOURCE = `
const [url, lockFile, repo] = process.argv.slice(1)
const { withFileLock } = await import(url)
const { execFileSync } = await import('node:child_process')
await withFileLock(lockFile, async () => {
  process.stdout.write('held\\n')
  const command = await new Promise((resolve) => process.stdin.once('data', (data) => resolve(String(data).trim())))
  if (command === 'commit') execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'holder state'], { cwd: repo })
}, { waitMs: 5000 })
process.stdin.pause()
`

/** Spawn a lock holder and resolve once it holds the merge lock. */
async function spawnLockHolder(t, repo) {
  const child = spawn(
    process.execPath,
    ['--input-type=module', '-e', LOCK_HOLDER_SOURCE, ATOMIC_WRITE_URL, join(repo, '.dsh-cowork', 'merge.lock'), repo],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  )
  const exited = once(child, 'exit')
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })
  let output = ''
  for await (const chunk of child.stdout) {
    output += String(chunk)
    if (output.includes('held')) break
  }
  assert.match(output, /held/, 'the holder acquired the merge lock')
  return {
    pid: child.pid,
    async finish(command) {
      child.stdin.write(`${command}\n`)
      const [code] = await exited
      assert.equal(code, 0, 'the holder released the lock and exited cleanly')
    },
    async kill() {
      child.kill('SIGKILL')
      await exited
    },
  }
}

/** Track whether a promise settled, without awaiting it. */
function track(promise) {
  const state = { settled: false, promise }
  promise.then(() => { state.settled = true }, () => { state.settled = true })
  return state
}

test('two real processes merging one work item at the same time run one at a time', async (t) => {
  const { repo, base, clone } = await seedMergeableProject(t)
  installMergeBarrier(repo)

  const first = spawnMergeChild(t, repo)
  const second = spawnMergeChild(t, repo)
  await Promise.all([first.start(), second.start()])
  const results = await Promise.all([first.result(), second.result()])

  const merged = results.filter((result) => result.ok)
  const refused = results.filter((result) => !result.ok)
  assert.equal(merged.length, 1, JSON.stringify(results))
  assert.equal(refused.length, 1, JSON.stringify(results))
  assert.equal(refused[0].error.code, 'workitem/not-ready', 'the second process saw the first merge\'s state')
  assert.equal(gitSync(repo, ['rev-list', '--merges', '--count', `HEAD`]), '1', 'exactly one merge commit')
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD^1']), base)
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD^2']), clone.head)
  assert.equal(existsSync(mergeLockRecord(repo)), false, 'the last merge released the lock')
})

test('settleOrWait rejects with the merge state after its fallback timeout', async () => {
  const pending = new Promise(() => {})
  await assert.rejects(
    settleOrWait({ settled: false, promise: pending }, new Promise(() => {}), 25),
    /merge did not enter the lock wait or settle within 25ms \(settled=false\)/u,
  )
})

test('the in-process serializeMerge queue is gone; merges serialize on the cross-process lock', () => {
  assert.equal('serializeMerge' in isolationTools, false)
})

test('a merge waits for another process holding the merge lock and starts after its state is written', async (t) => {
  const { repo, base, clone } = await seedMergeableProject(t)
  const { host, entered } = signalingMergeLockHost()
  const { deps } = toolDeps({ extra: { mergeLockHost: host } })
  const tools = registerToolSet(deps)
  const holder = await spawnLockHolder(t, repo)

  const merge = track(tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo)))
  assert.equal(await settleOrWait(merge, entered), 'waiting', 'the merge enters the lock wait before releasing the holder')
  assert.equal(merge.settled, false, 'the merge waits while another process holds the lock')
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD']), base, 'the repository is untouched while waiting')
  assert.equal(readFileSync(mergeLockRecord(repo), 'utf8'), `${holder.pid}\n`)

  await holder.finish('commit')
  const result = await merge.promise

  assert.equal(result.ok, true, JSON.stringify(result))
  const holderCommit = gitSync(repo, ['log', '--format=%H', '--grep=holder state', '-n', '1'])
  assert.notEqual(holderCommit, '')
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD^1']), holderCommit, 'the merge started on top of the holder state')
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD^2']), clone.head)
  assert.equal(existsSync(mergeLockRecord(repo)), false, 'the merge released its lock')
})

test('a merge held off past its wait returns checkout/merge-busy with the holder pid', async (t) => {
  const { repo, base, clone, store } = await seedMergeableProject(t)
  const { deps } = toolDeps({ extra: { mergeLockWaitMs: 150 } })
  const tools = registerToolSet(deps)
  const holder = await spawnLockHolder(t, repo)

  const result = await tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo))

  // This message is the mutation control's declared fragment: it fires on the
  // first assertion, before any timing-sensitive observation, and its absence
  // under the mutation would mean the merge ran while a live process held the lock.
  assert.equal(result.ok, false, 'a held-off merge must not run while a live process holds the merge lock')
  assert.equal(result.error.code, 'checkout/merge-busy')
  assert.deepEqual(result.error.details, {
    repoPath: repo,
    lockPath: mergeLockRecord(repo),
    holderPid: holder.pid,
    waitMs: 150,
  })
  assert.match(result.error.message, new RegExp(`pid ${holder.pid}`))
  assert.match(result.error.message, /retry/i)
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD']), base, 'nothing was merged')
  assert.equal(existsSync(clone.path), true)
  assert.equal((await store.readIndexDocument()).workItems[0].status, 'reviewing')

  // The refusal does not poison the lock: once the holder is done, the merge runs.
  await holder.finish('release')
  const retried = await tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo))
  assert.equal(retried.ok, true, JSON.stringify(retried))
})

test('a merge takes over the lock of a process killed while holding it', async (t) => {
  const { repo } = await seedMergeableProject(t)
  const { deps } = toolDeps({ extra: { mergeLockWaitMs: 5000 } })
  const tools = registerToolSet(deps)
  const holder = await spawnLockHolder(t, repo)
  await holder.kill()
  assert.equal(readFileSync(mergeLockRecord(repo), 'utf8'), `${holder.pid}\n`, 'the killed holder left its record behind')

  const result = await tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo))

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(existsSync(join(repo, 'work.ts')), true)
  assert.equal(existsSync(mergeLockRecord(repo)), false)
})

test('a lock record left by an exited process is taken over at once', async (t) => {
  const { repo } = await seedMergeableProject(t)
  const exited = spawnSync(process.execPath, ['-e', ''])
  assert.equal(exited.status, 0)
  writeFileSync(mergeLockRecord(repo), `${exited.pid}\n`)
  const { deps } = toolDeps({ extra: { mergeLockWaitMs: 5000 } })
  const tools = registerToolSet(deps)

  const result = await tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo))

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(existsSync(mergeLockRecord(repo)), false)
})

test('an incomplete lock record is never taken over and is reported without a holder pid', async (t) => {
  const { repo, base } = await seedMergeableProject(t)
  writeFileSync(mergeLockRecord(repo), '')
  const { deps } = toolDeps({ extra: { mergeLockWaitMs: 100 } })
  const tools = registerToolSet(deps)

  const result = await tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo))

  assert.equal(result.ok, false, 'an unproven lock record must keep the merge refused')
  assert.equal(result.error.code, 'checkout/merge-busy')
  assert.equal(result.error.details.holderPid, null)
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD']), base)
  assert.equal(readFileSync(mergeLockRecord(repo), 'utf8'), '', 'the unproven lock is left for its owner or an operator')
})

test('the merge-target precondition is checked inside the merge lock', async (t) => {
  const { repo } = await seedMergeableProject(t)
  const mainBefore = gitSync(repo, ['rev-parse', 'main'])
  const { host, entered } = signalingMergeLockHost()
  const { deps } = toolDeps({ extra: { mergeLockHost: host } })
  const tools = registerToolSet(deps)
  const holder = await spawnLockHolder(t, repo)

  const merge = track(tools.merge.execute({ workItemId: 'wi-1' }, toolExec('session-master', repo)))
  assert.equal(await settleOrWait(merge, entered), 'waiting', 'the merge enters the lock wait before the branch changes')
  assert.equal(merge.settled, false)
  // While the merge waits, the repository leaves main.
  gitSync(repo, ['checkout', '-q', '-b', 'feature'])
  await holder.finish('release')
  const result = await merge.promise

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'checkout/main-required')
  assert.equal(gitSync(repo, ['rev-parse', 'main']), mainBefore, 'main is unchanged')
  assert.equal(existsSync(join(repo, 'work.ts')), false)
  assert.equal(existsSync(mergeLockRecord(repo)), false)
})
