import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'

/**
 * The capability list and the promise guard over every prompt it drives
 * (R12 A1/A2, `INV-COMM-1`).
 *
 * `src/platform/capabilities.ts` is the one home of what the host and the
 * plugin can do; the presets and capability-dependent tool descriptions are
 * rendered from it. The guard renders the three personas and the
 * capability-dependent tool description under every capability combination and
 * asserts three rules: a promise phrase bound to a capability appears only when
 * the capability holds; every `cowork_*` tool a persona names is registered and
 * open to that role; and no event is required to be reported by two
 * statements. Each rule is proven to reject a synthetic counterexample.
 */
const { CAPABILITIES, CAPABILITY_PROMISES, activeStatements } = await import('../../src/platform/capabilities.ts')
const {
  MASTER_PRESET_ID,
  PRESET_STATEMENTS,
  REVIEWER_PRESET_ID,
  TOPIC_PRESET_ID,
  presetDefinitions,
} = await import('../../src/platform/presets.ts')
const { registerCoworkTools } = await import('../../src/app/tools.ts')
const { topicReportDescription } = await import('../../src/tools/topic.ts')

/** Every value each capability can take; the product of these is the combination set. */
const CAPABILITY_VALUES = {
  noticeChannel: [false, true],
  mergeToMain: [false, true],
  modelReviewer: ['manual', 'automatic'],
  queuedPromptCancel: [false, true],
}

/** Every capability combination, as full capability records. */
function combinations() {
  let rows = [{}]
  for (const [key, values] of Object.entries(CAPABILITY_VALUES)) {
    rows = rows.flatMap((row) => values.map((value) => ({ ...row, [key]: value })))
  }
  return rows
}

/** Which role a registered tool admits, read from its description's role tag. */
function roleOf(description) {
  if (/\bMaster or topic\b/i.test(description)) return 'either'
  if (/\bMaster only\b/.test(description)) return 'master'
  if (/\(reviewer session only\)/.test(description)) return 'reviewer'
  if (/\bTopic only\b|\(topic session only\)/.test(description)) return 'topic'
  return 'any'
}

/** Roles each preset's session plays when it calls a tool. */
const PRESET_ROLE = {
  [MASTER_PRESET_ID]: 'master',
  [TOPIC_PRESET_ID]: 'topic',
  [REVIEWER_PRESET_ID]: 'reviewer',
}

/** The registered cowork tools and the role each one admits. */
function registeredToolRoles() {
  const roles = new Map()
  registerCoworkTools({
    tools: {
      register(definition) {
        roles.set(definition.name, roleOf(definition.description))
        return () => {}
      },
    },
  }, { clock: () => new Date(0) })
  return roles
}

/**
 * Rule 1: a promise phrase appears only while its capability holds.
 *
 * @param {string} label Where the text comes from.
 * @param {string} text Rendered prompt or description text.
 * @param {object} caps Capability record the text was rendered with.
 * @returns {string[]} Violations.
 */
function promiseViolations(label, text, caps) {
  const lower = text.toLowerCase()
  const problems = []
  for (const promise of CAPABILITY_PROMISES) {
    if (caps[promise.capability] === promise.holdsWhen) continue
    for (const phrase of promise.phrases) {
      if (lower.includes(phrase.toLowerCase())) {
        problems.push(`${label}: promises "${phrase}" while ${promise.capability} is ${String(caps[promise.capability])}`)
      }
    }
  }
  return problems
}

/**
 * Rule 2: every `cowork_*` tool a persona names is registered and open to its role.
 *
 * @param {string} presetId Preset whose persona is checked.
 * @param {string} persona Rendered persona text.
 * @param {Map<string, string>} roles Registered tool roles.
 * @returns {string[]} Violations.
 */
function toolMountViolations(presetId, persona, roles) {
  const problems = []
  for (const name of new Set(persona.match(/\bcowork_[a-z_]+\b/g) ?? [])) {
    const role = roles.get(name)
    if (role === undefined) {
      problems.push(`${presetId}: names ${name}, which is not registered`)
    } else if (role !== 'any' && role !== 'either' && role !== PRESET_ROLE[presetId]) {
      problems.push(`${presetId}: names ${name}, which admits only the ${role} role`)
    } else if (role === 'either' && PRESET_ROLE[presetId] === 'reviewer') {
      problems.push(`${presetId}: names ${name}, which admits only master or topic`)
    }
  }
  return problems
}

/**
 * Rule 3: no event is required to be reported by two statements.
 *
 * @param {string} presetId Preset whose statements are checked.
 * @param {readonly object[]} statements The preset's statement table.
 * @param {object} caps Capability record.
 * @returns {string[]} Violations.
 */
function duplicateReportViolations(presetId, statements, caps) {
  const seen = new Map()
  const problems = []
  for (const statement of activeStatements(statements, caps)) {
    for (const event of statement.reports ?? []) {
      if (seen.has(event)) problems.push(`${presetId}: event ${event} is reported by two statements`)
      seen.set(event, statement.text)
    }
  }
  return problems
}

const personaOf = (definitions, id) =>
  definitions.find((preset) => preset.id === id).plugins.find((row) => row.id === 'persona').config.prefix

test('the capability list records the current host facts', () => {
  assert.deepEqual({ ...CAPABILITIES }, {
    noticeChannel: false,
    mergeToMain: true,
    modelReviewer: 'manual',
    queuedPromptCancel: true,
  })
  assert.equal(Object.isFrozen(CAPABILITIES), true, 'the list is read-only')
  assert.deepEqual(Object.keys(CAPABILITY_VALUES).sort(), Object.keys(CAPABILITIES).sort())
  for (const promise of CAPABILITY_PROMISES) {
    assert.ok(Object.hasOwn(CAPABILITIES, promise.capability), `${promise.capability} is a listed capability`)
    assert.ok(CAPABILITY_VALUES[promise.capability].includes(promise.holdsWhen))
    assert.ok(promise.phrases.length > 0)
  }
})

test('preset and tool promises match the capability list in every combination', () => {
  const roles = registeredToolRoles()
  const problems = []
  for (const caps of combinations()) {
    const definitions = presetDefinitions(caps)
    for (const id of [MASTER_PRESET_ID, TOPIC_PRESET_ID, REVIEWER_PRESET_ID]) {
      const persona = personaOf(definitions, id)
      problems.push(...promiseViolations(id, persona, caps))
      problems.push(...toolMountViolations(id, persona, roles))
      problems.push(...duplicateReportViolations(id, PRESET_STATEMENTS[id], caps))
    }
    problems.push(...promiseViolations('cowork_topic_report', topicReportDescription(caps), caps))
  }
  assert.deepEqual(problems, [])
})

test('the registered tool descriptions make no promise the current capabilities cannot keep', () => {
  const descriptions = []
  registerCoworkTools({
    tools: {
      register(definition) {
        descriptions.push([definition.name, definition.description])
        return () => {}
      },
    },
  }, { clock: () => new Date(0) })
  assert.ok(descriptions.length > 0)
  const problems = descriptions.flatMap(([name, text]) => promiseViolations(name, text, CAPABILITIES))
  assert.deepEqual(problems, [])
})

test('each promise-guard rule rejects a synthetic counterexample', () => {
  const quiet = { ...CAPABILITIES, noticeChannel: false, mergeToMain: false, modelReviewer: 'manual', queuedPromptCancel: false }
  assert.deepEqual(
    promiseViolations('synthetic', 'The topic finished; I will report back when it lands.', quiet),
    ['synthetic: promises "will report back" while noticeChannel is false'],
  )
  assert.equal(promiseViolations('synthetic', '结果回来后我再同步给你', quiet).length > 0, true)
  assert.equal(promiseViolations('synthetic', 'I merged into main for you.', quiet).length > 0, true)
  assert.equal(promiseViolations('synthetic', 'The review starts automatically.', quiet).length > 0, true)
  assert.equal(promiseViolations('synthetic', 'I can withdraw the queued message.', quiet).length > 0, true)
  assert.deepEqual(promiseViolations('synthetic', 'I will report back.', { ...quiet, noticeChannel: true }), [])

  const roles = registeredToolRoles()
  assert.deepEqual(
    toolMountViolations(TOPIC_PRESET_ID, 'Read reports with cowork_notices.', roles),
    [`${TOPIC_PRESET_ID}: names cowork_notices, which admits only the master role`],
  )
  assert.deepEqual(
    toolMountViolations(MASTER_PRESET_ID, 'Call cowork_teleport first.', roles),
    [`${MASTER_PRESET_ID}: names cowork_teleport, which is not registered`],
  )
  assert.deepEqual(
    toolMountViolations(REVIEWER_PRESET_ID, 'Use cowork_topic_list.', roles),
    [`${REVIEWER_PRESET_ID}: names cowork_topic_list, which admits only master or topic`],
  )

  const doubled = [
    { text: 'Report a block with cowork_topic_report.', reports: ['blocked'] },
    { text: 'When blocked, call cowork_handoff.', reports: ['done', 'blocked'] },
  ]
  assert.deepEqual(
    duplicateReportViolations(TOPIC_PRESET_ID, doubled, quiet),
    [`${TOPIC_PRESET_ID}: event blocked is reported by two statements`],
  )
  // A statement whose condition is false is not active, so it cannot double-report.
  const conditional = [doubled[0], { ...doubled[1], when: { noticeChannel: true } }]
  assert.deepEqual(duplicateReportViolations(TOPIC_PRESET_ID, conditional, quiet), [])
})

test('the master persona follows the notice channel and points at the status section', () => {
  const persona = (caps) => personaOf(presetDefinitions(caps), MASTER_PRESET_ID)
  const quiet = persona({ ...CAPABILITIES, noticeChannel: false })
  assert.match(quiet, /You are not woken when a topic finishes or blocks/)
  assert.match(quiet, /never promise to follow up/)
  assert.doesNotMatch(quiet, /wakes you/)
  const notified = persona({ ...CAPABILITIES, noticeChannel: true })
  assert.match(notified, /wakes you when a topic finishes or blocks/)
  assert.doesNotMatch(notified, /You are not woken/)
  assert.match(quiet, /cowork:status/)
  assert.match(persona({ ...CAPABILITIES, mergeToMain: false }), /never merges into main/)
  assert.doesNotMatch(persona({ ...CAPABILITIES, mergeToMain: true }), /never merges into main/)
  assert.match(persona({ ...CAPABILITIES, mergeToMain: true }), /merge its reviewed work item into main/)
  assert.doesNotMatch(persona({ ...CAPABILITIES, mergeToMain: false }), /merge its reviewed work item into main/)
})

test('the topic persona reports progress and handoff through one entry each', () => {
  const topicPersona = personaOf(presetDefinitions(CAPABILITIES), TOPIC_PRESET_ID)
  assert.match(topicPersona, /cowork_topic_report \(kind progress\)/)
  assert.match(topicPersona, /cowork_handoff with status blocked or done/)
  assert.match(topicPersona, /do not also call cowork_topic_report for the same event/)
  assert.doesNotMatch(topicPersona, /use kind blocked/)
})

test('the report tool description follows the notice channel', () => {
  assert.match(topicReportDescription({ ...CAPABILITIES, noticeChannel: false }), /the master is not woken/)
  assert.match(topicReportDescription({ ...CAPABILITIES, noticeChannel: true }), /notifies the master once per event/)
  assert.equal(topicReportDescription(), topicReportDescription(CAPABILITIES))
})
