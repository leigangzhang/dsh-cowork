import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { failedSteps, heavyNightlyStepLabels } from '../../scripts/ci/nightly-issue-steps.mjs'
import { issueBody, ledgerGates, reportDecision } from '../../scripts/ci/nightly-issue-render.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const workflow = readFileSync(resolve(root, '.github/workflows/heavy-nightly.yml'), 'utf8')
const KEY_STEP_IDS = ['checkout', 'runner_vars', 'node_version', 'npm_cache', 'install', 'chromium', 'visual_baselines', 'git_defaults', 'heavy']
const STEP_PREFIX = /^(?:Checkout |Prepare |Set up |Install |Download |Run .+ mode$|Upload |Require )/u

/** The lines of the heavy-nightly job block. */
function jobBlock(source) {
  const lines = source.split('\n')
  const start = lines.findIndex((line) => line === '  heavy-nightly:')
  assert.notEqual(start, -1, 'workflow has no heavy-nightly job')
  const end = lines.findIndex((line, index) => index > start && /^ {2}[a-z-]+:$/u.test(line))
  return lines.slice(start, end === -1 ? lines.length : end).join('\n')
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

/** Step names in workflow order. */
function stepNames(source) {
  return [...source.matchAll(/^      - name: (.+)$/gmu)].map((match) => match[1].trim())
}

/** One steps-context JSON value with every key step successful unless overridden. */
function stepOutcomes(overrides = {}) {
  return JSON.stringify(Object.fromEntries(KEY_STEP_IDS.map((id) => [id, { outcome: 'success', ...overrides[id] }])))
}

test('heavy nightly runs daily on main with least privilege and one reporting job', () => {
  assert.match(workflow, /^name: Heavy Nightly$/m)
  assert.match(workflow, /^on:\n  schedule:\n    - cron: '5 15 \* \* \*'\n  workflow_dispatch:$/m)
  assert.match(workflow, /^permissions:\n  contents: read\n/m, 'workflow permissions start at contents: read')
  const beforeJobs = workflow.slice(0, workflow.indexOf('\njobs:\n'))
  assert.doesNotMatch(beforeJobs, /issues:/u, 'issues: write belongs on the job, not the workflow')
  assert.match(workflow, /^concurrency:\n  group: heavy-nightly\n  cancel-in-progress: false$/m)
  const job = jobBlock(workflow)
  assert.match(job, /^    name: Run the heavy nightly checks$/m)
  assert.match(job, /^    runs-on: \[self-hosted, heavy\]$/m)
  assert.match(job, /^    permissions:\n      contents: read\n      issues: write$/m)
  assert.match(job, /timeout-minutes: 240/)
  assert.match(job, /^      LOCAL_REPO: \$\{\{ vars\.HEAVY_REPO_PATH \}\}$/m)
  assert.match(workflow, /DSH_BIN_PATH: \$\{\{ vars\.DSH_BIN_PATH \}\}/)
  assert.doesNotMatch(workflow, /DSH_BIN_LATEST:/, 'require-vars writes the resolved dsh path to GITHUB_ENV')
  assert.doesNotMatch(workflow, /DSH_BIN_FLOOR:/, 'require-vars writes the resolved dsh path to GITHUB_ENV')
  assert.doesNotMatch(workflow, /\/Users\/ray\/bin\/dsh/, 'the workflow must not hardcode the dsh binary path')
  assert.doesNotMatch(workflow, /secrets\./, 'heavy nightly uses github.token, not repository secrets')
  assert.ok(!/^\s+uses:/mu.test(workflow), 'heavy-nightly must not download any action')
  assert.doesNotMatch(workflow, /statuses: write|checks: write|pull-requests: write/)
})

test('heavy nightly keeps its inline checkout as the first bootstrap step', () => {
  function assertCheckout(source) {
    assert.ok(!/^\s+uses:/mu.test(source), 'heavy-nightly must not use actions/checkout')
    const job = jobBlock(source)
    assert.equal(stepNames(job)[0], 'Checkout main', 'checkout must be the first heavy-nightly step')
    const stepsStart = job.indexOf('    steps:\n')
    const firstStepAt = job.indexOf('      - name: Checkout main')
    assert.ok(stepsStart >= 0 && firstStepAt > stepsStart)
    const between = job.slice(stepsStart + '    steps:\n'.length, firstStepAt)
    const nonComments = between.split('\n').filter((line) => line.trim() !== '' && !line.trim().startsWith('#'))
    assert.deepEqual(nonComments, [], 'nothing may run before checkout')
    const checkout = stepBlock(job, 'Checkout main')
    assert.match(checkout, /SOURCE_TOKEN: \$\{\{ github\.token \}\}/)
    assert.match(checkout, /local_repo="\$\{DSH_COWORK_LOCAL_REPO_PATH:-\}"/)
    assert.match(checkout, /local_repo_source="runner \.env variable DSH_COWORK_LOCAL_REPO_PATH"/)
    assert.match(checkout, /local_repo_source="repository variable HEAVY_REPO_PATH"/)
    assert.match(checkout, /case "\$LOCAL_REPO" in\n\s+''\)/u)
    assert.match(checkout, /repository variable HEAVY_REPO_PATH is not set and runner \.env variable DSH_COWORK_LOCAL_REPO_PATH is not set/u)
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
    assert.match(checkout, /trap - EXIT INT TERM/)
    assert.match(checkout, /printf '\[http\]\\n\\textraheader = AUTHORIZATION: basic %s\\n' "\$auth" > "\$config"/)
    assert.match(checkout, /git -c "include\.path=\$config" \\\n\s+fetch --no-tags "https:\/\/github\.com\/\$\{\{ github\.repository \}\}\.git" "\$GITHUB_SHA"/)
    assert.match(checkout, /rm -f "\$config"/)
    assert.doesNotMatch(checkout, /git -c "http\.extraheader/u, 'the token must not be passed as a git command-line value')
    assert.match(checkout, /git checkout --detach FETCH_HEAD/)
    assert.match(checkout, /test "\$\(git rev-parse HEAD\)" = "\$GITHUB_SHA"/, 'the checked-out commit must equal the run github.sha')
    assert.match(checkout, /git update-ref refs\/remotes\/origin\/main FETCH_HEAD/, 'origin/main must resolve in the local clone for --base origin/main')
    assert.doesNotMatch(checkout, /scripts\//, 'checkout runs before any repository script exists')
  }
  assertCheckout(workflow)
  const checkoutStep = stepBlock(workflow, 'Checkout main')
  const actionCheckout = workflow.replace(checkoutStep, [
    '      - name: Checkout main',
    '        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
    '        with:',
    '          ref: main',
    '          fetch-depth: 0',
  ].join('\n'))
  assert.throws(() => assertCheckout(actionCheckout), /uses:|actions\/checkout/u, 'an action checkout must turn the guard red')
  const stepBefore = workflow.replace('      - name: Checkout main\n', '      - name: Prepare workspace\n        run: echo hi\n\n      - name: Checkout main\n')
  assert.throws(() => assertCheckout(stepBefore), /Checkout main|nothing may run before checkout/u, 'a step before checkout must turn the guard red')
  const fetchMain = workflow.replace('"$GITHUB_SHA"', 'main')
  assert.throws(() => assertCheckout(fetchMain), /\$GITHUB_SHA/u, 'fetching main instead of github.sha must turn the guard red')
  const withoutBaseRef = workflow.replace('          git update-ref refs/remotes/origin/main FETCH_HEAD\n', '')
  assert.throws(() => assertCheckout(withoutBaseRef), /origin\/main/u, 'dropping the origin/main pin must turn the guard red')
  const wrongHeadCheck = workflow.replace('          test "$(git rev-parse HEAD)" = "$GITHUB_SHA"\n', '')
  assert.throws(() => assertCheckout(wrongHeadCheck), /rev-parse HEAD|github\.sha/u, 'dropping the HEAD check must turn the guard red')
  const withoutLocalSource = workflow.replace('          local_repo="${DSH_COWORK_LOCAL_REPO_PATH:-}"\n', '')
  assert.throws(() => assertCheckout(withoutLocalSource), /DSH_COWORK_LOCAL_REPO_PATH/u, 'dropping the local override must turn the guard red')
  const withoutEnvExport = workflow.replace("          printf 'LOCAL_REPO=%s\\nLOCAL_REPO_SOURCE=%s\\n' \"$LOCAL_REPO\" \"$local_repo_source\" >> \"$GITHUB_ENV\"\n", '')
  assert.throws(() => assertCheckout(withoutEnvExport), /GITHUB_ENV/u, 'dropping the path export must turn the guard red')
})

test('heavy nightly moves runner setup and lanes into scripts and keeps YAML to script calls', () => {
  function assertScripts(source) {
    const job = jobBlock(source)
    const fallbackSteps = new Set(['Prepare nightly issue', 'Prepare job summary', 'Require nightly success'])
    for (const name of stepNames(job)) {
      if (name === 'Checkout main') continue
      const run = stepRun(stepBlock(job, name))
      assert.notEqual(run, '', `${name} has no run command`)
      if (fallbackSteps.has(name)) {
        assert.match(run, /if \[ "\$CHECKOUT_OUTCOME" = "success" \] && \[ -f "\$script" \]/u, `${name} must branch on checkout success and the helper script existing`)
        assert.doesNotMatch(run, /\$LOCAL_REPO\/scripts\//u, `${name} must not depend on LOCAL_REPO scripts`)
        continue
      }
      const lines = run.split('\n').filter((line) => line !== '')
      assert.equal(lines.length, 1, `${name} has more than one run line: ${run}`)
      assert.doesNotMatch(run, /set -euo pipefail|\bif \[|\bfor |\bwhile |node --input-type=module|::error::/u, `${name} inlines shell logic`)
    }
    const runnerVars = stepBlock(job, 'Prepare runner variables')
    assert.match(runnerVars, /^        id: runner_vars$/m)
    assert.match(runnerVars, /^          DSH_BIN_PATH: \$\{\{ vars\.DSH_BIN_PATH \}\}$/m)
    assert.match(runnerVars, /^        run: node scripts\/ci\/heavy-nightly\.mjs require-vars$/m)
    assert.match(stepBlock(job, 'Prepare Node version'), /run: node scripts\/ci\/heavy-nightly\.mjs verify-node/)
    assert.match(stepBlock(job, 'Prepare npm cache'), /run: node scripts\/ci\/heavy-nightly\.mjs configure-npm-cache/)
    assert.match(stepBlock(job, 'Prepare visual baselines'), /run: node scripts\/lib\/heavy-visual-baselines\.mjs/)
    assert.match(stepBlock(job, 'Prepare git defaults'), /run: node scripts\/ci\/heavy-nightly\.mjs configure-git/)
    const lane = stepBlock(job, 'Run nightly mode')
    assert.match(lane, /^        id: heavy$/m)
    assert.match(lane, /^        continue-on-error: true$/m)
    assert.match(lane, /DSH_HOST_SMOKE_STRICT: "1"/)
    assert.match(lane, /DSH_E2E_STRICT: "1"/)
    assert.match(lane, /DSH_BROWSER_STRICT: "1"/)
    assert.match(lane, /DSH_COVERAGE_MERGE_ONLY: "1"/)
    assert.match(lane, /DSH_JOB_SUMMARY_EXTERNAL: "1"/)
    assert.match(lane, /^        run: npm run gates -- nightly --base origin\/main$/m)
    assert.doesNotMatch(lane, /DSH_BIN_LATEST|DSH_BIN_FLOOR/u, 'require-vars exports the resolved binary through GITHUB_ENV')
  }
  assertScripts(workflow)
  const runnerVars = stepBlock(workflow, 'Prepare runner variables')
  assert.throws(
    () => assertScripts(workflow.replace(runnerVars, runnerVars.replace('run: node scripts/ci/heavy-nightly.mjs require-vars', 'run: |\n          set -euo pipefail\n          test -n "$DSH_BIN_PATH"'))),
    /inlines shell logic|more than one run line|require-vars/u,
    'inline runner shell must turn the guard red',
  )
  assert.throws(
    () => assertScripts(workflow.replace('run: npm run gates -- nightly --base origin/main', 'run: echo skipped')),
    /gates -- nightly/u,
  )
})

test('heavy nightly has no separate unit step because the nightly aggregate runs test-unit', () => {
  function assertNoSeparateUnitStep(source) {
    const job = jobBlock(source)
    assert.equal(stepBlock(job, 'Run unit mode'), '', 'the workflow must not keep a separate Run unit mode step')
    assert.doesNotMatch(job, /^      - name: Run unit mode$/mu, 'the workflow must not keep a separate Run unit mode step')
    assert.doesNotMatch(job, /npm run test:unit\b/u, 'unit coverage runs through the test-unit gate inside Run nightly mode')
    assert.equal(Object.hasOwn(heavyNightlyStepLabels(), 'unit_coverage'), false, 'the step label list omits the removed unit step')
    assert.equal(Object.values(heavyNightlyStepLabels()).includes('Run unit mode'), false, 'the summary and issue labels omit Run unit mode')
  }
  assertNoSeparateUnitStep(workflow)
  const withUnitStep = workflow.replace(
    '      - name: Run nightly mode\n',
    [
      '      - name: Run unit mode',
      '        id: unit_coverage',
      '        env:',
      '          DSH_JOB_SUMMARY_EXTERNAL: "1"',
      '        run: npm run test:unit -- --summary',
      '',
      '      - name: Run nightly mode',
      '',
    ].join('\n'),
  )
  assert.throws(
    () => assertNoSeparateUnitStep(withUnitStep),
    /Run unit mode|test:unit/u,
    're-adding a separate unit step must turn the guard red',
  )
})

test('heavy nightly prepares visual baselines after Chromium and before the nightly lane', () => {
  function assertVisualBaselines(source) {
    const job = jobBlock(source)
    const step = stepBlock(job, 'Prepare visual baselines')
    assert.notEqual(step, '', 'workflow must contain the Prepare visual baselines step')
    assert.match(step, /^        id: visual_baselines$/m)
    assert.match(step, /^        run: node scripts\/lib\/heavy-visual-baselines\.mjs$/m)
    assert.doesNotMatch(step, /^        if:/m, 'Prepare visual baselines must use the default success path')
    const names = ['Install Chromium', 'Prepare visual baselines', 'Run nightly mode']
    const positions = names.map((name) => job.indexOf(`      - name: ${name}`))
    assert.ok(positions.every((position) => position >= 0), 'the baseline step must sit between Chromium and the nightly lane')
    assert.ok(positions.every((position, index) => index === 0 || position > positions[index - 1]), 'visual baselines must be prepared before Run nightly mode')
  }
  assertVisualBaselines(workflow)
  const step = stepBlock(workflow, 'Prepare visual baselines')
  assert.throws(
    () => assertVisualBaselines(workflow.replace(step, '')),
    /Prepare visual baselines/u,
    'removing the baseline step must turn the guard red',
  )
  assert.throws(
    () => assertVisualBaselines(workflow.replace('run: node scripts/lib/heavy-visual-baselines.mjs', 'run: rsync -a "$LOCAL_REPO/tests/visual/__screenshots__/" tests/visual/__screenshots__/')),
    /heavy-visual-baselines/u,
    'bypassing the shared helper must turn the guard red',
  )
  assert.throws(
    () => assertVisualBaselines(workflow.replace(step, step.replace('      - name: Prepare visual baselines', '      - name: Copy visual baselines'))),
    /Prepare visual baselines/u,
    'renaming the step outside the shared Prepare prefix must turn the guard red',
  )
  const movedStep = [
    '      - name: Prepare visual baselines',
    '        id: visual_baselines',
    '        run: node scripts/lib/heavy-visual-baselines.mjs',
  ].join('\n')
  const moved = workflow.replace(step, '').replace(
    '      - name: Prepare nightly issue\n',
    `${movedStep}\n\n      - name: Prepare nightly issue\n`,
  )
  assert.throws(
    () => assertVisualBaselines(moved),
    /before Run nightly mode/u,
    'moving the baseline step after the nightly lane must turn the guard red',
  )
})

test('heavy nightly reports every failed key step through the issue helper', () => {
  function assertIssueReporting(source) {
    const job = jobBlock(source)
    for (const id of KEY_STEP_IDS) {
      assert.ok(job.includes(`id: ${id}`), `key step ${id} must carry an id for the issue report`)
    }
    const issue = stepBlock(job, 'Prepare nightly issue')
    assert.match(issue, /^        id: report_issue$/m)
    assert.match(issue, /^        if: always\(\)$/m)
    assert.doesNotMatch(issue, /JOB_STATUS|job\.status/u, 'the issue reporter must not read job.status')
    assert.match(issue, /^          TRIGGER: \$\{\{ github\.event_name \}\}$/m)
    assert.match(issue, /^          STEP_OUTCOMES: \$\{\{ toJSON\(steps\) \}\}$/m)
    assert.match(issue, /^          CHECKOUT_OUTCOME: \$\{\{ steps\.checkout\.outcome \}\}$/m)
    assert.match(issue, /^        run: \|$/m)
    const issueRun = stepRun(issue)
    assert.ok(issueRun.includes(`node "$script" report-issue --label heavy-nightly --title 'heavy-nightly: main is red'`), 'the reporter calls the nightly script')
    assert.match(issueRun, /if \[ "\$CHECKOUT_OUTCOME" = "success" \] && \[ -f "\$script" \]/u, 'the reporter branches when checkout left no helper')
    assert.match(issueRun, /gh issue create --title 'heavy-nightly: main is red'/u, 'the fallback opens the issue directly')
    const final = stepBlock(job, 'Require nightly success')
    assert.match(final, /^        id: fail_job$/m)
    assert.match(final, /^        if: always\(\)$/m)
    assert.match(final, /^          CHECKOUT_OUTCOME: \$\{\{ steps\.checkout\.outcome \}\}$/m)
    assert.match(final, /^          JOB_STATUS: \$\{\{ job\.status \}\}$/m)
    assert.match(final, /^          HEAVY_OUTCOME: \$\{\{ steps\.heavy\.outcome \}\}$/m)
    const finalRun = stepRun(final)
    assert.ok(finalRun.includes('node "$script" fail-if-failed'), 'the final gate calls the nightly script when the checkout helper exists')
    assert.match(finalRun, /if \[ "\$CHECKOUT_OUTCOME" = "success" \] && \[ -f "\$script" \]/u, 'the final gate falls back when checkout left no helper')
  }
  assertIssueReporting(workflow)
  const issue = stepBlock(workflow, 'Prepare nightly issue')
  assert.throws(
    () => assertIssueReporting(workflow.replace(issue, issue.replace('        if: always()\n', '        if: success()\n'))),
    /if: always|always/u,
    'a success()-only reporter must turn the guard red',
  )
  assert.throws(
    () => assertIssueReporting(workflow.replace('          STEP_OUTCOMES: ${{ toJSON(steps) }}\n', '')),
    /STEP_OUTCOMES/u,
    'dropping the steps context must turn the guard red',
  )
  assert.throws(
    () => assertIssueReporting(workflow.replace('        id: install\n', '')),
    /key step install/u,
    'dropping a key step id must turn the guard red',
  )
  const final = stepBlock(workflow, 'Require nightly success')
  assert.throws(
    () => assertIssueReporting(workflow.replace(final, final.replace('            node "$script" fail-if-failed\n', ''))),
    /final gate calls the nightly script/u,
    'dropping the final helper call must turn the guard red',
  )
})

test('heavy nightly writes one unified job summary and keeps hand-written summaries out', () => {
  function assertSummary(source) {
    const job = jobBlock(source)
    const summary = stepBlock(job, 'Prepare job summary')
    assert.match(summary, /^        id: summary$/m)
    assert.match(summary, /^        if: always\(\)$/m)
    assert.match(summary, /^          JOB_STATUS: \$\{\{ job\.status \}\}$/m)
    assert.match(summary, /^          HEAVY_OUTCOME: \$\{\{ steps\.heavy\.outcome \}\}$/m)
    assert.match(summary, /^          STEP_OUTCOMES: \$\{\{ toJSON\(steps\) \}\}$/m)
    const summaryRun = stepRun(summary)
    assert.ok(summaryRun.includes('node "$script" write-summary'), 'the summary goes through the nightly helper when present')
    assert.match(summary, /^          CHECKOUT_OUTCOME: \$\{\{ steps\.checkout\.outcome \}\}$/m)
    assert.match(summaryRun, /if \[ "\$CHECKOUT_OUTCOME" = "success" \] && \[ -f "\$script" \]/u, 'the summary branches when checkout left no helper')
    assert.match(summaryRun, /GITHUB_STEP_SUMMARY/u, 'the fallback writes a degraded summary directly')
    assert.doesNotMatch(source, /\$\{\{.*rstrip.*\}\}/u, 'the workflow must not hand-write the normal summary')
    assert.doesNotMatch(source, /\$LOCAL_REPO\/scripts\//u, 'reporting must not depend on LOCAL_REPO scripts')
  }
  assertSummary(workflow)
  const summary = stepBlock(workflow, 'Prepare job summary')
  assert.throws(
    () => assertSummary(workflow.replace(summary, summary.replace('        if: always()\n', '        if: success()\n'))),
    /if: always|always/u,
    'a summary that skips failed jobs must turn the guard red',
  )
  assert.throws(
    () => assertSummary(workflow.replace('node "$script" write-summary', 'node "$script" report-issue')),
    /summary goes through|write-summary/u,
  )
})

test('heavy nightly step names keep the shared prefixes and stay unique', () => {
  function assertStepNames(source) {
    const names = stepNames(jobBlock(source))
    assert.ok(names.length >= 10, 'the workflow declares its steps')
    for (const name of names) assert.match(name, STEP_PREFIX, `step name prefix: ${name}`)
    assert.equal(new Set(names).size, names.length, 'step names must be unique')
  }
  assertStepNames(workflow)
  assert.throws(
    () => assertStepNames(workflow.replace('      - name: Prepare git defaults', '      - name: Configure git defaults')),
    /Configure git defaults|step name prefix/u,
    'a step name outside the shared prefixes must turn the guard red',
  )
})

test('heavy nightly step labels come from the workflow YAML and match the helper', () => {
  const reporting = new Set(['report_issue', 'summary', 'fail_job'])
  const entries = [...jobBlock(workflow).matchAll(/^      - name: (.+)\n((?:        .*\n)*)/gmu)]
    .map((match) => ({ name: match[1].trim(), id: /^        id: (\S+)$/mu.exec(match[2])?.[1] }))
    .filter((entry) => entry.id !== undefined && !reporting.has(entry.id))
  const expected = Object.fromEntries(entries.map((entry) => [entry.id, entry.name]))
  assert.deepEqual(heavyNightlyStepLabels(), expected)
  assert.throws(() => {
    const mutated = { ...expected, heavy: 'Run nightly mode (stale)' }
    assert.deepEqual(mutated, heavyNightlyStepLabels())
  }, 'a stale hand-written label must turn the step-list guard red')
})

test('the nightly issue decision names every failed step, including non-aggregate failures', () => {
  const steps = JSON.parse(stepOutcomes({ install: { outcome: 'failure' }, heavy: { outcome: 'failure' } }))
  const failures = failedSteps(steps)
  assert.deepEqual(failures.map((failure) => [failure.label, failure.outcome]), [
    ['Install dependencies', 'failure'],
    ['Run nightly mode', 'failure'],
  ])
  assert.equal(reportDecision({ steps }).red, true)
  assert.equal(reportDecision({ steps: JSON.parse(stepOutcomes()) }).red, false)
  assert.equal(reportDecision({ steps: JSON.parse(stepOutcomes({ heavy: { outcome: 'failure' } })) }).red, true)
  const body = issueBody({
    workflow: 'heavy-nightly',
    headSha: 'aabbccddeeff',
    runUrl: 'https://github.com/owner/repo/actions/runs/1',
    failures,
  })
  assert.match(body, /^## heavy-nightly failed on main$/m)
  assert.match(body, /^\*\*Result:\*\* ❌ failed — 2 step\(s\) failed, 0 gate\(s\) failed$/m)
  assert.match(body, /^### Failed steps\n- Install dependencies \(failure\)\n- Run nightly mode \(failure\)$/m)
  assert.match(body, /^### Gates$/m)
  assert.equal(failedSteps({ checkout: { outcome: 'skipped' } }).length, 0, 'skipped steps are not failures')
})

test('the nightly issue body names a reused floor gate and its reason', () => {
  const ledger = {
    mode: 'nightly',
    gates: [
      { id: 'test-host-smoke', state: 'passed' },
      {
        id: 'test-host-smoke-floor',
        state: 'reused',
        skipReason: 'floor == latest (dsh 0.2.1-rc.2); covered by test-host-smoke',
        reusedFrom: { runId: 'run-1', headSha: 'a'.repeat(40), gateId: 'test-host-smoke' },
      },
    ],
  }
  const body = issueBody({
    workflow: 'heavy-nightly',
    headSha: 'aabbccddeeff',
    runUrl: 'https://github.com/owner/repo/actions/runs/1',
    failures: [{ label: 'Run nightly mode', outcome: 'failure' }],
    gates: ledgerGates(ledger),
  })
  assert.match(body, /^### Reused \/ skipped by design\n- test-host-smoke-floor \(reused\): floor == latest \(dsh 0\.2\.1-rc\.2\); covered by test-host-smoke$/m)
  const passedFloor = issueBody({
    workflow: 'heavy-nightly',
    headSha: 'aabbccddeeff',
    runUrl: 'https://github.com/owner/repo/actions/runs/1',
    failures: [{ label: 'Run nightly mode', outcome: 'failure' }],
    gates: ledgerGates({ mode: 'nightly', gates: [{ id: 'test-host-smoke-floor', state: 'passed' }] }),
  })
  assert.doesNotMatch(passedFloor, /test-host-smoke-floor/u, 'a passed floor gate must not render as skipped')
})

test('the nightly issue reporter reads a reused floor gate from the workspace ledger', async () => {
  const fixture = await fakeGhFixture()
  const workspace = join(fixture.tmp, 'workspace')
  await mkdir(join(workspace, '.dsh-cowork', 'gates'), { recursive: true })
  await writeFile(join(workspace, '.dsh-cowork', 'gates', 'run.json'), JSON.stringify({
    mode: 'nightly',
    gates: [{
      id: 'test-e2e-floor',
      state: 'reused',
      skipReason: 'floor == latest (dsh 0.2.1-rc.2); covered by test-e2e',
      reusedFrom: { runId: 'run-1', headSha: 'a'.repeat(40), gateId: 'test-e2e' },
    }],
  }))
  try {
    const result = runStep(workflow, 'Prepare nightly issue', fixture, {
      GITHUB_WORKSPACE: workspace,
      JOB_STATUS: 'success',
      STEP_OUTCOMES: stepOutcomes({ heavy: { outcome: 'failure' } }),
    })
    assert.equal(result.status, 0, result.stderr)
    const calls = await readFile(fixture.log, 'utf8')
    assert.match(calls, /test-e2e-floor \(reused\): floor == latest \(dsh 0\.2\.1-rc\.2\); covered by test-e2e/)
  } finally {
    await fixture.cleanup()
  }
})

test('the nightly issue reporter writes a diagnostic body for a missing or unparseable ledger', async () => {
  const fixture = await fakeGhFixture()
  try {
    for (const [label, setup, expected] of [
      ['missing', async () => {}, /ledger missing: no gate ledger directory/u],
      ['invalid', async (workspace) => {
        await mkdir(join(workspace, '.dsh-cowork', 'gates'), { recursive: true })
        await writeFile(join(workspace, '.dsh-cowork', 'gates', 'run.json'), '{broken')
      }, /ledger unparseable: .*run\.json is not valid JSON/u],
    ]) {
      await writeFile(fixture.log, '')
      const workspace = join(fixture.tmp, `diagnostic-${label}`)
      await mkdir(workspace)
      await setup(workspace)
      const result = runStep(workflow, 'Prepare nightly issue', fixture, {
        GITHUB_WORKSPACE: workspace,
        JOB_STATUS: 'success',
        STEP_OUTCOMES: stepOutcomes(),
      })
      assert.equal(result.status, 0, `${label}: ${result.stderr}`)
      const calls = await readFile(fixture.log, 'utf8')
      assert.match(calls, /issue create --title heavy-nightly: main is red/u, `${label} must still write the issue`)
      assert.match(calls, /\*\*Result:\*\* ❌ failed — 0 step\(s\) failed, 0 gate\(s\) failed/u, `${label} Result must be failed`)
      assert.match(calls, /\*\*Failure class:\*\* gate fault/u, `${label} must classify a missing ledger as gate fault`)
      assert.match(calls, expected, `${label} must name what is missing`)
      assert.match(calls, /Step results: Checkout main=success; .*Run nightly mode=success/u, `${label} must list step outcomes`)
      assert.match(calls, /### Reproduce/u, `${label} must keep the shared template`)
    }
  } finally {
    await fixture.cleanup()
  }
})

test('the nightly issue decision names a failed visual baseline preparation', () => {
  const steps = JSON.parse(stepOutcomes({ visual_baselines: { outcome: 'failure' } }))
  const failures = failedSteps(steps)
  assert.deepEqual(failures.map((failure) => [failure.id, failure.label, failure.outcome]), [
    ['visual_baselines', 'Prepare visual baselines', 'failure'],
  ])
  const body = issueBody({
    workflow: 'heavy-nightly',
    headSha: 'aabbccddeeff',
    runUrl: 'https://github.com/owner/repo/actions/runs/1',
    failures,
  })
  assert.match(body, /^### Failed steps\n- Prepare visual baselines \(failure\)$/m)
})

test('the heavy nightly issue and summary fallbacks open an issue and write a summary without LOCAL_REPO', async () => {
  const fixture = await fakeGhFixture()
  const staleRepo = join(fixture.tmp, 'stale-repo')
  await mkdir(join(staleRepo, 'scripts/ci'), { recursive: true })
  await writeFile(join(staleRepo, 'scripts/ci/heavy-nightly.mjs'), 'process.exit(42)\n')
  try {
    for (const [label, repo] of [
      ['empty', ''],
      ['nonexistent', join(fixture.tmp, 'missing-repo')],
      ['outdated', staleRepo],
    ]) {
      await writeFile(fixture.log, '')
      const workspace = join(fixture.tmp, `workspace-${label}`)
      await mkdir(workspace)
      const result = runStep(workflow, 'Prepare nightly issue', fixture, {
        CHECKOUT_OUTCOME: 'failure',
        LOCAL_REPO: repo,
        JOB_STATUS: 'failure',
        STEP_OUTCOMES: stepOutcomes({ checkout: { outcome: 'failure' } }),
      }, workspace)
      assert.equal(result.status, 0, `${label}: ${result.stderr}`)
      const calls = await readFile(fixture.log, 'utf8')
      assert.match(calls, /issue create --title heavy-nightly: main is red/u, `${label} must still open the issue`)
      assert.match(calls, /checkout \(failure\)/u, `${label} must name the failed step`)
      assert.match(calls, /## heavy-nightly failed on main/u, `${label} must use the unified heading`)
      assert.match(calls, /\*\*Result:\*\* ❌ failed — 1 step\(s\) failed, 0 gate\(s\) failed/u, `${label} must derive Result from steps`)
      assert.match(calls, /\*\*Failure class:\*\* infrastructure/u, `${label} must mark the missing helper as infrastructure`)
      assert.match(calls, /### Failed steps/u, `${label} must keep the Failed steps section`)
    }
    await writeFile(fixture.log, '')
    const summaryWorkspace = join(fixture.tmp, 'workspace-summary')
    await mkdir(summaryWorkspace)
    const summaryPath = join(fixture.tmp, 'summary.md')
    await writeFile(summaryPath, '')
    const summaryResult = runStep(workflow, 'Prepare job summary', fixture, {
      CHECKOUT_OUTCOME: 'success',
      LOCAL_REPO: '',
      GITHUB_STEP_SUMMARY: summaryPath,
      JOB_STATUS: 'failure',
      STEP_OUTCOMES: stepOutcomes({ visual_baselines: { outcome: 'failure' } }),
    }, summaryWorkspace)
    assert.equal(summaryResult.status, 0, summaryResult.stderr)
    const summary = await readFile(summaryPath, 'utf8')
    assert.match(summary, /^## Run the heavy nightly checks$/m)
    assert.match(summary, /❌ failed/u)
    assert.match(summary, /visual_baselines \(failure\)/u)
    assert.match(summary, /actions\/runs\/1/u)
  } finally {
    await fixture.cleanup()
  }
})

test('a failed checkout ignores a stale helper in the workspace for issue, summary, and the final gate', async () => {
  const fixture = await fakeGhFixture()
  const stale = join(fixture.tmp, 'stale-workspace')
  await mkdir(join(stale, 'scripts/ci'), { recursive: true })
  await writeFile(join(stale, 'scripts/ci/heavy-nightly.mjs'), 'process.exit(42)\n')
  const summary = join(fixture.tmp, 'checkout-summary.md')
  await writeFile(summary, '')
  try {
    const issue = runStep(workflow, 'Prepare nightly issue', fixture, {
      CHECKOUT_OUTCOME: 'failure',
      JOB_STATUS: 'failure',
      STEP_OUTCOMES: stepOutcomes({ checkout: { outcome: 'failure' } }),
    }, stale)
    assert.equal(issue.status, 0, issue.stderr)
    const calls = await readFile(fixture.log, 'utf8')
    assert.match(calls, /issue create --title heavy-nightly: main is red/u)
    assert.match(calls, /### Failed steps\n- checkout \(failure\)/u)
    const summaryResult = runStep(workflow, 'Prepare job summary', fixture, {
      CHECKOUT_OUTCOME: 'failure',
      GITHUB_STEP_SUMMARY: summary,
      JOB_STATUS: 'failure',
      STEP_OUTCOMES: stepOutcomes({ checkout: { outcome: 'failure' } }),
    }, stale)
    assert.equal(summaryResult.status, 0, summaryResult.stderr)
    assert.match(await readFile(summary, 'utf8'), /checkout \(failure\)/u)
    const final = runStep(workflow, 'Require nightly success', fixture, {
      CHECKOUT_OUTCOME: 'failure',
      JOB_STATUS: 'failure',
      HEAVY_OUTCOME: 'skipped',
    }, stale)
    assert.notEqual(final.status, 0)
    assert.doesNotMatch(final.stderr, /ERR_MODULE_NOT_FOUND/u)
  } finally {
    await fixture.cleanup()
  }
})

test('a gh failure in the inline fallback fails the reporting step with its detail', async () => {
  const fixture = await fakeGhFixture()
  const workspace = join(fixture.tmp, 'workspace-gh-fail')
  await mkdir(workspace)
  try {
    const result = runStep(workflow, 'Prepare nightly issue', fixture, {
      FAKE_GH_FAIL: 'issue create',
      LOCAL_REPO: '',
      JOB_STATUS: 'failure',
      STEP_OUTCOMES: stepOutcomes({ install: { outcome: 'failure' } }),
    }, workspace)
    assert.notEqual(result.status, 0)
    assert.match(result.stdout, /bootstrap fallback/u)
    assert.match(result.stderr, /boom/u)
    const calls = await readFile(fixture.log, 'utf8')
    assert.match(calls, /issue create --title heavy-nightly: main is red/u)
  } finally {
    await fixture.cleanup()
  }
})

/** A workspace with a valid passing nightly ledger for green-run tests. */
async function greenWorkspace(fixture) {
  const workspace = join(fixture.tmp, 'green')
  await mkdir(join(workspace, '.dsh-cowork', 'gates'), { recursive: true })
  await writeFile(join(workspace, '.dsh-cowork', 'gates', 'run.json'), JSON.stringify({
    mode: 'nightly',
    gates: [{ id: 'heavy', state: 'passed' }],
  }))
  return workspace
}

async function fakeGhFixture() {
  const tmp = await mkdtemp(join(tmpdir(), 'cowork-heavy-nightly-'))
  const bin = join(tmp, 'bin')
  await mkdir(bin)
  const gh = join(bin, 'gh')
  await writeFile(gh, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'printf "%s\\n" "$*" >> "$FAKE_GH_LOG"',
    'if [ -n "${FAKE_GH_FAIL:-}" ] && [ "${1:-} ${2:-}" = "$FAKE_GH_FAIL" ]; then echo boom >&2; exit 1; fi',
    'if [ "${1:-}" = "api" ] && [ "${2:-}" = "user" ]; then',
    '  printf "%s" "${FAKE_GH_LOGIN:-github-actions[bot]}"',
    '  exit 0',
    'fi',
    'if [ "${1:-}" = "issue" ] && [ "${2:-}" = "list" ]; then',
    '  case " $* " in',
    '    *" --jq "*) printf "%s" "${FAKE_GH_OPEN_ISSUE:-}" ;;',
    '    *) printf "%s" "${FAKE_GH_ISSUES:-[]}" ;;',
    '  esac',
    '  exit 0',
    'fi',
    'exit 0',
    '',
  ].join('\n'))
  await chmod(gh, 0o755)
  const log = join(tmp, 'gh.log')
  await writeFile(log, '')
  return {
    tmp,
    log,
    env: {
      PATH: `${bin}${process.env.PATH === undefined ? '' : `:${process.env.PATH}`}`,
      FAKE_GH_LOG: log,
    },
    cleanup: () => rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  }
}

function runStep(source, name, fixture, extraEnv, cwd = root) {
  const script = stepRun(stepBlock(source, name))
  assert.notEqual(script, '', `step has no run block: ${name}`)
  return spawnSync('bash', ['-c', script], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      ...fixture.env,
      GH_TOKEN: 'test-token',
      GH_REPO: 'owner/repo',
      HEAD_SHA: 'aabbccddeeff',
      RUN_URL: 'https://github.com/owner/repo/actions/runs/1',
      CHECKOUT_OUTCOME: 'success',
      ...extraEnv,
    },
  })
}

test('a failed nightly creates the heavy-nightly issue when none is open', async () => {
  const fixture = await fakeGhFixture()
  try {
    const result = runStep(workflow, 'Prepare nightly issue', fixture, {
      JOB_STATUS: 'success',
      STEP_OUTCOMES: stepOutcomes({ heavy: { outcome: 'failure' } }),
    })
    assert.equal(result.status, 0, result.stderr)
    const calls = await readFile(fixture.log, 'utf8')
    assert.match(calls, /issue list --label heavy-nightly --state open/)
    assert.match(calls, /issue create --title heavy-nightly: main is red/)
    assert.match(calls, /--label heavy-nightly/)
    assert.match(calls, /\| aabbccddeeff \| https:\/\/github\.com\/owner\/repo\/actions\/runs\/1 \|/u)
    assert.match(calls, /\*\*Result:\*\* ❌ failed — 1 step\(s\) failed, 0 gate\(s\) failed/u)
    assert.match(calls, /Run nightly mode \(failure\)/)
    assert.doesNotMatch(calls, /issue comment/)
  } finally {
    await fixture.cleanup()
  }
})

test('a visual baseline failure creates the issue with its step name', async () => {
  const fixture = await fakeGhFixture()
  try {
    const result = runStep(workflow, 'Prepare nightly issue', fixture, {
      JOB_STATUS: 'failure',
      STEP_OUTCOMES: stepOutcomes({ visual_baselines: { outcome: 'failure' } }),
    })
    assert.equal(result.status, 0, result.stderr)
    const calls = await readFile(fixture.log, 'utf8')
    assert.match(calls, /issue create --title heavy-nightly: main is red/)
    assert.match(calls, /Prepare visual baselines \(failure\)/)
  } finally {
    await fixture.cleanup()
  }
})

test('an install failure creates the issue even though the aggregate never ran', async () => {
  const fixture = await fakeGhFixture()
  try {
    const result = runStep(workflow, 'Prepare nightly issue', fixture, {
      JOB_STATUS: 'failure',
      STEP_OUTCOMES: stepOutcomes({ install: { outcome: 'failure' } }),
    })
    assert.equal(result.status, 0, result.stderr)
    const calls = await readFile(fixture.log, 'utf8')
    assert.match(calls, /issue create --title heavy-nightly: main is red/)
    assert.match(calls, /Install dependencies \(failure\)/)
  } finally {
    await fixture.cleanup()
  }
})

test('a checkout failure still opens the issue through the bootstrap fallback', async () => {
  const fixture = await fakeGhFixture()
  const empty = join(fixture.tmp, 'empty')
  await mkdir(empty)
  try {
    const result = runStep(workflow, 'Prepare nightly issue', fixture, {
      CHECKOUT_OUTCOME: 'failure',
      JOB_STATUS: 'failure',
      STEP_OUTCOMES: stepOutcomes({ checkout: { outcome: 'failure' } }),
      LOCAL_REPO: root,
    }, empty)
    assert.equal(result.status, 0, result.stderr)
    const calls = await readFile(fixture.log, 'utf8')
    assert.match(calls, /issue create --title heavy-nightly: main is red/)
    assert.match(calls, /### Failed steps\n- checkout \(failure\)/)
  } finally {
    await fixture.cleanup()
  }
})

test('a failed nightly updates and comments the open heavy-nightly issue instead of opening another', async () => {
  const fixture = await fakeGhFixture()
  try {
    const result = runStep(workflow, 'Prepare nightly issue', fixture, {
      FAKE_GH_ISSUES: JSON.stringify([{ number: 42, author: { login: 'github-actions[bot]' }, createdAt: '2026-01-01T00:00:00Z' }]),
      JOB_STATUS: 'failure',
      STEP_OUTCOMES: stepOutcomes({ install: { outcome: 'failure' } }),
    })
    assert.equal(result.status, 0, result.stderr)
    const calls = await readFile(fixture.log, 'utf8')
    assert.match(calls, /issue edit 42 --title heavy-nightly: main is red --body /)
    assert.match(calls, /issue comment 42 --body /)
    assert.match(calls, /Install dependencies \(failure\)/)
    assert.doesNotMatch(calls, /issue create/)
  } finally {
    await fixture.cleanup()
  }
})

test('a recovered nightly comments the recovery run and commit and closes the open issue', async () => {
  const fixture = await fakeGhFixture()
  const workspace = await greenWorkspace(fixture)
  try {
    const result = runStep(workflow, 'Prepare nightly issue', fixture, {
      FAKE_GH_ISSUES: JSON.stringify([{ number: 42, author: { login: 'github-actions[bot]' }, createdAt: '2026-01-01T00:00:00Z' }]),
      GITHUB_WORKSPACE: workspace,
      JOB_STATUS: 'success',
      STEP_OUTCOMES: stepOutcomes(),
    })
    assert.equal(result.status, 0, result.stderr)
    const calls = await readFile(fixture.log, 'utf8')
    assert.match(calls, /issue comment 42 --body /)
    assert.match(calls, /issue close 42 --reason completed/)
    assert.match(calls, /passed again on `main`/)
    assert.match(calls, /Run: https:\/\/github\.com\/owner\/repo\/actions\/runs\/1/u)
    assert.match(calls, /Commit: aabbccddeeff/u)
  } finally {
    await fixture.cleanup()
  }
})

test('a failing step under job.status success renders Result failed without a success conclusion', async () => {
  const fixture = await fakeGhFixture()
  try {
    const result = runStep(workflow, 'Prepare nightly issue', fixture, {
      JOB_STATUS: 'success',
      STEP_OUTCOMES: stepOutcomes({ heavy: { outcome: 'failure' } }),
    })
    assert.equal(result.status, 0, result.stderr)
    const calls = await readFile(fixture.log, 'utf8')
    assert.match(calls, /\*\*Result:\*\* ❌ failed — 1 step\(s\) failed, 0 gate\(s\) failed/u)
    assert.doesNotMatch(calls, /Job status:/u)
    assert.doesNotMatch(calls, /\*\*Result:\*\*[^\n]*success|passed/u)
  } finally {
    await fixture.cleanup()
  }
})

test('a passing ledger verdict with an allowFailure failure stays green', async () => {
  const fixture = await fakeGhFixture()
  const workspace = join(fixture.tmp, 'green-allow-failure')
  await mkdir(join(workspace, '.dsh-cowork', 'gates'), { recursive: true })
  await writeFile(join(workspace, '.dsh-cowork', 'gates', 'run.json'), JSON.stringify({
    mode: 'nightly',
    summary: { verdict: 'passed' },
    gates: [{ id: 'test-e2e-bash', state: 'failed', exitCode: 1, command: { exitCode: 1 }, skipReason: '' }],
  }))
  try {
    const result = runStep(workflow, 'Prepare nightly issue', fixture, {
      GITHUB_WORKSPACE: workspace,
      STEP_OUTCOMES: stepOutcomes(),
    })
    assert.equal(result.status, 0, result.stderr)
    const calls = await readFile(fixture.log, 'utf8')
    assert.match(calls, /issue list --label heavy-nightly --state open/u)
    assert.doesNotMatch(calls, /issue (?:create|edit|comment|close)/u)
  } finally {
    await fixture.cleanup()
  }
})

test('the inline fallback lists unknown failed steps and marks infrastructure', async () => {
  const fixture = await fakeGhFixture()
  const workspace = join(fixture.tmp, 'workspace-fallback-unknown')
  await mkdir(workspace)
  try {
    const result = runStep(workflow, 'Prepare nightly issue', fixture, {
      LOCAL_REPO: '',
      STEP_OUTCOMES: JSON.stringify({
        ...JSON.parse(stepOutcomes({ install: { outcome: 'failure' } })),
        extra_probe: { outcome: 'failure' },
      }),
    }, workspace)
    assert.equal(result.status, 0, result.stderr)
    const calls = await readFile(fixture.log, 'utf8')
    assert.match(calls, /### Failed steps\n- install \(failure\)\n- extra_probe \(failure\)/u)
    assert.match(calls, /\*\*Failure class:\*\* infrastructure/u)
  } finally {
    await fixture.cleanup()
  }
})

test('a recovered nightly with no open issue makes no issue mutation', async () => {
  const fixture = await fakeGhFixture()
  const workspace = await greenWorkspace(fixture)
  try {
    const result = runStep(workflow, 'Prepare nightly issue', fixture, {
      GITHUB_WORKSPACE: workspace,
      JOB_STATUS: 'success',
      STEP_OUTCOMES: stepOutcomes(),
    })
    assert.equal(result.status, 0, result.stderr)
    const calls = await readFile(fixture.log, 'utf8')
    assert.match(calls, /issue list --label heavy-nightly --state open/)
    assert.doesNotMatch(calls, /issue (?:create|comment|close)/)
  } finally {
    await fixture.cleanup()
  }
})
