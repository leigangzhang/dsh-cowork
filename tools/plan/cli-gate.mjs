/**
 * CLI parsing and execution for `gate`, `merge`, and `reopen`. Parsing reuses
 * the shared write-command option helpers; write execution reuses
 * `executeWriteCli` for snapshot loading, JSON errors, and exit codes.
 */
import { spawnSync } from 'node:child_process'
import {
  collectOptions, EXIT_OK, EXIT_USAGE, executeWriteCli, GATE_ACTIONS, rejectUnexpectedOptions,
  requireFlag, runtimeDbPath, writeJson,
} from './cli-write.mjs'
import { PLAN_KEY_PATTERN, planKeyProblem } from './format.mjs'
const GATE_ALLOWED_FIELDS = Object.freeze({
  open: new Set([
    'taskId', 'question', 'options', 'planSession', 'planGeneration', 'session', 'generation', 'idempotencyKey',
  ]),
  answer: new Set(['gateId', 'answer', 'answeredBy', 'planSession', 'planGeneration', 'idempotencyKey']),
  list: new Set(),
})
const MERGE_ALLOWED_FIELDS = Object.freeze({
  merge: new Set(['taskId', 'pr', 'planSession', 'planGeneration', 'idempotencyKey']),
  'merge.register': new Set(['taskId', 'pr', 'planSession', 'planGeneration', 'idempotencyKey']),
  'merge.abandon': new Set(['taskId', 'reason', 'planSession', 'planGeneration', 'idempotencyKey']),
  reopen: new Set(['taskId', 'reason', 'planSession', 'planGeneration', 'idempotencyKey']),
})
function requireKey(key, label) {
  if (typeof key !== 'string' || key.startsWith('-') || !PLAN_KEY_PATTERN.test(key)) {
    throw new Error(`${label} 需要一个合法 KEY：${planKeyProblem(key)}`)
  }
  return key
}
function checkCredentialGroup(state, label) {
  const planGroup = state.planSession !== null || state.planGeneration !== null
  const taskGroup = state.session !== null || state.generation !== null
  if ((state.planSession === null) !== (state.planGeneration === null)) {
    throw new Error(`${label}: --plan-session 与 --plan-generation 必须同时提供`)
  }
  if ((state.session === null) !== (state.generation === null)) {
    throw new Error(`${label}: --session 与 --generation 必须同时提供`)
  }
  if (planGroup && taskGroup) throw new Error(`${label}: Plan 与 Task 两组凭据只能给一组`)
  if (!planGroup && !taskGroup) throw new Error(`${label}: 需要 Plan 或 Task 租约凭据`)
  return { planGroup, taskGroup }
}
function requireFields(label, state, fields) {
  for (const [field, flag] of fields) requireFlag(state[field], flag, label)
}
function parseGateListArgs(key, state) {
  return { command: 'gate', action: 'list', key, json: state.json }
}
function parseGateOpenArgs(key, state) {
  requireFlag(state.question, '--question', 'gate open')
  if (state.taskId !== null && state.taskId === '') throw new Error('gate open: --task 需要一个值')
  const { taskGroup } = checkCredentialGroup(state, 'gate open')
  if (state.taskId === null && taskGroup) throw new Error('gate open: Plan 级 gate 只有 Plan 租约持有者能打开')
  return {
    command: 'gate', action: 'open', key, json: state.json,
    taskId: state.taskId, question: state.question, options: state.options ?? [],
    planSession: state.planSession, planGeneration: state.planGeneration,
    session: state.session, generation: state.generation, idempotencyKey: state.idempotencyKey,
  }
}
function parseGateAnswerArgs(key, state) {
  requireFields('gate answer', state, [['gateId', '--gate'], ['answer', '--answer'], ['answeredBy', '--by']])
  const { planGroup } = checkCredentialGroup(state, 'gate answer')
  if (!planGroup) throw new Error('gate answer: 只有 Plan 租约持有者能登记')
  requireFields('gate answer', state, [['planSession', '--plan-session'], ['planGeneration', '--plan-generation']])
  return {
    command: 'gate', action: 'answer', key, json: state.json,
    gateId: state.gateId, answer: state.answer, answeredBy: state.answeredBy,
    planSession: state.planSession, planGeneration: state.planGeneration, idempotencyKey: state.idempotencyKey,
  }
}
const GATE_PARSERS = new Map([['list', parseGateListArgs], ['open', parseGateOpenArgs], ['answer', parseGateAnswerArgs]])
export function parseGateArgs(rest) {
  const [action, key, ...optionArgs] = rest
  try {
    if (!GATE_ACTIONS.has(action)) throw new Error('未知 gate 子命令')
    requireKey(key, `gate ${action}`)
    const state = collectOptions(optionArgs)
    rejectUnexpectedOptions(`gate ${action}`, GATE_ALLOWED_FIELDS[action], state)
    return GATE_PARSERS.get(action)(key, state)
  } catch (error) {
    if (typeof error.code !== 'string') error.code = 'invalid_request'
    throw error
  }
}
const MERGE_REQUIRED_FIELDS = Object.freeze({
  merge: [['taskId', '--task'], ['pr', '--pr'], ['planSession', '--plan-session'], ['planGeneration', '--plan-generation']],
  'merge.register': [['taskId', '--task'], ['pr', '--pr'], ['planSession', '--plan-session'], ['planGeneration', '--plan-generation']],
  'merge.abandon': [['taskId', '--task'], ['reason', '--reason'], ['planSession', '--plan-session'], ['planGeneration', '--plan-generation']],
  reopen: [['taskId', '--task'], ['reason', '--reason'], ['planSession', '--plan-session'], ['planGeneration', '--plan-generation']],
})
export function parseMergeArgs(command, rest) {
  const [key, ...optionArgs] = rest
  try {
    requireKey(key, command)
    const state = collectOptions(optionArgs)
    rejectUnexpectedOptions(command, MERGE_ALLOWED_FIELDS[command], state)
    requireFields(command, state, MERGE_REQUIRED_FIELDS[command])
    return {
      command, key, json: state.json, taskId: state.taskId, pr: state.pr, reason: state.reason,
      planSession: state.planSession, planGeneration: state.planGeneration, idempotencyKey: state.idempotencyKey,
    }
  } catch (error) {
    if (typeof error.code !== 'string') error.code = 'invalid_request'
    throw error
  }
}
function defaultGh(args) { return spawnSync('gh', args, { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }) }
function gateText(result) { return `打开 gate ${result.gateId}` }
function answerText(result) { return `回答 gate ${result.gateId}: ${result.answer}` }
function reportGateListUnsupported(parsed, error, io) {
  io.stderr.write(`dev:plan: ${error.message}\n`)
  if (parsed.json) {
    writeJson({ ok: false, command: 'gate.list', code: 'store_schema_unsupported', message: error.message }, io.stdout)
  }
  return EXIT_USAGE
}
function printGateListText(outcome, dbPath, stdout) {
  if (outcome.database === 'missing') {
    stdout.write(`没有运行数据库: ${dbPath}\n`)
    return
  }
  if (outcome.gates.length === 0) {
    stdout.write('没有 gate\n')
    return
  }
  for (const gateView of outcome.gates) {
    const scope = gateView.taskId === null ? 'Plan' : gateView.taskId
    const state = gateView.answer === null ? '未回答' : `已回答 ${gateView.answer}（${gateView.answeredBy}）`
    stdout.write(`${gateView.gateId} ${scope}: ${gateView.question} [${gateView.options.join(' / ')}] ${state}\n`)
  }
}
async function runGateList(root, parsed, io) {
  const dbPath = runtimeDbPath(root, parsed.key, null, io.resolveCheckoutRoot)
  const gate = await import('./gate.mjs')
  let outcome
  try {
    outcome = gate.listGates(dbPath)
  } catch (error) {
    if (error?.code === 'STORE_SCHEMA_UNSUPPORTED') return reportGateListUnsupported(parsed, error, io)
    throw error
  }
  if (parsed.json) {
    writeJson({ ok: true, command: 'gate.list', key: parsed.key, database: outcome.database, gates: outcome.gates }, io.stdout)
  } else {
    printGateListText(outcome, dbPath, io.stdout)
  }
  return EXIT_OK
}
export async function runGateCli(root, parsed, io) {
  if (parsed.action === 'list') return await runGateList(root, parsed, io)
  return await executeWriteCli(
    root, parsed, io,
    async (_write, loaded, dbPath) => {
      const gate = await import('./gate.mjs')
      const base = {
        planKey: parsed.key, clock: io.clock, snapshot: loaded.snapshot, snapshotFailure: loaded.failure,
        idempotencyKey: parsed.idempotencyKey, planSession: parsed.planSession, planGeneration: parsed.planGeneration,
      }
      if (parsed.action === 'open') {
        return gate.openGate(dbPath, {
          ...base, taskId: parsed.taskId, question: parsed.question, options: parsed.options,
          session: parsed.session, generation: parsed.generation,
        })
      }
      return gate.answerGate(dbPath, { ...base, gateId: parsed.gateId, answer: parsed.answer, answeredBy: parsed.answeredBy })
    },
    (result) => (parsed.action === 'open' ? gateText(result) : answerText(result)),
  )
}
export async function runMergeCli(root, parsed, io) {
  return await executeWriteCli(
    root, parsed, io,
    async (_write, loaded, dbPath) => {
      const merge = await import('./merge.mjs')
      const base = {
        planKey: parsed.key, taskId: parsed.taskId, clock: io.clock, snapshot: loaded.snapshot,
        snapshotFailure: loaded.failure, planSession: parsed.planSession, planGeneration: parsed.planGeneration,
        idempotencyKey: parsed.idempotencyKey, root: io.resolveCheckoutRoot(root), git: io.git,
      }
      if (parsed.command === 'merge.abandon') {
        return merge.abandonMerge(dbPath, { ...base, reason: parsed.reason, gh: io.gh ?? defaultGh })
      }
      if (parsed.command === 'merge.register') {
        return merge.registerMerge(dbPath, { ...base, pr: parsed.pr, gh: io.gh ?? defaultGh })
      }
      if (parsed.command === 'merge') {
        return merge.mergeTask(dbPath, { ...base, pr: parsed.pr, gh: io.gh ?? defaultGh })
      }
      return merge.reopenTask(dbPath, { ...base, reason: parsed.reason })
    },
    (result) => {
      if (parsed.command === 'merge.abandon') {
        return `放弃合并任务 ${result.taskId} PR #${result.intent.pr}（PR 状态 ${result.prState}）：${result.reason}`
      }
      return parsed.command !== 'reopen'
        ? `合并任务 ${result.taskId} PR #${result.pr} merge commit ${result.mergeCommit}`
        : `任务 ${result.taskId} 已 reopen 到 running`
    },
  )
}
