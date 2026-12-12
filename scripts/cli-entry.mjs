#!/usr/bin/env node
/**
 * Shared command-entry plumbing for the repository scripts.
 *
 * Each script is both an importable module (tests call its functions) and a
 * process entry point. Keeping the entry guard here fixes one exit convention:
 * a failure prints one actionable line and sets a non-zero exit code, never a
 * stack trace, because these outputs are read by CI and operators.
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Run `main` only when the module is the process entry point.
 *
 * Errors become a non-zero exit and one line prefixed with `FAIL <label>`; the
 * stack stays out of the default output.
 *
 * @param {string} importMetaUrl `import.meta.url` of the calling script.
 * @param {() => Promise<void>|void} main Entry function.
 * @param {string} label Stable failure prefix, e.g. `heavy-lock`.
 */
export function runScript(importMetaUrl, main, label) {
  if (process.argv[1] === undefined || resolve(process.argv[1]) !== fileURLToPath(importMetaUrl)) return
  Promise.resolve()
    .then(main)
    .catch((error) => {
      console.error(`FAIL ${label}: ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    })
}

/**
 * Render synchronous CLI output only when the module is the process entry point.
 *
 * A thrown error is reported as `<label>: <message>` on stderr, matching the
 * per-command prefixes the review scripts already published.
 *
 * @param {string} importMetaUrl `import.meta.url` of the calling script.
 * @param {(args: string[]) => string} render Function that returns the stdout text.
 * @param {string} label Stable failure prefix, e.g. `change-scope`.
 */
export function runRenderer(importMetaUrl, render, label) {
  if (process.argv[1] === undefined || resolve(process.argv[1]) !== fileURLToPath(importMetaUrl)) return
  try {
    process.stdout.write(render(process.argv.slice(2)))
  } catch (error) {
    process.stderr.write(`${label}: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}

/**
 * The standard output sinks of a command's `main`.
 *
 * Both entry conventions below and the newer `main(argv, io)` commands resolve
 * the same default sinks; keeping it here stops each script from repeating the
 * two fallbacks and lets tests capture stdout and stderr independently.
 *
 * @param {{log?: (line: string) => void, error?: (line: string) => void}} [io] Caller sinks.
 * @returns {{log: (line: string) => void, error: (line: string) => void}} Resolved sinks.
 */
export function cliSinks(io = {}) {
  return {
    log: io.log ?? ((line) => console.log(line)),
    error: io.error ?? ((line) => console.error(line)),
  }
}
