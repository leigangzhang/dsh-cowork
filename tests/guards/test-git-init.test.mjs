import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDefaultFixture, createUninitializedFixture, initializeRepository } from '../../scripts/lib/fixture.mjs'

/**
 * Test repositories must pick their branch explicitly.
 *
 * A runner whose PATH resolves to a git that ignores the system gitconfig can
 * default `git init` to `master`; fixtures then fail on `main` assumptions.
 * Tests and evidence scripts therefore initialize with `-b main` (git >= 2.28,
 * oldest runner is 2.33.0). This guard scans every such git init call and
 * proves a missing branch flag is rejected.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const SELF = resolve(fileURLToPath(import.meta.url))
const SCAN_ROOTS = ['tests', 'scripts/evidence', 'scripts/lanes', 'scripts/lib', 'tools/code-health']
const CODE_FILE = /\.(?:mjs|js|ts)$/u
const CALL_PATTERN = /\b(?:git[A-Za-z0-9_]*|execFileSync|spawnSync|execSync|exec)\s*\(/gu
const BRANCH_FLAG = /['"]-b['"]|['"]--initial-branch(?:=[^'"]*)?['"]/u

const STRING_PATTERN = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/gu

/** Blank quoted strings while preserving offsets so brackets inside them cannot count. */
function maskStrings(text) {
  return text.replace(STRING_PATTERN, (match) => ' '.repeat(match.length))
}

/** The closing paren of the call starting at the opening paren index. */
function callEnd(masked, open) {
  let depth = 0
  for (let index = open; index < masked.length; index += 1) {
    if (masked[index] === '(') depth += 1
    else if (masked[index] === ')') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

/**
 * Find every git init call that omits `-b` or `--initial-branch`.
 *
 * @param {string} file Repo-relative file path for messages.
 * @param {string} text Source text.
 * @returns {string[]} One message per unguarded git init.
 */
export function gitInitViolations(file, text) {
  const violations = []
  const masked = maskStrings(text)
  CALL_PATTERN.lastIndex = 0
  for (;;) {
    const match = CALL_PATTERN.exec(text)
    if (match === null) break
    const name = match[0].slice(0, match[0].indexOf('(')).trim()
    const open = match.index + match[0].length - 1
    const end = callEnd(masked, open)
    if (end === -1) continue
    const call = text.slice(match.index, end + 1)
    const isGitHelper = name.startsWith('git')
    if (!isGitHelper && !/['"]git['"]/u.test(call)) continue
    const initAt = call.search(/['"]init['"]/u)
    if (initAt === -1) continue
    if (/['"]commit['"]/u.test(call.slice(0, initAt))) continue
    if (BRANCH_FLAG.test(call)) continue
    const line = text.slice(0, match.index).split('\n').length
    violations.push(`${file}:${String(line)} git init must pass -b main or --initial-branch=main: ${call.replace(/\s+/gu, ' ').slice(0, 160)}`)
  }
  return violations
}

/** Every code file under one directory, recursively. */
function walk(directory) {
  const files = []
  for (const entry of readdirSync(directory)) {
    if (entry === 'node_modules') continue
    const path = join(directory, entry)
    if (statSync(path).isDirectory()) files.push(...walk(path))
    else if (CODE_FILE.test(entry)) files.push(path)
  }
  return files
}

test('test and evidence code creates every git repository on main explicitly', () => {
  const violations = []
  for (const scanRoot of SCAN_ROOTS) {
    for (const path of walk(join(root, scanRoot))) {
      if (resolve(path) === SELF) continue
      violations.push(...gitInitViolations(relative(root, path), readFileSync(path, 'utf8')))
    }
  }
  assert.deepEqual(violations, [])
})

test('the git init guard rejects a missing branch flag and accepts explicit main', () => {
  const rejected = [
    "git(repo, ['init', '-q'])",
    "gitSync(repo, ['init', '-q'])",
    "git(root, 'init')",
    "git(path, 'init', '--bare', '--quiet')",
    "spawnSync('git', ['init', '-q'], { cwd: dir })",
    "execFileSync('git', ['-C', dir, 'init', '--bare'], { stdio: 'ignore' })",
    "execFileSync('git', ['-C', dir, 'init', '-q'], { stdio: 'ignore' })",
  ]
  for (const source of rejected) {
    assert.ok(gitInitViolations('fixture.mjs', source).length > 0, `expected rejection: ${source}`)
  }
  const accepted = [
    "git(repo, ['init', '-q', '-b', 'main'])",
    "gitSync(repo, ['init', '-q', '-b', 'main'])",
    "git(path, 'init', '--bare', '--initial-branch=main', '--quiet')",
    "git(dir, ['init', '--initial-branch=main'])",
    "execFileSync('git', ['-C', directory, 'init', '-q', '-b', 'main'], { stdio: 'ignore' })",
    "git(dir, ['commit', '-m', 'init'])",
    "await ledger.run('init', {}, async () => 1)",
  ]
  for (const source of accepted) {
    assert.deepEqual(gitInitViolations('fixture.mjs', source), [], `expected acceptance: ${source}`)
  }
})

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
