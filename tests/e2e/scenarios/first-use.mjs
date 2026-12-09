/**
 * E2E scenario `first-use`: a real project starts in a directory that is not a
 * git repository yet.
 *
 * The master initializes the project, the panel overview and project status read
 * the new project, and the user then creates the first commit. A routed topic
 * clones that first commit and tries to request a review of it from the empty
 * tree base: the tool refuses the range (`review/request-invalid`,
 * `baseFound:false`) and creates no reviewer (H10). That refusal is current
 * wrong behaviour, recorded as a reproduction, not passing evidence.
 */

import { existsSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { initializeRepository, readGitHead } from '../support/fixture.mjs'
import { text, tool } from '../support/scripted-model.mjs'

export const firstUseId = 'first-use'

/** Git's empty tree object id, the base a review of the first commit implies. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const INTENT = 'Start a project in an empty directory and review its first commit'
const BRIEF = 'Wait for the repository, then prepare a work item review.'

/** The two scripted personas; the first-use flow creates no reviewer. */
function emptyState() {
  return { workItem: null, reviewArgs: null }
}

/** The master turn: initialize, read status, and route one topic. */
function masterTurn(prompt, toolResults) {
  if (toolResults.length > 0) return text('Step complete.')
  if (prompt.includes('cowork_project_init')) return tool('cowork_project_init', {})
  if (prompt.includes('cowork_project_status')) return tool('cowork_project_status', {})
  if (prompt.includes('cowork_route')) {
    return tool('cowork_route', { intent: INTENT, brief: BRIEF, forceCreate: true, title: 'First use E2E topic', scope: 'Owns the first use E2E work' })
  }
  return text('No scripted step matched this prompt.')
}

/** The topic turn: create the work item, then request the first-commit review. */
function topicTurn(state, prompt, toolResults) {
  if (toolResults.length > 0) return text('Step complete.')
  if (prompt.includes('cowork_work_item_create')) return tool('cowork_work_item_create', {})
  if (prompt.includes('cowork_review_request')) return tool('cowork_review_request', state.reviewArgs)
  return text('Topic brief acknowledged.')
}

/** The scripted reply for one persona. */
function scriptedReply(state, role, prompt, toolResults) {
  if (role === 'reviewer') return text('The first-use scenario expects no reviewer turn.')
  return role === 'topic' ? topicTurn(state, prompt, toolResults) : masterTurn(prompt, toolResults)
}

/** Read one field without an optional chain inside a measured assertion. */
function fieldOf(value, key) {
  return value === null || value === undefined ? undefined : value[key]
}

/** Whether the init payload reports a created project. */
function initCreated(payload) {
  return [fieldOf(payload, 'ok') === true, fieldOf(payload, 'created') === true].every(Boolean)
}

/** The init failure text, or what the payload reports as created. */
function initOutcome(payload) {
  return JSON.stringify(fieldOf(payload, 'error') ?? fieldOf(payload, 'created'))
}

/** A short label for the stored project index. */
function indexLabel(index) {
  return index === undefined ? 'missing' : 'present'
}

/** The predicates the stored index satisfies for an uninitialized directory. */
function storedIndexPredicates(index, masterId, gitPresent) {
  return [
    fieldOf(index, 'masterSessionId') === masterId,
    gitPresent === false,
  ]
}

/**
 * Assert the init payload and the on-disk index describe the same new project.
 *
 * @param {ReturnType<import('../support/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {string} masterId Calling master session id.
 * @param {object} payload `cowork_project_init` result.
 * @returns {Promise<object>} The stored index.
 */
async function assertInitializedProject(ctx, masterId, payload) {
  const canonical = await realpath(ctx.fixture.path)
  const reportedPath = fieldOf(payload, 'repoPath')
  const reported = typeof reportedPath === 'string' ? await realpath(reportedPath) : ''
  const index = await ctx.index()
  const gitPresent = existsSync(join(ctx.fixture.path, '.git'))
  const masterName = String(fieldOf(payload, 'masterSessionId'))
  ctx.check('project_init created the project', initCreated(payload), initOutcome(payload))
  ctx.check(
    'project_init reports the caller directory as the repository',
    reported === canonical,
    `${String(reportedPath)} vs ${ctx.fixture.path}`,
  )
  ctx.check('project_init records the calling session as master', masterName === masterId, `${masterName} vs ${masterId}`)
  ctx.check(
    'project_init wrote the project index without a git repository',
    storedIndexPredicates(index, masterId, gitPresent).every(Boolean),
    `index=${indexLabel(index)}; git=${gitPresent ? 'present' : 'absent'}`,
  )
  return index
}

/** The predicates a fresh project's overview satisfies. */
function overviewPredicates(overview, index, masterId) {
  const body = overview.body ?? {}
  const project = body.project ?? {}
  return [
    overview.status === 200,
    body.ok === true,
    project.projectId === index?.projectId,
    project.masterSessionId === masterId,
    Array.isArray(body.topics),
    body.topics.length === 0,
  ]
}

/** The predicates a fresh project's status payload satisfies. */
function statusPredicates(payload) {
  return [
    payload?.ok === true,
    Array.isArray(payload?.topics),
    payload?.topics?.length === 0,
  ]
}

/**
 * Assert the panel and the status tool read the new project.
 *
 * @param {ReturnType<import('../support/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {string} masterId Master session id.
 * @param {object} index Stored index.
 * @returns {Promise<void>}
 */
async function assertReadableProject(ctx, masterId, index) {
  const overview = await ctx.panelGet(`/api/cowork.overview?sessionId=${encodeURIComponent(masterId)}`)
  ctx.check(
    'the panel overview serves the new project',
    overviewPredicates(overview, index, masterId).every(Boolean),
    `status=${String(overview.status)} topics=${String(overview.body?.topics?.length)}`,
  )
  const status = await ctx.promptForTool(masterId, 'Call cowork_project_status exactly once with no arguments.', 'cowork_project_status')
  ctx.check(
    'project_status reports the empty first-use project',
    statusPredicates(status.payload).every(Boolean),
    `topics=${String(status.payload?.topics?.length)}`,
  )
}

/**
 * Assert the first commit did not disturb the initialized project.
 *
 * @param {ReturnType<import('../support/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {string} masterId Master session id.
 * @param {object} index Index stored before the commit.
 * @returns {Promise<void>}
 */
async function assertProjectSurvivesFirstCommit(ctx, masterId, index) {
  await initializeRepository(ctx.fixture.path)
  const after = await ctx.index()
  const kept = [
    after?.projectId === index?.projectId,
    after?.masterSessionId === masterId,
    existsSync(join(ctx.fixture.path, '.git')),
  ]
  ctx.check(
    'the project survives the first commit',
    kept.every(Boolean),
    `projectId=${String(after?.projectId)} masterSessionId=${String(after?.masterSessionId)}`,
  )
}

/**
 * Create the work item and request a review of the first commit from the empty
 * tree base.
 *
 * @param {ReturnType<import('../support/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {object} state Shared work-item facts.
 * @param {string} topicId Topic id.
 * @returns {Promise<object>} The refused tool payload.
 */
async function reviewFirstCommit(ctx, state, topicId) {
  const created = await ctx.promptForTool(topicId, 'Call cowork_work_item_create exactly once with no arguments.', 'cowork_work_item_create')
  state.workItem = {
    workItemId: created.payload?.workItemId,
    path: created.payload?.path,
    baseCommit: created.payload?.baseCommit,
  }
  ctx.check('work_item_create cloned the first commit', state.workItem.baseCommit === readGitHead(ctx.fixture.path), String(state.workItem.baseCommit))
  state.reviewArgs = {
    purpose: 'Review the first commit of the new repository',
    baseCommit: EMPTY_TREE,
    headCommit: readGitHead(state.workItem.path),
    path: state.workItem.path,
    workItemId: state.workItem.workItemId,
    verification: [{
      command: 'git log --oneline -1',
      exitCode: 0,
      evidence: 'the first commit exists in the reviewed clone',
    }],
  }
  return ctx.promptForTool(
    topicId,
    `Call cowork_review_request exactly once with these arguments (JSON): ${JSON.stringify(state.reviewArgs)}`,
    'cowork_review_request',
    { acceptError: true, expectOk: false },
  )
}

/** The predicates the refused empty-tree range satisfies (H10). */
function refusalPredicates(payload) {
  const error = payload?.error
  return [
    payload?.ok === false,
    error?.code === 'review/request-invalid',
    error?.details?.baseFound === false,
    error?.details?.headFound === true,
  ]
}

/** The predicates that prove the refused range created no reviewer and no file. */
function refusalSideEffectPredicates(ctx, reviews) {
  return [
    ctx.model.calls.filter((call) => call.role === 'reviewer').length === 0,
    reviews.length === 0,
  ]
}

/**
 * Assert the empty-tree base is refused and leaves no request or reviewer.
 *
 * @param {ReturnType<import('../support/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {object} refused Refused tool payload.
 * @param {string} topicId Topic id.
 * @returns {Promise<void>}
 */
async function assertFirstCommitRefused(ctx, refused, topicId) {
  const error = refused.payload?.error
  ctx.check(
    'the first commit cannot be reviewed from the empty tree base',
    refusalPredicates(refused.payload).every(Boolean),
    `code=${String(error?.code)}; baseFound:${String(error?.details?.baseFound)}; headFound:${String(error?.details?.headFound)}`,
  )
  const reviews = await ctx.reviews()
  const sideEffects = refusalSideEffectPredicates(ctx, reviews)
  ctx.check(
    'the refused first-commit review creates no reviewer',
    sideEffects[0],
    `reviewer turns=${String(ctx.model.calls.filter((call) => call.role === 'reviewer').length)}`,
  )
  ctx.check('the refused first-commit review writes no request file', sideEffects[1], `review files=${String(reviews.length)}`)
  const topic = (await ctx.index())?.topics.find((entry) => entry.topicId === topicId)
  const unblocked = [
    topic?.reviewStatus !== 'pending',
    topic?.awaitingReview === false,
  ]
  ctx.check(
    'the refused first-commit review leaves the topic unblocked',
    unblocked.every(Boolean),
    `reviewStatus=${String(topic?.reviewStatus)} awaitingReview=${String(topic?.awaitingReview)}`,
  )
}

/** @param {ReturnType<import('../support/context.mjs').createScenarioContext>} ctx */
export async function runFirstUse(ctx) {
  const state = emptyState()
  ctx.model.setHandler(({ role, prompt, toolResults }) => scriptedReply(state, role, prompt, toolResults))

  const master = await ctx.client.createSession({ cwd: ctx.fixture.path, agentPreset: 'cowork-master' })
  const masterId = master.sessionId
  const initialized = await ctx.promptForTool(masterId, 'Call cowork_project_init exactly once with no arguments.', 'cowork_project_init')
  const index = await assertInitializedProject(ctx, masterId, initialized.payload)
  await assertReadableProject(ctx, masterId, index)
  await assertProjectSurvivesFirstCommit(ctx, masterId, index)

  const routed = await ctx.promptForTool(
    masterId,
    `Call cowork_route exactly once with these arguments (JSON): ${JSON.stringify({ intent: INTENT, brief: BRIEF, forceCreate: true, title: 'First use E2E topic', scope: 'Owns the first use E2E work' })}`,
    'cowork_route',
  )
  const topicId = routed.payload?.topicId
  ctx.check('the first-use route creates a topic in the new repository', typeof topicId === 'string' && topicId !== '', String(topicId))
  await ctx.waitUntil('the topic brief turn', () =>
    ctx.model.calls.find((call) => call.sessionId === topicId && call.role === 'topic'))
  await ctx.client.waitIdle(topicId, {})

  const refused = await reviewFirstCommit(ctx, state, topicId)
  await assertFirstCommitRefused(ctx, refused, topicId)
}
