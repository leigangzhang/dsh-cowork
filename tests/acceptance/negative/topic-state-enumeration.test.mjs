import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `topic-state-enumeration`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence test fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('topic-state-enumeration mutation makes the check fail', async () => {
  const result = await mutationControl('topic-state-enumeration')
  console.log(`NEGATIVE-CONTROL topic-state-enumeration: ${result.expectedFailure}`)
})
