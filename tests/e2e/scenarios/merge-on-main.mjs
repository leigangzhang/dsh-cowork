/**
 * E2E scenario `merge-on-main`: accepted work reaches `main`.
 *
 * In the default environment the repository is checked out on `main`; a topic
 * commits an isolated work item, an independent reviewer passes it, the topic
 * hands off, and the master merges the reviewed range. `main` advances by one
 * `--no-ff` merge commit, the reviewed file is on `main`, the clone is gone,
 * and the work item is `merged` (T6, `INV-FLOW-1`).
 *
 * The fault lands a conflicting edit on `main` after the review: the merge is
 * refused with `checkout/merge-conflict`, `main` stays where it was, and the
 * named merge assertion must fail (the negative control).
 */

import { execFileSync } from 'node:child_process'
import { commitFile, readGitHead, readText } from '../../../scripts/lib/fixture.mjs'
import { text, tool } from '../../../scripts/lib/scripted-model.mjs'

export const mergeOnMainId = 'merge-on-main'

/** Faults this scenario can inject at the fixture-repository boundary. */
export const mergeOnMainFaults = ['merge-on-main']

const FILE_NAME = 'e2e-merge-on-main.txt'
const FILE_CONTENT = 'reviewed by the keyless E2E lane and merged into main'
const CONFLICTING_CONTENT = 'a concurrent change landed on main after the review'
const REVIEW_SUMMARY = 'The reviewed commit adds the expected E2E file.'
const INTENT = 'Prove accepted work reaches main'

/** State the scripted turns share; filled by the steps below. */
function initialScriptState() {
  return { workItem: null, reviewedHead: null, reviewerRequestId: null }
}

function reviewerVerdict(state) {
  if (state.reviewerRequestId === null) return text('No review request id was delivered.')
  return tool('cowork_review_verdict', {
    requestId: state.reviewerRequestId,
    verdict: 'pass',
    summary: REVIEW_SUMMARY,
    findings: [],
    verification: [{
      command: `test -f ${FILE_NAME}`,
      exitCode: 0,
      evidence: `${FILE_NAME} exists in the reviewed clone`,
    }],
  })
}

function reviewerTurn(state, prompt, toolResults) {
  if (state.reviewerRequestId === null) {
    const match = /requestId ([A-Za-z0-9._-]+)/.exec(prompt)
    if (match !== null) state.reviewerRequestId = match[1]
  }
  if (toolResults.some((row) => row.toolName === 'cowork_review_verdict')) return text('Review complete.')
  if (toolResults.some((row) => row.toolName === 'grep')) return reviewerVerdict(state)
  if (state.workItem !== null) return tool('grep', { pattern: FILE_CONTENT, path: state.workItem.path })
  return text('Reviewer waiting for the brief.')
}

function reviewRequestTool(state) {
  return tool('cowork_review_request', {
    purpose: 'Confirm the E2E commit adds the reviewed file',
    baseCommit: state.workItem.baseCommit,
    headCommit: state.reviewedHead,
    path: state.workItem.path,
    workItemId: state.workItem.workItemId,
    changedPaths: [FILE_NAME],
    verification: [{
      command: `test -f ${FILE_NAME}`,
      exitCode: 0,
      evidence: `${FILE_NAME} exists in the reviewed clone`,
    }],
  })
}

function handoffTool() {
  return tool('cowork_handoff', {
    status: 'done',
    summary: 'The reviewed work item is ready to merge.',
    verification: [{
      command: `test -f ${FILE_NAME}`,
      exitCode: 0,
      evidence: `${FILE_NAME} exists in the reviewed clone`,
    }],
    changedPaths: [FILE_NAME],
  })
}

function topicTurn(state, prompt, toolResults) {
  if (toolResults.length > 0) return text('Step complete.')
  if (prompt.includes('cowork_work_item_create')) return tool('cowork_work_item_create', {})
  if (prompt.includes('cowork_review_request')) return reviewRequestTool(state)
  if (prompt.includes('cowork_handoff')) return handoffTool()
  return text('Topic brief acknowledged.')
}

function masterTurn(state, prompt, toolResults) {
  if (toolResults.length > 0) return text('Step complete.')
  if (prompt.includes('cowork_project_init')) return tool('cowork_project_init', {})
  if (prompt.includes('cowork_route')) {
    return tool('cowork_route', { intent: INTENT, brief: 'Review the work item, then merge it into main.', forceCreate: true, title: 'Merge on main E2E topic', scope: 'Owns the merge-on-main E2E work' })
  }
  if (prompt.includes('cowork_checkout_merge')) return tool('cowork_checkout_merge', { workItemId: state.workItem.workItemId })
  return text('No scripted step matched this prompt.')
}

/** Route one turn to the persona that owns it. */
function scriptedTurn(state, role, prompt, toolResults) {
  if (role === 'reviewer') return reviewerTurn(state, prompt, toolResults)
  if (role === 'topic') return topicTurn(state, prompt, toolResults)
  return masterTurn(state, prompt, toolResults)
}

/** Initialize the project in a master session and create the topic. */
async function openProject(ctx, state) {
  ctx.model.setHandler(({ role, prompt, toolResults }) => scriptedTurn(state, role, prompt, toolResults))
  const master = await ctx.client.createSession({ cwd: ctx.fixture.path, agentPreset: 'cowork-master' })
  const masterId = master.sessionId
  await ctx.promptForTool(masterId, 'Call cowork_project_init exactly once with no arguments.', 'cowork_project_init')
  const routed = await ctx.promptForTool(
    masterId,
    `Call cowork_route exactly once with these arguments (JSON): ${JSON.stringify({ intent: INTENT, brief: 'Review the work item, then merge it into main.', forceCreate: true, title: 'Merge on main E2E topic', scope: 'Owns the merge-on-main E2E work' })}`,
    'cowork_route',
  )
  const topicId = routed.payload?.topicId
  ctx.check('route created the merge topic', typeof topicId === 'string' && topicId !== '', String(topicId))
  await ctx.waitUntil('the topic brief turn', () =>
    ctx.model.calls.find((call) => call.sessionId === topicId && call.role === 'topic'))
  await ctx.client.waitIdle(topicId, {})
  return { masterId, topicId }
}

/** Create the work item from the topic and commit the reviewed range in it. */
async function createReviewedWorkItem(ctx, topicId, state) {
  const created = await ctx.promptForTool(topicId, 'Call cowork_work_item_create exactly once with no arguments.', 'cowork_work_item_create')
  state.workItem = {
    workItemId: created.payload?.workItemId,
    path: created.payload?.path,
    baseCommit: created.payload?.baseCommit,
  }
  ctx.check(
    'the work item clone starts at the main commit',
    state.workItem.baseCommit === ctx.fixture.mainRef,
    `${String(state.workItem.baseCommit)} vs ${ctx.fixture.mainRef}`,
  )
  state.reviewedHead = await commitFile(state.workItem.path, FILE_NAME, FILE_CONTENT, 'feat: add the merge-on-main E2E file')
  ctx.check('the reviewed commit advanced the clone', state.reviewedHead !== state.workItem.baseCommit, `${state.workItem.baseCommit} -> ${state.reviewedHead}`)
  await ctx.client.waitIdle(topicId, {})
}

/** Request the review and wait for the reviewer's pass verdict. */
async function passReview(ctx, topicId, state) {
  const requested = await ctx.promptForTool(
    topicId,
    `Call cowork_review_request exactly once with these arguments (JSON): ${JSON.stringify({
      purpose: 'Confirm the E2E commit adds the reviewed file',
      baseCommit: state.workItem.baseCommit,
      headCommit: state.reviewedHead,
      path: state.workItem.path,
      workItemId: state.workItem.workItemId,
      changedPaths: [FILE_NAME],
      verification: [{ command: `test -f ${FILE_NAME}`, exitCode: 0, evidence: `${FILE_NAME} exists in the reviewed clone` }],
    })}`,
    'cowork_review_request',
  )
  const reviewerId = requested.payload?.reviewerSessionId
  ctx.check('the review request is pending', requested.payload?.status === 'pending', String(requested.payload?.status))
  ctx.check('the review request created a reviewer session', typeof reviewerId === 'string' && reviewerId !== topicId, String(reviewerId))
  await ctx.waitUntil('the reviewer to pass the range', async () => {
    const index = await ctx.index()
    return index?.topics.find((entry) => entry.topicId === topicId)?.reviewStatus === 'pass' ? true : undefined
  })
  const reviewed = await ctx.index()
  const status = reviewed?.topics.find((entry) => entry.topicId === topicId)?.reviewStatus
  ctx.check('the topic records a passed review before the merge', status === 'pass', String(status))
}

/** Hand the reviewed work off from the topic. */
async function handOff(ctx, topicId) {
  await ctx.promptForTool(
    topicId,
    `Call cowork_handoff exactly once with these arguments (JSON): ${JSON.stringify({
      status: 'done',
      summary: 'The reviewed work item is ready to merge.',
      verification: [{ command: `test -f ${FILE_NAME}`, exitCode: 0, evidence: `${FILE_NAME} exists in the reviewed clone` }],
      changedPaths: [FILE_NAME],
    })}`,
    'cowork_handoff',
  )
}

/** The `--no-ff` parents of the current `main` head, in `rev-list` order. */
function mergeParents(repositoryPath) {
  return execFileSync('git', ['rev-list', '--parents', '-n', '1', 'HEAD'], {
    cwd: repositoryPath,
    encoding: 'utf8',
  }).trim().split(' ')
}

/**
 * Merge the reviewed work from the main checkout. The fault lands a
 * conflicting edit on `main` first, so the merge is refused and the assertion
 * must fail.
 */
async function mergeReviewedWork(ctx, masterId, state) {
  if (ctx.fault('merge-on-main')) {
    await commitFile(ctx.fixture.path, FILE_NAME, CONFLICTING_CONTENT, 'fault: a concurrent change lands on main')
  }
  const mergeAttempt = await ctx.promptForTool(
    masterId,
    `Call cowork_checkout_merge exactly once with these arguments (JSON): ${JSON.stringify({ workItemId: state.workItem.workItemId })}`,
    'cowork_checkout_merge',
    { expectOk: false, acceptError: true },
  )
  ctx.check(
    'the reviewed work item merges into main',
    mergeAttempt.payload?.ok === true,
    JSON.stringify(mergeAttempt.payload?.error ?? mergeAttempt.payload?.ok).slice(0, 400),
  )
  if (mergeAttempt.payload?.ok !== true) return
  const merged = await ctx.waitUntil('the merged work item', async () => {
    const index = await ctx.index()
    const item = index?.workItems.find((entry) => entry.workItemId === state.workItem.workItemId)
    return item?.status === 'merged' ? item : undefined
  })
  ctx.check('the work item is merged', merged.status === 'merged', String(merged.status))
  ctx.check('the merged clone was removed', !(await readText(`${state.workItem.path}/README.md`)), 'clone still present')
  ctx.check('the reviewed file is on main', (await ctx.readText(FILE_NAME))?.trim() === FILE_CONTENT, 'missing')
}

/** Assert that main advanced by one `--no-ff` merge commit and recorded it. */
async function assertMainAdvanced(ctx, state) {
  const head = readGitHead(ctx.fixture.path, 'refs/heads/main')
  ctx.check(
    'main advanced past its original commit',
    head !== ctx.fixture.mainRef,
    head === ctx.fixture.mainRef ? 'main unchanged' : 'main moved',
  )
  const parents = mergeParents(ctx.fixture.path)
  ctx.check(
    'main advanced by a --no-ff merge commit',
    parents.length === 3 && parents[1] === ctx.fixture.mainRef,
    parents.join(' '),
  )
  const mergedEvents = (await ctx.activity())
    .filter((event) => event.type === 'work-item-merged' && event.details?.workItemId === state.workItem.workItemId)
  ctx.check('the merge is recorded in the activity', mergedEvents.length === 1, String(mergedEvents.length))
}

/** @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx */
export async function runMergeOnMain(ctx) {
  const state = initialScriptState()
  const { masterId, topicId } = await openProject(ctx, state)
  await createReviewedWorkItem(ctx, topicId, state)
  await passReview(ctx, topicId, state)
  await handOff(ctx, topicId)
  await mergeReviewedWork(ctx, masterId, state)
  if (ctx.fault('merge-on-main')) return
  await assertMainAdvanced(ctx, state)
}
