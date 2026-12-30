import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { verifyManagedEvidence } from '../../tools/plan/managed-evidence.mjs'
import { bindingFor, digest } from '../../tools/plan/merge-binding.mjs'
import { canonicalJson, compareCodePoints, snapshotChecksum, finishChecksum } from '../../tools/plan/snapshot.mjs'

const protocol = 'pt-managed-evidence/v3'
const repository = 'example'
const main = '/fixture'
const commonDir = main + '/.git'
const planKey = 'PT'
const taskId = 'PT-4'
const storeId = 'store'
const operationId = 'operation'
const recoveryId = 'recovery'
const projectId = 'example'
const branch = 'task/PT-4-example'
const baseSha = 'b'.repeat(40)
const head = 'a'.repeat(40)
const commit = 'c'.repeat(40)
const root = main + '/.dsh-cowork/wt/PT-4'
const target = { planKey, taskId, branch, number: '4', ref: 'refs/heads/' + branch,
  planRef: 'refs/remotes/origin/plan/PT-example', baseSha, main, relativePath: '.dsh-cowork/wt/PT-4', root }
const session = 'old'
const generation = 3
const phaseNames = ['takeover', 'registration', 'closure']
const at = n => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString()
const hash = text => createHash('sha256').update(text).digest('hex')
const bytes = value => Buffer.from(canonicalJson(value))
const record = (kind, id, data) => ({ id, kind, data, digest: digest({ protocol, kind, value: { id, data } }) })
const encode = ({ pack, trusted }) => [bytes(pack), bytes(trusted)]
const clone = structuredClone
const window = { exclusive: true, complete: true, writersStopped: true, childrenStopped: true,
  ancestorsOutside: true, processesStopped: true }
const lease = { session, generation, recoveryId: null, acquiredAt: at(0), expiresAt: at(6), releasedAt: null }
const nextLease = { session: 'next', generation: 4, recoveryId, acquiredAt: at(8), expiresAt: at(30), releasedAt: null }
const assignment = { assignmentId: 'assigned', taskId, releasedAt: null }
const taskLease = { ...lease, session: 'worker' }
const remoteTarget = { host: 'github.com', repoId: 11, repo: 'demo/example', base: 'plan/PT-example', branch }
const remoteRead = { ...remoteTarget, pr: 17, head, state: 'MERGED', mergedAt: at(5), commit }
const remote = { view: remoteRead, rest: remoteRead, complete: true, shallow: false, commit,
  parents: [baseSha, head], localParents: [baseSha, head], chain: [commit, baseSha], tip: commit }
const review = { markerVersion: 'v2', verdict: 'pass', headSha: head, baseSha, diffSha: digest('diff'),
  reviewer: 'reviewer', model: 'model' }
const submission = { taskId, seq: 2, head, assignmentId: assignment.assignmentId, submittedAt: at(1) }
const localReview = { taskId, seq: 2, verdict: 'pass', reviewedAt: at(2) }
const marker = { submittedAt: at(3), review }
const inventory = { complete: true, includesIgnored: true, items: [] }
const identity = { repository, commonDir, planKey, taskId, branch, root, baseSha, operationId: 'create-C',
  creationId: 'created', gitDir: commonDir + '/worktrees/PT-4', device: 1, inode: 42,
  stage: 'merge_ready', assignmentId: 'assigned' }

function task(key, dependsOn = []) {
  return { key, dependsOn, title: 'Task ' + key, brief: 'Check the task', scope: [], outOfScope: [],
    dimension: 'structure', acceptance: ['done'], sensitivity: 'low', resources: [], approval: null, finish: null }
}

function plan(tasks, key = planKey) {
  const doc = { schemaVersion: 1, key, title: 'Plan', goal: 'Verify recovery',
    source: { kind: 'itsaplan', project: projectId, initiativeId: 2, documentId: 9, documentVersion: 3, exportedAt: at(0) },
    approval: null, tasks }
  doc.checksum = snapshotChecksum(doc)
  const document = canonicalJson(doc)
  const ref = { repository, commonDir, planKey: key, storeId: key === planKey ? storeId : 'idle', schemaVersion: 1,
    documentVersion: 3, snapshotSequence: 7, capturedAt: at(0), checksum: doc.checksum, documentDigest: hash(document) }
  return { ref, document }
}

function mergeIntent(key) {
  const request = { command: 'merge', key: planKey, taskId, pr: 17, planSession: session, planGeneration: generation }
  const original = { kind: 'merge', intent_id: operationId, idempotency_key: key, task_id: taskId, pr: 17, head,
    plan_session: session, review_marker: canonicalJson(review), review_submitted_at: at(3), started_at: at(4) }
  original.binding = bindingFor(original, { request, requestHash: digest(request), target: remoteTarget, seq: 2, key,
    intentId: operationId, ...marker })
  return original
}

function removal() {
  const registration = { ...identity, stage: 'terminal' }
  const observed = { identity: registration, unique: true, head, now: at(5), sequence: 7, window, inventory,
    authority: { session, generation }, git: { linked: true, clean: true, locked: false, detached: false,
      submodules: false, sparse: false, hiddenIndex: false, inProgress: false },
    leases: [], assignments: [], intents: [], operations: [], initialization: null,
    merge: { head, commit, planKey, taskId, branch, creationId: identity.creationId, onPlanHistory: true } }
  const request = { repository, planKey, taskId, creationId: identity.creationId, root, operationId }
  const approval = { ...registration, ...request, creationOperationId: registration.operationId, id: 'delete-approval',
    purpose: 'remove_terminal', session, generation, head, sequence: 7, inventoryDigest: digest([]), expiresAt: at(20), consumed: true }
  const receipt = { operationId, creationId: identity.creationId, creationOperationId: registration.operationId,
    approvalId: approval.id, approvalDigest: digest(approval), inventoryDigest: digest([]), head, consumedAt: observed.now }
  return { approval, request, registration, observed, receipt }
}

function sourceRow(kind, id, git, key) {
  if (kind === 'merge') return mergeIntent(key)
  const fields = { kind, operationId, key, generation, session, planKey, taskId, branch, head: git.head, creationId: id.creationId }
  if (kind === 'create') return { ...fields, reservationId: 'reserved' }
  return { ...fields, approvalId: 'delete-approval', inventoryDigest: digest([]) }
}

function reservationFor(id) {
  return { id: 'reserved', creationId: id.creationId, operationId, session, generation, taskId, root, baseSha,
    assignmentId: null, delivered: false, taskLease: null }
}

function creationFields(id) {
  if (id === null) return { creationId: null, creationOperationId: null }
  return { creationId: id.creationId, creationOperationId: id.operationId }
}

function origin({ kind = 'merge', managed = false, key = null }) {
  const create = kind === 'create'
  const mode = managed || kind !== 'merge' ? 'managed' : 'ordinary'
  const stage = { merge: 'merge_ready', create: 'bound', remove: 'deleting' }[kind]
  const assignmentId = create ? null : assignment.assignmentId
  const id = mode === 'ordinary' ? null : { ...identity, stage, assignmentId }
  if (create) id.operationId = operationId
  const git = { complete: true, unique: true, root, branch, head: create ? baseSha : head }
  const repositoryBinding = { repository, commonDir, main, root, branch, head: git.head,
    host: remoteTarget.host, repoId: remoteTarget.repoId, repo: remoteTarget.repo }
  const original = sourceRow(kind, id, git, key)
  const history = { sequence: 7, previousDigest: digest('previous'), registrationDigest: digest('registration') }
  const source = { ...id, repository, commonDir, planKey, taskId, branch, root, head: git.head, ...creationFields(id), operationId, session, generation, intentDigest: digest(original),
    mode, origin: mode, frozen: true, stage, assignmentId, managedHistory: mode === 'managed', git, identity: id,
    repositoryBinding, ...history, reviewDigest: reviewHash(kind),
    reservation: create ? reservationFor(id) : null, removal: kind === 'remove' ? removal() : null }
  return clone({ mode, source, repositoryBinding, target, original, history })
}

function reviewHash(kind) {
  return kind === 'merge' ? digest([submission, localReview, marker]) : null
}

function authority({ source, mode, original }, previous) {
  return { id: 'approval', repository, commonDir, creationId: source.creationId, root, mode, operationId, session,
    generation, planKey, taskId, branch, head: source.head, purpose: 'recover_' + original.kind, recoveryId,
    successor: 'next', nextGeneration: 4, intentDigest: source.intentDigest, previousSequence: previous.sequence,
    sequence: 8, approvalId: 'approval', repositoryDigest: digest(source.repositoryBinding), sourceDigest: digest(source),
    inventoryDigest: digest([]), issuedAt: at(7), expiresAt: at(30), action: 'register_' + original.kind }
}

const terminal = { merge: 'done', create: 'preparation_recorded', remove: 'removed' }

function sceneLease(options, committed, generation) {
  if (committed) return { ...nextLease, generation }
  return options.oldLease ?? lease
}

function scene(op, observedAt, registered, committed, options) {
  const { source, original } = op.origin
  const active = op.kind === 'merge' && !registered
  const assigned = active ? { assignment, assignmentId: 'assigned', taskLease } : { assignment: null, assignmentId: null, taskLease: null }
  const stage = registered ? terminal[op.kind] : source.stage
  const request = { recoveryId, session: 'next', generation: options.nextGeneration ?? 4, key: null, approvalId: 'approval' }
  if (options.request) Object.assign(request, options.request)
  const current = { stage, assignmentId: assigned.assignmentId, creationId: source.creationId, operationId,
    reservationId: original.reservationId ?? null, delivered: false, taskLease: assigned.taskLease,
    request, frozen: true, bound: true, stepVerified: true }
  return clone({ observedAt, identity: source.identity, git: source.git, inventory, head: source.head,
    remote: op.kind === 'merge' ? options.remote ?? remote : null, disk: op.kind !== 'remove', gitListed: op.kind !== 'remove', current,
    assignment: assigned.assignment, lease: sceneLease(options, committed, request.generation), window })
}

function initialState(op, doc, approval) {
  const { checksum } = doc.ref
  const state = { registrations: [], intents: [], leases: [], assignments: [], submissions: [], reviews: [],
    merges: [], events: [], approvals: [], receipts: [], gates: [], recoveries: [], taskStates: [], closures: [],
    eventHead: record('eventHead', 'events_head', { seq: 0, hash: '0'.repeat(64) }),
    snapshotMeta: record('snapshotMeta', 'snapshot_meta', { plan_key: doc.ref.planKey, snapshot_checksum: checksum,
      snapshot_content_digest: checksum }) }
  for (const t of JSON.parse(doc.document).tasks) {
    const status = t.key === taskId ? 'merge_ready' : t.key === 'PT-7' ? 'running' : 'pending'
    state.taskStates.push(record('taskStates', t.key, { taskId: t.key, status }))
  }
  state.taskStates.sort((a,b) => a.id.localeCompare(b.id))
  if (!op) return state
  const { source } = op.origin
  state.leases.push(record('leases', 'plan', lease))
  state.intents.push(record('intents', operationId, { origin: op.origin }))
  state.approvals.push(record('approvals', approval.id, { authority: approval, consumed: false }))
  if (source.identity) state.registrations.push(record('registrations', taskId, { identity: source.identity, reserved: !!source.reservation }))
  if (op.kind === 'merge') {
    state.assignments.push(record('assignments', 'assigned', assignment))
    state.leases.push(record('leases', 'task:' + taskId, taskLease))
    state.submissions.push(record('submissions', taskId + ':2', submission))
    state.reviews.push(record('reviews', taskId + ':2', localReview))
  }
  return clone(state)
}

function stateHash(state) {
  const value = Object.fromEntries(Object.entries(state).map(([key, list]) => [key, [list].flat().map(({ id, kind, data }) => ({ id, kind, data }))]))
  return digest({ protocol, kind: 'state', value })
}

function store(doc, state) {
  const identity = { planKey: doc.ref.planKey, storeId: doc.ref.storeId, path: '/stores/' + doc.ref.planKey, schemaVersion: 7 }
  return { identity, state, commits: [] }
}

function confirmed(sequence, inventory, candidate, confirmedAt) {
  const inventoryDigest = digest(inventory)
  const digestValue = digest([repository, commonDir, sequence, candidate ?? inventoryDigest, confirmedAt])
  return { sequence, inventoryDigest, confirmedAt, digest: digestValue }
}

function start(options) {
  const { kind = 'merge', tasks = [task('PT-6', [taskId]), task('PT-5', [taskId]), task(taskId), task('PT-8')]} = options
  const doc = plan(tasks)
  if (options.history) {
    doc.ref.snapshotSequence = 6
    doc.ref.capturedAt = at(1)
  }
  const idle = plan([task('QA-1')], 'QA')
  const op = { kind, planKey, taskId, operationId, recoveryId, origin: origin(options),
    takeover: null, registration: null, closure: null, verification: null, live: null }
  const approval = authority(op.origin, { sequence: 7 })
  approval.nextGeneration = options.nextGeneration ?? 4
  const stores = [store(doc, initialState(op, doc, approval)), store(idle, initialState(null, idle))]
  if (options.oldLease) replace(stores[0].state, 'leases', 'plan', options.oldLease)
  options.setup?.(stores, op)
  const inventory = stores.map(({ identity, state }, i) => ({ ...identity, lastSequence: 7, lastCommitDigest: null,
    stateDigest: stateHash(state), snapshotRef: [doc, idle][i].ref }))
  const first = confirmed(7, inventory, null, at(7))
  const chain = [{ sequence: 7, digest: first.digest, confirmedAt: at(7), inventory }]
  const pack = { protocol, repository, commonDir, inventory, chain, stores, operations: [op], planSnapshots: [idle, doc],
    pending: null, proposal: null, reviewReadings: null }
  const trusted = { protocol, repository, commonDir, sourceId: 'synthetic-independent-v1', checkedAt: at(18), confirmed: first,
    pending: null, inventoryDigest: first.inventoryDigest, snapshotRefs: [idle.ref, doc.ref], verifiedReadings: null }
  if (options.history) {
    const old = plan(options.oldTasks ?? [task(taskId)])
    old.ref.snapshotSequence = 5
    pack.planSnapshots.splice(1, 0, old)
    trusted.snapshotRefs.splice(1, 0, old.ref)
  }
  if (options.other) pack.operations.push(options.other)
  return { pack, trusted, op, approval, snapshotRef: doc.ref }
}

function replace(state, kind, id, data) {
  const list = state[kind].filter(r => r.id !== id)
  if (data) list.push(record(kind, id, data))
  state[kind] = list.sort((a,b) => compareCodePoints(a.id, b.id))
}

function changes(before, after) {
  const result = []
  for (const collection of Object.keys(before).sort()) {
    const old = [before[collection]].flat()
    const next = [after[collection]].flat()
    const ids = new Set([...old, ...next].map(r => r.id))
    for (const id of [...ids].sort()) {
      const a = old.find(r => r.id === id) ?? null
      const b = next.find(r => r.id === id) ?? null
      if (canonicalJson(a) !== canonicalJson(b)) result.push({ collection, id, before: a, after: b })
    }
  }
  return result
}

function mergeEvents(state, stage, options) {
  const fields = { at: stage.observedAt, actor: 'plugin', projectId }
  const status = (taskId, from, to, cause, note) => ({ ...fields, type: 'task.status_changed',
    payload: { taskId, from, to, cause, note } })
  const events = [status(taskId, 'merge_ready', 'done', 'merged', commit),
    { ...fields, type: 'assignment.released', payload: { assignmentId: 'assigned', reason: 'done' } }]
  for (const key of options.ready ?? ['PT-6','PT-5','PT-8']) events.push(status(key, 'pending','ready','deps_met',null))
  if (options.noRelease) events.splice(1, 1)
  let previous = state.eventHead.data.hash
  for (const event of events) {
    const seq = state.events.length + 1
    const envelope = { seq, ...event }
    previous = hash(previous + canonicalJson(envelope))
    const data = { ...envelope, hash: previous }
    stage.events.push(data)
    state.events.push(record('events', String(seq), data))
    if (event.type === 'task.status_changed') replace(state, 'taskStates', event.payload.taskId,
      { taskId: event.payload.taskId, status: event.payload.to })
  }
  state.eventHead = record('eventHead', 'events_head', { seq: state.events.length, hash: previous })
}

function register(state, op, stage, options) {
  const { source, original } = op.origin
  const fields = { taskId, recoveryId, operationId, intentDigest: source.intentDigest, creationId: source.creationId }
  const result = { ...fields, stage: stage.scene.current.stage, head: source.head, eventSeq: null,
    commit: null, pr: null, submissionSeq: null }
  stage.result = result
  state.intents = state.intents.filter(r => r.id !== operationId)
  if (op.kind !== 'merge') {
    replace(state, 'registrations', taskId, { identity: { ...source.identity, stage: result.stage, assignmentId: null }, reserved: false })
    return null
  }
  const eventSeq = state.eventHead.data.seq + 1
  mergeEvents(state, stage, options)
  const releasedAt = stage.observedAt
  replace(state, 'leases', 'task:' + taskId, { ...taskLease, releasedAt })
  replace(state, 'assignments', 'assigned', { ...assignment, releasedAt })
  const merged = { task_id: taskId, submission_seq: 2, pr: 17, head, merge_commit: commit,
    merged_at: releasedAt, merged_event_seq: eventSeq }
  const { checksum, ...data } = JSON.parse(original.binding)
  merged.binding = bindingFor(merged, { ...data, mergedAt: remoteRead.mergedAt })
  replace(state, 'merges', taskId, { ...merged, command: null })
  Object.assign(result, { eventSeq, commit, pr: 17, submissionSeq: 2 })
  if (options.stateOnly) replace(state, 'taskStates', 'PT-8', { taskId: 'PT-8', status: 'pending' })
  return digest([result, { ...fields, type: 'done', from: 'merge_ready', to: 'done', commit, seq: eventSeq }])
}

function recordScene(index, observation) {
  const { identity, git, head, disk, gitListed, remote } = observation
  return index ? digest(observation) : digest({ identity, git, head, disk, gitListed, remote, inventoryDigest: digest([]) })
}

function consumption(approval, options, link) {
  return { recoveryId, operationId, approvalId: approval.id, approvalDigest: digest(approval),
    intentDigest: approval.intentDigest, generation: options.receiptGeneration ?? approval.nextGeneration,
    sequence: 8, consumedAt: at(8), marker: { ...link, sequence: 8, phase: 'takeover' } }
}

function propose(f, index, options) {
  const { op, pack, trusted, approval, snapshotRef } = f
  const before = pack.stores[0].state
  const state = clone(before)
  const phase = phaseNames[index]
  const sequence = 8 + index
  const observedAt = at([8,10,15][index])
  const link = { repository, sequence, recoveryId, phase }
  const receipt = consumption(approval, options, link)
  const observation = scene(op, observedAt, index > 0, index > 0, options)
  const stage = { marker: link, observedAt, scene: observation, authority: approval, receipt, snapshotRef,
    intent: index === 2 ? null : op.origin.original, result: null, events: [] }
  let projectionDigest = null
  if (index === 0) {
    replace(state, 'approvals', approval.id, { authority: approval, consumed: true })
    replace(state, 'leases', 'plan', { ...nextLease, generation: approval.nextGeneration })
    replace(state, 'receipts', recoveryId, receipt)
    if (op.kind === 'create') replace(state, 'registrations', taskId, { identity: op.origin.source.identity, reserved: false })
  }
  if (index === 1) projectionDigest = register(state, op, stage, options)
  const verificationDigest = index === 2 ? digest(op.verification) : null
  if (index === 2) replace(state, 'closures', recoveryId, { recoveryId, operationId, verificationDigest, marker: link })
  replace(state, 'recoveries', recoveryId, { recoveryId, operationId, phase, sequence, intentDigest: approval.intentDigest,
    stageDigest: digest(stage), origin: op.origin, result: stage.result, projectionDigest })
  const common = { repository, storeId, planKey, taskId, operationId, recoveryId, phase, sequence, snapshotRef,
    previousSequence: sequence - 1, previousDigest: trusted.confirmed.digest }
  const proposal = { ...common, proposedAt: observedAt, stageRecord: stage, changes: changes(before, state) }
  const sceneDigest = recordScene(index, observation)
  const m = { ...common, commonDir, intentDigest: approval.intentDigest, authorityDigest: digest(approval),
    receiptDigest: digest(receipt), sceneDigest, resultDigest: stage.result && digest(stage.result),
    eventDigest: index === 1 ? digest(stage.events) : null, verificationDigest, stateDigest: stateHash(state), proposalDigest: digest(proposal) }
  const candidateInventory = clone(pack.inventory)
  Object.assign(candidateInventory[0], { lastSequence: sequence, lastCommitDigest: digest(m), stateDigest: m.stateDigest })
  const candidateDigest = digest([trusted.confirmed.digest, sequence, digest(m), digest(candidateInventory)])
  const pending = { marker: m, proposalDigest: digest(proposal), candidateInventory, candidateDigest }
  return { pending, proposal, state }
}

function commitStage(f, index, status, options) {
  const { pack, op, trusted } = f
  const { pending, proposal, state } = propose(f, index, options)
  const { marker, candidateInventory, candidateDigest } = pending
  if (status !== 'confirmed') pack.pending = trusted.pending = pending
  if (status === 'uncommitted') {
    pack.proposal = proposal
    return
  }
  pack.inventory = candidateInventory
  op[phaseNames[index]] = proposal.stageRecord
  pack.stores[0].state = state
  pack.stores[0].commits.push({ marker, commitDigest: candidateDigest, appliedProposal: proposal })
  if (status === 'unconfirmed') return
  const point = confirmed(marker.sequence, candidateInventory, candidateDigest, at([9,11,16][index]))
  pack.chain.push({ ...point, inventory: candidateInventory, marker,
    previousSequence: marker.previousSequence, previousDigest: marker.previousDigest })
  trusted.confirmed = point
  trusted.inventoryDigest = point.inventoryDigest
}

function readback({ pack, trusted, op, snapshotRef, approval }, options) {
  const { confirmed } = trusted
  const { result, events, receipt } = op.registration
  const { path, stateDigest } = pack.inventory[0]
  const roundId = options.roundId ?? 'round-1'
  const qualification = { recoveryId, successor: 'next', generation: 4, lease: nextLease, frozen: true,
    authorityDigest: digest(approval), receiptDigest: digest(receipt), confirmed, snapshotRef }
  const qualificationDigest = digest(qualification)
  const common = { recoveryId, operationId, roundId, snapshotRef, qualificationDigest }
  const capture = (command, ordinal, result, observedAt) => {
    const stdout = JSON.stringify(result, null, 2) + '\n'
    const stdoutDigest = hash(stdout)
    const binding = { ...common, repository, commonDir, planKey, storeId, path, sequence: 9, confirmedDigest: confirmed.digest,
      stateDigest, command, ordinal, observedAt, stdoutDigest, exitCode: 0 }
    return { stdout, stdoutDigest, binding, exitCode: 0 }
  }
  const gates = pack.stores[0].state.gates.map(r => r.data)
  const gateList = capture('gate.list', 1, { command: 'gate.list', key: planKey, ok: true, database: 'present', gates }, at(12))
  const issues = options.issues ?? []
  const index = capture('index', 2, { ok: true, key: planKey, issues }, at(13))
  const checkedAt = at(14)
  const verification = { ...common, confirmed, storeId, qualification, resultDigest: digest(result), eventDigest: digest(events),
    gateList, index, checkedAt }
  verification.qualification.lease = clone(nextLease)
  options.reading?.(verification)
  if (options.rebind) {
    verification.qualificationDigest = digest(verification.qualification)
    common.qualificationDigest = verification.qualificationDigest
    for (const r of [index, gateList]) {
      r.stdoutDigest = r.binding.stdoutDigest = hash(r.stdout)
      r.binding.qualificationDigest = common.qualificationDigest
    }
  }
  const evidence = r => digest([r.stdoutDigest, r.exitCode, r.binding])
  op.verification = pack.reviewReadings = verification
  trusted.verifiedReadings = { ...common, sequence: 9, confirmedDigest: confirmed.digest, checkedAt,
    gateDigest: evidence(gateList), indexDigest: evidence(index) }
}

function fixture(options = {}) {
  const f = start(options)
  const { pack, trusted, op } = f
  const { phase = 2, status = 'confirmed' } = options
  for (let i = 0; i <= phase; i++) {
    if (i === 2) readback(f, options)
    commitStage(f, i, i === phase ? status : 'confirmed', options)
  }
  if (phase === 1 && status === 'confirmed' && options.read) readback(f, options)
  if (op.closure && status === 'confirmed') pack.reviewReadings = trusted.verifiedReadings = null
  op.live = scene(op, trusted.checkedAt, !!op.registration, !!op.takeover, options)
  return clone(f)
}

function verify(f) {
  const inputs = encode(f)
  const original = inputs.map(input => hash(input))
  const result = verifyManagedEvidence(...inputs)
  assert.deepEqual(inputs.map(input => hash(input)), original)
  return result
}

function success(f) {
  const { issues, summaries } = verify(f)
  assert.deepEqual(issues, [])
  assert.equal(summaries.length, 1)
  return summaries[0]
}

function rejects(f, code) {
  const { issues, summaries } = verify(f)
  assert.equal(summaries.length, 0)
  assert.ok(issues.length)
  if (code) assert.equal(issues[0].code, code)
}

test('each interruption has one diagnosis from the external point and the actual store', () => {
  for (const [phase, name] of phaseNames.entries()) {
    for (const status of ['uncommitted', 'unconfirmed', 'confirmed']) {
      const f = fixture({ phase, status })
      const summary = success(f)
      assert.equal(summary.phase, name)
      assert.equal(summary.status, status)
      assert.equal(summary.confirmed.sequence, phase + (status === 'confirmed' ? 8 : 7))
      assert.equal(summary.blocked, phase !== 2 || status !== 'confirmed')
    }
  }
})

test('managed merge, creation and removal keep distinct provenance and terminal states', () => {
  for (const kind of ['merge', 'create', 'remove']) {
    const f = fixture({ kind, managed: true })
    assert.equal(success(f).blocked, false)
    assert.equal(f.op.registration.result.stage, terminal[kind])
    if (kind !== 'merge') assert.deepEqual(f.op.registration.events, [])
    if (kind === 'remove') assert.notEqual(f.op.origin.source.creationOperationId, operationId)
  }
})

test('the same task states yield different ready sets under two acyclic plans', () => {
  for (const includeC of [false, true]) {
    const tasks = [task(taskId), task('PT-5', includeC ? [taskId, 'PT-6'] : [taskId]),
      task('PT-6', ['PT-7']), task('PT-7')]
    const ready = includeC ? [] : ['PT-5']
    const f = fixture({ tasks, ready })
    success(f)
    assert.equal(f.op.registration.events.length, 2 + ready.length)
  }
  const tasks = [task(taskId), task('PT-5', [taskId, 'PT-6']), task('PT-6', ['PT-5'])]
  rejects(fixture({ tasks, ready: [] }), 'invalid_snapshot')
})

test('even a recommitted wrong event set or state is rejected before projection', () => {
  const tasks = [task('PT-6', [taskId]), task('PT-5', [taskId]), task(taskId), task('PT-8'), task('PT-9', ['PT-5'])]
  const mutations = [{ ready: ['PT-6','PT-8'] }, { ready: ['PT-6','PT-5'] },
    { ready: ['PT-5','PT-6','PT-8'] }, { ready: ['PT-6','PT-5','PT-8','PT-9'] },
    { noRelease: true }, { stateOnly: true }]
  for (const status of ['uncommitted','unconfirmed','confirmed']) {
    for (const mutation of mutations) {
      const f = fixture({ ...mutation, tasks, phase: 1, status })
      rejects(f, mutation.stateOnly ? 'changes' : 'event_mismatch')
    }
  }
})

test('independent confirmation fixes the complete inventory, chain and version', () => {
  for (const mutate of [
    f => { f.trusted.sourceId = 'pack' },
    f => { f.trusted.confirmed.sequence++ },
    f => { f.trusted.confirmed.digest = digest('other') },
    f => { f.pack.repository = 'other' },
    f => { f.pack.stores.pop() },
    f => { f.pack.inventory.pop() },
    f => { f.pack.chain.splice(1,1) },
    f => { f.pack.chain[2].previousDigest = digest('other') },
    f => { f.pack.stores[1].commits.push(f.pack.stores[0].commits[0]) },
    f => { f.pack.stores[0].commits.pop() },
    f => { f.pack.planSnapshots.pop() },
    f => { f.trusted.snapshotRefs.pop() },
    f => { f.pack.planSnapshots[1].ref.documentVersion-- },
    f => { f.pack.planSnapshots[1].ref.storeId = 'idle' },
    f => { f.pack.stores[0].state.eventHead.data.seq-- },
    f => { f.pack.stores[0].state.taskStates.pop() },
    f => { f.pack.stores[0].state.receipts.push(f.pack.stores[0].state.receipts[0]) },
  ]) {
    const f = fixture()
    mutate(f)
    rejects(f)
  }
  const f = fixture()
  const doc = JSON.parse(f.pack.planSnapshots[1].document)
  const finish = { at: at(6), by: 'agent', headSha: head }
  doc.tasks[0].finish = { ...finish, checksum: finishChecksum(planKey, doc.tasks[0].key, finish) }
  assert.equal(snapshotChecksum(doc), doc.checksum)
  f.pack.planSnapshots[1].document = canonicalJson(doc)
  rejects(f)
})

test('proposed and archived changes cannot substitute for one another', () => {
  for (const phase of [0,1,2]) {
    const options = { phase, status: 'uncommitted' }
    for (const mutate of [
      f => { f.pack.proposal = null },
      f => { f.pack.proposal.changes.pop() },
      f => { f.pack.proposal.changes.push(f.pack.proposal.changes[0]) },
      f => { f.pack.proposal.stageRecord.receipt.consumedAt = at(1) },
      f => { f.pack.proposal.storeId = 'idle' },
      f => { f.pack.stores[0].state.intents = phase === 2 ? [record('intents', operationId, { origin: f.op.origin })] : [] },
      f => { f.trusted.pending = null },
      f => { f.pack.pending.marker.recoveryId = 'other' },
    ]) {
      const f = fixture(options)
      mutate(f)
      rejects(f)
    }
    const f = fixture({ phase, status: 'unconfirmed' })
    f.pack.proposal = f.pack.stores[0].commits.at(-1).appliedProposal
    rejects(f)
  }
})

test('the first review needs no old receipt and binds both actual outputs to the same window', () => {
  const options = { phase: 1, read: true }
  success(fixture({ phase: 1 }))
  success(fixture(options))
  for (const reading of [
    v => { v.gateList.binding.observedAt = at(10) },
    v => { v.index.binding.observedAt = at(11) },
    v => { v.index.binding.observedAt = at(19) },
    v => { v.gateList.binding.roundId = 'another' },
    v => { v.index.binding.recoveryId = 'another' },
    v => { v.index.binding.stateDigest = digest('other') },
    v => { v.gateList.binding.sequence = 8 },
    v => { v.index.binding.storeId = 'idle' },
    v => { v.gateList.binding.snapshotRef = plan([task('QA-1')], 'QA').ref },
    v => { v.qualification.lease.expiresAt = at(13) },
    v => { v.qualificationDigest = digest('other') },
    v => { v.index.exitCode = 1 },
    v => { v.index.stdout = v.index.stdout.replace('PT','QA') },
    v => { v.gateList.stdout = v.gateList.stdout.replace('present','missing') },
  ]) {
    rejects(fixture({ ...options, reading }))
  }
  const f = fixture(options)
  f.trusted.verifiedReadings.indexDigest = digest('other')
  rejects(f)
})

test('historical authorization cannot renew a live lease or authorize a keyed recovery', () => {
  for (const phase of [0,1,2]) {
    const f = fixture({ phase })
    f.trusted.checkedAt = f.op.live.observedAt = at(40)
    if (phase === 2) success(f)
    else rejects(f)
  }
  for (const request of [{ key: 'K', session }, { key: 'K' }, { key: null }, { key: 'another' }]) {
    rejects(fixture({ phase: 0, key: 'K', request }), 'cross_generation_key')
  }
  for (const phase of [1,2]) {
    const f = fixture({ phase })
    f.op.live.current.taskLease = taskLease
    rejects(f)
    delete f.op.live.current.taskLease
    rejects(f)
  }
})

test('raw JSON rejects ambiguous encoding, duplicate keys, unsafe numbers and excessive nesting', () => {
  const [pack, trusted] = encode(fixture())
  const cases = ['{"a":{"x":1,"\\u0078":2}}', '{"x":-0}', '{"x":1e0}', '{"x":0.1}', '{"x":9007199254740992}',
    '{"x":"\\ud800"}', '{"x":1,}', '[] extra', '[1,]', '\ufeff{}', '['.repeat(17) + ']'.repeat(17),
    JSON.stringify(Array(4097).fill(0)), JSON.stringify({ a: 'a'.repeat(4097) }), '{"x":01}']
  for (const raw of [...cases.map(s => Buffer.from(s)), Buffer.from([0xff]), new Uint8Array(2 * 1024 * 1024 + 1)]) {
    const { issues, summaries } = verifyManagedEvidence(raw, trusted)
    assert.equal(issues.length, 1)
    assert.deepEqual(summaries, [])
  }
  assert.equal(verifyManagedEvidence(pack, undefined).issues[0].path, 'trusted')
  assert.equal(verifyManagedEvidence(pack, new Uint8Array(128 * 1024 + 1)).issues[0].path, 'trusted')
})

function check(a, b, path, code) {
  assert.deepEqual(verifyManagedEvidence(a, b), {
    issues: [{ path, code }], summaries: [],
  })
}

test('structure reports the first field in input order and accepts exact limits', () => {
  const { pack, trusted } = fixture()
  check(bytes({ ...pack, protocol: false, chain: null }), null, 'snapshot.chain', 'array')
  check(bytes(pack), bytes({ ...trusted, protocol: false, checkedAt: null }), 'trusted.checkedAt', 'scalar')
  const values = [
    { ['k'.repeat(96)]: '界'.repeat(1365) + 'a' },
    Object.fromEntries(Array.from({ length: 64 }, (_, i) => ['k' + i, i])),
    Array(4096).fill(0), '['.repeat(15) + '0' + ']'.repeat(15),
    [...Array(7).fill(Array(4096).fill(0)), Array(4087).fill(0)],
  ]
  for (const v of values) {
    const raw = typeof v === 'string' ? Buffer.from(v) : bytes(v)
    check(raw, null, 'snapshot', Array.isArray(v) || typeof v === 'string' ? 'object' : 'fields')
  }
  for (const binding of ['x'.repeat(65536), 'x'.repeat(65537)]) {
    check(bytes({ binding }), null, 'snapshot', binding.length === 65536 ? 'fields' : 'invalid_text')
  }
})

test('byte and inventory limits include their upper bounds', () => {
  const { pack, trusted } = fixture()
  for (const size of [128 * 1024, 2 * 1024 * 1024]) {
    const count = size / 4096
    const exact = bytes([...Array(count - 1).fill('x'.repeat(4093)), 'x'.repeat(4092)])
    assert.equal(exact.length, size)
    const ref = count === 32
    check(ref ? bytes(pack) : exact, ref ? exact : null, ref ? 'trusted' : 'snapshot', 'object')
  }
  const initial = fixture({ phase: 0 }).pack
  for (const [key, limit] of [['stores', 64], ['chain', 256]]) {
    const list = Array(limit).fill(key === 'stores' ? initial.stores[1] : initial.chain[0])
    const result = verifyManagedEvidence(bytes({ ...initial, [key]: list }), bytes(trusted))
    assert.equal(result.issues[0].path, key === 'stores' ? 'stores' : 'chain.sequence')
    check(bytes({ ...initial, [key]: [...list, list[0]] }), bytes(trusted), 'snapshot', 'capacity')
  }
})

test('takeover rejects invalid generations and receipts even when the candidate is independently committed', () => {
  for (const status of ['unconfirmed', 'uncommitted', 'confirmed']) {
    for (const wrong of [{ nextGeneration: 5 }, { nextGeneration: 3 }, { receiptGeneration: 5 },
      { oldLease: { ...lease, session: 'other' } }, { oldLease: { ...lease, generation: 2 } }]) {
      const f = fixture({ phase: 0, status, ...wrong })
      assert.equal(f.trusted.pending?.candidateDigest, f.pack.pending?.candidateDigest)
      rejects(f, wrong.nextGeneration ? 'generation' : undefined)
    }
  }
})

test('independently anchored registrations cannot occupy a different store or alias an existing checkout', () => {
  for (const [storeIndex, id, data] of [
    [1, 'QA-1', { ...identity, taskId: 'QA-1', planKey: 'QA' }],
    [1, taskId, identity],
    [0, 'PT4', { ...identity, taskId: 'PT4', branch: 'task/PT-4-other' }],
    [0, taskId, identity],
  ]) {
    const setup = stores => replace(stores[storeIndex].state, 'registrations', id, { identity: data, reserved: false })
    rejects(fixture({ setup }))
  }
})

test('orphaned history and copies of a valid intent in another store fail even at an anchored origin', () => {
  const setup = ([{ state }, idle]) => {
    idle.state.intents.push(state.intents[0])
  }
  rejects(fixture({ setup }))
  const { pack } = fixture()
  for (const kind of ['receipts', 'recoveries', 'closures']) {
    const orphan = ([, idle]) => idle.state[kind].push(pack.stores[0].state[kind][0])
    rejects(fixture({ setup: orphan }))
  }
})

test('REST supplies a missing or invalid first commit only with matching identity and ordered parents', () => {
  const { commit: omitted, ...withoutCommit } = remoteRead
  assert.equal(omitted, commit)
  success(fixture({ remote: { ...remote, view: withoutCommit } }))
  for (const missing of [null, 'invalid', '0'.repeat(40)]) {
    const view = { ...remoteRead, commit: missing }
    success(fixture({ remote: { ...remote, view } }))
  }
  const view = { ...remoteRead, commit: null }
  for (const changed of [
    { view, rest: view }, { view: { ...view, commit: baseSha } }, { view: { ...view, pr: 18 } },
    { view: { ...view, mergedAt: at(4) } }, { view, localParents: [head, baseSha] },
    { view, parents: [head, baseSha], localParents: [head, baseSha] },
  ]) rejects(fixture({ remote: { ...remote, ...changed } }))
})

test('the active assignment requires the same task lease in the scene and store', () => {
  for (const residual of [null, { ...taskLease, session: 'other' }]) {
    const f = fixture({ phase: 0 })
    f.op.live.current.taskLease = residual
    rejects(f)
  }
})

test('recomputed reading commitments still require valid timing, qualification and actual stdout', () => {
  for (const reading of [
    v => { v.gateList.binding.observedAt = at(10) },
    v => { v.index.binding.observedAt = at(11) },
    v => { v.qualification.lease.expiresAt = at(13) },
    v => { v.gateList.stdout = v.gateList.stdout.replace('present', 'missing') },
    v => { v.index.stdout = v.index.stdout.replace('PT', 'QA') },
  ]) rejects(fixture({ phase: 1, read: true, rebind: true, reading }))
})

test('a prior version stays distinct from the active snapshot and scope requires path evidence', () => {
  const f = fixture({ history: true })
  success(f)
  f.trusted.snapshotRefs.splice(1, 1)
  rejects(f)
  const tasks = [task(taskId), task('PT-5'), task('PT-6'), task('PT-8')]
  tasks[0].scope = ['missing/path/']
  rejects(fixture({ tasks }), 'invalid_snapshot')
  tasks[0].scope = ['file.txt']
  rejects(fixture({ tasks, ready: ['PT-5','PT-6','PT-8'] }), 'invalid_snapshot')
  for (const path of ['missing/path/', 'file.txt']) {
    const oldTasks = [{ ...task(taskId), scope: [path] }]
    assert.deepEqual(verify(fixture({ history: true, oldTasks })), {
      issues: [{ path: 'document', code: 'invalid_snapshot' }], summaries: [],
    })
  }
})

test('a failed review can be replaced as a pair without registering again', () => {
  const f = fixture({ phase: 1, read: true, rebind: true, reading: v => { v.index.stdout = v.index.stdout.replace('PT','QA') } })
  rejects(f)
  const before = digest(f.pack.stores)
  readback(f, { roundId: 'round-2' })
  success(f)
  assert.equal(digest(f.pack.stores), before)
})

function unrelated() {
  const id = 'PT-5'
  const branch = 'task/PT-5-other'
  const root = main + '/.dsh-cowork/wt/PT-5'
  const op = fixture({ phase: 0 }).op
  const { source, original, target, repositoryBinding } = op.origin
  const binding = JSON.parse(original.binding)
  const request = { ...binding.request, taskId: id, pr: 18 }
  Object.assign(original, { task_id: id, intent_id: 'other', pr: 18 })
  original.binding = bindingFor(original, { request, requestHash: digest(request), target: { ...binding.target, branch },
    seq: 2, key: null, intentId: 'other', ...marker })
  Object.assign(op, { taskId: id, operationId: 'other', recoveryId: null, takeover: null })
  Object.assign(target, { taskId: id, branch, root, number: '5', relativePath: '.dsh-cowork/wt/PT-5', ref: 'refs/heads/' + branch })
  Object.assign(repositoryBinding, { branch, root })
  Object.assign(source, { branch, root, taskId: id, operationId: 'other', assignmentId: 'other-assignment',
    intentDigest: digest(original), git: { ...source.git, branch, root }, repositoryBinding })
  const otherAssignment = { assignmentId: source.assignmentId, taskId: id, releasedAt: null }
  const otherCommit = 'd'.repeat(40)
  const read = { ...remoteRead, branch, pr: 18, commit: otherCommit }
  Object.assign(op.live, { git: source.git, assignment: otherAssignment, remote: { ...remote,
    view: read, rest: { ...read }, commit: otherCommit, tip: otherCommit, chain: [otherCommit, baseSha] } })
  Object.assign(op.live.current, { operationId: 'other', assignmentId: source.assignmentId, request: null })
  return op
}

function withOther(change = () => {}, kind = 'merge') {
  const other = unrelated()
  const gate = { gateId: 'G1', taskId: 'PT-5', question: 'Proceed?', options: ['yes', 'no'], openedBy: 'agent',
    openedAt: at(1), answer: 'yes', answeredBy: 'owner', answeredAt: at(2), open: false }
  const issues = [{ severity: 'warning', code: 'merge_in_progress', path: 'merge_intents:PT-5',
    message: 'task PT-5 has a pending merge intent; rerun merge to finish' }]
  const setup = ([{ state }]) => {
    const submitted = { ...submission, taskId: 'PT-5', assignmentId: 'other-assignment' }
    const reviewed = { ...localReview, taskId: 'PT-5' }
    other.origin.source.reviewDigest = digest([submitted, reviewed, marker])
    replace(state, 'submissions', 'PT-5:2', submitted)
    replace(state, 'reviews', 'PT-5:2', reviewed)
    replace(state, 'gates', 'G1', gate)
    replace(state, 'intents', 'other', { origin: other.origin })
    replace(state, 'assignments', 'other-assignment', other.live.assignment)
    replace(state, 'leases', 'task:PT-5', taskLease)
    replace(state, 'taskStates', 'PT-5', { taskId: 'PT-5', status: 'merge_ready' })
    change(state, other)
  }
  return fixture({ other, setup, issues, kind, ready: ['PT-6', 'PT-8'] })
}

test('unrelated intent warnings and answered gates survive registration and diagnostics sort by task', () => {
  const f = withOther()
  const result = verifyManagedEvidence(...encode(f))
  assert.deepEqual(result.issues, [])
  assert.deepEqual(result.summaries.map(s => s.blocked), [false, true])
  for (const op of f.pack.operations) op.live.current.taskLease = { ...taskLease, session: 'unexpected' }
  f.pack.operations.reverse()
  assert.deepEqual(verifyManagedEvidence(...encode(f)).issues.map(i => i.taskId), [taskId, 'PT-5'])
})

test('the full inventory rejects a copied merge even when both stores are independently anchored', () => {
  const merge = fixture().pack.stores[0].state.merges[0]
  rejects(fixture({ setup: ([, idle]) => idle.state.merges.push(merge) }))
})

test('historical merges require the latest passing review, binding and exactly one done event', async t => {
  const history = fixture().pack.stores[0].state
  const other = unrelated()
  const id = other.taskId
  const setup = ([{ state }]) => {
    const { checksum, ...binding } = JSON.parse(other.origin.original.binding)
    const { command, ...row } = history.merges[0].data
    const merge = { ...row, task_id: id, pr: 18, merge_commit: baseSha }
    const result = { ok: true, command: 'merge', key: planKey, taskId: id, pr: 18, head, mergeCommit: baseSha,
      submissionSeq: 2, mergedAt: merge.merged_at, status: 'done' }
    merge.binding = bindingFor(merge, { ...binding, key: 'historical', mergedAt: at(5) })
    merge.command = { key: 'historical', request: binding.request, requestHash: binding.requestHash, result }
    replace(state, 'merges', id, merge)
    replace(state, 'submissions', id + ':2', { ...submission, taskId: id, assignmentId: 'other-assignment' })
    replace(state, 'reviews', id + ':2', { ...localReview, taskId: id })
    const { hash: previous, ...event } = history.events[0].data
    event.payload = { ...event.payload, taskId: id, note: baseSha }
    const hashValue = hash('0'.repeat(64) + canonicalJson(event))
    state.events.push(record('events', '1', { ...event, hash: hashValue }))
    state.eventHead = record('eventHead', 'events_head', { seq: 1, hash: hashValue })
    replace(state, 'taskStates', id, { taskId: id, status: 'done' })
  }
  assert.equal(success(fixture({ setup, ready: ['PT-6', 'PT-8'] })).blocked, false)
  for (const [name, path, change] of [
    ['missing review', 'reviews', state => replace(state, 'reviews', id + ':2', null)],
    ['conflict', 'review', state => replace(state, 'reviews', 'alias', { ...localReview, taskId: id, verdict: 'needs_revision' })],
    ['rejected review', 'review', state => replace(state, 'reviews', id + ':2', { ...localReview, taskId: id, verdict: 'needs_revision' })],
    ['wrong sequence', 'review', state => replace(state, 'reviews', id + ':2', { ...localReview, taskId: id, seq: 1 })],
    ['newer submission', 'submissions', state => replace(state, 'submissions', id + ':3', { ...submission, taskId: id, seq: 3 })],
    ['wrong head', 'submission', state => replace(state, 'submissions', id + ':2', { ...submission, taskId: id, head: baseSha })],
    ['review before submission', 'review.time', state => replace(state, 'reviews', id + ':2', { ...localReview, taskId: id, reviewedAt: at(0) })],
    ['review after marker', 'review.time', state => replace(state, 'reviews', id + ':2', { ...localReview, taskId: id, reviewedAt: at(4) })],
    ['wrong event', 'event', state => replace(state, 'events', '1', { ...state.events[0].data, at: at(4) })],
  ]) {
    await t.test(name, () => {
      const f = fixture({ ready: ['PT-6', 'PT-8'], setup: stores => {
        setup(stores)
        change(stores[0].state)
      } })
      assert.deepEqual(verify(f), { issues: [{ path, code: 'mismatch' }], summaries: [] })
    })
  }
  rejects(fixture({ setup: stores => {
    setup(stores)
    const state = stores[0].state
    const merge = state.merges[0].data
    merge.command.result.mergeCommit = commit
    replace(state, 'merges', id, merge)
  } }))
  for (const kind of ['submissions', 'merges']) {
    rejects(fixture({ phase: 0, setup: stores => {
      setup(stores)
      replace(stores[0].state, kind, kind === 'merges' ? id : id + ':2', null)
    } }))
  }
})

test('open gates block only the affected intent and duplicate parents cannot prove a merge', async t => {
  const open = taskId => state => replace(state, 'gates', 'G1', {
    ...state.gates[0].data, taskId, open: true, answer: null, answeredBy: null, answeredAt: null,
  })
  await t.test('unrelated gate', () => {
    const valid = verify(withOther(open('PT-8'), 'create'))
    assert.deepEqual(valid.issues, [])
    assert.deepEqual(valid.summaries.map(s => [s.taskId, s.blocked]), [[taskId, false], ['PT-5', true]])
  })
  const duplicate = (_, op) => {
    const remote = op.live.remote
    remote.parents = remote.localParents = [head, head]
    remote.chain = [remote.commit, head]
  }
  for (const [name, path, change] of [
    ['task gate', 'openGates', open('PT-5')],
    ['plan gate', 'openGates', open(null)],
    ['duplicate parents', 'parents', duplicate],
  ]) {
    await t.test(name, () => {
      const { issues, summaries } = verify(withOther(change, 'create'))
      const blocked = { planKey, taskId: 'PT-5', operationId: 'other', phase: 'intent', path, code: 'mismatch' }
      assert.deepEqual(issues, [blocked])
      assert.deepEqual(summaries.map(s => [s.taskId, s.blocked]), [[taskId, false]])
    })
  }
})

test('row keys bind every submission and review, including idle stores', () => {
  for (const [kind, row, path] of [['submissions', submission, 'submission'], ['reviews', localReview, 'review']]) {
    const alias = state => replace(state, kind, 'alias', { ...row, taskId: 'PT-5',
      ...(kind === 'reviews' ? { verdict: 'needs_revision' } : {}) })
    const orphan = fixture({ setup: ([, idle]) => replace(idle.state, kind, 'wrong', { ...row, taskId: 'QA-1' }) })
    for (const f of [withOther(alias), orphan]) {
      assert.deepEqual(verify(f), { issues: [{ path, code: 'mismatch' }], summaries: [] })
    }
  }
})

test('intent creation uses the original lease even after expiry', () => {
  const create = n => withOther((state, op) => {
    const { original, source } = op.origin
    const { checksum, ...binding } = JSON.parse(original.binding)
    original.started_at = at(n)
    original.binding = bindingFor(original, binding)
    source.intentDigest = digest(original)
    replace(state, 'intents', 'other', { origin: op.origin })
  })
  const valid = verify(create(3))
  assert.deepEqual(valid.issues, [])
  assert.deepEqual(valid.summaries.map(s => s.blocked), [false, true])
  for (const [n, path] of [[2, 'started_at'], [19, 'started_at'], [6, 'lease'], [7, 'lease']]) {
    const { issues, summaries } = verify(create(n))
    assert.deepEqual(issues, [{ planKey, taskId: 'PT-5', operationId: 'other', phase: 'intent', path, code: 'mismatch' }])
    assert.deepEqual(summaries.map(s => s.taskId), [taskId])
  }
})

test('gate answers and options remain consistent after recommitment', () => {
  for (const fields of [{ options: [] }, { options: [' ', 'no'] }, { answer: 'other' },
    { answer: null }, { answeredBy: null }, { answeredAt: null }, { open: true, answeredBy: null, answeredAt: null }]) {
    rejects(withOther(state => replace(state, 'gates', 'G1', { ...state.gates[0].data, ...fields })))
  }
})

test('active intent and gate checks survive recomputation of all commitments', () => {
  for (const change of [
    (_, op) => { op.origin.source.git.complete = op.live.git.complete = false },
    (_, op) => { op.origin.repositoryBinding.head = baseSha },
    (_, op) => { op.origin.source.stage = op.live.current.stage = 'running' },
    (state, op) => {
      const { original, source } = op.origin
      const { checksum, ...binding } = JSON.parse(original.binding)
      original.head = binding.review.headSha = baseSha
      original.review_marker = canonicalJson(binding.review)
      original.binding = bindingFor(original, binding)
      source.intentDigest = digest(original)
    },
    state => replace(state, 'submissions', 'PT-5:3', { ...submission, taskId: 'PT-5', seq: 3 }),
    state => replace(state, 'submissions', 'PT-5:2', null),
    state => replace(state, 'reviews', 'PT-5:2', null),
    (_, op) => {
      const { original, source } = op.origin
      const { checksum, ...binding } = JSON.parse(original.binding)
      original.plan_session = binding.request.planSession = 'wrong'
      binding.requestHash = digest(binding.request)
      original.binding = bindingFor(original, binding)
      source.intentDigest = digest(original)
    },
    (_, op) => {
      for (const read of [op.live.remote.view, op.live.remote.rest]) read.pr = 19
    },
    ...[['yes'], ['yes', 'yes']].map(options => state => {
      replace(state, 'gates', 'G1', { ...state.gates[0].data, options })
    }),
  ]) {
    const { issues, summaries } = verifyManagedEvidence(...encode(withOther(change)))
    assert.ok(issues.length)
    assert.ok(!summaries.some(s => s.taskId === 'PT-5'))
  }
})
