#!/usr/bin/env node
/**
 * dsh-cowork executable conventions runner.
 *
 * Document checks are declared in tools/workflow.json and executed by
 * tools/doc-gate-engine.mjs. This file adds the project-specific rules that do not
 * fit a generic document kind: decision-record lifecycle, skill directories, and the
 * standing entry-point pointers.
 *
 * Usage:
 *   node tools/check-invariants.mjs                 run every declared check
 *   node tools/check-invariants.mjs --self-test     prove every check kind can fail
 *   node tools/check-invariants.mjs --list          list declared document checks
 *   node tools/check-invariants.mjs --changed BASE  run only checks reading changed paths
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  changedPaths,
  iterFiles,
  listChecks,
  loadConfig,
  patternMatches,
  runChecks,
  selectChecks,
  selfTest as engineSelfTest,
} from './doc-gate-engine.mjs'
import { browserFloorFileProblems, coverageContractProblems } from './coverage-gaps.mjs'
import { GATES, MODES } from './gates/graph.mjs'
import { coverageFloorDebtProblems, debtFileProblems } from './coverage-floors.mjs'
import { collectSurfaceKeys, e2eManifestProblems } from './e2e-coverage.mjs'
import { releaseEvidenceProblems } from './invariant-evidence.mjs'
import { snapshotProblems, transcriptTextProblems } from '../tests/acceptance/transcripts/snapshot.mjs'
import {
  baselineProblems,
  componentViolations,
  describeScope,
  moduleViolations,
  styleGuardProblems,
} from './check-ui-style.mjs'
import { noteErrors } from './note-errors.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const configPath = resolve(root, 'tools/workflow.json')
const read = (rel) => readFileSync(resolve(root, rel), 'utf8')
const exists = (rel) => existsSync(resolve(root, rel))

/**
 * Read one JSON catalog, reporting a missing or invalid file as a message
 * instead of throwing.
 *
 * @param {string} rel Repository-relative path.
 * @returns {{ value: unknown } | { error: string }} The parsed value or the failure message.
 */
function readJsonCatalog(rel) {
  try {
    return { value: JSON.parse(read(rel)) }
  } catch (error) {
    return { error: `${rel} is missing or invalid: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * The four catalogs the E2E checks compare, or the first read failure.
 *
 * @returns {{ manifest: object, environments: object, debt: object, packageJson: object } | { error: string }}
 */
function e2eCatalogs() {
  const paths = ['tests/e2e/manifest.json', 'tests/acceptance/environments.json', 'tests/e2e/coverage-debt.json', 'package.json']
  const values = []
  for (const rel of paths) {
    const catalog = readJsonCatalog(rel)
    if (catalog.error !== undefined) return { error: catalog.error }
    values.push(catalog.value)
  }
  const [manifest, environments, debt, packageJson] = values
  return { manifest, environments, debt, packageJson }
}

/**
 * The versioned E2E catalog is a project rule, not a document check: it reads
 * the live public surface from source and compares it with one manifest, the
 * environment registry, and one reviewed debt file.
 *
 * @returns {Promise<string[]>} One message per catalog violation.
 */
async function e2eErrors() {
  const catalogs = e2eCatalogs()
  if (catalogs.error !== undefined) return [catalogs.error]
  const surfaceKeys = await collectSurfaceKeys()
  return e2eManifestProblems({
    packageVersion: catalogs.packageJson.version,
    manifest: catalogs.manifest,
    debt: catalogs.debt,
    surfaceKeys,
    environments: catalogs.environments,
  })
}

/**
 * The release evidence structure, bound to the catalog and package version.
 *
 * Freshness is `npm run verify:evidence`, not this check: a PR may legitimately
 * carry stale evidence while it changes code, but a missing or malformed report
 * is always a convention violation.
 *
 * @param {object} packageJson Parsed `package.json`.
 * @returns {string[]} One message per violation.
 */
function evidenceErrors(packageJson) {
  const report = readJsonCatalog('tests/acceptance/evidence/release.json')
  const catalog = readJsonCatalog('tests/acceptance/invariants.json')
  if (catalog.error !== undefined) return [catalog.error]
  return releaseEvidenceProblems({
    report: report.error === undefined ? report.value : null,
    catalog: catalog.value,
    packageVersion: packageJson.version,
  })
}

/**
 * The committed transcript snapshots' structure, decision reference, preset
 * set, and the normalized text files with their byte cap. The real-host capture
 * is `npm run transcripts:check`; this is the half that must run on every
 * change without starting a host.
 *
 * @returns {string[]} One message per violation.
 */
function transcriptSnapshotErrors() {
  const snapshot = readJsonCatalog('tests/acceptance/transcripts/snapshots.json')
  if (snapshot.error !== undefined) return [snapshot.error]
  const probes = { fileExists: exists, readText: read }
  return [
    ...snapshotProblems(snapshot.value, probes),
    ...transcriptTextProblems(snapshot.value, probes),
  ]
}

const GATE_EVIDENCE_MARKER = /^gates:([a-z][a-z0-9-]*)(?:\/([a-z][a-z0-9-]*))?$/u
const GATE_AGGREGATE_MENTION = /npm run gates -- ([a-z][a-z0-9-]*)/gu
const GATE_IDS = new Set(GATES.map((gate) => gate.id))

/**
 * Problems with the `gates:<mode>` / `gates:<mode>/<gate>` evidence markers in
 * `tools/workflow.json`.
 *
 * A marker must resolve to a declared aggregate, and an optional gate must exist
 * and be scheduled by that aggregate. Prose notes and raw commands are not
 * markers and stay allowed: the workflow file keeps the judgement half of the
 * evidence map.
 *
 * @param {object[]} surfaces Declared workflow surfaces.
 * @returns {string[]} One message per unresolved marker.
 */
export function gateEvidenceProblems(surfaces) {
  const problems = []
  for (const surface of Array.isArray(surfaces) ? surfaces : []) {
    problems.push(...surfaceEvidenceProblems(surface))
  }
  return problems
}

/** The display name of one workflow surface, or a stable placeholder. */
function surfaceName(surface) {
  return typeof surface?.name === 'string' && surface.name !== '' ? surface.name : '(unnamed)'
}

/** Unresolved evidence markers declared by one workflow surface. */
function surfaceEvidenceProblems(surface) {
  const name = surfaceName(surface)
  const problems = []
  for (const entry of surfaceEvidenceEntries(surface)) {
    if (typeof entry !== 'string') continue
    problems.push(...evidenceMarkerProblems(entry, name))
  }
  return problems
}

/** The evidence entries of one surface, as an array. */
function surfaceEvidenceEntries(surface) {
  return Array.isArray(surface?.evidence) ? surface.evidence : []
}

/** Unresolved marker problems for one evidence entry, when it is a marker. */
function evidenceMarkerProblems(entry, name) {
  const match = GATE_EVIDENCE_MARKER.exec(entry.trim())
  if (match === null) return []
  const [, mode, gate] = match
  if (!Object.hasOwn(MODES, mode)) {
    return [`surface ${name}: evidence marker ${entry} names unknown aggregate ${mode}`]
  }
  if (gate === undefined) return []
  return gateMarkerProblems(entry, name, mode, gate)
}

/** The gate half of a `gates:<mode>/<gate>` marker, once the mode resolves. */
function gateMarkerProblems(entry, name, mode, gate) {
  if (!GATE_IDS.has(gate)) return [`surface ${name}: evidence marker ${entry} names unknown gate ${gate}`]
  if (!MODES[mode].includes(gate)) {
    return [`surface ${name}: evidence marker ${entry} names gate ${gate}, which aggregate ${mode} does not run`]
  }
  return []
}

/**
 * Problems with the aggregate names `docs/testing.md` names.
 *
 * Every `npm run gates -- <name>` in the command table must be a declared
 * aggregate (`report` is a command, not an aggregate), and every aggregate must
 * be named so the table cannot silently drop one.
 *
 * @param {string} doc Document text.
 * @returns {string[]} One message per missing or unknown aggregate name.
 */
export function gatesDocProblems(doc) {
  const mentioned = new Set()
  const named = namedAggregateProblems(String(doc), mentioned)
  return [...named, ...unnamedAggregateProblems(mentioned)]
}

/** Unknown aggregates named by `npm run gates -- <name>` in the command table. */
function namedAggregateProblems(text, mentioned) {
  const problems = []
  for (const match of text.matchAll(GATE_AGGREGATE_MENTION)) {
    const mode = match[1]
    if (mode === 'report') continue
    mentioned.add(mode)
    if (!Object.hasOwn(MODES, mode)) problems.push(`docs/testing.md: npm run gates -- ${mode} names no declared aggregate`)
  }
  return problems
}

/** Declared aggregates the command table never names, so they cannot drop silently. */
function unnamedAggregateProblems(mentioned) {
  const problems = []
  for (const mode of Object.keys(MODES)) {
    if (!mentioned.has(mode)) problems.push(`docs/testing.md: aggregate ${mode} is not named in the command table`)
  }
  return problems
}

function projectRuleErrors(config) {
  const errors = transcriptSnapshotErrors()
  errors.push(...coverageFloorDebtProblems(root))
  errors.push(...gateEvidenceProblems(config.surfaces))
  errors.push(...gatesDocProblems(read('docs/testing.md')))
  errors.push(...missingPointerErrors())
  errors.push(...skillDirectoryErrors())
  errors.push(...noteRecordErrors(config))
  errors.push(...exportAuditErrors(root))
  errors.push(...unownedToolErrors(
    iterFiles(root, ['tools/*.mjs']),
    (config.surfaces ?? []).flatMap((surface) => surface.patterns ?? []),
    iterFiles(root, ['tests/**', 'scripts/**', 'tools/**']).filter(([rel]) => /\.(?:mjs|ts|tsx)$/.test(rel)),
  ))
  errors.push(...staleNameErrors(iterFiles(root, STALE_NAME_SCOPE.patterns, STALE_NAME_SCOPE.exclude)))
  return errors
}

/** Missing standing pointers in AGENTS.md, README.md, and docs/README.md. */
function missingPointerErrors() {
  const errors = []
  errors.push(...missingAgentPointers(read('AGENTS.md')))
  errors.push(...missingReadmePointers(read('README.md')))
  errors.push(...missingIndexPointers(read('docs/README.md')))
  return errors
}

function missingAgentPointers(agents) {
  const errors = []
  for (const token of ['## Read first', '## Commands', 'docs/plan/', 'tools/workflow.json']) {
    if (!agents.includes(token)) errors.push(`AGENTS.md is missing pointer: ${token}`)
  }
  return errors
}

function missingReadmePointers(readme) {
  const errors = []
  for (const token of ['docs/plan/', 'docs/AGENTS.md', 'docs/README.md']) {
    if (!readme.includes(token)) errors.push(`README.md is missing pointer: ${token}`)
  }
  return errors
}

function missingIndexPointers(index) {
  const errors = []
  for (const token of ['docs/plan/README.md', 'docs/architecture.md', 'docs/subsystems/', 'docs/AGENTS.md', 'docs/testing.md', 'tools/publish.json', 'plan/v0.2/design/README.md', '.agents/skills/write-docs/SKILL.md', '.agents/skills/prose-standard/SKILL.md', '.agents/skills/trim-cot-leakage/SKILL.md', '.agents/skills/code-review/SKILL.md', '.agents/skills/pre-push-checks/SKILL.md', '.agents/skills/pr-description/SKILL.md', '.agents/skills/find-simplifications/SKILL.md']) {
    if (!hasIndexPointer(index, token)) errors.push(`docs/README.md is missing pointer: ${token}`)
  }
  return errors
}

/** True when the index names a home literally or links to it relative to docs/. */
function hasIndexPointer(index, token) {
  if (index.includes(token)) return true
  const candidates = [token, token.startsWith('docs/') ? token : `docs/${token}`]
  for (const match of index.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
    let target = match[1].trim()
    if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1)
    else target = target.split(/\s+/)[0]
    const pathPart = target.split('#')[0].split('?')[0]
    if (!pathPart || pathPart.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(pathPart) || pathPart.startsWith('//')) continue
    let decoded = pathPart
    try { decoded = decodeURIComponent(pathPart) } catch {}
    const resolved = posix.normalize(`docs/${decoded}`)
    if (candidates.some((candidate) => resolved === candidate || resolved.startsWith(candidate.endsWith('/') ? candidate : `${candidate}/`))) return true
  }
  return false
}

/** Skill directory presence and per-directory SKILL.md presence. */
function skillDirectoryErrors() {
  const skillsDir = resolve(root, '.agents/skills')
  if (!existsSync(skillsDir)) return ['.agents/skills is missing']
  const skillNames = readdirSync(skillsDir).filter((name) => statSync(join(skillsDir, name)).isDirectory())
  if (skillNames.length === 0) return ['.agents/skills contains no skill directory']
  return skillFileErrors(skillNames)
}

/** A missing `SKILL.md` inside each skill directory. */
function skillFileErrors(skillNames) {
  const errors = []
  for (const name of skillNames) {
    if (!exists(`.agents/skills/${name}/SKILL.md`)) errors.push(`.agents/skills/${name}/SKILL.md is missing`)
  }
  return errors
}

/** Decision-record templates and records validated against the declared surfaces. */
function noteRecordErrors(config) {
  const declaredSurfaces = declaredSurfaceSet(config)
  const errors = []
  errors.push(...noteTemplateErrors(declaredSurfaces))
  errors.push(...noteRecordFileErrors(declaredSurfaces))
  return errors
}

/** The declared workflow surface names as a set. */
function declaredSurfaceSet(config) {
  return new Set((config.surfaces ?? []).map((surface) => surface?.name).filter(Boolean))
}

/** The three lifecycle templates, validated as templates. */
function noteTemplateErrors(declaredSurfaces) {
  const errors = []
  for (const rel of noteTemplatePaths()) {
    if (!exists(rel)) {
      errors.push(`${rel} is missing`)
      continue
    }
    errors.push(...noteErrors(rel, read(rel), declaredSurfaces, { template: true }))
  }
  return errors
}

/** Non-template decision records validated as records. */
function noteRecordFileErrors(declaredSurfaces) {
  const errors = []
  for (const rel of noteRecordPaths()) {
    errors.push(...noteErrors(rel, read(rel), declaredSurfaces))
  }
  return errors
}

function noteTemplatePaths() {
  return ['.agents/notes/proposed/TEMPLATE.md', '.agents/notes/implemented/TEMPLATE.md', '.agents/notes/rejected/TEMPLATE.md']
}

/** Non-template decision records under `.agents/notes/<lifecycle>/`. */
function noteRecordPaths() {
  return iterFiles(root, ['.agents/notes/*'])
    .map(([rel]) => rel)
    .filter((rel) => /^\.agents\/notes\/(proposed|implemented|rejected)\//.test(rel) && !rel.endsWith('/TEMPLATE.md'))
}

/**
 * Dependency-free source hygiene rules (audit item 9).
 *
 * Each rule names the kind of text it forbids and the tree it applies to:
 * `console` bypasses the host logger, `debugger` ships a pause, `@ts-ignore`
 * silences a type error instead of narrowing the value, and `test.skip`/
 * `test.only` narrow the suite silently. Enforced by the gate rather than
 * ESLint/Prettier so the repository keeps its zero-lint-dependency toolchain.
 */
const HYGIENE_RULES = [
  {
    id: 'src-console',
    root: 'src',
    extensions: ['.ts', '.tsx'],
    pattern: /\bconsole\s*\./,
    sample: 'console.log("debug")',
    message: 'src/ must log through ctx.logger, not console',
  },
  {
    id: 'src-debugger',
    root: 'src',
    extensions: ['.ts', '.tsx'],
    pattern: /\bdebugger\b/,
    sample: 'debugger',
    message: 'src/ must not keep a debugger statement',
  },
  {
    id: 'src-ts-ignore',
    root: 'src',
    extensions: ['.ts', '.tsx'],
    pattern: /@ts-ignore\b/,
    sample: '// @ts-ignore',
    message: 'src/ must not suppress a type error with @ts-ignore',
  },
  {
    id: 'tests-skip-only',
    root: 'tests',
    extensions: ['.mjs'],
    pattern: /\btest\s*\.\s*(?:skip|only)\b/,
    sample: 'test.only("narrowed", () => {})',
    message: 'tests/ must not skip or narrow the suite with test.skip/.only',
  },
]

/** Violations of one rule in one file's text. */
function hygieneRuleErrors(rule, rel, text) {
  if (!rel.startsWith(`${rule.root}/`) || !rule.extensions.some((extension) => rel.endsWith(extension))) return []
  const errors = []
  text.split('\n').forEach((line, index) => {
    if (rule.pattern.test(line)) errors.push(`${rel}:${index + 1}: ${rule.message}`)
  })
  return errors
}

/** Every source-hygiene violation under the repository root. */
function hygieneErrors() {
  const errors = []
  for (const rule of HYGIENE_RULES) {
    for (const [rel, text] of iterFiles(root, [`${rule.root}/**`])) {
      errors.push(...hygieneRuleErrors(rule, rel, text))
    }
  }
  return errors
}

/**
 * Runtime exports used only outside their own file, measured by identifier
 * occurrence rather than by a TypeScript parse.
 *
 * Textual counting is deliberate: this is an advisory audit for dead and
 * test-only surface, not a type checker. A mention in a comment counts as a
 * reference, so the audit can miss a dead export; it cannot invent one in a
 * tree where the name does not occur at all. Type-only exports are out of
 * scope; `tsc --noEmit` owns type usage, and this audit owns the values a
 * runtime module exposes to another module.
 */
const EXPORT_BASELINE_PATH = 'tools/export-baseline.json'
const HOST_ENTRY = 'src/app/apply.ts'
const RUNTIME_EXPORT_DECLARATION = /^export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm

function escapeName(name) {
  return name.replace(/[$]/g, '\\$')
}

function nameOccurrences(text, name) {
  return (text.match(new RegExp(`\\b${escapeName(name)}\\b`, 'g')) ?? []).length
}

function runtimeDeclarationCount(text, name) {
  const pattern = new RegExp(
    `^export\\s+(?:async\\s+)?(?:function|const|let|var|class)\\s+${escapeName(name)}\\b`,
    'gm',
  )
  return (text.match(pattern) ?? []).length
}

/**
 * Categorize runtime exports from `sources` ([relative path, text] pairs) and
 * `tests` (same shape).
 *
 * @returns {{dead: Array<{name: string, files: string[]}>, testOnly: Array<{name: string, files: string[]}>, overExported: Array<{name: string, files: string[]}>}}
 *   Dead: never referenced beyond the declaration. Test-only: referenced only
 *   by tests. Over-exported: referenced only inside the declaring file, so the
 *   `export` keyword can be dropped on the next touch.
 */
function exportAuditCategories(sources, tests) {
  const report = { dead: [], testOnly: [], overExported: [] }
  for (const [name, ownerFiles] of exportOwners(sources)) {
    classifyExport(name, ownerFiles, sources, tests, report)
  }
  sortExportReport(report)
  return report
}

/** Every declared runtime export name mapped to its owning source files. */
function exportOwners(sources) {
  const owners = new Map()
  for (const [rel, text] of sources) {
    if (rel === HOST_ENTRY) continue
    collectOwnerDeclarations(owners, rel, text)
  }
  return owners
}

/** Record the export names one source file declares into the owners map. */
function collectOwnerDeclarations(owners, rel, text) {
  for (const match of text.matchAll(RUNTIME_EXPORT_DECLARATION)) {
    if (!owners.has(match[1])) owners.set(match[1], new Set())
    owners.get(match[1]).add(rel)
  }
}

/** Place one export in dead, testOnly, or overExported. */
function classifyExport(name, ownerFiles, sources, tests, report) {
  const counts = exportDeclarationCounts(name, ownerFiles, sources)
  const external = exportExternalReferences(name, ownerFiles, sources)
  const testReferences = testReferenceCount(name, tests)
  const total = counts.inOwnerFiles + external.count + testReferences
  const entry = { name, files: [...ownerFiles].sort() }
  if (external.files.length > 0) return
  if (testReferences > 0) report.testOnly.push(entry)
  else if (total > counts.declarations) report.overExported.push(entry)
  else report.dead.push(entry)
}

/** Declaration count and in-owner-file mentions of one export. */
function exportDeclarationCounts(name, ownerFiles, sources) {
  let declarations = 0
  let inOwnerFiles = 0
  for (const rel of ownerFiles) {
    const text = sources.find(([file]) => file === rel)?.[1] ?? ''
    declarations += runtimeDeclarationCount(text, name)
    inOwnerFiles += nameOccurrences(text, name)
  }
  return { declarations, inOwnerFiles }
}

/** Non-owner source files that mention the export, with their total mentions. */
function exportExternalReferences(name, ownerFiles, sources) {
  const files = []
  let count = 0
  for (const [rel, text] of sources) {
    if (ownerFiles.has(rel)) continue
    const occurrences = nameOccurrences(text, name)
    count += occurrences
    if (occurrences > 0) files.push(rel)
  }
  return { files, count }
}

/** Total test-file mentions of one export. */
function testReferenceCount(name, tests) {
  let testReferences = 0
  for (const [, text] of tests) testReferences += nameOccurrences(text, name)
  return testReferences
}

/** Sort each export category by name for a stable report. */
function sortExportReport(report) {
  const byName = (a, b) => a.name.localeCompare(b.name)
  report.dead.sort(byName)
  report.testOnly.sort(byName)
  report.overExported.sort(byName)
}

/** Problems from comparing one audit report with the reviewed baseline. */
function exportAuditProblems(report, baseline) {
  const errors = []
  const listed = new Set(baseline.testOnly)
  for (const entry of report.dead) {
    errors.push(
      `${entry.files.join(', ')}: export '${entry.name}' is referenced nowhere; delete it or give it a production caller`,
    )
  }
  for (const entry of report.testOnly) {
    if (listed.has(entry.name)) continue
    errors.push(
      `${entry.files.join(', ')}: export '${entry.name}' is referenced only by tests and is not in ${EXPORT_BASELINE_PATH}; ` +
        'add a reason there or give production code a caller',
    )
  }
  for (const name of listed) {
    if (report.testOnly.some((entry) => entry.name === name)) continue
    errors.push(`${EXPORT_BASELINE_PATH}: '${name}' is no longer a test-only export; shrink the baseline`)
  }
  return errors
}

/** Validate the reviewed export baseline; a malformed file cannot be an allowlist. */
function exportBaselineProblems(baseline) {
  const problems = []
  if (typeof baseline !== 'object' || baseline === null || Array.isArray(baseline)) return ['baseline must be an object']
  if (typeof baseline.why !== 'string' || baseline.why.trim() === '') problems.push('baseline needs a non-empty why')
  if (typeof baseline.reviewBy !== 'string' || baseline.reviewBy.trim() === '') problems.push('baseline needs a non-empty reviewBy')
  if (!Array.isArray(baseline.testOnly)) {
    problems.push('baseline needs a testOnly array')
    return problems
  }
  const seen = new Set()
  baseline.testOnly.forEach((name, index) => {
    if (typeof name !== 'string' || name.trim() === '') problems.push(`baseline testOnly[${index}] must be a non-empty string`)
    else if (seen.has(name)) problems.push(`baseline lists '${name}' twice`)
    else seen.add(name)
  })
  return problems
}

/** Read the export baseline; a missing or malformed baseline is a gate defect. */
function readExportBaseline() {
  if (!exists(EXPORT_BASELINE_PATH)) return { error: `${EXPORT_BASELINE_PATH} is missing; the export audit has no reviewed allowlist` }
  let baseline
  try {
    baseline = JSON.parse(read(EXPORT_BASELINE_PATH))
  } catch (error) {
    return { error: `cannot read ${EXPORT_BASELINE_PATH}: ${error.message}` }
  }
  const problems = exportBaselineProblems(baseline)
  return problems.length > 0 ? { error: problems.join('; ') } : { baseline }
}

function exportAuditErrors(auditRoot) {
  const sources = iterFiles(auditRoot, ['src/**']).filter(([rel]) => /\.(ts|tsx)$/.test(rel))
  const tests = iterFiles(auditRoot, ['tests/**']).filter(([rel]) => rel.endsWith('.mjs'))
  const report = exportAuditCategories(sources, tests)
  const readBaseline = readExportBaseline()
  if (readBaseline.error !== undefined) return [readBaseline.error]
  const errors = exportAuditProblems(report, readBaseline.baseline)
  errors.push(...hostReExportErrors(sources, tests))
  if (report.overExported.length > 0) {
    console.log(
      `export-audit: ${report.overExported.length} export(s) are used only inside their own module; ` +
        'drop the export keyword when touching them (`--print-export-audit` lists them)',
    )
  }
  return errors
}

/** Re-export declarations (`export { ... } from '...'`) in the host entry. */
const HOST_RE_EXPORT = /^export\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/gm

/**
 * The host entry's own declarations are its public surface, but a re-export is
 * real only when another module consumes it. Count identifier references in
 * every source/test file except the host entry and the module it re-exports.
 *
 * @param {Array<[string, string]>} sources `src/**` files as [relative path, text].
 * @param {Array<[string, string]>} tests `tests/**` files as [relative path, text].
 * @returns {string[]} One message per re-export with no consumer.
 */
function hostReExportErrors(sources, tests) {
  const entry = sources.find(([rel]) => rel === HOST_ENTRY)
  if (entry === undefined) return [`${HOST_ENTRY}: host entry is missing; the re-export audit has no target`]
  const others = [...sources.filter(([rel]) => rel !== HOST_ENTRY), ...tests]
  const errors = []
  for (const match of entry[1].matchAll(HOST_RE_EXPORT)) {
    const targetBase = match[2].replace(/^.*\//, '').replace(/\.(?:js|ts|tsx)$/, '')
    const references = others.filter(([rel]) => rel.split('/').pop().replace(/\.(?:ts|tsx|mjs)$/, '') !== targetBase)
    for (const raw of match[1].split(',')) {
      const name = raw.trim().replace(/^type\s+/, '').split(/\s+as\s+/).pop()
      if (name === '' || name === undefined) continue
      const pattern = new RegExp(`\\b${name.replace(/[$]/g, '\\$')}\\b`)
      if (!references.some(([, text]) => pattern.test(text))) {
        errors.push(`${HOST_ENTRY}: re-export '${name}' from ${match[2]} has no consumer; remove it or give it a caller`)
      }
    }
  }
  return errors
}

/**
 * Every `tools/*.mjs` is an executable asset and needs an owner. A matching
 * workflow surface pattern, or another script/test that names it, claims the
 * file; an unclaimed tool is a stale fixture.
 *
 * @param {Array<[string, string]>} toolFiles `tools/*.mjs` files as [relative path, text].
 * @param {string[]} patterns Every `patterns[]` entry from `tools/workflow.json`.
 * @param {Array<[string, string]>} references Code files that may import a tool.
 * @returns {string[]} One message per unowned tool.
 */
function unownedToolErrors(toolFiles, patterns, references) {
  const errors = []
  for (const [rel] of toolFiles) {
    const name = rel.split('/').pop()
    const claimed = patterns.some((pattern) => patternMatches(pattern, rel))
      || references.some(([other, text]) => other !== rel && text.includes(name))
    if (!claimed) {
      errors.push(`${rel}: no owner; add it to a tools/workflow.json surface, import it from a script/test, or delete it`)
    }
  }
  return errors
}

/**
 * Names and counts that stopped being true. The scope is current-state prose:
 * source, the root guides, the docs root (except the two plan/history files and
 * the glossary of retired wording), and the skills. Historical records under
 * `docs/plan/` and `.agents/notes/` keep their old names, and tests keep
 * negative assertions.
 */
const STALE_NAME_RULES = [
  { pattern: /\bcowork_probe\b/, message: 'the M0 cowork_probe tool was removed' },
  { pattern: /\bcowork_identity_probe\b/, message: 'the M0 cowork_identity_probe tool was removed' },
  { pattern: /\bcowork-probe\b/, message: 'the M0 cowork-probe preset was removed' },
  { pattern: /\bprobe-engine\.ts\b/, message: 'src/probe-engine.ts was removed' },
  { pattern: /\bprobe-store\.ts\b/, message: 'src/probe-store.ts was removed' },
  { pattern: /\bsrc\/router\.ts\b/, message: 'src/router.ts was replaced by src/routing.ts' },
  { pattern: /\bcowork-thread\b/, message: 'the cowork-thread preset was removed' },
  { pattern: /(?:19|十五)\s*(?:个工具|tools)\b/i, message: 'the tool count is 22, not 19' },
  { pattern: /(?:15|十五)\s*(?:个工具|tools)\b/i, message: 'the tool count is 22, not 15' },
  { pattern: /(?:4|四)\s*(?:个|个\s*)?presets?\b/i, message: 'there are three presets, not four' },
  { pattern: /(?:6|六)\s*(?:条)?\s*(?:路由|routes)\b/i, message: 'the panel API has ten routes, not six' },
]
const STALE_NAME_SCOPE = {
  patterns: ['src/**', 'README.md', 'AGENTS.md', '.agents/skills/**', 'docs/*.md', 'docs/subsystems/**'],
  exclude: [
    // Plans, designs, and delivery records are history and keep their original names.
    'docs/plan/**',
    // The plain-language table quotes retired wording on purpose.
    '.agents/skills/write-docs/references/plain-language.md',
  ],
}

const REMOVAL_MARKER = /(?:已删除|已移除|删除|removed|retired|退役)/i

function staleNameErrors(files) {
  const errors = []
  for (const [rel, text] of files) {
    text.split('\n').forEach((line, index) => {
      // A line that explicitly marks the name as removed is a true migration
      // note, not a stale instruction; only unflagged mentions are red.
      if (REMOVAL_MARKER.test(line)) return
      for (const rule of STALE_NAME_RULES) {
        if (rule.pattern.test(line)) {
          errors.push(`${rel}:${index + 1}: ${rule.message}: ${line.trim().slice(0, 120)}`)
        }
      }
    })
  }
  return errors
}

const E2E_SURFACE_KEYS = ['preset:p', 'route:/x GET', 'tool:a', 'topic-status:active']
const E2E_ENVIRONMENTS = {
  environments: [
    { id: 'default', fidelity: 'default' },
    { id: 'work', fidelity: 'variant' },
  ],
}
const E2E_SCENARIO = {
  id: 's1',
  mode: 'keyless',
  env: 'default',
  summary: 'fixture',
  covers: ['tool:a', 'route:/x GET', 'preset:p', 'topic-status:active'],
}
const E2E_MANIFEST = {
  formatVersion: 1,
  pluginVersion: '1.0.0',
  host: { tested: ['1.0.0'], compatibleMajorMinor: '1.0' },
  scenarios: [E2E_SCENARIO],
}
const E2E_DEBT = { entries: [] }
const EVIDENCE_CHECK = {
  id: 'a-unit',
  lane: 'unit',
  env: 'default',
  state: 'passing',
  description: 'd',
  evidence: ['tests/a.test.mjs#a works'],
  negativeControl: { kind: 'mutation', description: 'd', expectedFailure: 'a works' },
}
const EVIDENCE_CATALOG = {
  invariants: [{ id: 'INV-A-1', severity: 'high', status: 'holds', checks: [EVIDENCE_CHECK], reproductions: [] }],
}
const EVIDENCE_REPORT = {
  formatVersion: 1,
  generatedAt: '2026-01-01T00:00:00.000Z',
  command: 'npm run evidence:record',
  headSha: 'a'.repeat(40),
  baseSha: null,
  diffSha256: 'b'.repeat(64),
  porcelain: [],
  artifactSha256: 'c'.repeat(64),
  catalogSha256: 'd'.repeat(64),
  pluginVersion: '1.0.0',
  dshVersion: '1.0.0',
  nodeVersion: 'v22.0.0',
  commands: [{ command: 'npm test', exitCode: 0, startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:01:00.000Z' }],
  checks: [{
    id: 'a-unit',
    invariant: 'INV-A-1',
    lane: 'unit',
    env: 'default',
    status: 'passing',
    evidence: ['tests/a.test.mjs#a works'],
    negativeControl: { kind: 'mutation', expectedFailure: 'a works', passed: true, evidence: 'ran' },
  }],
  reproductions: [],
  live: null,
  budgets: null,
  notRun: [{ lane: 'live', reason: 'V8' }, { lane: 'budgets', reason: 'V8' }],
  summary: {
    invariants: { holds: 1, violated: 0, unverified: 0 },
    bySeverity: {
      critical: { holds: 0, violated: 0, unverified: 0 },
      high: { holds: 1, violated: 0, unverified: 0 },
      medium: { holds: 0, violated: 0, unverified: 0 },
      low: { holds: 0, violated: 0, unverified: 0 },
    },
  },
}

/** Release-evidence structure negative controls. */
function releaseEvidenceSelfTestCases() {
  const evaluate = (mutate) => {
    const report = structuredClone(EVIDENCE_REPORT)
    mutate(report)
    return releaseEvidenceProblems({ report, catalog: EVIDENCE_CATALOG, packageVersion: '1.0.0' })
  }
  return [
    {
      name: 'release evidence: a missing report is red',
      fail: () => releaseEvidenceProblems({ report: null, catalog: EVIDENCE_CATALOG, packageVersion: '1.0.0' })
        .some((problem) => problem.includes('is missing')),
    },
    {
      name: 'release evidence: a missing passing-check row is red',
      fail: () => evaluate((report) => { report.checks = [] }).some((problem) => problem.includes('has no measured row')),
    },
    {
      name: 'release evidence: a failed negative control is red',
      fail: () => evaluate((report) => { report.checks[0].negativeControl.passed = false })
        .some((problem) => problem.includes('negative control must pass')),
    },
    {
      name: 'release evidence: a stale summary is red',
      fail: () => evaluate((report) => { report.summary.invariants.holds = 0 })
        .some((problem) => problem.includes('summary must equal')),
    },
    {
      name: 'release evidence: a version mismatch is red',
      fail: () => releaseEvidenceProblems({ report: EVIDENCE_REPORT, catalog: EVIDENCE_CATALOG, packageVersion: '2.0.0' })
        .some((problem) => problem.includes('pluginVersion must be 2.0.0')),
    },
  ]
}

/** Evaluate one synthetic catalog; every file exists. */
function e2eProblems(overrides = {}) {
  return e2eManifestProblems({
    packageVersion: '1.0.0',
    manifest: E2E_MANIFEST,
    debt: E2E_DEBT,
    surfaceKeys: E2E_SURFACE_KEYS,
    environments: E2E_ENVIRONMENTS,
    ...overrides,
  })
}

/** Negative controls for the E2E catalog and release-evidence checks. */
function e2eSelfTestCases() {
  return [
  {
    name: 'e2e catalog: a manifest version mismatch is red',
    fail: () => e2eProblems({ packageVersion: '2.0.0' }).some((problem) => problem.includes('does not match package.json')),
  },
  {
    name: 'e2e catalog: a live-model-only cover leaves the key uncovered',
    fail: () => e2eProblems({
      manifest: { ...E2E_MANIFEST, scenarios: [{ ...E2E_SCENARIO, mode: 'live-model' }] },
    }).some((problem) => problem.includes('public key has no keyless scenario')),
  },
  {
    name: 'e2e catalog: a covered debt entry is stale',
    fail: () => e2eProblems({
      debt: { entries: [...E2E_DEBT.entries, { key: 'tool:a', reason: 'r', exitCondition: 'e' }] },
    }).some((problem) => problem.includes('already covered')),
  },
  {
    name: 'e2e catalog: a new public key without a scenario or debt is red',
    fail: () => e2eProblems({ surfaceKeys: [...E2E_SURFACE_KEYS, 'tool:new'] })
      .some((problem) => problem.includes('tool:new')),
  },
  {
    name: 'e2e catalog: an unregistered scenario env is red',
    fail: () => e2eProblems({
      manifest: { ...E2E_MANIFEST, scenarios: [{ ...E2E_SCENARIO, env: 'elsewhere' }] },
    }).some((problem) => problem.includes('env elsewhere is not registered in tests/acceptance/environments.json')),
  },
  {
    name: 'e2e catalog: a scenario without an env is red',
    fail: () => {
      const scenario = { ...E2E_SCENARIO }
      delete scenario.env
      return e2eProblems({ manifest: { ...E2E_MANIFEST, scenarios: [scenario] } })
        .some((problem) => problem.includes('.env must name a registered environment'))
    },
  },
  {
    name: 'e2e catalog: a duplicate scenario id is red',
    fail: () => e2eProblems({
      manifest: { ...E2E_MANIFEST, scenarios: [E2E_SCENARIO, { ...E2E_SCENARIO }] },
    }).some((problem) => problem.includes('repeats s1')),
  },
  ]
}

/** Violations for one synthetic style module. */
function styleFixture(rule, css) {
  return moduleViolations(`src/client/${rule}-styles.ts`, `export const CSS = \`\n${css}\n\`\n`)
}

/** A baseline that freezes exactly the given violations, so only a mismatch is red. */
function fixtureBaseline(violations, overrides = {}) {
  const keys = [...new Set(violations.map((violation) => `${violation.file}|${violation.rule}`))]
  return {
    entries: keys.map((key) => {
      const [file, rule] = key.split('|')
      const group = violations.filter((violation) => violation.file === file && violation.rule === rule)
      const selectors = {}
      for (const violation of group) selectors[violation.selector] = (selectors[violation.selector] ?? 0) + 1
      return {
        file,
        rule,
        count: group.length,
        selectors,
        reason: 'fixture',
        owner: 'fixture',
        retireWhen: 'fixture',
        ...overrides,
      }
    }),
  }
}

/** Self-test control: a heavy weight is red and 500 is green. */
function weightSelfTestFails() {
  return styleFixture('weight', '.a { font-weight: 650; }').some((violation) => violation.rule === 'font-weight')
    && styleFixture('weight-ok', '.a { font-weight: 500; }').every((violation) => violation.rule !== 'font-weight')
}

/** Self-test control: `!important` and a self-made `--dsw-*` are red, a `--cwk-*` alias is green. */
function tokenSelfTestFails() {
  return styleFixture('important', '.a { color: var(--a) !important; }').some((violation) => violation.rule === 'important')
    && styleFixture('dsw', '.a { --dsw-alias-new: var(--b); }').some((violation) => violation.rule === 'dsw-token')
    && styleFixture('cwk', '.a { --cwk-ink: var(--dsw-alias-label-primary, #101828); }')
      .every((violation) => violation.rule !== 'dsw-token')
}

/** Self-test control: the weight and token rules above. */
function styleWeightAndTokenRulesFail() {
  return weightSelfTestFails() && tokenSelfTestFails()
}

/** Negative and positive controls for the UI style guard's five rules and its ratchet. */
function uiStyleSelfTestCases() {
  const radiusRatio = styleFixture('radius', '.a { border-radius: 6px; }')
  const hoverBare = styleFixture('hover', '.a:hover { color: red }')
  const hoverPaired = styleFixture('paired', '.a:hover { color: red }\n.a:focus-visible { outline: 2px solid red }')
  const hoverShared = styleFixture('shared', '.root :focus-visible { outline: 2px solid red }\n.a:hover { color: red }')
  const motionBare = styleFixture('motion', '.a { transition: color 120ms ease; }')
  const motionGuarded = styleFixture(
    'motion-ok',
    '.a { transition: color 120ms ease; }\n@media (prefers-reduced-motion: reduce) { .a { transition: none } }',
  )
  return [
    {
      name: 'ui style guard: a raw hex outside a token file is red with file, line and rule',
      fail: () => {
        const violations = styleFixture('hex', '.a { color: #101828; }')
        const problems = baselineProblems({ entries: [] }, violations)
        return problems.length === 1
          && problems[0].includes('src/client/hex-styles.ts:2 · raw-color')
          && problems[0].includes('#101828')
      },
    },
    {
      name: 'ui style guard: a token fallback and a token file are green',
      fail: () => styleFixture('fallback', '.a { color: var(--dsw-alias-label-primary, #101828); }').length === 0
        && moduleViolations('src/client/tokens.ts', 'export const CSS = `\n.a { color: #101828; }\n`').length === 0,
    },
    {
      name: 'ui style guard: a literal radius is red and a token radius is green',
      fail: () => radiusRatio.length === 1
        && radiusRatio[0].rule === 'radius'
        && styleFixture('radius-ok', '.a { border-radius: var(--dsw-radius-sm) 0 0 var(--dsw-radius-sm); }').length === 0,
    },
    {
      name: 'ui style guard: a bare hover is red while a paired or shared focus ring is green',
      fail: () => hoverBare.some((violation) => violation.rule === 'bare-hover')
        && hoverPaired.every((violation) => violation.rule !== 'bare-hover')
        && hoverShared.every((violation) => violation.rule !== 'bare-hover'),
    },
    {
      name: 'ui style guard: motion without a reduced-motion block is red and with one is green',
      fail: () => motionBare.some((violation) => violation.rule === 'reduced-motion')
        && motionGuarded.every((violation) => violation.rule !== 'reduced-motion'),
    },
    {
      name: 'ui style guard: an interactive component without focus-visible is red, with one is green',
      fail: () => componentViolations('src/client/ui/button.tsx', 'export const B = () => <button onClick={go}>x</button>\n')
        .some((violation) => violation.rule === 'focus-visible')
        && componentViolations(
          'src/client/ui/button.tsx',
          'const S = `.cwk-btn:focus-visible { outline: 2px solid var(--a) }`\n'
            + 'export const B = () => <button className="cwk-btn" onClick={go}>x</button>\n',
        ).length === 0
        && componentViolations(
          'src/client/ui/button.tsx',
          '// the caller owns :focus-visible\nexport const B = () => <button onClick={go}>x</button>\n',
        ).some((violation) => violation.rule === 'focus-visible')
        && componentViolations('src/client/ui/card.tsx', 'export const C = () => <div className="card" />\n').length === 0,
    },
    {
      name: 'ui style guard: a heavy weight, !important, or a self-made --dsw-* name is red',
      fail: styleWeightAndTokenRulesFail,
    },
    {
      name: 'ui style guard: a violation that is not in the baseline is red, and a frozen one is green',
      fail: () => {
        const frozen = styleFixture('frozen', '.a { border-radius: 6px; }\n.b { border-radius: 8px; }')
        const baseline = fixtureBaseline(frozen)
        if (baselineProblems(baseline, frozen).length !== 0) return false
        const extra = styleFixture('frozen', '.a { border-radius: 6px; }\n.b { border-radius: 8px; }\n.c { border-radius: 9px; }')
        return baselineProblems(baseline, extra).some((problem) => problem.includes('new violation'))
      },
    },
    {
      name: 'ui style guard: a baseline count above the tree is red, and a missing entry is red',
      fail: () => {
        const frozen = styleFixture('stale', '.a { border-radius: 6px; }\n.b { border-radius: 8px; }')
        const baseline = fixtureBaseline(frozen)
        const shrunk = styleFixture('stale', '.a { border-radius: 6px; }')
        const removed = styleFixture('gone', '.a { border-radius: 6px; }')
        return baselineProblems(baseline, shrunk).some((problem) => problem.includes('lower the count'))
          && baselineProblems(baseline, removed).some((problem) => problem.includes('matches nothing'))
      },
    },
    {
      name: 'ui style guard: a wildcard file or a missing reason is red',
      fail: () => {
        const baseline = {
          entries: [{ file: '*', rule: 'radius', count: 1, selectors: { '*': 1 }, reason: 'r', owner: 'o', retireWhen: 'w' }],
        }
        const noReason = { entries: [{ file: 'src/client/a-styles.ts', rule: 'radius', count: 1, selectors: { '.a': 1 } }] }
        const violations = styleFixture('a', '.a { border-radius: 6px; }')
        return baselineProblems(baseline, violations).some((problem) => problem.includes('wildcards'))
          && baselineProblems(noReason, violations).some((problem) => problem.includes('reason is required'))
          && baselineProblems(noReason, violations).some((problem) => problem.includes('retireWhen is required'))
      },
    },
  ]
}

/**
 * The coverage floor contract and debt negative controls.
 *
 * Kept out of `projectSelfTest` so its length stays within the reviewed
 * baseline; every case remains in the same list and keeps its order.
 *
 * @returns {Array<{ name: string, fail: () => boolean }>} Self-test cases.
 */
function coverageFloorSelfTestCases() {
  return [
    {
      name: 'coverage contract: a browser-owned TSX without a reviewed floor is red',
      fail: () => browserFloorFileProblems(
        { version: 1, files: {} },
        new Map([['src/client/new.tsx', { lane: 'browser' }]]),
        { path: 'floors.json', blocked: {} },
      ).failures.some((error) => error.includes('reviewed browser floors are missing src/client/new.tsx')),
    },
    {
      name: 'coverage contract: a malformed floor value is red',
      fail: () => browserFloorFileProblems(
        { version: 1, files: { 'src/client/new.tsx': { lineCoverage: 101 } } },
        new Map([['src/client/new.tsx', { lane: 'browser' }]]),
        { path: 'floors.json', blocked: {} },
      ).failures.some((error) => error.includes('must be a number in 0..100')),
    },
    {
      name: 'coverage floors: a valid debt entry is green while stale, bad-kind, and missing-reason entries are red',
      fail: () => {
        const floors = { version: 1, files: { 'src/client/a.tsx': { lineCoverage: 90, functionCoverage: 100 } } }
        const fileExists = (path) => path === 'src/client/a.tsx'
        const entry = { file: 'src/client/a.tsx', key: 'lineCoverage', floor: 90, kind: 'host-boundary', scope: 'x', reason: 'y', exitWhen: 'z' }
        const green = debtFileProblems({ debt: { formatVersion: 1, entries: [entry] }, floors, fileExists })
        const stale = debtFileProblems({ debt: { formatVersion: 1, entries: [{ ...entry, floor: 80 }] }, floors, fileExists })
        const badKind = debtFileProblems({ debt: { formatVersion: 1, entries: [{ ...entry, kind: 'test-debt' }] }, floors, fileExists })
        const noReason = debtFileProblems({ debt: { formatVersion: 1, entries: [{ ...entry, reason: ' ' }] }, floors, fileExists })
        return green.length === 0
          && stale.some((problem) => problem.includes('does not match the current 90'))
          && badKind.some((problem) => problem.includes('kind must be one of'))
          && noReason.some((problem) => problem.includes('reason must be a non-empty string'))
      },
    },
  ]
}

/** Negative controls for the workflow `gates:` evidence markers. */
function gateEvidenceSelfTestCases() {
  return [
    {
      name: 'workflow evidence marker with an unknown aggregate is red',
      fail: () => gateEvidenceProblems([{ name: 'source', evidence: ['gates:nowhere'] }])
        .some((problem) => problem.includes('unknown aggregate nowhere')),
    },
    {
      name: 'workflow evidence marker with an unknown gate is red',
      fail: () => gateEvidenceProblems([{ name: 'source', evidence: ['gates:pr/no-such-gate'] }])
        .some((problem) => problem.includes('unknown gate no-such-gate')),
    },
    {
      name: 'workflow evidence accepts a known marker and a prose note',
      fail: () => gateEvidenceProblems([{ name: 'source', evidence: ['gates:pr', 'read the diff as its reviewer'] }]).length === 0
        && gateEvidenceProblems([{ name: 'source', evidence: ['gates:pr/build'] }]).length === 0
        && gateEvidenceProblems([{ name: 'source', evidence: ['gates:heavy/invariant-delta'] }]).length === 1,
    },
  ]
}

/** Negative controls for the aggregate names `docs/testing.md` names. */
function gatesDocSelfTestCases() {
  return [
    {
      name: 'the testing guide names every aggregate and rejects an unknown one',
      fail: () => gatesDocProblems('npm run gates -- pr\nnpm run gates -- heavy\nnpm run gates -- nightly\nnpm run gates -- record\nnpm run gates -- quick\nnpm run gates -- ci-unit\nnpm run gates -- pre-merge\n').length === 0
        && gatesDocProblems('npm run gates -- nowhere').some((problem) => problem.includes('names no declared aggregate'))
        && gatesDocProblems('npm run gates -- pr').some((problem) => problem.includes('aggregate heavy is not named')),
    },
  ]
}

/** Negative controls for the decision-record lifecycle rules. */
function noteErrorsSelfTestCases() {
  return [
    {
      name: 'implemented record without alternatives',
      fail: () => noteErrors(
        '.agents/notes/implemented/architecture/2026-01-01-x.md',
        '# Decision: x\n\nStatus: implemented\nDate: 2026-01-01\nClass: architecture\n\n## Problem\n\np\n\n## Decision\n\nd\n\n## Consequences\n\nc\n\n## Testing\n\n- [A1] x — `source`\n',
        new Set(['source']),
      ).some((error) => error.includes('Alternatives considered')),
    },
    {
      name: 'implemented record keeps a proposal-era heading',
      fail: () => noteErrors(
        '.agents/notes/implemented/architecture/2026-01-01-x.md',
        '# Decision: x\n\nStatus: implemented\nDate: 2026-01-01\nClass: architecture\n\n## Problem\n\np\n\n## Decision\n\nd\n\n## Alternatives considered\n\na\n\n## Consequences\n\nc\n\n## Testing\n\n- [A1] x — `source`\n\n## Acceptance criteria\n\n- [A2] y — `source`\n',
        new Set(['source']),
      ).some((error) => error.includes('proposal-era')),
    },
    {
      name: 'criterion without a declared surface',
      fail: () => noteErrors(
        '.agents/notes/implemented/architecture/2026-01-01-x.md',
        '# Decision: x\n\nStatus: implemented\nDate: 2026-01-01\nClass: architecture\n\n## Problem\n\np\n\n## Decision\n\nd\n\n## Alternatives considered\n\na\n\n## Consequences\n\nc\n\n## Testing\n\n- [A1] no owner here\n',
        new Set(['source']),
      ).some((error) => error.includes('declared surface')),
    },
    {
      name: 'rejected record without a verdict',
      fail: () => noteErrors(
        '.agents/notes/rejected/process/2026-01-01-x.md',
        '# Rejected: x\n\nStatus: rejected\nDate: 2026-01-01\nClass: process\n\n## Problem\n\np\n\n## Proposal\n\nd\n\n## Alternatives considered\n\na\n',
        new Set(['source']),
      ).some((error) => error.includes('Why rejected')),
    },
    {
      name: 'rejected record keeps its frozen body and needs no criterion',
      fail: () => noteErrors(
        '.agents/notes/rejected/process/2026-01-01-x.md',
        '# Rejected: x\n\nStatus: rejected\nDate: 2026-01-01\nClass: process\n\n## Problem\n\np\n\n## Proposal\n\nd\n\n### Acceptance criteria\n\n- [A1] lost — `source`\n\n## Alternatives considered\n\na\n\n## Why rejected\n\nwhy\n',
        new Set(['source']),
      ).length === 0,
    },
  ]
}

/** Negative controls for the export audit's dead/test-only/stale categories. */
function exportAuditSelfTestCases() {
  return [
    {
      name: 'export audit: a dead export is red',
      fail: () => exportAuditCategories(
        [['src/a.ts', 'export function dead() { return 1 }\n']],
        [],
      ).dead.some((entry) => entry.name === 'dead'),
    },
    {
      name: 'export audit: a new test-only export is red while a baselined one stays green',
      fail: () => {
        const sources = [['src/a.ts', 'export function pinned() { return 1 }\nexport function fresh() { return 2 }\n']]
        const tests = [['tests/a.test.mjs', "import { pinned, fresh } from '../src/a.ts'\n"]]
        const problems = exportAuditProblems(
          exportAuditCategories(sources, tests),
          { why: 'self-test', reviewBy: 'self-test', testOnly: ['pinned'] },
        )
        return problems.some((problem) => problem.includes("'fresh'"))
          && !problems.some((problem) => problem.includes("'pinned'"))
      },
    },
    {
      name: 'export audit: a stale baseline entry is red',
      fail: () => exportAuditProblems(
        exportAuditCategories([['src/a.ts', 'export const used = 1\n']], []),
        { why: 'self-test', reviewBy: 'self-test', testOnly: ['gone'] },
      ).some((problem) => problem.includes("'gone'")),
    },
  ]
}

/** Negative controls for the host entry's re-export audit. */
function hostReExportSelfTestCases() {
  return [
    {
      name: 'host re-export: a consumed name is green and an orphan is red',
      fail: () => {
        const sources = [
          ['src/app/apply.ts', "export { kept, orphan } from './config.js'\n"],
          ['src/app/config.ts', 'export const kept = 1\nexport const orphan = 2\n'],
          ['src/index.ts', "import { kept } from './app/apply.js'\n"],
        ]
        const errors = hostReExportErrors(sources, [])
        return errors.some((error) => error.includes("'orphan'"))
          && !errors.some((error) => error.includes("'kept'"))
      },
    },
  ]
}

/** Negative controls for the `tools/*.mjs` ownership rule. */
function toolOwnershipSelfTestCases() {
  return [
    {
      name: 'tools ownership: a pattern or importer claims a tool and an orphan is red',
      fail: () => {
        const tools = [
          ['tools/pattern-tool.mjs', ''],
          ['tools/imported-tool.mjs', ''],
          ['tools/orphan.mjs', ''],
        ]
        const errors = unownedToolErrors(
          tools,
          ['tools/pattern-tool.mjs'],
          [['tests/a.test.mjs', "import '../tools/imported-tool.mjs'\n"]],
        )
        return errors.length === 1 && errors[0].includes('tools/orphan.mjs')
      },
    },
  ]
}

/** Negative controls for the stale-name rule. */
function staleNameSelfTestCases() {
  return [
    {
      name: 'stale name: a removed tool name is red',
      fail: () => staleNameErrors([['src/a.ts', "export const label = 'cowork_probe'\n"]]).length > 0,
    },
    {
      name: 'stale name: a current tool name is green',
      fail: () => staleNameErrors([['src/a.ts', "export const label = 'cowork_project_init'\n"]]).length === 0,
    },
    {
      name: 'stale name: an explicit removal note is green',
      fail: () => staleNameErrors([['README.md', '- `cowork-thread` 已删除，改用 `cowork-topic`。\n']]).length === 0,
    },
  ]
}

/** The index pointer rule still rejects a home the index does not name. */
function pointerSelfTestCases() {
  return [
    { name: 'index pointer: an unrelated link is red', fail: () => !hasIndexPointer('[Other](glossary.md)', 'docs/plan/README.md') },
    { name: 'index pointer: a link to the wrong file is red', fail: () => !hasIndexPointer('[Version](plan/PLAN.md)', 'docs/plan/README.md') },
  ]
}

/** The index pointer rule accepts a literal home and a link resolved from docs/. */
function pointerAcceptanceSelfTest() {
  const accepted = [
    ['a literal home', '`docs/plan/README.md`', 'docs/plan/README.md'],
    ['a resolved relative link', '[Version](plan/README.md)', 'docs/plan/README.md'],
    ['a resolved directory link', '[Subsystems](subsystems/README.md)', 'docs/subsystems/'],
  ]
  let failed = 0
  for (const [label, text, token] of accepted) {
    if (!hasIndexPointer(text, token)) {
      console.error(`self-test failed: index pointer rejected ${label}`)
      failed += 1
    }
  }
  if (failed === 0) console.log('PASS index-pointer: literal and resolved homes accepted')
  return failed === 0
}

function projectSelfTest() {
  const cases = [
    ...e2eSelfTestCases(),
    ...releaseEvidenceSelfTestCases(),
    ...coverageFloorSelfTestCases(),
    ...gateEvidenceSelfTestCases(),
    ...gatesDocSelfTestCases(),
    ...noteErrorsSelfTestCases(),
    ...exportAuditSelfTestCases(),
    ...hostReExportSelfTestCases(),
    ...toolOwnershipSelfTestCases(),
    ...staleNameSelfTestCases(),
    ...uiStyleSelfTestCases(),
    ...pointerSelfTestCases(),
  ]
  const casesOk = runProjectSelfTestCases(cases)
  const pointerOk = pointerAcceptanceSelfTest()
  return casesOk && pointerOk
}

/** Run the project-rule cases plus the hygiene controls, reporting every red miss. */
function runProjectSelfTestCases(cases) {
  let failed = 0
  for (const testCase of cases) {
    if (!testCase.fail()) {
      console.error(`self-test failed: project rule "${testCase.name}" did not go red`)
      failed += 1
    }
  }
  failed += hygieneSelfTestFailures()
  if (failed > 0) return false
  console.log(`PASS project-rules: ${cases.length + HYGIENE_RULES.length * 2} negative controls`)
  return true
}

/** Every hygiene rule must reject its sample and accept clean source. */
function hygieneSelfTestFailures() {
  let failed = 0
  for (const rule of HYGIENE_RULES) {
    const rel = `${rule.root}/self-test${rule.extensions[0]}`
    if (hygieneRuleErrors(rule, rel, `${rule.sample}\n`).length === 0) {
      console.error(`self-test failed: hygiene rule "${rule.id}" did not go red`)
      failed += 1
    }
    if (hygieneRuleErrors(rule, rel, 'export const clean = 1\n').length !== 0) {
      console.error(`self-test failed: hygiene rule "${rule.id}" flagged clean source`)
      failed += 1
    }
  }
  return failed
}

function usage() {
  console.log(`Usage:
  node tools/check-invariants.mjs
  node tools/check-invariants.mjs --self-test
  node tools/check-invariants.mjs --list
  node tools/check-invariants.mjs --print-export-audit
  node tools/check-invariants.mjs --changed BASE [--worktree-only]`)
}

/** The boolean flags `parseArgs` accepts, each mapped to its setter. */
const FLAG_ACTIONS = new Map([
  ['--self-test', (args) => { args.selfTest = true }],
  ['--list', (args) => { args.list = true }],
  ['--print-export-audit', (args) => { args.printExportAudit = true }],
  ['--worktree-only', (args) => { args.worktreeOnly = true }],
  ['--help', (args) => { args.help = true }],
  ['-h', (args) => { args.help = true }],
])

function parseArgs(argv) {
  const args = { selfTest: false, list: false, printExportAudit: false, changed: null, worktreeOnly: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    i = applyArgument(argv[i], argv, i, args)
  }
  if (args.worktreeOnly && !args.changed) throw new Error('--worktree-only requires --changed BASE')
  return args
}

/** Apply one argument to the parsed state, returning the next index to visit. */
function applyArgument(value, argv, i, args) {
  const action = FLAG_ACTIONS.get(value)
  if (action !== undefined) {
    action(args)
    return i
  }
  if (value === '--changed') return applyChanged(argv, i, args)
  throw new Error(`unknown argument: ${value}`)
}

/** Read the `--changed` base revision, consuming it from the argument list. */
function applyChanged(argv, i, args) {
  args.changed = argv[i + 1]
  if (!args.changed) throw new Error('--changed requires a base revision')
  return i + 1
}

let args
try {
  args = parseArgs(process.argv.slice(2))
} catch (error) {
  console.error(`check-invariants: ${error.message}`)
  usage()
  process.exit(2)
}

if (args.help) {
  usage()
  process.exit(0)
}

if (args.printExportAudit) {
  const report = exportAuditCategories(
    iterFiles(root, ['src/**']).filter(([rel]) => /\.(ts|tsx)$/.test(rel)),
    iterFiles(root, ['tests/**']).filter(([rel]) => rel.endsWith('.mjs')),
  )
  console.log(JSON.stringify({
    dead: report.dead.map((entry) => entry.name),
    testOnly: report.testOnly.map((entry) => entry.name),
    overExported: report.overExported.map((entry) => entry.name),
  }, null, 2))
  process.exit(0)
}

if (args.selfTest) {
  const engineOk = engineSelfTest()
  const projectOk = projectSelfTest()
  process.exit(engineOk && projectOk ? 0 : 1)
}

let config
try {
  config = loadConfig(configPath)
} catch (error) {
  console.error(`check-invariants: ${error.message}`)
  process.exit(2)
}

let checks = config.checks
if (args.changed) {
  try {
    const paths = changedPaths(root, args.changed, args.worktreeOnly)
    checks = selectChecks(config, paths)
    console.log(`check-invariants: ${paths.length} changed path(s); ${checks.length} of ${config.checks.length} declared check(s) read them`)
  } catch (error) {
    console.error(`check-invariants: ${error.message}`)
    process.exit(2)
  }
}

if (args.list) {
  listChecks(checks)
  process.exit(0)
}

let violations = 0
for (const [id, problems] of runChecks(root, checks)) {
  if (problems.length === 0) {
    console.log(`PASS ${id}`)
    continue
  }
  console.log(`FAIL ${id}`)
  for (const problem of problems) console.log(`  ${problem}`)
  violations += problems.length
}

const styleGuard = styleGuardProblems(root)
if (styleGuard.problems.length > 0) {
  console.log('FAIL client-style-guard')
  for (const problem of styleGuard.problems) console.log(`  ${problem}`)
  violations += styleGuard.problems.length
} else {
  console.log(`PASS client-style-guard (${describeScope(styleGuard.report)}; baseline ${styleGuard.baseline?.entries?.length ?? 0} entries)`)
}

const hygiene = hygieneErrors()
if (hygiene.length > 0) {
  console.log('FAIL source-hygiene')
  for (const error of hygiene) console.log(`  ${error}`)
  violations += hygiene.length
} else {
  console.log('PASS source-hygiene')
}

if (!args.changed) {
  const projectErrors = projectRuleErrors(config)
  if (projectErrors.length > 0) {
    console.log('FAIL project-rules')
    for (const error of projectErrors) console.log(`  ${error}`)
    violations += projectErrors.length
  } else {
    console.log('PASS project-rules')
  }
  const catalogErrors = await e2eErrors()
  if (catalogErrors.length > 0) {
    console.log('FAIL e2e-catalog')
    for (const error of catalogErrors) console.log(`  ${error}`)
    violations += catalogErrors.length
  } else {
    console.log('PASS e2e-catalog')
  }
  const evidenceContract = evidenceErrors(JSON.parse(read('package.json')))
  if (evidenceContract.length > 0) {
    console.log('FAIL release-evidence')
    for (const error of evidenceContract) console.log(`  ${error}`)
    violations += evidenceContract.length
  } else {
    console.log('PASS release-evidence')
  }
  const coverageContractErrors = coverageContractProblems(root)
  if (coverageContractErrors.length > 0) {
    console.log('FAIL coverage-contract')
    for (const error of coverageContractErrors) console.log(`  ${error}`)
    violations += coverageContractErrors.length
  } else {
    console.log('PASS coverage-contract')
  }
}

if (violations > 0) {
  console.error(`check-invariants: ${violations} violation(s)`)
  process.exit(1)
}
console.log('check-invariants: ok')
