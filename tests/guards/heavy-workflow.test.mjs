import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { HEAVY_GATE_IDS } from '../../scripts/ci/heavy-contract.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const workflow = readFileSync(resolve(root, '.github/workflows/heavy.yml'), 'utf8')

function jobEnvLines(source) {
  const lines = source.split('\n')
  const job = lines.indexOf('  heavy-gate:')
  const steps = lines.indexOf('    steps:', job)
  const env = lines.indexOf('    env:', job)
  if (job === -1 || steps === -1 || env === -1 || env > steps) return []
  return lines.slice(env + 1, steps)
}

/** `if:` expression of one named step, without the `if:` prefix. */
function stepIf(source, name) {
  const block = stepBlock(source, name)
  const line = block.split('\n').find((entry) => /^\s+if: /.test(entry))
  return line === undefined ? '' : line.replace(/^\s+if:\s*/, '').trim()
}

/** Step names that follow one named step, in workflow order. */
function stepsAfter(source, name) {
  const names = [...source.matchAll(/^      - name: (.+)$/gm)].map((match) => match[1].trim())
  const index = names.indexOf(name)
  assert.notEqual(index, -1, `unknown step: ${name}`)
  return names.slice(index + 1)
}

/** Evaluate a step `if:` expression against a small context; no GitHub runtime. */
function evaluateStepIf(expression, context) {
  let body = expression.trim()
  const wrapper = /^\$\{\{\s*(.*?)\s*\}\}$/u.exec(body)
  if (wrapper !== null) body = wrapper[1]
  body = body
    .replaceAll('always()', 'true')
    .replaceAll('steps.scope.outputs.run_full', JSON.stringify(context.runFull))
    .replaceAll('steps.unit.outputs.reuse', JSON.stringify(context.unitReuse ?? 'false'))
    .replaceAll('github.event_name', JSON.stringify(context.eventName))
  return new Function(`return (${body});`)()
}

/** Names of the heavy steps that would run under one evaluated scope. */
function heavyStepsThatRun(source, context) {
  return stepsAfter(source, 'Decide the heavy scope').filter((name) => {
    const expression = stepIf(source, name)
    assert.notEqual(expression, '', `${name} has no if condition`)
    // A step that does not consult the scope decision always runs; that is
    // exactly the regression this guard must catch.
    if (!expression.includes('steps.scope.outputs.run_full')) return true
    return evaluateStepIf(expression, context)
  })
}

/** Execute the workflow's own decision script; the test never restates it. */
function scopeDecision(source, { docsOnly = false, coreOnly = false, eventName, dispatchScope = '' }) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-heavy-scope-'))
  const output = join(directory, 'output')
  const summary = join(directory, 'summary')
  try {
    const result = spawnSync('bash', ['-c', stepRun(source, 'Decide the heavy scope')], {
      env: {
        ...process.env,
        DOCS_ONLY: String(docsOnly),
        CORE_ONLY: String(coreOnly),
        EVENT_NAME: eventName,
        DISPATCH_SCOPE: dispatchScope,
        BASE_SHA: 'base',
        HEAD_SHA: 'head',
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
      },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    const text = readFileSync(output, 'utf8')
    return {
      runFull: /^run_full=(.+)$/m.exec(text)?.[1],
      reason: /^reason=(.+)$/m.exec(text)?.[1],
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function stepBlock(source, name) {
  const lines = source.split('\n')
  const start = lines.indexOf(`      - name: ${name}`)
  if (start === -1) return ''
  const end = lines.findIndex((line, index) => index > start && line.startsWith('      - name: '))
  return lines.slice(start, end === -1 ? undefined : end).join('\n')
}

/** `uses:` references in a workflow; the heavy job must keep this list empty. */
function actionUses(source) {
  return [...source.matchAll(/^\s+uses:\s+(\S+)(?:\s+#.*)?$/gm)].map((match) => match[1])
}

test('heavy workflow runs automatically for same-repository PR heads and supports a label dispatch', () => {
  assert.match(workflow, /^name: Heavy$/m)
  assert.match(workflow, /^on:\n  workflow_dispatch:$/m)
  assert.match(workflow, /^  workflow_run:\n    workflows: \[CI\]\n    types: \[completed\]\n    branches:\n      - 'agent\/\*\*'$/m)
  assert.match(workflow, /^  pull_request_target:\n    types: \[labeled\]\n    branches: \[main\]$/m)
  assert.match(workflow, /github\.event_name == 'workflow_run' &&\n\s+vars\.HEAVY_AUTO != 'false' &&/)
  assert.match(workflow, /github\.event\.workflow_run\.event == 'pull_request'/)
  assert.match(workflow, /github\.event\.workflow_run\.conclusion == 'success'/)
  assert.match(workflow, /github\.event\.workflow_run\.head_repository\.full_name == github\.repository/)
  assert.match(workflow, /github\.event\.label\.name == 'heavy'/)
  assert.match(workflow, /github\.event\.pull_request\.state == 'open'/)
  assert.match(workflow, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/)
  assert.match(workflow, /group: heavy-\$\{\{ github\.event\.workflow_run\.head_sha \|\| github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/)
  assert.match(workflow, /cancel-in-progress: \$\{\{ !\(github\.event_name == 'workflow_run' && vars\.HEAVY_AUTO == 'false'\) \}\}/)
  assert.match(workflow, /HEAD_SHA: \$\{\{ github\.event\.workflow_run\.head_sha \|\| github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/)
  assert.doesNotMatch(workflow, /git checkout --detach "\$HEAD_SHA"/)
  assert.match(workflow, /SOURCE_URL: https:\/\/github\.com\/\$\{\{ github\.repository \}\}\.git/)
  assert.match(workflow, /SOURCE_TOKEN: \$\{\{ github\.token \}\}/)
  assert.match(workflow, /-c "http\.extraheader=AUTHORIZATION: basic \$auth" fetch --no-tags "\$SOURCE_URL" "\$HEAD_SHA"/)
  assert.match(workflow, /auth="\$\(printf 'x-access-token:%s' "\$SOURCE_TOKEN" \| base64 \| tr -d '\\n'\)"/)
  assert.match(workflow, /git checkout --detach FETCH_HEAD/)
  assert.match(workflow, /LOCAL_REPO: \$\{\{ inputs\.repo_path \|\| '\/Users\/ray\/Workspace\/dsh-cowork' \}\}/)
  assert.match(workflow, /^permissions:\n  contents: read\n  statuses: write\n  checks: write\n  actions: read$/m)
  assert.match(workflow, /^    runs-on: \[self-hosted, heavy\]$/m)
  assert.match(workflow, /^  heavy-gate:\n    name: heavy-gate$/m)
  assert.match(workflow, /name: Refresh source branch refs/)
  assert.match(workflow, /id: source/)
  assert.match(workflow, /git -C "\$LOCAL_REPO" fetch --no-tags origin '\+refs\/heads\/\*:refs\/remotes\/origin\/\*'/)
  assert.match(workflow, /echo "main=\$\(git -C "\$LOCAL_REPO" rev-parse refs\/remotes\/origin\/main\)" >> "\$GITHUB_OUTPUT"/)
  assert.match(workflow, /git clone --no-hardlinks --no-checkout "\$LOCAL_REPO" \./)
  assert.match(workflow, /name: Prepare trusted source/)
  assert.match(workflow, /trusted_sha="\$\(git -C "\$LOCAL_REPO" rev-parse refs\/remotes\/origin\/main\)"/)
  assert.match(workflow, /echo "trusted_sha=\$trusted_sha"/)
  assert.match(workflow, /git -C "\$LOCAL_REPO" archive --format=tar "\$trusted_sha" \| tar -x -C "\$TRUSTED_ROOT"/)
  assert.doesNotMatch(workflow, /trusted_ref/)
  assert.match(workflow, /name: Classify changed paths/)
  assert.match(workflow, /node "\$RUNNER_TEMP\/heavy-trusted\/scripts\/ci\/classify-change\.mjs"/)
  assert.match(workflow, /git config --global init\.defaultBranch main/)
  for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) {
    assert.ok(workflow.includes(`${key}:`), `missing git identity for temporary test commits: ${key}`)
  }
})

test('heavy schedules the latest host only and stays independent of the matrix variables', () => {
  assert.ok(!HEAVY_GATE_IDS.some((id) => id.endsWith('-floor')), 'a PR heavy must not schedule a floor host gate')
  assert.doesNotMatch(workflow, /host-smoke-floor|e2e-floor/)
  // The workflow file that runs a PR's heavy comes from the default branch, so
  // a not-yet-merged env change must not be required for the PR to pass.
  assert.doesNotMatch(workflow, /DSH_BIN_FLOOR|DSH_BIN_LATEST/)
})

test('heavy workflow resolves one fixed base SHA for the identity, coverage, and publisher', () => {
  assert.match(workflow, /default: ''/)
  assert.match(workflow, /BASE_INPUT: \$\{\{ inputs\.base \}\}/)
  assert.match(workflow, /TRUSTED_MAIN: \$\{\{ steps\.source\.outputs\.main \}\}/)
  assert.match(workflow, /git -C "\$LOCAL_REPO" cat-file -e "\$\{BASE_INPUT\}\^\{commit\}"/)
  assert.match(workflow, /git -C "\$LOCAL_REPO" fetch --no-tags origin "\$BASE_INPUT"/)
  assert.match(workflow, /git -C "\$LOCAL_REPO" merge-base "\$TRUSTED_MAIN" "\$HEAD_SHA"/)
  assert.match(workflow, /id: base/)
  assert.match(workflow, /steps\.base\.outputs\.sha/)
  assert.match(workflow, /--base "\$\{\{ steps\.base\.outputs\.sha \}\}"\n          --head "\$HEAD_SHA"/)
  assert.match(workflow, /npm run gates -- heavy\n\s+--base "\$\{\{ steps\.base\.outputs\.sha \}\}"/)
  assert.match(workflow, /--commands-file "\$RUNNER_TEMP\/heavy-commands\.jsonl"/)
  assert.match(workflow, /HEAVY_BASE_REF: \$\{\{ steps\.base\.outputs\.sha \}\}/)
})

test('heavy workflow runs its prerequisites in order and ends at one aggregate', () => {
  const commands = [
    'test "$(node --version)" = "v$(cat .node-version)"',
    'npm ci --prefer-offline --no-audit --no-fund',
    'npx playwright install chromium',
    'npm run test:coverage',
    '- name: Run the heavy aggregate',
    'node "$RUNNER_TEMP/heavy-trusted/scripts/ci/publish-heavy.mjs"',
  ]
  let previous = -1
  for (const command of commands) {
    const index = workflow.indexOf(command)
    assert.ok(index > previous, `heavy workflow is missing or out of order: ${command}`)
    previous = index
  }
  const aggregate = stepBlock(workflow, 'Run the heavy aggregate')
  assert.match(aggregate, /continue-on-error: true/)
  for (const strict of ['DSH_HOST_SMOKE_STRICT: "1"', 'DSH_E2E_STRICT: "1"', 'DSH_BROWSER_STRICT: "1"', 'DSH_COVERAGE_MERGE_ONLY: "1"', 'HEAVY_GAP_REPORT: ${{ runner.temp }}/coverage-gaps.txt']) {
    assert.ok(aggregate.includes(strict), `the heavy aggregate env is missing ${strict}`)
  }
  assert.match(aggregate, /npm run gates -- heavy\n\s+--base "\$\{\{ steps\.base\.outputs\.sha \}\}"/)
  assert.match(aggregate, /--commands-file "\$RUNNER_TEMP\/heavy-commands\.jsonl"/)
  // Every lane command now lives in the graph, not in the workflow.
  assert.doesNotMatch(workflow, /npm run (?:typecheck|build|test:host-smoke|test:coverage:layered|coverage:gaps|test:e2e(?::bash)?|transcripts:check|invariant-delta)\b/u)
  assert.match(workflow, /name: Run unit coverage when the CI lane cannot be reused\n        if: steps\.scope\.outputs\.run_full == 'true' && steps\.unit\.outputs\.reuse != 'true'\n        run: npm run test:coverage$/mu)
  assert.match(workflow, /coverage\/layered\.json/)
  assert.match(workflow, /HEAVY_BEFORE_ARTIFACT/)
  assert.match(workflow, /HEAVY_GAP_REPORT: \$\{\{ runner\.temp \}\}\/coverage-gaps\.txt/)
  assert.match(workflow, /HEAVY_RESULT_PATH/)
  assert.match(workflow, /if: \$\{\{ always\(\) && steps\.scope\.outputs\.run_full == 'true' \}\}/)
  assert.match(workflow, /if: steps\.scope\.outputs\.run_full == 'true'/)
  assert.doesNotMatch(workflow, /steps\.classify\.outputs\.docs_only != 'true'/)
  assert.match(workflow, /node "\$RUNNER_TEMP\/heavy-trusted\/scripts\/review\/gate-artifact\.mjs"/)
})

test('heavy workflow downloads the triggering CI unit artifact without an action', () => {
  // A `uses:` step makes the runner fetch that action's archive from codeload
  // before the job starts; that download timed out repeatedly on this runner
  // (S2, run 47492050472). `gh` ships with the image, so the workflow keeps
  // zero actions and reads the same CI run and artifact through the API.
  assert.deepEqual(actionUses(workflow), [])
  assert.doesNotMatch(workflow, /actions\/download-artifact/)
  const download = stepBlock(workflow, 'Download the CI unit coverage')
  assert.match(download, /if: \$\{\{ github\.event_name == 'workflow_run' && steps\.scope\.outputs\.run_full == 'true' \}\}/)
  assert.match(download, /continue-on-error: true/)
  assert.match(download, /GH_TOKEN: \$\{\{ github\.token \}\}/)
  assert.match(download, /RUN_ID: \$\{\{ github\.event\.workflow_run\.id \}\}/)
  assert.match(download, /ARTIFACT: ci-unit-coverage/)
  assert.match(download, /gh run download "\$RUN_ID"\n\s+--repo "\$GITHUB_REPOSITORY"\n\s+--name "\$ARTIFACT"\n\s+--dir "\$RUNNER_TEMP\/ci-unit"/)

  // Negative control: reintroducing the removed action must make the guard red.
  const reintroduced = workflow.replace(
    '        continue-on-error: true\n        env:\n          GH_TOKEN',
    '        continue-on-error: true\n        uses: actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093\n        env:\n          GH_TOKEN',
  )
  assert.deepEqual(actionUses(reintroduced), ['actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093'])
})

test('a missing or mismatched CI unit artifact runs unit coverage locally and names the reason', () => {
  const validate = stepBlock(workflow, 'Validate the CI unit coverage identity')
  assert.match(validate, /node scripts\/ci\/heavy-contract\.mjs check-unit --ledger "\$ledger" --artifact "\$BEFORE_ARTIFACT" --unit-dir "\$UNIT_DIR" --github-output/)
  assert.match(validate, /HEAVY_UNIT_COVERAGE_SOURCE=ci-run/)
  assert.match(validate, /HEAVY_UNIT_COVERAGE_RUN_ID=\$\{\{ github\.event\.workflow_run\.id \}\}/)
  assert.match(validate, /HEAVY_UNIT_COVERAGE_SOURCE=local/)
  assert.match(validate, /HEAVY_UNIT_COVERAGE_REASON=\$reason/)
  assert.match(validate, /::warning::CI unit coverage cannot be reused: \$reason; running unit-coverage locally/)
  assert.match(validate, /cp "\$UNIT_DIR\/coverage\/unit\.lcov" coverage\/unit\.lcov/)
  const fallback = stepBlock(workflow, 'Run unit coverage when the CI lane cannot be reused')
  assert.match(fallback, /steps\.unit\.outputs\.reuse != 'true'/)
  assert.match(fallback, /npm run test:coverage/)
})

test('heavy workflow uses a persistent npm cache and the official registry', () => {
  assert.ok(
    jobEnvLines(workflow).includes('      npm_config_registry: https://registry.npmjs.org'),
    'npm_config_registry must be a job-level environment variable',
  )

  const configure = stepBlock(workflow, 'Configure npm cache')
  assert.match(configure, /^          cache_dir="\$HOME\/\.cache\/dsh-cowork\/npm"$/m)
  assert.match(configure, /^          cache_limit_kb=2097152$/m)
  assert.match(configure, /^          mkdir -p "\$cache_dir"$/m)
  assert.match(configure, /^          cache_kb="\$\(du -sk "\$cache_dir" \| awk '\{print \$1\}'\)"$/m)
  assert.match(configure, /^            npm cache clean --force --cache "\$cache_dir"$/m)
  assert.match(configure, /^          echo "npm_config_cache=\$cache_dir" >> "\$GITHUB_ENV"$/m)

  const verify = stepBlock(workflow, 'Verify npm configuration')
  assert.match(verify, /^          registry="\$\(npm config get registry\)"$/m)
  assert.match(verify, /^          test "\$\{registry%\/\}" = "https:\/\/registry\.npmjs\.org"$/m)
  assert.match(verify, /^          test "\$\(npm config get cache\)" = "\$HOME\/\.cache\/dsh-cowork\/npm"$/m)
  assert.doesNotMatch(verify, /continue-on-error/, 'npm configuration failures must fail the job')

  const install = stepBlock(workflow, 'Install dependencies')
  assert.match(install, /^        run: npm ci --prefer-offline --no-audit --no-fund$/m)
  for (const [name, block] of [['Verify npm configuration', verify], ['Install dependencies', install]]) {
    assert.doesNotMatch(block, /npm_config_/, `${name} must inherit npm configuration from the job env`)
    assert.doesNotMatch(block, /set \+e/, `${name} must not disable the shell's fail-fast behavior`)
  }

  const configureIndex = workflow.indexOf('name: Configure npm cache')
  const verifyIndex = workflow.indexOf('name: Verify npm configuration')
  const installIndex = workflow.indexOf('name: Install dependencies')
  assert.ok(
    configureIndex >= 0 && verifyIndex > configureIndex && installIndex > verifyIndex,
    'npm cache and registry checks must precede npm ci',
  )
})

test('heavy workflow npm guard rejects commented or misplaced configuration', () => {
  const commentedRegistry = workflow.replace(
    '      npm_config_registry: https://registry.npmjs.org',
    '      # npm_config_registry: https://registry.npmjs.org',
  )
  assert.ok(!jobEnvLines(commentedRegistry).includes('      npm_config_registry: https://registry.npmjs.org'))

  const movedRegistry = workflow
    .replace('      npm_config_registry: https://registry.npmjs.org\n', '')
    .replace(
      '      - name: Install dependencies\n',
      '      - name: Install dependencies\n        env:\n          npm_config_registry: https://registry.npmjs.org\n',
    )
  assert.ok(!jobEnvLines(movedRegistry).includes('      npm_config_registry: https://registry.npmjs.org'))

  const commentedCache = workflow.replace(
    '          echo "npm_config_cache=$cache_dir" >> "$GITHUB_ENV"',
    '          # echo "npm_config_cache=$cache_dir" >> "$GITHUB_ENV"',
  )
  assert.doesNotMatch(stepBlock(commentedCache, 'Configure npm cache'), /^          echo "npm_config_cache=/m)

  const overriddenInstall = workflow.replace(
    '      - name: Install dependencies\n',
    '      - name: Install dependencies\n        env:\n          npm_config_registry: https://registry.npmmirror.com\n',
  )
  assert.match(stepBlock(overriddenInstall, 'Install dependencies'), /npm_config_registry/)

  const loosenedVerify = workflow.replace(
    '      - name: Verify npm configuration\n        if: steps.scope.outputs.run_full == \'true\'\n        run: |\n',
    '      - name: Verify npm configuration\n        if: steps.scope.outputs.run_full == \'true\'\n        run: |\n          set +e\n',
  )
  assert.match(stepBlock(loosenedVerify, 'Verify npm configuration'), /set \+e/)
})

test('heavy workflow carries no secrets and no action at all', () => {
  assert.doesNotMatch(workflow, /secrets\./)
  assert.deepEqual(actionUses(workflow), [], 'the heavy job must not download an action; `gh` ships with the runner')
})

test('a skipped HEAVY_AUTO=false workflow_run does not cancel a label run', () => {
  const cancel = concurrencyCancelExpression(workflow)
  assert.match(cancel, /^\$\{\{.*\}\}$/u)
  const decides = (context) => evaluateExpression(cancel, context)
  // A workflow_run that skips its job must not cancel the label run that is
  // already testing the same head (W4 run 47315516245).
  assert.equal(decides({ event_name: 'workflow_run', HEAVY_AUTO: 'false' }), false)
  // Real runs keep the supersede behavior; a later dispatch or auto run may
  // cancel an obsolete one on the same head.
  assert.equal(decides({ event_name: 'workflow_run', HEAVY_AUTO: 'true' }), true)
  assert.equal(decides({ event_name: 'pull_request_target', HEAVY_AUTO: 'false' }), true)
  assert.equal(decides({ event_name: 'workflow_dispatch', HEAVY_AUTO: 'false' }), true)
  // Counterexample: the previous expression cancelled unconditionally.
  assert.equal(evaluateExpression('${{ true }}', { event_name: 'workflow_run', HEAVY_AUTO: 'false' }), true)
})

test('heavy checkout fetches a head that only exists on origin (KI-88)', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'cowork-heavy-checkout-'))
  try {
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

    // The local checkout predates the PR branch, so it is on main and carries
    // neither a local branch nor an object for the head that another machine
    // pushes to origin afterwards.
    const local = join(tmp, 'local')
    git(tmp, ['clone', '-q', origin, local])
    git(local, ['checkout', '-q', 'main'])
    const headBefore = git(local, ['rev-parse', '--verify', '--quiet', 'HEAD']).trim()

    git(dev, ['checkout', '-qb', 'agent/pr-head'])
    await writeFile(join(dev, 'b.txt'), 'pr\n')
    git(dev, ['add', '.'])
    git(dev, ['commit', '-qm', 'pr'])
    const headSha = git(dev, ['rev-parse', 'HEAD']).trim()
    git(dev, ['push', '-q', 'origin', 'agent/pr-head'])
    assert.notEqual(headSha, headBefore)
    const missing = spawnSync('git', ['cat-file', '-e', `${headSha}^{commit}`], { cwd: local })
    assert.notEqual(missing.status, 0, 'the fixture local checkout must not carry the PR head object')

    const workspace = join(tmp, 'workspace')
    await mkdir(workspace)
    const env = {
      ...process.env,
      GITHUB_WORKSPACE: workspace,
      HEAD_SHA: headSha,
      LOCAL_REPO: local,
      SOURCE_URL: origin,
      SOURCE_TOKEN: 'test-token',
    }
    const oldScript = [
      'find "$GITHUB_WORKSPACE" -mindepth 1 -maxdepth 1 -exec rm -rf {} +',
      'git clone --no-hardlinks --no-checkout "$LOCAL_REPO" .',
      'git checkout --detach "$HEAD_SHA"',
    ].join('\n')
    const oldResult = spawnSync('bash', ['-c', oldScript], { cwd: workspace, env, encoding: 'utf8' })
    assert.notEqual(oldResult.status, 0, 'the clone-only checkout must fail when the head exists only on origin')

    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    await mkdir(workspace)
    const run = stepRun(workflow, 'Checkout selected ref from the local repository')
    assert.match(run, /fetch --no-tags "\$SOURCE_URL" "\$HEAD_SHA"/)
    const result = spawnSync('bash', ['-c', run], { cwd: workspace, env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(git(workspace, ['rev-parse', 'HEAD']).trim(), headSha)
  } finally {
    await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('an automatic core-only run ends before any heavy prerequisite', () => {
  assert.deepEqual(scopeDecision(workflow, { coreOnly: true, eventName: 'workflow_run' }), {
    runFull: 'false',
    reason: 'core-only',
  })
  // Every step after the decision is gated on it. In particular the install
  // step must not run, so a core-only change never pays for npm ci.
  assert.deepEqual(heavyStepsThatRun(workflow, { runFull: 'false', eventName: 'workflow_run' }), [])
  const install = stepIf(workflow, 'Install dependencies')
  assert.match(install, /steps\.scope\.outputs\.run_full == 'true'/)
  const installIndex = workflow.indexOf('      - name: Install dependencies')
  const decideIndex = workflow.indexOf('      - name: Decide the heavy scope')
  assert.ok(decideIndex >= 0 && decideIndex < installIndex, 'the scope decision must precede the install')
})

test('a full change still runs every heavy step', () => {
  assert.deepEqual(scopeDecision(workflow, { eventName: 'workflow_run' }), { runFull: 'true', reason: 'full' })
  assert.equal(
    evaluateStepIf(stepIf(workflow, 'Install dependencies'), { runFull: 'true', eventName: 'workflow_run' }),
    true,
  )
  const running = heavyStepsThatRun(workflow, { runFull: 'true', eventName: 'workflow_run' })
  assert.ok(running.includes('Install dependencies'))
  assert.ok(running.includes('Run the heavy aggregate'))
  assert.ok(running.includes('Publish heavy result'))
})

test('a docs-only change keeps its historical skip for every event', () => {
  for (const eventName of ['workflow_run', 'workflow_dispatch', 'pull_request_target']) {
    assert.deepEqual(scopeDecision(workflow, { docsOnly: true, eventName }), {
      runFull: 'false',
      reason: 'docs-only',
    })
    assert.deepEqual(heavyStepsThatRun(workflow, { runFull: 'false', eventName }), [])
  }
})

test('workflow_dispatch keeps the full aggregate unless it explicitly asks for auto', () => {
  assert.deepEqual(scopeDecision(workflow, { coreOnly: true, eventName: 'workflow_dispatch' }), {
    runFull: 'true',
    reason: 'full',
  })
  assert.deepEqual(scopeDecision(workflow, { coreOnly: true, eventName: 'workflow_dispatch', dispatchScope: 'auto' }), {
    runFull: 'false',
    reason: 'core-only',
  })
})

test('the heavy label keeps the full aggregate for a core-only PR', () => {
  // A maintainer adding the `heavy` label is an explicit request; only the
  // automatic workflow_run consumes the core-only classification.
  assert.deepEqual(scopeDecision(workflow, { coreOnly: true, eventName: 'pull_request_target' }), {
    runFull: 'true',
    reason: 'full',
  })
  assert.equal(
    evaluateStepIf(stepIf(workflow, 'Install dependencies'), { runFull: 'true', eventName: 'pull_request_target' }),
    true,
  )
})

test('a core-only branch that still reaches the install fails the guard', () => {
  // Negative control: reuse the old docs-only guard on the install step and
  // the simulation must report the install as running for a core-only change.
  const regressed = workflow.replace(
    "      - name: Install dependencies\n        if: steps.scope.outputs.run_full == 'true'\n",
    "      - name: Install dependencies\n        if: steps.classify.outputs.docs_only != 'true'\n",
  )
  assert.notEqual(regressed, workflow, 'the negative control must change the install guard')
  assert.deepEqual(heavyStepsThatRun(regressed, { runFull: 'false', eventName: 'workflow_run' }), [
    'Install dependencies',
  ])
})

function concurrencyCancelExpression(source) {
  const lines = source.split('\n')
  const start = lines.indexOf('concurrency:')
  assert.notEqual(start, -1, 'the workflow has no concurrency block')
  const line = lines.slice(start + 1, start + 8).find((entry) => entry.startsWith('  cancel-in-progress:'))
  assert.notEqual(line, undefined, 'the concurrency block has no cancel-in-progress')
  return line.slice('  cancel-in-progress: '.length).trim()
}

function evaluateExpression(expression, context) {
  const body = expression.replace(/^\$\{\{\s*/u, '').replace(/\s*\}\}$/u, '')
  assert.match(body, /^[A-Za-z0-9_$.\s'!&|()=]+$/u, `unexpected workflow expression: ${body}`)
  const script = body
    .replaceAll('github.event_name', JSON.stringify(context.event_name))
    .replaceAll('vars.HEAVY_AUTO', JSON.stringify(context.HEAVY_AUTO))
  return new Function(`return (${script});`)()
}

function stepRun(source, name) {
  const lines = stepBlock(source, name).split('\n')
  const runAt = lines.findIndex((line) => /^\s+run: \|\s*$/.test(line))
  if (runAt === -1) return ''
  const run = []
  for (let index = runAt + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line === '') continue
    if (!line.startsWith('          ')) break
    run.push(line.slice(10))
  }
  return run.join('\n')
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout
}
