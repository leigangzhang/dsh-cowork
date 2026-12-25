/**
 * Throwaway git fixtures for the keyless E2E lane.
 *
 * Each environment registered in `tests/acceptance/environments.json` names one
 * factory here, and the runner picks it from that entry: a scenario cannot
 * choose its own repository shape to hide a failure in the default one. The
 * default shape is a real first-use repository — one `main` branch with the
 * first commit, checked out on `main`. Every registered environment keeps that
 * target: T6 made `main` the one merge target, so no scenario needs a
 * non-protected branch shape.
 *
 * The tree carries the three files the scenarios touch: README, PLAN for the
 * plan request, and a `.gitignore` that keeps `.dsh-cowork/` out of git.
 */

import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Files every fixture starts with, in the order they are committed. */
const BASE_FILES = new Map([
  ['README.md', '# dsh-cowork E2E fixture\n'],
  ['.gitignore', '.dsh-cowork/\n'],
  ['PLAN.md', '# Fixture plan\n\n1. Keep the fixture deterministic.\n'],
])

/**
 * Git environment for the throwaway fixtures: ignore the machine's global and
 * system git config (personal hook paths, signing, templates), and never prompt.
 */
const FIXTURE_GIT_ENV = (() => {
  const env = { ...process.env }
  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_NAMESPACE',
    'GIT_CONFIG_SYSTEM',
  ]) {
    delete env[key]
  }
  env.GIT_CONFIG_GLOBAL = '/dev/null'
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_TERMINAL_PROMPT = '0'
  return env
})()

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 60_000, env: FIXTURE_GIT_ENV })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${result.stderr.trim()}`)
  }
  return result.stdout.trim()
}

/**
 * Make an existing directory a `main` repository with one commit of BASE_FILES.
 *
 * A first-use scenario starts in a directory that is not a repository yet and
 * initializes git only after `cowork_project_init`, so the git step is separate
 * from creating the directory.
 *
 * @param {string} path Existing directory.
 * @returns {Promise<void>}
 */
export async function initializeRepository(path) {
  git(path, ['init', '-b', 'main'])
  // A fixture repository must not run the machine's global hooks on commits,
  // including commits issued later by the host's bash tool inside this repo.
  git(path, ['config', 'core.hooksPath', '/dev/null'])
  git(path, ['config', 'user.email', 'e2e@dsh-cowork.invalid'])
  git(path, ['config', 'user.name', 'dsh-cowork e2e'])
  for (const [name, content] of BASE_FILES) await writeFile(join(path, name), content)
  git(path, ['add', ...BASE_FILES.keys()])
  git(path, ['commit', '-m', 'init'])
}

/**
 * Create the shared repository shape: `main` with one commit of BASE_FILES.
 *
 * @param {string} parent Directory the fixture is created under.
 * @returns {Promise<string>} The repository path, still checked out on `main`.
 */
async function createRepository(parent) {
  const path = await mkdtemp(join(parent, 'fixture-'))
  await initializeRepository(path)
  return path
}

/**
 * The real first-use fixture: one `main` branch, checked out on `main`.
 *
 * @param {string} parent Directory the fixture is created under.
 * @returns {Promise<{path: string, branch: string, mainRef: string, head: string}>}
 */
export async function createDefaultFixture(parent) {
  const path = await createRepository(parent)
  return {
    path,
    branch: 'main',
    mainRef: git(path, ['rev-parse', 'refs/heads/main']),
    head: git(path, ['rev-parse', 'HEAD']),
  }
}

/**
 * A real first-use directory that is not a repository yet.
 *
 * @param {string} parent Directory the fixture is created under.
 * @returns {Promise<{path: string, branch: null, mainRef: null, head: null}>}
 */
export async function createUninitializedFixture(parent) {
  const path = await mkdtemp(join(parent, 'fixture-'))
  return { path, branch: null, mainRef: null, head: null }
}

/**
 * The default shape plus one uncommitted change to the committed README.
 *
 * @param {string} parent Directory the fixture is created under.
 * @returns {Promise<{path: string, branch: string, mainRef: string, head: string, dirtyPath: string}>}
 */
export async function createDirtyFixture(parent) {
  const fixture = await createDefaultFixture(parent)
  await writeFile(join(fixture.path, 'README.md'), '# dsh-cowork E2E fixture\n\nuncommitted draft\n')
  return { ...fixture, dirtyPath: 'README.md' }
}

/**
 * `main` and a `conflict` branch that both edited the same README line.
 *
 * @param {string} parent Directory the fixture is created under.
 * @returns {Promise<{path: string, branch: string, mainRef: string, head: string, conflictBranch: string}>}
 */
export async function createConflictFixture(parent) {
  const path = await createRepository(parent)
  git(path, ['checkout', '-b', 'conflict'])
  await commitFile(path, 'README.md', '# dsh-cowork E2E fixture from the topic', 'topic: rewrite the README')
  git(path, ['checkout', 'main'])
  const head = await commitFile(path, 'README.md', '# dsh-cowork E2E fixture from main', 'main: rewrite the README')
  return { path, branch: 'main', mainRef: head, head, conflictBranch: 'conflict' }
}

/**
 * Every factory an environment may name after `fixture.mjs#`.
 *
 * @type {Map<string, (parent: string) => Promise<object>>}
 */
export const FIXTURE_FACTORIES = new Map([
  ['createDefaultFixture', createDefaultFixture],
  ['createDirtyFixture', createDirtyFixture],
  ['createConflictFixture', createConflictFixture],
  ['createUninitializedFixture', createUninitializedFixture],
])

/**
 * The factory an environment's `fixture` entry names.
 *
 * @param {{id: string, fixture: string | null, reason: string | null}} environment Registered environment.
 * @returns {(parent: string) => Promise<object>} The factory the runner calls.
 */
export function fixtureFactoryFor(environment) {
  if (environment.fixture === null) {
    throw new Error(`environment ${environment.id} has no executable fixture: ${String(environment.reason)}`)
  }
  const [path, name] = environment.fixture.split('#')
  if (name === undefined) throw new Error(`environment ${environment.id}: fixture ${path} names no factory after #`)
  const factory = FIXTURE_FACTORIES.get(name)
  if (factory === undefined) {
    const known = [...FIXTURE_FACTORIES.keys()].join(', ')
    throw new Error(`environment ${environment.id}: fixture ${environment.fixture} resolves to no fixture factory (known: ${known})`)
  }
  return factory
}

/** Remove the fixture tree; safe when it was already removed. */
export async function removeFixture(path) {
  // A background store write can still be creating the final file when the
  // scenario's last wait settles; retry the tree removal instead of turning a
  // cleanup race into a red run.
  await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

/** Read one JSON file, or `undefined` while the writer has not created it yet. */
export async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
}

/** The project index at `<fixture>/.dsh-cowork/index.json`. */
export function readIndex(fixture) {
  return readJson(join(fixture, '.dsh-cowork', 'index.json'))
}

/** The project request inbox at `<fixture>/.dsh-cowork/inbox.json`. */
export function readInbox(fixture) {
  return readJson(join(fixture, '.dsh-cowork', 'inbox.json'))
}

/** Every `.json` file directly under one `.dsh-cowork` subdirectory, parsed. */
export async function readJsonDirectory(fixture, subdirectory) {
  const directory = join(fixture, '.dsh-cowork', subdirectory)
  let names
  try {
    names = await readdir(directory)
  } catch {
    return []
  }
  const rows = []
  for (const name of names.filter((entry) => entry.endsWith('.json'))) {
    const value = await readJson(join(directory, name))
    if (value !== undefined) rows.push({ name, value })
  }
  return rows
}

/**
 * Write one file into an isolated clone and commit it, returning the new HEAD.
 * The keyless lane cannot rely on the host bash sandbox, so the reviewed range
 * is prepared by the harness process; the review and merge under test stay real.
 */
export async function commitFile(repositoryPath, fileName, content, message) {
  await writeFile(join(repositoryPath, fileName), `${content}\n`)
  git(repositoryPath, ['add', fileName])
  git(repositoryPath, ['commit', '-m', message])
  return git(repositoryPath, ['rev-parse', 'HEAD'])
}

/** Resolve one commit in a real repository, e.g. the clone HEAD after a commit. */
export function readGitHead(repositoryPath, ref = 'HEAD') {
  return git(repositoryPath, ['rev-parse', ref])
}

/** The porcelain working-tree status; empty means the repository is clean. */
export function readGitStatus(repositoryPath) {
  return git(repositoryPath, ['status', '--porcelain'])
}

/** Whether one git ref exists in a real repository. */
export function gitRefExists(repositoryPath, ref) {
  const result = spawnSync('git', ['rev-parse', '--verify', '--quiet', ref], {
    cwd: repositoryPath,
    encoding: 'utf8',
    timeout: 60_000,
    env: FIXTURE_GIT_ENV,
  })
  if (result.error !== undefined) throw result.error
  return result.status === 0
}

/** Parse the activity JSONL, skipping invalid lines the store would skip too. */
export async function readActivity(fixture) {
  const text = await readText(join(fixture, '.dsh-cowork', 'activity.jsonl'))
  if (text === undefined) return []
  const events = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      events.push(JSON.parse(line))
    } catch {
      // The panel's store reader also skips malformed lines; a scenario that
      // needs them must assert that skip separately.
    }
  }
  return events
}

/** Read a text file, or `undefined`. */
export async function readText(path) {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return undefined
  }
}
