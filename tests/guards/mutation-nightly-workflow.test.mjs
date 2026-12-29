import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

/**
 * Guards for the two-machine mutation nightly workflow and the heavy-nightly
 * schedule. The workflow runs repository code on the maintainer's two machines,
 * so its trigger set, job placement, permissions, script-only YAML, summaries,
 * and the single writer of the baseline branch are security and correctness
 * contracts, not style. Behavior of each script command lives in
 * mutation-nightly-script.test.mjs and nightly-common.test.mjs.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const read = (rel) => readFileSync(resolve(root, rel), 'utf8')
const workflow = read('.github/workflows/mutation-nightly.yml')
const STEP_PREFIX = /^(?:Checkout |Prepare |Set up |Install |Download |Run .+ mode$|Upload |Require )/u
const SCRIPT_CALL = /(?:^|[;&|]\s*|\s)(?:node\s+(?:--[^\s]+\s+)*(?:"?\$script"?(?=$|[\s;&|])|["']?(?:\.\/)?scripts\/[^\s"';|]+)|bash\s+["']?(?:\.\/)?scripts\/[^\s"';|]+|npm\s+run\b)/mu

/** The lines of one top-level job block. */
function jobBlock(source, job) {
  const lines = source.split('\n')
  const start = lines.findIndex((line) => line === `  ${job}:`)
  assert.notEqual(start, -1, `workflow has no ${job} job`)
  const end = lines.findIndex((line, index) => index > start && /^ {2}[a-z-]+:$/u.test(line))
  return lines.slice(start, end === -1 ? lines.length : end).join('\n')
}

/** Every top-level job block in one workflow file. */
function allJobs(source) {
  const lines = source.split('\n')
  const jobsAt = lines.indexOf('jobs:')
  assert.notEqual(jobsAt, -1, 'workflow has no jobs block')
  const starts = []
  for (let index = jobsAt + 1; index < lines.length; index += 1) {
    const match = /^  ([a-z][a-z0-9-]*):$/u.exec(lines[index])
    if (match !== null) starts.push({ id: match[1], line: index })
  }
  return starts.map((entry, index) => {
    const end = index + 1 < starts.length ? starts[index + 1].line : lines.length
    return { id: entry.id, block: lines.slice(entry.line, end).join('\n') }
  })
}

/** One named step block, or the empty string when absent. */
function stepBlock(source, name) {
  const lines = source.split('\n')
  const start = lines.findIndex((line) => line === `      - name: ${name}`)
  if (start === -1) return ''
  const end = lines.findIndex((line, index) => index > start && line.startsWith('      - name:'))
  return lines.slice(start, end === -1 ? undefined : end).join('\n')
}

/** The run scalar of one step: a single line or a literal block. */
function stepRun(step) {
  const lines = step.split('\n')
  const single = lines.find((line) => /^        run: (?!\|$)/.test(line))
  if (single !== undefined) return single.replace(/^        run: /u, '')
  const at = lines.findIndex((line) => line === '        run: |')
  if (at === -1) return ''
  const body = []
  for (let index = at + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line === '') continue
    if (!line.startsWith('          ')) break
    body.push(line.slice(10))
  }
  return body.join('\n')
}

/** All steps of one job block with their name, run script, and uses entry. */
function stepsOf(jobText) {
  const lines = jobText.split('\n')
  const steps = []
  let current = null
  for (const line of lines) {
    const start = /^      - (?:name|uses):/u.exec(line)
    if (start !== null) {
      if (current !== null) steps.push(current)
      current = { lines: [line], name: '' }
      continue
    }
    if (current !== null) current.lines.push(line)
  }
  if (current !== null) steps.push(current)
  return steps.map((step) => {
    const block = step.lines.join('\n')
    const id = /^        id: (.+)$/mu.exec(block)?.[1]?.trim() ?? ''
    const name = /^      - name: (.+)$/mu.exec(block)?.[1]?.trim() ?? ''
    const uses = /^(?:      - |        )uses: (.+)$/mu.exec(block)?.[1]?.split(/\s+/u)[0] ?? ''
    return { id, name: name === '' ? uses : name, run: stepRun(block), uses }
  })
}

/** Inline bootstrap steps allowed to populate the workspace before scripts run. */
const BOOTSTRAP_STEP_IDS = new Set(['bootstrap'])
const BOOTSTRAP_STEP_NAMES = new Set(['Checkout main', 'Checkout merge commit', 'Checkout run scripts'])

/** Whether a bootstrap step actually materializes the repository's scripts directory. */
function extractsScripts(run) {
  const archive = /\bgit\b[^\n]*\barchive\b/u.test(run) && /\bscripts\b/u.test(run) && /\btar\b[^\n]*-[A-Za-z]*x[A-Za-z]*/u.test(run)
  const checkout = /\bgit\s+clone\b/u.test(run) && /\bgit\s+checkout\s+--detach\b/u.test(run)
  return archive || checkout
}

/** Whether one step puts repository code into the job workspace. */
function providesWorkspaceCode(step) {
  if (step.uses.startsWith('actions/checkout@')) return true
  if (!BOOTSTRAP_STEP_IDS.has(step.id) && !BOOTSTRAP_STEP_NAMES.has(step.name)) return false
  return extractsScripts(step.run)
}

/** Assert no job invokes a repository script before its workspace has code. */
function assertNoScriptBeforeWorkspace(source) {
  for (const { id, block } of allJobs(source)) {
    let ready = false
    for (const step of stepsOf(block)) {
      if (!ready && SCRIPT_CALL.test(step.run)) {
        throw new Error(`job ${id} step "${step.name}" calls a repository script before workspace code exists`)
      }
      if (!ready && providesWorkspaceCode(step)) ready = true
    }
  }
}

/** The lines of the `on:` block. */
function triggerBlock(source) {
  const lines = source.split('\n')
  const start = lines.indexOf('on:')
  assert.notEqual(start, -1, 'workflow has no on: block')
  const end = lines.findIndex((line, index) => index > start && /^[a-z]+:$/u.test(line))
  return lines.slice(start, end === -1 ? lines.length : end).join('\n')
}

/** Step names in workflow order. */
function stepNames(source) {
  return [...source.matchAll(/^      - name: (.+)$/gmu)].map((match) => match[1].trim())
}

/** Assert one ordered subsequence of step names. */
function assertOrder(names, expected) {
  const indices = expected.map((name) => {
    const index = names.indexOf(name)
    assert.notEqual(index, -1, `workflow has no step: ${name}`)
    return index
  })
  assert.deepEqual([...indices].sort((left, right) => left - right), indices, `step order is not ${expected.join(' -> ')}`)
}

/** Parse one UTC cron `M H * * *` into minutes after midnight. */
function cronMinutes(expression) {
  const match = /^(\d{1,2}) (\d{1,2}) \* \* \*$/u.exec(expression.trim())
  assert.notEqual(match, null, `not a daily UTC cron: ${expression}`)
  return Number(match[2]) * 60 + Number(match[1])
}

test('the mutation nightly is triggered only by schedule and workflow_dispatch', () => {
  const triggers = triggerBlock(workflow)
  assert.match(triggers, /^  schedule:$/mu)
  assert.match(triggers, /- cron: '5 10 \* \* \*'/u)
  assert.match(triggers, /^  workflow_dispatch:$/mu)
  for (const forbidden of ['pull_request', 'pull_request_target', 'workflow_run', 'push:', 'repository_dispatch']) {
    assert.ok(!triggers.includes(forbidden), `a self-hosted workflow must not react to ${forbidden}`)
  }
  assert.ok(!/^\s+- uses:/mu.test(workflow), 'the runner clones with git; no action download runs on the self-hosted machines')
})

test('no workflow job calls repository scripts before its workspace has code', () => {
  const workflowDir = resolve(root, '.github/workflows')
  for (const file of readdirSync(workflowDir).filter((name) => name.endsWith('.yml'))) {
    assertNoScriptBeforeWorkspace(readFileSync(join(workflowDir, file), 'utf8'))
  }
  const anchor = '      - name: Checkout run scripts\n'
  const beforeSingle = workflow.replace(anchor, `      - name: Prepare early paths\n        run: node scripts/ci/mutation-nightly.mjs resolve-paths\n\n${anchor}`)
  assert.throws(
    () => assertNoScriptBeforeWorkspace(beforeSingle),
    /calls a repository script before workspace code/u,
    'a single-line script call before bootstrap must turn the guard red',
  )
  const beforeMultiline = workflow.replace(anchor, `      - name: Prepare early plan\n        run: |\n          npm run test:mutation -- plan\n\n${anchor}`)
  assert.throws(
    () => assertNoScriptBeforeWorkspace(beforeMultiline),
    /calls a repository script before workspace code/u,
    'a multi-line script call before bootstrap must turn the guard red',
  )
  for (const [label, command] of [
    ['quoted script variable', 'node "$script" summarize-plan'],
    ['relative scripts path', 'node ./scripts/ci/mutation-nightly.mjs resolve-paths'],
    ['quoted scripts path', 'node "scripts/ci/mutation-nightly.mjs" resolve-paths'],
    ['bash scripts path', 'bash scripts/ci/mutation-nightly.mjs summarize-plan'],
  ]) {
    const early = workflow.replace(anchor, `      - name: Prepare early ${label}\n        run: ${command}\n\n${anchor}`)
    assert.throws(
      () => assertNoScriptBeforeWorkspace(early),
      /calls a repository script before workspace code/u,
      `${label} before bootstrap must turn the guard red`,
    )
  }
  const unlistedBootstrap = workflow.replace('      - name: Checkout run scripts\n        id: bootstrap\n', '      - name: Prepare scripts\n        id: prepare_scripts\n')
  assert.throws(
    () => assertNoScriptBeforeWorkspace(unlistedBootstrap),
    /calls a repository script before workspace code/u,
    'a bootstrap step outside the whitelist must turn the guard red',
  )
  const bootstrapWithoutScripts = workflow.replace('          git -C "$source" archive "$GITHUB_SHA" scripts tools .github/workflows | tar -x -C "$workspace"', '          git -C "$source" archive "$GITHUB_SHA" docs | tar -x -C "$workspace"')
  assert.throws(
    () => assertNoScriptBeforeWorkspace(bootstrapWithoutScripts),
    /calls a repository script before workspace code/u,
    'a bootstrap that does not extract scripts/ must turn the guard red',
  )
})

test('the mutation bootstrap rejects option-like or control-character dispatch inputs', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cowork-mutation-inputs-'))
  try {
    const workspace = join(tmp, 'workspace')
    mkdirSync(workspace)
    mkdirSync(join(tmp, 'home'))
    const env = {
      HOME: join(tmp, 'home'),
      GITHUB_WORKSPACE: workspace,
      GITHUB_SHA: 'a'.repeat(40),
      LOCAL_REPO: '',
      PEER_HOST: 'macbook',
    }
    for (const [label, overrides, pattern] of [
      ['peer_host dash', { PEER_HOST: '-oProxyCommand=evil' }, /must not start with '-/u],
      ['peer_host control', { PEER_HOST: 'mac\nbook' }, /must not contain control characters/u],
      ['repo_path dash', { LOCAL_REPO: '-C' }, /must not start with '-/u],
      ['repo_path control', { LOCAL_REPO: 'repo\tpath' }, /must not contain control characters/u],
    ]) {
      const result = runStep(workflow, jobBlock(workflow, 'plan'), 'Checkout run scripts', { ...env, ...overrides }, workspace)
      assert.notEqual(result.status, 0, `${label} must be rejected`)
      assert.match(`${result.stdout}${result.stderr}`, pattern, label)
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('the mutation bootstrap reports the last fetch stderr line when the commit stays missing', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cowork-mutation-fetch-error-'))
  try {
    const repo = join(tmp, 'repo')
    const workspace = join(tmp, 'workspace')
    const home = join(tmp, 'home')
    mkdirSync(repo)
    mkdirSync(workspace)
    mkdirSync(home)
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' }
    const git = (args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: gitEnv })
    assert.equal(git(['init', '-q', '-b', 'main']).status, 0)
    assert.equal(git(['remote', 'add', 'origin', join(tmp, 'missing-origin')]).status, 0)
    const result = runStep(workflow, jobBlock(workflow, 'plan'), 'Checkout run scripts', {
      HOME: home,
      GITHUB_WORKSPACE: workspace,
      GITHUB_SHA: 'a'.repeat(40),
      LOCAL_REPO: repo,
      PEER_HOST: 'macbook',
    }, workspace)
    assert.notEqual(result.status, 0)
    const output = `${result.stdout}${result.stderr}`
    assert.match(output, /last fetch error: .+; cannot start the job/u)
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('the mutation bootstrap redacts credentials from a fetch error before annotating it', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cowork-mutation-fetch-redact-'))
  try {
    const repo = join(tmp, 'repo')
    const workspace = join(tmp, 'workspace')
    const home = join(tmp, 'home')
    mkdirSync(repo)
    mkdirSync(workspace)
    mkdirSync(home)
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' }
    const git = (args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: gitEnv })
    assert.equal(git(['init', '-q', '-b', 'main']).status, 0)
    assert.equal(git(['remote', 'add', 'origin', 'http://secret-token@127.0.0.1:9/repo.git?token=leaked']).status, 0)
    for (const [role, jobName] of [['plan', 'plan'], ['shards', 'shards'], ['collect', 'collect']]) {
      const result = runStep(workflow, jobBlock(workflow, jobName), 'Checkout run scripts', {
        HOME: home,
        GITHUB_WORKSPACE: workspace,
        GITHUB_SHA: 'a'.repeat(40),
        LOCAL_REPO: repo,
        PEER_HOST: 'macbook',
      }, workspace)
      assert.notEqual(result.status, 0, role)
      const output = `${result.stdout}${result.stderr}`
      assert.doesNotMatch(output, /secret-token|leaked/u, `${role} bootstrap leaked credentials: ${output}`)
      assert.match(output, /last fetch error: .*\[redacted\]/u, `${role} bootstrap must redact the fetch error`)
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('the mutation bootstrap copies the run commit scripts from LOCAL_REPO into the workspace', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cowork-mutation-bootstrap-'))
  try {
    const repo = join(tmp, 'repo')
    const workspace = join(tmp, 'workspace')
    const home = join(tmp, 'home')
    mkdirSync(join(repo, 'scripts/ci'), { recursive: true })
    mkdirSync(join(repo, 'tools'), { recursive: true })
    mkdirSync(join(repo, '.github/workflows'), { recursive: true })
    mkdirSync(workspace)
    mkdirSync(home)
    writeFileSync(join(repo, 'scripts/ci/mutation-nightly.mjs'), 'console.log("run commit")\n')
    writeFileSync(join(repo, 'tools/placeholder.txt'), 'tools payload\n')
    writeFileSync(join(repo, '.github/workflows/mutation-nightly.yml'), 'name: placeholder\n')
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' }
    const git = (args) => {
      const result = spawnSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', env: gitEnv })
      assert.equal(result.status, 0, result.stderr)
      return String(result.stdout).trim()
    }
    git(['init', '-q', '-b', 'main'])
    git(['add', '.'])
    git(['commit', '-qm', 'init'])
    const sha = git(['rev-parse', 'HEAD'])
    const result = runStep(workflow, jobBlock(workflow, 'plan'), 'Checkout run scripts', {
      HOME: home,
      GITHUB_WORKSPACE: workspace,
      GITHUB_SHA: sha,
      LOCAL_REPO: repo,
      PEER_HOST: 'macbook',
    }, workspace)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(join(workspace, 'scripts/ci/mutation-nightly.mjs'), 'utf8'), 'console.log("run commit")\n')
    assert.equal(readFileSync(join(workspace, '.github/workflows/mutation-nightly.yml'), 'utf8'), 'name: placeholder\n')
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('every mutation job bootstrap extracts the directories its imported modules need', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cowork-mutation-imports-'))
  try {
    const repo = join(tmp, 'repo')
    mkdirSync(repo)
    cpSync(join(root, 'scripts'), join(repo, 'scripts'), { recursive: true })
    cpSync(join(root, 'tools'), join(repo, 'tools'), { recursive: true })
    cpSync(join(root, '.github/workflows'), join(repo, '.github/workflows'), { recursive: true })
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' }
    const git = (args) => {
      const result = spawnSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', env: gitEnv })
      assert.equal(result.status, 0, result.stderr)
      return String(result.stdout).trim()
    }
    git(['init', '-q', '-b', 'main'])
    git(['add', '.'])
    git(['commit', '-qm', 'run commit'])
    const sha = git(['rev-parse', 'HEAD'])
    for (const job of ['plan', 'shards', 'collect']) {
      const workspace = join(tmp, `workspace-${job}`)
      const home = join(tmp, `home-${job}`)
      mkdirSync(workspace)
      mkdirSync(home)
      const checked = runStep(workflow, jobBlock(workflow, job), 'Checkout run scripts', {
        HOME: home,
        GITHUB_WORKSPACE: workspace,
        GITHUB_SHA: sha,
        LOCAL_REPO: repo,
        PEER_HOST: 'macbook',
      }, workspace)
      assert.equal(checked.status, 0, `${job} bootstrap failed: ${checked.stderr}`)
      assert.deepEqual(readdirSync(workspace).sort(), ['.github', 'scripts', 'tools'], `${job} bootstrap must place only the extracted directories in the workspace`)
      const script = "Promise.all([import('./scripts/ci/mutation-nightly.mjs'), import('./scripts/lanes/mutation-cache.mjs')]).catch((error) => { console.error(error); process.exit(1) })"
      const loaded = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: workspace,
        encoding: 'utf8',
        env: { ...process.env, HOME: home },
      })
      assert.equal(loaded.status, 0, `${job} bootstrap modules must import without node_modules: ${loaded.stderr}`)
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('a real bootstrap workspace records a copy-step failure and named summary', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cowork-mutation-bootstrap-copy-'))
  try {
    const repo = join(tmp, 'repo')
    const workspace = join(tmp, 'workspace')
    const home = join(tmp, 'home')
    mkdirSync(repo)
    cpSync(join(root, 'scripts'), join(repo, 'scripts'), { recursive: true })
    cpSync(join(root, 'tools'), join(repo, 'tools'), { recursive: true })
    cpSync(join(root, '.github/workflows'), join(repo, '.github/workflows'), { recursive: true })
    writeFileSync(join(repo, 'package.json'), '{}\n')
    mkdirSync(workspace)
    mkdirSync(home)
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' }
    const git = (args) => {
      const result = spawnSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', env: gitEnv })
      assert.equal(result.status, 0, result.stderr)
      return String(result.stdout).trim()
    }
    git(['init', '-q', '-b', 'main'])
    git(['add', '.'])
    git(['commit', '-qm', 'run commit'])
    const sha = git(['rev-parse', 'HEAD'])
    const checked = runStep(workflow, jobBlock(workflow, 'shards'), 'Checkout run scripts', {
      HOME: home,
      GITHUB_WORKSPACE: workspace,
      GITHUB_SHA: sha,
      LOCAL_REPO: repo,
      PEER_HOST: 'macbook',
    }, workspace)
    assert.equal(checked.status, 0, checked.stderr)
    assert.equal(existsSync(join(workspace, 'package.json')), false, 'bootstrap must extract only its declared paths, not a full repository')
    const output = join(tmp, 'github-output')
    const summary = join(tmp, 'summary.md')
    writeFileSync(output, '')
    writeFileSync(summary, '')
    const result = spawnSync(process.execPath, ['scripts/ci/mutation-nightly.mjs', 'write-shard-summary'], {
      cwd: workspace,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: home,
        GITHUB_RUN_ID: '31',
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_SHA: sha,
        SHARD: '1',
        SHARDS: '6',
        DEADLINE: '2026-01-02T05:45:00.000Z',
        STEP_OUTCOMES: JSON.stringify({ bootstrap: { outcome: 'success' }, copy: { outcome: 'failure' }, node: { outcome: 'skipped' } }),
      },
    })
    assert.equal(result.status, 0, result.stderr)
    const meta = JSON.parse(readFileSync(join(home, '.cache/dsh-cowork/mutation/nightly/31/meta-1.json'), 'utf8'))
    assert.equal(meta.stage, 'copy')
    assert.match(meta.reason, /copy step failed \(failure\)/u)
    const text = readFileSync(summary, 'utf8')
    assert.match(text, /\| Checkout run scripts \| success \| - \| - \|/u)
    assert.match(text, /\| Checkout staged worktree \| failure \| - \| failure \|/u)
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('permissions start at contents: read and only collect adds write scopes; if uses explicit ==', () => {
  function assertPermissions(source) {
    assert.match(source, /^permissions:\n  contents: read\n\nconcurrency:/m)
    const top = /^permissions:\n(?:  .*\n)+/m.exec(source)?.[0] ?? ''
    assert.equal(top, 'permissions:\n  contents: read\n')
    const collect = jobBlock(source, 'collect')
    assert.match(collect, /^    permissions:\n      contents: write\n      issues: write$/m)
    for (const job of ['plan', 'shards']) assert.doesNotMatch(jobBlock(source, job), /^    permissions:/m)
    assert.equal((source.match(/^      contents: write$/gmu) ?? []).length, 1, 'only collect may write contents')
    assert.doesNotMatch(source, /write-all/)
  }
  assertPermissions(workflow)
  assert.throws(
    () => assertPermissions(workflow.replace('permissions:\n  contents: read\n', 'permissions:\n  contents: read\n  issues: write\n')),
    /issues:|write/u,
    'moving issues: write to the workflow must turn the guard red',
  )
  assert.throws(
    () => assertPermissions(workflow.replace('    permissions:\n      contents: write\n      issues: write', '    permissions:\n      contents: read\n      issues: write')),
    /contents: write/u,
    'dropping contents: write from collect must turn the guard red',
  )
  function assertIfConditions(source) {
    for (const line of source.split('\n')) {
      if (!/^\s+if:/.test(line)) continue
      assert.doesNotMatch(line, /!=/u, `if condition must use explicit ==: ${line.trim()}`)
      assert.doesNotMatch(line, /\b(?:success|failure)\(\)/u, `if condition must compare explicit values: ${line.trim()}`)
    }
  }
  assertIfConditions(workflow)
  assert.throws(
    () => assertIfConditions(workflow.replace("if: steps.run.outcome == 'failure'", "if: steps.run.outcome != 'success'")),
    /explicit ==/u,
    'switching an if to != must turn the guard red',
  )
})

test('plan and collect stay on mac-mini and the shards fan out on both machines', () => {
  function assertPlacement(source) {
    const plan = jobBlock(source, 'plan')
    assert.match(plan, /^    name: Plan the mutation shards$/m)
    assert.match(plan, /runs-on: \[self-hosted, mutation, mutation-hub\]/u)
    assert.match(plan, /^      deadline: \$\{\{ steps\.deadline\.outputs\.deadline \}\}$/m)
    assert.match(plan, /^      peer_plan: \$\{\{ steps\.deliver\.outcome \}\}$/m)
    assert.match(plan, /^      shards_runs_on: \$\{\{ steps\.summarize\.outputs\.shards_runs_on \}\}$/m)
    assert.match(stepBlock(plan, 'Prepare night deadline'), /^        run: node scripts\/ci\/mutation-nightly\.mjs resolve-deadline$/m)
    const shards = jobBlock(source, 'shards')
    assert.match(shards, /^    name: Run mutation shard \$\{\{ matrix\.shard \}\} of 6$/m)
    assert.match(shards, /^    runs-on: \$\{\{ fromJSON\(needs\.plan\.outputs\.shards_runs_on\) \}\}$/m)
    assert.match(shards, /^    needs: plan$/m)
    assert.match(shards, /^      max-parallel: 2$/m)
    const collect = jobBlock(source, 'collect')
    assert.match(collect, /^    name: Collect and publish the mutation results$/m)
    assert.match(collect, /runs-on: \[self-hosted, mutation, mutation-hub\]/u)
    assert.match(collect, /^    if: always\(\)$/m)
    assert.match(collect, /^    needs: \[plan, shards\]$/m)
  }
  assertPlacement(workflow)
  assert.throws(
    () => assertPlacement(workflow.replace('    name: Plan the mutation shards', '    name: Plan the mutation shards now')),
    /name: Plan the mutation shards/u,
  )
  assert.throws(
    () => assertPlacement(workflow.replace('runs-on: ${{ fromJSON(needs.plan.outputs.shards_runs_on) }}', 'runs-on: [self-hosted, mutation]')),
    /fromJSON|shards_runs_on/u,
    'a static two-machine runs-on must turn the guard red',
  )
  assert.throws(
    () => assertPlacement(workflow.replace('    if: always()\n    runs-on: [self-hosted, mutation, mutation-hub]', '    if: success()\n    runs-on: [self-hosted, mutation, mutation-hub]')),
    /if: always/u,
  )
})

test('the matrix splits the sweep into six slices and the shard command stays cold and pinned', () => {
  function assertMatrix(source) {
    const shards = jobBlock(source, 'shards')
    const matrix = /matrix:\n\s+shard: \[([^\]]+)\]/u.exec(shards)
    assert.notEqual(matrix, null, 'the shards job declares a shard matrix')
    assert.deepEqual(matrix[1].split(',').map((value) => value.trim()), ['1', '2', '3', '4', '5', '6'])
    const run = stepBlock(shards, 'Run mutation mode')
    assert.match(run, /^        id: run$/m)
    assert.match(run, /^        continue-on-error: true$/m)
    assert.match(run, /^          GIT_CONFIG_GLOBAL: \/dev\/null$/m, 'baseline tests must not inherit the runner user global git hooks or signing config')
    assert.match(run, /^          PLAN_DELIVERY: \$\{\{ needs\.plan\.outputs\.peer_plan \}\}$/m)
    assert.match(run, /^          RUNNER_NAME: \$\{\{ runner\.name \}\}$/m)
    assert.match(run, /^        run: node scripts\/ci\/mutation-nightly\.mjs shard --shard "\$\{\{ matrix\.shard \}\}" --plan-delivery "\$PLAN_DELIVERY" --deadline "\$\{\{ needs\.plan\.outputs\.deadline \}\}"$/m)
    const require = stepBlock(shards, 'Require shard ledger')
    assert.match(require, /^        id: require$/m)
    assert.match(require, /^        if: steps\.run\.outcome == 'failure'$/m)
    assert.match(require, /^          SHARD_OUTCOME: \$\{\{ steps\.run\.outcome \}\}$/m)
    assert.match(require, /^        run: node scripts\/ci\/mutation-nightly\.mjs require-shard$/m)
  }
  assertMatrix(workflow)
  assert.throws(
    () => assertMatrix(workflow.replace("if: steps.run.outcome == 'failure'", "if: steps.run.outcome == 'success'")),
    /steps\.run\.outcome/u,
    'a crashed shard that no longer fails the job must turn the guard red',
  )
  assert.throws(
    () => assertMatrix(workflow.replace('          GIT_CONFIG_GLOBAL: /dev/null\n', '')),
    /GIT_CONFIG_GLOBAL|baseline tests|git config isolation/u,
    'dropping git config isolation must turn the guard red',
  )
})

test('the run worktree is staged from the local checkout over the LAN, never fetched from GitHub', () => {
  function assertLocalSource(source) {
    assert.ok(source.includes('  LOCAL_REPO: ${{ inputs.repo_path || vars.HEAVY_REPO_PATH }}'), 'the checkout defaults to the HEAVY_REPO_PATH variable')
    assert.ok(source.includes('        description: Local checkout on mac-mini that owns the run commit (defaults to vars.HEAVY_REPO_PATH)'), 'the dispatch input documents the variable default')
    assert.ok(source.includes("        default: ''\n"), 'the dispatch input default is empty so the variable applies')
    assert.ok(!source.includes('/Users/ray/Workspace/dsh-cowork'), 'the workflow must not hardcode the local checkout path')
    assert.ok(!/git clone [^\n]*github\.com/u.test(source), 'no workflow step clones the repository from GitHub')
    assert.ok(!source.includes('git clone'), 'workflow YAML keeps git clone out of inline shell')
    assert.match(stepBlock(jobBlock(source, 'plan'), 'Prepare run worktree'), /run: node scripts\/ci\/mutation-nightly\.mjs stage-worktree/)
    for (const role of ['plan', 'shards', 'collect']) {
      const copy = stepBlock(jobBlock(source, role), 'Checkout staged worktree')
      assert.match(copy, new RegExp(`run: node scripts/ci/mutation-nightly\\.mjs copy-worktree --role ${role}`))
      assert.match(copy, /^        id: copy$/m)
      const bootstrap = stepBlock(jobBlock(source, role), 'Checkout run scripts')
      assert.notEqual(bootstrap, '', `${role} must bootstrap the run scripts before any script call`)
      assert.match(stepRun(bootstrap), /git\b[^\n]*\barchive\b/u, 'the bootstrap extracts the run commit scripts from the local object store')
    }
  }
  assertLocalSource(workflow)
  assert.throws(
    () => assertLocalSource(workflow.replace('LOCAL_REPO: ${{ inputs.repo_path || vars.HEAVY_REPO_PATH }}', "LOCAL_REPO: ${{ inputs.repo_path || '/Users/ray/Workspace/dsh-cowork' }}")),
    /hardcoded|HEAVY_REPO_PATH/u,
    'a literal checkout path must turn the guard red',
  )
})

test('the peer staging and plan delivery steps report outcomes and probe the copy', () => {
  function assertPeer(source) {
    const plan = jobBlock(source, 'plan')
    assert.match(stepBlock(plan, 'Prepare peer worktree'), /^        id: peer\n        continue-on-error: true$/m)
    assert.match(stepBlock(plan, 'Prepare peer worktree'), /run: node scripts\/ci\/mutation-nightly\.mjs stage-peer/)
    assert.match(stepBlock(plan, 'Prepare peer plan'), /^        id: deliver\n        continue-on-error: true$/m)
    assert.match(stepBlock(plan, 'Prepare peer plan'), /run: node scripts\/ci\/mutation-nightly\.mjs deliver-plan/)
    const summary = stepBlock(plan, 'Prepare job summary')
    assert.match(summary, /^          PEER_OUTCOME: \$\{\{ steps\.peer\.outcome \}\}$/m)
    assert.match(summary, /^          SYNC_OUTCOME: \$\{\{ steps\.sync\.outcome \}\}$/m)
    assert.match(summary, /^          DELIVER_OUTCOME: \$\{\{ steps\.deliver\.outcome \}\}$/m)
    assert.ok(!plan.includes('steps.stage.conclusion'), 'the summary reports the peer staging outcome, not the local stage')
  }
  assertPeer(workflow)
  assert.throws(
    () => assertPeer(workflow.replace('        id: peer\n        continue-on-error: true', '        id: peer')),
    /peer/u,
  )
  assert.throws(
    () => assertPeer(workflow.replace('          PEER_OUTCOME: ${{ steps.peer.outcome }}\n', '')),
    /PEER_OUTCOME/u,
  )
})

test('collect gates floors, drift, and publish on a successful merge and reports every failure', () => {
  function assertCollect(source) {
    const collect = jobBlock(source, 'collect')
    const names = stepNames(collect)
    assertOrder(names, [
      'Download shard ledgers',
      'Prepare shard status',
      'Prepare merged ledger',
      'Require mutation floors',
      'Require cache match',
      'Upload mutation baseline',
      'Prepare job summary',
      'Prepare nightly issue',
      'Require nightly success',
    ])
    const download = stepBlock(collect, 'Download shard ledgers')
    assert.match(download, /^        id: collect$/m)
    assert.match(download, /^          RUN_DIR: \$\{\{ steps\.paths\.outputs\.run_dir \}\}$/m)
    assert.match(download, /run: node scripts\/ci\/mutation-nightly\.mjs collect-ledgers/)
    const report = stepBlock(collect, 'Prepare shard status')
    assert.match(report, /node scripts\/lanes\/mutation-cache\.mjs report --run-dir "\$\{\{ steps\.paths\.outputs\.run_dir \}\}" --shards "\$SHARDS" --brief/)
    const merge = stepBlock(collect, 'Prepare merged ledger')
    assert.match(merge, /^        id: merge$/m)
    assert.match(merge, /^        continue-on-error: true$/m)
    assert.match(merge, /run: node scripts\/ci\/mutation-nightly\.mjs merge/)
    for (const [step, id, command] of [
      ['Require mutation floors', 'floors', 'floors'],
      ['Require cache match', 'drift', 'drift'],
      ['Upload mutation baseline', 'publish', 'publish'],
    ]) {
      const block = stepBlock(collect, step)
      assert.match(block, new RegExp(`^        id: ${id}$`, 'm'))
      assert.match(block, /^        if: steps\.merge\.outputs\.exit_code == '0'$/m)
      assert.match(block, /^        continue-on-error: true$/m)
      assert.match(block, new RegExp(`run: node scripts/ci/mutation-nightly\\.mjs ${command}$`, 'm'))
    }
    const publish = stepBlock(collect, 'Upload mutation baseline')
    assert.match(publish, /^          GH_TOKEN: \$\{\{ github\.token \}\}$/m)
    assert.match(publish, /^          GITHUB_TOKEN: \$\{\{ github\.token \}\}$/m)
    const summary = stepBlock(collect, 'Prepare job summary')
    assert.match(summary, /^        id: summary$/m)
    assert.match(summary, /^        if: always\(\)$/m)
    for (const env of ['RUN_DIR', 'MERGE_EXIT', 'SYNC_OUTCOME', 'FLOORS_OUTCOME', 'DRIFT_OUTCOME', 'PUBLISH_OUTCOME', 'SHARD_RESULT', 'PLAN_RESULT', 'PLAN_PEER', 'RUN_URL', 'STEP_OUTCOMES']) {
      assert.match(summary, new RegExp(`^          ${env}:`, 'm'), `collect summary env ${env}`)
    }
    assert.ok(stepRun(summary).includes('node "$script" compose-summary'), 'the summary runs the mutation helper when present')
    const issue = stepBlock(collect, 'Prepare nightly issue')
    assert.match(issue, /^        id: issue$/m)
    assert.match(issue, /^        if: always\(\)$/m)
    assert.match(issue, /^          GH_TOKEN: \$\{\{ github\.token \}\}$/m)
    assert.match(issue, /^          GH_REPO: \$\{\{ github\.repository \}\}$/m)
    assert.doesNotMatch(issue, /JOB_STATUS|job\.status/u, 'the issue step must not read job.status')
    assert.match(issue, /^          RUN_DIR: \$\{\{ steps\.paths\.outputs\.run_dir \}\}$/m)
    for (const env of ['MERGE_SIGNAL', 'FLOORS_EXIT', 'FLOORS_SIGNAL', 'DRIFT_EXIT', 'DRIFT_SIGNAL']) {
      assert.match(issue, new RegExp(`^          ${env}:`, 'm'), `issue env ${env}`)
    }
    assert.match(issue, /^          STEP_OUTCOMES: \$\{\{ toJSON\(steps\) \}\}$/m)
    assert.ok(stepRun(issue).includes('node "$script" issue'), 'the issue lifecycle runs the mutation helper when present')
    const fail = stepBlock(collect, 'Require nightly success')
    assert.match(fail, /^        id: fail$/m)
    assert.match(fail, /^        if: always\(\)$/m)
    assert.ok(stepRun(fail).includes('node "$script" require-green'), 'the final gate tests the failure marker')
    assert.ok(collect.indexOf('- name: Upload mutation baseline') < collect.indexOf('- name: Prepare nightly issue'), 'the issue body is composed before the run fails')
    assert.ok(collect.indexOf('- name: Prepare job summary') < collect.indexOf('- name: Prepare nightly issue'), 'the summary file is written before the issue step reads it')
  }
  assertCollect(workflow)
  assert.throws(
    () => assertCollect(workflow.replace("        if: steps.merge.outputs.exit_code == '0'\n", '', 1)),
    /steps\.merge\.outputs\.exit_code|Require mutation floors|Require cache match|Upload mutation baseline|merge gate/u,
    'dropping the merge gate must turn the guard red',
  )
  const issue = stepBlock(workflow, 'Prepare nightly issue')
  assert.throws(
    () => assertCollect(workflow.replace(issue, issue.replace('        if: always()\n', '        if: success()\n'))),
    /if: always|always/u,
    'an issue step that skips on failure must turn the guard red',
  )
  assert.throws(
    () => assertCollect(workflow.replace('--shards "$SHARDS" --brief', '--shards "$SHARDS"')),
    /--brief/u,
    'printing the full shard table to the log must turn the guard red',
  )
})

test('nightly YAML keeps shell logic to bootstrap and reporting fallbacks and uses the script helpers elsewhere', () => {
  const fallbackSteps = new Set(['Prepare job summary', 'Prepare nightly issue', 'Require nightly success'])
  function assertScriptCalls(source) {
    for (const { id, block } of allJobs(source)) {
      for (const step of stepsOf(block)) {
        assert.match(step.name, STEP_PREFIX, `${id} step prefix: ${step.name}`)
        const lines = step.run.split('\n').filter((line) => line !== '')
        if (step.run === '') {
          assert.notEqual(step.uses, '', `${id} ${step.name} has neither run nor uses`)
          continue
        }
        const bootstrap = /\bgit\b[^\n]*\b(?:clone|archive|checkout)\b/u.test(step.run)
        const fallback = fallbackSteps.has(step.name) && step.run.includes('if [ -f "$script" ]')
        if (!bootstrap && !fallback) {
          assert.equal(lines.length, 1, `${id} ${step.name} inlines shell logic`)
          assert.doesNotMatch(step.run, /set -euo pipefail|\bif \[|\bfor |\bwhile |node --input-type=module/u, `${id} ${step.name} inlines shell logic`)
        }
        assert.doesNotMatch(step.run, /\$LOCAL_REPO\/scripts\//u, `${id} ${step.name} must not depend on LOCAL_REPO scripts`)
      }
      const names = stepNames(block)
      assert.equal(new Set(names).size, names.length, `${id} step names must be unique`)
    }
    for (const [job, command] of [['plan', 'summarize-plan'], ['shards', 'write-shard-summary'], ['collect', 'compose-summary']]) {
      const summary = stepBlock(jobBlock(source, job), 'Prepare job summary')
      assert.match(summary, /^        if: always\(\)$/m)
      assert.match(stepRun(summary), new RegExp(`node "\\$script" ${command}`, 'u'))
      assert.match(stepRun(summary), /if \[ -f "\$script" \]/u)
    }
    assert.match(stepBlock(jobBlock(source, 'plan'), 'Prepare job summary'), /^          STEP_OUTCOMES: \$\{\{ toJSON\(steps\) \}\}$/m)
    assert.match(stepBlock(jobBlock(source, 'shards'), 'Prepare job summary'), /^          STEP_OUTCOMES: \$\{\{ toJSON\(steps\) \}\}$/m)
  }
  assertScriptCalls(workflow)
  const stage = stepBlock(workflow, 'Prepare run worktree')
  assert.throws(
    () => assertScriptCalls(workflow.replace(stage, stage.replace('run: node scripts/ci/mutation-nightly.mjs stage-worktree', 'run: |\n          set -euo pipefail\n          echo staging'))),
    /inlines shell logic|more than a script call|stage-worktree/u,
    'inline shell outside bootstrap/fallback must turn the guard red',
  )
  const collectSummary = stepBlock(jobBlock(workflow, 'collect'), 'Prepare job summary')
  assert.throws(
    () => assertScriptCalls(workflow.replace(collectSummary, collectSummary.replace('        if: always()\n', '        if: success()\n'))),
    /if: always|always/u,
    'a summary that skips failed jobs must turn the guard red',
  )
})

test('the mutation issue and summary fallbacks open an issue and write a summary without LOCAL_REPO', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cowork-mutation-fallback-'))
  try {
    const bin = join(tmp, 'bin')
    mkdirSync(bin)
    const gh = join(bin, 'gh')
    writeFileSync(gh, [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'printf "%s\\n" "$*" >> "$FAKE_GH_LOG"',
      'if [ -n "${FAKE_GH_FAIL:-}" ] && [ "${1:-} ${2:-}" = "$FAKE_GH_FAIL" ]; then echo boom >&2; exit 1; fi',
      'if [ "${1:-}" = "issue" ] && [ "${2:-}" = "list" ]; then printf "%s" "${FAKE_GH_OPEN_ISSUE:-}"; exit 0; fi',
      'exit 0',
      '',
    ].join('\n'))
    chmodSync(gh, 0o755)
    const log = join(tmp, 'gh.log')
    const staleRepo = join(tmp, 'stale-repo')
    mkdirSync(join(staleRepo, 'scripts/ci'), { recursive: true })
    writeFileSync(join(staleRepo, 'scripts/ci/mutation-nightly.mjs'), 'process.exit(42)\n')
    const baseEnv = {
      PATH: `${bin}${process.env.PATH === undefined ? '' : `:${process.env.PATH}`}`,
      FAKE_GH_LOG: log,
      GH_TOKEN: 'test-token',
      GH_REPO: 'owner/repo',
      RUN_URL: 'https://github.com/owner/repo/actions/runs/9',
      JOB_STATUS: 'failure',
      STEP_OUTCOMES: JSON.stringify({ bootstrap: { outcome: 'failure' } }),
    }
    const cases = [
      ['empty LOCAL_REPO', { LOCAL_REPO: '' }],
      ['nonexistent LOCAL_REPO', { LOCAL_REPO: join(tmp, 'missing-repo') }],
      ['outdated LOCAL_REPO', { LOCAL_REPO: staleRepo }],
    ]
    for (const [label, env] of cases) {
      writeFileSync(log, '')
      const workspace = join(tmp, `workspace-${label.replaceAll(' ', '-')}`)
      mkdirSync(workspace)
      const runnerTemp = join(tmp, `temp-${label.replaceAll(' ', '-')}`)
      mkdirSync(runnerTemp)
      const result = runStep(workflow, jobBlock(workflow, 'collect'), 'Prepare nightly issue', { ...baseEnv, ...env, RUNNER_TEMP: runnerTemp }, workspace)
      assert.equal(result.status, 0, `${label}: ${result.stderr}`)
      const calls = readFileSync(log, 'utf8')
      assert.match(calls, /issue create --title mutation-nightly: main is red/u, `${label} must still open the issue`)
      assert.match(calls, /bootstrap \(failure\)/u, `${label} must name the failed step`)
      assert.match(calls, /\*\*Result:\*\* ❌ failed — 1 step\(s\) failed, 0 gate\(s\) failed/u, `${label} must derive Result from steps`)
      assert.match(calls, /\*\*Failure class:\*\* infrastructure/u, `${label} must mark the missing helper as infrastructure`)
      assert.doesNotMatch(calls, /Job status:/u, `${label} must not print job.status`)
    }

    const summaryEnvironment = {
      ...baseEnv,
      GITHUB_STEP_SUMMARY: join(tmp, 'step-summary.md'),
      GITHUB_OUTPUT: join(tmp, 'github-output'),
      RUNNER_TEMP: join(tmp, 'summary-temp'),
      LOCAL_REPO: '',
    }
    mkdirSync(summaryEnvironment.RUNNER_TEMP)
    const planWorkspace = join(tmp, 'empty-plan-workspace')
    const collectWorkspace = join(tmp, 'empty-collect-workspace')
    mkdirSync(planWorkspace)
    mkdirSync(collectWorkspace)
    writeFileSync(summaryEnvironment.GITHUB_STEP_SUMMARY, '')
    writeFileSync(summaryEnvironment.GITHUB_OUTPUT, '')
    const planSummary = runStep(workflow, jobBlock(workflow, 'plan'), 'Prepare job summary', summaryEnvironment, planWorkspace)
    assert.equal(planSummary.status, 0, planSummary.stderr)
    const planSummaryText = readFileSync(summaryEnvironment.GITHUB_STEP_SUMMARY, 'utf8')
    assert.match(planSummaryText, /^## Plan the mutation shards$/m)
    assert.match(planSummaryText, /Checkout run scripts|bootstrap/u)
    assert.match(planSummaryText, /actions\/runs\/9/u)
    assert.match(readFileSync(summaryEnvironment.GITHUB_OUTPUT, 'utf8'), /^shards_runs_on=\["self-hosted","mutation","mutation-hub"\]$/m)

    const collectSummary = runStep(workflow, jobBlock(workflow, 'collect'), 'Prepare job summary', summaryEnvironment, collectWorkspace)
    assert.equal(collectSummary.status, 0, collectSummary.stderr)
    assert.match(readFileSync(join(summaryEnvironment.RUNNER_TEMP, 'nightly-summary.md'), 'utf8'), /^## Collect and publish the mutation results$/m)
    assert.match(readFileSync(join(summaryEnvironment.RUNNER_TEMP, 'nightly-failures.txt'), 'utf8'), /bootstrap: the run scripts were not staged/u)
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('heavy-nightly no longer overlaps the local 02:00-06:00 mutation window', () => {
  const source = read('.github/workflows/heavy-nightly.yml')
  const cron = /- cron: '([^']+)'/u.exec(source)
  assert.notEqual(cron, null)
  const start = cronMinutes(cron[1])
  const timeout = Number(/timeout-minutes: (\d+)/u.exec(source)[1])
  const windowStart = 9 * 60
  const windowEnd = 14 * 60
  const end = start + timeout
  assert.ok(start >= windowEnd || end <= windowStart, `heavy-nightly ${cron[1]} (+${String(timeout)} min) overlaps the mutation window`)
  assert.notEqual(start, 10 * 60 + 5, 'the two nightlies must not start together')
  assert.ok(!source.split('on:')[0].includes('mutation-full'), 'the heavy nightly comment does not claim the mutation sweep')
  const heavyJob = jobBlock(source, 'heavy-nightly')
  assert.ok(!heavyJob.includes('test:mutation') && !heavyJob.includes('mutation-full'), 'the heavy nightly job runs no mutation gate')
})

function runStep(source, jobText, name, env, cwd) {
  const step = stepBlock(jobText, name)
  assert.notEqual(step, '', `missing step ${name}`)
  const script = stepRun(step)
  assert.notEqual(script, '', `step has no run block: ${name}`)
  return spawnSync('bash', ['-c', script], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
}
