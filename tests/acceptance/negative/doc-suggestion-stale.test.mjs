import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `doc-suggestion-stale`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence test fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('doc-suggestion-stale mutation makes the check fail', async () => {
  const result = await mutationControl('doc-suggestion-stale')
  console.log(`NEGATIVE-CONTROL doc-suggestion-stale: ${result.expectedFailure}`)
})
