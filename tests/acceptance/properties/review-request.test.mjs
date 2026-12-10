import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { makeSeedProject, makeTopicFixture, withRepo } from '../../support/inbox-fixtures.mjs'

/**
 * Characterization and acceptance tests for the review-request lifecycle.
 * H5: a topic commits on the shared working tree, so a review with
 * `workItemId: null` is accepted and there is nothing to merge afterwards —
 * still a reproduction owned by V0.7 L7. The review of a repository's first
 * commit takes the empty tree as its base and is accepted (T6, H10).
 *
 * The tool and the store are real; only the host session ports and the clock are
 * replaced. The shared-tree case is registered as a reproduction, so a green
 * test there is the defect still reproducing; the first-commit case is passing
 * evidence.
 */

const { registerReviewTools } = await import('../../../src/tools/review.ts')
const { ProjectStore } = await import('../../../src/store/project-store.ts')
const { failure: toolFailure, readCaller } = await import('../../../src/platform/tool-model.ts')
const { runGit } = await import('../../../src/platform/tool-runtime.ts')

/** Git's well-known empty tree object; it is a tree, never a commit. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const CLOCK = () => new Date('2026-12-02T09:00:00.000Z')
const TOPIC = 'session-topic'

const topicFixture = makeTopicFixture({ scope: 'review-request property' })
const seedProject = makeSeedProject({ clock: CLOCK })

/** Run one git command in a temporary repository. */
function git(repositoryPath, args) {
  const result = spawnSync('git', args, { cwd: repositoryPath, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.trim()
}

/**
 * Create a real repository with one commit and return its head.
 *
 * @param {string} repositoryPath Temporary directory.
 * @returns {string} The first commit.
 */
function initRepository(repositoryPath) {
  git(repositoryPath, ['init', '-b', 'main'])
  git(repositoryPath, ['config', 'user.email', 'seam@dsh-cowork.invalid'])
  git(repositoryPath, ['config', 'user.name', 'dsh-cowork seam'])
  // The store writes .dsh-cowork/ into the same repository; keeping it ignored
  // leaves the reviewed worktree clean, as it is in a real project.
  writeFileSync(join(repositoryPath, '.gitignore'), '.dsh-cowork/\n')
  git(repositoryPath, ['add', '.gitignore'])
  return repositoryPath
}

/** Commit one file and return the new head. */
async function commit(repositoryPath, fileName, content, message) {
  await writeFile(join(repositoryPath, fileName), `${content}\n`)
  git(repositoryPath, ['add', fileName])
  git(repositoryPath, ['commit', '-m', message])
  return git(repositoryPath, ['rev-parse', 'HEAD'])
}

/** A tool registry that keeps every definition the assembly registers. */
function fakeHost() {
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

/** A session slice that records reviewer creation and delivery. */
function fakeSlice() {
  const calls = []
  return {
    calls,
    async createReviewSession(request) {
      calls.push({ type: 'create', request })
      return { sessionId: 'session-reviewer', workspaceId: 'workspace-1', title: 'cowork review: t' }
    },
    async promptSession(sessionId, text) {
      calls.push({ type: 'prompt', sessionId, text })
      return { accepted: true, requestId: 'prompt-1' }
    },
    async archiveSession(sessionId, options) {
      calls.push({ type: 'archive', sessionId, options })
    },
  }
}

/** Register the review tools against a real store and fake host ports. */
function setup(repositoryPath, options = {}) {
  const store = new ProjectStore({ repoPath: repositoryPath, clock: CLOCK })
  const slice = fakeSlice()
  const host = fakeHost()
  registerReviewTools(host, {
    callerOf(exec) {
      return readCaller(exec) ?? toolFailure('exec/agent-unavailable', 'no caller identity')
    },
    async openProject() {
      return { repoPath: repositoryPath, store, slice, index: await store.readIndex() }
    },
    mapError(error) {
      return toolFailure('tool/internal', error instanceof Error ? error.message : String(error))
    },
    toJson(value) {
      return JSON.parse(JSON.stringify(value))
    },
    renderJson() {
      return []
    },
    nowOf() {
      return CLOCK()
    },
    threadView(thread) {
      return thread
    },
    isFailure(value) {
      return typeof value === 'object' && value !== null && value.ok === false
    },
    git: options.git ?? runGit,
  })
  return { store, slice, host, request: host.registry.get('cowork_review_request') }
}

/** One review request input for the shared working tree. */
function requestInput(repositoryPath, baseCommit, headCommit) {
  return {
    purpose: 'Review the shared working tree',
    baseCommit,
    headCommit,
    path: repositoryPath,
    verification: [{ command: 'git log -1 --oneline', exitCode: 0, evidence: 'one commit exists' }],
  }
}

test('the review request tool accepts a shared work tree without a work item', async () => {
  await withRepo(async (repositoryPath) => {
    initRepository(repositoryPath)
    const baseCommit = await commit(repositoryPath, 'README.md', '# shared tree', 'init')
    const headCommit = await commit(repositoryPath, 'feature.txt', 'shared tree change', 'feat: change the shared tree')
    const store = await seedProject(repositoryPath, [topicFixture({ topicId: TOPIC })])
    const { slice, request } = setup(repositoryPath, { store })

    const result = await request.execute(requestInput(repositoryPath, baseCommit, headCommit), fakeExec(TOPIC, repositoryPath))

    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.workItemId, null, 'shared work tree: no work item is bound to the review')
    assert.equal(result.status, 'pending', 'the shared-tree review is recorded as pending')
    const document = await store.readIndexDocument()
    assert.equal(document.topics[0].awaitingReview, true, 'the topic is marked as awaiting review')
    assert.deepEqual(slice.calls.map((call) => call.type), ['create', 'prompt'], 'a real reviewer was created and briefed')
  }, 'cowork-property-review-')
})

test('the empty tree hash is accepted as the review base of the first commit', async () => {
  await withRepo(async (repositoryPath) => {
    initRepository(repositoryPath)
    const headCommit = await commit(repositoryPath, 'README.md', '# first commit', 'init')
    const store = await seedProject(repositoryPath, [topicFixture({ topicId: TOPIC })])
    const { slice, request } = setup(repositoryPath, { store })

    const result = await request.execute(requestInput(repositoryPath, EMPTY_TREE, headCommit), fakeExec(TOPIC, repositoryPath))

    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.baseCommit, EMPTY_TREE, 'the empty tree is stored as the base')
    assert.equal(result.status, 'pending', 'the first commit can be reviewed from the empty tree base')
    assert.deepEqual(result.changedPaths, ['.gitignore', 'README.md'], 'the whole first commit is the reviewed range')
    const document = await store.readIndexDocument()
    assert.equal(document.topics[0].awaitingReview, true, 'the topic waits for its first review')
    assert.deepEqual(slice.calls.map((call) => call.type), ['create', 'prompt'], 'a real reviewer was created and briefed')
  }, 'cowork-property-review-')
})
