#!/usr/bin/env node
/**
 * Shared CLI plumbing for the evidence scripts.
 *
 * The entry guard lives in `scripts/cli-entry.mjs` so every script shares one
 * exit convention; this module keeps the child-process failure summary close to
 * the evidence scripts that use it.
 */
export { runScript } from '../cli-entry.mjs'

/**
 * The last lines of a child process, for a bounded failure message.
 *
 * @param {{stdout?: string, stderr?: string}} result `spawnSync` result.
 * @param {number} [maxLines] Keep the last N lines.
 * @returns {string}
 */
export function failureTail(result, maxLines = 25) {
  return [result.stdout, result.stderr]
    .filter((value) => typeof value === 'string' && value.trim() !== '')
    .join('\n')
    .trim()
    .split('\n')
    .slice(-maxLines)
    .join('\n')
}
