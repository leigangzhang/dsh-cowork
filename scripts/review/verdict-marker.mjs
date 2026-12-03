#!/usr/bin/env node
/**
 * Generate the v2 `review-verdict` marker a reviewer pastes into the review
 * body.
 *
 * The marker binds the reviewed head, the merge base of a caller-verified base
 * ref, and the SHA-256 of the binary diff between them. `publish-gate.mjs`
 * recomputes that hash for the same range, so the marker cannot describe a
 * different patch. The command refuses a dirty worktree: an uncommitted edit is
 * not part of the reviewed head, and it would make the printed identity
 * disagree with the tree the reviewer actually read.
 *
 * Usage:
 *   node scripts/review/verdict-marker.mjs --base <ref> --verdict <verdict> --model <name> [--reviewer agentteam|human]
 *
 * stdout is exactly one marker line and nothing else.
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { binaryDiffSha } from '../ci/publish-gate.mjs'
import { parseReviewMarker } from '../ci/review-verdict.mjs'
import { collectChangeScope } from './change-scope.mjs'

const VERDICTS = new Set(['pass', 'needs_revision', 'reject'])
const REVIEWERS = new Set(['agentteam', 'human'])
const MODEL = /^[^\s>]+$/u
/** Path groups that must be empty: they are not part of the reviewed head. */
const DIRTY_GROUPS = ['staged', 'unstaged', 'untracked']

function parseOptions(args) {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      base: { type: 'string' },
      verdict: { type: 'string' },
      model: { type: 'string' },
      reviewer: { type: 'string', default: 'agentteam' },
    },
    strict: true,
  })
  if (values.base === undefined || values.base.trim() === '') throw new Error('missing required --base <ref>')
  if (values.verdict === undefined || !VERDICTS.has(values.verdict)) {
    throw new Error('--verdict must be pass, needs_revision, or reject')
  }
  if (values.model === undefined || values.model.trim() === '') throw new Error('missing required --model <name>')
  if (!MODEL.test(values.model)) throw new Error('--model must be one token with no whitespace or ">"')
  if (!REVIEWERS.has(values.reviewer)) throw new Error('--reviewer must be agentteam or human')
  return { baseRef: values.base, verdict: values.verdict, model: values.model, reviewer: values.reviewer }
}

function markerLine({ head, base, diffSha, verdict, reviewer, model }) {
  return `<!-- review-verdict:v2 head=${head} base=${base} diffSha=${diffSha} verdict=${verdict} reviewer=${reviewer} model=${model} -->`
}

function dirtyDetail(scope) {
  return DIRTY_GROUPS
    .filter((group) => scope.paths[group].length > 0)
    .map((group) => `${group}: ${scope.paths[group].join(', ')}`)
}

/**
 * Collect the marker identity for the merge base of `--base` and `HEAD`.
 *
 * @param {string[]} args CLI arguments (`--base`, `--verdict`, `--model`, optional `--reviewer`).
 * @param {string} [cwd] Repository working directory.
 * @returns {{ headSha: string, baseSha: string, diffSha: string, verdict: string,
 *   reviewer: string, model: string, marker: string }} Marker fields and the marker line.
 * @throws {Error} When the worktree is dirty, the base ref is unknown, or a flag is invalid.
 */
export function collectVerdictMarker(args, cwd = process.cwd()) {
  const { baseRef, verdict, model, reviewer } = parseOptions(args)
  const scope = collectChangeScope(['--base', baseRef], cwd)
  const dirty = dirtyDetail(scope)
  if (dirty.length > 0) {
    throw new Error(`worktree is not clean; commit or stash every change before generating a review marker (${dirty.join('; ')})`)
  }
  const { headSha, mergeBaseSha: baseSha } = scope.resolved
  const diffSha = binaryDiffSha(scope.repositoryRoot, baseSha, headSha)
  const marker = markerLine({ head: headSha, base: baseSha, diffSha, verdict, reviewer, model })
  // The generator and the parser own one format. Prove they still agree here,
  // because a drift would otherwise only surface as a blocked gate on a review
  // the reviewer already posted.
  const parsed = parseReviewMarker({ state: 'commented', commitId: headSha, body: marker, headSha, requireV2: true })
  if (parsed.baseSha !== baseSha || parsed.diffSha !== diffSha || parsed.verdict !== verdict
    || parsed.reviewer !== reviewer || parsed.model !== model) {
    throw new Error('generated marker does not round-trip through parseReviewMarker')
  }
  return { headSha, baseSha, diffSha, verdict, reviewer, model, marker }
}

/**
 * Render one marker as the single stdout line.
 *
 * @param {string[]} args CLI arguments.
 * @param {string} [cwd] Repository working directory.
 * @returns {string} The marker line, newline terminated.
 */
export function renderVerdictMarker(args, cwd = process.cwd()) {
  return `${collectVerdictMarker(args, cwd).marker}\n`
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(renderVerdictMarker(process.argv.slice(2)))
  } catch (error) {
    process.stderr.write(`verdict-marker: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
