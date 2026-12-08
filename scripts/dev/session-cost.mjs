#!/usr/bin/env node
/**
 * Report token, step, and context pressure for one AgentTeams team or a list
 * of DSH sessions. The values come from the read-only session projection cache;
 * the command never reads prompts or titles into its output.
 *
 * Usage:
 *   node scripts/dev/session-cost.mjs --team <name>
 *   node scripts/dev/session-cost.mjs --session <id> [--session <id> ...]
 *
 * `DSH_PROJCACHE_DIR` overrides the projection cache directory. A missing
 * session file is reported as `missing`; it is never counted as zero. A team
 * member without a session id is reported as `not-started <name>` and does not
 * contribute to the totals.
 *
 * A headless DSH run loads the base bundle without the `sessionStats`
 * projection, so its cache row has token usage and context pressure but no step
 * count. That absence is reported as `steps=missing` (never as zero); the token
 * totals remain complete, and the average context is left `missing` when any
 * counted session lacks steps. A present-but-malformed `sessionStats` row is
 * still an error: absence and corruption are different facts.
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { runScript } from '../cli-entry.mjs'

const here = dirname(fileURLToPath(import.meta.url))

/** The default projection-cache directory. */
const DEFAULT_PROJCACHE_DIR = join(homedir(), '.dsh/storages/session_projcache/sessions')

/**
 * Resolve the projection-cache directory from the environment.
 *
 * @param {NodeJS.ProcessEnv} [env] Environment to read.
 * @returns {string} Absolute cache directory.
 */
export function projcacheDir(env = process.env) {
  return resolve(env.DSH_PROJCACHE_DIR ?? DEFAULT_PROJCACHE_DIR)
}

/**
 * Reject session ids that could escape the cache directory.
 *
 * @param {string} id Session id.
 * @returns {string} The same id when it is a safe single path segment.
 */
function safeSessionId(id) {
  if (!/^[A-Za-z0-9._-]+$/u.test(id)) throw new Error(`invalid session id: ${id}`)
  return id
}

/**
 * Reject a team record that is not a plain object.
 *
 * @param {unknown} team Parsed team.json.
 * @returns {{ captainSessionId?: unknown, members?: unknown }} The same record.
 */
function assertTeamRecord(team) {
  if (team === null || typeof team !== 'object' || Array.isArray(team)) {
    throw new Error('team.json must be an object')
  }
  return /** @type {{ captainSessionId?: unknown, members?: unknown }} */ (team)
}

/**
 * The captain session id, when the record has one.
 *
 * @param {{ captainSessionId?: unknown }} record Parsed team.json.
 * @returns {string[]} Zero or one session id.
 */
function captainSessionIds(record) {
  return typeof record.captainSessionId === 'string' ? [record.captainSessionId] : []
}

/**
 * The display name of a member whose session never started.
 *
 * @param {object} member Parsed member row.
 * @param {number} index Zero-based member position.
 * @returns {string} Recorded name, or a positional fallback.
 */
function memberName(member, index) {
  const name = /** @type {{name?: unknown}} */ (member).name
  return typeof name === 'string' && name !== '' ? name : `member-${String(index + 1)}`
}

/**
 * The started session ids and not-started names of a team's member rows. The
 * captain is not part of `members`, so the caller prepends it.
 *
 * @param {unknown} members Parsed `team.json` members field.
 * @returns {{ids: string[], notStarted: string[]}} Member session ids and skipped names.
 */
function memberSessions(members) {
  const ids = []
  const notStarted = []
  if (!Array.isArray(members)) return { ids, notStarted }
  for (const [index, member] of members.entries()) {
    if (member === null || typeof member !== 'object') continue
    const id = member.id ?? member.sessionId
    if (typeof id === 'string' && id !== '') {
      ids.push(id)
      continue
    }
    notStarted.push(memberName(member, index))
  }
  return { ids, notStarted }
}

/**
 * Read the session ids and not-started member names owned by one team. The
 * captain is listed first, then members in team order; duplicate ids are
 * collapsed. A member row without a session id, such as a removed or
 * never-spawned member, is returned by name instead of failing the report.
 *
 * @param {unknown} team Parsed team.json.
 * @returns {{ids: string[], notStarted: string[]}} Session ids and skipped member names.
 */
export function readTeamSessions(team) {
  const record = assertTeamRecord(team)
  const members = memberSessions(record.members)
  const ids = [...captainSessionIds(record), ...members.ids]
  if (ids.length === 0) throw new Error('team.json contains no session ids')
  return { ids: [...new Set(ids.map(safeSessionId))], notStarted: members.notStarted }
}

/**
 * Locate a team record in `.agent-teams/<name>/team.json` or its archive.
 *
 * @param {string} agentTeamsRoot Absolute `.agent-teams` directory.
 * @param {string} name Team name.
 * @returns {string} Absolute team.json path.
 */
export function findTeamRecord(agentTeamsRoot, name) {
  if (!/^[A-Za-z0-9._-]+$/u.test(name)) throw new Error(`invalid team name: ${name}`)
  const active = join(agentTeamsRoot, name, 'team.json')
  if (existsSync(active)) return active
  const archived = join(agentTeamsRoot, 'archive', name, 'team.json')
  if (existsSync(archived)) return archived
  throw new Error(`team ${name} not found under ${agentTeamsRoot}`)
}

/**
 * Parse one projection file and return its `record.rows` object.
 *
 * @param {string} id Session id.
 * @param {string} path Projection file.
 * @returns {any} Parsed `record.rows`.
 */
function projectionRows(id, path) {
  let document
  try {
    document = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`cannot read projection for ${id}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const rows = document?.record?.rows
  if (rows === null || typeof rows !== 'object') throw new Error(`projection for ${id} has no record.rows`)
  return rows
}

/**
 * Sum the validated token totals of one projection.
 *
 * @param {string} id Session id.
 * @param {any} rows Parsed `record.rows`.
 * @returns {number} Total tokens across the four usage fields.
 */
function tokenTotals(id, rows) {
  const totals = rows.tokenUsage?.val?.totals
  if (totals === null || typeof totals !== 'object') throw new Error(`projection for ${id} has no tokenUsage.totals`)
  const tokenFields = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
  let tokens = 0
  for (const field of tokenFields) {
    const value = totals[field] ?? 0
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error(`projection for ${id} has invalid tokenUsage.totals.${field}`)
    }
    tokens += value
  }
  return tokens
}

/**
 * The validated session step count, or `null` when the projection has none.
 *
 * `sessionStats` is registered by the web-app bundle; a headless run loads only
 * the base bundle, so the row is absent rather than corrupt. Absence is null;
 * a present row with an invalid count is still an error.
 *
 * @param {string} id Session id.
 * @param {any} rows Parsed `record.rows`.
 * @returns {number|null} Session steps.
 */
function sessionStepCount(id, rows) {
  if (rows.sessionStats === undefined) return null
  const steps = rows.sessionStats?.val?.steps
  if (!Number.isSafeInteger(steps) || steps < 0) throw new Error(`projection for ${id} has an invalid sessionStats.steps`)
  return steps
}

/**
 * The validated context pressure reading.
 *
 * @param {string} id Session id.
 * @param {any} rows Parsed `record.rows`.
 * @returns {number} Pressure tokens.
 */
function contextPressure(id, rows) {
  const pressure = rows.contextPressure?.val?.pressureTokens
  if (!Number.isSafeInteger(pressure) || pressure < 0) {
    throw new Error(`projection for ${id} has no valid contextPressure.pressureTokens`)
  }
  return pressure
}

/**
 * Read one session projection record. A missing file is not an error: callers
 * must surface it as `missing` instead of writing a zero-cost row.
 *
 * @param {string} id Session id.
 * @param {string} cacheDir Projection-cache directory.
 * @returns {{id: string, missing: boolean, tokens?: number, steps?: number|null, avgContextTokens?: number|null, contextPressureTokens?: number|null}} Cost row.
 */
export function readSessionCost(id, cacheDir) {
  safeSessionId(id)
  const path = join(cacheDir, `${id}.json`)
  if (!existsSync(path)) return { id, missing: true }

  const rows = projectionRows(id, path)
  const tokens = tokenTotals(id, rows)
  const steps = sessionStepCount(id, rows)
  const pressure = contextPressure(id, rows)
  return {
    id,
    missing: false,
    tokens,
    steps,
    avgContextTokens: steps === null || steps === 0 ? null : Math.round(tokens / steps),
    contextPressureTokens: pressure,
  }
}

/**
 * Combine cost rows into the pasteable total. Only present sessions contribute
 * to totals; the missing ids are returned separately. `stepsMissing` counts
 * present sessions whose projection carries no step count, and a partial step
 * set leaves `avgContextTokens` unknown instead of silently averaging an
 * incomplete denominator.
 *
 * @param {Array<{id: string, missing: boolean, tokens?: number, steps?: number|null, avgContextTokens?: number|null, contextPressureTokens?: number|null}>} rows Cost rows.
 * @param {string[]} [notStarted] Member names whose session never started.
 * @returns {{sessions: object[], notStarted: string[], totalTokens: number, totalSteps: number, stepsMissing: number, avgContextTokens: number|null, missing: string[]}} Summary.
 */
export function summarizeCosts(rows, notStarted = []) {
  const present = rows.filter((row) => row.missing !== true)
  const totalTokens = present.reduce((sum, row) => sum + (row.tokens ?? 0), 0)
  const totalSteps = present.reduce((sum, row) => sum + (row.steps ?? 0), 0)
  const stepsMissing = present.filter((row) => row.steps === null).length
  return {
    sessions: rows,
    notStarted,
    totalTokens,
    totalSteps,
    stepsMissing,
    avgContextTokens: stepsMissing > 0 || totalSteps === 0 ? null : Math.round(totalTokens / totalSteps),
    missing: rows.filter((row) => row.missing === true).map((row) => row.id),
  }
}

/**
 * Render a deterministic, pasteable report. It intentionally contains only
 * session ids and numbers; prompts and titles stay in the projection cache.
 *
 * @param {ReturnType<typeof summarizeCosts>} summary Cost summary.
 * @returns {string} Report text ending with one newline.
 */
export function formatCostReport(summary) {
  const lines = summary.sessions.map((row) => row.missing === true
    ? `session=${row.id} missing`
    : `session=${row.id} tokens=${String(row.tokens)} steps=${row.steps === null ? 'missing' : String(row.steps)} avgContextTokens=${row.avgContextTokens === null ? 'missing' : String(row.avgContextTokens)} contextPressureTokens=${String(row.contextPressureTokens)}`)
  for (const name of summary.notStarted) lines.push(`not-started ${name}`)
  const stepsMissing = summary.stepsMissing ?? 0
  lines.push(`total tokens=${String(summary.totalTokens)} steps=${stepsMissing > 0 ? 'missing' : String(summary.totalSteps)} avgContextTokens=${summary.avgContextTokens === null ? 'missing' : String(summary.avgContextTokens)} missing=${String(summary.missing.length)}${stepsMissing > 0 ? ` stepsMissing=${String(stepsMissing)}` : ''}`)
  return `${lines.join('\n')}\n`
}

/** Parse one CLI invocation. */
function parseCostArgs() {
  const { values } = parseArgs({
    options: {
      team: { type: 'string' },
      session: { type: 'string', multiple: true },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  return values
}

/**
 * Resolve the requested session ids and read their cost rows.
 *
 * @param {{team?: string, session?: string[]}} values CLI values.
 * @param {{cwd?: string, agentTeamsRoot?: string}} [options] Testable inputs.
 * @returns {{ids: string[], notStarted: string[]}} Session ids and members without a session.
 */
export function resolveSessionIds(values, options = {}) {
  const hasTeam = typeof values.team === 'string'
  const hasSessions = Array.isArray(values.session) && values.session.length > 0
  if (hasTeam === hasSessions) throw new Error('choose exactly one of --team or --session')
  if (hasTeam) {
    const root = options.agentTeamsRoot ?? join(resolve(options.cwd ?? process.cwd()), '.agent-teams')
    const team = JSON.parse(readFileSync(findTeamRecord(root, values.team), 'utf8'))
    return readTeamSessions(team)
  }
  return { ids: values.session.map(safeSessionId), notStarted: [] }
}

/** Print help. */
function printHelp() {
  console.log('usage: node scripts/dev/session-cost.mjs --team <name> | --session <id> [--session <id> ...]')
}

async function main() {
  const values = parseCostArgs()
  if (values.help) return printHelp()
  const cacheDir = projcacheDir()
  const resolved = resolveSessionIds(values)
  const summary = summarizeCosts(resolved.ids.map((id) => readSessionCost(id, cacheDir)), resolved.notStarted)
  process.stdout.write(formatCostReport(summary))
}

runScript(import.meta.url, main, 'session-cost')
