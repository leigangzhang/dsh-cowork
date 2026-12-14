import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'
import {
  MASTER,
  PROJECT_ID,
  get,
  planDraft,
  planPanelFixture,
  servePanel,
  withSession,
} from '../support/plan-panel-fixtures.mjs'

/** Open one SSE response and read parsed frames incrementally. */
function openStream(response) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let ended = false
  async function nextFrame() {
    for (;;) {
      const boundary = buffer.indexOf('\n\n')
      if (boundary >= 0) {
        const raw = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const lines = raw.split('\n')
        const event = lines.find((line) => line.startsWith('event: '))?.slice(7)
        const id = lines.find((line) => line.startsWith('id: '))?.slice(4)
        const data = JSON.parse(lines.find((line) => line.startsWith('data: '))?.slice(6) ?? 'null')
        return { event, id, data }
      }
      if (ended) return null
      const { done, value } = await reader.read()
      if (done) {
        ended = true
        continue
      }
      buffer += decoder.decode(value, { stream: true })
    }
  }
  return { nextFrame, close: () => reader.cancel() }
}

async function sseStream(server, path, controller = new AbortController()) {
  const response = await fetch(server.url(path), { headers: { 'x-test-auth': 'yes' }, signal: controller.signal })
  return { response, stream: openStream(response), controller }
}

test('SSE starts with hello, replays after a cursor, and streams live events', async () => {
  const fixture = await planPanelFixture()
  const server = await servePanel(fixture)
  try {
    const planId = (await fixture.runtime.importPlan({ draft: planDraft() })).planId
    await fixture.runtime.approvePlan(planId)
    const head = await fixture.events.head()
    assert.ok(head >= 2)

    const { response, stream, controller } = await sseStream(
      server,
      withSession('/api/cowork/events?after=1'),
    )
    try {
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8')
      assert.equal(response.headers.get('x-dsh-cowork-event'), 'cowork.plan.events')
      const hello = await stream.nextFrame()
      assert.equal(hello.event, 'cowork.plan.events')
      assert.equal(hello.data.type, 'hello')
      assert.equal(hello.data.seq, head)
      assert.equal(hello.data.protocolVersion, '2.0.0')
      // Replayed events start after the snapshot seq (1), in order.
      const replayed = []
      for (let seq = 2; seq <= head; seq += 1) {
        const frame = await stream.nextFrame()
        assert.equal(frame.data.type, 'event')
        assert.equal(frame.id, String(seq))
        replayed.push(frame.data.event.seq)
      }
      assert.deepEqual(replayed, Array.from({ length: head - 1 }, (_, index) => index + 2))
      // A live domain event still arrives after the replay; an older or missing
      // seq is dropped or answered with resync.
      fixture.publisher.publish(PROJECT_ID, {
        type: 'event',
        event: {
          seq: head,
          at: fixture.clock.now(),
          projectId: PROJECT_ID,
          type: 'timer.cleared',
          actor: 'plugin',
          payload: { timerId: 't1' },
        },
      })
      fixture.publisher.publish(PROJECT_ID, {
        type: 'event',
        event: {
          seq: head + 1,
          at: fixture.clock.now(),
          projectId: PROJECT_ID,
          type: 'timer.cleared',
          actor: 'plugin',
          payload: { timerId: 't2' },
        },
      })
      const live = await stream.nextFrame()
      assert.equal(live.data.type, 'event')
      assert.equal(live.data.event.seq, head + 1)
      // A seq gap becomes one resync frame.
      fixture.publisher.publish(PROJECT_ID, {
        type: 'event',
        event: {
          seq: head + 3,
          at: fixture.clock.now(),
          projectId: PROJECT_ID,
          type: 'timer.cleared',
          actor: 'plugin',
          payload: { timerId: 't3' },
        },
      })
      const resync = await stream.nextFrame()
      assert.equal(resync.data.type, 'resync')
      assert.equal(resync.data.reason, 'missing-events')
      // A runtime frame passes through unchanged.
      const runtime = { at: fixture.clock.now(), seq: head, topics: [], health: { inFlight: 0, normal: 0, suspect: 0, awaitingApproval: 0, oldestApprovalSince: null }, maxContext: null, rotations: 0 }
      fixture.publisher.publish(PROJECT_ID, { type: 'runtime', runtime })
      const runtimeFrame = await stream.nextFrame()
      assert.equal(runtimeFrame.data.type, 'runtime')
      assert.equal(runtimeFrame.data.runtime.seq, head)
    } finally {
      controller.abort()
      await stream.close().catch(() => {})
    }
  } finally {
    await server.close()
    await fixture.cleanup()
  }
})

test('SSE answers cursor-ahead, too-far-behind and invalid cursors', async () => {
  await (async () => {
    const fixture = await planPanelFixture()
    const server = await servePanel(fixture, { replayLimit: 1 })
    try {
      const planId = (await fixture.runtime.importPlan({ draft: planDraft() })).planId
      await fixture.runtime.approvePlan(planId)
      const head = await fixture.events.head()

      const ahead = await sseStream(server, withSession(`/api/cowork/events?after=${head + 5}`))
      const aheadHello = await ahead.stream.nextFrame()
      assert.equal(aheadHello.data.type, 'hello')
      assert.equal(aheadHello.data.seq, head)
      const aheadResync = await ahead.stream.nextFrame()
      assert.equal(aheadResync.data.type, 'resync')
      assert.equal(aheadResync.data.reason, 'cursor-ahead')
      ahead.controller.abort()
      await ahead.stream.close().catch(() => {})

      const far = await sseStream(server, withSession('/api/cowork/events?after=0'))
      const farHello = await far.stream.nextFrame()
      assert.equal(farHello.data.type, 'hello')
      const farResync = await far.stream.nextFrame()
      assert.equal(farResync.data.type, 'resync')
      assert.equal(farResync.data.reason, 'too-far-behind')
      far.controller.abort()
      await far.stream.close().catch(() => {})

      for (const query of ['after=x', 'after=-1']) {
        const bad = await server.json(withSession(`/api/cowork/events?${query}`), get())
        assert.equal(bad.status, 400)
        assert.equal(bad.body.error.code, 'request/invalid-query')
      }
      const noSession = await server.json('/api/cowork/events', get())
      assert.equal(noSession.status, 400)
      assert.equal(noSession.body.error.code, 'request/session-required')
      const foreign = await server.json(withSession('/api/cowork/events', 'nope'), get())
      assert.equal(foreign.status, 403)
      assert.equal(foreign.body.error.code, 'session/unknown')
    } finally {
      await server.close()
      await fixture.cleanup()
    }
  })()
})

test('SSE heartbeat fires on the schedule, stops on close, and projects stay isolated', async () => {
  const fixture = await planPanelFixture()
  const server = await servePanel(fixture, { heartbeatMs: 1234 })
  try {
    fixture.publisher.publish('other-project', {
      type: 'event',
      event: { seq: 1, at: fixture.clock.now(), projectId: 'other-project', type: 'timer.cleared', actor: 'plugin', payload: { timerId: 'x' } },
    })
    const { stream, controller } = await sseStream(server, withSession('/api/cowork/events'))
    try {
      const hello = await stream.nextFrame()
      assert.equal(hello.data.type, 'hello')
      assert.equal(server.heartbeats.length, 1)
      assert.equal(server.heartbeats[0].ms, 1234)
      fixture.clock.advance(30)
      server.heartbeats[0].callback()
      const heartbeat = await stream.nextFrame()
      assert.equal(heartbeat.data.type, 'heartbeat')
      assert.equal(heartbeat.data.at, fixture.clock.now())
      // Another project's event never reaches this connection; publishing on
      // this project still flushes the order.
      const currentProject = fixture.projectId ?? PROJECT_ID
      fixture.publisher.publish(currentProject, {
        type: 'event',
        event: { seq: 1, at: fixture.clock.now(), projectId: currentProject, type: 'timer.cleared', actor: 'plugin', payload: { timerId: 'mine' } },
      })
      const frame = await stream.nextFrame()
      assert.equal(frame.data.type, 'event')
      assert.equal(frame.data.event.payload.timerId, 'mine')
    } finally {
      controller.abort()
      await stream.close().catch(() => {})
    }
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(server.heartbeats[0].stopped, true)
  } finally {
    await server.close()
    await fixture.cleanup()
  }
})

test('SSE buffers live frames received while the stream is still starting', async () => {
  const fixture = await planPanelFixture()
  const server = await servePanel(fixture)
  try {
    const originalHead = fixture.events.head
    fixture.events.head = async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
      return originalHead.call(fixture.events)
    }
    try {
      const pending = sseStream(server, withSession('/api/cowork/events'))
      await new Promise((resolve) => setTimeout(resolve, 10))
      fixture.publisher.publish(PROJECT_ID, {
        type: 'event',
        event: { seq: 1, at: fixture.clock.now(), projectId: PROJECT_ID, type: 'timer.cleared', actor: 'plugin', payload: { timerId: 'early' } },
      })
      const { stream, controller } = await pending
      try {
        const hello = await stream.nextFrame()
        assert.equal(hello.data.type, 'hello')
        const early = await stream.nextFrame()
        assert.equal(early.data.type, 'event')
        assert.equal(early.data.event.payload.timerId, 'early')
      } finally {
        controller.abort()
        await stream.close().catch(() => {})
      }
    } finally {
      fixture.events.head = originalHead
    }
  } finally {
    await server.close()
    await fixture.cleanup()
  }
})

test('SSE turns a head failure into a JSON error and closes after a mid-stream failure', async () => {
  const fixture = await planPanelFixture()
  const server = await servePanel(fixture)
  try {
    const originalHead = fixture.events.head
    const originalRead = fixture.events.read
    try {
      fixture.events.head = async () => { throw new Error('head boom') }
      const failed = await server.json(withSession('/api/cowork/events'), get())
      assert.equal(failed.status, 500)
      assert.equal(failed.body.error.code, 'internal')
      fixture.events.head = originalHead

      await fixture.runtime.importPlan({ draft: planDraft() })
      let reads = 0
      fixture.events.read = async (after = 0) => {
        reads += 1
        if (reads === 2) throw new Error('read boom')
        return originalRead.call(fixture.events, after)
      }
      const response = await fetch(server.url(withSession('/api/cowork/events?after=0')), {
        headers: { 'x-test-auth': 'yes' },
      })
      assert.equal(response.status, 200)
      const body = await response.text()
      assert.match(body, /"type":"hello"/)
    } finally {
      fixture.events.head = originalHead
      fixture.events.read = originalRead
    }
  } finally {
    await server.close()
    await fixture.cleanup()
  }
})

test('R11: snapshot and the SSE hello settle within the 2 second budget', async () => {
  const fixture = await planPanelFixture()
  const server = await servePanel(fixture)
  try {
    await fixture.runtime.importPlan({ draft: planDraft() })
    const snapshotStarted = performance.now()
    const snapshot = await server.json(withSession('/api/cowork/snapshot'), get())
    const snapshotMs = performance.now() - snapshotStarted
    assert.equal(snapshot.status, 200)
    assert.ok(snapshotMs < 2000, `snapshot took ${snapshotMs}ms`)

    const streamStarted = performance.now()
    const { stream, controller } = await sseStream(server, withSession('/api/cowork/events'))
    try {
      const hello = await stream.nextFrame()
      const helloMs = performance.now() - streamStarted
      assert.equal(hello.data.type, 'hello')
      assert.ok(helloMs < 2000, `SSE hello took ${helloMs}ms`)
    } finally {
      controller.abort()
      await stream.close().catch(() => {})
    }
  } finally {
    await server.close()
    await fixture.cleanup()
  }
})
