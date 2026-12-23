import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deltaProblems } from '../../scripts/ci/invariant-delta.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const DELTA_CLI = resolve(root, 'scripts/ci/invariant-delta.mjs')

/** One passing invariant used by the pure comparisons. */
function invariant(overrides = {}) {
  return {
    id: 'INV-A-1',
    severity: 'high',
    status: 'holds',
    owner: ['v0.6/T3'],
    sources: ['L1'],
    journeys: ['J-A'],
    checks: [{
      id: 'a-unit',
      lane: 'unit',
      env: 'default',
      state: 'passing',
      description: 'd',
      evidence: ['tests/a.test.mjs#a works'],
    }],
    reproductions: [],
    ...overrides,
  }
}

const journeys = {
  journeys: [
    { id: 'J-A', core: true, paths: ['src/feature/**'] },
  ],
}

function catalogOf(...records) {
  return { formatVersion: 2, invariants: records }
}

test('an unchanged pre-existing red is report-only', () => {
  const base = catalogOf(invariant({ status: 'violated', reproductions: [{ id: 'r1', evidence: ['tests/r.test.mjs#r'] }] }))
  const head = catalogOf(invariant({ status: 'violated', reproductions: [{ id: 'r1', evidence: ['tests/r.test.mjs#r'] }] }))
  const result = deltaProblems({ baseCatalog: base, headCatalog: head, headJourneys: journeys, changed: ['docs/README.md'] })
  assert.equal(result.affected.size, 0)
  assert.deepEqual(result.problems, [])
  assert.deepEqual(result.reportOnly, [{ id: 'INV-A-1', severity: 'high', status: 'violated' }])
})

test('a journey path change marks its invariant affected without inventing a regression', () => {
  const catalog = catalogOf(invariant())
  const result = deltaProblems({
    baseCatalog: catalog,
    headCatalog: structuredClone(catalog),
    headJourneys: journeys,
    changed: ['src/feature/app.ts'],
  })
  assert.deepEqual([...result.affected.keys()], ['INV-A-1'])
  assert.deepEqual(result.problems, [])
})

test('a passing check that becomes missing is a regression', () => {
  const head = catalogOf(invariant({ status: 'unverified', checks: [{ ...invariant().checks[0], state: 'missing', evidence: [] }] }))
  const result = deltaProblems({ baseCatalog: catalogOf(invariant()), headCatalog: head, headJourneys: journeys, changed: [] })
  assert.ok(result.problems.some((problem) => /passing check became missing/u.test(problem)), JSON.stringify(result.problems))
})

test('holds cannot regress without changing a passing check', () => {
  const head = catalogOf(invariant({ status: 'unverified', checks: [{ ...invariant().checks[0], state: 'blocked', evidence: [] }] }))
  const result = deltaProblems({ baseCatalog: catalogOf(invariant()), headCatalog: head, headJourneys: journeys, changed: [] })
  assert.ok(result.problems.some((problem) => /passing check became blocked/u.test(problem)))
  assert.ok(result.problems.some((problem) => /status regressed from holds to unverified/u.test(problem)))
})

test('dropping an evidence reference without touching the test is a regression', () => {
  const head = catalogOf(invariant({ checks: [{ ...invariant().checks[0], evidence: ['tests/a.test.mjs#renamed'] }] }))
  const result = deltaProblems({ baseCatalog: catalogOf(invariant()), headCatalog: head, headJourneys: journeys, changed: [] })
  assert.ok(result.problems.some((problem) => /evidence dropped without changing the owning lane/u.test(problem)), JSON.stringify(result.problems))
})

test('a moved evidence reference is allowed when its test file changed', () => {
  const head = catalogOf(invariant({ checks: [{ ...invariant().checks[0], evidence: ['tests/a.test.mjs#renamed'] }] }))
  const result = deltaProblems({
    baseCatalog: catalogOf(invariant()),
    headCatalog: head,
    headJourneys: journeys,
    changed: ['tests/a.test.mjs'],
  })
  assert.deepEqual(result.problems, [])
  assert.deepEqual([...result.affected.keys()], ['INV-A-1'])
})

test('a removed invariant is a regression', () => {
  const result = deltaProblems({ baseCatalog: catalogOf(invariant()), headCatalog: catalogOf(), headJourneys: journeys, changed: [] })
  assert.ok(result.problems.some((problem) => /invariant removed from the catalog/u.test(problem)))
})

test('an added invariant is affected but not a regression', () => {
  const base = catalogOf(invariant())
  const head = catalogOf(invariant(), invariant({ id: 'INV-B-1', status: 'unverified', checks: [{ ...invariant().checks[0], id: 'b-unit', state: 'missing', evidence: [] }] }))
  const result = deltaProblems({ baseCatalog: base, headCatalog: head, headJourneys: journeys, changed: [] })
  assert.deepEqual([...result.affected.keys()], ['INV-B-1'])
  assert.deepEqual(result.problems, [])
})

/** Run one git command in a fixture repository. */
function git(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${String(result.stderr)}`)
  return result.stdout
}

/** Commit one catalog into the fixture repository. */
function commitCatalog(cwd, value, message) {
  writeFileSync(join(cwd, 'tests/acceptance/invariants.json'), `${JSON.stringify(value, null, 2)}\n`)
  git(cwd, ['add', '.'])
  git(cwd, ['commit', '-q', '-m', message])
}

test('the CLI compares the merge base and writes its JSON decision', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'cowork-invariant-delta-'))
  try {
    mkdirSync(join(cwd, 'tests/acceptance'), { recursive: true })
    writeFileSync(join(cwd, 'tests/acceptance/journeys.json'), `${JSON.stringify(journeys, null, 2)}\n`)
    git(cwd, ['init', '-q', '-b', 'main'])
    commitCatalog(cwd, catalogOf(invariant()), 'base')
    const result = spawnSync('node', [DELTA_CLI, '--base', 'HEAD', '--head', 'HEAD', '--root', cwd], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /PASS invariant-delta/u)
    commitCatalog(cwd, catalogOf(invariant({ status: 'unverified', checks: [{ ...invariant().checks[0], state: 'missing', evidence: [] }] })), 'lose evidence')
    const jsonPath = join(cwd, 'delta.json')
    const failed = spawnSync('node', [DELTA_CLI, '--base', 'HEAD~1', '--head', 'HEAD', '--root', cwd, '--json', jsonPath], { encoding: 'utf8' })
    assert.equal(failed.status, 1, failed.stdout + failed.stderr)
    assert.match(failed.stderr, /FAIL invariant-delta/u)
    const decision = JSON.parse(readFileSync(jsonPath, 'utf8'))
    assert.equal(decision.formatVersion, 1)
    assert.ok(decision.problems.some((problem) => /passing check became missing/u.test(problem)))
    assert.deepEqual(decision.affected.map((row) => row.id), ['INV-A-1'])
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('an e2e reference may move only when its owning scenario module changed', () => {
  const base = catalogOf(invariant({ checks: [{ ...invariant().checks[0], lane: 'keyless-e2e', evidence: ['e2e:master-chain#route created a new topic'] }] }))
  const head = catalogOf(invariant({ checks: [{ ...invariant().checks[0], lane: 'keyless-e2e', evidence: ['e2e:master-chain#renamed check'] }] }))
  const unrelated = deltaProblems({
    baseCatalog: base,
    headCatalog: head,
    headJourneys: journeys,
    changed: ['tests/e2e/scenarios/another-scenario.mjs'],
  })
  assert.ok(unrelated.problems.some((problem) => /evidence dropped without changing the owning lane/u.test(problem)), JSON.stringify(unrelated.problems))
  const owning = deltaProblems({
    baseCatalog: base,
    headCatalog: head,
    headJourneys: journeys,
    changed: ['tests/e2e/scenarios/master-chain.mjs'],
  })
  assert.deepEqual(owning.problems, [])
})

test('a browser reference resolves through the manifest module, not the directory', () => {
  const base = catalogOf(invariant({ checks: [{ ...invariant().checks[0], lane: 'browser', env: 'browser', evidence: ['browser:panel#the panel check'] }] }))
  const head = catalogOf(invariant({ checks: [{ ...invariant().checks[0], lane: 'browser', env: 'browser', evidence: ['browser:panel#renamed'] }] }))
  const laneModules = { browser: new Map([['panel', 'tests/browser/scenarios/panel.mjs']]) }
  const manifestOnly = deltaProblems({
    baseCatalog: base,
    headCatalog: head,
    headJourneys: journeys,
    changed: ['tests/browser/manifest.json'],
    laneModules,
  })
  assert.ok(manifestOnly.problems.some((problem) => /evidence dropped without changing the owning lane/u.test(problem)), JSON.stringify(manifestOnly.problems))
  const owning = deltaProblems({
    baseCatalog: base,
    headCatalog: head,
    headJourneys: journeys,
    changed: ['tests/browser/scenarios/panel.mjs'],
    laneModules,
  })
  assert.deepEqual(owning.problems, [])
})
