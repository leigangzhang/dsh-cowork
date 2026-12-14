import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `plan-merge-conflict-abort`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence tests fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('plan-merge-conflict-abort mutation makes the check fail', async () => {
  const result = await mutationControl('plan-merge-conflict-abort')
  console.log(`NEGATIVE-CONTROL plan-merge-conflict-abort: ${result.expectedFailure}`)
})
