import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `delivery-single-progress-record`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence tests fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('delivery-single-progress-record mutation makes the check fail', async () => {
  const result = await mutationControl('delivery-single-progress-record')
  console.log(`NEGATIVE-CONTROL delivery-single-progress-record: ${result.expectedFailure}`)
})
