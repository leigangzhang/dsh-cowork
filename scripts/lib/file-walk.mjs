#!/usr/bin/env node
/**
 * One recursive file walker for the evidence scripts.
 *
 * Discovery rules differ only by suffix (test files, TypeScript sources); the
 * directory traversal and sort order must not drift between them.
 */
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Files git lists below `directory` (tracked plus untracked non-ignored),
 * relative to that directory and sorted. Null when git cannot answer, so
 * non-git fixtures keep working.
 *
 * @param {string} directory Directory inside or at a git worktree.
 * @returns {string[]|null} Sorted relative paths, or null.
 */
export function gitListedFiles(directory) {
  try {
    const listed = execFileSync('git', ['-C', directory, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return [...new Set(listed.split('\0').filter(Boolean))].sort()
  } catch {
    return null
  }
}

/**
 * @param {string} directory Directory to walk.
 * @param {(name: string) => boolean} accept Basename predicate.
 * @returns {string[]} Sorted absolute file paths.
 */
export function filesIn(directory, accept) {
  const found = []
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (entry.isFile() && accept(entry.name)) found.push(full)
    }
  }
  visit(directory)
  return found.sort()
}
