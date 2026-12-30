import { posix } from 'node:path'
import { isLowerHexSha, isUtcTimestamp, PLAN_KEY_PATTERN } from './format.mjs'
import { canonicalJson } from './snapshot.mjs'

export const protocol = 'pt-managed-evidence/v3'
const KiB = 1024
export const phases = ['takeover', 'registration', 'closure']
export const collections = 'registrations intents leases assignments submissions reviews merges events approvals receipts gates recoveries taskStates closures'.split(' ')
export const singles = ['eventHead', 'snapshotMeta']
const text = value => typeof value === 'string' && value.trim() && !value.includes('\0')
const positive = n => Number.isSafeInteger(n) && n > 0
const time = s => isUtcTimestamp(s) && new Date(s).toISOString() === s
export const sha = s => isLowerHexSha(s) && s !== '0'.repeat(40)
const absolute = s => text(s) && s !== '/' && posix.isAbsolute(s) && posix.normalize(s) === s && !s.endsWith('/')
export class Invalid extends Error {
  constructor(path, code) {
    super(code)
    this.issue = { path, code }
  }
}

export function check(condition, path, code = 'mismatch') {
  if (!condition) throw new Invalid(path, code)
}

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
    if (object) {
      check(!Object.hasOwn(result, key), cursor.path, 'duplicate_key')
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
  const value = JSON.parse(raw)
  if (typeof value === 'number') check(Number.isSafeInteger(value) && String(value) === raw && value >= 0, cursor.path, 'invalid_number')
  return value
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

export const isTaskKey = v => text(v) && /^[A-Za-z0-9][A-Za-z0-9_]*-?[1-9][0-9]*$/u.test(v)

const primitives = {
  text, pos: positive, time, sha, abs: absolute, iso: isUtcTimestamp,
  count: Number.isSafeInteger, bool: v => typeof v === 'boolean',
  hash: v => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v),
  key: v => text(v) && PLAN_KEY_PATTERN.test(v),
  task: isTaskKey,
  raw: v => typeof v === 'string', nil: v => v === null,
}

// Bare fields require text. ? permits null, [] denotes arrays.
const repo = 'repository commonDir:abs'
const store = 'planKey:key storeId path:abs schemaVersion:pos'
const history = 'sequence:pos previousDigest:hash registrationDigest:hash'
const holder = 'session generation:pos'
const task = 'planKey:key taskId:task'
export const operation = 'operationId recoveryId'
const scope = task + ' ' + operation
const identity = repo + ' ' + task + ' branch root:abs'
const checkout = 'gitDir:abs device:count inode:pos'
const registration = identity + ' baseSha:sha operationId creationId ' + checkout + ' stage assignmentId?'
const stepKeys = 'storeId ' + scope + ' phase previousSequence:pos previousDigest:hash sequence:pos'
const rowTypes = { merges: 'merge', receipts: 'receipt', assignments: 'assignment', leases: 'lease', events: 'event' }
const subject = 'taskId:task seq:pos'
const reading = operation + ' roundId qualificationDigest:hash'
const original = 'kind operationId key? ' + holder + ' ' + task + ' branch head:sha creationId'
const proof = 'snapshotRef:ref sequence:pos confirmedDigest:hash'
const remoteTarget = 'host repoId:pos repo base branch'
const schemas = {
  get managed() { return this.source + ' baseSha:sha ' + checkout },
  snapshot: 'protocol ' + repo + ' inventory:entry[] chain:chain[] stores:store[] operations:operation[] planSnapshots:document[] pending:pending? proposal:proposal? reviewReadings:verification?',
  trusted: 'protocol ' + repo + ' sourceId checkedAt:time confirmed:point pending:pending? inventoryDigest:hash snapshotRefs:ref[] verifiedReadings:readings?',
  point: 'sequence:pos digest:hash inventoryDigest:hash confirmedAt:time',
  ref: repo + ' planKey:key storeId schemaVersion:pos documentVersion:pos snapshotSequence:pos capturedAt:time checksum documentDigest:hash',
  entry: store + ' lastSequence:pos lastCommitDigest:hash? stateDigest:hash snapshotRef:ref',
  identity: store,
  document: 'ref:ref document:encoded',
  chain: 'sequence:pos inventory:entry[] confirmedAt:time digest:hash',
  next: 'previousSequence:pos previousDigest:hash sequence:pos marker:marker inventory:entry[] inventoryDigest:hash confirmedAt:time digest:hash',
  pending: 'marker:marker proposalDigest:hash candidateInventory:entry[] candidateDigest:hash',
  marker: repo + ' ' + stepKeys + ' intentDigest:hash authorityDigest:hash receiptDigest:hash sceneDigest:hash resultDigest:hash? eventDigest:hash? verificationDigest:hash? stateDigest:hash proposalDigest:hash snapshotRef:ref',
  link: 'repository sequence:pos recoveryId phase',
  proposal: 'repository ' + stepKeys + ' proposedAt:time snapshotRef:ref stageRecord:stage changes:change[]',
  change: 'collection id before:row? after:row?',
  store: 'identity:identity commits:commit[] state:state',
  commit: 'marker:marker commitDigest:hash appliedProposal:proposal',
  state: [...collections.map(k => k + ':row[]'), ...singles.map(k => k + ':row')].join(' '),
  row: 'kind id digest:hash data:record',
  operation: 'kind ' + scope + '? origin:origin ' + phases.map(k => k + ':stage?').join(' ') + ' verification:verification? live:scene',
  origin: 'mode source:source repositoryBinding:mapping target:target original:original history:history',
  history,
  target: task + ' branch number ref planRef baseSha:sha main:abs relativePath root:abs',
  mapping: repo + ' main:abs root:abs branch head:sha host repoId:pos repo',
  source: identity + ' head:sha creationId? creationOperationId? operationId ' + holder + ' intentDigest:hash mode origin frozen:bool stage assignmentId? managedHistory:bool git:git identity:registration? repositoryBinding:mapping ' + history + ' reviewDigest:hash? reservation:reservation? removal:removal?',
  registration,
  reservation: 'id creationId operationId ' + holder + ' taskId:task root:abs baseSha:sha assignmentId:nil delivered:bool taskLease:nil',
  removal: 'approval:deletion registration:registration observed:removalScene request:deleteRequest receipt:deleteReceipt',
  deletion: registration + ' creationOperationId id purpose ' + holder + ' head:sha sequence:pos inventoryDigest:hash expiresAt:time consumed:bool',
  deleteRequest: 'repository ' + task + ' creationId root:abs operationId',
  deleteReceipt: 'operationId creationId creationOperationId approvalId approvalDigest:hash inventoryDigest:hash head:sha consumedAt:time',
  removalScene: 'identity:registration unique:bool head:sha now:time sequence:pos window:window inventory:manifest authority:holder git:clean leases:nil[] assignments:nil[] intents:nil[] operations:nil[] merge:terminal? initialization:initialization?',
  holder,
  clean: 'linked:bool clean:bool locked:bool detached:bool submodules:bool sparse:bool hiddenIndex:bool inProgress:bool',
  terminal: 'head:sha commit:sha ' + task + ' branch creationId onPlanHistory:bool',
  initialization: 'operationId failed:bool ended:bool',
  original: 'kind task_id:task intent_id pr:pos head:sha review_marker:encoded review_submitted_at:iso plan_session started_at:iso idempotency_key? binding:encoded',
  create: original + ' reservationId',
  remove: original + ' approvalId inventoryDigest:hash',
  binding: 'request:request requestHash:hash target:remoteTarget seq:pos key? intentId? review:review submittedAt:iso checksum:hash',
  request: 'command key:key taskId:task pr:pos planSession planGeneration:pos',
  remoteTarget,
  review: 'markerVersion verdict headSha:sha reviewer model',
  stage: 'marker:link observedAt:time scene:scene intent:original? authority:authority receipt:receipt result:result? events:event[] snapshotRef:ref',
  scene: 'observedAt:time identity:registration? git:git inventory:manifest head:sha remote:remote? disk:bool gitListed:bool current:current assignment:assignment? lease:lease window:window',
  git: 'complete:bool unique:bool branch root:abs head:sha',
  manifest: 'complete:bool includesIgnored:bool items:item[]',
  item: 'path source type ignored:bool before:hash? after:hash operation? link? target:abs? targetId?',
  current: 'stage assignmentId? creationId? operationId reservationId? delivered:bool taskLease:lease? request:recoveryRequest? frozen:bool bound:bool stepVerified:bool',
  recoveryRequest: 'recoveryId ' + holder + ' key? approvalId',
  window: 'exclusive:bool complete:bool writersStopped:bool childrenStopped:bool ancestorsOutside:bool processesStopped:bool',
  remote: 'view:remoteRead rest:remoteRead commit:sha complete:bool shallow:bool parents:sha[] localParents:sha[] chain:sha[] tip:sha',
  remoteRead: remoteTarget + ' pr:pos head:sha state mergedAt:iso',
  authority: 'id ' + identity + ' creationId? mode ' + holder + ' head:sha purpose ' + operation + ' successor nextGeneration:pos intentDigest:hash previousSequence:pos sequence:pos approvalId repositoryDigest:hash sourceDigest:hash inventoryDigest:hash issuedAt:time expiresAt:time action',
  receipt: 'recoveryId operationId approvalId approvalDigest:hash intentDigest:hash generation:pos sequence:pos consumedAt:time marker:link',
  result: 'operationId taskId:task intentDigest:hash recoveryId stage creationId? eventSeq:pos? head:sha commit:sha? submissionSeq:pos? pr:pos?',
  lease: holder + ' recoveryId? acquiredAt:time expiresAt:time releasedAt:time?',
  assignment: 'assignmentId taskId:task releasedAt:time?',
  merge: 'task_id:task submission_seq:pos pr:pos head:sha merge_commit:sha merged_at:time merged_event_seq:pos binding:encoded command:command?',
  command: 'key request:request requestHash:hash result:commandResult',
  commandResult: 'ok:bool command key taskId:task pr:pos head:sha mergeCommit:sha submissionSeq:pos mergedAt:time status',
  event: 'seq:pos at:iso projectId type actor payload:payload hash:hash',
  transition: 'taskId:task from to cause note:raw?',
  release: 'assignmentId reason',
  taskStates: 'taskId:task status',
  eventHead: 'seq:count hash:hash',
  snapshotMeta: 'plan_key:key snapshot_checksum snapshot_content_digest',
  gates: 'gateId taskId:task? question options:text[] openedBy openedAt:iso answer? answeredBy? answeredAt:iso? open:bool',
  submissions: subject + ' head:sha assignmentId submittedAt:iso',
  reviews: subject + ' verdict reviewedAt:iso',
  intents: 'origin:origin',
  registrations: 'identity:registration reserved:bool',
  approvals: 'authority:authority consumed:bool',
  recoveries: 'recoveryId operationId phase sequence:pos intentDigest:hash stageDigest:hash origin:origin result:result? projectionDigest:hash?',
  closures: 'recoveryId operationId verificationDigest:hash marker:link',
  verification: reading + ' confirmed:point storeId snapshotRef:ref qualification:qualification resultDigest:hash eventDigest:hash gateList:reading index:reading checkedAt:time',
  qualification: 'recoveryId successor generation:pos lease:lease authorityDigest:hash receiptDigest:hash frozen:bool confirmed:point snapshotRef:ref',
  reading: 'exitCode:count stdout:encoded stdoutDigest:hash binding:readingBinding',
  readingBinding: repo + ' planKey:key storeId path:abs ' + proof + ' stateDigest:hash ' + reading + ' command ordinal:pos observedAt:time stdoutDigest:hash exitCode:count',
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
  if (name === 'binding' && value.mergedAt) spec += ' mergedAt:iso'
  if (name === 'request' && value.command === 'merge.register') spec += ' target:remoteTarget seq:pos head:sha'
  return new Map(spec.split(' ').map(field => {
    const [key, kind = 'text'] = field.replace(/^(\w+)\?$/u, '$1:text?').split(':')
    return [key, kind]
  }))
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
  const keys = Object.keys(value)
  check(spec.size === keys.length, path, 'fields')
  // The parser retains input order, including embedded CLI output.
  for (const key of keys) {
    check(spec.has(key), path + '.' + key, 'fields')
    shape(spec.get(key), value[key], path + '.' + key, value, ctx)
  }
}

function encoded(value, path, parent, { budget, documents }) {
  const cli = Object.hasOwn(parent, 'stdout')
  const item = parse(value, path, budget, !cli)
  if (cli) return shape(['gateOutput', 'indexOutput'][parent.binding.ordinal - 1], item, path)
  if (parent.ref) return documents.set(parent.ref, item)
  shape(parent.review_marker === value ? 'review' : 'binding', item, path)
}

export function parseInputs(snapshot, trusted) {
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
