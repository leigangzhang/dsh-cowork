import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Test repositories must pick their branch explicitly.
 *
 * A runner whose PATH resolves to a git that ignores the system gitconfig can
 * default `git init` to `master`; fixtures then fail on `main` assumptions.
 * Tests and evidence scripts therefore initialize with `-b main` (git >= 2.28,
 * oldest runner is 2.33.0). This guard scans every such git init call and
 * proves a missing branch flag is rejected.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const SELF = resolve(fileURLToPath(import.meta.url))
const SCAN_ROOTS = ['tests', 'scripts/evidence']
const CODE_FILE = /\.(?:mjs|js|ts)$/u
const CALL_PATTERN = /\b(?:git[A-Za-z0-9_]*|execFileSync|spawnSync|execSync|exec)\s*\(/gu
const BRANCH_FLAG = /['"]-b['"]|['"]--initial-branch(?:=[^'"]*)?['"]/u

/** The closing paren of the call starting at the opening paren index. */
function callEnd(text, open) {
  let depth = 0
  let quote = null
  let escaped = false
  for (let index = open; index < text.length; index += 1) {
    const char = text[index]
    if (quote !== null) {
      if (escaped) {
        escaped = false
      } else if (char === '\\') {
        escaped = true
      } else if (char === quote) {
        quote = null
      }
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char
    } else if (char === '(') {
      depth += 1
    } else if (char === ')') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

/**
 * Find every git init call that omits `-b` or `--initial-branch`.
 *
 * @param {string} file Repo-relative file path for messages.
 * @param {string} text Source text.
 * @returns {string[]} One message per unguarded git init.
 */
export function gitInitViolations(file, text) {
  const violations = []
  CALL_PATTERN.lastIndex = 0
  for (;;) {
    const match = CALL_PATTERN.exec(text)
    if (match === null) break
    const name = match[0].slice(0, match[0].indexOf('(')).trim()
    const open = match.index + match[0].length - 1
    const end = callEnd(text, open)
    if (end === -1) continue
    const call = text.slice(match.index, end + 1)
    const isGitHelper = name.startsWith('git')
    if (!isGitHelper && !/['"]git['"]/u.test(call)) continue
    const initAt = call.search(/['"]init['"]/u)
    if (initAt === -1) continue
    if (/['"]commit['"]/u.test(call.slice(0, initAt))) continue
    if (BRANCH_FLAG.test(call)) continue
    const line = text.slice(0, match.index).split('\n').length
    violations.push(`${file}:${String(line)} git init must pass -b main or --initial-branch=main: ${call.replace(/\s+/gu, ' ').slice(0, 160)}`)
  }
  return violations
}

/** Every code file under one directory, recursively. */
function walk(directory) {
  const files = []
  for (const entry of readdirSync(directory)) {
    if (entry === 'node_modules') continue
    const path = join(directory, entry)
    if (statSync(path).isDirectory()) files.push(...walk(path))
    else if (CODE_FILE.test(entry)) files.push(path)
  }
  return files
}

test('test and evidence code creates every git repository on main explicitly', () => {
  const violations = []
  for (const scanRoot of SCAN_ROOTS) {
    for (const path of walk(join(root, scanRoot))) {
      if (resolve(path) === SELF) continue
      violations.push(...gitInitViolations(relative(root, path), readFileSync(path, 'utf8')))
    }
  }
  assert.deepEqual(violations, [])
})

test('the git init guard rejects a missing branch flag and accepts explicit main', () => {
  const rejected = [
    "git(repo, ['init', '-q'])",
    "gitSync(repo, ['init', '-q'])",
    "git(root, 'init')",
    "git(path, 'init', '--bare', '--quiet')",
    "spawnSync('git', ['init', '-q'], { cwd: dir })",
    "execFileSync('git', ['-C', dir, 'init', '--bare'], { stdio: 'ignore' })",
    "execFileSync('git', ['-C', dir, 'init', '-q'], { stdio: 'ignore' })",
  ]
  for (const source of rejected) {
    assert.ok(gitInitViolations('fixture.mjs', source).length > 0, `expected rejection: ${source}`)
  }
  const accepted = [
    "git(repo, ['init', '-q', '-b', 'main'])",
    "gitSync(repo, ['init', '-q', '-b', 'main'])",
    "git(path, 'init', '--bare', '--initial-branch=main', '--quiet')",
    "git(dir, ['init', '--initial-branch=main'])",
    "execFileSync('git', ['-C', directory, 'init', '-q', '-b', 'main'], { stdio: 'ignore' })",
    "git(dir, ['commit', '-m', 'init'])",
    "await ledger.run('init', {}, async () => 1)",
  ]
  for (const source of accepted) {
    assert.deepEqual(gitInitViolations('fixture.mjs', source), [], `expected acceptance: ${source}`)
  }
})
