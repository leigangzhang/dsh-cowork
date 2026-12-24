#!/usr/bin/env node
/**
 * Working-tree and artifact identity used by the lanes, evidence, and reviews.
 *
 * The lane records the state it measured; the gate refuses a report whose
 * recorded HEAD, diff, or porcelain set no longer matches the live tree, so a
 * stale report cannot be presented as current evidence.
 *
 * Three diff-identity calculations moved here unchanged from their original
 * callers: the shared worktree diff against HEAD (`gitDiffSha256`), the E2E
 * lane's worktree diff (`e2eWorktreeDiffSha256`), and the review artifact's
 * base..head binary diff (`binaryDiffSha`). Unifying their flags on
 * `--full-index` is a separate change because it can change published diff
 * digests.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'

/** Upper bound for one git read; the diff can carry binary fixtures. */
const MAX_GIT_BUFFER = 64 * 1024 * 1024


/**
 * The flags recorded in `diff.command`; the algorithm and object formatting are
 * fixed so every clone hashes the same bytes. `--full-index` keeps blob ids out
 * of `core.abbrev=auto`: abbreviation length follows the repository object
 * count, so a full clone and a ref-limited clone would otherwise emit different
 * `index` lines for the same commits and disagree on the diff SHA-256.
 */
export const ARTIFACT_DIFF_FLAGS = Object.freeze(['-c', 'diff.algorithm=myers', 'diff', '--no-ext-diff', '--no-textconv', '--binary', '--full-index'])

export function gitBytes(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', ...args], {
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LANG: 'C', LC_ALL: 'C' },
    maxBuffer: MAX_GIT_BUFFER,
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    const detail = result.stderr.toString('utf8').trim() || `git exited with status ${String(result.status)}`
    throw new Error(`git ${args.join(' ')}: ${detail}`)
  }
  return result.stdout
}

/**
 * The binary diff bytes for one base..head range with the fixed identity flags.
 *
 * @param {string} cwd Repository root.
 * @param {string} base Base commit SHA.
 * @param {string} head Head commit SHA.
 * @returns {Buffer} Binary diff bytes.
 */
export function artifactDiffBytes(cwd, base, head) {
  return gitBytes(cwd, [...ARTIFACT_DIFF_FLAGS, `${base}..${head}`])
}

/**
 * Hash the binary diff for one base..head range with a fixed algorithm.
 *
 * @param {string} cwd Repository root.
 * @param {string} base Base commit SHA.
 * @param {string} head Head commit SHA.
 * @returns {string} SHA-256 of the binary diff.
 */
export function binaryDiffSha(cwd, base, head) {
  return sha256(artifactDiffBytes(cwd, base, head))
}

/**
 * The E2E lane's worktree diff against HEAD, kept byte-for-byte unchanged from
 * its original implementation; unifying it with `gitDiffSha256` is follow-up.
 *
 * @param {string} cwd Repository root.
 * @returns {string} SHA-256 of the binary worktree diff.
 */
export function e2eWorktreeDiffSha256(cwd) {
  const diff = spawnSync('git', ['-C', cwd, 'diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD'], {
    maxBuffer: MAX_GIT_BUFFER,
  })
  if (diff.error !== undefined) throw diff.error
  if (diff.status !== 0) throw new Error(`git diff HEAD: ${String(diff.status)}`)
  return sha256(diff.stdout)
}

/**
 * SHA-256 of a string or byte buffer.
 *
 * @param {string|Buffer|Uint8Array} bytes Content to digest.
 * @returns {string} Lowercase hex digest.
 */
export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * One git read, failing when the command fails.
 *
 * @param {string} cwd Repository working directory.
 * @param {string[]} args Git arguments.
 * @param {boolean} [binary] Keep stdout as bytes instead of UTF-8.
 * @returns {Buffer|string} Trimmed text, or raw bytes when `binary`.
 */
function git(cwd, args, binary = false) {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: binary ? null : 'utf8',
    maxBuffer: MAX_GIT_BUFFER,
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${String(result.stderr).trim() || `exit ${String(result.status)}`}`)
  }
  return binary ? result.stdout : result.stdout.trim()
}

/**
 * The current HEAD commit.
 *
 * @param {string} cwd Repository working directory.
 * @returns {string} Full commit SHA.
 */
export function gitHeadSha(cwd) {
  return git(cwd, ['rev-parse', 'HEAD'])
}

/**
 * The porcelain lines, including untracked files.
 *
 * @param {string} cwd Repository working directory.
 * @returns {string[]} Non-empty porcelain lines.
 */
export function gitPorcelain(cwd) {
  return git(cwd, ['status', '--porcelain', '--untracked-files=all']).split('\n').filter((line) => line !== '')
}

/**
 * The base commit the evidence is compared against: `origin/main` when
 * resolvable, otherwise null. It is informational; freshness binds HEAD.
 *
 * @param {string} cwd Repository working directory.
 * @returns {string|null} Full commit SHA or null.
 */
export function gitBaseSha(cwd) {
  const result = spawnSync('git', ['-C', cwd, 'rev-parse', '--verify', '--quiet', 'origin/main'], {
    encoding: 'utf8',
    maxBuffer: MAX_GIT_BUFFER,
  })
  return result.status === 0 ? result.stdout.trim() : null
}

/**
 * SHA-256 of the binary worktree diff against HEAD.
 *
 * `--no-ext-diff`/`--no-textconv` keep the digest local to the repository
 * configuration; the lane results and the recorded evidence use this one
 * command so their identities compare byte for byte.
 *
 * @param {string} cwd Repository working directory.
 * @returns {string} Hex digest.
 */
export function gitDiffSha256(cwd) {
  return sha256(git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD'], true))
}

/**
 * @param {string} cwd Repository working directory.
 * @returns {{head: string, dirty: boolean, gitStatus: string[]}}
 * @throws {Error} when git is unavailable or the directory is not a work tree.
 */
export function gitState(cwd) {
  const porcelain = gitPorcelain(cwd)
  return {
    head: gitHeadSha(cwd),
    dirty: porcelain.length > 0,
    gitStatus: porcelain.slice(0, 200),
  }
}
