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
import { runRenderer } from '../cli-entry.mjs'
import { ARTIFACT_DIFF_FLAGS, artifactDiffBytes, gitBytes, sha256 } from '../lib/identity.mjs'
import { collectChangeScope, parseBaseHeadOptions } from './change-scope.mjs'

const FORMAT_VERSION = 1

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

/**
 * Collect one artifact identity for `base..head`.
 *
 * @param {string[]} args CLI arguments (`--base <ref>`, optional `--head <ref>`).
 * @param {string} [cwd] Repository working directory.
 * @returns {object} Versioned identity: resolved SHAs, diff command/hash/size,
 *   porcelain lines, and the committed/staged/unstaged/untracked path groups.
 */
export function collectGateArtifact(args, cwd = process.cwd()) {
  const options = parseBaseHeadOptions(args)
  const scope = collectChangeScope(['--base', options.base, '--head', options.head], cwd)
  const { baseSha, headSha } = scope.resolved
  const command = ['git', ...ARTIFACT_DIFF_FLAGS, `${baseSha}..${headSha}`].join(' ')
  const diff = artifactDiffBytes(scope.repositoryRoot, baseSha, headSha)
  const porcelain = gitBytes(scope.repositoryRoot, ['status', '--porcelain', '--untracked-files=all'])
    .toString('utf8')
    .split('\n')
    .filter((line) => line !== '')
  return {
    formatVersion: FORMAT_VERSION,
    resolved: scope.resolved,
    diff: {
      command,
      sha256: sha256(diff),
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
