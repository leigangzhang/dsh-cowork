#!/usr/bin/env node
/**
 * The local `dev:fallow-audit` entry point.
 *
 * The hosted `code-health` job passes measured coverage and the reviewed dupes
 * baseline explicitly. Locally, deriving the same flags from what the worktree
 * holds keeps a developer from reading static-estimate CRAP as a regression:
 * when the unit lane's Istanbul artifact exists it is passed as `--coverage`,
 * and the reviewed baseline is passed when present. A missing artifact keeps
 * fallow's current static estimate and names the command that produces measured
 * data. Caller arguments pass through unchanged; an explicit `--coverage` or
 * `--dupes-baseline` wins over the derived one.
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runWhenMain } from './fallow-script-support.mjs'

const REPOSITORY_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const FALLOW_ENTRY = resolve(REPOSITORY_ROOT, 'node_modules/fallow/bin/fallow')

/** The unit lane's Istanbul report, relative to the repository root. */
const COVERAGE_PATH = 'coverage/istanbul/coverage-final.json'

/** The reviewed duplication baseline, relative to the repository root. */
const DUPES_BASELINE_PATH = 'tools/fallow-dupes-baseline.json'

/** Whether an argv already names `flag` (as `flag` or `flag=value`). */
function hasFlag(args, flag) {
  return args.some((argument) => argument === flag || argument.startsWith(`${flag}=`))
}

/**
 * Derive the local `fallow audit` arguments from the available artifacts.
 *
 * @param {{ args?: string[], coverageExists?: boolean, baselineExists?: boolean }} [input] Caller arguments and artifact presence.
 * @returns {{ args: string[], hint: string | null }} Arguments to append and the missing-coverage hint.
 */
export function resolveAuditInvocation({ args = [], coverageExists = false, baselineExists = false } = {}) {
  const resolved = [...args]
  const addBaseline = () => {
    if (baselineExists && !hasFlag(resolved, '--dupes-baseline')) {
      resolved.push('--dupes-baseline', DUPES_BASELINE_PATH)
    }
  }
  if (hasFlag(resolved, '--coverage')) {
    addBaseline()
    return { args: resolved, hint: null }
  }
  if (!coverageExists) {
    return {
      args: resolved,
      hint: `${COVERAGE_PATH} is missing; run npm run test:unit first for measured CRAP (fallow uses its static estimate)`,
    }
  }
  resolved.push('--coverage', COVERAGE_PATH)
  addBaseline()
  return { args: resolved, hint: null }
}

import { withIstanbul } from '../gates/coverage-bundle.mjs'

function main() {
  const args = process.argv.slice(2)
  if (hasFlag(args, '--coverage')) return runAudit(args)
  return withIstanbul(REPOSITORY_ROOT, path => runAudit(path ? [...args, '--coverage', path] : args))
}

function runAudit(args) {
  const invocation = resolveAuditInvocation({
    args,
    coverageExists: false,
    baselineExists: existsSync(resolve(REPOSITORY_ROOT, DUPES_BASELINE_PATH)),
  })
  if (invocation.hint !== null) process.stderr.write(`fallow-audit: ${invocation.hint}\n`)
  const result = spawnSync(
    process.execPath,
    [FALLOW_ENTRY, 'audit', '--worsened', 'error', ...invocation.args],
    { cwd: REPOSITORY_ROOT, stdio: 'inherit' },
  )
  if (result.error !== undefined) throw new Error(`cannot start fallow: ${result.error.message}`)
  if (result.status === null) {
    throw new Error(`fallow audit ended without an exit code${result.signal === null ? '' : ` (signal ${result.signal})`}`)
  }
  process.exitCode = result.status
}

runWhenMain(import.meta.url, 'fallow-audit', main)
