import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `preset-promises-match-tools`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence tests fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('preset-promises-match-tools mutation makes the check fail', async () => {
  const result = await mutationControl('preset-promises-match-tools')
  console.log(`NEGATIVE-CONTROL preset-promises-match-tools: ${result.expectedFailure}`)
})
