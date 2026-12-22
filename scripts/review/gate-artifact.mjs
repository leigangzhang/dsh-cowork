#!/usr/bin/env node
/**
 * Bind a verification or review to one artifact identity.
 *
 * The artifact is the candidate HEAD plus the SHA-256 of the binary diff from a
 * caller-verified base, the current porcelain status, and the four
 * `change-scope` path groups. Two runs against the same base and head print the
 * same JSON; any commit, staged edit, unstaged edit, or untracked file changes
 * at least one field, so a stale report cannot be passed off as current.
 *
 * This is deliberately not a base resolver: the caller passes the live PR or
 * parent ref it verified, exactly like `change-scope`.
 *
 * Usage:
 *   node scripts/review/gate-artifact.mjs --base <ref> [--head <ref>]
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { parseArgs } from 'node:util'
import { runRenderer } from '../cli-entry.mjs'
import { collectChangeScope } from './change-scope.mjs'

const FORMAT_VERSION = 1
const MAX_GIT_BUFFER = 64 * 1024 * 1024

/**
 * The flags recorded in `diff.command`; the algorithm and object formatting are
 * fixed so every clone hashes the same bytes. `--full-index` keeps blob ids out
 * of `core.abbrev=auto`: abbreviation length follows the repository object
 * count, so a full clone and a ref-limited clone would otherwise emit different
 * `index` lines for the same commits and disagree on the diff SHA-256.
 */
const DIFF_FLAGS = ['-c', 'diff.algorithm=myers', 'diff', '--no-ext-diff', '--no-textconv', '--binary', '--full-index']

function gitBytes(cwd, args) {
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
function binaryDiffBytes(cwd, base, head) {
  return gitBytes(cwd, [...DIFF_FLAGS, `${base}..${head}`])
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
  return createHash('sha256').update(binaryDiffBytes(cwd, base, head)).digest('hex')
}

/**
 * Return whether `ancestor` is an ancestor of `descendant` in the local repo.
 *
 * @param {string} cwd Repository root.
 * @param {string} ancestor Candidate ancestor SHA.
 * @param {string} descendant Candidate descendant SHA.
 * @returns {boolean} True when the ancestry relation holds.
 */
export function isAncestor(cwd, ancestor, descendant) {
  const result = spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd })
  if (result.error !== undefined) throw result.error
  if (result.status === 0) return true
  if (result.status === 1) return false
  const detail = String(result.stderr ?? '').trim() || `git exited with status ${String(result.status)}`
  throw new Error(`git merge-base --is-ancestor ${ancestor} ${descendant}: ${detail}`)
}

function parseOptions(args) {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      base: { type: 'string' },
      head: { type: 'string', default: 'HEAD' },
    },
    strict: true,
  })
  if (values.base === undefined || values.base.trim() === '') throw new Error('missing required --base <ref>')
  return { base: values.base, head: values.head }
}

/**
 * Collect one artifact identity for `base..head`.
 *
 * @param {string[]} args CLI arguments (`--base <ref>`, optional `--head <ref>`).
 * @param {string} [cwd] Repository working directory.
 * @returns {object} Versioned identity: resolved SHAs, diff command/hash/size,
 *   porcelain lines, and the committed/staged/unstaged/untracked path groups.
 */
export function collectGateArtifact(args, cwd = process.cwd()) {
  const options = parseOptions(args)
  const scope = collectChangeScope(['--base', options.base, '--head', options.head], cwd)
  const { baseSha, headSha } = scope.resolved
  const command = ['git', ...DIFF_FLAGS, `${baseSha}..${headSha}`].join(' ')
  const diff = binaryDiffBytes(scope.repositoryRoot, baseSha, headSha)
  const porcelain = gitBytes(scope.repositoryRoot, ['status', '--porcelain', '--untracked-files=all'])
    .toString('utf8')
    .split('\n')
    .filter((line) => line !== '')
  return {
    formatVersion: FORMAT_VERSION,
    resolved: scope.resolved,
    diff: {
      command,
      sha256: createHash('sha256').update(diff).digest('hex'),
      bytes: diff.length,
    },
    porcelain,
    scope: scope.paths,
  }
}

/** Render the identity as stable JSON for task evidence and PR descriptions. */
export function renderGateArtifact(args, cwd = process.cwd()) {
  return `${JSON.stringify(collectGateArtifact(args, cwd), null, 2)}\n`
}

runRenderer(import.meta.url, renderGateArtifact, 'gate-artifact')
