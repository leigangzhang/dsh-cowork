import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const workflow = readFileSync(resolve(root, '.github/workflows/ci.yml'), 'utf8')
const STEP_PREFIX = /^      - name: (?:Checkout |Prepare |Set up |Install |Download |Run .+ mode$|Upload |Require )/m

function jobsBlock(source) {
  const start = source.indexOf('\njobs:\n')
  assert.ok(start >= 0)
  return source.slice(start + 7)
}

function jobSection(source, name) {
  const block = jobsBlock(source)
  const marker = `  ${name}:\n`
  const start = block.indexOf(marker)
  assert.ok(start >= 0, `missing job ${name}`)
  const rest = block.slice(start)
  const next = rest.slice(marker.length).search(/\n  [a-z][a-z0-9-]*:\s*\n/)
  return next === -1 ? rest : rest.slice(0, marker.length + next + 1)
}

function stepBlock(job, name) {
  const start = job.indexOf(`      - name: ${name}\n`)
  assert.ok(start >= 0, `missing heavy step ${name}`)
  const rest = job.slice(start)
  const next = rest.slice(1).search(/\n      - name: /)
  return next === -1 ? rest : rest.slice(0, next + 1)
}

function stepNames(job) {
  return [...job.matchAll(/^      - name: (.+)$/gm)].map((match) => match[1].trim())
}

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

function assertHeavyJobEnv(source) {
  const heavy = jobSection(source, 'heavy')
  assert.match(heavy, /^    needs: \[scope, static, unit\]$/m)
  assert.match(heavy, /^    if: needs\.scope\.outputs\.heavy_run == 'true'$/m)
  assert.match(heavy, /^    runs-on: \[self-hosted, heavy\]$/m)
  assert.match(heavy, /^      LOCAL_REPO: \$\{\{ vars\.HEAVY_REPO_PATH \}\}$/m)
  assert.match(heavy, /^      BASE_SHA: \$\{\{ needs\.scope\.outputs\.base_sha \}\}$/m)
  assert.match(heavy, /^      HEAD_SHA: \$\{\{ github\.sha \}\}$/m)
  assert.doesNotMatch(heavy, /^    env:\n(?:      .*\n)*      HEAVY_COMMANDS_FILE:/m, 'HEAVY_COMMANDS_FILE must stay in step env')
  assert.doesNotMatch(heavy, /^    env:\n(?:      .*\n)*      HEAVY_GAP_REPORT:/m, 'HEAVY_GAP_REPORT must stay in step env')
  assert.match(stepBlock(heavy, 'Prepare runner'), /^          HEAVY_COMMANDS_FILE: \$\{\{ runner\.temp \}\}\/heavy-commands\.jsonl$/m)
  assert.match(stepBlock(heavy, 'Prepare runner'), /^          DSH_BIN_PATH: \$\{\{ vars\.DSH_BIN_PATH \}\}$/m)
  assert.match(stepBlock(heavy, 'Run heavy mode'), /^          HEAVY_COMMANDS_FILE: \$\{\{ runner\.temp \}\}\/heavy-commands\.jsonl$/m)
  assert.match(stepBlock(heavy, 'Run heavy mode'), /^          HEAVY_GAP_REPORT: \$\{\{ runner\.temp \}\}\/coverage-gaps\.txt$/m)
  assert.match(stepBlock(heavy, 'Prepare heavy result'), /^          HEAVY_COMMANDS_FILE: \$\{\{ runner\.temp \}\}\/heavy-commands\.jsonl$/m)
  assert.match(stepBlock(heavy, 'Prepare heavy result'), /^          HEAVY_GAP_REPORT: \$\{\{ runner\.temp \}\}\/coverage-gaps\.txt$/m)
  assert.match(stepBlock(heavy, 'Prepare heavy result'), /^          DSH_BIN_PATH: \$\{\{ vars\.DSH_BIN_PATH \}\}$/m)
  assert.doesNotMatch(heavy, /DSH_BIN_LATEST:/, 'the runner-local dsh export must not be overridden by a repository variable')
  assert.doesNotMatch(heavy, /\/Users\/ray\/Workspace\/dsh-cowork/)
}

test('the heavy job lives in ci.yml with repository-variable paths and merge-commit identity', () => {
  assertHeavyJobEnv(workflow)
  assert.throws(
    () => assertHeavyJobEnv(workflow.replace('      LOCAL_REPO: ${{ vars.HEAVY_REPO_PATH }}', '      LOCAL_REPO: /Users/ray/Workspace/dsh-cowork')),
    /LOCAL_REPO/u,
    'a hardcoded heavy checkout path must turn the guard red',
  )
  const prepareRunner = stepBlock(jobSection(workflow, 'heavy'), 'Prepare runner')
  assert.throws(
    () => assertHeavyJobEnv(workflow.replace(prepareRunner, prepareRunner.replace('          DSH_BIN_PATH: ${{ vars.DSH_BIN_PATH }}\n', ''))),
    /DSH_BIN_PATH/u,
    'dropping the repository dsh fallback must turn the guard red',
  )
})

test('heavy checkout is the inline bootstrap before any repository script exists', () => {
  function assertBootstrap(source) {
    const heavy = jobSection(source, 'heavy')
    assert.equal(stepNames(heavy)[0], 'Checkout merge commit', 'checkout must be the first heavy step')
    const stepsStart = heavy.indexOf('    steps:\n')
    const firstStepAt = heavy.indexOf('      - name: Checkout merge commit')
    assert.ok(stepsStart >= 0 && firstStepAt > stepsStart)
    assert.equal(heavy.slice(stepsStart + '    steps:\n'.length, firstStepAt).trim(), '', 'nothing may run before checkout')
    const checkout = stepBlock(heavy, 'Checkout merge commit')
    assert.match(checkout, /SOURCE_TOKEN: \$\{\{ github\.token \}\}/)
    assert.match(checkout, /local_repo="\$\{DSH_COWORK_LOCAL_REPO_PATH:-\}"/)
    assert.match(checkout, /local_repo_source="runner \.env variable DSH_COWORK_LOCAL_REPO_PATH"/)
    assert.match(checkout, /local_repo_source="repository variable HEAVY_REPO_PATH"/)
    assert.match(checkout, /case "\$LOCAL_REPO" in\n\s+''\)/u)
    assert.match(checkout, /must not start with '-'/u)
    assert.match(checkout, /must be an absolute path/u)
    assert.match(checkout, /must not contain control characters/u)
    assert.match(checkout, /test -d "\$LOCAL_REPO\/\.git" \|\|/)
    assert.match(checkout, /printf 'LOCAL_REPO=%s\\nLOCAL_REPO_SOURCE=%s\\n' "\$LOCAL_REPO" "\$local_repo_source" >> "\$GITHUB_ENV"/)
    assert.match(checkout, /find "\$GITHUB_WORKSPACE" -mindepth 1 -maxdepth 1 -exec rm -rf \{\} \+/)
    assert.match(checkout, /git clone --no-local --no-checkout "\$LOCAL_REPO" \./)
    assert.doesNotMatch(checkout, /--no-hardlinks/u, 'local hardlinks are unsafe with concurrent source changes')
    assert.match(checkout, /auth="\$\(printf 'x-access-token:%s' "\$SOURCE_TOKEN" \| base64 \| tr -d '\\n'\)"/)
    assert.match(checkout, /config="\$\(mktemp "\$\{RUNNER_TEMP:-\/tmp\}\/git-auth\.XXXXXX"\)"/)
    assert.match(checkout, /chmod 600 "\$config"/)
    assert.match(checkout, /trap 'rm -f "\$config"' EXIT/)
    assert.match(checkout, /trap 'rm -f "\$config"; exit 130' INT/)
    assert.match(checkout, /trap 'rm -f "\$config"; exit 143' TERM/)
    assert.match(checkout, /printf '\[http\]\\n\\textraheader = AUTHORIZATION: basic %s\\n' "\$auth" > "\$config"/)
    assert.match(checkout, /git -c "include\.path=\$config" \\\n\s+fetch --no-tags "https:\/\/github\.com\/\$\{\{ github\.repository \}\}\.git" "\$MERGE_REF"/)
    assert.match(checkout, /rm -f "\$config"/)
    assert.match(checkout, /trap - EXIT INT TERM/)
    assert.doesNotMatch(checkout, /git -c "http\.extraheader/u, 'the token must not be passed as a git command-line value')
    assert.match(checkout, /git checkout --detach FETCH_HEAD/)
    assert.doesNotMatch(checkout, /scripts\//, 'checkout runs before any repository script exists')
  }
  assertBootstrap(workflow)
  const heavy = jobSection(workflow, 'heavy')
  const checkout = stepBlock(heavy, 'Checkout merge commit')
  const scriptFirst = workflow.replace(checkout, '      - name: Checkout merge commit\n        env:\n          SOURCE_TOKEN: ${{ github.token }}\n        run: node scripts/ci/heavy-prepare.mjs')
  assert.throws(() => assertBootstrap(scriptFirst), 'a script-based first step must turn the guard red')
  const trapLines = "          trap 'rm -f \"$config\"' EXIT\n          trap 'rm -f \"$config\"; exit 130' INT\n          trap 'rm -f \"$config\"; exit 143' TERM\n"
  const withoutTrap = workflow.replace(trapLines, '')
  assert.throws(() => assertBootstrap(withoutTrap), /trap/u, 'dropping the cleanup trap must turn the guard red')
  const withoutExit = workflow.replace("          trap 'rm -f \"$config\"; exit 130' INT\n", "          trap 'rm -f \"$config\"' INT\n")
  assert.throws(() => assertBootstrap(withoutExit), /exit 130/u, 'dropping exit from the INT trap must turn the guard red')
  const withHeaderArg = workflow.replace('          git checkout --detach FETCH_HEAD\n', '          git -c "http.extraheader=AUTHORIZATION: basic $auth" fetch\n          git checkout --detach FETCH_HEAD\n')
  assert.throws(() => assertBootstrap(withHeaderArg), /token must not be passed/u, 'putting the token in git arguments must turn the guard red')
  const heavyCheckout = '      - name: Checkout merge commit\n        id: checkout\n        env:\n          SOURCE_TOKEN: ${{ github.token }}\n'
  const stepBefore = workflow.replace(heavyCheckout, `      - name: Prepare workspace\n        run: node scripts/ci/heavy-prepare.mjs\n\n${heavyCheckout}`)
  assert.throws(() => assertBootstrap(stepBefore), 'a script step before checkout must turn the guard red')
})

test('heavy prepare, visual baselines, and unit reuse run through scripts/ci', () => {
  function assertHeavyScripts(source) {
    const heavy = jobSection(source, 'heavy')
    assert.match(stepBlock(heavy, 'Prepare runner'), /run: node scripts\/ci\/heavy-prepare\.mjs/)
    assert.match(stepBlock(heavy, 'Install dependencies'), /npm ci --prefer-offline --no-audit --no-fund/)
    assert.match(stepBlock(heavy, 'Install dependencies'), /npx playwright install chromium/)
    assert.match(stepBlock(heavy, 'Prepare visual baselines'), /run: node scripts\/lib\/heavy-visual-baselines\.mjs/)

    const identity = stepBlock(heavy, 'Prepare pre-run identity')
    assert.match(identity, /node scripts\/review\/gate-artifact\.mjs --base "\$BASE_SHA" --head "\$HEAD_SHA" > "\$RUNNER_TEMP\/heavy-artifact\.before\.json"/)

    const reuse = stepBlock(heavy, 'Prepare unit coverage reuse')
    assert.match(reuse, /id: unit/)
    assert.match(reuse, /node scripts\/ci\/heavy-unit-coverage\.mjs --unit-dir "\$UNIT_DIR" --artifact "\$BEFORE_ARTIFACT" --github-output/)
    assert.match(reuse, /UNIT_DIR: \$\{\{ runner\.temp \}\}\/test-unit/)
    assert.match(reuse, /BEFORE_ARTIFACT: \$\{\{ runner\.temp \}\}\/heavy-artifact\.before\.json/)
  }
  assertHeavyScripts(workflow)
  assert.throws(
    () => assertHeavyScripts(workflow.replace('run: node scripts/lib/heavy-visual-baselines.mjs', 'run: rsync -a "$LOCAL_REPO/tests/visual/__screenshots__/" tests/visual/__screenshots__/')),
    /heavy-visual-baselines/u,
  )
})

test('heavy consumes the same-run unit artifact and falls back to the unit lane only on a reuse miss', () => {
  function assertUnitReuse(source) {
    const heavy = jobSection(source, 'heavy')
    const download = stepBlock(heavy, 'Download test-unit')
    assert.match(download, /uses: actions\/download-artifact@[0-9a-f]{40}/)
    assert.match(download, /^          name: test-unit$/m)
    assert.match(download, /^          path: \$\{\{ runner\.temp \}\}\/test-unit$/m)
    const fallback = stepBlock(heavy, 'Run unit mode')
    assert.match(fallback, /^        if: steps\.unit\.outputs\.reuse == 'false'$/m)
    assert.match(fallback, /run: npm run gates -- unit --base "\$BASE_SHA"/)
    const order = ['Download test-unit', 'Prepare unit coverage reuse', 'Run unit mode', 'Run heavy mode']
      .map((name) => heavy.indexOf(`      - name: ${name}`))
    assert.ok(order.every((index) => index >= 0) && order.every((index, i) => i === 0 || index > order[i - 1]), 'unit coverage must be downloaded and validated before the lanes')
  }
  assertUnitReuse(workflow)
  assert.throws(
    () => assertUnitReuse(workflow.replace("        if: steps.unit.outputs.reuse == 'false'\n", '')),
    /reuse/u,
    'an unconditional unit fallback must turn the guard red',
  )
  assert.throws(
    () => assertUnitReuse(workflow.replace('          name: test-unit\n          path: ${{ runner.temp }}/test-unit', '          name: ci-unit-coverage\n          path: ${{ runner.temp }}/test-unit')),
    /test-unit/u,
  )
})

test('heavy runs one aggregate and writes its result artifact without publishing status', () => {
  function assertHeavyAggregate(source) {
    const heavy = jobSection(source, 'heavy')
    const lane = stepBlock(heavy, 'Run heavy mode')
    assert.match(lane, /DSH_HOST_SMOKE_STRICT: "1"/)
    assert.match(lane, /DSH_E2E_STRICT: "1"/)
    assert.match(lane, /DSH_BROWSER_STRICT: "1"/)
    assert.match(lane, /DSH_COVERAGE_MERGE_ONLY: "1"/)
    assert.match(lane, /run: npm run gates -- heavy --base "\$BASE_SHA" --commands-file "\$HEAVY_COMMANDS_FILE"/)
    assert.doesNotMatch(heavy, /npm run (?:typecheck|build|test:host-smoke|coverage:layered|coverage:gaps|test:e2e(?::bash)?|check:transcripts|invariant-delta)\b/u)

    const publish = stepBlock(heavy, 'Prepare heavy result')
    assert.match(publish, /^        if: always\(\) && steps\.checkout\.outcome == 'success'$/m)
    assert.match(publish, /GH_TOKEN: \$\{\{ github\.token \}\}/)
    assert.match(publish, /GITHUB_REPOSITORY: \$\{\{ github\.repository \}\}/)
    assert.match(publish, /HEAVY_WORKSPACE: \$\{\{ github\.workspace \}\}/)
    assert.match(publish, /HEAVY_BASE_REF: \$\{\{ needs\.scope\.outputs\.base_sha \}\}/)
    assert.match(publish, /HEAVY_BEFORE_ARTIFACT: \$\{\{ runner\.temp \}\}\/heavy-artifact\.before\.json/)
    assert.match(publish, /HEAVY_RESULT_PATH: \$\{\{ github\.workspace \}\}\/heavy-result\/heavy-result\.json/)
    assert.match(publish, /run: node scripts\/ci\/publish-heavy\.mjs/)
    assert.doesNotMatch(heavy, /statuses: write|checks: write|gh pr comment|gh pr edit/)
    assert.doesNotMatch(heavy, /secrets\./)
  }
  assertHeavyAggregate(workflow)
  assert.throws(
    () => assertHeavyAggregate(workflow.replace('          HEAVY_BASE_REF: ${{ needs.scope.outputs.base_sha }}\n', '')),
    /HEAVY_BASE_REF/u,
    'dropping the pre-run base identity must turn the guard red',
  )
  assert.throws(
    () => assertHeavyAggregate(workflow.replace('run: node scripts/ci/publish-heavy.mjs', 'run: echo skipped')),
    /publish-heavy/u,
  )
})

test('a failed heavy checkout writes the bootstrap summary without reading workspace scripts', () => {
  const heavy = jobSection(workflow, 'heavy')
  const bootstrap = stepBlock(heavy, 'Prepare checkout summary')
  assert.match(bootstrap, /^        if: always\(\) && steps\.checkout\.outcome != 'success'$/m)
  assert.match(stepBlock(heavy, 'Prepare heavy result'), /^        if: always\(\) && steps\.checkout\.outcome == 'success'$/m)
  assert.match(stepBlock(heavy, 'Upload heavy-result'), /^        if: always\(\) && steps\.checkout\.outcome == 'success'$/m)
  const tmp = mkdtempSync(join(tmpdir(), 'cowork-heavy-bootstrap-'))
  try {
    mkdirSync(join(tmp, 'scripts/ci'), { recursive: true })
    const marker = join(tmp, 'stale-script-ran')
    const stale = join(tmp, 'scripts/ci/publish-heavy.mjs')
    writeFileSync(stale, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, 'ran')\nprocess.exit(42)\n`)
    const summary = join(tmp, 'summary.md')
    const run = stepRun(bootstrap)
    const result = spawnSync('bash', ['-c', run], {
      cwd: tmp,
      encoding: 'utf8',
      env: {
        ...process.env,
        CHECKOUT_OUTCOME: 'failure',
        GITHUB_STEP_SUMMARY: summary,
        RUNNER_NAME: 'heavy-runner',
      },
    })
    assert.notEqual(result.status, 0, 'the bootstrap summary step must preserve the failed job state')
    const text = readFileSync(summary, 'utf8')
    assert.match(text, /^## Run host checks on the heavy runner$/m)
    assert.match(text, /Checkout merge commit/u)
    assert.match(text, /failure/u)
    assert.equal(existsSync(marker), false, 'the bootstrap must not execute a stale workspace script')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('heavy step names keep the shared prefixes and the job uses only pinned artifact actions', () => {
  function assertStepNames(source) {
    const names = stepNames(jobSection(source, 'heavy'))
    assert.deepEqual(names, [
      'Checkout merge commit',
      'Prepare checkout summary',
      'Prepare runner',
      'Install dependencies',
      'Prepare visual baselines',
      'Prepare pre-run identity',
      'Download test-unit',
      'Prepare unit coverage reuse',
      'Run unit mode',
      'Run heavy mode',
      'Prepare heavy result',
      'Upload heavy-result',
    ])
    for (const name of names) assert.match(`      - name: ${name}`, STEP_PREFIX, `step name prefix: ${name}`)
  }
  assertStepNames(workflow)
  assert.throws(
    () => assertStepNames(workflow.replace('      - name: Prepare heavy result', '      - name: Publish heavy result')),
    /Prepare heavy result|Publish/u,
    'a step name outside the shared prefixes must turn the guard red',
  )

  function assertActions(source) {
    const heavy = jobSection(source, 'heavy')
    const uses = [...heavy.matchAll(/^\s+uses:\s+(\S+)(?:\s+#.*)?$/gm)].map((match) => match[1])
    assert.deepEqual(uses.map((use) => use.split('@')[0]).sort(), ['actions/download-artifact', 'actions/upload-artifact'])
    for (const use of uses) assert.match(use, /^[^@]+@[0-9a-f]{40}$/u)
  }
  assertActions(workflow)
  assert.throws(
    () => assertActions(workflow.replace('      - name: Prepare runner\n', '      - name: Set up checkout\n        uses: actions/checkout@v4\n\n      - name: Prepare runner\n')),
    /checkout@v4|download-artifact|upload-artifact/u,
  )
})
