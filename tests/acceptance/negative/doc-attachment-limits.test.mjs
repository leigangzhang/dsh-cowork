import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `doc-attachment-limits`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence test fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('doc-attachment-limits mutation makes the check fail', async () => {
  const result = await mutationControl('doc-attachment-limits')
  console.log(`NEGATIVE-CONTROL doc-attachment-limits: ${result.expectedFailure}`)
})
