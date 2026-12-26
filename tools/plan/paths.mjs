/**
 * Repository-relative path helpers shared by the plan CLI.
 *
 * The path implementation is injectable so Windows separator behavior can be
 * checked with `node:path.win32` without depending on the host platform.
 */
import path from 'node:path'

/**
 * Whether `resolved` lies outside `root`, using the given path implementation.
 *
 * @param {string} root Repository root.
 * @param {string} resolved Absolute resolved path.
 * @param {typeof path} [pathImpl] Path implementation, defaults to `node:path`.
 * @returns {boolean}
 */
export function isOutsideRepo(root, resolved, pathImpl = path) {
  const rel = pathImpl.relative(root, resolved)
  if (rel === '..' || rel.startsWith(`..${pathImpl.sep}`) || pathImpl.isAbsolute(rel)) return true
  return false
}

/**
 * Split one repository-relative scope path into segments, or null when the
 * path is empty, resolves to the root, or escapes the repository.
 *
 * @param {string} root Repository root.
 * @param {string} repoPath Explicit repository-relative path.
 * @param {typeof path} [pathImpl] Path implementation, defaults to `node:path`.
 * @returns {string[] | null}
 */
export function repoRelativeSegments(root, repoPath, pathImpl = path) {
  const trimmed = repoPath.replace(/\/+$/u, '')
  if (trimmed === '') return null
  const resolved = pathImpl.resolve(root, trimmed)
  if (resolved === pathImpl.resolve(root) || isOutsideRepo(root, resolved, pathImpl)) return null
  return pathImpl.relative(root, resolved).split(pathImpl.sep)
}
