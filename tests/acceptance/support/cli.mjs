/**
 * Shared CLI plumbing for the acceptance-evidence runners.
 *
 * `scripts/evidence/negative-controls.mjs`,
 * `tests/acceptance/reproductions/index.mjs`, and
 * `scripts/evidence/verification-report.mjs` execute child lanes, parse the same
 * `--check/--list/--json/--help` surface, and write JSON results. Keeping that
 * here means the three commands cannot drift and the duplication gate does not
 * count the same dispatch three times. The negative-control runner adds
 * `--shard <i>/<n>`; the other commands do not accept it.
 */

import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const here = dirname(fileURLToPath(import.meta.url))

/** Repository root, shared by every acceptance evidence command. */
export const ACCEPTANCE_ROOT = resolve(here, '../../..')

/**
 * The shared `--check`, `--list`, `--json`, `--browser-run`, and `--help`
 * option surface. Only the reproduction runner reads `--browser-run`; the other
 * commands accept it so the release recorder can pass one run file through.
 * Only the negative-control runner passes `shard: true`.
 *
 * @param {{ shard?: boolean }} [options] Extra options the caller owns.
 * @returns {{ check?: string[], list: boolean, json?: string, browserRun?: string, shard?: string, help: boolean }} Parsed values.
 */
export function parseAcceptanceArgs({ shard = false } = {}) {
  const { values } = parseArgs({
    options: {
      check: { type: 'string', multiple: true },
      list: { type: 'boolean', default: false },
      json: { type: 'string' },
      'browser-run': { type: 'string' },
      ...(shard ? { shard: { type: 'string' } } : {}),
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  return values
}

/**
 * Run one child command from the repository root.
 *
 * @param {string} command Executable.
 * @param {string[]} args Arguments.
 * @param {{ timeoutMs?: number, maxBuffer?: number, env?: Record<string, string> }} [options] Bound and environment overrides.
 * @returns {{ command: string, exitCode: number, startedAt: string, finishedAt: string, output: string }} Exit status, timing, and combined output.
 */
export function run(command, args, options = {}) {
  const startedAt = new Date().toISOString()
  const result = spawnSync(command, args, {
    cwd: ACCEPTANCE_ROOT,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 600_000,
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
    env: { ...process.env, ...(options.env ?? {}) },
  })
  return {
    command: commandLineOf(command, args, options.env),
    exitCode: exitStatusOf(result),
    startedAt,
    finishedAt: new Date().toISOString(),
    output: outputOf(result),
  }
}

/**
 * The recorded command line, with environment overrides and machine-specific
 * temp paths made reproducible.
 *
 * @param {string} command Executable.
 * @param {string[]} args Arguments.
 * @param {Record<string, string>} [env] Explicit environment overrides.
 * @returns {string} Reproducible command text.
 */
export function commandLineOf(command, args, env = {}) {
  const prefix = Object.entries(env).map(([key, value]) => `${key}=${value}`).join(' ')
  const line = [command, ...args].join(' ').split(tmpdir()).join('<tmp>')
  return prefix === '' ? line : `${prefix} ${line}`
}

/**
 * The child exit status, with a spawn failure reported as -1.
 *
 * @param {{ status: number | null }} result Spawn result.
 * @returns {number} Exit status.
 */
function exitStatusOf(result) {
  return typeof result.status === 'number' ? result.status : -1
}

/**
 * The combined child output.
 *
 * @param {{ stdout: string | null, stderr: string | null }} result Spawn result.
 * @returns {string} Stdout and stderr.
 */
function outputOf(result) {
  return `${result.stdout ?? ''}\n${result.stderr ?? ''}`
}

/**
 * Write one JSON result file under the repository root.
 *
 * @param {string} rel Repo-relative destination.
 * @param {unknown} value JSON value.
 * @returns {void}
 */
export function writeJsonFile(rel, value) {
  writeFileSync(resolve(ACCEPTANCE_ROOT, rel), `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}
