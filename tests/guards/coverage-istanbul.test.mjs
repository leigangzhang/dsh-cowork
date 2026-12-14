import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseLcov, mergeLcovRecords } from '../../scripts/evidence/coverage-lcov.mjs'
import { istanbulCoverageFromRecords, writeIstanbulCoverage } from '../../scripts/evidence/coverage-istanbul.mjs'

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)))

const TWO_FILES = [
  'TN:',
  'SF:src/a.ts',
  'FN:3,alpha',
  'FN:10,beta',
  'FNDA:2,alpha',
  'FNDA:0,beta',
  'DA:1,1',
  'DA:2,1',
  'DA:3,2',
  'DA:4,0',
  'DA:10,1',
  'DA:12,1',
  'end_of_record',
  'SF:src/b.ts',
  'DA:1,1',
  'DA:2,0',
  'end_of_record',
  '',
].join('\n')

function convert(text, options = {}) {
  return istanbulCoverageFromRecords(parseLcov(text), options)
}

test('converter maps DA lines to statements and FN/FNDA to function ranges', () => {
  const coverage = convert(TWO_FILES)
  assert.deepEqual(Object.keys(coverage), ['src/a.ts', 'src/b.ts'])

  const a = coverage['src/a.ts']
  assert.deepEqual(Object.keys(a.statementMap), ['0', '1', '2', '3', '4', '5'])
  assert.deepEqual(a.s, { 0: 1, 1: 1, 2: 2, 3: 0, 4: 1, 5: 1 })
  assert.deepEqual(a.statementMap[0], {
    start: { line: 1, column: 0 },
    end: { line: 1, column: 0 },
  })
  assert.deepEqual(Object.keys(a.fnMap), ['0', '1'])
  assert.equal(a.fnMap[0].name, 'alpha')
  assert.equal(a.fnMap[0].line, 3)
  assert.equal(a.fnMap[0].loc.start.line, 3)
  assert.equal(a.fnMap[0].loc.end.line, 9, 'a function ends before the next one starts')
  assert.equal(a.fnMap[0].decl.start.column, 0)
  assert.equal(a.fnMap[1].name, 'beta')
  assert.equal(a.fnMap[1].loc.end.line, 12, 'the last function ends at the last DA line')
  assert.deepEqual(a.f, { 0: 2, 1: 0 })
  assert.deepEqual(a.branchMap, {})
  assert.deepEqual(a.b, {})
  assert.equal(a.path, 'src/a.ts')

  assert.deepEqual(coverage['src/b.ts'].fnMap, {})
  assert.deepEqual(coverage['src/b.ts'].f, {})
})

test('converter returns an empty object for empty LCOV', () => {
  assert.deepEqual(convert(''), {})
  assert.deepEqual(convert('TN:\n'), {})
})

test('converter keeps DA files without FN/FNDA as statement-only entries', () => {
  const coverage = convert([
    'TN:',
    'SF:src/b.ts',
    'DA:1,1',
    'DA:2,0',
    'end_of_record',
    '',
  ].join('\n'))
  assert.deepEqual(Object.keys(coverage), ['src/b.ts'])
  assert.deepEqual(coverage['src/b.ts'].fnMap, {})
  assert.deepEqual(coverage['src/b.ts'].f, {})
  assert.deepEqual(coverage['src/b.ts'].s, { 0: 1, 1: 0 })
})

test('converter keeps duplicate function names on distinct lines', () => {
  const coverage = convert([
    'TN:',
    'SF:src/c.ts',
    'FN:2,dup',
    'FN:7,dup',
    'FNDA:1,dup',
    'DA:2,1',
    'DA:7,0',
    'end_of_record',
    '',
  ].join('\n'))
  assert.equal(Object.keys(coverage['src/c.ts'].fnMap).length, 2)
  assert.equal(coverage['src/c.ts'].fnMap[0].loc.end.line, 6)
  assert.equal(coverage['src/c.ts'].fnMap[1].line, 7)
})

test('converter gives a function without FNDA a zero count and sorts by line', () => {
  const coverage = convert([
    'TN:',
    'SF:src/d.ts',
    'FN:9,late',
    'FN:2,early',
    'FNDA:3,early',
    'DA:2,1',
    'DA:9,0',
    'end_of_record',
    '',
  ].join('\n'))
  const entry = coverage['src/d.ts']
  assert.deepEqual(Object.values(entry.fnMap).map((fn) => fn.name), ['early', 'late'])
  assert.deepEqual(entry.f, { 0: 3, 1: 0 })
})

test('converter relativizes absolute SF paths under the root and rejects collisions', () => {
  const project = mkdtempSync(join(tmpdir(), 'cowork-coverage-istanbul-'))
  try {
    const absolute = join(project, 'src', 'e.ts')
    const coverage = convert([
      'TN:',
      `SF:${absolute}`,
      'DA:1,1',
      'end_of_record',
      '',
    ].join('\n'), { root: project })
    assert.deepEqual(Object.keys(coverage), ['src/e.ts'])
    assert.equal(coverage['src/e.ts'].path, 'src/e.ts')

    const records = mergeLcovRecords(
      parseLcov('TN:\nSF:src/e.ts\nDA:1,1\nend_of_record\n'),
      parseLcov(`TN:\nSF:${absolute}\nDA:1,1\nend_of_record\n`),
    )
    assert.throws(() => istanbulCoverageFromRecords(records, { root: project }), /collide/)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('writer creates the destination directory and returns entry counts', () => {
  const project = mkdtempSync(join(tmpdir(), 'cowork-coverage-istanbul-'))
  try {
    const outputPath = join(project, 'coverage', 'istanbul', 'coverage-final.json')
    const counts = writeIstanbulCoverage({ records: parseLcov(TWO_FILES), outputPath, root: project })
    assert.deepEqual(counts, { files: 2, functions: 2 })
    const written = JSON.parse(readFileSync(outputPath, 'utf8'))
    assert.deepEqual(Object.keys(written), ['src/a.ts', 'src/b.ts'])
    assert.equal(written['src/a.ts'].fnMap[0].name, 'alpha')
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('CLI converts positional LCOV inputs into one Istanbul map', () => {
  const project = mkdtempSync(join(tmpdir(), 'cowork-coverage-istanbul-'))
  try {
    const first = join(project, 'first.lcov')
    const second = join(project, 'second.lcov')
    writeFileSync(first, 'TN:\nSF:src/a.ts\nDA:1,1\nend_of_record\n')
    writeFileSync(second, 'TN:\nSF:src/b.ts\nFN:1,b\nFNDA:1,b\nDA:1,1\nend_of_record\n')
    const output = join(project, 'coverage-final.json')
    const result = spawnSync(process.execPath, [
      resolve(root, 'scripts/evidence/coverage-istanbul.mjs'),
      first,
      second,
      '--output',
      output,
      '--root',
      project,
    ], { cwd: root, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /coverage-istanbul: 2 files, 1 functions/)
    const written = JSON.parse(readFileSync(output, 'utf8'))
    assert.deepEqual(Object.keys(written), ['src/a.ts', 'src/b.ts'])
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})
