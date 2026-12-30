import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decideHeavy } from '../../scripts/ci/classify-change.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const read = (rel) => readFileSync(resolve(root, rel), 'utf8')
const workflow = read('.github/workflows/ci.yml')

const JOB_IDS = ['scope', 'static', 'unit', 'heavy', 'pr-gate', 'base-recheck']
const JOB_NAMES = {
  scope: 'Scope the change',
  static: 'Run static checks',
  unit: 'Run unit tests with coverage',
  heavy: 'Run host checks on the heavy runner',
  'pr-gate': 'Require all checks to pass',
  'base-recheck': 'Invalidate stale PR verdicts',
}
const REMOVED_WORKFLOWS = ['pre-merge.yml', 'heavy.yml', 'heavy-comment.yml', 'gate-artifact-v2.yml', 'base-recheck.yml']
const REMOVED_SCRIPTS = ['publish-gate.mjs', 'publish-pre-merge.mjs', 'publish-heavy-comment.mjs', 'resolve-heavy-pr.mjs']

function jobsBlock(source) {
  const marker = '\njobs:\n'
  const start = source.indexOf(marker)
  assert.ok(start >= 0, 'workflow has no jobs block')
  return source.slice(start + marker.length)
}

function jobIds(source) {
  return [...jobsBlock(source).matchAll(/^  ([a-z][a-z0-9-]*):\s*$/gm)].map((match) => match[1])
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
  assert.ok(start >= 0, `missing step ${name}`)
  const rest = job.slice(start)
  const next = rest.slice(1).search(/\n      - name: /)
  return next === -1 ? rest : rest.slice(0, next + 1)
}

function assertPositiveIfConditions(source) {
  const lines = source.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const match = /^(\s*)if:(.*)$/.exec(line)
    if (match === null || !match[2].includes('!=')) continue
    const sameLineComment = match[2].includes('#')
    const previous = index > 0 ? lines[index - 1].trimStart() : ''
    const previousComment = previous.startsWith('#')
    assert.ok(sameLineComment || previousComment, `if condition uses != without an exception comment: ${line.trim()}`)
  }
}

function assertJobTable(source) {
  assert.deepEqual(jobIds(source), JOB_IDS, 'the workflow owns exactly the six CI jobs')
  for (const id of JOB_IDS) {
    assert.match(jobSection(source, id), new RegExp(`^    name: ${JOB_NAMES[id]}$`, 'm'), `job ${id} name`)
  }
}

test('the CI workflow owns exactly six jobs with the documented ids and names', () => {
  assertJobTable(workflow)
  assert.throws(
    () => assertJobTable(workflow.replace('name: Require all checks to pass', 'name: pr-gate')),
    /job pr-gate name/u,
    'a renamed required check must turn the guard red',
  )
})

test('triggers are PR events including labels plus push to main, with no manual dispatch', () => {
  function assertTriggers(source) {
    const onBlock = /^on:\n[\s\S]*?(?=^permissions:$)/m.exec(source)
    assert.ok(onBlock, 'workflow must define on: before permissions:')
    assert.equal(
      onBlock[0].trimEnd(),
      "on:\n  pull_request:\n    branches: [main, 'plan/**']\n    types: [opened, synchronize, reopened, ready_for_review, labeled]\n  push:\n    branches: [main]",
    )
    assert.doesNotMatch(source, /pull_request_target/)
    assert.doesNotMatch(source, /^  workflow_dispatch:/m)
  }
  assertTriggers(workflow)
  assert.throws(
    () => assertTriggers(workflow.replace('ready_for_review, labeled]', 'ready_for_review]')),
    /AssertionError|types/u,
    'dropping the labeled trigger must turn the guard red',
  )
  assert.throws(
    () => assertTriggers(workflow.replace('  push:\n    branches: [main]', "  push:\n    branches: [main, 'plan/**']")),
    /AssertionError/u,
    'widening the push trigger beyond main must turn the guard red',
  )
  assert.throws(
    () => assertTriggers(workflow.replace('  push:\n    branches: [main]\n', "  push:\n    branches: [main]\n    paths: ['docs/**']\n")),
    /AssertionError/u,
    'adding a paths filter to push must turn the guard red',
  )
  assert.throws(
    () => assertTriggers(workflow.replace('on:\n', "on:\n  schedule:\n    - cron: '0 0 * * *'\n")),
    /AssertionError/u,
    'adding a schedule trigger under on must turn the guard red',
  )
  assert.throws(
    () => assertTriggers(workflow.replace('permissions:\n', '  workflow_dispatch:\n\npermissions:\n')),
    /workflow_dispatch/u,
  )
})

test('the workflow keeps least privilege and only base-recheck reads the label token', () => {
  function assertPrivileges(source) {
    assert.match(source, /^permissions:\n  contents: read$/m)
    assert.match(
      source,
      /^concurrency:\n  group: ci-\$\{\{ github\.event\.pull_request\.number \|\| github\.ref \}\}\n  cancel-in-progress: true$/m,
    )
    assert.match(source, /^env:\n  MERGE_REF: \$\{\{ github\.sha \}\}$/m)
    assert.doesNotMatch(source, /write-all/)
    const base = jobSection(source, 'base-recheck')
    assert.match(base, /^    permissions:\n      contents: read\n      pull-requests: read$/m)
    assert.match(base, /GH_TOKEN: \$\{\{ secrets\.RECHECK_LABEL_TOKEN \}\}/)
    for (const id of ['scope', 'static', 'unit', 'heavy', 'pr-gate']) {
      assert.doesNotMatch(jobSection(source, id), /secrets\./, `PR job ${id} must not read secrets`)
    }
    assert.doesNotMatch(source, /statuses: write|checks: write/)
  }
  assertPrivileges(workflow)
  assert.throws(
    () => assertPrivileges(workflow.replace('    timeout-minutes: 5\n    steps:\n      - name: Checkout merge commit', '    timeout-minutes: 5\n    steps:\n      - name: Checkout merge commit\n        env:\n          TOKEN: ${{ secrets.OTHER_TOKEN }}')),
    /secrets/u,
    'a secret in a PR job must turn the guard red',
  )
  assert.throws(
    () => assertPrivileges(workflow.replace('permissions:\n  contents: read\n', 'permissions: write-all\n')),
    /contents: read/u,
  )
})

test('the job graph routes skips through scope and gates the PR with every blocking job', () => {
  function assertGraph(source) {
    const scope = jobSection(source, 'scope')
    assert.match(scope, /^    if: github\.event_name == 'pull_request'$/m)
    assert.doesNotMatch(scope, /^    needs:/m)
    for (const output of ['base_sha', 'head_sha', 'docs_only', 'core_only', 'heavy', 'heavy_run']) {
      assert.match(scope, new RegExp(`^      ${output}: \\$\\{\\{ steps\\.scope\\.outputs\\.${output} \\}\\}$`, 'm'), `scope output ${output}`)
    }

    const staticJob = jobSection(source, 'static')
    assert.match(staticJob, /^    if: github\.event_name == 'pull_request'$/m)
    assert.doesNotMatch(staticJob, /^    needs:/m)

    const unit = jobSection(source, 'unit')
    assert.match(unit, /^    needs: scope$/m)
    assert.match(unit, /^    if: needs\.scope\.outputs\.docs_only == 'false'$/m)

    const heavy = jobSection(source, 'heavy')
    assert.match(heavy, /^    needs: \[scope, static, unit\]$/m)
    assert.match(heavy, /^    if: needs\.scope\.outputs\.heavy_run == 'true'$/m)
    assert.match(heavy, /^    runs-on: \[self-hosted, heavy\]$/m)

    const prGate = jobSection(source, 'pr-gate')
    assert.match(prGate, /^    needs: \[scope, static, unit, heavy\]$/m)
    assert.match(prGate, /^    if: \$\{\{ !cancelled\(\) && github\.event_name == 'pull_request' \}\}$/m)

    const base = jobSection(source, 'base-recheck')
    assert.match(base, /^    if: github\.event_name == 'push'$/m)
  }
  assertGraph(workflow)
  assert.throws(
    () => assertGraph(workflow.replace('    needs: [scope, static, unit, heavy]', '    needs: [scope, static, unit]')),
    /needs/u,
    'dropping heavy from pr-gate must turn the guard red',
  )
  assert.throws(
    () => assertGraph(workflow.replace('    if: github.event_name == \'push\'', '    if: always()')),
    /event_name == 'push'/u,
    'base-recheck must stay push-only',
  )
  assert.throws(
    () => assertGraph(workflow.replace('    if: needs.scope.outputs.heavy_run == \'true\'', '    if: always()')),
    /heavy_run/u,
  )
  assert.throws(
    () => assertGraph(workflow.replace('    runs-on: [self-hosted, heavy]', '    runs-on: ubuntu-latest')),
    /self-hosted, heavy/u,
  )
})

test('if conditions prefer == and allow != only with a comment exception', () => {
  assertPositiveIfConditions(workflow)
  assert.throws(
    () => assertPositiveIfConditions(workflow.replace(
      "    if: github.event_name == 'push'",
      "    if: github.event_name != 'pull_request'",
    )),
    /if condition uses != without an exception comment/,
    'an uncommented != condition must turn the guard red',
  )
  assert.doesNotThrow(
    () => assertPositiveIfConditions(workflow.replace(
      "    if: github.event_name == 'push'",
      "    # base-recheck is push-only\n    if: github.event_name != 'pull_request'",
    )),
    'a condition with a preceding exception comment must stay allowed',
  )
})

test('the unit checkout fetches full history for fallow hotspot analysis', () => {
  function assertUnitCheckout(source) {
    const checkout = stepBlock(jobSection(source, 'unit'), 'Checkout merge commit')
    assert.match(checkout, /^          fetch-depth: 0$/m)
    assert.match(jobSection(source, 'unit'), /# fallow's change-hotspot analysis needs full history/u)
  }
  assertUnitCheckout(workflow)
  const unit = jobSection(workflow, 'unit')
  const shallowUnit = workflow.replace(unit, unit.replace('          fetch-depth: 0', '          fetch-depth: 2'))
  assert.throws(
    () => assertUnitCheckout(shallowUnit),
    /fetch-depth: 0|change-hotspot analysis/u,
    'a shallow unit checkout must turn the guard red',
  )
})

test('the static checkout fetches full history for sync/ and plan/ PR heads', () => {
  // GitHub 表达式的 startsWith 不区分大小写，SYNC/ 或 PLAN/ 也会取完整历史；checker 只把小写前缀当同步/集成分支，不影响规则结果。
  const expected = "          fetch-depth: ${{ (startsWith(github.event.pull_request.head.ref, 'sync/') || startsWith(github.event.pull_request.head.ref, 'plan/')) && '0' || 2 }}"
  const syncOnly = "          fetch-depth: ${{ startsWith(github.event.pull_request.head.ref, 'sync/') && '0' || 2 }}"
  function assertStaticCheckout(source) {
    const staticJob = jobSection(source, 'static')
    const checkout = stepBlock(staticJob, 'Checkout merge commit')
    assert.ok(checkout.includes(`${expected}\n`), 'sync and plan PRs need full history while other PRs keep fetch-depth 2')
    assert.doesNotMatch(staticJob, /run:.*github\.event\.pull_request\.head\.ref/u, 'the branch name stays in the expression, not in a shell command')
  }
  assertStaticCheckout(workflow)
  assert.throws(
    () => assertStaticCheckout(workflow.replace(expected, "          fetch-depth: ${{ (startsWith(github.event.pull_request.head.ref, 'sync/') || startsWith(github.event.pull_request.head.ref, 'plan/')) && 0 || 2 }}")),
    /full history|fetch-depth/u,
    'numeric 0 is falsy in GitHub expressions and would always yield 2',
  )
  assert.throws(
    () => assertStaticCheckout(workflow.replace(expected, syncOnly)),
    /full history|fetch-depth/u,
    'an integration PR checkout that omits plan/ must turn the guard red',
  )
  assert.throws(
    () => assertStaticCheckout(workflow.replace(expected, '          fetch-depth: 2')),
    /full history|fetch-depth/u,
    'a shallow static checkout must turn the guard red',
  )
})

test('scope and pr-gate call the batch 2 scripts and lanes call gates', () => {
  function assertScripts(source) {
    const scope = jobSection(source, 'scope')
    const classify = stepBlock(scope, 'Run scope mode')
    assert.match(classify, /^          BASE_REF: \$\{\{ github\.base_ref \}\}$/m)
    assert.match(scope, /run: \|\n(?:[\s\S]*?)node scripts\/ci\/classify-change\.mjs --base "\$base" --head "\$head" --github-output/)
    for (const env of [
      'EVENT_NAME: ${{ github.event_name }}',
      'HEAD_REF: ${{ github.head_ref }}',
      'HEAVY_AUTO: ${{ vars.HEAVY_AUTO }}',
      'HEAVY_LABEL: ${{ contains(github.event.pull_request.labels.*.name, \'heavy\') }}',
    ]) {
      assert.ok(scope.includes(env), `scope is missing env ${env}`)
    }
    assert.doesNotMatch(scope, /heavy=required|heavy_run=false/, 'the heavy decision belongs to classify-change')

    const staticJob = jobSection(source, 'static')
    assert.match(staticJob, /run: npm run gates -- static --base "\$\(git rev-parse HEAD\^1\)"/)
    assert.doesNotMatch(staticJob, /run: npm run check:repo-rules$/)
    assert.match(staticJob, /^          PLAN_CHECK_HEAD_REF: \$\{\{ github\.event\.pull_request\.head\.ref \}\}$/m)
    assert.match(staticJob, /^          PLAN_CHECK_BASE_REF: \$\{\{ github\.event\.pull_request\.base\.ref \}\}$/m)
    assert.doesNotMatch(staticJob, /^    permissions:/m, 'static must not add permissions')
    assert.doesNotMatch(staticJob, /github\.event\.pull_request\.(?:head|base)\.ref.*--base/u, 'branch names stay in env, not the shell command')

    const unit = jobSection(source, 'unit')
    assert.match(unit, /run: npm run gates -- unit --base "\$\{\{ needs\.scope\.outputs\.base_sha \}\}"/)
    assert.match(stepBlock(unit, 'Run unit mode'), /^          BASE_SHA: \$\{\{ needs\.scope\.outputs\.base_sha \}\}$/m)
    const codeHealth = stepBlock(unit, 'Run code-health mode')
    assert.match(codeHealth, /if: \$\{\{ \(vars\.CODE_HEALTH \|\| 'on'\) == 'on' \}\}/)
    assert.match(codeHealth, /npm run gates -- run check-code-health --base "\$\{\{ needs\.scope\.outputs\.base_sha \}\}"/)
    assert.match(codeHealth, /npm run dev:fallow-health/)
    for (const [step, id] of [['Run unit mode', 'unit_lane'], ['Run code-health mode', 'code_health']]) {
      const block = stepBlock(unit, step)
      assert.match(block, new RegExp(`^        id: ${id}$`, 'm'))
      assert.match(block, /^          DSH_SUMMARY_DIR: \$\{\{ runner\.temp \}\}\/job-summary$/m)
      assert.match(block, /^          DSH_JOB_SUMMARY_EXTERNAL: "1"$/m)
    }
    const unitSummary = stepBlock(unit, 'Prepare job summary')
    assert.match(unitSummary, /^        if: always\(\)$/m)
    assert.match(unitSummary, /^          DSH_SUMMARY_DIR: \$\{\{ runner\.temp \}\}\/job-summary$/m)
    assert.match(unitSummary, /^          UNIT_LANE_OUTCOME: \$\{\{ steps\.unit_lane\.outcome \}\}$/m)
    assert.match(unitSummary, /^          CODE_HEALTH_OUTCOME: \$\{\{ steps\.code_health\.outcome \}\}$/m)
    assert.match(unitSummary, /run: node scripts\/lib\/job-summary\.mjs write-unit/)

    const heavy = jobSection(source, 'heavy')
    assert.match(heavy, /run: npm run gates -- heavy --base "\$BASE_SHA" --commands-file "\$HEAVY_COMMANDS_FILE"/)
    assert.match(stepBlock(heavy, 'Run unit mode'), /^          DSH_JOB_SUMMARY_EXTERNAL: "1"$/m)
    const heavyResult = stepBlock(heavy, 'Prepare heavy result')
    for (const env of ['UNIT_LANE_OUTCOME', 'HEAVY_LANE_OUTCOME', 'PRE_IDENTITY_OUTCOME', 'INSTALL_DEPS_OUTCOME']) {
      assert.ok(heavyResult.includes('          ' + env + ': ${{ steps.'), `heavy summary must pass ${env}`)
    }

    const prGate = jobSection(source, 'pr-gate')
    assert.match(prGate, /run: node scripts\/ci\/require-jobs\.mjs/)
    assert.match(prGate, /^          HEAVY_REQUIRED: \$\{\{ needs\.scope\.outputs\.heavy \}\}$/m)
    for (const env of ['SCOPE', 'STATIC', 'UNIT', 'HEAVY', 'DOCS_ONLY', 'HEAVY_REQUIRED', 'BASE_SHA', 'HEAD_SHA']) {
      assert.match(prGate, new RegExp(`^          ${env}: `, 'm'), `pr-gate env ${env}`)
    }
    assert.doesNotMatch(prGate, /fail=0|expect\(\)/)

    const base = jobSection(source, 'base-recheck')
    assert.match(base, /run: node scripts\/ci\/base-recheck\.mjs --label recheck/)
    assert.match(base, /^          EVENT_NAME: \$\{\{ github\.event_name \}\}$/m)
    assert.match(base, /^          BASE_SHA: \$\{\{ github\.event\.before \}\}$/m)
    assert.match(base, /^          HEAD_SHA: \$\{\{ github\.sha \}\}$/m)
  }
  assertScripts(workflow)
  for (const replacement of ['', 'BASE_REF: main', 'BASE_REF: ${{ github.head_ref }}']) {
    const mutated = workflow.replace('BASE_REF: ${{ github.base_ref }}', replacement)
    assert.throws(() => assertScripts(mutated), /BASE_REF/u)
  }
  assert.throws(() => assertScripts(workflow.replace('outputs.heavy }}\n          BASE_SHA:', 'outputs.heavy_run }}\n          BASE_SHA:')), /HEAVY_REQUIRED/u)
  assert.throws(
    () => assertScripts(workflow.replace('run: node scripts/ci/require-jobs.mjs', 'run: |\n          fail=0\n          exit "$fail"')),
    /require-jobs/u,
    'reintroducing the inline pr-gate shell rule must turn the guard red',
  )
  assert.throws(
    () => assertScripts(workflow.replace('classify-change.mjs --base "$base" --head "$head" --github-output', 'classify-change.mjs --base "$base" --head "$head"')),
    /classify-change/u,
  )
})

test('the heavy job can run only when scope declares a same-repository heavy run', () => {
  function assertSameRepo(source) {
    const scope = jobSection(source, 'scope')
    assert.match(scope, /SAME_REPO: \$\{\{ github\.event\.pull_request\.head\.repo\.full_name == github\.repository \}\}/)
    assert.match(scope, /HEAVY_LABEL: \$\{\{ contains\(github\.event\.pull_request\.labels\.\*\.name, 'heavy'\) \}\}/)
    const heavy = jobSection(source, 'heavy')
    assert.match(heavy, /^    if: needs\.scope\.outputs\.heavy_run == 'true'$/m)
    assert.doesNotMatch(source, /workflow_dispatch/)
  }
  assertSameRepo(workflow)
  assert.deepEqual(decideHeavy({ eventName: 'pull_request', headRef: 'agent/x', sameRepo: 'false', heavyAuto: '', heavyLabel: 'false' }), {
    heavy: 'required',
    heavyRun: false,
  })
  assert.deepEqual(decideHeavy({ eventName: 'pull_request', headRef: 'agent/x', sameRepo: 'false', heavyAuto: '', heavyLabel: 'true' }), {
    heavy: 'required',
    heavyRun: false,
  })
  assert.equal(decideHeavy({ eventName: 'push', sameRepo: 'true', heavyAuto: '', heavyLabel: 'true' }).heavyRun, false)
  assert.throws(
    () => assertSameRepo(workflow.replace('SAME_REPO: ${{ github.event.pull_request.head.repo.full_name == github.repository }}', 'SAME_REPO: true')),
    /SAME_REPO/u,
    'a hardcoded same-repository flag must turn the guard red',
  )
  assert.throws(
    () => assertSameRepo(workflow.replace("    if: needs.scope.outputs.heavy_run == 'true'", '    if: github.event_name == \'pull_request\'')),
    /heavy_run/u,
  )
})

test('the replaced workflows and their publisher scripts are gone', () => {
  function assertRemoved(workflows, scripts) {
    for (const name of REMOVED_WORKFLOWS) assert.ok(!workflows.includes(name), `old workflow still exists: ${name}`)
    for (const name of REMOVED_SCRIPTS) assert.ok(!scripts.includes(name), `old script still exists: ${name}`)
    for (const kept of ['heavy-nightly.yml', 'mutation-nightly.yml', 'live.yml']) {
      assert.ok(workflows.includes(kept), `nightly workflow must stay: ${kept}`)
    }
  }
  const workflows = readdirSync(resolve(root, '.github/workflows'))
  const scripts = readdirSync(resolve(root, 'scripts/ci'))
  assertRemoved(workflows, scripts)
  assert.throws(
    () => assertRemoved([...workflows, 'pre-merge.yml'], scripts),
    /old workflow still exists: pre-merge\.yml/u,
    'a restored old workflow must turn the guard red',
  )
  assert.throws(
    () => assertRemoved(workflows, [...scripts, 'publish-gate.mjs']),
    /old script still exists: publish-gate\.mjs/u,
  )
})

test('actions are pinned to full SHAs and Node comes from .node-version', () => {
  function assertPins(source) {
    const uses = [...source.matchAll(/^\s+uses:\s+(\S+)(?:\s+#.*)?$/gm)].map((match) => match[1])
    assert.ok(uses.length >= 6, 'expected checkout, setup-node, upload-artifact, and download-artifact uses')
    for (const use of uses) {
      assert.match(use, /^[^@]+@[0-9a-f]{40}$/u, `action is not pinned to a commit SHA: ${use}`)
    }
    assert.ok(uses.some((use) => use.startsWith('actions/checkout@')))
    assert.ok(uses.some((use) => use.startsWith('actions/setup-node@')))
    assert.ok(uses.some((use) => use.startsWith('actions/upload-artifact@')))
    assert.ok(uses.some((use) => use.startsWith('actions/download-artifact@')))
    const setupNodes = [...source.matchAll(/uses: actions\/setup-node@[0-9a-f]{40}[^\n]*\n\s+with:\n((?:\s+.*\n)+)/g)]
    assert.ok(setupNodes.length >= 1)
    for (const match of setupNodes) assert.match(match[1], /node-version-file: \.node-version/)
  }
  assertPins(workflow)
  assert.throws(
    () => assertPins(workflow.replace(/uses: actions\/checkout@[0-9a-f]{40}/u, 'uses: actions/checkout@v4')),
    /pinned/u,
    'an unpinned action must turn the guard red',
  )
  const version = read('.node-version').trim()
  assert.match(version, /^22\.\d+\.\d+$/)
})

test('artifacts use the job-content names and the heavy job downloads the same-run unit coverage', () => {
  function gateUploadPaths(block) {
    const lines = block.split('\n')
    const start = lines.findIndex((line) => line.trim() === 'path: |')
    assert.ok(start >= 0, 'upload block has no path list')
    const paths = []
    for (const line of lines.slice(start + 1)) {
      if (!line.startsWith('            ')) break
      paths.push(line.trim())
    }
    return paths.filter((path) => path.startsWith('.dsh-cowork/'))
  }
  function assertArtifacts(source) {
    const unit = jobSection(source, 'unit')
    const uploadUnit = stepBlock(unit, 'Upload test-unit')
    assert.match(uploadUnit, /^        if: always\(\)$/m)
    assert.match(uploadUnit, /uses: actions\/upload-artifact@[0-9a-f]{40}/)
    assert.match(uploadUnit, /^          name: test-unit$/m)
    for (const path of ['coverage/unit.lcov', 'coverage/unit.json', 'coverage/istanbul/coverage-final.json']) {
      assert.ok(uploadUnit.includes(path), `test-unit artifact is missing ${path}`)
    }
    assert.deepEqual(gateUploadPaths(uploadUnit), ['.dsh-cowork/gates/*.json', '.dsh-cowork/gates/*/*.log'], 'unit gate upload paths')
    assert.match(uploadUnit, /if-no-files-found: error/)

    const heavy = jobSection(source, 'heavy')
    const download = stepBlock(heavy, 'Download test-unit')
    assert.match(download, /uses: actions\/download-artifact@[0-9a-f]{40}/)
    assert.match(download, /^          name: test-unit$/m)
    const uploadHeavy = stepBlock(heavy, 'Upload heavy-result')
    assert.match(uploadHeavy, /^        if: always\(\) && steps\.checkout\.outcome == 'success'$/m)
    assert.match(uploadHeavy, /^          name: heavy-result$/m)
    assert.ok(uploadHeavy.includes('heavy-result/'), 'heavy-result artifact is missing heavy-result/')
    assert.deepEqual(gateUploadPaths(uploadHeavy), ['.dsh-cowork/gates/*.json', '.dsh-cowork/gates/*/*.log'], 'heavy gate upload paths')
    assert.doesNotMatch(uploadHeavy, /runner\.temp|heavy-result\.json/, 'the heavy artifact must upload the staged directory, not loose files')
    assert.match(uploadHeavy, /if-no-files-found: error/)
  }
  assertArtifacts(workflow)
  assert.throws(
    () => assertArtifacts(workflow.replace('          name: heavy-result', '          name: heavy-gate')),
    /heavy-result/u,
    'a renamed heavy artifact must turn the guard red',
  )
  assert.throws(
    () => assertArtifacts(workflow.replace('if-no-files-found: error', 'if-no-files-found: warn')),
    /if-no-files-found: error/u,
  )
  assert.throws(
    () => assertArtifacts(workflow.replaceAll("        if: always() && steps.checkout.outcome == 'success'", '        if: always()')),
    /AssertionError/u,
    'a heavy artifact upload after a failed checkout must turn the guard red',
  )
  assert.throws(
    () => assertArtifacts(workflow.replace('            heavy-result/\n', '            heavy-result.json\n')),
    /staged directory|heavy-result\//u,
  )
  assert.throws(
    () => assertArtifacts(workflow.replaceAll('            .dsh-cowork/gates/*.json\n            .dsh-cowork/gates/*/*.log', '            .dsh-cowork/gates/**')),
    /gate upload paths/u,
    'a recursive gate upload must turn the guard red',
  )
  assert.throws(
    () => assertArtifacts(workflow.replaceAll('            .dsh-cowork/gates/*/*.log', '            .dsh-cowork/gates/*/*.log\n            .dsh-cowork/gates/*/summary/*.json')),
    /gate upload paths/u,
    'uploading summary fragments must turn the guard red',
  )
})

test('the heavy job stays read-only toward GitHub state and never runs PR comments', () => {
  function assertReadOnly(source) {
    const heavy = jobSection(source, 'heavy')
    assert.doesNotMatch(heavy, /statuses:|checks:|pull-requests: write|gh pr comment|gh pr edit|gh pr review/)
    assert.doesNotMatch(heavy, /secrets\./)
    assert.match(heavy, /^    runs-on: \[self-hosted, heavy\]$/m)
  }
  assertReadOnly(workflow)
  assert.throws(
    () => assertReadOnly(workflow.replace('    runs-on: [self-hosted, heavy]', '    permissions:\n      statuses: write\n    runs-on: [self-hosted, heavy]')),
    /statuses: write/u,
    'a status write scope on the heavy job must turn the guard red',
  )
  assert.ok(existsSync(resolve(root, '.github/workflows/heavy-nightly.yml')))
})

test('job-level env never references the runner context', () => {
  function assertJobEnvNoRunner(files) {
    for (const { name, text } of files) {
      for (const match of text.matchAll(/^    env:\n((?:      .*\n)*)/gm)) {
        assert.doesNotMatch(match[1], /runner\./, `${name}: job-level env must not reference runner`)
      }
    }
  }
  const files = readdirSync(resolve(root, '.github/workflows'))
    .filter((name) => name.endsWith('.yml'))
    .map((name) => ({ name, text: read(`.github/workflows/${name}`) }))
  assertJobEnvNoRunner(files)
  const mutated = workflow.replace('    timeout-minutes: 60\n    env:\n', '    timeout-minutes: 60\n    env:\n      BAD: ${{ runner.temp }}/bad.jsonl\n')
  assert.throws(
    () => assertJobEnvNoRunner([{ name: 'ci.yml', text: mutated }]),
    /job-level env must not reference runner/u,
    'a runner context in job-level env must turn the guard red',
  )
})

test('every CI job summary producer renders through the shared job-summary module', () => {
  for (const rel of [
    'scripts/ci/classify-change.mjs',
    'scripts/ci/heavy-summary.mjs',
    'scripts/ci/heavy-nightly-summary.mjs',
    'scripts/ci/mutation-nightly-summary.mjs',
    'tools/gates/summary.mjs',
    'scripts/lanes/test-coverage.mjs',
    'scripts/ci/publish-heavy.mjs',
    'scripts/ci/require-jobs.mjs',
    'scripts/ci/base-recheck.mjs',
    'tools/code-health/fallow-gate.mjs',
    'tools/code-health/fallow-health.mjs',
  ]) {
    assert.match(read(rel), /from '.*(?:job-summary|summary-format)\.mjs'/u, `${rel} must use the shared summary module`)
  }
})

test('preflight documentation gives the execution order and complexity budget', () => {
  const development = read('docs/development.md')
  const template = read('.agents/skills/dispatcher-sessions/assets/stages/TEMPLATE.md')
  assert.match(development, /dev:preflight -- --complexity[^\n]*\n[^\n]*find-simplifications[^\n]*\n[^\n]*npm run dev:preflight/u)
  assert.match(template, /cyclomatic complexity at most 10 per function.*table-driven.*parsing.*validation.*execution/u)
  assert.match(template, /After each function or test.*dev:preflight -- --complexity.*Before pushing.*npm run dev:preflight/u)
})

// Pin CI's ordered commands, conditions, and environment. The runtime reads the gate graph.
const PREFLIGHT_CI_JOBS = {
  static: [
    "    name: Run static checks",
    "    if: github.event_name == 'pull_request'",
    "    runs-on: ubuntu-latest",
    "    timeout-minutes: 15",
    "    steps:",
    "      - name: Checkout merge commit",
    "        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
    "        with:",
    "          ref: ${{ env.MERGE_REF }}",
    "          fetch-depth: ${{ (startsWith(github.event.pull_request.head.ref, 'sync/') || startsWith(github.event.pull_request.head.ref, 'plan/')) && '0' || 2 }}",
    "          persist-credentials: false",
    "      - name: Set up Node",
    "        uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0",
    "        with:",
    "          node-version-file: .node-version",
    "          cache: npm",
    "      - name: Install dependencies",
    "        run: npm ci",
    "      - name: Run static mode",
    "        env:",
    "          PLAN_CHECK_HEAD_REF: ${{ github.event.pull_request.head.ref }}",
    "          PLAN_CHECK_BASE_REF: ${{ github.event.pull_request.base.ref }}",
    "        run: npm run gates -- static --base \"$(git rev-parse HEAD^1)\"",
  ],
  unit: [
    "    name: Run unit tests with coverage",
    "    needs: scope",
    "    if: needs.scope.outputs.docs_only == 'false'",
    "    runs-on: ubuntu-latest",
    "    timeout-minutes: 30",
    "    env:",
    "      GIT_AUTHOR_NAME: github-actions[bot]",
    "      GIT_AUTHOR_EMAIL: 41898282+github-actions[bot]@users.noreply.github.com",
    "      GIT_COMMITTER_NAME: github-actions[bot]",
    "      GIT_COMMITTER_EMAIL: 41898282+github-actions[bot]@users.noreply.github.com",
    "    steps:",
    "      - name: Checkout merge commit",
    "        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
    "        with:",
    "          ref: ${{ env.MERGE_REF }}",
    "          fetch-depth: 0",
    "          persist-credentials: false",
    "      - name: Prepare git defaults",
    "        run: git config --global init.defaultBranch main",
    "      - name: Set up Node",
    "        uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0",
    "        with:",
    "          node-version-file: .node-version",
    "          cache: npm",
    "      - name: Install dependencies",
    "        run: npm ci",
    "      - name: Run unit mode",
    "        id: unit_lane",
    "        env:",
    "          BASE_SHA: ${{ needs.scope.outputs.base_sha }}",
    "          HEAD_SHA: ${{ github.sha }}",
    "          DSH_SUMMARY_DIR: ${{ runner.temp }}/job-summary",
    "          DSH_JOB_SUMMARY_EXTERNAL: \"1\"",
    "        run: npm run gates -- unit --base \"${{ needs.scope.outputs.base_sha }}\"",
    "      - name: Run code-health mode",
    "        id: code_health",
    "        if: ${{ (vars.CODE_HEALTH || 'on') == 'on' }}",
    "        env:",
    "          BASE_SHA: ${{ needs.scope.outputs.base_sha }}",
    "          HEAD_SHA: ${{ github.sha }}",
    "          DSH_SUMMARY_DIR: ${{ runner.temp }}/job-summary",
    "          DSH_JOB_SUMMARY_EXTERNAL: \"1\"",
    "        run: |",
    "          npm run gates -- run check-code-health --base \"${{ needs.scope.outputs.base_sha }}\"",
    "          npm run dev:fallow-health",
    "      - name: Upload test-unit",
    "        if: always()",
    "        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2",
    "        with:",
    "          name: test-unit",
    "          path: |",
    "            coverage/unit.lcov",
    "            coverage/unit.json",
    "            coverage/istanbul/coverage-final.json",
    "            .dsh-cowork/gates/*.json",
    "            .dsh-cowork/gates/*/*.log",
    "          if-no-files-found: error",
    "          retention-days: 14",
    "      - name: Prepare job summary",
    "        if: always()",
    "        env:",
    "          BASE_SHA: ${{ needs.scope.outputs.base_sha }}",
    "          HEAD_SHA: ${{ github.sha }}",
    "          DSH_SUMMARY_DIR: ${{ runner.temp }}/job-summary",
    "          UNIT_LANE_OUTCOME: ${{ steps.unit_lane.outcome }}",
    "          CODE_HEALTH_OUTCOME: ${{ steps.code_health.outcome }}",
    "        run: node scripts/lib/job-summary.mjs write-unit",
  ],
}

function assertPreflightCiJobs(source) {
  for (const [job, expected] of Object.entries(PREFLIGHT_CI_JOBS)) {
    const actual = jobSection(source, job).split('\n').slice(1)
      .filter((line) => line.trim() && !line.trimStart().startsWith('#'))
    assert.deepEqual(actual, expected, `preflight CI drift in ${job}`)
  }
}

test('preflight maps complete static and unit jobs including hosted setup and evidence steps', () => {
  assertPreflightCiJobs(workflow)
  for (const [original, replacement] of [
    ['          npm run dev:fallow-health', '          npm run dev:fallow-health\n          npm run additional-check'],
    ['      - name: Run static mode', '      - name: Additional action\n        uses: example/check@v1\n      - name: Run static mode'],
    ["          fetch-depth: ${{ (startsWith(github.event.pull_request.head.ref, 'sync/') || startsWith(github.event.pull_request.head.ref, 'plan/')) && '0' || 2 }}", '          fetch-depth: 2'],
    ['          PLAN_CHECK_HEAD_REF: ${{ github.event.pull_request.head.ref }}', ''],
    ['          PLAN_CHECK_BASE_REF: ${{ github.event.pull_request.base.ref }}', ''],
  ]) {
    const changed = workflow.replace(original, replacement)
    assert.notEqual(changed, workflow)
    assert.throws(() => assertPreflightCiJobs(changed), /preflight CI drift/u)
  }
})
