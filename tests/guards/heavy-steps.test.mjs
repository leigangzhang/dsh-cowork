import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { chmodSync, cpSync, existsSync, writeFileSync } from 'node:fs'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { measureInputs, readHandoff, readCoverage } from '../../tools/gates/coverage-bundle.mjs'
import { sha256 } from '../../scripts/lib/identity.mjs'
import { parseLcov } from '../../scripts/lib/coverage-lcov.mjs'
import { istanbulCoverageFromRecords } from '../../scripts/lib/coverage-istanbul.mjs'
import { findUnitLedger, reuseUnitCoverage } from '../../scripts/ci/heavy-unit-coverage.mjs'
import { prepareRunner } from '../../scripts/ci/heavy-prepare.mjs'
import { prepareVisualBaselines, summarizeVisualBaselines } from '../../scripts/lib/heavy-visual-baselines.mjs'
import { collectHeavyEnvironment, environmentInputs, UNKNOWN_VALUE } from '../../scripts/lib/heavy-environment.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const scripts = {
  prepare: resolve(root, 'scripts/ci/heavy-prepare.mjs'),
  visual: resolve(root, 'scripts/lib/heavy-visual-baselines.mjs'),
  unit: resolve(root, 'scripts/ci/heavy-unit-coverage.mjs'),
}

function fakeDsh(directory) {
  const path = join(directory, 'fake-dsh')
  writeFileSync(path, '#!/bin/sh\necho 0.8.0\n')
  chmodSync(path, 0o755)
  return path
}

test('heavy prepare checks the Node version and initializes runner defaults', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'cowork-heavy-prepare-'))
  try {
    const workspace = join(tmp, 'workspace')
    const home = join(tmp, 'home')
    await mkdir(workspace)
    await mkdir(home)
    await writeFile(join(workspace, '.node-version'), `${process.version.slice(1)}\n`)
    const githubEnv = join(tmp, 'github-env')
    const commandsFile = join(tmp, 'commands.jsonl')
    await writeFile(githubEnv, '')
    await writeFile(commandsFile, 'stale\n')
    const dsh = fakeDsh(tmp)
    const env = { ...process.env, HOME: home, GITHUB_ENV: githubEnv, HEAVY_COMMANDS_FILE: commandsFile, DSH_BIN_PATH: dsh }
    const result = spawnSync(process.execPath, [scripts.prepare], { cwd: workspace, env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    const envLines = await readFile(githubEnv, 'utf8')
    assert.match(envLines, new RegExp(`^npm_config_cache=${home.replaceAll('/', '\\/')}\\/\\.cache\\/dsh-cowork\\/npm$`, 'm'))
    assert.match(envLines, new RegExp(`^DSH_BIN_PATH=${dsh.replaceAll('/', '\\/')}$`, 'm'))
    assert.match(envLines, new RegExp(`^DSH_BIN_LATEST=${dsh.replaceAll('/', '\\/')}$`, 'm'))
    assert.match(envLines, new RegExp(`^DSH_BIN=${dsh.replaceAll('/', '\\/')}$`, 'm'))
    assert.match(result.stdout, /dsh .* \(repository variable DSH_BIN_PATH\)/)
    assert.equal(await readFile(commandsFile, 'utf8'), '')
    assert.match(await readFile(join(home, '.gitconfig'), 'utf8'), /defaultBranch = main/)

    await writeFile(join(workspace, '.node-version'), '0.0.0\n')
    const mismatch = spawnSync(process.execPath, [scripts.prepare], { cwd: workspace, env, encoding: 'utf8' })
    assert.equal(mismatch.status, 1)
    assert.match(mismatch.stderr, /does not match \.node-version/)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('heavy visual baselines mirror the local directory and fail when it is missing', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'cowork-heavy-visual-'))
  try {
    const localRepo = join(tmp, 'local')
    const workspace = join(tmp, 'workspace')
    const source = join(localRepo, 'tests', 'visual', '__screenshots__')
    const destination = join(workspace, 'tests', 'visual', '__screenshots__')
    await mkdir(source, { recursive: true })
    await mkdir(destination, { recursive: true })
    await writeFile(join(source, 'a.png'), 'new\n')
    await writeFile(join(destination, 'stale.png'), 'old\n')
    const result = spawnSync(process.execPath, [scripts.visual], {
      cwd: workspace,
      env: { ...process.env, LOCAL_REPO: localRepo },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(await readFile(join(destination, 'a.png'), 'utf8'), 'new\n')
    assert.equal(existsSync(join(destination, 'stale.png')), false, 'rsync --delete must remove stale baselines')

    const missing = spawnSync(process.execPath, [scripts.visual], {
      cwd: workspace,
      env: { ...process.env, LOCAL_REPO: join(tmp, 'absent') },
      encoding: 'utf8',
    })
    assert.equal(missing.status, 1)
    assert.match(missing.stderr, /visual baselines are missing; run npm run dev:visual-update/)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

const head = 'a'.repeat(40)
const base = 'b'.repeat(40)
const diff = 'c'.repeat(64)

async function unitFixture({ reuse = true } = {}) {
  const tmp = await mkdtemp(join(tmpdir(), 'cowork-heavy-unit-'))
  const unitDir = join(tmp, 'unit')
  const workspace = join(tmp, 'workspace')
  await mkdir(join(unitDir, '.dsh-cowork', 'gates'), { recursive: true })
  await mkdir(join(unitDir, 'coverage', 'istanbul'), { recursive: true })
  await mkdir(workspace)
  const git = args => {
    const result = spawnSync('git', args, { cwd: workspace })
    assert.equal(result.status, 0, result.stderr.toString())
  }
  git(['init', '-q', '-b', 'main'])
  await writeFile(join(workspace, '.gitignore'), 'coverage/\n.dsh-cowork/\n')
  git(['add', '.gitignore'])
  git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture'])
  const source = { ...measureInputs(workspace).identity, runId: 'run-1' }
  const head = source.headSha
  const lcov = 'TN:\nSF:src/a.ts\nDA:1,1\nend_of_record\n'
  const istanbul = JSON.stringify(istanbulCoverageFromRecords(parseLcov(lcov), { root: workspace }))
  const meta = JSON.stringify({
    lane: 'unit', formatVersion: 1, gateRun: source.runId, exitCode: 0,
    artifact: { head, gitStatus: [], dirty: false },
    istanbul: { files: 1, functions: 0, sha256: sha256(istanbul) },
  })
  const files = {}
  for (const [name, data] of Object.entries({ 'unit.json': meta, 'unit.lcov': lcov, 'istanbul/coverage-final.json': istanbul })) {
    await writeFile(join(unitDir, 'coverage', name), data)
    files[name] = { size: Buffer.byteLength(data), sha256: sha256(data) }
  }
  const coverageExport = { githubRunId: '4242', source, files }
  await writeFile(join(unitDir, '.dsh-cowork', 'gates', 'run-1.json'), JSON.stringify({
    mode: 'unit', runId: source.runId, summary: { verdict: 'passed' },
    identity: { headSha: head, baseSha: base, diffSha256: diff, porcelain: [] },
    gates: [{ id: 'test-unit', state: 'passed', exitCode: 0, coverageExport }],
  }))
  const artifact = join(tmp, 'artifact.json')
  await writeFile(artifact, JSON.stringify({
    resolved: { headSha: head, baseSha: base },
    diff: { sha256: reuse ? diff : 'd'.repeat(64) },
  }))
  const githubEnv = join(tmp, 'github-env')
  const githubOutput = join(tmp, 'github-output')
  await writeFile(githubEnv, '')
  await writeFile(githubOutput, '')
  return { tmp, unitDir, workspace, artifact, githubEnv, githubOutput }
}

test('heavy unit coverage copies a matching artifact and records the CI source', async () => {
  const fixture = await unitFixture()
  try {
    const env = { ...process.env, GITHUB_ENV: fixture.githubEnv, GITHUB_OUTPUT: fixture.githubOutput, GITHUB_RUN_ID: '4242' }
    const result = spawnSync(process.execPath, [
      scripts.unit,
      '--unit-dir', fixture.unitDir,
      '--artifact', fixture.artifact,
      '--github-output',
    ], { cwd: fixture.workspace, env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /reused unit coverage from run 4242/)
    assert.match(await readFile(fixture.githubOutput, 'utf8'), /^reuse=true$/m)
    const outputEnv = await readFile(fixture.githubEnv, 'utf8')
    const handoff = {
      ...env,
      HEAVY_UNIT_COVERAGE_SOURCE: 'ci-run',
      DSH_COVERAGE_HANDOFF: outputEnv.match(/^DSH_COVERAGE_HANDOFF=(.+)$/mu)[1],
      DSH_COVERAGE_HANDOFF_SHA256: outputEnv.match(/^DSH_COVERAGE_HANDOFF_SHA256=(.+)$/mu)[1],
    }
    const ref = readHandoff(fixture.workspace, handoff)
    const imported = readCoverage(fixture.workspace, ref)
    assert.equal(imported.manifest.source.runId, 'run-1')
    assert.throws(() => readHandoff(fixture.workspace, { ...handoff, GITHUB_RUN_ID: '4343' }), /handoff mismatch/)
    const ledger = join(imported.dir, 'unit-ledger.json')
    const saved = await readFile(ledger)
    await writeFile(ledger, '{}')
    assert.throws(() => readHandoff(fixture.workspace, handoff), /proof changed/)
    await writeFile(ledger, saved)
    const key = handoff.DSH_COVERAGE_HANDOFF
    const receipt = join(fixture.workspace, '.dsh-cowork/gates/coverage-index', key + '.json')
    const original = await readFile(receipt)
    await writeFile(receipt, JSON.stringify({ ...JSON.parse(original), key: 'different-handoff' }))
    assert.throws(() => readHandoff(fixture.workspace, handoff), /handoff mismatch/)
    await writeFile(receipt, original)
    await writeFile(join(imported.dir, 'unit.json'), '{}')
    assert.throws(() => readHandoff(fixture.workspace, handoff), /file mismatch/)
    assert.match(outputEnv, /^HEAVY_UNIT_COVERAGE_SOURCE=ci-run$/m)
    assert.match(outputEnv, /^HEAVY_UNIT_COVERAGE_RUN_ID=4242$/m)
    assert.match(outputEnv, /^HEAVY_UNIT_COVERAGE_REASON=CI unit coverage identity matches this merge commit$/m)
    assert.equal(await readFile(join(fixture.workspace, 'coverage', 'unit.lcov'), 'utf8'), await readFile(join(fixture.unitDir, 'coverage', 'unit.lcov'), 'utf8'))
    assert.equal(await readFile(join(fixture.workspace, 'coverage', 'unit.json'), 'utf8'), await readFile(join(fixture.unitDir, 'coverage', 'unit.json'), 'utf8'))
    assert.equal(await readFile(join(fixture.workspace, 'coverage', 'istanbul', 'coverage-final.json'), 'utf8'), await readFile(join(fixture.unitDir, 'coverage', 'istanbul', 'coverage-final.json'), 'utf8'))
  } finally {
    await rm(fixture.tmp, { recursive: true, force: true })
  }
})

test('a new unit ledger during import invalidates the whole selection', async t => {
  const fixture = await unitFixture()
  t.after(() => rm(fixture.tmp, { recursive: true, force: true }))
  const gates = join(fixture.unitDir, '.dsh-cowork/gates')
  const competing = JSON.parse(await readFile(join(gates, 'run-1.json')))
  competing.identity.baseSha = 'f'.repeat(40)
  const env = { ...process.env, GITHUB_ENV: fixture.githubEnv, GITHUB_RUN_ID: '4242' }
  const rename = fs.renameSync
  let inserted = false
  fs.renameSync = (from, to) => {
    rename(from, to)
    if (to.endsWith('/manifest.json') && !inserted) {
      inserted = true
      writeFileSync(join(gates, 'zzz.json'), JSON.stringify(competing))
    }
  }
  syncBuiltinESMExports()
  let result
  try {
    result = reuseUnitCoverage({ ...fixture, artifactPath: fixture.artifact, env })
  } finally {
    fs.renameSync = rename
    syncBuiltinESMExports()
  }
  assert.equal(inserted, true)
  assert.equal(result.reuse, false)
  assert.match(result.reason, /ledger selection changed/u)
  assert.deepEqual(result.copied, [])
  assert.doesNotMatch(await readFile(fixture.githubEnv, 'utf8'), /ci-run|HANDOFF_SHA256/u)
  assert.equal(existsSync(join(fixture.workspace, 'coverage')), false)
})

test('heavy unit coverage rejects an otherwise valid ledger under a different filename', async t => {
  const fixture = await unitFixture()
  t.after(() => rm(fixture.tmp, { recursive: true, force: true }))
  const gates = join(fixture.unitDir, '.dsh-cowork/gates')
  const original = join(gates, 'run-1.json')
  await writeFile(join(gates, 'zzz.json'), await readFile(original))
  await rm(original)
  const env = { ...process.env, GITHUB_ENV: fixture.githubEnv, GITHUB_OUTPUT: fixture.githubOutput, GITHUB_RUN_ID: '4242' }
  const result = spawnSync(process.execPath, [
    scripts.unit, '--unit-dir', fixture.unitDir, '--artifact', fixture.artifact, '--github-output',
  ], { cwd: fixture.workspace, env, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(await readFile(fixture.githubOutput, 'utf8'), /^reuse=false$/mu)
  assert.equal(existsSync(join(fixture.workspace, 'coverage')), false)
})

test('heavy unit coverage requests the local lane when the identity or ledger does not match', async () => {
  const mismatch = await unitFixture({ reuse: false })
  try {
    const env = { ...process.env, GITHUB_ENV: mismatch.githubEnv, GITHUB_OUTPUT: mismatch.githubOutput, GITHUB_RUN_ID: '4242' }
    const result = spawnSync(process.execPath, [
      scripts.unit,
      '--unit-dir', mismatch.unitDir,
      '--artifact', mismatch.artifact,
      '--github-output',
    ], { cwd: mismatch.workspace, env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /::warning::unit coverage cannot be reused: .*diff SHA-256 does not match/)
    assert.match(await readFile(mismatch.githubOutput, 'utf8'), /^reuse=false$/m)
    assert.match(await readFile(mismatch.githubEnv, 'utf8'), /^HEAVY_UNIT_COVERAGE_SOURCE=local$/m)
    assert.equal(existsSync(join(mismatch.workspace, 'coverage')), false, 'a rejected artifact must not be copied in')
  } finally {
    await rm(mismatch.tmp, { recursive: true, force: true })
  }

  const missingLedger = await unitFixture()
  try {
    await rm(join(missingLedger.unitDir, '.dsh-cowork'), { recursive: true, force: true })
    const env = { ...process.env, GITHUB_ENV: missingLedger.githubEnv, GITHUB_OUTPUT: missingLedger.githubOutput, GITHUB_RUN_ID: '4242' }
    const result = spawnSync(process.execPath, [
      scripts.unit,
      '--unit-dir', missingLedger.unitDir,
      '--artifact', missingLedger.artifact,
      '--github-output',
    ], { cwd: missingLedger.workspace, env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /the unit job published no unit ledger/)
    assert.match(await readFile(missingLedger.githubEnv, 'utf8'), /^HEAVY_UNIT_COVERAGE_SOURCE=local$/m)
  } finally {
    await rm(missingLedger.tmp, { recursive: true, force: true })
  }
})

test('heavy prepare API validates the Node version and writes runner defaults', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'cowork-heavy-prepare-unit-'))
  try {
    const workspace = join(tmp, 'workspace')
    const home = join(tmp, 'home')
    await mkdir(workspace)
    await mkdir(home)
    await writeFile(join(workspace, '.node-version'), `${process.version.slice(1)}\n`)
    const githubEnv = join(tmp, 'github-env')
    const commandsFile = join(tmp, 'commands.jsonl')
    await writeFile(githubEnv, '')
    const dsh = fakeDsh(tmp)
    const env = { ...process.env, HOME: home, GITHUB_ENV: githubEnv, HEAVY_COMMANDS_FILE: commandsFile, DSH_BIN_PATH: dsh }
    const prepared = prepareRunner({ cwd: workspace, env, nodeVersion: process.version })
    assert.equal(prepared.cacheDir, join(home, '.cache', 'dsh-cowork', 'npm'))
    assert.equal(prepared.dsh.value, dsh)
    assert.deepEqual(prepared.dsh.source, 'repository variable DSH_BIN_PATH')
    const envLines = await readFile(githubEnv, 'utf8')
    assert.match(envLines, /^npm_config_cache=.*\.cache\/dsh-cowork\/npm$/m)
    assert.match(envLines, new RegExp(`^DSH_BIN_PATH=${dsh.replaceAll('/', '\\/')}$`, 'm'))
    assert.match(envLines, new RegExp(`^DSH_BIN_LATEST=${dsh.replaceAll('/', '\\/')}$`, 'm'))
    assert.match(envLines, new RegExp(`^DSH_BIN=${dsh.replaceAll('/', '\\/')}$`, 'm'))
    assert.equal(await readFile(commandsFile, 'utf8'), '')
    assert.match(await readFile(join(home, '.gitconfig'), 'utf8'), /defaultBranch = main/)
    assert.throws(
      () => prepareRunner({ cwd: workspace, env, nodeVersion: 'v0.0.0' }),
      /runner Node v0\.0\.0 does not match \.node-version/,
    )
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('heavy visual baselines API mirrors the directory and rejects a missing source', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'cowork-heavy-visual-unit-'))
  try {
    const localRepo = join(tmp, 'local')
    const workspace = join(tmp, 'workspace')
    const source = join(localRepo, 'tests', 'visual', '__screenshots__')
    const destination = join(workspace, 'tests', 'visual', '__screenshots__')
    await mkdir(source, { recursive: true })
    await writeFile(join(source, 'a.png'), 'new\n')
    assert.deepEqual(prepareVisualBaselines({ workspace, localRepo }), { source, destination })
    assert.equal(await readFile(join(destination, 'a.png'), 'utf8'), 'new\n')
    assert.throws(
      () => prepareVisualBaselines({ workspace, localRepo: join(tmp, 'absent') }),
      /visual baselines are missing; run npm run dev:visual-update/,
    )
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('heavy unit coverage API finds the newest unit ledger and applies the reuse decision', async () => {
  const fixture = await unitFixture()
  try {
    const gates = join(fixture.unitDir, '.dsh-cowork', 'gates')
    await writeFile(join(gates, 'run-0.json'), JSON.stringify({ mode: 'unit', identity: {}, gates: [] }))
    await writeFile(join(gates, 'run-2.json'), '{not json')
    await writeFile(join(gates, 'run-3.json'), JSON.stringify({ mode: 'heavy' }))
    assert.equal(findUnitLedger(fixture.unitDir), join(gates, 'run-1.json'))
    for (const name of ['run-0.json', 'run-2.json', 'run-3.json']) await rm(join(gates, name))
    const env = { ...process.env, GITHUB_ENV: fixture.githubEnv, GITHUB_RUN_ID: '4242' }
    const outcome = reuseUnitCoverage({
      unitDir: fixture.unitDir,
      artifactPath: fixture.artifact,
      workspace: fixture.workspace,
      env,
    })
    assert.equal(outcome.reuse, true)
    assert.deepEqual(outcome.copied, [
      'coverage/unit.lcov',
      'coverage/unit.json',
      'coverage/istanbul/coverage-final.json',
    ])
    assert.match(await readFile(fixture.githubEnv, 'utf8'), /^HEAVY_UNIT_COVERAGE_SOURCE=ci-run$/m)
    assert.throws(
      () => reuseUnitCoverage({
        unitDir: fixture.unitDir,
        artifactPath: fixture.artifact,
        workspace: fixture.workspace,
        env: { ...env, GITHUB_RUN_ID: 'not-a-run-id' },
      }),
      /GITHUB_RUN_ID is not a run id/,
    )
  } finally {
    await rm(fixture.tmp, { recursive: true, force: true })
  }

  const missing = await unitFixture()
  try {
    await rm(join(missing.unitDir, '.dsh-cowork'), { recursive: true, force: true })
    assert.equal(findUnitLedger(missing.unitDir), null)
    const outcome = reuseUnitCoverage({
      unitDir: missing.unitDir,
      artifactPath: missing.artifact,
      workspace: missing.workspace,
      env: { ...process.env, GITHUB_ENV: missing.githubEnv, GITHUB_RUN_ID: '4242' },
    })
    assert.equal(outcome.reuse, false)
    assert.match(outcome.reason, /the unit job published no unit ledger/)
    assert.match(await readFile(missing.githubEnv, 'utf8'), /^HEAVY_UNIT_COVERAGE_SOURCE=local$/m)
    assert.equal(existsSync(join(missing.workspace, 'coverage')), false)
  } finally {
    await rm(missing.tmp, { recursive: true, force: true })
  }
})

test('heavy unit coverage CLI rejects missing required flags', () => {
  const missingUnit = spawnSync(process.execPath, [scripts.unit, '--artifact', 'artifact.json'], { encoding: 'utf8' })
  assert.equal(missingUnit.status, 1)
  assert.match(missingUnit.stderr, /missing required --unit-dir <dir>/)
  const missingArtifact = spawnSync(process.execPath, [scripts.unit, '--unit-dir', 'unit'], { encoding: 'utf8' })
  assert.equal(missingArtifact.status, 1)
  assert.match(missingArtifact.stderr, /missing required --artifact <json>/)
})


test('visual baseline summary hashes sorted file names and contents and rejects a missing directory', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'cowork-visual-summary-'))
  try {
    const directory = join(tmp, 'baselines')
    await mkdir(join(directory, 'nested'), { recursive: true })
    await writeFile(join(directory, 'b.png'), 'second')
    await writeFile(join(directory, 'a.png'), 'first')
    await writeFile(join(directory, 'nested', 'c.png'), 'third')
    const summary = summarizeVisualBaselines(directory)
    assert.equal(summary.count, 3)
    assert.match(summary.hash, /^[0-9a-f]{64}$/u)
    assert.deepEqual(summarizeVisualBaselines(directory), summary, 're-reading the same files is stable')
    await writeFile(join(directory, 'a.png'), 'changed')
    assert.notEqual(summarizeVisualBaselines(directory).hash, summary.hash, 'content changes the total hash')
    assert.throws(() => summarizeVisualBaselines(join(tmp, 'missing')), /visual baselines are missing/u)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('heavy entry points run from a dependency-free checkout before npm ci', async () => {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'cowork-heavy-no-modules-')))
  try {
    for (const name of ['scripts', 'tools', 'package.json']) cpSync(join(root, name), join(tmp, name), { recursive: true })
    await writeFile(join(tmp, '.node-version'), `${process.version.slice(1)}\n`)
    const home = join(tmp, 'home')
    await mkdir(home)
    const githubEnv = join(tmp, 'github-env')
    const commandsFile = join(tmp, 'commands.jsonl')
    const summary = join(tmp, 'summary.md')
    await writeFile(githubEnv, '')
    await writeFile(commandsFile, '')
    const dsh = fakeDsh(tmp)
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      DSH_BIN_PATH: dsh,
      GITHUB_ENV: githubEnv,
      GITHUB_STEP_SUMMARY: summary,
      HEAVY_COMMANDS_FILE: commandsFile,
    }
    assert.equal(existsSync(join(tmp, 'node_modules')), false)
    const run = (script, args = []) => spawnSync(process.execPath, [join(tmp, script), ...args], {
      cwd: tmp,
      env,
      encoding: 'utf8',
    })
    const prepare = run('scripts/ci/heavy-prepare.mjs')
    assert.equal(prepare.status, 0, prepare.stderr)
    const requireVars = run('scripts/ci/heavy-nightly.mjs', ['require-vars'])
    assert.equal(requireVars.status, 0, requireVars.stderr)
    const writeSummary = run('scripts/ci/heavy-nightly.mjs', ['write-summary'])
    assert.equal(writeSummary.status, 0, writeSummary.stderr)
    assert.match(await readFile(summary, 'utf8'), /^## Run the heavy nightly checks$/m)
    const publish = run('scripts/ci/publish-heavy.mjs')
    assert.notEqual(publish.status, 0)
    assert.match(publish.stderr, /publish-heavy: GH_TOKEN is not set/u)
    assert.doesNotMatch(`${prepare.stderr}${requireVars.stderr}${writeSummary.stderr}${publish.stderr}`, /ERR_MODULE_NOT_FOUND|Cannot find package/u)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('heavy environment metadata reports unknown fields with their reason', () => {
  const environment = collectHeavyEnvironment({
    environment: { RUNNER_NAME: 'mac-mini' },
    workspace: '/workspace',
    nodeVersion: 'v22.21.1',
    readDsh: () => '0.8.0',
    readPlaywright: () => { throw new Error('playwright package is missing') },
    readVisual: () => '2 files; sha256 abcdef',
  })
  assert.deepEqual(environment.runner, { value: 'mac-mini', reason: null })
  assert.equal(environment.playwright.value, null)
  assert.equal(environment.playwright.reason, 'playwright package is missing')
  assert.equal(environmentInputs(environment).find((row) => row.label === 'Playwright').value, `${UNKNOWN_VALUE}（playwright package is missing）`)
  const missingRunner = collectHeavyEnvironment({
    environment: {},
    nodeVersion: '',
    readDsh: () => '',
    readPlaywright: () => '',
    readVisual: () => '',
  })
  for (const item of Object.values(missingRunner)) assert.equal(item.value, null)
  const rows = environmentInputs(missingRunner)
  assert.equal(rows.length, 6)
  assert.ok(rows.every((row) => row.value.startsWith(`${UNKNOWN_VALUE}（`)))
  assert.equal(environmentInputs(null).every((row) => row.value.includes('environment metadata was not collected')), true)
})
