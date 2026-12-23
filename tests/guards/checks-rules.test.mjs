import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GATES, MODES, STANDALONE_GATES } from '../../tools/gates/graph.mjs'
import { BASE_EQUALS_HEAD_SKIP_REASON, runGates } from '../../tools/gates/runner.mjs'

/**
 * Guards for the check-system rules owned by docs/checks.md.
 *
 * Rules 1-8 still have known violations owned by R1-R4; each guard compares the
 * live violation list exactly with the pending list below, so fixing one
 * violation or adding another turns the guard red until this list is updated.
 * Rule 9 is satisfied here and fails on a synthetic violation.
 */
const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')

const read = (rel) => readFileSync(resolve(root, rel), 'utf8')
const toPosix = (path) => path.split(sep).join('/')

/** Every file under one directory, as repo-relative POSIX paths. */
function walk(dir, extensions) {
  const out = []
  const visit = (current) => {
    if (!existsSync(current)) return
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (entry.isFile() && extensions.some((extension) => entry.name.endsWith(extension))) {
        out.push(toPosix(relative(root, full)))
      }
    }
  }
  visit(resolve(root, dir))
  return out.sort()
}

function workflowInputs() {
  return walk('.github/workflows', ['.yml']).map((path) => ({ path, text: read(path) }))
}

function stripCommentLines(text) {
  return text.split('\n').filter((line) => !/^\s*(?:#|\*|\/\/)/.test(line)).join('\n')
}

// Rule 1: terms.
// Known pending for R3: the live violations below must match exactly; fixing or adding one reddens this guard.
const KNOWN_R1_VIOLATIONS = Object.freeze([
  ".github/AGENTS.md: step-prefix rule prescribes Run `<lane>` lane",
  ".github/workflows/ci.yml: step name \"Run base-recheck lane\" uses lane for a mode",
  ".github/workflows/ci.yml: step name \"Run code-health lane\" uses lane for a mode",
  ".github/workflows/ci.yml: step name \"Run heavy lane\" uses lane for a mode",
  ".github/workflows/ci.yml: step name \"Run scope lane\" uses lane for a mode",
  ".github/workflows/ci.yml: step name \"Run static lane\" uses lane for a mode",
  ".github/workflows/ci.yml: step name \"Run unit lane\" #2 uses lane for a mode",
  ".github/workflows/ci.yml: step name \"Run unit lane\" uses lane for a mode",
  ".github/workflows/heavy-nightly.yml: step name \"Run nightly lane\" uses lane for a mode",
  ".github/workflows/mutation-nightly.yml: step name \"Run mutation lane\" uses lane for a mode",
])

function rule1Problems({ workflows, githubAgents }) {
  const problems = []
  for (const workflow of workflows) {
    const occurrences = new Map()
    for (const match of workflow.text.matchAll(/^\s*- name:\s*(.+?)\s*$/gm)) {
      const name = match[1].replace(/^['"]|['"]$/gu, '')
      if (!/\bRun\b.*\blane\b/iu.test(name)) continue
      const count = (occurrences.get(name) ?? 0) + 1
      occurrences.set(name, count)
      problems.push(`${workflow.path}: step name "${name}"${count > 1 ? ` #${count}` : ''} uses lane for a mode`)
    }
  }
  if (/Run\s+`?<lane>`?\s+lane/u.test(githubAgents)) {
    problems.push('.github/AGENTS.md: step-prefix rule prescribes Run `<lane>` lane')
  }
  return [...new Set(problems)].sort()
}

// Rule 2: one entry point.
// Remaining violations must match exactly; each names the PR responsible and why it waits.
const KNOWN_R2_VIOLATIONS = Object.freeze([
  {
    owner: 'R1b',
    reason: 'live is paused; route live.yml through gates live when live is redesigned',
    problem: ".github/workflows/live.yml: calls npm run build directly (gate build, release-build)",
  },
  {
    owner: 'R1b',
    reason: 'live is paused; route live.yml through gates live when live is redesigned',
    problem: ".github/workflows/live.yml: calls npm run test:e2e:live directly (gate live)",
  },
])
const knownProblems = (entries) => entries.map((entry) => entry.problem)

/** Positive rule 2 assertions: every required entry point runs a gates mode. */
function entryPointProblems({ ci, nightly, release, prePush }) {
  const problems = []
  const expect = (name, text, mode) => {
    if (!new RegExp(`\\bnpm run gates -- ${mode}\\b`, 'u').test(text)) {
      problems.push(`${name}: does not run npm run gates -- ${mode}`)
    }
  }
  for (const mode of ['static', 'unit', 'heavy']) expect('.github/workflows/ci.yml', ci, mode)
  expect('.github/workflows/heavy-nightly.yml', nightly, 'nightly')
  expect('.github/workflows/release.yml', release, 'release')
  expect('.githooks/pre-push', prePush, 'quick')
  return problems
}

function gateOwnedScripts(gates = GATES) {
  const owners = new Map()
  for (const gate of gates) {
    if (gate.command !== 'npm' || gate.args[0] !== 'run' || gate.args[1] === 'gates') continue
    const script = gate.args[1]
    if (!owners.has(script)) owners.set(script, [])
    owners.get(script).push(gate.id)
  }
  return owners
}

function rule2Problems({ workflows, gates = GATES }) {
  const owners = gateOwnedScripts(gates)
  const problems = []
  for (const workflow of workflows) {
    for (const line of stripCommentLines(workflow.text).split('\n')) {
      for (const match of line.matchAll(/\bnpm run\s+([A-Za-z0-9:_-]+)/gu)) {
        const script = match[1]
        if (!owners.has(script)) continue
        problems.push(`${workflow.path}: calls npm run ${script} directly (gate ${[...new Set(owners.get(script))].sort().join(', ')})`)
      }
    }
  }
  return [...new Set(problems)].sort()
}

// Rule 3: naming.
// Known pending for R3: the live violations below must match exactly; fixing or adding one reddens this guard.
const KNOWN_R3_VIOLATIONS = Object.freeze([
  "gate browser: no script name converts to browser",
  "gate budget: no script name converts to budget",
  "gate code-health: no script name converts to code-health",
  "gate compose: no script name converts to compose",
  "gate e2e-bash: no script name converts to e2e-bash",
  "gate e2e-floor: no script name converts to e2e-floor",
  "gate e2e: no script name converts to e2e",
  "gate host-smoke-floor: no script name converts to host-smoke-floor",
  "gate host-smoke: no script name converts to host-smoke",
  "gate invariant-delta-check: no script name converts to invariant-delta-check",
  "gate layered: no script name converts to layered",
  "gate live: no script name converts to live",
  "gate mutation: no script name converts to mutation",
  "gate negative: no script name converts to negative",
  "gate release-build: no script name converts to release-build",
  "gate release-pack-check: no script name converts to release-pack-check",
  "gate release-verify: no script name converts to release-verify",
  "gate repo-rules-check: no script name converts to repo-rules-check",
  "gate rule-checker-test: no script name converts to rule-checker-test",
  "gate transcripts: no script name converts to transcripts",
  "gate typescript-check: no script name converts to typescript-check",
  "gate unit-coverage: no script name converts to unit-coverage",
  "gate verify: no script name converts to verify",
  "gate visual: no script name converts to visual",
  "script build:client: name is not <domain>:<object> with a declared domain",
  "script change-scope: name is not <domain>:<object> with a declared domain",
  "script check: name is not <domain>:<object> with a declared domain",
  "script check:clean: has no gate named check-clean",
  "script check:self-test: has no gate named check-self-test",
  "script closeout:record: name is not <domain>:<object> with a declared domain",
  "script coverage:check: has no gate named coverage-check",
  "script coverage:merge: has no gate named coverage-merge",
  "script fallow:audit: name is not <domain>:<object> with a declared domain",
  "script fallow:health: name is not <domain>:<object> with a declared domain",
  "script fallow:report: name is not <domain>:<object> with a declared domain",
  "script gate-artifact: name is not <domain>:<object> with a declared domain",
  "script hooks:install: name is not <domain>:<object> with a declared domain",
  "script invariant-delta: name is not <domain>:<object> with a declared domain",
  "script mutation:cache: name is not <domain>:<object> with a declared domain",
  "script pack:check: name is not <domain>:<object> with a declared domain",
  "script plugin:hot: name is not <domain>:<object> with a declared domain",
  "script plugin:install: name is not <domain>:<object> with a declared domain",
  "script plugin:status: name is not <domain>:<object> with a declared domain",
  "script plugin:uninstall: name is not <domain>:<object> with a declared domain",
  "script release: name is not <domain>:<object> with a declared domain",
  "script reproduce: name is not <domain>:<object> with a declared domain",
  "script review:marker: name is not <domain>:<object> with a declared domain",
  "script session:cost: name is not <domain>:<object> with a declared domain",
  "script test:browser: has no gate named test-browser",
  "script test:budget: has no gate named test-budget",
  "script test:coverage: has no gate named test-coverage",
  "script test:coverage:layered: has no gate named test-coverage-layered",
  "script test:e2e: has no gate named test-e2e",
  "script test:e2e:bash: has no gate named test-e2e-bash",
  "script test:e2e:live: has no gate named test-e2e-live",
  "script test:host-smoke: has no gate named test-host-smoke",
  "script test:mutation: has no gate named test-mutation",
  "script test:mutation:coverage: has no gate named test-mutation-coverage",
  "script test:visual: has no gate named test-visual",
  "script test:visual:update: changes files, so its domain must be dev, evidence, or release",
  "script test:visual:update: has no gate named test-visual-update",
  "script transcripts:check: name is not <domain>:<object> with a declared domain",
  "script transcripts:record: name is not <domain>:<object> with a declared domain",
  "script typecheck: name is not <domain>:<object> with a declared domain",
  "script ui:capture: name is not <domain>:<object> with a declared domain",
  "script verify:evidence: name is not <domain>:<object> with a declared domain",
  "script verify:negative: name is not <domain>:<object> with a declared domain",
  "script verify:release: name is not <domain>:<object> with a declared domain",
])
const SCRIPT_DOMAINS = new Set(['check', 'test', 'coverage', 'evidence', 'release', 'dev'])
const SCRIPT_ENTRY_POINTS = new Set(['build', 'test', 'gates', 'prepack', 'prepublishOnly'])

function transformedScriptNames(scripts) {
  return new Map(Object.keys(scripts).map((name) => [name.replaceAll(':', '-'), name]))
}

function scriptNamingProblems(name, gateIds) {
  if (SCRIPT_ENTRY_POINTS.has(name)) return []
  const match = /^([a-z]+):(.+)$/u.exec(name)
  if (match === null || !SCRIPT_DOMAINS.has(match[1])) {
    return [`script ${name}: name is not <domain>:<object> with a declared domain`]
  }
  const domain = match[1]
  if (!['check', 'test', 'coverage'].includes(domain)) return []
  const problems = []
  const expected = name.replaceAll(':', '-')
  if (!gateIds.has(expected) && !gateIds.has(`${expected}-floor`)) {
    problems.push(`script ${name}: has no gate named ${expected}`)
  }
  if (domain === 'test' && /:(?:update|record|capture|install)$/u.test(name)) {
    problems.push(`script ${name}: changes files, so its domain must be dev, evidence, or release`)
  }
  return problems
}

function gateNamingProblems(gate, transformed) {
  const hasScript = transformed.has(gate.id)
    || (gate.id.endsWith('-floor') && transformed.has(gate.id.slice(0, -'-floor'.length)))
  return hasScript ? [] : [`gate ${gate.id}: no script name converts to ${gate.id}`]
}

function rule3Problems({ scripts, gates = GATES }) {
  const gateIds = new Set(gates.map((gate) => gate.id))
  const transformed = transformedScriptNames(scripts)
  const problems = [
    ...Object.keys(scripts).flatMap((name) => scriptNamingProblems(name, gateIds)),
    ...gates.flatMap((gate) => gateNamingProblems(gate, transformed)),
  ]
  return [...new Set(problems)].sort()
}

// Rule 4: one definition.
// Known pending for R2 (base) and R4 (cleanup budget, steps): the live violations below must match exactly; fixing or adding one reddens this guard.
const KNOWN_R4_VIOLATIONS = Object.freeze([
  ".github/workflows/heavy-nightly.yml: inline step label map #1",
  ".github/workflows/heavy-nightly.yml: inline step label map #2",
  ".github/workflows/mutation-nightly.yml: inline step label map #1",
  "gate browser: missing cleanupBudgetMs",
  "gate budget: missing cleanupBudgetMs",
  "gate build: missing cleanupBudgetMs",
  "gate code-health: missing cleanupBudgetMs",
  "gate compose: missing cleanupBudgetMs",
  "gate coverage-gaps: missing cleanupBudgetMs",
  "gate e2e-bash: missing cleanupBudgetMs",
  "gate e2e-floor: missing cleanupBudgetMs",
  "gate e2e: missing cleanupBudgetMs",
  "gate host-smoke-floor: missing cleanupBudgetMs",
  "gate host-smoke: missing cleanupBudgetMs",
  "gate invariant-delta-check: missing cleanupBudgetMs",
  "gate layered: missing cleanupBudgetMs",
  "gate live: missing cleanupBudgetMs",
  "gate mutation: missing cleanupBudgetMs",
  "gate negative: missing cleanupBudgetMs",
  "gate release-build: missing cleanupBudgetMs",
  "gate release-pack-check: missing cleanupBudgetMs",
  "gate release-verify: missing cleanupBudgetMs",
  "gate repo-rules-check: missing cleanupBudgetMs",
  "gate reproduce: missing cleanupBudgetMs",
  "gate rule-checker-test: missing cleanupBudgetMs",
  "gate transcripts: missing cleanupBudgetMs",
  "gate typescript-check: missing cleanupBudgetMs",
  "gate unit-coverage: missing cleanupBudgetMs",
  "gate verify: missing cleanupBudgetMs",
  "gate visual: missing cleanupBudgetMs",
  "scripts/ci/mutation-nightly.mjs: COLLECT_STEP_LABELS hand-writes workflow step names",
  "scripts/ci/mutation-nightly.mjs: PLAN_STEP_LABELS hand-writes workflow step names",
  "scripts/ci/mutation-nightly.mjs: SHARD_STEP_LABELS hand-writes workflow step names",
  "scripts/ci/nightly-issue.mjs: HEAVY_NIGHTLY_STEPS hand-writes workflow step names",
  "scripts/ci/publish-heavy.mjs: PIPELINE_OUTCOMES hand-writes workflow step names",
])
const HAND_WRITTEN_STEP_LISTS = Object.freeze([
  ['scripts/ci/nightly-issue.mjs', 'HEAVY_NIGHTLY_STEPS'],
  ['scripts/ci/mutation-nightly.mjs', 'COLLECT_STEP_LABELS'],
  ['scripts/ci/mutation-nightly.mjs', 'PLAN_STEP_LABELS'],
  ['scripts/ci/mutation-nightly.mjs', 'SHARD_STEP_LABELS'],
  ['scripts/ci/publish-heavy.mjs', 'PIPELINE_OUTCOMES'],
])

function rule4Problems({ gates = GATES, texts, workflows }) {
  const problems = []
  for (const gate of gates) {
    if (!['required', 'identity-only', 'none'].includes(gate.base)) {
      problems.push(`gate ${gate.id}: missing base requirement`)
    }
    if (!Number.isSafeInteger(gate.cleanupBudgetMs) || gate.cleanupBudgetMs <= 0) {
      problems.push(`gate ${gate.id}: missing cleanupBudgetMs`)
    }
  }
  for (const [path, symbol] of HAND_WRITTEN_STEP_LISTS) {
    if (texts[path]?.includes(symbol)) problems.push(`${path}: ${symbol} hand-writes workflow step names`)
  }
  for (const workflow of workflows) {
    const matches = [...workflow.text.matchAll(/const labels = \{/gu)]
    matches.forEach((_, index) => {
      problems.push(`${workflow.path}: inline step label map #${index + 1}`)
    })
  }
  return [...new Set(problems)].sort()
}

// Rule 5: modes compose from base sets.
// Known pending for R2: the live violations below must match exactly; fixing or adding one reddens this guard.
const KNOWN_R5_VIOLATIONS = Object.freeze([
  "tools/gates/graph.mjs: modes are hand-written gate lists; no composed base sets",
])

function rule5Problems({ gates = GATES, modes, standalone = STANDALONE_GATES, graphSource }) {
  const problems = []
  if (!/export const BASE_SETS\b/u.test(graphSource)) {
    problems.push('tools/gates/graph.mjs: modes are hand-written gate lists; no composed base sets')
  }
  const scheduled = new Set(Object.values(modes).flat())
  for (const gate of gates) {
    if (!scheduled.has(gate.id)) problems.push(`gate ${gate.id}: belongs to no mode`)
  }
  for (const id of standalone) {
    if (!scheduled.has(id)) problems.push(`gate ${id}: belongs to no mode`)
  }
  return [...new Set(problems)].sort()
}

// Rule 6: release validates, never reruns.
// Every R1 rule 6 violation is fixed; any regression reddens this guard.
const KNOWN_R6_VIOLATIONS = Object.freeze([])

function rule6PrecheckProblems(releaseWorkflow, precheckSource) {
  const checks = [
    [/scripts\/ci\/release-precheck\.mjs/u, releaseWorkflow, 'does not run the release precheck script'],
    [/is-ancestor|merge-base|branch --contains/u, precheckSource, 'does not verify the tag commit is on main'],
    [/check-runs|required checks|require-checks|require-jobs/u, precheckSource, 'does not verify required PR checks passed'],
    [/require-heavy-nightly|requireHeavyNightly/u, precheckSource, 'does not verify Heavy Nightly succeeded'],
    [/\bnpm run gates -- release\b/u, releaseWorkflow, 'does not run npm run gates -- release'],
  ]
  return checks
    .filter(([pattern, text]) => !pattern.test(text))
    .map(([, , message]) => `.github/workflows/release.yml: ${message}`)
}

function rule6Problems({ releaseWorkflow, scripts, precheckSource = '', publishGuardSource = '' }) {
  const reruns = ['npm run typecheck', 'npm test', 'npm run check']
    .filter((token) => releaseWorkflow.includes(token))
    .map((token) => `.github/workflows/release.yml: reruns PR check \`${token}\``)
  const prepublish = String(scripts.prepublishOnly ?? '')
  const guard = `${prepublish}\n${publishGuardSource}`
  const localPublish = /publish-guard\.mjs/u.test(prepublish) && /GITHUB_ACTIONS|release workflow/u.test(guard)
    ? []
    : ['package.json: prepublishOnly allows a local publish']
  return [...new Set([
    ...rule6PrecheckProblems(releaseWorkflow, precheckSource),
    ...reruns,
    ...localPublish,
  ])].sort()
}

// Rule 7: processes and locks belong to the runner.
// Known pending for R1 (L1-L6, timeout bound) and R4 (lock wrappers, cleanup budget): the live violations below must match exactly; fixing or adding one reddens this guard.
const KNOWN_R7_VIOLATIONS = Object.freeze([
  "docs/heavy-run.md: claims the lock file never remains",
  "package.json:evidence:record: wraps heavy-lock outside the runner",
  "package.json:reproduce: wraps heavy-lock outside the runner",
  "package.json:test:browser: wraps heavy-lock outside the runner",
  "package.json:test:budget: wraps heavy-lock outside the runner",
  "package.json:test:coverage:layered: wraps heavy-lock outside the runner",
  "package.json:test:e2e: wraps heavy-lock outside the runner",
  "package.json:test:e2e:bash: wraps heavy-lock outside the runner",
  "package.json:test:e2e:live: wraps heavy-lock outside the runner",
  "package.json:test:mutation: wraps heavy-lock outside the runner",
  "package.json:transcripts:check: wraps heavy-lock outside the runner",
  "package.json:verify:negative: wraps heavy-lock outside the runner",
  "scripts/evidence/browser-panel.mjs: Chromium pid comes from private Playwright internals",
  "scripts/evidence/browser-panel.mjs: browser.close has no timeout before force-kill",
  "scripts/evidence/browser-panel.mjs: force-kill checks only the leader pid",
  "tests/guards/gate-timeout.test.mjs: failure cleanup can orphan the lock holder child",
  "tools/gates/graph-validation.mjs: does not validate a gate timeout plus cleanup below its job limit",
  "tools/gates/graph.mjs: no lane declares cleanupBudgetMs",
  "tools/gates/runner.mjs: LOCKED after cancellation still resolves as acquired",
  "tools/gates/runner.mjs: LOCK_CANCEL_GRACE_MS is referenced but never defined",
])
const LOCK_WRAPPER = 'scripts/dev/heavy-lock.mjs'

function sliceFunction(source, name, nextMarker) {
  const start = source.indexOf(name)
  if (start < 0) return ''
  const end = nextMarker === undefined ? source.length : source.indexOf(nextMarker, start)
  return source.slice(start, end < 0 ? source.length : end)
}

function runnerLockProblems(runnerSource) {
  const problems = []
  if (/\bLOCK_CANCEL_GRACE_MS\b/u.test(runnerSource) && !/(?:const|let|var)\s+LOCK_CANCEL_GRACE_MS\b/u.test(runnerSource)) {
    problems.push('tools/gates/runner.mjs: LOCK_CANCEL_GRACE_MS is referenced but never defined')
  }
  const acquire = sliceFunction(runnerSource, 'function acquireMachineLock', '/** Schedule and run one mode')
  const stdoutHandler = acquire.slice(acquire.indexOf("child.stdout.on('data'"), acquire.indexOf("child.stderr.on('data'"))
  if (stdoutHandler !== '' && !/cancelled/u.test(stdoutHandler)) {
    problems.push('tools/gates/runner.mjs: LOCKED after cancellation still resolves as acquired')
  }
  return problems
}

function browserCleanupProblems(browserSource) {
  const problems = []
  if (/_connection\.toImpl|browserProcess\.process\.pid/u.test(browserSource)) {
    problems.push('scripts/evidence/browser-panel.mjs: Chromium pid comes from private Playwright internals')
  }
  const forceKill = sliceFunction(browserSource, 'async function forceKillBrowser', 'async function closeResource')
  if (/processAlive\(pid\)/u.test(forceKill) && !/processGroupAlive/u.test(forceKill)) {
    problems.push('scripts/evidence/browser-panel.mjs: force-kill checks only the leader pid')
  }
  const closeBrowser = sliceFunction(browserSource, 'async function closeBrowserResource', 'async function disposeLaneResources')
  if (/await browser\.close\(\)/u.test(closeBrowser) && !/Promise\.race|timeout/u.test(closeBrowser)) {
    problems.push('scripts/evidence/browser-panel.mjs: browser.close has no timeout before force-kill')
  }
  return problems
}

function lockWrapperProblems(scripts) {
  return Object.entries(scripts)
    .filter(([, command]) => String(command).includes(LOCK_WRAPPER))
    .map(([name]) => `package.json:${name}: wraps heavy-lock outside the runner`)
}

function lockBudgetProblems({ gates, graphValidationSource }) {
  const problems = []
  if (!gates.some((gate) => Number.isSafeInteger(gate.cleanupBudgetMs) && gate.cleanupBudgetMs > 0)) {
    problems.push('tools/gates/graph.mjs: no lane declares cleanupBudgetMs')
  }
  if (!/timeoutMs[^\n]*cleanup|cleanup[^\n]*timeoutMs|job[^\n]*timeout/iu.test(graphValidationSource)) {
    problems.push('tools/gates/graph-validation.mjs: does not validate a gate timeout plus cleanup below its job limit')
  }
  return problems
}

function timeoutFixtureProblems(timeoutTestSource) {
  if (!/function killSpawned\(child\)\s*\{[^}]*child\.kill\('SIGKILL'\)/u.test(timeoutTestSource)) return []
  if (/process\.kill\(-/u.test(sliceFunction(timeoutTestSource, 'function killSpawned', 'test('))) return []
  return ['tests/guards/gate-timeout.test.mjs: failure cleanup can orphan the lock holder child']
}

function rule7Problems({ runnerSource, browserSource, timeoutTestSource, heavyRunDoc, graphValidationSource, scripts, gates = GATES }) {
  const problems = [
    ...runnerLockProblems(runnerSource),
    ...browserCleanupProblems(browserSource),
    ...timeoutFixtureProblems(timeoutTestSource),
    ...lockWrapperProblems(scripts),
    ...lockBudgetProblems({ gates, graphValidationSource }),
  ]
  if (heavyRunDoc.includes('锁文件不会残留')) problems.push('docs/heavy-run.md: claims the lock file never remains')
  return [...new Set(problems)].sort()
}

// Rule 8: module boundaries.
// Known pending for R4: the live violations below must match exactly; fixing or adding one reddens this guard.
const KNOWN_R8_VIOLATIONS = Object.freeze([
  "package.json:fallow:audit: invokes a script under scripts/ci/ directly",
  "package.json:fallow:health: invokes a script under scripts/ci/ directly",
  "package.json:fallow:report: invokes a script under scripts/ci/ directly",
  "package.json:invariant-delta: invokes a script under scripts/ci/ directly",
  "scripts/ci/fallow-audit.mjs: local fallow tooling is not GitHub integration",
  "scripts/ci/fallow-gate.mjs: local fallow tooling is not GitHub integration",
  "scripts/ci/fallow-health.mjs: local fallow tooling is not GitHub integration",
  "scripts/ci/fallow-report.mjs: local fallow tooling is not GitHub integration",
  "scripts/ci/fallow-script-support.mjs: local fallow tooling is not GitHub integration",
  "scripts/evidence/browser-panel.mjs: imports tests/browser/faults.mjs",
  "scripts/evidence/browser-panel.mjs: imports tests/browser/fixtures.mjs",
  "scripts/evidence/browser-panel.mjs: imports tests/browser/scenarios.mjs",
  "scripts/evidence/browser-panel.mjs: imports tests/browser/support/checks.mjs",
  "scripts/evidence/browser-panel.mjs: imports tests/e2e/support/scripted-model.mjs",
  "scripts/evidence/budget.mjs: imports tests/e2e/support/context.mjs",
  "scripts/evidence/budget.mjs: imports tests/e2e/support/fixture.mjs",
  "scripts/evidence/budget.mjs: imports tests/e2e/support/scripted-model.mjs",
  "scripts/evidence/dsh-host-session.mjs: imports tests/e2e/support/versions.mjs",
  "scripts/evidence/e2e.mjs: imports tests/e2e/scenarios/index.mjs",
  "scripts/evidence/e2e.mjs: imports tests/e2e/support/checks.mjs",
  "scripts/evidence/e2e.mjs: imports tests/e2e/support/context.mjs",
  "scripts/evidence/e2e.mjs: imports tests/e2e/support/faults.mjs",
  "scripts/evidence/e2e.mjs: imports tests/e2e/support/fixture.mjs",
  "scripts/evidence/e2e.mjs: imports tests/e2e/support/lane-timeouts.mjs",
  "scripts/evidence/e2e.mjs: imports tests/e2e/support/live-budget.mjs",
  "scripts/evidence/e2e.mjs: imports tests/e2e/support/scripted-model.mjs",
  "scripts/evidence/e2e.mjs: imports tests/e2e/support/versions.mjs",
  "scripts/evidence/evidence-compose.mjs: imports tests/e2e/support/catalog.mjs",
  "scripts/evidence/negative-controls.mjs: imports tests/acceptance/support/cli.mjs",
  "scripts/evidence/negative-controls.mjs: imports tests/acceptance/transcripts/faults.mjs",
  "scripts/evidence/negative-controls.mjs: imports tests/browser/faults.mjs",
  "scripts/evidence/negative-controls.mjs: imports tests/e2e/support/faults.mjs",
  "scripts/evidence/transcripts.mjs: imports tests/acceptance/transcripts/faults.mjs",
  "scripts/evidence/transcripts.mjs: imports tests/acceptance/transcripts/snapshot.mjs",
  "scripts/evidence/transcripts.mjs: imports tests/acceptance/transcripts/suites.mjs",
  "scripts/evidence/transcripts.mjs: imports tests/e2e/support/fixture.mjs",
  "scripts/evidence/transcripts.mjs: imports tests/e2e/support/host-client.mjs",
  "scripts/evidence/transcripts.mjs: imports tests/e2e/support/scripted-model.mjs",
  "scripts/evidence/ui-capture.mjs: imports tests/browser/fixtures.mjs",
  "scripts/evidence/ui-capture.mjs: imports tests/browser/scenarios.mjs",
  "scripts/evidence/ui-capture.mjs: imports tests/e2e/support/scripted-model.mjs",
  "scripts/evidence/verification-report.mjs: imports tests/acceptance/support/cli.mjs",
  "scripts/evidence/verification-report.mjs: imports tests/e2e/support/catalog.mjs",
  "tools/gates/cli.mjs: depends on scripts/ci/fallow-audit.mjs",
  "tools/gates/cli.mjs: depends on scripts/ci/fallow-gate.mjs",
  "tools/gates/cli.mjs: depends on scripts/ci/job-summary.mjs",
  "tools/gates/graph.mjs: depends on scripts/ci/fallow-audit.mjs",
  "tools/gates/graph.mjs: depends on scripts/ci/fallow-gate.mjs",
  "tools/gates/graph.mjs: depends on scripts/ci/fallow-script-support.mjs",
  "tools/gates/graph.mjs: depends on scripts/ci/invariant-delta.mjs",
  "tools/gates/graph.mjs: depends on scripts/ci/job-summary.mjs",
  "tools/gates/runner.mjs: depends on scripts/ci/job-summary.mjs",
])

function importSpecifiers(text) {
  const specs = []
  for (const match of text.matchAll(/(?:from\s+|import\s*\(|import\s+)['"]([^'"]+)['"]/gu)) {
    specs.push(match[1])
  }
  return specs
}

function runtimeTestImportProblems(files) {
  const problems = []
  for (const file of files) {
    for (const spec of importSpecifiers(file.text)) {
      if (!spec.startsWith('.')) continue
      const target = posix.normalize(posix.join(posix.dirname(file.path), spec))
      if (target === 'tests' || target.startsWith('tests/')) {
        problems.push(`${file.path}: imports ${target}`)
      }
    }
  }
  return problems
}

function scriptsCiProblems({ files, scripts }) {
  const problems = []
  for (const file of files) {
    const name = posix.basename(file.path)
    if (name.startsWith('fallow-')) problems.push(`${file.path}: local fallow tooling is not GitHub integration`)
  }
  for (const [name, command] of Object.entries(scripts)) {
    if (!String(command).includes('scripts/ci/')) continue
    problems.push(`package.json:${name}: invokes a script under scripts/ci/ directly`)
  }
  return problems
}

function schedulingCiDependencyProblems(files) {
  const problems = []
  for (const file of files) {
    for (const line of file.text.split('\n')) {
      if (/^\s*(?:\*|\/\/|#)/u.test(line)) continue
      for (const match of line.matchAll(/scripts\/ci\/[A-Za-z0-9_./-]+\.mjs/gu)) {
        problems.push(`${file.path}: depends on ${match[0]}`)
      }
    }
  }
  return problems
}

function workflowStepBlocks(text) {
  const steps = []
  let current = null
  let inSteps = false
  const flush = () => {
    if (current !== null) steps.push(current)
    current = null
  }
  for (const line of text.split('\n')) {
    if (/^  [A-Za-z0-9_-]+:\s*$/u.test(line)) {
      flush()
      inSteps = false
      continue
    }
    if (/^    steps:\s*$/u.test(line)) {
      flush()
      inSteps = true
      continue
    }
    if (!inSteps) continue
    if (/^      - /u.test(line)) {
      flush()
      current = line
      continue
    }
    if (/^    \S/u.test(line)) {
      flush()
      inSteps = false
      continue
    }
    if (current !== null) current += `\n${line}`
  }
  flush()
  return steps
}

function workflowBootstrapProblemsForFile(workflow) {
  let code = false
  const problems = []
  for (const step of workflowStepBlocks(workflow.text)) {
    const obtainsCode = /uses:\s*actions\/checkout|git[^\n]*(?:clone|checkout|archive)/u.test(step)
    if (obtainsCode) {
      code = true
      continue
    }
    const invokesRepo = /\b(?:node|npm run|bash)\s+(?:scripts\/|tools\/)/u.test(step) || /\bnpm run\b/u.test(step)
    if (invokesRepo && !code) problems.push(`${workflow.path}: runs a repository command before the checkout/bootstrap`)
  }
  return problems
}

function rule8Problems({ runtimeFiles, scriptsCiFiles, schedulingFiles, workflows, scripts }) {
  return [
    ...runtimeTestImportProblems(runtimeFiles),
    ...scriptsCiProblems({ files: scriptsCiFiles, scripts }),
    ...schedulingCiDependencyProblems(schedulingFiles),
    ...workflows.flatMap(workflowBootstrapProblemsForFile),
  ].sort()
}

// Rule 9: change and evidence.
function documentedRuleProblems(rulesDoc, guardSource) {
  const problems = []
  const ruleNumbers = [...rulesDoc.matchAll(/^## Rule (\d+)\b/gmu)].map((match) => Number(match[1]))
  const expected = Array.from({ length: 9 }, (_, index) => index + 1)
  if (JSON.stringify(ruleNumbers) !== JSON.stringify(expected)) {
    problems.push(`docs/checks.md: expected rules 1-9, found ${ruleNumbers.join(', ')}`)
  }
  for (const number of ruleNumbers) {
    if (!guardSource.includes(`test('rule ${number}:`)) {
      problems.push(`docs/checks.md: rule ${number} has no guard test`)
    }
  }
  return problems
}

function pointerAndChecklistProblems({ reviewSkill, agents, githubAgents }) {
  const problems = []
  if (!agents.includes('docs/checks.md')) problems.push('AGENTS.md: missing the docs/checks.md pointer')
  if (!githubAgents.includes('docs/checks.md')) problems.push('.github/AGENTS.md: missing the docs/checks.md pointer')
  for (const token of ['Check-system rules', 'docs/checks.md', 'one dimension', 'release.json', 'docs/plan/**', 'same PR']) {
    if (!reviewSkill.includes(token)) problems.push(`.agents/skills/code-review/SKILL.md: review checklist is missing "${token}"`)
  }
  return problems
}

function releaseEvidenceProblems(releaseEvidence, gates) {
  const knownGates = new Set(gates.map((gate) => gate.id))
  const referenced = new Set()
  for (const host of releaseEvidence.hosts ?? []) {
    for (const id of host.gates ?? []) referenced.add(id)
  }
  for (const command of releaseEvidence.commands ?? []) {
    if (typeof command?.reusedFrom?.gateId === 'string') referenced.add(command.reusedFrom.gateId)
  }
  return [...referenced].sort()
    .filter((id) => !knownGates.has(id))
    .map((id) => `release.json: gate id ${id} is not in the gate graph; re-record release.json`)
}

function rule9Problems({ rulesDoc, reviewSkill, agents, githubAgents, releaseEvidence, gates = GATES, guardSource }) {
  return [
    ...documentedRuleProblems(rulesDoc, guardSource),
    ...pointerAndChecklistProblems({ reviewSkill, agents, githubAgents }),
    ...releaseEvidenceProblems(releaseEvidence, gates),
  ]
}

const KNOWN_R9_PROBLEMS = Object.freeze([])

function liveInputs() {
  const scripts = JSON.parse(read('package.json')).scripts ?? {}
  const workflows = workflowInputs()
  const texts = Object.fromEntries([
    ...HAND_WRITTEN_STEP_LISTS.map(([path]) => [path, read(path)]),
  ])
  const ciFiles = walk('scripts/ci', ['.mjs']).map((path) => ({ path, text: read(path) }))
  return {
    scripts,
    workflows,
    texts,
    gates: GATES,
    graphSource: read('tools/gates/graph.mjs'),
    runnerSource: read('tools/gates/runner.mjs'),
    precheckSource: read('scripts/ci/release-precheck.mjs'),
    publishGuardSource: read('scripts/release/publish-guard.mjs'),
    graphValidationSource: read('tools/gates/graph-validation.mjs'),
    browserSource: read('scripts/evidence/browser-panel.mjs'),
    timeoutTestSource: read('tests/guards/gate-timeout.test.mjs'),
    heavyRunDoc: read('docs/heavy-run.md'),
    runtimeFiles: [...walk('src', ['.ts', '.tsx']), ...walk('scripts', ['.mjs'])].map((path) => ({ path, text: read(path) })),
    scriptsCiFiles: ciFiles,
    schedulingFiles: walk('tools/gates', ['.mjs']).map((path) => ({ path, text: read(path) })),
  }
}

test('rule 1: CI step names and docs use lane only for release evidence (known pending: R3)', () => {
  const input = liveInputs()
  assert.deepEqual(rule1Problems({ workflows: input.workflows, githubAgents: read('.github/AGENTS.md') }), KNOWN_R1_VIOLATIONS)
  assert.ok(rule1Problems({
    workflows: [{ path: 'fixture.yml', text: '      - name: Run quick lane\n' }],
    githubAgents: '',
  }).some((problem) => problem.includes('Run quick lane')))
})

test('rule 2: workflows do not call scripts owned by a gate directly (entry points use gates)', () => {
  const input = liveInputs()
  assert.deepEqual(rule2Problems({ workflows: input.workflows, gates: input.gates }), knownProblems(KNOWN_R2_VIOLATIONS))
  for (const entry of KNOWN_R2_VIOLATIONS) {
    assert.match(entry.owner, /^R\d+[a-z]?$/u, `${entry.problem} needs an owning R stage`)
    assert.ok(entry.reason.trim() !== '', `${entry.problem} needs a reason`)
  }
  assert.deepEqual(entryPointProblems({
    ci: read('.github/workflows/ci.yml'),
    nightly: read('.github/workflows/heavy-nightly.yml'),
    release: read('.github/workflows/release.yml'),
    prePush: read('.githooks/pre-push'),
  }), [])
  assert.ok(entryPointProblems({
    ci: '',
    nightly: '',
    release: '',
    prePush: '',
  }).some((problem) => problem.includes('does not run npm run gates -- static')))
  assert.ok(rule2Problems({
    workflows: [{ path: 'fixture.yml', text: '        run: npm run test:coverage\n' }],
    gates: input.gates,
  }).some((problem) => problem.includes('npm run test:coverage')))
})

test('rule 3: npm script names and gate ids infer each other (known pending: R3)', () => {
  const input = liveInputs()
  assert.deepEqual(rule3Problems({ scripts: input.scripts, gates: input.gates }), KNOWN_R3_VIOLATIONS)
  assert.ok(rule3Problems({
    scripts: { 'test:unit': 'node x', 'other:thing': 'node y' },
    gates: [{ id: 'test-unit', args: [] }],
  }).some((problem) => problem.includes('script other:thing')))
})

test('rule 4: gate definitions and step lists have one owner (known pending: R2/R4)', () => {
  const input = liveInputs()
  assert.deepEqual(rule4Problems({ gates: input.gates, texts: input.texts, workflows: input.workflows }), KNOWN_R4_VIOLATIONS)
  assert.ok(rule4Problems({
    gates: [{ id: 'x' }],
    texts: { 'scripts/ci/nightly-issue.mjs': 'HEAVY_NIGHTLY_STEPS' },
    workflows: [{ path: 'fixture.yml', text: 'const labels = { a: "A" }\n' }],
  }).some((problem) => problem.includes('missing base requirement')))
})

test('rule 5: modes compose from base sets and cover every gate (known pending: R2)', () => {
  const input = liveInputs()
  assert.deepEqual(rule5Problems({
    gates: input.gates,
    modes: MODES,
    standalone: STANDALONE_GATES,
    graphSource: input.graphSource,
  }), KNOWN_R5_VIOLATIONS)
  assert.ok(rule5Problems({
    gates: [{ id: 'loose' }],
    modes: { quick: [] },
    standalone: [],
    graphSource: 'export const BASE_SETS = {}',
  }).some((problem) => problem.includes('gate loose: belongs to no mode')))
})

test('rule 5: a base-required gate records a real skip when base equals HEAD', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'checks-rules-base-skip-'))
  try {
    writeFileSync(join(repo, 'README.md'), '# fixture\n')
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
    execFileSync('git', ['add', 'README.md'], { cwd: repo })
    execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'base'], { cwd: repo })
    const marker = join(repo, 'ran.txt')
    const gates = [
      {
        id: 'needs-base',
        label: 'needs-base',
        command: process.execPath,
        args: ['-e', "require('node:fs').writeFileSync(process.env.MARKER, 'ran')"],
        env: { MARKER: marker },
        needs: [],
        after: [],
        resource: null,
        exclusive: false,
        reach: [],
        inputs: [],
        reuse: 'never',
        shards: 0,
        allowFailure: false,
        testGate: false,
        retries: 0,
        retryReason: null,
        releaseLane: null,
        base: 'required',
        prepare: null,
        timeoutMs: null,
      },
    ]
    const result = await runGates({
      graph: { gates, modes: { quick: ['needs-base'] }, resources: { host: 1 }, releaseLanes: [] },
      mode: 'quick',
      cwd: repo,
      base: 'HEAD',
      log: () => {},
    })
    const entry = result.ledger.gates[0]
    assert.equal(entry.state, 'skipped')
    assert.equal(entry.skipReason, BASE_EQUALS_HEAD_SKIP_REASON)
    assert.match(entry.skipReason, /no change scope \(base equals HEAD\)/u)
    assert.deepEqual(result.ledger.summary.skipped, ['needs-base'])
    assert.deepEqual(result.ledger.summary.passed, [])
    assert.equal(result.ledger.summary.verdict, 'passed')
    assert.equal(existsSync(marker), false, 'a skipped gate must not execute its command')
    assert.equal(result.exitCode, 0)
    const saved = JSON.parse(readFileSync(result.ledgerPath, 'utf8'))
    assert.equal(saved.gates[0].state, 'skipped')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('rule 6: release validates before publishing and forbids local publish', () => {
  const input = liveInputs()
  assert.deepEqual(rule6Problems({
    releaseWorkflow: read('.github/workflows/release.yml'),
    scripts: input.scripts,
    precheckSource: input.precheckSource,
    publishGuardSource: input.publishGuardSource,
  }), knownProblems(KNOWN_R6_VIOLATIONS))
  const problems = rule6Problems({ releaseWorkflow: 'run: npm run typecheck\n', scripts: { prepublishOnly: 'npm run typecheck' } })
  assert.ok(problems.some((problem) => problem.includes('tag commit is on main')))
  assert.ok(problems.some((problem) => problem.includes('local publish')))
})

test('rule 7: processes and the machine lock belong to the runner (known pending: R1/R4)', () => {
  const input = liveInputs()
  assert.deepEqual(rule7Problems({ ...input, scripts: input.scripts }), KNOWN_R7_VIOLATIONS)
  const problems = rule7Problems({
    runnerSource: 'const x = LOCK_CANCEL_GRACE_MS',
    browserSource: 'browser._connection.toImpl(browser)',
    timeoutTestSource: "function killSpawned(child) { child.kill('SIGKILL') }",
    heavyRunDoc: '锁文件不会残留',
    graphSource: '',
    graphValidationSource: '',
    scripts: { 'test:x': 'node scripts/dev/heavy-lock.mjs -- node x.mjs' },
    gates: [{}],
  })
  assert.ok(problems.some((problem) => problem.includes('LOCK_CANCEL_GRACE_MS')))
  assert.ok(problems.some((problem) => problem.includes('wraps heavy-lock')))
})

test('rule 8: runtime code, CI helpers, scheduling, and bootstrap keep their boundaries (known pending: R4)', () => {
  const input = liveInputs()
  assert.deepEqual(rule8Problems(input), KNOWN_R8_VIOLATIONS)
  assert.ok(runtimeTestImportProblems([{ path: 'scripts/x.mjs', text: "import { x } from '../tests/x.mjs'\n" }])
    .some((problem) => problem.includes('imports tests/x.mjs')))
  assert.ok(workflowBootstrapProblemsForFile({
    path: 'fixture.yml',
    text: [
      'jobs:',
      '  job:',
      '    steps:',
      '      - name: Run helper',
      '        run: node scripts/helper.mjs',
      '      - name: Checkout',
      '        uses: actions/checkout@v4',
      '',
    ].join('\n'),
  }).some((problem) => problem.includes('before the checkout/bootstrap')))
})

test('rule 9: change and evidence rules are present and guarded', () => {
  const problems = rule9Problems({
    rulesDoc: read('docs/checks.md'),
    reviewSkill: read('.agents/skills/code-review/SKILL.md'),
    agents: read('AGENTS.md'),
    githubAgents: read('.github/AGENTS.md'),
    releaseEvidence: JSON.parse(read('tests/acceptance/evidence/release.json')),
    gates: GATES,
    guardSource: readFileSync(fileURLToPath(import.meta.url), 'utf8'),
  })
  assert.deepEqual(problems, KNOWN_R9_PROBLEMS)
  assert.ok(rule9Problems({
    rulesDoc: '## Rule 1 — x\n',
    reviewSkill: '',
    agents: '',
    githubAgents: '',
    releaseEvidence: { hosts: [{ gates: ['gone-gate'] }] },
    gates: GATES,
    guardSource: '',
  }).some((problem) => problem.includes('gone-gate')))
})
