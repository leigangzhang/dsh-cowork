import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  branchTotals,
  functionTotals,
  lineTotals,
  mergeLcovRecords,
  parseLcov,
  renderLcov,
  uncoveredLines,
} from '../../scripts/lib/coverage-lcov.mjs'
import { runCoverageCheck } from '../../scripts/lib/coverage-check.mjs'
import { fixtureBuild } from './build-fixture.mjs'
import { artifactIdentity } from '../../scripts/lib/build-record.mjs'
import { sha256 } from '../../scripts/lib/identity.mjs'
import { laneIdentityProblems, mergeCoverage } from '../../scripts/lib/coverage-merge.mjs'
import { CLIENT_BROWSER_BLOCKED } from '../../scripts/lib/client-coverage.mjs'
import { isTypeOnly, sourceFilesIn, validateOwnershipMap } from '../../scripts/lib/coverage-owners.mjs'
import { readJobFragments, renderModeSummary, reportBudgetWarnings, writeJobSummary } from '../../scripts/lib/job-summary.mjs'
import { runChecks, validateConfig } from '../../tools/doc-gate-engine.mjs'
import { formatModuleCoverageTable, renderUnitSummary } from '../../scripts/lib/gate-summary-fragments.mjs'
import {
  childTestEnvironment,
  coverageModuleRows,
  firstNotOkName,
  formatCoverageModuleTable,
  resolveJobs,
  runUnitCoverage,
  srcModuleOf,
  testFileBudgetWarnings,
  testFilesIn,
  testModuleOf,
  unitCoverageArgs,
} from '../../scripts/lanes/test-coverage.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const read = (rel) => readFileSync(resolve(root, rel), 'utf8')
const DEV_DRIVERS = []
const BROWSER_SOURCES = [
  'src/client/annotation-node.tsx',
  'src/client/annotation-styles.ts',
  'src/client/contracts.ts',
  'src/client/document/annotation-cards.tsx',
  'src/client/document/annotation-dom.ts',
  'src/client/document/annotation-draft-card.tsx',
  'src/client/document/annotation-layer.tsx',
  'src/client/document/annotation-preview-dom.tsx',
  'src/client/document/annotation-view.tsx',
  'src/client/document/block-editor.tsx',
  'src/client/document/comment-attachments.tsx',
  'src/client/document/comment-input.tsx',
  'src/client/document/document-hooks.tsx',
  'src/client/document/document-list.tsx',
  'src/client/document/document-outline.tsx',
  'src/client/document/document-panel.tsx',
  'src/client/document/document-tab-body.tsx',
  'src/client/document/document-tab-footer.tsx',
  'src/client/document/document-tab-header.tsx',
  'src/client/document/document-tab-unsupported.tsx',
  'src/client/document/document-tab.tsx',
  'src/client/document/edit-reply-box.tsx',
  'src/client/document/editable-cards.tsx',
  'src/client/document/editable-document.tsx',
  'src/client/document/editable-paper.tsx',
  'src/client/document/markdown-text.tsx',
  'src/client/document/thread-drawer.tsx',
  'src/client/inbox.tsx',
  'src/client/index.tsx',
  'src/client/list.tsx',
  'src/client/notice.tsx',
  'src/client/panel.tsx',
  'src/client/plan/activity-panel.tsx',
  'src/client/plan/activity-stream.tsx',
  'src/client/plan/memory-panel.tsx',
  'src/client/plan/panel-status.tsx',
  'src/client/plan/plan-dag-panels.tsx',
  'src/client/plan/plan-dag.tsx',
  'src/client/plan/plan-gantt.tsx',
  'src/client/plan/plan-list.tsx',
  'src/client/plan/plan-observe-bar.tsx',
  'src/client/plan/plan-panel.tsx',
  'src/client/plan/plan-run-params.tsx',
  'src/client/plan/plan-shell.tsx',
  'src/client/plan/plan-switch.tsx',
  'src/client/plan/plan-ui.tsx',
  'src/client/plan/plan-views.tsx',
  'src/client/plan/project-memory.tsx',
  'src/client/plan/resource.tsx',
  'src/client/plan/run-params.tsx',
  'src/client/plan/topic-inbox.tsx',
  'src/client/plan/topic-list.tsx',
  'src/client/plan/topic-panel.tsx',
  'src/client/ui/button.tsx',
  'src/client/ui/card.tsx',
  'src/client/ui/chip.tsx',
  'src/client/ui/empty-state.tsx',
  'src/client/ui/field.tsx',
  'src/client/ui/icon-button.tsx',
  'src/client/ui/menu.tsx',
  'src/client/ui/skeleton.tsx',
  'src/client/ui/tooltip.tsx',
  'src/client/work-item/annotation-pop.tsx',
  'src/client/work-item/attachment-preview.tsx',
  'src/client/work-item/comment-composer.tsx',
  'src/client/work-item/editor.tsx',
  'src/client/work-item/list.tsx',
  'src/client/work-item/panel-frames.tsx',
  'src/client/work-item/panel.tsx',
  'src/client/work-item/rail.tsx',
  'src/client/work-item/thread-card.tsx',
  'src/client/work-item/thread-list.tsx',
  'src/client/work-item/viewer-footer.tsx',
  'src/client/work-item/viewer-header.tsx',
  'src/client/work-item/viewer-side-tabs.tsx',
  'src/client/work-item/viewer-toolbar.tsx',
  'src/client/work-item/viewers/canvas.tsx',
  'src/client/work-item/viewers/diagram.tsx',
  'src/client/work-item/viewers/html.tsx',
  'src/client/work-item/viewers/markdown-view.tsx',
  'src/client/work-item/viewers/source-lines.tsx',
  'src/client/work-item/viewers/viewer-document.tsx',
]

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

/** A temp repository-shaped tree for the checker; no source code is executed. */
function tempProject() {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-coverage-check-'))
  const coverage = join(dir, 'coverage')
  const tools = join(dir, 'tools')
  const sources = join(dir, 'src')
  mkdirSync(coverage, { recursive: true })
  mkdirSync(tools, { recursive: true })
  mkdirSync(sources, { recursive: true })
  const paths = {
    map: join(tools, 'coverage-map.json'),
    debt: join(tools, 'coverage-debt.json'),
    browserFloors: join(tools, 'coverage-browser-floors.json'),
    unitReport: join(coverage, 'unit.lcov'),
    unitMeta: join(coverage, 'unit.json'),
    browserClient: join(coverage, 'client.json'),
    browserLcov: join(coverage, 'browser.lcov'),
  }
  const identity = { formatVersion: 1, resolved: { baseSha: 'base', headSha: 'abc' }, diff: { sha256: 'diff' }, porcelain: [] }
  const unitArtifact = { head: 'abc', dirty: false, gitStatus: [] }
  writeFileSync(join(sources, 'a.ts'), 'export const a = 1\n')
  writeFileSync(join(sources, 'c.ts'), 'export interface C { read(): number }\n')
  writeFileSync(join(sources, 'd.ts'), 'export const d = 1\n')
  writeFileSync(join(sources, 'b.tsx'), 'export const b = 1\n')
  writeJson(paths.map, {
    version: 1,
    files: [
      { path: 'src/a.ts', lane: 'unit' },
      { path: 'src/b.tsx', lane: 'browser' },
      { path: 'src/c.ts', lane: 'unit' },
      { path: 'src/d.ts', lane: 'unit' },
    ],
  })
  writeFileSync(paths.unitReport, [
    'TN:',
    'SF:src/a.ts',
    'DA:1,1',
    'DA:2,0',
    'BRDA:1,0,0,1',
    'BRDA:1,0,1,0',
    'FN:1,a',
    'FNDA:1,a',
    'end_of_record',
    'SF:src/d.ts',
    'DA:1,1',
    'end_of_record',
    '',
  ].join('\n'))
  writeJson(paths.unitMeta, {
    formatVersion: 1,
    lane: 'unit',
    exitCode: 0,
    artifact: unitArtifact,
    gateArtifact: identity,
  })
  writeJson(paths.debt, {
    version: 1,
    files: [{
      path: 'src/a.ts',
      uncoveredLines: [2],
      lines: { total: 2, covered: 1 },
      branches: { total: 2, covered: 1 },
      functions: { total: 1, covered: 1 },
    }],
  })
  writeJson(paths.browserClient, {
    artifact: { head: 'abc', gateArtifact: identity },
    files: [{
      file: 'src/b.tsx',
      status: 'counted',
      executableLines: 2,
      executedLines: 2,
      lineCoverage: 100,
      coveredLines: [1, 2],
      uncoveredLines: [],
      sourceLines: 2,
      totalFunctions: 1,
      executedFunctions: 1,
      functionCoverage: 100,
    }],
    summary: [],
  })
  writeFileSync(paths.browserLcov, 'TN:\nSF:src/b.tsx\nDA:1,1\nDA:2,1\nend_of_record\n')
  return {
    dir,
    paths,
    identity,
    unitArtifact,
    sourceFiles: ['src/a.ts', 'src/b.tsx', 'src/c.ts', 'src/d.ts'],
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

function check(project, options = {}) {
  return runCoverageCheck({
    cwd: project.dir,
    paths: project.paths,
    sourceFiles: project.sourceFiles,
    expectedTsx: ['src/b.tsx'],
    currentWorktree: project.unitArtifact,
    ...options,
  })
}

test('testFilesIn finds only .test.mjs below tests/, recursively', () => {
  const files = testFilesIn(resolve(root, 'tests'))
  assert.ok(files.length > 0)
  assert.deepEqual(files, [...files].sort())
  assert.ok(files.every((path) => path.endsWith('.test.mjs')))
  assert.ok(files.some((path) => path === join(root, 'tests', 'guards', 'coverage-policy.test.mjs')))
})

test('testFilesIn discovers a nested test and ignores support modules', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-test-discovery-'))
  try {
    mkdirSync(join(dir, 'nested', 'deeper'), { recursive: true })
    writeFileSync(join(dir, 'top.test.mjs'), "import test from 'node:test'\n")
    writeFileSync(join(dir, 'nested', 'alpha.test.mjs'), "import test from 'node:test'\n")
    writeFileSync(join(dir, 'nested', 'deeper', 'beta.test.mjs'), "import test from 'node:test'\n")
    writeFileSync(join(dir, 'nested', 'helper.mjs'), 'export const helper = 1\n')
    assert.deepEqual(testFilesIn(dir), [
      join(dir, 'nested', 'alpha.test.mjs'),
      join(dir, 'nested', 'deeper', 'beta.test.mjs'),
      join(dir, 'top.test.mjs'),
    ].sort())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('npm test points at a recursive test glob, not one top-level level', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.scripts?.test, 'node --test "tests/**/*.test.mjs"')
  assert.doesNotMatch(pkg.scripts.test, /tests\/\*\.mjs/)
})

test('unit coverage args run one file with both reporters and an absolute report', () => {
  const args = unitCoverageArgs('/repo/tests/app/entry.test.mjs', '/repo/coverage/raw/a.lcov')
  assert.ok(args.includes('--experimental-test-coverage'))
  assert.ok(args.includes('--test-coverage-include=src/**/*.ts'))
  assert.ok(args.includes('--test-reporter=lcov'))
  assert.ok(args.includes('--test-reporter-destination=/repo/coverage/raw/a.lcov'))
  assert.ok(args.includes('--test-reporter=spec'))
  assert.equal(args.filter((entry) => entry === '--test').length, 1)
  assert.deepEqual(args.slice(-1), ['/repo/tests/app/entry.test.mjs'])
  const withTap = unitCoverageArgs('/repo/tests/app/entry.test.mjs', '/repo/coverage/raw/a.lcov', '/repo/coverage/raw/a.tap')
  assert.ok(withTap.includes('--test-reporter=tap'))
  assert.ok(withTap.includes('--test-reporter-destination=/repo/coverage/raw/a.tap'))
  assert.deepEqual(withTap.slice(-1), ['/repo/tests/app/entry.test.mjs'])
})

test('the worker count is bounded and can be overridden', () => {
  assert.equal(resolveJobs({ jobs: '2', environment: {}, parallelism: 10 }), 2)
  assert.equal(resolveJobs({ environment: { COVERAGE_JOBS: '3' }, parallelism: 10 }), 3)
  assert.equal(resolveJobs({ jobs: '1', environment: { COVERAGE_JOBS: '9' }, parallelism: 10 }), 1)
  assert.equal(resolveJobs({ environment: {}, parallelism: 10 }), 6, 'the default is capped at six')
  assert.equal(resolveJobs({ environment: {}, parallelism: 4 }), 3, 'the default leaves one core for the parent')
  assert.equal(resolveJobs({ environment: {}, parallelism: 1 }), 1, 'a single core still gets one worker')
  assert.throws(() => resolveJobs({ jobs: '0' }), /positive integer/)
  assert.throws(() => resolveJobs({ jobs: 'many' }), /positive integer/)
})

test('the owner map classifies every source file exactly once', () => {
  const sources = sourceFilesIn(root)
  const map = JSON.parse(read('tools/coverage-map.json'))
  const result = validateOwnershipMap(map, sources)
  assert.deepEqual(result.failures, [])
  assert.equal(sources.length, 333)
  const byLane = { unit: 0, browser: 0, dev: 0 }
  for (const entry of map.files) byLane[entry.lane] += 1
  assert.deepEqual(byLane, { unit: 251, browser: 82, dev: 0 })
  assert.deepEqual(
    map.files.filter((entry) => entry.lane === 'dev').map((entry) => entry.path).sort(),
    DEV_DRIVERS,
  )
  assert.deepEqual(
    map.files.filter((entry) => entry.lane === 'browser').map((entry) => entry.path).sort(),
    BROWSER_SOURCES,
  )
  for (const entry of map.files.filter((candidate) => candidate.lane === 'dev')) {
    assert.ok(entry.reason.trim().length > 0)
    assert.ok(entry.exitWhen.trim().length > 0)
  }
  for (const entry of map.files.filter((candidate) => candidate.lane === 'browser')) {
    assert.ok(entry.reason.trim().length > 0, `${entry.path} browser entry needs a reason`)
    assert.equal(entry.note, 'docs/testing.md')
  }
  const contracts = map.files.find((entry) => entry.path === 'src/client/contracts.ts')
  assert.match(contracts.reason, /setClientService/)
  assert.match(contracts.reason, /browser floor/u)
})

test('the owner map rejects missing, duplicate, unknown, and invalid dev entries', () => {
  const sources = ['src/a.ts', 'src/b.tsx']
  const base = { version: 1, files: [{ path: 'src/a.ts', lane: 'unit' }, { path: 'src/b.tsx', lane: 'browser' }] }
  const missing = validateOwnershipMap({ version: 1, files: [base.files[0]] }, sources)
  assert.ok(missing.failures.some((failure) => failure.includes('src/b.tsx: source file has no coverage owner')))
  const duplicate = validateOwnershipMap({ version: 1, files: [...base.files, base.files[0]] }, sources)
  assert.ok(duplicate.failures.some((failure) => failure.includes('duplicate owner entry')))
  const unknown = validateOwnershipMap({ version: 1, files: [base.files[0], { path: 'src/b.tsx', lane: 'host' }] }, sources)
  assert.ok(unknown.failures.some((failure) => failure.includes('lane must be one of')))
  const devOutside = validateOwnershipMap({
    version: 1,
    files: [base.files[0], { path: 'src/b.tsx', lane: 'dev', reason: 'x', exitWhen: 'y' }],
  }, sources)
  assert.ok(devOutside.failures.some((failure) => failure.includes('dev lane is only for src/dev/')))
  const devNoExit = validateOwnershipMap({
    version: 1,
    files: [base.files[0], { path: 'src/dev/x.ts', lane: 'dev', reason: 'x' }],
  }, ['src/a.ts', 'src/dev/x.ts'])
  assert.ok(devNoExit.failures.some((failure) => failure.includes('dev entry needs exitWhen')))
  const blankReason = validateOwnershipMap({
    version: 1,
    files: [base.files[0], { path: 'src/b.tsx', lane: 'browser', reason: ' ' }],
  }, sources)
  assert.ok(blankReason.failures.some((failure) => failure.includes('reason must be a non-empty string')))
  const missingNote = validateOwnershipMap({
    version: 1,
    files: [base.files[0], { path: 'src/b.tsx', lane: 'browser', reason: 'x', note: 'missing-note.md' }],
  }, sources)
  assert.ok(missingNote.failures.some((failure) => failure.includes('note path does not exist')))
})

test('type-only detection follows type stripping, not a hand-written allowlist', () => {
  assert.equal(isTypeOnly(resolve(root, 'src/panel/api-types.ts')), true)
  assert.equal(isTypeOnly(resolve(root, 'src/panel/api.ts')), false)
  assert.equal(isTypeOnly(resolve(root, 'src/index.ts')), false)
})

test('every src TypeScript file is strip-compatible, so the loader keeps line numbers', () => {
  const files = sourceFilesIn(root).filter((path) => path.endsWith('.ts'))
  assert.ok(files.length > 0)
  for (const file of files) {
    assert.doesNotThrow(() => stripTypeScriptTypes(read(file)), `${file} needs the transform fallback`)
  }
})

test('LCOV merge is a union and render is deterministic', () => {
  const first = parseLcov([
    'TN:',
    'SF:src/a.ts',
    'FN:1,a',
    'FNDA:1,a',
    'DA:1,1',
    'DA:2,0',
    'BRDA:2,0,0,1',
    'BRDA:2,0,1,0',
    'end_of_record',
    '',
  ].join('\n'))
  const second = parseLcov([
    'TN:',
    'SF:src/a.ts',
    'FN:1,a',
    'FNDA:2,a',
    'DA:1,1',
    'DA:2,1',
    'BRDA:2,0,0,0',
    'BRDA:2,0,1,1',
    'end_of_record',
    '',
  ].join('\n'))
  const merged = mergeLcovRecords(first, second)
  const record = merged.get('src/a.ts')
  assert.deepEqual(lineTotals(record), { total: 2, covered: 2 })
  assert.deepEqual(branchTotals(record), { total: 2, covered: 2 })
  assert.deepEqual(functionTotals(record), { total: 1, covered: 1 })
  assert.deepEqual(uncoveredLines(record), [])
  assert.equal(renderLcov(merged), renderLcov(mergeLcovRecords(second, first)))
  assert.match(renderLcov(merged), /SF:src\/a\.ts\nFN:1,a\nFNDA:2,a\nFNF:1\nFNH:1\nBRDA:2,0,0,1\nBRDA:2,0,1,1\nBRF:2\nBRH:2\nDA:1,1\nDA:2,1\nLF:2\nLH:2\n/)
  assert.throws(() => parseLcov('DA:1,1\n'), /before SF/)
  assert.throws(() => parseLcov('TN:\nSF:a.ts\nDA:x,1\n'), /invalid LCOV DA/)
  assert.throws(() => parseLcov('TN:\nSF:a.ts\nend_of_record\nSF:a.ts\nend_of_record\n'), /duplicate record/)
})

test('a runtime source that no test loads fails instead of counting as 0%', () => {
  const project = tempProject()
  try {
    writeFileSync(project.paths.unitReport, [
      'TN:',
      'SF:src/a.ts',
      'DA:1,1',
      'DA:2,0',
      'end_of_record',
      '',
    ].join('\n'))
    const result = check(project)
    assert.ok(result.failures.some((failure) => failure.includes('src/d.ts: no runtime coverage recorded')))
    assert.ok(!result.failures.some((failure) => failure.includes('src/c.ts')))
  } finally {
    project.cleanup()
  }
})

test('the baseline ratchets line coverage and refuses an unlisted gap', () => {
  const project = tempProject()
  try {
    assert.deepEqual(check(project).failures, [])
    writeFileSync(project.paths.debt, JSON.stringify({ version: 1, files: [] }))
    assert.ok(check(project).failures.some((failure) => failure.includes('no baseline entry')))
    writeJson(project.paths.debt, {
      version: 1,
      files: [{
        path: 'src/a.ts',
        uncoveredLines: [],
        lines: { total: 2, covered: 2 },
        branches: { total: 2, covered: 2 },
        functions: { total: 1, covered: 1 },
      }],
    })
    assert.ok(check(project).failures.some((failure) => failure.includes('line coverage regressed')))
    writeJson(project.paths.debt, {
      version: 1,
      files: [{
        path: 'src/a.ts',
        uncoveredLines: [1, 2],
        lines: { total: 2, covered: 0 },
        branches: { total: 2, covered: 1 },
        functions: { total: 1, covered: 1 },
      }],
    })
    assert.ok(check(project).failures.some((failure) => failure.includes('line coverage improved')))
    writeJson(project.paths.debt, {
      version: 1,
      files: [{
        path: 'src/a.ts',
        uncoveredLines: [2],
        lines: { total: 2, covered: 1 },
        branches: { total: 2, covered: 2 },
        functions: { total: 1, covered: 2 },
      }],
    })
    const advisory = check(project)
    assert.deepEqual(advisory.failures, [], 'branch and function counts are recorded, not blocking')
  } finally {
    project.cleanup()
  }
})

test('updateDebt writes the reviewed baseline from the unit report', () => {
  const project = tempProject()
  try {
    rmSync(project.paths.debt, { force: true })
    const result = check(project, { updateDebt: true })
    assert.deepEqual(result.failures, [])
    const baseline = JSON.parse(readFileSync(project.paths.debt, 'utf8'))
    // `src/d.ts` is at 100%, so it needs no baseline entry; only the module
    // with uncovered lines is recorded.
    assert.deepEqual(baseline.files.map((entry) => entry.path), ['src/a.ts'])
    assert.deepEqual(baseline.files[0].uncoveredLines, [2])
    assert.equal(baseline.files[0].branches.covered, 1)
  } finally {
    project.cleanup()
  }
})

test('the layered check requires the browser lane, completeness, and one artifact identity', () => {
  const project = tempProject()
  try {
    const base = check(project, {
      requireBrowser: true,
      expectedArtifact: project.identity,
    })
    assert.deepEqual(base.failures, [])
    assert.equal(base.browser?.floors, 'observational')

    const missingLcov = tempProject()
    try {
      rmSync(missingLcov.paths.browserLcov, { force: true })
      const result = check(missingLcov, { requireBrowser: true, expectedArtifact: missingLcov.identity })
      assert.ok(result.failures.some((failure) => failure.includes('browser.lcov is missing')))
    } finally {
      missingLcov.cleanup()
    }

    const changed = { ...project.identity, diff: { sha256: 'other' } }
    const mismatch = check(project, { requireBrowser: true, expectedArtifact: changed })
    assert.ok(mismatch.failures.some((failure) => failure.includes('unit lane artifact identity does not match')))
    assert.ok(mismatch.failures.some((failure) => failure.includes('browser lane artifact identity does not match')))
  } finally {
    project.cleanup()
  }
})

test('browser line data must stay inside the mapped source', () => {
  const project = tempProject()
  try {
    const client = JSON.parse(readFileSync(project.paths.browserClient, 'utf8'))
    client.files[0] = {
      ...client.files[0],
      coveredLines: [1],
      uncoveredLines: [],
      executableLines: 2,
      sourceLines: 10,
    }
    writeJson(project.paths.browserClient, client)
    assert.ok(check(project, { requireBrowser: true, expectedArtifact: project.identity }).failures
      .some((failure) => failure.includes('do not add up')))
    client.files[0] = { ...client.files[0], coveredLines: [1, 12], uncoveredLines: [], executableLines: 2 }
    writeJson(project.paths.browserClient, client)
    assert.ok(check(project, { requireBrowser: true, expectedArtifact: project.identity }).failures
      .some((failure) => failure.includes('maps lines outside 1..10')))
    client.files[0] = { ...client.files[0], coveredLines: [1], uncoveredLines: [2], executableLines: 2 }
    writeJson(project.paths.browserClient, client)
    writeFileSync(project.paths.browserLcov, 'TN:\nSF:src/b.tsx\nDA:1,0\nDA:2,1\nend_of_record\n')
    assert.ok(check(project, { requireBrowser: true, expectedArtifact: project.identity }).failures
      .some((failure) => failure.includes('disagree on covered lines')))
    delete client.files[0].coveredLines
    writeJson(project.paths.browserClient, client)
    assert.ok(check(project, { requireBrowser: true, expectedArtifact: project.identity }).failures
      .some((failure) => failure.includes('no line arrays')))
  } finally {
    project.cleanup()
  }
})

test('a failing test file leaves no stale merged report', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-coverage-fail-'))
  try {
    const failing = join(dir, 'failing.test.mjs')
    writeFileSync(failing, "import test from 'node:test'\ntest('boom', () => { throw new Error('boom') })\n")
    const output = join(dir, 'out')
    mkdirSync(join(output, 'unit-raw'), { recursive: true })
    writeFileSync(join(output, 'unit.lcov'), 'TN:\nSF:src/stale.ts\nDA:1,1\nend_of_record\n')
    await assert.rejects(
      runUnitCoverage({ testFiles: [failing], outputDir: output, log: () => {}, environment: {} }),
      /unit coverage failed/,
    )
    assert.equal(existsSync(join(output, 'unit.lcov')), false, 'the stale merged report must be removed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a test process that writes no report fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-coverage-noreport-'))
  try {
    const passing = join(dir, 'passing.test.mjs')
    writeFileSync(passing, "import test from 'node:test'\ntest('passes', () => {})\n")
    const output = join(dir, 'out')
    await assert.rejects(
      runUnitCoverage({
        testFiles: [passing],
        outputDir: output,
        log: () => {},
        environment: {},
        argsFor: () => ['--test', passing],
      }),
      /wrote no LCOV report/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a report from another worktree is stale', () => {
  const project = tempProject()
  try {
    const stale = { ...project.unitArtifact, head: 'other' }
    assert.ok(check(project, { currentWorktree: stale }).failures
      .some((failure) => failure.includes('coverage report is stale')))
  } finally {
    project.cleanup()
  }
})

test('update-debt refuses newly uncovered lines without an explicit acceptance', () => {
  const project = tempProject()
  try {
    writeJson(project.paths.debt, {
      version: 1,
      files: [{
        path: 'src/a.ts',
        uncoveredLines: [],
        lines: { total: 2, covered: 2 },
        branches: { total: 2, covered: 1 },
        functions: { total: 1, covered: 1 },
      }],
    })
    const rejected = check(project, { updateDebt: true })
    assert.ok(rejected.failures.some((failure) => failure.includes('update-debt would add uncovered lines')))
    const kept = JSON.parse(readFileSync(project.paths.debt, 'utf8'))
    assert.deepEqual(kept.files.find((entry) => entry.path === 'src/a.ts').uncoveredLines, [])
    const accepted = check(project, { updateDebt: true, acceptRegression: true })
    assert.deepEqual(accepted.failures, [])
    const written = JSON.parse(readFileSync(project.paths.debt, 'utf8'))
    assert.deepEqual(written.files.find((entry) => entry.path === 'src/a.ts').uncoveredLines, [2])
  } finally {
    project.cleanup()
  }
})

test('a malformed or stale baseline is reported, not a crash', () => {
  const project = tempProject()
  try {
    writeJson(project.paths.debt, { version: 1, files: {} })
    assert.ok(check(project).failures.some((failure) => failure.includes('files array')))
    writeJson(project.paths.debt, { version: 99, files: [] })
    assert.ok(check(project).failures.some((failure) => failure.includes('version 1 and a files array')))
    writeJson(project.paths.debt, {
      version: 1,
      files: [
        { path: 'src/a.ts', uncoveredLines: [2] },
        { path: 'src/a.ts', uncoveredLines: [2] },
      ],
    })
    assert.ok(check(project).failures.some((failure) => failure.includes('duplicate baseline entry')))
    writeJson(project.paths.debt, {
      version: 1,
      files: [{ path: 'src/missing.ts', uncoveredLines: [] }],
    })
    assert.ok(check(project).failures.some((failure) => failure.includes('names no unit source file')))
  } finally {
    project.cleanup()
  }
})

test('a browser-owned file cannot invent a blocked status', () => {
  const project = tempProject()
  try {
    const client = JSON.parse(readFileSync(project.paths.browserClient, 'utf8'))
    client.files[0] = { ...client.files[0], status: 'blocked', blockedReason: 'invented' }
    writeJson(project.paths.browserClient, client)
    assert.ok(check(project, { requireBrowser: true, expectedArtifact: project.identity }).failures
      .some((failure) => failure.includes('not a known blocked surface')))
  } finally {
    project.cleanup()
  }
})

test('the reviewed browser floors cover every non-blocked browser-owned file', () => {
  const floors = JSON.parse(read('tools/coverage-browser-floors.json'))
  const map = JSON.parse(read('tools/coverage-map.json'))
  assert.equal(floors.version, 1)
  const browserOwned = map.files.filter((entry) => entry.lane === 'browser').map((entry) => entry.path)
  const expected = browserOwned.filter((file) => CLIENT_BROWSER_BLOCKED[file] === undefined).sort()
  assert.deepEqual(Object.keys(floors.files).sort(), expected, 'every non-blocked browser-owned file needs a floor')
  for (const [file, floor] of Object.entries(floors.files)) {
    assert.deepEqual(Object.keys(floor).sort(), ['functionCoverage', 'lineCoverage'], `${file} floor may only carry line and function values`)
    for (const [key, value] of Object.entries(floor)) {
      assert.ok(Number.isFinite(value) && value >= 0 && value <= 100, `${file}.${key} must be a number in 0..100`)
    }
  }
})

test('browser floors apply only when the reviewed file exists', () => {
  const project = tempProject()
  try {
    assert.deepEqual(check(project, { requireBrowser: true, expectedArtifact: project.identity }).failures, [])
    writeFileSync(project.paths.browserFloors, JSON.stringify({
      version: 1,
      files: { 'src/b.tsx': { lineCoverage: 100, functionCoverage: 100 } },
    }))
    assert.deepEqual(check(project, { requireBrowser: true, expectedArtifact: project.identity }).failures, [])
    writeFileSync(project.paths.browserFloors, JSON.stringify({
      version: 1,
      files: { 'src/b.tsx': { lineCoverage: 101 } },
    }))
    assert.ok(check(project, { requireBrowser: true, expectedArtifact: project.identity }).failures
      .some((failure) => failure.includes('must be a number in 0..100')))
    writeFileSync(project.paths.browserFloors, JSON.stringify({
      version: 1,
      files: { 'src/b.tsx': { lineCoverage: '100' } },
    }))
    assert.ok(check(project, { requireBrowser: true, expectedArtifact: project.identity }).failures
      .some((failure) => failure.includes('must be a number in 0..100')))
    writeFileSync(project.paths.browserFloors, JSON.stringify({
      version: 1,
      files: { 'src/not-owned.tsx': { lineCoverage: 100 } },
    }))
    assert.ok(check(project, { requireBrowser: true, expectedArtifact: project.identity }).failures
      .some((failure) => failure.includes('names no browser source file')))
    writeFileSync(project.paths.browserFloors, JSON.stringify({ version: 1, files: {} }))
    assert.ok(check(project, { requireBrowser: true, expectedArtifact: project.identity }).failures
      .some((failure) => failure.includes('reviewed browser floors are missing src/b.tsx')))
    writeFileSync(project.paths.browserFloors, JSON.stringify({
      version: 1,
      files: { 'src/b.tsx': { lineCoverage: 100 } },
    }))
    const client = JSON.parse(readFileSync(project.paths.browserClient, 'utf8'))
    client.files[0] = { ...client.files[0], lineCoverage: 99 }
    writeJson(project.paths.browserClient, client)
    assert.ok(check(project, { requireBrowser: true, expectedArtifact: project.identity }).failures
      .some((failure) => failure.includes('line 99% < 100%')))
  } finally {
    project.cleanup()
  }
})

/** One TS fixture with a line that always runs and a body that never does. */
function mappingFixture(dir) {
  const fixture = join(dir, 'fixture.ts')
  writeFileSync(fixture, [
    '// one',
    'export const value = 41',
    'export function used(n: number): number {',
    '  return n + value - 40',
    '}',
    'export function unused(): number {',
    '  return 99',
    '}',
    'export const executed = used(1)',
    '',
  ].join('\n'))
  return { fixture }
}

function runFixtureCoverage(hookPath, dir) {
  const report = join(dir, `report-${Date.now()}.lcov`)
  const relativeFixture = relative(root, join(dir, 'fixture.ts'))
  mkdirSync(dir, { recursive: true })
  const testFile = join(dir, `run-${basenameOf(hookPath)}.test.mjs`)
  writeFileSync(testFile, [
    "import test from 'node:test'",
    "test('loads', async () => {",
    `  await import(${JSON.stringify(`file://${hookPath}`)})`,
    "  const m = await import('./fixture.ts')",
    "  if (m.executed !== 2) throw new Error('bad fixture')",
    '})',
    '',
  ].join('\n'))
  const result = spawnSync(process.execPath, [
    '--experimental-test-coverage',
    `--test-coverage-include=${relativeFixture}`,
    '--test-reporter=lcov',
    `--test-reporter-destination=${report}`,
    '--test',
    testFile,
  ], { cwd: root, encoding: 'utf8', timeout: 30_000, env: childTestEnvironment(process.env) })
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  const records = parseLcov(readFileSync(report, 'utf8'))
  return [...records.values()][0]
}

function basenameOf(path) {
  return path.split('/').pop().replaceAll('.', '-')
}

test('the real hook maps executed and unexecuted lines exactly; a transform-only hook does not', () => {
  mkdirSync(join(root, 'coverage'), { recursive: true })
  const dir = mkdtempSync(join(root, 'coverage', 'mapping-probe-'))
  try {
    mappingFixture(dir)
    const mapped = runFixtureCoverage(resolve(root, 'tests/support/ts-hook.mjs'), dir)
    assert.equal(mapped.lines.get(4), 1, 'the called function body is covered')
    assert.equal(mapped.lines.get(7), 0, 'the uncalled function body is not covered')
    assert.equal(mapped.lines.get(8), 0, 'the uncalled function closing line is not covered')
    assert.equal(mapped.lines.get(9), 1, 'the executed assignment is covered')

    const noMapHook = join(dir, 'transform-hook.mjs')
    writeFileSync(noMapHook, [
      "import { register } from 'node:module'",
      "register('data:text/javascript,' + encodeURIComponent(`",
      "import { readFileSync } from 'node:fs'",
      "import { stripTypeScriptTypes } from 'node:module'",
      "import { fileURLToPath } from 'node:url'",
      'export async function load(url, context, nextLoad) {',
      "  if (url.startsWith('file:') && url.endsWith('.ts')) {",
      "    const source = readFileSync(fileURLToPath(url), 'utf8')",
      "    return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(source, { mode: 'transform' }) }",
      '  }',
      '  return nextLoad(url, context)',
      '}',
      '`))',
      '',
    ].join('\n'))
    const noMap = runFixtureCoverage(noMapHook, dir)
    assert.ok(noMap.lines.get(7) > 0, 'transform-only loading misattributes the uncalled line')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the unit collector produces an identical merged report at one and six workers', async () => {
  const files = [
    resolve(root, 'tests/app/entry.test.mjs'),
    resolve(root, 'tests/domains/topic/handoff.test.mjs'),
  ]
  const first = mkdtempSync(join(tmpdir(), 'cowork-coverage-first-'))
  const second = mkdtempSync(join(tmpdir(), 'cowork-coverage-second-'))
  try {
    const left = await runUnitCoverage({ testFiles: files, outputDir: first, log: () => {}, environment: {}, jobs: 1 })
    const right = await runUnitCoverage({ testFiles: files, outputDir: second, log: () => {}, environment: {}, jobs: 6 })
    const normalized = (path) => {
      const records = parseLcov(readFileSync(path, 'utf8'))
      const result = {}
      for (const [file, record] of records) {
        result[file] = {
          covered: [...record.lines].filter(([, count]) => count > 0).map(([line]) => line).sort(),
          uncovered: uncoveredLines(record),
        }
      }
      return result
    }
    assert.deepEqual(normalized(left.reportPath), normalized(right.reportPath))
    assert.deepEqual(readFileSync(left.reportPath), readFileSync(right.reportPath), 'LCOV bytes must not depend on concurrency')
    assert.ok(left.meta.diagnostics.branches.total > 0, 'branch/function counts stay observational diagnostics')
    assert.deepEqual(left.meta.totals, { lines: left.meta.totals.lines }, 'the stable summary is line coverage')
    assert.equal(left.meta.modules, right.meta.modules)
    assert.deepEqual(left.meta.totals, right.meta.totals)
    assert.equal(left.meta.jobs, 1)
    assert.equal(right.meta.jobs, 6)
    assert.ok(left.tests.get(files[0]).size > 0, 'the TAP sidecar proves the cited test names ran')
    const istanbulPath = join(first, 'istanbul', 'coverage-final.json')
    const istanbul = JSON.parse(readFileSync(istanbulPath, 'utf8'))
    assert.equal(left.meta.istanbul.report, 'coverage/istanbul/coverage-final.json')
    assert.equal(left.meta.istanbul.files, Object.keys(istanbul).length)
    assert.ok(left.meta.istanbul.files > 0, 'the unit lane writes the Istanbul map code-health reads')
    for (const entry of Object.values(istanbul)) {
      assert.equal(typeof entry.statementMap, 'object')
      assert.equal(typeof entry.s, 'object')
      assert.equal(typeof entry.fnMap, 'object')
      assert.equal(typeof entry.f, 'object')
    }
  } finally {
    rmSync(first, { recursive: true, force: true })
    rmSync(second, { recursive: true, force: true })
  }
})

test('evidence:coverage-merge refuses mismatched identities and missing reports', async () => {
  const project = tempProject()
  try {
    const build = await fixtureBuild(project.dir)
    const browser = JSON.parse(readFileSync(project.paths.browserClient, 'utf8'))
    browser.artifact.build = { ...artifactIdentity(build.record), generation: build.record.generation }
    browser.artifact.clientSha256 = sha256(readFileSync(join(build.packageRoot, 'lib/client.js')))
    browser.artifact.mapSha256 = sha256(readFileSync(join(build.packageRoot, 'lib/client.js.map')))
    writeJson(project.paths.browserClient, browser)
    const merged = mergeCoverage({
      cwd: project.dir,
      expectedArtifact: project.identity,
      currentWorktree: project.unitArtifact,
      checkOptions: { expectedTsx: ['src/b.tsx'] },
    })
    assert.equal(merged.ok, true, merged.failures.join('; '))
    assert.equal(existsSync(join(project.dir, 'coverage', 'layered.json')), true)

    const changed = { ...project.identity, diff: { sha256: 'other' } }
    const mismatch = mergeCoverage({
      cwd: project.dir,
      expectedArtifact: changed,
      currentWorktree: project.unitArtifact,
      checkOptions: { expectedTsx: ['src/b.tsx'] },
    })
    assert.equal(mismatch.ok, false)
    assert.ok(mismatch.failures.some((failure) => failure.includes('unit lane artifact identity does not match')))
    assert.ok(mismatch.failures.some((failure) => failure.includes('browser lane artifact identity does not match')))

    const unitMeta = JSON.parse(readFileSync(project.paths.unitMeta, 'utf8'))
    const client = JSON.parse(readFileSync(project.paths.browserClient, 'utf8'))
    const standaloneUnit = { ...unitMeta, gateArtifact: null }
    const standaloneClient = { ...client, artifact: { ...client.artifact, gateArtifact: null } }
    assert.deepEqual(laneIdentityProblems({ unitMeta: standaloneUnit, browserClient: standaloneClient }), [])
    assert.ok(laneIdentityProblems({
      unitMeta: standaloneUnit,
      browserClient: { ...standaloneClient, artifact: { ...standaloneClient.artifact, head: 'other' } },
    }).some((failure) => failure.includes('different HEADs')))
    assert.ok(laneIdentityProblems({ unitMeta, browserClient: standaloneClient })
      .some((failure) => failure.includes('did not measure one artifact identity')))

    rmSync(project.paths.browserClient, { force: true })
    const missing = mergeCoverage({ cwd: project.dir, currentWorktree: project.unitArtifact })
    assert.equal(missing.ok, false)
    assert.ok(missing.failures.some((failure) => failure.includes('coverage/client.json is missing')))
  } finally {
    project.cleanup()
  }
})

test('test modules take the first two directory levels below tests', () => {
  const cwd = '/repo'
  assert.equal(testModuleOf('/repo/tests/top.test.mjs', cwd), 'tests')
  assert.equal(testModuleOf('/repo/tests/client/panel.test.mjs', cwd), 'tests/client')
  assert.equal(testModuleOf('/repo/tests/domains/isolation/checkout.test.mjs', cwd), 'tests/domains/isolation')
  assert.equal(testModuleOf('/repo/tests/domains/isolation/deeper/x.test.mjs', cwd), 'tests/domains/isolation')
  assert.equal(testModuleOf('/repo/tests/domains/other/y.test.mjs', cwd), 'tests/domains/other')
  assert.equal(testModuleOf('/repo/outside.test.mjs', cwd), 'tests')
  assert.equal(srcModuleOf('src/index.ts'), 'src')
  assert.equal(srcModuleOf('src/client/api.ts'), 'src/client')
  assert.equal(srcModuleOf('src/client/document/view.tsx'), 'src/client')
})

test('firstNotOkName reads TAP first failure and falls back to output', () => {
  assert.equal(firstNotOkName('TAP version 13\nok 1 - good\nnot ok 2 - boom\nnot ok 3 - later\n'), 'boom')
  assert.equal(firstNotOkName('', '  not ok 1 - fallback name\n'), 'fallback name')
  assert.equal(firstNotOkName('TAP version 13\nok 1 - good\n'), null)
})

test('coverage module rows compute per-module percentages and handle empty data', () => {
  const records = parseLcov([
    'TN:',
    'SF:src/app/a.ts',
    'DA:1,1',
    'DA:2,0',
    'BRDA:1,0,0,1',
    'BRDA:1,0,1,0',
    'FN:1,a',
    'FNDA:1,a',
    'end_of_record',
    'SF:src/app/b.ts',
    'DA:1,1',
    'end_of_record',
    'SF:src/client/view.tsx',
    'DA:1,0',
    'DA:2,0',
    'end_of_record',
    'SF:src/index.ts',
    'DA:1,1',
    'end_of_record',
    '',
  ].join('\n'))
  const rows = coverageModuleRows(records)
  assert.deepEqual(rows.map((row) => row.module), ['src', 'src/app', 'src/client'])
  const app = rows.find((row) => row.module === 'src/app')
  assert.deepEqual(app, {
    module: 'src/app',
    files: 2,
    lines: { total: 3, covered: 2 },
    branches: { total: 2, covered: 1 },
    functions: { total: 1, covered: 1 },
  })
  const client = rows.find((row) => row.module === 'src/client')
  assert.deepEqual(client.branches, { total: 0, covered: 0 })
  const table = formatCoverageModuleTable(rows)
  assert.match(table, /^coverage by src module:$/mu)
  assert.match(table, /^  src\/app\s+2\s+66\.67%\s+50\.00%\s+100\.00%$/mu)
  assert.match(table, /^  src\/client\s+1\s+0\.00%\s+100\.00%\s+100\.00%$/mu)
  const summary = formatModuleCoverageTable(rows)
  assert.match(summary, /^\| Module \| Files \| Lines \| Branches \| Functions \|$/mu)
  assert.match(summary, /^\| `src\/app` \| 2 \| 66\.67% \| 50\.00% \| 100\.00% \|$/mu)
  assert.deepEqual(coverageModuleRows(new Map()), [])
  assert.match(formatCoverageModuleTable([]), /^coverage by src module:\n  module  files/u)
  assert.doesNotMatch(formatCoverageModuleTable([]), /src\//u)
})

test('the static job reports budget warnings alongside blocking checks', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-doc-budget-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const checks = JSON.parse(read('tools/workflow.json')).checks
  const index = checks.find(({ id }) => id === 'tools-index-budget')
  const markdown = checks.find(({ id }) => id === 'markdown-size')
  mkdirSync(join(dir, 'tools'))
  writeFileSync(join(dir, 'tools/README.md'), 'word '.repeat(index.maxWords + 1))
  const [[, errors, warnings]] = runChecks(dir, [index])
  assert.deepEqual(errors, [])
  assert.deepEqual(warnings, ['tools/README.md: 901 words, budget is 900'])
  writeFileSync(join(dir, 'tools/README.md'), 'word '.repeat(markdown.maxBytes))
  const [, [, hardErrors]] = runChecks(dir, [index, markdown])
  assert.match(hardErrors[0], /tools\/README.md: .* bytes, budget is 53248/u)
  const config = { version: 1, surfaces: [{ name: 'docs', patterns: ['*.md'], evidence: ['test'], why: 'fixture' }] }
  for (const invalid of [{ ...index, warnOn: 'maxLines' }, { ...markdown, warnOn: 'maxBytes' }]) {
    assert.match(validateConfig({ ...config, checks: [invalid] })[0], /invalid warnOn/u)
  }
  const environment = { DSH_SUMMARY_DIR: dir }
  const logs = []
  reportBudgetWarnings('static', warnings, { environment, log: (line) => logs.push(line) })
  assert.deepEqual(logs, [`WARN ${warnings[0]}`])
  const fragments = readJobFragments('static', { environment })
  for (const verdict of ['passed', 'failed']) {
    const ledger = { mode: 'static', summary: { verdict }, gates: [{ id: 'check-repo-rules', state: verdict }] }
    const summary = renderModeSummary({ mode: 'static', ledger, fragments })
    assert.match(summary, /\| budget \| warning \| - \| tools\/README.md: 901 words, budget is 900 \|/u)
    assert.ok(summary.includes(`static aggregate ${verdict}`))
  }
})

test('unit reports test line overruns once and preserves the job verdict', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-test-budget-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const nested = join(dir, 'tests', 'nested')
  mkdirSync(nested, { recursive: true })
  assert.throws(() => testFileBudgetWarnings(dir), /no test files/u)
  const atLimit = '//\n'.repeat(1200)
  writeFileSync(join(nested, 'fits.test.mjs'), atLimit)
  writeFileSync(join(nested, 'support.mjs'), atLimit + '//')
  assert.deepEqual(testFileBudgetWarnings(dir), [])
  writeFileSync(join(nested, 'over.test.mjs'), atLimit + '//')
  const warnings = testFileBudgetWarnings(dir)
  assert.deepEqual(warnings, ['tests/nested/over.test.mjs: 1201 lines, budget is 1200'])
  const environment = { DSH_SUMMARY_DIR: dir }
  const logs = []
  reportBudgetWarnings('unit', warnings, { environment, log: (line) => logs.push(line) })
  assert.deepEqual(logs, [`WARN ${warnings[0]}`])
  const fragments = readJobFragments('unit', { environment })
  for (const ok of [true, false]) {
    const unit = { ok, owner: { ok, covered: 1, total: 1, failures: [] }, modules: [] }
    const summary = renderModeSummary({ mode: 'unit', fragments: [...fragments, { job: 'unit', unit }] })
    assert.equal(summary.split(warnings[0]).length, 2)
    assert.ok(summary.includes(`| test-unit | ${ok ? 'passed' : 'failed'} |`))
  }
  reportBudgetWarnings('unit', [], { environment })
  assert.deepEqual(readJobFragments('unit', { environment })[0].budgetWarnings, [])
})

test('the unit summary keeps the module table in a details block and skips when unset', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-module-summary-'))
  const summaryPath = join(dir, 'summary.md')
  try {
    writeFileSync(summaryPath, '# Existing\n')
    const rows = coverageModuleRows(parseLcov('TN:\nSF:src/app/a.ts\nDA:1,1\nend_of_record\n'))
    const document = renderUnitSummary({
      unit: {
        ok: true,
        testFiles: 1,
        jobs: 1,
        durationMs: 12,
        modules: rows,
        owner: { ok: true, files: 1, covered: 1, total: 1, failures: [] },
      },
    })
    assert.equal(writeJobSummary(document, { environment: { GITHUB_STEP_SUMMARY: summaryPath } }), true)
    const content = readFileSync(summaryPath, 'utf8')
    assert.ok(content.startsWith('# Existing\n'))
    assert.match(content, /<details><summary>Coverage by src module<\/summary>/u)
    assert.match(content, /\| `src\/app` \| 1 \| 100\.00% \| 100\.00% \| 100\.00% \|/u)
    assert.equal(writeJobSummary(document, { environment: {} }), false)
    assert.equal(existsSync(join(dir, 'unset.md')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('unit coverage logs module blocks locally and in Actions without interleaving', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-module-logs-'))
  try {
    mkdirSync(join(dir, 'tests', 'client'), { recursive: true })
    mkdirSync(join(dir, 'tests', 'domains', 'isolation'), { recursive: true })
    const passing = "import test from 'node:test'\ntest('ok', () => {})\n"
    writeFileSync(join(dir, 'tests', 'client', 'a.test.mjs'), passing)
    writeFileSync(join(dir, 'tests', 'client', 'b.test.mjs'), passing)
    writeFileSync(join(dir, 'tests', 'domains', 'isolation', 'c.test.mjs'), passing)
    spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
    spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'add', '.'], { cwd: dir })
    spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'base'], { cwd: dir })
    const files = [
      join(dir, 'tests', 'client', 'a.test.mjs'),
      join(dir, 'tests', 'client', 'b.test.mjs'),
      join(dir, 'tests', 'domains', 'isolation', 'c.test.mjs'),
    ]
    const summaryPath = join(dir, 'step-summary.md')
    const localLogs = []
    const progressWrites = []
    await runUnitCoverage({
      cwd: dir,
      testFiles: files,
      outputDir: join(dir, 'out-local'),
      log: (line) => localLogs.push(line),
      environment: { GITHUB_STEP_SUMMARY: summaryPath },
      isTTY: false,
      progressWrite: (text) => progressWrites.push(text),
      jobs: 2,
    })
    assert.equal(existsSync(summaryPath), false, 'the collector leaves the job summary to the CLI writer')
    assert.deepEqual(progressWrites, [], 'non-TTY runs must not emit progress lines')
    assert.ok(!localLogs.join('\n').includes('\r'), 'non-TTY output must not use carriage-return refreshes')
    const localText = localLogs.join('\n')
    assert.match(localText, /^tests\/client  2 files  ok  \d+\.\d+s$/mu)
    assert.match(localText, /^tests\/domains\/isolation  1 files  ok  \d+\.\d+s$/mu)
    assert.ok(!localText.includes('::group::'), 'local terminal must not receive Actions group markers')
    assert.ok(!localText.includes('::endgroup::'))
    assert.ok(!/unit coverage: \d+\/\d+ test files/u.test(localText), 'the old per-10-file progress must be gone')

    const actionLogs = []
    await runUnitCoverage({
      cwd: dir,
      testFiles: files,
      outputDir: join(dir, 'out-actions'),
      log: (line) => actionLogs.push(line),
      environment: { GITHUB_ACTIONS: 'true' },
      jobs: 2,
    })
    const actionText = actionLogs.join('\n')
    assert.match(actionText, /^::group::tests\/client$/mu)
    assert.match(actionText, /^::group::tests\/domains\/isolation$/mu)
    assert.equal(actionLogs.filter((line) => line === '::endgroup::').length, 2)
    assert.match(actionText, /^tests\/client  2 files  ok  \d+\.\d+s$/mu)
    for (const module of ['tests/client', 'tests/domains/isolation']) {
      const start = actionLogs.indexOf(`::group::${module}`)
      const end = actionLogs.indexOf('::endgroup::', start)
      assert.ok(start >= 0 && end > start)
      assert.ok(actionLogs.slice(start, end).some((line) => line.startsWith(`${module}  `)))
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('unit coverage lists failing files and first not ok names under their module', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-module-fail-'))
  try {
    mkdirSync(join(dir, 'tests', 'client'), { recursive: true })
    writeFileSync(
      join(dir, 'tests', 'client', 'alpha.test.mjs'),
      "import test from 'node:test'\ntest('alpha failure', () => { throw new Error('alpha') })\n",
    )
    writeFileSync(
      join(dir, 'tests', 'client', 'beta.test.mjs'),
      "import test from 'node:test'\ntest('beta failure', () => { throw new Error('beta') })\n",
    )
    const logs = []
    await assert.rejects(
      runUnitCoverage({
        cwd: dir,
        testFiles: [
          join(dir, 'tests', 'client', 'alpha.test.mjs'),
          join(dir, 'tests', 'client', 'beta.test.mjs'),
        ],
        outputDir: join(dir, 'out'),
        log: (line) => logs.push(line),
        environment: {},
        jobs: 2,
      }),
      /unit coverage failed/,
    )
    const text = logs.join('\n')
    assert.match(text, /^tests\/client  2 files  FAIL  \d+\.\d+s$/mu)
    const moduleIndex = logs.findIndex((line) => /^tests\/client  2 files  FAIL/u.test(line))
    const alphaIndex = logs.findIndex((line) => line.includes('tests/client/alpha.test.mjs'))
    const betaIndex = logs.findIndex((line) => line.includes('tests/client/beta.test.mjs'))
    assert.ok(moduleIndex >= 0 && alphaIndex > moduleIndex && betaIndex > moduleIndex)
    assert.match(text, /first not ok: alpha failure/u)
    assert.match(text, /first not ok: beta failure/u)
    assert.ok(!text.includes('::group::'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
