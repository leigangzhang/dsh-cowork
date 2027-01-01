import { legacyStore } from './plan-merge-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { finishChecksum } from '../../tools/plan/snapshot.mjs'
import { applySync, at, fixture, task, withStore } from '../support/fake-itsaplan.mjs'

const ids = { base_sha: 3, head_sha: 4, pr: 5, exec_session: 6, branch: 1, review: 7 }
const columns = { pending: '6', ready: '7', running: '8', done: '9', cancelled: '10' }
const fields = [...Object.keys(ids), 'startDate', 'dueDate', 'column']
const faults = ['none', 'none', 'none', 'drop', 'late', 'server', 'conflict', 'invalid', 'auth', 'refused', 'mismatch']
const epoch = Date.parse(at)
const day = '2026-03-07'
const head = 'c'.repeat(40)
const base = 'd'.repeat(40)
const finish = { by: 'test', at, headSha: head }
const seeds = [72, 73, 74, 75]

function generator(seed) {
  let x = seed
  return (size) => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    return Math.floor(x * size / 2 ** 32)
  }
}

function makeTasks(count) {
  return Array.from({ length: count }, (_, i) => {
    const key = 'PT-' + (i + 1)
    return { ...task, key, scope: [key + '/'], finish: { ...finish, checksum: finishChecksum('PT', key, finish) } }
  })
}

function targets(id, status) {
  return {
    column: columns[status], head_sha: head, base_sha: base, exec_session: 'session-' + id, branch: 'task/PT-' + id + '-work',
    review: 'pass · test · ' + day, startDate: day, dueDate: status === 'done' ? day : null,
    pr: 'https://github.com/test/project/pull/' + id,
  }
}

function install(db, key, id) {
  db.prepare("INSERT INTO submissions VALUES (?,1,?, ?,?,'s',?,1)").run(key, key + '#1', head, base, at)
  if (db.pragma('user_version', { simple: true }) >= 6) legacyStore(db, 5)
  db.prepare("INSERT INTO merge_intents VALUES (?,'i',?,?,'m',?,'s',?,NULL)").run(key, id, head, at, at)
  db.prepare("INSERT INTO reviews VALUES (?,1,'pass','test','s',NULL,?,1)").run(key, at)
  db.prepare("INSERT INTO assignment_state (assignment_id,task_id,state,session_id,reserved_at) VALUES (?,?,'running',?,?)")
    .run(key + '#1', key, 'session-' + id, at)
}

function event(random, count) {
  const field = fields[random(fields.length)]
  return {
    index: random(count), status: Object.keys(columns)[random(5)], force: random(2) === 1,
    offset: [-1000, 0, 1000, 19999, 20000, 60000][random(6)], fault: faults[random(faults.length)],
    rebuild: random(10) === 0, busy: random(12) === 0, deliver: random(2) === 1,
    edit: random(3) === 0 ? field : null, value: field === 'column' ? String(6 + random(4)) : '2026-02-28',
  }
}

function updateBoard(issue, field, value) {
  if (field === 'column') issue.columnId = Number(value)
  else if (ids[field]) issue.fields.find((entry) => entry.fieldId === ids[field]).value = value
  else issue[field] = value
}

function boardOf(issue) {
  const board = { column: String(issue.columnId), startDate: issue.startDate, dueDate: issue.dueDate }
  for (const [name, id] of Object.entries(ids)) board[name] = issue.fields.find((entry) => entry.fieldId === id).value
  return board
}

function advance(ctx, model, step) {
  const item = model.tasks[step.index]
  const issue = ctx.issues[step.index]
  model.now = Math.max(epoch, model.now + step.offset)
  item.target = targets(step.index + 1, step.status)
  if (step.rebuild) {
    item.id += 100
    issue.id = item.id
  }
  if (step.edit) {
    item.board[step.edit] = step.value
    updateBoard(issue, step.edit, step.value)
  }
  if (step.deliver && model.late) {
    const { index, id, field, value } = model.late
    if (model.tasks[index].id === id) {
      model.tasks[index].board[field] = value
      updateBoard(ctx.issues[index], field, value)
    }
    model.late = null
  }
  withStore(ctx.path, (db) => {
    db.prepare('UPDATE task_state SET status = ? WHERE task_id = ?').run(step.status, item.key)
    if (step.busy) {
      model.expires = model.now + 60000
      db.prepare("INSERT OR REPLACE INTO sync_run VALUES (1,'holder',1,'other',?,?,?)").run(model.now, model.expires, model.now)
    }
  })
}

function request(model, path, method = 'GET', body = null) {
  model.requests.push([method, path, body])
}

function read(model, item) {
  request(model, '/projects/DSHC')
  request(model, '/issues/' + item.id)
}

function decision(field, b, t, old) {
  if (field === 'column' && b === '9' && t !== b) return 'drift'
  if (b === t) return 'confirm'
  return b === old.c || (old.w !== null && old.w === b) ? 'write' : 'drift'
}

function state(item, field) {
  const row = item.history[field]
  if (row?.id === item.id) return row
  return { id: item.id, c: null, w: null, sent: null, old: null, when: null, error: null }
}

function stage(item, field, current, time, confirm) {
  const b = item.board[field]
  const target = item.target[field]
  const next = { ...current, error: null, updated: time }
  if (current.w !== null && current.w !== target && current.w !== b) {
    next.old = current.w
    next.when = current.sent
  }
  if (b === current.w) next.c = b
  next.w = confirm ? null : target
  next.sent = confirm ? null : time
  if (confirm) next.c = target
  item.history[field] = next
  return next
}

function write(model, item, field) {
  const value = item.target[field]
  const path = '/issues/' + item.id
  if (ids[field]) request(model, path + '/fields/' + ids[field], 'PUT', { value })
  else if (field === 'column') request(model, path, 'PATCH', { columnId: Number(value) })
  else request(model, path, 'PATCH', { [field]: value })
}

const errors = { server: 'server', auth: 'auth', conflict: 'http', invalid: 'http', drop: 'network', late: 'network', refused: 'network' }

function send(model, item, field, prior, next) {
  const fault = model.fault
  model.fault = 'none'
  write(model, item, field)
  if (fault === 'drop' || fault === 'none') item.board[field] = item.target[field]
  if (fault === 'late') model.late = { index: model.tasks.indexOf(item), id: item.id, field, value: item.target[field] }
  if (fault === 'refused') item.history[field] = { ...prior, c: next.c, updated: model.now }
  if (errors[fault]) {
    item.history[field].error = errors[fault]
    return fault
  }
  read(model, item)
  if (fault === 'mismatch') {
    next.error = 'readback_mismatch'
    return fault
  }
  next.c = next.w
  next.w = null
  next.sent = null
  return 'ok'
}

function waitForAttempt(model, item, old, action) {
  if (action === 'confirm') return true
  if (old.sent > model.now) return false
  if (old.sent !== null && old.sent + 20000 > model.now) {
    model.now = old.sent + 20000
    read(model, item)
  }
  return true
}

function syncField(model, item, field, failed) {
  const old = state(item, field)
  const board = item.board[field]
  const target = item.target[field]
  if (target === null) return 'ok'
  read(model, item)
  const action = decision(field, board, target, old)
  if (action === 'drift' && !model.force) return 'drift'
  if (!waitForAttempt(model, item, old, action)) return 'clock'
  if (field === 'column' && failed && target === '10') return 'blocked'
  const next = stage(item, field, old, model.now, action === 'confirm')
  return action === 'confirm' ? 'ok' : send(model, item, field, old, next)
}

function warnings(model) {
  const result = []
  for (const item of model.tasks) {
    if (item.board.column !== '10') continue
    for (const field of fields) {
      const old = state(item, field)
      const reference = old.c ?? (old.w !== null || old.old !== null ? item.target[field] : null)
      if (reference !== null && item.board[field] !== reference) result.push([item.key, field, reference])
    }
  }
  return result
}

function predict(model, step) {
  model.requests = []
  model.warnings = []
  if (model.expires > model.now) return 1
  model.expires = 0
  model.warnings = warnings(model)
  model.force = step.force
  model.fault = step.fault
  request(model, '/projects/DSHC')
  request(model, '/projects/DSHC/issues')
  for (const item of model.tasks) request(model, '/issues/' + item.id)
  let exit = 0
  for (const item of model.tasks) {
    if (item.board.column === '10') continue
    const outcome = syncTask(model, item)
    if (['server', 'late', 'drop', 'refused'].includes(outcome)) return 2
    if (['auth', 'clock'].includes(outcome)) return 1
    if (outcome !== 'ok') exit = 1
  }
  return exit
}

function syncTask(model, item) {
  let failed = false
  for (const field of fields) {
    const outcome = syncField(model, item, field, failed)
    if (outcome === 'ok') continue
    if (!['drift', 'invalid', 'blocked', 'mismatch'].includes(outcome)) return outcome
    failed = true
  }
  return failed ? 'failed' : 'ok'
}

function serve(ctx, wire, url, init) {
  const path = url.pathname
  const body = init.body ? JSON.parse(init.body) : null
  wire.log.push([init.method, path, body])
  if (path === '/projects/DSHC') return Response.json(ctx.setup)
  if (path.endsWith('/issues')) return Response.json(ctx.issues)
  const issue = ctx.issues.find(({ id }) => id === Number(path.split('/')[2]))
  if (!body) return Response.json(issue)
  return deliver(wire, issue, init, path, body)
}

function deliver(wire, issue, init, path, body) {
  const fault = wire.fault
  wire.fault = 'none'
  const code = { server: 503, conflict: 409, invalid: 422, auth: 401 }[fault]
  if (code) return Response.json({}, { status: code })
  if (fault === 'refused') throw new Error('refused', { cause: { code: 'ENOTFOUND' } })
  if (fault === 'none' || fault === 'drop') {
    if (init.method === 'PUT') issue.fields.find((row) => row.fieldId === Number(path.split('/')[4])).value = body.value
    else Object.assign(issue, body)
  }
  if (fault === 'drop' || fault === 'late') throw new Error('lost')
  return Response.json({})
}

function expectedRows(model) {
  return model.tasks.flatMap(({ key, history }) => Object.entries(history).map(([field, row]) =>
    [key, field, String(row.id), row.c, row.w, row.sent, row.old, row.when, row.error, row.updated]))
    .sort((a, b) => (a[0] + a[1]).localeCompare(b[0] + b[1]))
}

function checkDb(ctx, model) {
  withStore(ctx.path, (db) => {
    const rows = db.prepare('SELECT * FROM sync_state ORDER BY task_id, field').raw().all()
    assert.deepEqual(rows, expectedRows(model))
    const lock = db.prepare('SELECT * FROM sync_run').get()
    assert.equal(lock?.expires_at ?? 0, model.expires)
    if (lock) assert.equal(lock.token, 'other')
  })
}

async function stepRun(ctx, model, step) {
  advance(ctx, model, step)
  const wire = { log: [], fault: step.fault, time: model.now }
  const status = predict(model, step)
  const result = await applySync(ctx, { force: step.force }, {
    checkpoint: (point) => {
      if (point !== 'before_local') return
      const lease = withStore(ctx.path, (db) => db.prepare('SELECT * FROM sync_run').get())
      assert.equal(lease.plan_session, 'holder')
      assert.equal(lease.plan_generation, 1)
      assert.equal(lease.expires_at, wire.time + 60000)
      assert.notEqual(lease.token, 'other')
    },
    clock: () => new Date(wire.time), sleep: (ms) => { wire.time += ms },
    fetchImpl: (url, init) => serve(ctx, wire, url, init),
  })
  assert.equal(result.exitCode, status)
  const actual = (result.fields ?? []).filter(({ warning }) => warning).map((row) => [row.task, row.field, row.warning.reference])
  assert.deepEqual(actual.sort(), model.warnings.sort())
  assert.equal(wire.time, model.now)
  assert.deepEqual(wire.log, model.requests)
  assert.deepEqual(ctx.issues.map(boardOf), model.tasks.map((item) => item.board))
  checkDb(ctx, model)
}

async function group(random, stats) {
  const tasks = makeTasks(3 + random(6))
  const cleanup = []
  const events = Array.from({ length: 5 + random(16) }, () => event(random, tasks.length))
  try {
    const ctx = await fixture({ after: (cb) => cleanup.push(cb) }, tasks, false)
    ctx.env = { ITSAPLAN_URL: 'http://127.0.0.1:1', ITSAPLAN_API_KEY: 'synthetic-sync-header' }
    const model = { now: epoch, expires: 0, tasks: tasks.map(({ key }, i) => ({
      id: i + 1, key, board: boardOf(ctx.issues[i]), history: {}, target: targets(i + 1, 'pending'),
    })) }
    withStore(ctx.path, (db) => tasks.forEach(({ key }, i) => install(db, key, i + 1)))
    withStore(ctx.path, db => {
      for (const item of model.tasks) {
        db.prepare('UPDATE assignment_state SET branch = ? WHERE task_id = ?').run(item.target.branch, item.key)
      }
    })
    for (const step of events) {
      await stepRun(ctx, model, step)
      stats.steps++
      stats[step.fault] = (stats[step.fault] ?? 0) + 1
    }
  } catch (error) {
    throw new Error(JSON.stringify(events), { cause: error })
  } finally {
    for (const close of cleanup) close()
  }
}

test('independent model compares every sync step, request, board value and database row', async () => {
  const groups = process.env.PLAN_SYNC_FULL === '1' ? 250 : 3
  for (const seed of seeds) {
    const random = generator(seed)
    const stats = { seed, groups, steps: 0 }
    const start = performance.now()
    for (let index = 0; index < groups; index++) {
      try {
        await group(random, stats)
      } catch (error) {
        throw new Error('seed ' + seed + ' group ' + index + ' step ' + stats.steps + ' ' + error.message, { cause: error.cause })
      }
    }
    console.log(JSON.stringify({ ...stats, ms: Math.round(performance.now() - start) }))
  }
})
