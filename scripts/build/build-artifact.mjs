import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { closeSync, copyFileSync, cpSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, renameSync, unlinkSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { parseArgs } from 'node:util'
import { readProcessStart } from '../dev/heavy-lock.mjs'
import { runScript } from '../cli-entry.mjs'
import { gitHeadSha, sha256 } from '../lib/identity.mjs'
import { packArtifact } from '../lib/pack-artifact.mjs'
import {
  artifactIdentity, atomicJson, buildDeadline, buildDirectory, buildInputsDigest, checkDeadline, completeBuild, createBuildRun, DIGEST_VERSION,
  directoryDigest, PACKAGE_FILES, readBuildReceipt, readBuildRecord, readOutcome, readOwner, recordPaths,
  remainingTime, sameArtifact, verifyBuildRecord, waitForBuild, withBuildLock, writeBuildReceipt,
} from '../lib/build-record.mjs'
import { buildClient, CLIENT_CHUNKS } from './build-client.mjs'

const INSTANCE = randomUUID()
const activeOwners = new Map()

function syncPath(path) {
  const fd = openSync(path, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function syncTree(path) {
  if (lstatSync(path).isDirectory()) {
    for (const name of readdirSync(path)) syncTree(join(path, name))
  }
  syncPath(path)
}

function removeFile(path) {
  if (!lstatSync(path, { throwIfNoEntry: false })) return
  if (!lstatSync(path).isFile()) throw new Error(`invalid build record path: ${path}`)
  unlinkSync(path)
}

function slotRecord(cwd, owner, paths) {
  const modes = owner.runId ? ['release'] : ['measurement', 'release']
  const present = modes.filter(mode => lstatSync(join(paths.slot, mode + '.json'), { throwIfNoEntry: false }))
  if (present.length > 1) throw new Error('conflicting build records')
  if (present.length === 0) return null
  const mode = present[0]
  const path = join(paths.slot, mode + '.json')
  const record = readBuildRecord(path)
  const expected = recordPaths(cwd, mode, owner.runId, record.generation)
  const outDir = owner.runId ? relative(cwd, join(expected.packageRoot, 'lib')) : 'lib'
  if (record.mode !== mode || record.worktreeSha256 !== sha256(cwd) || record.outDir !== outDir) {
    throw new Error('invalid build record location')
  }
  const previous = { mode, generation: record.generation, recordSha256: sha256(JSON.stringify(record) + '\n') }
  return { path, record, previous }
}

function matchesPrevious(owner, existing) {
  return JSON.stringify(owner.previous) === JSON.stringify(existing?.previous ?? null)
}

async function invalidate(paths, owner, limits) {
  atomicJson(paths.marker, owner, limits)
  syncPath(paths.slot)
  await limits.checkpoint?.('marked')
  assertOwner(limits)
  const existing = slotRecord(limits.cwd, owner, paths)
  if (!matchesPrevious(owner, existing)) throw new Error('previous build record changed')
  if (existing) removeFile(existing.path)
  syncPath(paths.slot)
}

function compileHost(cwd, outDir, deadline, signal) {
  const tsc = join(cwd, 'node_modules/typescript/bin/tsc')
  const commands = [
    ['-p', 'tsconfig.json', '--noEmit'],
    ['-p', 'tsconfig.client.json', '--noEmit'],
    ['-p', 'tsconfig.json', '--outDir', outDir, '--declarationDir', join(outDir, 'types'), '--sourceMap', 'false'],
  ]
  for (const args of commands) {
    const timeout = remainingTime(deadline, signal)
    const result = spawnSync(process.execPath, [tsc, ...args], {
      cwd, stdio: 'inherit', timeout,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
    })
    checkDeadline(deadline, signal)
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`tsc failed: ${result.status ?? result.signal}`)
  }
}

function assertOutputs(outDir, measurement) {
  const client = ['client.js', ...CLIENT_CHUNKS.map(({ name }) => `client.${name}.js`)]
  for (const name of ['index.js', 'types/index.d.ts', ...client]) {
    if (!lstatSync(join(outDir, name)).isFile()) throw new Error(`invalid build output: ${name}`)
  }
  for (const name of client) {
    const map = lstatSync(join(outDir, name + '.map'), { throwIfNoEntry: false })
    if (Boolean(map) !== measurement) throw new Error(`wrong source map policy: ${name}`)
  }
}

function replaceRoot(cwd, stage) {
  const root = join(cwd, 'lib')
  const next = join(stage, 'next')
  const previous = lstatSync(root, { throwIfNoEntry: false })
  if (previous && !previous.isDirectory()) throw new Error('invalid root lib')
  if (previous) renameSync(root, join(stage, 'previous'))
  renameSync(next, root)
  syncPath(cwd)
}

function publishRecord(paths, record, { deadline, signal }) {
  checkDeadline(deadline, signal)
  atomicJson(paths.recordPath, record, { deadline, signal })
  syncPath(paths.slot)
  checkDeadline(deadline, signal)
  unlinkSync(paths.marker)
  syncPath(paths.slot)
}

function copyMetadata(cwd, packageRoot) {
  for (const file of PACKAGE_FILES) copyFileSync(join(cwd, file), join(packageRoot, file))
}

async function compilePackage({ cwd, lib, mode, measurement, clientOnly, compile, deadline, signal }) {
  if (clientOnly) {
    const previous = join(cwd, 'lib')
    if (lstatSync(previous, { throwIfNoEntry: false })) {
      directoryDigest(previous)
      cpSync(previous, lib, { recursive: true })
    }
  } else if (compile) {
    await compile({ cwd, lib, mode, deadline })
  } else {
    compileHost(cwd, lib, deadline, signal)
  }
  checkDeadline(deadline, signal)
  if (!compile) buildClient({ root: cwd, outDir: lib, sourcemap: measurement, minify: !measurement, deadline, signal })
}

async function preparePackage(request) {
  const { cwd, stage, packageRoot, lib, measurement, clientOnly, deadline, signal, checkpoint } = request
  await checkpoint?.('invalidated')
  copyMetadata(cwd, packageRoot)
  await compilePackage(request)
  checkDeadline(deadline, signal)
  if (!clientOnly) assertOutputs(lib, measurement)
  const digest = directoryDigest(lib)
  await checkpoint?.('hashed')
  checkDeadline(deadline, signal)
  const tarballSha256 = measurement || clientOnly ? null : packArtifact(cwd, {
    packageRoot, destination: join(stage, 'package.tgz'), deadline, signal,
  }).artifactSha256
  if (!request.runId) cpSync(lib, join(stage, 'next'), { recursive: true, errorOnExist: true, force: false })
  syncTree(stage)
  checkDeadline(deadline, signal)
  return { digest, tarballSha256 }
}

function assertOwner({ paths, owner, cwd, deadline, signal }) {
  checkDeadline(deadline, signal)
  if (!activeOwners.has(owner.ownerToken) || JSON.stringify(readOwner(paths.marker)) !== JSON.stringify(owner)) {
    throw new Error('build ownership changed')
  }
  if (owner.inputsSha256 !== buildInputsDigest(cwd, owner.mode)) throw new Error('build inputs changed')
  checkDeadline(deadline, signal)
}

function publishPackage(request, digest) {
  const { cwd, paths, stage, lib, runId, deadline, signal } = request
  assertOwner(request)
  if (slotRecord(cwd, request.owner, paths)) throw new Error('unexpected record during publication')
  if (JSON.stringify(directoryDigest(lib)) !== JSON.stringify(digest)) throw new Error('private build changed')
  if (!runId && JSON.stringify(directoryDigest(join(stage, 'next'))) !== JSON.stringify(digest)) {
    throw new Error('root build copy changed')
  }
  checkDeadline(deadline, signal)
  if (runId) {
    if (lstatSync(paths.base, { throwIfNoEntry: false })) throw new Error('isolated release already exists')
    renameSync(stage, paths.base)
  } else replaceRoot(cwd, stage)
  syncPath(dirname(paths.base))
}

function buildRecord(request, { digest, tarballSha256 }) {
  const { cwd, mode, runId, paths, owner } = request
  return {
    version: 1, mode, outDir: runId ? relative(cwd, join(paths.packageRoot, 'lib')) : 'lib',
    generation: owner.generation, worktreeSha256: owner.worktreeSha256, inputsSha256: owner.inputsSha256,
    headSha: gitHeadSha(cwd), digestVersion: DIGEST_VERSION, artifactSha256: digest.sha256,
    fileCount: digest.fileCount, tarballSha256,
  }
}

async function commitBuild(request, prepared) {
  const { cwd, paths, owner, mode, runId, checkpoint, clientOnly, deadline, signal } = request
  publishPackage(request, prepared.digest)
  if (clientOnly) {
    checkDeadline(deadline, signal)
    unlinkSync(paths.marker)
    syncPath(paths.slot)
    checkDeadline(deadline, signal)
    return null
  }
  await checkpoint?.('before-commit')
  assertOwner(request)
  publishRecord(paths, buildRecord(request, prepared), request)
  await checkpoint?.('committed')
  const build = validatePublished(request)
  checkDeadline(deadline, signal)
  completeBuild(paths.object, owner, build.record, request)
  return bindReceipt(request, build)
}

function validatePublished({ cwd, mode, runId, owner, paths }) {
  try {
    return verifyBuildRecord(cwd, mode, runId, owner.generation)
  } catch (error) {
    if (readBuildRecord(paths.recordPath).generation === owner.generation) removeFile(paths.recordPath)
    throw error
  }
}

function existingBuild(cwd, mode, runId) {
  try {
    return verifyBuildRecord(cwd, mode, runId)
  } catch (error) {
    if (error.code && error.code !== 'ENOENT') throw error
    if (runId && lstatSync(join(buildDirectory(cwd, ['builds', runId]), 'release'), { throwIfNoEntry: false })) {
      throw new Error('isolated release already exists')
    }
    return null
  }
}

function ownerAlive(owner) {
  const start = readProcessStart(owner.pid)
  if (owner.processStart && start && owner.processStart !== start) return false
  if (owner.pid === process.pid && owner.ownerToken.startsWith(INSTANCE + ':')) {
    return activeOwners.has(owner.ownerToken)
  }
  try {
    process.kill(owner.pid, 0)
    return true
  } catch (error) {
    if (error.code === 'ESRCH') return false
    throw new Error('cannot prove build owner exited', { cause: error })
  }
}

function assertOutcomeIdentity(owner, outcome) {
  if (outcome.version !== 1 || outcome.generation !== owner.generation || outcome.mode !== owner.mode
      || outcome.inputsSha256 !== owner.inputsSha256) throw new Error('conflicting build outcome')
}

function checkedOutcome(owner, object) {
  const outcome = readOutcome(object)
  if (!outcome) return null
  assertOutcomeIdentity(owner, outcome)
  if (outcome.state === 'failed' && Object.keys(outcome).length === 5) return outcome
  if (outcome.state !== 'passed' || Object.keys(outcome).length !== 6) throw new Error('invalid build outcome')
  return outcome
}

function recoverCurrent(request, owner, existing, outcome) {
  const { record } = existing
  if (record.mode !== owner.mode || record.inputsSha256 !== owner.inputsSha256) throw new Error('recovery identity mismatch')
  if (outcome?.state === 'failed') return null
  if (outcome && !sameArtifact(outcome.artifact, artifactIdentity(record))) throw new Error('conflicting build outcome')
  return verifyRecoverableRecord(request, owner, outcome)
}

function verifyRecoverableRecord(request, owner, outcome) {
  try {
    return verifyBuildRecord(request.cwd, owner.mode, owner.runId, owner.generation, owner.ownerToken)
  } catch (error) {
    if (outcome || (error.code && error.code !== 'ENOENT')) throw error
    return null
  }
}

function recoverRecord(request, owner, existing, outcome) {
  if (existing?.record.generation === owner.generation) return recoverCurrent(request, owner, existing, outcome)
  if (outcome?.state === 'passed') throw new Error('missing committed build record')
  if (existing && !matchesPrevious(owner, existing)) throw new Error('recovery found another build generation or previous digest')
  return null
}

function recoverOwner(request, owner) {
  const paths = recordPaths(request.cwd, owner.mode, owner.runId, owner.generation)
  if (paths.slot !== request.paths.slot || owner.worktreeSha256 !== sha256(request.cwd)) {
    throw new Error('invalid build owner location')
  }
  const existing = slotRecord(request.cwd, owner, paths)
  const outcome = checkedOutcome(owner, paths.object)
  const recovered = recoverRecord(request, owner, existing, outcome)
  checkDeadline(request.deadline, request.signal)
  if (!recovered && existing) removeFile(existing.path)
  if (!outcome) completeBuild(paths.object, owner, recovered?.record, request)
  removeFile(paths.marker)
  syncPath(paths.slot)
}

function canJoin(current, owner) {
  return !current.runId && !owner.runId && !current.clientOnly && !owner.clientOnly
    && current.mode === owner.mode && current.inputsSha256 === owner.inputsSha256
    && current.worktreeSha256 === owner.worktreeSha256
}

function pendingOwner(request) {
  const { paths, owner } = request
  if (!lstatSync(paths.marker, { throwIfNoEntry: false })) return null
  const current = readOwner(paths.marker)
  if (!ownerAlive(current)) {
    recoverOwner(request, current)
    return null
  }
  if (!canJoin(current, owner)) throw new Error('conflicting active build')
  return current
}

async function claim(request) {
  const { cwd, runId, gateRun, paths, owner, mode, reuse } = request
  if (runId && gateRun && runId !== gateRun) throw new Error('build run mismatch')
  const current = pendingOwner(request)
  if (current) return { current }
  const cached = reuse ? existingBuild(cwd, mode, runId) : null
  if (cached) return { cached: bindReceipt(request, cached) }
  return claimProduction(request)
}

async function claimProduction(request) {
  const { cwd, runId, owner, paths } = request
  checkDeadline(request.deadline, request.signal)
  mkdirSync(paths.object)
  if (runId) mkdirSync(request.stage)
  mkdirSync(request.packageRoot)
  owner.previous = slotRecord(cwd, owner, paths)?.previous ?? null
  activeOwners.set(owner.ownerToken, new EventEmitter())
  await invalidate(paths, owner, request)
  return { producer: true }
}

function bindReceipt(request, build) {
  const { cwd, gateRun, runId, deadline, signal } = request
  checkDeadline(deadline, signal)
  if (gateRun) writeBuildReceipt(cwd, gateRun, runId ? 'release-build' : 'build', build, request)
  checkDeadline(deadline, signal)
  return build
}

function acceptOutcome(request, owner, outcome) {
  const build = verifyBuildRecord(request.cwd, owner.mode, owner.runId, owner.generation)
  if (outcome.version !== 1 || outcome.state !== 'passed' || outcome.generation !== owner.generation
      || outcome.mode !== owner.mode || outcome.inputsSha256 !== owner.inputsSha256
      || !sameArtifact(outcome.artifact, artifactIdentity(build.record))) throw new Error('invalid build completion')
  return bindReceipt(request, build)
}

async function joinBuild(request, owner) {
  const paths = recordPaths(request.cwd, owner.mode, owner.runId, owner.generation)
  // Local subscribers receive the same terminal event without a filesystem watcher.
  const events = activeOwners.get(owner.ownerToken)
  const outcome = await waitForBuild(paths.object, { ...request, events })
  if (outcome.state === 'failed') throw new Error('build producer failed')
  return withBuildLock(request.cwd, () => acceptOutcome(request, owner, outcome), request)
}

async function finishFailure(request) {
  const { cwd, paths, owner, deadline, signal } = request
  if (!activeOwners.has(owner.ownerToken) || signal?.aborted || performance.now() >= deadline) return
  await withBuildLock(cwd, () => {
    if (readOutcome(paths.object)) return
    if (!lstatSync(paths.marker, { throwIfNoEntry: false })) return
    if (readOwner(paths.marker).ownerToken !== owner.ownerToken) return
    completeBuild(paths.object, owner, null, request)
  }, request)
}

function buildRequest(options, deadline) {
  const { mode = 'release', runId = null, gateRun = null, clientOnly = false, reuse = false } = options
  const cwd = realpathSync(options.cwd)
  const generation = randomUUID()
  const owner = {
    version: 2, generation, mode, clientOnly, worktreeSha256: sha256(cwd),
    inputsSha256: buildInputsDigest(cwd, mode), runId, pid: process.pid,
    processStart: readProcessStart(process.pid), ownerToken: INSTANCE + ':' + randomUUID(),
  }
  buildDirectory(cwd, ['builds', 'objects'], true)
  buildDirectory(cwd, ['build'], true)
  if (runId && !gateRun) createBuildRun(cwd, runId)
  const paths = recordPaths(cwd, mode, runId, generation)
  const stage = runId ? join(paths.object, 'stage') : paths.object
  const packageRoot = join(stage, 'package')
  return {
    ...options, cwd, mode, runId, gateRun, clientOnly, reuse, deadline, owner, paths,
    stage, packageRoot, lib: join(packageRoot, 'lib'), measurement: mode === 'measurement',
  }
}

export async function buildArtifact(options) {
  const deadline = options.deadline ?? buildDeadline()
  checkDeadline(deadline, options.signal)
  const request = buildRequest(options, deadline)
  const { cwd, owner } = request
  try {
    const decision = await withBuildLock(cwd, () => claim(request), request)
    if (decision.current) return await joinBuild(request, decision.current)
    if (decision.cached) return decision.cached
    const prepared = await preparePackage(request)
    return await withBuildLock(cwd, () => commitBuild(request, prepared), request)
  } catch (error) {
    await finishFailure(request)
    throw error
  } finally {
    activeOwners.get(owner.ownerToken)?.emit('finished')
    activeOwners.delete(owner.ownerToken)
  }
}

/** Gate consumers must use their producer's receipt. A standalone tree gets one build. */
export async function consumerBuild(cwd, mode = 'measurement') {
  const { DSH_GATE_RUN: runId, DSH_GATE_MODE: gateMode, DSH_BUILD_GENERATION: generation } = process.env
  if (gateMode) {
    const gate = mode === 'release' && gateMode !== 'release' ? 'release-build' : 'build'
    const build = readBuildReceipt(cwd, runId, gate)
    if (build.record.mode !== mode) throw new Error('wrong build mode for consumer')
    return build
  }
  if (generation) return verifyBuildRecord(cwd, mode, null, generation)
  if (mode === 'release') return verifyBuildRecord(cwd, mode)
  return buildArtifact({ cwd, mode, reuse: true })
}

function buildMode({ gateMode, release, clientOnly }) {
  if (release || gateMode === 'release') return 'release'
  if (gateMode || process.env.DSH_COWORK_COVERAGE === '1') return 'measurement'
  if (clientOnly && process.env.DSH_COWORK_SOURCEMAP === '1') return 'measurement'
  return 'release'
}

function assertBuildRequest({ clientOnly, gateRun, gateMode, release, runId }) {
  if (runId && (!release || runId !== gateRun)) throw new Error('release build needs the current run id')
  if (clientOnly && (gateMode || gateRun || release || runId)) throw new Error('client-only builds cannot run inside a gate')
}

async function main() {
  const deadline = buildDeadline(process.env.DSH_BUILD_DEADLINE_NS ?? null)
  const { values } = parseArgs({ options: { release: { type: 'boolean' }, run: { type: 'string' }, 'client-only': { type: 'boolean' } }, strict: true })
  const gateRun = process.env.DSH_GATE_RUN ?? null
  const gateMode = process.env.DSH_GATE_MODE
  const runId = values.run ?? null
  const clientOnly = values['client-only']
  assertBuildRequest({ clientOnly, gateRun, gateMode, release: values.release, runId })
  const mode = buildMode({ gateMode, release: values.release, clientOnly })
  await buildArtifact({ cwd: process.cwd(), mode, runId, gateRun, clientOnly, deadline, reuse: mode === 'measurement' && !clientOnly })
}

runScript(import.meta.url, main, 'build')
