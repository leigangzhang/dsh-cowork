import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `store-migration-report-event`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence test fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('store-migration-report-event mutation makes the check fail', async () => {
  const result = await mutationControl('store-migration-report-event')
  console.log(`NEGATIVE-CONTROL store-migration-report-event: ${result.expectedFailure}`)
})
