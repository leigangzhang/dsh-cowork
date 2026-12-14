import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `input-delivery-retryable`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence test fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('input-delivery-retryable mutation makes the check fail', async () => {
  const result = await mutationControl('input-delivery-retryable')
  console.log(`NEGATIVE-CONTROL input-delivery-retryable: ${result.expectedFailure}`)
})
