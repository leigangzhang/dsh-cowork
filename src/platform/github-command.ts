/**
 * The bounded `gh` subprocess behind `cowork_wait`.
 *
 * One probe is one short-lived `gh` call with a hard timeout and a bounded
 * output buffer; a missing binary, a timeout, or a non-zero exit all come back
 * as a value (`ok: false`) so the wait loop can retry or report the failure
 * without an exception escaping into the tool boundary. The wait tool parses
 * stdout as JSON (for example `gh pr checks --json`), so stdout stays whole
 * within the spawn buffer; only stderr is shortened for a model-facing message.
 *
 * The spawn function is injectable; the unit tests script results and prove the
 * option mapping without running `gh`.
 */
import { spawnSync } from 'node:child_process'
import type { GitHubCommandPort, GitHubCommandResult } from './wait-ports.js'

/** Largest stdout/stderr one `gh` call may produce before it is killed. */
export const GH_MAX_BUFFER_BYTES = 4 * 1024 * 1024

/** The structural `spawnSync` result the port reads. */
export interface SpawnResult {
  status: number | null
  stdout?: string | Buffer
  stderr?: string | Buffer
  error?: Error
}

/** The structural spawn seam; tests replace it. */
export type SpawnPort = (
  command: string,
  args: readonly string[],
  options: { encoding: 'utf8'; timeout: number; maxBuffer: number },
) => SpawnResult

/** The default spawn, narrowed to the one call this module makes. */
function defaultSpawn(
  command: string,
  args: readonly string[],
  options: { encoding: 'utf8'; timeout: number; maxBuffer: number },
): SpawnResult {
  return spawnSync(command, args, options) as SpawnResult
}

/** One line of stderr safe to put in a model-facing result. */
function boundedText(value: string | Buffer | undefined): string {
  const text = typeof value === 'string' ? value : value === undefined ? '' : value.toString('utf8')
  return text.length <= 2_000 ? text : `${text.slice(0, 1_999)}…`
}

/**
 * The whole stdout; the spawn buffer is its only bound.
 *
 * The wait tool parses this text as JSON, so cutting it here would turn a large
 * but valid payload into a false "non-JSON" error.
 */
function stdoutText(value: string | Buffer | undefined): string {
  return typeof value === 'string' ? value : value === undefined ? '' : value.toString('utf8')
}

/** Build the real port with an injectable spawn. */
export function createGitHubCommandPort(spawn: SpawnPort = defaultSpawn): GitHubCommandPort {
  return {
    run(args: readonly string[], timeoutMs: number): GitHubCommandResult {
      let result: SpawnResult
      try {
        result = spawn('gh', args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: GH_MAX_BUFFER_BYTES })
      } catch (error) {
        return {
          ok: false,
          stdout: '',
          stderr: error instanceof Error ? error.message : String(error),
          code: null,
        }
      }
      const stderr = boundedText(result.stderr)
      const spawnError = result.error?.message
      return {
        ok: result.status === 0 && spawnError === undefined,
        stdout: stdoutText(result.stdout),
        stderr: spawnError === undefined ? stderr : `${stderr}${stderr === '' ? '' : '; '}spawn error: ${spawnError}`,
        code: result.status,
      }
    },
  }
}
