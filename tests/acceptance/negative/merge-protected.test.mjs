import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `merge-protected`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence test fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('merge-protected mutation makes the check fail', async () => {
  const result = await mutationControl('merge-protected')
  console.log(`NEGATIVE-CONTROL merge-protected: ${result.expectedFailure}`)
})
