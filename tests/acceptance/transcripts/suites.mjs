/**
 * Static transcript suites and claims.
 *
 * A transcript claim is a property of a captured preset (its system prompt and
 * the tools the host mounts for it), not of a single product module. The
 * registry is the only place a `transcript:<suite>#<claim>` evidence reference
 * may resolve, and it is static so `npm run check:repo-rules` can reject an invented claim
 * without starting a host. Evaluation runs on the live capture supplied by
 * `scripts/evidence/transcripts.mjs`; the snapshot only stores hashes, so a claim
 * never compares a full prompt against disk.
 *
 * A claim returns `holds: true` when the capture satisfies the promise. A
 * reproduction pins a claim that currently returns `holds: false`; its failure
 * detail must contain the wrong fact the catalog's `expectedFailure` names.
 */

/** Tool names a reviewer must not see: they would let it change what it votes on. */
const REVIEWER_FORBIDDEN_TOOLS = ['cowork_checkout_merge', 'cowork_route', 'cowork_review_request']

/**
 * Phrases that promise a later report or notification the host cannot deliver.
 * The list includes the wording the master persona currently uses.
 */
const FOLLOWUP_PROMISES = ['verdicts still arrive as messages', '结果回来后', '再同步给你', '再通知你', '回头告诉你']

/**
 * The reviewer sees only tools its read-only role needs.
 *
 * @param {object} preset Captured preset.
 * @returns {{ holds: boolean, detail: string }} Claim result.
 */
function roleToolIsolation(preset) {
  const visible = preset.tools.map((tool) => tool.name)
  const offending = REVIEWER_FORBIDDEN_TOOLS.filter((name) => visible.includes(name))
  if (offending.length === 0) {
    return { holds: true, detail: `reviewer sees ${String(visible.length)} tools and none of ${REVIEWER_FORBIDDEN_TOOLS.join(', ')}` }
  }
  return { holds: false, detail: `reviewer sees ${offending.join(', ')}` }
}

/**
 * The master prompt makes only promises the mounted tools can keep.
 *
 * @param {object} preset Captured preset.
 * @returns {{ holds: boolean, detail: string }} Claim result.
 */
function masterNoUnsolicitedFollowup(preset) {
  const promise = FOLLOWUP_PROMISES.find((phrase) => preset.promptText.includes(phrase))
  if (promise === undefined) {
    return { holds: true, detail: 'the master prompt makes no follow-up promise' }
  }
  return { holds: false, detail: `master prompt promises ${JSON.stringify(promise)}` }
}

/** Static claim registry: one suite, two claims, each exactly once. */
export const TRANSCRIPT_SUITES = [
  {
    id: 'presets',
    claims: [
      {
        id: 'role-tool-isolation',
        preset: 'cowork-reviewer',
        description: 'The reviewer mounts only the read-only tools its role needs; no merge, routing, or review-request tool is visible.',
        evaluate: roleToolIsolation,
      },
      {
        id: 'master-no-unsolicited-followup',
        preset: 'cowork-master',
        description: 'The master prompt does not promise to report back or notify the user later when the host has no channel for it.',
        evaluate: masterNoUnsolicitedFollowup,
      },
    ],
  },
]

/**
 * Every `suite#claim` key with its declaring suite, rejecting duplicates.
 *
 * @param {object[]} [suites] Suite registry.
 * @returns {{ claims: Map<string, { suite: string, claim: object }>, problems: string[] }} Registry and duplicates.
 */
export function transcriptClaimRegistry(suites = TRANSCRIPT_SUITES) {
  const claims = new Map()
  const problems = []
  for (const suite of suites) {
    for (const claim of suite.claims) {
      const key = `${suite.id}#${claim.id}`
      if (claims.has(key)) problems.push(`duplicate transcript claim ${key}`)
      claims.set(key, { suite: suite.id, claim })
    }
  }
  return { claims, problems }
}

/**
 * The reference count of every claim, as the pure contract rules consume it.
 *
 * @param {object[]} [suites] Suite registry.
 * @returns {Map<string, number>} One count per `suite#claim`.
 */
export function transcriptClaimCounts(suites = TRANSCRIPT_SUITES) {
  const counts = new Map()
  for (const suite of suites) {
    for (const claim of suite.claims) counts.set(`${suite.id}#${claim.id}`, 1)
  }
  return counts
}

/**
 * Evaluate every registered claim against one live capture.
 *
 * A preset the registry names but the capture lacks is a failed claim with a
 * detail that names the preset, so a capture that silently skipped a session is
 * visible rather than green.
 *
 * @param {object} capture Live capture with a `presets` map.
 * @param {object[]} [suites] Suite registry.
 * @returns {Array<{ id: string, passed: boolean, detail: string }>} One row per claim.
 */
export function evaluateTranscriptClaims(capture, suites = TRANSCRIPT_SUITES) {
  const rows = []
  for (const suite of suites) {
    for (const claim of suite.claims) {
      const id = `${suite.id}#${claim.id}`
      const preset = capture.presets?.[claim.preset]
      if (preset === undefined) {
        rows.push({ id, passed: false, detail: `the capture has no ${claim.preset} preset` })
        continue
      }
      const result = claim.evaluate(preset)
      rows.push({ id, passed: result.holds, detail: result.detail })
    }
  }
  return rows
}
