import { createHash, randomUUID } from 'node:crypto'
import { watch, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, parse, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { acquireLock } from '../dev/heavy-lock.mjs'
import { gitHeadSha, sha256 } from './identity.mjs'

export const DIGEST_VERSION = 'pathlen-sha256-v1'
export const PACKAGE_FILES = ['package.json', 'cordis.patch.yml', 'README.md', 'LICENSE']
const RECORD_LIMIT = 65_536
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
const GENERATION = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u
const SHA = /^[a-f0-9]{64}$/u
const LOCK_WAIT_SECONDS = 10
const BUILD_TIMEOUT_MS = 60_000
const OWNER = /^[a-f0-9-]{36}:[a-f0-9-]{36}$/u
const RECORD_KEYS = ['version', 'mode', 'outDir', 'generation', 'worktreeSha256', 'inputsSha256', 'headSha', 'digestVersion', 'artifactSha256', 'fileCount', 'tarballSha256']

export function assertRunId(runId) {
  if (typeof runId !== 'string' || !RUN_ID.test(runId) || runId.toLowerCase() === 'objects') {
    throw new Error('invalid build run id: expected a safe directory name')
  }
  return runId
}

function checkDirectory(path, create) {
  if (create) {
    try {
      mkdirSync(path)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
  if (!lstatSync(path).isDirectory()) throw new Error(`not a build directory: ${path}`)
}

export function buildDirectory(cwd, parts, create = false) {
  let path = realpathSync(cwd)
  for (const part of ['.dsh-cowork', ...parts]) {
    if (part !== '.dsh-cowork' && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(part)) throw new Error('unsafe build path')
    path = join(path, part)
    checkDirectory(path, create)
  }
  return path
}

export function createBuildRun(cwd, runId) {
  const parent = buildDirectory(cwd, ['builds'], true)
  mkdirSync(join(parent, assertRunId(runId)))
}

export const EVIDENCE_PATH = 'tests/acceptance/evidence/release.json'
const RESERVED_DIRS = ['build', 'builds', 'gates', 'lanes', 'locks']
export const MAX_EVIDENCE_BYTES = 64 * 1024 * 1024

function outputKey(path) {
  return path.normalize('NFC').toLowerCase()
}

function overlaps(left, right) {
  const a = outputKey(left)
  const b = outputKey(right)
  return a === b || a.startsWith(b + sep) || b.startsWith(a + sep)
}

function inspectOutputPath(target, directory) {
  const parts = target.slice(parse(target).root.length).split(sep)
  let parent = parse(target).root
  for (const [index, part] of parts.entries()) {
    parent = join(parent, part)
    const entry = lstatSync(parent, { throwIfNoEntry: false })
    if (!entry) break
    const file = !directory && index === parts.length - 1
    if (file ? !entry.isFile() || entry.nlink !== 1 : !entry.isDirectory()) {
      throw new Error(`unsafe output path: ${target}`)
    }
  }
}

export function outputPath(cwd, path, { directory = false, internal = false, reserved = [] } = {}) {
  if (!path || path.split(sep).includes('..')) throw new Error('invalid output path')
  const root = realpathSync(cwd)
  let target = resolve(root, path)
  if (target.startsWith('/tmp/') && realpathSync('/tmp') === '/private/tmp') target = '/private' + target
  inspectOutputPath(target, directory)
  const blocked = internal ? [...reserved] : [join(root, EVIDENCE_PATH), ...reserved]
  if (!internal) blocked.push(...RESERVED_DIRS.map(name => join(root, '.dsh-cowork', name)))
  if (blocked.some(item => overlaps(target, item))) throw new Error(`reserved output path: ${target}`)
  return target
}

export function evidenceSnapshot(cwd) {
  const root = realpathSync(cwd)
  const path = join(root, EVIDENCE_PATH)
  const parent = dirname(path)
  outputPath(root, parent, { directory: true, internal: true })
  const entry = lstatSync(path, { throwIfNoEntry: false, bigint: true })
  if (!entry) return null
  return {
    sha256: sha256(readRegular(path, MAX_EVIDENCE_BYTES)),
    device: String(entry.dev), inode: String(entry.ino), changed: String(entry.ctimeNs),
  }
}

export function evidenceFiles(cwd, runId) {
  const dir = buildDirectory(cwd, ['builds', assertRunId(runId)])
  return {
    stage: join(dir, 'evidence-stage.json'),
    receipt: join(dir, 'evidence.json'),
    candidate: join(dir, 'evidence-publication.json'),
    target: join(realpathSync(cwd), EVIDENCE_PATH),
  }
}

export function syncDirectory(path) {
  const fd = openSync(path, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export function durableWrite(path, bytes) {
  const temporary = path + '.' + randomUUID()
  const fd = openSync(temporary, 'wx')
  try {
    try {
      writeFileSync(fd, bytes)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(temporary, path)
  } catch (error) {
    unlinkSync(temporary)
    throw error
  }
  syncDirectory(dirname(path))
}

export function checkDeadline(deadline, signal) {
  if (signal?.aborted) throw new Error('build operation cancelled')
  if (performance.now() >= deadline) throw new Error('build deadline exceeded')
}

export async function withBuildLock(cwd, operation, { deadline = Infinity, signal } = {}) {
  const path = join(buildDirectory(cwd, ['locks'], true), 'build.lock')
  const now = performance.now()
  const lockDeadline = Math.min(deadline, now + LOCK_WAIT_SECONDS * 1000)
  const waitSeconds = Math.max(0, (lockDeadline - now) / 1000)
  const lock = await acquireLock(path, ['build'], { waitSeconds, signal })
  try {
    checkDeadline(lockDeadline, signal)
    return await operation()
  } finally {
    await lock.release()
  }
}

export function buildDeadline(value = null) {
  const now = performance.now()
  if (value === null) return now + BUILD_TIMEOUT_MS
  if (!/^\d{1,20}$/u.test(value)) throw new Error('invalid build deadline')
  const remaining = Number(BigInt(value) - process.hrtime.bigint()) / 1e6
  return now + Math.min(BUILD_TIMEOUT_MS, remaining)
}

export function deadlineValue(deadline) {
  const remaining = Math.floor((deadline - performance.now()) * 1e6)
  return String(process.hrtime.bigint() + BigInt(remaining))
}

export function remainingTime(deadline, signal) {
  checkDeadline(deadline, signal)
  const remaining = Math.floor(deadline - performance.now())
  if (remaining < 1) throw new Error('build deadline exceeded')
  return Math.min(BUILD_TIMEOUT_MS, remaining)
}

export function readRegular(path, limit = Infinity) {
  const before = lstatSync(path)
  if (!before.isFile() || before.size > limit || (limit !== Infinity && before.nlink !== 1)) throw new Error(`invalid build file: ${path}`)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd)
    if (opened.ino !== before.ino || opened.dev !== before.dev || !opened.isFile()) throw new Error(`changed build file: ${path}`)
    const data = Buffer.alloc(opened.size)
    let offset = 0
    while (offset < data.length) {
      const length = readSync(fd, data, offset, data.length - offset)
      if (length === 0) throw new Error(`truncated build file: ${path}`)
      offset += length
    }
    const after = fstatSync(fd)
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
      throw new Error(`changed build file: ${path}`)
    }
    return data
  } finally {
    closeSync(fd)
  }
}

function filesUnder(directory) {
  const files = []
  function visit(path) {
    checkDirectory(path, false)
    for (const bytes of readdirSync(path, { encoding: 'buffer' })) {
      const name = bytes.toString('utf8')
      if (!Buffer.from(name).equals(bytes)) throw new Error('invalid build filename')
      const child = join(path, name)
      const stat = lstatSync(child)
      if (stat.isDirectory()) visit(child)
      else if (stat.isFile() && stat.nlink === 1) files.push(relative(directory, child).split(sep).join('/'))
      else throw new Error(`unsupported build file: ${child}`)
    }
  }
  visit(directory)
  return files.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
}

function frame(hash, bytes) {
  const length = Buffer.alloc(8)
  length.writeBigUInt64BE(BigInt(bytes.length))
  hash.update(length).update(bytes)
}

function digestDirectory(directory, capture) {
  const files = filesUnder(directory)
  const hash = createHash('sha256')
  for (const file of files) {
    frame(hash, Buffer.from(file))
    const bytes = readRegular(join(directory, file))
    frame(hash, bytes)
    if (capture?.has(file)) capture.set(file, bytes)
  }
  if (JSON.stringify(files) !== JSON.stringify(filesUnder(directory))) throw new Error('build file set changed')
  return { sha256: hash.digest('hex'), fileCount: files.length }
}

export function directoryDigest(directory) {
  return digestDirectory(directory)
}

export function buildInputsDigest(cwd, mode) {
  const hash = createHash('sha256')
  frame(hash, Buffer.from(JSON.stringify([mode, process.version, process.platform, process.arch])))
  for (const directory of ['src', 'scripts/build']) {
    frame(hash, Buffer.from(JSON.stringify(directoryDigest(join(cwd, directory)))))
  }
  const inputs = [...PACKAGE_FILES, 'package-lock.json', 'tsconfig.json', 'tsconfig.client.json',
    'scripts/lib/build-record.mjs', 'scripts/lib/pack-artifact.mjs', 'node_modules/.package-lock.json',
    'node_modules/typescript/package.json', 'node_modules/esbuild/package.json',
    'node_modules/@types/node/package.json', 'node_modules/esbuild/bin/esbuild']
  for (const file of inputs) {
    const path = join(cwd, file)
    frame(hash, Buffer.from(file))
    frame(hash, readRegular(path))
    frame(hash, Buffer.from(String(lstatSync(path).mode & 0o111)))
  }
  return hash.digest('hex')
}

export function recordPaths(cwd, mode, runId, generation) {
  if (!['measurement', 'release'].includes(mode)) throw new Error('invalid build mode')
  if (!GENERATION.test(generation)) throw new Error('invalid build generation')
  if (runId && mode !== 'release') throw new Error('only release builds are isolated by run')
  const slot = runId ? buildDirectory(cwd, ['builds', assertRunId(runId)]) : buildDirectory(cwd, ['build'])
  const object = join(buildDirectory(cwd, ['builds', 'objects']), generation)
  const base = runId ? join(slot, 'release') : object
  const packageRoot = join(base, 'package')
  return { slot, object, base, packageRoot, recordPath: join(slot, mode + '.json'), marker: join(slot, '.building'), tarball: join(base, 'package.tgz') }
}

function readState(path) {
  const data = readRegular(path, RECORD_LIMIT).toString('utf8')
  const value = JSON.parse(data)
  if (JSON.stringify(value) + '\n' !== data) throw new Error('invalid build state')
  return value
}

function validPrevious(value, owner) {
  if (value === null) return true
  if (!value || Object.keys(value).join() !== 'mode,generation,recordSha256') return false
  return ['measurement', 'release'].includes(value.mode) && GENERATION.test(value.generation)
    && value.generation !== owner.generation && SHA.test(value.recordSha256)
    && (!owner.runId || value.mode === 'release')
}

function ownerFields(owner) {
  const fields = ['version', 'generation', 'mode', 'clientOnly', 'worktreeSha256', 'inputsSha256', 'runId', 'pid', 'processStart', 'ownerToken']
  if (owner.version === 2) fields.push('previous')
  return Object.keys(owner).join() === fields.join() && [1, 2].includes(owner.version)
}

function validOwnerIdentity(owner) {
  return typeof owner.generation === 'string' && GENERATION.test(owner.generation)
    && typeof owner.ownerToken === 'string' && OWNER.test(owner.ownerToken)
    && ['measurement', 'release'].includes(owner.mode) && typeof owner.clientOnly === 'boolean'
    && SHA.test(owner.worktreeSha256) && SHA.test(owner.inputsSha256)
}

function validOwnerProcess(owner) {
  return Number.isSafeInteger(owner.pid) && owner.pid > 0
    && (owner.processStart === null || (typeof owner.processStart === 'string' && owner.processStart.length > 0))
    && (owner.runId === null || (typeof owner.runId === 'string' && RUN_ID.test(owner.runId)))
}

export function readOwner(path) {
  const owner = readState(path)
  if (!owner || !ownerFields(owner) || !validOwnerIdentity(owner) || !validOwnerProcess(owner)) {
    throw new Error('invalid build owner')
  }
  if (owner.version === 2 && !validPrevious(owner.previous, owner)) throw new Error('invalid previous build')
  return owner
}

function outcomePath(object) {
  return join(object, 'outcome.json')
}

export function completeBuild(object, owner, record, limits) {
  const path = outcomePath(object)
  if (lstatSync(path, { throwIfNoEntry: false })) throw new Error('build already completed')
  const { generation, mode, inputsSha256 } = owner
  const outcome = { version: 1, generation, mode, inputsSha256, state: record ? 'passed' : 'failed' }
  if (record) outcome.artifact = artifactIdentity(record)
  atomicJson(path, outcome, limits)
}

export function readOutcome(object) {
  const path = outcomePath(object)
  if (!lstatSync(path, { throwIfNoEntry: false })) return null
  return readState(path)
}

export function waitForBuild(object, { deadline, signal, checkpoint, events }) {
  return new Promise((resolve, reject) => {
    let watcher
    let timer
    function finish(error, outcome) {
      clearTimeout(timer)
      watcher?.close()
      events?.off('finished', inspect)
      signal?.removeEventListener('abort', cancel)
      if (error) reject(error)
      else resolve(outcome)
    }
    function cancel() {
      finish(new Error('build operation cancelled'))
    }
    function inspect() {
      try {
        checkDeadline(deadline, signal)
        const outcome = readOutcome(object)
        if (outcome) finish(null, outcome)
      } catch (error) {
        finish(error)
      }
    }
    try {
      const timeout = remainingTime(deadline, signal)
      if (events) events.once('finished', inspect)
      else {
        watcher = watch(object, (_, filename) => {
          if (!filename || filename === 'outcome.json') inspect()
        })
        watcher.on('error', finish)
      }
      signal?.addEventListener('abort', cancel, { once: true })
      timer = setTimeout(() => finish(new Error('build deadline exceeded')), timeout)
      Promise.resolve(checkpoint?.('waiting')).then(inspect, finish)
    } catch (error) {
      finish(error)
    }
  })
}

export function readBuildRecord(path) {
  const bytes = readRegular(path, RECORD_LIMIT)
  const data = bytes.toString('utf8')
  if (!Buffer.from(data).equals(bytes)) throw new Error('invalid build record encoding')
  const record = JSON.parse(data)
  if (record === null || typeof record !== 'object' || Object.keys(record).join() !== RECORD_KEYS.join()
      || JSON.stringify(record) + '\n' !== data || record.version !== 1 || typeof record.generation !== 'string' || !GENERATION.test(record.generation)
      || record.digestVersion !== DIGEST_VERSION || !Number.isSafeInteger(record.fileCount) || record.fileCount <= 0
      || ![record.artifactSha256, record.inputsSha256, record.worktreeSha256].every(value => typeof value === 'string' && SHA.test(value))
      || !['measurement', 'release'].includes(record.mode) || typeof record.outDir !== 'string'
      || typeof record.headSha !== 'string' || !/^[a-f0-9]{40}$/u.test(record.headSha)
      || (record.mode === 'release' ? typeof record.tarballSha256 !== 'string' || !SHA.test(record.tarballSha256) : record.tarballSha256 !== null)) {
    throw new Error('invalid build record')
  }
  return record
}

function verifyDirectory(path, record, capture) {
  const actual = digestDirectory(path, capture)
  if (actual.sha256 !== record.artifactSha256 || actual.fileCount !== record.fileCount) {
    throw new Error('build artifact hash or file count mismatch')
  }
}

export function verifyBuildRecord(cwd, mode, runId = null, generation = null, recovering = null) {
  if (!['measurement', 'release'].includes(mode)) throw new Error('invalid build mode')
  const root = realpathSync(cwd)
  const slot = runId ? buildDirectory(root, ['builds', assertRunId(runId)]) : buildDirectory(root, ['build'])
  const marker = join(slot, '.building')
  if (lstatSync(marker, { throwIfNoEntry: false }) && (!recovering || readOwner(marker).ownerToken !== recovering)) {
    throw new Error('unfinished build')
  }
  const record = readBuildRecord(join(slot, mode + '.json'))
  if (generation !== null && record.generation !== generation) throw new Error('build generation changed')
  const paths = recordPaths(root, mode, runId, record.generation)
  const outDir = runId ? relative(root, join(paths.packageRoot, 'lib')) : 'lib'
  if (record.mode !== mode || record.outDir !== outDir || record.worktreeSha256 !== sha256(root)
      || record.inputsSha256 !== buildInputsDigest(root, mode)) throw new Error('stale build record')
  checkDirectory(paths.base, false)
  checkDirectory(paths.packageRoot, false)
  const expected = [...PACKAGE_FILES, 'lib'].sort()
  if (JSON.stringify(readdirSync(paths.packageRoot).sort()) !== JSON.stringify(expected)) throw new Error('unexpected package entries')
  for (const file of PACKAGE_FILES) {
    const source = join(root, file)
    const copy = join(paths.packageRoot, file)
    if (lstatSync(copy).nlink !== 1 || !readRegular(source).equals(readRegular(copy)) || ((lstatSync(source).mode ^ lstatSync(copy).mode) & 0o111)) {
      throw new Error(`build metadata mismatch: ${file}`)
    }
  }
  verifyDirectory(join(paths.packageRoot, 'lib'), record)
  if (!runId) verifyDirectory(join(root, 'lib'), record)
  if (mode === 'release' && (lstatSync(paths.tarball).nlink !== 1 || sha256(readRegular(paths.tarball)) !== record.tarballSha256)) throw new Error('release tarball mismatch')
  return { ...paths, cwd: root, record, runId }
}

export function artifactIdentity(record) {
  return { mode: record.mode, digestVersion: record.digestVersion, sha256: record.artifactSha256, fileCount: record.fileCount }
}

/**
 * Return the exact client bytes included in the verified measurement digest.
 * A second read by path could observe different bytes between two valid checks.
 * @returns {{script: Buffer, map: Buffer}}
 * @throws If the directory, files, inputs, generation or artifact identity differ.
 */
export function readMeasurementClient(cwd, mapDirectory) {
  const build = verifyBuildRecord(cwd, 'measurement')
  if (mapDirectory !== join(build.packageRoot, 'lib')) throw new Error('wrong measurement client directory')
  const capture = new Map([['client.js', null], ['client.js.map', null]])
  verifyDirectory(mapDirectory, build.record, capture)
  const script = capture.get('client.js')
  const map = capture.get('client.js.map')
  if (!script || !map) throw new Error('missing measurement client script or source map')
  const current = recheckBuild(cwd, build)
  if (current.packageRoot !== build.packageRoot || current.record.inputsSha256 !== build.record.inputsSha256
      || !isDeepStrictEqual(artifactIdentity(current.record), artifactIdentity(build.record))) {
    throw new Error('measurement client build identity changed')
  }
  return { script, map }
}

export function assertBrowserBuild(artifact, build, generation = build.record.generation) {
  const expected = { ...artifactIdentity(build.record), generation }
  const lib = join(build.packageRoot, 'lib')
  if (!isDeepStrictEqual(artifact?.build, expected)
      || artifact.clientSha256 !== sha256(readRegular(join(lib, 'client.js')))
      || artifact.mapSha256 !== sha256(readRegular(join(lib, 'client.js.map')))) {
    throw new Error('coverage/client.json does not match the measurement build')
  }
}

export function atomicJson(path, value, { deadline = Infinity, signal } = {}) {
  const temporary = path + '.' + randomUUID()
  writeFileSync(temporary, JSON.stringify(value) + '\n', { flag: 'wx', flush: true })
  checkDeadline(deadline, signal)
  renameSync(temporary, path)
  checkDeadline(deadline, signal)
}

export function writeBuildReceipt(cwd, runId, gateId, build, limits) {
  if (!['build', 'release-build', 'check-transcripts', 'test-budget'].includes(gateId)) throw new Error('invalid build gate')
  const path = join(buildDirectory(cwd, ['builds', assertRunId(runId)]), gateId + '.json')
  const receipt = { runId, gateId, headSha: gitHeadSha(cwd), generation: build.record.generation, artifact: artifactIdentity(build.record), tarballSha256: build.record.tarballSha256 }
  atomicJson(path, receipt, limits)
  return receipt
}

export function readBuildReceipt(cwd, runId, gateId) {
  if (!['build', 'release-build', 'check-transcripts', 'test-budget'].includes(gateId)) throw new Error('invalid build gate')
  const directory = buildDirectory(cwd, ['builds', assertRunId(runId)])
  const bytes = readRegular(join(directory, gateId + '.json'), RECORD_LIMIT)
  const receipt = JSON.parse(bytes)
  if (JSON.stringify(receipt) + '\n' !== bytes.toString('utf8')) throw new Error('invalid build receipt')
  if (Object.keys(receipt).join() !== 'runId,gateId,headSha,generation,artifact,tarballSha256') throw new Error('invalid build receipt fields')
  if (receipt.runId !== runId || receipt.gateId !== gateId || !GENERATION.test(receipt.generation) || receipt.headSha !== gitHeadSha(cwd)) throw new Error('wrong build receipt')
  const build = verifyBuildRecord(cwd, receipt.artifact.mode, gateId === 'release-build' ? runId : null, receipt.generation)
  if (JSON.stringify(receipt.artifact) !== JSON.stringify(artifactIdentity(build.record))
      || receipt.tarballSha256 !== build.record.tarballSha256) throw new Error('build receipt mismatch')
  return build
}

export function recheckBuild(cwd, build) {
  return verifyBuildRecord(cwd, build.record.mode, build.runId, build.record.generation)
}

export function requiresTranscriptClaims(catalog) {
  return catalog.invariants.some(invariant => invariant.checks.some(check => check.state === 'passing' && check.lane === 'transcript'))
}

export const HOST_CHECK_NAMES = Object.freeze([
  'health returns 200',
  'health reports the installed plugin',
  'health reports the package version',
  'health reports the canonical repoPath',
  'unauthenticated panel API is refused',
  'unauthenticated plan API is refused',
])

function smokeCheck(row, name, index) {
  const check = row.checks[index]
  return check?.name === name && check.passed === true && Object.keys(check).length === 2
}

function completeSmoke(row) {
  return row.installed === true && Array.isArray(row.checks) && row.checks.length === HOST_CHECK_NAMES.length
    && HOST_CHECK_NAMES.every((name, index) => smokeCheck(row, name, index))
}

const REUSABLE_BUILD_CHECKS = new Set(['build', 'check-transcripts', 'test-browser', 'test-e2e-live', 'test-negative-controls', 'test-reproductions'])

function sameSource(left, right) {
  return left?.gateId === right?.gateId && left?.runId === right?.runId && left?.headSha === right?.headSha
}

function validSource(source, gateId) {
  return source.gateId === gateId && typeof source.runId === 'string' && RUN_ID.test(source.runId)
    && typeof source.headSha === 'string' && /^[a-f0-9]{40}$/u.test(source.headSha)
}

// Match the recorded entry point independently of the claimed reuse source.
const COMMAND_ENTRIES = new Map([
  ['scripts/lanes/transcripts.mjs', 'check-transcripts'],
  ['scripts/lanes/browser-panel.mjs', 'test-browser'],
  ['scripts/lanes/budget.mjs', 'test-budget'],
  ['scripts/lanes/negative-controls.mjs', 'test-negative-controls'],
  ['tests/acceptance/reproductions/index.mjs', 'test-reproductions'],
])

function e2eOwner(args) {
  const options = {
    mode: { type: 'string', default: 'keyless' }, out: { type: 'string' },
    scenario: { type: 'string', multiple: true }, fault: { type: 'string' },
    keep: { type: 'boolean' }, 'allow-untested-host': { type: 'boolean' },
  }
  let parsed
  try {
    parsed = parseArgs({ args, options, strict: true, tokens: true })
  } catch {
    return null
  }
  const modes = parsed.tokens.filter(token => token.name === 'mode')
  if (modes.length > 1 || (modes.length && modes[0].index !== 0)) return null
  if (parsed.values.mode === 'live') return 'test-e2e-live'
  return parsed.values.mode === 'keyless' ? 'test-e2e' : null
}

export function commandOwner(command, runId) {
  if (command === 'npm run build') return 'build'
  if (runId && command === `npm run release:build -- --run ${runId}`) return 'release-build'
  if (/^node --test tests\/[^\s]+\.test\.mjs$/u.test(command)) return 'test-unit'
  const entry = command.replace(/^DSH_BROWSER_STRICT=1 (?=node scripts\/lanes\/browser-panel\.mjs)/u, '')
  const [binary, script, ...args] = entry.split(' ')
  if (binary !== 'node') return null
  if (script === 'scripts/lanes/e2e.mjs') return e2eOwner(args)
  return COMMAND_ENTRIES.get(script) ?? null
}

function commandProblems(report) {
  const problems = []
  const commands = Array.isArray(report.commands) ? report.commands : []
  const unit = commands.find(command => command?.gateId === 'test-unit')
  if (!unit) problems.push('buildChecks: missing test-unit commands')
  for (const [index, command] of commands.entries()) {
    const owner = typeof command?.command === 'string' ? commandOwner(command.command, report.runId) : null
    if (!owner || owner !== command.gateId) {
      problems.push(`buildChecks: invalid command owner at index ${index}`)
      continue
    }
    const source = command.reusedFrom
    if (source !== undefined && (!source || !validSource(source, owner)
        || (owner !== 'test-unit' && !REUSABLE_BUILD_CHECKS.has(owner)))) {
      problems.push(`buildChecks: forbidden command reuse for ${owner}`)
    }
    if (owner === 'test-unit' && !sameSource(source, unit.reusedFrom)) {
      problems.push('buildChecks: inconsistent test-unit reuse')
    }
  }
  return problems
}

function reuseMatches(report, row, transcriptsRequired) {
  const { gateId, reusedFrom } = row
  const commands = report.commands?.filter?.(entry => entry?.gateId === gateId) ?? []
  if (reusedFrom !== undefined && (!REUSABLE_BUILD_CHECKS.has(gateId) || !reusedFrom || !validSource(reusedFrom, gateId))) return false
  if (commands.length === 0) return gateId === 'check-transcripts' && !transcriptsRequired
  if ((gateId === 'build' || gateId === 'release-build') && commands.length !== 1) return false
  return commands.every(entry => sameSource(entry.reusedFrom, reusedFrom))
}

export const BUILD_CHECK_GATES = [
  'build', 'check-transcripts', 'release-build', 'test-browser', 'test-budget', 'test-e2e',
  'test-e2e-floor', 'test-e2e-live', 'test-host-smoke', 'test-host-smoke-floor',
  'test-negative-controls', 'test-reproductions',
]

function validArtifact(value, mode) {
  return value && Object.keys(value).length === 4 && value.mode === mode && value.digestVersion === DIGEST_VERSION
    && typeof value.sha256 === 'string' && SHA.test(value.sha256)
    && Number.isSafeInteger(value.fileCount) && value.fileCount > 0
}

export function sameArtifact(left, right) {
  return left?.mode === right?.mode && left?.digestVersion === right?.digestVersion
    && left?.sha256 === right?.sha256 && left?.fileCount === right?.fileCount
}

function checkHostEvidence(report, row) {
  const role = row.gateId.endsWith('-floor') ? 'floor' : 'latest'
  const host = report.hosts?.find?.(item => item?.role === role)
  if (!host || !Array.isArray(host.gates) || row.host?.role !== role || host.version !== row.host.version || host.binarySha256 !== row.host.binarySha256
      || !host.gates?.includes(row.gateId)) return false
  if (role === 'latest') return !row.reusedFrom && !host.reusedFrom
  if (!row.reusedFrom) return !host.reusedFrom
  if (!Array.isArray(host.reusedFrom) || host.reusedFrom.length !== 2) return false
  const latest = row.gateId.slice(0, -'-floor'.length)
  const source = report.hosts.find(item => item.role === 'latest')
  return row.reusedFrom.runId === report.runId && row.reusedFrom.headSha === report.headSha
    && row.reusedFrom.gateId === latest && source?.version === host.version && source?.binarySha256 === host.binarySha256
    && host.reusedFrom?.some?.(item => item?.gateId === latest && item.runId === report.runId && item.headSha === report.headSha)
}

export function buildEvidenceProblems(report, catalog) {
  const transcriptsRequired = !Array.isArray(catalog?.invariants)
    || !catalog.invariants.every(invariant => Array.isArray(invariant?.checks))
    || requiresTranscriptClaims(catalog)
  const problems = commandProblems(report)
  if (!validArtifact(report.measurementArtifact, 'measurement')) problems.push('invalid measurementArtifact')
  if (!validArtifact(report.buildArtifact, 'release')) problems.push('invalid buildArtifact')
  if (typeof report.runId !== 'string' || !RUN_ID.test(report.runId) || report.runId.toLowerCase() === 'objects') problems.push('invalid evidence runId')
  if (!Array.isArray(report.buildChecks) || report.buildChecks.length !== BUILD_CHECK_GATES.length) {
    return [...problems, 'missing buildChecks']
  }
  for (const [index, gateId] of BUILD_CHECK_GATES.entries()) {
    const row = report.buildChecks[index]
    const release = gateId === 'release-build' || gateId.startsWith('test-host-smoke')
    const target = release ? report.buildArtifact : report.measurementArtifact
    if (!row || row.gateId !== gateId || row.runId !== report.runId || row.headSha !== report.headSha
        || !validArtifact(row.artifact, release ? 'release' : 'measurement') || !sameArtifact(row.artifact, target)) {
      problems.push(`buildChecks: invalid identity for ${gateId}`)
      continue
    }
    const permitted = ['gateId', 'runId', 'headSha', 'artifact', 'reusedFrom']
    if (release) permitted.push('tarballSha256')
    if (gateId.startsWith('test-host-smoke')) permitted.push('checks', 'installed', 'host')
    if (gateId === 'test-e2e' || gateId === 'test-e2e-floor') permitted.push('host')
    if (!Object.keys(row).every(key => permitted.includes(key))) problems.push(`buildChecks: unexpected field for ${gateId}`)
    if (release && row.tarballSha256 !== report.artifactSha256) problems.push(`buildChecks: wrong tarball for ${gateId}`)
    if (gateId.startsWith('test-host-smoke') && !completeSmoke(row)) problems.push(`buildChecks: missing smoke proof for ${gateId}`)
    if ((gateId.startsWith('test-host-smoke') || gateId === 'test-e2e' || gateId === 'test-e2e-floor')
        && !checkHostEvidence(report, row)) problems.push(`buildChecks: invalid host source for ${gateId}`)
    if ((!row.host || gateId === 'test-e2e') && !reuseMatches(report, row, transcriptsRequired)) problems.push(`buildChecks: invalid reuse source for ${gateId}`)
  }
  return problems
}
