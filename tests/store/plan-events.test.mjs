import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import '../support/ts-hook.mjs'

const { PlanAuditLog, PlanEventLog, PlanEventLogError } = await import('../../src/store/plan-events.ts')

const AT = '2026-12-14T00:00:00.000Z'

async function withTmp(run) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cowork-plan-events-'))
  try {
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function newEvent(index, overrides = {}) {
  return {
    at: AT,
    projectId: 'project-1',
    type: 'timer.set',
    actor: 'plugin',
    payload: { index },
    ...overrides,
  }
}

function eventsFile(repo) {
  return join(repo, '.dsh-cowork', 'events.jsonl')
}

function manifestFile(repo) {
  return join(repo, '.dsh-cowork', 'plan-store.json')
}

test('append assigns increasing seq, reads by after, heads, and notifies subscribers', async () => {
  await withTmp(async (repo) => {
    const log = new PlanEventLog({ repoPath: repo })
    const seen = []
    const unsubscribe = log.subscribe((event) => seen.push(event.seq))

    const batch = await log.append([newEvent(1), newEvent(2)])
    assert.deepEqual(batch.map((event) => event.seq), [1, 2])
    assert.equal(batch[0].at, AT)
    assert.equal(batch[0].payload.index, 1)
    assert.deepEqual(await log.read(), batch)
    assert.deepEqual(await log.read(1), [batch[1]])
    assert.equal(await log.head(), 2)
    assert.deepEqual(seen, [1, 2])

    unsubscribe()
    await log.append([newEvent(3)])
    assert.deepEqual(seen, [1, 2])
    assert.deepEqual((await log.read()).map((event) => event.seq), [1, 2, 3])
    assert.deepEqual(await log.append([]), [])
    assert.equal((await readFile(eventsFile(repo), 'utf8')).endsWith('\n'), true)
  })
})

test('concurrent appends never lose or interleave events', async () => {
  await withTmp(async (repo) => {
    const log = new PlanEventLog({ repoPath: repo })
    await Promise.all(
      Array.from({ length: 30 }, (_, index) => log.append([newEvent(index)])),
    )
    const events = await log.read()
    assert.equal(events.length, 30)
    assert.deepEqual(events.map((event) => event.seq), Array.from({ length: 30 }, (_, index) => index + 1))
    const lines = (await readFile(eventsFile(repo), 'utf8')).trim().split('\n')
    assert.equal(lines.length, 30)
    for (const line of lines) {
      assert.equal(JSON.parse(line).projectId, 'project-1')
    }
  })
})

test('separate processes appending to one log lose no events', async () => {
  await withTmp(async (repo) => {
    const script = join(repo, 'append-child.mjs')
    const hook = pathToFileURL(fileURLToPath(new URL('../support/ts-hook.mjs', import.meta.url))).href
    const source = pathToFileURL(fileURLToPath(new URL('../../src/store/plan-events.ts', import.meta.url))).href
    await writeFile(script, [
      `await import(${JSON.stringify(hook)})`,
      `const { PlanEventLog } = await import(${JSON.stringify(source)})`,
      'const index = Number(process.argv[2])',
      'const log = new PlanEventLog({ repoPath: process.argv[3] })',
      `for (let offset = 0; offset < 3; offset += 1) await log.append([{ at: ${JSON.stringify(AT)}, projectId: 'project-1', type: 'timer.set', actor: 'plugin', payload: { index: index * 10 + offset } }])`,
    ].join('\n'))
    const children = [0, 1, 2, 3].map((index) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script, String(index), repo], { stdio: ['ignore', 'ignore', 'pipe'] })
      let stderr = ''
      child.stderr.on('data', (chunk) => { stderr += chunk })
      child.on('error', reject)
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`child ${index} exited ${String(code)}: ${stderr}`))))
    }))
    await Promise.all(children)
    const events = await new PlanEventLog({ repoPath: repo }).read()
    assert.equal(events.length, 12)
    assert.deepEqual(events.map((event) => event.seq), Array.from({ length: 12 }, (_, index) => index + 1))
  })
})

test('a crash-torn final line is dropped while complete lines are preserved', async () => {
  await withTmp(async (repo) => {
    const log = new PlanEventLog({ repoPath: repo })
    const first = await log.append([newEvent(1)])
    const complete = await readFile(eventsFile(repo), 'utf8')
    await writeFile(eventsFile(repo), `${complete}{"seq":2,"at":`)
    const events = await log.read()
    assert.deepEqual(events, first)
    assert.equal(await readFile(eventsFile(repo), 'utf8'), complete)
    const next = await log.append([newEvent(2)])
    assert.deepEqual(next.map((event) => event.seq), [2])
  })
})

test('invalid new events are refused before anything is written', async () => {
  await withTmp(async (repo) => {
    const log = new PlanEventLog({ repoPath: repo })
    await assert.rejects(
      () => log.append([{ ...newEvent(1), payload: 'not-an-object' }]),
      (error) => error instanceof PlanEventLogError && error.code === 'events/invalid',
    )
    await assert.rejects(
      () => log.append([{ ...newEvent(1), seq: 9 }]),
      (error) => error instanceof PlanEventLogError && error.code === 'events/invalid',
    )
    await assert.rejects(() => readFile(eventsFile(repo), 'utf8'), /ENOENT/)
  })
})

test('a corrupt complete line or non-increasing seq fails the read closed', async () => {
  await withTmp(async (repo) => {
    await mkdir(join(repo, '.dsh-cowork'), { recursive: true })
    await writeFile(eventsFile(repo), `${JSON.stringify({ ...newEvent(1), seq: 1 })}\n{not json\n`)
    await assert.rejects(() => new PlanEventLog({ repoPath: repo }).read(), /invalid JSON/)
    await writeFile(eventsFile(repo), `${JSON.stringify({ ...newEvent(1), seq: 1, payload: 3 })}\n`)
    await assert.rejects(() => new PlanEventLog({ repoPath: repo }).read(), /invalid entry/)
    await writeFile(eventsFile(repo), `${JSON.stringify({ ...newEvent(1), seq: 2 })}\n${JSON.stringify({ ...newEvent(2), seq: 1 })}\n`)
    await assert.rejects(() => new PlanEventLog({ repoPath: repo }).read(), /seq must increase/)
  })
})

test('an external rewrite of the event log is detected and recorded', async () => {
  await withTmp(async (repo) => {
    const log = new PlanEventLog({ repoPath: repo })
    await log.append([newEvent(1)])
    const text = await readFile(eventsFile(repo), 'utf8')
    const edited = JSON.parse(text.trim())
    edited.payload = { index: 99 }
    await writeFile(eventsFile(repo), `${JSON.stringify(edited)}\n`)
    await assert.rejects(
      () => log.read(),
      (error) => error instanceof PlanEventLogError && error.code === 'events/external-write',
    )
    const audit = await log.audit.read()
    assert.equal(audit.length, 1)
    assert.equal(audit[0].type, 'state.external-write')
    assert.equal(audit[0].payload.file, 'events.jsonl')
    assert.notEqual(audit[0].payload.expected, audit[0].payload.actual)
  })
})

test('a pending marker from an interrupted commit is accepted and promoted', async () => {
  await withTmp(async (repo) => {
    const log = new PlanEventLog({ repoPath: repo })
    await log.append([newEvent(1)])
    const manifest = JSON.parse(await readFile(manifestFile(repo), 'utf8'))
    const committed = manifest.events
    await writeFile(manifestFile(repo), JSON.stringify({
      version: 1,
      events: { digest: 'a'.repeat(64), seq: 0 },
      pending: committed,
    }))
    assert.deepEqual((await log.read()).map((event) => event.seq), [1])
    const next = await log.append([newEvent(2)])
    assert.deepEqual(next.map((event) => event.seq), [2])
    const saved = JSON.parse(await readFile(manifestFile(repo), 'utf8'))
    assert.equal(saved.pending, null)
    assert.equal(saved.events.seq, 2)
  })
})

test('manifest, newer-version and corrupt-manifest errors are readable', async () => {
  await withTmp(async (repo) => {
    await mkdir(join(repo, '.dsh-cowork'), { recursive: true })
    const log = new PlanEventLog({ repoPath: repo })
    await writeFile(manifestFile(repo), '{broken')
    await assert.rejects(() => log.read(), /manifest|invalid JSON/)
    await writeFile(manifestFile(repo), '[]')
    await assert.rejects(() => log.read(), /manifest must be a JSON object/)
    await writeFile(manifestFile(repo), JSON.stringify({ version: 1, events: { digest: 1, seq: 0 } }))
    await assert.rejects(() => log.read(), /invalid integrity marker/)
    await writeFile(manifestFile(repo), JSON.stringify({ version: 2, events: null, pending: null }))
    await assert.rejects(() => log.append([newEvent(1)]), /newer than supported version 1/)
  })
})

test('the storage audit log appends, reads, heads and drops a torn tail on append', async () => {
  await withTmp(async (repo) => {
    const audit = new PlanAuditLog({ repoPath: repo, clock: () => new Date(AT) })
    const first = await audit.append('store.migrated', { source: 'test' })
    const second = await audit.append('attachments.cleaned', { removedFiles: [] })
    assert.deepEqual([first.seq, second.seq], [1, 2])
    assert.equal(first.at, AT)
    assert.deepEqual((await audit.read()).map((event) => event.seq), [1, 2])
    assert.deepEqual((await audit.read(1)).map((event) => event.seq), [2])
    assert.equal(await audit.head(), 2)
    const file = join(repo, '.dsh-cowork', 'store-events.jsonl')
    const complete = await readFile(file, 'utf8')
    await writeFile(file, `${complete}{"seq":3`)
    const third = await audit.append('state.external-write', { file: 'events.jsonl' })
    assert.equal(third.seq, 3)
    assert.equal((await audit.read()).length, 3)
    await assert.rejects(() => audit.append('unknown', {}), /invalid store event/)
  })
})
