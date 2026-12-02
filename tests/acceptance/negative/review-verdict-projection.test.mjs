import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `review-verdict-projection`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence test fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('review-verdict-projection mutation makes the check fail', async () => {
  const result = await mutationControl('review-verdict-projection')
  console.log(`NEGATIVE-CONTROL review-verdict-projection: ${result.expectedFailure}`)
})
