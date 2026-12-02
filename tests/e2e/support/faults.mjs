/**
 * Faults for the keyless E2E negative controls.
 *
 * A fault is a documented defect at a harness boundary — the scripted model,
 * the panel network, or the fixture repository — never a change to `src/**` and
 * never an inverted assertion. A scenario declares the faults it supports in its
 * own `faults` export and branches on `ctx.fault(id)` at the point where the
 * fault is injected. `npm run verify:negative` must see the named check fail,
 * and the failure message must name that check.
 *
 * Every entry is one of the `passing` checks in
 * `tests/acceptance/invariants.json`; its `negativeControl` cites the same id.
 */

/**
 * @typedef {object} Fault
 * @property {string} id Stable fault id, also the negative-control id.
 * @property {string} scenario Manifest scenario id the fault runs in.
 * @property {string} check The `ctx.check` name the fault must make fail.
 * @property {string} description What boundary is broken and why the check must notice.
 * @property {{ path: string, body?: Record<string, unknown>, status: number }} [panelFailure] A panel request the harness answers with this failure instead of the host.
 */

/** @type {Map<string, Fault>} */
export const FAULTS = new Map([
  [
    'route-new-e2e',
    {
      id: 'route-new-e2e',
      scenario: 'master-chain',
      check: 'route created a new topic',
      description: 'The scripted model routes into an existing live topic instead of letting the no-hit path create one; the route assertion must see `reuse` and fail.',
    },
  ],
  [
    'review-pass',
    {
      id: 'review-pass',
      scenario: 'review-merge',
      check: 'the reviewed range merged',
      description: 'A concurrent commit lands on the merge target after the review, so the reviewed range conflicts; the merge assertion must see the refusal and fail.',
    },
  ],
  [
    'review-needs-revision',
    {
      id: 'review-needs-revision',
      scenario: 'review-revision',
      check: 'the review file records needs_revision',
      description: 'The first reviewer returns `pass` instead of `needs_revision`; the revision assertion must see the wrong verdict and fail.',
    },
  ],
  [
    'review-reject',
    {
      id: 'review-reject',
      scenario: 'review-revision',
      check: 'the topic records reject and is blocked',
      description: 'The second reviewer returns `needs_revision` instead of `reject`; the rejection assertion must see the wrong verdict and fail.',
    },
  ],
  [
    'inbox-four-kinds',
    {
      id: 'inbox-four-kinds',
      scenario: 'topic-panel',
      check: 'the panel handled all four inbox kinds',
      description: 'The panel network answers the question-skip resolve with 502; the four-kind assertion must record the unhandled kind and fail.',
      panelFailure: { path: '/api/cowork.inbox.resolve', body: { action: 'skip' }, status: 502 },
    },
  ],
])

/**
 * One registered fault.
 *
 * @param {string} id Fault id.
 * @returns {Fault | undefined} The fault, or undefined when unregistered.
 */
export function faultById(id) {
  return FAULTS.get(id)
}
