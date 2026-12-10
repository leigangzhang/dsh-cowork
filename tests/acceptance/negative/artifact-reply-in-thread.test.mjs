import test from 'node:test'

import { mutationControl } from './support.mjs'

/**
 * Negative control for `artifact-reply-in-thread`.
 *
 * The meta-test is green when the documented mutation makes the check's own
 * evidence tests fail with the declared fragment; it fails loudly when the
 * mutation goes stale or no longer reproduces.
 */
test('artifact-reply-in-thread mutation makes the check fail', async () => {
  const result = await mutationControl('artifact-reply-in-thread')
  console.log(`NEGATIVE-CONTROL artifact-reply-in-thread: ${result.expectedFailure}`)
})
