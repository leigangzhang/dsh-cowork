#!/usr/bin/env node
/**
 * Install the repository's local git hooks in the current worktree only.
 *
 * Usage:
 *   npm run dev:hooks-install
 *
 * The command enables the `extensions.worktreeConfig` extension in the shared
 * repository config, then writes `core.hooksPath=.githooks` into this
 * worktree's own config (`$GIT_DIR/config.worktree`). Other worktrees and
 * clones keep their own setting, so the hooks never reach a tree that did not
 * ask for them. Both steps are idempotent; running the command again changes
 * nothing.
 *
 * Hooks are a speed aid. CI (`pr-gate`, covering `static`, `unit`, and `heavy`) stays the only authority
 * on whether a change may merge; see docs/development.md for the `--no-verify`
 * boundary and the uninstall commands.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** The directory, relative to a worktree root, that holds the hook scripts. */
const HOOKS_DIR = '.githooks'

/** Hook files that must exist and be executable before the path is published. */
const REQUIRED_HOOKS = ['pre-commit', 'pre-push']

/**
 * Run one git command and return its trimmed stdout, naming the stderr on
 * failure so a blocked install says which configuration refused.
 *
 * @param {string[]} args Git arguments.
 * @param {string} cwd Working directory.
 * @returns {string} Trimmed standard output.
 * @throws {Error} When git exits non-zero.
 */
function git(args, cwd) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch (error) {
    const stderr = typeof error.stderr === 'string' ? error.stderr.trim() : ''
    throw new Error(`git ${args.join(' ')} failed${stderr === '' ? '' : `: ${stderr}`}`)
  }
}

/**
 * Resolve this repository's worktree root from the current directory.
 *
 * @param {string} cwd Directory the command was started from.
 * @returns {string} Absolute worktree root.
 */
function worktreeRoot(cwd) {
  try {
    return git(['rev-parse', '--show-toplevel'], cwd)
  } catch {
    throw new Error(`not inside a git worktree: ${cwd}`)
  }
}

/**
 * Read one git config value without throwing when it is unset.
 *
 * @param {string[]} args Arguments after the `config` subcommand.
 * @param {string} cwd Working directory.
 * @returns {string | null} The configured value, or null when unset.
 */
function readConfig(args, cwd) {
  try {
    return git(['config', ...args], cwd)
  } catch {
    return null
  }
}

/**
 * Add or update one git config key idempotently, then report whether it changed.
 *
 * @param {string[]} scope Extra `git config` scope arguments, if any.
 * @param {string} key Config key.
 * @param {string} value Value to store.
 * @param {string} cwd Working directory.
 * @returns {boolean} True when the stored value differs from `value`.
 */
function setConfig(scope, key, value, cwd) {
  if (readConfig([...scope, '--get', key], cwd) === value) return false
  git(['config', ...scope, key, value], cwd)
  return true
}

/**
 * Reject a checkout whose hook files would be ignored by git.
 *
 * @param {string} root Worktree root.
 * @returns {void}
 * @throws {Error} When a required hook is missing or not executable.
 */
function assertHooksReady(root) {
  const missing = REQUIRED_HOOKS.filter((hook) => !existsSync(join(root, HOOKS_DIR, hook)))
  if (missing.length > 0) {
    throw new Error(`${HOOKS_DIR} is missing ${missing.join(', ')} in ${root}; run this command from the repository checkout`)
  }
  const notExecutable = REQUIRED_HOOKS.filter((hook) => (statSync(join(root, HOOKS_DIR, hook)).mode & 0o111) === 0)
  if (notExecutable.length > 0) {
    throw new Error(`${HOOKS_DIR}/${notExecutable.join(', ')} is not executable; git would ignore it. Run: chmod +x ${HOOKS_DIR}/*`)
  }
}

/**
 * Print what the installer changed.
 *
 * @param {{root: string, enabled: boolean, stored: boolean}} result Install result.
 * @returns {void}
 */
function reportInstall({ root, enabled, stored }) {
  console.log(`hooks:install: repository root ${root}`)
  console.log(`hooks:install: ${enabled ? 'enabled' : 'kept'} extensions.worktreeConfig (shared config)`)
  console.log(`hooks:install: ${stored ? 'set' : 'kept'} core.hooksPath=${HOOKS_DIR} for this worktree only`)
  console.log('hooks:install: pre-commit checks staged whitespace; pre-push runs npm run gates -- quick --affected')
  console.log('hooks:install: remove with git config --worktree --unset core.hooksPath; CI stays the authority')
}

/** Run the installer and print what changed. */
function main() {
  const cwd = process.cwd()
  const root = worktreeRoot(cwd)
  assertHooksReady(root)

  // The extension lives in the shared repository config: git only reads
  // `$GIT_DIR/config.worktree` once it is enabled. The hook path itself stays
  // worktree-local, so no other tree starts using these hooks.
  const enabled = setConfig(['--local'], 'extensions.worktreeConfig', 'true', cwd)
  const stored = setConfig(['--worktree'], 'core.hooksPath', HOOKS_DIR, cwd)
  reportInstall({ root, enabled, stored })
}

try {
  main()
} catch (error) {
  console.error(`FAIL hooks:install: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
