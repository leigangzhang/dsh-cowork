import { posix } from 'node:path'
import { matchTargetTask, parseBranch } from './check.mjs'
import { isLowerHexSha, isUtcTimestamp, PLAN_KEY_PATTERN } from './format.mjs'
import { digest, readBinding } from './merge-binding.mjs'
import { compareCodePoints } from './snapshot.mjs'

const PLAN_PREFIX = 'refs/remotes/origin/'
const SCREENSHOTS = 'tests/visual/__screenshots__'
const PORT = 4174
const MAX_EXTRAS = 20
const MAX_ANCESTRY = 4096
const ok = (value) => ({ ok: true, value })
const fail = (field, code = 'invalid') => ({ ok: false, code, field })
const mismatch = (field) => fail(field, 'recovery_mismatch')
const unverified = (field) => fail(field, 'ownership_unverified')
const text = (value) => typeof value === 'string' && value.trim() !== '' && !value.includes('\0')
const count = (value) => Number.isSafeInteger(value) && value >= 0
const positive = (value) => count(value) && value > 0
const sha = (value) => isLowerHexSha(value) && value !== '0'.repeat(40)
const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
const empty = (value) => Array.isArray(value) && value.length === 0
const all = (value, predicate) => Array.isArray(value) && Array.from(value).every(predicate)
const same = (a, b) => a !== undefined && b !== undefined && digest(a) === digest(b)
const matches = (record, expected) => Object.entries(expected).every(([key, value]) => record?.[key] === value)
const absolute = (path) => text(path) && posix.isAbsolute(path) && path !== '/' && posix.normalize(path) === path && !path.endsWith('/')
const relative = (path) => text(path) && !posix.isAbsolute(path) && !path.includes('\\')
  && path.split('/').every((part) => part && part !== '.' && part !== '..')

function validRef(ref) {
  return text(ref) && !ref.includes('..') && !ref.includes('@{') && !ref.endsWith('.')
    && !/[\x00-\x20\x7f~^:?*\[\\]/u.test(ref)
    && ref.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'))
}

function taskBranch(branch, planKey) {
  const parsed = parseBranch(branch)
  if (parsed?.kind !== 'task' || parsed.key !== planKey || !validRef('refs/heads/' + branch)) return null
  return parsed
}

function planRef(ref) {
  if (!validRef(ref) || !ref.startsWith(PLAN_PREFIX)) return null
  const parsed = parseBranch(ref.slice(PLAN_PREFIX.length))
  return parsed?.kind === 'plan' ? parsed.key : null
}

function validTarget(target) {
  const { planKey, taskId, branch, main, baseSha, planRef: ref } = target ?? {}
  const parsed = taskBranch(branch, planKey)
  if (!parsed || !absolute(main) || !sha(baseSha) || planRef(ref) !== planKey) return false
  const { number } = parsed
  const relativePath = '.dsh-cowork/wt/' + planKey + '-' + number
  return [planKey + number, planKey + '-' + number].includes(taskId)
    && matches(target, { number, ref: 'refs/heads/' + branch, relativePath, root: posix.join(main, relativePath) })
}

function checkoutConflict(target, { worktrees, registrations }, sameTask) {
  if (!all(worktrees, (item) => absolute(item?.root) && (item.branch === null || validRef(item.branch)))) return 'conflicts.worktrees'
  if (worktrees.some((item) => item.root === target.root || sameTask(item.branch))) return 'conflicts.worktrees'
  if (!all(registrations, (item) => absolute(item?.root) && validRef(item.branch) && text(item.taskId))) return 'conflicts.registrations'
  const aliases = [target.planKey + target.number, target.planKey + '-' + target.number]
  if (registrations.some((item) => item.root === target.root || sameTask(item.branch) || aliases.includes(item.taskId))) return 'conflicts.registrations'
  return null
}

function conflict(target, facts) {
  if (facts?.complete !== true || !all(facts.branches, validRef)) return 'conflicts.branches'
  const sameTask = (branch) => taskBranch(branch, target.planKey)?.number === target.number
  if (facts.branches.some(sameTask)) return 'conflicts.branches'
  const collision = checkoutConflict(target, facts, sameTask)
  if (collision) return collision
  return pathConflict(target, facts)
}

function pathConflict(target, { occupied, symlinks }) {
  if (!all(occupied, absolute) || occupied.some((path) => path === target.root || path.startsWith(target.root + '/'))) return 'conflicts.occupied'
  if (!all(symlinks, absolute) || symlinks.some((path) => target.root === path || target.root.startsWith(path + '/'))) return 'conflicts.symlinks'
  return null
}

function snapshotTask(tasks, planKey, branch, taskId) {
  if (!all(tasks, (task) => text(task?.key))) return fail('tasks')
  const { matches: rows } = matchTargetTask(tasks, planKey, branch)
  if (rows.length !== 1 || rows[0].key !== taskId) return fail('taskId')
  return ok(rows[0])
}

function selectedPlan(planRefs, planKey, baseSha) {
  if (!all(planRefs, (row) => planRef(row?.ref) && sha(row.tip))) return fail('planRefs')
  const refs = planRefs.filter((row) => planRef(row.ref) === planKey)
  if (refs.length !== 1 || new Set(planRefs.map((row) => row.ref)).size !== planRefs.length) return fail('planRefs')
  if (refs[0].tip !== baseSha) return fail('baseSha')
  return ok(refs[0].ref)
}

/** Branches are short names. Occupied paths and symlinks are absolute, including ignored entries. */
export function resolveTarget({ planKey, taskId, branch, tasks, planRefs, baseSha, main, conflicts } = {}) {
  if (!text(planKey) || !PLAN_KEY_PATTERN.test(planKey)) return fail('planKey')
  const parsed = taskBranch(branch, planKey)
  if (!parsed) return fail('branch')
  const task = snapshotTask(tasks, planKey, branch, taskId)
  if (!task.ok) return task
  const plan = selectedPlan(planRefs, planKey, baseSha)
  if (!plan.ok) return plan
  if (!absolute(main)) return fail('main')
  const { number } = parsed
  const relativePath = '.dsh-cowork/wt/' + planKey + '-' + number
  const target = { planKey, taskId, branch, number, ref: 'refs/heads/' + branch, planRef: plan.value,
    baseSha, main, relativePath, root: posix.join(main, relativePath) }
  const field = conflict(target, conflicts)
  return field ? fail(field, 'conflict') : ok(target)
}

function validItemOrigin(item) {
  if (!relative(item?.path) || !text(item.source) || typeof item.ignored !== 'boolean') return false
  if (!hash(item.after) || !(item.before === null || hash(item.before))) return false
  return item.operation === null || text(item.operation)
}

function validItem(item) {
  if (!validItemOrigin(item)) return false
  if (item.type === 'link') return text(item.link) && absolute(item.target) && text(item.targetId)
  return ['file', 'directory'].includes(item.type) && item.link === null && item.target === null && item.targetId === null
}

function manifest(inventory) {
  if (inventory?.complete !== true || inventory.includesIgnored !== true || !all(inventory.items, validItem)) return null
  const items = [...inventory.items].sort((a, b) => compareCodePoints(a.path, b.path))
  if (new Set(items.map((item) => item.path)).size !== items.length) return null
  return { items, digest: digest(items) }
}

function screenshotOrigin(item) {
  if (!item.path.startsWith(SCREENSHOTS + '/') || item.type !== 'file') return false
  if (item.source === 'extra') return item.before === item.after && item.operation === null
  return item.source === 'screenshots'
}

function inventoryOrigin(item, main) {
  if (item.source === 'tracked') return !item.ignored && item.before === item.after && item.operation === null
  if (item.source === 'dependencies') {
    return item.path === 'node_modules' && item.type === 'link' && item.target === posix.join(main, 'node_modules')
  }
  return screenshotOrigin(item)
}

function dependencyStep(target, step, items, operation) {
  const link = items.find((item) => item.path === 'node_modules')
  const dest = posix.join(target.main, 'node_modules')
  if (!matches(step, { ok: true, linkPath: posix.join(target.root, 'node_modules'), target: dest })) return false
  if (!count(step.extraneousCount) || !matches(link, { type: 'link', target: dest, source: 'dependencies' })) return false
  if (step.action === 'linked') return link.before === null && link.operation === operation && link.link === dest
  return step.action === 'unchanged' && link.before === link.after && link.operation === null
}

function screenshotAction(item, operation) {
  const unchanged = item.before === item.after && item.operation === null
  if (item.source === 'extra') return unchanged ? 'extraCount' : null
  if (item.source !== 'screenshots' || item.type !== 'file') return null
  if (unchanged) return 'unchanged'
  return screenshotWrite(item, operation)
}

function screenshotWrite(item, operation) {
  if (item.operation !== operation) return null
  if (item.before === null) return 'added'
  return item.overwriteApproved === true ? 'updated' : null
}

function screenshotCounts(items, operation) {
  const counts = { added: 0, updated: 0, unchanged: 0, extraCount: 0 }
  const extras = new Set()
  for (const item of items) {
    if (!item.path.startsWith(SCREENSHOTS + '/') || item.type === 'directory') continue
    const action = screenshotAction(item, operation)
    if (!action) return null
    counts[action] += 1
    if (action === 'extraCount') extras.add(item.path.slice(SCREENSHOTS.length + 1))
  }
  return { counts, extras }
}

function screenshotStep(target, step, items, operation) {
  const roots = { ok: true, source: posix.join(target.main, SCREENSHOTS), destination: posix.join(target.root, SCREENSHOTS) }
  if (!matches(step, roots)) return false
  const summary = screenshotCounts(items, operation)
  if (!summary || !matches(step, summary.counts)) return false
  const size = Math.min(MAX_EXTRAS, summary.extras.size)
  return all(step.extraFiles, (path) => summary.extras.has(path))
    && new Set(step.extraFiles).size === size && step.extraFiles.length === size
}

function freePort(port) {
  if (!matches(port, { ok: true, port: PORT }) || !empty(port.occupied) || !empty(port.unchecked)) return false
  if (!all(port.checks, (check) => check?.status === 'free') || port.checks.length !== 2) return false
  return ['127.0.0.1', '::1'].every((host) => port.checks.some((check) => check.host === host))
}

function preparationFailure(result) {
  const { step, code } = result.failure ?? {}
  if (result.ok === false && text(step) && text(code)) return fail(step, code)
  if (result.ok !== true || result.failure !== null) return fail('result')
  return stepFailure(result.steps)
}

function stepFailure(steps) {
  for (const name of ['dependencies', 'screenshots', 'portsAndProcesses']) {
    if (!successful(steps?.[name])) return fail(name)
  }
  if (Object.keys(steps).length !== 3) return fail('steps')
  return portAndProcessFailure(steps.portsAndProcesses)
}

function successful(step) {
  return step?.ok === true && step.error == null && step.failure == null
}

function portAndProcessFailure({ port, processes }) {
  if (!successful(port) || !freePort(port)) return fail('portsAndProcesses.port')
  if (!successful(processes)) return fail('portsAndProcesses.processes')
  if (!matches(processes, { ok: true, checked: true }) || !empty(processes.stray) || processes.skipped) {
    return fail('portsAndProcesses.processes')
  }
  return null
}

function preparationTarget(target, main, result) {
  if (!validTarget(target)) return fail('target')
  if (main !== target.main || result?.main !== main) return fail('main')
  if (result.worktree !== target.root) return fail('worktree')
  return preparationFailure(result)
}

export function checkPreparation({ target, main, result, inventory } = {}) {
  const error = preparationTarget(target, main, result)
  if (error) return error
  const list = manifest(inventory)
  if (!list || !text(inventory.operation) || !list.items.every((item) => inventoryOrigin(item, main))) return fail('inventory')
  const { dependencies, screenshots } = result.steps
  if (!dependencyStep(target, dependencies, list.items, inventory.operation)) return fail('dependencies')
  if (!screenshotStep(target, screenshots, list.items, inventory.operation)) return fail('screenshots')
  return ok({ steps: structuredClone(result.steps), inventoryDigest: list.digest })
}

const identityFields = ['repository', 'commonDir', 'planKey', 'taskId', 'branch', 'root', 'baseSha',
  'creationId', 'gitDir', 'device', 'inode', 'stage', 'assignmentId', 'operationId']

function registeredLocation(record) {
  const { repository, commonDir, creationId, gitDir, device, inode, stage, assignmentId, operationId } = record
  if (![repository, creationId, stage, operationId].every(text) || !absolute(commonDir) || !absolute(gitDir)) return false
  if (!gitDir.startsWith(commonDir + '/worktrees/') || !count(device) || !positive(inode)) return false
  return assignmentId === null || text(assignmentId)
}

function identity(record, target) {
  if (!validTarget(target) || !record || !registeredLocation(record)) return null
  const keys = ['planKey', 'taskId', 'branch', 'root', 'baseSha']
  if (!keys.every((key) => target[key] === record[key])) return null
  return Object.fromEntries(identityFields.map((key) => [key, record[key]]))
}

function stopped(observed) {
  return matches(observed?.window, { exclusive: true, complete: true, writersStopped: true,
    childrenStopped: true, ancestorsOutside: true, processesStopped: true })
}

function boundApproval(approval, expected, now) {
  return text(approval?.id) && text(approval.session) && positive(approval.generation)
    && isUtcTimestamp(now) && isUtcTimestamp(approval.expiresAt) && Date.parse(now) < Date.parse(approval.expiresAt)
    && matches(approval, expected)
}

function failedInitialization(registration, { head, initialization }) {
  if (head !== registration.baseSha || registration.assignmentId !== null) return null
  return matches(initialization, { operationId: registration.operationId, ended: true, failed: true })
    ? 'remove_failed_initialization' : null
}

function removalPurpose(registration, observed) {
  const { head, merge } = observed
  if (registration.stage === 'initialization_failed') return failedInitialization(registration, observed)
  if (registration.stage !== 'terminal' || !matches(merge, { head, creationId: registration.creationId,
    taskId: registration.taskId, planKey: registration.planKey, branch: registration.branch })) return null
  return sha(merge.commit) && merge.commit !== head && merge.onPlanHistory === true ? 'remove_terminal' : null
}

function removable(item, registration, main) {
  if (item.current !== item.after || !inventoryOrigin(item, main)) return false
  if (item.source === 'tracked') return true
  if (!['dependencies', 'screenshots'].includes(item.source) || item.before !== null) return false
  return item.operation === registration.operationId
}

function removalWindow(observed) {
  if (!stopped(observed)) return fail('window')
  if (!matches(observed.git, { linked: true, clean: true, locked: false, detached: false, submodules: false,
    sparse: false, hiddenIndex: false, inProgress: false })) return fail('git')
  if (!['leases', 'assignments', 'intents', 'operations'].every((key) => empty(observed[key]))) return fail('active')
  return null
}

function removalIdentity(target, registration, observed) {
  if (!registration) return fail('registration', 'unregistered')
  const id = identity(registration, target)
  if (!id || !matches(observed?.identity, id) || observed.unique !== true) return fail('identity')
  return ok(id)
}

function removalEvidence(target, registration, observed) {
  const id = removalIdentity(target, registration, observed)
  if (!id.ok) return id
  if (!sha(observed.head) || !positive(observed.sequence)) return fail('head')
  const purpose = removalPurpose(registration, observed)
  if (!purpose) return fail('stage')
  const error = removalWindow(observed)
  return error ?? ok({ ...id.value, purpose })
}

function deletionScope(evidence, request, observed, inventoryDigest) {
  const { operationId: creationOperationId, ...identity } = evidence
  if (!text(request?.operationId) || request.operationId === creationOperationId) return null
  const { repository, planKey, taskId, creationId, root } = identity
  if (!matches(request, { repository, planKey, taskId, creationId, root })) return null
  return { ...identity, creationOperationId, operationId: request.operationId,
    head: observed.head, inventoryDigest, sequence: observed.sequence }
}

export function checkRemoval({ target, registration, observed, approval, request } = {}) {
  const evidence = removalEvidence(target, registration, observed)
  if (!evidence.ok) return evidence
  const list = manifest(observed.inventory)
  if (!list || !list.items.every((item) => removable(item, registration, target.main))) return fail('inventory')
  const expected = deletionScope(evidence.value, request, observed, list.digest)
  if (!expected) return fail('request')
  if (!boundApproval(approval, expected, observed.now) || approval.consumed !== false) return fail('approval')
  if (!matches(observed.authority, { session: approval.session, generation: approval.generation })) return fail('authority')
  return ok({ ...expected, approvalId: approval.id })
}

function originalMerge(row) {
  const binding = readBinding(row)
  if (!binding || !text(row.intent_id) || !sha(row.head) || !positive(row.pr) || binding.intentId !== row.intent_id) return null
  const { request, target } = binding
  return { kind: row.kind, operationId: row.intent_id, key: binding.key, session: request.planSession,
    generation: request.planGeneration, planKey: request.key, taskId: row.task_id, branch: target.branch,
    head: row.head, binding }
}

function originalIntent(intent, checkpoint) {
  const row = intent ?? checkpoint?.record?.original
  if (row?.kind === 'merge') return originalMerge(row)
  if (!['create', 'remove'].includes(row?.kind)) return null
  return originalOperation(row)
}

function originalOperation(row) {
  if (!text(row.operationId) || !text(row.session)) return null
  if (!positive(row.generation) || !sha(row.head) || row.key !== null) return null
  return row
}

function verifiedHistory(history, source, observed) {
  if (!matches(history, { repository: source.repository, commonDir: source.commonDir, allPlans: true,
    complete: true, continuous: true, independent: true })) return false
  if (!positive(source.sequence) || !hash(source.previousDigest) || !hash(source.registrationDigest)) return false
  if (!matches(history.origin, { sequence: source.sequence, digest: digest(source),
    previousDigest: source.previousDigest, registrationDigest: source.registrationDigest })) return false
  return latestHistory(history, source, observed)
}

function latestHistory({ latest, anchor }, source, observed) {
  if (!positive(latest?.sequence) || latest.sequence < source.sequence || !hash(latest.digest)) return false
  return matches(anchor, { sequence: latest.sequence, digest: latest.digest })
    && matches(observed, { sequence: latest.sequence, registrationDigest: latest.digest })
}

function sourceMatchesIntent(original, row, source, target) {
  const { planKey, taskId, branch, operationId, session, generation, head } = original
  if (!matches(target, { planKey, taskId, branch })) return false
  if (!matches(source, { planKey, taskId, branch, operationId, session, generation, head, intentDigest: digest(row) })) return false
  return original.kind !== 'merge' || matches(original.binding.target, { base: target.planRef.slice(PLAN_PREFIX.length) })
}

function sameRepository(source, observed) {
  if (!text(source.repository) || !absolute(source.commonDir)) return false
  if (!absolute(source.root) || !matches(observed, { root: source.root, branch: source.branch, head: source.head })) return false
  return matches(observed, { repository: source.repository, commonDir: source.commonDir, operationId: source.operationId })
}

function repositoryMatches(original, ownership, observed) {
  const { source, repositoryBinding: binding, target } = ownership
  if (!matches(binding, { repository: source.repository, commonDir: source.commonDir, main: target.main,
    root: source.root, branch: source.branch, head: source.head })) return false
  if (!same(source.repositoryBinding, binding) || !same(observed.repositoryBinding, binding)) return false
  if (original.kind !== 'merge') return true
  const { host, repoId, repo } = original.binding.target
  return matches(binding, { host, repoId, repo })
}

function verifiedOwner(original, row, ownership, observed) {
  const { source, history, target } = ownership ?? {}
  if (!validTarget(target) || !source) return false
  if (!sourceMatchesIntent(original, row, source, target) || !sameRepository(source, observed)) return false
  if (!verifiedHistory(history, source, observed) || !repositoryMatches(original, ownership, observed)) return false
  if (source.mode === 'ordinary') return ordinaryOwner(source, original, observed)
  return managedOwner(source, target, observed, original)
}

function ordinaryOwner(source, original, observed) {
  if (original.kind !== 'merge' || source.creationId !== null || !text(source.assignmentId)) return false
  if (!matches(source, { stage: 'merge_ready', frozen: true, origin: 'ordinary', managedHistory: false })) return false
  return matches(observed, { managedHistory: false, registration: null, frozen: true })
    && same(source.git, observed.git) && matches(source.git, { complete: true, unique: true,
      branch: source.branch, root: source.root, head: source.head })
}

function creationOrigin(source, original) {
  const { reservation, creationId, operationId, session, generation, taskId, root, baseSha } = source
  if (operationId !== source.creationOperationId) return false
  if (!['bound', 'prepared'].includes(source.stage) || source.assignmentId !== null) return false
  if (original.head !== baseSha || original.creationId !== creationId || !text(original.reservationId)) return false
  return matches(reservation, { id: original.reservationId, creationId, operationId, session, generation,
    taskId, root, baseSha, assignmentId: null, delivered: false, taskLease: null })
}

function removalOrigin(source, original, target) {
  const { removal, creationId, operationId, session, generation } = source
  if (source.stage !== 'deleting' || original.creationId !== creationId || !removal) return false
  const { approval, registration, observed, receipt } = removal
  if (!matches(approval, { id: original.approvalId, operationId, consumed: true, session, generation })) return false
  if (!matches(observed, { head: original.head }) || !sameRegistration(registration, source)) return false
  return removalReceipt(target, original, removal, operationId, creationId)
}

function removalReceipt(target, original, { approval, registration, observed, request, receipt }, operationId, creationId) {
  const prior = checkRemoval({ target, registration, observed, request, approval: { ...approval, consumed: false } })
  if (!prior.ok || prior.value.inventoryDigest !== original.inventoryDigest) return false
  return matches(receipt, { operationId, creationId, creationOperationId: registration.operationId,
    approvalId: approval.id, approvalDigest: digest(approval),
    inventoryDigest: original.inventoryDigest, head: original.head, consumedAt: observed.now })
}

function sameRegistration(registration, source) {
  const archived = { ...source, operationId: source.creationOperationId }
  return identityFields.every((key) => key === 'stage' || registration?.[key] === archived[key])
}

function managedOwner(source, target, observed, original) {
  if (!matches(source, { mode: 'managed', origin: 'managed', frozen: true })) return false
  const id = identity({ ...source, operationId: source.creationOperationId }, target)
  if (!id || !matches(observed.registration, id) || observed.unique !== true) return false
  if (!matches(observed.identity, id)) return false
  if (original.kind === 'create') return creationOrigin(source, original)
  if (original.kind === 'remove') return removalOrigin(source, original, target)
  return source.stage === 'merge_ready' && text(source.assignmentId)
}

function reviewTimes(submission, review, markerTime) {
  const times = [submission.submittedAt, review.reviewedAt, markerTime]
  if (!times.every(isUtcTimestamp)) return false
  return Date.parse(times[0]) <= Date.parse(times[1]) && Date.parse(times[1]) <= Date.parse(times[2])
}

function currentReview(binding, head, source, observed) {
  const { submission, localReview, marker, openGates } = observed
  const { taskId, assignmentId } = source
  if (!matches(submission, { taskId, seq: binding.seq, head, assignmentId })) return false
  if (!matches(localReview, { taskId, seq: binding.seq, verdict: 'pass' })) return false
  if (!matches(marker, { submittedAt: binding.submittedAt }) || !same(marker.review, binding.review)) return false
  if (!reviewTimes(submission, localReview, marker.submittedAt) || !empty(openGates)) return false
  return source.reviewDigest === digest([submission, localReview, marker])
}

function remoteCommit(binding, head, remote) {
  const expected = { ...binding.target, pr: binding.request.pr, head, state: 'MERGED' }
  if (!matches(remote?.view, expected) || !matches(remote.rest, expected)) return null
  const { view, rest } = remote
  if (!isUtcTimestamp(rest.mergedAt) || rest.mergedAt !== view.mergedAt) return null
  if (Date.parse(rest.mergedAt) < Date.parse(binding.submittedAt)) return null
  return selectCommit(view, rest, head)
}

function selectCommit(view, rest, head) {
  const commit = sha(view.commit) ? view.commit : rest.commit
  if (!sha(commit) || commit === head) return null
  return sha(rest.commit) && rest.commit !== commit ? null : commit
}

function matchingParents({ parents, localParents }, head, commit) {
  if (!all(parents, sha) || parents.length !== 2 || !same(parents, localParents)) return false
  return parents[1] === head && parents[0] !== head && parents[0] !== commit
}

function mergeEvidence({ binding, head }, source, observed) {
  if (!currentReview(binding, head, source, observed)) return false
  const { remote } = observed
  const commit = remoteCommit(binding, head, remote)
  if (!commit || !matches(remote, { commit, complete: true, shallow: false })) return false
  if (!matchingParents(remote, head, commit)) return false
  const { chain } = remote
  return all(chain, sha) && chain.length <= MAX_ANCESTRY && chain[0] === remote.tip
    && new Set(chain).size === chain.length && chain.includes(commit)
}

function currentOperation(original, source, observed, registered) {
  const { kind } = original
  const terminal = { merge: 'done', create: 'preparation_recorded', remove: 'removed' }
  const stage = registered ? terminal[kind] : source.stage
  const assignmentId = registered || kind !== 'merge' ? null : source.assignmentId
  if (!matches(observed.current, { stage, assignmentId, creationId: source.creationId, operationId: source.operationId })) return false
  if (kind === 'merge') return currentMerge(original, source, observed, registered)
  if (kind === 'create') return matches(observed, { disk: true, gitListed: true, bound: true, stepVerified: true })
    && matches(observed.current, { reservationId: original.reservationId, delivered: false, taskLease: null })
  return matches(observed, { disk: false, gitListed: false })
}

function currentMerge(original, source, observed, registered) {
  if (registered && observed.current.taskLease !== null) return false
  return mergeEvidence(original, source, observed)
}

const stages = {
  pending: { action: 'takeover', committed: false, confirmed: false, registered: false, consumed: false },
  committed: { action: 'confirm', committed: true, confirmed: false, registered: false, consumed: true },
  confirmed: { action: 'continue', committed: true, confirmed: true, registered: false, consumed: true },
  registered: { action: 'confirm', committed: true, confirmed: true, registered: true, consumed: true },
  complete: { action: 'complete', committed: true, confirmed: true, registered: true, consumed: true },
}

function recoveryScope(original, ownership, observed, approval, checkpoint) {
  const { source } = ownership
  const { repository, commonDir, creationId, root, mode } = source
  const { operationId, session, generation, planKey, taskId, branch, head, kind } = original
  const { recoveryId, successor, previousSequence, sequence } = checkpoint.record
  return { repository, commonDir, creationId, root, mode, operationId, session, generation, planKey, taskId,
    repositoryDigest: digest(ownership.repositoryBinding), sourceDigest: digest(source),
    branch, head, purpose: 'recover_' + kind, recoveryId, successor, nextGeneration: generation + 1,
    intentDigest: source.intentDigest, inventoryDigest: observed.inventoryDigest, previousSequence, sequence,
    approvalId: approval.id }
}

function validRecoveryRequest(scope, request) {
  if (!text(scope.recoveryId) || !text(scope.successor) || scope.successor === scope.session) return false
  if (!positive(scope.previousSequence) || !positive(scope.sequence) || scope.sequence !== scope.previousSequence + 1) return false
  return matches(request, { recoveryId: scope.recoveryId, session: scope.successor,
    generation: scope.nextGeneration, approvalId: scope.approvalId })
}

function validCheckpoint(checkpoint, scope, stage, observed) {
  const { record, independent } = checkpoint
  if (!validRecoveryRequest(scope, observed.request)) return false
  if (!matches(record, scope) || !matches(independent, scope)) return false
  const markers = { stage: record.stage, committed: stage.committed, confirmed: stage.confirmed,
    registered: stage.registered, resultDigest: record.resultDigest, approvalDigest: record.approvalDigest,
    sceneDigest: record.sceneDigest }
  if (!matches(record, markers) || !matches(independent, markers)) return false
  const current = stage.confirmed ? scope.sequence : scope.previousSequence
  return observed.sequence === current && matches(independent, { latest: current, continuous: true, unique: true })
}

function validLease(lease, scope, stage, now) {
  if (!isUtcTimestamp(lease?.expiresAt) || !positive(scope.nextGeneration)) return false
  const live = Date.parse(lease.expiresAt) > Date.parse(now)
  if (!stage.committed) return !live && matches(lease, { generation: scope.generation, session: scope.session })
  return live && matches(lease, { generation: scope.nextGeneration, session: scope.successor, recoveryId: scope.recoveryId })
}

function validReceipt(checkpoint, approval, scope, stage) {
  const { record, receipts } = checkpoint
  if (approval.consumed !== stage.consumed || record.approvalDigest !== digest({ ...approval, consumed: false })) return false
  if (!stage.consumed) return empty(receipts)
  return Array.isArray(receipts) && receipts.length === 1 && matches(receipts[0], {
    recoveryId: scope.recoveryId, approvalId: approval.id, approvalDigest: record.approvalDigest,
    intentDigest: scope.intentDigest, generation: scope.nextGeneration, sequence: scope.sequence })
}

function resultMatchesRecord(original, result, event, record) {
  const expected = { operationId: original.operationId, recoveryId: record.recoveryId,
    taskId: original.taskId, intentDigest: record.intentDigest }
  if (!matches(result, expected) || !matches(event, expected) || !positive(event.seq) || result.eventSeq !== event.seq) return false
  return record.resultDigest === digest([result, event])
}

function matchingResult(original, observed, checkpoint) {
  const { results, events } = observed
  if (!Array.isArray(results) || results.length !== 1 || !Array.isArray(events) || events.length !== 1) return null
  const [result] = results
  const [event] = events
  if (!resultMatchesRecord(original, result, event, checkpoint.record)) return null
  return { result, event }
}

function verifiedResult(original, observed, checkpoint) {
  const pair = matchingResult(original, observed, checkpoint)
  if (!pair) return false
  const { result, event } = pair
  const { current } = observed
  if (!matches(result, { creationId: current.creationId, head: original.head, stage: current.stage })) return false
  if (!matches(event, { type: current.stage, to: current.stage, creationId: current.creationId })) return false
  if (original.kind !== 'merge') return event.from === (original.kind === 'remove' ? 'deleting' : observed.identity.stage)
  return verifiedMergeResult(original, observed, result, event)
}

function verifiedMergeResult(original, observed, result, event) {
  const { binding } = original
  if (!matches(result, { commit: observed.remote.commit, submissionSeq: binding.seq, pr: binding.request.pr })) return false
  if (!matches(event, { from: 'merge_ready', commit: result.commit })) return false
  return matches(observed, { assignmentReleased: true, taskLeaseReleased: true,
    releasedAssignmentId: observed.submission.assignmentId })
}

function consistentRows(intent, original, observed, checkpoint, stage) {
  if (stage.registered) {
    return intent === null && observed.activeIntentCount === 0 && verifiedResult(original, observed, checkpoint)
  }
  return observed.activeIntentCount === 1 && same(intent, checkpoint.record.original)
    && empty(observed.results) && empty(observed.events) && checkpoint.record.resultDigest === null
}

function recoveryBinding(intent, checkpoint, observed) {
  if (intent === null && !checkpoint?.record) return mismatch('checkpoint.record')
  const original = originalIntent(intent, checkpoint)
  if (!original) return fail('intent', 'binding_invalid')
  return unkeyedIntent(original, observed?.request?.key)
}

function unkeyedIntent(original, key) {
  if (original.key !== null || key != null) return fail('key', 'cross_generation_key')
  if (key !== null) return mismatch('request.key')
  return ok(original)
}

function recoveryOrigin({ intent, checkpoint, observed, ownership }) {
  const binding = recoveryBinding(intent, checkpoint, observed)
  if (!binding.ok) return binding
  const original = binding.value
  const record = checkpoint?.record
  if (!Object.hasOwn(stages, record?.stage)) return mismatch('checkpoint.record')
  const stage = stages[record.stage]
  if (stage.registered !== (intent === null)) return mismatch('intent')
  const row = stage.registered ? record.original : intent
  if (!verifiedOwner(original, row, ownership, observed)) return unverified('ownership')
  return ok({ original, record, stage })
}

function recoveryScene({ observed, ownership }, { original, record, stage }) {
  if (!stopped(observed) || observed.exclusiveRecoveryId !== record.recoveryId) return mismatch('window')
  if (!currentOperation(original, ownership.source, observed, stage.registered)) return mismatch('observed')
  const list = manifest(observed.inventory)
  if (!list || list.digest !== observed.inventoryDigest) return mismatch('inventory')
  if (original.kind === 'remove' && list.digest !== original.inventoryDigest) return mismatch('inventory')
  return ok({ identity: observed.identity, git: observed.git, inventoryDigest: list.digest,
    head: observed.head, remote: observed.remote, disk: observed.disk, gitListed: observed.gitListed })
}

function recoveryAuthority({ ownership, observed, approval, checkpoint, lease }, { original, stage }) {
  if (!approval) return mismatch('approval')
  const scope = recoveryScope(original, ownership, observed, approval, checkpoint)
  if (!boundApproval(approval, scope, observed.now) || !validReceipt(checkpoint, approval, scope, stage)) return mismatch('approval')
  if (!validCheckpoint(checkpoint, scope, stage, observed)) return mismatch('checkpoint')
  if (!validLease(lease, scope, stage, observed.now)) return mismatch('lease')
  return ok(scope)
}

/**
 * The original row is active until registration. After registration only the
 * archived row, the unique result and its event can establish completion.
 * A continuation identifies a pending phase. It never grants a write.
 */
export function checkRecovery(facts = {}) {
  const origin = recoveryOrigin(facts)
  if (!origin.ok) return origin
  const scene = recoveryScene(facts, origin.value)
  if (!scene.ok) return scene
  const authority = recoveryAuthority(facts, origin.value)
  if (!authority.ok) return authority
  const { original, record, stage } = origin.value
  const scope = authority.value
  if (!consistentRows(facts.intent, original, facts.observed, facts.checkpoint, stage)) return mismatch('result')
  if (record.sceneDigest !== digest(scene.value)) return mismatch('scene')
  if (stage.action === 'complete' && !matches(facts.observed.verification, { index: 0, gateList: 0, intentAbsent: true,
    otherIntentsUnchanged: true, gatesUnchanged: true, confirmed: true })) return mismatch('verification')
  return ok({ action: stage.action, stage: record.stage, mode: scope.mode, recoveryId: scope.recoveryId,
    originalGeneration: scope.generation, sequence: scope.sequence, resultDigest: record.resultDigest })
}
