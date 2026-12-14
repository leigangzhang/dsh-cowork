import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `tools-by-role`.
 *
 * The meta-test is green when the documented mutations make both check
 * evidence tests fail with the declared fragment; it fails loudly when a
 * mutation goes stale or no longer reproduces.
 */
test('tools-by-role mutation makes the check fail', async () => {
  const result = await mutationControl('tools-by-role')
  console.log(`NEGATIVE-CONTROL tools-by-role: ${result.expectedFailure}`)
})
