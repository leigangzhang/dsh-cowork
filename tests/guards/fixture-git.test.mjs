import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDefaultFixture, createUninitializedFixture, initializeRepository } from '../../scripts/lib/fixture.mjs'

/**
 * E2E git fixtures must not inherit the machine's global hooks or templates.
 * A failing global pre-commit/commit-msg hook proves setup and later host-side
 * commits inside a fixture stay isolated; the raw-repository control proves the
 * hook would otherwise turn the same commit red.
 */

const HOOK = '#!/bin/sh\necho hook-ran >> "$HOOK_MARKER"\nexit 1\n'

async function failingGlobalConfig(root) {
  const hooks = join(root, 'hooks')
  await mkdir(hooks, { recursive: true })
  for (const name of ['pre-commit', 'commit-msg']) {
    const path = join(hooks, name)
    await writeFile(path, HOOK)
    await chmod(path, 0o755)
  }
  const config = join(root, 'global.gitconfig')
  await writeFile(config, `[core]\n\thooksPath = ${hooks}\n[user]\n\temail = global@example.invalid\n\tname = Global User\n`)
  return config
}

function runGit(cwd, args, env) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } })
}

test('fixture repositories ignore the machine global hooks during setup and later commits', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cowork-fixture-git-'))
  const previous = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM }
  try {
    const globalConfig = await failingGlobalConfig(root)
    const marker = join(root, 'hook.marker')
    const processEnv = { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1', HOOK_MARKER: marker }
    process.env.GIT_CONFIG_GLOBAL = globalConfig
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    process.env.HOOK_MARKER = marker

    const fixture = await createDefaultFixture(root)
    assert.equal(
      (await readFile(join(fixture.path, '.git', 'config'), 'utf8')).includes('hooksPath = /dev/null'),
      true,
      'the fixture repository pins core.hooksPath to /dev/null',
    )

    await writeFile(join(fixture.path, 'README.md'), '# second commit\n')
    const added = runGit(fixture.path, ['add', 'README.md'], processEnv)
    assert.equal(added.status, 0, added.stderr)
    const committed = runGit(fixture.path, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'second'], processEnv)
    assert.equal(committed.status, 0, `a fixture commit must not run the global hook: ${committed.stderr}`)

    const uninitialized = await createUninitializedFixture(root)
    await initializeRepository(uninitialized.path)
    const initialized = await createDefaultFixture(root)
    assert.equal(initialized.head.length, 40)

    const raw = join(root, 'raw')
    await mkdir(raw, { recursive: true })
    const rawInit = spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: raw, encoding: 'utf8', env: { ...process.env, ...processEnv } })
    assert.equal(rawInit.status, 0, rawInit.stderr)
    await writeFile(join(raw, 'file.txt'), 'x\n')
    spawnSync('git', ['add', 'file.txt'], { cwd: raw, encoding: 'utf8', env: { ...process.env, ...processEnv } })
    const rawCommit = runGit(raw, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'control'], processEnv)
    assert.notEqual(rawCommit.status, 0, 'the failing global hook must reject an unisolated repository commit')
    assert.equal(await readFile(marker, 'utf8').catch(() => ''), 'hook-ran\n')
  } finally {
    if (previous.global === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = previous.global
    if (previous.nosystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM
    else process.env.GIT_CONFIG_NOSYSTEM = previous.nosystem
    await rm(root, { recursive: true, force: true })
  }
})
