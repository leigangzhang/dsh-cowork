/**
 * Repository mechanics for the mutation runner: file discovery, the isolated
 * copy, git changed lines, and the per-test baseline coverage selection.
 *
 * The copy-tree rule is the one `scripts/lanes/negative-controls.mjs` uses:
 * copy the source and test trees into a temporary directory and share
 * `node_modules` through a symlink. The mutation runner copies once per run
 * instead of once per mutant, then rewrites the one mutated file in place.
 */

import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { cpus } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import ts from 'typescript'
import { patternMatches } from '../../../tools/doc-gate-engine.mjs'
import { gitListedFiles } from '../../lib/file-walk.mjs'
import { ENGINE_FORMAT, hashParts, readSelectionEntry, writeSelectionEntry } from './cache.mjs'
import { MUTATION_OPERATORS } from './operator-names.mjs'
import { parseDiffLineRanges } from './operators.mjs'
import { parseLcov } from '../../lib/coverage-lcov.mjs'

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
  const listed = gitListedFiles(root)
  if (listed !== null) {
    const found = listed.filter((rel) => {
      if (rel.split('/').slice(0, -1).some((segment) => SKIP_DIRECTORIES.has(segment))) return false
      return patterns.some((pattern) => patternMatches(pattern, rel))
    })
    for (const rel of found) {
      if (existsSync(join(root, rel))) continue
      throw new Error(`mutation input "${rel}" is missing from the worktree`)
    }
    return found.sort()
  }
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
  'src', 'tests', 'scripts', 'tools', '.agents/skills/dispatcher-sessions/scripts',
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
  const listed = gitListedFiles(root)
  if (listed === null) {
    for (const entry of COPY_ENTRIES) {
      const source = join(root, entry)
      if (existsSync(source)) cpSync(source, join(destination, entry), { recursive: true })
    }
  } else {
    const copied = listed.filter((rel) => COPY_ENTRIES.some((entry) => rel === entry || rel.startsWith(`${entry}/`)))
    for (const rel of copied) {
      const source = join(root, rel)
      if (!existsSync(source)) throw new Error(`mutation copy input "${rel}" is missing from the worktree`)
      const target = join(destination, rel)
      mkdirSync(dirname(target), { recursive: true })
      cpSync(source, target)
    }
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

/** Bump when the selection algorithm changes; it is part of the cache key. */
export const SELECTION_FORMAT = 3

/** The repository files the engine's decision rules depend on. */
const ENVIRONMENT_FILES = Object.freeze(['.node-version', 'package-lock.json', 'tsconfig.json'])

/** The global input registry: paths a test uses without importing. */
export const MUTATION_INPUTS_PATH = 'tools/mutation-inputs.json'

/**
 * Read the global input registry.
 *
 * @param {string} root Absolute repository root.
 * @returns {{raw: string | null, files: string[]}} Registry text and registered paths.
 * @throws {Error} When the registry exists but is not a JSON object with an `inputs` array.
 */
export function loadMutationInputs(root) {
  const path = join(root, MUTATION_INPUTS_PATH)
  if (!existsSync(path)) return { raw: null, files: [] }
  const raw = readFileSync(path, 'utf8')
  const parsed = JSON.parse(raw)
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.inputs)) {
    throw new Error(`${MUTATION_INPUTS_PATH}: expected an object with an inputs array`)
  }
  return { raw, files: parsed.inputs.map(String) }
}

/**
 * The digest of one file's bytes, or a stable marker when it is absent.
 *
 * @param {string} root Absolute repository root.
 * @param {string} file Repository-relative path.
 * @returns {string} Hex digest or `missing`.
 */
function fileDigest(root, file) {
  const path = join(root, file)
  if (!existsSync(path) || !statSync(path).isFile()) return 'missing'
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * The digest of every file reachable from one test file through relative imports.
 *
 * @param {string} root Absolute repository root.
 * @param {string} testFile Repository-relative test path.
 * @returns {string} Hex digest.
 */
export function testClosureHash(root, testFile) {
  const closure = importClosure(resolve(root, testFile))
  const parts = []
  for (const absolute of [...closure].sort()) {
    const rel = toRelativePath(root, absolute)
    parts.push(rel, fileDigest(root, rel))
  }
  return hashParts(parts)
}

/**
 * The digest of the global input registry and every file it names.
 *
 * @param {string} root Absolute repository root.
 * @param {{raw: string | null, files: string[]}} inputs Loaded registry.
 * @returns {string} Hex digest.
 */
export function inputsDigest(root, inputs) {
  const parts = ['registry', inputs.raw ?? 'missing']
  for (const file of [...inputs.files].sort()) parts.push(file, fileDigest(root, file))
  return hashParts(parts)
}

/**
 * The per-test selection cache key: format, Node version, coverage scope, this
 * test's import closure, and the global inputs.
 *
 * @param {{nodeVersion: string, closureHash: string, inputsHash: string}} input Key inputs.
 * @returns {string} Hex key.
 */
export function selectionKey({ nodeVersion, closureHash, inputsHash }) {
  return hashParts([`v${String(SELECTION_FORMAT)}`, nodeVersion, COVERAGE_INCLUDE, closureHash, inputsHash])
}

/**
 * The file environment hash `E(file)` of design record §4.1.
 *
 * It covers the engine format and operator table, the repository environment
 * files, the source itself, every candidate test's import closure, and the
 * global input registry. A change to any of them invalidates every mutant of
 * the file, which is the documented per-file invalidation granularity.
 *
 * @param {{root: string, file: string, testFiles: string[], inputs: {raw: string | null, files: string[]}}} input Query.
 * @returns {string} Hex digest.
 */
export function fileEnvironmentHash({ root, file, testFiles, inputs }) {
  const parts = [
    `engine:${String(ENGINE_FORMAT)}`,
    `operators:${MUTATION_OPERATORS.join(',')}`,
    'source',
    file,
    fileDigest(root, file),
    'inputs',
    inputsDigest(root, inputs),
  ]
  for (const environmentFile of ENVIRONMENT_FILES) {
    parts.push('environment', environmentFile, fileDigest(root, environmentFile))
  }
  for (const testFile of [...testFiles].sort()) {
    parts.push('test', testFile, testClosureHash(root, testFile))
  }
  return hashParts(parts)
}

/** The last lines of one captured stream. */
function tailLines(text, maxLines = 40) {
  const lines = String(text ?? '').replace(/\r\n/gu, '\n').trimEnd().split('\n')
  return lines.slice(-maxLines).join('\n')
}

/** Failure detail with both streams: node --test writes assertions to stdout. */
function baselineFailureOutput(result) {
  const sections = []
  const stdout = tailLines(result.stdout)
  if (stdout !== '') sections.push(`stdout:\n${stdout}`)
  const stderr = tailLines(result.stderr)
  if (stderr !== '') sections.push(`stderr:\n${stderr}`)
  return sections.length > 0 ? sections.join('\n') : '(no output)'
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
      throw new Error(`baseline test ${testFile} failed (exit ${String(result.status)}): ${baselineFailureOutput(result)}`)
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
export function importClosure(file) {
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

/**
 * Build the selection from per-test cache entries.
 *
 * Each test owns a cache key over its own import closure, so a changed test
 * re-runs its baseline only; every other test keeps its cached lines and
 * duration. A cold run (`noCacheRead`) still reads fresh coverage but writes it
 * back, because a cold run must execute, not merely avoid reading.
 *
 * @param {object} input Selection inputs.
 * @param {string} input.root Absolute repository root.
 * @param {string[]} input.sourceFiles In-scope source files.
 * @param {string[]} input.testFiles Candidate test files.
 * @param {Record<string, string[]>} input.candidates Candidate tests per source file.
 * @param {string} [input.nodeVersion] Node version for the key.
 * @param {string | null} [input.cacheDir] Cache root, or null to disable caching.
 * @param {{raw: string | null, files: string[]}} [input.inputs] Global input registry.
 * @param {boolean} [input.noCacheRead] Ignore existing selection entries.
 * @param {(line: string) => void} [input.log] Progress sink.
 * @param {number} [input.baselineTimeoutMs] Baseline test timeout.
 * @returns {{selection: Record<string, string[]>, baselineMs: Record<string, number>, lineSelection: Record<string, Record<string, string[]>>, lineBaseline: Record<string, Record<string, number>>, cacheHit: boolean, hits: number, candidates: Record<string, string[]>}} Selection.
 */
export function buildSelection({
  root,
  sourceFiles,
  testFiles,
  candidates,
  nodeVersion = process.version,
  cacheDir = null,
  inputs = { raw: null, files: [] },
  noCacheRead = false,
  log = () => {},
  baselineTimeoutMs = BASELINE_TEST_TIMEOUT_MS,
}) {
  const candidateUnion = [...new Set(Object.values(candidates).flat())].sort()
  log(`SELECTION candidates: ${String(candidateUnion.length)} of ${String(testFiles.length)} test files`)
  const inputsHash = inputsDigest(root, inputs)
  const rows = emptyRows(sourceFiles)
  let hits = 0
  for (const testFile of candidateUnion) {
    const key = selectionKey({ nodeVersion, closureHash: testClosureHash(root, testFile), inputsHash })
    const cached = cacheDir === null || noCacheRead ? null : readSelectionEntry({ cacheDir, key })
    if (cached !== null) {
      hits += 1
      mergeTestLines({ rows, testFile, lines: cached.lines, durationMs: cached.durationMs })
      continue
    }
    const run = baselineTestRun({ root, testFile, timeoutMs: baselineTimeoutMs })
    const lines = executedLinesBySource(root, run.lines)
    if (cacheDir !== null) writeSelectionEntry({ cacheDir, key, testFile, lines, durationMs: run.durationMs })
    mergeTestLines({ rows, testFile, lines, durationMs: run.durationMs })
  }
  if (hits > 0) log(`SELECTION cache hit for ${String(hits)} of ${String(candidateUnion.length)} test files`)
  return {
    selection: Object.fromEntries([...rows.fileTests].map(([file, tests]) => [file, [...tests]])),
    baselineMs: Object.fromEntries(rows.baselineMs),
    lineSelection: linesBySource(rows.lineTests),
    lineBaseline: linesBySource(rows.lineBaseline),
    cacheHit: candidateUnion.length > 0 && hits === candidateUnion.length,
    hits,
    candidates,
  }
}

/** The empty per-source rows `buildSelection` folds tests into. */
function emptyRows(sourceFiles) {
  return {
    inScope: new Set(sourceFiles),
    fileTests: new Map(sourceFiles.map((file) => [file, new Set()])),
    baselineMs: new Map(sourceFiles.map((file) => [file, 0])),
    lineTests: new Map(sourceFiles.map((file) => [file, new Map()])),
    lineBaseline: new Map(sourceFiles.map((file) => [file, new Map()])),
  }
}

/**
 * Convert one LCOV run's absolute coverage map to repo-relative sorted lines.
 *
 * @param {string} root Absolute repository root.
 * @param {Map<string, Set<number>>} lines Absolute path to covered lines.
 * @returns {Record<string, number[]>} Relative path to sorted lines.
 */
function executedLinesBySource(root, lines) {
  const out = {}
  for (const [absolute, covered] of lines) {
    out[toRelativePath(root, absolute)] = [...covered].sort((left, right) => left - right)
  }
  return out
}

/**
 * Fold one test's painted lines and duration into the selection rows.
 *
 * @param {{rows: object, testFile: string, lines: Record<string, number[]>, durationMs: number}} input Fold input.
 * @returns {void}
 */
function mergeTestLines({ rows, testFile, lines, durationMs }) {
  for (const [rel, covered] of Object.entries(lines)) {
    if (!rows.inScope.has(rel)) continue
    rows.fileTests.get(rel).add(testFile)
    rows.baselineMs.set(rel, rows.baselineMs.get(rel) + durationMs)
    const byLine = rows.lineTests.get(rel)
    const baselineByLine = rows.lineBaseline.get(rel)
    for (const line of covered) {
      const tests = byLine.get(line) ?? []
      tests.push(testFile)
      byLine.set(line, tests)
      baselineByLine.set(line, (baselineByLine.get(line) ?? 0) + durationMs)
    }
  }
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
