import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ARCHITECTURE_EXEMPTIONS,
  INDEX_READMES,
  SOURCE_MAP_READMES,
  architectureMapProblems,
  indexCoverageProblems,
} from '../../tools/index-coverage.mjs'

/**
 * The `architecture-map` and `index-coverage` guards.
 *
 * The architecture map must mention every source directory and domain
 * directory; the eight directory indexes must name existing paths, list every
 * referenced tool or script and every guard test, and cover every non-test
 * source file in their Source maps. The pure rules run on synthetic fixtures,
 * the live tree is checked, and the CLI run proves `npm run check:repo-rules` wires both.
 */
const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const read = (rel) => readFileSync(resolve(root, rel), 'utf8')
const toPosix = (path) => path.split(sep).join('/')

/** Every file under one directory, as repo-relative POSIX paths. */
function walk(dir) {
  const out = []
  const visit = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (entry.isFile()) out.push(toPosix(relative(root, full)))
    }
  }
  visit(dir)
  return out.sort()
}

/** The live index-coverage input assembled from this tree. */
function liveInput() {
  const packageScripts = JSON.parse(read('package.json')).scripts ?? {}
  const workflowTexts = walk(resolve(root, '.github/workflows')).map((path) => ({ path, text: read(path) }))
  const indexSources = [
    ...walk(resolve(root, 'tools')),
    ...walk(resolve(root, 'scripts')),
    ...walk(resolve(root, '.agents/skills/dispatcher-sessions/scripts')),
  ].filter((path) => !path.endsWith('.md')).map((path) => ({ path, text: read(path) }))
  const guardTests = readdirSync(resolve(root, 'tests/guards'))
    .filter((name) => name.endsWith('.test.mjs'))
    .map((name) => `tests/guards/${name}`)
  const sourceFiles = Object.fromEntries(SOURCE_MAP_READMES.map((readme) => {
    const dir = dirname(readme)
    return [dir, walk(resolve(root, dir)).filter((path) => path.endsWith('.ts') && !path.endsWith('.test.ts'))]
  }))
  return {
    readmes: INDEX_READMES.map((path) => ({ path, text: read(path) })),
    exists: (rel) => existsSync(resolve(root, rel)),
    packageScripts,
    workflowTexts,
    indexSources,
    guardTests,
    sourceFiles,
  }
}

/** Minimal valid index fixture; every path exists and no directory has sources. */
function emptyFixture(overrides = {}) {
  return {
    readmes: INDEX_READMES.map((path) => ({
      path,
      text: SOURCE_MAP_READMES.includes(path) ? '# Index\n\n## Source map\n' : '# Index\n',
    })),
    exists: () => true,
    packageScripts: {},
    workflowTexts: [],
    indexSources: [],
    guardTests: [],
    sourceFiles: Object.fromEntries(SOURCE_MAP_READMES.map((readme) => [dirname(readme), []])),
    ...overrides,
  }
}

test('the architecture map mentions every src directory and domain, with reasoned exemptions', () => {
  const topLevelDirs = readdirSync(resolve(root, 'src'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `src/${entry.name}`)
  const domainDirs = readdirSync(resolve(root, 'src/domains'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `src/domains/${entry.name}`)
  assert.deepEqual(architectureMapProblems({ text: read('docs/architecture.md'), topLevelDirs, domainDirs }), [])
  for (const exemption of ARCHITECTURE_EXEMPTIONS) {
    assert.ok(topLevelDirs.includes(exemption.path) || domainDirs.includes(exemption.path), `${exemption.path} must exist`)
    assert.ok(exemption.reason.trim().length > 0, `${exemption.path} needs a reason`)
  }
})

test('the eight directory indexes cover their referenced files and paths', () => {
  assert.deepEqual(indexCoverageProblems(liveInput()), [])
})

test('the architecture map is red when a domain directory is omitted', () => {
  const problems = architectureMapProblems({
    text: 'src/app/ src/domains/ src/domains/topic/',
    topLevelDirs: ['src/app', 'src/domains'],
    domainDirs: ['src/domains/plan', 'src/domains/topic'],
  })
  assert.ok(problems.some((problem) => problem.includes('src/domains/plan/')))
})

test('a referenced tool missing from its index is red', () => {
  const problems = indexCoverageProblems(emptyFixture({
    packageScripts: { check: 'node tools/needed.mjs' },
    indexSources: [{ path: 'tools/needed.mjs', text: '' }],
  }))
  assert.ok(problems.some((problem) => problem.includes('tools/needed.mjs')))
})

test('an unregistered dispatcher-session script is red even when nothing imports it', () => {
  const problems = indexCoverageProblems(emptyFixture({
    indexSources: [{ path: '.agents/skills/dispatcher-sessions/scripts/new.mjs', text: '' }],
  }))
  assert.ok(problems.some((problem) => problem.includes('.agents/skills/dispatcher-sessions/assets/README.md does not list referenced file .agents/skills/dispatcher-sessions/scripts/new.mjs')))
})

test('an index path that does not exist is red', () => {
  const fixture = emptyFixture({ exists: (rel) => rel !== 'tools/missing.mjs' })
  fixture.readmes.find((readme) => readme.path === 'tools/README.md').text = '# Index\n\n[missing](missing.mjs)\n'
  const problems = indexCoverageProblems(fixture)
  assert.ok(problems.some((problem) => problem.includes('missing path tools/missing.mjs')))
})

test('a Source map missing a source file is red', () => {
  const problems = indexCoverageProblems(emptyFixture({
    sourceFiles: {
      'src/domains/plan': ['src/domains/plan/index.ts'],
      'src/domains/document': [],
      'src/store': [],
      'src/platform': [],
    },
  }))
  assert.ok(problems.some((problem) => problem.includes('Source map does not cover src/domains/plan/index.ts')))
})

test('the CLI prints a PASS for the architecture-map and index-coverage gates', () => {
  const result = spawnSync(process.execPath, ['tools/check-invariants.mjs'], { cwd: root, encoding: 'utf8', timeout: 180_000 })
  assert.equal(result.error, undefined)
  assert.match(result.stdout, /^PASS architecture-map$/m)
  assert.match(result.stdout, /^PASS index-coverage$/m)
  assert.doesNotMatch(result.stdout, /^FAIL architecture-map$/m)
  assert.doesNotMatch(result.stdout, /^FAIL index-coverage$/m)
})
