import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isLowerHexSha, isUtcTimestamp } from './format.mjs'
import { convertScopePath, scopeMatchesPath } from './scope.mjs'
import { policyDigest, readPolicy, requireCoordinator, requireLease } from './policy.mjs'
import single from './pipelines/impl-review.json' with { type: 'json' }
import parallel from './pipelines/impl-parallel.json' with { type: 'json' }

const templates = new Map([single, parallel].map(spec => [spec.name, structuredClone(spec)]))
const profiles = new Map([['impl-review', 'impl-review'], ['impl-parallel', 'impl-review-parallel']])
const maxRepairs = 2
const maxAttempts = 2
const intentWindowMs = 180_000
const repair = { id: 'repair', role: 'implementer', after: [] }
const integration = 'integration-ready'
const verification = 'verification'
const review = 'review'
const delivery = 'delivery'
const artifactSteps = new Set([integration, verification, review, 'final-integration', delivery])
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function requiredSteps(name) {
  const implementations = [{ id: 'implementation', role: 'implementer', after: ['impact-scan'] }]
  if (name === 'impl-parallel') {
    implementations.push({ id: 'implementation-b', role: 'implementer-b', after: ['impact-scan'] })
  }
  return [
    { id: 'impact-scan', role: 'coordinator', after: [] },
    ...implementations,
    { id: integration, role: 'coordinator', after: implementations.map(step => step.id) },
    { id: verification, role: 'verifier', after: [integration] },
    { id: review, role: 'reviewer', after: [verification] },
    { id: 'final-integration', role: 'deliverer', after: [review] },
    { id: delivery, role: 'deliverer', after: ['final-integration'] },
  ]
}

export function validateTemplate(template) {
  const name = template?.name
  if (!profiles.has(name) || template.profile !== profiles.get(name) || template.maxRepairs !== maxRepairs) {
    throw new Error('invalid template profile')
  }
  if (!isDeepStrictEqual(template.steps, requiredSteps(name)) || !isDeepStrictEqual(template, templates.get(name))) {
    throw new Error('invalid template dependencies or roles')
  }
  return structuredClone(template)
}

function verificationCommand(context) {
  const argv = context.checks?.verification
  if (!Array.isArray(argv) || !argv.length || argv.some(arg => typeof arg !== 'string' || !arg.trim())) {
    throw new Error('invalid verification check')
  }
  return argv
}

function checkInputs(context) {
  requireCoordinator(context)
  if (context.dependenciesReady !== true) throw new Error('unfinished dependencies')
  if (context.approved !== true) throw new Error('approval required')
  if (!isLowerHexSha(context.base) || !context.task) throw new Error('invalid task or base')
  if (context.pendingIntent !== null) throw new Error('pending or unchecked merge intent')
  checkSnapshot(context)
}

function checkSnapshot(context) {
  const { snapshot } = context
  if (snapshot?.plan !== context.plan || snapshot.task !== context.task || snapshot.base !== context.base) {
    throw new Error('task snapshot mismatch')
  }
  if (!Array.isArray(snapshot.scope) || !snapshot.scope.length || !Array.isArray(snapshot.outOfScope)) {
    throw new Error('missing snapshot scope')
  }
}

function checkTaskLease(context, session, generation) {
  const { taskLease, plan, task, now } = context
  if (taskLease?.plan !== plan || taskLease.task !== task) throw new Error('lease task mismatch')
  requireLease(taskLease, session, generation, now, 'task')
}

function workerScope(worker, base) {
  if (!worker.session || worker.base !== base || !posix.isAbsolute(worker.directory) || !Array.isArray(worker.scope) || !worker.scope.length) {
    throw new Error('invalid worker')
  }
  const directory = posix.resolve(worker.directory)
  if (directory === '/') throw new Error('invalid worker directory')
  const scope = worker.scope.map(path => {
    if (typeof path !== 'string' || path.endsWith('/**')) throw new Error('worker scope must be explicit')
    try {
      return convertScopePath(path).replace(/\/$/u, '')
    } catch (error) {
      throw new Error('invalid worker scope', { cause: error })
    }
  })
  return { session: worker.session, directory, scope }
}

function overlaps(left, right) {
  return left === right || left.startsWith(right + '/') || right.startsWith(left + '/')
}

function checkIsolation(first, second) {
  if (first.session === second.session || overlaps(first.directory, second.directory)) {
    throw new Error('worker identity or directory conflict')
  }
  if (first.scope.some(a => second.scope.some(b => overlaps(a, b)))) throw new Error('worker scope conflict')
}

function checkIndependentRoles(writers, reviewer, verifier) {
  if (!reviewer || !verifier || reviewer === verifier || writers.includes(reviewer) || writers.includes(verifier)) {
    throw new Error('independent verification and review required')
  }
}

function checkScope(snapshot, workers) {
  const allowed = snapshot.scope.map(convertScopePath)
  const excluded = snapshot.outOfScope.map(convertScopePath)
  for (const worker of workers) {
    for (const path of worker.scope) {
      if (!scopeMatchesPath(allowed, path)) throw new Error('worker outside task scope')
      if (scopeMatchesPath(excluded, path) || (path.endsWith('/') && excluded.some(item => item.startsWith(path)))) {
        throw new Error('worker overlaps excluded scope')
      }
    }
  }
}

function assignments(context, template) {
  const { workers, base, deliverer, reviewer, verifier, session } = context
  const implementations = template.steps.filter(step => step.role.startsWith('implementer'))
  if (workers.length !== implementations.length) throw new Error('worker count mismatch')
  const [first, second] = workers.map(worker => workerScope(worker, base))
  if (second) checkIsolation(first, second)
  checkScope(context.snapshot, workers)
  const writers = workers.map(worker => worker.session)
  if (!writers.includes(deliverer)) throw new Error('invalid deliverer')
  checkIndependentRoles(writers, reviewer, verifier)
  return { coordinator: session, implementer: first.session, 'implementer-b': second?.session, reviewer, verifier, deliverer }
}

function validArtifact(artifact) {
  return isLowerHexSha(artifact?.head) && typeof artifact.diff === 'string' && /^[0-9a-f]{64}$/u.test(artifact.diff)
}

// The simulator owns the trusted record for each Plan and Task. read returns
// null only for an authorized first start. Missing evidence is never a reset.
// The owner must compare and commit synchronously before dispatch or consumption.
function runKey(context) {
  return JSON.stringify([context.plan, context.task])
}

function currentRun(context) {
  const { runs } = context
  if (typeof runs?.read !== 'function' || typeof runs.commit !== 'function') throw new Error('missing run evidence')
  const record = runs.read(runKey(context))
  if (record === undefined) throw new Error('missing run evidence')
  return record
}

function publish(context, previous, updated) {
  if (!isDeepStrictEqual(currentRun(context), previous)) throw new Error('stale run version')
  const committed = { ...updated, revision: (previous?.revision ?? -1) + 1 }
  context.runs.commit(runKey(context), previous, committed)
  return committed
}

export function begin(context, template = templates.get(readPolicy(context.policy))) {
  checkInputs(context)
  readPolicy(context.policy)
  const { plan, task, session, generation, base, policy, taskLease } = context
  const spec = validateTemplate(template)
  const roles = assignments(context, spec)
  checkTaskLease(context, roles.deliverer, taskLease?.generation)
  if (!Number.isSafeInteger(context.version) || context.version < 0) throw new Error('invalid policy version')
  const existing = currentRun(context)
  if (existing) {
    checkRun(existing, context)
    if (existing.templateDigest !== digest(spec)) throw new Error('template changed')
    return structuredClone(existing)
  }
  return publish(context, null, {
    plan, task, session, generation, base, roles, template: spec.name, templateDigest: digest(spec),
    policy: policyDigest(policy), policyVersion: context.version,
    taskGeneration: taskLease.generation, workers: digest(context.workers), snapshot: digest(context.snapshot),
    command: [...verificationCommand(context)],
    completed: {}, history: [], pending: [], repairs: 0, status: 'running', artifact: null,
  })
}

function checkRunIdentity(state, context) {
  if (state.plan !== context.plan || state.task !== context.task || state.base !== context.base) {
    throw new Error('task or base mismatch')
  }
  if (state.session !== context.session || state.generation !== context.generation ||
      state.taskGeneration !== context.taskLease?.generation) throw new Error('generation changed')
  checkTaskLease(context, state.roles.deliverer, state.taskGeneration)
}

function checkRunContract(state, context) {
  if (state.templateDigest !== digest(templates.get(state.template))) throw new Error('template changed')
  if (state.policyVersion !== context.version || state.policy !== policyDigest(context.policy)) {
    throw new Error('policy changed')
  }
  if (!isDeepStrictEqual(state.command, verificationCommand(context))) throw new Error('check changed')
  if (state.snapshot !== digest(context.snapshot)) throw new Error('snapshot changed')
  if (state.workers !== digest(context.workers) || !isDeepStrictEqual(state.roles, assignments(context, templates.get(state.template)))) {
    throw new Error('assignment changed')
  }
}

function checkRun(state, context) {
  checkInputs(context)
  checkRunIdentity(state, context)
  checkRunContract(state, context)
  if (state.artifact && !isDeepStrictEqual(state.artifact, context.artifact)) throw new Error('artifact changed')
}

function readySteps(state) {
  if (state.status === 'repair') return [repair]
  return templates.get(state.template).steps.filter(step =>
    !state.completed[step.id] && step.after.every(id => state.completed[id]))
}

function jobArtifact(context, step, session) {
  if (step.id === 'impact-scan') return null
  const artifact = artifactSteps.has(step.id) || step.id === repair.id
    ? context.artifact
    : context.products?.get(session)
  if (!validArtifact(artifact)) throw new Error('invalid artifact')
  return structuredClone(artifact)
}

function jobInputs(state, context, step) {
  const inputs = step.after.map(id => state.completed[id])
  if (step.id === integration) {
    for (const id of step.after) {
      const worker = templates.get(state.template).steps.find(item => item.id === id)
      const expected = context.products?.get(state.roles[worker.role])
      if (!isDeepStrictEqual(state.completed[id].artifact, expected)) throw new Error('branch artifact changed')
    }
  }
  return structuredClone(inputs)
}

function makeJob(state, context, step) {
  const session = state.roles[step.role]
  const identity = {
    plan: state.plan, task: state.task, generation: state.generation, base: state.base,
    template: state.template, templateDigest: state.templateDigest, step: step.id, session,
    artifact: jobArtifact(context, step, session), inputs: jobInputs(state, context, step),
    round: state.repairs, policy: state.policy, policyVersion: state.policyVersion, command: step.id === verification ? [...state.command] : null,
  }
  const check = digest(identity)
  const attempt = 1 + state.history.filter(record => record.job.check === check).length
  return { ...identity, check, attempt, id: digest([check, attempt]) }
}

function blockedStatus(steps, context) {
  if (steps.some(step => step.id === verification) && !['pass', 'absent'].includes(context.fastContract)) {
    return 'fast-contract'
  }
  if (steps.some(step => step.id === delivery) && !isDeepStrictEqual(context.prGate, context.artifact)) {
    return 'pr-gate'
  }
  return null
}

function openGates(context) {
  return context.gates.filter(gate => gate.answer == null && (gate.task === null || gate.task === context.task))
}

export function next(state, context) {
  checkRun(state, context)
  if (!isDeepStrictEqual(currentRun(context), state)) throw new Error('stale run version')
  const gates = openGates(context)
  if (gates.length) {
    gates.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)))
    return { status: 'gate', jobs: [], gates: gates.map(gate => gate.id), questions: gates.map(gate => gate.question) }
  }
  if (state.status !== 'running' && state.status !== 'repair') return { status: state.status, jobs: [] }
  if (state.pending.length) return { status: 'pending', jobs: [] }
  const steps = readySteps(state)
  const blocked = blockedStatus(steps, context)
  if (blocked) return { status: blocked, jobs: [] }
  return { status: 'running', jobs: steps.map(step => makeJob(state, context, step)) }
}

export function dispatch(state, context) {
  const { jobs } = next(state, context)
  if (state.pending.length) throw new Error('pending dispatch without confirmed result')
  if (!jobs.length) return state
  return publish(context, state, { ...state, pending: jobs })
}

function checkExitCode(outcome, exitCode) {
  if (!Number.isSafeInteger(exitCode) || exitCode < 0 || (outcome === 'pass') !== (exitCode === 0)) {
    throw new Error('invalid result exit code')
  }
}

function checkResult(job, result) {
  const { outcome, exitCode, output } = result
  if (output !== undefined && (job.step !== repair.id || outcome !== 'pass')) throw new Error('unexpected result output')
  checkExitCode(outcome, exitCode)
  if (outcome === 'repair' && job.step === review) return
  if (outcome !== 'pass' && outcome !== 'fail') throw new Error('invalid result outcome')
}

function repairOutput(state, output) {
  if (!validArtifact(output) || output.head === state.base) throw new Error('invalid repair artifact')
  const used = state.history.filter(item => item.job.step === review).map(item => item.job.artifact)
  if (used.some(item => item.head === output.head || item.diff === output.diff)) {
    throw new Error('stale repair artifact')
  }
  return structuredClone(output)
}

function applyResult(state, job, outcome, output) {
  if (outcome === 'fail') return { ...state, status: job.attempt >= maxAttempts ? 'tripped' : state.status }
  if (outcome === 'repair') {
    const limit = templates.get(state.template).maxRepairs
    return { ...state, status: state.repairs >= limit ? 'repair-limit' : 'repair' }
  }
  if (job.step === repair.id) {
    const completed = { ...state.completed }
    for (const id of artifactSteps) delete completed[id]
    return { ...state, status: 'running', repairs: state.repairs + 1, completed, artifact: repairOutput(state, output) }
  }
  return {
    ...state, status: job.step === delivery ? 'complete' : 'running',
    completed: { ...state.completed, [job.step]: { id: job.id, artifact: job.artifact } },
    artifact: artifactSteps.has(job.step) ? job.artifact : state.artifact,
  }
}

function pendingJob(state, current, context, identity) {
  if (!isDeepStrictEqual(current, state)) throw new Error('stale run version')
  const job = state.pending.find(item => item.id === identity.id)
  if (!job || !isDeepStrictEqual(job, identity)) throw new Error('unexpected result')
  const step = job.step === repair.id ? repair : templates.get(state.template).steps.find(item => item.id === job.step)
  if (!isDeepStrictEqual(job, makeJob(state, context, step))) throw new Error('result evidence changed')
  if (blockedStatus([step], context)) throw new Error('result blocked')
  return job
}

export function consume(state, context, result) {
  const current = currentRun(context)
  if (!current) throw new Error('missing run evidence')
  checkRun(current, context)
  if (openGates(context).length) throw new Error('gate open')
  const { outcome, exitCode, output, ...identity } = result
  const resultDigest = digest([identity.id, outcome, exitCode, output])
  const previous = current.history.find(item => item.job.id === identity.id)
  if (previous) {
    if (!isDeepStrictEqual(previous.job, identity) || previous.result !== resultDigest) throw new Error('result conflict')
    return isDeepStrictEqual(state, current) ? state : structuredClone(current)
  }
  const job = pendingJob(state, current, context, identity)
  checkResult(job, result)
  const updated = applyResult(state, job, outcome, output)
  const entry = { job, result: resultDigest, outcome, exitCode, output: structuredClone(output) }
  // A trip cancels outstanding dispatches. Only already recorded results can replay.
  const pending = updated.status === 'tripped' ? [] : state.pending.filter(item => item.id !== job.id)
  return publish(context, state, { ...updated, pending, history: [...state.history, entry] })
}

// The checkpoint comes from the simulator's confirmed state, never from an agent.
export function checkpoint(state) {
  return { digest: digest(state), pending: state.pending.map(item => item.id) }
}

export function recover(state, context, confirmed) {
  checkRun(state, context)
  if (!isDeepStrictEqual(currentRun(context), state)) throw new Error('stale run version')
  if (!isDeepStrictEqual(checkpoint(state), confirmed)) throw new Error('missing or inconsistent evidence')
  if (state.pending.length) throw new Error('pending dispatch without confirmed result')
  return state
}

function validTarget(request) {
  const { pr, seq, repository, baseRef, headRef, key } = request
  if (![pr, seq].every(value => Number.isSafeInteger(value) && value > 0)) return false
  if (![repository, baseRef, headRef].every(value => typeof value === 'string' && value.trim())) return false
  return key === null || typeof key === 'string' && key.trim().length > 0
}

function sameTarget(request, target) {
  return target && request.repository === target.repository &&
    request.baseRef === target.baseRef && request.headRef === target.headRef
}

function matchesOriginal(history, request) {
  if (!history || !request || history.managed !== false) return false
  if (history.intentId !== null && (typeof history.intentId !== 'string' || !history.intentId.trim())) return false
  return isDeepStrictEqual(request, history.original) && sameTarget(request, history.target)
}

function matchesIntent(context, request) {
  const { history, pendingIntent, now } = context
  if (history.entry || history.intentId === null) return pendingIntent === null
  const intent = history.intent
  if (!intent || !isDeepStrictEqual(intent, pendingIntent)) return false
  if (intent.id !== history.intentId || intent.key !== request.key) return false
  if (!isDeepStrictEqual(intent.original, request)) return false
  return isUtcTimestamp(intent.started_at) && now - Date.parse(intent.started_at) > intentWindowMs
}

function matchesHistory(context, request) {
  if (!matchesOriginal(context.history, request) || !validArtifact(context.artifact)) return false
  if (request.plan !== context.plan || request.task !== context.task || request.head !== context.artifact.head) return false
  if (request.session !== context.session || request.generation !== context.generation) return false
  return validTarget(request) && matchesIntent(context, request)
}

function matchesEntry(entry, intentId, request, sha, result) {
  if (!entry || entry.intentId !== intentId || entry.key !== request.key || entry.mergeCommit !== sha) return false
  return isDeepStrictEqual(entry.original, request) && isDeepStrictEqual(entry.result, result)
}

function replayMatches(context, request, sha) {
  const { entry, intentId } = context.history
  const result = { task: request.task, head: request.head, mergeCommit: sha, done: true }
  if (!matchesEntry(entry, intentId, request, sha, result)) return false
  if (!isDeepStrictEqual(context.done, result)) return false
  const index = { consistent: true, task: request.task, mergeCommit: sha }
  return isDeepStrictEqual(context.index, index) && Array.isArray(context.ready) &&
    isDeepStrictEqual(context.ready, entry.ready)
}

// Check before fetching the missing SHA, then check again with the live
// context after the read and on every replay. A previous check grants no lease.
export function canReadRegistration(context, request) {
  try {
    requireCoordinator(context)
  } catch (error) {
    if (error instanceof Error && /lease|coordinator/u.test(error.message)) return false
    throw error
  }
  return context.approved === true && !openGates(context).length && matchesHistory(context, request)
}

function verifiedMerge(request, evidence) {
  if (evidence?.merged !== true) return false
  if (evidence.managed !== undefined && evidence.managed !== false) return false
  if (!isDeepStrictEqual(request, evidence.original) || !sameTarget(request, evidence.target)) return false
  const sha = evidence.verifiedSha
  return isLowerHexSha(sha) && !/^0+$/u.test(sha) && sha !== request.head
}

export function registration(context, request, evidence) {
  if (!canReadRegistration(context, request) || !verifiedMerge(request, evidence)) return 'stop'
  const { verifiedSha, registered } = evidence
  if (registered === true) return replayMatches(context, request, verifiedSha) ? 'replay' : 'stop'
  // The read must carry the original intent, even if both live records changed together.
  if (!isDeepStrictEqual(evidence.intent ?? null, context.pendingIntent)) return 'stop'
  return firstRegistration(context, registered)
}

function firstRegistration(context, registered) {
  if (registered !== undefined && registered !== false) return 'stop'
  if (context.history.entry || context.done || context.index) return 'stop'
  return 'register'
}
