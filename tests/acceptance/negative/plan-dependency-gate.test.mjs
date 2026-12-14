import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `plan-dependency-gate`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence test fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('plan-dependency-gate mutation makes the check fail', async () => {
  const result = await mutationControl('plan-dependency-gate')
  console.log(`NEGATIVE-CONTROL plan-dependency-gate: ${result.expectedFailure}`)
})
