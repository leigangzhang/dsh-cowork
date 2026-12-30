import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bindingFor, digest } from '../../tools/plan/merge-binding.mjs'
import { checkPreparation, checkRecovery, checkRemoval, resolveTarget } from '../../tools/plan/worktree.mjs'

const head = 'a'.repeat(40)
const baseSha = 'b'.repeat(40)
const commit = 'c'.repeat(40)
const now = '2026-01-02T00:00:00Z'
const expiresAt = '2026-01-03T00:00:00Z'
const expired = '2026-01-01T00:00:00Z'
const main = '/synthetic/repo'
const planKey = 'PT'
const taskId = 'PT-4'
const branch = 'task/PT-4-example'
const planRef = 'refs/remotes/origin/plan/PT-example'
const operationId = 'operation'
const deletionId = 'delete-D'
const repository = 'repo-1'
const commonDir = main + '/.git'
const session = 'original'
const generation = 3
const window = { exclusive: true, complete: true, writersStopped: true, childrenStopped: true,
  ancestorsOutside: true, processesStopped: true }

function input() {
  return { planKey, taskId, branch, tasks: [{ key: taskId }], planRefs: [{ ref: planRef, tip: baseSha }],
    main, baseSha, conflicts: { complete: true, branches: [], worktrees: [], registrations: [], occupied: [], symlinks: [] } }
}

const target = resolveTarget(input()).value

function evaluate(check, facts) {
  const before = structuredClone(facts)
  const result = check(facts)
  assert.deepEqual(facts, before)
  return result
}

function reject(check, facts, field, code = 'invalid') {
  assert.deepEqual(evaluate(check, facts), { ok: false, field, code })
}

test('target uses the unique snapshot alias and keeps the number as decimal text', () => {
  const number = '90071992547409931234567890'
  const key = planKey + number
  const facts = { ...input(), taskId: key, tasks: [{ key }], branch: 'task/PT-' + number + '-long' }
  const { value } = evaluate(resolveTarget, facts)
  assert.equal(value.number, number)
  assert.equal(value.taskId, key)
  assert.equal(value.ref, 'refs/heads/' + facts.branch)
  assert.equal(value.root, main + '/.dsh-cowork/wt/PT-' + number)
  reject(resolveTarget, { ...input(), tasks: [{ key: taskId }, { key: 'PT4' }] }, 'taskId')
  reject(resolveTarget, { ...input(), taskId: 'PT4' }, 'taskId')
})

test('target rejects invalid refs and ambiguous or stale Plan tips', () => {
  for (const slug of ['a..b', 'a.lock', 'a.', '.a', 'a@{b', 'a/b', 'a\n', 'a\\b', 'a:b']) {
    reject(resolveTarget, { ...input(), branch: 'task/PT-4-' + slug }, 'branch')
    reject(resolveTarget, { ...input(), planRefs: [{ ref: 'refs/remotes/origin/plan/PT-' + slug, tip: baseSha }] }, 'planRefs')
  }
  for (const tip of ['0'.repeat(40), head.toUpperCase(), 'short']) {
    reject(resolveTarget, { ...input(), planRefs: [{ ref: planRef, tip }] }, 'planRefs')
  }
  for (const ref of [planRef, planRef + '-second']) {
    const facts = input()
    facts.planRefs.push({ ref, tip: baseSha })
    reject(resolveTarget, facts, 'planRefs')
  }
  reject(resolveTarget, { ...input(), planRefs: [{ ref: planRef.replace('PT', 'RR'), tip: baseSha }] }, 'planRefs')
  reject(resolveTarget, { ...input(), baseSha: head }, 'baseSha')
  reject(resolveTarget, { ...input(), main: main + '/../repo' }, 'main')
})

test('all conflict sources are mandatory and a different slug cannot reuse a Task', () => {
  const conflicts = { branches: ['task/PT-4-another'], worktrees: [{ branch: null, root: target.root }],
    registrations: [{ taskId: 'PT4', branch: 'task/PT-4-old', root: '/synthetic/other' }],
    occupied: [target.root], symlinks: [main + '/.dsh-cowork'] }
  for (const [name, value] of Object.entries(conflicts)) {
    const facts = input()
    facts.conflicts[name] = value
    reject(resolveTarget, facts, 'conflicts.' + name, 'conflict')
    delete facts.conflicts[name]
    reject(resolveTarget, facts, 'conflicts.' + name, 'conflict')
  }
})

function item(path, source, extra = {}) {
  return { path, source, type: 'file', ignored: true, before: null, after: digest(path), operation: operationId,
    link: null, target: null, targetId: null, ...extra }
}

function preparation() {
  const link = main + '/node_modules'
  const screenshots = '/tests/visual/__screenshots__'
  const items = [
    item('node_modules', 'dependencies', { type: 'link', link, target: link, targetId: 'device:inode' }),
    item(screenshots.slice(1) + '/image.png', 'screenshots'),
  ]
  const steps = {
    dependencies: { ok: true, action: 'linked', target: link, linkPath: target.root + '/node_modules', extraneousCount: 2 },
    screenshots: { ok: true, source: main + screenshots, destination: target.root + screenshots,
      added: 1, updated: 0, unchanged: 0, extraCount: 0, extraFiles: [] },
    portsAndProcesses: {
      ok: true, port: { ok: true, port: 4174, occupied: [], unchecked: [],
        checks: [{ host: '127.0.0.1', status: 'free' }, { host: '::1', status: 'free' }] },
      processes: { ok: true, checked: true, stray: [] },
    },
  }
  return { target, main, result: { ok: true, worktree: target.root, main, steps, failure: null },
    inventory: { complete: true, includesIgnored: true, items, operation: operationId } }
}

test('preparation binds the roots, steps and order-independent inventory', () => {
  const facts = preparation()
  const { value } = evaluate(checkPreparation, facts)
  assert.deepEqual(value.steps, facts.result.steps)
  facts.inventory.items.reverse()
  assert.deepEqual(evaluate(checkPreparation, facts).value, value)
  facts.result.worktree = main
  reject(checkPreparation, facts, 'worktree')
  facts.result.worktree = target.root
  facts.result.main = '/other'
  reject(checkPreparation, facts, 'main')
})

test('preparation preserves the first RR8 failure and refuses incomplete or uncertain steps', () => {
  const facts = preparation()
  Object.assign(facts.result, { ok: false, steps: {}, failure: { step: 'validation', code: 'process-check-unavailable' } })
  reject(checkPreparation, facts, 'validation', 'process-check-unavailable')
  for (const name of Object.keys(preparation().result.steps)) {
    const missing = preparation()
    delete missing.result.steps[name]
    reject(checkPreparation, missing, name)
  }
  const ports = preparation()
  ports.result.steps.portsAndProcesses.port.checks.pop()
  reject(checkPreparation, ports, 'portsAndProcesses.port')
  const unknown = preparation()
  unknown.result.steps.portsAndProcesses.processes.checked = false
  reject(checkPreparation, unknown, 'portsAndProcesses.processes')
})

test('a private dependency directory and an unapproved screenshot overwrite cannot become prepared', () => {
  const facts = preparation()
  facts.result.steps.dependencies.action = 'kept-directory'
  reject(checkPreparation, facts, 'dependencies')
  const changed = preparation()
  changed.inventory.items[1].before = digest('previous')
  Object.assign(changed.result.steps.screenshots, { added: 0, updated: 1 })
  reject(checkPreparation, changed, 'screenshots')
  changed.inventory.items[1].overwriteApproved = true
  assert.equal(evaluate(checkPreparation, changed).ok, true)
  changed.inventory.items.push({ ...changed.inventory.items[1] })
  reject(checkPreparation, changed, 'inventory')
})

function registration(stage = 'terminal') {
  return { repository, commonDir, planKey, taskId, branch, root: target.root, baseSha, operationId,
    creationId: 'created', gitDir: commonDir + '/worktrees/PT-4', device: 1, inode: 42, stage,
    assignmentId: stage === 'initialization_failed' ? null : 'assignment' }
}

function removal(failed = false) {
  const record = registration(failed ? 'initialization_failed' : 'terminal')
  const inventory = preparation().inventory
  for (const entry of inventory.items) entry.current = entry.after
  const inventoryDigest = digest(inventory.items)
  const observed = { identity: { ...record }, unique: true, head: failed ? baseSha : head, now, sequence: 8,
    window: { ...window }, inventory, authority: { session, generation },
    git: { linked: true, clean: true, locked: false, detached: false, submodules: false, sparse: false,
      hiddenIndex: false, inProgress: false }, leases: [], assignments: [], intents: [], operations: [],
    merge: { head, commit, planKey, taskId, branch, creationId: record.creationId, onPlanHistory: true },
    initialization: { operationId, failed: true, ended: true } }
  const request = { repository, planKey, taskId, creationId: record.creationId, root: record.root, operationId: deletionId }
  const approval = { ...record, ...request, creationOperationId: record.operationId,
    id: 'approval', purpose: failed ? 'remove_failed_initialization' : 'remove_terminal',
    session, generation, head: observed.head, sequence: observed.sequence, inventoryDigest, expiresAt, consumed: false }
  return { target, registration: record, observed, request, approval }
}

test('removal checks registration first and distinguishes terminal from failed initialization', () => {
  reject(checkRemoval, {}, 'registration', 'unregistered')
  for (const failed of [false, true]) {
    const facts = removal(failed)
    assert.equal(evaluate(checkRemoval, facts).value.purpose, facts.approval.purpose)
    facts.observed.head = failed ? head : baseSha
    reject(checkRemoval, facts, 'stage')
  }
  const failed = removal(true)
  failed.observed.initialization.ended = false
  reject(checkRemoval, failed, 'stage')
})

test('removal keeps creation C and binds the new deletion D to its own approval', () => {
  const facts = removal()
  const { value } = evaluate(checkRemoval, facts)
  assert.equal(value.operationId, deletionId)
  assert.equal(value.creationOperationId, operationId)
  assert.ok(facts.observed.inventory.items.every((entry) => entry.operation === operationId))
  facts.request.operationId = 'delete-D2'
  reject(checkRemoval, facts, 'approval')
})

test('a fresh request cannot reuse an older deletion authorization', () => {
  const facts = removal()
  facts.request.operationId = 'delete-D2'
  reject(checkRemoval, facts, 'approval')
  delete facts.request
  reject(checkRemoval, facts, 'request')
})

test('removal refuses replacement, active operations, hidden state, unknown files and replay', () => {
  for (const [field, change] of [
    ['identity', (f) => { f.observed.identity.inode += 1 }],
    ['window', (f) => { f.observed.window.ancestorsOutside = false }],
    ['git', (f) => { f.observed.git.hiddenIndex = true }],
    ['active', (f) => { f.observed.intents.push(operationId) }],
    ['inventory', (f) => { f.observed.inventory.items[1].current = digest('changed') }],
    ['inventory', (f) => { f.observed.inventory.items.push(item('other', 'extra')) }],
    ['approval', (f) => { f.approval.expiresAt = now }],
    ['approval', (f) => { f.approval.consumed = true }],
    ['approval', (f) => { f.approval.creationId = 'other' }],
    ['approval', (f) => { f.approval.purpose = 'remove_failed_initialization' }],
  ]) {
    const facts = removal()
    change(facts)
    reject(checkRemoval, facts, field)
  }
})

function mergeIntent(key) {
  const request = { command: 'merge', key: planKey, taskId, pr: 17, planSession: session, planGeneration: generation }
  const remote = { host: 'github.com', repoId: 11, repo: 'demo/example', base: 'plan/PT-example', branch }
  const review = { verdict: 'pass', headSha: head }
  const row = { kind: 'merge', intent_id: operationId, idempotency_key: key, task_id: taskId, pr: request.pr, head,
    plan_session: session, review_marker: JSON.stringify(review, Object.keys(review).sort()), review_submitted_at: expired }
  row.binding = bindingFor(row, { request, requestHash: digest(request), target: remote, seq: 2, key,
    intentId: operationId, review, submittedAt: expired })
  return row
}

function operationFixture(kind) {
  if (kind === 'merge') return { original: mergeIntent(null), operationId }
  const original = { kind, operationId, key: null, generation, session, planKey, taskId, branch, head, creationId: 'created' }
  if (kind === 'create') {
    Object.assign(original, { head: baseSha, reservationId: 'reserved' })
    const reservation = { id: original.reservationId, creationId: original.creationId, operationId, session,
      generation, taskId, root: target.root, baseSha, assignmentId: null, delivered: false, taskLease: null }
    return { original, reservation, operationId }
  }
  const prior = removal()
  const approval = { ...prior.approval, consumed: true }
  Object.assign(original, { operationId: deletionId, approvalId: approval.id, inventoryDigest: approval.inventoryDigest })
  const receipt = { operationId: deletionId, creationId: original.creationId, creationOperationId: operationId,
    approvalId: approval.id, approvalDigest: digest(approval),
    inventoryDigest: approval.inventoryDigest, head, consumedAt: prior.observed.now }
  return { original, operationId: deletionId, removal: { ...prior, approval, receipt } }
}

function reviewEvidence(original) {
  const binding = JSON.parse(original.binding)
  const submission = { taskId, seq: binding.seq, head, assignmentId: 'assignment', submittedAt: '2025-12-30T00:00:00Z' }
  const localReview = { taskId, seq: binding.seq, verdict: 'pass', reviewedAt: '2025-12-31T00:00:00Z' }
  const marker = { submittedAt: binding.submittedAt, review: binding.review }
  return { submission, localReview, marker }
}

function recoverySource(mode, kind) {
  const { original, ...evidence } = operationFixture(kind)
  const identity = recoveryIdentity(mode, kind)
  const git = { complete: true, unique: true, branch, root: target.root, head: original.head }
  const repositoryBinding = { repository, commonDir, main, root: target.root, branch, head: git.head,
    host: 'github.com', repoId: 11, repo: 'demo/example' }
  const source = { ...identity, ...evidence, identity, repositoryBinding, repository, commonDir, planKey, taskId,
    branch, root: target.root, head: git.head, creationId: identity?.creationId ?? null,
    creationOperationId: identity?.operationId ?? null,
    session, generation, intentDigest: digest(original), mode, origin: mode, frozen: true,
    stage: identity?.stage ?? 'merge_ready', assignmentId: kind === 'create' ? null : 'assignment',
    managedHistory: mode === 'managed', git, sequence: 5,
    previousDigest: digest('previous'), registrationDigest: digest('registration') }
  if (kind === 'merge') {
    const { submission, localReview, marker } = reviewEvidence(original)
    source.reviewDigest = digest([submission, localReview, marker])
  }
  return { original, source }
}

function recoveryIdentity(mode, kind) {
  const identity = mode === 'managed' ? registration({ merge: 'merge_ready', create: 'bound', remove: 'deleting' }[kind]) : null
  if (kind === 'create') identity.assignmentId = null
  return identity
}

function recovery(stage = 'pending', mode = 'ordinary', kind = 'merge') {
  const committed = stage !== 'pending'
  const confirmed = ['confirmed', 'registered', 'complete'].includes(stage)
  const registered = ['registered', 'complete'].includes(stage)
  const { original, source } = recoverySource(mode, kind)
  const { repositoryBinding, identity, intentDigest, creationId } = source
  const scope = { repository, commonDir, root: target.root, creationId, mode, operationId: source.operationId, session, generation,
    planKey, taskId, branch, head: source.head, purpose: 'recover_' + kind, recoveryId: 'recovery', successor: 'next',
    nextGeneration: generation + 1, intentDigest, previousSequence: 7, sequence: 8, approvalId: 'approval',
    repositoryDigest: digest(repositoryBinding), sourceDigest: digest(source) }
  const latest = { sequence: confirmed ? 8 : 7, digest: digest('all plans') }
  const history = { repository, commonDir, allPlans: true, complete: true, continuous: true, independent: true,
    origin: { sequence: source.sequence, digest: digest(source), previousDigest: source.previousDigest,
      registrationDigest: source.registrationDigest }, latest, anchor: { ...latest } }
  const observed = recoveryObservation(scope, source, identity, latest, original, registered)
  const { approval, checkpoint, lease } = recoveryRecords(scope, original, observed, stage, committed, confirmed, registered)
  return { intent: registered ? null : original, lease, ownership: { target, source, history, repositoryBinding }, observed, approval, checkpoint }
}

function recoveryRecords(scope, original, observed, stage, committed, confirmed, registered) {
  const approval = { ...scope, id: scope.approvalId, expiresAt, consumed: committed }
  const approvalDigest = digest({ ...approval, consumed: false })
  const sceneDigest = digest({ identity: observed.identity, git: observed.git, inventoryDigest: scope.inventoryDigest,
    head: observed.head, remote: observed.remote,
    disk: observed.disk, gitListed: observed.gitListed })
  const record = { ...scope, stage, committed, confirmed, registered, original, approvalDigest, sceneDigest, resultDigest: null }
  if (registered) addResult(observed, record)
  const independent = { ...record, latest: observed.sequence, continuous: true, unique: true }
  const receipt = { recoveryId: scope.recoveryId, approvalId: approval.id, approvalDigest, intentDigest: scope.intentDigest,
    generation: scope.nextGeneration, sequence: scope.sequence }
  const checkpoint = { record, independent, receipts: committed ? [receipt] : [] }
  const lease = committed ? { session: scope.successor, generation: scope.nextGeneration,
    recoveryId: scope.recoveryId, expiresAt } : { session, generation, expiresAt: expired }
  return { lease, approval, checkpoint }
}

function recoveryObservation(scope, source, identity, latest, original, registered) {
  const inventory = original.kind === 'remove' ? source.removal.observed.inventory : preparation().inventory
  scope.inventoryDigest = digest(inventory.items)
  const observed = { repository, commonDir, operationId: scope.operationId, identity, registration: identity, unique: true,
    repositoryBinding: { ...source.repositoryBinding }, head: source.head, branch, root: target.root,
    managedHistory: source.managedHistory,
    current: { stage: source.stage, assignmentId: original.kind === 'merge' ? source.assignmentId : null,
      creationId: scope.creationId, operationId: scope.operationId,
      reservationId: original.reservationId, delivered: false, taskLease: null },
    frozen: true, sequence: latest.sequence, registrationDigest: latest.digest, now, window: { ...window },
    request: { recoveryId: scope.recoveryId, session: scope.successor, generation: scope.nextGeneration,
      key: null, approvalId: scope.approvalId }, exclusiveRecoveryId: scope.recoveryId, inventory,
    inventoryDigest: scope.inventoryDigest, git: source.git, activeIntentCount: registered ? 0 : 1, results: [], events: [],
    disk: original.kind !== 'remove', gitListed: original.kind !== 'remove', bound: true, stepVerified: true }
  if (original.kind === 'merge') addMergeEvidence(observed, original)
  return observed
}

function addMergeEvidence(observed, original) {
  const binding = JSON.parse(original.binding)
  const remote = { ...binding.target, pr: original.pr, head, state: 'MERGED', mergedAt: now, commit }
  observed.remote = { view: { ...remote }, rest: { ...remote }, commit, complete: true, shallow: false,
    parents: [baseSha, head], localParents: [baseSha, head], chain: [commit, baseSha], tip: commit }
  Object.assign(observed, reviewEvidence(original))
  observed.openGates = []
}

function addResult(observed, record) {
  const fields = { operationId: record.operationId, taskId, intentDigest: record.intentDigest, recoveryId: record.recoveryId }
  const kind = record.original.kind
  const stage = { merge: 'done', remove: 'removed', create: 'preparation_recorded' }[kind]
  const from = observed.current.stage
  Object.assign(observed.current, { stage, assignmentId: null })
  const result = { ...fields, stage, creationId: record.creationId, eventSeq: 22, head: observed.head }
  const event = { ...fields, seq: 22, type: stage, from, to: stage, creationId: record.creationId }
  if (kind === 'merge') {
    Object.assign(result, { commit, submissionSeq: 2, pr: 17 })
    event.commit = commit
    observed.releasedAssignmentId = observed.submission.assignmentId
    observed.assignmentReleased = true
    observed.taskLeaseReleased = true
  }
  observed.results.push(result)
  observed.events.push(event)
  record.resultDigest = digest([result, event])
  observed.verification = { index: 0, gateList: 0, intentAbsent: true, otherIntentsUnchanged: true,
    gatesUnchanged: true, confirmed: true }
}

test('only proven ordinary and managed origins can identify takeover', () => {
  for (const mode of ['ordinary', 'managed']) {
    const facts = recovery('pending', mode)
    const { value } = evaluate(checkRecovery, facts)
    assert.equal(value.action, 'takeover')
    assert.equal(value.mode, mode)
    assert.equal(value.originalGeneration, generation)
    assert.equal(value.sequence, 8)
  }
  for (const change of [
    (f) => { delete f.ownership.source },
    (f) => { f.ownership.history.allPlans = false },
    (f) => { f.ownership.history.anchor.sequence -= 1 },
    (f) => { f.ownership.history.origin.registrationDigest = digest('other') },
    (f) => { f.ownership.source.mode = 'ordinary' },
    (f) => { f.observed.registration = null },
    (f) => { f.observed.identity = { ...f.observed.identity, inode: 3 } },
  ]) {
    const facts = recovery('pending', 'managed')
    change(facts)
    reject(checkRecovery, facts, 'ownership', 'ownership_unverified')
  }
})

test('the original key blocks replay, omission, replacement and reuse before ownership checks', () => {
  for (const key of [null, 'K', 'other']) {
    const facts = recovery()
    facts.intent = mergeIntent('K')
    facts.observed.request.key = key
    delete facts.ownership
    reject(checkRecovery, facts, 'key', 'cross_generation_key')
  }
  const facts = recovery()
  facts.observed.request.key = 'new'
  reject(checkRecovery, facts, 'key', 'cross_generation_key')
  facts.intent.binding = 'legacy'
  reject(checkRecovery, facts, 'intent', 'binding_invalid')
})

test('each durable phase identifies only its own next action, including a lost receipt after registration', () => {
  for (const [stage, action] of Object.entries({ pending: 'takeover', committed: 'confirm', confirmed: 'continue',
    registered: 'confirm', complete: 'complete' })) {
    const facts = recovery(stage)
    const { value } = evaluate(checkRecovery, facts)
    assert.deepEqual(value, { action, stage, mode: 'ordinary', recoveryId: 'recovery', originalGeneration: generation,
      sequence: 8, resultDigest: facts.checkpoint.record.resultDigest })
    assert.equal(Object.hasOwn(value, 'authorized'), false)
  }
})

test('consumed approval, a competing recovery, expired lease and a second generation cannot advance', () => {
  const consumed = recovery()
  consumed.approval.consumed = true
  reject(checkRecovery, consumed, 'approval', 'recovery_mismatch')
  for (const [field, change] of [
    ['approval', (f) => { f.checkpoint.receipts = [] }],
    ['approval', (f) => { f.approval.expiresAt = now }],
    ['checkpoint', (f) => { f.observed.request.recoveryId = 'competitor' }],
    ['checkpoint', (f) => { f.checkpoint.independent.sequence += 1 }],
    ['lease', (f) => { f.lease.generation += 1 }],
    ['lease', (f) => { f.lease.expiresAt = now }],
    ['window', (f) => { f.observed.window.childrenStopped = false }],
    ['request.key', (f) => { delete f.observed.request.key }],
  ]) {
    const facts = recovery('confirmed')
    change(facts)
    reject(checkRecovery, facts, field, 'recovery_mismatch')
  }
})

test('a missing active intent requires an archived record, unique result and matching event', () => {
  for (const [field, change] of [
    ['checkpoint.record', (f) => { delete f.checkpoint.record }],
    ['intent', (f) => { f.intent = f.checkpoint.record.original }],
    ['result', (f) => { f.observed.events = [] }],
    ['result', (f) => { f.observed.results.push(f.observed.results[0]) }],
    ['result', (f) => { f.observed.events[0].seq += 1 }],
    ['verification', (f) => { f.observed.verification.index = 1 }],
  ]) {
    const facts = recovery('complete')
    change(facts)
    reject(checkRecovery, facts, field, 'recovery_mismatch')
  }
  const pending = recovery()
  pending.intent = null
  reject(checkRecovery, pending, 'intent', 'recovery_mismatch')
})

test('merge evidence requires matching local and remote facts, with REST fallback for an invalid first SHA', () => {
  const fallback = recovery()
  fallback.observed.remote.view.commit = null
  fallback.checkpoint.record.sceneDigest = digest({ identity: null, git: fallback.observed.git,
    inventoryDigest: fallback.observed.inventoryDigest, head, remote: fallback.observed.remote, disk: true, gitListed: true })
  fallback.checkpoint.independent.sceneDigest = fallback.checkpoint.record.sceneDigest
  assert.equal(evaluate(checkRecovery, fallback).value.action, 'takeover')
  for (const change of [
    (f) => { f.observed.remote.rest.commit = baseSha },
    (f) => { f.observed.remote.view.commit = null; f.observed.remote.rest.commit = null },
    (f) => { f.observed.remote.rest.mergedAt = expired },
    (f) => { f.observed.remote.view.pr += 1 },
    (f) => { f.observed.remote.localParents.reverse() },
    (f) => { f.observed.remote.chain.push(commit) },
    (f) => { f.observed.remote.parents.reverse() },
    (f) => { f.observed.remote.chain = [baseSha] },
    (f) => { f.observed.remote.shallow = true },
    (f) => { f.observed.submission.seq += 1 },
    (f) => { f.observed.openGates.push('open') },
  ]) {
    const facts = recovery()
    change(facts)
    reject(checkRecovery, facts, 'observed', 'recovery_mismatch')
  }
})

test('create requires an existing binding and remove needs both disk and Git absence', () => {
  for (const kind of ['create', 'remove']) {
    const facts = recovery('confirmed', 'managed', kind)
    assert.equal(evaluate(checkRecovery, facts).value.action, 'continue')
    if (kind === 'create') facts.observed.bound = false
    else facts.observed.gitListed = true
    reject(checkRecovery, facts, 'observed', 'recovery_mismatch')
  }
})

test('local repository and remote identity must agree even when both readings agree', () => {
  const facts = recovery()
  facts.ownership.repositoryBinding = { repository, commonDir, root: target.root, host: 'github.com', repoId: 12, repo: 'demo/example' }
  reject(checkRecovery, facts, 'ownership', 'ownership_unverified')
})

test('a registered operation cannot retain its pre-registration state', () => {
  for (const kind of ['merge', 'create', 'remove']) {
    const facts = recovery('complete', 'managed', kind)
    assert.equal(evaluate(checkRecovery, facts).value.action, 'complete')
    facts.observed.current.stage = facts.ownership.source.stage
    reject(checkRecovery, facts, 'observed', 'recovery_mismatch')
  }
  const stale = recovery('registered')
  stale.observed.current.assignmentId = 'assignment'
  reject(checkRecovery, stale, 'observed', 'recovery_mismatch')
})

test('registered and complete merges require an explicit null Task lease', () => {
  for (const stage of ['registered', 'complete']) {
    const facts = recovery(stage, 'managed', 'merge')
    facts.observed.current.taskLease = { session: 'old', generation: 3 }
    reject(checkRecovery, facts, 'observed', 'recovery_mismatch')
    delete facts.observed.current.taskLease
    reject(checkRecovery, facts, 'observed', 'recovery_mismatch')
  }
})

test('submission, local verdict and remote marker carry independent evidence', () => {
  for (const change of [
    (f) => { f.observed.localReview.verdict = 'needs_revision' },
    (f) => { f.observed.localReview.reviewedAt = now },
    (f) => { f.observed.marker.submittedAt = now },
    (f) => { f.observed.submission.assignmentId = 'other' },
    (f) => { f.observed.submission.submittedAt = expired },
  ]) {
    const facts = recovery()
    change(facts)
    reject(checkRecovery, facts, 'observed', 'recovery_mismatch')
  }
})

test('ordinary checkout needs the verified root and the original repository mapping', () => {
  const facts = recovery()
  facts.ownership.repositoryBinding = { ...facts.ownership.repositoryBinding, root: '/other' }
  reject(checkRecovery, facts, 'ownership', 'ownership_unverified')
  const foreign = recovery()
  foreign.ownership.repositoryBinding.repoId = 12
  foreign.observed.repositoryBinding.repoId = 12
  foreign.ownership.history.origin.digest = digest(foreign.ownership.source)
  reject(checkRecovery, foreign, 'ownership', 'ownership_unverified')
})

test('creation needs its original reservation and removal needs a consumed grant', () => {
  const create = recovery('confirmed', 'managed', 'create')
  delete create.ownership.source.reservation
  reject(checkRecovery, create, 'ownership', 'ownership_unverified')
  const remove = recovery('confirmed', 'managed', 'remove')
  delete remove.ownership.source.removal
  reject(checkRecovery, remove, 'ownership', 'ownership_unverified')
})

test('recovery refuses a wrong creation start, assigned reservation or substituted deletion evidence', () => {
  for (const [kind, change] of [
    ['create', (f) => { f.intent.head = head }],
    ['create', (f) => { f.ownership.source.reservation.assignmentId = 'assigned' }],
    ['remove', (f) => { f.ownership.source.removal.approval.consumed = false }],
    ['remove', (f) => { f.ownership.source.removal.receipt.creationId = 'replacement' }],
    ['remove', (f) => { f.ownership.source.removal.receipt.operationId = 'delete-D2' }],
    ['remove', (f) => { f.ownership.source.removal.request.operationId = 'delete-D2' }],
    ['remove', (f) => { f.ownership.source.removal.approval.operationId = 'delete-D2' }],
    ['remove', (f) => { f.ownership.source.removal.receipt.creationOperationId = 'other' }],
    ['remove', (f) => { f.ownership.source.removal.observed.inventory.items[0].current = digest('changed') }],
  ]) {
    const facts = recovery('confirmed', 'managed', kind)
    const { source, history } = facts.ownership
    change(facts)
    source.intentDigest = digest(facts.intent)
    history.origin.digest = digest(source)
    reject(checkRecovery, facts, 'ownership', 'ownership_unverified')
  }
})

test('inventory rejects unrelated writes and disguised ignored files', () => {
  const prepared = preparation()
  prepared.inventory.items.push(item('outside.png', 'screenshots'))
  reject(checkPreparation, prepared, 'inventory')
  const removed = removal()
  removed.observed.inventory.items[1].path = 'outside.png'
  removed.approval.inventoryDigest = digest(removed.observed.inventory.items)
  reject(checkRemoval, removed, 'inventory')
})

test('successful preparation cannot carry contradictory step errors', () => {
  const facts = preparation()
  facts.result.steps.dependencies.error = { code: 'missing' }
  reject(checkPreparation, facts, 'dependencies')
})

test('registered recovery requires both durable records, even after a lost response', () => {
  for (const side of ['record', 'independent']) {
    const missing = recovery('registered')
    delete missing.checkpoint[side]
    reject(checkRecovery, missing, side === 'record' ? 'checkpoint.record' : 'checkpoint', 'recovery_mismatch')
    const stale = recovery('registered')
    stale.checkpoint[side].stage = 'confirmed'
    reject(checkRecovery, stale, side === 'record' ? 'intent' : 'checkpoint', 'recovery_mismatch')
  }
})
