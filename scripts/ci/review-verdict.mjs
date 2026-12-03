#!/usr/bin/env node
/**
 * Validate that a GitHub review carries a review-verdict marker for the exact
 * commit under review.
 *
 * v2 adds the review base and the binary-diff SHA-256. The derived gate uses
 * those fields to prove that a base advance did not silently change the
 * reviewed patch. v1 remains accepted by the legacy review workflow during the
 * rollout so existing open PRs do not lose their recorded verdict.
 *
 * Marker recognition is strict: a comment counts only when every
 * whitespace-separated token after the version is `name=value` with no
 * whitespace or `>` in the value. A quoted example with placeholder values is
 * therefore not a marker, while a real marker that drifted from the schema
 * fails with a named error instead of the generic no-marker message:
 * `unknown marker field: <name>` or `malformed marker field: <name>`.
 * `findPassingReview` in `publish-gate.mjs` reuses that text as the gate reason.
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MARKER_COMMENT = /<!--\s*review-verdict:(v1|v2)\s+([\s\S]*?)-->/gu
const FIELD = /^([A-Za-z][A-Za-z0-9_-]*)=([^\s>]*)$/u
const COMMIT_SHA = /^[0-9a-f]{40}$/iu
const DIFF_SHA = /^[0-9a-f]{64}$/iu
const VERDICT = /^(?:pass|needs_revision|reject)$/u
/** Value shape per field; `reviewer` and `model` are checked after the schema. */
const VALUE_SHAPE = new Map([['head', COMMIT_SHA], ['base', COMMIT_SHA], ['diffSha', DIFF_SHA], ['verdict', VERDICT]])
const V1_FIELDS = ['head', 'verdict', 'reviewer', 'model']
const V2_FIELDS = ['head', 'base', 'diffSha', 'verdict', 'reviewer', 'model']

/**
 * A malformed or unknown-field marker comment.
 *
 * The message is the gate-facing diagnostic, so it must name the field that
 * broke the schema without repeating the whole review body.
 */
export class ReviewMarkerError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ReviewMarkerError'
  }
}

/**
 * Parse one review-verdict marker without requiring a passing verdict.
 *
 * v2 wins over v1 when both appear, and passing `requireV2` rejects a body that
 * carries only v1. A recognized but unusable marker throws `ReviewMarkerError`;
 * a review for another commit or in a state that cannot carry a verdict throws
 * the plain identity error, because the caller must not report it as a marker
 * problem.
 *
 * @param {{ state: string, commitId: string, body: string, headSha: string, requireV2?: boolean }} input
 *   The GitHub review state, reviewed commit, review body, current PR head, and
 *   whether the caller requires the v2 marker.
 * @returns {{ markerVersion: 'v1' | 'v2', headSha: string, baseSha?: string, diffSha?: string,
 *   verdict: 'pass' | 'needs_revision' | 'reject', reviewer: string, model: string }}
 *   The validated review marker.
 * @throws {Error} When the review does not carry a usable marker for this head.
 */
export function parseReviewMarker({ state, commitId, body, headSha, requireV2 = false }) {
  const normalizedState = String(state ?? '').toLowerCase()
  if (normalizedState !== 'approved' && normalizedState !== 'commented') {
    throw new Error(`review state ${normalizedState || '<empty>'} cannot carry a review verdict`)
  }
  if (commitId !== headSha) {
    throw new Error(`review commit ${commitId || '<empty>'} does not match PR head ${headSha || '<empty>'}`)
  }
  const marker = selectMarker(scanMarkers(String(body ?? '')), requireV2)
  const problem = markerProblem(marker)
  if (problem !== null) throw new ReviewMarkerError(problem)
  const fields = new Map(marker.fields)
  const markerHead = fields.get('head')
  if (markerHead.toLowerCase() !== headSha.toLowerCase()) {
    throw new Error(`review-verdict head ${markerHead} does not match PR head ${headSha}`)
  }
  const reviewer = fields.get('reviewer')
  const model = fields.get('model')
  validateReviewerAndModel(reviewer, model)
  const verdict = fields.get('verdict')
  return marker.version === 'v2'
    ? { markerVersion: 'v2', headSha, baseSha: fields.get('base'), diffSha: fields.get('diffSha'), verdict, reviewer, model }
    : { markerVersion: 'v1', headSha, verdict, reviewer, model }
}

/**
 * Parse one passing review-verdict marker.
 *
 * @param {{ state: string, commitId: string, body: string, headSha: string, requireV2?: boolean }} input
 *   The review identity and marker inputs.
 * @returns {{ markerVersion: 'v1' | 'v2', headSha: string, baseSha?: string, diffSha?: string,
 *   verdict: 'pass', reviewer: string, model: string }} The validated passing verdict.
 * @throws {Error} When the review marker is missing, malformed, or not `pass`.
 */
export function parseReviewVerdict(input) {
  const marker = parseReviewMarker(input)
  if (marker.verdict !== 'pass') {
    throw new Error(`review-verdict is ${marker.verdict}, not pass`)
  }
  return marker
}

/**
 * Collect the well-formed marker comments in one review body, in body order.
 *
 * @param {string} text Review body.
 * @returns {Array<{ version: 'v1' | 'v2', fields: Array<[string, string]> }>}
 *   Recognized markers; a comment whose tokens are not all `name=value` is a
 *   quotation, not a marker.
 */
function scanMarkers(text) {
  const markers = []
  for (const match of text.matchAll(MARKER_COMMENT)) {
    const body = match[2].trim()
    const tokens = body === '' ? [] : body.split(/\s+/u)
    const fields = []
    let wellFormed = true
    for (const token of tokens) {
      const parsed = FIELD.exec(token)
      if (parsed === null) {
        wellFormed = false
        break
      }
      fields.push([parsed[1], parsed[2]])
    }
    if (wellFormed) markers.push({ version: match[1], fields })
  }
  return markers
}

/**
 * Return the marker version the caller must judge.
 *
 * @param {Array<{ version: 'v1' | 'v2', fields: Array<[string, string]> }>} markers Recognized markers.
 * @param {boolean} requireV2 Whether the caller requires the v2 marker.
 * @returns {{ version: 'v1' | 'v2', fields: Array<[string, string]> }} Selected marker.
 * @throws {ReviewMarkerError} When the body carries no marker the caller accepts.
 */
function selectMarker(markers, requireV2) {
  const v2 = markers.find((marker) => marker.version === 'v2')
  if (v2 !== undefined) return v2
  if (markers.length === 0) throw new ReviewMarkerError('no review-verdict marker')
  if (requireV2) throw new ReviewMarkerError('no review-verdict:v2 marker')
  return markers[0]
}

/**
 * Check one marker against its version's field schema.
 *
 * @param {{ version: 'v1' | 'v2', fields: Array<[string, string]> }} marker Recognized marker.
 * @returns {string|null} The gate-facing problem, or null when the fields match.
 */
function markerProblem(marker) {
  const allowed = marker.version === 'v2' ? V2_FIELDS : V1_FIELDS
  for (const [name] of marker.fields) {
    if (!allowed.includes(name)) return `unknown marker field: ${name}`
  }
  const fields = new Map(marker.fields)
  for (const name of allowed) {
    const value = fields.get(name)
    const shape = VALUE_SHAPE.get(name)
    if (value === undefined || value === '' || (shape !== undefined && !shape.test(value))) {
      return `malformed marker field: ${name}`
    }
  }
  return null
}

function validateReviewerAndModel(reviewer, model) {
  if (reviewer !== 'agentteam' && reviewer !== 'human') {
    throw new Error(`reviewer ${reviewer} must be agentteam or human`)
  }
  if (model.trim() === '') throw new Error('review-verdict model must not be empty')
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  try {
    const verdict = parseReviewVerdict({
      state: process.env.REVIEW_STATE ?? '',
      commitId: process.env.REVIEW_COMMIT_ID ?? '',
      body: process.env.REVIEW_BODY ?? '',
      headSha: process.env.HEAD_SHA ?? '',
      requireV2: process.env.REQUIRE_REVIEW_V2 === '1',
    })
    process.stdout.write(`${JSON.stringify(verdict)}\n`)
  } catch (error) {
    process.stderr.write(`review-verdict: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
