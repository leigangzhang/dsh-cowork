import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  parseReviewMarker,
  parseReviewVerdict,
  repostProvenanceWarning,
  reviewProvenanceWarnings,
} from '../../scripts/ci/review-verdict.mjs'
import { validatePrMetadata } from '../../scripts/ci/pr-metadata.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const read = (rel) => readFileSync(resolve(root, rel), 'utf8')
const head = '0123456789abcdef0123456789abcdef01234567'

test('review verdict must name the reviewed head and pass', () => {
  const body = `Reviewed the diff.\n<!-- review-verdict:v1 head=${head} verdict=pass reviewer=agentteam model=deepseek-v4-pro -->`
  assert.deepEqual(
    parseReviewVerdict({ state: 'commented', commitId: head, body, headSha: head }),
    { markerVersion: 'v1', headSha: head, verdict: 'pass', reviewer: 'agentteam', model: 'deepseek-v4-pro' },
  )
  assert.throws(
    () => parseReviewVerdict({ state: 'commented', commitId: 'f'.repeat(40), body, headSha: head }),
    /does not match PR head/,
  )
  assert.throws(
    () => parseReviewVerdict({ state: 'changes_requested', commitId: head, body, headSha: head }),
    /cannot carry a review verdict/,
  )
  assert.throws(
    () => parseReviewVerdict({ state: 'commented', commitId: head, body: 'no marker', headSha: head }),
    { name: 'ReviewMarkerError', message: 'no review-verdict marker' },
  )
})

test('v2 review verdict binds the reviewed base and binary diff', () => {
  const base = '1'.repeat(40)
  const diffSha = '2'.repeat(64)
  const body = `Reviewed.\n<!-- review-verdict:v2 head=${head} base=${base} diffSha=${diffSha} verdict=pass reviewer=human model=manual -->`
  assert.deepEqual(
    parseReviewVerdict({ state: 'commented', commitId: head, body, headSha: head, requireV2: true }),
    { markerVersion: 'v2', headSha: head, baseSha: base, diffSha, verdict: 'pass', reviewer: 'human', model: 'manual' },
  )
  assert.throws(
    () => parseReviewVerdict({
      state: 'commented',
      commitId: head,
      body: `<!-- review-verdict:v1 head=${head} verdict=pass reviewer=agentteam model=deepseek-v4-pro -->`,
      headSha: head,
      requireV2: true,
    }),
    /no review-verdict:v2/,
  )
})

test('marker failures name the broken schema and still count as no review', () => {
  const base = '1'.repeat(40)
  const diffSha = '2'.repeat(64)
  const markerFields = (override = {}) => [
    `head=${override.head ?? head}`,
    `base=${override.base ?? base}`,
    `diffSha=${override.diffSha ?? diffSha}`,
    `verdict=${override.verdict ?? 'pass'}`,
    'reviewer=agentteam',
    'model=deepseek-v4-pro',
    ...(override.extra === undefined ? [] : [override.extra]),
  ].join(' ')
  const parse = (body) => parseReviewMarker({ state: 'commented', commitId: head, body, headSha: head, requireV2: true })
  const markerBody = (override) => `<!-- review-verdict:v2 ${markerFields(override)} -->`

  assert.throws(() => parse('Reviewed the diff, no marker.'), {
    name: 'ReviewMarkerError',
    message: 'no review-verdict marker',
  })
  assert.throws(() => parse(markerBody({ extra: 'effort=high' })), {
    name: 'ReviewMarkerError',
    message: 'unknown marker field: effort',
  })
  assert.throws(() => parse(markerBody({ head: 'not-a-sha' })), {
    name: 'ReviewMarkerError',
    message: 'malformed marker field: head',
  })
  assert.throws(() => parse(markerBody({ diffSha: 'not-a-hash' })), {
    name: 'ReviewMarkerError',
    message: 'malformed marker field: diffSha',
  })
  assert.throws(() => parse(markerBody({ verdict: 'lgtm' })), {
    name: 'ReviewMarkerError',
    message: 'malformed marker field: verdict',
  })
  // A quoted format example carries placeholder values, so it is a quotation,
  // not a marker: it must not turn a marker-less review into a broken one.
  assert.throws(
    () => parse('Example: <!-- review-verdict:v2 head=<40-char head> base=<40-char base> diffSha=<64-char sha256> verdict=pass reviewer=agentteam model=<model> -->'),
    { name: 'ReviewMarkerError', message: 'no review-verdict marker' },
  )
  assert.throws(
    () => parseReviewVerdict({
      state: 'commented',
      commitId: head,
      body: markerBody({ extra: 'effort=high' }),
      headSha: head,
      requireV2: true,
    }),
    { message: 'unknown marker field: effort' },
  )
})

test('non-pass markers are readable and never satisfy the pass parser', () => {
  const base = '1'.repeat(40)
  const diffSha = '2'.repeat(64)
  for (const verdict of ['needs_revision', 'reject']) {
    const body = `<!-- review-verdict:v2 head=${head} base=${base} diffSha=${diffSha} verdict=${verdict} reviewer=agentteam model=deepseek-v4-pro -->`
    assert.equal(parseReviewMarker({ state: 'commented', commitId: head, body, headSha: head, requireV2: true }).verdict, verdict)
    assert.throws(
      () => parseReviewVerdict({ state: 'commented', commitId: head, body, headSha: head, requireV2: true }),
      new RegExp(`review-verdict is ${verdict}, not pass`),
    )
  }
})

test('PR metadata requires a conventional title and four sections', () => {
  const body = [
    '## Motivation',
    'Explain the problem.',
    '## Changes',
    'Explain the change.',
    '## Testing',
    'Explain the checks.',
    '## Evidence',
    'Link the evidence.',
  ].join('\n')
  assert.doesNotThrow(() => validatePrMetadata({ title: 'ci(gate): add review gate', body }))
  assert.throws(
    () => validatePrMetadata({ title: 'add review gate', body }),
    /Conventional Commits/,
  )
  assert.throws(
    () => validatePrMetadata({ title: 'ci(gate): add review gate', body: body.replace('## Evidence', '## Proof') }),
    /missing required heading: ## Evidence/,
  )
})

test('the replacement publisher is the only one after the legacy workflow retires', () => {
  // PR #57 landed scripts/ci/publish-gate.mjs together with the keep-alive
  // guard for the legacy workflow. This follow-up retires the legacy publisher
  // only after that script is on main: a pull_request_review run executes the
  // head workflow, which now must publish the required gate-artifact context
  // itself. Reintroducing a second publisher needs a deliberate test change.
  assert.equal(
    existsSync(resolve(root, '.github/workflows/gate-artifact.yml')),
    false,
    'the legacy gate-artifact workflow is retired; keep it only if the replacement publisher is not on main',
  )
  const workflows = readdirSync(resolve(root, '.github/workflows'))
    .filter((name) => name.endsWith('.yml'))
    .sort()
  const publishers = workflows.filter((name) => read(`.github/workflows/${name}`).includes('scripts/ci/publish-gate.mjs'))
  assert.deepEqual(publishers, ['gate-artifact-v2.yml'], 'the required gate-artifact publisher must stay unique')

  const replacement = read('.github/workflows/gate-artifact-v2.yml')
  assert.match(replacement, /^name: Policy V2$/m)
  assert.match(replacement, /^  pull_request_review:/m)
  assert.match(replacement, /^  workflow_run:/m)
  assert.match(replacement, /^  checks: write$/m)
  assert.match(replacement, /^  statuses: write$/m)
  assert.match(replacement, /ref: main/)
  assert.doesNotMatch(replacement, /GATE_CHECK_NAME/)
  const uses = [...replacement.matchAll(/^\s+uses:\s+(\S+)(?:\s+#.*)?$/gm)].map((match) => match[1])
  for (const use of uses) {
    assert.match(use, /^[^@]+@[0-9a-f]{40}$/, `action is not pinned to a commit SHA: ${use}`)
  }
})

/* ------------------------------------------------------------------ */
/* Verdict provenance                                                   */
/* ------------------------------------------------------------------ */

/** A v2 passing marker for the fixture head. */
const markedBody = `Reviewed.\n<!-- review-verdict:v2 head=${head} base=${'1'.repeat(40)} diffSha=${'2'.repeat(64)} verdict=pass reviewer=agentteam model=deepseek-v4-pro -->`

test('a repost that names its source session passes the warning check', () => {
  const body = `转贴自 session-1234\n${markedBody}`
  assert.equal(repostProvenanceWarning(body), null)
})

test('a repost without a source is warned about, a direct review is not', () => {
  assert.match(repostProvenanceWarning(`转贴自\n${markedBody}`), /does not name its source session/u)
  assert.match(repostProvenanceWarning(`转贴\n${markedBody}`), /does not name its source session/u)
  assert.equal(repostProvenanceWarning(markedBody), null)
})

test('the gate warns only for marked reviews on the current head', () => {
  const reviews = [
    { id: 1, commit_id: head, body: `转贴\n${markedBody}` },
    { id: 2, commit_id: 'f'.repeat(40), body: `转贴\n${markedBody}` },
    { id: 3, commit_id: head, body: `转贴自 session-1\n${markedBody}` },
    { id: 4, commit_id: head, body: 'a review without a marker' },
  ]
  const warnings = reviewProvenanceWarnings(reviews, head)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /^review 1: /u)
  assert.match(warnings[0], /转贴自/u)
  assert.deepEqual(reviewProvenanceWarnings(null, head), [])
})
