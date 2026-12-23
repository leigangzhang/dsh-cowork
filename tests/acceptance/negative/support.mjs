/**
 * The mutation negative-control harness for unit and seam lanes.
 *
 * A `passing` unit check proves its evidence test passes. Its negative control
 * proves that test can fail: copy the source tree, inject one documented
 * implementation mutation, run the check's own evidence tests in the copy, and
 * require every one of them to go red with the declared failure fragment.
 *
 * The copy shares `node_modules` through a symlink and strips the coverage
 * environment, so `npm test` and `npm run test:coverage` run the same meta-test
 * green without polluting the parent coverage run. The child test process is
 * what actually goes non-zero; the meta-test fails when that does not happen.
 */

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { symlink, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')

/**
 * @typedef {object} MutationSite
 * @property {string} file Repo-relative source file to mutate.
 * @property {string} from Exact text to replace; it must occur exactly once.
 * @property {string} to Replacement text.
 */

/**
 * @typedef {object} UnitMutation
 * @property {string} description What implementation contract the mutation breaks.
 * @property {MutationSite[]} sites The documented mutations.
 */

/** @type {Record<string, UnitMutation>} */
const MUTATIONS = {
  'route-focus': {
    description: 'The focus bonus is disabled, so a matched focus topic loses the extra point the check pins.',
    sites: [{
      file: 'src/domains/routing/routing.ts',
      from: "    if (topic.topicId === focusTopicId && candidate.reasons.some((reason) => reason !== 'recency')) {",
      to: '    if (false) {',
    }],
  },
  'route-last-route-misroute': {
    description: 'An empty layer-2 result reuses the first topic, restoring the previous-route misroute under another name.',
    sites: [{
      file: 'src/domains/routing/routing.ts',
      from: "      ? { action: 'create', reason: 'layer2:no-candidates', candidates: [] }",
      to: "      ? { action: 'reuse', topicId: topics[0]?.topicId ?? 'missing', reason: 'layer2:no-candidates', candidates: [] }",
    }],
  },
  'route-title': {
    description: 'A routed topic uppercases the master-supplied title instead of storing it unchanged.',
    sites: [{
      file: 'src/domains/routing/routing.ts',
      from: '  if (codePoints.length <= TOPIC_TITLE_MAX_CHARS) return collapsed',
      to: '  if (codePoints.length <= TOPIC_TITLE_MAX_CHARS) return collapsed.toUpperCase()',
    }],
  },
  'route-created-topic-profile': {
    description: 'A routed topic stores a placeholder scope, so the new profile is not usable for matching.',
    sites: [{
      file: 'src/tools/topic.ts',
      from: '    scope: input.scope,',
      to: "    scope: 'wrong',",
    }],
  },
  'route-structured': {
    description: 'Layer 2 only reuses when a runner-up exists, so a single clear structured winner falls through to the model layer.',
    sites: [{
      file: 'src/domains/routing/routing.ts',
      from: '  if (runnerUp === undefined || margin >= ROUTE_MARGIN) {',
      to: '  if (runnerUp !== undefined && margin >= ROUTE_MARGIN) {',
    }],
  },
  'route-model': {
    description: 'The model layer is bounded to two candidates instead of three.',
    sites: [{
      file: 'src/domains/routing/routing.ts',
      from: 'export const ROUTE_MAX_CANDIDATES = 3',
      to: 'export const ROUTE_MAX_CANDIDATES = 2',
    }],
  },
  'route-new': {
    description: 'A routed topic is created with the master preset instead of the cowork-topic preset.',
    sites: [{
      file: 'src/platform/presets.ts',
      from: "export const TOPIC_PRESET_ID = 'cowork-topic'",
      to: "export const TOPIC_PRESET_ID = 'cowork-master'",
    }],
  },
  'route-resolved-match': {
    description: 'An explicit resolved topic is reused instead of reported as resolved_match.',
    sites: [{
      file: 'src/domains/routing/routing.ts',
      from: "  if (topic.status === 'resolved') {",
      to: '  if (false) {',
    }],
  },
  'merge-protected': {
    description: 'The merge-target and clean-work-tree preconditions are disabled, so the plugin merges into a branch that is not main and carries uncommitted changes.',
    sites: [
      {
        file: 'src/tools/isolation.ts',
        from: '          if (probe.branch !== MERGE_TARGET_BRANCH) return mergeTargetFailure(opened.repoPath, probe.branch)',
        to: '          if (false) { /* mutated: accept any checkout */ }',
      },
      {
        file: 'src/tools/isolation.ts',
        from: '          if (!repository.clean) return repositoryDirtyFailure(opened.repoPath, repository.entries)',
        to: '          if (false) { /* mutated: accept a dirty work tree */ }',
      },
    ],
  },
  'merge-gate': {
    description: 'The review, head, and dirty-worktree gates are bypassed, so every refusal test sees a merge that should not happen.',
    sites: [
      {
        file: 'src/tools/isolation.ts',
        from: '  if (inspected.dirty) {',
        to: '  if (false) {',
      },
      {
        file: 'src/tools/isolation.ts',
        from: '  if (sameHead === null) {',
        to: '  if (sameHead === null && false) {',
      },
      {
        file: 'src/domains/review/review-request.ts',
        from: '  if (!input.workTreeClean) {',
        to: '  if (false) {',
      },
    ],
  },
  'merge-cross-process-lock': {
    description: 'The merge lock acquisition is bypassed, so a merge runs while another process holds the lock, a timeout returns success, and a dead holder\'s record is never taken over and left behind.',
    sites: [{
      file: 'src/domains/isolation/merge-lock.ts',
      from: `  const lockFile = mergeLockFile(repoPath)
  const held = await holdLock(lockFile, waitMs, host)
  if (!('release' in held)) return { ok: false, ...held, waitMs }
  try {
    return { ok: true, value: await operation() }
  } finally {
    await held.release()
  }`,
      to: '  return { ok: true, value: await operation() }',
    }],
  },
  'merge-conflict': {
    description: 'A conflicting merge is reported as a generic merge failure instead of checkout/merge-conflict.',
    sites: [{
      file: 'src/domains/isolation/checkout.ts',
      from: '      code: CHECKOUT_ERROR.mergeConflict,',
      to: '      code: CHECKOUT_ERROR.mergeFailed,',
    }],
  },
  'artifact-reply-in-thread': {
    description: 'A reply id inside a thread is no longer normalized to its root, so the batch check refuses an id that belongs to the delivered thread.',
    sites: [{
      file: 'src/tools/artifact.ts',
      from: '    const threadId = roots.get(commentId)',
      to: '    const threadId = commentId as string | undefined',
    }],
  },
  'topic-state-enumeration': {
    description: 'A resolved topic is reported as idle instead of "no change", so the test that enumerates the legal transitions sees a transition the module promises never happens.',
    sites: [{
      file: 'src/domains/topic/topic.ts',
      from: "  if (topic.status === 'resolved') return { kind: 'none' }",
      to: "  if (topic.status === 'resolved') return { kind: 'idle', topic }",
    }],
  },
  'preset-promises-match-tools': {
    description: 'Every capability statement becomes active, so a persona asserts the notice channel and the automatic reviewer while the capability list says neither holds.',
    sites: [{
      file: 'src/platform/capabilities.ts',
      from: '      ([key, value]) => capabilities[key as keyof Capabilities] === value,',
      to: '      () => true,',
    }],
  },
  'delivery-single-progress-record': {
    description: 'The report/handoff dedupe is disabled, so one delivery appends two topic-reported rows again.',
    sites: [{
      file: 'src/store/activity.ts',
      from: '  return same ? latest : null',
      to: '  return null',
    }],
  },
  'master-status-section': {
    description: 'Both status prefixes lose the "project" word, so the readable snapshot and the unavailable notice stop matching their contracts.',
    sites: [
      {
        file: 'src/platform/memory-prompt.ts',
        from: "'Cowork project status (authoritative:",
        to: "'Cowork status (authoritative:",
      },
      {
        file: 'src/platform/memory-prompt.ts',
        from: '`Cowork project status is unavailable',
        to: '`Cowork status is unavailable',
      },
    ],
  },
  'workitem-status-consistency': {
    description: 'A reviewing work item stops counting as in flight, so the status-consistency test sees a topic that looks idle while a review is outstanding.',
    sites: [{
      file: 'src/domains/isolation/work-item.ts',
      from: "export const ACTIVE_WORK_ITEM_STATUSES = ['active', 'reviewing'] as const",
      to: "export const ACTIVE_WORK_ITEM_STATUSES = ['active'] as const",
    }],
  },
  'review-verdict-projection': {
    description: 'The reject verdict is projected as needs_revision, so the topic is not blocked and the master is not woken.',
    sites: [{
      file: 'src/domains/review/review-request.ts',
      from: "      reviewStatus: 'reject',",
      to: "      reviewStatus: 'needs_revision',",
    }],
  },
  'review-duplicate-verdict-refused': {
    description: 'The already-reviewed guard is disabled, so a second verdict overwrites the first one.',
    sites: [{
      file: 'src/tools/review.ts',
      from: "        if (request.status !== 'pending') {",
      to: '        if (false) {',
    }],
  },
  'inbox-resolve-idempotent': {
    description: 'The early replay return, the locked replay guard, and the terminal guard of the resolution record are all disabled, so a second identical resolve writes another terminal state and appends a second activity row.',
    sites: [
      {
        file: 'src/domains/requests/request-lifecycle.ts',
        from: '  if (isTerminalStatus(record.status)) {',
        to: '  if (false) {',
      },
      {
        file: 'src/domains/requests/request-lifecycle.ts',
        from: "    if (current.status !== 'pending') return null",
        to: '    if (false) return null',
      },
      {
        file: 'src/domains/requests/request-schema.ts',
        from: '  if (isTerminalStatus(record.status)) {',
        to: '  if (false) {',
      },
    ],
  },


  'plan-dependency-gate': {
    description: 'The scheduler treats every dependency as complete, so a pending task whose dependency is not done is promoted and reserved.',
    sites: [{
      file: 'src/domains/plan/scheduler.ts',
      from: '  if (!task.dependsOn.every((dependencyId) => index.taskById.get(dependencyId)?.status === \'done\')) return false',
      to: '  if (false) return false',
    }],
  },
  'watch-review-reclaim': {
    description: 'An archived reviewer session is treated as still running, so an in_review task never reclaims its lease.',
    sites: [{
      file: 'src/domains/plan/watchdog.ts',
      from: '  if (sessionId === null || session === undefined || session.archived) return [lostSessionFinding(base)]',
      to: '  if (sessionId === null || session === undefined || (session.archived && false)) return [lostSessionFinding(base)]',
    }],
  },
  'watch-sleep-excluded': {
    description: 'host.suspended is no longer subtracted from active time, so a host sleep counts toward the overrun deadline.',
    sites: [{
      file: 'src/domains/plan/plan-observe.ts',
      from: '    if (Date.parse(event.payload.to) <= Date.parse(event.payload.from)) continue',
      to: '    if (true) continue',
    }],
  },
  'plan-merge-expected-head': {
    description: 'The main-checkout, in-progress-merge, clean-work-tree and expected-head preconditions are disabled, so the refusal tests observe merges that should have been refused.',
    sites: [
      {
        file: 'src/domains/isolation/merge-main.ts',
        from: '  if (currentBranch !== MERGE_TARGET_BRANCH) {',
        to: '  if (false) {',
      },
      {
        file: 'src/domains/isolation/merge-main.ts',
        from: '  if (await hasMergeHead(input)) {',
        to: '  if (false) {',
      },
      {
        file: 'src/domains/isolation/merge-main.ts',
        from: "  if (status.stdout.trim() !== '') {",
        to: '  if (false) {',
      },
      {
        file: 'src/domains/isolation/merge-main.ts',
        from: "  if (source === undefined || source === '') return null",
        to: '  if (true) return null',
      },
      {
        file: 'src/domains/isolation/merge-main.ts',
        from: '  if (sourceHead !== expectedHead) {',
        to: '  if (false) {',
      },
      {
        file: 'src/domains/isolation/merge-main.ts',
        from: '  if (head !== expectedHead) {',
        to: '  if (false) {',
      },
    ],
  },
  'plan-merge-conflict-abort': {
    description: 'A conflicted merge is not aborted, so the repository is left with MERGE_HEAD and the conflict in its work tree.',
    sites: [{
      file: 'src/domains/isolation/merge-main.ts',
      from: "    await abortMerge(input, 'conflict')",
      to: '    /* mutated: leave the conflicted merge in progress */',
    }],
  },
  'plan-merge-permitted': {
    description: 'The adapter passes a wrong expected head to the merge, so a permitted merge is refused and a conflict no longer reports its paths.',
    sites: [{
      file: 'src/platform/plan-merge-host.ts',
      from: '        expectedHead: input.head,',
      to: "        expectedHead: '0'.repeat(40),",
    }],
  },
  'plan-merge-permit': {
    description: 'The adapter skips the mergePermit refusal, so a request without a passing review proceeds to the git merge.',
    sites: [{
      file: 'src/platform/plan-merge-host.ts',
      from: "      if (decision.kind !== 'merge') {",
      to: '      if (false) {',
    }],
  },
  'plan-merge-clone-fetch': {
    description: 'The adapter-derived mergeTopicToMain call no longer reads the topic clone, so the reviewed branch is never fetched and the positive merge is refused.',
    sites: [{
      file: 'src/domains/isolation/merge-main.ts',
      from: "  if (source === undefined || source === '') return null",
      to: '  if (true) return null',
    }],
  },
  'doc-suggestion-stale': {
    description: 'A revised document no longer marks an unmatched suggestion stale, so a proposal written against the previous revision stays applicable.',
    sites: [{
      file: 'src/domains/document/document-projection.ts',
      from: "      relocated.status === 'stale'",
      to: '      false',
    }],
  },
  'doc-suggestion-anchor': {
    description: 'A quote that no longer occurs in the document is relocated to offset 0 instead of going stale, so the anchor guard cannot reject it.',
    sites: [{
      file: 'src/domains/document/text-anchor.ts',
      from: "    if (index < 0) break",
      to: '    if (index < 0) { candidates.push({ index: 0, startLine: 1, score: 0 }); break }',
    }],
  },
  'doc-attachment-limits': {
    description: 'The attachment count, size, name and URL checks are disabled, so an over-limit attachment is stored on the comment.',
    sites: [{
      file: 'src/domains/document/document.ts',
      from: "    if (bad) throw new DocumentError('bad_attachment', '附件超限或地址不被接受')",
      to: "    if (false && bad) throw new DocumentError('bad_attachment', '附件超限或地址不被接受')",
    }],
  },
  'doc-attachment-ids': {
    description: 'Attachment ids are numbered from 2, so the first attachment does not carry the comment number plus one.',
    sites: [{
      file: 'src/domains/document/document.ts',
      from: 'attachmentId: `${commentId}-${index + 1}`',
      to: 'attachmentId: `${commentId}-${index + 2}`',
    }],
  },
  'input-delivery-timeout': {
    description: 'expireDelivery never expires a queued or delivered record, so a timed-out input stays in progress forever.',
    sites: [{
      file: 'src/domains/document/delivery.ts',
      from: '  if (isDeliverySettled(record) || now.getTime() < Date.parse(record.deadline)) return record',
      to: '  if (true) return record',
    }],
  },
  'input-delivery-retryable': {
    description: 'retryDelivery no longer enforces the attempt ceiling, so an exhausted retryable failure can be retried forever.',
    sites: [{
      file: 'src/domains/document/delivery.ts',
      from: '  if (record.attempts >= DELIVERY_MAX_ATTEMPTS) throw',
      to: '  if (false) throw',
    }],
  },
  'state-external-edit-detected': {
    description: 'The event-log guard adopts any content as its own baseline, so an external rewrite is served instead of being detected and recorded.',
    sites: [{
      file: 'src/store/plan-events.ts',
      from: "    if (content === '' && manifest.events === null) return { digest, seq: 0 }",
      to: '    if (true) return { digest, seq: 0 }',
    }],
  },
  'store-migration-report-event': {
    description: 'The migration still rewrites the document but no longer appends the store.migrated event, so the migration report is lost on restart.',
    sites: [{
      file: 'src/store/plan-kv.ts',
      from: "      await this.audit.append('store.migrated', {",
      to: '      await Promise.resolve({',
    }],
  },
  'delivery-idempotency-key': {
    description: 'The delivered check is disabled, so a replayed delivery key is allowed to prompt the same session again.',
    sites: [{
      file: 'src/store/plan-kv.ts',
      from: '      if (existing !== null && existing.deliveredAt !== null) {',
      to: '      if (existing !== null && existing.deliveredAt !== null && false) {',
    }],
  },
  'attachment-store-limits': {
    description: 'The storage size limit is disabled, so a 2 MB + 1 attachment is written to disk instead of being refused.',
    sites: [{
      file: 'src/store/plan-attachments.ts',
      from: '    if (bytes.byteLength > COMMENT_ATTACHMENT_MAX_BYTES) {',
      to: '    if (false) {',
    }],
  },
  'tools-by-role': {
    description: 'Reviewer tool trimming is disabled and the subagent admission branch lets non-plan tools through, so the reviewer sees its forbidden tools and a subagent is admitted everywhere.',
    sites: [
      {
        file: 'src/platform/tool-visibility.ts',
        from: "    if (role === 'reviewer' && (REVIEWER_FORBIDDEN_TOOLS as readonly string[]).includes(name)) denied.add(name)",
        to: "    if (role === 'reviewer' && false && (REVIEWER_FORBIDDEN_TOOLS as readonly string[]).includes(name)) denied.add(name)",
      },
      {
        file: 'src/platform/tool-access.ts',
        from: '  if (!isPlanTool(name)) {\n    if (!caller.isSubagent) return null',
        to: '  if (!isPlanTool(name)) {\n    return null',
      },
    ],
  },
}

/** The catalog as JSON. */
function catalog() {
  return JSON.parse(readFileSync(join(root, 'tests/acceptance/invariants.json'), 'utf8'))
}

/**
 * The declared check and its unit evidence test names.
 *
 * @param {string} checkId Check id.
 * @returns {{ check: object, testFile: string, testNames: string[] }} The check and its evidence.
 */
function checkAndEvidence(checkId) {
  for (const invariant of catalog().invariants) {
    for (const check of invariant.checks) {
      if (check.id !== checkId) continue
      const refs = check.evidence.map((ref) => {
        const hash = ref.indexOf('#')
        return { file: ref.slice(0, hash), name: ref.slice(hash + 1) }
      })
      const files = new Set(refs.map((ref) => ref.file))
      if (files.size !== 1) throw new Error(`${checkId}: the mutation control expects one evidence file, found ${[...files].join(', ')}`)
      return { check, testFile: [...files][0], testNames: refs.map((ref) => ref.name) }
    }
  }
  throw new Error(`${checkId}: no check with that id in tests/acceptance/invariants.json`)
}

/** Environment for a child test process: no inherited test context or coverage sink. */
function childEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(
    ([key]) => !key.startsWith('NODE_TEST_') && key !== 'NODE_V8_COVERAGE',
  ))
}

/** Copy the source and test trees into a fresh directory and share node_modules. */
async function copyTree() {
  const directory = join(await mkdtemp(join(tmpdir(), 'cowork-negative-')), 'repo')
  for (const entry of ['src', 'tests']) {
    await cp(join(root, entry), join(directory, entry), { recursive: true })
  }
  await cp(join(root, 'package.json'), join(directory, 'package.json'))
  await symlink(join(root, 'node_modules'), join(directory, 'node_modules'), 'dir')
  return directory
}

/**
 * Apply every mutation site, requiring each anchor text exactly once.
 *
 * @param {string} directory Copied repository root.
 * @param {MutationSite[]} sites Mutation sites.
 * @returns {Promise<void>}
 */
async function applyMutations(directory, sites) {
  for (const site of sites) {
    const path = join(directory, site.file)
    const source = await readFile(path, 'utf8')
    const count = source.split(site.from).length - 1
    if (count !== 1) {
      throw new Error(`${site.file}: the mutation anchor occurs ${count} times, not once; update the mutation or the source`)
    }
    await writeFile(path, source.replace(site.from, site.to))
  }
}

/**
 * Whether one named top-level test has its own `not ok` TAP row.
 *
 * A global `not ok` anywhere in the output is not enough: a sibling test
 * failing must not make a passing evidence test look covered.
 *
 * @param {string} output TAP output.
 * @param {string} name Exact test name.
 * @returns {boolean} True when that test's own result is `not ok`.
 */
export function tapTestFailed(output, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`^not ok \\d+ - ${escaped}$`, 'm').test(output)
}

/**
 * Run the evidence tests in the mutated copy and require every one to fail.
 *
 * @param {string} directory Copied repository root.
 * @param {{ testFile: string, testNames: string[] }} evidence Evidence tests.
 * @returns {{ status: number | null, output: string }} Child result.
 */
function runMutatedTests(directory, evidence) {
  const pattern = evidence.testNames.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  const result = spawnSync('node', [
    '--test',
    '--test-reporter=tap',
    `--test-name-pattern=${pattern}`,
    evidence.testFile,
  ], { cwd: directory, encoding: 'utf8', env: childEnvironment(), timeout: 180_000 })
  return { status: result.status, output: `${result.stdout ?? ''}\n${result.stderr ?? ''}` }
}

/**
 * Prove one unit or seam check's evidence test can fail under its documented
 * mutation.
 *
 * @param {string} checkId Check id whose negative control is being executed.
 * @returns {Promise<{ expectedFailure: string, detail: string }>} The matched fragment and the captured failure.
 */
export async function mutationControl(checkId) {
  const { check, testFile, testNames } = checkAndEvidence(checkId)
  const control = check.negativeControl
  if (control?.kind !== 'mutation') {
    throw new Error(`${checkId}: negativeControl.kind must be mutation`)
  }
  const mutation = MUTATIONS[checkId]
  if (mutation === undefined) throw new Error(`${checkId}: no documented mutation in tests/acceptance/negative/support.mjs`)
  const directory = await copyTree()
  try {
    await applyMutations(directory, mutation.sites)
    const { status, output } = runMutatedTests(directory, { testFile, testNames })
    if (status === 0) {
      throw new Error(`${checkId}: the mutated copy passed; the evidence test does not detect: ${mutation.description}`)
    }
    const failed = new Set(testNames.filter((name) => tapTestFailed(output, name)))
    const missing = testNames.filter((name) => !failed.has(name))
    if (missing.length !== 0) {
      throw new Error(`${checkId}: ${missing.length} evidence test(s) did not go red under the mutation: ${missing.join(', ')}\n${output.slice(-3000)}`)
    }
    if (!output.includes(control.expectedFailure)) {
      throw new Error(`${checkId}: the failure does not contain the declared fragment ${JSON.stringify(control.expectedFailure)}: ${output.slice(-3000)}`)
    }
    return { expectedFailure: control.expectedFailure, detail: mutation.description }
  } finally {
    await rm(dirname(directory), { recursive: true, force: true })
  }
}
