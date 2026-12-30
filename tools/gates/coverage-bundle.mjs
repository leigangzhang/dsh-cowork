/** Per-attempt reports are immutable. Shared coverage/ paths are exports. */
import { generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto'
import { once } from 'node:events'
import { AsyncLocalStorage } from 'node:async_hooks'
import { channel as diagnosticsChannel } from 'node:diagnostics_channel'
import { setImmediate as yieldToEvents } from 'node:timers/promises'
import { createConnection, createServer } from 'node:net'
import { closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize } from 'node:path'
import { tmpdir } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { assertBrowserBuild, assertRunId, buildDirectory, checkDeadline, deadlineValue, durableWrite, readRegular, syncDirectory, verifyBuildRecord, withBuildLock } from '../../scripts/lib/build-record.mjs'
import { sourceFilesIn } from '../../scripts/lib/coverage-owners.mjs'
import { gitListedFiles } from '../../scripts/lib/file-walk.mjs'
import { gitDiffSha256, gitHeadSha, gitPorcelain, sha256 } from '../../scripts/lib/identity.mjs'
import { parseLcov } from '../../scripts/lib/coverage-lcov.mjs'
import { laneResultProblems, resolveRunId } from '../../scripts/lib/lane-result.mjs'

export const UNIT = 'test-unit'
export const BROWSER = 'test-browser'
export const LAYER = 'coverage-layered'
const ISTANBUL = 'istanbul/coverage-final.json'
const FILES = Object.freeze({
  [UNIT]: ['unit.json', 'unit.lcov', ISTANBUL],
  [BROWSER]: ['client.json', 'browser.lcov'],
  [LAYER]: ['layered.json'],
})
const MAX_FILE = 64 * 1024 * 1024
const MAX_META = 1024 * 1024
const INDEX = 'coverage-index'
const CLAIM = 'DSH_COVERAGE_CLAIM'
const CLAIM_MS = 10_000
const CLAIM_BYTES = 16 * 1024
const CLAIM_PEERS = 4
const MAX_SOCKET_BYTES = 103
const ROOTS = ['src/', 'tests/', 'scripts/', 'tools/', '.agents/skills/dispatcher-sessions/scripts/']
const CONFIG = ['package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.client.json', 'cordis.patch.yml', 'README.md', 'LICENSE']

function requireMatch(ok, reason) {
  if (!ok) throw new Error('coverage: ' + reason)
}

function readJson(path) {
  return JSON.parse(readRegular(path, MAX_META))
}

function bytes(value) {
  return Buffer.from(JSON.stringify(value) + '\n')
}

function checkedPath(cwd, relative) {
  let path = realpathSync(cwd)
  for (const part of relative.split('/')) {
    requireMatch(part && part !== '..' && part !== '.' && !part.includes('\\'), 'unsafe path')
    path = join(path, part)
    requireMatch(!lstatSync(path).isSymbolicLink(), 'unexpected link')
  }
  return path
}

function stamp(path) {
  const stat = lstatSync(path, { bigint: true })
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

function inputEntry(cwd, relative) {
  const path = checkedPath(cwd, relative)
  const before = stamp(path)
  const data = readRegular(path, MAX_FILE)
  requireMatch(stamp(path) === before, 'input changed while reading')
  return { file: [relative, 'file', data.length, sha256(data)], stamp: before }
}

function isInput(file) {
  return CONFIG.includes(file) || (ROOTS.some(root => file.startsWith(root)) && !/(?:^|\/)(?:\.env|\.git|node_modules)(?:[./]|$)/u.test(file))
}

export function measureInputs(cwd) {
  const files = gitListedFiles(cwd)
  requireMatch(files !== null, 'cannot enumerate inputs')
  const inputs = new Set(files.filter(isInput))
  if (existsSync(join(cwd, 'src'))) {
    checkedPath(cwd, 'src')
    for (const file of sourceFilesIn(cwd)) inputs.add(file)
  }
  const parents = new Set()
  const entries = [...inputs].sort().map(file => {
    for (let parent = dirname(file); parent !== '.'; parent = dirname(parent)) parents.add(parent)
    return inputEntry(cwd, file)
  })
  const directories = [...parents].map(parent => stamp(checkedPath(cwd, parent)))
  const identity = {
    headSha: gitHeadSha(cwd), diffSha256: gitDiffSha256(cwd), porcelain: gitPorcelain(cwd),
    inputs: sha256(bytes(entries.map(entry => entry.file))),
  }
  return { identity, stamp: sha256(bytes([directories, entries.map(entry => entry.stamp)])) }
}

export function verifyInputs(cwd, start) {
  const end = measureInputs(cwd)
  requireMatch(isDeepStrictEqual(start, end), 'measurement inputs changed')
  return end.identity
}

export function claimRun(cwd, runId, ledgerDir = join(cwd, '.dsh-cowork', 'gates')) {
  assertRunId(runId)
  requireMatch(runId.toLowerCase() !== INDEX, 'reserved run id')
  const gates = buildDirectory(cwd, ['gates'], true)
  const lanes = buildDirectory(cwd, ['lanes'], true)
  for (const path of [join(lanes, runId), join(gates, runId + '.json'), join(ledgerDir, runId + '.json')]) {
    requireMatch(!existsSync(path), 'coverage run already exists')
  }
  mkdirSync(join(gates, runId))
}

function directory(cwd, ref, create = false) {
  const { runId, gateId, attemptId } = ref
  requireMatch(Object.hasOwn(FILES, gateId), 'unknown coverage gate')
  requireMatch(typeof attemptId === 'string' && /^[a-f0-9-]{36}$/u.test(attemptId), 'invalid attempt')
  const parent = buildDirectory(cwd, ['gates', assertRunId(runId), 'coverage', gateId], create)
  const path = join(parent, attemptId)
  if (create) mkdirSync(path)
  requireMatch(lstatSync(path).isDirectory(), 'invalid attempt directory')
  return path
}

export function beginCoverage(cwd, gateId, scope = {}) {
  const runId = scope.runId ?? resolveRunId({})
  if (!scope.runId) claimRun(cwd, runId)
  else {
    buildDirectory(cwd, ['gates', runId])
    requireMatch(!existsSync(join(cwd, '.dsh-cowork', 'gates', runId + '.json')), 'coverage run already committed')
  }
  const ref = { runId, gateId, attemptId: scope.attemptId ?? randomUUID() }
  return { cwd, ref, dir: directory(cwd, ref, true), start: measureInputs(cwd) }
}

function readFiles(dir, gateId) {
  const files = {}
  for (const name of FILES[gateId]) {
    const data = readRegular(checkedPath(dir, name), MAX_FILE)
    requireMatch(data.length > 0, 'empty ' + name)
    files[name] = data
  }
  return files
}

function describe(files) {
  return Object.fromEntries(Object.entries(files).map(([name, data]) => [name, { size: data.length, sha256: sha256(data) }]))
}

function validateUnit(files, meta, source) {
  requireMatch(meta.lane === 'unit' && meta.exitCode === 0 && meta.gateRun === source.runId, 'unit run mismatch')
  const coverage = JSON.parse(files[ISTANBUL])
  requireMatch(coverage && !Array.isArray(coverage) && typeof coverage === 'object', 'invalid Istanbul')
  const entries = Object.values(coverage)
  requireMatch(entries.length && entries.length === meta.istanbul?.files && meta.istanbul.sha256 === sha256(files[ISTANBUL]), 'Istanbul mismatch')
  requireMatch(entries.every(entry => entry.path && entry.fnMap && entry.statementMap && entry.s && entry.f), 'invalid Istanbul entries')
  requireMatch(entries.reduce((sum, entry) => sum + Object.keys(entry.fnMap).length, 0) === meta.istanbul.functions, 'Istanbul function mismatch')
}

function verifyMeasurement(meta, source, limit) {
  requireMatch(meta.artifact?.head === source.headSha && meta.artifact.dirty === !!source.porcelain.length, 'measurement identity mismatch')
  requireMatch(isDeepStrictEqual(meta.artifact.gitStatus, source.porcelain.slice(0, limit)), 'measurement status mismatch')
}

function validateFiles(files, manifest) {
  const { gateId, source } = manifest
  const meta = JSON.parse(files[FILES[gateId][0]])
  if (gateId === LAYER) {
    requireMatch(meta.ok === true && isDeepStrictEqual(meta.sources, manifest.sources), 'invalid layered result')
    return meta
  }
  const records = parseLcov(files[FILES[gateId][1]].toString('utf8'))
  requireMatch(records.size > 0 && meta.formatVersion === 1, 'invalid coverage report')
  verifyMeasurement(meta, source, gateId === UNIT ? 200 : 100)
  if (gateId === UNIT) validateUnit(files, meta, source)
  else requireMatch(Array.isArray(meta.files) && meta.files.length && meta.artifact.build?.generation, 'invalid browser coverage')
  return meta
}

export function finishCoverage({ cwd, ref, dir, start }, sources = null, origin = null) {
  const identity = verifyInputs(cwd, start)
  const files = readFiles(dir, ref.gateId)
  const source = origin?.manifest.source ?? { ...identity, runId: ref.runId }
  const manifest = { version: 1, ...ref, identity, source, origin: origin?.ref ?? null, sources, files: describe(files) }
  if (origin?.laneSha256) manifest.originLaneSha256 = origin.laneSha256
  const meta = validateFiles(files, manifest)
  const content = bytes(manifest)
  durableWrite(join(dir, 'manifest.json'), content)
  return { cwd, ref: { ...ref, digest: sha256(content) }, manifest, files, meta, dir }
}

export function readCoverage(cwd, ref, current = true) {
  requireMatch(ref?.digest, 'missing coverage reference')
  const dir = directory(cwd, ref)
  const path = join(dir, 'manifest.json')
  const content = readRegular(path, MAX_META)
  requireMatch(sha256(content) === ref.digest, 'coverage manifest mismatch')
  const manifest = JSON.parse(content)
  const { runId, gateId, attemptId } = ref
  requireMatch(manifest.version === 1 && manifest.runId === runId && manifest.gateId === gateId && manifest.attemptId === attemptId, 'wrong coverage source')
  const files = readFiles(dir, gateId)
  requireMatch(isDeepStrictEqual(describe(files), manifest.files), 'coverage file mismatch')
  const meta = validateFiles(files, manifest)
  if (current) requireMatch(isDeepStrictEqual(measureInputs(cwd).identity, manifest.identity), 'stale coverage inputs')
  requireMatch(readRegular(path, MAX_META).equals(content), 'coverage manifest changed')
  return { cwd, ref, dir, manifest, files, meta }
}

function writeFiles(directory, files) {
  for (const [name, data] of Object.entries(files)) {
    const path = join(directory, name)
    if (name === ISTANBUL) mkdirSync(dirname(path), { recursive: true })
    requireMatch(lstatSync(dirname(path)).isDirectory(), 'invalid report directory')
    durableWrite(path, data)
  }
}

export function exportCoverage(cwd, bundle) {
  const dir = join(realpathSync(cwd), 'coverage')
  mkdirSync(dir, { recursive: true })
  requireMatch(lstatSync(dir).isDirectory(), 'invalid coverage export directory')
  const names = Object.keys(bundle.files)
  const ordered = [...names.slice(1), names[0]]
  writeFiles(dir, Object.fromEntries(ordered.map(name => [name, bundle.files[name]])))
}

function verifyBrowserLane(lane, build, current, bundle) {
  requireMatch(build && lane.identity.artifactSha256 === build.record.artifactSha256, 'missing browser build')
  if (current) requireMatch(lane.identity.generation === build.record.generation, 'wrong browser generation')
  if (!bundle.manifest.origin) requireMatch(!lane.identity.originalGeneration, 'wrong original generation')
  assertBrowserBuild(bundle.meta.artifact, build, lane.identity.originalGeneration ?? lane.identity.generation)
}

function verifyLaneSource(lane, ref, { identity, source, origin }) {
  requireMatch(identity.headSha === lane.identity.headSha && identity.diffSha256 === lane.identity.diffSha256, 'coverage lane identity mismatch')
  if (origin) {
    requireMatch(lane.reusedFrom?.runId === origin.runId && lane.reusedFrom.headSha === source.headSha, 'wrong measurement run')
  } else {
    requireMatch(source.runId === ref.runId && !lane.reusedFrom, 'wrong measurement run')
  }
}

export function verifyLaneCoverage(cwd, lane, ref, build, current = true) {
  requireMatch(ref && lane?.runId === ref.runId && lane.gateId === ref.gateId && isDeepStrictEqual(lane.results?.coverageRef, ref), 'wrong lane reference')
  const bundle = readCoverage(cwd, ref, current)
  verifyLaneSource(lane, ref, bundle.manifest)
  if (ref.gateId === UNIT) {
    requireMatch(lane.identity.artifactSha256 === null && lane.identity.generation === null, 'unit has unexpected build identity')
  }
  if (ref.gateId === BROWSER) verifyBrowserLane(lane, build, current, bundle)
  return bundle
}

export function laneSnapshot(cwd, ref) {
  const directory = buildDirectory(cwd, ['lanes', assertRunId(ref.runId)])
  requireMatch(ref.gateId === UNIT || ref.gateId === BROWSER, 'invalid lane')
  const content = readRegular(join(directory, ref.gateId + '.json'), MAX_FILE)
  const lane = JSON.parse(content)
  requireMatch(!laneResultProblems(lane, ref).length, 'invalid coverage lane')
  return { lane, content, digest: sha256(content) }
}

export function laneDigest(cwd, ref) {
  return laneSnapshot(cwd, ref).digest
}

export function restoreCoverage({ cwd, runId, gateId, lane, reusedFrom, build, coverageRef, coverageLaneSha256 }) {
  if (coverageRef) {
    const sourceLane = laneSnapshot(cwd, coverageRef)
    requireMatch(sourceLane.digest === coverageLaneSha256 && isDeepStrictEqual(sourceLane.lane, lane), 'source lane changed')
  }
  const origin = verifyLaneCoverage(cwd, lane, coverageRef, build, false)
  const { source } = origin.manifest
  requireMatch(!lane.reusedFrom && !origin.manifest.origin && !source.porcelain.length && source.runId === reusedFrom.runId && source.headSha === reusedFrom.headSha && gateId === reusedFrom.gateId, 'unapproved measurement source')
  const attempt = beginCoverage(cwd, gateId, { runId })
  requireMatch(!attempt.start.identity.porcelain.length, 'dirty reuse target')
  writeFiles(attempt.dir, origin.files)
  const target = finishCoverage(attempt, null, { ...origin, laneSha256: coverageLaneSha256 })
  readCoverage(cwd, origin.ref, false)
  return readCoverage(cwd, target.ref).ref
}


function indexPath(cwd, create = false) {
  return join(buildDirectory(cwd, ['gates', INDEX], create), 'current.json')
}

export function coverageIndex(cwd) {
  try {
    const index = readJson(indexPath(cwd))
    requireMatch(index.version === 1, 'invalid coverage index')
    return index
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1 }
    throw error
  }
}

function successRecord(bundle, laneSha256) {
  return {
    version: 1, status: 'passed', ref: bundle.ref, laneSha256,
    identity: bundle.manifest.identity, sources: bundle.manifest.sources,
  }
}

function indexEntry(cwd, ref, ledgerSha256) {
  const bundle = readCoverage(cwd, ref)
  const laneSha256 = ref.gateId === LAYER ? null : laneDigest(cwd, ref)
  if (laneSha256) committedLane(cwd, ref, laneSha256)
  if (ref.gateId === UNIT) verifyLaneCoverage(cwd, laneSnapshot(cwd, ref).lane, ref)
  if (ledgerSha256) return { ref, ledgerSha256, laneSha256 }
  requireMatch(!bundle.manifest.origin, 'standalone source must be original')
  const content = bytes(successRecord(bundle, laneSha256))
  durableWrite(join(bundle.dir, 'success.json'), content)
  return { ref, ledgerSha256: null, laneSha256, successSha256: sha256(content) }
}

function nextIndex(cwd, refs, ledgerSha256) {
  const index = coverageIndex(cwd)
  delete index[LAYER]
  for (const ref of refs) {
    if (ref.gateId === LAYER) {
      const layer = readCoverage(cwd, ref)
      for (const id of [UNIT, BROWSER]) {
        const selected = coverageSource(cwd, id, index)
        requireMatch(isDeepStrictEqual(selected, layer.meta.sources[id]), 'layer sources changed before publication')
      }
    }
    index[ref.gateId] = indexEntry(cwd, ref, ledgerSha256)
  }
  return index
}

export function publishIndex(cwd, refs, ledgerSha256 = null) {
  durableWrite(indexPath(cwd, true), bytes(nextIndex(cwd, refs, ledgerSha256)))
}

function inspectBrowser(cwd, refs, expectedDigest) {
  const browser = refs.find(ref => ref.gateId === BROWSER)
  if (!browser) return
  const { lane, digest } = laneSnapshot(cwd, browser)
  if (expectedDigest) requireMatch(expectedDigest === digest, 'browser lane changed before publication')
  verifyLaneCoverage(cwd, lane, browser, verifyBuildRecord(cwd, 'measurement'))
}

function ownedCandidate(path, owner) {
  const actual = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  return actual?.isFile() && actual.dev === owner.dev && actual.ino === owner.ino
}

function stageIndex(path, content) {
  const fd = openSync(path, 'wx')
  const owner = fstatSync(fd, { bigint: true })
  try {
    try {
      writeFileSync(fd, content)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    return owner
  } catch (error) {
    if (ownedCandidate(path, owner)) unlinkSync(path)
    throw error
  }
}

function syncIndex(path, content) {
  try {
    syncDirectory(dirname(path))
  } catch (cause) {
    const state = readRegular(path, MAX_META).equals(content) ? 'committed' : 'unknown'
    throw new Error('coverage index directory sync failed, publication ' + state, { cause })
  }
}

async function commitStandaloneIndex(cwd, refs, browserLaneSha256, options) {
  const { signal, deadline = Infinity } = options
  checkDeadline(deadline, signal)
  inspectBrowser(cwd, refs, browserLaneSha256)
  const index = nextIndex(cwd, refs, null)
  const path = indexPath(cwd, true)
  const content = bytes(index)
  const candidate = path + '.' + randomUUID()
  const owner = stageIndex(candidate, content)
  try {
    await yieldToEvents()
    checkDeadline(deadline, signal)
    inspectBrowser(cwd, refs, browserLaneSha256)
    for (const ref of refs) committedEntry(cwd, index[ref.gateId])
    requireMatch(ownedCandidate(candidate, owner) && readRegular(candidate, MAX_META).equals(content), 'coverage index candidate changed')
    checkDeadline(deadline, signal)
    renameSync(candidate, path)
  } catch (error) {
    if (ownedCandidate(candidate, owner)) unlinkSync(candidate)
    throw error
  }
  syncIndex(path, content)
}

export function publishStandalone(cwd, refs, browserLaneSha256, options = {}) {
  return withBuildLock(cwd, () => commitStandaloneIndex(cwd, refs, browserLaneSha256, options), options)
}

function committedLedger(cwd, ref, digest) {
  const gates = buildDirectory(cwd, ['gates'])
  const path = join(gates, ref.runId + '.json')
  const receipt = join(buildDirectory(cwd, ['gates', ref.runId]), 'coverage-ledger.json')
  const content = readRegular(existsSync(path) ? path : receipt, MAX_FILE)
  requireMatch(sha256(content) === digest, 'coverage ledger changed')
  const ledger = JSON.parse(content)
  const row = ledger.gates.find(gate => gate.id === ref.gateId)
  requireMatch(ledger.runId === ref.runId && ledger.summary?.verdict === 'passed' && !ledger.abortReason, 'uncommitted coverage')
  requireMatch(row?.state === 'passed' && row.exitCode === 0 && isDeepStrictEqual(row.coverageRef, ref), 'uncommitted coverage')
  return row
}

function committedLane(cwd, ref, digest) {
  const path = join(buildDirectory(cwd, ['lanes', ref.runId]), ref.gateId + '.json')
  const content = readRegular(path, MAX_FILE)
  const lane = JSON.parse(content)
  requireMatch(sha256(content) === digest && !laneResultProblems(lane, ref).length && isDeepStrictEqual(lane.results?.coverageRef, ref), 'coverage lane changed')
}

function committedStandalone(cwd, ref, digest, laneSha256) {
  const bundle = readCoverage(cwd, ref, false)
  const content = readRegular(join(bundle.dir, 'success.json'), MAX_META)
  requireMatch(sha256(content) === digest, 'coverage success proof changed')
  requireMatch(isDeepStrictEqual(JSON.parse(content), successRecord(bundle, laneSha256)), 'wrong coverage success proof')
}

function validDigest(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
}

function committedEntry(cwd, entry) {
  const { ref, ledgerSha256, laneSha256, successSha256 } = entry
  assertRunId(ref.runId)
  requireMatch(Object.hasOwn(FILES, ref.gateId), 'invalid coverage index gate')
  requireMatch(ref.gateId === LAYER ? laneSha256 === null : validDigest(laneSha256), 'missing coverage lane digest')
  if (validDigest(ledgerSha256) && successSha256 === undefined) {
    const row = committedLedger(cwd, ref, ledgerSha256)
    if (laneSha256) requireMatch(row.coverageLaneSha256 === laneSha256, 'coverage ledger lane changed')
  } else {
    requireMatch(ledgerSha256 === null && validDigest(successSha256), 'missing coverage success proof')
    committedStandalone(cwd, ref, successSha256, laneSha256)
  }
  if (laneSha256) committedLane(cwd, ref, laneSha256)
  return ref
}

function coverageSource(cwd, gateId, index = coverageIndex(cwd)) {
  const entry = index[gateId]
  if (!entry) return null
  requireMatch(entry.ref?.gateId === gateId, 'wrong coverage index entry')
  return committedEntry(cwd, entry)
}

export function coverageSources(cwd, env = process.env, ids = [UNIT, BROWSER, LAYER]) {
  const index = coverageIndex(cwd)
  return Object.fromEntries(ids.map(id => [id, coverageSource(cwd, id, index)]))
}

export function coveragePaths(unit, browser) {
  const paths = {}
  if (unit) {
    paths.unitMeta = join(unit.dir, 'unit.json')
    paths.unitReport = join(unit.dir, 'unit.lcov')
  }
  if (browser) {
    paths.browserClient = join(browser.dir, 'client.json')
    paths.browserLcov = join(browser.dir, 'browser.lcov')
  }
  return paths
}

function acceptLayer(ctx, record) {
  const ref = readJson(join(buildDirectory(ctx.cwd, ['gates', ctx.runId]), 'layered-ref.json'))
  requireMatch(ref.gateId === LAYER && ref.runId === ctx.runId && ref.attemptId === record.coverageAttempt, 'wrong layered attempt')
  const layer = readCoverage(ctx.cwd, ref)
  const sources = gateSources(ctx, LAYER)
  for (const id of [UNIT, BROWSER]) requireMatch(isDeepStrictEqual(layer.meta.sources[id], sources[id]), 'layer source mismatch')
  record.coverageRef = layer.ref
}

export function acceptCoverage(ctx, gateId) {
  const record = ctx.records.get(gateId)
  if (gateId === LAYER) return acceptLayer(ctx, record)
  if (gateId !== UNIT && gateId !== BROWSER) return
  const { lane, digest } = laneSnapshot(ctx.cwd, { runId: ctx.runId, gateId })
  const ref = lane.results?.coverageRef
  requireMatch(ref?.attemptId === record.coverageAttempt && ref.runId === ctx.runId, 'wrong gate attempt')
  record.coverageRef = verifyLaneCoverage(ctx.cwd, lane, ref, ctx.builds.get('build')).ref
  record.coverageLaneSha256 = digest
}

export function acceptedCoverage(row) {
  return row?.state === 'passed' || row?.state === 'reused' ? row.coverageRef ?? null : null
}

export function verifyAccepted(ctx) {
  for (const row of ctx.records.values()) {
    if (!acceptedCoverage(row)) continue
    const bundle = readCoverage(ctx.cwd, row.coverageRef)
    if (row.id === LAYER) {
      for (const ref of Object.values(bundle.meta.sources)) readCoverage(ctx.cwd, ref)
      continue
    }
    requireMatch(laneDigest(ctx.cwd, row.coverageRef) === row.coverageLaneSha256, 'accepted lane changed')
    if (bundle.manifest.origin) {
      readCoverage(ctx.cwd, bundle.manifest.origin, false)
      requireMatch(laneDigest(ctx.cwd, bundle.manifest.origin) === bundle.manifest.originLaneSha256, 'source lane changed')
    }
  }
}

function verifyHealthSource(ctx, ref) {
  const ledger = readJson(join(buildDirectory(ctx.cwd, ['gates']), ref.runId + '.json'))
  const row = ledger.gates.find(gate => gate.id === UNIT)
  requireMatch(ledger.mode === 'unit' && row?.coverageExport?.githubRunId === ctx.env.GITHUB_RUN_ID, 'wrong CI health source')
}

function independentSource(ctx, id, gateId) {
  if (id === UNIT && ctx.mode === 'heavy' && ctx.env.GITHUB_RUN_ID) return readHandoff(ctx.cwd, ctx.env)
  const ref = gateId === 'coverage-gaps' ? historicalGapSource(ctx, id) : coverageSource(ctx.cwd, id, ctx.coverageIndex)
  if (id === UNIT && gateId === 'check-code-health' && ctx.env.GITHUB_RUN_ID && ref) verifyHealthSource(ctx, ref)
  return ref
}

function historicalGapSource(ctx, id) {
  try {
    return coverageSource(ctx.cwd, id, ctx.coverageIndex)
  } catch (error) {
    // Only an independent proof is optional. CI handoffs and accepted rows are checked separately.
    if (error.code === 'ENOENT' || error instanceof SyntaxError || error.message.startsWith('coverage: ') || error.message.startsWith('invalid build file: ')) return null
    throw error
  }
}

const COVERAGE_GATES = [UNIT, BROWSER, LAYER]

function participatingRows(ctx) {
  return COVERAGE_GATES.map(id => ctx.records.get(id)).filter(row => row && row.state !== 'not-selected')
}

function unavailableSources() {
  return { [UNIT]: null, [BROWSER]: null, [LAYER]: null }
}

function sourceForGate(ctx, id, gateId) {
  const row = ctx.records.get(id)
  if (!row || row.state === 'not-selected') return independentSource(ctx, id, gateId)
  const ref = acceptedCoverage(row)
  if (!ref) return null
  readCoverage(ctx.cwd, ref)
  if (id !== LAYER) requireMatch(laneDigest(ctx.cwd, ref) === row.coverageLaneSha256, 'accepted lane changed')
  return ref
}

function requiredSources(gateId) {
  if (gateId === 'check-code-health') return [UNIT]
  if (gateId === LAYER) return [UNIT, BROWSER]
  if (gateId === UNIT || gateId === BROWSER) return []
  return COVERAGE_GATES
}

export function gateSources(ctx, gateId) {
  if (gateId === 'coverage-gaps' && participatingRows(ctx).some(row => !acceptedCoverage(row))) return unavailableSources()
  return Object.fromEntries(requiredSources(gateId).map(id => [id, sourceForGate(ctx, id, gateId)]))
}

export function consumesCoverage(gateId) {
  return ['check-code-health', ...COVERAGE_GATES, 'coverage-gaps'].includes(gateId)
}

function checkSocket(path) {
  requireMatch(isAbsolute(path) && normalize(path) === path && !path.includes('\0'), 'invalid coverage endpoint')
  requireMatch(Buffer.byteLength(path) <= MAX_SOCKET_BYTES, 'coverage endpoint path too long')
}

function receiveFrame(socket, accept, fail) {
  let partial = Buffer.alloc(0)
  socket.on('error', fail)
  socket.on('data', data => {
    if (partial.length + data.length > CLAIM_BYTES) return fail()
    partial = Buffer.concat([partial, data])
    const end = partial.indexOf(10)
    if (end < 0) return
    if (end !== partial.length - 1) return fail()
    try {
      accept(JSON.parse(partial))
    } catch {
      fail()
    }
  })
}

function activeGate(ctx, entry) {
  if (!entry || ctx.running.get(entry.gate.id) !== entry) return false
  if (ctx.stopReason || ctx.abortError || ctx.buildAbort.signal.aborted) return false
  return gateRunning(entry)
}

function gateRunning(entry) {
  return !entry.interrupted && !entry.timedOut && !entry.terminationStarted && !entry.exitInfo && !entry.errorResult
}

function checkRequest(request, context) {
  requireMatch(isDeepStrictEqual(request.context, context), 'wrong coverage claimant')
  requireMatch(/^[a-f0-9-]{36}$/u.test(request.challenge), 'invalid coverage challenge')
}

function claimSources(ctx, gateId, selected) {
  if (ctx.nested) return {}
  if (gateId === 'coverage-gaps' && selected && Object.values(selected).includes(null)) return selected
  const sources = gateSources(ctx, gateId)
  if (gateId === 'coverage-gaps' && Object.values(sources).includes(null)) return unavailableSources()
  if (selected) requireMatch(isDeepStrictEqual(sources, selected), 'coverage sources changed before claim')
  return sources
}

function claimSession(ctx, gate, deadline, context, privateKey) {
  const participates = participatingRows(ctx).length > 0
  const selected = claimSources(ctx, gate.id)
  let entry
  let pending
  let ready = !ctx.nested
  let consumed = false
  const expires = Math.min(deadline, performance.now() + CLAIM_MS)
  const checkStartup = () => {
    ctx.buildAbort.signal.throwIfAborted()
    requireMatch(privateKey && performance.now() < expires, 'coverage claim deadline exceeded')
  }
  const checkGate = () => {
    checkStartup()
    requireMatch(activeGate(ctx, entry), 'inactive coverage gate')
  }
  const issue = (socket, request) => {
    checkGate()
    requireMatch(!socket.destroyed && socket.writable, 'coverage claimant disconnected')
    const sources = claimSources(ctx, gate.id, selected)
    const payload = { request, sources, participates }
    checkStartup()
    const signature = sign(null, bytes(payload), privateKey).toString('base64')
    privateKey = null
    consumed = true
    socket.end(bytes({ payload, signature }))
    ctx.onClaim?.('issued')
  }
  return {
    checkStartup,
    expires,
    activate(target) { entry = target },
    get completed() { return consumed },
    revoke() {
      privateKey = null
      pending?.socket.destroy()
      pending = undefined
    },
    accept(socket, request) {
      checkGate()
      checkRequest(request, context)
      requireMatch(!pending, 'duplicate coverage claim')
      if (ready) return issue(socket, request)
      pending = { socket, request }
      const clear = () => { if (pending?.socket === socket) pending = undefined }
      socket.once('close', clear)
      socket.once('end', clear)
      ctx.onClaim?.('pending')
    },
    release() {
      if (ready) return
      checkGate()
      ready = true
      if (!pending) return
      const { socket, request } = pending
      pending = undefined
      if (!socket.destroyed) issue(socket, request)
    },
  }
}

function claimServer(session, sockets) {
  return createServer(socket => {
    if (sockets.size >= CLAIM_PEERS) return socket.destroy()
    sockets.add(socket)
    socket.setTimeout(CLAIM_MS, () => socket.destroy())
    socket.once('close', () => sockets.delete(socket))
    receiveFrame(socket, request => session.accept(socket, request), () => socket.destroy())
  })
}

function socketClose(server, sockets, directory, session, signal, abort) {
  session.revoke()
  signal.removeEventListener('abort', abort)
  for (const socket of sockets) socket.destroy()
  return new Promise((resolve, reject) => {
    const done = error => {
      if (error) return reject(error)
      try {
        rmdirSync(directory)
        resolve()
      } catch (cause) { reject(cause) }
    }
    if (server.listening) server.close(done)
    else done()
  })
}

export async function prepareCoverageEndpoint(ctx, gate, deadline) {
  const attempt = ctx.coverageAttempt ?? randomUUID()
  if (COVERAGE_GATES.includes(gate.id) && ctx.records.has(gate.id)) ctx.records.get(gate.id).coverageAttempt = attempt
  const context = { runId: ctx.runId, gateId: gate.id, mode: ctx.mode, attempt, cwd: realpathSync(ctx.cwd) }
  if (ctx.nested) context.nested = ctx.nested
  if (Number.isFinite(deadline) && (ctx.nested || gate.id === 'coverage-gaps')) context.deadlineNs = deadlineValue(deadline)
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const session = claimSession(ctx, gate, deadline, context, privateKey)
  const directory = mkdtempSync(join(tmpdir(), 'coverage-'))
  const path = join(directory, 'claim')
  const sockets = new Set()
  const server = claimServer(session, sockets)
  const signal = ctx.buildAbort.signal
  let closing
  let onFailure
  const timer = setTimeout(() => {
    if (session.completed) return
    session.revoke()
    onFailure?.()
    abort()
  }, Math.max(0, session.expires - performance.now()))
  const close = () => {
    clearTimeout(timer)
    closing ??= socketClose(server, sockets, directory, session, signal, abort)
    return closing
  }
  const abort = () => { close().catch(() => { ctx.abortError ??= new Error('coverage endpoint cleanup failed') }) }
  signal.addEventListener('abort', abort, { once: true })
  server.on('error', abort)
  try {
    checkSocket(path)
    session.checkStartup()
    server.listen(path)
    await once(server, 'listening', { signal })
    session.checkStartup()
    const endpoint = { path, context, publicKey: publicKey.export({ type: 'spki', format: 'pem' }) }
    return {
      environment: { [CLAIM]: JSON.stringify(endpoint) }, deadline,
      checkStartup: session.checkStartup, activate: session.activate, revoke: session.revoke, release: session.release,
      attach(cancel) { onFailure = cancel }, waitForEnd: () => Promise.resolve(), get completed() { return session.completed },
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

function claimRequest(endpoint, request) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint.path)
    const fail = () => {
      socket.destroy()
      reject(new Error('coverage authorization unavailable'))
    }
    socket.setTimeout(CLAIM_MS, fail)
    socket.once('close', fail)
    socket.once('connect', () => socket.write(bytes(request)))
    receiveFrame(socket, ({ payload, signature }) => {
      requireMatch(verify(null, bytes(payload), endpoint.publicKey, Buffer.from(signature, 'base64')), 'wrong coverage authorization')
      requireMatch(isDeepStrictEqual(payload.request, request), 'wrong coverage response')
      socket.destroy()
      resolve(payload)
    }, fail)
  })
}

function requestedContext(cwd, gateId, env, endpoint) {
  const { nested, attempt, deadlineNs } = endpoint.context
  const context = { runId: env.DSH_GATE_RUN, gateId, mode: env.DSH_GATE_MODE, attempt, cwd: realpathSync(cwd) }
  if (deadlineNs !== undefined) {
    requireMatch(/^\d{1,20}$/u.test(deadlineNs), 'invalid coverage deadline')
    context.deadlineNs = deadlineNs
  }
  if (nested) {
    requireMatch(!env.DSH_GATE_ID && !env.DSH_GATE_RUN && !env.DSH_GATE_MODE, 'wrong nested coverage authorization')
    const validRole = gateId === BROWSER ? nested === 'browser' : gateId === LAYER && ['private', 'standalone'].includes(nested)
    requireMatch(validRole, 'invalid nested coverage gate')
    context.runId = endpoint.context.runId
    context.mode = 'nested'
    context.nested = nested
  } else {
    requireMatch(env.DSH_GATE_ID === gateId, 'wrong coverage authorization')
    if (COVERAGE_GATES.includes(gateId)) requireMatch(env.DSH_COVERAGE_ATTEMPT === attempt, 'wrong coverage attempt')
  }
  return context
}

export async function claimCoverage(cwd, gateId, env = process.env) {
  const raw = env[CLAIM]
  delete env[CLAIM]
  // A different gate can invoke an independent CLI with explicit inputs.
  if (!raw && env.DSH_GATE_ID !== gateId) return null
  requireMatch(raw && consumesCoverage(gateId), 'missing coverage authorization')
  const endpoint = JSON.parse(raw)
  checkSocket(endpoint.path)
  const context = requestedContext(cwd, gateId, env, endpoint)
  requireMatch(isDeepStrictEqual(endpoint.context, context), 'wrong coverage authorization')
  return claimRequest(endpoint, { context, challenge: randomUUID() })
}

export function independentEnvironment(env) {
  const result = { ...env }
  for (const key of Object.keys(result)) {
    if (/^DSH_(?:GATE_|BUILD_|SUMMARY_DIR|JOB_SUMMARY_EXTERNAL)/u.test(key)) delete result[key]
  }
  for (const name of [CLAIM, 'DSH_COVERAGE_RUN', 'DSH_COVERAGE_ATTEMPT', 'DSH_COVERAGE_NESTED', 'DSH_COVERAGE_SOURCES', 'DSH_COVERAGE_PARTICIPANTS']) {
    delete result[name]
  }
  return result
}


export function sameResource(row, original) {
  return !!row && row.pid === original.pid && row.ppid === original.ppid
    && row.pgid === original.pgid && row.startTime === original.startTime
}

export function trackMembers(resource, rows) {
  const { owner, members } = resource
  const live = new Map(rows.filter(row => !row.stat.startsWith('Z')).map(row => [row.pid, row]))
  const roots = new Set([owner.pid])
  checkKnownMembers(resource, live, roots)
  trackDescendants(live, roots, members)
  if (owner.pid === owner.pgid) {
    for (const row of live.values()) {
      if (row.pgid === owner.pgid && !roots.has(row.pid)) resource.unknown = true
    }
  }
}

function checkKnownMembers(resource, live, roots) {
  for (const [pid, known] of resource.members) {
    const row = live.get(pid)
    if (!row) continue
    if (!sameResource(row, known)) resource.unknown = true
    else roots.add(pid)
  }
  const { owner } = resource
  const root = live.get(owner.pid)
  if (!sameResource(root, owner)) {
    roots.delete(owner.pid)
    if (root) resource.unknown = true
  }
}

function trackDescendants(live, roots, members) {
  let changed = true
  while (changed) {
    changed = false
    for (const row of live.values()) {
      if (!roots.has(row.ppid) || roots.has(row.pid)) continue
      if (!members.has(row.pid)) members.set(row.pid, row)
      roots.add(row.pid)
      changed = true
    }
  }
}

export function liveRow(rows, pid) {
  return rows.find(row => row.pid === pid && !row.stat.startsWith('Z'))
}

export function registerResource(resources, slot, pid, parent, rows) {
  const owner = liveRow(rows, pid)
  const pgid = slot.startsWith('unit:') ? liveRow(rows, parent)?.pgid : pid
  if (resources.get(slot)?.phase !== 'reserve' || !owner || owner.ppid !== parent || owner.pgid !== pgid) {
    throw new Error('coverage resource identity unavailable')
  }
  const resource = { phase: 'started', owner, members: new Map() }
  trackMembers(resource, rows)
  resources.set(slot, resource)
}

export function closeResourceRegistration(resources, slot, rows) {
  const resource = resources.get(slot)
  if (resource?.phase !== 'started' || resourceAlive(resource, rows)) {
    throw new Error('coverage resource closure unconfirmed')
  }
  resources.delete(slot)
}

export function verifiedParent(root, resources, parentSlot, rows) {
  const parent = parentSlot ? resources.get(parentSlot)?.owner : root
  if (!parent || !sameResource(liveRow(rows, parent.pid), parent)) throw new Error('coverage resource parent unconfirmed')
  return parent.pid
}

export function recordMembers(resources, rows) {
  for (const resource of resources.values()) {
    if (resource.owner) trackMembers(resource, rows)
  }
}

function verifiedDepth(row, resource, live) {
  const { owner, members } = resource
  let depth = 0
  while (row && depth <= members.size) {
    if (row.pid === owner.pid) return sameResource(row, owner) ? depth : 0
    if (!members.has(row.pid) || !sameResource(row, members.get(row.pid))) return 0
    row = live.get(row.ppid)
    depth++
  }
  return 0
}

export function verifiedUnitTargets(resource, rows) {
  const live = new Map(rows.filter(row => !row.stat.startsWith('Z')).map(row => [row.pid, row]))
  const targets = []
  for (const pid of resource.members.keys()) {
    const row = live.get(pid)
    if (!row) continue
    const depth = verifiedDepth(row, resource, live)
    if (depth && pid > 1) targets.push({ pid, depth })
    else resource.unknown = true
  }
  return targets.sort((a, b) => b.depth - a.depth).map(target => target.pid)
}

export function resourceAlive(resource, rows) {
  if (resource.unknown) return true
  const { owner, members } = resource
  return rows.some(row => !row.stat.startsWith('Z') &&
    (row.pid === owner.pid || members.has(row.pid) || owner.pid === owner.pgid && row.pgid === owner.pgid))
}

// Only a spawn in this launch's async context can supply a browser handle.
const launchContext = new AsyncLocalStorage()
let activeLaunch

export async function captureBrowserLaunch(launch, capture) {
  if (activeLaunch) throw new Error('overlapping Chromium launch')
  const token = {}
  const onSpawn = ({ process: child }) => {
    if (launchContext.getStore() === token) capture(child)
  }
  activeLaunch = token
  const channel = diagnosticsChannel('child_process')
  channel.subscribe(onSpawn)
  try {
    return await launchContext.run(token, launch)
  } finally {
    channel.unsubscribe(onSpawn)
    activeLaunch = undefined
  }
}

export async function browserProcesses(browser) {
  const session = await browser.newBrowserCDPSession()
  try {
    const { processInfo } = await session.send('SystemInfo.getProcessInfo')
    const roots = processInfo.filter(item => item.type === 'browser')
    if (roots.length !== 1 || processInfo.some(item => !Number.isSafeInteger(item.id) || item.id <= 0)) {
      throw new Error('Chromium identity unavailable')
    }
    return { pid: roots[0].id, pids: processInfo.map(item => item.id) }
  } finally {
    await session.detach()
  }
}

export const COVERAGE_CONTROL = 'coverage-child'

export function sendCoverageMessage(target, message) {
  return new Promise((resolve, reject) => {
    if (!target.connected) return reject(new Error('coverage IPC disconnected'))
    target.send(message, error => error ? reject(error) : resolve())
  })
}

function waitForAck(message, deadline, signal, control) {
  const ack = Promise.withResolvers()
  const onMessage = response => {
    if (response?.channel !== COVERAGE_CONTROL || response.type !== 'ack' || response.sequence !== message.sequence) return
    if (message.type === 'terminal') control.terminalAck = true
    ack.resolve()
  }
  const disconnect = () => ack.reject(new Error('coverage IPC disconnected'))
  const cancel = () => ack.reject(signal.reason)
  const timer = setTimeout(() => ack.reject(new Error('coverage owner confirmation unavailable')), Math.max(0, deadline - performance.now()))
  process.on('message', onMessage)
  process.on('disconnect', disconnect)
  signal?.addEventListener('abort', cancel, { once: true })
  const sent = sendCoverageMessage(process, message)
  return Promise.all([sent, ack.promise]).finally(() => {
    clearTimeout(timer)
    process.off('message', onMessage)
    process.off('disconnect', disconnect)
    signal?.removeEventListener('abort', cancel)
  })
}

/** The nested caller retains its channel through the last acknowledged resource. */
export function coverageIpc(ref, control, grace, fallback) {
  let sequence = 0
  let pending = 0
  const send = async (type, detail) => {
    const closing = detail.phase === 'closed'
    if (!closing) checkDeadline(control.deadline, control.signal)
    const end = closing ? control.stopAt + grace : control.deadline
    const deadline = Math.min(end, performance.now() + fallback)
    const message = { channel: COVERAGE_CONTROL, type, runId: ref.runId, attemptId: ref.attemptId, sequence: ++sequence, ...detail }
    pending++
    try {
      await waitForAck(message, deadline, closing ? undefined : control.signal, control)
    } finally {
      pending--
    }
  }
  return {
    relay: (slot, phase, pid, parentSlot) => send('resource', { slot, phase, pid, parentSlot }),
    async finish() {
      if (pending) throw new Error('coverage IPC confirmation pending')
      await send('terminal', {})
      checkDeadline(control.deadline, control.signal)
      if (!process.connected || pending) throw new Error('coverage IPC disconnected before exit')
      process.channel.unref()
    },
  }
}

export async function startCoverage(cwd, gateId, env = process.env) {
  const authorization = await claimCoverage(cwd, gateId, env)
  const context = authorization?.request.context
  const scheduled = !!context && !context.nested
  const scope = context ? { runId: context.runId, attemptId: context.attempt } : {}
  const attempt = beginCoverage(cwd, gateId, scope)
  return { ...attempt, scheduled, nested: context?.nested, sources: authorization?.sources, deadlineNs: context?.deadlineNs }
}

export function withIstanbul(cwd, run, ref = coverageSources(cwd, process.env, [UNIT])[UNIT]) {
  if (!ref) return run(null)
  const unit = readCoverage(cwd, ref)
  const temp = mkdtempSync(join(tmpdir(), 'coverage-health-'))
  try {
    const path = join(temp, 'coverage-final.json')
    durableWrite(path, unit.files[ISTANBUL])
    return run(path)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

export function unitExport(cwd, ref, githubRunId) {
  const bundle = readCoverage(cwd, ref)
  return { githubRunId, source: bundle.manifest.source, files: bundle.manifest.files }
}

function passingUnitRow(ledger) {
  const rows = ledger.gates.filter(row => row.id === UNIT)
  requireMatch(rows.length === 1 && rows[0].state === 'passed' && !ledger.abortReason && ledger.summary?.verdict === 'passed', 'missing passing unit ledger')
  const [row] = rows
  requireMatch(row.exitCode === 0 && !row.signal && !row.reusedFrom, 'invalid CI unit result')
  return row
}

function unitProof(ledger, githubRunId) {
  const proof = passingUnitRow(ledger).coverageExport
  requireMatch(proof && githubRunId && proof.githubRunId === githubRunId, 'wrong CI unit identity')
  requireMatch(proof.source.runId === ledger.runId && proof.source.headSha === ledger.identity.headSha && !proof.source.porcelain.length, 'wrong CI unit identity')
  requireMatch(/^[a-f0-9]{64}$/u.test(proof.source.inputs) && /^[a-f0-9]{64}$/u.test(proof.source.diffSha256), 'missing CI input digest')
  return proof
}

export function readUnitExport(unitDir, ledger, githubRunId, captured) {
  const proof = unitProof(ledger, githubRunId)
  const files = captured ?? readFiles(checkedPath(unitDir, 'coverage'), UNIT)
  requireMatch(isDeepStrictEqual(describe(files), proof.files), 'CI coverage digest mismatch')
  validateFiles(files, { gateId: UNIT, source: proof.source })
  return { files, source: proof.source }
}

export function importUnit(cwd, exported) {
  const attempt = beginCoverage(cwd, UNIT, {})
  const { runId, ...identity } = exported.source
  requireMatch(isDeepStrictEqual(attempt.start.identity, identity), 'CI unit worktree mismatch')
  writeFiles(attempt.dir, exported.files)
  const origin = { manifest: { source: exported.source }, ref: { runId, gateId: UNIT } }
  const bundle = finishCoverage(attempt, null, origin)
  return readCoverage(cwd, bundle.ref).ref
}

function handoffPath(cwd, key, create = false) {
  requireMatch(/^[a-f0-9-]{36}$/u.test(key), 'invalid CI handoff')
  return join(buildDirectory(cwd, ['gates', INDEX], create), key + '.json')
}

function saveImportProof(bundle, proof) {
  const { ledger, artifact } = proof
  durableWrite(join(bundle.dir, 'unit-ledger.json'), ledger)
  durableWrite(join(bundle.dir, 'before.json'), artifact)
  return { ledgerSha256: sha256(ledger), artifactSha256: sha256(artifact) }
}

export function publishHandoff(cwd, key, githubRunId, ref, source, proof) {
  const bundle = readCoverage(cwd, ref)
  const evidence = source === 'ci-run' ? saveImportProof(bundle, proof) : proof
  const content = bytes({ key, githubRunId, ref, source, evidence, files: bundle.manifest.files })
  durableWrite(handoffPath(cwd, key, true), content)
  return sha256(content)
}

function checkImportProof(bundle, handoff) {
  const ledger = readRegular(join(bundle.dir, 'unit-ledger.json'), MAX_FILE)
  const artifact = readRegular(join(bundle.dir, 'before.json'), MAX_FILE)
  requireMatch(sha256(ledger) === handoff.evidence.ledgerSha256 && sha256(artifact) === handoff.evidence.artifactSha256, 'CI import proof changed')
  const selected = JSON.parse(ledger)
  const before = JSON.parse(artifact)
  const { identity } = selected
  requireMatch(identity.headSha === before.resolved.headSha && identity.baseSha === before.resolved.baseSha && identity.diffSha256 === before.diff.sha256, 'CI import identity changed')
  const exported = readUnitExport(null, selected, handoff.githubRunId, bundle.files)
  requireMatch(isDeepStrictEqual(exported.source, bundle.manifest.source), 'CI import source changed')
}

export function readHandoff(cwd, env) {
  const content = readRegular(handoffPath(cwd, env.DSH_COVERAGE_HANDOFF), MAX_META)
  requireMatch(sha256(content) === env.DSH_COVERAGE_HANDOFF_SHA256, 'CI coverage handoff mismatch')
  const handoff = JSON.parse(content)
  requireMatch(handoff.key === env.DSH_COVERAGE_HANDOFF && handoff.githubRunId === env.GITHUB_RUN_ID && handoff.source === env.HEAVY_UNIT_COVERAGE_SOURCE, 'CI coverage handoff mismatch')
  requireMatch(handoff.ref.gateId === UNIT, 'wrong CI coverage gate')
  const bundle = readCoverage(cwd, handoff.ref)
  requireMatch(isDeepStrictEqual(bundle.manifest.files, handoff.files), 'CI handoff files changed')
  if (handoff.source === 'ci-run') checkImportProof(bundle, handoff)
  else {
    requireMatch(handoff.source === 'local', 'invalid CI coverage source')
    committedEntry(cwd, { ref: handoff.ref, ...handoff.evidence })
  }
  return bundle.ref
}
