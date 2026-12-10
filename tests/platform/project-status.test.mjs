import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { makeSeedProject, withRepo } from '../support/inbox-fixtures.mjs'

/**
 * The synchronous project read behind `cowork:status` (R12 A3).
 *
 * The section registration is covered by tests/app/apply.test.mjs; this file
 * drives the read itself, including the damaged and unreadable files that must
 * render the explicit unavailable text instead of a partial snapshot.
 */
const { renderProjectStatus } = await import('../../src/platform/project-status.ts')

const seedProject = makeSeedProject()
const seedEmptyProject = (repoPath) => seedProject(repoPath, [])

test('an activity stream or request directory that cannot be read renders unavailable', async () => {
  await withRepo(async (repoPath) => {
    await seedEmptyProject(repoPath)
    const render = () => renderProjectStatus(repoPath).text

    await mkdir(join(repoPath, '.dsh-cowork', 'activity.jsonl'), { recursive: true })
    assert.match(render(), /^Cowork project status is unavailable \(.*EISDIR.*\)/)

    await writeFile(join(repoPath, '.dsh-cowork', 'requests'), 'not a directory', 'utf8')
    assert.match(render(), /^Cowork project status is unavailable \(.*ENOTDIR.*\)/)
  })
})

test('a status read skips damaged activity lines and damaged or foreign request files', async () => {
  await withRepo(async (repoPath) => {
    await seedEmptyProject(repoPath)
    await writeFile(join(repoPath, '.dsh-cowork', 'activity.jsonl'), 'not json\n{"type":"x"}\n\n', 'utf8')
    await mkdir(join(repoPath, '.dsh-cowork', 'requests'), { recursive: true })
    await writeFile(join(repoPath, '.dsh-cowork', 'requests', 'notes.txt'), 'ignored', 'utf8')
    await writeFile(join(repoPath, '.dsh-cowork', 'requests', 'broken.json'), '{', 'utf8')

    const text = renderProjectStatus(repoPath).text
    assert.match(text, /Pending inbox requests: 0\./)
    assert.match(text, /Recent activity \(oldest first\): none\./)
  })
})
