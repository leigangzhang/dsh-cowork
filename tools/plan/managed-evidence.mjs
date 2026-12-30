import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { isLowerHexSha, isUtcTimestamp, PLAN_KEY_PATTERN } from './format.mjs'
import { bindingFor, digest, readBinding } from './merge-binding.mjs'
import { canonicalJson, compareCodePoints, validateSnapshot } from './snapshot.mjs'
import { checkRecovery, resolveTarget } from './worktree.mjs'

const protocol = 'pt-managed-evidence/v3'
const KiB = 1024
const phases = ['takeover', 'registration', 'closure']
const collections = 'registrations intents leases assignments submissions reviews merges events approvals receipts gates recoveries taskStates closures'.split(' ')
const singles = ['eventHead', 'snapshotMeta']
const statuses = 'pending ready reserved dispatched running reported in_review merge_ready done blocked suspect replanning cancelled'.split(' ')
const rawHash = value => createHash('sha256').update(value).digest('hex')
const same = (a, b) => canonicalJson(a) === canonicalJson(b)
const pick = (obj, keys) => Object.fromEntries(keys.split(' ').map(k => [k, obj[k]]))
const text = value => typeof value === 'string' && value.trim() && !value.includes('\0')
const positive = n => Number.isSafeInteger(n) && n > 0
const time = s => isUtcTimestamp(s) && new Date(s).toISOString() === s
const sha = s => isLowerHexSha(s) && s !== '0'.repeat(40)
const absolute = s => text(s) && s !== '/' && posix.isAbsolute(s) && posix.normalize(s) === s && !s.endsWith('/')
const tagged = (kind, value) => digest({ protocol, kind, value })
const allRows = [...collections, ...singles].sort(compareCodePoints)

class Invalid extends Error {
  constructor(path, code) {
    super(code)
    this.issue = { path, code }
  }
}

function check(condition, path, code = 'mismatch') {
  if (!condition) throw new Invalid(path, code)
}

function equal(a, b, path, code) {
  check(same(a, b), path, code)
}

function ordered(values, key, path) {
  let previous = null
  for (const value of values) {
    const id = key(value)
    check(previous === null || compareCodePoints(previous, id) < 0, path, 'order_or_duplicate')
    previous = id
  }
}

function unique(values, key, path) {
  check(new Set(values.map(key)).size === values.length, path, 'duplicate')
}

// Count before allocating containers. Decode keys before checking uniqueness,
// including inside the two CLI outputs, which need not be canonical JSON.
function token(cursor) {
  cursor.pattern.lastIndex = cursor.offset
  const match = cursor.pattern.exec(cursor.input)
  check(match, cursor.path, 'invalid_json')
  cursor.offset = cursor.pattern.lastIndex
  return match[1]
}

function stringValue(raw, path, limit) {
  check(raw.startsWith('"'), path, 'invalid_json')
  const value = JSON.parse(raw)
  check(!/[\uD800-\uDFFF]/u.test(value) && Buffer.byteLength(value) <= limit, path, 'invalid_text')
  return value
}

function members(cursor, depth, object) {
  const close = object ? '}' : ']'
  const result = object ? Object.create(null) : []
  let next = token(cursor)
  let count = 0
  while (next !== close) {
    check(++count <= (object ? 64 : 4096), cursor.path, 'member_limit')
    const key = object ? stringValue(next, cursor.path, 96) : count - 1
    check(!Object.hasOwn(result, key), cursor.path, 'duplicate_key')
    if (object) {
      check(token(cursor) === ':', cursor.path, 'invalid_json')
      next = token(cursor)
    }
    result[key] = parseValue(cursor, next, depth, key)
    next = token(cursor)
    if (next === close) break
    check(next === ',', cursor.path, 'invalid_json')
    next = token(cursor)
    check(next !== close, cursor.path, 'invalid_json')
  }
  return result
}

function parseValue(cursor, raw, depth, key) {
  check(++cursor.budget.count <= 32768 && depth <= 16, cursor.path, 'value_limit')
  if (raw === '{' || raw === '[') return members(cursor, depth + 1, raw === '{')
  if (raw[0] === '"') return stringValue(raw, cursor.path, cursor.limits[key] ?? 4096)
  if (['null','true','false'].includes(raw)) return JSON.parse(raw)
  const number = Number(raw)
  check(Number.isSafeInteger(number) && String(number) === raw && number >= 0, cursor.path, 'invalid_number')
  return number
}

function parse(input, path, budget, canonical = true, limits = {}) {
  const pattern = /[ \t\r\n]*("(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|[\[\]{}:,]|null|true|false|-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/uy
  const cursor = { input, path, pattern, offset: 0, budget, limits }
  const result = parseValue(cursor, token(cursor), 1, '')
  check(/^[ \t\r\n]*$/u.test(input.slice(cursor.offset)), path, 'extra_output')
  if (canonical) check(canonicalJson(result) === input, path, 'noncanonical')
  return result
}

function decode(input, path, limit, budget) {
  check(input instanceof Uint8Array && input.byteLength <= limit, path, 'input_limit')
  let source
  try {
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input)
  } catch {
    throw new Invalid(path, 'invalid_utf8')
  }
  return parse(source, path, budget, true, { document: 256 * KiB, binding: 64 * KiB, stdout: 64 * KiB })
}

const primitives = {
  text, positive, time, sha, absolute, historical: isUtcTimestamp,
  count: Number.isSafeInteger, bool: v => typeof v === 'boolean',
  hash: v => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v),
  key: v => text(v) && PLAN_KEY_PATTERN.test(v),
  task: v => text(v) && /^[A-Za-z0-9][A-Za-z0-9_]*-?[1-9][0-9]*$/u.test(v),
  raw: v => typeof v === 'string', nil: v => v === null,
}

// Bare fields require text. ? permits null, [] denotes arrays.
const repo = 'repository commonDir:absolute'
const operation = 'operationId recoveryId'
const scope = 'planKey:key taskId:task ' + operation
const identity = repo + ' planKey:key taskId:task branch root:absolute'
const registration = identity + ' baseSha:sha operationId creationId gitDir:absolute device:count inode:positive stage assignmentId?'
const stepKeys = 'storeId ' + scope + ' phase previousSequence:positive previousDigest:hash sequence:positive'
const rowTypes = { merges: 'merge', receipts: 'receipt', assignments: 'assignment', leases: 'lease', events: 'event' }
const subject = 'taskId:task seq:positive'
const reading = operation + ' roundId qualificationDigest:hash'
const original = 'kind operationId key? generation:positive session planKey:key taskId:task branch head:sha creationId'
const proof = 'snapshotRef:ref sequence:positive confirmedDigest:hash'
const targetFields = 'host repoId:positive repo base branch'
const schemas = {
  get managed() { return this.source + ' baseSha:sha gitDir:absolute device:count inode:positive' },
  snapshot: 'protocol ' + repo + ' inventory:entry[] chain:chain[] stores:store[] operations:operation[] planSnapshots:document[] pending:pending? proposal:proposal? reviewReadings:verification?',
  trusted: 'protocol ' + repo + ' sourceId checkedAt:time confirmed:point pending:pending? inventoryDigest:hash snapshotRefs:ref[] verifiedReadings:readings?',
  point: 'sequence:positive digest:hash inventoryDigest:hash confirmedAt:time',
  ref: repo + ' planKey:key storeId schemaVersion:positive documentVersion:positive snapshotSequence:positive capturedAt:time checksum documentDigest:hash',
  entry: 'planKey:key storeId path:absolute schemaVersion:positive lastSequence:positive lastCommitDigest:hash? stateDigest:hash snapshotRef:ref',
  identity: 'planKey:key storeId path:absolute schemaVersion:positive',
  document: 'ref:ref document:encoded',
  chain: 'sequence:positive inventory:entry[] confirmedAt:time digest:hash',
  next: 'previousSequence:positive previousDigest:hash sequence:positive marker:marker inventory:entry[] inventoryDigest:hash confirmedAt:time digest:hash',
  pending: 'marker:marker proposalDigest:hash candidateInventory:entry[] candidateDigest:hash',
  marker: repo + ' ' + stepKeys + ' intentDigest:hash authorityDigest:hash receiptDigest:hash sceneDigest:hash resultDigest:hash? eventDigest:hash? verificationDigest:hash? stateDigest:hash proposalDigest:hash snapshotRef:ref',
  link: 'repository sequence:positive recoveryId phase',
  proposal: 'repository ' + stepKeys + ' proposedAt:time snapshotRef:ref stageRecord:stage changes:change[]',
  change: 'collection id before:row? after:row?',
  store: 'identity:identity commits:commit[] state:state',
  commit: 'marker:marker commitDigest:hash appliedProposal:proposal',
  state: [...collections.map(k => k + ':row[]'), ...singles.map(k => k + ':row')].join(' '),
  row: 'kind id digest:hash data:record',
  operation: 'kind ' + scope + '? origin:origin takeover:stage? registration:stage? verification:verification? closure:stage? live:scene',
  origin: 'mode source:source repositoryBinding:mapping target:target original:original history:history',
  history: 'sequence:positive previousDigest:hash registrationDigest:hash',
  target: 'planKey:key taskId:task branch number ref planRef baseSha:sha main:absolute relativePath root:absolute',
  mapping: repo + ' main:absolute root:absolute branch head:sha host repoId:positive repo',
  source: identity + ' head:sha creationId? creationOperationId? operationId session generation:positive intentDigest:hash mode origin frozen:bool stage assignmentId? managedHistory:bool git:git identity:registration? repositoryBinding:mapping sequence:positive previousDigest:hash registrationDigest:hash reviewDigest:hash? reservation:reservation? removal:removal?',
  registration: registration,
  reservation: 'id creationId operationId session generation:positive taskId:task root:absolute baseSha:sha assignmentId:nil delivered:bool taskLease:nil',
  removal: 'approval:deletion registration:registration observed:removalScene request:deleteRequest receipt:deleteReceipt',
  deletion: registration + ' creationOperationId id purpose session generation:positive head:sha sequence:positive inventoryDigest:hash expiresAt:time consumed:bool',
  deleteRequest: 'repository planKey:key taskId:task creationId root:absolute operationId',
  deleteReceipt: 'operationId creationId creationOperationId approvalId approvalDigest:hash inventoryDigest:hash head:sha consumedAt:time',
  removalScene: 'identity:registration unique:bool head:sha now:time sequence:positive window:window inventory:manifest authority:holder git:clean leases:nil[] assignments:nil[] intents:nil[] operations:nil[] merge:terminal? initialization:initialization?',
  holder: 'session generation:positive',
  clean: 'linked:bool clean:bool locked:bool detached:bool submodules:bool sparse:bool hiddenIndex:bool inProgress:bool',
  terminal: 'head:sha commit:sha planKey:key taskId:task branch creationId onPlanHistory:bool',
  initialization: 'operationId failed:bool ended:bool',
  original: 'kind task_id:task intent_id pr:positive head:sha review_marker:encoded review_submitted_at:historical plan_session started_at:historical idempotency_key? binding:encoded',
  create: original + ' reservationId',
  remove: original + ' approvalId inventoryDigest:hash',
  binding: 'request:request requestHash:hash target:remoteTarget seq:positive key? intentId? review:review submittedAt:historical checksum:hash',
  request: 'command key:key taskId:task pr:positive planSession planGeneration:positive',
  remoteTarget: targetFields,
  review: 'markerVersion verdict headSha:sha reviewer model',
  stage: 'marker:link observedAt:time scene:scene intent:original? authority:authority receipt:receipt result:result? events:event[] snapshotRef:ref',
  scene: 'observedAt:time identity:registration? git:git inventory:manifest head:sha remote:remote? disk:bool gitListed:bool current:current assignment:assignment? lease:lease window:window',
  git: 'complete:bool unique:bool branch root:absolute head:sha',
  manifest: 'complete:bool includesIgnored:bool items:item[]',
  item: 'path source type ignored:bool before:hash? after:hash operation? link? target:absolute? targetId?',
  current: 'stage assignmentId? creationId? operationId reservationId? delivered:bool taskLease:lease? request:recoveryRequest? frozen:bool bound:bool stepVerified:bool',
  recoveryRequest: 'recoveryId session generation:positive key? approvalId',
  window: 'exclusive:bool complete:bool writersStopped:bool childrenStopped:bool ancestorsOutside:bool processesStopped:bool',
  remote: 'view:remoteRead rest:remoteRead commit:sha complete:bool shallow:bool parents:sha[] localParents:sha[] chain:sha[] tip:sha',
  remoteRead: targetFields + ' pr:positive head:sha state mergedAt:historical',
  authority: 'id ' + identity + ' creationId? mode session generation:positive head:sha purpose ' + operation + ' successor nextGeneration:positive intentDigest:hash previousSequence:positive sequence:positive approvalId repositoryDigest:hash sourceDigest:hash inventoryDigest:hash issuedAt:time expiresAt:time action',
  receipt: 'recoveryId operationId approvalId approvalDigest:hash intentDigest:hash generation:positive sequence:positive consumedAt:time marker:link',
  result: 'operationId taskId:task intentDigest:hash recoveryId stage creationId? eventSeq:positive? head:sha commit:sha? submissionSeq:positive? pr:positive?',
  lease: 'session generation:positive recoveryId? acquiredAt:time expiresAt:time releasedAt:time?',
  assignment: 'assignmentId taskId:task releasedAt:time?',
  merge: 'task_id:task submission_seq:positive pr:positive head:sha merge_commit:sha merged_at:time merged_event_seq:positive binding:encoded command:command?',
  command: 'key request:request requestHash:hash result:commandResult',
  commandResult: 'ok:bool command key taskId:task pr:positive head:sha mergeCommit:sha submissionSeq:positive mergedAt:time status',
  event: 'seq:positive at:historical projectId type actor payload:payload hash:hash',
  transition: 'taskId:task from to cause note:raw?',
  release: 'assignmentId reason',
  taskStates: 'taskId:task status',
  eventHead: 'seq:count hash:hash',
  snapshotMeta: 'plan_key:key snapshot_checksum snapshot_content_digest',
  gates: 'gateId taskId:task? question options:text[] openedBy openedAt:historical answer? answeredBy? answeredAt:historical? open:bool',
  submissions: subject + ' head:sha assignmentId submittedAt:historical',
  reviews: subject + ' verdict reviewedAt:historical',
  intents: 'origin:origin',
  registrations: 'identity:registration reserved:bool',
  approvals: 'authority:authority consumed:bool',
  recoveries: 'recoveryId operationId phase sequence:positive intentDigest:hash stageDigest:hash origin:origin result:result? projectionDigest:hash?',
  closures: 'recoveryId operationId verificationDigest:hash marker:link',
  verification: reading + ' confirmed:point storeId snapshotRef:ref qualification:qualification resultDigest:hash eventDigest:hash gateList:reading index:reading checkedAt:time',
  qualification: 'recoveryId successor generation:positive lease:lease authorityDigest:hash receiptDigest:hash frozen:bool confirmed:point snapshotRef:ref',
  reading: 'exitCode:count stdout:encoded stdoutDigest:hash binding:readingBinding',
  readingBinding: repo + ' planKey:key storeId path:absolute ' + proof + ' stateDigest:hash ' + reading + ' command ordinal:positive observedAt:time stdoutDigest:hash exitCode:count',
  readings: reading + ' ' + proof + ' checkedAt:time gateDigest:hash indexDigest:hash',
  gateOutput: 'ok:bool command key database gates:gates[]',
  indexOutput: 'ok:bool key issues:warning[]',
  warning: 'severity code path message',
}

function variant(type, value, parent) {
  if (type === 'record') return rowTypes[parent.kind] ?? parent.kind
  if (type === 'chain' && value.marker) return 'next'
  if (type === 'source' && value.mode === 'managed') return 'managed'
  if (type === 'original') return { merge: 'original', create: 'create', remove: 'remove' }[value.kind]
  if (type === 'payload') return { 'task.status_changed': 'transition', 'assignment.released': 'release' }[parent.type]
  return type
}

function fields(name, value) {
  check(Object.hasOwn(schemas, name), name, 'type')
  let spec = schemas[name]
  if (name === 'remoteRead' && Object.hasOwn(value, 'commit')) spec += ' commit:raw?'
  if (name === 'review' && value.markerVersion === 'v2') spec += ' baseSha:sha diffSha:hash'
  if (name === 'binding' && value.mergedAt) spec += ' mergedAt:historical'
  if (name === 'request' && value.command === 'merge.register') spec += ' target:remoteTarget seq:positive head:sha'
  return spec.split(' ')
}

function shape(type, value, path, parent, ctx) {
  if (type.endsWith('?')) {
    if (value === null) return
    type = type.slice(0, -1)
  }
  if (type.endsWith('[]')) {
    check(Array.isArray(value), path, 'array')
    value.forEach((item, i) => shape(type.slice(0, -2), item, path + '[' + i + ']', parent, ctx))
    return
  }
  if (type === 'encoded') return encoded(value, path, parent, ctx)
  if (Object.hasOwn(primitives, type)) return check(primitives[type](value), path, 'scalar')
  check(value && typeof value === 'object' && !Array.isArray(value), path, 'object')
  const spec = fields(variant(type, value, parent), value)
  check(spec.length === Object.keys(value).length, path, 'fields')
  for (const field of spec) {
    const [key, kind = 'text'] = field.replace(/^(\w+)\?$/u, '$1:text?').split(':')
    check(Object.hasOwn(value, key), path + '.' + key, 'missing')
    shape(kind, value[key], path + '.' + key, value, ctx)
  }
}

function encoded(value, path, parent, { budget, documents }) {
  const cli = Object.hasOwn(parent, 'stdout')
  const item = parse(value, path, budget, !cli)
  if (cli) return shape(['gateOutput', 'indexOutput'][parent.binding.ordinal - 1], item, path)
  if (parent.ref) return documents.set(parent.ref, item)
  shape(parent.review_marker === value ? 'review' : 'binding', item, path)
}

function parseInputs(snapshot, trusted) {
  const budget = { count: 0 }
  const documents = new Map()
  const pack = decode(snapshot, 'snapshot', 2 * KiB * KiB, budget)
  shape('snapshot', pack, 'snapshot', null, { budget, documents })
  const anchor = decode(trusted, 'trusted', 128 * KiB, { count: 0 })
  shape('trusted', anchor, 'trusted')
  check(pack.protocol === protocol && anchor.protocol === protocol, 'protocol', 'version')
  check(pack.stores.length <= 64 && pack.chain.length <= 256, 'snapshot', 'capacity')
  return { pack, anchor, documents }
}

function row(kind, id, data) {
  return { id, kind, data, digest: tagged(kind, { id, data }) }
}

function rows(state, collection) {
  return singles.includes(collection) ? [state[collection]] : state[collection]
}

function stateDigest(state) {
  const projection = {}
  for (const kind of allRows) {
    projection[kind] = rows(state, kind).map(r => pick(r, 'id kind data'))
  }
  return tagged('state', projection)
}

function dataAt(state, kind, id) {
  return rows(state, kind).find(r => r.id === id)?.data ?? null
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

function verifyDocument({ ref, document }, ctx, entry) {
  const plan = ctx.documents.get(ref)
  const result = validateSnapshot(plan, { expectedKey: entry.planKey })
  check(result.ok && !result.issues.some(i => i.code === 'path_missing'), 'planSnapshots.document', 'invalid_snapshot')
  check(plan.tasks.every(t => primitives.task(t.key)), 'planSnapshots.tasks')
  equal(ref, { ...ref, ...pick(ctx.anchor, 'repository commonDir'), ...pick(entry, 'planKey storeId'), schemaVersion: 1,
    documentVersion: plan.source.documentVersion, checksum: plan.checksum, documentDigest: rawHash(document) }, 'snapshotRef')
  check(ref.capturedAt <= ctx.pack.chain[0].confirmedAt && ref.snapshotSequence <= entry.lastSequence, 'snapshotRef')
}

function checkInventory(ctx) {
  const { pack, anchor } = ctx
  const initial = pack.chain[0]
  check(initial && !initial.marker && pack.stores.length, 'chain', 'missing_origin')
  const { inventory } = initial
  ordered(inventory, r => r.planKey, 'inventory')
  for (const key of ['storeId', 'path']) unique(inventory, r => r[key], key)
  equal(pack.planSnapshots.map(d => d.ref), anchor.snapshotRefs, 'planSnapshots')
  equal(pack.stores.map(s => s.identity), inventory.map(r => pick(r, 'planKey storeId path schemaVersion')), 'stores')
  ordered(anchor.snapshotRefs, r => r.storeId + '\0' + String(r.snapshotSequence).padStart(16, '0'), 'snapshotRefs')
  for (const doc of pack.planSnapshots) {
    const { storeId } = doc.ref
    verifyDocument(doc, ctx, inventory.find(r => r.storeId === storeId))
    ctx.documents.set(storeId, doc.ref)
  }
  for (const entry of inventory) {
    check(entry.schemaVersion === 7 && entry.lastCommitDigest === null && entry.lastSequence === initial.sequence, 'inventory')
    const ref = ctx.documents.get(entry.storeId)
    equal(ref, entry.snapshotRef, 'snapshotRef')
    ctx.documents.set(entry.storeId, ctx.documents.get(ref))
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

function checkGate({ id, data: gate }, tasks) {
  const { taskId, open, answer, answeredBy, answeredAt } = gate
  check(id === gate.gateId && /^G[1-9]\d*$/u.test(id), 'gates.id')
  check(!taskId || tasks.has(taskId), 'gates.taskId')
  check(open ? !answer && !answeredBy && !answeredAt : gate.options.includes(answer) && answeredBy && answeredAt, 'gates.answer')
}

function checkState(state, entry, plan) {
  for (const kind of allRows) {
    const list = rows(state, kind)
    if (kind !== 'events') ordered(list, r => r.id, kind)
    for (const r of list) equal(r, row(kind, r.id, r.data), kind, 'row_digest')
  }
  const { key, checksum } = plan
  equal(state.snapshotMeta, row('snapshotMeta', 'snapshot_meta', {
    plan_key: key, snapshot_checksum: checksum, snapshot_content_digest: checksum,
  }), 'snapshotMeta')
  const tasks = new Set(plan.tasks.map(t => t.key))
  check(tasks.size === state.taskStates.length, 'taskStates')
  for (const r of state.taskStates) {
    check(tasks.has(r.id) && r.id === r.data.taskId && statuses.includes(r.data.status), 'taskStates')
  }
  for (const r of state.gates) checkGate(r, tasks)
  const head = eventHead(state.events, plan.source.project)
  equal(state.eventHead, row('eventHead', 'events_head', head), 'eventHead')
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

function checkChain(ctx) {
  const { pack, anchor } = ctx
  const first = pack.chain[0]
  let current = point(anchor, first.sequence, first.inventory, null, first.confirmedAt)
  check(first.digest === current.digest, 'chain.digest')
  const steps = []
  for (const next of pack.chain.slice(1)) {
    check(next.marker && next.sequence === current.sequence + 1, 'chain.sequence')
    check(next.confirmedAt >= current.confirmedAt, 'chain.confirmedAt')
    const inventory = pack.chain[steps.length].inventory
    const pending = candidate(current, next.marker, inventory)
    const previous = current
    const { sequence, confirmedAt, marker } = next
    current = point(anchor, sequence, pending.candidateInventory, pending.candidateDigest, confirmedAt)
    steps.push({ previous, inventory, pending, confirmedAt, point: current })
    equal(next, { ...current, inventory: pending.candidateInventory, marker,
      previousSequence: previous.sequence, previousDigest: previous.digest }, 'chain')
  }
  equal(anchor.confirmed, current, 'trusted.confirmed')
  equal(anchor.inventoryDigest, current.inventoryDigest, 'trusted.inventoryDigest')
  check(current.confirmedAt <= anchor.checkedAt, 'trusted.checkedAt')
  equal(pack.pending, anchor.pending, 'pending')
  const inventory = pack.chain.at(-1).inventory
  if (pack.pending) {
    equal(pack.pending, candidate(current, pack.pending.marker, inventory), 'pending')
    steps.push({ previous: current, inventory, pending: pack.pending, confirmedAt: null })
  }
  return steps
}

function diff(before, after) {
  const changes = []
  for (const collection of allRows) {
    const old = new Map(rows(before, collection).map(r => [r.id, r]))
    const next = new Map(rows(after, collection).map(r => [r.id, r]))
    for (const id of [...new Set([...old.keys(), ...next.keys()])].sort(compareCodePoints)) {
      const a = old.get(id) ?? null
      const b = next.get(id) ?? null
      if (!same(a, b)) changes.push({ collection, id, before: a, after: b })
    }
  }
  return changes
}

function reverse(state, proposal) {
  const before = structuredClone(state)
  ordered(proposal.changes, change => change.collection + '\0' + change.id, 'changes')
  for (const change of proposal.changes) {
    const { collection, id, after } = change
    check(allRows.includes(collection), 'changes.collection')
    equal(rows(before, collection).find(r => r.id === id) ?? null, after, 'changes.after')
    setRow(before, collection, id, change.before?.data ?? null)
  }
  return before
}

function locateCommit(ctx, step, commits) {
  const { marker, candidateDigest } = step.pending
  const store = ctx.stores.get(marker.storeId)
  check(store && marker.sequence === step.previous.sequence + 1, 'marker.sequence')
  const commit = commits.get(marker.sequence)
  if (!commit) {
    check(!step.confirmedAt && ctx.pack.proposal, 'proposal', 'missing_commit')
    return { ...step, store, proposal: ctx.pack.proposal, status: 'uncommitted' }
  }
  check(commit.store === store && commit.commitDigest === candidateDigest, 'commits')
  equal(commit.marker, marker, 'commits.marker')
  commits.delete(marker.sequence)
  return { ...step, store, proposal: commit.appliedProposal, status: step.confirmedAt ? 'confirmed' : 'unconfirmed' }
}

function commitIndex(stores) {
  const commits = new Map()
  for (const store of stores) {
    let last = 0
    for (const commit of store.commits) {
      const { sequence } = commit.marker
      check(sequence > last && !commits.has(sequence), 'commits', 'duplicate')
      commits.set(sequence, { store, ...commit })
      last = sequence
    }
  }
  return commits
}

function bindCommits(ctx, steps) {
  const { pack } = ctx
  const commits = commitIndex(pack.stores)
  const records = steps.map(step => locateCommit(ctx, step, commits))
  const last = records.at(-1)
  check(commits.size === 0 && (pack.proposal !== null) === (last?.status === 'uncommitted'), 'commits')
  const inventory = last?.status === 'unconfirmed' ? last.pending.candidateInventory : pack.chain.at(-1).inventory
  equal(pack.inventory, inventory, 'inventory')
  const states = new Map(pack.stores.map(s => [s.identity.storeId, s.state]))
  for (const record of records.toReversed()) {
    const { storeId } = record.store.identity
    const actual = states.get(storeId)
    record.after = record.status === 'uncommitted' ? null : actual
    record.before = record.after ? reverse(actual, record.proposal) : actual
    states.set(storeId, record.before)
  }
  checkOwnership(ctx, states)
  for (const entry of pack.chain[0].inventory) checkState(states.get(entry.storeId), entry, ctx.documents.get(entry.storeId))
  return records
}

function checkOwnership(ctx, states) {
  const ops = ctx.pack.operations
  const ids = ops.map(op => op.origin.source.identity).filter(Boolean)
  for (const key of ['creationId', 'operationId', 'gitDir']) unique(ids, id => id[key], key)
  unique(ids, id => id.device + ':' + id.inode, 'inode')
  const tasks = [...states.values()].flatMap(s => s.taskStates)
  for (const [storeId, state] of states) {
    const { planKey } = ctx.stores.get(storeId).identity
    const owned = ops.filter(op => op.planKey === planKey)
    equal(state.intents.map(r => r.id), owned.map(op => op.operationId).sort(compareCodePoints), 'intents')
    const expected = owned.filter(op => op.origin.mode === 'managed').map(op => row('registrations', op.taskId, {
      identity: op.origin.source.identity, reserved: op.kind === 'create',
    })).sort((a,b) => compareCodePoints(a.id,b.id))
    equal(state.registrations, expected, 'registrations')
    check(!state.recoveries.length && !state.closures.length && !state.receipts.length, 'history')
  }
  unique(tasks, r => r.id.replace(/-(?=\d+$)/u, ''), 'taskId')
}

function mergeRows(state, op) {
  const binding = readBinding(op.origin.original)
  check(binding?.request.command === 'merge' && binding.intentId === op.operationId, 'intent.binding')
  const id = op.taskId + ':' + binding.seq
  const submission = dataAt(state, 'submissions', id)
  const localReview = dataAt(state, 'reviews', id)
  const marker = { submittedAt: binding.submittedAt, review: binding.review }
  check(submission && localReview, 'reviews')
  check(state.submissions.every(r => r.data.taskId !== op.taskId || r.data.seq <= binding.seq), 'submissions')
  return { submission, localReview, marker, openGates: state.gates.filter(r => r.data.open), binding }
}

function checkOrigin(ctx, op, entry) {
  const { source, target, history, mode, original } = op.origin
  const tasks = ctx.documents.get(entry.storeId).tasks
  const others = ctx.pack.operations.filter(item => item !== op).map(item => item.origin.target)
  const resolved = resolveTarget({ ...target, tasks, planRefs: [{ ref: target.planRef, tip: target.baseSha }],
    conflicts: { complete: true, branches: [], worktrees: others, registrations: others, occupied: [], symlinks: [] } })
  check(resolved.ok, 'origin.target')
  equal(target, resolved.value, 'origin.target')
  equal(history, pick(source, 'sequence previousDigest registrationDigest'), 'origin.history')
  equal(source, { ...source, ...pick(ctx.anchor, 'repository commonDir'), ...pick(target, 'root branch'),
    ...pick(op, 'operationId taskId planKey'), mode, origin: mode, frozen: true, managedHistory: mode === 'managed',
    sequence: ctx.pack.chain[0].sequence, intentDigest: digest(original) }, 'origin.source')
  check(['ordinary', 'managed'].includes(mode) && original.kind === op.kind, 'origin.mode')
  equal([!!source.reservation, !!source.removal], [op.kind === 'create', op.kind === 'remove'], 'origin.source')
}

function checkScene(op, scene, registered, state) {
  const { source, original } = op.origin
  const { current, remote } = scene
  const { kind, operationId, taskId } = op
  equal(pick(scene, 'identity git head'), pick(source, 'identity git head'), 'scene.identity')
  check(Object.values(scene.window).every(Boolean), 'scene.window')
  ordered(scene.inventory.items, item => item.path, 'scene.inventory')
  const terminal = { merge: 'done', create: 'preparation_recorded', remove: 'removed' }
  const assignmentId = !registered && kind === 'merge' ? source.assignmentId : null
  equal(current, { ...current, stage: registered ? terminal[kind] : source.stage, assignmentId,
    creationId: source.creationId, operationId, reservationId: original.reservationId ?? null,
    delivered: false, frozen: true, bound: true, stepVerified: true }, 'scene.current')
  const present = kind !== 'remove'
  equal([scene.disk, scene.gitListed, !!remote], [present, present, kind === 'merge'], 'scene.disk')
  if (remote) checkRemote(remote, scene.observedAt)
  if (!assignmentId) return equal([scene.assignment, current.taskLease], [null, null], 'scene.assignment')
  const lease = dataAt(state, 'leases', 'task:' + taskId)
  check(lease && lease.releasedAt === null, 'scene.taskLease')
  equal(scene.assignment, { assignmentId, taskId, releasedAt: null }, 'scene.assignment')
  equal([scene.assignment, current.taskLease], [dataAt(state, 'assignments', assignmentId), lease], 'scene.assignment')
}

function checkRemote(remote, observedAt) {
  const { view, rest, commit, chain, parents } = remote
  equal({ ...view, commit }, { ...rest, commit }, 'scene.remote')
  for (const read of [view, rest]) if (sha(read.commit)) equal(read.commit, commit, 'scene.remote.commit')
  check(sha(view.commit) || sha(rest.commit), 'scene.remote.commit')
  check(chain[chain.indexOf(commit) + 1] === parents[0], 'scene.remote.chain')
  check(Date.parse(view.mergedAt) <= Date.parse(observedAt), 'scene.remote.mergedAt')
}

function leaseAt(lease, at) {
  return lease.releasedAt === null && lease.acquiredAt <= at && at < lease.expiresAt
}

function checkAuthority(op, stage, previous) {
  const { scene, authority: a, receipt, observedAt } = stage
  const { source, original } = op.origin
  const { id, successor, sequence, nextGeneration, recoveryId } = a
  const key = op.kind === 'merge' ? original.idempotency_key : original.key
  check(key === null && scene.current.request.key === null, 'request.key', 'cross_generation_key')
  check(nextGeneration === source.generation + 1, 'authority.nextGeneration', 'generation')
  equal(a, { ...a, ...pick(source, 'repository commonDir creationId root mode operationId session generation planKey taskId branch head intentDigest'),
    action: 'register_' + op.kind, purpose: 'recover_' + op.kind, recoveryId: op.recoveryId }, 'authority')
  check(a.issuedAt <= observedAt && observedAt < a.expiresAt, 'authority.expiresAt')
  equal(scene.current.request, { recoveryId, session: successor, generation: nextGeneration, key: null, approvalId: id }, 'request')
  const old = scene.lease
  if (stage.marker.phase !== 'takeover') {
    check(leaseAt(old, observedAt) && old.recoveryId === recoveryId, 'lease')
    return
  }
  equal([a.previousSequence, sequence], [previous.sequence, previous.sequence + 1], 'authority.sequence')
  equal(pick(old, 'session generation'), pick(source, 'session generation'), 'lease.holder')
  check(old.releasedAt === null && old.acquiredAt < old.expiresAt && old.expiresAt <= observedAt, 'lease')
  equal(receipt, { recoveryId, operationId: op.operationId, approvalId: id, approvalDigest: digest(a),
    intentDigest: a.intentDigest, generation: nextGeneration, sequence, consumedAt: observedAt, marker: stage.marker }, 'receipt')
}

function projectTakeover(op, record, planLease, evidence) {
  const { previous, proposal, confirmedAt } = record
  const { scene, authority, receipt } = proposal.stageRecord
  const { source, original } = op.origin
  const { issuedAt, action, ...scope } = authority
  const approval = { ...scope, consumed: !!confirmedAt }
  const current = confirmedAt ? record.point : previous
  const latest = pick(current, 'sequence digest')
  const history = { ...pick(source, 'repository commonDir'), allPlans: true, complete: true, independent: true, continuous: true,
    origin: { ...op.origin.history, digest: digest(source) }, latest, anchor: latest }
  const observed = { ...scene, ...source, ...scene.current, registration: scene.identity, unique: true,
    now: scene.observedAt, sequence: latest.sequence, registrationDigest: latest.digest, exclusiveRecoveryId: op.recoveryId,
    inventoryDigest: scope.inventoryDigest, activeIntentCount: 1, results: [], events: [], ...evidence }
  const sceneDigest = digest({ ...pick(scene, 'identity git head disk gitListed remote'), inventoryDigest: scope.inventoryDigest })
  const checkpoint = { ...scope, stage: confirmedAt ? 'confirmed' : 'pending', committed: !!confirmedAt,
    confirmed: !!confirmedAt, registered: false, original, approvalDigest: digest({ ...approval, consumed: false }),
    sceneDigest, resultDigest: null }
  const receipts = confirmedAt ? [{ ...receipt, approvalDigest: checkpoint.approvalDigest }] : []
  const independent = { ...checkpoint, latest: latest.sequence, continuous: true, unique: true }
  const checked = checkRecovery({ ownership: { ...op.origin, history }, intent: original, approval, observed,
    lease: confirmedAt ? planLease : scene.lease, checkpoint: { record: checkpoint, independent, receipts } })
  check(checked.ok, 'takeover', checked.code)
  return sceneDigest
}

function takeover(state, op, record) {
  const { stageRecord: stage } = record.proposal
  const { authority: a, receipt, scene } = stage
  equal(dataAt(state, 'intents', op.operationId), { origin: op.origin }, 'intents')
  equal(dataAt(state, 'approvals', a.id), { authority: a, consumed: false }, 'approvals')
  check(!dataAt(state, 'receipts', op.recoveryId) && !dataAt(state, 'recoveries', op.recoveryId), 'receipt')
  const next = { session: a.successor, generation: a.nextGeneration, recoveryId: op.recoveryId,
    acquiredAt: stage.observedAt, expiresAt: a.expiresAt, releasedAt: null }
  const evidence = op.kind === 'merge' ? mergeRows(state, op) : {}
  const sceneDigest = projectTakeover(op, record, next, evidence)
  setRow(state, 'leases', 'plan', next)
  setRow(state, 'approvals', a.id, { authority: a, consumed: true })
  setRow(state, 'receipts', op.recoveryId, receipt)
  if (op.kind === 'create') setRow(state, 'registrations', op.taskId, { identity: scene.identity, reserved: false })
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
  const { source, original } = op.origin
  const { binding, submission } = mergeRows(state, op)
  const { commit, view } = stage.scene.remote
  const { assignmentId } = submission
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
  const merge = { task_id: taskId, submission_seq: binding.seq, pr: original.pr, head: source.head,
    merge_commit: commit, merged_at: at, merged_event_seq: eventSeq }
  merge.binding = bindingFor(merge, { ...prior, mergedAt: view.mergedAt })
  setRow(state, 'merges', taskId, { ...merge, command: null })
  return { eventSeq, commit, pr: original.pr, submissionSeq: binding.seq }
}

function register(state, op, stage, plan) {
  const { operationId, recoveryId, taskId, kind } = op
  const { head, intentDigest, creationId } = op.origin.source
  const start = state.events.length
  const extra = kind === 'merge' ? mergeRegistration(state, op, stage, plan)
    : { eventSeq: null, commit: null, pr: null, submissionSeq: null }
  const fields = { operationId, recoveryId, taskId, intentDigest, creationId }
  const result = { ...fields, head, stage: stage.scene.current.stage, ...extra }
  const events = state.events.slice(start).map(r => r.data)
  equal(stage.events, events, 'registration.events', 'event_mismatch')
  equal(stage.result, result, 'registration.result')
  setRow(state, 'intents', operationId, null)
  if (kind !== 'merge') {
    const identity = { ...stage.scene.identity, stage: result.stage, assignmentId: null }
    setRow(state, 'registrations', taskId, { identity, reserved: false })
    return null
  }
  const event = { ...fields, seq: events[0].seq, type: 'done', from: 'merge_ready', to: 'done', commit: events[0].payload.note }
  return digest([result, event])
}

function checkReading(v, entry, command, ordinal, output) {
  const { binding, stdout, exitCode, stdoutDigest } = ordinal === 1 ? v.gateList : v.index
  equal(binding, { ...binding, ...pick(v.snapshotRef, 'repository commonDir planKey storeId'), ...pick(entry, 'path stateDigest'),
    ...pick(v, 'recoveryId operationId roundId snapshotRef qualificationDigest'), sequence: v.confirmed.sequence,
    confirmedDigest: v.confirmed.digest, command, ordinal, stdoutDigest: rawHash(stdout), exitCode: 0 }, 'reading.binding')
  check(exitCode === 0 && stdoutDigest === binding.stdoutDigest, 'reading.stdout')
  equal(JSON.parse(stdout), output, 'reading.output')
  return digest([stdoutDigest, exitCode, binding])
}

function checkReview(ctx, op, record, v) {
  const { after: state, pending, confirmedAt, point: confirmed } = record
  const { authority, receipt, result, events, snapshotRef } = record.proposal.stageRecord
  const entry = pending.candidateInventory.find(r => r.storeId === snapshotRef.storeId)
  const q = { recoveryId: op.recoveryId, successor: authority.successor, generation: authority.nextGeneration,
    lease: dataAt(state, 'leases', 'plan'), authorityDigest: digest(authority), receiptDigest: digest(receipt),
    frozen: true, confirmed, snapshotRef }
  equal(v, { ...v, ...pick(op, operation), confirmed, storeId: entry.storeId, snapshotRef,
    qualification: q, qualificationDigest: digest(q), resultDigest: digest(result), eventDigest: digest(events) }, 'verification')
  const gates = state.gates.map(r => r.data).sort((a,b) => Number(a.gateId.slice(1)) - Number(b.gateId.slice(1)))
  const key = op.planKey
  const gateDigest = checkReading(v, entry, 'gate.list', 1, { ok: true, key, command: 'gate.list', database: 'present', gates })
  const issues = state.intents.map(({ data }) => {
    const id = data.origin.source.taskId
    return { severity: 'warning', code: 'merge_in_progress', path: 'merge_intents:' + id,
      message: 'task ' + id + ' has a pending merge intent; rerun merge to finish' }
  })
  const indexDigest = checkReading(v, entry, 'index', 2, { ok: true, key, issues })
  const times = [confirmedAt, v.gateList.binding.observedAt, v.index.binding.observedAt, v.checkedAt, ctx.anchor.checkedAt]
  check(times.every((t,i) => !i || t >= times[i-1]), 'verification.checkedAt')
  check(leaseAt(q.lease, confirmedAt) && leaseAt(q.lease, v.checkedAt) && v.checkedAt < authority.expiresAt, 'qualification')
  return { ...pick(v, 'operationId recoveryId roundId qualificationDigest checkedAt snapshotRef'),
    sequence: confirmed.sequence, confirmedDigest: confirmed.digest, gateDigest, indexDigest }
}

function verifyReview(ctx, op, steps) {
  const close = steps[2]
  if (!op.verification) return check(!close, 'verification')
  check(steps[1]?.confirmedAt, 'verification')
  const readings = checkReview(ctx, op, steps[1], op.verification)
  if (!close?.confirmedAt) {
    equal(ctx.pack.reviewReadings, op.verification, 'reviewReadings')
    equal(ctx.anchor.verifiedReadings, readings, 'trusted.verifiedReadings')
  }
  if (close) check(op.verification.checkedAt <= close.proposal.proposedAt, 'closure')
}

function checkStage(ctx, op, step, index, first) {
  const { proposal, before, previous, store, confirmedAt, pending } = step
  const { stageRecord: stage, proposedAt } = proposal
  const { scene, authority, receipt, result, events, snapshotRef, marker } = stage
  const { repository, checkedAt, commonDir } = ctx.anchor
  const { storeId } = store.identity
  const phase = phases[index]
  equal(snapshotRef, step.inventory.find(r => r.storeId === storeId).snapshotRef, 'snapshotRef')
  equal(marker, { repository, sequence: previous.sequence + 1, recoveryId: op.recoveryId, phase }, 'stage.marker')
  equal(stage.intent, index === 2 ? null : op.origin.original, 'stage.intent')
  equal(op[phase], step.after ? stage : null, phase)
  equal([stage.observedAt, scene.observedAt], [proposedAt, proposedAt], 'observedAt')
  check(previous.confirmedAt <= proposedAt && proposedAt <= (confirmedAt ?? checkedAt), 'proposedAt')
  checkScene(op, scene, index > 0, before)
  checkAuthority(op, stage, previous)
  equal([authority, receipt, scene.remote], [first.authority, first.receipt, first.scene.remote], 'stage.history')
  equal(scene.lease, dataAt(before, 'leases', 'plan'), 'scene.lease')
  if (index !== 1) check(!result && !events.length, 'stage.result')
  const common = { ...marker, storeId, ...pick(op, 'planKey taskId operationId'),
    previousSequence: previous.sequence, previousDigest: previous.digest, snapshotRef }
  const state = structuredClone(before)
  const effects = applyStage(ctx, state, op, step, index)
  equal(proposal, { ...common, proposedAt, stageRecord: stage, changes: diff(before, state) }, 'proposal', 'changes')
  equal(pending.marker, { ...common, commonDir, ...effects, intentDigest: authority.intentDigest,
    authorityDigest: digest(authority), receiptDigest: digest(receipt), stateDigest: stateDigest(state),
    proposalDigest: digest(proposal) }, 'marker')
  if (step.after) equal(step.after, state, 'state')
}

function applyStage(ctx, state, op, step, index) {
  const stage = step.proposal.stageRecord
  const { marker, result, events, scene } = stage
  const { recoveryId, operationId } = op
  const sceneDigest = index ? digest(scene) : takeover(state, op, step)
  const projectionDigest = index === 1 ? register(state, op, stage, ctx.documents.get(step.store.identity.storeId)) : null
  const verificationDigest = index === 2 ? digest(op.verification) : null
  if (index === 2) setRow(state, 'closures', recoveryId, { recoveryId, operationId, verificationDigest, marker })
  setRow(state, 'recoveries', recoveryId, { ...pick(marker, 'phase sequence recoveryId'), operationId,
    intentDigest: stage.authority.intentDigest, stageDigest: digest(stage), origin: op.origin, result, projectionDigest })
  return { sceneDigest, resultDigest: result && digest(result), eventDigest: index === 1 ? digest(events) : null, verificationDigest }
}

function verifyStages(ctx, op, steps) {
  const first = steps[0].proposal.stageRecord
  for (const [i, step] of steps.entries()) checkStage(ctx, op, step, i, first)
  for (const key of phases.slice(steps.length)) check(op[key] === null, key)
  verifyReview(ctx, op, steps)
  const { live } = op
  equal(pick(live, 'remote inventory'), pick(first.scene, 'remote inventory'), 'live')
  equal(live.current.request, first.scene.current.request, 'live.request')
  if (op.closure && steps.at(-1).confirmedAt) return
  check(live.observedAt < first.authority.expiresAt, 'authority.expiresAt')
  if (op.takeover) check(leaseAt(live.lease, live.observedAt), 'live.lease')
}

function verifyOperation(ctx, op, steps) {
  const entry = ctx.pack.inventory.find(r => r.planKey === op.planKey)
  check(entry && steps.length <= 3, 'operation')
  checkOrigin(ctx, op, entry)
  const { live, operationId, taskId } = op
  const last = steps.at(-1)
  const state = ctx.stores.get(entry.storeId).state
  check(live.observedAt === ctx.anchor.checkedAt, 'live.observedAt')
  checkScene(op, live, !!op.registration, state)
  equal(live.lease, dataAt(state, 'leases', 'plan'), 'live.lease')
  equal(dataAt(state, 'intents', operationId), op.registration ? null : { origin: op.origin }, 'intents')
  if (last) verifyStages(ctx, op, steps)
  else check(![op.recoveryId, op.verification, live.current.request, op.takeover, op.registration, op.closure].some(Boolean), 'operation')
  return { operationId, taskId, phase: last?.pending.marker.phase ?? 'intent', status: last?.status ?? 'active',
    confirmed: ctx.anchor.confirmed, blocked: !op.closure || !last.confirmedAt, evidenceDigest: digest(op) }
}

function verifyAll(ctx) {
  const { pack, anchor } = ctx
  check(anchor.sourceId === 'synthetic-independent-v1', 'trusted.sourceId')
  equal(pick(pack, 'repository commonDir'), pick(anchor, 'repository commonDir'), 'repository')
  checkInventory(ctx)
  ctx.stores = new Map(pack.stores.map(s => [s.identity.storeId, s]))
  const records = bindCommits(ctx, checkChain(ctx))
  for (const e of pack.inventory) checkState(ctx.stores.get(e.storeId).state, e, ctx.documents.get(e.storeId))
  const ops = pack.operations
  unique(ops, op => op.operationId, 'operations')
  unique(ops, op => op.taskId, 'taskId')
  unique(ops.filter(op => op.recoveryId), op => op.recoveryId, 'recoveryId')
  check(records.every(r => ops.some(op => op.operationId === r.pending.marker.operationId)), 'commits')
  const active = ops.filter(op => op.verification && !(op.closure && !pack.pending))
  check(active.length <= 1 && !!active.length === !!pack.reviewReadings && !!pack.reviewReadings === !!anchor.verifiedReadings, 'reviewReadings')
  const issues = []
  const summaries = []
  for (const op of ops) {
    const steps = records.filter(r => r.pending.marker.operationId === op.operationId)
    try {
      summaries.push(verifyOperation(ctx, op, steps))
    } catch (error) {
      if (!(error instanceof Invalid)) throw error
      issues.push({ ...pick(op, 'planKey taskId operationId'), phase: steps.at(-1)?.pending.marker.phase ?? 'intent', ...error.issue })
    }
  }
  const key = r => [r.planKey,r.taskId,r.operationId,r.phase,r.path,r.code].join('\0')
  const order = (a,b) => compareCodePoints(key(a), key(b))
  return { issues: issues.sort(order), summaries: summaries.sort(order) }
}

/** Compare bounded UTF-8 evidence with a separately authenticated reference.
 * The caller owns freshness and provenance. Diagnostics confer no authority.
 * Neither input is mutated. No external state is read or written.
 */
export function verifyManagedEvidence(snapshot, trusted) {
  try {
    return verifyAll(parseInputs(snapshot, trusted))
  } catch (error) {
    return { issues: [error instanceof Invalid ? error.issue : { path: 'snapshot', code: 'invalid' }], summaries: [] }
  }
}
