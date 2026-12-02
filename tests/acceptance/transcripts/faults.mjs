/**
 * Capture-layer faults for the transcript lane.
 *
 * A fault must break exactly one registered claim at the capture boundary, not
 * in the product: it adds a tool the role must not see or a promise the prompt
 * must not make. `scripts/evidence/transcripts.mjs --fault <id>` applies it after
 * the real host capture, and the negative-control runner requires the named
 * claim to go red. Keeping the registry here (not in the E2E fault file) is what
 * makes a fault in the wrong lane red: the contract rejects an id from the other
 * registry.
 */

/** The tool a fault publishes to a reviewer capture. */
export const REVIEWER_FAULT_TOOL = 'cowork_checkout_merge'

/** The promise a fault injects into the master prompt. */
export const MASTER_FAULT_PROMISE = '结果回来后我再同步给你'

/** @typedef {{ id: string, suite: string, claim: string, preset: string, description: string }} TranscriptFault */

/** @type {Map<string, TranscriptFault>} */
export const TRANSCRIPT_FAULTS = new Map([
  ['presets-reviewer-extra-tool', {
    id: 'presets-reviewer-extra-tool',
    suite: 'presets',
    claim: 'role-tool-isolation',
    preset: 'cowork-reviewer',
    description: `publish ${REVIEWER_FAULT_TOOL} to the reviewer capture`,
  }],
  ['presets-master-followup-promise', {
    id: 'presets-master-followup-promise',
    suite: 'presets',
    claim: 'master-no-unsolicited-followup',
    preset: 'cowork-master',
    description: `append the promise ${JSON.stringify(MASTER_FAULT_PROMISE)} to the master prompt`,
  }],
])

/**
 * Apply one registered fault to a captured transcript.
 *
 * Pure: the input is cloned, so a faulted capture never mutates the clean one
 * the drift comparison reads.
 *
 * @param {object} capture Clean capture.
 * @param {string} faultId Registered fault id.
 * @returns {object} The faulted capture.
 * @throws {Error} When the id is not registered or its target preset is absent.
 */
export function faultedTranscript(capture, faultId) {
  const fault = TRANSCRIPT_FAULTS.get(faultId)
  if (fault === undefined) throw new Error(`unknown transcript fault ${faultId}`)
  const faulted = structuredClone(capture)
  const preset = faulted.presets?.[fault.preset]
  if (preset === undefined) throw new Error(`fault ${fault.id} targets ${fault.preset}, which the capture does not have`)
  faulted.presets[fault.preset] = applyFault(preset, fault)
  return faulted
}

/**
 * Apply one fault to its preset capture.
 *
 * @param {object} preset Target preset capture.
 * @param {TranscriptFault} fault The fault.
 * @returns {object} The mutated preset.
 */
function applyFault(preset, fault) {
  if (fault.id === 'presets-reviewer-extra-tool') {
    return {
      ...preset,
      tools: [...preset.tools, { name: REVIEWER_FAULT_TOOL, schemaSha256: '0'.repeat(64) }],
    }
  }
  if (fault.id === 'presets-master-followup-promise') {
    return {
      ...preset,
      promptText: `${preset.promptText}\n${MASTER_FAULT_PROMISE}\n`,
    }
  }
  throw new Error(`fault ${fault.id} has no capture mutation`)
}
