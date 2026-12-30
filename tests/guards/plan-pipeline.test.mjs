import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { begin, canReadRegistration, checkpoint, consume, dispatch, next, recover, registration, validateTemplate } from '../../tools/plan/pipeline.mjs'
import { commitPolicy, preparePolicy, readPolicy } from '../../tools/plan/policy.mjs'
import single from '../../tools/plan/pipelines/impl-review.json' with { type: 'json' }
import parallel from '../../tools/plan/pipelines/impl-parallel.json' with { type: 'json' }

const base = 'a'.repeat(40)
const artifact = { head: 'b'.repeat(40), diff: 'c'.repeat(64) }
const repaired = { head: 'd'.repeat(40), diff: 'e'.repeat(64) }
const repairedAgain = { head: 'f'.repeat(40), diff: '1'.repeat(64) }
const expiry = 2000
const lease = { plan: 'PT', scope: 'plan', session: 'coordinator', generation: 1, expiresAt: expiry }
const worker = { session: 'writer', directory: '/one', scope: ['src/a/'], base }
const other = { session: 'writer-b', directory: '/two', scope: ['src/b/'], base }
const first = 'implementation'
const second = 'implementation-b'
const integration = 'integration-ready'
const verification = 'verification'
const review = 'review'
const delivery = 'delivery'

// The fake host owns the only trusted record. Null authorizes a first start;
// undefined means that the evidence is unavailable, even on a repeated start.
function simulationRuns() {
  const records = new Map([[JSON.stringify(['PT', 'PT7']), null]])
  return {
    read(key) {
      return structuredClone(records.get(key))
    },
    commit(key, previous, candidate) {
      assert.deepEqual(records.get(key), previous, 'stale simulation commit')
      records.set(key, structuredClone(candidate))
    },
  }
}

function context(template = single) {
  return {
    runs: simulationRuns(),
    snapshot: { plan: 'PT', task: 'PT7', base, scope: ['src/**'], outOfScope: ['src/blocked/'] },
    pendingIntent: null,
    plan: 'PT', task: 'PT7', session: lease.session, generation: lease.generation,
    coordinators: new Map([['PT', 'coordinator']]), lease, now: 1000, version: 0, policy: null,
    base, artifact, checks: { verification: ['node', '--test', 'contract.test.mjs'] }, dependenciesReady: true, approved: true, gates: [], fastContract: 'absent',
    workers: template === single ? [worker] : [worker, other],
    products: new Map([[worker.session, { head: '2'.repeat(40), diff: '3'.repeat(64) }],
      [other.session, { head: '4'.repeat(40), diff: '5'.repeat(64) }]]),
    verifier: 'verifier', reviewer: 'reviewer', deliverer: worker.session,
    taskLease: { ...lease, task: 'PT7', scope: 'task', session: worker.session }, prGate: artifact,
  }
}

function reply(job, outcome = 'pass') {
  const output = job.step === 'repair' && outcome === 'pass' ? { output: job.round === 0 ? repaired : repairedAgain } : {}
  return { ...job, ...output, outcome, exitCode: outcome === 'pass' ? 0 : 1 }
}

function simulate(template, outcomes = {}, overrides = {}) {
  const ctx = { ...context(template), ...overrides }
  let state = begin(ctx, template)
  const calls = []
  const agent = (job) => {
    calls.push(job)
    const outcome = outcomes[job.step]?.shift() ?? 'pass'
    return reply(job, outcome)
  }
  for (let i = 0; i < 30; i++) {
    const { jobs, status } = next(state, ctx)
    if (status !== 'running') return { calls, state, status }
    state = dispatch(state, ctx)
    for (const job of jobs) {
      state = consume(state, ctx, agent(job))
      if (job.step === 'repair') {
        ctx.artifact = state.history.at(-1).output
        ctx.prGate = ctx.artifact
      }
    }
  }
  assert.fail('pipeline failed to reach a terminal state')
}

function at(template, step, ctx = context(template)) {
  let state = begin(ctx, template)
  for (let i = 0; i < template.steps.length; i++) {
    const { jobs } = next(state, ctx)
    state = dispatch(state, ctx)
    const job = jobs.find(item => item.step === step)
    if (job) return { ctx, state, job }
    for (const item of jobs) state = consume(state, ctx, reply(item))
  }
  assert.fail('step was never ready')
}

for (const template of [single, parallel]) {
  test(template.name + ': normal completion is deterministic and bound to the latest artifact', () => {
    const run = simulate(template)
    assert.deepEqual(run, simulate(template))
    assert.equal(run.status, 'complete')
    const implementations = template === single ? [first] : [first, second]
    assert.deepEqual(run.calls.map(job => job.step), [
      'impact-scan', ...implementations, integration, verification, review, 'final-integration', delivery,
    ])
    assert.equal(run.calls.at(-1).session, worker.session)
    assert.deepEqual(run.calls.find(job => job.step === review).artifact, artifact)
    assert.deepEqual(run.calls.find(job => job.step === verification).artifact, artifact)
  })

  test(template.name + ': retry once, consume once, reject stale and conflicting results', () => {
    const { ctx, state, job } = at(template, verification)
    const failure = reply(job, 'fail')
    const failed = consume(state, ctx, failure)
    assert.equal(consume(failed, ctx, failure), failed)
    assert.throws(() => consume(failed, ctx, reply(job)), /conflict/)
    const retry = next(failed, ctx).jobs[0]
    assert.equal(retry.attempt, 2)
    assert.notEqual(retry.id, job.id)
    assert.throws(() => consume(failed, ctx, reply({ ...retry, attempt: 1 })), /result/)
    const issued = dispatch(failed, ctx)
    const resumed = consume(issued, ctx, reply(retry))
    assert.equal(next(resumed, ctx).jobs[0].step, review)
    assert.deepEqual(job.command, ctx.checks.verification)
    assert.deepEqual(retry.command, job.command)
    assert.throws(() => next(resumed, { ...ctx, checks: { verification: ['other'] } }), /check/)
    assert.throws(() => consume(resumed, ctx, reply({ ...retry, command: ['other'] })), /conflict/)
    assert.equal(consume(resumed, ctx, failure), resumed)
    assert.throws(() => consume(resumed, { ...ctx, now: expiry }, failure), /lease/)
  })

  test(template.name + ': second failure stops after recovery, with no third call', () => {
    const { ctx, state, job } = at(template, verification)
    const failed = consume(state, ctx, reply(job, 'fail'))
    const proof = checkpoint(failed)
    const restored = recover(structuredClone(failed), ctx, proof)
    const retry = next(restored, ctx).jobs[0]
    const issued = dispatch(restored, ctx)
    assert.deepEqual(checkpoint(issued).pending, [retry.id])
    assert.deepEqual(next(issued, ctx), { status: 'pending', jobs: [] })
    assert.throws(() => dispatch(issued, ctx), /pending/)
    assert.throws(() => recover(issued, ctx, checkpoint(issued)), /pending/)
    assert.throws(() => recover(restored, ctx, proof), /stale/)
    assert.deepEqual(begin(ctx, template), issued)
    const stopped = consume(issued, ctx, reply(retry, 'fail'))
    assert.deepEqual(next(stopped, ctx), { status: 'tripped', jobs: [] })
    assert.throws(() => recover(stopped, ctx, null), /evidence/)
    assert.throws(() => recover({ ...stopped, history: [] }, ctx, proof), /stale|evidence/)
    assert.throws(() => recover(state, ctx, proof), /stale|evidence/)
    assert.throws(() => recover(stopped, ctx, { ...proof, pending: job.id }), /evidence/)
    assert.throws(() => recover(stopped, { ...ctx, policy: JSON.stringify({ template: template.name }) }, proof), /policy/)
    const run = simulate(template, { verification: ['fail', 'fail'] })
    assert.equal(run.status, 'tripped')
    assert.equal(run.calls.filter(item => item.step === verification).length, 2)
    assert.ok(!run.calls.some(item => item.step === delivery))
  })

  test(template.name + ': only manual answers unblock the relevant gates', () => {
    const { ctx, state, job } = at(template, verification)
    const failed = consume(state, ctx, reply(job, 'fail'))
    for (const task of [null, ctx.task]) {
      const gate = { id: 'G1', task, answer: null, question: 'Proceed?' }
      const blocked = { ...ctx, gates: [gate] }
      assert.deepEqual(next(failed, blocked), { status: 'gate', jobs: [], gates: ['G1'], questions: ['Proceed?'] })
      assert.throws(() => consume(failed, blocked, reply(job)), /gate/)
      const answered = { ...ctx, gates: [{ ...gate, answer: 'continue' }] }
      assert.equal(next(failed, answered).jobs[0].attempt, 2)
    }
    const unrelated = { ...ctx, gates: [{ id: 'G2', task: 'PT8', answer: null }] }
    assert.equal(next(failed, unrelated).jobs[0].attempt, 2)
    assert.equal(simulate(template, {}, { prGate: null }).status, 'pr-gate')
    assert.equal(simulate(template, {}, { prGate: repaired }).status, 'pr-gate')
  })

  test(template.name + ': expiration and generation changes fence both dispatch and callbacks', () => {
    const { ctx, state, job } = at(template, delivery)
    for (const now of [expiry, expiry + 1]) {
      assert.throws(() => next(state, { ...ctx, now }), /lease/)
      assert.throws(() => consume(state, { ...ctx, now }, reply(job)), /lease/)
      const expired = { ...ctx, now, lease: { ...ctx.lease, expiresAt: expiry + 10 } }
      assert.throws(() => next(state, expired), /lease/)
      assert.throws(() => consume(state, expired, reply(job)), /lease/)
    }
    const newer = { ...ctx, generation: 2, lease: { ...lease, generation: 2 } }
    assert.throws(() => next(state, newer), /generation/)
    assert.throws(() => consume(state, newer, reply(job)), /generation/)
    const changed = { ...ctx, taskLease: { ...ctx.taskLease, generation: 2 } }
    assert.throws(() => consume(state, changed, reply(job)), /generation/)
  })

  test(template.name + ': repairs trigger fresh integration, verification and review', () => {
    const { calls, status } = simulate(template, { [review]: ['repair'] })
    assert.equal(status, 'complete')
    assert.deepEqual(calls.filter(job => job.step === review).map(job => job.artifact), [artifact, repaired])
    assert.deepEqual(calls.slice(-6).map(job => job.step), ['repair', integration, verification, review, 'final-integration', delivery])
    const exhausted = simulate(template, { [review]: ['repair', 'repair', 'repair'] })
    assert.deepEqual(exhausted.calls.filter(job => job.step === review).map(job => job.artifact), [artifact, repaired, repairedAgain])
    assert.equal(exhausted.status, 'repair-limit')
    assert.equal(exhausted.calls.filter(job => job.step === 'repair').length, 2)
    assert.equal(simulate(template, { [integration]: ['fail'], [verification]: ['fail'] }).status, 'complete')
  })
}

test('template validation rejects altered roles, missing joins and bypassed review', () => {
  for (const [step, change] of [
    [integration, { after: [first] }],
    [review, { role: 'implementer' }],
    [delivery, { after: [verification] }],
    [first, { after: [delivery] }],
  ]) {
    const invalid = structuredClone(parallel)
    Object.assign(invalid.steps.find(item => item.id === step), change)
    assert.throws(() => validateTemplate(invalid), /template/)
  }
  assert.throws(() => validateTemplate({ ...single, maxRepairs: 3 }), /template/)
  assert.throws(() => begin({ ...context(), approved: false }, single), /approval/)
  assert.throws(() => begin({ ...context(), dependenciesReady: false }, single), /dependencies/)
  assert.throws(() => begin({ ...context(), reviewer: worker.session }, single), /independent/)
  assert.throws(() => begin({ ...context(), verifier: worker.session }, single), /independent/)
  assert.equal(simulate(single, {}, { fastContract: 'pending' }).status, 'fast-contract')
  assert.equal(simulate(single, {}, { fastContract: 'failed' }).status, 'fast-contract')
  assert.equal(simulate(single, {}, { fastContract: 'pass' }).status, 'complete')
  assert.throws(() => begin({ ...context(), version: undefined }, single), /policy/)
  assert.throws(() => begin({ ...context(), checks: {} }, single), /check/)
  assert.throws(() => begin({ ...context(), checks: { verification: [''] } }, single), /check/)
  assert.throws(() => begin({ ...context(), deliverer: 'outsider' }, single), /deliverer/)
  assert.throws(() => begin({ ...context(), taskLease: null }, single), /lease/)
  assert.throws(() => begin({ ...context(), taskLease: { ...context().taskLease, task: 'PT8' } }, single), /lease/)
  assert.throws(() => begin({ ...context(), policy: 'broken' }, single), /policy/)
  assert.throws(() => begin(context()), /template/)
  assert.equal(begin({ ...context(), policy: JSON.stringify({ template: single.name }) }).template, single.name)
})

test('parallel join requires both independent branches, one current artifact and the designated deliverer', () => {
  const ctx = context(parallel)
  for (const invalid of [
    { directory: worker.directory }, { directory: '/one/nested' }, { scope: ['src/a/file.mjs'] },
    { base: artifact.head }, { session: worker.session }, { scope: ['../outside'] },
  ]) {
    assert.throws(() => begin({ ...ctx, workers: [worker, { ...other, ...invalid }] }, parallel), /worker/)
  }
  const { state } = at(parallel, first, ctx)
  const [left, right] = state.pending
  const partial = consume(state, ctx, reply(right))
  assert.deepEqual(partial.pending, [left])
  assert.deepEqual(next(partial, ctx).jobs, [])
  const joined = consume(partial, ctx, reply(left))
  assert.deepEqual(next(joined, ctx).jobs[0].inputs, [left, right].map(({ id, artifact }) => ({ id, artifact })))
  const products = new Map(ctx.products)
  products.set(other.session, repaired)
  assert.throws(() => next(joined, { ...ctx, products }), /branch artifact/)
  const ready = at(parallel, delivery, context(parallel))
  assert.throws(() => consume(ready.state, ready.ctx, reply({ ...ready.job, session: other.session })), /result/)
  assert.throws(() => consume(ready.state, { ...ready.ctx, artifact: repaired }, reply(ready.job)), /artifact/)
  const finished = consume(ready.state, ready.ctx, reply(ready.job))
  assert.equal(consume(finished, ready.ctx, reply(ready.job)), finished)
  assert.equal(next(finished, ready.ctx).status, 'complete')
})

function policyPort(t) {
  const directory = mkdtempSync(join(tmpdir(), 'pt7-'))
  t.after(() => rmSync(directory, { recursive: true }))
  const target = join(directory, 'policy.json')
  const temporary = join(directory, 'staged.json')
  let state = { ...context(), policy: JSON.stringify({ template: single.name }) }
  writeFileSync(target, state.policy, { flag: 'wx' })
  let locked = false
  const port = {
    withLock(fn) {
      assert.equal(locked, false)
      locked = true
      try { return fn() } finally { locked = false }
    },
    read() {
      assert.ok(locked)
      return { ...state, policy: readFileSync(target, 'utf8') }
    },
    replace(text) {
      assert.ok(locked)
      writeFileSync(temporary, text, { flag: 'wx' })
      renameSync(temporary, target)
    },
    publish(newState) {
      assert.ok(locked)
      state = newState
    },
  }
  return { port, target, read: () => port.withLock(port.read), change: patch => port.withLock(() => { state = { ...state, ...patch } }) }
}

test('policy permits only a trusted coordinator with a current Plan lease', t => {
  const ctx = context()
  assert.equal(readPolicy(null), null)
  assert.throws(() => readPolicy('{'), /policy/)
  assert.throws(() => readPolicy('{"template":"impl-review","maxRepairs":8}'), /policy/)
  assert.throws(() => preparePolicy(ctx, 'arbitrary'), /policy/)
  for (const change of [
    { plan: 'other' }, { session: worker.session, role: 'coordinator' },
    { coordinators: new Map() }, { lease: null }, { lease: ctx.taskLease },
    { generation: 2 }, { now: expiry },
  ]) {
    assert.throws(() => preparePolicy({ ...ctx, ...change }, single.name), /coordinator|lease/)
  }
  assert.throws(() => preparePolicy({ ...ctx, lease: { ...lease, plan: 'PT8' } }, single.name), /lease/)
  const fixture = policyPort(t)
  const pending = preparePolicy(fixture.read(), single.name)
  fixture.change({ generation: 2, lease: { ...lease, generation: 2 } })
  const newer = preparePolicy(fixture.read(), parallel.name)
  commitPolicy(newer, fixture.port)
  const saved = fixture.read()
  assert.equal(saved.version, 1)
  assert.throws(() => commitPolicy(newer, fixture.port), /conflict/)
  assert.equal(readPolicy(saved.policy), parallel.name)
  assert.throws(() => commitPolicy(pending, fixture.port), /generation/)
  assert.deepEqual(fixture.read(), saved)
  assert.equal(readFileSync(fixture.target, 'utf8'), saved.policy)
})

test('policy commit rechecks current identity, expiry, version and original bytes before publishing', t => {
  for (const change of [
    { now: expiry }, { coordinators: new Map() }, { version: 1 }, { plan: 'PT8' },
    { policy: JSON.stringify({ template: parallel.name }) },
  ]) {
    const fixture = policyPort(t)
    const pending = preparePolicy(fixture.read(), single.name)
    fixture.change(change)
    if (change.policy) writeFileSync(fixture.target, change.policy)
    const before = fixture.read()
    const bytes = readFileSync(fixture.target)
    assert.throws(() => commitPolicy(pending, fixture.port), /lease|coordinator|conflict/)
    assert.deepEqual(fixture.read(), before)
    assert.deepEqual(readFileSync(fixture.target), bytes)
  }
  const fixture = policyPort(t)
  const before = fixture.read()
  const pending = preparePolicy(before, parallel.name)
  const bytes = readFileSync(fixture.target)
  const replace = fixture.port.replace
  fixture.port.replace = text => {
    writeFileSync(join(fixture.target, '..', 'interrupted.json'), text, { flag: 'wx' })
    throw new Error('interrupted')
  }
  assert.throws(() => commitPolicy(pending, fixture.port), /interrupted/)
  assert.deepEqual(fixture.read(), before)
  assert.deepEqual(readFileSync(fixture.target), bytes)
  assert.equal(fixture.read().version, before.version)
  fixture.port.replace = replace
  assert.equal(commitPolicy(pending, fixture.port).version, before.version + 1)
})

function registrationFixture(key, intentId = null) {
  const ctx = context()
  const target = { repository: 'host/owner/repo', baseRef: 'plan/PT-tooling', headRef: 'task/PT-7-pipeline' }
  const original = {
    plan: 'PT', task: 'PT7', session: 'coordinator', generation: 1, pr: 42, key,
    ...target, seq: 1, head: artifact.head,
  }
  ctx.pendingIntent = intentId && { id: intentId, key, original: structuredClone(original),
    started_at: new Date(ctx.now - 180_001).toISOString() }
  ctx.history = { original, target, intentId, intent: structuredClone(ctx.pendingIntent), managed: false }
  const request = structuredClone(original)
  const evidence = { original: structuredClone(original), merged: true, verifiedSha: base,
    target: { ...target }, intent: structuredClone(ctx.pendingIntent) }
  return { ctx, request, evidence }
}

test('registration needs independent history and target, including for an intent-free request', () => {
  for (const key of [null, 'original-key']) {
    const { ctx, request, evidence } = registrationFixture(key)
    assert.equal(registration(ctx, request, evidence), 'register')
    const newer = { ...ctx, generation: 2, lease: { ...lease, generation: 2 } }
    const rewritten = { ...request, generation: 2 }
    assert.equal(registration(newer, rewritten, { ...evidence, original: rewritten }), 'stop')
    for (const patch of [
      { repository: 'host/other/repo' }, { headRef: 'task/PT-7-other' }, { baseRef: 'plan/PT-other' },
      { generation: 2 }, { key: 'other-key' }, { seq: 2 }, { session: 'other' },
    ]) {
      const modified = { ...request, ...patch }
      assert.equal(registration(ctx, modified, { ...evidence, original: modified }), 'stop')
    }
    for (const patch of [
      { original: null }, { merged: false }, { verifiedSha: null }, { verifiedSha: artifact.head },
      { verifiedSha: '0'.repeat(40) }, { registered: true }, { target: null }, { managed: true },
    ]) {
      assert.equal(registration(ctx, request, { ...evidence, ...patch }), 'stop')
    }
    assert.equal(registration(ctx, request, null), 'stop')
    assert.equal(registration({ ...ctx, history: { ...ctx.history, intentId: undefined } }, request, evidence), 'stop')
    for (const change of [
      { history: null }, { history: { ...ctx.history, managed: undefined } },
      { history: { ...ctx.history, managed: true } }, { history: { ...ctx.history, original: null } },
      { history: { ...ctx.history, target: { ...ctx.history.target, repository: 'wrong' } } },
      { now: expiry }, { generation: 2, lease: { ...lease, generation: 2 } },
      { approved: false }, { gates: [{ task: null, answer: null }] },
    ]) {
      assert.equal(registration({ ...ctx, ...change }, request, evidence), 'stop')
    }
  }
})

function registrationAgent(key, intentId) {
  const { ctx, request, evidence } = registrationFixture(key, intentId)
  const calls = { reads: 0, registrations: 0, merges: 0, cleanups: 0 }
  const register = current => {
    const decision = registration(current, request, evidence)
    if (decision !== 'register') return decision
    calls.registrations++
    current.pendingIntent = null
    const result = { task: 'PT7', head: artifact.head, mergeCommit: base, done: true }
    current.history = { ...current.history, entry: {
      original: structuredClone(request), intentId, key, mergeCommit: base, ready: ['PT8'], result,
    } }
    current.done = structuredClone(result)
    current.ready = ['PT8']
    current.index = { consistent: true, task: 'PT7', mergeCommit: base }
    evidence.registered = true
    return decision
  }
  return {
    ctx, calls, register,
    snapshot: () => structuredClone({ intent: ctx.pendingIntent, history: ctx.history, done: ctx.done, ready: ctx.ready, index: ctx.index }),
    readAndRegister(afterRead) {
      if (!canReadRegistration(ctx, request)) return 'stop'
      evidence.intent = structuredClone(ctx.pendingIntent)
      calls.reads++
      afterRead()
      return register(ctx)
    },
  }
}

test('registration consumes once, preserves the intent and key on refusal, and proves replay', () => {
  for (const intentId of [null, 'intent-1']) {
    for (const key of [null, 'original-key']) {
      const agent = registrationAgent(key, intentId)
      const { ctx, calls, register } = agent
      const before = agent.snapshot()
      assert.equal(register({ ...ctx, now: expiry }), 'stop')
      assert.deepEqual(agent.snapshot(), before)
      assert.equal(calls.registrations, 0)
      assert.equal(register(ctx), 'register')
      assert.equal(register(ctx), 'replay')
      assert.equal(calls.registrations, 1)
      assert.deepEqual(ctx.ready, ['PT8'])
      assert.equal(ctx.index.consistent, true)
      assert.equal(agent.snapshot().intent, null)
      const { entry } = ctx.history
      for (const change of [
        { history: { ...ctx.history, entry: null } }, { done: null },
        { index: { ...ctx.index, consistent: false } }, { ready: [] }, { now: expiry },
        { generation: 2, lease: { ...lease, generation: 2 } },
        ...[{ key: 'wrong' }, { intentId: 'wrong' }, { mergeCommit: repaired.head }, { result: null }]
          .map(patch => ({ history: { ...ctx.history, entry: { ...entry, ...patch } } })),
      ]) assert.equal(register({ ...ctx, ...change }), 'stop')
      assert.deepEqual(calls, { reads: 0, registrations: 1, merges: 0, cleanups: 0 })
    }
  }
})

test('results cannot advance a different artifact or a stale assignment', () => {
  const { state, ctx, job } = at(single, verification)
  assert.throws(() => consume(state, ctx, { ...reply(job), exitCode: 1 }), /exit code/)
  assert.throws(() => consume(state, ctx, reply(job, 'repair')), /outcome/)
  assert.throws(() => next(state, { ...ctx, workers: [{ ...worker, scope: ['other/'] }] }), /assignment/)
  assert.throws(() => next(state, { ...ctx, artifact: repaired }), /artifact/)
  const result = consume(state, ctx, reply(job))
  const altered = { ...reply(job), session: 'unknown' }
  assert.throws(() => consume(result, ctx, altered), /conflict/)
  assert.throws(() => next(result, { ...ctx, reviewer: worker.session }), /independent/)
})

test('strategy and runtime identity are checked again when queued work is consumed', () => {
  const { state, ctx, job } = at(single, review)
  assert.throws(() => consume(state, { ...ctx, approved: false }, reply(job)), /approval/)
  assert.throws(() => consume(state, { ...ctx, coordinators: new Map() }, reply(job)), /coordinator/)
  assert.throws(() => consume(state, { ...ctx, policy: JSON.stringify({ template: single.name }) }, reply(job)), /policy/)
  assert.throws(() => consume(state, { ...ctx, lease: { ...lease, released: true } }, reply(job)), /lease/)
  const changed = { ...ctx, taskLease: { ...ctx.taskLease, scope: 'plan' } }
  assert.throws(() => consume(state, changed, reply(job)), /lease/)
})

test('a repeated start cannot clear a trip or replace outstanding work', () => {
  const { state, ctx, job } = at(single, verification)
  const failed = consume(state, ctx, reply(job, 'fail'))
  assert.deepEqual(begin(ctx, single), failed)
  const retry = next(failed, ctx).jobs[0]
  const stopped = consume(dispatch(failed, ctx), ctx, reply(retry, 'fail'))
  assert.deepEqual(begin(ctx, single), stopped)
  assert.deepEqual(next(begin(ctx, single), ctx), { status: 'tripped', jobs: [] })
})

test('same policy bytes at a later version cannot reauthorize a queued result', () => {
  const { ctx, state, job } = at(single, review)
  const changed = { ...ctx, version: ctx.version + 1 }
  assert.throws(() => consume(state, changed, reply(job)), /policy/)
  assert.throws(() => recover(state, changed, checkpoint(state)), /policy/)
})

test('a second consumer holding the old state cannot advance a conflicting result', () => {
  const { state, ctx, job } = at(single, verification)
  const firstResult = consume(state, ctx, reply(job, 'fail'))
  assert.throws(() => consume(state, ctx, reply(job)), /conflict|stale/)
  assert.deepEqual(consume(state, ctx, reply(job, 'fail')), firstResult)
})

test('parallel inputs bind the independently supplied artifact of each worker', () => {
  const { ctx, state } = at(parallel, first)
  const [left, right] = state.pending
  assert.deepEqual(left.artifact, ctx.products.get(worker.session))
  assert.deepEqual(right.artifact, ctx.products.get(other.session))
  assert.throws(() => consume(state, ctx, reply({ ...right, artifact: left.artifact })), /result/)
})

test('a claimed coordinator with a matching valid Plan lease still needs trusted role evidence', () => {
  const ctx = context()
  const session = 'unlisted'
  const request = { ...ctx, role: 'coordinator', session, lease: { ...lease, session } }
  assert.throws(() => preparePolicy(request, single.name), /coordinator/)
})

test('repair output must be new and the next integration must use exactly that output', () => {
  const { ctx, state, job } = at(single, review)
  const requested = consume(state, ctx, reply(job, 'repair'))
  const issued = dispatch(requested, ctx)
  const proposal = reply(issued.pending[0])
  for (const output of [undefined, artifact, { ...repaired, head: artifact.head }, { ...repaired, diff: artifact.diff }]) {
    assert.throws(() => consume(issued, ctx, { ...proposal, output }), /repair artifact/)
  }
  const fixed = consume(issued, ctx, proposal)
  assert.throws(() => next(fixed, ctx), /artifact/)
  ctx.artifact = repaired
  assert.deepEqual(next(fixed, ctx).jobs[0].artifact, repaired)
  assert.throws(() => consume(fixed, ctx, { ...proposal, output: repairedAgain }), /conflict/)
  let current = fixed
  for (const step of [integration, verification, review]) {
    current = dispatch(current, ctx)
    assert.equal(current.pending[0].step, step)
    current = consume(current, ctx, reply(current.pending[0], step === review ? 'repair' : 'pass'))
  }
  const secondRepair = dispatch(current, ctx)
  assert.throws(() => consume(secondRepair, ctx, { ...reply(secondRepair.pending[0]), output: artifact }), /repair artifact/)
})

test('a changed template or an unissued result cannot be recovered as a valid run', () => {
  const ctx = context()
  const state = begin(ctx, single)
  const proposal = next(state, ctx).jobs[0]
  assert.throws(() => consume(state, ctx, reply(proposal)), /result/)
  const changed = { ...state, templateDigest: '0'.repeat(64) }
  assert.throws(() => recover(changed, ctx, checkpoint(changed)), /template/)
  const invalid = structuredClone(single)
  invalid.steps.find(step => step.id === 'final-integration').after = [verification]
  assert.throws(() => begin(ctx, invalid), /template/)
  assert.throws(() => begin({ ...ctx, runs: undefined }, single), /evidence/)
})

test('a changed branch product cannot be accepted after dispatch', () => {
  const { ctx, state } = at(parallel, first)
  const [left, right] = state.pending
  const partiallyDone = consume(state, ctx, reply(left))
  const products = new Map(ctx.products)
  products.set(other.session, repaired)
  assert.throws(() => consume(partiallyDone, { ...ctx, products }, reply(right)), /evidence/)
  assert.throws(() => consume(state, ctx, reply(right)), /stale/)
  assert.deepEqual(begin(ctx, parallel).pending, [right])
})

for (const [reason, loseAuthority] of [
  ['expiration', ctx => { ctx.now = expiry }],
  ['generation change', ctx => {
    ctx.generation++
    ctx.lease = { ...ctx.lease, generation: ctx.generation }
  }],
]) {
  for (const stage of ['before read', 'after read', 'before replay']) {
    test('registration stops on ' + reason + ' ' + stage, () => {
      for (const key of [null, 'original-key']) {
        const agent = registrationAgent(key, 'intent-1')
        const { ctx, calls } = agent
        if (stage === 'before replay') {
          assert.equal(agent.readAndRegister(() => {}), 'register')
        }
        const before = agent.snapshot()
        const initial = { ...calls }
        if (stage !== 'after read') loseAuthority(ctx)
        const decision = stage === 'before replay'
          ? agent.register(ctx)
          : agent.readAndRegister(() => loseAuthority(ctx))
        assert.equal(decision, 'stop')
        assert.deepEqual(agent.snapshot(), before)
        assert.deepEqual(calls, { ...initial, reads: initial.reads + Number(stage === 'after read') })
        assert.equal(calls.merges, 0)
        assert.equal(calls.cleanups, 0)
        assert.equal(calls.registrations, initial.registrations)
      }
    })
  }
}

test('missing trusted run evidence never authorizes a fresh start or replay', () => {
  const { state, ctx, job } = at(single, verification)
  const failed = consume(state, ctx, reply(job, 'fail'))
  const missing = { ...ctx, runs: { ...ctx.runs, read: () => undefined } }
  assert.throws(() => begin(missing, single), /evidence/)
  assert.throws(() => recover(failed, missing, checkpoint(failed)), /evidence/)
  assert.throws(() => consume(state, missing, reply(job, 'fail')), /evidence/)
  assert.throws(() => begin({ ...ctx, runs: new Map() }, single), /evidence/)
  assert.deepEqual(begin(ctx, single), failed)
})

test('parallel trips survive late replies, restart and recovery in either order', () => {
  for (const order of [[0, 1], [1, 0]]) {
    const { ctx, state } = at(parallel, first)
    let failed = state
    for (const i of order) failed = consume(failed, ctx, reply(state.pending[i], 'fail'))
    const retry = dispatch(failed, ctx)
    const [trip, late] = order.map(i => retry.pending[i])
    const stopped = consume(retry, ctx, reply(trip, 'fail'))
    assert.deepEqual(begin(ctx, parallel), stopped)
    assert.deepEqual(next(stopped, ctx), { status: 'tripped', jobs: [] })
    assert.throws(() => consume(stopped, ctx, reply(late)), /unexpected|tripped/)
    assert.deepEqual(consume(retry, ctx, reply(trip, 'fail')), stopped)
    const restored = recover(begin(ctx, parallel), ctx, checkpoint(stopped))
    assert.deepEqual(next(restored, ctx), { status: 'tripped', jobs: [] })
    assert.deepEqual(dispatch(restored, ctx), stopped)
    assert.equal(stopped.history.filter(item => item.job.step === trip.step).length, 2)
    assert.ok(!stopped.history.some(item => item.job.step === delivery))
  }
})

test('registration checks the original intent and its strictly elapsed window twice', () => {
  for (const key of [null, 'original-key']) {
    for (const age of [179_999, 180_000, 180_001, null, 'invalid']) {
      const agent = registrationAgent(key, 'intent-1')
      const { ctx, calls } = agent
      const date = typeof age === 'number' ? new Date(ctx.now - age).toISOString() : age
      ctx.history.intent.started_at = ctx.pendingIntent.started_at = date
      const before = agent.snapshot()
      const allowed = age === 180_001
      assert.equal(agent.readAndRegister(() => {}), allowed ? 'register' : 'stop')
      assert.equal(calls.reads, Number(allowed))
      assert.equal(calls.registrations, Number(allowed))
      if (!allowed) {
        assert.equal(agent.register(ctx), 'stop')
        assert.deepEqual(agent.snapshot(), before)
      }
    }
    const clock = registrationAgent(key, 'intent-1')
    assert.equal(clock.readAndRegister(() => { clock.ctx.now-- }), 'stop')
    assert.equal(clock.calls.registrations, 0)
    const changed = registrationAgent(key, 'intent-1')
    assert.equal(changed.readAndRegister(() => {
      changed.ctx.pendingIntent.started_at = new Date(-200_000).toISOString()
      changed.ctx.history.intent = structuredClone(changed.ctx.pendingIntent)
    }), 'stop')
    assert.equal(changed.calls.registrations, 0)
    const removed = registrationAgent(key, 'intent-1')
    assert.equal(removed.readAndRegister(() => {
      removed.ctx.pendingIntent = null
      removed.ctx.history = { ...removed.ctx.history, intentId: null, intent: null }
    }), 'stop')
    const missing = registrationAgent(key, 'intent-1')
    missing.ctx.pendingIntent = undefined
    assert.equal(missing.readAndRegister(() => {}), 'stop')
    assert.equal(missing.calls.reads, 0)
    for (const patch of [
      { id: 'other' }, { key: 'changed' }, { started_at: new Date(-200_000).toISOString() },
      { started_at: new Date(-179_000).toISOString() }, { original: null }, { started_at: undefined },
    ]) {
      const agent = registrationAgent(key, 'intent-1')
      const { ctx, calls } = agent
      const before = agent.snapshot()
      assert.equal(agent.readAndRegister(() => { ctx.pendingIntent = { ...ctx.pendingIntent, ...patch } }), 'stop')
      assert.equal(calls.reads, 1)
      assert.equal(calls.registrations, 0)
      assert.deepEqual(agent.snapshot(), { ...before, intent: { ...before.intent, ...patch } })
    }
  }
})

test('ordinary work requires trusted task scope, exclusions and a clear intent check', () => {
  const ctx = context()
  for (const change of [
    { snapshot: undefined }, { snapshot: { ...ctx.snapshot, task: 'PT8' } },
    { snapshot: { ...ctx.snapshot, scope: undefined } }, { snapshot: { ...ctx.snapshot, outOfScope: undefined } },
    { pendingIntent: undefined }, { pendingIntent: { id: 'intent-1' } },
    { snapshot: { ...ctx.snapshot, scope: ['src/a/file.mjs'] } },
    ...['other/', 'src/blocked/file.mjs', 'src/'].map(path => ({ workers: [{ ...worker, scope: [path] }] })),
  ]) assert.throws(() => begin({ ...ctx, ...change }, single), /scope|snapshot|intent/)
  const { state, job } = at(single, delivery, ctx)
  for (const change of [
    { pendingIntent: undefined }, { pendingIntent: { id: 'intent-1' } }, { snapshot: null },
    { snapshot: { ...ctx.snapshot, scope: ['src/a/'] } }, { snapshot: { ...ctx.snapshot, outOfScope: ['src/a/'] } },
  ]) {
    const changed = { ...ctx, ...change }
    assert.throws(() => next(state, changed), /scope|snapshot|intent/)
    assert.throws(() => consume(state, changed, reply(job)), /scope|snapshot|intent/)
  }
  assert.equal(consume(state, ctx, reply(job)).status, 'complete')
})

test('pending questions follow gate number and exclude answered and unrelated tasks', () => {
  const ctx = context()
  const state = begin(ctx, single)
  ctx.gates = [
    { id: 'G10', task: null, question: 'Ship?', answer: null },
    { id: 'G1', task: 'PT8', question: 'Other?', answer: null },
    { id: 'G3', task: 'PT7', question: 'Done?', answer: 'yes' },
    { id: 'G2', task: 'PT7', question: 'Proceed?', answer: null },
  ]
  assert.deepEqual(next(state, ctx), { status: 'gate', jobs: [], gates: ['G2', 'G10'], questions: ['Proceed?', 'Ship?'] })
})
