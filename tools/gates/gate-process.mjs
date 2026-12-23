/**
 * Process-group termination for the gate runner.
 *
 * Every gate starts in its own process group (`detached: true`), so one signal
 * to `-pid` reaches the npm process, the gate script, and every grandchild that
 * stayed in the group. Both timeout and fail-fast use SIGTERM followed by a
 * bounded grace and SIGKILL; an already-empty group is not an error.
 */

const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms))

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
 * The final probe still observes grandchildren when the group leader exited
 * earlier; an already-empty group skips the SIGKILL so a recycled pid is safe.
 *
 * @param {number|undefined} pid Process group leader pid.
 * @param {number} graceMs Time between SIGTERM and SIGKILL.
 * @returns {Promise<void>}
 */
export async function terminateProcessGroup(pid, graceMs) {
  let failure
  try {
    killGroup(pid, 'SIGTERM')
  } catch (error) {
    failure = error
  }
  await delay(graceMs)
  try {
    if (Number.isSafeInteger(pid) && pid > 0 && processGroupAlive(pid)) killGroup(pid, 'SIGKILL')
  } catch (error) {
    failure ??= error
  }
  if (failure !== undefined) throw failure
}

/**
 * Terminate the still-running gate groups for fail-fast.
 *
 * @param {object[]} entries Running entries plus the failed gate.
 * @param {number} graceMs Time between SIGTERM and SIGKILL.
 * @returns {Promise<void>}
 */
export async function terminateForFailFast(entries, graceMs) {
  const targets = entries.filter((entry) => entry.child.pid !== undefined)
  for (const entry of targets) {
    killGroup(entry.child.pid, 'SIGTERM')
    if (entry.child.exitCode === null && entry.child.signalCode === null) entry.interrupted = true
  }
  await delay(graceMs)
  for (const entry of targets) {
    if (entry.child.exitCode !== null || entry.child.signalCode !== null) continue
    killGroup(entry.child.pid, 'SIGKILL')
  }
}
