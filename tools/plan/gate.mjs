/**
 * User-decision gates: open, answer, list, and the unanswered-gate guard that
 * blocks dispatch and merge. Gates neither change Task state nor append events.
 */
import { existsSync } from 'node:fs'
import { defaultTtlMinutes } from './lease.mjs'
import { openCurrentReadOnlyStore } from './store.mjs'
import {
  ensurePlanTarget, ensureTaskTarget, PlanWriteError, assertNoMergeInProgress, requireExistingStore,
  requireOptionalIdempotencyKey, requireSessionText, requireWriteText, runWriteCommand, withWriteStore,
} from './write.mjs'
import { planLeaseOption, requireGeneration, requirePlanLeaseCredentials } from './workflow.mjs'
const GATE_ID = /^G([1-9]\d*)$/u
function gateNumber(gateId) {
  const match = typeof gateId === 'string' ? GATE_ID.exec(gateId) : null
  return match === null ? Number.MAX_SAFE_INTEGER : Number(match[1])
}
function validateGateText(options) {
  const question = requireWriteText(options.question, 'options.question', 'question')
  if (!Array.isArray(options.options)) throw new PlanWriteError('invalid_request', '至少需要 2 个 --option')
  const texts = options.options.map((option, index) => requireWriteText(option, `options.options[${index}]`, 'option'))
  if (texts.length < 2) throw new PlanWriteError('invalid_request', '至少需要 2 个 --option')
  if (new Set(texts).size !== texts.length) throw new PlanWriteError('invalid_request', '--option 不能重复')
  return { question, options: texts }
}
function credentialGroupPresent(first, second, flags) {
  const hasFirst = first !== null && first !== undefined
  const hasSecond = second !== null && second !== undefined
  if (hasFirst !== hasSecond) throw new PlanWriteError('invalid_request', `${flags[0]} 与 ${flags[1]} 必须同时提供`)
  return hasFirst
}
function planCredential(options) {
  requireSessionText(options.planSession, 'options.planSession', 'plan session')
  requireGeneration(options.planGeneration)
  return { mode: 'plan', lease: planLeaseOption(options.planSession, options.planGeneration), openedBy: options.planSession }
}
function credentialPlan(options) {
  const hasPlan = credentialGroupPresent(options.planSession, options.planGeneration, ['--plan-session', '--plan-generation'])
  const hasSession = credentialGroupPresent(options.session, options.generation, ['--session', '--generation'])
  if (hasPlan && hasSession) throw new PlanWriteError('invalid_request', 'Plan 与 Task 两组凭据只能给一组')
  if (!hasPlan && !hasSession) throw new PlanWriteError('invalid_request', '需要 Plan 租约或 Task 租约凭据')
  if (hasPlan) return planCredential(options)
  requireSessionText(options.session, 'options.session', 'session')
  return { mode: 'task', lease: null, openedBy: options.session, session: options.session, generation: options.generation }
}
function nextGateId(db) {
  let max = 0
  for (const row of db.prepare('SELECT gate_id FROM gates').all()) {
    const match = GATE_ID.exec(row.gate_id)
    if (match !== null) max = Math.max(max, Number(match[1]))
  }
  return `G${max + 1}`
}
/** Open a Plan-level gate (Plan holder only) or Task gate (Plan or Task holder). */
export function openGate(dbPath, options) {
  requireWriteText(options.planKey, 'options.planKey', 'plan key')
  const taskId = options.taskId ?? null
  if (taskId !== null) requireWriteText(taskId, 'options.taskId', 'task id')
  const { question, options: choices } = validateGateText({ question: options.question ?? null, options: options.options ?? null })
  const credentials = credentialPlan(options)
  if (taskId === null && credentials.mode !== 'plan') {
    throw new PlanWriteError('invalid_request', 'Plan 级 gate 只有 Plan 租约持有者能打开')
  }
  const lease = credentials.mode === 'task'
    ? { leaseKey: `task:${taskId}`, session: credentials.session, generation: requireGeneration(credentials.generation), ttlMinutes: defaultTtlMinutes('task') }
    : credentials.lease
  requireOptionalIdempotencyKey(options.idempotencyKey)
  requireExistingStore(dbPath)
  return withWriteStore(dbPath, (db) => {
    const request = {
      command: 'gate.open', key: options.planKey, taskId, question, options: choices,
      planSession: options.planSession ?? null, planGeneration: options.planGeneration ?? null,
      session: options.session ?? null, generation: options.generation ?? null,
    }
    return runWriteCommand(
      db,
      { command: 'gate.open', request, clock: options.clock, idempotencyKey: options.idempotencyKey ?? null, lease },
      (now) => {
        assertNoMergeInProgress(db, taskId)
        if (taskId === null) ensurePlanTarget(db, options.planKey, options.snapshot, options.snapshotFailure ?? null, now)
        else ensureTaskTarget(db, options.planKey, taskId)
        const gateId = nextGateId(db)
        db.prepare(`
          INSERT INTO gates (gate_id, task_id, question, options_json, opened_by, opened_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(gateId, taskId, question, JSON.stringify(choices), credentials.openedBy, now)
        return {
          ok: true, command: 'gate.open', key: options.planKey, gateId, taskId,
          question, options: choices, openedBy: credentials.openedBy, openedAt: now,
        }
      },
    )
  })
}
function storedOptions(text) {
  try { const parsed = JSON.parse(text); return Array.isArray(parsed) ? parsed : null } catch { return null }
}
/** Answer an open gate once as the Plan lease holder. */
export function answerGate(dbPath, options) {
  requireWriteText(options.planKey, 'options.planKey', 'plan key')
  requireWriteText(options.gateId, 'options.gateId', 'gate id')
  const answer = requireWriteText(options.answer, 'options.answer', 'answer')
  const answeredBy = requireWriteText(options.answeredBy, 'options.answeredBy', 'answered by')
  requirePlanLeaseCredentials(options, dbPath)
  return withWriteStore(dbPath, (db) => {
    const request = {
      command: 'gate.answer', key: options.planKey, gateId: options.gateId, answer, answeredBy,
      planSession: options.planSession, planGeneration: options.planGeneration,
    }
    return runWriteCommand(
      db,
      {
        command: 'gate.answer', request, clock: options.clock, idempotencyKey: options.idempotencyKey ?? null,
        lease: planLeaseOption(options.planSession, options.planGeneration),
      },
      (now) => {
        ensurePlanTarget(db, options.planKey, options.snapshot, options.snapshotFailure ?? null, now)
        const row = db.prepare('SELECT gate_id, task_id, options_json, answer FROM gates WHERE gate_id = ?').get(options.gateId)
        if (row === undefined) throw new PlanWriteError('gate_not_found', `没有 gate ${options.gateId}`)
        if (row.answer !== null) {
          throw new PlanWriteError('gate_already_answered', `gate ${options.gateId} 已经回答`, { gateId: options.gateId })
        }
        const choices = storedOptions(row.options_json)
        if (choices === null || !choices.includes(answer)) {
          throw new PlanWriteError('invalid_gate_answer', `回答必须是 ${options.gateId} 的选项之一`, {
            gateId: options.gateId, options: choices,
          })
        }
        db.prepare(`
          UPDATE gates SET answer = ?, answered_by = ?, answered_at = ? WHERE gate_id = ? AND answer IS NULL
        `).run(answer, answeredBy, now, options.gateId)
        return {
          ok: true, command: 'gate.answer', key: options.planKey, gateId: options.gateId,
          taskId: row.task_id, answer, answeredBy, answeredAt: now,
        }
      },
    )
  })
}
function gateView(row) {
  return {
    gateId: row.gate_id, taskId: row.task_id, question: row.question,
    options: storedOptions(row.options_json) ?? [], openedBy: row.opened_by, openedAt: row.opened_at,
    answer: row.answer, answeredBy: row.answered_by, answeredAt: row.answered_at, open: row.answer === null,
  }
}
/** List gates read-only; a missing database returns `database: 'missing'` untouched. */
export function listGates(dbPath) {
  if (!existsSync(dbPath)) return { database: 'missing', gates: [] }
  const db = openCurrentReadOnlyStore(dbPath)
  try {
    const gates = db.prepare(`
      SELECT gate_id, task_id, question, options_json, opened_by, opened_at, answer, answered_by, answered_at
      FROM gates
    `).all().map(gateView)
    gates.sort((left, right) => gateNumber(left.gateId) - gateNumber(right.gateId))
    return { database: 'present', gates }
  } finally {
    db.close()
  }
}
