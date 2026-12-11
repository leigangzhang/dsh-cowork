/**
 * Repository mechanics for the mutation runner: file discovery, the isolated
 * copy, git changed lines, and the per-test baseline coverage selection.
 *
 * The copy-tree rule is the one `scripts/evidence/negative-controls.mjs` uses:
 * copy the source and test trees into a temporary directory and share
 * `node_modules` through a symlink. The mutation runner copies once per run
 * instead of once per mutant, then rewrites the one mutated file in place.
 */

import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { cpus } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import ts from 'typescript'
import { patternMatches } from '../../../tools/doc-gate-engine.mjs'
import { parseDiffLineRanges } from './operators.mjs'
import { parseLcov } from '../coverage-lcov.mjs'

/** Directories the file walk never enters; none of them holds testable source. */
const SKIP_DIRECTORIES = new Set(['node_modules', 'lib', 'dist', 'coverage', '.dsh-cowork', '.fallow'])

/** The coverage scope one baseline test process reports. */
export const COVERAGE_INCLUDE = 'src/**/*.ts'

/** One baseline test file's upper bound; a hung test fails the lane. */
const BASELINE_TEST_TIMEOUT_MS = 300_000

/** A baseline test child may not buffer more than this. */
const MAX_CHILD_OUTPUT_BYTES = 32 * 1024 * 1024

/**
 * Every regular file below one root, as sorted repo-relative POSIX paths.
 *
 * @param {string} root Absolute repository root.
 * @param {string[]} patterns Glob patterns to match.
 * @returns {string[]} Sorted matching paths.
 */
export function filesMatching(root, patterns) {
  const found = []
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (!SKIP_DIRECTORIES.has(entry.name)) visit(join(directory, entry.name))
        continue
      }
      if (!entry.isFile()) continue
      const rel = relative(root, join(directory, entry.name)).split(sep).join('/')
      if (patterns.some((pattern) => patternMatches(pattern, rel))) found.push(rel)
    }
  }
  visit(root)
  return found.sort()
}

/**
 * Environment for one child test process: no inherited test context or
 * coverage sink, so the parent's reporter does not collect the child's files.
 *
 * @param {NodeJS.ProcessEnv} [environment] Parent environment.
 * @returns {NodeJS.ProcessEnv} Child environment.
 */
export function childEnvironment(environment = process.env) {
  return Object.fromEntries(Object.entries(environment).filter(
    ([key]) => !key.startsWith('NODE_TEST_') && key !== 'NODE_V8_COVERAGE',
  ))
}

/** The entries a mutation copy needs; a missing entry is skipped. */
const COPY_ENTRIES = Object.freeze([
  'src', 'tests', 'scripts', 'tools',
  'package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.client.json',
  'cordis.patch.yml',
])

/**
 * Copy the project into a fresh temporary directory and share `node_modules`.
 *
 * @param {{root: string}} options Repository root.
 * @returns {string} Absolute copy root.
 */
export function copyProject({ root }) {
  const destination = join(mkdtempSync(join(tmpdir(), 'cowork-mutation-')), 'repo')
  mkdirSync(destination, { recursive: true })
  for (const entry of COPY_ENTRIES) {
    const source = join(root, entry)
    if (existsSync(source)) cpSync(source, join(destination, entry), { recursive: true })
  }
  const modules = join(root, 'node_modules')
  if (existsSync(modules)) symlinkSync(modules, join(destination, 'node_modules'), 'dir')
  return destination
}

/**
 * Remove one mutation copy and its temporary parent.
 *
 * @param {string} copyRoot Absolute copy root.
 * @returns {void}
 */
export function removeProjectCopy(copyRoot) {
  rmSync(dirname(copyRoot), { recursive: true, force: true })
}

/**
 * One file's text at a git ref, or null when the ref has no such file.
 *
 * @param {{cwd: string, ref: string, path: string}} input Repository, ref, and repository-relative path.
 * @returns {string | null} File text at `ref`.
 * @throws {Error} When `ref` does not name a commit.
 */
export function gitShowText({ cwd, ref, path }) {
  const commit = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd, stdio: 'ignore' })
  if (commit.status !== 0) throw new Error(`${ref} does not resolve to a commit`)
  const shown = spawnSync('git', ['show', `${ref}:${path}`], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return shown.status === 0 ? shown.stdout : null
}

/**
 * The inclusive new-file line ranges a base ref changed in one file.
 *
 * @param {{cwd: string, base: string, file: string}} options Git query.
 * @returns {Array<{start: number, end: number}> | null} Changed ranges, or null
 *   when the file is new or untracked (every line is in scope).
 * @throws {Error} When git itself fails.
 */
export function gitChangedLineRanges({ cwd, base, file }) {
  const commit = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${base}^{commit}`], { cwd, stdio: 'ignore' })
  if (commit.status !== 0) throw new Error(`base ref ${base} does not resolve to a commit`)
  if (!trackedAt({ cwd, file })) return null
  const atBase = spawnSync('git', ['cat-file', '-e', `${base}:${file}`], { cwd, stdio: 'ignore' })
  if (atBase.status !== 0) return null
  const diff = spawnSync('git', ['diff', '--unified=0', '--no-color', base, '--', file], {
    cwd,
    encoding: 'utf8',
    maxBuffer: MAX_CHILD_OUTPUT_BYTES,
  })
  if (diff.status !== 0) throw new Error(`git diff ${base} -- ${file} failed: ${diff.stderr.trim()}`)
  return parseDiffLineRanges(diff.stdout)
}

/**
 * Whether git tracks one path in the current index.
 *
 * @param {{cwd: string, file: string}} options Git query.
 * @returns {boolean} True when the path is tracked.
 */
function trackedAt({ cwd, file }) {
  return spawnSync('git', ['ls-files', '--error-unmatch', '--', file], { cwd, stdio: 'ignore' }).status === 0
}

/**
 * The whole-run selection cache key.
 *
 * The gate-reuse rule hashes every input's content: the coverage include, the
 * Node version (line-preserving type stripping is version-dependent), every
 * in-scope source file, and every candidate test file. A single changed input
 * invalidates the mapping, which is the intended trade: rebuilding it requires
 * running every test file again.
 *
 * @param {{nodeVersion: string, root: string, sourceFiles: string[], testFiles: string[]}} input Key inputs.
 * @returns {string} SHA-256 hex digest.
 */
/** Bump when the selection algorithm changes; it is part of the cache key. */
const SELECTION_FORMAT = 2

/**
 * The whole-run selection cache key.
 *
 * The gate-reuse rule hashes every input's content: the selection format, the
 * coverage include, the Node version (line-preserving type stripping is
 * version-dependent), every in-scope source file, and every candidate test
 * file. A single changed input invalidates the mapping, which is the intended
 * trade: rebuilding it requires running the candidate tests again.
 *
 * @param {{nodeVersion: string, root: string, sourceFiles: string[], testFiles: string[]}} input Key inputs.
 * @returns {string} SHA-256 hex digest.
 */
export function selectionCacheKey({ nodeVersion, root, sourceFiles, testFiles }) {
  const hash = createHash('sha256').update(`v${String(SELECTION_FORMAT)}\0${nodeVersion}\0${COVERAGE_INCLUDE}\0`)
  for (const [kind, files] of [['source', sourceFiles], ['test', testFiles]]) {
    for (const file of [...files].sort()) {
      hash.update(`${kind}\0${file}\0${createHash('sha256').update(readFileSync(join(root, file))).digest('hex')}\0`)
    }
  }
  return hash.digest('hex')
}

/**
 * Read a cached selection when its key still matches.
 *
 * @param {string | null} cachePath Cache file path, or null to disable caching.
 * @param {string} key Current key.
 * @returns {{selection: Record<string, string[]>, baselineMs: Record<string, number>, lineSelection: Record<string, Record<string, string[]>>, lineBaseline: Record<string, Record<string, number>>} | null} Cached value.
 */
function readSelectionCache(cachePath, key) {
  if (cachePath === null || !existsSync(cachePath)) return null
  let parsed
  try {
    parsed = JSON.parse(readFileSync(cachePath, 'utf8'))
  } catch {
    return null
  }
  return parsed?.key === key ? cacheValue(parsed) : null
}

/** The four maps a cache entry carries, with missing fields defaulted. */
function cacheValue(parsed) {
  return {
    selection: parsed.selection ?? {},
    baselineMs: parsed.baselineMs ?? {},
    lineSelection: parsed.lineSelection ?? {},
    lineBaseline: parsed.lineBaseline ?? {},
  }
}

/**
 * Run one baseline test file and read the source lines it executed.
 *
 * @param {{root: string, testFile: string}} options Baseline query.
 * @returns {{lines: Map<string, Set<number>>, durationMs: number}} Executed lines by absolute source path.
 */
function baselineTestRun({ root, testFile, timeoutMs = BASELINE_TEST_TIMEOUT_MS }) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-mutation-baseline-'))
  const report = join(directory, 'coverage.lcov')
  const started = Date.now()
  try {
    const result = spawnSync(process.execPath, [
      '--experimental-test-coverage',
      `--test-coverage-include=${COVERAGE_INCLUDE}`,
      '--test-reporter=lcov',
      `--test-reporter-destination=${report}`,
      '--test-reporter=dot',
      '--test-reporter-destination=stdout',
      '--test',
      testFile,
    ], {
      cwd: root,
      env: childEnvironment(),
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: MAX_CHILD_OUTPUT_BYTES,
    })
    const durationMs = Date.now() - started
    if (result.error?.code === 'ETIMEDOUT') throw new Error(`baseline test ${testFile} timed out`)
    if (result.status !== 0) {
      throw new Error(`baseline test ${testFile} failed (exit ${String(result.status)}): ${(result.stderr ?? '').slice(-1500)}`)
    }
    return { lines: executedSourceLines(report), durationMs }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/**
 * The executed source lines one LCOV report names, by absolute file path.
 *
 * @param {string} reportPath LCOV file path.
 * @returns {Map<string, Set<number>>} Executed lines per absolute source path.
 */
function executedSourceLines(reportPath) {
  const lines = new Map()
  for (const [file, record] of parseLcov(readFileSync(reportPath, 'utf8'))) {
    const covered = new Set()
    for (const [line, count] of record.lines) if (count > 0) covered.add(line)
    lines.set(file, covered)
  }
  return lines
}

/**
 * Map every in-scope source file to the test files that executed it.
 *
 * @param {object} options Selection query.
 * @param {string} options.root Absolute repository root.
 * @param {string[]} options.sourceFiles Relative source files with mutants.
 * @param {string[]} options.testFiles Relative candidate test files.
 * @param {string} [options.nodeVersion] Node version to key the cache with.
 * @param {string | null} [options.cachePath] Selection cache path.
 * @param {(line: string) => void} [options.log] Progress sink.
 * @returns {{selection: Record<string, string[]>, baselineMs: Record<string, number>, cacheHit: boolean}} Mapping and baselines.
 */

/** One file's parsed local import specifiers, cached for the run. */
const IMPORT_CACHE = new Map()

/**
 * The module specifier one syntax node names, or null when it names none.
 *
 * @param {import('typescript').Node} node Syntax node.
 * @returns {string | null} Raw specifier.
 */
function nodeSpecifier(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    const specifier = node.moduleSpecifier
    return specifier !== undefined && ts.isStringLiteral(specifier) ? specifier.text : null
  }
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length === 1) {
    const [argument] = node.arguments
    return ts.isStringLiteral(argument) ? argument.text : null
  }
  return null
}

/**
 * The relative module specifiers one file imports, statically or dynamically.
 *
 * @param {string} file Absolute file path.
 * @returns {string[]} Relative specifiers.
 */
function localImports(file) {
  if (IMPORT_CACHE.has(file)) return IMPORT_CACHE.get(file)
  const parsed = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS)
  const specifiers = []
  const visit = (node) => {
    const specifier = nodeSpecifier(node)
    if (specifier !== null && specifier.startsWith('.')) specifiers.push(specifier)
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(parsed, visit)
  IMPORT_CACHE.set(file, specifiers)
  return specifiers
}

/**
 * Resolve one relative import the way the test suite does: the literal path,
 * then the `.js` → `.ts` retry the TS loader performs, then an index file.
 *
 * @param {string} fromFile Absolute importing file.
 * @param {string} specifier Relative specifier.
 * @returns {string | null} Absolute target, or null when no local file matches.
 */
function resolveLocalImport(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier)
  const candidates = [
    base,
    base.replace(/\.js$/u, '.ts'),
    `${base}.ts`,
    `${base}.tsx`,
    join(base, 'index.ts'),
    join(base, 'index.tsx'),
  ]
  return candidates.find((candidate) => isRegularFile(candidate)) ?? null
}

/** Whether a path exists and is a regular file. */
function isRegularFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * Every repository file reachable from one file through relative imports.
 *
 * Type-only imports count: including too many tests only costs a baseline run,
 * while missing one could hide a killer.
 *
 * @param {string} file Absolute starting file.
 * @returns {Set<string>} Absolute reachable files, starting file included.
 */
function importClosure(file) {
  const seen = new Set()
  const stack = [file]
  while (stack.length > 0) {
    const current = stack.pop()
    if (seen.has(current)) continue
    seen.add(current)
    if (!/\.(?:mjs|js|cjs|ts|tsx)$/u.test(current)) continue
    for (const specifier of localImports(current)) {
      const target = resolveLocalImport(current, specifier)
      if (target !== null) stack.push(target)
    }
  }
  return seen
}

/**
 * The candidate test files for every in-scope source file.
 *
 * Running every test file once to build the selection cost ten minutes on the
 * M2 scope, so the baseline first narrows the field through the import graph:
 * only a test that transitively imports a file can execute its lines. The
 * baseline coverage run then confirms which candidates really execute it, so a
 * type-only or unused import does not invent a mapping. A test that reaches the
 * source without a relative import (for example by spawning a script) is not
 * discovered here; that direction only adds survivors, never a false green.
 *
 * @param {{root: string, sourceFiles: string[], testFiles: string[]}} options Candidate query.
 * @returns {Record<string, string[]>} Source file to candidate test files.
 */
export function candidateTests({ root, sourceFiles, testFiles }) {
  const selected = new Map(sourceFiles.map((file) => [file, []]))
  for (const testFile of testFiles) {
    const closure = importClosure(resolve(root, testFile))
    for (const source of sourceFiles) {
      if (closure.has(resolve(root, source))) selected.get(source).push(testFile)
    }
  }
  return Object.fromEntries(selected)
}

export function buildSelection({ root, sourceFiles, testFiles, candidates, nodeVersion = process.version, cachePath = null, log = () => {}, baselineTimeoutMs = BASELINE_TEST_TIMEOUT_MS }) {
  const key = selectionCacheKey({ nodeVersion, root, sourceFiles, testFiles })
  const cached = readSelectionCache(cachePath, key)
  if (cached !== null) {
    log(`SELECTION cache hit (${sourceFiles.length} source files)`)
    return { ...cached, cacheHit: true }
  }
  const candidateUnion = [...new Set(Object.values(candidates).flat())].sort()
  log(`SELECTION baseline over ${candidateUnion.length} of ${testFiles.length} test files`)
  const rows = collectRows({ root, candidateUnion, sourceFiles, baselineTimeoutMs })
  const selection = Object.fromEntries([...rows.fileTests].map(([file, tests]) => [file, [...tests]]))
  const linesByFile = linesBySource(rows.lineTests)
  const lineMsByFile = linesBySource(rows.lineBaseline)
  const baseline = Object.fromEntries(rows.baselineMs)
  if (cachePath !== null) {
    mkdirSync(dirname(cachePath), { recursive: true })
    const payload = { formatVersion: SELECTION_FORMAT, key, selection, baselineMs: baseline, lineSelection: linesByFile, lineBaseline: lineMsByFile }
    writeFileSync(cachePath, `${JSON.stringify(payload)}\n`)
  }
  return { selection, baselineMs: baseline, lineSelection: linesByFile, lineBaseline: lineMsByFile, cacheHit: false }
}

/**
 * Run the candidate baseline and fold each test's executed lines into the four
 * maps the selection needs. Kept apart from `buildSelection` so each function
 * stays inside the repository's complexity ceilings.
 *
 * @param {{root: string, candidateUnion: string[], sourceFiles: string[], baselineTimeoutMs: number}} input Baseline query.
 * @returns {{fileTests: Map<string, Set<string>>, baselineMs: Map<string, number>, lineTests: Map<string, Map<number, string[]>>, lineBaseline: Map<string, Map<number, number>>}} Rows.
 */
function collectRows({ root, candidateUnion, sourceFiles, baselineTimeoutMs }) {
  const rows = {
    inScope: new Set(sourceFiles),
    fileTests: new Map(sourceFiles.map((file) => [file, new Set()])),
    baselineMs: new Map(sourceFiles.map((file) => [file, 0])),
    lineTests: new Map(sourceFiles.map((file) => [file, new Map()])),
    lineBaseline: new Map(sourceFiles.map((file) => [file, new Map()])),
  }
  for (const testFile of candidateUnion) {
    const { lines, durationMs } = baselineTestRun({ root, testFile, timeoutMs: baselineTimeoutMs })
    for (const [absolute, covered] of lines) mergeCoveredLines({ root, rows, testFile, absolute, covered, durationMs })
  }
  return rows
}

/** Fold one test's coverage of one source file into the selection rows. */
function mergeCoveredLines({ root, rows, testFile, absolute, covered, durationMs }) {
  const rel = toRelativePath(root, absolute)
  if (!rows.inScope.has(rel)) return
  rows.fileTests.get(rel).add(testFile)
  rows.baselineMs.set(rel, rows.baselineMs.get(rel) + durationMs)
  for (const line of covered) mergeCoveredLine({ rows, rel, line, testFile, durationMs })
}

/** Fold one covered line into the line-level selection and its baseline. */
function mergeCoveredLine({ rows, rel, line, testFile, durationMs }) {
  const byLine = rows.lineTests.get(rel)
  const tests = byLine.get(line) ?? []
  tests.push(testFile)
  byLine.set(line, tests)
  const baselineByLine = rows.lineBaseline.get(rel)
  baselineByLine.set(line, (baselineByLine.get(line) ?? 0) + durationMs)
}

/** Render a `Map<file, Map<number, T>>` as the ledger's JSON shape. */
function linesBySource(byFile) {
  return Object.fromEntries([...byFile].map(([file, byLine]) => [
    file,
    Object.fromEntries([...byLine].map(([line, value]) => [String(line), value])),
  ]))
}

/**
 * Normalise an absolute LCOV path to a repo-relative POSIX path.
 *
 * @param {string} root Absolute repository root.
 * @param {string} file Absolute or relative file path.
 * @returns {string} Repo-relative POSIX path.
 */
export function toRelativePath(root, file) {
  const absoluteRoot = resolve(root)
  const absoluteFile = resolve(absoluteRoot, file)
  if (absoluteFile === absoluteRoot || !absoluteFile.startsWith(`${absoluteRoot}${sep}`)) {
    return file.split(sep).join('/')
  }
  return relative(absoluteRoot, absoluteFile).split(sep).join('/')
}

/**
 * The machine description the ledger records next to the timings.
 *
 * @returns {{platform: string, arch: string, cpus: number, concurrency: number}} Machine facts.
 */
export function machineFacts() {
  return { platform: process.platform, arch: process.arch, cpus: cpus().length, concurrency: 1 }
}
