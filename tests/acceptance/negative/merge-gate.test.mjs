import test from 'node:test'

import { unitMutationControl } from './support.mjs'

/**
 * Negative control for `merge-gate`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence test fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('merge-gate mutation makes the check fail', async () => {
  const result = await unitMutationControl('merge-gate')
  console.log(`NEGATIVE-CONTROL merge-gate: ${result.expectedFailure}`)
})
