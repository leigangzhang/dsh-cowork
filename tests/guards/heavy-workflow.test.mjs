import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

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

function stepBlock(source, name) {
  const lines = source.split('\n')
  const start = lines.indexOf(`      - name: ${name}`)
  if (start === -1) return ''
  const end = lines.findIndex((line, index) => index > start && line.startsWith('      - name: '))
  return lines.slice(start, end === -1 ? undefined : end).join('\n')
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
  assert.match(workflow, /HEAD_SHA: \$\{\{ github\.event\.workflow_run\.head_sha \|\| github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/)
  assert.match(workflow, /git checkout --detach "\$HEAD_SHA"/)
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
  assert.match(workflow, /name: Run unit coverage when the CI lane cannot be reused\n        if: steps\.classify\.outputs\.docs_only != 'true' && steps\.unit\.outputs\.reuse != 'true'\n        run: npm run test:coverage$/mu)
  assert.match(workflow, /coverage\/layered\.json/)
  assert.match(workflow, /HEAVY_BEFORE_ARTIFACT/)
  assert.match(workflow, /HEAVY_GAP_REPORT: \$\{\{ runner\.temp \}\}\/coverage-gaps\.txt/)
  assert.match(workflow, /HEAVY_RESULT_PATH/)
  assert.match(workflow, /if: \$\{\{ always\(\) && steps\.classify\.outputs\.docs_only != 'true' \}\}/)
  assert.match(workflow, /if: steps\.classify\.outputs\.docs_only != 'true'/)
  assert.match(workflow, /node "\$RUNNER_TEMP\/heavy-trusted\/scripts\/review\/gate-artifact\.mjs"/)
})

test('heavy workflow downloads the triggering CI unit artifact at a pinned SHA', () => {
  const uses = [...workflow.matchAll(/^\s+uses:\s+(\S+)(?:\s+#.*)?$/gm)].map((match) => match[1])
  assert.deepEqual(uses, ['actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093'])
  const download = stepBlock(workflow, 'Download the CI unit coverage')
  assert.match(download, /continue-on-error: true/)
  assert.match(download, /name: ci-unit-coverage/)
  assert.match(download, /path: \$\{\{ runner\.temp \}\}\/ci-unit/)
  assert.match(download, /run-id: \$\{\{ github\.event\.workflow_run\.id \}\}/)
  assert.match(download, /github-token: \$\{\{ github\.token \}\}/)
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
    '      - name: Verify npm configuration\n        if: steps.classify.outputs.docs_only != \'true\'\n        run: |\n',
    '      - name: Verify npm configuration\n        if: steps.classify.outputs.docs_only != \'true\'\n        run: |\n          set +e\n',
  )
  assert.match(stepBlock(loosenedVerify, 'Verify npm configuration'), /set \+e/)
})

test('heavy workflow carries no secrets and no unpinned action', () => {
  assert.doesNotMatch(workflow, /secrets\./)
  for (const match of workflow.matchAll(/^\s+uses:\s+(\S+)/gm)) {
    assert.match(match[1], /@[0-9a-f]{40}$/u, `heavy action is not pinned to a commit SHA: ${match[1]}`)
  }
})
