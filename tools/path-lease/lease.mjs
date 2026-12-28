import {
  CLOCK_ROLLBACK_TOLERANCE_MS, DEFAULT_TTL_MINUTES, ISSUE_PATTERN,
  MAX_TTL_MINUTES, MIN_TTL_MINUTES, PathLeaseError, PLAN_KEY_PATTERN,
  addMinutes, assertBaseRef, checkSymlinkFindings, nowIso, parseRequestPath,
  parseRequestPaths, pathsConflict, readChangesForCheck, sanitizeText,
  segmentPrefixConflict, uncoveredChangeDetails,
} from './paths.mjs'
import {
  SUPPORTED_USER_VERSION, closeStore, insertLeaseRow, openReadStore, openStore,
  readHeader, readLeasePaths, readLeasePathsMap, readLeaseRow, readLeaseRows,
  replaceLeasePaths, runReadTransaction, runWriteTransaction, setMaxSeenAt,
  updateLeaseRow, writeEvent,
} from './store.mjs'

const MAX_KEY_LENGTH = 200
const UTC_TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?(?:Z|\+00:00)$/u
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/u

function invalidRequest(message, details = null) {
  return new PathLeaseError('invalid_request', message, details, 2)
}

function requireText(label, value, pattern) {
  const valid = typeof value === 'string' && value.length > 0 &&
    value.length <= MAX_KEY_LENGTH && !CONTROL_CHARACTER.test(value) &&
    pattern.test(value)
  if (!valid) {
    throw invalidRequest(`${label} 格式无效：${sanitizeText(String(value))}`)
  }
  return value
}

/** Validate a plan key against the path-lease key grammar. */
export function validatePlanKey(planKey) {
  return requireText('--plan', planKey, PLAN_KEY_PATTERN)
}

/** Validate a task key against the path-lease key grammar. */
export function validateTaskKey(taskKey) {
  return requireText('--task', taskKey, PLAN_KEY_PATTERN)
}

/** Validate a holder session id without control characters or outer space. */
export function validateSession(session) {
  const valid = typeof session === 'string' && session.trim() === session &&
    session.length > 0 && session.length <= MAX_KEY_LENGTH &&
    !/\p{Cc}/u.test(session)
  if (!valid) throw invalidRequest(`--session 格式无效：${sanitizeText(String(session))}`)
  return session
}

function validateIssue(issue) {
  if (issue === null || issue === undefined) return null
  if (typeof issue !== 'string' || !ISSUE_PATTERN.test(issue)) {
    const shown = sanitizeText(String(issue))
    throw invalidRequest(`--issue 格式无效：${shown}（应为 DSHC-数字）`)
  }
  return issue
}

function validateGeneration(generation) {
  if (!Number.isSafeInteger(generation) || generation < 1) {
    const shown = sanitizeText(String(generation))
    throw invalidRequest(`--generation 必须是正整数：${shown}`)
  }
  return generation
}

function resolveTtl(ttlMinutes) {
  if (ttlMinutes === null || ttlMinutes === undefined) {
    return { minutes: DEFAULT_TTL_MINUTES, explicit: false }
  }
  const valid = Number.isSafeInteger(ttlMinutes) &&
    ttlMinutes >= MIN_TTL_MINUTES && ttlMinutes <= MAX_TTL_MINUTES
  if (!valid) {
    throw invalidRequest(`--ttl-minutes 必须是 ${MIN_TTL_MINUTES} 到 ${MAX_TTL_MINUTES} 的整数`)
  }
  return { minutes: ttlMinutes, explicit: true }
}

function validateIdentity({ planKey, taskKey, session, generation = null }) {
  validatePlanKey(planKey)
  validateTaskKey(taskKey)
  validateSession(session)
  if (generation !== null) validateGeneration(generation)
  return `${planKey}:${taskKey}`
}

function rowRecord(row) {
  return {
    leaseId: row.lease_id, planKey: row.plan_key, taskKey: row.task_key,
    issueIdentifier: row.issue_identifier ?? null, holderSession: row.holder_session,
    generation: row.generation, acquiredAt: row.acquired_at,
    heartbeatAt: row.heartbeat_at, expiresAt: row.expires_at,
    releasedAt: row.released_at ?? null, releaseReason: row.release_reason ?? null,
  }
}

function pathRecord(row) {
  return { pathKey: row.path_key ?? row.pathKey, display: row.display, kind: row.kind }
}

function leaseState(row, at) {
  if (row.releasedAt !== null) return 'released'
  return Date.parse(row.expiresAt) <= Date.parse(at) ? 'expired' : 'active'
}

function leaseView(row, paths, at) {
  return {
    leaseId: row.leaseId, planKey: row.planKey, taskKey: row.taskKey,
    issueIdentifier: row.issueIdentifier, holderSession: row.holderSession,
    generation: row.generation, acquiredAt: row.acquiredAt,
    heartbeatAt: row.heartbeatAt, expiresAt: row.expiresAt,
    releasedAt: row.releasedAt, releaseReason: row.releaseReason,
    state: leaseState(row, at),
    paths: paths.map((path) => ({ path: path.display, kind: path.kind })),
  }
}

function laterTimestamp(left, right) {
  return Date.parse(left) >= Date.parse(right) ? left : right
}

function expiryFor(at, ttl, existing, explicit) {
  const candidate = addMinutes(at, ttl.minutes)
  if (explicit || existing === null) return candidate
  return laterTimestamp(existing.expiresAt, candidate)
}

function pathSignature(paths) {
  return paths.map((path) => `${path.kind}\u0000${path.display.normalize('NFC')}`).sort().join('\u0001')
}

function loadUnreleasedEntries(db) {
  const rows = readLeaseRows(db, { unreleasedOnly: true }).map(rowRecord)
  const pathsBy = readLeasePathsMap(db, rows.map((row) => row.leaseId))
  return rows.map((row) => ({
    row, paths: (pathsBy.get(row.leaseId) ?? []).map(pathRecord),
  }))
}

function conflictPairs(candidatePaths, holderPaths) {
  const pairs = []
  for (const requested of candidatePaths) {
    for (const held of holderPaths) {
      if (!segmentPrefixConflict(requested.pathKey, held.pathKey)) continue
      pairs.push({ path: requested.display, holderPath: held.display })
    }
  }
  return pairs
}

function activeConflicts(candidatePaths, entries, at, excludeLeaseId) {
  const conflicts = []
  for (const entry of entries) {
    const row = entry.row
    if (row.leaseId === excludeLeaseId || row.releasedAt !== null) continue
    if (Date.parse(row.expiresAt) <= Date.parse(at)) continue
    const overlaps = conflictPairs(candidatePaths, entry.paths)
    if (overlaps.length === 0) continue
    conflicts.push({
      planKey: row.planKey, taskKey: row.taskKey,
      issueIdentifier: row.issueIdentifier, holderSession: row.holderSession,
      generation: row.generation, expiresAt: row.expiresAt, overlaps,
    })
  }
  return conflicts
}

function conflictError(conflicts) {
  const first = conflicts[0]
  const overlap = first.overlaps.map((pair) =>
    `${sanitizeText(pair.path)}（占用路径 ${sanitizeText(pair.holderPath)}）`,
  ).join('、')
  const planKey = sanitizeText(first.planKey)
  const taskKey = sanitizeText(first.taskKey)
  const holder = sanitizeText(first.holderSession)
  const message =
    `路径与任务 ${planKey}/${taskKey}（会话 ${holder}，到期 ${first.expiresAt}）` +
    `的有效租约冲突：${overlap}；请等待对方释放或到期，或改用不相交的路径`
  return new PathLeaseError('lease_conflict', message, { conflicts }, 1)
}

function writeLeaseEvent(db, at, kind, row, paths, reason) {
  writeEvent(db, {
    at, kind, leaseId: row.leaseId, planKey: row.planKey, taskKey: row.taskKey,
    holderSession: row.holderSession, generation: row.generation,
    paths, reason,
  })
}

function releaseExpiredRow(db, entry, at) {
  const released = { ...entry.row, releasedAt: at, releaseReason: 'expired' }
  updateLeaseRow(db, released)
  writeLeaseEvent(db, at, 'reclaimed', entry.row, entry.paths, 'expired')
}

function reclaimedView(entry, at, overlaps) {
  const expiredForMs = Math.max(0, Date.parse(at) - Date.parse(entry.row.expiresAt))
  return {
    planKey: entry.row.planKey, taskKey: entry.row.taskKey,
    issueIdentifier: entry.row.issueIdentifier,
    holderSession: entry.row.holderSession, generation: entry.row.generation,
    expiresAt: entry.row.expiresAt, expiredForMs,
    paths: entry.paths.map((path) => path.display), overlaps,
  }
}

function reclaimExpiredConflicts(db, leaseId, requested, entries, at) {
  const reclaimed = []
  for (const entry of entries) {
    const row = entry.row
    if (row.leaseId === leaseId || row.releasedAt !== null) continue
    if (Date.parse(row.expiresAt) > Date.parse(at)) continue
    const overlaps = conflictPairs(requested, entry.paths)
    if (overlaps.length === 0) continue
    releaseExpiredRow(db, entry, at)
    reclaimed.push(reclaimedView(entry, at, overlaps))
  }
  return reclaimed
}

function assertOwnDisjoint(db, leaseId, at) {
  const ownRaw = readLeaseRow(db, leaseId)
  if (ownRaw === null) return
  const own = rowRecord(ownRaw)
  if (leaseState(own, at) !== 'active') return
  const ownPaths = readLeasePaths(db, leaseId).map(pathRecord)
  for (const entry of loadUnreleasedEntries(db)) {
    if (entry.row.leaseId === leaseId) continue
    if (leaseState(entry.row, at) !== 'active') continue
    if (!pathsConflict(ownPaths, entry.paths)) continue
    const id = sanitizeText(leaseId)
    const other = sanitizeText(entry.row.leaseId)
    throw new PathLeaseError('invariant_violation',
      `内部不变量检查失败：租约 ${id} 与其他 Task 的有效路径重叠（${other}）`,
      { leaseId, otherLeaseId: entry.row.leaseId }, 2)
  }
}

function leaseNotHeld(leaseId, reason) {
  const id = sanitizeText(leaseId)
  return new PathLeaseError('lease_not_held',
    `租约 ${id} 已失效（${reason}）：请立即停止工作并重新执行 acquire 申请租约`,
    { leaseId, reason }, 1)
}

function leaseExpired(leaseId, expiresAt, session) {
  const id = sanitizeText(leaseId)
  const holder = sanitizeText(session)
  return new PathLeaseError('lease_expired',
    `租约 ${id} 已过期（到期 ${expiresAt}，会话 ${holder}）：` +
      '请立即停止工作并重新执行 acquire 申请租约',
    { leaseId, expiresAt }, 1)
}

function requireActiveLease(db, leaseId, session, generation, at) {
  const raw = readLeaseRow(db, leaseId)
  if (raw === null) throw leaseNotHeld(leaseId, '租约不存在')
  const row = rowRecord(raw)
  if (row.holderSession !== session || row.generation !== generation) {
    throw leaseNotHeld(leaseId, '会话或 generation 不匹配')
  }
  if (row.releasedAt !== null) throw leaseNotHeld(leaseId, row.releaseReason ?? '已释放')
  if (Date.parse(row.expiresAt) <= Date.parse(at)) {
    throw leaseExpired(leaseId, row.expiresAt, session)
  }
  return { row, paths: readLeasePaths(db, leaseId).map(pathRecord) }
}

function acquireWhileActive(db, existing, existingPaths, leaseId, session, issue, requested, ttl, at) {
  if (existing.holderSession !== session) {
    const id = sanitizeText(leaseId)
    const holder = sanitizeText(existing.holderSession)
    const message = `租约 ${id} 由会话 ${holder} 持有（generation ` +
      `${existing.generation}，到期 ${existing.expiresAt}）；请等待其释放或到期后再 acquire`
    throw new PathLeaseError('lease_held', message, {
      leaseId, holderSession: existing.holderSession,
      generation: existing.generation, expiresAt: existing.expiresAt,
    }, 1)
  }
  if (pathSignature(existingPaths) !== pathSignature(requested)) {
    const id = sanitizeText(leaseId)
    const message = `租约 ${id} 当前已持有不同的路径集合（generation ` +
      `${existing.generation}）；acquire 不修改集合，` +
      `请用 update --generation ${existing.generation} 更新路径`
    throw new PathLeaseError('path_set_changed', message, {
      leaseId, generation: existing.generation,
    }, 1)
  }
  const updated = {
    ...existing, heartbeatAt: at,
    expiresAt: expiryFor(at, ttl, existing, ttl.explicit),
    issueIdentifier: issue ?? existing.issueIdentifier,
  }
  updateLeaseRow(db, updated)
  writeLeaseEvent(db, at, 'renewed', updated, existingPaths, 'acquire-renew')
  assertOwnDisjoint(db, leaseId, at)
  return { acquired: false, reclaimed: [], row: updated, paths: existingPaths }
}

function acquiredRow(input) {
  const { leaseId, existing, planKey, taskKey, issue, session, at } = input
  const expiresAt = addMinutes(at, input.ttl.minutes)
  const acquired = {
    issueIdentifier: issue ?? existing?.issueIdentifier ?? null,
    holderSession: session, generation: (existing?.generation ?? 0) + 1,
    acquiredAt: at, heartbeatAt: at, expiresAt, releasedAt: null, releaseReason: null,
  }
  if (existing === null) return { leaseId, planKey, taskKey, ...acquired }
  return { ...existing, ...acquired }
}

function writeAcquiredLease(db, input) {
  const { leaseId, existing, existingPaths, planKey, taskKey, session, requested, explicit, at } = input
  const row = acquiredRow(input)
  let ownReclaimed = null
  if (existing !== null && existing.releasedAt === null) {
    ownReclaimed = {
      planKey: existing.planKey, taskKey: existing.taskKey,
      issueIdentifier: existing.issueIdentifier, holderSession: existing.holderSession,
      generation: existing.generation, expiresAt: existing.expiresAt,
      expiredForMs: Math.max(0, Date.parse(at) - Date.parse(existing.expiresAt)),
      paths: existingPaths.map((path) => path.display), overlaps: [],
    }
    writeLeaseEvent(db, at, 'reclaimed', existing, existingPaths, 'expired')
  }
  if (existing === null) insertLeaseRow(db, row)
  else updateLeaseRow(db, row)
  replaceLeasePaths(db, leaseId, requested)
  writeEvent(db, {
    at, kind: 'acquired', leaseId, planKey, taskKey,
    holderSession: session, generation: row.generation,
    paths: requested, reason: explicit ? 'ttl' : null,
  })
  return { row, paths: requested, ownReclaimed }
}

function formatDuration(ms) {
  if (ms < 60_000) return `${Math.ceil(ms / 1000)} 秒`
  return `${Math.round(ms / 60_000)} 分钟`
}

function reclaimedMessage(reclaimed) {
  if (reclaimed.length === 0) return null
  const parts = reclaimed.map((item) => {
    const planKey = sanitizeText(item.planKey)
    const taskKey = sanitizeText(item.taskKey)
    const session = sanitizeText(item.holderSession)
    const paths = item.paths.map(sanitizeText).join('、')
    return `${planKey}/${taskKey}（会话 ${session}，generation ${item.generation}，` +
      `路径 ${paths}，过期 ${formatDuration(item.expiredForMs)}）`
  })
  return `已回收过期租约：${parts.join('；')}`
}

function writeAcquiredResult(db, leaseId, input, at) {
  const written = writeAcquiredLease(db, input)
  assertOwnDisjoint(db, leaseId, at)
  const reclaimed = written.ownReclaimed === null
    ? input.reclaimed : [...input.reclaimed, written.ownReclaimed]
  const message = reclaimedMessage(reclaimed)
  const lease = leaseView(written.row, written.paths, at)
  return {
    ok: true, command: 'acquire', acquired: true, reclaimed,
    ...(message === null ? {} : { message }), lease,
  }
}

function openLeaseRequest(input, { issue, ttlMinutes, paths }) {
  const clock = input.clock ?? (() => new Date())
  const validatedIssue = validateIssue(issue)
  const ttl = resolveTtl(ttlMinutes)
  const requested = parseRequestPaths(input.root, paths)
  return { clock, validatedIssue, ttl, requested, db: openStore(input.dbPath) }
}

/** Acquire or renew a path lease for one plan task. */
export function acquireLease(input) {
  const { planKey, taskKey, issue = null, session, paths, ttlMinutes = null } = input
  const leaseId = validateIdentity({ planKey, taskKey, session })
  const { clock, validatedIssue, ttl, requested, db } =
    openLeaseRequest(input, { issue, ttlMinutes, paths })
  try {
    return runWriteTransaction(db, { clock }, ({ effectiveNow }) => {
      const existingRaw = readLeaseRow(db, leaseId)
      const existing = existingRaw === null ? null : rowRecord(existingRaw)
      const existingPaths = existingRaw === null ? []
        : readLeasePaths(db, leaseId).map(pathRecord)
      if (existing !== null && leaseState(existing, effectiveNow) === 'active') {
        const active = acquireWhileActive(db, existing, existingPaths, leaseId,
          session, validatedIssue, requested, ttl, effectiveNow)
        return {
          ok: true, command: 'acquire', acquired: active.acquired,
          reclaimed: active.reclaimed,
          lease: leaseView(active.row, active.paths, effectiveNow),
        }
      }
      const entries = loadUnreleasedEntries(db)
      const conflicts = activeConflicts(requested, entries, effectiveNow, leaseId)
      if (conflicts.length > 0) throw conflictError(conflicts)
      const reclaimed = reclaimExpiredConflicts(db, leaseId, requested, entries, effectiveNow)
      return writeAcquiredResult(db, leaseId, {
        leaseId, existing, existingPaths, planKey, taskKey, issue: validatedIssue,
        session, requested, ttl, explicit: ttl.explicit, reclaimed, at: effectiveNow,
      }, effectiveNow)
    })
  } finally {
    closeStore(db)
  }
}

/** Replace a lease's path set and advance its generation. */
export function updateLease(input) {
  const { planKey, taskKey, issue = null, session, generation, paths, ttlMinutes = null } = input
  const leaseId = validateIdentity({ planKey, taskKey, session, generation })
  const { clock, validatedIssue, ttl, requested, db } =
    openLeaseRequest(input, { issue, ttlMinutes, paths })
  try {
    return runWriteTransaction(db, { clock }, ({ effectiveNow }) => {
      const { row: existing } = requireActiveLease(db, leaseId, session, generation, effectiveNow)
      const entries = loadUnreleasedEntries(db)
      const conflicts = activeConflicts(requested, entries, effectiveNow, leaseId)
      if (conflicts.length > 0) throw conflictError(conflicts)
      const reclaimed = reclaimExpiredConflicts(db, leaseId, requested, entries, effectiveNow)
      const updated = {
        ...existing, issueIdentifier: validatedIssue ?? existing.issueIdentifier,
        generation: existing.generation + 1, heartbeatAt: effectiveNow,
        expiresAt: expiryFor(effectiveNow, ttl, existing, ttl.explicit),
      }
      updateLeaseRow(db, updated)
      replaceLeasePaths(db, leaseId, requested)
      writeLeaseEvent(db, effectiveNow, 'updated', updated, requested, 'path-set')
      assertOwnDisjoint(db, leaseId, effectiveNow)
      const message = reclaimedMessage(reclaimed)
      return {
        ok: true, command: 'update', reclaimed,
        ...(message === null ? {} : { message }),
        lease: leaseView(updated, requested, effectiveNow),
      }
    })
  } finally {
    closeStore(db)
  }
}

/** Extend an active lease without changing its holder or path set. */
export function renewLease(input) {
  const { dbPath, planKey, taskKey, session, generation, ttlMinutes = null } = input
  const clock = input.clock ?? (() => new Date())
  const leaseId = validateIdentity({ planKey, taskKey, session, generation })
  const ttl = resolveTtl(ttlMinutes)
  const db = openStore(dbPath)
  try {
    return runWriteTransaction(db, { clock }, ({ effectiveNow }) => {
      const { row, paths } = requireActiveLease(db, leaseId, session, generation, effectiveNow)
      const updated = {
        ...row, heartbeatAt: effectiveNow,
        expiresAt: expiryFor(effectiveNow, ttl, row, ttl.explicit),
      }
      updateLeaseRow(db, updated)
      writeLeaseEvent(db, effectiveNow, 'renewed', updated, paths, null)
      assertOwnDisjoint(db, leaseId, effectiveNow)
      return { ok: true, command: 'renew', lease: leaseView(updated, paths, effectiveNow) }
    })
  } finally {
    closeStore(db)
  }
}

/** Release an active or expired lease held by the matching session generation. */
export function releaseLease(input) {
  const { dbPath, planKey, taskKey, session, generation } = input
  const clock = input.clock ?? (() => new Date())
  const leaseId = validateIdentity({ planKey, taskKey, session, generation })
  const db = openStore(dbPath)
  try {
    return runWriteTransaction(db, { clock }, ({ effectiveNow }) => {
      const raw = readLeaseRow(db, leaseId)
      if (raw === null) throw leaseNotHeld(leaseId, '租约不存在')
      const row = rowRecord(raw)
      if (row.holderSession !== session || row.generation !== generation) {
        throw leaseNotHeld(leaseId, '会话或 generation 不匹配')
      }
      const paths = readLeasePaths(db, leaseId).map(pathRecord)
      if (row.releasedAt !== null) {
        if (row.releaseReason === 'released') {
          return {
            ok: true, command: 'release', released: false,
            lease: leaseView(row, paths, effectiveNow),
          }
        }
        throw leaseNotHeld(leaseId, row.releaseReason ?? '已释放')
      }
      const released = { ...row, releasedAt: effectiveNow, releaseReason: 'released' }
      updateLeaseRow(db, released)
      writeLeaseEvent(db, effectiveNow, 'released', released, paths, 'released')
      return {
        ok: true, command: 'release', released: true,
        lease: leaseView(released, paths, effectiveNow),
      }
    })
  } finally {
    closeStore(db)
  }
}

function readClockState(db, clock) {
  const header = readHeader(db)
  const now = nowIso(clock)
  const nowMs = Date.parse(now)
  const maxMs = header.maxSeenAt === null ? Number.NaN : Date.parse(header.maxSeenAt)
  const regressed = Number.isFinite(maxMs) && nowMs + CLOCK_ROLLBACK_TOLERANCE_MS < maxMs
  const effectiveNow = Number.isFinite(maxMs) && maxMs > nowMs ? header.maxSeenAt : now
  const warnings = []
  if (regressed) {
    warnings.push({
      code: 'clock_regressed',
      message: `检测到时钟回拨：当前时间 ${now} 早于见过最大时间 ` +
        `${header.maxSeenAt} 超过 60 秒；读命令继续，写命令会被拒绝，` +
        '恢复请用 clock-reset --to <真实时间> --yes',
      details: { now, maxSeenAt: header.maxSeenAt },
    })
  }
  if (header.versionMismatch) {
    warnings.push({
      code: 'store_version_unsupported',
      message: `共享库 user_version=${String(header.userVersion)} ` +
        '超出当前 CLI 支持范围，读命令继续展示；写命令会被拒绝',
    })
  }
  if (header.rulesMismatch) {
    const fold = String(header.foldVersion)
    const conflict = String(header.conflictVersion)
    warnings.push({
      code: 'rules_version_mismatch',
      message: `共享库规则版本（fold=${fold}，conflict=${conflict}）` +
        '与当前 CLI 不一致，读命令继续展示；写命令会被拒绝',
    })
  }
  return {
    header, effectiveNow, warnings, regressed,
    rulesMismatch: header.rulesMismatch,
    storeVersionMismatch: header.versionMismatch,
  }
}

function clockFields(clockState) {
  return {
    warnings: clockState.warnings, maxSeenAt: clockState.header.maxSeenAt,
    clockRegressed: clockState.regressed, rulesMismatch: clockState.rulesMismatch,
    storeVersionMismatch: clockState.storeVersionMismatch,
  }
}

function readLeaseList(db, { planKey, all, clock }) {
  const clockState = readClockState(db, clock)
  const rows = readLeaseRows(db, { planKey }).map(rowRecord)
  const pathsBy = readLeasePathsMap(db, rows.map((row) => row.leaseId))
  const leases = rows
    .filter((row) => all || leaseState(row, clockState.effectiveNow) === 'active')
    .map((row) => leaseView(row,
      (pathsBy.get(row.leaseId) ?? []).map(pathRecord), clockState.effectiveNow))
  return {
    ok: true, command: 'list', database: 'present', ...clockFields(clockState), leases,
  }
}

/** List active leases, or all leases when requested. */
export function listLeases(input) {
  const { dbPath, all = false } = input
  const clock = input.clock ?? (() => new Date())
  const planKey = input.planKey ?? null
  if (planKey !== null) validatePlanKey(planKey)
  const db = openReadStore(dbPath)
  if (db === null) {
    return {
      ok: true, command: 'list', database: 'missing', warnings: [],
      maxSeenAt: null, clockRegressed: false, rulesMismatch: false,
      storeVersionMismatch: false, leases: [],
    }
  }
  try {
    return runReadTransaction(db, () => readLeaseList(db, { planKey, all, clock }))
  } finally {
    closeStore(db)
  }
}

function whoOccupants(db, query, clockState) {
  const rows = readLeaseRows(db, { unreleasedOnly: true }).map(rowRecord)
  const pathsBy = readLeasePathsMap(db, rows.map((row) => row.leaseId))
  const occupants = []
  for (const row of rows) {
    const paths = (pathsBy.get(row.leaseId) ?? []).map(pathRecord)
    const overlaps = conflictPairs([query], paths)
    if (overlaps.length === 0) continue
    occupants.push({ ...leaseView(row, paths, clockState.effectiveNow), overlaps })
  }
  return occupants
}

/** Find leases overlapping one requested path. */
export function whoLease(input) {
  const { dbPath } = input
  const clock = input.clock ?? (() => new Date())
  const query = parseRequestPath(input.path)
  const db = openReadStore(dbPath)
  if (db === null) {
    return {
      ok: true, command: 'who', database: 'missing', path: query.display,
      warnings: [], maxSeenAt: null, clockRegressed: false, rulesMismatch: false,
      storeVersionMismatch: false, occupants: [],
    }
  }
  try {
    return runReadTransaction(db, () => {
      const clockState = readClockState(db, clock)
      return {
        ok: true, command: 'who', database: 'present', path: query.display,
        ...clockFields(clockState), occupants: whoOccupants(db, query, clockState),
      }
    })
  } finally {
    closeStore(db)
  }
}

function assertCheckStoreCompatible(clockState) {
  const header = clockState.header
  if (header.userVersion !== SUPPORTED_USER_VERSION) {
    const unsupported = sanitizeText(String(header.userVersion))
    throw new PathLeaseError('store_version_unsupported',
      `共享库版本 ${unsupported} 不受支持（当前 CLI 支持 ` +
        `${SUPPORTED_USER_VERSION}），已拒绝检查；请改用匹配版本的 CLI`,
      { userVersion: header.userVersion, supported: SUPPORTED_USER_VERSION }, 2)
  }
  if (header.rulesMismatch) {
    const fold = sanitizeText(String(header.foldVersion))
    const conflict = sanitizeText(String(header.conflictVersion))
    throw new PathLeaseError('rules_version_mismatch',
      `共享库规则版本（fold=${fold}，conflict=${conflict}）` +
        '与当前 CLI 不一致，已拒绝检查；请改用匹配版本的入口',
      { foldVersion: header.foldVersion, conflictVersion: header.conflictVersion }, 2)
  }
}

function checkFailureFromChanges(changes, findings, outOfLeaseDetails, hint, id) {
  const uncommitted = {
    uncommittedChanges: changes.uncommittedChanges.length > 0,
    uncommittedPaths: changes.uncommittedChanges,
  }
  if (findings.length > 0) {
    const names = findings.map(sanitizeText).join('、')
    throw new PathLeaseError('symlink_in_lease',
      `改动或租约目录中出现软链接：${names}；` +
        `路径租约不接受软链接，请移除软链接后再检查${hint}`,
      { symlinkFindings: findings, ...uncommitted }, 1)
  }
  if (outOfLeaseDetails.length > 0) {
    const outOfLease = outOfLeaseDetails.map((entry) => entry.path)
    const spellingMismatch = outOfLeaseDetails
      .filter((entry) => entry.reason === 'spelling_mismatch')
      .map((entry) => entry.path)
    const names = outOfLease.map(sanitizeText).join('、')
    const spellingHint = spellingMismatch.length === 0
      ? ''
      : `；其中 ${spellingMismatch.map(sanitizeText).join('、')} ` +
        '写法和租约不一致（spelling_mismatch），覆盖要求 NFC 后逐字一致'
    const leaseId = sanitizeText(id)
    throw new PathLeaseError('out_of_lease',
      `以下已提交改动不在任务 ${leaseId} 的路径租约内：${names}` +
        `${spellingHint}；请收窄改动，或用 update 扩大租约后再检查${hint}`,
      { outOfLease, outOfLeaseDetails, ...uncommitted }, 1)
  }
}

/** Verify committed changes from base are covered by the task lease. */
export function checkLease(input) {
  const { dbPath, root, planKey, taskKey, session, generation, base } = input
  const clock = input.clock ?? (() => new Date())
  const leaseId = validateIdentity({ planKey, taskKey, session, generation })
  assertBaseRef(root, base)
  const db = openReadStore(dbPath)
  if (db === null) throw leaseNotHeld(leaseId, '共享租约库不存在')
  let leaseInfo
  try {
    leaseInfo = runReadTransaction(db, () => {
      const clockState = readClockState(db, clock)
      assertCheckStoreCompatible(clockState)
      const { row, paths } = requireActiveLease(
        db, leaseId, session, generation, clockState.effectiveNow)
      return {
        row, paths, at: clockState.effectiveNow,
        ...clockFields(clockState),
      }
    })
  } finally {
    closeStore(db)
  }
  const changes = readChangesForCheck(root, base)
  const findings = checkSymlinkFindings(root, leaseInfo.paths, changes)
  const outOfLease = uncoveredChangeDetails(leaseInfo.paths, changes.changed)
  const dirty = changes.uncommittedChanges
  const hint = dirty.length > 0
    ? `；提示：工作区有未提交改动（${dirty.map(sanitizeText).join('、')}），` +
      'check 只检查已提交改动'
    : ''
  checkFailureFromChanges(changes, findings, outOfLease, hint, leaseId)
  return {
    ok: true, command: 'check',
    lease: leaseView(leaseInfo.row, leaseInfo.paths, leaseInfo.at),
    changed: changes.changed, covered: true,
    uncommittedChanges: dirty.length > 0, uncommittedPaths: dirty,
    warnings: leaseInfo.warnings, clockRegressed: leaseInfo.clockRegressed,
    rulesMismatch: leaseInfo.rulesMismatch,
    storeVersionMismatch: leaseInfo.storeVersionMismatch,
  }
}

function resetTimestamp(to) {
  const match = typeof to === 'string' ? UTC_TIMESTAMP.exec(to) : null
  if (!match) throw invalidRequest('--to 需要有效的 UTC ISO 时间')
  const canonical = `${match[1]}.${(match[2] ?? '').padEnd(3, '0')}Z`
  const date = new Date(canonical)
  // Date.parse can roll an invalid calendar date into the next month.
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== canonical) {
    throw invalidRequest('--to 需要有效的 UTC ISO 时间')
  }
  return canonical
}

function assertResetTime(to, now) {
  if (Date.parse(to) > Date.parse(now)) throw invalidRequest('--to 不能晚于当前时间')
}

/** Release all unreleased leases and reset the shared clock watermark. */
export function clockResetLeases(input) {
  const { dbPath, to, yes = false } = input
  const clock = input.clock ?? (() => new Date())
  if (yes !== true) throw invalidRequest('clock-reset 需要 --yes 明确确认')
  const toIso = resetTimestamp(to)
  assertResetTime(toIso, nowIso(clock))
  const db = openStore(dbPath)
  try {
    return runWriteTransaction(db, { clock, skipClockGuard: true },
      ({ db: txDb, now: txNow }) => {
        assertResetTime(toIso, txNow)
        const affected = []
        for (const entry of loadUnreleasedEntries(txDb)) {
          const released = { ...entry.row, releasedAt: txNow, releaseReason: 'clock_reset' }
          updateLeaseRow(txDb, released)
          writeLeaseEvent(txDb, txNow, 'clock_reset', entry.row, entry.paths, 'clock_reset')
          affected.push({
            planKey: entry.row.planKey, taskKey: entry.row.taskKey,
            leaseId: entry.row.leaseId, holderSession: entry.row.holderSession,
            generation: entry.row.generation,
            paths: entry.paths.map((path) => path.display),
          })
        }
        setMaxSeenAt(txDb, toIso)
        return { ok: true, command: 'clock-reset', maxSeenAt: toIso, affected }
      })
  } finally {
    closeStore(db)
  }
}
