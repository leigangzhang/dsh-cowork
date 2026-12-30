/** Per-attempt reports are immutable. Shared coverage/ paths are exports. */
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { assertBrowserBuild, assertRunId, buildDirectory, durableWrite, readRegular, verifyBuildRecord, withBuildLock } from '../../scripts/lib/build-record.mjs'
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

export function beginCoverage(cwd, gateId, env = process.env) {
  const runId = env.DSH_GATE_RUN || env.DSH_COVERAGE_RUN || resolveRunId({})
  if (!env.DSH_GATE_RUN && !env.DSH_COVERAGE_RUN) claimRun(cwd, runId)
  const ref = { runId, gateId, attemptId: env.DSH_COVERAGE_ATTEMPT || randomUUID() }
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

export function laneDigest(cwd, ref) {
  const directory = buildDirectory(cwd, ['lanes', assertRunId(ref.runId)])
  requireMatch(ref.gateId === UNIT || ref.gateId === BROWSER, 'invalid lane')
  return sha256(readRegular(join(directory, ref.gateId + '.json'), MAX_FILE))
}

export function restoreCoverage({ cwd, runId, gateId, lane, reusedFrom, build, coverageRef, coverageLaneSha256 }) {
  if (coverageRef) requireMatch(laneDigest(cwd, coverageRef) === coverageLaneSha256, 'source lane changed')
  const origin = verifyLaneCoverage(cwd, lane, coverageRef, build, false)
  const { source } = origin.manifest
  requireMatch(!lane.reusedFrom && !origin.manifest.origin && !source.porcelain.length && source.runId === reusedFrom.runId && source.headSha === reusedFrom.headSha && gateId === reusedFrom.gateId, 'unapproved measurement source')
  const attempt = beginCoverage(cwd, gateId, { DSH_GATE_RUN: runId })
  requireMatch(!attempt.start.identity.porcelain.length, 'dirty reuse target')
  writeFiles(attempt.dir, origin.files)
  const target = finishCoverage(attempt, null, origin)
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

function indexEntry(cwd, ref, ledgerSha256) {
  const bundle = readCoverage(cwd, ref)
  const lane = join(buildDirectory(cwd, ['lanes']), ref.runId, ref.gateId + '.json')
  const laneSha256 = existsSync(lane) ? laneDigest(cwd, ref) : null
  return { ref: bundle.ref, ledgerSha256, laneSha256 }
}

export function publishIndex(cwd, refs, ledgerSha256 = null) {
  const index = coverageIndex(cwd)
  delete index[LAYER]
  for (const ref of refs) {
    if (ref.gateId === LAYER) {
      const layer = readCoverage(cwd, ref)
      for (const id of [UNIT, BROWSER]) requireMatch(isDeepStrictEqual(index[id]?.ref, layer.meta.sources[id]), 'layer sources changed before publication')
    }
    index[ref.gateId] = indexEntry(cwd, ref, ledgerSha256)
  }
  durableWrite(indexPath(cwd, true), bytes(index))
}

export function publishStandalone(cwd, refs) {
  return withBuildLock(cwd, () => {
    const browser = refs.find(ref => ref.gateId === BROWSER)
    if (browser) assertBrowserBuild(readCoverage(cwd, browser).meta.artifact, verifyBuildRecord(cwd, 'measurement'))
    publishIndex(cwd, refs)
  })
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
  requireMatch(row?.state === 'passed' && isDeepStrictEqual(row.coverageRef, ref), 'uncommitted coverage')
}

function committedLane(cwd, ref, digest) {
  const path = join(buildDirectory(cwd, ['lanes', ref.runId]), ref.gateId + '.json')
  const content = readRegular(path, MAX_FILE)
  const lane = JSON.parse(content)
  requireMatch(sha256(content) === digest && !laneResultProblems(lane, ref).length && isDeepStrictEqual(lane.results?.coverageRef, ref), 'coverage lane changed')
}

function committedEntry(cwd, entry) {
  const { ref, ledgerSha256, laneSha256 } = entry
  requireMatch(ledgerSha256 === null || /^[a-f0-9]{64}$/u.test(ledgerSha256), 'invalid coverage ledger digest')
  requireMatch(laneSha256 === null || /^[a-f0-9]{64}$/u.test(laneSha256), 'invalid coverage lane digest')
  assertRunId(ref.runId)
  requireMatch(Object.hasOwn(FILES, ref.gateId), 'invalid coverage index gate')
  if (ledgerSha256) committedLedger(cwd, ref, ledgerSha256)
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
  if (env.DSH_COVERAGE_SOURCES) return JSON.parse(env.DSH_COVERAGE_SOURCES)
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
  const path = join(buildDirectory(ctx.cwd, ['lanes', ctx.runId]), gateId + '.json')
  const lane = JSON.parse(readRegular(path, MAX_FILE))
  const ref = lane.results?.coverageRef
  requireMatch(!laneResultProblems(lane, { runId: ctx.runId, gateId }).length && ref?.attemptId === record.coverageAttempt, 'wrong gate attempt')
  record.coverageRef = verifyLaneCoverage(ctx.cwd, lane, ref, ctx.builds.get('build')).ref
  record.coverageLaneSha256 = laneDigest(ctx.cwd, ref)
}

export function verifyAccepted(ctx) {
  for (const row of ctx.records.values()) {
    if (!row.coverageRef) continue
    const bundle = readCoverage(ctx.cwd, row.coverageRef)
    if (row.id === LAYER) {
      for (const ref of Object.values(bundle.meta.sources)) readCoverage(ctx.cwd, ref)
      continue
    }
    requireMatch(laneDigest(ctx.cwd, row.coverageRef) === row.coverageLaneSha256, 'accepted lane changed')
    if (bundle.manifest.origin) readCoverage(ctx.cwd, bundle.manifest.origin, false)
  }
}

function verifyHealthSource(ctx, ref) {
  const ledger = readJson(join(buildDirectory(ctx.cwd, ['gates']), ref.runId + '.json'))
  const row = ledger.gates.find(gate => gate.id === UNIT)
  requireMatch(ledger.mode === 'unit' && row?.coverageExport?.githubRunId === ctx.env.GITHUB_RUN_ID, 'wrong CI health source')
}

function independentSource(ctx, id, gateId) {
  if (id === UNIT && ctx.mode === 'heavy' && ctx.env.GITHUB_RUN_ID) return readHandoff(ctx.cwd, ctx.env)
  const ref = coverageSource(ctx.cwd, id, ctx.coverageIndex)
  if (id === UNIT && gateId === 'check-code-health' && ctx.env.GITHUB_RUN_ID && ref) verifyHealthSource(ctx, ref)
  return ref
}

function sourceForGate(ctx, id, gateId) {
  const row = ctx.records.get(id)
  if (!row || row.state === 'not-selected') return independentSource(ctx, id, gateId)
  if (row.coverageRef) readCoverage(ctx.cwd, row.coverageRef)
  return row.coverageRef ?? null
}

export function gateSources(ctx, gateId) {
  const sources = {}
  for (const id of [UNIT, BROWSER, LAYER]) {
    if (gateId === 'check-code-health' && id !== UNIT) continue
    if (gateId === LAYER && id === LAYER) continue
    sources[id] = sourceForGate(ctx, id, gateId)
  }
  return sources
}

export function withIstanbul(cwd, run) {
  const ref = coverageSources(cwd, process.env, [UNIT])[UNIT]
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

export function readUnitExport(unitDir, ledger, githubRunId) {
  const proof = unitProof(ledger, githubRunId)
  const files = readFiles(checkedPath(unitDir, 'coverage'), UNIT)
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
  exportCoverage(cwd, bundle)
  return readCoverage(cwd, bundle.ref).ref
}

function handoffPath(cwd, key, create = false) {
  requireMatch(/^[a-f0-9-]{36}$/u.test(key), 'invalid CI handoff')
  return join(buildDirectory(cwd, ['gates', INDEX], create), key + '.json')
}

export function publishHandoff(cwd, key, githubRunId, ref, source) {
  durableWrite(handoffPath(cwd, key, true), bytes({ githubRunId, ref, source }))
}

export function readHandoff(cwd, env) {
  const handoff = readJson(handoffPath(cwd, env.DSH_COVERAGE_HANDOFF))
  requireMatch(handoff.githubRunId === env.GITHUB_RUN_ID && handoff.source === env.HEAVY_UNIT_COVERAGE_SOURCE, 'CI coverage handoff mismatch')
  requireMatch(handoff.ref.gateId === UNIT, 'wrong CI coverage gate')
  return readCoverage(cwd, handoff.ref).ref
}
