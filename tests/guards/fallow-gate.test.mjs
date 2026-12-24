import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { fallowGateProblems, pinnedFallowVersion } from '../../tools/code-health/fallow-gate.mjs'
import { withoutLaneEnvironment } from '../../scripts/lib/lane-environment.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const base = 'a'.repeat(40)
const head = 'b'.repeat(40)

/** One complexity finding with the fields fallow's audit emits. */
function finding(overrides = {}) {
  return {
    path: 'src/a.ts',
    name: 'a',
    line: 1,
    introduced: true,
    effective_severity: 'error',
    ...overrides,
  }
}

/** A complete audit report; `findings` and the counter stay consistent by default. */
function audit({ findings = [], ...overrides } = {}) {
  return {
    kind: 'audit',
    version: '3.43.0',
    base_ref: base,
    head_sha: head,
    attribution: {
      complexity_introduced: findings.filter((entry) => entry.introduced === true).length,
      complexity_worsened: 0,
    },
    complexity: { findings },
    ...overrides,
  }
}

test('fallow gate accepts a clean audit report for the compared commit range', () => {
  assert.deepEqual(fallowGateProblems(audit(), {
    expectBase: base,
    expectHead: head,
    expectVersion: '3.43.0',
  }), [])
})

test('fallow gate blocks an introduced finding with effective severity error', () => {
  const problems = fallowGateProblems(audit({ findings: [finding()] }))
  assert.match(problems.join('\n'), /introduced complexity finding src\/a\.ts:1 a has effective severity error/)
})

test('fallow gate exempts a warn finding only when fallow attached a gate_exemption', () => {
  const exempt = audit({
    findings: [finding({ effective_severity: 'warn', gate_exemption: 'test-file' })],
  })
  assert.deepEqual(fallowGateProblems(exempt), [])
})

test('fallow gate blocks a bare warn finding without a gate_exemption', () => {
  const problems = fallowGateProblems(audit({ findings: [finding({ effective_severity: 'warn' })] }))
  assert.match(problems.join('\n'), /is warn without a gate_exemption; a bare warn is not exempt/)
})

test('fallow gate blocks a warn finding with an empty gate_exemption', () => {
  const problems = fallowGateProblems(audit({
    findings: [finding({ effective_severity: 'warn', gate_exemption: '  ' })],
  }))
  assert.match(problems.join('\n'), /is warn without a gate_exemption/)
})

test('fallow gate fails closed on an unknown or missing effective severity', () => {
  for (const effectiveSeverity of [undefined, 'moderate', 'off', null]) {
    const problems = fallowGateProblems(audit({
      findings: [finding({ effective_severity: effectiveSeverity })],
    }))
    assert.match(problems.join('\n'), /unknown effective severity/)
  }
})

test('fallow gate fails closed when a finding has no introduced flag', () => {
  const problems = fallowGateProblems(audit({
    findings: [finding({ introduced: undefined })],
    attribution: { complexity_introduced: 1, complexity_worsened: 0 },
  }))
  assert.match(problems.join('\n'), /has no boolean introduced flag/)
})

test('fallow gate fails closed when the report has no complexity findings array', () => {
  const problems = fallowGateProblems(audit({ complexity: {}, attribution: { complexity_introduced: 1, complexity_worsened: 0 } }))
  assert.match(problems.join('\n'), /has no complexity findings/)
})

test('fallow gate fails closed when the counter and the findings disagree', () => {
  const problems = fallowGateProblems(audit({
    findings: [finding()],
    attribution: { complexity_introduced: 2, complexity_worsened: 0 },
  }))
  assert.match(problems.join('\n'), /complexity_introduced is 2 but the report lists 1 introduced complexity findings/)
})

test('fallow gate keeps complexity_worsened strict even for tool-exempt warnings', () => {
  const problems = fallowGateProblems(audit({
    findings: [finding({ effective_severity: 'warn', gate_exemption: 'test-file' })],
    attribution: { complexity_introduced: 1, complexity_worsened: 1 },
  }))
  assert.match(problems.join('\n'), /complexity_worsened is 1, expected 0/)
})

test('fallow gate fails closed on non-integer counters', () => {
  const problems = fallowGateProblems(audit({
    attribution: { complexity_introduced: '1', complexity_worsened: '0' },
  }))
  const text = problems.join('\n')
  assert.match(text, /complexity_introduced is not an integer/)
  assert.match(text, /complexity_worsened is not an integer/)
})

test('fallow gate rejects a report that is not a complete audit', () => {
  assert.match(fallowGateProblems(null).join('\n'), /not a JSON object/)
  assert.match(fallowGateProblems(audit({ kind: 'health' })).join('\n'), /unexpected report kind: health/)
  assert.match(fallowGateProblems(audit({ attribution: undefined })).join('\n'), /no attribution counters/)
})

test('fallow gate accepts the abbreviated head sha that fallow reports', () => {
  assert.deepEqual(fallowGateProblems(audit({ head_sha: head.slice(0, 7) }), {
    expectHead: head,
  }), [])
  assert.match(
    fallowGateProblems(audit({ head_sha: 'f'.repeat(7) }), { expectHead: head }).join('\n'),
    /head f+ does not match the compared head/,
  )
})

test('fallow gate binds the report to its base, head, and CLI version', () => {
  const problems = fallowGateProblems(audit({ base_ref: 'c'.repeat(40), head_sha: 'd'.repeat(40), version: '3.42.0' }), {
    expectBase: base,
    expectHead: head,
    expectVersion: '3.43.0',
  })
  const text = problems.join('\n')
  assert.match(text, /does not match the resolved base/)
  assert.match(text, /does not match the compared head/)
  assert.match(text, /does not match the pinned 3\.43\.0/)
})

test('fallow gate CLI blocks an error finding and reports a tool-declared exemption', () => {
  const project = mkdtempSync(join(tmpdir(), 'cowork-fallow-gate-'))
  try {
    const passing = join(project, 'passing.json')
    const failing = join(project, 'failing.json')
    writeFileSync(passing, JSON.stringify(audit({
      findings: [finding({ effective_severity: 'warn', gate_exemption: 'test-file' })],
    })))
    writeFileSync(failing, JSON.stringify(audit({
      findings: [finding(), finding({ name: 'b', line: 2 })],
      attribution: { complexity_introduced: 2, complexity_worsened: 1 },
    })))

    const args = ['tools/code-health/fallow-gate.mjs', '--expect-version', '3.43.0', '--expect-base', base, '--expect-head', head]
    const ok = spawnSync(process.execPath, [...args, '--audit', passing], { cwd: root, env: withoutLaneEnvironment(process.env), encoding: 'utf8' })
    assert.equal(ok.status, 0, ok.stderr)
    assert.match(ok.stdout, /1 introduced complexity findings \(1 tool-declared warnings\)/)
    assert.match(ok.stdout, /0 worsened/)

    const blocked = spawnSync(process.execPath, [...args, '--audit', failing], { cwd: root, env: withoutLaneEnvironment(process.env), encoding: 'utf8' })
    assert.equal(blocked.status, 1)
    assert.match(blocked.stderr, /introduced complexity finding src\/a\.ts:1 a has effective severity error/)
    assert.match(blocked.stderr, /introduced complexity finding src\/a\.ts:2 b has effective severity error/)
    assert.match(blocked.stderr, /complexity_worsened is 1, expected 0/)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('package.json pins the exact fallow CLI version', () => {
  const pinned = pinnedFallowVersion()
  assert.equal(typeof pinned, 'string', 'devDependencies.fallow must pin the CLI version')
  assert.match(pinned, /^\d+\.\d+\.\d+$/, `fallow version must be exact, got ${String(pinned)}`)
})

test('fallow gate proves the audit consumed a non-empty Istanbul input', () => {
  const project = mkdtempSync(join(tmpdir(), 'cowork-fallow-coverage-'))
  try {
    const coverage = join(project, 'coverage-final.json')
    const passing = join(project, 'passing.json')
    const estimated = join(project, 'estimated.json')
    writeFileSync(coverage, JSON.stringify({
      'src/a.ts': {
        path: 'src/a.ts',
        statementMap: { 0: { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } } },
        s: { 0: 1 },
        fnMap: {},
        f: {},
        branchMap: {},
        b: {},
      },
    }))
    writeFileSync(passing, JSON.stringify(audit({
      complexity: { findings: [], summary: { istanbul_files_matched: 1, istanbul_matched: 4 } },
    })))
    writeFileSync(estimated, JSON.stringify(audit({
      complexity: { findings: [], summary: {} },
    })))
    const args = ['tools/code-health/fallow-gate.mjs', '--expect-version', '3.43.0', '--expect-base', base, '--expect-head', head]

    const ok = spawnSync(process.execPath, [...args, '--audit', passing, '--coverage-input', coverage], { cwd: root, env: withoutLaneEnvironment(process.env), encoding: 'utf8' })
    assert.equal(ok.status, 0, ok.stderr)
    assert.match(ok.stdout, /with 1 measured coverage files/)

    const fallback = spawnSync(process.execPath, [...args, '--audit', estimated, '--coverage-input', coverage], { cwd: root, env: withoutLaneEnvironment(process.env), encoding: 'utf8' })
    assert.equal(fallback.status, 1)
    assert.match(fallback.stderr, /istanbul_files_matched is undefined/)

    const empty = join(project, 'empty.json')
    writeFileSync(empty, '{}')
    const noEntries = spawnSync(process.execPath, [...args, '--audit', passing, '--coverage-input', empty], { cwd: root, env: withoutLaneEnvironment(process.env), encoding: 'utf8' })
    assert.equal(noEntries.status, 1)
    assert.match(noEntries.stderr, /has no file entries/)

    const missing = spawnSync(process.execPath, [...args, '--audit', passing, '--coverage-input', join(project, 'missing.json')], { cwd: root, env: withoutLaneEnvironment(process.env), encoding: 'utf8' })
    assert.equal(missing.status, 1)
    assert.match(missing.stderr, /coverage input is unreadable/)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})
