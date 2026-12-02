import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `inbox-resolve-idempotent`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence test fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('inbox-resolve-idempotent mutation makes the check fail', async () => {
  const result = await mutationControl('inbox-resolve-idempotent')
  console.log(`NEGATIVE-CONTROL inbox-resolve-idempotent: ${result.expectedFailure}`)
})
