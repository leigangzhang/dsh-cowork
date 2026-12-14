import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `state-external-edit-detected`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence test fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('state-external-edit-detected mutation makes the check fail', async () => {
  const result = await mutationControl('state-external-edit-detected')
  console.log(`NEGATIVE-CONTROL state-external-edit-detected: ${result.expectedFailure}`)
})
