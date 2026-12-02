#!/usr/bin/env node
/**
 * Executable verification-contract check.
 *
 * Reads the invariant catalog, the user-journey catalog, the environment
 * registry, the E2E manifest, decision records, and the product source tree,
 * then runs every rule in tools/invariant-catalog.mjs. `npm run check` runs this
 * after the document conventions; `npm run check:self-test` runs `--self-test`,
 * which proves each rule rejects a synthetic counterexample.
 *
 * Usage:
 *   node tools/verify-invariants.mjs              check the repository contract
 *   node tools/verify-invariants.mjs --self-test  prove every contract rule can fail
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { invariantCatalogProblems } from './invariant-catalog.mjs'
import { invariantSelfTestCases, invariantSelfTestFailures } from './invariant-catalog-selftest.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CATALOG = 'tests/acceptance/invariants.json'
const JOURNEYS = 'tests/acceptance/journeys.json'
const ENVIRONMENTS = 'tests/acceptance/environments.json'
const MANIFEST = 'tests/e2e/manifest.json'
const NOTE_TEMPLATES = ['.agents/notes/proposed/TEMPLATE.md', '.agents/notes/implemented/TEMPLATE.md']

/** Read and parse one JSON file, throwing a path-bearing error. */
function readJson(rel) {
  return JSON.parse(readFileSync(resolve(root, rel), 'utf8'))
}

/** Read one text file relative to the repository root. */
function read(rel) {
  return readFileSync(resolve(root, rel), 'utf8')
}

/** Whether a repo-relative path is an existing regular file. */
function fileExists(rel) {
  try {
    return statSync(resolve(root, rel)).isFile()
  } catch {
    return false
  }
}

/**
 * Every decision record under `.agents/notes/`, excluding templates.
 *
 * @returns {Array<{ path: string, text: string }>} Records that may reference invariants.
 */
function noteRecords() {
  const records = []
  for (const lifecycle of ['proposed', 'implemented', 'rejected']) {
    const base = join(root, '.agents/notes', lifecycle)
    for (const rel of walk(base)) {
      if (rel.endsWith('/TEMPLATE.md') || !rel.endsWith('.md')) continue
      records.push({ path: rel, text: read(rel) })
    }
  }
  return records
}

/**
 * Recursively list regular files under `directory` as repo-relative POSIX paths.
 *
 * @param {string} directory Absolute directory.
 * @returns {string[]} Repo-relative paths, sorted.
 */
function walk(directory) {
  const listed = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = join(directory, entry.name)
    if (entry.isDirectory()) listed.push(...walk(absolute))
    else if (entry.isFile()) listed.push(absolute.slice(root.length + 1).split(sep).join('/'))
  }
  return listed.sort()
}

/**
 * Product source files: every regular file below `src/`.
 *
 * @returns {string[]} Repo-relative source paths.
 */
function productSourceFiles() {
  return walk(join(root, 'src'))
}

/** Run the repository contract check and return its problems. */
function contractProblems() {
  const input = {
    catalog: readJson(CATALOG),
    journeys: readJson(JOURNEYS),
    environments: readJson(ENVIRONMENTS),
    manifest: readJson(MANIFEST),
    notes: noteRecords(),
    templates: NOTE_TEMPLATES.map((path) => ({ path, text: read(path) })),
    sourceFiles: productSourceFiles(),
    fileExists,
    readText: read,
    rawTexts: [read(CATALOG), read(JOURNEYS)],
  }
  return invariantCatalogProblems(input)
}

/** Check the repository contract, or prove the rules can fail. */
function main() {
  const args = process.argv.slice(2)
  if (args.length > 0 && args[0] !== '--self-test') {
    console.error(`verify-invariants: unknown argument ${args[0]}`)
    console.error('usage: node tools/verify-invariants.mjs [--self-test]')
    process.exit(2)
  }
  if (args[0] === '--self-test') {
    const failures = invariantSelfTestFailures()
    if (failures.length > 0) {
      console.error('FAIL invariant-rules')
      for (const name of failures) console.error(`  negative control did not go red: ${name}`)
      process.exit(1)
    }
    console.log(`PASS invariant-rules: ${invariantSelfTestCases().length + 1} synthetic counterexamples`)
    return
  }
  const { problems, legacy } = contractProblems()
  for (const ref of legacy) {
    console.log(`NOTE legacy-evidence (V3 migration): ${ref}`)
  }
  if (problems.length > 0) {
    console.log('FAIL invariant-catalog')
    for (const problem of problems) console.log(`  ${problem}`)
    console.error(`verify-invariants: ${problems.length} violation(s)`)
    process.exit(1)
  }
  console.log('PASS invariant-catalog')
  console.log('verify-invariants: ok')
}

main()
