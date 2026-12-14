import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `input-delivery-timeout`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence test fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('input-delivery-timeout mutation makes the check fail', async () => {
  const result = await mutationControl('input-delivery-timeout')
  console.log(`NEGATIVE-CONTROL input-delivery-timeout: ${result.expectedFailure}`)
})
