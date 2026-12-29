/**
 * Resolve machine-local runner paths with repository-variable fallbacks.
 *
 * A runner `.env` value wins over its repository variable so one machine can
 * override the shared value without changing another runner's configuration.
 * A set but unusable local value fails immediately and names the variable;
 * silently falling back would run the job against the wrong checkout or
 * binary.
 */
import { accessSync, constants, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

/** Runner `.env` variable naming this machine's persistent repository. */
export const LOCAL_REPOSITORY_VARIABLE = 'DSH_COWORK_LOCAL_REPO_PATH'
/** Runner `.env` variable naming this machine's dsh binary. */
export const LOCAL_DSH_VARIABLE = 'DSH_COWORK_LOCAL_DSH_BIN_PATH'
/** Repository variable used when the runner `.env` has no local repository. */
export const REPOSITORY_REPOSITORY_VARIABLE = 'HEAVY_REPO_PATH'
/** Repository variable used when the runner `.env` has no local dsh binary. */
export const REPOSITORY_DSH_VARIABLE = 'DSH_BIN_PATH'

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u

/**
 * Reject values that could be parsed as an option or break line-based output.
 *
 * @param {string} value Candidate path.
 * @param {string} variableName Variable holding the value.
 * @returns {string} The unchanged value.
 */
export function validateRunnerPathVariable(value, variableName) {
  if (value.startsWith('-')) throw new Error(`${variableName} must not start with '-'`)
  if (CONTROL_CHARACTERS.test(value)) throw new Error(`${variableName} must not contain control characters`)
  if (value !== value.trim()) throw new Error(`${variableName} must not have leading or trailing whitespace`)
  if (!isAbsolute(value)) throw new Error(`${variableName} must be an absolute path`)
  return value
}

/**
 * Pick the machine-local variable when set, otherwise the repository variable.
 *
 * @param {{environment?: NodeJS.ProcessEnv, localVariable: string,
 *   repositoryVariable: string, role: string}} input Variables and role.
 * @returns {{value: string, variable: string, source: string}} Resolved value and source.
 */
export function resolveRunnerPath({ environment = process.env, localVariable, repositoryVariable, role }) {
  const local = environment[localVariable] ?? ''
  if (local !== '') {
    return {
      value: validateRunnerPathVariable(local, localVariable),
      variable: localVariable,
      source: `runner .env variable ${localVariable}`,
    }
  }
  const repository = environment[repositoryVariable] ?? ''
  if (repository === '') {
    throw new Error(`repository variable ${repositoryVariable} is not set and runner .env variable ${localVariable} is not set (${role})`)
  }
  return {
    value: validateRunnerPathVariable(repository, repositoryVariable),
    variable: repositoryVariable,
    source: `repository variable ${repositoryVariable}`,
  }
}

/**
 * Resolve the persistent local repository and verify its `.git` directory.
 *
 * @param {{environment?: NodeJS.ProcessEnv,
 *   isDirectory?: (path: string) => boolean}} [input] Environment seam.
 * @returns {{value: string, variable: string, source: string}} Resolved repository.
 */
export function resolveLocalRepository({ environment = process.env, isDirectory = (path) => statSync(path).isDirectory() } = {}) {
  const resolved = resolveRunnerPath({
    environment,
    localVariable: LOCAL_REPOSITORY_VARIABLE,
    repositoryVariable: REPOSITORY_REPOSITORY_VARIABLE,
    role: 'the persistent local repository path',
  })
  let exists = false
  try {
    exists = isDirectory(join(resolved.value, '.git'))
  } catch {
    exists = false
  }
  if (!exists) throw new Error(`${resolved.variable} is not a local repository: ${resolved.value}`)
  return resolved
}

/**
 * Resolve the dsh binary and verify it is a regular executable file.
 *
 * Symlinks are checked by their target so a managed binary link such as
 * `/Users/ray/bin/dsh` passes while a directory or broken link does not.
 *
 * @param {{environment?: NodeJS.ProcessEnv, access?: typeof accessSync,
 *   stat?: typeof statSync}} [input] Environment seam.
 * @returns {{value: string, variable: string, source: string}} Resolved binary.
 */
export function resolveDshBinary({ environment = process.env, access = accessSync, stat = statSync } = {}) {
  const resolved = resolveRunnerPath({
    environment,
    localVariable: LOCAL_DSH_VARIABLE,
    repositoryVariable: REPOSITORY_DSH_VARIABLE,
    role: "the runner's dsh binary path",
  })
  let isFile = false
  try {
    isFile = stat(resolved.value).isFile()
  } catch {
    isFile = false
  }
  if (!isFile) throw new Error(`${resolved.variable} is not executable: ${resolved.value} (not a regular file)`)
  try {
    access(resolved.value, constants.X_OK)
  } catch {
    throw new Error(`${resolved.variable} is not executable: ${resolved.value}`)
  }
  return resolved
}
