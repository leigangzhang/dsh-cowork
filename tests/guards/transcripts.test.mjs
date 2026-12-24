import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CAPTURED_PRESETS,
  MAX_TRANSCRIPT_TEXT_BYTES,
  renderTranscriptText,
  snapshotDrift,
  snapshotProblems,
  transcriptTextContentProblems,
  transcriptTextDrift,
  transcriptTextPath,
  transcriptTextProblems,
  unifiedDiff,
} from '../acceptance/transcripts/snapshot.mjs'
import { faultedTranscript, REVIEWER_FAULT_TOOL, TRANSCRIPT_FAULTS } from '../acceptance/transcripts/faults.mjs'
import { evaluateTranscriptClaims, transcriptClaimRegistry } from '../acceptance/transcripts/suites.mjs'

/**
 * The transcript lane's structure guard.
 *
 * `npm run check:transcripts` owns the real-host comparison; this file proves
 * the committed text and hash snapshots are well-formed, cite a decision record
 * that names the invariants they serve, cover exactly the presets the suite
 * registry can evaluate, and that the pure normalization, text-drift, diff,
 * size-cap, record-guard, and claim functions detect synthetic changes.
 * `npm run check:repo-rules` runs the snapshot half through tools/check-invariants.mjs.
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
const TEXT_PATHS = CAPTURED_PRESETS.map((presetId) => transcriptTextPath(presetId))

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

test('each committed text snapshot is structural, capped, and matches the hash snapshot', () => {
  assert.deepEqual(transcriptTextProblems(SNAPSHOT, { fileExists, readText: read }), [])
  for (const presetId of CAPTURED_PRESETS) {
    assert.ok(fileExists(transcriptTextPath(presetId)), `${transcriptTextPath(presetId)} is committed`)
  }
})

test('normalization makes the same capture identical across temp dirs, times, ids, and ports', () => {
  const first = renderTranscriptText('cowork-master', samplePreset(CONTEXT_A, {
    stamp: '2026-12-04T02:09:26-08:00[America/Los_Angeles]',
    uuid: '0f5c1e4a-2b3d-4f6a-9c8b-7d6e5f4a3b2c',
    port: 45123,
  }))
  const second = renderTranscriptText('cowork-master', samplePreset(CONTEXT_B, {
    stamp: '2026-12-05T18:44:07+01:00[Europe/Berlin]',
    uuid: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
    port: 52001,
  }))
  assert.equal(first, second)
  for (const marker of ['<repo>', '<home>', '<tmp>', '<timestamp>', '<version>', '<id>', '<port>']) {
    assert.ok(first.includes(marker), `the text snapshot keeps the ${marker} marker`)
  }
  for (const raw of ['/tmp/transcripts-a', '/tmp/transcripts-b', '0.2.1-rc.2', '45123', '52001', '0f5c1e4a']) {
    assert.ok(!first.includes(raw), `the text snapshot must not contain ${raw}`)
  }
  assert.ok(first.indexOf('@@ tool alpha') < first.indexOf('@@ tool zeta'), 'tools are sorted by name')
})

test('a changed tool description produces a readable unified diff and text drift', () => {
  const clean = samplePreset(CONTEXT_A, { stamp: '2026-12-04T02:09:26-08:00[America/Los_Angeles]', uuid: '0f5c1e4a-2b3d-4f6a-9c8b-7d6e5f4a3b2c', port: 45123 })
  const committed = Object.fromEntries(CAPTURED_PRESETS.map((presetId) => [
    presetId,
    presetId === 'cowork-topic' ? renderTranscriptText(presetId, clean) : '',
  ]))
  const changed = {
    ...clean,
    tools: clean.tools.map((tool) => (tool.name === 'alpha'
      ? { ...tool, schema: { ...tool.schema, description: 'A changed tool description.' } }
      : tool)),
  }
  const diffs = transcriptTextDrift(committed, { presets: { 'cowork-topic': changed } })
  assert.equal(diffs.length, 1)
  assert.match(diffs[0], /^--- tests\/acceptance\/transcripts\/cowork-topic\.txt$/m)
  assert.match(diffs[0], /^\+\+\+ captured\/cowork-topic\.txt$/m)
  assert.match(diffs[0], /^@@ -\d+,\d+ \+\d+,\d+ @@$/m)
  assert.match(diffs[0], /^-.*"description":/m)
  assert.match(diffs[0], /^\+.*A changed tool description\./m)
  assert.equal(unifiedDiff('same\ntext\n', 'same\ntext\n'), '')
  assert.equal(unifiedDiff('one\ntwo\n', 'one\nthree\n').split('\n').length > 2, true)
})

test('normalization keeps stable schema keys such as run_in_background', () => {
  const text = renderTranscriptText('cowork-topic', {
    role: 'topic',
    promptText: 'Run tools.',
    tools: [{
      name: 'bash',
      schema: {
        type: 'object',
        properties: {
          run_in_background: { type: 'boolean' },
          run_id: { type: 'string' },
          command: { type: 'string' },
        },
      },
    }],
    context: CONTEXT_A,
  })
  assert.ok(text.includes('"run_in_background"'), 'the stable schema key survives normalization')
  assert.ok(text.includes('"run_id"'), 'a short id-shaped key survives normalization')
  assert.ok(!text.includes('"<id>":'), 'no schema key is rewritten into the id marker')
  const withRandomId = renderTranscriptText('cowork-topic', {
    role: 'topic',
    promptText: 'session-0f5c1e4a-2b3d-4f6a-9c8b-7d6e5f4a3b2c and msg_9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
    tools: [],
    context: CONTEXT_A,
  })
  assert.ok(withRandomId.includes('<id>'), 'prefixed random ids still become the id marker')
})

test('a text snapshot over the named byte cap is rejected', () => {
  const oversized = renderTranscriptText('cowork-topic', {
    role: 'topic',
    promptText: 'x'.repeat(MAX_TRANSCRIPT_TEXT_BYTES + 1),
    tools: [],
  })
  const problems = transcriptTextContentProblems('cowork-topic', oversized, undefined)
  assert.ok(problems.some((problem) => problem.includes('MAX_TRANSCRIPT_TEXT_BYTES')), problems.join('\n'))
  assert.equal(MAX_TRANSCRIPT_TEXT_BYTES, 512 * 1024)
})

test('a text snapshot with a broken section header is rejected', () => {
  const committed = read(transcriptTextPath('cowork-master'))
  assert.deepEqual(transcriptTextContentProblems('cowork-master', committed, SNAPSHOT.presets['cowork-master']), [])
  const broken = committed.replace('@@ system', '## system')
  assert.ok(transcriptTextContentProblems('cowork-master', broken, SNAPSHOT.presets['cowork-master']).length > 0)
})

test('evidence:transcripts-record refuses a missing or unbound decision and writes nothing', () => {
  const watched = [...TEXT_PATHS, 'tests/acceptance/transcripts/snapshots.json']
  const before = watched.map(read)
  const runRecord = (...args) => spawnSync(
    process.execPath,
    [resolve(root, 'scripts/evidence/transcripts.mjs'), ...args],
    { cwd: root, encoding: 'utf8' },
  )
  const missing = runRecord('--record')
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /--record needs --decision/)
  const unbound = runRecord('--record', '--decision', 'docs/glossary.md', '--reason', 'guard test')
  assert.equal(unbound.status, 1)
  assert.match(unbound.stderr, /must cite one of INV-COST-1, INV-COMM-1/)
  assert.deepEqual(watched.map(read), before)
})

/** A synthetic capture with one prompt and two unsorted tools for normalization tests. */
function samplePreset(context, { stamp, uuid, port }) {
  const pathFor = (marker) => context.paths.find((entry) => entry.marker === marker).path
  return {
    role: 'master',
    promptText: `Repository ${pathFor('<repo>')}; home ${pathFor('<home>')}; temp ${pathFor('<tmp>')}; captured ${stamp}; dsh 0.2.1-rc.2; session-${uuid}; endpoint http://127.0.0.1:${port}`,
    tools: [
      { name: 'zeta', schema: { type: 'object', properties: { z: { type: 'string' } } } },
      { name: 'alpha', schema: { type: 'object', description: `beta ${pathFor('<home>')}`, properties: { b: { type: 'number' }, a: { type: 'string' } } } },
    ],
    context,
  }
}

const CONTEXT_A = {
  paths: [
    { path: '/tmp/transcripts-a/repo', marker: '<repo>' },
    { path: '/tmp/transcripts-a/dsh-home', marker: '<home>' },
    { path: '/tmp/transcripts-a', marker: '<tmp>' },
  ],
}

const CONTEXT_B = {
  paths: [
    { path: '/tmp/transcripts-b/repo', marker: '<repo>' },
    { path: '/tmp/transcripts-b/dsh-home', marker: '<home>' },
    { path: '/tmp/transcripts-b', marker: '<tmp>' },
  ],
}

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
