import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, copyFileSync, cpSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { parseArgs } from 'node:util'
import { runScript } from '../cli-entry.mjs'
import { gitHeadSha, sha256 } from '../lib/identity.mjs'
import { packArtifact } from '../lib/pack-artifact.mjs'
import {
  atomicJson, buildDirectory, buildInputsDigest, checkDeadline, createBuildRun, DIGEST_VERSION,
  directoryDigest, PACKAGE_FILES, readBuildReceipt, recordPaths, verifyBuildRecord, withBuildLock, writeBuildReceipt,
} from '../lib/build-record.mjs'
import { buildClient, CLIENT_CHUNKS } from './build-client.mjs'

const BUILD_TIMEOUT_MS = 60_000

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

function invalidate(paths, isolated) {
  removeFile(paths.marker)
  writeFileSync(paths.marker, 'building\n', { flag: 'wx', flush: true })
  syncPath(paths.slot)
  removeFile(paths.recordPath)
  if (!isolated) removeFile(join(paths.slot, paths.recordPath.endsWith('measurement.json') ? 'release.json' : 'measurement.json'))
}

function compileHost(cwd, outDir, deadline) {
  const tsc = join(cwd, 'node_modules/typescript/bin/tsc')
  const commands = [
    ['-p', 'tsconfig.json', '--noEmit'],
    ['-p', 'tsconfig.client.json', '--noEmit'],
    ['-p', 'tsconfig.json', '--outDir', outDir, '--declarationDir', join(outDir, 'types'), '--sourceMap', 'false'],
  ]
  for (const args of commands) {
    checkDeadline(deadline)
    const result = spawnSync(process.execPath, [tsc, ...args], {
      cwd, stdio: 'inherit', timeout: Math.ceil(deadline - performance.now()),
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
    })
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

function replaceRoot(cwd, stage, lib) {
  const root = join(cwd, 'lib')
  const next = join(stage, 'next')
  cpSync(lib, next, { recursive: true, errorOnExist: true, force: false })
  syncTree(next)
  const previous = lstatSync(root, { throwIfNoEntry: false })
  if (previous && !previous.isDirectory()) throw new Error('invalid root lib')
  if (previous) renameSync(root, join(stage, 'previous'))
  renameSync(next, root)
  syncPath(cwd)
}

function publishRecord(paths, record, deadline) {
  checkDeadline(deadline)
  atomicJson(paths.recordPath, record)
  syncPath(paths.slot)
  checkDeadline(deadline)
  unlinkSync(paths.marker)
  syncPath(paths.slot)
}

function copyMetadata(cwd, packageRoot) {
  for (const file of PACKAGE_FILES) copyFileSync(join(cwd, file), join(packageRoot, file))
}

async function compilePackage({ cwd, lib, mode, measurement, clientOnly, compile, deadline }) {
  if (clientOnly) {
    const previous = join(cwd, 'lib')
    if (lstatSync(previous, { throwIfNoEntry: false })) {
      directoryDigest(previous)
      cpSync(previous, lib, { recursive: true })
    }
  } else if (compile) {
    await compile({ cwd, lib, mode, deadline })
  } else {
    compileHost(cwd, lib, deadline)
  }
  if (!compile) buildClient({ root: cwd, outDir: lib, sourcemap: measurement, minify: !measurement })
}

async function publishPackage({ cwd, stage, packageRoot, lib, mode, runId, paths, measurement, deadline, inputsSha256, checkpoint }) {
  const digest = directoryDigest(lib)
  await checkpoint?.('hashed')
  const tarballSha256 = measurement ? null : packArtifact(cwd, {
    packageRoot, destination: join(stage, 'package.tgz'), deadline,
  }).artifactSha256
  if (inputsSha256 !== buildInputsDigest(cwd, mode)) throw new Error('build inputs changed')
  syncTree(stage)
  if (runId) {
    if (lstatSync(paths.base, { throwIfNoEntry: false })) throw new Error('isolated release already exists')
    renameSync(stage, paths.base)
  }
  else replaceRoot(cwd, stage, lib)
  syncPath(dirname(paths.base))
  return { digest, tarballSha256 }
}

async function produce({ cwd, mode, runId, clientOnly, deadline, compile, checkpoint }) {
  const generation = randomUUID()
  const paths = recordPaths(cwd, mode, runId, generation)
  const stage = join(buildDirectory(cwd, ['builds', 'objects']), generation)
  const packageRoot = join(stage, 'package')
  const lib = join(packageRoot, 'lib')
  const measurement = mode === 'measurement'
  const inputsSha256 = buildInputsDigest(cwd, mode)
  mkdirSync(stage)
  mkdirSync(packageRoot)
  invalidate(paths, Boolean(runId))
  await checkpoint?.('invalidated')
  copyMetadata(cwd, packageRoot)
  await compilePackage({ cwd, lib, mode, measurement, clientOnly, compile, deadline })
  if (clientOnly) {
    replaceRoot(cwd, stage, lib)
    unlinkSync(paths.marker)
    return null
  }
  assertOutputs(lib, measurement)
  const { digest, tarballSha256 } = await publishPackage({ cwd, stage, packageRoot, lib, mode, runId, paths, measurement, deadline, inputsSha256, checkpoint })
  const record = {
    version: 1, mode, outDir: runId ? relative(cwd, join(paths.packageRoot, 'lib')) : 'lib',
    generation, worktreeSha256: sha256(cwd), inputsSha256, headSha: gitHeadSha(cwd),
    digestVersion: DIGEST_VERSION, artifactSha256: digest.sha256, fileCount: digest.fileCount, tarballSha256,
  }
  await checkpoint?.('before-commit')
  try {
    publishRecord(paths, record, deadline)
    await checkpoint?.('committed')
    return verifyBuildRecord(cwd, mode, runId, generation)
  } catch (error) {
    removeFile(paths.recordPath)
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

function prepareBuild(root, runId, gateRun) {
  buildDirectory(root, ['builds', 'objects'], true)
  buildDirectory(root, ['build'], true)
  if (!runId) return
  if (!gateRun) createBuildRun(root, runId)
  else if (runId !== gateRun) throw new Error('build run mismatch')
}

export async function buildArtifact({ cwd, mode = 'release', runId = null, gateRun = null, clientOnly = false, reuse = false, signal, compile, checkpoint }) {
  const deadline = performance.now() + BUILD_TIMEOUT_MS
  const root = realpathSync(cwd)
  return withBuildLock(root, async () => {
    prepareBuild(root, runId, gateRun)
    const current = reuse ? existingBuild(root, mode, runId) : null
    const build = current ?? await produce({ cwd: root, mode, runId, clientOnly, deadline, compile, checkpoint })
    if (gateRun) writeBuildReceipt(root, gateRun, runId ? 'release-build' : 'build', build)
    return build
  }, { deadline, signal })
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
  const { values } = parseArgs({ options: { release: { type: 'boolean' }, run: { type: 'string' }, 'client-only': { type: 'boolean' } }, strict: true })
  const gateRun = process.env.DSH_GATE_RUN ?? null
  const gateMode = process.env.DSH_GATE_MODE
  const runId = values.run ?? null
  const clientOnly = values['client-only']
  assertBuildRequest({ clientOnly, gateRun, gateMode, release: values.release, runId })
  const mode = buildMode({ gateMode, release: values.release, clientOnly })
  await buildArtifact({ cwd: process.cwd(), mode, runId, gateRun, clientOnly, reuse: mode === 'measurement' && !clientOnly })
}

runScript(import.meta.url, main, 'build')
