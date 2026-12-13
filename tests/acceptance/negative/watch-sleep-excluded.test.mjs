import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `watch-sleep-excluded`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence test fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('watch-sleep-excluded mutation makes the check fail', async () => {
  const result = await mutationControl('watch-sleep-excluded')
  console.log(`NEGATIVE-CONTROL watch-sleep-excluded: ${result.expectedFailure}`)
})
