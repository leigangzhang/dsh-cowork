/**
 * The `architecture-map` and `index-coverage` gates: the entry maps and
 * directory indexes must keep up with the directories and files they describe.
 *
 * `architecture-map` requires docs/architecture.md to mention every top-level
 * directory under src/ and every domain directory under src/domains/. A
 * directory may be exempted only with a written reason, and a stale exemption
 * is red.
 *
 * `index-coverage` checks the eight directory indexes: every local link and
 * repo path written in them exists; every file under tools/ or scripts/ that
 * package scripts, workflows, or other tools/scripts files reference appears in
 * its index; every guard test appears in tests/guards/README.md; and each of
 * the four src Source maps covers every non-test .ts file in its directory.
 */

import { posix } from 'node:path'

/** The maintained directory indexes. */
export const INDEX_READMES = Object.freeze([
  'tools/README.md',
  'scripts/README.md',
  'tests/guards/README.md',
  'src/domains/plan/README.md',
  'src/domains/document/README.md',
  'src/store/README.md',
  'src/platform/README.md',
  '.agents/skills/dispatcher-sessions/assets/README.md',
])

/** The indexes that carry a `## Source map` table. */
export const SOURCE_MAP_READMES = Object.freeze([
  'src/domains/plan/README.md',
  'src/domains/document/README.md',
  'src/store/README.md',
  'src/platform/README.md',
])

/** Skills whose presence is part of the repository contract, not just catalog entries. */
export const REQUIRED_SKILL_NAMES = Object.freeze([
  'code-review',
  'find-simplifications',
  'pr-description',
  'pre-push-checks',
  'prose-standard',
  'trim-cot-leakage',
  'write-docs',
])

/**
 * Report required contract skill directories missing from the live skills tree.
 *
 * @param {string[]} skillNames Directory names currently present under `.agents/skills`.
 * @param {readonly string[]} [required] Required skill names.
 * @returns {string[]} One problem per missing required skill.
 */
export function requiredSkillProblems(skillNames, required = REQUIRED_SKILL_NAMES) {
  return required
    .filter((name) => !skillNames.includes(name))
    .map((name) => `.agents/skills/${name} is missing (required skill)`)
}

/** Skill-local scripts that must all be registered in their index. */
const REQUIRED_SKILL_SCRIPTS = '.agents/skills/dispatcher-sessions/scripts/'

/** Directories the architecture map may omit, each with its reason. */
export const ARCHITECTURE_EXEMPTIONS = Object.freeze([
  { path: 'src/dev', reason: 'developer-only panel probe, not a product layer' },
])

/** A local Markdown link or image, capturing its target. */
const LOCAL_LINK = /!?\[[^\]]*\]\(([^)]+)\)/gu

/** An inline code span. */
const CODE_SPAN = /`([^`]+)`/gu

/** Repo-path-shaped inline code this gate checks for existence. */
const CODE_PATH = /^(?:\.{1,2}\/)?(?:docs|src|tools|scripts|tests|\.agents|\.github)\/[A-Za-z0-9_.\-/]+$/u

/**
 * Problems in the architecture map against the live source directories.
 *
 * @param {object} input Architecture input.
 * @param {string} input.text The docs/architecture.md text.
 * @param {string[]} input.topLevelDirs Directories under src/, repo-relative.
 * @param {string[]} input.domainDirs Directories under src/domains/, repo-relative.
 * @param {Array<{path: string, reason: string}>} [input.exemptions] Written exemptions.
 * @returns {string[]} One problem per omitted or stale directory, or malformed exemption.
 */
export function architectureMapProblems({
  text,
  topLevelDirs,
  domainDirs,
  exemptions = ARCHITECTURE_EXEMPTIONS,
}) {
  const problems = []
  const known = new Set([...topLevelDirs, ...domainDirs])
  const exempt = new Set()
  for (const entry of exemptions) {
    const problem = exemptionProblem(entry, known)
    if (problem !== null) problems.push(problem)
    else exempt.add(entry.path)
  }
  for (const path of [...topLevelDirs, ...domainDirs]) {
    if (!exempt.has(path) && !text.includes(`${path}/`)) {
      problems.push(`architecture-map: docs/architecture.md does not mention ${path}/`)
    }
  }
  return problems
}

/** One malformed or stale exemption, or null when it is valid. */
function exemptionProblem(entry, known) {
  if (typeof entry?.path !== 'string' || entry.path.trim() === ''
    || typeof entry?.reason !== 'string' || entry.reason.trim() === '') {
    return 'architecture-map: every exemption needs a path and a reason'
  }
  if (!known.has(entry.path)) return `architecture-map: stale exemption ${entry.path}; no such source directory`
  return null
}

/**
 * Problems in the skills index: every skill directory is linked from the
 * skills README, and every skill link resolves to an existing directory.
 *
 * @param {object} input Skill catalog input.
 * @param {string[]} input.skillNames Skill directory names under `.agents/skills/`.
 * @param {string} input.readmeText The `.agents/skills/README.md` text.
 * @param {(path: string) => boolean} input.exists Directory probe for repo-relative paths.
 * @param {string} [input.readmePath] Repo-relative skills README path.
 * @returns {string[]} One problem per missing or dangling skill link.
 */
export function skillCatalogProblems({
  skillNames,
  readmeText,
  exists,
  readmePath = '.agents/skills/README.md',
}) {
  const directories = new Set(skillNames)
  const linked = linkedSkillNames(readmeText, readmePath)
  const problems = []
  for (const name of [...directories].sort()) {
    if (!linked.has(name)) problems.push(`${readmePath}: missing link to skill directory ${name}`)
  }
  for (const name of [...linked].sort()) {
    if (!exists(`.agents/skills/${name}`)) problems.push(`${readmePath}: links missing skill directory ${name}`)
  }
  return problems
}

/** Skill directory names linked by the skills README. */
function linkedSkillNames(readmeText, readmePath) {
  const names = new Set()
  const root = posix.dirname(readmePath)
  for (const match of readmeText.matchAll(LOCAL_LINK)) {
    const target = localTarget(match[1])
    if (target === null) continue
    const name = skillNameFromTarget(posix.normalize(posix.join(root, target)), root)
    if (name !== null) names.add(name)
  }
  return names
}

/** The skill directory a local link targets, or null when it is not a skill link. */
function skillNameFromTarget(resolved, root) {
  const relative = posix.relative(root, resolved)
  if (relative === '' || relative.startsWith('..') || relative.startsWith('/')) return null
  const parts = relative.split('/')
  if (parts.length === 2 && parts[1] === 'SKILL.md') return parts[0]
  if (parts.length === 1 && !parts[0].includes('.')) return parts[0]
  return null
}

/**
 * Problems in the eight directory indexes and the files they cover.
 *
 * @param {object} input Index input.
 * @param {Array<{path: string, text: string}>} input.readmes Index texts.
 * @param {(path: string) => boolean} input.exists Repository path probe.
 * @param {Record<string, string>} [input.packageScripts] package.json scripts.
 * @param {Array<{path: string, text: string}>} [input.workflowTexts] Workflow texts.
 * @param {Array<{path: string, text: string}>} [input.indexSources] tools/ and scripts/ non-Markdown files.
 * @param {string[]} [input.guardTests] Repo-relative tests/guards/*.test.mjs paths.
 * @param {Record<string, string[]>} [input.sourceFiles] Directory to repo-relative .ts paths.
 * @returns {string[]} One problem per missing path, unregistered file, or uncovered source.
 */
export function indexCoverageProblems(input) {
  const {
    readmes,
    exists,
    packageScripts = {},
    workflowTexts = [],
    indexSources = [],
    guardTests = [],
    sourceFiles = {},
  } = input
  const byPath = new Map(readmes.map((readme) => [readme.path, readme]))
  const problems = missingIndexProblems(byPath)
  for (const readme of readmes) problems.push(...indexPathProblems(readme, exists))
  problems.push(...referencedIndexProblems({ byPath, packageScripts, workflowTexts, indexSources }))
  problems.push(...guardIndexProblems(byPath, guardTests))
  problems.push(...sourceMapIndexProblems(byPath, sourceFiles))
  return problems
}

/** Problems for any maintained index that is absent from the input. */
function missingIndexProblems(byPath) {
  return INDEX_READMES
    .filter((path) => !byPath.has(path))
    .map((path) => `index-coverage: missing index ${path}`)
}

/** Problems for referenced tools/scripts files missing from their index. */
function referencedIndexProblems({ byPath, packageScripts, workflowTexts, indexSources }) {
  const problems = []
  const referenced = referencedFiles({ packageScripts, workflowTexts, sources: indexSources })
  for (const file of referenced) {
    const owner = indexOwner(file)
    if (owner === null) continue
    const readme = byPath.get(owner)
    if (readme === undefined || !mentionsFile(readme.text, posix.dirname(owner), file)) {
      problems.push(`index-coverage: ${owner} does not list referenced file ${file}`)
    }
  }
  return problems
}

/** The index that owns a tools/, scripts/, or skill-scripts path, or null for other paths. */
function indexOwner(file) {
  if (file.startsWith('tools/')) return 'tools/README.md'
  if (file.startsWith('scripts/')) return 'scripts/README.md'
  if (file.startsWith(REQUIRED_SKILL_SCRIPTS)) return '.agents/skills/dispatcher-sessions/assets/README.md'
  return null
}

/** Problems for guard tests missing from their index. */
function guardIndexProblems(byPath, guardTests) {
  const readme = byPath.get('tests/guards/README.md')
  const problems = []
  for (const testPath of [...guardTests].sort()) {
    if (readme === undefined || !mentionsFile(readme.text, 'tests/guards', testPath)) {
      problems.push(`index-coverage: tests/guards/README.md does not list guard test ${testPath}`)
    }
  }
  return problems
}

/** Problems from every Source map against its directory's source files. */
function sourceMapIndexProblems(byPath, sourceFiles) {
  const problems = []
  for (const readmePath of SOURCE_MAP_READMES) {
    const readme = byPath.get(readmePath)
    if (readme === undefined) continue
    const dir = posix.dirname(readmePath)
    problems.push(...sourceMapProblems(readme, directorySources(sourceFiles, dir)))
  }
  return problems
}

/** Non-test .ts files directly under one directory. */
function directorySources(sourceFiles, dir) {
  return (sourceFiles[dir] ?? []).filter((rel) => posix.dirname(rel) === dir
    && rel.endsWith('.ts') && !rel.endsWith('.test.ts'))
}

/**
 * Files under tools/ or scripts/ that a package script, a workflow, or another
 * tools/scripts file references by literal path or relative import.
 *
 * @param {object} input Reference input.
 * @param {Record<string, string>} input.packageScripts package.json scripts.
 * @param {Array<{path: string, text: string}>} input.workflowTexts Workflow texts.
 * @param {Array<{path: string, text: string}>} input.sources tools/ and scripts/ non-Markdown files.
 * @returns {string[]} Referenced repo-relative file paths.
 */
function referencedFiles({ packageScripts, workflowTexts, sources }) {
  const candidates = sources.map((source) => source.path)
  const candidateSet = new Set(candidates)
  const referenced = new Set(candidates.filter((path) => path.startsWith(REQUIRED_SKILL_SCRIPTS)
    || literalReference({ path, packageScripts, workflowTexts, sources })))
  for (const source of sources) {
    for (const target of relativeImportTargets(source, candidateSet)) {
      if (target !== source.path) referenced.add(target)
    }
  }
  return [...referenced].sort()
}

/** Whether package scripts, workflows, or other sources name a path literally. */
function literalReference({ path, packageScripts, workflowTexts, sources }) {
  const scriptValues = Object.values(packageScripts).filter((value) => typeof value === 'string')
  if (scriptValues.some((value) => value.includes(path))) return true
  if (workflowTexts.some((workflow) => workflow.text.includes(path))) return true
  return sources.some((source) => source.path !== path && source.text.includes(path))
}

/**
 * Repo paths reached by relative imports in one source file.
 *
 * @param {{path: string, text: string}} source Source file.
 * @param {Set<string>} candidateSet Known candidate file paths.
 * @returns {string[]} Resolved candidate paths.
 */
function relativeImportTargets(source, candidateSet) {
  const targets = new Set()
  const patterns = [
    /(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/gu,
    /import\s+['"](\.{1,2}\/[^'"]+)['"]/gu,
  ]
  for (const pattern of patterns) {
    for (const match of source.text.matchAll(pattern)) {
      const base = posix.normalize(posix.join(posix.dirname(source.path), match[1]))
      const guesses = [base]
      if (base.endsWith('.js')) guesses.push(`${base.slice(0, -3)}.mjs`)
      guesses.push(`${base}.mjs`, `${base}.js`, `${base}.json`, `${base}.sh`, `${base}/index.mjs`)
      for (const guess of guesses) {
        if (candidateSet.has(guess)) targets.add(guess)
      }
    }
  }
  return [...targets]
}

/** Problems from every local link and repo path written in one index. */
function indexPathProblems(readme, exists) {
  const problems = []
  const dir = posix.dirname(readme.path)
  for (const match of readme.text.matchAll(LOCAL_LINK)) {
    const target = localTarget(match[1])
    if (target === null) continue
    const resolved = posix.normalize(posix.join(dir, target))
    checkPath(readme.path, resolved, 'links', exists, problems)
  }
  for (const match of readme.text.matchAll(CODE_SPAN)) {
    const token = match[1].trim()
    if (!CODE_PATH.test(token)) continue
    const resolved = token.startsWith('./') || token.startsWith('../')
      ? posix.normalize(posix.join(dir, token))
      : posix.normalize(token)
    checkPath(readme.path, resolved, 'names', exists, problems)
  }
  return problems
}

/** Record one missing or escaping repo path. */
function checkPath(readmePath, resolved, verb, exists, problems) {
  if (resolved === '..' || resolved.startsWith('../') || resolved.startsWith('/')) {
    problems.push(`${readmePath}: ${verb} a path outside the repository (${resolved})`)
    return
  }
  const clean = resolved.replace(/\/+$/u, '')
  if (clean === '' || clean === '.') return
  if (!exists(clean)) problems.push(`${readmePath}: ${verb} missing path ${clean}`)
}

/**
 * The repo-relative target of one Markdown link, or null for an external,
 * anchor-only, or absolute target.
 *
 * @param {string} raw Raw link target.
 * @returns {string|null} Path without anchor or query, or null when not local.
 */
function localTarget(raw) {
  const trimmed = raw.trim().replace(/^<|>$/gu, '').split(/\s+/u)[0] ?? ''
  const path = trimmed.split('#')[0].split('?')[0]
  if (path === '' || path.startsWith('/') || /^[a-z][a-z0-9+.-]*:/iu.test(path)) return null
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

/** Whether one index text lists a file by repo path or path relative to the index. */
function mentionsFile(text, dir, filePath) {
  const relative = posix.relative(dir, filePath)
  return hasToken(text, filePath) || hasToken(text, relative)
}

/** Whether a path token appears with path boundaries in the text. */
function hasToken(text, token) {
  if (token === '') return false
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return new RegExp(`(^|[^A-Za-z0-9_.-])${escaped}(?=$|[^A-Za-z0-9_.-])`, 'u').test(text)
}

/** Problems from one index's Source map against the directory's .ts files. */
function sourceMapProblems(readme, files) {
  const entries = sourceMapEntries(readme.text)
  if (entries === null) return [`${readme.path}: missing ## Source map section`]
  const problems = []
  for (const file of [...files].sort()) {
    if (!entries.has(posix.basename(file))) {
      problems.push(`${readme.path}: Source map does not cover ${file}`)
    }
  }
  return problems
}

/** File names listed in a `## Source map` table, or null when the section is absent. */
function sourceMapEntries(text) {
  const lines = sourceMapSection(text)
  if (lines === null) return null
  const entries = new Set()
  for (const line of lines) {
    const cell = sourceMapFirstCell(line)
    if (cell === null) continue
    for (const name of cellLinkTargets(cell)) entries.add(name)
  }
  return entries
}

/** The lines after the `## Source map` heading, or null when it is absent. */
function sourceMapSection(text) {
  const lines = text.split('\n')
  const start = lines.findIndex((line) => line === '## Source map')
  if (start < 0) return null
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => line.startsWith('## '))
  return end < 0 ? rest : rest.slice(0, end)
}

/** The first table cell of a Source map row, or null for non-rows and headers. */
function sourceMapFirstCell(line) {
  if (!line.trim().startsWith('|')) return null
  const cell = (line.split('|')[1] ?? '').trim()
  if (cell === '' || /^-+:?$|^:-+:?$/u.test(cell) || /^file$/iu.test(cell)) return null
  return cell
}

/** File basenames linked or coded in one Source map cell. */
function cellLinkTargets(cell) {
  const names = []
  for (const match of cell.matchAll(/\[[^\]]*\]\(([^)]+)\)/gu)) {
    const target = localTarget(match[1])
    if (target !== null) names.push(posix.basename(target.replace(/\/+$/u, '')))
  }
  for (const match of cell.matchAll(/`([^`]+)`/gu)) {
    const token = match[1].trim()
    if (token !== '' && !/\s/u.test(token)) names.push(posix.basename(token))
  }
  return names
}
