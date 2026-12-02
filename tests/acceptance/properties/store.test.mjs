import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { makeSeedProject, makeTopicFixture, withRepo } from '../../support/inbox-fixtures.mjs'

/**
 * Store integrity properties.
 *
 * `index.json` is the project's source of truth, so a writer that bypasses the
 * store leaves a document the store never validated. This reproduction pins the
 * current wrong behaviour: a direct edit that sets `status: resolved` while
 * `resolvedAt` stays null is read back as-if valid, no detection event is
 * recorded, and nothing tells the user the file changed outside the plugin
 * (L5). R2 owns the detection.
 */
const { ProjectStore } = await import('../../../src/store/project-store.ts')

const NOW = new Date('2026-12-01T11:00:00.000Z')
const TOPIC = 'session-store-topic'
const topic = makeTopicFixture({ topicId: TOPIC, title: 'Store integrity' })
const seedProject = makeSeedProject({ clock: () => NOW })

test('a direct index rewrite is read back without a detection event', async () => {
  await withRepo(async (repoPath) => {
    const store = await seedProject(repoPath, [topic()], { master: 'session-master' })
    const indexFile = join(repoPath, '.dsh-cowork', 'index.json')
    const before = JSON.parse(await readFile(indexFile, 'utf8'))
    const edited = structuredClone(before)
    edited.topics[0].status = 'resolved'
    edited.topics[0].resolvedAt = null
    edited.topics[0].resolvedBy = null
    await writeFile(indexFile, `${JSON.stringify(edited, null, 2)}\n`, 'utf8')

    const plugin = new ProjectStore({ repoPath, clock: () => NOW })
    const read = await plugin.readIndexDocument()
    const row = read.topics.find((entry) => entry.topicId === TOPIC)
    assert.equal(row?.status, 'resolved')
    assert.equal(row?.resolvedAt, null, 'an external edit can leave a resolved topic with no resolution time; the plugin read it back undetected')
    const activity = await plugin.readActivity(200)
    assert.equal(activity.events.length, 0, 'no detection event records the external edit (L5)')
    // The plugin's own writer never produces this pair; only the external file
    // does, so the next store write still trusts the inconsistent state.
    assert.notDeepEqual(before.topics[0].status, row?.status)
  }, 'cowork-property-store-')
})
