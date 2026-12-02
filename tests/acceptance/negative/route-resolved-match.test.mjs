import test from 'node:test'

import { unitMutationControl } from './support.mjs'

/**
 * Negative control for `route-resolved-match`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence test fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('route-resolved-match mutation makes the check fail', async () => {
  const result = await unitMutationControl('route-resolved-match')
  console.log(`NEGATIVE-CONTROL route-resolved-match: ${result.expectedFailure}`)
})
