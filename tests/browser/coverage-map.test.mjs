import test from 'node:test'
import assert from 'node:assert/strict'
import fs, { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildArtifact } from '../../scripts/build/build-artifact.mjs'
import { directoryDigest, readMeasurementClient } from '../../scripts/lib/build-record.mjs'
import { fixtureCompile, fixtureInputs } from '../guards/build-fixture.mjs'
import { fileURLToPath } from 'node:url'
import {
  CLIENT_BROWSER_BLOCKED,
  CLIENT_BROWSER_TSX,
  clientCoverageFromEntries,
  clientCoverageFromEntry,
  clientCoverageLcov,
  clientSourceFile,
  comboGeneratedRange,
  comboSectionIndex,
  coverageCompletenessFailures,
  coverageGateFailures,
  coverageNavigationGuard,
  flattenSourceMapSources,
  pluginBundleEntry,
} from '../../scripts/lib/client-coverage.mjs'
import { parseLcov, uncoveredLines } from '../../scripts/lib/coverage-lcov.mjs'

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** Encode one signed VLQ segment value. */
function vlq(value) {
  let number = value < 0 ? ((-value) << 1) | 1 : value << 1
  let encoded = ''
  do {
    let digit = number & 31
    number >>>= 5
    if (number > 0) digit |= 32
    encoded += BASE64[digit]
  } while (number > 0)
  return encoded
}

/**
 * Build a one-source v3 map where generated line N starts at source line N.
 * The mapper only needs line/column fidelity; this synthetic map exercises the
 * same `SourceMap.findOrigin` path as the real esbuild map.
 */
function syntheticMap(source, lines) {
  let previousSource = 0
  let previousSourceLine = 0
  let previousSourceColumn = 0
  const mappings = lines.map((sourceLine, generatedLine) => {
    const sourceDelta = 0 - previousSource
    const lineDelta = sourceLine - previousSourceLine
    const columnDelta = 0 - previousSourceColumn
    previousSource = 0
    previousSourceLine = sourceLine
    previousSourceColumn = 0
    return `${vlq(0)}${vlq(sourceDelta)}${vlq(lineDelta)}${vlq(columnDelta)}`
    // `generatedLine` is implicit: mappings are joined with ';'.
  }).join(';')
  return {
    version: 3,
    sources: [source],
    sourcesContent: [lines.map((_, line) => `source line ${line + 1}`).join('\n')],
    names: [],
    mappings,
  }
}

test('synthetic sourcemap maps executed lines and exposes a failing gate', () => {
  const text = [
    'const first = 1',
    'function Demo() {',
    '  return first',
    '}',
    '',
  ].join('\n')
  const map = syntheticMap('../src/client/demo.tsx', [0, 1, 2, 3, 4])
  const coveredUntil = text.indexOf('  return first')
  const report = clientCoverageFromEntry({
    entry: {
      url: 'http://127.0.0.1/client.js',
      source: text,
      functions: [{
        functionName: '(top-level)',
        ranges: [
          { startOffset: 0, endOffset: text.length, count: 1 },
          { startOffset: coveredUntil, endOffset: text.length, count: 0 },
        ],
      }],
    },
    sourceMapPayload: map,
    repoRoot: '/repo',
    mapDirectory: '/repo/lib',
    sourceExists: () => true,
  })
  const demo = report.files.find(file => file.file === 'src/client/demo.tsx')
  assert.ok(demo, 'the synthetic source appears in the report')
  assert.equal(demo.owner, 'browser')
  assert.equal(demo.status, 'counted')
  assert.equal(demo.executableLines, 4)
  assert.equal(demo.executedLines, 2)
  assert.equal(demo.totalFunctions, 1)
  assert.equal(demo.executedFunctions, 1)
  assert.deepEqual(coverageGateFailures(report, {
    'src/client/demo.tsx': { lineCoverage: 60 },
  }), ['src/client/demo.tsx: line 50% < 60%'])
  assert.deepEqual(coverageGateFailures(report, {
    'src/client/demo.tsx': { lineCoverage: 50, functionCoverage: 100 },
  }), [])
  assert.deepEqual(coverageGateFailures(report, {
    'src/client/missing.tsx': { lineCoverage: 100 },
  }), ['src/client/missing.tsx: missing from browser coverage report'])
})

test('each host combo maps its own generated offsets before merging hits', () => {
  const map = syntheticMap('/plugins/src/client/demo.tsx', [0, 1, 2])
  const firstUrl = 'http://127.0.0.1:9000/plugins/??dsh-project-cowork/client.js'
  const secondUrl = 'http://127.0.0.1:9001/plugins/??fixture/client.js,dsh-project-cowork/client.js'
  const firstMap = { version: 3, sections: [{ offset: { line: 0, column: 0 }, map }] }
  const other = syntheticMap('/plugins/src/client/foreign.tsx', [0])
  const secondMap = { version: 3, sections: [
    { offset: { line: 0, column: 0 }, map: other },
    { offset: { line: 1, column: 0 }, map },
  ] }
  const source = 'first\nsecond\nthird\n'
  const prefixed = `other\n${source}`
  const report = clientCoverageFromEntries({
    repoRoot: '/repo', sourceExists: () => true, sectionIndex: 0, sourceMapPayload: firstMap,
    sourceMaps: new Map([[firstUrl, firstMap], [secondUrl, secondMap]]),
    entries: [
      { url: firstUrl, source, functions: [{ functionName: 'first', ranges: [{ start: 0, end: 6, count: 1 }] }] },
      { url: secondUrl, source: prefixed, functions: [{ functionName: 'third', ranges: [{ start: 19, end: 25, count: 1 }] }] },
    ],
  })
  assert.deepEqual(report.files.map(({ file, coveredLines, totalFunctions }) => ({ file, coveredLines, totalFunctions })), [
    { file: 'src/client/demo.tsx', coveredLines: [1, 3], totalFunctions: 2 },
  ])
})

test('the mapped report renders LCOV with the same covered and uncovered lines', () => {
  const text = ['const first = 1', 'function Demo() {', '  return first', '}', ''].join('\n')
  const report = clientCoverageFromEntry({
    entry: {
      url: 'http://127.0.0.1/client.js',
      source: text,
      functions: [{
        functionName: '(top-level)',
        ranges: [
          { startOffset: 0, endOffset: text.length, count: 1 },
          { startOffset: text.indexOf('  return first'), endOffset: text.length, count: 0 },
        ],
      }],
    },
    sourceMapPayload: syntheticMap('../src/client/demo.tsx', [0, 1, 2, 3, 4]),
    repoRoot: '/repo',
    mapDirectory: '/repo/lib',
    sourceExists: () => true,
  })
  const demo = report.files.find(file => file.file === 'src/client/demo.tsx')
  const lcov = clientCoverageLcov(report)
  const record = parseLcov(lcov).get('src/client/demo.tsx')
  assert.ok(record, 'the browser LCOV carries the mapped file')
  assert.equal(record.lines.size, demo.executableLines)
  assert.deepEqual(uncoveredLines(record), demo.uncoveredLines)
  assert.deepEqual(
    [...record.lines].filter(([, count]) => count > 0).map(([line]) => line).sort((left, right) => left - right),
    demo.coveredLines,
  )
})

test('mapped lines outside the source content are dropped', () => {
  const text = ['const first = 1', 'function Demo() {', '  return first', '}', ''].join('\n')
  const map = syntheticMap('../src/client/demo.tsx', [0, 1, 2, 3, 10])
  const report = clientCoverageFromEntry({
    entry: {
      url: 'http://127.0.0.1/client.js',
      source: text,
      functions: [{ functionName: '(top-level)', ranges: [{ startOffset: 0, endOffset: text.length, count: 1 }] }],
    },
    sourceMapPayload: map,
    repoRoot: '/repo',
    mapDirectory: '/repo/lib',
    sourceExists: () => true,
  })
  const demo = report.files.find(file => file.file === 'src/client/demo.tsx')
  assert.equal(demo.sourceLines, 5)
  assert.equal(demo.executableLines, 4)
  assert.ok([...demo.coveredLines, ...demo.uncoveredLines].every(line => line >= 1 && line <= demo.sourceLines))
})

test('blocked notice renderer stays visible as a reason, never as covered', () => {
  const text = 'export function NoticeCard() {\n  return null\n}\n'
  const map = syntheticMap('../src/client/notice.tsx', [0, 1, 2, 3])
  const report = clientCoverageFromEntry({
    entry: {
      url: 'http://127.0.0.1/client.js',
      source: text,
      functions: [{ functionName: 'NoticeCard', ranges: [{ start: 0, end: text.length, count: 0 }] }],
    },
    sourceMapPayload: map,
    repoRoot: '/repo',
    mapDirectory: '/repo/lib',
    sourceExists: () => true,
  })
  const notice = report.files.find(file => file.file === 'src/client/notice.tsx')
  assert.equal(notice.status, 'blocked')
  assert.equal(notice.blockedReason, CLIENT_BROWSER_BLOCKED['src/client/notice.tsx'].reason)
  assert.equal(notice.executedLines, 0)
  assert.deepEqual(coverageGateFailures(report, {
    'src/client/notice.tsx': { lineCoverage: 100 },
  }), [])
})

test('completeness requires every expected TSX and a blocked notice entry', () => {
  assert.deepEqual(
    coverageCompletenessFailures({ files: [] }),
    CLIENT_BROWSER_TSX.map(file => `${file}: missing from browser coverage report`),
  )
  const counted = CLIENT_BROWSER_TSX
    .filter(file => file !== 'src/client/notice.tsx')
    .map(file => ({ file, status: 'counted', executableLines: 1 }))
  const blocked = {
    file: 'src/client/notice.tsx',
    status: 'blocked',
    blockedReason: CLIENT_BROWSER_BLOCKED['src/client/notice.tsx'].reason,
    executableLines: 1,
  }
  assert.deepEqual(coverageCompletenessFailures({ files: [...counted, blocked] }), [])
  assert.deepEqual(
    coverageCompletenessFailures({ files: [...counted, { ...blocked, status: 'counted' }] }),
    ['src/client/notice.tsx: expected blocked, got counted'],
  )
  assert.deepEqual(
    coverageCompletenessFailures({ files: [...counted, { ...blocked, blockedReason: '' }] }),
    ['src/client/notice.tsx: blocked entry needs a reason'],
  )
  assert.deepEqual(
    coverageCompletenessFailures({ files: [counted[0], counted[0]] }, ['src/client/index.tsx']),
    ['src/client/index.tsx: duplicate entry in browser coverage report'],
  )
})

test('browser TSX expectation matches the directory and carries the KI-40 trigger', () => {
  const clientRoot = new URL('../../src/client/', import.meta.url)
  const walk = (directory) => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const child = new URL(`${entry.name}${entry.isDirectory() ? '/' : ''}`, directory)
    if (entry.isDirectory()) return walk(child)
    return entry.name.endsWith('.tsx')
      ? [`src/client/${fileURLToPath(child).slice(fileURLToPath(clientRoot).length)}`]
      : []
  })
  const actual = walk(clientRoot).sort()
  assert.deepEqual([...CLIENT_BROWSER_TSX].sort(), actual)
  const blocked = CLIENT_BROWSER_BLOCKED['src/client/notice.tsx']
  assert.equal(blocked.issue, 'KI-40')
  assert.match(blocked.retireWhen, /sessionNotices/)
  const issues = readFileSync(new URL('../../docs/KNOWN_ISSUES.md', import.meta.url), 'utf8')
  assert.match(issues, /KI-40/)
  assert.match(issues, /sessionNotices/)
})

test('combo source paths stay bound to this plugin and indexed maps expose their sections', () => {
  assert.equal(
    clientSourceFile('/plugins/dsh-project-cowork/src/client/panel.tsx', '/repo', '/repo/lib', () => true),
    'src/client/panel.tsx',
  )
  assert.equal(
    clientSourceFile('/plugins/src/client/panel.tsx', '/repo', '/repo/lib', () => true),
    null,
    'an unqualified /plugins/src/client path is only accepted from a bound combo section',
  )
  assert.equal(
    clientSourceFile(
      '/plugins/src/client/panel.tsx',
      '/repo',
      '/repo/lib',
      () => true,
      { allowUnqualifiedPackage: true },
    ),
    'src/client/panel.tsx',
  )
  assert.equal(
    clientSourceFile('/plugins/@scope/other/src/client/panel.tsx', '/repo', '/repo/lib', () => true),
    null,
    'a same-named file from another scoped package must not be attributed here',
  )
  assert.equal(
    clientSourceFile('/plugins/other/src/client/panel.tsx', '/repo', '/repo/lib', () => true),
    null,
    'a same-named file from an unscoped sibling package must not be attributed here',
  )
  assert.equal(
    clientSourceFile('/plugins/@deepseek-ai/dsh-client-ui-chat/src/client/chat.tsx', '/repo', '/repo/lib', () => true),
    null,
  )
  assert.equal(
    clientSourceFile('../src/client/foreign.tsx', '/repo', '/repo/lib', () => false),
    null,
  )
  const regular = syntheticMap('../src/client/demo.tsx', [0, 1])
  const indexed = {
    version: 3,
    sections: [
      { offset: { line: 0, column: 0 }, map: regular },
      { offset: { line: 2, column: 0 }, map: syntheticMap('../src/client/notice.tsx', [0, 1]) },
    ],
  }
  assert.deepEqual(
    flattenSourceMapSources(indexed).map(entry => entry.source),
    ['../src/client/demo.tsx', '../src/client/notice.tsx'],
  )
  assert.deepEqual(
    flattenSourceMapSources(indexed, 1).map(entry => entry.source),
    ['../src/client/notice.tsx'],
  )
  assert.deepEqual(comboGeneratedRange(indexed, 1), { start: 2, end: Number.POSITIVE_INFINITY })
  assert.equal(comboSectionIndex(
    'http://127.0.0.1/plugins/??@scope/one/client.js,dsh-project-cowork/client.js&rev=r',
  ), 1)
  assert.equal(comboSectionIndex('http://127.0.0.1/plugins/??@scope/one/client.js'), null)
})

test('one combo section is mapped end to end without leaking the adjacent section', () => {
  const text = [
    'const first = 1',
    'const second = 2',
    'function Second() {',
    '  return second',
    '}',
    '',
  ].join('\n')
  const indexed = {
    version: 3,
    sections: [
      { offset: { line: 0, column: 0 }, map: syntheticMap('../src/client/first.tsx', [0, 1]) },
      { offset: { line: 2, column: 0 }, map: syntheticMap('../src/client/second.tsx', [0, 1, 2]) },
    ],
  }
  const secondStart = text.indexOf('function Second')
  const report = clientCoverageFromEntry({
    entry: {
      url: 'http://127.0.0.1/plugins/??@scope/one/client.js,dsh-project-cowork/client.js',
      source: text,
      functions: [
        { functionName: 'first', ranges: [{ startOffset: 0, endOffset: secondStart, count: 1 }] },
        { functionName: 'Second', ranges: [{ startOffset: secondStart, endOffset: text.length, count: 1 }] },
      ],
    },
    sourceMapPayload: indexed,
    repoRoot: '/repo',
    mapDirectory: '/repo/lib',
    sourceExists: () => true,
    sectionIndex: 1,
  })
  assert.deepEqual(report.files.map(file => file.file), ['src/client/second.tsx'])
  const second = report.files[0]
  assert.equal(second.executableLines, 3, 'generated lines 2..4 map to the second section only')
  assert.equal(second.executedLines, 3)
  assert.equal(second.totalFunctions, 1, 'a function starting outside the section is not mapped')
  assert.equal(second.uncoveredLines.length, 0)
})

test('the bundle selector accepts the combo containing this plugin and rejects host scripts', () => {
  assert.equal(pluginBundleEntry([
    { url: 'http://127.0.0.1/assets/app.js', source: 'host app' },
    {
      url: 'http://127.0.0.1/plugins/??@scope/one/client.js,dsh-project-cowork/client.js&rev=r',
      source: 'window.__ModuleLoader__.load({ id: "dsh-project-cowork" })',
    },
  ])?.url, 'http://127.0.0.1/plugins/??@scope/one/client.js,dsh-project-cowork/client.js&rev=r')
  assert.equal(pluginBundleEntry([{ url: 'http://127.0.0.1/loader.js', source: 'host' }]), null)
  // A lazily loaded chunk uses the same loader registration and package id but
  // is not a section of the main bundle's source map.
  assert.equal(pluginBundleEntry([
    {
      url: 'http://127.0.0.1/plugins/dsh-project-cowork/client.excalidraw.js?rev=r',
      source: 'window.__ModuleLoader__.load({ id: "dsh-project-cowork", chunk: "client.excalidraw.js" })',
    },
  ]), null)
  assert.equal(pluginBundleEntry([
    {
      url: 'http://127.0.0.1/plugins/dsh-project-cowork/client.excalidraw.js?rev=r',
      source: 'window.__ModuleLoader__.load({ id: "dsh-project-cowork", chunk: "client.excalidraw.js" })',
    },
    {
      url: 'http://127.0.0.1/plugins/??@scope/one/client.js,dsh-project-cowork/client.js&rev=r',
      source: 'window.__ModuleLoader__.load({ id: "dsh-project-cowork" })',
    },
  ])?.url, 'http://127.0.0.1/plugins/??@scope/one/client.js,dsh-project-cowork/client.js&rev=r')
})

test('raw range lists clamp to the bundle and ignore empty or inverted offsets', () => {
  const text = ['alpha', 'beta'].join('\n')
  const report = clientCoverageFromEntry({
    entry: {
      url: 'http://127.0.0.1/client.js',
      source: text,
      ranges: [
        { startOffset: -8, endOffset: 5, count: 1 },
        { startOffset: 6, endOffset: 6, count: 1 },
        { startOffset: 20, endOffset: 4, count: 1 },
        { startOffset: 12, endOffset: 20, count: 1 },
        { startOffset: 8, endOffset: 30, count: 0 },
      ],
    },
    sourceMapPayload: syntheticMap('../src/client/ranges.ts', [0, 1]),
    repoRoot: '/repo',
    mapDirectory: '/repo/lib',
    sourceExists: () => true,
  })
  const file = report.files.find(item => item.file === 'src/client/ranges.ts')
  assert.ok(file, 'the range-only entry still maps its source')
  assert.equal(file.executableLines, 2)
  assert.equal(file.executedLines, 1)
  assert.deepEqual(file.coveredLines, [1])
  assert.deepEqual(file.uncoveredLines, [2])
})

test('the innermost range decides whether a line is covered', () => {
  const text = ['outer', 'inner'].join('\n')
  const report = clientCoverageFromEntry({
    entry: {
      url: 'http://127.0.0.1/client.js',
      source: text,
      ranges: [
        { startOffset: 0, endOffset: text.length, count: 1 },
        { startOffset: text.indexOf('inner'), endOffset: text.length, count: 0 },
      ],
    },
    sourceMapPayload: syntheticMap('../src/client/nested.ts', [0, 1]),
    repoRoot: '/repo',
    mapDirectory: '/repo/lib',
    sourceExists: () => true,
  })
  const file = report.files.find(item => item.file === 'src/client/nested.ts')
  assert.ok(file)
  assert.equal(file.lineCoverage, 50)
  assert.deepEqual(file.coveredLines, [1])
  assert.deepEqual(file.uncoveredLines, [2])
})

test('function ranges outside the generated text are ignored', () => {
  const text = 'const x = 1\n'
  const report = clientCoverageFromEntry({
    entry: {
      url: 'http://127.0.0.1/client.js',
      source: text,
      functions: [
        { functionName: 'negative', ranges: [{ startOffset: -8, endOffset: -1, count: 1 }] },
        { functionName: 'past-end', ranges: [{ startOffset: text.length + 3, endOffset: text.length + 8, count: 1 }] },
        { functionName: 'missing-ranges' },
      ],
    },
    sourceMapPayload: syntheticMap('../src/client/functions.ts', [0]),
    repoRoot: '/repo',
    mapDirectory: '/repo/lib',
    sourceExists: () => true,
  })
  const file = report.files.find(item => item.file === 'src/client/functions.ts')
  assert.ok(file)
  assert.equal(file.totalFunctions, 0)
  assert.equal(file.executedLines, 0)
})

test('a function mapped twice stays executed when either range entry executed', () => {
  const text = 'function Demo() { return 1 }\n'
  const report = clientCoverageFromEntry({
    entry: {
      url: 'http://127.0.0.1/client.js',
      source: text,
      functions: [
        { functionName: 'Demo', ranges: [{ startOffset: 0, endOffset: text.length, count: 1 }] },
        { functionName: 'Demo', ranges: [{ startOffset: 0, endOffset: text.length, count: 0 }] },
      ],
    },
    sourceMapPayload: syntheticMap('../src/client/duplicate.ts', [0, 1]),
    repoRoot: '/repo',
    mapDirectory: '/repo/lib',
    sourceExists: () => true,
  })
  const file = report.files.find(item => item.file === 'src/client/duplicate.ts')
  assert.ok(file)
  assert.equal(file.totalFunctions, 1)
  assert.equal(file.executedFunctions, 1)
})

test('coverage phases union so a reload cannot erase earlier execution', () => {
  const text = ['const first = 1', 'function Demo() {', '  return first', '}', ''].join('\n')
  const bodyStart = text.indexOf('  return first')
  const map = syntheticMap('../src/client/phase.tsx', [0, 1, 2, 3, 4])
  // The first document ran only the declarations; the reloaded document ran
  // only the body. A single phase would report one half; the union reports both.
  const beforeReload = {
    url: 'http://127.0.0.1/client.js',
    source: text,
    functions: [{
      functionName: '(top-level)',
      ranges: [
        { startOffset: 0, endOffset: text.length, count: 1 },
        { startOffset: bodyStart, endOffset: text.length, count: 0 },
      ],
    }],
  }
  const afterReload = {
    url: 'http://127.0.0.1/client.js',
    source: text,
    functions: [{
      functionName: '(top-level)',
      ranges: [
        { startOffset: 0, endOffset: text.length, count: 1 },
        { startOffset: 0, endOffset: bodyStart, count: 0 },
      ],
    }],
  }
  const options = {
    sourceMapPayload: map,
    repoRoot: '/repo',
    mapDirectory: '/repo/lib',
    sourceExists: () => true,
  }
  const secondOnly = clientCoverageFromEntry({ ...options, entry: afterReload })
  const secondFile = secondOnly.files.find(file => file.file === 'src/client/phase.tsx')
  assert.ok(secondFile)
  assert.equal(secondFile.executedLines, 2, 'one phase alone cannot see the earlier document')

  const union = clientCoverageFromEntries({ ...options, entries: [beforeReload, afterReload] })
  const file = union.files.find(entry => entry.file === 'src/client/phase.tsx')
  assert.ok(file)
  assert.equal(file.executableLines, 4)
  assert.equal(file.executedLines, 4)
  assert.deepEqual(file.uncoveredLines, [])
  assert.equal(file.executedFunctions, 1)
  assert.deepEqual(coverageGateFailures(union, {
    'src/client/phase.tsx': { lineCoverage: 100, functionCoverage: 100 },
  }), [])
})

/** A page-shaped observer whose main-frame navigations the test controls. */
function fakeNavigator() {
  const main = {}
  const child = {}
  const listeners = []
  const page = {
    mainFrame: () => main,
    on(event, handler) { listeners.push({ event, handler }) },
  }
  const navigate = (frame) => {
    for (const listener of listeners) {
      if (listener.event === 'framenavigated') listener.handler(frame)
    }
  }
  return { page, main, child, navigate }
}

test('the coverage navigation guard rejects every undeclared navigation count', () => {
  const first = fakeNavigator()
  const firstGuard = coverageNavigationGuard(first.page)
  firstGuard.assertFirstEmpty()
  first.navigate(first.main)
  assert.throws(() => firstGuard.assertFirstEmpty(), /phase one recorded 1 navigation/)

  const zero = fakeNavigator()
  const zeroGuard = coverageNavigationGuard(zero.page)
  zeroGuard.enterSecond()
  assert.throws(() => zeroGuard.assertSecondReloadOnly(), /phase two recorded 0 navigation/)

  const two = fakeNavigator()
  const twoGuard = coverageNavigationGuard(two.page)
  twoGuard.enterSecond()
  two.navigate(two.main)
  two.navigate(two.main)
  assert.throws(() => twoGuard.assertSecondReloadOnly(), /phase two recorded 2 navigation/)

  // Exactly one main-frame navigation passes, and a subframe does not count.
  const one = fakeNavigator()
  const oneGuard = coverageNavigationGuard(one.page)
  oneGuard.enterSecond()
  one.navigate(one.child)
  one.navigate(one.main)
  oneGuard.assertSecondReloadOnly()
})

test('an entry with an empty function list needs no range list', () => {
  const text = 'const value = 1\n'
  const report = clientCoverageFromEntry({
    entry: {
      url: 'http://127.0.0.1/client.js',
      source: text,
      functions: [],
    },
    sourceMapPayload: syntheticMap('../src/client/empty-ranges.ts', [0, 1]),
    repoRoot: '/repo',
    mapDirectory: '/repo/lib',
    sourceExists: () => true,
  })
  const file = report.files.find(item => item.file === 'src/client/empty-ranges.ts')
  assert.ok(file)
  assert.equal(file.totalFunctions, 0)
  assert.equal(file.executedLines, 0)
  assert.ok(file.executableLines > 0)
})

const PLUGIN = 'dsh-project-cowork'
const OTHER = '@scope/other'
const REVISION = '0123456789ab'
const CLIENT_FILE = 'src/client/demo.tsx'
const CLIENT_JS = 'first();\nsecond();\n'
const CLIENT_FRAGMENT = CLIENT_JS + ';\n'
const COMBO_ORIGIN = 'http://127.0.0.1:9000'

async function measuredClient(t, { file = CLIENT_FILE, extraSources = [], js = CLIENT_JS + '//# sourceMappingURL=client.js.map\n' } = {}) {
  const repoRoot = realpathSync(mkdtempSync(join(tmpdir(), 'coverage-build-')))
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }))
  fixtureInputs(repoRoot)
  mkdirSync(dirname(join(repoRoot, file)), { recursive: true })
  const map = syntheticMap('../'.repeat(6) + file, [0, 1])
  map.sources.push(...extraSources)
  map.sourcesContent.push(...extraSources.map(() => 'other'))
  writeFileSync(join(repoRoot, file), map.sourcesContent[0])
  const build = await buildArtifact({
    cwd: repoRoot,
    mode: 'measurement',
    compile(options) {
      fixtureCompile(options)
      writeFileSync(join(options.lib, 'client.js'), js)
      writeFileSync(join(options.lib, 'client.js.map'), JSON.stringify(map))
    },
  })
  const served = {
    ...map,
    sources: map.sources.map(source => new URL(source, 'http://dsh.invalid/plugins/dsh-project-cowork/client.js.map').pathname),
  }
  return { repoRoot, mapDirectory: join(build.packageRoot, 'lib'), served }
}

function combo(build, ids, origin = COMBO_ORIGIN) {
  const query = extension => '??' + ids.map(id => id + '/client.js' + extension).join(',') + '&rev=' + REVISION
  const url = origin + '/plugins/' + query('')
  const sections = []
  let source = ''
  for (const id of ids) {
    const map = id === PLUGIN ? build.served : syntheticMap('/src/client/demo.tsx', [0])
    sections.push({ offset: { line: source.split('\n').length - 1, column: 0 }, map })
    source += id === PLUGIN ? CLIENT_FRAGMENT : 'neighbor();\n;\n'
  }
  source += '//# sourceMappingURL=' + query('.map') + '\n'
  return { url, source, payload: { version: 3, file: 'client.js', sections }, index: ids.indexOf(PLUGIN) }
}

function measuredReport(build, combos, entries) {
  const first = combos[0]
  return clientCoverageFromEntries({
    repoRoot: build.repoRoot,
    mapDirectory: build.mapDirectory,
    entries,
    sourceMapPayload: first.payload,
    sourceMaps: new Map(combos.map(({ url, payload }) => [url, payload])),
    sectionIndex: first.index,
  })
}

function coveredEntry({ url, source }, token) {
  const start = source.indexOf(token)
  assert.ok(start >= 0)
  return { url, source, functions: [{ functionName: token, ranges: [{ start, end: start + token.length, count: 1 }] }] }
}

test('measured combos recover relocated paths and union only their own lines and functions', async (t) => {
  const build = await measuredClient(t)
  const first = combo(build, [OTHER, PLUGIN, 'last'])
  const second = combo(build, [PLUGIN, OTHER], 'http://127.0.0.1:9001')
  const entries = [
    coveredEntry(first, 'neighbor()'),
    coveredEntry(first, 'first()'),
    coveredEntry(second, 'second()'),
  ]
  const report = measuredReport(build, [first, second], entries)
  assert.deepEqual(coverageCompletenessFailures(report, [CLIENT_FILE]), [])
  assert.deepEqual(report.files.map(file => file.file), [CLIENT_FILE])
  assert.deepEqual(report.files[0].coveredLines, [1, 2])
  assert.equal(report.files[0].totalFunctions, 2)
  assert.equal(report.files[0].executedFunctions, 2)
})

test('measured combos reject equal-length script replacement under the same URL', async (t) => {
  const build = await measuredClient(t)
  const first = combo(build, [PLUGIN])
  const changed = { ...first, source: first.source.replace('second()', 'change()') }
  assert.equal(changed.source.length, first.source.length)
  assert.throws(() => measuredReport(build, [first], [coveredEntry(first, 'first()'), coveredEntry(changed, 'change()')]))
})

test('measured combos exclude the trailer and reject unknown script boundaries', async (t) => {
  const build = await measuredClient(t, { js: CLIENT_JS + '//# sourceMappingURL=old.map\r\n//# sourceURL=old.js\r\n' })
  const last = combo(build, [OTHER, PLUGIN])
  const report = measuredReport(build, [last], [coveredEntry(last, 'sourceMappingURL')])
  assert.deepEqual(report.files[0].coveredLines, [])
  assert.equal(report.files[0].totalFunctions, 0)
  for (const source of [
    last.source.trimEnd(),
    last.source.replace(REVISION, 'fedcba987654'),
    last.source.replace('client.js.map', 'client.js'),
  ]) {
    assert.throws(() => measuredReport(build, [last], [{ ...coveredEntry(last, 'first()'), source }]), /trailer|script/)
  }
  const duplicate = structuredClone(last)
  duplicate.source = duplicate.source.replace('neighbor();\n;\n', CLIENT_FRAGMENT)
  duplicate.payload.sections[1].offset.line += 1
  assert.throws(() => measuredReport(build, [duplicate], [coveredEntry(duplicate, 'first()')]), /script/)
  for (const position of [1, 2]) {
    for (const delta of [-1, 1]) {
      const changed = combo(build, [OTHER, PLUGIN, 'last'])
      changed.payload.sections[position].offset.line += delta
      assert.throws(() => measuredReport(build, [changed], [coveredEntry(changed, 'first()')]), /boundary|script/)
    }
  }
})

test('measured combos require a unique package, exact query and the matching full map', async (t) => {
  const build = await measuredClient(t)
  const first = combo(build, [OTHER, PLUGIN])
  for (const url of [
    first.url.replace(OTHER, PLUGIN),
    first.url.replace('/client.js,', ','),
    first.url.replace('/client.js,', '/client.js.map,'),
    first.url.replace(OTHER, '@scope%2Fother'),
    first.url.replace('/plugins/', '/other/'),
    first.url + '&rev=' + REVISION,
    first.url + '#fragment',
  ]) {
    const changed = { ...first, url }
    assert.throws(() => measuredReport(build, [changed], [coveredEntry(changed, 'first()')]), /URL|resources/)
  }
  const missing = structuredClone(first)
  missing.payload.sections.pop()
  assert.throws(() => measuredReport(build, [missing], [coveredEntry(missing, 'first()')]), /source map/)
  const incorrect = { ...first, index: 0 }
  assert.throws(() => measuredReport(build, [incorrect], [coveredEntry(incorrect, 'first()')]), /reference/)
  for (const change of [{ mappings: 'AAAA' }, { names: ['foreign'] }, { sourcesContent: ['different'] }]) {
    const forged = { ...build, served: { ...build.served, ...change } }
    const one = combo(forged, [PLUGIN])
    const two = combo(forged, [OTHER, PLUGIN])
    assert.throws(() => measuredReport(build, [one, two], [coveredEntry(one, 'first()'), coveredEntry(two, 'second()')]), /source map differs/)
  }
})

test('measured combos never fall back to a qualified path on an invalid measurement directory', async (t) => {
  const build = await measuredClient(t)
  const qualified = '/plugins/' + PLUGIN + '/' + CLIENT_FILE
  const first = combo({ ...build, served: { ...build.served, sources: [qualified] } }, [PLUGIN])
  const input = {
    repoRoot: build.repoRoot,
    sourceMaps: new Map([[first.url, first.payload]]),
    sourceMapPayload: first.payload,
    entries: [coveredEntry(first, 'first()')],
    sectionIndex: 0,
  }
  assert.equal(clientSourceFile(qualified, build.repoRoot), CLIENT_FILE)
  assert.throws(() => clientCoverageFromEntries(input), /measurement directory/)
  for (const mapDirectory of [join(build.repoRoot, 'lib'), build.mapDirectory + '/.', build.mapDirectory + '-stale']) {
    assert.throws(() => clientCoverageFromEntries({ ...input, mapDirectory }), /wrong measurement/)
  }
  assert.throws(() => clientCoverageFromEntries({ ...input, mapDirectory: build.mapDirectory, sourceExists: () => true }), /synthetic probe/)
  const pure = clientCoverageFromEntries({ ...input, sourceExists: () => true })
  assert.equal(pure.files[0].file, CLIENT_FILE)
})

test('measured combos reject changes to either build file and stale client source content', async (t) => {
  const build = await measuredClient(t)
  const first = combo(build, [PLUGIN])
  for (const name of ['client.js', 'client.js.map']) {
    const path = join(build.mapDirectory, name)
    const bytes = readFileSync(path)
    writeFileSync(path, Buffer.alloc(bytes.length))
    assert.throws(() => measuredReport(build, [first], [coveredEntry(first, 'first()')]), /artifact hash/)
    writeFileSync(path, bytes)
  }
  writeFileSync(join(build.repoRoot, CLIENT_FILE), 'different')
  assert.throws(() => measuredReport(build, [first], [coveredEntry(first, 'first()')]), /stale build/)
})

test('measured combos keep encoded client keys and ignore repeated independent dependencies', async (t) => {
  const file = 'src/client/with space.tsx'
  const external = '../'.repeat(6) + 'node_modules/other/' + file
  const build = await measuredClient(t, { file, extraSources: [external, external], js: CLIENT_JS.trimEnd() })
  assert.equal(build.served.sources[0], '/src/client/with%20space.tsx')
  const first = combo(build, [PLUGIN])
  const report = measuredReport(build, [first], [coveredEntry(first, 'second()')])
  assert.deepEqual(report.files.map(item => item.file), [file])
  assert.deepEqual(report.files[0].coveredLines, [2])
})

test('measured combos reject path collisions, traversal and untrusted source URLs', async (t) => {
  const relativeRoot = '../'.repeat(6)
  for (const [source, failure] of [
    [relativeRoot + CLIENT_FILE, /ambiguous/],
    ['../../' + CLIENT_FILE, /ambiguous/],
    [relativeRoot + 'src/client/./demo.tsx', /ambiguous/],
    ['../' + relativeRoot + CLIENT_FILE, /outside repository/],
    [relativeRoot + 'src/client/%2e%2e/client/demo.tsx', /source path/],
    ['https://other.invalid/' + CLIENT_FILE, /source path/],
    [relativeRoot + CLIENT_FILE + '?rev=1', /source path/],
  ]) {
    const build = await measuredClient(t, { extraSources: [source] })
    const first = combo(build, [PLUGIN])
    assert.throws(() => measuredReport(build, [first], [coveredEntry(first, 'first()')]), failure)
  }
})

test('measured combos reject a linked source ancestor or a directory alias', async (t) => {
  const build = await measuredClient(t)
  const first = combo(build, [PLUGIN])
  const alias = join(build.repoRoot, 'alias')
  symlinkSync(build.mapDirectory, alias)
  assert.throws(() => measuredReport({ ...build, mapDirectory: alias }, [first], [coveredEntry(first, 'first()')]), /wrong measurement/)
  const clientDir = join(build.repoRoot, 'src/client')
  const moved = join(build.repoRoot, 'moved')
  renameSync(clientDir, moved)
  symlinkSync(moved, clientDir)
  assert.throws(() => measuredReport(build, [first], [coveredEntry(first, 'first()')]), /unsupported build file/)
})

test('measured combos bind captured client bytes even when a replacement keeps the same generation', async (t) => {
  const build = await measuredClient(t)
  const first = combo(build, [PLUGIN])
  const original = readMeasurementClient(build.repoRoot, build.mapDirectory)
  const recordPath = join(build.repoRoot, '.dsh-cowork/build/measurement.json')
  const record = JSON.parse(readFileSync(recordPath, 'utf8'))
  const changed = original.script.toString('utf8').replace('second()', 'change()')
  for (const directory of [build.mapDirectory, join(build.repoRoot, 'lib')]) {
    writeFileSync(join(directory, 'client.js'), changed)
  }
  record.artifactSha256 = directoryDigest(build.mapDirectory).sha256
  writeFileSync(recordPath, JSON.stringify(record) + '\n')
  const replaced = readMeasurementClient(build.repoRoot, build.mapDirectory)
  assert.equal(replaced.script.toString('utf8'), changed)
  assert.notDeepEqual(original.script, replaced.script)
  assert.throws(() => measuredReport(build, [first], [coveredEntry(first, 'first()')]), /script differs/)
})

for (const name of ['client.js', 'client.js.map']) {
  test(`measured combos reject a transient replacement of ${name} during the same read`, async (t) => {
    const build = await measuredClient(t)
    const first = combo(build, [PLUGIN])
    const path = join(build.mapDirectory, name)
    const original = readFileSync(path)
    const replacement = Buffer.from(original.toString().replace('first()', 'other()').replace('source line 1', 'source line 9'))
    assert.equal(replacement.length, original.length)
    assert.notDeepEqual(replacement, original)

    // Swap only between closed reads of this fixture file. The first directory
    // check sees the original, the capture sees the replacement, and a later
    // path-based check would see the original again.
    const { openSync, readSync, closeSync } = fs
    const writer = openSync(path, 'r+')
    const reads = []
    let target
    fs.openSync = (file, ...args) => {
      const fd = openSync(file, ...args)
      if (file === path) target = fd
      return fd
    }
    fs.readSync = (fd, buffer, offset, ...args) => {
      const count = readSync(fd, buffer, offset, ...args)
      if (fd === target) reads.push(Buffer.from(buffer.subarray(offset, offset + count)))
      return count
    }
    fs.closeSync = fd => {
      closeSync(fd)
      if (fd !== target) return
      target = undefined
      const next = reads.length === 1 ? replacement : original
      assert.equal(fs.writeSync(writer, next, 0, next.length, 0), next.length)
    }
    syncBuiltinESMExports()
    try {
      assert.throws(() => measuredReport(build, [first], [coveredEntry(first, 'first()')]), /build artifact hash/)
    } finally {
      Object.assign(fs, { openSync, readSync, closeSync })
      syncBuiltinESMExports()
      closeSync(writer)
    }
    assert.deepEqual(reads, [original, replacement])
    assert.deepEqual(readFileSync(path), original)
    const report = measuredReport(build, [first], [coveredEntry(first, 'first()')])
    assert.deepEqual(report.files[0].coveredLines, [1])
  })
}
