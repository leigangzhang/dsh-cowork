/**
 * E2E scenario `merge-on-main`: the accepted work cannot reach `main`.
 *
 * This is a reproduction of current behaviour, not passing evidence. In the
 * default environment the repository is checked out on `main`; a topic commits
 * an isolated work item, an independent reviewer passes it, the topic hands
 * off, and the master's merge is refused because `main` is a protected merge
 * target. `main` and the work item stay where they were. The invariant catalog
 * records this as `INV-FLOW-1`'s `merge-on-main` reproduction; R9 replaces it
 * with a passing check once accepted work has a path into `main`.
 */

import { commitFile, readGitHead, readText } from '../support/fixture.mjs'
import { text, tool } from '../support/scripted-model.mjs'

export const mergeOnMainId = 'merge-on-main'

const FILE_NAME = 'e2e-merge-on-main.txt'
const FILE_CONTENT = 'reviewed by the keyless E2E lane, still unmergeable'
const REVIEW_SUMMARY = 'The reviewed commit adds the expected E2E file.'
const INTENT = 'Prove accepted work cannot reach main'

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

/** Attempt the merge from the main checkout and assert the refusal. */
async function refuseMerge(ctx, masterId, state) {
  const mergeAttempt = await ctx.promptForTool(
    masterId,
    `Call cowork_checkout_merge exactly once with these arguments (JSON): ${JSON.stringify({ workItemId: state.workItem.workItemId })}`,
    'cowork_checkout_merge',
    { expectOk: false, acceptError: true },
  )
  const refusal = mergeAttempt.payload?.error
  ctx.check(
    'merge into main is refused and main does not move',
    mergeAttempt.payload?.ok === false,
    `${String(refusal?.code)}: ${String(refusal?.message)}`,
  )
  ctx.check('the refusal is the protected-branch rule', refusal?.code === 'checkout/protected-branch', String(refusal?.code))
  ctx.check('the refusal names main', /protected branch main/.test(String(refusal?.message)), String(refusal?.message))
}

/** The repository, the covered file, and the work item must all be unchanged. */
async function assertNothingMoved(ctx, state) {
  const mainUnmoved = readGitHead(ctx.fixture.path, 'refs/heads/main') === ctx.fixture.mainRef
  ctx.check('main still points at its original commit', mainUnmoved, mainUnmoved ? 'unchanged' : 'main moved')
  const stillOnMain = readGitHead(ctx.fixture.path) === ctx.fixture.mainRef
  ctx.check('the repository is still checked out on main', stillOnMain, stillOnMain ? 'main' : 'HEAD moved')
  const fileOnMain = (await ctx.readText(FILE_NAME)) !== undefined
  ctx.check('the reviewed file never reached main', !fileOnMain, fileOnMain ? 'the file is on main' : 'absent')
  const item = (await ctx.index())?.workItems.find((entry) => entry.workItemId === state.workItem.workItemId)
  ctx.check('the work item is not merged', item?.status === 'reviewing', String(item?.status))
  const cloneKept = (await readText(`${state.workItem.path}/${FILE_NAME}`))?.trim() === FILE_CONTENT
  ctx.check('the refused merge keeps the reviewed clone', cloneKept, cloneKept ? 'present' : 'clone removed')
  const activityTypes = new Set((await ctx.activity()).map((event) => event.type))
  ctx.check('no merge was recorded', !activityTypes.has('work-item-merged'), [...activityTypes].join(','))
}

/** @param {ReturnType<import('../support/context.mjs').createScenarioContext>} ctx */
export async function runMergeOnMain(ctx) {
  const state = initialScriptState()
  const { masterId, topicId } = await openProject(ctx, state)
  await createReviewedWorkItem(ctx, topicId, state)
  await passReview(ctx, topicId, state)
  await handOff(ctx, topicId)
  await refuseMerge(ctx, masterId, state)
  await assertNothingMoved(ctx, state)
}
