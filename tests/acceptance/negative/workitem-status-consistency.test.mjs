import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `workitem-status-consistency`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence test fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('workitem-status-consistency mutation makes the check fail', async () => {
  const result = await mutationControl('workitem-status-consistency')
  console.log(`NEGATIVE-CONTROL workitem-status-consistency: ${result.expectedFailure}`)
})
