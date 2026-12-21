import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const scripts = {
  checkout: resolve(root, 'scripts/ci/heavy-checkout.mjs'),
  prepare: resolve(root, 'scripts/ci/heavy-prepare.mjs'),
  visual: resolve(root, 'scripts/ci/heavy-visual-baselines.mjs'),
  unit: resolve(root, 'scripts/ci/heavy-unit-coverage.mjs'),
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout
}

async function checkoutFixture() {
  const tmp = await mkdtemp(join(tmpdir(), 'cowork-heavy-checkout-'))
  const origin = join(tmp, 'origin.git')
  git(tmp, ['init', '-q', '--bare', origin])
  git(origin, ['config', 'uploadpack.allowAnySHA1InWant', 'true'])
  const dev = join(tmp, 'dev')
  git(tmp, ['init', '-q', '-b', 'main', dev])
  git(dev, ['config', 'user.name', 'test'])
  git(dev, ['config', 'user.email', 'test@example.com'])
  git(dev, ['config', 'gc.auto', '0'])
  git(dev, ['config', 'maintenance.auto', 'false'])
  await writeFile(join(dev, 'a.txt'), 'base\n')
  git(dev, ['add', '.'])
  git(dev, ['commit', '-qm', 'base'])
  git(dev, ['remote', 'add', 'origin', origin])
  git(dev, ['push', '-q', 'origin', 'main'])
  const local = join(tmp, 'local')
  git(tmp, ['clone', '-q', origin, local])
  git(local, ['checkout', '-q', 'main'])
  git(dev, ['checkout', '-qb', 'agent/pr-head'])
  await writeFile(join(dev, 'b.txt'), 'pr\n')
  git(dev, ['add', '.'])
  git(dev, ['commit', '-qm', 'pr'])
  const head = git(dev, ['rev-parse', 'HEAD']).trim()
  git(dev, ['push', '-q', 'origin', 'agent/pr-head'])
  const missing = spawnSync('git', ['cat-file', '-e', `${head}^{commit}`], { cwd: local })
  assert.notEqual(missing.status, 0, 'the fixture local checkout must not carry the PR commit')
  return { tmp, origin, local, head }
}

test('heavy checkout replaces the workspace and fetches a merge commit only on origin', async () => {
  const fixture = await checkoutFixture()
  try {
    const workspace = join(fixture.tmp, 'workspace')
    await mkdir(workspace)
    await writeFile(join(workspace, 'leftover.txt'), 'old\n')
    const env = {
      ...process.env,
      GITHUB_WORKSPACE: workspace,
      LOCAL_REPO: fixture.local,
      MERGE_REF: fixture.head,
      SOURCE_TOKEN: 'test-token',
      SOURCE_URL: fixture.origin,
      GITHUB_REPOSITORY: 'owner/repo',
    }
    const result = spawnSync(process.execPath, [scripts.checkout], { cwd: workspace, env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(git(workspace, ['rev-parse', 'HEAD']).trim(), fixture.head)
    assert.equal(existsSync(join(workspace, 'leftover.txt')), false, 'stale workspace files must be removed')
    assert.equal(await readFile(join(workspace, 'b.txt'), 'utf8'), 'pr\n')
  } finally {
    await rm(fixture.tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('heavy checkout refuses a missing local repository', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'cowork-heavy-checkout-missing-'))
  try {
    const workspace = join(tmp, 'workspace')
    await mkdir(workspace)
    const result = spawnSync(process.execPath, [scripts.checkout], {
      cwd: workspace,
      env: {
        ...process.env,
        GITHUB_WORKSPACE: workspace,
        LOCAL_REPO: join(tmp, 'absent'),
        MERGE_REF: 'f'.repeat(40),
        SOURCE_TOKEN: 'token',
        GITHUB_REPOSITORY: 'owner/repo',
      },
      encoding: 'utf8',
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /local repository not found/)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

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
    const env = { ...process.env, HOME: home, GITHUB_ENV: githubEnv, HEAVY_COMMANDS_FILE: commandsFile }
    const result = spawnSync(process.execPath, [scripts.prepare], { cwd: workspace, env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.match(await readFile(githubEnv, 'utf8'), new RegExp(`^npm_config_cache=${home.replaceAll('/', '\\/')}\\/\\.cache\\/dsh-cowork\\/npm$`, 'm'))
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
    assert.match(missing.stderr, /visual baselines are missing; run npm run test:visual:update/)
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
  await writeFile(join(unitDir, '.dsh-cowork', 'gates', 'run-1.json'), JSON.stringify({
    mode: 'unit',
    identity: { headSha: head, baseSha: base, diffSha256: diff, porcelain: [] },
    gates: [{ id: 'unit-coverage', state: 'passed' }],
  }))
  await writeFile(join(unitDir, 'coverage', 'unit.lcov'), 'TN:\n')
  await writeFile(join(unitDir, 'coverage', 'unit.json'), '{}\n')
  await writeFile(join(unitDir, 'coverage', 'istanbul', 'coverage-final.json'), '{}\n')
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
    assert.match(outputEnv, /^HEAVY_UNIT_COVERAGE_SOURCE=ci-run$/m)
    assert.match(outputEnv, /^HEAVY_UNIT_COVERAGE_RUN_ID=4242$/m)
    assert.match(outputEnv, /^HEAVY_UNIT_COVERAGE_REASON=CI unit coverage identity matches this merge commit$/m)
    assert.equal(await readFile(join(fixture.workspace, 'coverage', 'unit.lcov'), 'utf8'), 'TN:\n')
    assert.equal(await readFile(join(fixture.workspace, 'coverage', 'unit.json'), 'utf8'), '{}\n')
    assert.equal(await readFile(join(fixture.workspace, 'coverage', 'istanbul', 'coverage-final.json'), 'utf8'), '{}\n')
  } finally {
    await rm(fixture.tmp, { recursive: true, force: true })
  }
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
