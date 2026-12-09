import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `route-title`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence test fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('route-title mutation makes the check fail', async () => {
  const result = await mutationControl('route-title')
  console.log(`NEGATIVE-CONTROL route-title: ${result.expectedFailure}`)
})
