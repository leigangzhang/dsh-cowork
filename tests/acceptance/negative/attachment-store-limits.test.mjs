import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `attachment-store-limits`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence test fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('attachment-store-limits mutation makes the check fail', async () => {
  const result = await mutationControl('attachment-store-limits')
  console.log(`NEGATIVE-CONTROL attachment-store-limits: ${result.expectedFailure}`)
})
