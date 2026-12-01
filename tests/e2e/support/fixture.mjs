/**
 * Throwaway git fixture for one E2E scenario.
 *
 * The fixture starts as a real repository on a non-protected branch
 * (`e2e-work`), the same invariant the work-item/merge tools require; `main` is
 * only an ancestor ref. A scenario that must run in the real first-use shape
 * calls {@link useDefaultEnvironment} before it initializes the project, which
 * leaves the repository on its only branch, `main`. Every fixture declares the
 * environment it represents; both ids are registered in
 * `tests/acceptance/environments.json` and the invariant guard rejects a
 * declaration that is missing there.
 *
 * It carries the three files the scenarios touch: README, PLAN for the plan
 * request, and a `.gitignore` that keeps `.dsh-cowork/` out of git.
 */

import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Environment ids a fixture can declare; both are registered in environments.json. */
export const E2E_ENVIRONMENTS = Object.freeze({
  /** The real first-use shape: a repository checked out on its only branch, `main`. */
  default: 'default',
  /** The existing lane fixture: a non-protected branch the merge tools accept. */
  work: 'e2e-work',
})

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 60_000 })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${result.stderr.trim()}`)
  }
  return result.stdout.trim()
}

/**
 * @param {string} parent Directory the fixture is created under.
 * @returns {Promise<{
 *   path: string,
 *   branch: string,
 *   mainRef: string,
 *   head: string,
 *   environment: string,
 * }>}
 */
export async function createFixture(parent) {
  const path = await mkdtemp(join(parent, 'fixture-'))
  git(path, ['init', '-b', 'main'])
  git(path, ['config', 'user.email', 'e2e@dsh-cowork.invalid'])
  git(path, ['config', 'user.name', 'dsh-cowork e2e'])
  await writeFile(join(path, 'README.md'), '# dsh-cowork E2E fixture\n')
  await writeFile(join(path, '.gitignore'), '.dsh-cowork/\n')
  await writeFile(join(path, 'PLAN.md'), '# Fixture plan\n\n1. Keep the fixture deterministic.\n')
  git(path, ['add', 'README.md', '.gitignore', 'PLAN.md'])
  git(path, ['commit', '-m', 'init'])
  const mainRef = git(path, ['rev-parse', 'refs/heads/main'])
  git(path, ['checkout', '-b', 'e2e-work'])
  return {
    path,
    branch: E2E_ENVIRONMENTS.work,
    mainRef,
    head: git(path, ['rev-parse', 'HEAD']),
    environment: E2E_ENVIRONMENTS.work,
  }
}

/**
 * Move a fresh fixture to the real default environment: check out `main` and
 * delete the non-protected branch, so the repository has exactly the shape a
 * real first use has. Must run before the project is initialized; the scenario
 * that calls it asserts the declared environment instead of trusting this.
 *
 * @param {Awaited<ReturnType<typeof createFixture>>} fixture The fresh fixture.
 * @returns {Promise<typeof fixture>} The same fixture, now declaring `default`.
 */
export async function useDefaultEnvironment(fixture) {
  if (fixture.environment !== E2E_ENVIRONMENTS.work) {
    throw new Error(`useDefaultEnvironment needs a fresh fixture, got ${String(fixture.environment)}`)
  }
  git(fixture.path, ['checkout', 'main'])
  git(fixture.path, ['branch', '-D', E2E_ENVIRONMENTS.work])
  fixture.branch = 'main'
  fixture.head = git(fixture.path, ['rev-parse', 'HEAD'])
  fixture.environment = E2E_ENVIRONMENTS.default
  return fixture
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

/** The checked-out branch of a real repository, or an empty string when detached. */
export function readGitBranch(repositoryPath) {
  return git(repositoryPath, ['branch', '--show-current'])
}

/** Every local branch name of a real repository. */
export function readGitBranches(repositoryPath) {
  const output = git(repositoryPath, ['branch', '--format=%(refname:short)'])
  return output === '' ? [] : output.split('\n')
}

/** The porcelain status of a real repository; empty means clean. */
export function readGitStatus(repositoryPath) {
  return git(repositoryPath, ['status', '--porcelain'])
}

/** Whether a ref (for example `MERGE_HEAD`) exists in a real repository. */
export function gitRefExists(repositoryPath, ref) {
  const result = spawnSync('git', ['rev-parse', '--verify', '-q', ref], {
    cwd: repositoryPath,
    encoding: 'utf8',
    timeout: 60_000,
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
