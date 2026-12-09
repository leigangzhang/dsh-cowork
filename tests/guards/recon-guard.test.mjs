import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DISPOSITION_KINDS,
  findingsOf,
  knownIssueIds,
  reconDispositionProblems,
  reconSelfTestCases,
  reconSelfTestFailures,
} from '../../tools/recon-guard.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const read = (rel) => readFileSync(resolve(root, rel), 'utf8')
const fileExists = (rel) => {
  try {
    return statSync(resolve(root, rel)).isFile()
  } catch {
    return false
  }
}

/** The recon records the guard parses. */
function walk(directory) {
  const listed = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = join(directory, entry.name)
    if (entry.isDirectory()) listed.push(...walk(absolute))
    else if (entry.isFile()) listed.push(relative(root, absolute).split(sep).join('/'))
  }
  return listed.sort()
}

function reconDocs() {
  return walk(resolve(root, 'docs/plan'))
    .filter((rel) => rel.includes('/handoff/') && rel.endsWith('_RECON.md'))
    .map((rel) => ({ path: rel, text: read(rel) }))
}

const catalog = JSON.parse(read('tests/acceptance/invariants.json'))
const dispositions = JSON.parse(read('tests/acceptance/dispositions.json'))
const knownIssuesText = read('docs/KNOWN_ISSUES.md')

test('every recon finding has one home in the real repository', () => {
  const problems = reconDispositionProblems({
    reconDocs: reconDocs(),
    knownIssuesText,
    dispositions,
    catalog,
  })
  assert.deepEqual(problems, [])
})

test('the guard parses every H/L table row and nothing else', () => {
  const findings = reconDocs().flatMap((document) => findingsOf(document))
  assert.ok(findings.length >= 25, `expected the R1 recon findings, found ${String(findings.length)}`)
  assert.ok(findings.every((finding) => /^[HL]\d+$/u.test(finding.id)))
  assert.equal(new Set(findings.map((finding) => finding.id)).size, findings.length)
})

test('the disposition file records the three findings without an invariant', () => {
  const byFinding = new Map(dispositions.dispositions.map((row) => [row.finding, row]))
  assert.deepEqual([...byFinding.keys()].sort(), ['H6', 'L13', 'L14'])
  assert.equal(byFinding.get('H6').kind, 'deferred')
  assert.equal(byFinding.get('H6').ref, 'v0.7/L14')
  assert.equal(byFinding.get('L13').kind, 'no-defect')
  assert.equal(byFinding.get('L14').kind, 'host-boundary')
  assert.ok(dispositions.dispositions.every((row) => DISPOSITION_KINDS.includes(row.kind)))
})

test('KI ids come from the known-issue table', () => {
  const issues = knownIssueIds(knownIssuesText)
  assert.ok(issues.has('KI-30'))
  assert.ok(issues.has('KI-78'))
  assert.ok(!issues.has('KI-999'))
})

test('the guard self-test covers every rule and is green', () => {
  assert.ok(reconSelfTestCases().length >= 12)
  assert.deepEqual(reconSelfTestFailures(), [])
})

test('a finding mapped in both places goes red', () => {
  const doubled = structuredClone(dispositions)
  doubled.dispositions.push({ finding: 'H1', kind: 'no-defect', reason: 'duplicate home' })
  const problems = reconDispositionProblems({
    reconDocs: reconDocs(),
    knownIssuesText,
    dispositions: doubled,
    catalog,
  })
  assert.ok(problems.some((problem) => /H1: mapped twice/u.test(problem)), JSON.stringify(problems))
})

test('a disposition that names a missing KI goes red', () => {
  const broken = structuredClone(dispositions)
  broken.dispositions[0].kind = 'known-issue'
  broken.dispositions[0].ref = 'KI-999'
  const problems = reconDispositionProblems({
    reconDocs: reconDocs(),
    knownIssuesText,
    dispositions: broken,
    catalog,
  })
  assert.ok(problems.some((problem) => /KI KI-999 is not in docs\/KNOWN_ISSUES\.md/u.test(problem)), JSON.stringify(problems))
})

test('the guard reads a real recon file from the repository', () => {
  assert.equal(fileExists('docs/plan/v0.3/handoff/REDESIGN_R1_HOMEPAGE_RECON.md'), true)
  assert.ok(read('docs/plan/v0.3/handoff/REDESIGN_R1_HOMEPAGE_RECON.md').includes('| H1 |'))
})
