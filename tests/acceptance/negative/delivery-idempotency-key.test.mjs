import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `delivery-idempotency-key`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence test fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('delivery-idempotency-key mutation makes the check fail', async () => {
  const result = await mutationControl('delivery-idempotency-key')
  console.log(`NEGATIVE-CONTROL delivery-idempotency-key: ${result.expectedFailure}`)
})
