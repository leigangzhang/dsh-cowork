/**
 * The `orchestration-lint` gate for the model-facing orchestration assets.
 *
 * The stage template, dispatcher prompt, and AgentTeams profile are loaded by a
 * model at dispatch time. A field the dispatcher forgets to fill, a command that
 * does not exist, a gate id that the graph does not schedule, a workflow name
 * that is not in `.github/workflows/`, a protocol longer than the plugin shows,
 * or a credential pasted into an asset is invisible until the run goes wrong.
 * This module judges those properties from supplied text so the same rules run
 * in `npm run check:repo-rules`, the guard tests, and the negative-control self-test.
 *
 * The module is pure: callers read files and supply the catalogues. Profile
 * drift against the installed DSH profile is reported but does not fail the
 * default check, because CI has no installed profile and a local install is a
 * repository-external write; the strict owner of that comparison stays
 * `.agents/skills/dispatcher-sessions/scripts/apply-profile.mjs --check`.
 */
import { scanCapTokens } from './restatement-check.mjs'

/** How much of a protocol the AgentTeams plugin shows to each reader. */
export const PROTOCOL_LIMITS = Object.freeze({ captain: 240, member: 400 })

/** The five fields every stage task file must carry, in order. */
export const STAGE_FIELDS = Object.freeze(['目标', '输入', '预先授权的动作', '完成检查', '报告格式'])

/** One credential-shaped value that must never appear in an asset. */
const SECRET_PATTERNS = Object.freeze([
  { label: 'provider key', pattern: /sk-[A-Za-z0-9]{20,}/u },
  { label: 'private key block', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/u },
  { label: 'GitHub token', pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/u },
  { label: 'AWS access key id', pattern: /\bAKIA[0-9A-Z]{16}\b/u },
])

/** The profile entry id the orchestration profile installs. */
const PROFILE_ENTRY_ID = 'agent-teams'

/** The reference that owns the AgentTeam profile selection table. */
const AGENT_TEAM_REFERENCE = '.agents/skills/dispatcher-sessions/references/agent-team.md'

/** The provider every AgentTeam profile member must use. */
export const PROFILE_MEMBER_PROVIDER = 'deepseek-account'

/** The fields every AgentTeam profile member must declare explicitly. */
export const PROFILE_MEMBER_FIELDS = Object.freeze(['provider', 'model', 'reasoning_effort'])

/**
 * Missing, duplicated, or reordered required fields in the stage template.
 *
 * @param {string} text Stage template text.
 * @returns {string[]} One problem per field defect.
 */
export function stageFieldProblems(text) {
  const problems = []
  const found = []
  for (const field of STAGE_FIELDS) {
    const matches = [...text.matchAll(new RegExp(`^### ${field}\\s*$`, 'gmu'))]
    if (matches.length === 0) {
      problems.push(`stage template is missing the required field "${field}"`)
      continue
    }
    if (matches.length > 1) {
      problems.push(`stage template repeats the required field "${field}" ${String(matches.length)} times`)
    }
    found.push({ field, position: matches[0].index })
  }
  for (let index = 1; index < found.length; index += 1) {
    if (found[index].position < found[index - 1].position) {
      problems.push(`stage template field "${found[index].field}" appears before "${found[index - 1].field}"`)
    }
  }
  return problems
}

/**
 * Commands, gate ids, and workflow names the assets reference but do not have.
 *
 * @param {Array<{path: string, text: string}>} assets Orchestration asset texts.
 * @param {{packageScripts?: object, gateIds?: string[], aggregates?: string[], workflowNames?: string[], fileExists?: (rel: string) => boolean}} catalogues Known names and a file probe.
 * @returns {string[]} One problem per unresolved reference.
 */
export function referenceProblems(assets, catalogues = {}) {
  const scripts = catalogues.packageScripts ?? {}
  const gateIds = new Set(catalogues.gateIds ?? [])
  const aggregates = new Set(catalogues.aggregates ?? [])
  const workflows = new Set(catalogues.workflowNames ?? [])
  const fileExists = catalogues.fileExists ?? (() => true)
  const problems = []
  for (const asset of assets) {
    problems.push(...assetReferenceProblems(asset, { scripts, gateIds, aggregates, workflows, fileExists }))
  }
  return problems
}

/** Reference problems in one asset. */
function assetReferenceProblems(asset, catalogues) {
  const problems = []
  problems.push(...unresolvedScriptProblems(asset, catalogues.scripts))
  problems.push(...unresolvedFileProblems(asset, catalogues.fileExists))
  problems.push(...unresolvedWorkflowProblems(asset, catalogues.workflows))
  problems.push(...unresolvedGateProblems(asset, catalogues))
  return problems
}

/** `npm run <script>` names that `package.json` does not declare. */
function unresolvedScriptProblems(asset, scripts) {
  const problems = []
  for (const match of asset.text.matchAll(/\bnpm run ([a-z][a-z0-9:_-]*)/gu)) {
    if (!Object.hasOwn(scripts, match[1])) {
      problems.push(`${asset.path}: npm run ${match[1]} is not a declared package script`)
    }
  }
  return problems
}

/** Repo-relative `node <path>` targets that do not exist. */
function unresolvedFileProblems(asset, fileExists) {
  const problems = []
  for (const match of asset.text.matchAll(/\bnode ([A-Za-z0-9_./-]+\.(?:mjs|js|ts))/gu)) {
    if (match[1].startsWith('/') || match[1].startsWith('..') || match[1].includes('<')) continue
    if (!fileExists(match[1])) problems.push(`${asset.path}: node ${match[1]} does not exist`)
  }
  return problems
}

/** `.github/workflows/<name>.yml` names that do not exist. */
function unresolvedWorkflowProblems(asset, workflows) {
  const problems = []
  for (const match of asset.text.matchAll(/\.github\/workflows\/([A-Za-z0-9_.-]+\.[Yy][Aa]?[Mm][Ll])/gu)) {
    if (!workflows.has(match[1])) problems.push(`${asset.path}: workflow ${match[1]} does not exist`)
  }
  return problems
}

/** Gate aggregate and gate-id references that the graph does not declare. */
function unresolvedGateProblems(asset, catalogues) {
  const problems = []
  for (const match of asset.text.matchAll(/\bnpm run gates -- ([a-z][a-z0-9-]*)/gu)) {
    if (match[1] !== 'report' && !catalogues.aggregates.has(match[1])) {
      problems.push(`${asset.path}: npm run gates -- ${match[1]} names no declared aggregate`)
    }
  }
  for (const match of asset.text.matchAll(/\bgates:([a-z][a-z0-9-]*)(?:\/([a-z][a-z0-9-]*))?/gu)) {
    if (!catalogues.aggregates.has(match[1])) {
      problems.push(`${asset.path}: marker gates:${match[1]} names no declared aggregate`)
      continue
    }
    if (match[2] !== undefined && !catalogues.gateIds.has(match[2])) {
      problems.push(`${asset.path}: marker gates:${match[1]}/${match[2]} names no declared gate`)
    }
  }
  return problems
}

/**
 * Credential-shaped values in the assets. The message names the file, line, and
 * kind of value but never echoes the match, so a check log cannot leak it.
 *
 * @param {Array<{path: string, text: string}>} assets Asset texts.
 * @returns {string[]} One problem per credential-shaped line.
 */
export function secretProblems(assets) {
  const problems = []
  for (const asset of assets) {
    for (const [index, line] of asset.text.split('\n').entries()) {
      for (const rule of SECRET_PATTERNS) {
        if (rule.pattern.test(line)) {
          problems.push(`${asset.path}:${String(index + 1)}: contains a credential-shaped value (${rule.label})`)
        }
      }
    }
  }
  return problems
}

/**
 * Protocols longer than the plugin shows to the captain or a member.
 *
 * The captain sees the first 240 characters of the whitespace-collapsed
 * protocol and a member persona is truncated at 400. A profile whose captain
 * section runs past 240 silently loses rules; one longer than 400 loses the
 * member section entirely.
 *
 * @param {Array<{path: string, text: string}>} profileAssets Profile YAML texts.
 * @param {{parseYaml: (text: string) => unknown}} tools YAML parser and limits.
 * @returns {string[]} One problem per overlong protocol.
 */
export function protocolProblems(profileAssets, tools) {
  const problems = []
  for (const { asset, value: profiles } of profileAssetsWithProblems(profileAssets, tools.parseYaml, profileMapOf, problems)) {
    for (const [name, profile] of Object.entries(profiles)) {
      const protocol = profile?.protocol
      if (typeof protocol !== 'string' || protocol.trim() === '') continue
      problems.push(...oneProtocolProblems(asset.path, name, protocol))
    }
  }
  return problems
}

/** One parse failure diagnostic shared by every profile check. */
function profileParseProblem(asset, error) {
  return `${asset.path}: cannot parse profiles: ${error.message}`
}

/** Read every profile asset through one parser, collecting parse failures once. */
function profileAssetsWithProblems(profileAssets, parseYaml, read, problems) {
  const results = []
  for (const asset of profileAssets) {
    const value = read(asset, parseYaml)
    if (value instanceof Error) {
      problems.push(profileParseProblem(asset, value))
      continue
    }
    results.push({ asset, value })
  }
  return results
}

/** The named profile map of one YAML asset, or a parse error. */
function profileMapOf(asset, parseYaml) {
  const entry = profileEntryOf(asset, parseYaml)
  if (entry instanceof Error) return entry
  return profilesOfEntry(entry)
}

/** The managed profile entry of one YAML asset, or a parse error. */
function profileEntryOf(asset, parseYaml) {
  let value
  try {
    value = parseYaml(asset.text)
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
  return Array.isArray(value) ? value.find((row) => row?.id === PROFILE_ENTRY_ID) : undefined
}

/** The named profiles carried by one parsed entry. */
function profilesOfEntry(entry) {
  const profiles = entry?.config?.profiles
  return profiles !== null && typeof profiles === 'object' && !Array.isArray(profiles) ? profiles : {}
}

/** Visibility problems for one collapsed protocol. */
function oneProtocolProblems(path, name, protocol) {
  const collapsed = protocol.replace(/\s+/gu, ' ').trim()
  const captain = collapsed.split('【成员】')[0].trim()
  const problems = []
  if (captain.length > PROTOCOL_LIMITS.captain) {
    problems.push(
      `${path}: profile ${name} captain section is ${String(captain.length)} chars; the captain sees only ${String(PROTOCOL_LIMITS.captain)}`,
    )
  }
  if (collapsed.length > PROTOCOL_LIMITS.member) {
    problems.push(
      `${path}: profile ${name} protocol is ${String(collapsed.length)} chars; a member sees only ${String(PROTOCOL_LIMITS.member)}`,
    )
  }
  return problems
}

/**
 * Problems with the required route fields of every AgentTeam profile member.
 *
 * @param {Array<{path: string, text: string}>} profileAssets Profile YAML texts.
 * @param {{parseYaml: (text: string) => unknown}} tools YAML parser.
 * @returns {string[]} One problem per missing field or wrong provider.
 */
export function profileMemberProblems(profileAssets, tools) {
  const problems = []
  for (const { asset, value: entry } of profileAssetsWithProblems(profileAssets, tools.parseYaml, profileEntryOf, problems)) {
    problems.push(...defaultProviderProblems(asset.path, entry?.config))
    for (const [name, profile] of Object.entries(profilesOfEntry(entry))) {
      const members = Array.isArray(profile?.members) ? profile.members : []
      members.forEach((member, index) => {
        problems.push(...oneMemberProblems(asset.path, name, member, index))
      })
    }
  }
  return problems
}

/** Problems with the top-level default member provider. */
function defaultProviderProblems(path, config) {
  const provider = typeof config?.memberLlmProvider === 'string' ? config.memberLlmProvider.trim() : ''
  if (provider === '') return [`${path}: config.memberLlmProvider is missing`]
  if (provider !== PROFILE_MEMBER_PROVIDER) {
    return [`${path}: config.memberLlmProvider ${provider} must be ${PROFILE_MEMBER_PROVIDER}`]
  }
  return []
}

/** Required fields and provider problems for one profile member. */
function oneMemberProblems(path, profileName, member, index) {
  const label = memberLabel(member, index)
  return [
    ...missingMemberFieldProblems(path, profileName, label, member),
    ...memberProviderProblems(path, profileName, label, member),
  ]
}

/**
 * Problems with any configured fallback route in profile assets.
 *
 * @param {Array<{path: string, text: string}>} profileAssets Profile YAML texts.
 * @param {{parseYaml: (text: string) => unknown}} tools YAML parser.
 * @returns {string[]} One problem per fallback at config, profile, or member level.
 */
export function fallbackRouteProblems(profileAssets, tools) {
  const problems = []
  for (const { asset, value: entry } of profileAssetsWithProblems(profileAssets, tools.parseYaml, profileEntryOf, problems)) {
    problems.push(...configFallbackProblems(asset.path, entry?.config))
    for (const [name, profile] of Object.entries(profilesOfEntry(entry))) {
      problems.push(...profileFallbackProblems(asset.path, name, profile))
    }
  }
  return problems
}

/** Fallback problems on the top-level config. */
function configFallbackProblems(path, config) {
  if (!hasOwnFallback(config)) return []
  return [`${path}: config.fallback is forbidden; the plugin switches routes on fallback and clears the reasoning effort, so a judging member can silently downgrade`]
}

/** Fallback problems on one profile and its members. */
function profileFallbackProblems(path, profileName, profile) {
  const problems = []
  if (hasOwnFallback(profile)) {
    problems.push(`${path}: profile ${profileName} fallback is forbidden; the plugin switches routes on fallback and clears the reasoning effort, so a judging member can silently downgrade`)
  }
  const members = Array.isArray(profile?.members) ? profile.members : []
  members.forEach((member, index) => {
    if (hasOwnFallback(member)) {
      problems.push(`${path}: profile ${profileName} member ${memberLabel(member, index)} fallback is forbidden; the plugin switches routes on fallback and clears the reasoning effort, so a judging member can silently downgrade`)
    }
  })
  return problems
}

/** Whether an object literally carries a fallback key. */
function hasOwnFallback(value) {
  return typeof value === 'object' && value !== null && Object.hasOwn(value, 'fallback')
}

/** The display label of one member row. */
function memberLabel(member, index) {
  if (typeof member?.name === 'string' && member.name !== '') return member.name
  return `#${String(index + 1)}`
}

/** Required field problems for one member. */
function missingMemberFieldProblems(path, profileName, label, member) {
  const problems = []
  for (const field of PROFILE_MEMBER_FIELDS) {
    const value = member?.[field]
    if (typeof value === 'string' && value.trim() !== '') continue
    problems.push(`${path}: profile ${profileName} member ${label} is missing ${field}`)
  }
  return problems
}

/** Provider problems for one member. */
function memberProviderProblems(path, profileName, label, member) {
  const provider = typeof member?.provider === 'string' ? member.provider.trim() : ''
  if (provider === '' || provider === PROFILE_MEMBER_PROVIDER) return []
  return [`${path}: profile ${profileName} member ${label} provider ${provider} must be ${PROFILE_MEMBER_PROVIDER}`]
}

/**
 * Problems when the agent-team reference table and the profile roster disagree.
 *
 * @param {Array<{path: string, text: string}>} profileAssets Profile YAML texts.
 * @param {string} agentTeamText The agent-team reference Markdown.
 * @param {{parseYaml: (text: string) => unknown}} tools YAML parser.
 * @returns {string[]} One problem per profile present on only one side.
 */
export function profileTableProblems(profileAssets, agentTeamText, tools) {
  const { names: declared, problems } = declaredProfileNames(profileAssets, tools)
  const listed = new Set(tableProfileNames(agentTeamText))
  for (const name of [...declared].sort()) {
    if (!listed.has(name)) problems.push(`${AGENT_TEAM_REFERENCE}: profile table is missing profile ${name}`)
  }
  for (const name of [...listed].sort()) {
    if (!declared.has(name)) problems.push(`${AGENT_TEAM_REFERENCE}: profile table names ${name}, which is not declared in the profile asset`)
  }
  return [...new Set(problems)]
}

/** Profile names declared by every profile asset, plus parse failures. */
function declaredProfileNames(profileAssets, tools) {
  const names = new Set()
  const problems = []
  for (const { value: profiles } of profileAssetsWithProblems(profileAssets, tools.parseYaml, profileMapOf, problems)) {
    for (const name of Object.keys(profiles)) names.add(name)
  }
  return { names, problems }
}

/** Profile names listed in the reference's `## Choose the profile` table. */
function tableProfileNames(text) {
  const names = new Set()
  for (const line of profileTableLines(text)) {
    const cells = line.split('|')
    if (cells.length < 4) continue
    for (const match of cells[2].matchAll(/`([a-z0-9-]+)`/gu)) names.add(match[1])
  }
  return [...names]
}

/** Lines of the profile selection table, or none when the section or table is absent. */
function profileTableLines(text) {
  const lines = text.split('\n')
  const start = lines.findIndex((line) => /^## Choose the profile\s*$/u.test(line))
  if (start < 0) return []
  const table = []
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^##\s/u.test(lines[index])) break
    if (lines[index].trimStart().startsWith('|')) table.push(lines[index])
  }
  return table
}

/**
 * Context-cap consistency across the owning skill, event-watch.mjs, and the
 * AgentTeams profile. The skill owns the two cap pairs; event-watch carries the
 * execution pair, and the profile protocols keep the default pair because they
 * are injected at runtime and cannot read the skill.
 *
 * @param {{skillText: string, eventWatchText: string, profileText: string}} input Live texts.
 * @returns {string[]} One problem per inconsistent cap source.
 */
export function contextCapProblems(input) {
  const pairs = capPairs(input.skillText)
  const eventPair = eventWatchCapPair(input.eventWatchText)
  if (eventPair === null) return ['context caps: event-watch.mjs must declare CONTEXT_WARN and CONTEXT_STOP']
  const problems = []
  if (!pairs.some((pair) => samePair(pair, eventPair))) {
    problems.push(`context caps: event-watch.mjs CONTEXT_WARN/CONTEXT_STOP (${String(eventPair.first)}/${String(eventPair.second)}) do not match .agents/skills/dispatcher-sessions/SKILL.md`)
  }
  const remaining = pairs.filter((pair) => !samePair(pair, eventPair))
  if (remaining.length !== 1) {
    problems.push(`context caps: .agents/skills/dispatcher-sessions/SKILL.md must state one default pair beside the event-watch pair ${String(eventPair.first)}/${String(eventPair.second)}; found ${String(remaining.length)}`)
    return problems
  }
  problems.push(...profileCapProblems(remaining[0], input))
  return problems
}

/** Every non-empty profile protocol with its profile name, parsed from profile assets. */
function parsedProfileProtocols(profileAssets, yaml) {
  if (!Array.isArray(profileAssets) || yaml === undefined) return null
  const protocols = []
  for (const asset of profileAssets) {
    const profiles = profileMapOf(asset, yaml.parseYaml)
    if (profiles instanceof Error) return null
    for (const [name, profile] of Object.entries(profiles)) {
      if (typeof profile?.protocol !== 'string' || profile.protocol.trim() === '') continue
      protocols.push({ name, protocol: profile.protocol.replace(/\s+/gu, ' ').trim() })
    }
  }
  return protocols
}

/** Ordered cap tokens in one captain protocol text, preserving repetitions. */
function orderedProtocolCaps(protocol) {
  const captain = protocol.split('【成员】')[0]
  return scanCapTokens(captain)
}

/** Display one normalized cap token as 万 when whole. */
function formatCapToken(value) {
  return value % 10_000 === 0 ? String(value / 10_000) : String(value)
}

/** Whether two cap pairs carry the same numbers. */
function samePair(left, right) {
  return left.first === right.first && left.second === right.second
}

/** Ordered per-protocol problems for parsed profile protocols. */
function orderedProfileCapProblems(defaultPair, profileProtocols) {
  const expected = `${String(defaultPair.first / 10_000)}/${String(defaultPair.second / 10_000)} 万`
  const stated = profileProtocols
    .map((entry) => ({ name: entry.name, tokens: orderedProtocolCaps(entry.protocol) }))
    .filter((entry) => entry.tokens.length > 0)
  if (stated.length === 0) return ['context caps: AgentTeams profile protocols must state the default cap pair']
  const expectedValues = new Set([defaultPair.first, defaultPair.second])
  return stated.flatMap((entry) => {
    if (entry.tokens.length < 2) {
      return [`context caps: AgentTeams profile ${entry.name} must state ordered handoff and stop cap numbers`]
    }
    const conflicting = entry.tokens.some((token) => !expectedValues.has(token))
    const ascending = entry.tokens.every((token, index) => index === 0 || token >= entry.tokens[index - 1])
    const ordered = ascending && entry.tokens[0] === defaultPair.first && entry.tokens.includes(defaultPair.second)
    if (!conflicting && ordered) return []
    const actual = `${entry.tokens.map(formatCapToken).join('/')} 万`
    return [`context caps: AgentTeams profile ${entry.name} cap numbers (${actual}) do not match .agents/skills/dispatcher-sessions/SKILL.md (${expected})`]
  })
}

/** Legacy whole-text profile cap comparison for callers that pass no parsed protocols. */
function legacyProfileCapProblems(defaultPair, profileText) {
  const expected = new Set([defaultPair.first / 10_000, defaultPair.second / 10_000])
  const actual = profileCapNumbers(profileText)
  if (actual.size === 0) return ['context caps: AgentTeams profile protocols must state the default cap pair']
  if (sameNumberSet(actual, expected)) return []
  return [`context caps: AgentTeams profile cap numbers (${[...actual].sort((a, b) => a - b).join('/')} 万) do not match .agents/skills/dispatcher-sessions/SKILL.md (${[...expected].sort((a, b) => a - b).join('/')} 万)`]
}

/** Profile consistency for the default pair that sits beside the event pair. */
function profileCapProblems(defaultPair, input) {
  if (defaultPair.first % 10_000 !== 0 || defaultPair.second % 10_000 !== 0) {
    return [`context caps: default pair ${String(defaultPair.first)}/${String(defaultPair.second)} in .agents/skills/dispatcher-sessions/SKILL.md is not expressible as 万`]
  }
  return Array.isArray(input.profileProtocols)
    ? orderedProfileCapProblems(defaultPair, input.profileProtocols)
    : legacyProfileCapProblems(defaultPair, input.profileText)
}

/** Cap pairs stated as slash-separated token counts in prose. */
function capPairs(text) {
  const found = new Map()
  for (const match of text.matchAll(/(\d[\d,_]*)\s*(k|K|万)?\s*\/\s*(\d[\d,_]*)\s*(k|K|万)?/gu)) {
    const unit = match[2] ?? match[4]
    const first = scaleCapNumber(match[1], unit)
    const second = scaleCapNumber(match[3], match[4] ?? match[2])
    if (!Number.isFinite(first) || !Number.isFinite(second)) continue
    found.set(`${String(first)}/${String(second)}`, { first, second })
  }
  return [...found.values()]
}

/** One numeric token scaled by its unit. */
function scaleCapNumber(raw, unit) {
  const value = Number(raw.replace(/[,_]/gu, ''))
  if (unit === 'k' || unit === 'K') return value * 1_000
  if (unit === '万') return value * 10_000
  return value
}

/** The execution cap pair declared by event-watch.mjs, or null. */
function eventWatchCapPair(text) {
  const warn = /\bCONTEXT_WARN\s*=\s*([0-9_]+)/u.exec(text)
  const stop = /\bCONTEXT_STOP\s*=\s*([0-9_]+)/u.exec(text)
  if (warn === null || stop === null) return null
  return { first: Number(warn[1].replace(/_/gu, '')), second: Number(stop[1].replace(/_/gu, '')) }
}

/** Whole 万 numbers carried by protocol text; decimals such as comments are ignored. */
function profileCapNumbers(text) {
  const numbers = new Set()
  for (const match of text.matchAll(/(?<![\d.])(\d+)\s*万/gu)) numbers.add(Number(match[1]))
  for (const match of text.matchAll(/(?<![\d.])(\d+)\s*\/\s*(\d+)\s*万/gu)) {
    numbers.add(Number(match[1]))
    numbers.add(Number(match[2]))
  }
  return numbers
}

/** Whether two numeric sets contain the same members. */
function sameNumberSet(left, right) {
  if (left.size !== right.size) return false
  for (const value of left) if (!right.has(value)) return false
  return true
}

/** Context-cap consistency problems, using parsed profile protocols when available. */
function contextCapSection(input) {
  if (input.contextCaps === undefined) return []
  const profileProtocols = parsedProfileProtocols(input.profileAssets, input.yaml)
  const caps = profileProtocols === null ? input.contextCaps : { ...input.contextCaps, profileProtocols }
  return contextCapProblems(caps)
}

/** Profile protocol, member field, provider, and table problems. */
function profileLintProblems(input) {
  if (!Array.isArray(input.profileAssets) || input.yaml === undefined) return []
  const problems = [
    ...protocolProblems(input.profileAssets, input.yaml),
    ...profileMemberProblems(input.profileAssets, input.yaml),
    ...fallbackRouteProblems(input.profileAssets, input.yaml),
  ]
  const agentTeam = agentTeamAsset(input.assets)
  if (agentTeam !== undefined) problems.push(...profileTableProblems(input.profileAssets, agentTeam.text, input.yaml))
  return [...new Set(problems)]
}

/** The agent-team reference asset from the supplied assets, if present. */
function agentTeamAsset(assets) {
  if (!Array.isArray(assets)) return undefined
  return assets.find((asset) => asset.path === AGENT_TEAM_REFERENCE)
}

/**
 * The full lint verdict.
 *
 * @param {object} input Lint inputs.
 * @param {Array<{path: string, text: string}>} input.assets Every orchestration asset.
 * @param {Array<{path: string, text: string}>} [input.profileAssets] Profile YAML assets.
 * @param {string} [input.stageTemplate] Stage template text.
 * @param {{skillText: string, eventWatchText: string, profileText: string}} [input.contextCaps] Texts for the context-cap consistency check.
 * @param {{packageScripts?: object, gateIds?: string[], aggregates?: string[], workflowNames?: string[], fileExists?: (rel: string) => boolean, installedProfile?: {status: string, path?: string}, strictProfile?: boolean}} [input.catalogues] Known names, file probe, and drift status.
 * @param {{parseYaml: (text: string) => unknown}} [input.yaml] YAML parser.
 * @returns {{problems: string[], notes: string[]}} Blocking problems and explicit non-blocking notes.
 */
export function orchestrationLintProblems(input) {
  const catalogues = input.catalogues ?? {}
  const problems = []
  if (typeof input.stageTemplate === 'string') problems.push(...stageFieldProblems(input.stageTemplate))
  problems.push(...referenceProblems(input.assets, catalogues))
  const secretTargets = [...input.assets]
  for (const asset of Array.isArray(input.profileAssets) ? input.profileAssets : []) {
    if (!secretTargets.some((target) => target.path === asset.path)) secretTargets.push(asset)
  }
  problems.push(...secretProblems(secretTargets))
  problems.push(...profileLintProblems(input))
  problems.push(...contextCapSection(input))
  const drift = profileDriftProblems(catalogues.installedProfile, catalogues.strictProfile === true)
  return { problems: [...problems, ...drift.problems], notes: drift.notes }
}

/**
 * The installed-profile comparison result, with the explicit not-applicable
 * case kept distinct from a match.
 *
 * @param {{status: string, path?: string}|undefined} installed Result of `applyProfile({check: true})`.
 * @param {boolean} strict Fail on a semantic mismatch.
 * @returns {{problems: string[], notes: string[]}} Problems and notes.
 */
export function profileDriftProblems(installed, strict) {
  if (installed === undefined) return { problems: [], notes: [] }
  if (installed.status === 'missing-file') {
    return { problems: [], notes: [`orchestration-lint: installed profile is absent (${installed.path ?? 'unknown path'}); drift check not-applicable`] }
  }
  if (installed.status === 'consistent') {
    return { problems: [], notes: [`orchestration-lint: installed profile matches the source (${installed.path ?? 'unknown path'})`] }
  }
  const message = `orchestration-lint: installed profile differs from the source (${installed.path ?? 'unknown path'}); run node .agents/skills/dispatcher-sessions/scripts/apply-profile.mjs --check and install it when authorized`
  return strict ? { problems: [message], notes: [] } : { problems: [], notes: [`${message} [reported, not blocking: profile install is repository-external]`] }
}
