import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `merge-cross-process-lock`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence tests fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('merge-cross-process-lock mutation makes the check fail', async () => {
  const result = await mutationControl('merge-cross-process-lock')
  console.log(`NEGATIVE-CONTROL merge-cross-process-lock: ${result.expectedFailure}`)
})
