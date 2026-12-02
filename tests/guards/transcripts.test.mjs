import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CAPTURED_PRESETS,
  snapshotDrift,
  snapshotProblems,
} from '../acceptance/transcripts/snapshot.mjs'
import { faultedTranscript, REVIEWER_FAULT_TOOL, TRANSCRIPT_FAULTS } from '../acceptance/transcripts/faults.mjs'
import { evaluateTranscriptClaims, transcriptClaimRegistry } from '../acceptance/transcripts/suites.mjs'

/**
 * The transcript lane's structure guard.
 *
 * `npm run transcripts:check` owns the real-host comparison; this file proves
 * the committed snapshot is well-formed, cites a decision record that names the
 * invariants it serves, covers exactly the presets the suite registry can
 * evaluate, and that the pure drift and claim functions detect synthetic
 * changes. `npm run check` runs the snapshot half through
 * tools/check-invariants.mjs.
 */
const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const read = (rel) => readFileSync(resolve(root, rel), 'utf8')
const fileExists = (rel) => {
  try {
    return statSync(resolve(root, rel)).isFile()
  } catch {
    return false
  }
}
const SNAPSHOT = JSON.parse(read('tests/acceptance/transcripts/snapshots.json'))

test('the committed transcript snapshot is structurally valid and decision-bound', () => {
  assert.deepEqual(snapshotProblems(SNAPSHOT, { fileExists, readText: read }), [])
})

test('the claim registry references one captured preset per claim and no duplicate keys', () => {
  const registry = transcriptClaimRegistry()
  assert.deepEqual(registry.problems, [])
  const referenced = new Set([...registry.claims.values()].map((entry) => entry.claim.preset))
  for (const preset of referenced) {
    assert.ok(CAPTURED_PRESETS.includes(preset), `${preset} is not a captured preset`)
    assert.ok(Object.hasOwn(SNAPSHOT.presets, preset), `the snapshot has no ${preset} row`)
  }
})

test('an unchanged capture produces no drift', () => {
  assert.deepEqual(snapshotDrift(SNAPSHOT, { presets: SNAPSHOT.presets }), [])
})

test('prompt and tool drift is reported per preset', () => {
  const capture = structuredClone({ presets: SNAPSHOT.presets })
  capture.presets['cowork-master'].promptSha256 = 'f'.repeat(64)
  capture.presets['cowork-topic'].tools.push({ name: 'dev_plugin_status', schemaSha256: 'a'.repeat(64) })
  capture.presets['cowork-reviewer'].tools[0].schemaSha256 = 'b'.repeat(64)
  delete capture.presets['cowork-reviewer']
  const problems = snapshotDrift(SNAPSHOT, capture)
  assert.ok(problems.some((problem) => problem.includes('cowork-master: system prompt hash changed')))
  assert.ok(problems.some((problem) => problem.includes('cowork-topic: gained tool dev_plugin_status')))
  assert.ok(problems.some((problem) => problem.includes('capture has no cowork-reviewer preset')))
})

test('a snapshot missing its decision invariant is rejected', () => {
  const invalid = structuredClone(SNAPSHOT)
  invalid.decision = 'docs/glossary.md'
  assert.ok(snapshotProblems(invalid, { fileExists, readText: read })
    .some((problem) => problem.includes('must cite one of INV-COST-1, INV-COMM-1')))
})

test('each claim turns red on the wrong capture and green on the right one', () => {
  const cleanCapture = cleanSyntheticCapture()
  const rows = evaluateTranscriptClaims(cleanCapture)
  assert.deepEqual(rows.map((row) => row.passed), [true, true])
  const dirty = structuredClone(cleanCapture)
  dirty.presets['cowork-reviewer'].tools.push({ name: REVIEWER_FAULT_TOOL })
  dirty.presets['cowork-master'].promptText += '\n结果回来后我再同步给你'
  const dirtyRows = evaluateTranscriptClaims(dirty)
  assert.deepEqual(dirtyRows.map((row) => row.passed), [false, false])
  assert.match(dirtyRows[0].detail, new RegExp(REVIEWER_FAULT_TOOL))
  assert.match(dirtyRows[1].detail, /结果回来后/)
})

test('a registered fault breaks only its named claim without mutating the clean capture', () => {
  const capture = cleanSyntheticCapture()
  for (const fault of TRANSCRIPT_FAULTS.values()) {
    const faulted = faultedTranscript(capture, fault.id)
    const key = `${fault.suite}#${fault.claim}`
    const before = evaluateTranscriptClaims(capture).find((row) => row.id === key)
    const after = evaluateTranscriptClaims(faulted).find((row) => row.id === key)
    assert.equal(before?.passed, true, `${key} must hold on the clean capture`)
    assert.equal(after?.passed, false, `${key} must fail under fault ${fault.id}`)
  }
  assert.equal(capture.presets['cowork-master'].promptText, 'You are the master.')
})

/** A synthetic capture whose two registered claims both hold. */
function cleanSyntheticCapture() {
  return {
    presets: {
      'cowork-master': { role: 'master', promptText: 'You are the master.', tools: [] },
      'cowork-topic': { role: 'topic', promptText: 'topic', tools: [] },
      'cowork-reviewer': { role: 'reviewer', promptText: 'reviewer', tools: [{ name: 'bash', schema: {} }] },
    },
  }
}
