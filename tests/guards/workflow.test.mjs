import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, resolve, dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const read = (rel) => readFileSync(resolve(root, rel), 'utf8')
const { MODES } = await import('../../tools/gates/modes.mjs')
const { implementedNotePathErrors, noteErrors, noteFilePaths, notePathErrors, noteTreeErrors, noteTreeRootErrors } = await import('../../tools/note-errors.mjs')
const { MAX_FILE_BYTES, checkForbiddenRegex, checkLinkTarget, checkSkillTrigger } = await import('../../tools/doc-gate-engine.mjs')
const { invariantCatalogProblems } = await import('../../tools/invariant-catalog.mjs')
const { REQUIRED_SKILL_NAMES, requiredSkillProblems, skillCatalogProblems } = await import('../../tools/index-coverage.mjs')
const { syntheticInvariantContract } = await import('../../tools/invariant-catalog-selftest.mjs')
const {
  archiveBaseRef,
  archiveContentHash,
  extendArchiveManifest,
  parseArchiveManifest,
  renderArchiveManifest,
  validateArchiveManifestExtension,
  verifyArchivedNotes,
} = await import('../../tools/archived-notes.mjs')
function patternMatches(pattern, rel) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`).test(rel)
}

function sectionBodyLines(doc, heading) {
  const lines = doc.split('\n')
  const start = lines.findIndex((l) => l.trim() === heading)
  if (start < 0) return null
  const body = []
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s/.test(lines[i])) break
    body.push(lines[i])
  }
  return body
}

function sectionHasBody(doc, heading) {
  const body = sectionBodyLines(doc, heading)
  return body !== null && body.some((line) => line.trim() !== '')
}

function isNonEmptyText(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function isNonEmptyArray(value) {
  return Array.isArray(value) && value.length > 0
}

function assertWorkflowShape(workflow) {
  assert.equal(workflow.version, 1)
  assert.ok(isNonEmptyArray(workflow.surfaces))
  assert.ok(isNonEmptyArray(workflow.checks), 'workflow must declare document checks')
}

function assertSurfaceShape(surface) {
  assert.ok(isNonEmptyArray(surface.patterns), `${surface.name} needs patterns`)
  assert.ok(isNonEmptyArray(surface.evidence), `${surface.name} needs evidence`)
  assert.ok(surface.evidence.every(isNonEmptyText), `${surface.name} has an empty evidence entry`)
  assert.ok(isNonEmptyText(surface.why), `${surface.name} needs why`)
}

function assertSurface(surface, names) {
  assert.ok(surface.name, 'surface must have a name')
  assert.ok(!names.has(surface.name), `duplicate surface name: ${surface.name}`)
  names.add(surface.name)
  assertSurfaceShape(surface)
}

function assertUniqueSurfaces(surfaces) {
  const names = new Set()
  for (const surface of surfaces) assertSurface(surface, names)
  assert.ok(names.has('agent-skills'), 'workflow must declare the agent-skills surface')
}

function assertCheck(check, ids) {
  assert.ok(check.id, 'document check must have an id')
  assert.ok(!ids.has(check.id), `duplicate document check id: ${check.id}`)
  ids.add(check.id)
  assert.ok(check.kind, `${check.id} needs a kind`)
  assert.ok(isNonEmptyArray(check.patterns), `${check.id} needs patterns`)
}

function assertDocumentChecks(checks) {
  const ids = new Set()
  for (const check of checks) assertCheck(check, ids)
  for (const id of ['markdown-links', 'doc-index-reachability', 'kind-manifest', 'markdown-size']) {
    assert.ok(ids.has(id), `workflow missing document check: ${id}`)
  }
}

function assertKinds(kinds) {
  assert.ok(isNonEmptyArray(kinds.kinds), 'tools/kinds.json needs a non-empty kinds list')
  assert.ok(isNonEmptyArray(kinds.assignments), 'tools/kinds.json needs assignments')
}

function assertPackageScripts(pkg) {
  for (const script of ['test', 'test:browser', 'test:unit', 'test:host-smoke', 'coverage:gaps', 'dev:clean-check', 'dev:change-scope', 'check:typescript', 'build']) {
    assert.equal(typeof pkg.scripts?.[script], 'string', `package.json is missing script ${script}`)
  }
}

function declaredSurface(workflow, name) {
  const surface = workflow.surfaces.find((entry) => entry.name === name)
  assert.ok(surface, `workflow must declare the ${name} surface`)
  return surface
}

function assertSourceSurface(workflow) {
  const source = declaredSurface(workflow, 'source')
  assert.deepEqual(source.evidence, ['gates:pr'], 'source evidence is the pr aggregate marker')
  assert.ok(source.patterns.includes('.agents/skills/dispatcher-sessions/scripts/**'), 'source surface must cover dispatcher-session scripts')
  for (const gate of ['test-unit', 'check-typescript', 'build', 'test-host-smoke']) {
    assert.ok(MODES.pr.includes(gate), `the pr aggregate is missing source gate ${gate}`)
  }
}

function assertBrowserSurface(workflow) {
  const browser = declaredSurface(workflow, 'browser')
  assert.equal(browser.mode, 'blocking', 'the browser lane blocks through the layered gate')
  assert.ok(browser.patterns.includes('src/client/**/*.tsx'), 'the browser surface must own TSX')
  assert.deepEqual(browser.evidence, ['gates:pr', 'gates:heavy/coverage-gaps', 'gates:heavy/test-visual'], 'browser evidence names the aggregates that run its gates')
  for (const gate of ['test-browser', 'coverage-layered', 'build']) {
    assert.ok(MODES.pr.includes(gate), `the pr aggregate is missing browser gate ${gate}`)
  }
  assert.ok(MODES.heavy.includes('coverage-gaps'), 'the heavy aggregate is missing the gap report')
  assert.ok(MODES.heavy.includes('test-visual'), 'the heavy aggregate is missing the visual lane')
  assert.ok(browser.patterns.includes('tools/coverage-gaps.mjs'), 'the browser surface must own the gap report tool')
  assert.ok(existsSync(resolve(root, 'tools/coverage-browser-floors.json')), 'a blocking browser surface needs reviewed per-file floors')
}

function assertLockfile(pkg) {
  const lock = JSON.parse(read('package-lock.json'))
  assert.equal(lock.packages?.['']?.devDependencies?.playwright, pkg.devDependencies.playwright, 'lockfile must pin the Playwright manifest version')
  assert.equal(lock.packages?.['node_modules/playwright']?.version, pkg.devDependencies.playwright, 'lockfile must contain the Playwright install')
  const resolved = Object.values(lock.packages ?? {})
    .map(entry => entry?.resolved)
    .filter(url => typeof url === 'string')
  assert.ok(resolved.length > 0, 'lockfile must contain resolved tarball URLs')
  for (const url of resolved) {
    assert.ok(url.startsWith('https://registry.npmjs.org/'), `lockfile resolved outside the official registry: ${url}`)
  }
}

function assertPackagingSurface(workflow) {
  const packaging = declaredSurface(workflow, 'packaging')
  assert.deepEqual(packaging.evidence, ['gates:pr'], 'packaging evidence is the pr aggregate marker')
  for (const gate of ['check-repo-rules', 'test-unit', 'check-typescript', 'build', 'test-host-smoke']) {
    assert.ok(MODES.pr.includes(gate), `the pr aggregate is missing packaging gate ${gate}`)
  }
  assert.ok(packaging.patterns.includes('cordis.patch.yml'), 'packaging must own the bundle patch')
  assert.equal(packaging.patterns.includes('lib/**'), false, 'lib is local build output, not a tracked packaging input')
}

function assertTestingGuide(testing) {
  for (const mode of Object.keys(MODES)) {
    assert.ok(testing.includes(`npm run gates -- ${mode}`), `docs/testing.md is missing aggregate ${mode}`)
  }
  assert.ok(!/npm run coverage:layered -- --base <verified-base>\n/.test(testing), 'docs/testing.md must not copy the lane command table')
}

test('tools/workflow.json declares unique surfaces with non-empty evidence', () => {
  const workflow = JSON.parse(read('tools/workflow.json'))
  assertWorkflowShape(workflow)
  assertUniqueSurfaces(workflow.surfaces)
  assertDocumentChecks(workflow.checks)
  assertKinds(JSON.parse(read('tools/kinds.json')))
})

test('pr-description owns the PR structure and no separate template exists', () => {
  const skill = read('.agents/skills/pr-description/SKILL.md')
  for (const heading of ['## Motivation', '## Changes', '## Testing', '## Evidence', '## AI usage']) {
    assert.ok(skill.includes(`${heading}\n`), `pr-description is missing ${heading}`)
  }
  for (const token of [
    'which steps AI performed',
    'which steps the human performed',
    'which conclusions no one verified',
    'Do not include percentages, scores, grades, or badges',
  ]) {
    assert.ok(skill.includes(token), `pr-description is missing "${token}"`)
  }
  assert.match(skill, /### Not run/)
  assert.match(skill, /npm run dev:change-scope -- --base/)
  assert.equal(existsSync(resolve(root, '.github/pull_request_template.md')), false, 'the PR template must live in the skill, not a separate file')
})

test('executable test lanes are wired to scripts, workflow evidence, and the testing guide', () => {
  const pkg = JSON.parse(read('package.json'))
  const workflow = JSON.parse(read('tools/workflow.json'))
  const testing = read('docs/testing.md')
  assertPackageScripts(pkg)
  assertSourceSurface(workflow)
  assertBrowserSurface(workflow)
  assertLockfile(pkg)
  assertPackagingSurface(workflow)
  assertTestingGuide(testing)
})

test('AGENTS.md keeps the context budget and the required pointers', () => {
  const agents = read('AGENTS.md')
  const workflow = JSON.parse(read('tools/workflow.json'))
  const budget = workflow.checks.find((check) => check.id === 'context-budget')?.maxLines
  assert.equal(budget, 120, 'context-budget must match the reference ceiling')
  assert.ok(agents.split('\n').length <= budget, `AGENTS.md exceeds ${budget} lines`)
  for (const token of ['## Read first', '## Commands', 'docs/plan/', 'tools/workflow.json']) {
    assert.ok(agents.includes(token), `AGENTS.md missing ${token}`)
  }
})

test('directory rule budgets cap .github/AGENTS.md at 120 lines and keep the other files at 600 words', () => {
  const workflow = JSON.parse(read('tools/workflow.json'))
  const budgets = workflow.checks.filter((check) => check.kind === 'budget')
  const github = budgets.find((check) => check.patterns.includes('.github/AGENTS.md'))
  assert.deepEqual(github.patterns, ['.github/AGENTS.md'])
  assert.equal(github.maxLines, 120)
  assert.equal(github.maxWords, undefined)
  const directory = budgets.find((check) => check.patterns.includes('src/AGENTS.md'))
  assert.deepEqual(directory.patterns, ['src/AGENTS.md', 'tests/AGENTS.md'])
  assert.equal(directory.maxWords, 600)
  assert.equal(directory.maxLines, undefined)
  const githubRules = read('.github/AGENTS.md')
  const lines = (githubRules.match(/\n/g) ?? []).length + (githubRules.endsWith('\n') ? 0 : 1)
  assert.ok(lines <= github.maxLines, `.github/AGENTS.md exceeds ${github.maxLines} lines`)
})

test('decision templates carry non-empty lifecycle sections', () => {
  const proposed = read('.agents/notes/proposed/TEMPLATE.md')
  const implemented = read('.agents/notes/implemented/TEMPLATE.md')
  for (const heading of ['## Problem', '## Proposal', '## Alternatives considered', '## Acceptance criteria']) {
    assert.ok(sectionHasBody(proposed, heading), `proposed TEMPLATE ${heading} is empty`)
  }
  for (const heading of ['## Problem', '## Decision', '## Alternatives considered', '## Consequences', '## Testing']) {
    assert.ok(sectionHasBody(implemented, heading), `implemented TEMPLATE ${heading} is empty`)
  }
})

test('note templates use the lifecycle header', () => {
  const proposed = read('.agents/notes/proposed/TEMPLATE.md')
  const implemented = read('.agents/notes/implemented/TEMPLATE.md')
  const rejected = read('.agents/notes/rejected/TEMPLATE.md')
  assert.match(proposed, /^# Proposal: /m)
  assert.match(implemented, /^# Decision: /m)
  assert.match(rejected, /^# Rejected: /m)
  for (const doc of [proposed, implemented, rejected]) {
    assert.match(doc, /^Status: /m)
    assert.match(doc, /^Date: /m)
    assert.match(doc, /^Class: /m)
  }
  assert.ok(rejected.includes('rejected/<class>/<yyyy-mm-dd>-<slug>.md'), 'rejected template names the class path')
})

test('a new rejected record accepts the template and rejects missing metadata', () => {
  const template = read('.agents/notes/rejected/TEMPLATE.md')
  assert.match(template, /Records dated 2026-12-01 or later also add `## Invariant impact`/)
  const record = template
    .replace('# Rejected: <topic>', '# Rejected: example')
    .replace('Date: <yyyy-mm-dd, the day the topic was first proposed>', 'Date: 2026-12-25')
    .replace('Class: feature | bug-fix | simplification | architecture | process | testing', 'Class: process')
  const rel = '.agents/notes/rejected/process/2026-12-25-example.md'
  const withImpact = record.replace(
    '\n## Alternatives considered\n',
    '\n## Invariant impact\n\nDoes not change a product invariant.\n\n## Alternatives considered\n',
  )
  assert.deepEqual(noteErrors(rel, withImpact, new Set(['source'])), [])
  assert.deepEqual(invariantCatalogProblems(syntheticInvariantContract((input) => {
    input.notes = [{ path: rel, text: withImpact }]
  })), [])
  assert.ok(invariantCatalogProblems(syntheticInvariantContract((input) => {
    input.notes = [{ path: rel, text: record }]
  })).some((error) => error.includes('## Invariant impact is required')))
  assert.ok(noteErrors(rel, withImpact.replace(/^Status: rejected$/m, ''), new Set(['source']))
    .some((error) => error.includes('missing Status')))
  assert.ok(noteErrors(rel, withImpact.replace(/^Date: 2026-12-25$/m, ''), new Set(['source']))
    .some((error) => error.includes('missing Date')))
  assert.ok(noteErrors(rel, withImpact.replace(/^Class: process$/m, ''), new Set(['source']))
    .some((error) => error.includes('missing Class')))
  assert.ok(noteErrors(rel.replace('2026-12-25', '2026-12-24'), withImpact, new Set(['source']))
    .some((error) => error.includes('disagrees with filename')))
})

test('the notes README documents browsing, search, and the no-index policy', () => {
  const readme = read('.agents/notes/README.md')
  for (const token of [
    'rg <keyword> .agents/notes',
    '--hidden',
    '.agents/notes/archived',
    '.rgignore',
    'git grep',
    'INDEX.md',
    'Archived: YYYY-MM-DD',
    'manifest.json',
    'append-only',
    '## Invariant impact',
    '2026-12-01',
  ]) {
    assert.ok(readme.includes(token), `.agents/notes/README.md is missing "${token}"`)
  }
})

test('notes rules delete merged or superseded proposals and keep the consolidation conditions', () => {
  const readme = read('.agents/notes/README.md')
  const skill = read('.agents/skills/archive-agent-notes/SKILL.md')
  const notesAgents = read('.agents/notes/AGENTS.md')
  for (const [rel, doc] of [['.agents/notes/README.md', readme], ['.agents/skills/archive-agent-notes/SKILL.md', skill], ['.agents/notes/AGENTS.md', notesAgents]]) {
    assert.equal(/reject an obsolete proposal|reject obsolete proposals/i.test(doc), false, `${rel} still routes obsolete proposals to rejected/`)
  }
  for (const token of ['merged into a plan', 'superseded', 'disposition record', 'delete it directly', 'rejected/']) {
    assert.ok(readme.includes(token), `.agents/notes/README.md is missing "${token}"`)
  }
  for (const token of ['absorbed', 'superseded', 'disposition record', 'delete it directly', 'never move it to `rejected/`']) {
    assert.ok(skill.includes(token), `.agents/skills/archive-agent-notes/SKILL.md is missing "${token}"`)
  }
  for (const token of ['rationale', 'alternative', 'consequence', 'required verification', 'named coverage gap', 'inbound link', 'Partial supersession']) {
    assert.ok(readme.includes(token), `.agents/notes/README.md consolidation rule is missing "${token}"`)
  }
  assert.ok(skill.includes('../../notes/README.md#consolidation'), 'archive skill must link the consolidation rule')
})

test('the notes tree check accepts the live tree and rejects layout violations', () => {
  assert.deepEqual(noteTreeErrors([{ path: '.agents/notes/README.md', text: '# Notes\n' }]), [])
  assert.deepEqual(noteTreeErrors([{
    path: '.agents/notes/archived/architecture/2026-01-02-x.md',
    text: '# Decision: x\n\nStatus: implemented\nArchived: 2026-01-02\nDate: 2026-01-02\nClass: architecture\n\n## Problem\n\np\n',
  }]), [])
  assert.ok(noteTreeErrors([{ path: '.agents/notes/INDEX.md', text: '# Index\n' }])
    .some((error) => error.includes('INDEX.md')))
  assert.ok(noteTreeErrors([{ path: '.agents/notes/implemented/misc/2026-01-01-x.md', text: 'x\n' }])
    .some((error) => error.includes('unknown class folder')))
  assert.ok(noteTreeErrors([{ path: '.agents/notes/archived/feature/sub/2026-01-01-x.md', text: 'x\n' }])
    .some((error) => error.includes('archived/{class}')))
  assert.ok(noteTreeErrors([{
    path: '.agents/notes/archived/architecture/2026-01-02-x.md',
    text: '# Decision: x\n\nStatus: implemented\nArchived: 2026-01-01\nDate: 2026-01-02\nClass: architecture\n\n## Problem\n\np\n',
  }]).some((error) => error.includes('predates the note filename')))
})

test('notes layout uses file paths so binary INDEX.md and unscannable archived Markdown are rejected', () => {
  const dir = mkdtempSync(join(tmpdir(), 'note-tree-paths-'))
  try {
    const notes = join(dir, '.agents/notes')
    mkdirSync(join(notes, 'archived/feature'), { recursive: true })
    writeFileSync(join(notes, 'README.md'), '# Notes\n')
    writeFileSync(join(notes, 'INDEX.md'), Buffer.from([0x23, 0x20, 0, 0x49, 0x0a]))
    assert.ok(noteTreeRootErrors(dir).some((error) => error.includes('INDEX.md')))
    rmSync(join(notes, 'INDEX.md'))
    writeFileSync(join(notes, 'archived/AGENTS.md'), '# Archived\n')
    writeFileSync(join(notes, 'archived/manifest.json'), renderArchiveManifest({}))
    const archivedNote = join(notes, 'archived/feature/2026-01-02-x.md')
    writeFileSync(archivedNote, Buffer.from([0x23, 0x20, 0x44, 0, 0x0a]))
    assert.ok(noteTreeRootErrors(dir).some((error) => error.includes('must not contain NUL')))
    assert.ok(verifyArchivedNotes(dir, {}, {}).errors.some((error) => error.includes('must not contain NUL')))
    writeFileSync(archivedNote, Buffer.from([0x23, 0x20, 0xff, 0x0a]))
    assert.ok(noteTreeRootErrors(dir).some((error) => error.includes('valid UTF-8')))
    assert.ok(verifyArchivedNotes(dir, {}, {}).errors.some((error) => error.includes('valid UTF-8')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('notes structure rejects archived Markdown larger than the document scan limit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'note-tree-oversize-'))
  try {
    const notes = join(dir, '.agents/notes/archived')
    mkdirSync(join(notes, 'feature'), { recursive: true })
    writeFileSync(join(notes, 'AGENTS.md'), '# Archived\n')
    const header = '# Decision: x\n\nStatus: implemented\nArchived: 2026-01-02\nDate: 2026-01-02\nClass: feature\n\n## Problem\n\n'
    const large = `${header}${'a'.repeat(MAX_FILE_BYTES)}\n<<<<<<< HEAD\n`
    assert.ok(Buffer.byteLength(large) > MAX_FILE_BYTES)
    writeFileSync(join(notes, 'feature/2026-01-02-x.md'), large)
    writeFileSync(join(notes, 'manifest.json'), renderArchiveManifest({
      'feature/2026-01-02-x.md': archiveContentHash(Buffer.from(large)),
    }))
    assert.ok(noteTreeRootErrors(dir).some((error) => error.includes('exceeds') && error.includes('scan limit')))
    assert.ok(verifyArchivedNotes(dir, {}, {}).errors.some((error) => error.includes('exceeds') && error.includes('scan limit')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('implemented note paths under .agents/skills are checked', () => {
  const dir = mkdtempSync(join(tmpdir(), 'note-skill-paths-'))
  const notePath = '.agents/notes/implemented/feature/2026-01-01-x.md'
  try {
    mkdirSync(dirname(join(dir, notePath)), { recursive: true })
    writeFileSync(join(dir, notePath), '# Decision: x\n\nStatus: implemented\nDate: 2026-01-01\nClass: feature\n\n## Problem\n\nUse `.agents/skills/dispatcher-sessions/scripts/missing.mjs`.\n')
    assert.deepEqual(noteFilePaths('`.agents/skills/dispatcher-sessions/scripts/missing.mjs`'), ['.agents/skills/dispatcher-sessions/scripts/missing.mjs'])
    assert.ok(implementedNotePathErrors(dir, { version: 1, why: 'fixture', exceptions: [] })
      .some((error) => error.includes('.agents/skills/dispatcher-sessions/scripts/missing.mjs')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('implemented note paths must exist or carry a registered exception', () => {
  const dir = mkdtempSync(join(tmpdir(), 'note-paths-'))
  const notePath = '.agents/notes/implemented/feature/2026-01-01-x.md'
  const note = (body) => `# Decision: x\n\nStatus: implemented\nDate: 2026-01-01\nClass: feature\n\n## Problem\n\n${body}\n`
  const writeNote = (body) => {
    mkdirSync(dirname(join(dir, notePath)), { recursive: true })
    writeFileSync(join(dir, notePath), note(body))
  }
  const catalog = (exceptions = []) => ({ version: 1, why: 'fixture', exceptions })
  const exception = (overrides = {}) => ({ note: notePath, path: 'src/gone.ts', reason: 'deleted file history', ...overrides })
  try {
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src/here.ts'), 'export const here = 1\n')
    writeNote('Use `src/here.ts`, `src/*.ts`, `src/<id>.ts`, and `src/a b.ts`.')
    assert.deepEqual(implementedNotePathErrors(dir, catalog()), [])
    assert.deepEqual(noteFilePaths('`src/*.ts` `src/<id>.ts` `src/a b.ts`'), [])
    assert.deepEqual(noteFilePaths('`src/a.jsonc` `src/b.py`'), ['src/a.jsonc', 'src/b.py'])

    writeNote('Use `src/here.ts:41`, `src/here.ts:10-20`, and `src/here.ts#symbol`.')
    assert.deepEqual(implementedNotePathErrors(dir, catalog()), [], 'line and anchor suffixes resolve to the file')
    writeNote('Missing `tools/missing-line.ts:41`, `tools/missing-range.ts:10-20`, and `tools/missing-anchor.ts#symbol`.')
    const located = implementedNotePathErrors(dir, catalog())
    for (const base of ['tools/missing-line.ts', 'tools/missing-range.ts', 'tools/missing-anchor.ts']) {
      assert.ok(located.some((error) => error.endsWith(`backtick repository path does not exist: ${base}`)),
        `location suffix must be stripped before the existence check for ${base}`)
    }
    writeNote('Missing `tools/missing.jsonc` and `scripts/missing.py`.')
    const shapes = implementedNotePathErrors(dir, catalog())
    assert.ok(shapes.some((error) => error.includes('tools/missing.jsonc')))
    assert.ok(shapes.some((error) => error.includes('scripts/missing.py')))
    assert.deepEqual(noteFilePaths('`src/a.ts`\r\n`src/b.ts`\r`src/c.ts`\n`src/d.ts`').sort(),
      ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'], 'CRLF, LF, and CR all split lines')
    assert.deepEqual(noteFilePaths('`src/unclosed\r`src/after-cr.ts`'), ['src/after-cr.ts'],
      'a CR line ending ends an unclosed backtick span instead of swallowing the next line')
    writeNote('Escaped \\` literal and `src/gone.ts`.')
    assert.ok(implementedNotePathErrors(dir, catalog()).some((error) => error.includes('src/gone.ts')),
      'an escaped backtick earlier on the line must not hide a real code span')
    writeNote('```md\n`src/fenced-missing.ts`\n```\nReal `src/here.ts`.')
    const fenced = implementedNotePathErrors(dir, catalog())
    assert.ok(fenced.some((error) => error.endsWith('backtick repository path does not exist: src/fenced-missing.ts')),
      'inline-code paths inside fenced code blocks are checked')
    assert.ok(!fenced.some((error) => error.includes('src/here.ts')))
    writeNote('```md\r\n`src/fenced-crlf-missing.ts`\r\n```\r\nReal `src/here.ts`.')
    assert.ok(implementedNotePathErrors(dir, catalog()).some((error) => error.endsWith('backtick repository path does not exist: src/fenced-crlf-missing.ts')))
    mkdirSync(join(dir, 'docs/plan/v0.2'), { recursive: true })
    writeNote('Plan directory `docs/plan/v0.2` and missing `docs/gone.1`.')
    const numeric = implementedNotePathErrors(dir, catalog())
    assert.ok(numeric.some((error) => error.endsWith('backtick repository path does not exist: docs/gone.1')),
      'a numeric extension suffix is still a path candidate')
    assert.ok(!numeric.some((error) => error.includes('docs/plan/v0.2')),
      'an all-digit suffix is accepted when the path is an existing repository directory')
    const nonFileDirectory = notePathErrors({
      entries: [{ path: '.agents/notes/implemented/feature/2026-01-02-y.md', text: 'See `docs/plan/v0.2`.\n' }],
      catalog: { version: 1, why: 'test', exceptions: [] },
      exists: () => 'not-file',
    })
    assert.ok(nonFileDirectory.some((error) => error.includes('backtick repository path is not a file: docs/plan/v0.2')),
      'a numeric suffix does not exempt a non-directory special file')

    writeNote('History: `src/gone.ts`.')
    const missing = implementedNotePathErrors(dir, catalog())
    assert.ok(missing.some((error) => error.includes('backtick repository path does not exist') && error.includes('src/gone.ts')))
    assert.deepEqual(implementedNotePathErrors(dir, catalog([exception()])), [])

    writeFileSync(join(dir, 'src/gone.ts'), 'export const gone = 1\n')
    assert.ok(implementedNotePathErrors(dir, catalog([exception()])).some((error) => error.includes('exception path already exists')))

    rmSync(join(dir, 'src/gone.ts'))
    writeNote('No path mentioned here.')
    assert.ok(implementedNotePathErrors(dir, catalog([exception()])).some((error) => error.includes('exception note does not mention path')))
    writeNote('History: `src/gone.ts`.')
    assert.ok(implementedNotePathErrors(dir, catalog([exception({ note: '.agents/notes/implemented/feature/2026-01-02-y.md' })]))
      .some((error) => error.includes('exception note does not exist')))
    assert.ok(implementedNotePathErrors(dir, catalog([exception({ reason: ' ' })]))
      .some((error) => error.includes('reason must be a non-empty string')))
    assert.ok(implementedNotePathErrors(dir, catalog([exception(), exception()]))
      .some((error) => error.includes('duplicate exception')))

    writeNote('Platform: `src/platform/artifact-{files,events}.ts`.')
    const brace = implementedNotePathErrors(dir, catalog())
    assert.ok(brace.some((error) => error.includes('src/platform/artifact-{files,events}.ts')),
      'brace shorthand must be checked literally, not expanded into candidate paths')

    mkdirSync(join(dir, 'src/folder.ts'), { recursive: true })
    writeNote('Directory `src/folder.ts`.')
    assert.ok(implementedNotePathErrors(dir, catalog()).some((error) => error.includes('not a file') && error.includes('src/folder.ts')))
    const outside = mkdtempSync(join(tmpdir(), 'note-paths-outside-'))
    try {
      writeFileSync(join(outside, 'escaped.ts'), 'export const escaped = 1\n')
      const escapedPath = `src/../../${basename(outside)}/escaped.ts`
      writeNote(`Escaped \`${escapedPath}\`.`)
      assert.ok(implementedNotePathErrors(dir, catalog()).some((error) => error.includes('escapes the repository')))
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }

    assert.ok(implementedNotePathErrors(dir, { version: 2, why: 'fixture', exceptions: [] })
      .some((error) => error.includes('unsupported version')))
    assert.ok(implementedNotePathErrors(dir, { version: 1, why: 'fixture', exceptions: {} })
      .some((error) => error.includes('exceptions must be a list')))

    const archivedPath = '.agents/notes/archived/feature/2026-01-02-old.md'
    mkdirSync(dirname(join(dir, archivedPath)), { recursive: true })
    writeFileSync(join(dir, archivedPath), '# Decision: old\n\nStatus: implemented\nArchived: 2026-01-02\nDate: 2026-01-02\nClass: feature\n\n## Problem\n\n`src/archived-missing.ts`\n')
    writeNote('Use `src/here.ts`.')
    assert.deepEqual(implementedNotePathErrors(dir, catalog()), [], 'archived notes are not checked')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the live implemented notes pass the backtick path check with the exception registry', () => {
  const catalog = JSON.parse(read('tools/note-path-exceptions.json'))
  assert.equal(catalog.version, 1)
  assert.ok(catalog.exceptions.length > 0)
  assert.deepEqual(implementedNotePathErrors(root, catalog), [])
})

test('the four record-rule homes agree on facts versus decisions', () => {
  const rule = 'Facts may be corrected in place; the decision itself may not be rewritten — a changed decision gets a new record cross-linked with the old one.'
  for (const rel of ['AGENTS.md', '.agents/notes/README.md', '.agents/notes/implemented/AGENTS.md', '.agents/notes/implemented/TEMPLATE.md']) {
    assert.ok(read(rel).includes(rule), `${rel} is missing the shared record-rule sentence`)
  }
  for (const rel of ['AGENTS.md', '.agents/notes/README.md']) {
    assert.equal(/immutable at rest|never edited in place/i.test(read(rel)), false, `${rel} still says records are immutable`)
  }
})

test('document evidence cannot link gitignored runtime data', () => {
  const workflow = JSON.parse(read('tools/workflow.json'))
  const check = workflow.checks.find((entry) => entry.id === 'no-ignored-evidence-links')
  assert.ok(check, 'workflow must declare the ignored-evidence link check')
  assert.equal(check.kind, 'forbidden-regex')
  assert.deepEqual(check.patterns, ['*.md'])
  for (const pattern of check.regex) {
    const regex = new RegExp(pattern)
    assert.ok(regex.test('proof: [run](.dsh-cowork/e2e/M12_E2E.json)'), `pattern ${pattern} must reject an ignored link`)
    assert.ok(regex.test('proof: [run](../.dsh-cowork/e2e/M12_E2E.json)'), `pattern ${pattern} must reject a parent-relative ignored link`)
    assert.equal(regex.test('runtime data lives in `.dsh-cowork/e2e/`'), false, `pattern ${pattern} must allow a plain code mention`)
  }
})

test('publish.json classifies every Markdown file exactly once', () => {
  const manifest = JSON.parse(read('tools/publish.json'))
  assert.ok(Array.isArray(manifest.public), 'public must be an array')
  assert.ok(Array.isArray(manifest.internal), 'internal must be an array')
  for (const entry of manifest.public) {
    assert.equal(typeof entry, 'string')
    assert.ok(!entry.includes('*'), `public entry may not use a glob: ${entry}`)
    assert.ok(existsSync(resolve(root, entry)), `public entry has no file: ${entry}`)
  }
  for (const entry of manifest.internal) {
    assert.ok(entry.pattern, 'internal entry needs pattern')
    assert.ok(entry.reason, `internal entry needs reason: ${entry.pattern}`)
  }
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter((rel) => rel.endsWith('.md'))
  for (const rel of files) {
    let matches = 0
    for (const entry of manifest.public) if (patternMatches(entry, rel)) matches += 1
    for (const entry of manifest.internal) if (patternMatches(entry.pattern, rel)) matches += 1
    assert.equal(matches, 1, `${rel} must match exactly one publication declaration`)
  }
})

test('standing policy homes keep their required sections', () => {
  const homes = [
    ['docs/AGENTS.md', ['## Document kinds', '## Directory layout', '## One home per fact', '## Tutorial or reference', '## Generated, mirrored, or linked', '## Budgets', '## Publication', '## The slop checklist', '## Known limits']],
    ['docs/testing.md', ['## Tiers', '## Determinism', '## Flake policy']],
    ['.agents/notes/README.md', ['## Layout and naming', '## Classification', '## Archiving and deletion', '## When to write one', '## The file format']],
    ['.agents/skills/dispatcher-sessions/SKILL.md', ['## Choose the mode', '## Rules that hold in every mode', '## Context caps', '## Permission modes', '## Baseline sync and delta review', '## Host budget']],
  ]
  for (const [rel, sections] of homes) {
    const doc = read(rel)
    for (const section of sections) assert.ok(doc.includes(section), `${rel} missing ${section}`)
  }
})

test('the dispatcher-sessions structure check, rule budgets, and pointer budget are declared', () => {
  const workflow = JSON.parse(read('tools/workflow.json'))
  const structure = workflow.checks.find((check) => check.id === 'dispatcher-sessions-structure')
  assert.ok(structure, 'workflow must declare the dispatcher-sessions structure check')
  assert.equal(structure.kind, 'required-sections')
  assert.deepEqual(structure.patterns, ['.agents/skills/dispatcher-sessions/SKILL.md'])
  assert.deepEqual(structure.sections, ['## Choose the mode', '## Rules that hold in every mode', '## Context caps', '## Permission modes', '## Baseline sync and delta review', '## Host budget'])
  for (const id of ['dispatcher-sessions-skill-budget', 'dispatcher-dispatch-budget', 'dispatcher-review-budget', 'dispatcher-agent-team-budget']) {
    assert.ok(workflow.checks.some((check) => check.id === id), `workflow missing ${id}`)
  }
  const pointer = workflow.checks.find((check) => check.id === 'agent-teams-budget')
  assert.ok(pointer.maxWords < 2000, 'pointer page budget must be lowered from the old rule-page ceiling')
})

test('skills carry a load trigger and the skills README indexes every skill directory', () => {
  const skillsDir = resolve(root, '.agents/skills')
  const skills = readdirSync(skillsDir).filter((name) => statSync(join(skillsDir, name)).isDirectory())
  for (const name of REQUIRED_SKILL_NAMES) {
    assert.ok(skills.includes(name), `required skill is missing: ${name}`)
  }
  assert.deepEqual(requiredSkillProblems(skills), [])
  assert.ok(requiredSkillProblems(skills.filter((name) => name !== 'find-simplifications'))
    .some((problem) => problem.includes('find-simplifications')), 'removing a required skill must be red even when its README row is gone')
  assert.ok(!skills.includes('merging-stacked-prs'), 'stacked PR automation is manual; the skill must stay removed')
  assert.equal(skills.some((name) => name.startsWith('dsh-')), false, 'skill directories must not use a dsh- prefix')
  assert.ok(!skills.includes('trim-prose'), 'trim-prose must be renamed, not duplicated')
  assert.ok(existsSync(resolve(skillsDir, 'prose-standard', 'references', 'examples.md')), 'prose-standard examples are missing')
  for (const name of skills) {
    const rel = join('.agents/skills', name, 'SKILL.md')
    const doc = read(rel)
    assert.match(doc, /^---\n/, `${rel} has no front matter`)
    const description = doc.match(/^description:\s*(.+)$/m)?.[1] ?? ''
    assert.match(description, /^Use (?:when|before|after|during)\b/, `${rel} description is not a load trigger`)
  }
  const index = read('docs/README.md')
  assert.ok(index.includes('.agents/skills/README.md'), 'docs index does not route to the skills index')
  const skillsIndex = read('.agents/skills/README.md')
  const isDirectory = (rel) => {
    try {
      return statSync(resolve(root, rel)).isDirectory()
    } catch {
      return false
    }
  }
  assert.deepEqual(skillCatalogProblems({ skillNames: skills, readmeText: skillsIndex, exists: isDirectory }), [])
  assert.ok(skillCatalogProblems({
    skillNames: [...skills, 'unregistered-skill'],
    readmeText: skillsIndex,
    exists: isDirectory,
  }).some((problem) => problem.includes('unregistered-skill')), 'an unregistered skill directory must be red')
  assert.ok(skillCatalogProblems({
    skillNames: skills,
    readmeText: `${skillsIndex}\n[Ghost](ghost-skill/SKILL.md)\n`,
    exists: isDirectory,
  }).some((problem) => problem.includes('ghost-skill')), 'a skills README link to a missing skill must be red')
})

test('skills do not require four sections and reject frozen plan references', () => {
  const workflow = JSON.parse(read('tools/workflow.json'))
  const kinds = JSON.parse(read('tools/kinds.json'))
  assert.equal(workflow.checks.some((check) => check.id === 'skill-record'), false, 'skill-record must be removed')
  const skillAssignment = kinds.assignments.find((assignment) => assignment.kind === 'skill')
  assert.ok(skillAssignment, 'skill assignment must exist')
  assert.equal(skillAssignment.skeletonCheck, undefined, 'skill kind must not name a skeleton check')
  const planCheck = workflow.checks.find((check) => check.id === 'skills-no-plan-references')
  assert.ok(planCheck, 'workflow must declare the skill plan-reference check')
  assert.equal(planCheck.allowExternalUrls, true, 'the plan-reference check must opt into the external URL exemption')
  assert.deepEqual(
    workflow.checks.filter((check) => check.allowExternalUrls === true).map((check) => check.id),
    ['skills-no-plan-references'],
    'no other forbidden-regex check may opt into the external URL exemption',
  )
  const dir = mkdtempSync(join(tmpdir(), 'skill-rules-'))
  try {
    const skill = join(dir, '.agents/skills/example/SKILL.md')
    mkdirSync(dirname(skill), { recursive: true })
    const trigger = { patterns: ['.agents/skills/*/SKILL.md'] }
    const front = '---\nname: example\ndescription: Use when testing a skill without four sections.\n---\n\n'
    writeFileSync(skill, `${front}# Example\n\nA procedure with no fixed section skeleton.\n`)
    assert.deepEqual(checkSkillTrigger(dir, trigger), [])
    assert.deepEqual(checkForbiddenRegex(dir, planCheck), [])
    writeFileSync(skill, '---\nname: example\ndescription: Summarizes the procedure.\n---\n\n# Example\n')
    assert.ok(checkSkillTrigger(dir, trigger).some((error) => error.includes('description must open')))
    writeFileSync(skill, front)
    assert.ok(checkSkillTrigger(dir, trigger).some((error) => error.includes('body is empty')))
    for (const body of [
      'See docs/planning.md.',
      'See docs/checks.md.',
      '[data-x]:has(.y) { display: none }',
      'See [planning](../../../docs/planning.md).',
      'a docs / plan b',
      'See https://manual.example/docs/%70lan/overview.', 'See https://manual.example/docs/plan/overview.',
      'See https://manual.example/docs/plan/overview and docs/checks.md.', 'See https://manual.example/docs/%70lan/overview',
    ]) {
      writeFileSync(skill, `${front}${body}\n`)
      assert.deepEqual(checkForbiddenRegex(dir, planCheck), [], `unrelated text was rejected: ${body}`)
    }
    for (const [label, body] of [
      ['inline link', 'See [plan](../../../docs/%70lan/README.md).'],
      ['bare text path', 'See ../../../docs/plan/v0.2/PLAN.md.'],
      ['reference with space', 'See [plan][p].\n\n[p]: ../../../docs/%70lan/README.md'],
      ['reference without space', 'See [plan][p].\n\n[p]:../../../docs/%70lan/README.md'],
      ['reference next line', 'See [plan][p].\n\n[p]:\n../../../docs/%70lan/README.md'],
      ['blockquote reference', '> [plan][p].\n>\n> [p]: ../../../docs/%70lan/README.md'],
      ['unordered list reference', '- [plan][p].\n\n  [p]:../../../docs/%70lan/README.md'],
      ['ordered list reference', '1. [plan][p].\n\n   [p]: ../../../docs/%70lan/README.md'],
      ['escaped bracket label', 'See [a\\]][p].\n\n[p]: ../../../docs/%70lan/README.md'],
      ['fenced example', '```md\n[plan](../../../docs/plan/README.md)\n```'],
      ['CRLF', 'See [plan](../../../docs/%70lan/README.md).\r\n'],
      ['mixed line endings', '```md\n[example](x.md)\n```\r\n../../../docs/%70lan/README.md\r\n'],
      ['percent encoded', 'See ../../../docs/%70lan/PLAN.md.'],
      ['numeric entity', 'See [plan](../../../docs&#47;plan/README.md).'],
      ['backslash escaped slash', 'See [plan](../../../docs\\/plan/README.md).'],
      ['dot segment', 'See [plan](../../../docs/./plan/README.md).'],
      ['parent segment', 'See [plan](../../../docs/x/../plan/README.md).'],
      ['invalid percent beside valid escapes', 'See [plan](../../../docs/%70lan/%ZZ.md).'],
      ['bold-wrapped path', '**docs/%70lan/R.md**'],
      ['comma-prefixed path', 'see a,docs/%70lan/R.md'],
      ['path inside external URL', 'https://github.com/x/y/blob/main/docs/%70lan/R.md'],
      ['path inside repository tree URL', 'https://github.com/leigangzhang/dsh-cowork/tree/main/docs/plan/R.md'],
      ['path inside repository raw URL', 'https://raw.githubusercontent.com/leigangzhang/dsh-cowork/main/docs/plan/R.md'],
      ['path inside trailing-dot host URL', 'https://manual.example./docs/plan/README.md'], ['path inside GitHub trailing-dot host URL', 'https://github.com./leigangzhang/dsh-cowork/blob/main/docs/plan/README.md'],
      ['path inside encoded-dot host URL', 'https://manual%2eexample/docs/plan/README.md'], ['path inside encoded GitHub trailing-dot URL', 'https://github.com%2e/leigangzhang/dsh-cowork/blob/main/docs/plan/README.md'],
      ['path inside nested repository query', 'https://manual.example/?next=https://github.com/leigangzhang/dsh-cowork/blob/main/docs/plan/README.md'],
      ['path inside nested repository path', 'https://manual.example/proxy/https://github.com/leigangzhang/dsh-cowork/tree/main/docs/plan/README.md'],
      ['path inside comma-glued URL', 'https://manual.example/docs/plan/README.md,https://other.example/x'], ['path after comma-glued URL', 'https://x.example/,docs/plan/v0.7/PLAN.md'],
      ['path inside GitHub Pages mirror', 'https://leigangzhang.github.io/dsh-cowork/docs/plan/README.md'], ['path inside github.dev mirror', 'https://github.dev/leigangzhang/dsh-cowork/docs/plan/README.md'],
      ['path inside jsDelivr mirror', 'https://cdn.jsdelivr.net/gh/leigangzhang/dsh-cowork/docs/plan/README.md'], ['path inside localhost URL', 'http://localhost/docs/plan/README.md'],
      ['path inside IP URL', 'http://127.0.0.1/docs/plan/README.md'], ['path inside dotless host URL', 'https://intranet/docs/plan/README.md'],
      ['path inside port URL', 'http://manual.example:8080/docs/plan/README.md'], ['path inside userinfo URL', 'https://user@manual.example/docs/plan/README.md'],
      ['path inside credentials URL', 'https://user:pass@manual.example/docs/plan/README.md'],
      ['path inside trailing-dot ordinary host', 'https://manual.example./docs/%70lan/overview'],
      ['path inside punycode host', 'https://xn--bcher-kva.example/docs/%70lan/overview'], ['path inside IDN host', 'https://bücher.example/docs/%70lan/overview'],
      ['path inside protocol-relative URL', '//manual.example/docs/plan/README.md'],
      ['path inside backticks', '`docs/plan/README.md`'],
      ['path inside malformed URL', 'https:/manual.example/docs/plan/README.md'],
      ['path inside allowed URL plus bare path', 'https://manual.example/docs/plan/overview and docs/plan/README.md'],
      ['substring before frozen prefix', 'See mydocs/plan/x.'],
      ['encoded space before parent segment', '[p](../../../docs/old%20plans/../plan/README.md)'],
      ['encoded hash before parent segment', '[p](../../../docs/old%23plans/../plan/README.md)'],
    ]) {
      writeFileSync(skill, `${front}${body}\n`)
      assert.ok(checkForbiddenRegex(dir, planCheck).some((error) => /forbidden/.test(error)),
        `plan reference was accepted (${label}): ${body}`)
    }
    writeFileSync(skill, `${front}See [p](../../../docs/%70lan/README.md).\n`)
    assert.equal(checkForbiddenRegex(dir, planCheck).filter((error) => error.includes('resolves to forbidden path')).length, 1,
      'inline-link and full-text checks must not report the same resolved path twice')
    assert.throws(() => checkForbiddenRegex(dir, { ...planCheck, allowExternalUrls: 'yes' }),
      /allowExternalUrls must be a boolean/u, 'the exemption declaration must be an explicit boolean')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('markdown link checks follow inline links and ignore CSS selectors and reference definitions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'markdown-links-'))
  const check = { id: 'links', kind: 'link-target', patterns: ['*.md'] }
  try {
    mkdirSync(join(dir, 'docs/plan/v0.2/design/work-item'), { recursive: true })
    writeFileSync(join(dir, 'docs/target.md'), '# target\n')
    writeFileSync(
      join(dir, 'docs/plan/v0.2/design/work-item/demo.md'),
      '# Demo\n\n  [data-conversation-scroll]:has(.cwi-viewer) > [data-composer-seat] { display: none }\n\n[ref]: docs/missing-example.md\n',
    )
    writeFileSync(join(dir, 'docs/ok.md'), 'See [ok](target.md).\n')
    assert.deepEqual(checkLinkTarget(dir, check), [], 'CSS selectors and reference definitions are not inline links')
    writeFileSync(join(dir, 'docs/missing.md'), 'See [ok](missing-inline.md).\n')
    assert.ok(checkLinkTarget(dir, check).some((error) => error.includes('missing-inline.md')))
    writeFileSync(join(dir, 'docs/missing-fence.md'), '```md\n[ok](missing-in-fence.md)\n```\n')
    assert.ok(checkLinkTarget(dir, check).some((error) => error.includes('missing-in-fence.md')),
      'inline links inside fenced examples are still inline links')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('code-review starts from the root AGENTS entry for current scope and acceptance criteria', () => {
  const skill = read('.agents/skills/code-review/SKILL.md')
  for (const token of [
    'root AGENTS.md',
    "current version's scope and acceptance criteria",
    'before the diff',
    'a closed version is history',
    'rendered code is as-is',
    'feature design record',
  ]) {
    assert.ok(skill.includes(token), `.agents/skills/code-review/SKILL.md is missing "${token}"`)
  }
})

test('plan and design records live under their version directory', () => {
  const docsRoot = resolve(root, 'docs')
  const rootMarkdown = readdirSync(docsRoot).filter((name) => name.endsWith('.md'))
  assert.deepEqual(
    rootMarkdown.filter((name) => /_(HANDOFF|RESULT|RECON)\.md$/.test(name)),
    [],
    'handoff/result/recon records must not live at the docs root',
  )
  assert.ok(existsSync(resolve(root, 'docs/plan/README.md')), 'docs/plan/README.md is missing')
  assert.ok(existsSync(resolve(root, 'docs/plan/v0.2/design/README.md')), 'docs/plan/v0.2/design/README.md is missing')
  for (const removed of ['docs/handoffs', 'docs/archived', 'docs/discussion']) {
    assert.equal(existsSync(resolve(root, removed)), false, `${removed} must not exist`)
  }
})

test('record templates trace each criterion to a declared surface', () => {
  const workflow = JSON.parse(read('tools/workflow.json'))
  const surfaces = new Set(workflow.surfaces.map((surface) => surface.name))
  for (const [rel, heading] of [
    ['.agents/notes/proposed/TEMPLATE.md', '## Acceptance criteria'],
    ['.agents/notes/implemented/TEMPLATE.md', '## Testing'],
  ]) {
    const bullets = (sectionBodyLines(read(rel), heading) ?? [])
      .map((line) => line.trim())
      .filter((line) => /^[-*]\s/.test(line) || /^\d+\.\s/.test(line))
    assert.ok(bullets.length > 0, `${rel} has no criterion bullets`)
    for (const bullet of bullets) {
      assert.match(bullet, /\[[A-Za-z][A-Za-z0-9]*-?\d+\]/, `${rel} criterion has no [id]: ${bullet}`)
      const cited = [...bullet.matchAll(/`([a-z][a-z0-9-]*)`/g)].map((match) => match[1])
      assert.ok(cited.some((name) => surfaces.has(name)), `${rel} criterion cites no declared surface: ${bullet}`)
    }
  }
})

test('README links the product plan', () => {
  const readme = read('README.md')
  assert.ok(readme.includes('docs/plan/'))
})

test('the test suite keeps one definition of its shared setup', () => {
  const testFiles = []
  const visitTests = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) visitTests(full)
      else if (entry.name.endsWith('.test.mjs')) testFiles.push(relative(root, full).split(sep).join('/'))
    }
  }
  visitTests(resolve(root, 'tests'))
  for (const name of testFiles) {
    // This file holds the patterns themselves; it imports no fixture.
    if (name.endsWith('workflow.test.mjs')) continue
    const source = read(name)
    for (const [pattern, why] of [
      [/async function withRepo\(/, 'withRepo'],
      [/const HOOK_SOURCE =/, 'HOOK_SOURCE'],
      [/async function seedRequest\(/, 'seedRequest'],
      [/async function seedProject\(/, 'seedProject'],
    ]) {
      assert.equal(pattern.test(source), false, `${name} must import the shared ${why}`)
    }
  }
  const fixtures = read(join('tests', 'support', 'inbox-fixtures.mjs'))
  for (const pattern of [
    /export async function withRepo\(/,
    /export function makeTopicFixture\(/,
    /export function makeSeedProject\(/,
    /export function makeSeedRequest\(/,
    /const TOPIC_TEMPLATE = /,
  ]) {
    assert.equal((fixtures.match(new RegExp(pattern.source, 'g')) ?? []).length, 1, pattern.source)
  }
  const surface = read(join('tests', 'support', 'public-surface.mjs'))
  assert.equal((surface.match(/const PANEL_ROUTES = /g) ?? []).length, 1)
  assert.equal((surface.match(/const BUSINESS_TOOL_ORDER = /g) ?? []).length, 1)
  // The panel API suite was split by route family; every split must load the
  // shared public surface, and the split must keep all three files.
  const apiRouteTests = testFiles
    .filter((name) => /\/api-(?:read|write|auth)\.test\.mjs$/.test(name))
    .sort()
  assert.deepEqual(
    apiRouteTests,
    ['tests/panel/api-auth.test.mjs', 'tests/panel/api-read.test.mjs', 'tests/panel/api-write.test.mjs'],
    'the panel API suite keeps its three route-family files',
  )
  for (const name of ['tests/guards/dev-gate.test.mjs', 'tests/panel/api-contract.test.mjs', 'tests/tools/project.test.mjs', 'tests/guards/source-budget.test.mjs', ...apiRouteTests]) {
    assert.match(read(name), /public-surface\.mjs/, `${name} must use the shared public surface`)
  }
})

test('archive manifest parsing rejects malformed shapes and hash fields', () => {
  for (const content of ['[]', 'null', '"x"', '1']) {
    assert.throws(() => parseArchiveManifest(content), /expected a JSON object/)
  }
  assert.throws(() => parseArchiveManifest('{"version":1}'), /expected exactly the fields/)
  assert.throws(() => parseArchiveManifest('{"version":2,"files":{}}'), /unsupported manifest version/)
  for (const files of ['[]', 'null', '"x"']) {
    assert.throws(() => parseArchiveManifest(`{"version":1,"files":${files}}`), /must be an object/)
  }
  const badHashes = ['"bad"', '123', JSON.stringify(archiveContentHash(Buffer.from('a')).toUpperCase())]
  for (const hash of badHashes) {
    assert.throws(() => parseArchiveManifest(`{"version":1,"files":{"a":${hash}}}`), /invalid content hash for a/)
  }
})

test('the archive manifest is append-only and detects tampered seals', () => {
  const hashA = archiveContentHash(Buffer.from('a'))
  const hashB = archiveContentHash(Buffer.from('b'))
  const rendered = renderArchiveManifest({ 'feature/2026-01-01-a.md': hashA })
  assert.deepEqual(parseArchiveManifest(rendered), { version: 1, files: { 'feature/2026-01-01-a.md': hashA } })
  assert.throws(() => parseArchiveManifest('{"version":1,"files":{"a":"bad"}}'), /invalid content hash/)
  assert.throws(() => parseArchiveManifest('{"version":1,"files":{},"extra":true}'), /exactly the fields/)
  const baseline = { version: 1, files: { 'feature/a.md': hashA } }
  assert.deepEqual(validateArchiveManifestExtension(baseline, { version: 1, files: { 'feature/a.md': hashA } }), [])
  assert.ok(validateArchiveManifestExtension(baseline, { version: 1, files: {} })
    .some((error) => error.includes('sealed manifest entry is missing')))
  assert.ok(validateArchiveManifestExtension(baseline, { version: 1, files: { 'feature/a.md': hashB } })
    .some((error) => error.includes('sealed manifest hash changed')))
  assert.ok(extendArchiveManifest(baseline, new Map([['feature/a.md', Buffer.from('b')]])).errors
    .some((error) => error.includes('sealed content hash changed')))
  assert.ok(extendArchiveManifest(baseline, new Map()).errors
    .some((error) => error.includes('sealed artifact is missing')))
  const appended = extendArchiveManifest(
    baseline,
    new Map([['feature/a.md', Buffer.from('a')], ['feature/b.md', Buffer.from('b')]]),
  )
  assert.deepEqual(appended.errors, [])
  assert.deepEqual(appended.added, ['feature/b.md'])
  assert.equal(appended.files['feature/a.md'], hashA)
})

test('archive verification rejects unexpected archive entries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'archived-notes-shapes-'))
  const archive = join(dir, '.agents/notes/archived')
  try {
    mkdirSync(join(archive, 'feature'), { recursive: true })
    writeFileSync(join(archive, 'AGENTS.md'), '# Archived\n')
    writeFileSync(join(archive, 'manifest.json'), renderArchiveManifest({}))
    writeFileSync(join(archive, 'extra.txt'), 'x')
    symlinkSync(join(dir, 'missing'), join(archive, 'root-link'))
    symlinkSync(join(dir, 'missing'), join(archive, 'feature', 'nested-link'))
    const errors = verifyArchivedNotes(dir, {}, {}).errors
    assert.ok(errors.some((error) => error.includes('unexpected root file')))
    assert.ok(errors.some((error) => error.includes('only regular files and kind directories are allowed')))
    assert.ok(errors.some((error) => error.includes('archived kind directories contain regular files only')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('archive verification rejects a symlinked archive root before reading or writing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'archived-notes-symlink-root-'))
  const migrated = join(dir, '.agents/notes/migrated')
  const note = '# Decision: x\n\nStatus: implemented\nArchived: 2026-01-02\nDate: 2026-01-02\nClass: feature\n\n## Problem\n\np\n'
  try {
    mkdirSync(join(migrated, 'feature'), { recursive: true })
    writeFileSync(join(migrated, 'AGENTS.md'), '# Archived\n')
    mkdirSync(join(migrated, 'manifest.json'))
    writeFileSync(join(migrated, 'feature/2026-01-02-x.md'), note)
    symlinkSync(migrated, join(dir, '.agents/notes/archived'))
    const result = verifyArchivedNotes(dir, {}, { write: true })
    assert.equal(result.errors.length, 1)
    assert.ok(result.errors[0].includes('symbolic link'))
    assert.equal(result.errors.some((error) => /EISDIR|manifest\.json/.test(error)), false)
    assert.equal(result.written, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('archive verification handles no-git fixtures and --write without a baseline', () => {
  const dir = mkdtempSync(join(tmpdir(), 'archived-notes-'))
  const archive = join(dir, '.agents/notes/archived')
  try {
    mkdirSync(join(archive, 'feature'), { recursive: true })
    writeFileSync(join(archive, 'AGENTS.md'), '# Archived\n')
    writeFileSync(join(archive, 'manifest.json'), renderArchiveManifest({}))
    const note = '# Decision: x\n\nStatus: implemented\nArchived: 2026-01-02\nDate: 2026-01-02\nClass: feature\n\n## Problem\n\np\n'
    const notePath = join(archive, 'feature/2026-01-02-x.md')
    writeFileSync(notePath, note)
    assert.ok(verifyArchivedNotes(dir, {}, {}).errors.some((error) => error.includes('not sealed in manifest.json')))
    const blocked = verifyArchivedNotes(dir, {}, { write: true })
    assert.ok(blocked.errors.some((error) => error.includes('--write requires a git worktree')))
    assert.deepEqual(parseArchiveManifest(readFileSync(join(archive, 'manifest.json'), 'utf8')).files, {})
    writeFileSync(
      join(archive, 'manifest.json'),
      renderArchiveManifest({ 'feature/2026-01-02-x.md': archiveContentHash(Buffer.from(note)) }),
    )
    assert.deepEqual(verifyArchivedNotes(dir, {}, {}).errors, [])
    writeFileSync(notePath, `${note}\nchanged\n`)
    assert.ok(verifyArchivedNotes(dir, {}, {}).errors.some((error) => error.includes('sealed content hash changed')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('archive verification strips inherited git repository variables and reports probe failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'archived-notes-inherited-git-'))
  const other = mkdtempSync(join(tmpdir(), 'archived-notes-other-repo-'))
  const archive = join(dir, '.agents/notes/archived')
  const note = '# Decision: x\n\nStatus: implemented\nArchived: 2026-01-02\nDate: 2026-01-02\nClass: feature\n\n## Problem\n\np\n'
  const oldGitDir = process.env.GIT_DIR
  const oldPath = process.env.PATH
  try {
    mkdirSync(join(archive, 'feature'), { recursive: true })
    writeFileSync(join(archive, 'AGENTS.md'), '# Archived\n')
    writeFileSync(join(archive, 'manifest.json'), renderArchiveManifest({}))
    writeFileSync(join(archive, 'feature/2026-01-02-x.md'), note)
    execFileSync('git', ['-C', other, 'init', '-q', '-b', 'main'])
    writeFileSync(join(other, 'marker.txt'), 'other repo\n')
    execFileSync('git', ['-C', other, 'add', '.'])
    execFileSync('git', ['-C', other, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'init'])
    process.env.GIT_DIR = join(other, '.git')
    const inherited = verifyArchivedNotes(dir, {}, { write: true })
    assert.equal(inherited.gitAvailable, false)
    assert.ok(inherited.errors.some((error) => error.includes('--write requires a git worktree')))
    assert.equal(inherited.written, false)
    assert.deepEqual(parseArchiveManifest(readFileSync(join(archive, 'manifest.json'), 'utf8')).files, {})
    delete process.env.GIT_DIR
    const nested = join(other, 'nested')
    const nestedArchive = join(nested, '.agents/notes/archived')
    mkdirSync(join(nestedArchive, 'feature'), { recursive: true })
    writeFileSync(join(nestedArchive, 'AGENTS.md'), '# Archived\n')
    writeFileSync(join(nestedArchive, 'manifest.json'), renderArchiveManifest({}))
    writeFileSync(join(nestedArchive, 'feature/2026-01-02-x.md'), note)
    const nestedResult = verifyArchivedNotes(nested, {}, { write: true })
    assert.equal(nestedResult.gitAvailable, false)
    assert.ok(nestedResult.errors.some((error) => error.includes('--write requires a git worktree')))
    assert.equal(nestedResult.written, false)
    mkdirSync(join(dir, '.git'))
    const fakeBin = join(other, 'bin')
    mkdirSync(fakeBin)
    writeFileSync(join(fakeBin, 'git'), '#!/bin/sh\necho "fatal: repository corrupt" >&2\nexit 128\n', { mode: 0o755 })
    process.env.PATH = fakeBin
    const failed = verifyArchivedNotes(dir, {}, {})
    assert.ok(failed.errors.some((error) => error.includes('git probe failed')))
  } finally {
    if (oldGitDir === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = oldGitDir
    if (oldPath === undefined) delete process.env.PATH
    else process.env.PATH = oldPath
    rmSync(dir, { recursive: true, force: true })
    rmSync(other, { recursive: true, force: true })
  }
})

test('archive verification treats missing .git as a snapshot and corrupt .git as a probe failure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'archived-notes-git-metadata-'))
  const bin = mkdtempSync(join(tmpdir(), 'archived-notes-no-git-'))
  const archive = join(dir, '.agents/notes/archived')
  const note = '# Decision: x\n\nStatus: implemented\nArchived: 2026-01-02\nDate: 2026-01-02\nClass: feature\n\n## Problem\n\np\n'
  const oldPath = process.env.PATH
  try {
    mkdirSync(join(archive, 'feature'), { recursive: true })
    writeFileSync(join(archive, 'AGENTS.md'), '# Archived\n')
    writeFileSync(join(archive, 'feature/2026-01-02-x.md'), note)
    writeFileSync(join(archive, 'manifest.json'), renderArchiveManifest({
      'feature/2026-01-02-x.md': archiveContentHash(Buffer.from(note)),
    }))
    process.env.PATH = bin
    const snapshot = verifyArchivedNotes(dir, {}, {})
    assert.deepEqual(snapshot.errors, [])
    assert.equal(snapshot.gitAvailable, false)
    const snapshotWrite = verifyArchivedNotes(dir, {}, { write: true })
    assert.equal(snapshotWrite.errors.some((error) => error.includes('git probe failed') || error.includes('ENOENT')), false)
    assert.ok(snapshotWrite.errors.some((error) => error.includes('--write requires a git worktree')))
    process.env.PATH = oldPath
    mkdirSync(join(dir, '.git'))
    const corrupt = verifyArchivedNotes(dir, {}, {})
    assert.ok(corrupt.errors.some((error) => error.includes('git probe failed')))
    process.env.PATH = bin
    const missingGit = verifyArchivedNotes(dir, {}, {})
    assert.ok(missingGit.errors.some((error) => error.includes('git probe failed')))
  } finally {
    if (oldPath === undefined) delete process.env.PATH
    else process.env.PATH = oldPath
    rmSync(dir, { recursive: true, force: true })
    rmSync(bin, { recursive: true, force: true })
  }
})

test('archive verification compares HEAD and preserves sealed entries on --write', () => {
  const dir = mkdtempSync(join(tmpdir(), 'archived-notes-git-'))
  const archive = join(dir, '.agents/notes/archived')
  const git = (args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
  try {
    mkdirSync(join(archive, 'feature'), { recursive: true })
    writeFileSync(join(archive, 'AGENTS.md'), '# Archived\n')
    writeFileSync(join(archive, 'manifest.json'), renderArchiveManifest({}))
    git(['init', '-q', '-b', 'main'])
    git(['add', '.'])
    git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'init'])
    const first = '# Decision: x\n\nStatus: implemented\nArchived: 2026-01-02\nDate: 2026-01-02\nClass: feature\n\n## Problem\n\np\n'
    const firstPath = join(archive, 'feature/2026-01-02-x.md')
    writeFileSync(firstPath, first)
    const sealed = verifyArchivedNotes(dir, {}, { write: true })
    assert.deepEqual(sealed.errors, [])
    assert.deepEqual(sealed.added, ['feature/2026-01-02-x.md'])
    const firstHash = parseArchiveManifest(readFileSync(join(archive, 'manifest.json'), 'utf8')).files['feature/2026-01-02-x.md']
    assert.equal(firstHash, archiveContentHash(Buffer.from(first)))
    git(['add', '.'])
    git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'seal first'])
    writeFileSync(firstPath, `${first}\nchanged\n`)
    assert.ok(verifyArchivedNotes(dir, {}, {}).errors.some((error) => error.includes('sealed content hash changed')))
    writeFileSync(firstPath, first)
    writeFileSync(join(archive, 'manifest.json'), renderArchiveManifest({}))
    assert.ok(verifyArchivedNotes(dir, {}, {}).errors.some((error) => error.includes('sealed manifest entry is missing')))
    writeFileSync(join(archive, 'manifest.json'), renderArchiveManifest({ 'feature/2026-01-02-x.md': firstHash }))
    const second = '# Decision: y\n\nStatus: implemented\nArchived: 2026-01-03\nDate: 2026-01-03\nClass: feature\n\n## Problem\n\np\n'
    writeFileSync(join(archive, 'feature/2026-01-03-y.md'), second)
    const appended = verifyArchivedNotes(dir, {}, { write: true })
    assert.deepEqual(appended.errors, [])
    assert.deepEqual(appended.added, ['feature/2026-01-03-y.md'])
    const files = parseArchiveManifest(readFileSync(join(archive, 'manifest.json'), 'utf8')).files
    assert.equal(files['feature/2026-01-02-x.md'], firstHash)
    assert.equal(files['feature/2026-01-03-y.md'], archiveContentHash(Buffer.from(second)))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('archive verification uses the pull_request first-parent baseline on a two-parent merge commit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'archived-notes-pr-merge-'))
  const archive = join(dir, '.agents/notes/archived')
  const notePath = join(archive, 'feature/2026-01-02-x.md')
  const git = (args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()
  const commit = (message) => {
    git(['add', '.'])
    git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', message])
    return git(['rev-parse', 'HEAD'])
  }
  const oldNote = '# Decision: x\n\nStatus: implemented\nArchived: 2026-01-02\nDate: 2026-01-02\nClass: feature\n\n## Problem\n\nold\n'
  const newNote = oldNote.replace('old', 'new')
  try {
    mkdirSync(join(archive, 'feature'), { recursive: true })
    writeFileSync(join(archive, 'AGENTS.md'), '# Archived\n')
    writeFileSync(notePath, oldNote)
    writeFileSync(join(archive, 'manifest.json'), renderArchiveManifest({
      'feature/2026-01-02-x.md': archiveContentHash(Buffer.from(oldNote)),
    }))
    git(['init', '-q', '-b', 'main'])
    commit('base')
    git(['checkout', '-q', '-b', 'feature'])
    writeFileSync(notePath, newNote)
    writeFileSync(join(archive, 'manifest.json'), renderArchiveManifest({
      'feature/2026-01-02-x.md': archiveContentHash(Buffer.from(newNote)),
    }))
    const featureSha = commit('feature updates archive and manifest')
    git(['checkout', '-q', 'main'])
    writeFileSync(join(dir, 'main-only.txt'), 'main\n')
    commit('main advances')
    git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'merge', '--no-ff', '-q', '-m', 'merge feature', 'feature'])
    assert.equal(git(['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ').length, 3, 'fixture HEAD must be a two-parent merge commit')
    assert.deepEqual(verifyArchivedNotes(dir, {}, {}).errors, [])
    const pullRequest = verifyArchivedNotes(dir, { GITHUB_EVENT_NAME: 'pull_request' }, {})
    assert.ok(pullRequest.errors.some((error) => error.includes('sealed manifest hash changed')))
    const explicit = verifyArchivedNotes(dir, {
      GITHUB_EVENT_NAME: 'pull_request',
      DSH_ARCHIVE_BASE_REF: featureSha,
    }, {})
    assert.deepEqual(explicit.errors, [])
    assert.equal(explicit.baselineRef, featureSha)
    const unreadable = verifyArchivedNotes(dir, { DSH_ARCHIVE_BASE_REF: 'refs/heads/missing' }, {})
    assert.ok(unreadable.errors.some((error) => error.includes('cannot read baseline')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('archive baseline ref prefers explicit env, then GitHub pull_request HEAD^1, then HEAD', () => {
  assert.equal(archiveBaseRef({}), 'HEAD')
  assert.equal(archiveBaseRef({ GITHUB_EVENT_NAME: 'pull_request' }), 'HEAD^1')
  assert.equal(archiveBaseRef({ GITHUB_EVENT_NAME: 'push' }), 'HEAD')
  assert.equal(archiveBaseRef({ DSH_ARCHIVE_BASE_REF: 'origin/main', GITHUB_EVENT_NAME: 'pull_request' }), 'origin/main')
})

test('Markdown doc checks skip archived notes while hygiene checks keep scanning them', () => {
  const byId = new Map(JSON.parse(read('tools/workflow.json')).checks.map((check) => [check.id, check]))
  for (const id of ['publish-manifest', 'markdown-links', 'kind-manifest', 'markdown-size', 'no-ignored-evidence-links', 'no-time-based-test-sync', 'banned-spellings']) {
    assert.ok((byId.get(id)?.exclude ?? []).includes('.agents/notes/archived/**'), `${id} must exclude the archive`)
  }
  for (const id of ['no-conflict-markers', 'no-secrets']) {
    assert.equal((byId.get(id)?.exclude ?? []).includes('.agents/notes/archived/**'), false, `${id} must keep scanning the archive`)
  }
  const dir = mkdtempSync(join(tmpdir(), 'archived-skip-'))
  try {
    const archivedDir = join(dir, '.agents/notes/archived/feature')
    mkdirSync(archivedDir, { recursive: true })
    mkdirSync(join(dir, 'docs'), { recursive: true })
    writeFileSync(join(dir, 'docs/target.md'), '# target\n')
    writeFileSync(join(dir, 'docs/active.md'), '[ok](target.md) [old](../.agents/notes/archived/feature/2026-01-01-old.md)\n  await ready()')
    const archivedPath = join(archivedDir, '2026-01-01-old.md')
    const example = '~~~\n\n  sleep(250)\n~~~'
    const fakeSecret = `${['sk', ''].join('-')}${'a'.repeat(24)}`
    writeFileSync(archivedPath, `[broken](missing.md)\n散文\n<<<<<<< HEAD\n${fakeSecret}\n${example}`)
    const errors = (id) => checkForbiddenRegex(dir, byId.get(id))
    assert.deepEqual(errors('no-time-based-test-sync'), [])
    writeFileSync(join(dir, 'bad.md'), example)
    assert.match(errors('no-time-based-test-sync').join(), /^bad\.md:3:/u)
    assert.deepEqual(checkLinkTarget(dir, byId.get('markdown-links')), [])
    assert.deepEqual(errors('banned-spellings'), [])
    const archived = (id) => errors(id).join().includes('archived')
    for (const id of ['no-conflict-markers', 'no-secrets']) assert.ok(archived(id))
    writeFileSync(archivedPath, `See https://manual.example/?token=${fakeSecret}\n`)
    assert.ok(archived('no-secrets'))
    rmSync(archivedPath)
    assert.ok(checkLinkTarget(dir, byId.get('markdown-links')).some((error) => error.includes('does not exist')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('.rgignore hides archived notes from repository searches', (t) => {
  assert.match(read('.rgignore'), /^archived\/$/m)
  const searchBinary = String.fromCharCode(114, 103)
  const version = spawnSync(searchBinary, ['--version'], { encoding: 'utf8' })
  if (version.error !== undefined || version.status !== 0) {
    t.skip('ripgrep is not installed in this environment')
    return
  }
  const hidden = spawnSync(searchBinary, ['--files', '.agents/notes'], { cwd: root, encoding: 'utf8' })
  assert.equal(hidden.status, 0)
  assert.equal(hidden.stdout.includes('archived/'), false)
  const explicit = spawnSync(searchBinary, ['--files', '.agents/notes/archived'], { cwd: root, encoding: 'utf8' })
  assert.equal(explicit.status, 0)
  assert.ok(explicit.stdout.includes('AGENTS.md'))
})

