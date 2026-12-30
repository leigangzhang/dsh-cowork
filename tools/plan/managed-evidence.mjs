import { createHash } from 'node:crypto'
import { bindingFor, digest, readBinding } from './merge-binding.mjs'
import { canonicalJson, compareCodePoints, validateSnapshot } from './snapshot.mjs'
import { checkRecovery, resolveTarget } from './worktree.mjs'

import { Invalid, check, parseInputs, isTaskKey, sha, protocol, phases, collections, singles, operation } from './managed-evidence-input.mjs'

const statuses = 'pending ready reserved dispatched running reported in_review merge_ready done blocked suspect replanning cancelled'.split(' ')
const rawHash = value => createHash('sha256').update(value).digest('hex')
const same = (a, b) => canonicalJson(a) === canonicalJson(b)
const pick = (obj, keys) => Object.fromEntries(keys.split(' ').map(k => [k, obj[k]]))
const tagged = (kind, value) => digest({ protocol, kind, value })
const kinds = collections.concat(singles).sort(compareCodePoints)

function equal(a, b, path, code) {
  check(same(a, b), path, code)
}

const match = (v, fields, path) => equal(v, { ...v, ...fields }, path)

function ordered(values, key, path) {
  const ids = values.map(key)
  check(ids.every((id,i) => !i || compareCodePoints(ids[i-1], id) < 0), path, 'order_or_duplicate')
}

const unique = (values, key, path) => check(new Set(values.map(key)).size === values.length, path, 'duplicate')

const repoKeys = 'repository commonDir'
const holderOf = lease => pick(lease, 'session generation')
const opKeys = 'planKey taskId operationId'
const row = (kind, id, data) => ({ id, kind, data, digest: tagged(kind, { id, data }) })
const rows = (state, kind) => [].concat(state[kind])
const byId = r => r.id
const byStore = (list, id) => list.find(r => r.storeId === id)
const dataOf = r => r.data
const findRow = (list, id) => list.find(r => r.id === id) ?? null
const dataAt = (state, kind, id) => findRow(state[kind], id)?.data ?? null
const planLease = state => dataAt(state, 'leases', 'plan')

function stateDigest(state) {
  const entries = kinds.map(k => [k, rows(state, k).map(r => pick(r, 'id kind data'))])
  return tagged('state', Object.fromEntries(entries))
}

function setRow(state, kind, id, data) {
  if (singles.includes(kind)) {
    state[kind] = row(kind, id, data)
    return
  }
  const list = state[kind].filter(r => r.id !== id)
  if (data !== null) list.push(row(kind, id, data))
  state[kind] = list.sort((a, b) => kind === 'events' ? a.data.seq - b.data.seq : compareCodePoints(a.id, b.id))
}

function verifyDocument({ ref, document }, { anchor, documents }, first) {
  const entry = byStore(first.inventory, ref.storeId)
  const plan = documents.get(ref)
  // v3 has no path evidence.
  check(validateSnapshot(plan, { expectedKey: entry.planKey }).ok &&
    plan.tasks.every(t => !t.scope.length && isTaskKey(t.key)), 'document', 'invalid_snapshot')
  match(ref, { ...pick(anchor, repoKeys), ...pick(entry, 'planKey storeId'), schemaVersion: 1,
    documentVersion: plan.source.documentVersion, checksum: plan.checksum, documentDigest: rawHash(document) }, 'snapshotRef')
  check(ref.capturedAt <= first.confirmedAt && ref.snapshotSequence <= entry.lastSequence, 'snapshotRef')
}

function inventoryOf(ctx) {
  const { pack, anchor, documents } = ctx
  const [first] = pack.chain
  check(first && !first.marker && pack.stores.length, 'chain')
  const { inventory } = first
  ordered(inventory, r => r.planKey, 'inventory')
  for (const k of ['storeId', 'path']) unique(inventory, r => r[k], k)
  equal(pack.planSnapshots.map(d => d.ref), anchor.snapshotRefs, 'planSnapshots')
  equal(pack.stores.map(s => s.identity), inventory.map(r => pick(r, 'planKey storeId path schemaVersion')), 'stores')
  ordered(anchor.snapshotRefs, r => r.storeId + '\0' + String(r.snapshotSequence).padStart(16, '0'), 'snapshotRefs')
  for (const doc of pack.planSnapshots) {
    verifyDocument(doc, ctx, first)
    documents.set(doc.ref.storeId, doc.ref)
  }
  for (const e of inventory) {
    check(e.schemaVersion === 7 && !e.lastCommitDigest && e.lastSequence === first.sequence, 'inventory')
    const ref = documents.get(e.storeId)
    equal(ref, e.snapshotRef, 'snapshotRef')
    documents.set(e.storeId, documents.get(ref))
  }
}

function eventHead(events, projectId) {
  let hash = '0'.repeat(64)
  for (const [index, { data, id }] of events.entries()) {
    const { hash: current, ...event } = data
    check(event.seq === index + 1 && id === String(event.seq) && event.projectId === projectId, 'events')
    hash = rawHash(hash + canonicalJson(event))
    check(hash === current, 'events.hash')
  }
  return { seq: events.length, hash }
}

function bound(row) {
  const binding = readBinding(row)
  check(['v1', 'v2'].includes(binding?.review.markerVersion), 'binding')
  return binding
}

function checkMerge(state, key, { id, data: { command, ...m } }) {
  const binding = bound(m)
  const { request, seq, mergedAt } = binding
  const { head, merge_commit: commit, merged_at: at } = m
  check(request.key === key && m.task_id === id && head !== commit, 'binding')
  orderedTimes([mergedAt, at])
  if (request.command === 'merge.register') match(request, { target: binding.target, seq, head }, 'request')
  equal(command, binding.key ? { ...pick(binding, 'key request requestHash'), result: {
    ok: true, ...pick(request, 'key command taskId pr'), head, mergeCommit: commit,
    submissionSeq: seq, mergedAt: at, status: 'done' } } : null, 'command')
  checkPass(reviewRows(state, id, binding, 'submission'), id, head, mergedAt)
  const event = state.events[m.merged_event_seq - 1]?.data
  check(event && event.at === at, 'event')
  equal(event.payload, { taskId: id, from: 'merge_ready', to: 'done', cause: 'merged', note: commit }, 'event')
  check(dataAt(state, 'taskStates', id)?.status === 'done', 'task')
}

function checkGate({ id, data: g }, tasks) {
  check(g.options.length >= 2, 'options')
  unique(g.options, x => x, 'options')
  check(id === g.gateId && /^G[1-9]\d*$/u.test(id), 'gateId')
  check(!g.taskId || tasks.has(g.taskId), 'taskId')
  check([g.answer, g.answeredBy, g.answeredAt].every(v => !!v !== g.open), 'answer')
  check(g.open || g.options.includes(g.answer), 'answer')
}

function subjectKey({ taskId, seq }) {
  return taskId + ':' + seq
}

function checkSubjects(state) {
  for (const [kind, path] of [['submissions', 'submission'], ['reviews', 'review']]) {
    for (const { id, data } of state[kind]) check(id === subjectKey(data), path)
  }
}

function checkState(state, entry, plan) {
  for (const kind of kinds) {
    const list = rows(state, kind)
    if (kind !== 'events') ordered(list, byId, kind)
    for (const r of list) equal(r, row(kind, r.id, r.data), kind, 'row_digest')
  }
  checkSubjects(state)
  const { key, checksum } = plan
  const meta = { plan_key: key, snapshot_checksum: checksum, snapshot_content_digest: checksum }
  equal(state.snapshotMeta, row('snapshotMeta', 'snapshot_meta', meta), 'snapshotMeta')
  const tasks = new Set(plan.tasks.map(t => t.key))
  equal(state.taskStates.map(byId), [...tasks].sort(compareCodePoints), 'taskStates')
  for (const { id, data } of state.taskStates) check(id === data.taskId && statuses.includes(data.status), 'taskStates')
  for (const gate of state.gates) checkGate(gate, tasks)
  const done = state.events.filter(({ data }) => data.payload.from === 'merge_ready' && data.payload.to === 'done')
  equal(done.length, state.merges.length, 'events')
  for (const m of state.merges) checkMerge(state, key, m)
  equal(state.eventHead, row('eventHead', 'events_head', eventHead(state.events, plan.source.project)), 'eventHead')
  check(entry.stateDigest === stateDigest(state), 'stateDigest')
}

function point(anchor, sequence, inventory, candidate, confirmedAt) {
  const inventoryDigest = digest(inventory)
  const hash = digest([anchor.repository, anchor.commonDir, sequence, candidate ?? inventoryDigest, confirmedAt])
  return { sequence, inventoryDigest, digest: hash, confirmedAt }
}

function candidate(previous, marker, inventory) {
  const markerDigest = digest(marker)
  const list = inventory.map(r => r.storeId !== marker.storeId ? r : {
    ...r, lastSequence: marker.sequence, lastCommitDigest: markerDigest, stateDigest: marker.stateDigest,
  })
  const candidateDigest = digest([previous.digest, marker.sequence, markerDigest, digest(list)])
  return { marker, proposalDigest: marker.proposalDigest, candidateInventory: list, candidateDigest }
}

function checkChain({ anchor, pack: { chain, pending } }) {
  const [first, ...rest] = chain
  let current = point(anchor, first.sequence, first.inventory, null, first.confirmedAt)
  check(first.digest === current.digest, 'chain.digest')
  const steps = []
  for (const next of rest) {
    const { sequence, confirmedAt, marker } = next
    const previous = current
    check(marker && sequence === previous.sequence + 1 && confirmedAt >= previous.confirmedAt, 'chain.sequence')
    const inventory = chain[steps.length].inventory
    const pending = candidate(previous, marker, inventory)
    const { candidateInventory, candidateDigest } = pending
    current = point(anchor, sequence, candidateInventory, candidateDigest, confirmedAt)
    steps.push({ previous, inventory, pending, confirmedAt, point: current })
    equal(next, { ...current, inventory: candidateInventory, marker,
      previousSequence: previous.sequence, previousDigest: previous.digest }, 'chain')
  }
  equal(anchor.confirmed, current, 'confirmed')
  check(anchor.inventoryDigest === current.inventoryDigest, 'inventoryDigest')
  check(current.confirmedAt <= anchor.checkedAt, 'checkedAt')
  equal(pending, anchor.pending, 'pending')
  if (pending) {
    const { inventory } = chain.at(-1)
    equal(pending, candidate(current, pending.marker, inventory), 'pending')
    steps.push({ previous: current, inventory, pending, confirmedAt: null })
  }
  return steps
}

function diff(before, after) {
  const changes = []
  for (const collection of kinds) {
    const old = rows(before, collection)
    const next = rows(after, collection)
    const ids = new Set(old.concat(next).map(byId))
    for (const id of [...ids].sort(compareCodePoints)) {
      const a = findRow(old, id)
      const b = findRow(next, id)
      if (!same(a, b)) changes.push({ collection, id, before: a, after: b })
    }
  }
  return changes
}

function reverse(state, proposal) {
  const before = structuredClone(state)
  for (const change of proposal.changes) {
    const { collection, id, after } = change
    check(kinds.includes(collection), 'collection')
    equal(findRow(rows(before, collection), id), after, 'after')
    setRow(before, collection, id, change.before?.data ?? null)
  }
  return before
}

function bindCommits({ pack, documents }, steps) {
  const commits = pack.stores.flatMap(({ identity, commits }) => {
    ordered(commits, c => String(c.marker.sequence).padStart(16, '0'), 'commits')
    return commits.map(c => ({ ...c, storeId: identity.storeId }))
  }).sort((a,b) => a.marker.sequence - b.marker.sequence)
  equal(steps.length, commits.length + Number(!!pack.proposal), 'commits')
  const records = steps.map((step, i) => {
    const { marker, candidateDigest } = step.pending
    const c = commits[i]
    check(marker.sequence === step.previous.sequence + 1, 'marker.sequence')
    if (!c) {
      check(!step.confirmedAt, 'proposal', 'missing_commit')
      return { ...step, proposal: pack.proposal, status: 'uncommitted' }
    }
    equal([c.storeId, c.commitDigest, c.marker], [marker.storeId, candidateDigest, marker], 'commits')
    return { ...step, proposal: c.appliedProposal, status: step.confirmedAt ? 'confirmed' : 'unconfirmed' }
  })
  const last = records.at(-1)
  const inventory = last?.status === 'unconfirmed' ? last.pending.candidateInventory : pack.chain.at(-1).inventory
  equal(pack.inventory, inventory, 'inventory')
  const states = new Map(pack.stores.map(s => [s.identity.storeId, s.state]))
  const verify = e => checkState(states.get(e.storeId), e, documents.get(e.storeId))
  inventory.forEach(verify)
  for (const r of records.toReversed()) {
    const { storeId } = r.pending.marker
    const state = states.get(storeId)
    r.after = r.status === 'uncommitted' ? null : state
    r.before = r.after ? reverse(state, r.proposal) : state
    states.set(storeId, r.before)
  }
  checkOwnership(pack, states)
  pack.chain[0].inventory.forEach(verify)
  return { records, initialStates: states }
}

function checkOwnership({ operations, stores }, states) {
  const ids = operations.map(op => op.origin.source.identity).filter(Boolean)
  for (const key of ['creationId', 'operationId', 'gitDir']) unique(ids, id => id[key], key)
  unique(ids, id => id.device + ':' + id.inode, 'inode')
  unique(stores.flatMap(s => s.state.taskStates), r => r.id.replace(/-(?=\d+$)/u, ''), 'taskId')
  unique(stores.flatMap(s => s.state.merges), r => r.data.merge_commit, 'merge_commit')
  for (const { identity } of stores) {
    const state = states.get(identity.storeId)
    const owned = operations.filter(op => op.planKey === identity.planKey)
    equal(state.intents.length, owned.length, 'intents')
    for (const op of owned) {
      equal(dataAt(state, 'intents', op.operationId), { origin: op.origin }, 'intent')
      if (op.kind === 'merge') check(!dataAt(state, 'merges', op.taskId), 'merges')
      if (!op.recoveryId) equal(holderOf(op.origin.source), holderOf(planLease(state)), 'holder')
    }
    const managed = owned.filter(op => op.origin.mode === 'managed')
    equal(state.registrations.length, managed.length, 'registrations')
    for (const op of managed) equal(dataAt(state, 'registrations', op.taskId),
      { identity: op.origin.source.identity, reserved: op.kind === 'create' }, 'registrations')
    check(!state.recoveries.length && !state.closures.length && !state.receipts.length, 'history')
  }
}

function reviewRows(state, taskId, binding, missing = 'reviews') {
  const id = subjectKey({ taskId, seq: binding.seq })
  const submission = dataAt(state, 'submissions', id)
  const localReview = dataAt(state, 'reviews', id)
  check(submission, missing)
  check(localReview, 'reviews')
  check(!state.submissions.some(({ data }) => data.taskId === taskId && data.seq > binding.seq), 'submissions')
  return { submission, localReview, marker: pick(binding, 'submittedAt review'), binding }
}

function mergeRows(state, op) {
  const b = bound(op.origin.original)
  check(b.request.command === 'merge' && b.intentId === op.operationId, 'intent.binding')
  return { ...reviewRows(state, op.taskId, b), openGates: state.gates.filter(r => r.data.open) }
}

function checkPass({ submission: s, localReview: r, marker, binding }, taskId, head, mergedAt, assignmentId = s.assignmentId) {
  orderedTimes([s.submittedAt, r.reviewedAt, marker.submittedAt, mergedAt])
  const subject = { taskId, seq: binding.seq }
  match(s, { ...subject, head, assignmentId }, 'submission')
  match(r, { ...subject, verdict: 'pass' }, 'review')
}

function checkCreation(op, initial, confirmedAt) {
  const { original, source } = op.origin
  const lease = planLease(initial)
  const created = new Date(original.started_at).toISOString()
  check(Date.parse(original.review_submitted_at) <= Date.parse(created) && created <= confirmedAt, 'started_at')
  equal(holderOf(lease), holderOf(source), 'lease.holder')
  check(leaseAt(lease, created), 'lease')
  check(Date.parse(created) <= Date.parse(op.live.remote.view.mergedAt), 'started_at')
}

function checkIntent(state, op) {
  check(!op.recoveryId && !op.verification && !op.live.current.request && !phases.some(k => op[k]), 'operation')
  check(op.kind === 'merge', 'intent')
  const evidence = mergeRows(state, op)
  const { binding: b, openGates, submission, localReview, marker } = evidence
  const { source, target, original } = op.origin
  const { taskId, head, assignmentId, session, generation } = source
  check(original.head === head && source.stage === 'merge_ready' && assignmentId, 'identity')
  match(b.request, { key: op.planKey, taskId, planSession: session, planGeneration: generation }, 'identity')
  equal(b.target, { ...pick(source.repositoryBinding, 'host repoId repo branch'),
    base: target.planRef.slice('refs/remotes/origin/'.length) }, 'target')
  const { view } = op.live.remote
  match(view, { ...b.target, pr: original.pr, head, state: 'MERGED' }, 'remote')
  checkPass(evidence, taskId, head, view.mergedAt, assignmentId)
  check(!openGates.some(({ data }) => !data.taskId || data.taskId === taskId), 'openGates')
  check(source.reviewDigest === digest([submission, localReview, marker]), 'reviewDigest')
  check(dataAt(state, 'taskStates', taskId)?.status === source.stage, 'taskStates')
}

function orderedTimes(times) {
  const stamps = times.map(Date.parse)
  check(stamps.every((t,i) => !i || t >= stamps[i-1]), 'review.time')
}

function checkOrigin(ctx, op, entry) {
  const { source, target, history, mode, original, repositoryBinding } = op.origin
  const others = ctx.pack.operations.filter(o => o !== op).map(o => o.origin.target)
  equal(target, resolveTarget({ ...target, tasks: ctx.documents.get(entry.storeId).tasks,
    planRefs: [{ ref: target.planRef, tip: target.baseSha }],
    conflicts: { complete: true, branches: [], worktrees: others, registrations: others, occupied: [], symlinks: [] } }).value, 'target')
  const repo = pick(ctx.anchor, repoKeys)
  const location = pick(target, 'root branch')
  match(source, { ...history, ...repo, ...location, ...pick(op, opKeys),
    repositoryBinding, mode, origin: mode, frozen: true, managedHistory: mode === 'managed',
    sequence: ctx.pack.chain[0].sequence, intentDigest: digest(original) }, 'source')
  check(original.kind === op.kind && ['ordinary', 'managed'].includes(mode), 'mode')
  equal([!!source.reservation, !!source.removal], [op.kind === 'create', op.kind === 'remove'], 'source')
  if (op.recoveryId) return
  const { head, identity: id } = source
  match(repositoryBinding, { ...repo, ...location, head, main: target.main }, 'mapping')
  equal(source.git, { ...location, head, complete: true, unique: true }, 'git')
  if (mode === 'ordinary') return check(!id && !source.creationId && !source.creationOperationId, 'identity')
  match(id, { ...repo, ...pick(target, 'planKey taskId branch root baseSha'),
    ...pick(source, 'creationId stage assignmentId'), operationId: source.creationOperationId }, 'identity')
}

function checkScene(op, scene, registered, state) {
  const { origin: { source, original }, kind, operationId, taskId } = op
  const { current, remote, assignment } = scene
  match(scene, pick(source, 'identity git head'), 'identity')
  check(Object.values(scene.window).every(Boolean), 'scene.window')
  ordered(scene.inventory.items, item => item.path, 'scene.inventory')
  const terminal = { merge: 'done', create: 'preparation_recorded', remove: 'removed' }
  const assignmentId = !registered && kind === 'merge' ? source.assignmentId : null
  match(current, { stage: registered ? terminal[kind] : source.stage, assignmentId,
    creationId: source.creationId, operationId, reservationId: original.reservationId ?? null,
    delivered: false, frozen: true, bound: true, stepVerified: true }, 'current')
  const present = kind !== 'remove'
  equal([scene.disk, scene.gitListed, !!remote], [present, present, kind === 'merge'], 'disk')
  if (remote) checkRemote(remote, scene.observedAt)
  const lease = current.taskLease
  if (!assignmentId) return check(!assignment && !lease, 'assignment')
  equal(assignment, { assignmentId, taskId, releasedAt: null }, 'assignment')
  equal(assignment, dataAt(state, 'assignments', assignmentId), 'assignment')
  equal(lease, dataAt(state, 'leases', 'task:' + taskId), 'lease')
  check(lease?.releasedAt === null, 'lease')
}

function checkRemote(remote, observedAt) {
  const { view, rest, commit, chain, parents } = remote
  equal({ ...view, commit }, { ...rest, commit }, 'scene.remote')
  const commits = [view.commit, rest.commit].filter(sha)
  check(commits.length && commits.every(c => c === commit), 'commit')
  equal(remote.localParents, parents, 'parents')
  check(remote.complete && !remote.shallow && parents.length === 2 && parents[1] === view.head &&
    parents[0] !== view.head && !parents.includes(commit), 'parents')
  check(chain[0] === remote.tip && chain[chain.indexOf(commit) + 1] === parents[0], 'chain')
  unique(chain, x => x, 'chain')
  check(Date.parse(view.mergedAt) <= Date.parse(observedAt), 'mergedAt')
}

function leaseAt(lease, at) {
  return lease.releasedAt === null && lease.acquiredAt <= at && at < lease.expiresAt
}

function checkAuthority(op, stage, previous) {
  const { scene, authority: a, receipt, observedAt, marker } = stage
  const { kind, origin: { source, original } } = op
  const { id, successor, sequence, nextGeneration, recoveryId } = a
  check((kind === 'merge' ? original.idempotency_key : original.key) === null, 'request.key', 'cross_generation_key')
  check(nextGeneration === source.generation + 1, 'nextGeneration', 'generation')
  match(a, { ...pick(source, 'repository commonDir creationId root mode operationId session generation planKey taskId branch head intentDigest'),
    action: 'register_' + kind, purpose: 'recover_' + kind, recoveryId: op.recoveryId }, 'authority')
  check(a.issuedAt <= observedAt && observedAt < a.expiresAt, 'expiresAt')
  equal(scene.current.request, { recoveryId, session: successor, generation: nextGeneration, key: null, approvalId: id }, 'request')
  const old = scene.lease
  if (marker.phase !== 'takeover') return check(leaseAt(old, observedAt) && old.recoveryId === recoveryId, 'lease')
  equal([a.previousSequence, sequence], [previous.sequence, previous.sequence + 1], 'sequence')
  equal(holderOf(old), holderOf(source), 'lease.holder')
  check(old.releasedAt === null && old.acquiredAt < old.expiresAt && old.expiresAt <= observedAt, 'lease')
  equal(receipt, { recoveryId, operationId: op.operationId, approvalId: id, approvalDigest: digest(a),
    intentDigest: a.intentDigest, generation: nextGeneration, sequence, consumedAt: observedAt, marker }, 'receipt')
}

function takeover(state, op, record) {
  const { scene, authority: a, receipt, observedAt } = record.proposal.stageRecord
  const { recoveryId, taskId, kind, origin } = op
  equal(dataAt(state, 'approvals', a.id), { authority: a, consumed: false }, 'approvals')
  const next = { session: a.successor, generation: a.nextGeneration, recoveryId,
    acquiredAt: observedAt, expiresAt: a.expiresAt, releasedAt: null }
  const evidence = kind === 'merge' ? mergeRows(state, op) : {}
  setRow(state, 'leases', 'plan', next)
  setRow(state, 'approvals', a.id, { authority: a, consumed: true })
  setRow(state, 'receipts', recoveryId, receipt)
  if (kind === 'create') setRow(state, 'registrations', taskId, { identity: scene.identity, reserved: false })

  const { issuedAt, action, ...scope } = a
  const { source, original } = origin
  const consumed = !!record.confirmedAt
  const approval = { ...scope, consumed }
  const latest = pick(record.point ?? record.previous, 'sequence digest')
  const history = { ...pick(source, repoKeys), allPlans: true, complete: true, independent: true, continuous: true,
    origin: { ...origin.history, digest: digest(source) }, latest, anchor: latest }
  const observed = { ...scene, ...source, ...scene.current, registration: scene.identity, unique: true,
    now: observedAt, sequence: latest.sequence, registrationDigest: latest.digest, exclusiveRecoveryId: recoveryId,
    inventoryDigest: scope.inventoryDigest, activeIntentCount: 1, results: [], events: [], ...evidence }
  const sceneDigest = digest(pick(observed, 'identity git head disk gitListed remote inventoryDigest'))
  const checkpoint = { ...scope, stage: consumed ? 'confirmed' : 'pending', committed: consumed,
    confirmed: consumed, registered: false, original, approvalDigest: digest({ ...scope, consumed: false }),
    sceneDigest, resultDigest: null }
  const receipts = consumed ? [{ ...receipt, approvalDigest: checkpoint.approvalDigest }] : []
  const independent = { ...checkpoint, latest: latest.sequence, continuous: true, unique: true }
  const checked = checkRecovery({ ownership: { ...origin, history }, intent: original, approval, observed,
    lease: consumed ? next : scene.lease, checkpoint: { record: checkpoint, independent, receipts } })
  check(checked.ok, 'takeover', checked.code)
  return sceneDigest
}

function readyTasks(state, plan) {
  const statuses = new Map(state.taskStates.map(r => [r.id, r.data.status]))
  return plan.tasks.filter(t => statuses.get(t.key) === 'pending'
    && (t.dependsOn ?? []).every(id => statuses.get(id) === 'done'))
}

function append(state, fields, type, payload) {
  const { seq, hash } = state.eventHead.data
  const event = { ...fields, type, payload, seq: seq + 1 }
  event.hash = rawHash(hash + canonicalJson(event))
  state.events.push(row('events', String(event.seq), event))
  setRow(state, 'eventHead', 'events_head', pick(event, 'seq hash'))
}

function transition(state, fields, taskId, from, to, cause, note) {
  check(dataAt(state, 'taskStates', taskId)?.status === from, 'taskStates')
  append(state, fields, 'task.status_changed', { taskId, from, to, cause, note })
  setRow(state, 'taskStates', taskId, { taskId, status: to })
}

function mergeRegistration(state, op, stage, plan) {
  const { taskId } = op
  const { binding, submission: { assignmentId, head } } = mergeRows(state, op)
  const { commit, view } = stage.scene.remote
  const { seq, request: { pr } } = binding
  const at = stage.observedAt
  const fields = { at, actor: 'plugin', projectId: plan.source.project }
  const eventSeq = state.eventHead.data.seq + 1
  check(!dataAt(state, 'merges', taskId), 'merges')
  transition(state, fields, taskId, 'merge_ready', 'done', 'merged', commit)
  append(state, fields, 'assignment.released', { assignmentId, reason: 'done' })
  setRow(state, 'assignments', assignmentId, { assignmentId, taskId, releasedAt: at })
  const key = 'task:' + taskId
  setRow(state, 'leases', key, { ...dataAt(state, 'leases', key), releasedAt: at })
  for (const task of readyTasks(state, plan)) transition(state, fields, task.key, 'pending', 'ready', 'deps_met', null)
  const { checksum, ...prior } = binding
  const merge = { task_id: taskId, submission_seq: seq, pr, head,
    merge_commit: commit, merged_at: at, merged_event_seq: eventSeq }
  merge.binding = bindingFor(merge, { ...prior, mergedAt: view.mergedAt })
  setRow(state, 'merges', taskId, { ...merge, command: null })
  return { eventSeq, commit, pr, submissionSeq: seq }
}

function register(state, op, stage, plan) {
  const { operationId, taskId, kind } = op
  const { source } = op.origin
  const start = state.events.length
  const extra = kind === 'merge' ? mergeRegistration(state, op, stage, plan)
    : { eventSeq: null, commit: null, pr: null, submissionSeq: null }
  const fields = { ...pick(op, 'operationId recoveryId taskId'), ...pick(source, 'intentDigest creationId') }
  const result = { ...fields, head: source.head, stage: stage.scene.current.stage, ...extra }
  const events = state.events.slice(start).map(dataOf)
  equal(stage.events, events, 'events', 'event_mismatch')
  equal(stage.result, result, 'result')
  setRow(state, 'intents', operationId, null)
  if (kind !== 'merge') {
    const identity = { ...stage.scene.identity, stage: result.stage, assignmentId: null }
    setRow(state, 'registrations', taskId, { identity, reserved: false })
    return null
  }
  const event = { ...fields, seq: extra.eventSeq, type: 'done', from: 'merge_ready', to: 'done', commit: extra.commit }
  return digest([result, event])
}

function verifyReview(ctx, op, [, record, close]) {
  const v = op.verification
  if (!v) return check(!close, 'verification')
  check(record?.confirmedAt, 'verification')
  const { after: state, pending, confirmedAt, point: confirmed } = record
  const { gateList, index, checkedAt } = v
  const { sequence, digest: confirmedDigest } = confirmed
  const { authority, receipt, result, events, snapshotRef } = record.proposal.stageRecord
  const entry = byStore(pending.candidateInventory, snapshotRef.storeId)
  const q = { recoveryId: op.recoveryId, successor: authority.successor, generation: authority.nextGeneration,
    lease: planLease(state), authorityDigest: digest(authority), receiptDigest: digest(receipt),
    frozen: true, confirmed, snapshotRef }
  match(v, { ...pick(op, operation), confirmed, storeId: entry.storeId, snapshotRef,
    qualification: q, qualificationDigest: digest(q), resultDigest: digest(result), eventDigest: digest(events) }, 'verification')
  const key = op.planKey
  function read({ binding, stdout, exitCode, stdoutDigest }, command, ordinal, output) {
    match(binding, { ...pick(snapshotRef, 'repository commonDir planKey storeId'), ...pick(entry, 'path stateDigest'),
      ...pick(v, 'recoveryId operationId roundId snapshotRef qualificationDigest'), sequence, confirmedDigest,
      command, ordinal, stdoutDigest: rawHash(stdout), exitCode: 0 }, 'binding')
    check(exitCode === 0 && stdoutDigest === binding.stdoutDigest, 'stdout')
    equal(JSON.parse(stdout), output, 'output')
    return digest([stdoutDigest, exitCode, binding])
  }
  const gates = state.gates.map(dataOf).sort((a,b) => Number(a.gateId.slice(1)) - Number(b.gateId.slice(1)))
  const gateDigest = read(gateList, 'gate.list', 1, { ok: true, key, command: 'gate.list', database: 'present', gates })
  const issues = state.intents.map(({ data }) => {
    const id = data.origin.source.taskId
    return { severity: 'warning', code: 'merge_in_progress', path: 'merge_intents:' + id,
      message: 'task ' + id + ' has a pending merge intent; rerun merge to finish' }
  })
  const indexDigest = read(index, 'index', 2, { ok: true, key, issues })
  orderedTimes([confirmedAt, gateList.binding.observedAt, index.binding.observedAt, checkedAt, ctx.anchor.checkedAt])
  check(leaseAt(q.lease, confirmedAt) && leaseAt(q.lease, checkedAt) && checkedAt < authority.expiresAt, 'qualification')
  if (close) check(checkedAt <= close.proposal.proposedAt, 'closure')
  if (close?.confirmedAt) return
  equal(ctx.pack.reviewReadings, v, 'reviewReadings')
  equal(ctx.anchor.verifiedReadings, { ...pick(v, 'operationId recoveryId roundId qualificationDigest checkedAt snapshotRef'),
    sequence, confirmedDigest, gateDigest, indexDigest }, 'verifiedReadings')
}

function applyStage(state, op, step, index, plan) {
  const stage = step.proposal.stageRecord
  const { scene, authority, marker, result, events } = stage
  const { recoveryId, operationId } = op
  const sceneDigest = index ? digest(scene) : takeover(state, op, step)
  const projectionDigest = index === 1 ? register(state, op, stage, plan) : null
  const verificationDigest = index === 2 ? digest(op.verification) : null
  if (index === 2) setRow(state, 'closures', recoveryId, { recoveryId, operationId, verificationDigest, marker })
  setRow(state, 'recoveries', recoveryId, { ...pick(marker, 'phase sequence recoveryId'), operationId,
    intentDigest: authority.intentDigest, stageDigest: digest(stage), origin: op.origin, result, projectionDigest })
  return { sceneDigest, resultDigest: result && digest(result),
    eventDigest: index === 1 ? digest(events) : null, verificationDigest }
}

function checkStage(ctx, op, step, index, first) {
  const { proposal, before, previous, confirmedAt, pending, after } = step
  const { stageRecord: stage, proposedAt } = proposal
  const { scene, authority, receipt, marker } = stage
  const { repository, checkedAt, commonDir } = ctx.anchor
  const { storeId } = pending.marker
  const { recoveryId } = op
  const phase = phases[index]
  const { snapshotRef } = byStore(step.inventory, storeId)
  equal(marker, { repository, sequence: previous.sequence + 1, recoveryId, phase }, 'marker')
  match(stage, { snapshotRef, intent: index === 2 ? null : op.origin.original, observedAt: proposedAt,
    ...(index === 1 ? {} : { result: null, events: [] }) }, 'stage')
  equal(op[phase], after ? stage : null, phase)
  equal(scene.observedAt, proposedAt, 'observedAt')
  check(previous.confirmedAt <= proposedAt && proposedAt <= (confirmedAt ?? checkedAt), 'proposedAt')
  checkScene(op, scene, index > 0, before)
  checkAuthority(op, stage, previous)
  equal([authority, receipt, scene.remote], [first.authority, first.receipt, first.scene.remote], 'history')
  equal(scene.lease, planLease(before), 'lease')
  const common = { ...marker, storeId, ...pick(op, opKeys),
    previousSequence: previous.sequence, previousDigest: previous.digest, snapshotRef }
  const state = structuredClone(before)
  const effects = applyStage(state, op, step, index, ctx.documents.get(storeId))
  equal(proposal, { ...common, proposedAt, stageRecord: stage, changes: diff(before, state) }, 'proposal', 'changes')
  equal(pending.marker, { ...common, commonDir, ...effects, intentDigest: authority.intentDigest,
    authorityDigest: digest(authority), receiptDigest: digest(receipt), stateDigest: stateDigest(state),
    proposalDigest: digest(proposal) }, 'marker')
  if (after) equal(after, state, 'state')
}

function verifyStages(ctx, op, steps) {
  const first = steps[0].proposal.stageRecord
  for (const [i, step] of steps.entries()) checkStage(ctx, op, step, i, first)
  for (const key of phases.slice(steps.length)) check(op[key] === null, key)
  verifyReview(ctx, op, steps)
  const { live } = op
  match(live, { ...pick(first.scene, 'remote inventory'),
    current: { ...live.current, request: first.scene.current.request } }, 'live')
  if (op.closure && steps.at(-1).confirmedAt) return
  check(live.observedAt < first.authority.expiresAt, 'expiresAt')
  if (op.takeover) check(leaseAt(live.lease, live.observedAt), 'lease')
}

function verifyOperation(ctx, op, steps, phase) {
  const { pack, anchor } = ctx
  const last = steps.at(-1)
  const entry = pack.inventory.find(r => r.planKey === op.planKey)
  check(entry && steps.length <= 3, 'operation')
  checkOrigin(ctx, op, entry)
  const { live } = op
  const { state } = pack.stores.find(s => s.identity.storeId === entry.storeId)
  check(live.observedAt === anchor.checkedAt, 'observedAt')
  checkScene(op, live, !!op.registration, state)
  equal(live.lease, planLease(state), 'lease')
  if (op.kind === 'merge') checkCreation(op, ctx.initialStates.get(entry.storeId), pack.chain[0].confirmedAt)
  if (last) verifyStages(ctx, op, steps)
  else checkIntent(state, op)
  return { ...pick(op, 'operationId taskId'), phase, status: last?.status ?? 'active',
    confirmed: anchor.confirmed, blocked: !op.closure || !last.confirmedAt, evidenceDigest: digest(op) }
}

function verifyAll(ctx) {
  const { pack, anchor } = ctx
  check(anchor.sourceId === 'synthetic-independent-v1', 'trusted.sourceId')
  equal(pick(pack, repoKeys), pick(anchor, repoKeys), 'repository')
  inventoryOf(ctx)
  const { records, initialStates } = bindCommits(ctx, checkChain(ctx))
  const ops = pack.operations
  for (const k of ['operationId', 'taskId', 'recoveryId']) unique(ops.filter(o => o[k]), o => o[k], k)
  check(records.every(r => ops.some(o => o.operationId === r.pending.marker.operationId)), 'commits')
  const active = ops.filter(o => o.verification && !(o.closure && !pack.pending))
  const count = Number(!!pack.reviewReadings)
  check(active.length === count && count === Number(!!anchor.verifiedReadings), 'reviewReadings')
  const issues = []
  const summaries = []
  const key = o => o.planKey + '\0' + o.taskId
  for (const op of ops.toSorted((a,b) => compareCodePoints(key(a), key(b)))) {
    const steps = records.filter(r => r.pending.marker.operationId === op.operationId)
    const phase = steps.at(-1)?.pending.marker.phase ?? 'intent'
    try {
      summaries.push(verifyOperation({ ...ctx, initialStates }, op, steps, phase))
    } catch (error) {
      if (!(error instanceof Invalid)) throw error
      issues.push({ ...pick(op, opKeys), phase, ...error.issue })
    }
  }
  return { issues, summaries }
}

/** Verify synthetic evidence against an independent reference without I/O. */
export function verifyManagedEvidence(snapshot, trusted) {
  try {
    return verifyAll(parseInputs(snapshot, trusted))
  } catch (error) {
    return { issues: [error instanceof Invalid ? error.issue : { path: 'snapshot', code: 'invalid' }], summaries: [] }
  }
}
