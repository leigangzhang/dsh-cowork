/**
 * Process-group termination for the gate runner.
 *
 * Every gate starts in its own process group (`detached: true`), so one signal
 * to `-pid` reaches the npm process, the gate script, and every grandchild that
 * stayed in the group. Both timeout and fail-fast use SIGTERM followed by a
 * bounded grace and SIGKILL; an already-empty group is not an error.
 */

const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
const STOP_POLL_MS = 50

/**
 * Send one signal to a whole process group, forgiving an already-empty group.
 *
 * @param {number|undefined} pid Process group leader pid.
 * @param {string} signal Signal name.
 * @returns {void}
 */
export function killGroup(pid, signal) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if (/** @type {{code?: string}} */ (error).code !== 'ESRCH') throw error
  }
}

/** Whether any process still belongs to the group led by `pid`. */
export function processGroupAlive(pid) {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return /** @type {{code?: string}} */ (error).code === 'EPERM'
  }
}

/**
 * Terminate one gate's process group with SIGTERM, grace, then SIGKILL.
 *
 * The liveness probe observes grandchildren even after the group leader exits;
 * an already-empty group returns immediately instead of holding the runner for
 * the full grace, and an empty group skips SIGKILL so a recycled pid is safe.
 *
 * @param {number|undefined} pid Process group leader pid.
 * @param {number} graceMs Time between SIGTERM and SIGKILL.
 * @returns {Promise<void>}
 */
export async function terminateProcessGroup(pid, graceMs) {
  const alive = () => Number.isSafeInteger(pid) && pid > 0 && processGroupAlive(pid)
  if (!alive()) return
  let failure
  try {
    killGroup(pid, 'SIGTERM')
  } catch (error) {
    failure = error
  }
  const deadline = Date.now() + graceMs
  while (Date.now() < deadline && alive()) {
    await delay(Math.min(STOP_POLL_MS, Math.max(1, deadline - Date.now())))
  }
  try {
    if (alive()) killGroup(pid, 'SIGKILL')
  } catch (error) {
    failure ??= error
  }
  if (failure !== undefined) throw failure
}
