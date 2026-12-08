import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  findTeamRecord,
  formatCostReport,
  projcacheDir,
  readSessionCost,
  readTeamSessions,
  resolveSessionIds,
  summarizeCosts,
} from '../../scripts/dev/session-cost.mjs'

function projection({ input, output, cacheRead, cacheWrite = 0, steps, pressure, title = 'private title' }) {
  const rows = {
    title: { val: title },
    tokenUsage: {
      val: {
        totals: {
          uncachedInputTokens: input,
          outputTokens: output,
          cacheReadTokens: cacheRead,
          cacheWriteTokens: cacheWrite,
        },
      },
    },
    contextPressure: { val: { pressureTokens: pressure } },
  }
  if (steps !== undefined) rows.sessionStats = { val: { steps } }
  return { version: 7, record: { rows } }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'cowork-session-cost-'))
  const cache = join(root, 'cache')
  const agentTeams = join(root, '.agent-teams')
  await mkdir(cache, { recursive: true })
  await mkdir(join(agentTeams, 'archive', 'v04-w1'), { recursive: true })
  await writeFile(
    join(agentTeams, 'archive', 'v04-w1', 'team.json'),
    `${JSON.stringify({
      captainSessionId: 'session-cap',
      members: [{ id: 'member-a' }, { id: 'member-b' }, { name: 'visual-checker', id: '' }, { id: 'session-cap' }],
    })}\n`,
    'utf8',
  )
  await writeFile(join(cache, 'session-cap.json'), `${JSON.stringify(projection({
    input: 10,
    output: 20,
    cacheRead: 70,
    steps: 4,
    pressure: 200,
  }))}\n`, 'utf8')
  await writeFile(join(cache, 'member-a.json'), `${JSON.stringify(projection({
    input: 100,
    output: 50,
    cacheRead: 150,
    steps: 2,
    pressure: 400,
    title: 'another private title',
  }))}\n`, 'utf8')
  return { root, cache, agentTeams }
}

test('session cost reads a team from the archive and keeps missing files explicit', async () => {
  const { root, cache, agentTeams } = await fixture()
  try {
    const teamPath = findTeamRecord(agentTeams, 'v04-w1')
    const team = JSON.parse(await readFile(teamPath, 'utf8'))
    assert.deepEqual(readTeamSessions(team), {
      ids: ['session-cap', 'member-a', 'member-b'],
      notStarted: ['visual-checker'],
    })
    assert.deepEqual(
      resolveSessionIds({ team: 'v04-w1' }, { cwd: root, agentTeamsRoot: agentTeams }),
      { ids: ['session-cap', 'member-a', 'member-b'], notStarted: ['visual-checker'] },
    )

    const rows = ['session-cap', 'member-a', 'member-b'].map((id) => readSessionCost(id, cache))
    assert.deepEqual(rows[0], {
      id: 'session-cap',
      missing: false,
      tokens: 100,
      steps: 4,
      avgContextTokens: 25,
      contextPressureTokens: 200,
    })
    assert.deepEqual(rows[1], {
      id: 'member-a',
      missing: false,
      tokens: 300,
      steps: 2,
      avgContextTokens: 150,
      contextPressureTokens: 400,
    })
    assert.deepEqual(rows[2], { id: 'member-b', missing: true })

    const summary = summarizeCosts(rows, ['visual-checker'])
    assert.equal(summary.totalTokens, 400)
    assert.equal(summary.totalSteps, 6)
    assert.equal(summary.avgContextTokens, 67)
    assert.deepEqual(summary.missing, ['member-b'])
    assert.deepEqual(summary.notStarted, ['visual-checker'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('session cost output contains only session ids, numbers, and the missing marker', async () => {
  const { root, cache } = await fixture()
  try {
    const summary = summarizeCosts([
      readSessionCost('session-cap', cache),
      readSessionCost('member-a', cache),
      readSessionCost('member-b', cache),
    ], ['visual-checker'])
    const report = formatCostReport(summary)
    assert.match(report, /session=session-cap tokens=100 steps=4 avgContextTokens=25 contextPressureTokens=200/u)
    assert.match(report, /session=member-b missing/u)
    assert.match(report, /not-started visual-checker/u)
    assert.match(report, /total tokens=400 steps=6 avgContextTokens=67 missing=1/u)
    assert.doesNotMatch(report, /private title|another private title|Users\/|\.json/u)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('session cost rejects unsafe ids and invalid modes', () => {
  assert.throws(() => readSessionCost('../escape', '/tmp'), /invalid session id/)
  assert.throws(() => resolveSessionIds({}, {}), /choose exactly one of --team or --session/)
  assert.throws(() => resolveSessionIds({ team: 'x', session: ['x'] }, {}), /choose exactly one of --team or --session/)
})

test('a headless session without sessionStats still reports tokens and marks steps missing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cowork-session-cost-headless-'))
  const cache = join(root, 'cache')
  await mkdir(cache, { recursive: true })
  try {
    await writeFile(join(cache, 'session-headless.json'), `${JSON.stringify(projection({
      input: 384,
      output: 133,
      cacheRead: 16128,
      pressure: 8328,
      title: 'private headless title',
    }))}\n`, 'utf8')
    const row = readSessionCost('session-headless', cache)
    assert.deepEqual(row, {
      id: 'session-headless',
      missing: false,
      tokens: 16645,
      steps: null,
      avgContextTokens: null,
      contextPressureTokens: 8328,
    })
    const summary = summarizeCosts([row])
    assert.equal(summary.totalTokens, 16645)
    assert.equal(summary.totalSteps, 0)
    assert.equal(summary.stepsMissing, 1)
    assert.equal(summary.avgContextTokens, null)
    const report = formatCostReport(summary)
    assert.match(report, /session=session-headless tokens=16645 steps=missing avgContextTokens=missing contextPressureTokens=8328/u)
    assert.match(report, /total tokens=16645 steps=missing avgContextTokens=missing missing=0 stepsMissing=1/u)
    assert.doesNotMatch(report, /private headless title|Users\/|\.json/u)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a corrupt sessionStats row stays an error instead of becoming missing steps', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cowork-session-cost-corrupt-'))
  const cache = join(root, 'cache')
  await mkdir(cache, { recursive: true })
  try {
    const document = projection({ input: 1, output: 1, cacheRead: 1, steps: 1, pressure: 1 })
    document.record.rows.sessionStats = { val: { steps: -1 } }
    await writeFile(join(cache, 'session-corrupt.json'), `${JSON.stringify(document)}\n`, 'utf8')
    assert.throws(() => readSessionCost('session-corrupt', cache), /invalid sessionStats\.steps/u)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('DSH_PROJCACHE_DIR overrides the default projection directory', () => {
  const dir = join(tmpdir(), 'custom-projcache')
  assert.equal(projcacheDir({ DSH_PROJCACHE_DIR: dir }), dir)
})
