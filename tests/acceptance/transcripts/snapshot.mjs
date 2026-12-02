/**
 * The transcript snapshot format, its normalization, drift comparison, and
 * structural guard.
 *
 * Kept free of host imports so both `npm run check` (structure only) and the
 * real-host capture script judge the same rules without starting a session.
 */

import { createHash } from 'node:crypto'

/** The committed snapshot path. */
export const SNAPSHOT_PATH = 'tests/acceptance/transcripts/snapshots.json'
/** Snapshot format owned by PLAN-V0.3 V4. */
export const SNAPSHOT_FORMAT_VERSION = 1
/** Invariants a snapshot decision record must cite. */
export const SNAPSHOT_DECISION_INVARIANTS = ['INV-COST-1', 'INV-COMM-1']

/** SHA-256 of one UTF-8 string. */
function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** The presets every capture must produce, one session each. */
export const CAPTURED_PRESETS = ['cowork-master', 'cowork-topic', 'cowork-reviewer']

/**
 * Replace values that are not product facts before hashing a prompt.
 *
 * The throwaway repository path and the session's wall-clock reading change on
 * every run; a hash over them would report drift forever and hide real changes.
 *
 * @param {string} prompt Raw system prompt.
 * @param {string} repoPath Throwaway repository path.
 * @returns {string} The normalized prompt.
 */
export function normalizedPrompt(prompt, repoPath) {
  return prompt
    .split(repoPath).join('<repo>')
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/g, '<timestamp>')
    .replace(/\b\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?(?: [A-Z]{2,5})?\b/g, '<timestamp>')
}

/**
 * The comparable snapshot of one captured preset.
 *
 * @param {{ role: string, promptText: string, tools: Array<{ name: string, schema: unknown }> }} preset Capture.
 * @returns {{ role: string, promptSha256: string, promptLength: number, tools: Array<{ name: string, schemaSha256: string }> }} Snapshot row.
 */
function snapshotPreset(preset) {
  const tools = [...preset.tools]
    .map((tool) => ({ name: tool.name, schemaSha256: sha256(JSON.stringify(tool.schema)) }))
    .sort((left, right) => left.name.localeCompare(right.name))
  return {
    role: preset.role,
    promptSha256: sha256(preset.promptText),
    promptLength: Array.from(preset.promptText).length,
    tools,
  }
}

/**
 * The snapshot-shaped view of one capture.
 *
 * @param {object} capture Live capture.
 * @returns {object} Comparable snapshot body.
 */
export function captureSnapshot(capture) {
  const presets = Object.fromEntries(CAPTURED_PRESETS
    .filter((presetId) => capture.presets[presetId] !== undefined)
    .map((presetId) => [presetId, snapshotPreset(capture.presets[presetId])]))
  return { presets }
}

/**
 * Problems where a live capture no longer matches a stored snapshot.
 *
 * @param {object} stored Parsed snapshot.
 * @param {object} captured `captureSnapshot` output.
 * @returns {string[]} One message per drifted field.
 */
export function snapshotDrift(stored, captured) {
  const problems = []
  const storedPresets = stored.presets ?? {}
  const capturedPresets = captured.presets ?? {}
  for (const presetId of CAPTURED_PRESETS) {
    if (storedPresets[presetId] === undefined) problems.push(`snapshot has no ${presetId} preset`)
    if (capturedPresets[presetId] === undefined) problems.push(`capture has no ${presetId} preset`)
  }
  for (const presetId of Object.keys(storedPresets)) {
    if (!CAPTURED_PRESETS.includes(presetId)) problems.push(`snapshot has an unexpected preset ${presetId}`)
  }
  for (const presetId of CAPTURED_PRESETS) {
    const storedPreset = storedPresets[presetId]
    const capturedPreset = capturedPresets[presetId]
    if (storedPreset === undefined || capturedPreset === undefined) continue
    problems.push(...presetDrift(presetId, storedPreset, capturedPreset))
  }
  return problems
}

/**
 * Problems in one preset's snapshot row.
 *
 * @param {string} presetId Preset id.
 * @param {object} stored Snapshot row.
 * @param {object} captured Live row.
 * @returns {string[]} Violations.
 */
function presetDrift(presetId, stored, captured) {
  const problems = []
  if (stored.role !== captured.role) problems.push(`${presetId}: role changed from ${String(stored.role)} to ${String(captured.role)}`)
  if (stored.promptSha256 !== captured.promptSha256) problems.push(`${presetId}: system prompt hash changed`)
  if (stored.promptLength !== captured.promptLength) problems.push(`${presetId}: system prompt length changed from ${String(stored.promptLength)} to ${String(captured.promptLength)}`)
  problems.push(...toolDrift(presetId, stored.tools ?? [], captured.tools ?? []))
  return problems
}

/**
 * Problems where a preset's mounted tools changed.
 *
 * @param {string} presetId Preset id.
 * @param {object[]} stored Snapshot tools.
 * @param {object[]} captured Live tools.
 * @returns {string[]} Violations.
 */
function toolDrift(presetId, stored, captured) {
  const problems = []
  const storedByName = new Map(stored.map((tool) => [tool.name, tool]))
  const capturedByName = new Map(captured.map((tool) => [tool.name, tool]))
  for (const [name, tool] of capturedByName) {
    const previous = storedByName.get(name)
    if (previous === undefined) problems.push(`${presetId}: gained tool ${name}`)
    else if (previous.schemaSha256 !== tool.schemaSha256) problems.push(`${presetId}: tool schema changed: ${name}`)
  }
  for (const name of storedByName.keys()) {
    if (!capturedByName.has(name)) problems.push(`${presetId}: lost tool ${name}`)
  }
  return problems
}

/**
 * Problems in a committed snapshot's own shape, decision reference, and preset
 * set. This is the `npm run check` half; it starts no host.
 *
 * @param {object} stored Parsed snapshot.
 * @param {{ fileExists: (path: string) => boolean, readText: (path: string) => string }} probes Repo probes.
 * @returns {string[]} Violations.
 */
export function snapshotProblems(stored, probes) {
  if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return ['snapshot must be an object']
  const problems = []
  if (stored.formatVersion !== SNAPSHOT_FORMAT_VERSION) problems.push(`snapshot formatVersion must be ${SNAPSHOT_FORMAT_VERSION}`)
  for (const field of ['decision', 'reason', 'updatedAt']) {
    if (typeof stored[field] !== 'string' || stored[field].trim() === '') problems.push(`snapshot.${field} must be a non-empty string`)
  }
  if (typeof stored.updatedAt === 'string' && Number.isNaN(Date.parse(stored.updatedAt))) problems.push('snapshot.updatedAt must be an ISO timestamp')
  if (typeof stored.decision === 'string' && stored.decision.trim() !== '') {
    problems.push(...decisionProblems(stored.decision, probes))
  }
  problems.push(...presetSetProblems(stored.presets))
  for (const presetId of Object.keys(stored.presets ?? {})) {
    problems.push(...presetShapeProblems(presetId, stored.presets[presetId]))
  }
  return problems
}

/**
 * Problems in the snapshot's decision reference.
 *
 * @param {string} decision Repo-relative decision record path.
 * @param {{ fileExists: (path: string) => boolean, readText: (path: string) => string }} probes Repo probes.
 * @returns {string[]} Violations.
 */
function decisionProblems(decision, probes) {
  if (!probes.fileExists(decision)) return [`snapshot.decision ${decision} does not exist`]
  const text = probes.readText(decision)
  if (!SNAPSHOT_DECISION_INVARIANTS.some((id) => text.includes(id))) {
    return [`snapshot.decision ${decision} must cite one of ${SNAPSHOT_DECISION_INVARIANTS.join(', ')}`]
  }
  return []
}

/**
 * Problems where the snapshot's preset set disagrees with the registry.
 *
 * @param {unknown} presets Snapshot presets.
 * @returns {string[]} Violations.
 */
function presetSetProblems(presets) {
  if (presets === null || typeof presets !== 'object' || Array.isArray(presets)) return ['snapshot.presets must be an object']
  const ids = Object.keys(presets)
  const problems = []
  for (const presetId of CAPTURED_PRESETS) {
    if (!ids.includes(presetId)) problems.push(`snapshot.presets is missing ${presetId}`)
  }
  for (const presetId of ids) {
    if (!CAPTURED_PRESETS.includes(presetId)) problems.push(`snapshot.presets has an unexpected ${presetId}`)
  }
  return problems
}

/**
 * Problems in one preset snapshot row.
 *
 * @param {string} presetId Preset id.
 * @param {object} preset Snapshot row.
 * @returns {string[]} Violations.
 */
function presetShapeProblems(presetId, preset) {
  if (preset === null || typeof preset !== 'object' || Array.isArray(preset)) return [`snapshot.presets.${presetId} must be an object`]
  return [...presetFieldProblems(presetId, preset), ...presetToolProblems(presetId, preset.tools)]
}

/**
 * Problems in the scalar fields of one preset row.
 *
 * @param {string} presetId Preset id.
 * @param {object} preset Snapshot row.
 * @returns {string[]} Violations.
 */
function presetFieldProblems(presetId, preset) {
  return [
    rule(typeof preset.role === 'string' && preset.role.trim() !== '', `snapshot.presets.${presetId}.role must be a non-empty string`),
    rule(/^[0-9a-f]{64}$/.test(String(preset.promptSha256)), `snapshot.presets.${presetId}.promptSha256 must be a SHA-256`),
    rule(Number.isInteger(preset.promptLength) && preset.promptLength > 0, `snapshot.presets.${presetId}.promptLength must be a positive integer`),
  ].filter((problem) => problem !== null)
}

/**
 * Problems in one preset's tool rows, including duplicate names.
 *
 * @param {string} presetId Preset id.
 * @param {unknown} tools Declared tools.
 * @returns {string[]} Violations.
 */
function presetToolProblems(presetId, tools) {
  if (!Array.isArray(tools)) return [`snapshot.presets.${presetId}.tools must be an array`]
  const seen = new Set()
  return tools.flatMap((tool) => toolShapeProblems(presetId, tool, seen))
}

/**
 * Problems in one tool row; `seen` collects names across the list.
 *
 * @param {string} presetId Preset id.
 * @param {unknown} tool Tool row.
 * @param {Set<string>} seen Names already declared.
 * @returns {string[]} Violations.
 */
function toolShapeProblems(presetId, tool, seen) {
  const problems = []
  const name = tool?.name
  if (typeof name !== 'string' || name.trim() === '') problems.push(`snapshot.presets.${presetId}.tools has an entry without a name`)
  else if (seen.has(name)) problems.push(`snapshot.presets.${presetId}.tools repeats ${name}`)
  else seen.add(name)
  if (!/^[0-9a-f]{64}$/.test(String(tool?.schemaSha256))) problems.push(`snapshot.presets.${presetId}.tools ${String(name)} schemaSha256 must be a SHA-256`)
  return problems
}

/**
 * A null-or-message helper for the field rules above.
 *
 * @param {boolean} ok Whether the field is valid.
 * @param {string} message Violation text.
 * @returns {string | null} The message when invalid.
 */
function rule(ok, message) {
  return ok ? null : message
}

