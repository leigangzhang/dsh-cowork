import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GATES, STANDALONE_GATES } from '../../tools/gates/graph.mjs'
import { MODES } from '../../tools/gates/modes.mjs'
import { BASE_EQUALS_HEAD_SKIP_REASON } from '../../tools/gates/ledger.mjs'
import { runGates } from '../../tools/gates/scheduler.mjs'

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
// R3 cleared the step-name and documentation wording violations; any regression reddens this guard.
const KNOWN_R1_VIOLATIONS = Object.freeze([])

/** Documentation wording that uses lane for a mode, gate, job, step, or script. */
const DOC_LANE_PATTERNS = Object.freeze([
  [/\bRun\s+[A-Za-z0-9:_-]+\s+lane\b/iu, 'names a mode step with "lane"'],
  [/\b(?:quick|pr|record|static|unit|release|heavy|nightly)\s+lane\b/iu, 'uses lane for a mode'],
  [/\b(?:gate|mode|job|script|step)\s+lane\b/iu, 'uses lane for a non-evidence item'],
])

function workflowLaneProblems(workflow) {
  const problems = []
  const occurrences = new Map()
  for (const match of workflow.text.matchAll(/^\s*- name:\s*(.+?)\s*$/gm)) {
    const name = match[1].replace(/^['"]|['"]$/gu, '')
    if (!/\bRun\b.*\blane\b/iu.test(name)) continue
    const count = (occurrences.get(name) ?? 0) + 1
    occurrences.set(name, count)
    problems.push(`${workflow.path}: step name "${name}"${count > 1 ? ` #${count}` : ''} uses lane for a mode`)
  }
  return problems
}

function documentationLaneProblems(doc) {
  const problems = []
  for (const [index, line] of doc.text.split('\n').entries()) {
    for (const [pattern, reason] of DOC_LANE_PATTERNS) {
      if (pattern.test(line)) problems.push(`${doc.path}:${index + 1}: ${reason}`)
    }
  }
  return problems
}

function rule1Problems({ workflows, githubAgents, docs = [] }) {
  const problems = [
    ...workflows.flatMap(workflowLaneProblems),
    ...docs.flatMap(documentationLaneProblems),
  ]
  if (/Run\s+`?<lane>`?\s+lane/u.test(githubAgents)) {
    problems.push('.github/AGENTS.md: step-prefix rule prescribes Run `<lane>` lane')
  }
  if (/gate\s+lanes\b/iu.test(githubAgents)) {
    problems.push('.github/AGENTS.md: uses lane for gates')
  }
  return [...new Set(problems)].sort()
}

// Rule 2: one entry point.
// Remaining violations must match exactly; each names the PR responsible and why it waits.
const KNOWN_R2_VIOLATIONS = Object.freeze([
  {
    owner: 'R1b',
    reason: 'live is paused; route live.yml through gates live when live is redesigned',
    problem: ".github/workflows/live.yml: calls npm run build directly (gate build)",
  },
  {
    owner: 'R1b',
    reason: 'live is paused; route live.yml through gates live when live is redesigned',
    problem: ".github/workflows/live.yml: calls npm run test:e2e:live directly (gate test-e2e-live)",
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
// Four host-matrix gate ids are still referenced by committed release evidence
// (release.json); re-recording that evidence needs live credentials and a heavy
// host, so their rename waits for that re-record (docs/checks.md rule 9). Any
// other naming violation reddens this guard.
const RELEASE_EVIDENCE_DEFERRAL = '发布证据 release.json 引用；随证据重录一起改名（docs/checks.md 规则 9）'
const DEFERRED_GATE_SCRIPTS = new Map([
  ['host-smoke', 'test:host-smoke'],
  ['host-smoke-floor', 'test:host-smoke'],
  ['e2e', 'test:e2e'],
  ['e2e-floor', 'test:e2e'],
])
const KNOWN_R3_VIOLATIONS = Object.freeze(
  [...DEFERRED_GATE_SCRIPTS.keys()]
    .map((gateId) => ({ reason: RELEASE_EVIDENCE_DEFERRAL, problem: `gate ${gateId}: no script name converts to ${gateId}` }))
    .sort((a, b) => (a.problem < b.problem ? -1 : a.problem > b.problem ? 1 : 0)),
)
const SCRIPT_DOMAINS = new Set(['check', 'test', 'coverage', 'evidence', 'release', 'dev'])
const GATED_DOMAINS = new Set(['check', 'test', 'coverage'])
const SCRIPT_ENTRY_POINTS = new Set(['build', 'test', 'gates', 'prepack', 'prepublishOnly'])

function transformedScriptNames(scripts) {
  return new Map(Object.keys(scripts).map((name) => [name.replaceAll(':', '-'), name]))
}

function scriptDomain(name) {
  const match = /^([a-z]+):(.+)$/u.exec(name)
  return match === null ? null : match[1]
}

function scriptNameProblems(name) {
  if (SCRIPT_ENTRY_POINTS.has(name)) return []
  const domain = scriptDomain(name)
  if (domain === null || !SCRIPT_DOMAINS.has(domain)) {
    return [`script ${name}: name is not <domain>:<object> with a declared domain`]
  }
  return []
}

function scriptMissingGateProblems(name, gateIds, deferredScripts) {
  if (!GATED_DOMAINS.has(scriptDomain(name)) || deferredScripts.has(name)) return []
  const expected = name.replaceAll(':', '-')
  if (gateIds.has(expected) || gateIds.has(`${expected}-floor`)) return []
  return [`script ${name}: has no gate named ${expected}`]
}

function scriptMutationProblems(name) {
  if (scriptDomain(name) !== 'test' || !/:(?:update|record|capture|install)$/u.test(name)) return []
  return [`script ${name}: changes files, so its domain must be dev, evidence, or release`]
}

function scriptNamingProblems(name, gateIds, deferredScripts = new Set()) {
  return [
    ...scriptNameProblems(name),
    ...scriptMissingGateProblems(name, gateIds, deferredScripts),
    ...scriptMutationProblems(name),
  ]
}

function gateNamingProblems(gate, transformed) {
  const hasScript = transformed.has(gate.id)
    || (gate.id.endsWith('-floor') && transformed.has(gate.id.slice(0, -'-floor'.length)))
  return hasScript ? [] : [`gate ${gate.id}: no script name converts to ${gate.id}`]
}

/**
 * The same-name script each gate must invoke: the script whose name converts
 * to the gate id, or to the base id for a `-floor` instance. A deferred gate
 * keeps the script it was paired with before the rename.
 */
function expectedGateScript(gate, transformed) {
  if (DEFERRED_GATE_SCRIPTS.has(gate.id)) return DEFERRED_GATE_SCRIPTS.get(gate.id)
  const baseId = gate.id.endsWith('-floor') ? gate.id.slice(0, -'-floor'.length) : gate.id
  return transformed.get(baseId)
}

function gateCallProblems(gate, expected) {
  if (expected === undefined) return []
  const callsSame = gate.command === 'npm' && gate.args[0] === 'run' && gate.args[1] === expected
  return callsSame ? [] : [`gate ${gate.id}: does not call its same-name script ${expected}`]
}

function rule3Problems({ scripts, gates = GATES }) {
  const gateIds = new Set(gates.map((gate) => gate.id))
  const transformed = transformedScriptNames(scripts)
  const deferredScripts = new Set(DEFERRED_GATE_SCRIPTS.values())
  const problems = [
    ...Object.keys(scripts).flatMap((name) => scriptNamingProblems(name, gateIds, deferredScripts)),
    ...gates.flatMap((gate) => gateNamingProblems(gate, transformed)),
    ...gates.flatMap((gate) => gateCallProblems(gate, expectedGateScript(gate, transformed))),
  ]
  return [...new Set(problems)].sort()
}

// Rule 4: one definition.
// Known pending for R4 only: cleanupBudgetMs per gate (cleanup budget) and PIPELINE_OUTCOMES in publish-heavy.mjs (the heavy job passes one env var per step outcome; migrating it needs a ci.yml env restructure outside R1's behavior fixes). The live violations below must match exactly; fixing or adding one reddens this guard.
const KNOWN_R4_VIOLATIONS = Object.freeze([
  "gate build: missing cleanupBudgetMs",
  "gate check-code-health: missing cleanupBudgetMs",
  "gate check-invariant-delta: missing cleanupBudgetMs",
  "gate check-repo-rules: missing cleanupBudgetMs",
  "gate check-rules-self-test: missing cleanupBudgetMs",
  "gate check-transcripts: missing cleanupBudgetMs",
  "gate check-typescript: missing cleanupBudgetMs",
  "gate coverage-gaps: missing cleanupBudgetMs",
  "gate coverage-layered: missing cleanupBudgetMs",
  "gate e2e-floor: missing cleanupBudgetMs",
  "gate e2e: missing cleanupBudgetMs",
  "gate evidence-compose: missing cleanupBudgetMs",
  "gate evidence-verify: missing cleanupBudgetMs",
  "gate host-smoke-floor: missing cleanupBudgetMs",
  "gate host-smoke: missing cleanupBudgetMs",
  "gate release-build: missing cleanupBudgetMs",
  "gate release-pack-check: missing cleanupBudgetMs",
  "gate release-verify: missing cleanupBudgetMs",
  "gate test-browser: missing cleanupBudgetMs",
  "gate test-budget: missing cleanupBudgetMs",
  "gate test-e2e-bash: missing cleanupBudgetMs",
  "gate test-e2e-live: missing cleanupBudgetMs",
  "gate test-mutation: missing cleanupBudgetMs",
  "gate test-negative-controls: missing cleanupBudgetMs",
  "gate test-reproductions: missing cleanupBudgetMs",
  "gate test-unit: missing cleanupBudgetMs",
  "gate test-visual: missing cleanupBudgetMs",
  "scripts/ci/publish-heavy.mjs: PIPELINE_OUTCOMES hand-writes workflow step names",
])
const HAND_WRITTEN_STEP_LISTS = Object.freeze([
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
// R2 fixed the hand-written mode lists; any regression reddens this guard.
const KNOWN_R5_VIOLATIONS = Object.freeze([])

function rule5Problems({ gates = GATES, modes, standalone = STANDALONE_GATES, modesSource }) {
  const problems = []
  if (!/export const BASE_SETS\b/u.test(modesSource)) {
    problems.push('tools/gates/modes.mjs: modes are hand-written gate lists; no composed base sets')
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
  const reruns = ['npm run check:typescript', 'npm test', 'npm run check:repo-rules']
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
// Known pending for R4 only: graph.mjs/graph-validation.mjs still lack per-lane cleanup budgets and the timeout-plus-cleanup bound. The live violations below must match exactly; fixing or adding one reddens this guard.
const KNOWN_R7_VIOLATIONS = Object.freeze([
  "tools/gates/graph-validation.mjs: does not validate a gate timeout plus cleanup below its job limit",
  "tools/gates/graph.mjs: no lane declares cleanupBudgetMs",
])
const LOCK_WRAPPER = 'scripts/dev/heavy-lock.mjs'

function sliceFunction(source, name, nextMarker) {
  const start = source.indexOf(name)
  if (start < 0) return ''
  const end = nextMarker === undefined ? source.length : source.indexOf(nextMarker, start)
  return source.slice(start, end < 0 ? source.length : end)
}

function runnerLockProblems(processSource) {
  const problems = []
  if (/\bLOCK_CANCEL_GRACE_MS\b/u.test(processSource) && !/(?:const|let|var)\s+LOCK_CANCEL_GRACE_MS\b/u.test(processSource)) {
    problems.push('tools/gates/process.mjs: LOCK_CANCEL_GRACE_MS is referenced but never defined')
  }
  const acquire = sliceFunction(processSource, 'function acquireMachineLock', '/** Take the machine lock once, if it is needed and not already held. */')
  const stdoutHandler = acquire.slice(acquire.indexOf("child.stdout.on('data'"), acquire.indexOf("child.stderr.on('data'"))
  if (stdoutHandler !== '' && !/cancelled/u.test(stdoutHandler)) {
    problems.push('tools/gates/process.mjs: LOCKED after cancellation still resolves as acquired')
  }
  return problems
}

function browserCleanupProblems(browserSource) {
  const problems = []
  if (/_connection\.toImpl|browserProcess\.process\.pid/u.test(browserSource)) {
    problems.push('scripts/lanes/browser-panel.mjs: Chromium pid comes from private Playwright internals')
  }
  const forceKill = sliceFunction(browserSource, 'async function forceKillBrowser', 'async function closeResource')
  if (/processAlive\(pid\)/u.test(forceKill) && !/processGroupAlive/u.test(forceKill)) {
    problems.push('scripts/lanes/browser-panel.mjs: force-kill checks only the leader pid')
  }
  const closeBrowser = sliceFunction(browserSource, 'async function closeBrowserResource', 'async function disposeLaneResources')
  if (/await browser\.close\(\)/u.test(closeBrowser) && !/Promise\.race|timeout/u.test(closeBrowser)) {
    problems.push('scripts/lanes/browser-panel.mjs: browser.close has no timeout before force-kill')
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

function rule7Problems({ processSource, browserSource, timeoutTestSource, heavyRunDoc, graphValidationSource, scripts, gates = GATES }) {
  const problems = [
    ...runnerLockProblems(processSource),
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
  "package.json:check:invariant-delta: invokes a script under scripts/ci/ directly",
  "package.json:dev:fallow-audit: invokes a script under scripts/ci/ directly",
  "package.json:dev:fallow-health: invokes a script under scripts/ci/ directly",
  "package.json:dev:fallow-report: invokes a script under scripts/ci/ directly",
  "scripts/ci/fallow-audit.mjs: local fallow tooling is not GitHub integration",
  "scripts/ci/fallow-gate.mjs: local fallow tooling is not GitHub integration",
  "scripts/ci/fallow-health.mjs: local fallow tooling is not GitHub integration",
  "scripts/ci/fallow-report.mjs: local fallow tooling is not GitHub integration",
  "scripts/ci/fallow-script-support.mjs: local fallow tooling is not GitHub integration",
  "scripts/evidence/dsh-host-session.mjs: imports tests/e2e/support/versions.mjs",
  "scripts/evidence/evidence-compose.mjs: imports tests/e2e/support/catalog.mjs",
  "scripts/evidence/verification-report.mjs: imports tests/acceptance/support/cli.mjs",
  "scripts/evidence/verification-report.mjs: imports tests/e2e/support/catalog.mjs",
  "scripts/lanes/browser-panel.mjs: imports tests/browser/faults.mjs",
  "scripts/lanes/browser-panel.mjs: imports tests/browser/fixtures.mjs",
  "scripts/lanes/browser-panel.mjs: imports tests/browser/scenarios.mjs",
  "scripts/lanes/browser-panel.mjs: imports tests/browser/support/checks.mjs",
  "scripts/lanes/browser-panel.mjs: imports tests/e2e/support/scripted-model.mjs",
  "scripts/lanes/budget.mjs: imports tests/e2e/support/context.mjs",
  "scripts/lanes/budget.mjs: imports tests/e2e/support/fixture.mjs",
  "scripts/lanes/budget.mjs: imports tests/e2e/support/scripted-model.mjs",
  "scripts/lanes/e2e.mjs: imports tests/e2e/scenarios/index.mjs",
  "scripts/lanes/e2e.mjs: imports tests/e2e/support/checks.mjs",
  "scripts/lanes/e2e.mjs: imports tests/e2e/support/context.mjs",
  "scripts/lanes/e2e.mjs: imports tests/e2e/support/faults.mjs",
  "scripts/lanes/e2e.mjs: imports tests/e2e/support/fixture.mjs",
  "scripts/lanes/e2e.mjs: imports tests/e2e/support/lane-timeouts.mjs",
  "scripts/lanes/e2e.mjs: imports tests/e2e/support/live-budget.mjs",
  "scripts/lanes/e2e.mjs: imports tests/e2e/support/scripted-model.mjs",
  "scripts/lanes/e2e.mjs: imports tests/e2e/support/versions.mjs",
  "scripts/lanes/negative-controls.mjs: imports tests/acceptance/support/cli.mjs",
  "scripts/lanes/negative-controls.mjs: imports tests/acceptance/transcripts/faults.mjs",
  "scripts/lanes/negative-controls.mjs: imports tests/browser/faults.mjs",
  "scripts/lanes/negative-controls.mjs: imports tests/e2e/support/faults.mjs",
  "scripts/lanes/transcripts.mjs: imports tests/acceptance/transcripts/faults.mjs",
  "scripts/lanes/transcripts.mjs: imports tests/acceptance/transcripts/snapshot.mjs",
  "scripts/lanes/transcripts.mjs: imports tests/acceptance/transcripts/suites.mjs",
  "scripts/lanes/transcripts.mjs: imports tests/e2e/support/fixture.mjs",
  "scripts/lanes/transcripts.mjs: imports tests/e2e/support/host-client.mjs",
  "scripts/lanes/transcripts.mjs: imports tests/e2e/support/scripted-model.mjs",
  "scripts/lanes/ui-capture.mjs: imports tests/browser/fixtures.mjs",
  "scripts/lanes/ui-capture.mjs: imports tests/browser/scenarios.mjs",
  "scripts/lanes/ui-capture.mjs: imports tests/e2e/support/scripted-model.mjs",
  "tools/gates/cli.mjs: depends on scripts/ci/fallow-audit.mjs",
  "tools/gates/cli.mjs: depends on scripts/ci/fallow-gate.mjs",
  "tools/gates/cli.mjs: depends on scripts/ci/job-summary.mjs",
  "tools/gates/graph.mjs: depends on scripts/ci/fallow-audit.mjs",
  "tools/gates/graph.mjs: depends on scripts/ci/fallow-gate.mjs",
  "tools/gates/graph.mjs: depends on scripts/ci/fallow-script-support.mjs",
  "tools/gates/graph.mjs: depends on scripts/ci/invariant-delta.mjs",
  "tools/gates/graph.mjs: depends on scripts/ci/job-summary.mjs",
  "tools/gates/ledger.mjs: depends on scripts/ci/job-summary.mjs",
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
    const invokesRepo = /\b(?:node|npm run|bash)\s+(?:--[^\s]+\s+)*["']?(?:\.\/)?(?:scripts|tools)\//u.test(step) || /\bnpm run\b/u.test(step)
    if (invokesRepo && !code) problems.push(`${workflow.path}: runs a repository command before the checkout/bootstrap`)
  }
  return problems
}

/**
 * Scripts under `scripts/evidence/` that assemble or verify release evidence.
 * A test runner belongs in `scripts/lanes/`; adding one here reddens rule 8.
 */
const EVIDENCE_ASSEMBLY_FILES = Object.freeze(new Set([
  'browser-evidence.mjs',
  'cli-support.mjs',
  'client-coverage.mjs',
  'coverage-check.mjs',
  'coverage-istanbul.mjs',
  'coverage-lcov.mjs',
  'coverage-merge.mjs',
  'coverage-owners.mjs',
  'dsh-host-session.mjs',
  'evidence-compose.mjs',
  'evidence-sanitize.mjs',
  'file-walk.mjs',
  'git-state.mjs',
  'lane-environment.mjs',
  'lane-result.mjs',
  'release-gate.mjs',
  'ui-capture-support.mjs',
  'verification-report.mjs',
]))

function evidenceDirectoryProblems(files) {
  return files
    .filter((file) => !EVIDENCE_ASSEMBLY_FILES.has(posix.basename(file.path)))
    .map((file) => `${file.path}: test-running scripts belong in scripts/lanes/`)
}

function rule8Problems({ runtimeFiles, scriptsCiFiles, schedulingFiles, workflows, scripts, evidenceFiles }) {
  return [
    ...runtimeTestImportProblems(runtimeFiles),
    ...scriptsCiProblems({ files: scriptsCiFiles, scripts }),
    ...schedulingCiDependencyProblems(schedulingFiles),
    ...evidenceDirectoryProblems(evidenceFiles),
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
    modesSource: read('tools/gates/modes.mjs'),
    processSource: read('tools/gates/process.mjs'),
    precheckSource: read('scripts/ci/release-precheck.mjs'),
    publishGuardSource: read('scripts/release/publish-guard.mjs'),
    graphValidationSource: read('tools/gates/graph-validation.mjs'),
    browserSource: read('scripts/lanes/browser-panel.mjs'),
    timeoutTestSource: read('tests/guards/gate-timeout.test.mjs'),
    heavyRunDoc: read('docs/heavy-run.md'),
    runtimeFiles: [...walk('src', ['.ts', '.tsx']), ...walk('scripts', ['.mjs'])].map((path) => ({ path, text: read(path) })),
    evidenceFiles: walk('scripts/evidence', ['.mjs']).map((path) => ({ path, text: read(path) })),
    scriptsCiFiles: ciFiles,
    schedulingFiles: walk('tools/gates', ['.mjs']).map((path) => ({ path, text: read(path) })),
    docs: [...walk('docs', ['.md']), ...walk('.agents/skills', ['.md']), ...walk('tests', ['.md']), ...walk('scripts', ['.md']), ...walk('tools', ['.md']), ...walk('.github', ['.md'])]
      .filter((path) => !path.startsWith('docs/plan/') && path !== 'docs/checks.md')
      .map((path) => ({ path, text: read(path) })),
  }
}

test('rule 1: CI step names and docs use lane only for release evidence', () => {
  const input = liveInputs()
  assert.deepEqual(rule1Problems({ workflows: input.workflows, githubAgents: read('.github/AGENTS.md'), docs: input.docs }), KNOWN_R1_VIOLATIONS)
  assert.ok(rule1Problems({
    workflows: [{ path: 'fixture.yml', text: '      - name: Run quick lane\n' }],
    githubAgents: '',
  }).some((problem) => problem.includes('Run quick lane')))
  assert.ok(rule1Problems({
    workflows: [],
    githubAgents: '',
    docs: [{ path: 'docs/guide.md', text: 'Run quick lane before merging.\n' }],
  }).some((problem) => problem.includes('docs/guide.md:1')), 'docs wording using lane for a mode must turn the guard red')
  assert.ok(rule1Problems({
    workflows: [],
    githubAgents: 'gate lanes: tools/gates/graph.mjs\n',
    docs: [],
  }).some((problem) => problem.includes('uses lane for gates')), '.github/AGENTS.md wording using lane for gates must turn the guard red')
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
    workflows: [{ path: 'fixture.yml', text: '        run: npm run test:unit\n' }],
    gates: input.gates,
  }).some((problem) => problem.includes('npm run test:unit')))
})

test('rule 3: npm script names and gate ids infer each other', () => {
  const input = liveInputs()
  assert.deepEqual(rule3Problems({ scripts: input.scripts, gates: input.gates }), knownProblems(KNOWN_R3_VIOLATIONS))
  for (const entry of KNOWN_R3_VIOLATIONS) {
    assert.ok(entry.reason.trim() !== '', `${entry.problem} needs a reason`)
  }
  assert.ok(rule3Problems({
    scripts: { 'test:unit': 'node x', 'other:thing': 'node y' },
    gates: [{ id: 'test-unit', command: 'npm', args: ['run', 'test:unit'] }],
  }).some((problem) => problem.includes('script other:thing')))
  assert.ok(rule3Problems({
    scripts: { 'test:unit': 'node x', 'test:e2e': 'node y' },
    gates: [{ id: 'test-unit', command: 'npm', args: ['run', 'test:e2e'] }],
  }).some((problem) => problem.includes('gate test-unit: does not call its same-name script test:unit')))
  assert.ok(rule3Problems({
    scripts: { 'test:unit': 'node y' },
    gates: [{ id: 'test-unit-floor', command: 'npm', args: ['run', 'test:unit'] }],
  }).length === 0, 'a floor instance calls the same script as its latest instance')
  assert.ok(rule3Problems({
    scripts: { 'test:unit': 'node x' },
    gates: [{ id: 'unit', command: 'npm', args: ['run', 'test:unit'] }],
  }).some((problem) => problem.includes('gate unit: no script name converts to unit')), 'a gate id outside the release-evidence deferral must turn the guard red')
  assert.ok(rule3Problems({
    scripts: input.scripts,
    gates: input.gates.map((gate) => (gate.id === 'host-smoke' ? { ...gate, args: ['run', 'test:e2e'] } : gate)),
  }).some((problem) => problem.includes('gate host-smoke: does not call its same-name script test:host-smoke')), 'a deferred gate must still call its own script')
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

test('rule 5: modes compose from base sets and cover every gate', () => {
  const input = liveInputs()
  assert.deepEqual(rule5Problems({
    gates: input.gates,
    modes: MODES,
    standalone: STANDALONE_GATES,
    modesSource: input.modesSource,
  }), KNOWN_R5_VIOLATIONS)
  assert.ok(rule5Problems({
    gates: [{ id: 'loose' }],
    modes: { quick: [] },
    standalone: [],
    modesSource: 'export const BASE_SETS = {}',
  }).some((problem) => problem.includes('gate loose: belongs to no mode')))
  assert.deepEqual(rule5Problems({
    gates: input.gates,
    modes: MODES,
    standalone: STANDALONE_GATES,
    modesSource: 'export const BASE_MODES = {}',
  }), ['tools/gates/modes.mjs: modes are hand-written gate lists; no composed base sets'])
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
        requiresBuild: false,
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
  const problems = rule6Problems({ releaseWorkflow: 'run: npm run check:typescript\n', scripts: { prepublishOnly: 'npm run check:typescript' } })
  assert.ok(problems.some((problem) => problem.includes('tag commit is on main')))
  assert.ok(problems.some((problem) => problem.includes('local publish')))
})

test('rule 7: processes and the machine lock belong to the runner (known pending: R1/R4)', () => {
  const input = liveInputs()
  assert.deepEqual(rule7Problems({ ...input, scripts: input.scripts }), KNOWN_R7_VIOLATIONS)
  const problems = rule7Problems({
    processSource: 'const x = LOCK_CANCEL_GRACE_MS',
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
  const live = liveInputs()
  const missingGrace = rule7Problems({
    ...live,
    processSource: live.processSource.replace(/export const LOCK_CANCEL_GRACE_MS = [^\n]*\n/u, ''),
  })
  assert.ok(missingGrace.some((problem) => problem.includes('LOCK_CANCEL_GRACE_MS')), 'dropping the lock cancel grace constant must turn the rule 7 guard red')
  const allowingLateLocked = rule7Problems({
    ...live,
    processSource: live.processSource.replace('if (cancelled) {\n        child.stdin.end()', 'if (false) {\n        child.stdin.end()'),
  })
  assert.ok(allowingLateLocked.some((problem) => problem.includes('LOCKED after cancellation')), 'allowing a late LOCKED must turn the rule 7 guard red')
})

test('rule 8: runtime code, CI helpers, scheduling, and bootstrap keep their boundaries (known pending: R4)', () => {
  const input = liveInputs()
  assert.deepEqual(rule8Problems(input), KNOWN_R8_VIOLATIONS)
  assert.ok(runtimeTestImportProblems([{ path: 'scripts/x.mjs', text: "import { x } from '../tests/x.mjs'\n" }])
    .some((problem) => problem.includes('imports tests/x.mjs')))
  assert.ok(evidenceDirectoryProblems([{ path: 'scripts/evidence/e2e.mjs', text: '' }])
    .some((problem) => problem.includes('test-running scripts belong in scripts/lanes/')),
  'a test-running script placed back in scripts/evidence must turn the guard red')
  for (const command of ['node scripts/helper.mjs', 'node "scripts/helper.mjs"', "node './scripts/helper.mjs'"]) {
    assert.ok(workflowBootstrapProblemsForFile({
      path: 'fixture.yml',
      text: [
        'jobs:',
        '  job:',
        '    steps:',
        '      - name: Run helper',
        `        run: ${command}`,
        '      - name: Checkout',
        '        uses: actions/checkout@v4',
        '',
      ].join('\n'),
    }).some((problem) => problem.includes('before the checkout/bootstrap')), `${command} must be rejected before checkout`)
  }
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
