/**
 * Shared plumbing for the two fallow scripts.
 *
 * `tools/code-health/fallow-gate.mjs` blocks CI on the attribution counters and
 * `tools/code-health/fallow-report.mjs` prints the same counters locally. Both read a
 * saved report, both run their `main()` only as a process entry point, and both
 * name themselves in an error line; keeping those three pieces here means the
 * pair cannot drift and neither file copies the other.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The message of a caught value.
 *
 * @param {unknown} error Caught value.
 * @returns {string} Its message, or the value's string form.
 */
export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read and parse one JSON report, naming the path when it fails.
 *
 * @param {string} path Report path.
 * @returns {unknown} Parsed JSON.
 */
export function readReport(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`${path}: ${messageOf(error)}`)
  }
}

/**
 * Run a script's `main()` only when its file is the process entry point.
 *
 * @param {string} moduleUrl The script's `import.meta.url`.
 * @param {string} prefix Error-line prefix such as `fallow-gate`.
 * @param {() => void} main Script body.
 * @returns {void}
 */
export function runWhenMain(moduleUrl, prefix, main) {
  if (!isEntryPoint(moduleUrl)) return
  try {
    main()
  } catch (error) {
    reportFailure(prefix, error)
  }
}

/** Whether this file was started as the process entry point. */
function isEntryPoint(moduleUrl) {
  const invoked = process.argv[1]
  return invoked !== undefined && resolve(invoked) === fileURLToPath(moduleUrl)
}

/** Print one entry-point failure and set the exit code. */
function reportFailure(prefix, error) {
  process.stderr.write(`${prefix}: ${messageOf(error)}\n`)
  process.exitCode = 1
}
