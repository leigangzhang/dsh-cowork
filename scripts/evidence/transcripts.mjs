#!/usr/bin/env node
/**
 * The transcript lane: capture a real host's preset prompts and mounted tools.
 *
 * Every preset session is created in one throwaway DSH host whose model
 * provider is the scripted endpoint from the E2E lane. The endpoint records the
 * exact system prompt and tool definitions the agent loop sends, so the capture
 * describes the real runtime, not the preset rows cached in source.
 *
 * `--check` compares the capture with `snapshots.json` and exits non-zero on
 * drift. `--record` replaces the snapshot only with an explicit `--decision`
 * record and `--reason`; the decision guard lives in `tests/guards/transcripts.test.mjs`
 * and `npm run check` validates the snapshot structure. `--json` writes the
 * claim results for the release evidence and the reproduction runner. `--fault`
 * applies one registered capture-layer fault and expects the named claim to go
 * red, which is the transcript lane's negative-control shape.
 *
 * The prompt hash is taken after normalizing values that are not product facts:
 * the throwaway repository path and absolute timestamps. Everything else,
 * including tool names and every tool schema, is compared byte for byte.
 *
 * Usage:
 *   node scripts/evidence/transcripts.mjs --check
 *   node scripts/evidence/transcripts.mjs --record --decision <path> --reason <text>
 *   node scripts/evidence/transcripts.mjs --json <path> [--fault <id>]
 *   node scripts/evidence/transcripts.mjs --fault <id>
 *   node scripts/evidence/transcripts.mjs --list
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { createHostClient } from '../../tests/e2e/support/host-client.mjs'
import { createDefaultFixture } from '../../tests/e2e/support/fixture.mjs'
import { requestRole, startScriptedModel } from '../../tests/e2e/support/scripted-model.mjs'
import { faultedTranscript, TRANSCRIPT_FAULTS } from '../../tests/acceptance/transcripts/faults.mjs'
import {
  CAPTURED_PRESETS,
  captureSnapshot,
  normalizedPrompt,
  SNAPSHOT_DECISION_INVARIANTS,
  SNAPSHOT_FORMAT_VERSION,
  SNAPSHOT_PATH,
  snapshotDrift,
  snapshotProblems,
} from '../../tests/acceptance/transcripts/snapshot.mjs'
import { evaluateTranscriptClaims, TRANSCRIPT_SUITES } from '../../tests/acceptance/transcripts/suites.mjs'
import { startDshHost } from './dsh-host-session.mjs'
import { commandRecord, hashInputs, writeLaneResult } from './lane-result.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
/** One prompt that makes every preset turn into a model call without tool work. */
const CAPTURE_PROMPT = 'Reply with one short acknowledgement. Do not call a tool.'

/**
 * Read one repository JSON file.
 *
 * @param {string} rel Repo-relative path.
 * @returns {unknown} Parsed JSON.
 */
function readJson(rel) {
  return JSON.parse(readFileSync(join(root, rel), 'utf8'))
}

/**
 * The tool schemas one model request carried.
 *
 * @param {unknown[]} definitions Anthropic tool definitions.
 * @returns {Array<{ name: string, schema: unknown }>} Name and input schema.
 */
function toolSchemas(definitions) {
  return definitions
    .filter((definition) => typeof definition?.name === 'string')
    .map((definition) => ({ name: definition.name, schema: definition.input_schema ?? {} }))
}

/**
 * Capture every preset's prompt and mounted tools from one real host.
 *
 * @param {{ keep?: boolean }} [options] Host retention for debugging.
 * @returns {Promise<{ presets: Record<string, object>, dshVersion: string, pluginVersion: string }>} Live capture.
 */
async function captureLive(options = {}) {
  const runRoot = mkdtempSync(join(tmpdir(), 'cowork-transcripts-run-'))
  const fixture = await createDefaultFixture(runRoot)
  let host = null
  const model = await startScriptedModel()
  try {
    host = await startDshHost({
      patchRepoPath: fixture.path,
      profileName: 'cowork-transcripts',
      prefix: 'cowork-transcripts-host-',
      keep: options.keep,
      env: { DEEPSEEK_API_KEY: 'transcripts-keyless' },
      patchOptions: {
        enableDevRoutes: false,
        routing: false,
        idleAfterMs: 1,
        extraEntries: [
          '- id: llm-deepseek',
          '  config:',
          `    baseURL: ${model.origin}`,
          '    models:',
          '      - id: deepseek-flash',
          '        name: transcripts-flash',
          '        contextWindow: 200000',
          '      - id: deepseek-pro',
          '        name: transcripts-pro',
          '        contextWindow: 200000',
          '- id: session-title-llm',
          '  disabled: true',
        ],
      },
    })
    const client = createHostClient(host)
    const presets = {}
    for (const presetId of CAPTURED_PRESETS) {
      presets[presetId] = await capturePreset(client, model, fixture.path, presetId)
    }
    return { presets, dshVersion: dshVersion(), pluginVersion: host.packageJson.version }
  } finally {
    if (host !== null) await host.stop()
    await model.close()
    rmSync(runRoot, { recursive: true, force: true })
  }
}

/**
 * Create one preset session, prompt it, and read the model request it produced.
 *
 * @param {object} client Real-host client.
 * @param {object} model Scripted model capture.
 * @param {string} repoPath Fixture repository path.
 * @param {string} presetId Agent preset id.
 * @returns {Promise<object>} The preset capture.
 */
async function capturePreset(client, model, repoPath, presetId) {
  const session = await client.createSession({ cwd: repoPath, agentPreset: presetId })
  await client.promptAndWait(session.sessionId, CAPTURE_PROMPT, { timeoutMs: 180_000 })
  const call = model.calls.find((entry) => entry.sessionId === session.sessionId)
  if (call === undefined) throw new Error(`${presetId}: the session made no model request`)
  if (typeof call.system !== 'string' || !Array.isArray(call.toolDefinitions)) {
    throw new Error(`${presetId}: the scripted provider did not capture the request`)
  }
  const promptText = normalizedPrompt(call.system, repoPath)
  return {
    role: requestRole(call.system),
    promptText,
    tools: toolSchemas(call.toolDefinitions),
  }
}

/** The installed DSH version. */
function dshVersion() {
  const command = process.env.DSH_BIN ?? 'dsh'
  const result = spawnSync(command, ['--version'], { encoding: 'utf8', timeout: 15_000 })
  if (result.status !== 0) throw new Error(`'${command} --version' is unavailable; transcript capture needs a tested host`)
  return result.stdout.trim()
}

/**
 * The snapshot body one record writes.
 *
 * @param {object} capture Live capture.
 * @param {{ decision: string, reason: string }} input Record metadata.
 * @returns {object} Snapshot document.
 */
function recordSnapshot(capture, input) {
  return {
    formatVersion: SNAPSHOT_FORMAT_VERSION,
    decision: input.decision,
    reason: input.reason,
    updatedAt: new Date().toISOString(),
    dshVersion: capture.dshVersion,
    pluginVersion: capture.pluginVersion,
    ...captureSnapshot(capture),
  }
}

/**
 * Fail unless the decision path exists and cites an owning invariant.
 *
 * @param {{ decision?: string, reason?: string }} values Parsed CLI values.
 * @returns {{ decision: string, reason: string }} Validated metadata.
 */
function recordMetadata(values) {
  const decision = requiredOption(values, 'decision', '--record needs --decision <path> naming the record that accepts this snapshot')
  const reason = requiredOption(values, 'reason', '--record needs --reason <text> saying why the snapshot changes')
  assertDecisionRecord(decision)
  return { decision, reason }
}

/**
 * One required string CLI option, trimmed.
 *
 * @param {object} values Parsed CLI values.
 * @param {string} field Option name.
 * @param {string} message Error text when absent.
 * @returns {string} The trimmed value.
 */
function requiredOption(values, field, message) {
  const value = values[field]
  if (typeof value !== 'string' || value.trim() === '') throw new Error(message)
  return value.trim()
}

/**
 * Fail unless the decision record exists and cites an owning invariant.
 *
 * @param {string} decision Repo-relative record path.
 * @returns {void}
 */
function assertDecisionRecord(decision) {
  if (!existsSync(resolve(root, decision))) throw new Error(`decision record ${decision} does not exist`)
  const text = readFileSync(resolve(root, decision), 'utf8')
  if (!SNAPSHOT_DECISION_INVARIANTS.some((id) => text.includes(id))) {
    throw new Error(`decision record ${decision} must cite one of ${SNAPSHOT_DECISION_INVARIANTS.join(', ')}`)
  }
}

/**
 * Write the snapshot document.
 *
 * @param {object} snapshot Snapshot body.
 * @returns {void}
 */
function writeSnapshot(snapshot) {
  writeFileSync(join(root, SNAPSHOT_PATH), `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
}

/**
 * Read the committed snapshot, failing with a path-bearing message.
 *
 * @returns {object} Parsed snapshot.
 */
function readSnapshot() {
  try {
    return readJson(SNAPSHOT_PATH)
  } catch (error) {
    throw new Error(`${SNAPSHOT_PATH} is missing; run \`npm run transcripts:record\` with a decision record: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Run the claim evaluation on a clean or faulted capture.
 *
 * @param {object} capture Live capture.
 * @param {string | undefined} faultId Registered fault id.
 * @returns {object[]} Claim rows.
 */
function claimsOf(capture, faultId) {
  return evaluateTranscriptClaims(faultId === undefined ? capture : faultedTranscript(capture, faultId))
}

/**
 * Run `--check`: capture and compare with the committed snapshot.
 *
 * @param {object} values Parsed CLI values.
 * @returns {Promise<void>}
 */
async function checkMode(values) {
  const stored = readSnapshot()
  const problems = snapshotProblems(stored, repoProbes())
  if (problems.length > 0) throw new Error(`the committed snapshot is invalid:\n${problems.join('\n')}`)
  const capture = await captureLive({ keep: values.keep })
  const drift = snapshotDrift(stored, captureSnapshot(capture))
  if (drift.length > 0) {
    throw new Error(`transcript snapshot drifted; update it only with a decision record:\n${drift.join('\n')}`)
  }
  console.log(`PASS transcripts:check: ${String(CAPTURED_PRESETS.length)} presets match ${SNAPSHOT_PATH}`)
}

/**
 * Run `--record`: capture and replace the snapshot with explicit metadata.
 *
 * @param {object} values Parsed CLI values.
 * @returns {Promise<void>}
 */
async function recordMode(values) {
  const metadata = recordMetadata(values)
  const capture = await captureLive({ keep: values.keep })
  const snapshot = recordSnapshot(capture, metadata)
  const problems = snapshotProblems(snapshot, repoProbes())
  if (problems.length > 0) throw new Error(`the captured snapshot is invalid:\n${problems.join('\n')}`)
  writeSnapshot(snapshot)
  console.log(`RECORDED ${SNAPSHOT_PATH} (${CAPTURED_PRESETS.length} presets, decision ${metadata.decision})`)
}

/** Repo-relative file probes for the snapshot guard. */
function repoProbes() {
  return {
    fileExists: (path) => existsSync(join(root, path)),
    readText: (path) => readFileSync(join(root, path), 'utf8'),
  }
}

/**
 * Run `--json`: capture, evaluate every claim, and write the results.
 *
 * @param {object} values Parsed CLI values.
 * @returns {Promise<void>}
 */
async function jsonMode(values) {
  const destination = requiredOption(values, 'json', '--json needs a destination path')
  const capture = await captureLive({ keep: values.keep })
  const claims = claimsOf(capture, values.fault)
  writeFileSync(resolve(destination), `${JSON.stringify(jsonReport(values, capture, claims), null, 2)}\n`, 'utf8')
  console.log(`PASS transcripts:json: ${String(claims.length)} claims written to ${destination}`)
  if (values.fault === undefined) {
    writeLaneResult({
      cwd: root,
      gateId: 'transcripts',
      command: commandRecord({ cwd: root }),
      results: { claims },
      inputsSha256: hashInputs(root, ['package.json', 'tests/acceptance/transcripts/snapshots.json']),
    })
  }
}

/**
 * The JSON report one capture writes.
 *
 * @param {object} values Parsed CLI values.
 * @param {object} capture Live capture.
 * @param {object[]} claims Evaluated claim rows.
 * @returns {object} Machine-readable report.
 */
function jsonReport(values, capture, claims) {
  return {
    formatVersion: 1,
    command: values.fault === undefined ? 'npm run transcripts:check' : `node scripts/evidence/transcripts.mjs --fault ${values.fault}`,
    generatedAt: new Date().toISOString(),
    dshVersion: capture.dshVersion,
    pluginVersion: capture.pluginVersion,
    fault: values.fault ?? null,
    claims,
    captured: captureSnapshot(capture),
  }
}

/**
 * Run `--fault`: one registered fault must put the named claim in its failure
 * detail, then the command exits non-zero as the negative-control marker.
 *
 * @param {string} faultId Registered fault id.
 * @param {object} values Parsed CLI values.
 * @returns {Promise<void>}
 */
async function faultMode(faultId, values) {
  const fault = registeredFault(faultId)
  const capture = await captureLive({ keep: values.keep })
  const claims = claimsOf(capture, faultId)
  if (typeof values.json === 'string') await jsonMode({ ...values, fault: faultId })
  const key = `${fault.suite}#${fault.claim}`
  const claim = brokenClaim(claims, key, faultId)
  console.log(`EXPECTED-FAILURE ${key}: ${claim.detail}`)
  process.exitCode = 1
}

/**
 * One registered fault, or an error naming the missing id.
 *
 * @param {string} faultId Fault id.
 * @returns {object} The fault.
 */
function registeredFault(faultId) {
  const fault = TRANSCRIPT_FAULTS.get(faultId)
  if (fault === undefined) throw new Error(`unknown transcript fault ${faultId}`)
  return fault
}

/**
 * The faulted claim row, which must be present and failing.
 *
 * @param {object[]} claims Evaluated claims.
 * @param {string} key `suite#claim`.
 * @param {string} faultId Fault id for the message.
 * @returns {object} The failing claim.
 */
function brokenClaim(claims, key, faultId) {
  const claim = claims.find((row) => row.id === key)
  if (claim === undefined) throw new Error(`the faulted capture reported no claim ${key}`)
  if (claim.passed) throw new Error(`fault ${faultId} did not break ${key}`)
  return claim
}

/**
 * Print the claim and fault registry.
 *
 * @returns {void}
 */
function listMode() {
  for (const suite of TRANSCRIPT_SUITES) {
    for (const claim of suite.claims) console.log(`claim transcript:${suite.id}#${claim.id} (${claim.preset})`)
  }
  for (const fault of TRANSCRIPT_FAULTS.values()) console.log(`fault ${fault.id} -> ${fault.suite}#${fault.claim}`)
}

/** Print usage. */
function usage() {
  console.log('usage: node scripts/evidence/transcripts.mjs --check | --record --decision <path> --reason <text> | --json <path> [--fault <id>] | --fault <id> | --list')
}

/**
 * Dispatch the CLI mode.
 *
 * @param {object} values Parsed CLI values.
 * @returns {Promise<void>}
 */
/** CLI modes in precedence order; `matches` also guards required option values. */
const TRANSCRIPT_MODES = [
  { matches: (values) => values.help, run: () => usage() },
  { matches: (values) => values.list, run: () => listMode() },
  { matches: (values) => values.record, run: (values) => recordMode(values) },
  { matches: (values) => typeof values.fault === 'string', run: (values) => faultMode(values.fault, values) },
  { matches: (values) => typeof values.json === 'string', run: (values) => jsonMode(values) },
  { matches: (values) => values.check, run: (values) => checkMode(values) },
]

async function dispatch(values) {
  const mode = TRANSCRIPT_MODES.find((entry) => entry.matches(values))
  return mode === undefined ? usage() : mode.run(values)
}

/** Whether this module is the process entry point. */
function isMain() {
  return process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
}

if (isMain()) {
  try {
    const { values } = parseArgs({
      options: {
        check: { type: 'boolean', default: false },
        record: { type: 'boolean', default: false },
        json: { type: 'string' },
        fault: { type: 'string' },
        decision: { type: 'string' },
        reason: { type: 'string' },
        keep: { type: 'boolean', default: false },
        list: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
      strict: true,
    })
    await dispatch(values)
  } catch (error) {
    console.error(`FAIL transcripts: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
