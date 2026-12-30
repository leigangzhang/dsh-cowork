#!/usr/bin/env node
/**
 * Shared temporary DSH host lifecycle for evidence lanes.
 *
 * The host smoke and the browser panel lane both need the same security and
 * cleanup contract: pack the current `lib/` artifact, install it into a fresh
 * `DSH_HOME`, start `dsh web` on a random loopback port, exchange the printed
 * one-time URL for a session cookie, and remove every temporary path when the
 * lane stops. This module owns that lifecycle so the two lanes cannot drift.
 *
 * The cookie is returned in memory only. It is never logged, persisted, or
 * placed in an error message. `lib/` is local build output; callers must run
 * `npm run build` before starting this helper.
 *
 * Every host lane runs against one of two roles (PLAN-V0.4 §7 E10). The `floor`
 * role is the minimum version `package.json` declares in `engines.dsh`; the
 * `latest` role is the newest host binary the runner has. `DSH_BIN_FLOOR` and
 * `DSH_BIN_LATEST` name the binaries, `DSH_HOST_ROLE` selects the role for one
 * lane, and `hostMatrixPreflight` refuses a matrix whose floor binary does not
 * satisfy the declared range. The release evidence records both roles, so a
 * record that skipped the floor host is visibly incomplete.
 */
import { setImmediate as yieldToEvents } from 'node:timers/promises'
import { createLiveOwnership } from './live-host-ownership.mjs'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { packArtifact } from './pack-artifact.mjs'
import { HOST_CHECK_NAMES, recheckBuild } from './build-record.mjs'
import { parseHostVersion } from './versions.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(here, '../..')

/** The URL line `dsh web` prints when it is ready for the one-time exchange. */
const READY_PATTERN = /dsh web: (http:\/\/[^\s]+)/
const READY_TIMEOUT_MS = 90_000
const COMMAND_TIMEOUT_MS = 180_000
export const SHUTDOWN_TIMEOUT_MS = 5_000
const STOP_POLL_MS = 50
export const CLEANUP_FORCE_EXIT_MS = 10_000
const HOST_LOG_TAIL_CHARS = 64 * 1024
const SIGNAL_EXIT_CODES = Object.freeze({ SIGHUP: 129, SIGINT: 130, SIGABRT: 134, SIGTERM: 143 })

/** Host children currently owned by a session, so signal cleanup can reach them all. */
const activeHostChildren = new Set()
const hostStops = new WeakMap()
const liveStops = new WeakMap()

/** Wait without busy-spinning. */
const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms))

/** The two hosts every release record must cover. */
export const HOST_ROLES = Object.freeze(['floor', 'latest'])

/** The environment variable that names each role's binary. */
const HOST_BINARY_VARIABLES = Object.freeze({ floor: 'DSH_BIN_FLOOR', latest: 'DSH_BIN_LATEST' })

/** `package.json` field that declares the minimum supported DSH version. */
const FLOOR_ENGINE = 'dsh'

/** Upper bound for one host version probe. */
const HOST_PROBE_TIMEOUT_MS = 15_000

/**
 * Compare one prerelease identifier pair: numeric identifiers order by value
 * and sort before alphanumeric ones (SemVer §11).
 *
 * @param {string} left Left identifier.
 * @param {string} right Right identifier.
 * @returns {number} Negative, zero, or positive.
 */
function comparePrereleaseIdentifier(left, right) {
  const leftNumeric = /^\d+$/u.test(left)
  const rightNumeric = /^\d+$/u.test(right)
  if (leftNumeric && rightNumeric) return Number(left) - Number(right)
  if (leftNumeric) return -1
  if (rightNumeric) return 1
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * Compare two prerelease identifier lists per SemVer §11.
 *
 * @param {string[]} left Left identifiers.
 * @param {string[]} right Right identifiers.
 * @returns {number} Negative, zero, or positive as `left` sorts before, equal, or after `right`.
 */
function comparePrerelease(left, right) {
  if (left.length === 0 || right.length === 0) {
    if (left.length === right.length) return 0
    return left.length === 0 ? 1 : -1
  }
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index]
    const b = right[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    const compared = comparePrereleaseIdentifier(a, b)
    if (compared !== 0) return compared
  }
  return 0
}

/**
 * Compare two host versions, including the prerelease ordering.
 *
 * @param {string|object} left Left version text or parsed version.
 * @param {string|object} right Right version text or parsed version.
 * @returns {number} Negative, zero, or positive.
 * @throws {Error} When either value is not a version.
 */
export function compareHostVersions(left, right) {
  const a = typeof left === 'string' ? parseHostVersion(left) : left
  const b = typeof right === 'string' ? parseHostVersion(right) : right
  if (a === null || b === null) throw new Error(`cannot compare host versions ${JSON.stringify(left)} and ${JSON.stringify(right)}`)
  for (const field of ['major', 'minor', 'patch']) {
    if (a[field] !== b[field]) return a[field] < b[field] ? -1 : 1
  }
  return comparePrerelease(a.prerelease, b.prerelease)
}

/**
 * The floor version `engines.dsh` declares.
 *
 * Only a `>=<version>` range has one unambiguous floor; any other range is a
 * configuration the floor guard cannot read, so it fails instead of guessing.
 *
 * @param {object} packageJson Parsed repository manifest.
 * @returns {{range: string, minimum: string, parsed: object}} Declared floor.
 * @throws {Error} when the engine range is missing or not a `>=<version>` range.
 */
export function floorRequirement(packageJson) {
  const range = packageJson?.engines?.[FLOOR_ENGINE]
  if (typeof range !== 'string' || range.trim() === '') {
    throw new Error(`package.json engines.${FLOOR_ENGINE} is missing; the floor host has no declared minimum`)
  }
  const match = /^>=\s*(\S+)$/u.exec(range.trim())
  const parsed = match === null ? null : parseHostVersion(match[1])
  if (parsed === null) {
    throw new Error(`package.json engines.${FLOOR_ENGINE} "${range.trim()}" is not a ">=<version>" range the host matrix can check`)
  }
  return { range: range.trim(), minimum: parsed.text, parsed }
}

/**
 * The role one lane runs as.
 *
 * @param {Record<string, string|undefined>} [environment] Process environment.
 * @returns {'floor'|'latest'} Role.
 * @throws {Error} on an unknown role instead of silently defaulting.
 */
export function hostRoleFrom(environment = process.env) {
  const configured = environment.DSH_HOST_ROLE
  if (configured === undefined || configured === '') return 'latest'
  if (!HOST_ROLES.includes(configured)) {
    throw new Error(`DSH_HOST_ROLE must be one of ${HOST_ROLES.join('|')}, got ${JSON.stringify(configured)}`)
  }
  return configured
}

/**
 * The binary one role runs, from the role's variable.
 *
 * The latest role keeps the historical `DSH_BIN` fallback; the floor role never
 * falls back, because aliasing it to the newest binary would hide the missing
 * floor the evidence is meant to prove.
 *
 * @param {'floor'|'latest'} role Host role.
 * @param {Record<string, string|undefined>} [environment] Process environment.
 * @returns {string} Executable path or command name.
 * @throws {Error} when the floor binary is not configured.
 */
export function binaryForHostRole(role, environment = process.env) {
  if (!HOST_ROLES.includes(role)) throw new Error(`unknown host role ${JSON.stringify(role)}`)
  const variable = HOST_BINARY_VARIABLES[role]
  const configured = environment[variable]
  if (typeof configured === 'string' && configured.trim() !== '') return configured.trim()
  if (role === 'floor') {
    throw new Error(`host matrix: ${variable} is required for the floor host; point it at a DSH binary satisfying package.json engines.dsh`)
  }
  const fallback = environment.DSH_BIN
  return typeof fallback === 'string' && fallback.trim() !== '' ? fallback.trim() : 'dsh'
}

/** SHA-256 of an absolute path, the binary identity the evidence records. */
function binaryPathSha256(binary) {
  return createHash('sha256').update(resolve(binary)).digest('hex')
}

/** Read one host's `--version`, naming the role and expected range on failure. */
function probeHostVersion({ role, binary, environment, expected }) {
  const result = spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: HOST_PROBE_TIMEOUT_MS, env: environment })
  if (result.error !== undefined || result.status !== 0) {
    const reason = result.error === undefined ? `exit ${String(result.status)}` : result.error.message
    throw new Error(`host preflight: ${HOST_BINARY_VARIABLES[role]} '${binary}' --version failed (${reason}); expected ${expected} (package.json engines.${FLOOR_ENGINE})`)
  }
  return String(result.stdout).trim()
}

/**
 * Resolve one host role into the identity the lanes record.
 *
 * The floor role must report a version at or above `engines.dsh`; both roles
 * must report a parsable version. The identity carries the role, the version,
 * and a SHA-256 of the binary path, never the environment or secrets.
 *
 * @param {{role: 'floor'|'latest', environment?: Record<string, string|undefined>, packageJson: object, floor?: object}} input Role and manifest.
 * @returns {{role: string, binary: string, version: string, binarySha256: string, parsed: object}} Host identity.
 * @throws {Error} when the binary is missing, unparsable, or below the floor.
 */
export function hostIdentityFor({ role, environment = process.env, packageJson, floor = null }) {
  const requirement = floor ?? floorRequirement(packageJson)
  const binary = binaryForHostRole(role, environment)
  const version = probeHostVersion({ role, binary, environment, expected: requirement.range })
  const parsed = parseHostVersion(version)
  if (parsed === null) {
    throw new Error(`host preflight: ${HOST_BINARY_VARIABLES[role]} '${binary}' reports unparseable version ${JSON.stringify(version)}; expected ${requirement.range} (package.json engines.${FLOOR_ENGINE})`)
  }
  if (role === 'floor' && compareHostVersions(parsed, requirement.parsed) < 0) {
    throw new Error(`host preflight: ${HOST_BINARY_VARIABLES.floor} '${binary}' reports ${version}; expected ${requirement.range} (package.json engines.${FLOOR_ENGINE})`)
  }
  return { role, binary, version, binarySha256: binaryPathSha256(binary), parsed }
}

/**
 * Resolve and validate both host roles before any lane starts.
 *
 * This is the guard behind the completion criteria: a floor binary that is
 * absent, unreadable, or older than `engines.dsh` fails here and names the
 * expected version, and a latest binary older than the floor fails too.
 *
 * @param {{environment?: Record<string, string|undefined>, packageJson?: object, packageRoot?: string}} [input] Environment and manifest.
 * @returns {{floor: object, latest: object, requirement: object}} Both identities.
 * @throws {Error} on a missing/invalid host or an unsupported engine range.
 */
export function hostMatrixPreflight({ environment = process.env, packageJson = null, packageRoot: root = packageRoot } = {}) {
  const manifest = packageJson ?? JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
  const requirement = floorRequirement(manifest)
  const floor = hostIdentityFor({ role: 'floor', environment, packageJson: manifest, floor: requirement })
  const latest = hostIdentityFor({ role: 'latest', environment, packageJson: manifest, floor: requirement })
  if (compareHostVersions(latest.parsed, floor.parsed) < 0) {
    throw new Error(`host preflight: ${HOST_BINARY_VARIABLES.latest} '${latest.binary}' reports ${latest.version}, older than the floor host ${floor.version}; expected at or above ${requirement.range}`)
  }
  return { floor, latest, requirement }
}

/** Extract the authenticated URL without trusting the rest of the host output. */
export function readyUrlFrom(output) {
  return READY_PATTERN.exec(output)?.[1] ?? null
}

/** Fold one or more Set-Cookie headers into a single request Cookie header. */
export function authCookieFrom(headers) {
  const values = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : [headers.get('set-cookie')].filter((value) => value !== null)
  return values
    .filter((value) => typeof value === 'string' && value.trim() !== '')
    .map((value) => value.split(';', 1)[0])
    .join('; ')
}

/**
 * The `--patch` overlay the evidence hosts use.
 *
 * `repoPath` is the repository the plugin points at; `enableDevRoutes` adds the
 * loopback health route used by readiness checks. Routing is disabled so the
 * host never asks a model to classify fixture intents. `idleAfterMs` and
 * `extraEntries` exist for the E2E lane, which pins a lifecycle threshold and
 * replaces the model provider with its scripted endpoint; both are appended to
 * the same patch so the plugin entry stays the first row.
 */
export function profilePatch(repoPath, options = {}) {
  const enableDevRoutes = options.enableDevRoutes ?? true
  const routing = options.routing ?? false
  const extraEntries = options.extraEntries ?? []
  const lines = [
    '- id: dsh-cowork',
    '  config:',
    `    repoPath: ${JSON.stringify(repoPath)}`,
    `    enableDevRoutes: ${enableDevRoutes ? 'true' : 'false'}`,
    '    routing:',
    `      enabled: ${routing ? 'true' : 'false'}`,
  ]
  if (options.idleAfterMs !== undefined) lines.push(`    idleAfterMs: ${String(options.idleAfterMs)}`)
  if (options.superAgent === true) lines.push('    superAgent: true')
  if (extraEntries.length > 0) lines.push('', ...extraEntries)
  lines.push('')
  return lines.join('\n')
}

/** Pure facts checked after the host answers; tests pin the failure shape. */
export function hostChecks({ healthStatus, health, unauthApiStatus, unauthPlanApiStatus, expectedPlugin, expectedVersion, expectedRepoPath }) {
  const passed = [
    healthStatus === 200,
    health?.plugin === expectedPlugin,
    health?.version === expectedVersion,
    health?.repoPath === expectedRepoPath,
    unauthApiStatus === 401 || unauthApiStatus === 403,
    unauthPlanApiStatus === 401 || unauthPlanApiStatus === 403,
  ]
  return HOST_CHECK_NAMES.map((name, index) => ({ name, passed: passed[index] }))
}

function runCommand(command, args, options) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: COMMAND_TIMEOUT_MS,
    ...options,
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited ${String(result.status)}\n${result.stdout}\n${result.stderr}`)
  }
  return result
}

/**
 * Consume the host pipes for its whole lifetime and retain a bounded tail.
 *
 * Removing the listeners after readiness leaves the child writing into an
 * unread pipe, which can block a long browser run and drops host-side failures
 * from the evidence. This keeps one bounded buffer and resolves readiness from
 * the same stream.
 */
function attachHostOutput(child) {
  let output = ''
  let settled = false
  let resolveReady
  let rejectReady
  const ready = new Promise((resolveUrl, rejectUrl) => {
    resolveReady = resolveUrl
    rejectReady = rejectUrl
  })
  const finish = (error, url) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    if (error !== null) rejectReady(error)
    else resolveReady(url)
  }
  const onData = (chunk) => {
    output += chunk.toString()
    if (output.length > HOST_LOG_TAIL_CHARS) output = output.slice(-HOST_LOG_TAIL_CHARS)
    if (!settled) {
      const url = readyUrlFrom(output)
      if (url !== null) finish(null, url)
    }
  }
  const onExit = (code) => {
    finish(new Error(`dsh web exited before printing its URL (code ${String(code)})`))
  }
  // A bounded deadline is not a readiness sleep: readiness is still the URL.
  const timer = setTimeout(() => finish(new Error('dsh web did not print its URL within 90s')), READY_TIMEOUT_MS)
  child.stdout?.on('data', onData)
  child.stderr?.on('data', onData)
  child.once('exit', onExit)
  return {
    ready,
    tail: () => output,
    detach: () => {
      child.stdout?.off('data', onData)
      child.stderr?.off('data', onData)
      child.off('exit', onExit)
      clearTimeout(timer)
    },
  }
}

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolveExit) => child.once('exit', () => resolveExit()))
}

/**
 * Send one signal to a child's process group, forgiving an already-empty group.
 *
 * @param {number|undefined} pid Process group leader pid.
 * @param {string} signal Signal name.
 * @returns {void}
 */
function killProcessGroup(pid, signal) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if (/** @type {{code?: string}} */ (error).code !== 'ESRCH') throw error
  }
}

/** Whether any process still belongs to the group led by `pid`. */
function processGroupAlive(pid) {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return /** @type {{code?: string}} */ (error).code === 'EPERM'
  }
}

/**
 * Stop a detached host process and every process in its group.
 *
 * SIGTERM first so the host can close cleanly, then SIGKILL after the bounded
 * shutdown grace. The group probe covers grandchildren that outlive the leader.
 *
 * @param {import('node:child_process').ChildProcess|null} child Host process.
 * @returns {Promise<void>}
 */
function stopChild(child, shutdownTimeoutMs = SHUTDOWN_TIMEOUT_MS, forceDeadline) {
  if (child === null) return Promise.resolve()
  const existing = hostStops.get(child)
  if (existing) return existing
  const stopLive = liveStops.get(child)
  const stopping = stopLive ? stopLive(shutdownTimeoutMs, forceDeadline) : stopProcess(child, shutdownTimeoutMs)
  hostStops.set(child, stopping)
  return stopping
}

async function stopProcess(child, shutdownTimeoutMs) {
  if (child === null) return
  const pid = child.pid
  const exited = () => child.exitCode !== null || child.signalCode !== null
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    if (!exited()) child.kill('SIGTERM')
    return
  }
  killProcessGroup(pid, 'SIGTERM')
  const deadline = Date.now() + shutdownTimeoutMs
  while (Date.now() < deadline) {
    if (exited() && !processGroupAlive(pid)) return
    await delay(STOP_POLL_MS)
  }
  killProcessGroup(pid, 'SIGKILL')
  if (!exited()) await Promise.race([waitForExit(child), delay(shutdownTimeoutMs)])
}

/** Stop every host process currently owned by a starting or running session. */
async function terminateActiveHostChildren(forceDeadline) {
  const results = await Promise.allSettled([...activeHostChildren].map(child => stopChild(child, SHUTDOWN_TIMEOUT_MS, forceDeadline)))
  const failed = results.find(result => result.status === 'rejected')
  if (failed) throw failed.reason
}

/**
 * Run a cleanup callback when a termination signal arrives, then exit non-zero.
 *
 * The first signal starts cleanup once; duplicate signals from a wrapper that
 * also forwards the group signal are ignored while cleanup is in flight. A
 * cleanup that stalls still exits after `forceExitMs`.
 *
 * @param {(signal: string) => void|Promise<void>} cleanup Lane teardown.
 * @param {{forceExitMs?: number}} [options] Bounded cleanup wait.
 * @returns {() => void} Uninstaller for the active handlers.
 */
export function installSignalCleanup(cleanup, options = {}) {
  const forceExitMs = options.forceExitMs ?? CLEANUP_FORCE_EXIT_MS
  const handlers = new Map()
  let cleaning = false
  const onSignal = (signal) => {
    if (cleaning) return
    cleaning = true
    options.onCancel?.()
    const code = SIGNAL_EXIT_CODES[signal] ?? 1
    process.exitCode = code
    const deadline = performance.now() + forceExitMs
    const timer = setTimeout(() => process.exit(code), forceExitMs)
    const report = (label, error) => {
      if (options.canLog?.() !== false) console.error(`${label} after ${String(signal)} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    const closeLane = Promise.resolve().then(() => cleanup(signal)).catch(error => report('cleanup', error))
    const closeHosts = () => terminateActiveHostChildren(deadline).catch(error => report('host cleanup', error))
    const stopping = options.signal ? Promise.allSettled([closeHosts(), closeLane]) : closeLane.then(closeHosts)
    stopping
      .finally(() => {
        clearTimeout(timer)
        process.exit(code)
      })
  }
  for (const signal of Object.keys(SIGNAL_EXIT_CODES)) {
    handlers.set(signal, onSignal)
    process.on(signal, onSignal)
  }
  options.signal?.addEventListener('abort', onSignal, { once: true })
  return () => {
    options.signal?.removeEventListener('abort', onSignal)
    for (const [signal, handler] of handlers) process.off(signal, handler)
  }
}

const ARTIFACT_FILES = ['lib/index.js', 'lib/client.js']

function assertArtifact(root) {
  for (const path of ARTIFACT_FILES) {
    if (!existsSync(resolve(root, path))) {
      throw new Error(`${path} is missing; run \`npm run build\` first`)
    }
  }
}

/**
 * The paths one temporary host owns, all derived from one `mkdtemp` root so
 * `stop` can remove the whole tree without tracking each file separately.
 *
 * @param {object} [options] The same options `startDshHost` accepts.
 * @param {string} [root] Package root the artifact and tarball come from.
 * @returns {{root: string, patchRepoPath: string, cwd: string, profileName: string, tempRoot: string, dshHome: string, npmCache: string, patchPath: string}}
 */
export function hostLayout(options = {}, root = packageRoot) {
  const prefix = options.prefix ?? 'cowork-host-session-'
  const tempRoot = mkdtempSync(join(tmpdir(), prefix))
  return {
    root,
    patchRepoPath: options.patchRepoPath ?? root,
    cwd: options.cwd ?? root,
    profileName: options.profileName ?? 'cowork-evidence',
    tempRoot,
    dshHome: join(tempRoot, 'dsh-home'),
    npmCache: join(tempRoot, 'npm-cache'),
    patchPath: join(tempRoot, 'profile-patch.yml'),
  }
}

/**
 * The child environment: the caller's values with an isolated DSH home and npm
 * cache, so a lane never reads or writes the user's real profile.
 *
 * @param {{dshHome: string, npmCache: string}} layout
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env] Extra environment for every child.
 * @returns {NodeJS.ProcessEnv}
 */
export function hostEnvironment(layout, options = {}) {
  return {
    ...process.env,
    ...(options.env ?? {}),
    DSH_HOME: layout.dshHome,
    npm_config_cache: layout.npmCache,
  }
}

function removeTempRoot(tempRoot, keep) {
  if (keep !== true) rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

async function stopConnection(connection, shutdownTimeoutMs = SHUTDOWN_TIMEOUT_MS) {
  if (connection === null) return
  connection.output.detach()
  try { await stopChild(connection.child, shutdownTimeoutMs) }
  finally { activeHostChildren.delete(connection.child) }
}

/** Pack one package into the temporary profile's staging directory. */
function packHostPackage(layout, hostEnv, packageDirectory) {
  const result = runCommand('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', layout.tempRoot], {
    cwd: packageDirectory,
    env: hostEnv,
  })
  const packed = JSON.parse(result.stdout)[0]
  if (typeof packed?.filename !== 'string' || packed.filename === '') throw new Error('npm pack returned no filename')
  return join(layout.tempRoot, packed.filename)
}

const USER_SOURCE_FIXTURE_PACKAGE = 'dsh-cowork-test-user-source'

/** Package the browser lane’s synthetic source and legacy-host controls. */
export function createUserSourceFixture(laneRoot) {
  const directory = join(laneRoot, USER_SOURCE_FIXTURE_PACKAGE)
  mkdirSync(directory)
  const write = (name, content) => writeFileSync(join(directory, name), content)
  write('package.json', JSON.stringify({
    name: USER_SOURCE_FIXTURE_PACKAGE,
    version: '0.0.0',
    main: './index.cjs',
    exports: { '.': './index.cjs', './client': './client.cjs', './package.json': './package.json' },
    dsh: { client: { platform: 'web', inject: ['dsh-project-cowork'] }, bundle: { patch: './cordis.patch.yml' } },
  }))
  write('index.cjs', 'exports.apply = () => {}\n')
  write('client.cjs', `
window.__ModuleLoader__.load({
  id: ${JSON.stringify(USER_SOURCE_FIXTURE_PACKAGE)},
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const { createPortal } = require('react-dom')
    let LegacyRow
    const legacySlots = {
      inject(name, callback) {
        if (name === 'conversation.chat.node') return callback()
      },
      register(options, component) {
        if (options.key === 'user') LegacyRow = component
        return () => {}
      },
    }
    const body = '旧版普通消息'
    function LegacyRows({ close }) {
      const ordinary = { data: { messageId: 'legacy-normal', time: 1700000000000, content: body } }
      const fallback = { data: { messageId: 'legacy-fallback', content: body } }
      const disclosure = { data: { messageId: 'legacy-annotation', content: '\\uE000cowork-annotation/v1\\uE001\\n旧版批注\\n\\n旧版正文' } }
      return createPortal(h('section', { 'data-testid': 'fixture-legacy-rows',
        style: { position: 'fixed', inset: '1rem 1rem auto', zIndex: 9999, background: 'white' } },
        h('button', { type: 'button', 'data-testid': 'fixture-legacy-close', onClick: close }, '关闭兼容性夹具'),
        h(LegacyRow, { node: ordinary, renderFactorySlot: () => h('span', null, body),
          renderSlotChain: () => h('span', null, '旧版来源') }),
        h(LegacyRow, { node: fallback }),
        h(LegacyRow, { node: disclosure }),
      ), document.body)
    }
    function SourceFixture() {
      const [showLegacy, setShowLegacy] = React.useState(false)
      return h('span', null,
        h('button', { type: 'button', 'data-testid': 'fixture-user-source', onClick: () => setShowLegacy(value => !value) }, '消息来源夹具'),
        showLegacy ? h(LegacyRows, { close: () => setShowLegacy(false) }) : null,
      )
    }
    return {
      inject: ['slots'],
      apply(ctx) {
        require('dsh-project-cowork').apply({ slots: legacySlots, inject() {} })
        ctx.slots.inject('conversation.chat.user.before', () => ctx.slots.register({
          name: 'conversation.chat.user.before',
          select: (owner) => owner.kind === 'user' && owner.source?.kind === 'user' ? true : null,
        }, SourceFixture))
      },
    }
  },
})
`)
  write('cordis.patch.yml', `- insert:\n    - id: ${USER_SOURCE_FIXTURE_PACKAGE}\n      name: ${USER_SOURCE_FIXTURE_PACKAGE}\n`)
  return directory
}

/** Install the current package artifact into the temporary profile. */
function installedFiles(root) {
  const files = []
  function visit(path) {
    const target = join(root, path)
    const stat = lstatSync(target)
    if (stat.isDirectory()) {
      for (const name of readdirSync(target)) visit(path ? join(path, name) : name)
    } else if (stat.isFile() && stat.nlink === 1) files.push(path)
    else throw new Error('unsupported installed package entry')
  }
  visit('')
  return files.sort()
}

function packageManifest(tarball) {
  const { stdout, status } = spawnSync('tar', ['-tzf', tarball], {
    encoding: 'utf8', timeout: COMMAND_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024,
  })
  if (status !== 0) throw new Error('cannot read package manifest')
  return stdout.trim().split('\n').map(entry => {
    if (!entry.startsWith('package/') || entry.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error('invalid package manifest entry')
    }
    return entry.slice('package/'.length)
  })
}

function assertInstalledFile(root, installed, path) {
  const source = join(root, path)
  const target = join(installed, path)
  const sourceMode = lstatSync(source).mode & 0o111
  const targetMode = lstatSync(target).mode & 0o111
  if (sourceMode !== targetMode || !readFileSync(source).equals(readFileSync(target))) {
    throw new Error('installed package mismatch')
  }
}

export function verifyInstalledPackage(root, installed, manifest) {
  if (JSON.stringify(installedFiles(installed)) !== JSON.stringify([...manifest].sort())) {
    throw new Error('installed package file set mismatch')
  }
  for (const path of manifest) assertInstalledFile(root, installed, path)
}

function installHostPackage({ layout, hostEnv, dsh, fixturePackageRoot, build }) {
  const manifest = JSON.parse(readFileSync(resolve(layout.root, 'package.json'), 'utf8'))
  const tarball = build ? join(layout.tempRoot, 'package.tgz') : packHostPackage(layout, hostEnv, layout.root)
  let tarballSha256 = null
  if (build) {
    if (build.record.mode === 'release') copyFileSync(build.tarball, tarball)
    else packArtifact(build.cwd, { packageRoot: layout.root, destination: tarball })
    tarballSha256 = createHash('sha256').update(readFileSync(tarball)).digest('hex')
    if (build.record.tarballSha256 !== null && tarballSha256 !== build.record.tarballSha256) throw new Error('host tarball mismatch')
  }
  runCommand(dsh, ['--profile', layout.profileName, '--from-default-profile', 'web', '--dump-config'], {
    cwd: layout.cwd,
    env: hostEnv,
  })
  runCommand(dsh, ['plugin', '--profile', layout.profileName, 'add', tarball], {
    cwd: layout.cwd,
    env: hostEnv,
  })
  if (fixturePackageRoot !== undefined) {
    const fixture = packHostPackage(layout, hostEnv, fixturePackageRoot)
    runCommand(dsh, ['plugin', '--profile', layout.profileName, 'add', fixture], { cwd: layout.cwd, env: hostEnv })
  }
  // Release artifacts intentionally omit the client source map. The browser
  // coverage lane still needs it to map the served combo bundle back to
  // src/client, so restore the local build map into this temporary install.
  const localMap = join(layout.root, 'lib', 'client.js.map')
  const installedMap = join(
    layout.dshHome,
    'profiles',
    layout.profileName,
    'node_modules',
    'dsh-project-cowork',
    'lib',
    'client.js.map',
  )
  if (build) {
    verifyInstalledPackage(layout.root, dirname(dirname(installedMap)), packageManifest(tarball))
    recheckBuild(build.cwd, build)
  }
  if (existsSync(localMap)) {
    copyFileSync(localMap, installedMap)
    if (build) assertInstalledFile(layout.root, dirname(dirname(installedMap)), 'lib/client.js.map')
  }
  return { manifest, tarball, tarballSha256 }
}

/** Spawn the host process and attach its bounded output. */
function spawnHostProcess({ layout, hostEnv, dsh, ownership }) {
  const child = spawn(dsh, ['--profile', layout.profileName, '--patch', layout.patchPath, '--port', '0', '--no-open'], {
    cwd: layout.cwd,
    env: hostEnv,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  activeHostChildren.add(child)
  if (ownership) liveStops.set(child, ownership.stop)
  else if (layout.live && child.pid) {
    const stop = createLiveOwnership(child)
    liveStops.set(child, stop)
  }
  return { child, output: attachHostOutput(child) }
}

/**
 * Wait for the printed URL and exchange it for a cookie.
 *
 * The caller owns the spawned child; a failure here leaves cleanup to the
 * caller's stop path, which has the provisional connection.
 */
async function authenticateHost({ output }) {
  const authenticatedUrl = await output.ready
  const origin = new URL(authenticatedUrl).origin
  const auth = await fetch(authenticatedUrl, { redirect: 'manual' })
  const cookie = authCookieFrom(auth.headers)
  if (auth.status !== 303 || cookie === '') {
    throw new Error(`DSH token exchange failed (status ${String(auth.status)}, cookie=${cookie === '' ? 'missing' : 'present'})`)
  }
  return { origin, authenticatedUrl, cookie }
}

/**
 * Start one throwaway DSH host from the current package artifact.
 *
 * The returned object is also the restart handle: `restart()` stops the child,
 * keeps `DSH_HOME`, the profile, the installed package, and `tempRoot`, then
 * boots again in the same tree on a fresh loopback port and exchanges the new
 * printed URL for a new cookie. `origin` and `cookie` are replaced in place, so
 * a client must be created again after a restart; `logTail()` keeps the output
 * of every process this session started. `stop()` is the final teardown and
 * still removes the whole temporary tree.
 *
 * @param {object} [options]
 * @param {string} [options.patchRepoPath] Repository path written into the plugin patch.
 * @param {string} [options.cwd] Host process working directory.
 * @param {string} [options.profileName] Temporary profile name.
 * @param {NodeJS.ProcessEnv} [options.env] Extra environment for every child.
 * @param {boolean} [options.keep] Keep the temporary tree after stop.
 * @param {string} [options.prefix] mkdtemp prefix.
 * @param {'floor'|'latest'} [options.role] Host role whose binary and identity this session uses.
 * @param {string} [options.fixturePackageRoot] Local test plugin to install alongside the artifact.
 * @param {object} [options.patchOptions] Optional `profilePatch` fields (idle threshold and extra entries).
 * @returns {Promise<{packageJson: object, host: {role: string, version: string, binarySha256: string}, tarball: string, tempRoot: string, dshHome: string, npmCache: string, origin: string, authenticatedUrl: string, cookie: string, child: import('node:child_process').ChildProcess|null, logTail: () => string, restart: () => Promise<object>, stop: () => Promise<void>}>}
 */
export async function startDshHost(options = {}) {
  const root = options.build?.packageRoot ?? options.packageRoot ?? packageRoot
  if (options.build) recheckBuild(options.build.cwd, options.build)
  const role = options.role ?? 'latest'
  assertArtifact(root)
  const layout = hostLayout(options, root)
  layout.live = options.signal !== undefined
  const hostEnv = hostEnvironment(layout, options)
  // Resolve the host before anything spawns, and remove the temporary tree the
  // layout already created when the preflight fails; the session's own stop()
  // runs only after the handle exists.
  let identity
  try {
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
    identity = hostIdentityFor({ role, environment: hostEnv, packageJson: manifest })
  } catch (error) {
    removeTempRoot(layout.tempRoot, options.keep)
    throw error
  }
  const dsh = identity.binary
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? SHUTDOWN_TIMEOUT_MS
  let stopPromise = null
  let connection = null
  let retainedLog = ''

  /** Move the current child's bounded tail into the retained buffer. */
  const retainLog = () => {
    retainedLog = `${retainedLog}${connection?.output?.tail() ?? ''}`.slice(-HOST_LOG_TAIL_CHARS)
  }

  /** Spawn one host process and authenticate it, replacing the live fields. */
  const startHost = async () => {
    if (options.signal) await yieldToEvents()
    options.signal?.throwIfAborted()
    if (stopPromise !== null) throw new Error('host session already stopped')
    if (options.ownership) await options.ownership.reserve()
    options.signal?.throwIfAborted()
    connection = spawnHostProcess({ layout, hostEnv, dsh, ownership: options.ownership })
    host.child = connection.child
    if (options.ownership) await options.ownership.start(connection.child)
    const auth = await authenticateHost(connection)
    options.signal?.throwIfAborted()
    host.origin = auth.origin
    host.authenticatedUrl = auth.authenticatedUrl
    host.cookie = auth.cookie
  }

  const stop = () => {
    if (stopPromise !== null) return stopPromise
    stopPromise = (async () => {
      retainLog()
      await stopConnection(connection, shutdownTimeoutMs)
      connection = null
      host.child = null
      removeTempRoot(layout.tempRoot, options.keep)
    })()
    return stopPromise
  }

  const restart = async () => {
    if (stopPromise !== null) throw new Error('the host session was already stopped; a stopped session cannot restart')
    retainLog()
    await stopConnection(connection, shutdownTimeoutMs)
    connection = null
    host.child = null
    try {
      await startHost()
    } catch (error) {
      throw new Error(`host restart in ${layout.tempRoot} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    return host
  }

  const host = {
    packageJson: null,
    host: { role: identity.role, version: identity.version, binarySha256: identity.binarySha256 },
    tarball: '',
    tempRoot: layout.tempRoot,
    dshHome: layout.dshHome,
    npmCache: layout.npmCache,
    origin: '',
    authenticatedUrl: '',
    cookie: '',
    child: null,
    logTail: () => `${retainedLog}${connection?.output?.tail() ?? ''}`.slice(-HOST_LOG_TAIL_CHARS),
    restart,
    stop,
  }
  try {
    const installed = installHostPackage({ layout, hostEnv, dsh, fixturePackageRoot: options.fixturePackageRoot, build: options.build })
    writeFileSync(layout.patchPath, profilePatch(layout.patchRepoPath, options.patchOptions), 'utf8')
    host.packageJson = installed.manifest
    host.tarball = installed.tarball
    host.tarballSha256 = installed.tarballSha256
    host.build = options.build
    await startHost()
    return host
  } catch (error) {
    await stop()
    throw error
  }
}
