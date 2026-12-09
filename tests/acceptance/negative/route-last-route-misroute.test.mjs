import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `route-last-route-misroute`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence test fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('route-last-route-misroute mutation makes the check fail', async () => {
  const result = await mutationControl('route-last-route-misroute')
  console.log(`NEGATIVE-CONTROL route-last-route-misroute: ${result.expectedFailure}`)
})
