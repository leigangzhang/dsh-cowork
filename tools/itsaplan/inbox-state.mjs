import { createHash } from 'node:crypto'
import { openCurrentReadOnlyStore, withMigratedTransaction } from '../plan/store.mjs'

const DIGEST = /^[a-f0-9]{64}$/u
const MAX_VERSIONS = 100_000

function requireValid(valid) {
  if (!valid) throw new Error('inbox 状态或游标无效')
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex')
}

function binding(scope) {
  const values = [scope.key, scope.actor, scope.project, scope.initiative, scope.document]
  requireValid(values.every((v) => Number.isSafeInteger(v) || (typeof v === 'string' && v.length > 0)))
  return hash(JSON.stringify(values))
}

function versions(values) {
  requireValid(Array.isArray(values) && values.length <= MAX_VERSIONS)
  requireValid(values.every((v) => typeof v === 'string' && DIGEST.test(v)))
  return [...new Set(values)].sort()
}

function readState(db, scope) {
  const empty = { generation: 0, confirmed: [], pending: [], issued: null, acknowledged: null }
  const registered = db.prepare("SELECT value FROM meta WHERE key = 'plan_key'").get()
  requireValid(registered === undefined || registered.value === scope.key)
  if (db.pragma('user_version', { simple: true }) < 7) return empty
  const row = db.prepare('SELECT * FROM inbox_state WHERE plan_key = ?').get(scope.key)
  if (!row) return empty
  requireValid(row.binding === binding(scope) && Number.isSafeInteger(row.generation))
  const pending = versions(JSON.parse(row.pending))
  requireValid(row.issued !== null || pending.length === 0)
  for (const digest of [row.issued, row.acknowledged]) {
    requireValid(digest === null || DIGEST.test(digest))
  }
  return {
    generation: row.generation, confirmed: versions(JSON.parse(row.confirmed)),
    pending, issued: row.issued, acknowledged: row.acknowledged,
  }
}

export function readInbox(path, scope) {
  const db = openCurrentReadOnlyStore(path)
  try {
    return readState(db, scope)
  } finally {
    db.close()
  }
}

function persist(db, scope, state) {
  db.prepare(`
    INSERT INTO inbox_state (plan_key, binding, generation, confirmed, pending, issued, acknowledged)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(plan_key) DO UPDATE SET generation=excluded.generation, confirmed=excluded.confirmed,
      pending=excluded.pending, issued=excluded.issued, acknowledged=excluded.acknowledged
  `).run(scope.key, binding(scope), state.generation + 1, JSON.stringify(state.confirmed),
    JSON.stringify(state.pending), state.issued, state.acknowledged)
}

// Output must have completed before this transaction. A competing list or ack invalidates the read.
export function issueCursor(path, scope, initial, cursor, batch) {
  requireValid(DIGEST.test(cursor))
  withMigratedTransaction(path, (db) => {
    const current = readState(db, scope)
    requireValid(current.generation === initial.generation)
    const pending = versions(batch)
    versions([...current.confirmed, ...pending])
    persist(db, scope, { ...current, pending, issued: hash(cursor), acknowledged: null })
  })
}

export function acknowledge(path, scope, cursor) {
  requireValid(DIGEST.test(cursor))
  const digest = hash(cursor)
  const initial = readInbox(path, scope)
  requireValid(initial.issued === digest || initial.acknowledged === digest)
  withMigratedTransaction(path, (db) => {
    const current = readState(db, scope)
    if (current.acknowledged === digest) return
    requireValid(current.issued === digest)
    const confirmed = versions([...current.confirmed, ...current.pending])
    persist(db, scope, { ...current, confirmed, pending: [], issued: null, acknowledged: digest })
  })
}
