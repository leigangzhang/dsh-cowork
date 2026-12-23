import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseReviewMarker,
  parseReviewVerdict,
  repostProvenanceWarning,
  reviewProvenanceWarnings,
} from '../../scripts/ci/review-verdict.mjs'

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
