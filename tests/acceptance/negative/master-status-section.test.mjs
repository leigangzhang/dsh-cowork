import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `master-status-section`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence tests fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('master-status-section mutation makes the check fail', async () => {
  const result = await mutationControl('master-status-section')
  console.log(`NEGATIVE-CONTROL master-status-section: ${result.expectedFailure}`)
})
