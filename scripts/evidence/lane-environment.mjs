/**
 * Lane-level environment isolation shared by the coverage lane and its tests.
 *
 * The nightly heavy lane exports strictness, summary ownership, and host-matrix
 * switches for its own channels. Unit tests and the subprocesses they spawn
 * must not accidentally inherit those switches; a test that needs one passes it
 * explicitly as an override.
 */

/** Prefix every runner-exported lane switch uses. */
export const LANE_ENV_PREFIX = 'DSH_'

/**
 * Copy an environment without any `DSH_*` lane value, then apply explicit
 * overrides.
 *
 * @param {Record<string, string|undefined>} [environment] Parent environment.
 * @param {Record<string, string|undefined>} [overrides] Values the caller sets explicitly.
 * @returns {Record<string, string|undefined>} Isolated child environment.
 */
export function withoutLaneEnvironment(environment = process.env, overrides = {}) {
  const entries = Object.entries(environment).filter(([key]) => !key.startsWith(LANE_ENV_PREFIX))
  return { ...Object.fromEntries(entries), ...overrides }
}
