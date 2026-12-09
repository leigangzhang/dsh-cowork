import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `route-created-topic-profile`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence test fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('route-created-topic-profile mutation makes the check fail', async () => {
  const result = await mutationControl('route-created-topic-profile')
  console.log(`NEGATIVE-CONTROL route-created-topic-profile: ${result.expectedFailure}`)
})
