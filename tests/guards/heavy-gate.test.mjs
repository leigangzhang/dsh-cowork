import { sha256 } from '../../scripts/lib/identity.mjs'
import { istanbulCoverageFromRecords } from '../../scripts/lib/coverage-istanbul.mjs'
import { parseLcov } from '../../scripts/lib/coverage-lcov.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { collectGateArtifact } from '../../scripts/review/gate-artifact.mjs'
import { GATES } from '../../tools/gates/graph.mjs'
import { MODES } from '../../tools/gates/modes.mjs'
import {
  bindStandaloneLane,
  mergeOnlyRequested,
} from '../../scripts/lanes/coverage-layered.mjs'
import {
  checkCiUnitArtifact,
  ciUnitIdentityProblems,
  HEAVY_COMMANDS,
  HEAVY_GATE_IDS,
} from '../../scripts/lib/heavy-contract.mjs'
import {
  buildHeavyResult,
  heavyDecision,
  heavyPipelineReasons,
  MISSING_COVERAGE_GAPS,
  mergeCommandResults,
  readCommandResults,
  readCoverageGapReport,
  sanitizeCoverageGapText,
  writeHeavyResult,
} from '../../scripts/ci/publish-heavy.mjs'
import { parseWorkflowStepLabels, parseWorkflowStepOutcomeRefs, workflowStepOutcomeLabels } from '../../scripts/ci/workflow-steps.mjs'

const head = 'a'.repeat(40)
const base = 'b'.repeat(40)
const diff = 'c'.repeat(64)
const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

function artifact(overrides = {}) {
  return {
    resolved: { baseSha: base, headSha: head },
    diff: { sha256: diff },
    porcelain: [],
    ...overrides,
  }
}

function commandsWith(overrides = {}) {
  return HEAVY_COMMANDS.map((spec) => ({ ...spec, exitCode: 0, ...(overrides[spec.name] ?? {}) }))
}

test('heavyDecision passes only for a clean matching artifact and blocking exits', () => {
  const before = artifact()
  const commands = commandsWith({ 'test-e2e-bash': { exitCode: 1 } })
  assert.deepEqual(heavyDecision({
    artifact: artifact(),
    beforeArtifact: before,
    expectedHead: head,
    currentMain: base,
    commands,
    baseIsAncestor: true,
  }), { pass: true, reasons: [] })

  const dirty = artifact({ porcelain: ['?? src/a.ts'] })
  const dirtyDecision = heavyDecision({
    artifact: dirty,
    beforeArtifact: before,
    expectedHead: head,
    currentMain: base,
    commands,
    baseIsAncestor: true,
  })
  assert.equal(dirtyDecision.pass, false)
  assert.match(dirtyDecision.reasons.join('\n'), /post-run worktree is dirty/)
})

test('heavyDecision rejects a dirty pre-run tree, a mismatched diff, and a non-ancestor base', () => {
  const mismatched = heavyDecision({
    artifact: artifact(),
    beforeArtifact: artifact({ diff: { sha256: 'd'.repeat(64) } }),
    expectedHead: head,
    currentMain: base,
    commands: commandsWith(),
    baseIsAncestor: false,
  })
  assert.equal(mismatched.pass, false)
  const reasons = mismatched.reasons.join('\n')
  assert.match(reasons, /pre-run diff SHA-256 does not match/)
  assert.match(reasons, /tested base is no longer an ancestor/)

  const dirtyBefore = heavyDecision({
    artifact: artifact(),
    beforeArtifact: artifact({ porcelain: [' M src/a.ts'] }),
    expectedHead: head,
    currentMain: base,
    commands: commandsWith(),
    baseIsAncestor: true,
  })
  assert.match(dirtyBefore.reasons.join('\n'), /pre-run worktree was dirty/)
})

test('heavyDecision names a missing pre-run identity and every missing or failed blocking command', () => {
  const commands = commandsWith({ build: { exitCode: 1 }, 'test-e2e': { exitCode: null } })
  const decision = heavyDecision({
    artifact: artifact(),
    beforeArtifact: null,
    expectedHead: 'f'.repeat(40),
    currentMain: base,
    commands,
    baseIsAncestor: true,
  })
  assert.equal(decision.pass, false)
  const reasons = decision.reasons.join('\n')
  assert.match(reasons, /pre-run gate artifact is missing/)
  assert.match(reasons, /does not match HEAD_SHA/)
  assert.match(reasons, /blocking command build exited 1/)
  assert.match(reasons, /blocking command test-e2e has no exit code/)
  assert.doesNotMatch(reasons, /test-e2e-bash/)
})

test('command results reject duplicate and unknown names and preserve missing exits', () => {
  const project = mkdtempSync(join(tmpdir(), 'cowork-heavy-commands-'))
  try {
    const path = join(project, 'commands.jsonl')
    writeFileSync(path, [
      '{"name":"test-e2e","exitCode":0}',
      '{"name":"build","exitCode":2,"signal":"SIGTERM"}',
      '',
    ].join('\n'))
    const exits = readCommandResults(path)
    assert.deepEqual([...exits.entries()], [
      ['test-e2e', { exitCode: 0, signal: null }],
      ['build', { exitCode: 2, signal: 'SIGTERM' }],
    ])
    const merged = mergeCommandResults(exits)
    assert.equal(merged.find((command) => command.name === 'test-e2e').exitCode, 0)
    assert.equal(merged.find((command) => command.name === 'test-e2e').signal, null)
    assert.equal(merged.find((command) => command.name === 'build').exitCode, 2)
    assert.equal(merged.find((command) => command.name === 'build').signal, 'SIGTERM')
    assert.equal(merged.find((command) => command.name === 'test-host-smoke').exitCode, null)
    assert.equal(merged.find((command) => command.name === 'test-host-smoke').signal, null)

    writeFileSync(path, '{"name":"test-e2e","exitCode":0}\n{"name":"test-e2e","exitCode":1}\n')
    assert.throws(() => readCommandResults(path), /appears more than once/)
    writeFileSync(path, '{"name":"unknown","exitCode":0}\n')
    assert.throws(() => mergeCommandResults(readCommandResults(path)), /unknown command/)
    assert.deepEqual(readCommandResults(join(project, 'missing.jsonl')), new Map())
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('buildHeavyResult records the result identity and every command exit and signal', () => {
  const commands = commandsWith({ 'test-e2e-bash': { exitCode: 1, signal: 'SIGTERM' } })
  const decision = { pass: true, reasons: [] }
  const coverageGaps = { available: true, text: 'changed uncovered lines:\n  none', truncated: false }
  const unitCoverage = { source: 'ci-run', runId: '12345', reason: 'CI unit coverage identity matches this heavy job' }
  const result = buildHeavyResult({
    artifact: artifact(),
    currentMain: base,
    commands,
    decision,
    baseIsAncestor: true,
    coverageGaps,
    unitCoverage,
  })
  assert.equal(result.formatVersion, 1)
  assert.equal(result.head, head)
  assert.equal(result.base, base)
  assert.equal(result.currentMain, base)
  assert.equal(result.diffSha256, diff)
  assert.equal(result.clean, true)
  assert.equal(result.result, 'pass')
  assert.equal(result.commands.length, HEAVY_COMMANDS.length)
  assert.equal(result.commands.find((command) => command.name === 'test-e2e-bash').exitCode, 1)
  assert.equal(result.commands.find((command) => command.name === 'test-e2e-bash').signal, 'SIGTERM')
  assert.equal(result.commands.find((command) => command.name === 'build').signal, null)
  assert.equal(result.commands.find((command) => command.name === 'test-e2e-bash').blocking, false)
  assert.deepEqual(result.coverageGaps, coverageGaps)
  assert.deepEqual(result.unitCoverage, unitCoverage)
  assert.equal(result.commands.find((command) => command.name === 'coverage-gaps').blocking, false)
})

test('the gap report is bounded, strips terminal controls, and rejects symlinks', () => {
  const project = mkdtempSync(join(tmpdir(), 'cowork-heavy-gaps-'))
  try {
    const reportPath = join(project, 'coverage-gaps.txt')
    writeFileSync(reportPath, `\u001B[31mchanged\u001B[0m\r\n${'x'.repeat(13_000)}\n`)
    const report = readCoverageGapReport(reportPath)
    assert.equal(report.available, true)
    assert.doesNotMatch(report.text, /\u001B/)
    assert.match(report.text, /^changed\n/)
    assert.equal(report.truncated, true)
    assert.ok(report.text.length <= 12_000)

    const exactLines = Array.from({ length: 300 }, (_, index) => `line ${String(index)}`).join('\n')
    const exact = sanitizeCoverageGapText(`${exactLines}\n`)
    assert.equal(exact.truncated, false)
    assert.equal(exact.text.split('\n').length, 300)

    const overLines = Array.from({ length: 301 }, (_, index) => `line ${String(index)}`).join('\n')
    const over = sanitizeCoverageGapText(`${overLines}\n`)
    assert.equal(over.truncated, true)
    assert.equal(over.text.split('\n').length, 300)

    const byteCapPath = join(project, 'byte-cap.txt')
    writeFileSync(byteCapPath, `${'\u001B[0m'.repeat(20_000)}visible\n`)
    const byteCap = readCoverageGapReport(byteCapPath)
    assert.equal(byteCap.available, true)
    assert.equal(byteCap.text, '')
    assert.equal(byteCap.truncated, true)

    const outside = join(project, 'outside.txt')
    const linked = join(project, 'linked.txt')
    writeFileSync(outside, 'not published\n')
    symlinkSync(outside, linked)
    const symlinkReport = readCoverageGapReport(linked)
    assert.equal(symlinkReport.available, false)
    assert.match(symlinkReport.reason, /not a regular file/)

    assert.deepEqual(readCoverageGapReport(join(project, 'missing.txt')), MISSING_COVERAGE_GAPS)
    assert.equal(sanitizeCoverageGapText('a\u0000b\nc').text, 'ab\nc')
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('writeHeavyResult writes one stable JSON artifact', () => {
  const project = mkdtempSync(join(tmpdir(), 'cowork-heavy-result-'))
  try {
    const path = join(project, 'nested', 'heavy-result.json')
    const result = { formatVersion: 1, result: 'pass' }
    writeHeavyResult(path, result)
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), result)
    assert.equal(readFileSync(path, 'utf8').endsWith('\n'), true)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('the heavy contract derives from the graph and keeps the plan-named gate ids', () => {
  assert.deepEqual(HEAVY_GATE_IDS, ['build', 'release-build', 'test-host-smoke', 'test-e2e', 'check-transcripts', 'test-browser', 'test-visual', 'coverage-layered', 'test-mutation', 'coverage-gaps', 'test-e2e-bash'])
  assert.deepEqual(HEAVY_COMMANDS.map((command) => command.name), [...HEAVY_GATE_IDS])
  for (const command of HEAVY_COMMANDS) {
    const gate = GATES.find((entry) => entry.id === command.name)
    assert.ok(gate, `${command.name} must be a declared gate`)
    assert.equal(command.blocking, gate.allowFailure !== true, `${command.name} blocking must follow allowFailure`)
    assert.ok(command.command.includes(gate.args[0]), `${command.name} command must start from the gate's npm script`)
  }
})

test('the CI heavy job runs one aggregate and writes its result artifact', () => {
  const workflow = readFileSync(resolve(repoRoot, '.github/workflows/ci.yml'), 'utf8')
  const heavy = workflow.slice(workflow.indexOf('\n  heavy:\n'))
  assert.match(heavy, /^    runs-on: \[self-hosted, heavy\]$/m)
  assert.match(heavy, /HEAVY_BEFORE_ARTIFACT/)
  assert.match(heavy, /HEAVY_RESULT_PATH/)
  assert.match(heavy, /run: npm run gates -- heavy --base "\$BASE_SHA" --commands-file "\$HEAVY_COMMANDS_FILE"/)
  assert.match(heavy, /DSH_COVERAGE_MERGE_ONLY: "1"/)
  assert.match(heavy, /run: node scripts\/ci\/publish-heavy\.mjs/)
  assert.match(heavy, /^        if: always\(\) && steps\.checkout\.outcome == 'success'$/m)
  // No per-lane commands survive; only the required local unit fallback does.
  assert.doesNotMatch(workflow, /npm run (?:typecheck|build|test:host-smoke|coverage:layered|coverage:gaps|test:e2e(?::bash)?|check:transcripts|invariant-delta)\b/u)
  assert.match(heavy, /if: steps\.unit\.outputs\.reuse == 'false'\n        env:\n          DSH_JOB_SUMMARY_EXTERNAL: "1"\n        run: npm run gates -- unit --base "\$BASE_SHA"$/mu)
})

test('the CI unit artifact is reused only for the same head, base, diff, and clean worktree', () => {
  const artifact = { resolved: { headSha: head, baseSha: base }, diff: { sha256: diff } }
  const ledger = {
    mode: 'unit',
    identity: { headSha: head, baseSha: base, diffSha256: diff, porcelain: [] },
    gates: [{ id: 'test-unit', state: 'passed' }],
  }
  assert.deepEqual(ciUnitIdentityProblems({ ledger, artifact }), [])
  const problems = (mutate) => ciUnitIdentityProblems({ ledger: mutate(structuredClone(ledger)), artifact }).join('\n')
  assert.match(problems((value) => { value.identity.headSha = 'f'.repeat(40); return value }), /does not match this job's head/)
  assert.match(problems((value) => { value.identity.baseSha = 'f'.repeat(40); return value }), /does not match this job's base/)
  assert.match(problems((value) => { value.identity.diffSha256 = 'f'.repeat(64); return value }), /diff SHA-256 does not match/)
  assert.match(problems((value) => { value.identity.porcelain = ['?? x']; return value }), /dirty worktree/)
  assert.match(problems((value) => { value.gates[0].state = 'skipped'; return value }), /records test-unit as skipped/)
  assert.match(problems((value) => { value.mode = 'heavy'; return value }), /not unit/)
  assert.match(problems((value) => { value.mode = 'ci-unit'; return value }), /not unit/)
  assert.match(ciUnitIdentityProblems({ ledger, artifact: null }).join('\n'), /no pre-run gate artifact/)
  assert.match(ciUnitIdentityProblems({ ledger: null, artifact }).join('\n'), /not a JSON object/)
})

function unitArtifact(unitDir, headSha) {
  const runId = 'unit-1'
  const lcov = 'TN:\nSF:src/a.ts\nDA:1,1\nend_of_record\n'
  const istanbul = JSON.stringify(istanbulCoverageFromRecords(parseLcov(lcov), { root: unitDir }))
  const meta = JSON.stringify({
    lane: 'unit', formatVersion: 1, gateRun: runId, exitCode: 0,
    artifact: { head: headSha, gitStatus: [], dirty: false },
    istanbul: { files: 1, functions: 0, sha256: sha256(istanbul) },
  })
  const files = {}
  mkdirSync(join(unitDir, 'coverage/istanbul'), { recursive: true })
  for (const [name, data] of Object.entries({ 'unit.json': meta, 'unit.lcov': lcov, 'istanbul/coverage-final.json': istanbul })) {
    writeFileSync(join(unitDir, 'coverage', name), data)
    files[name] = { size: Buffer.byteLength(data), sha256: sha256(data) }
  }
  const coverageExport = { githubRunId: '4242', source: { runId, headSha, diffSha256: sha256(''), inputs: sha256('[]\n'), porcelain: [] }, files }
  return { runId, summary: { verdict: 'passed' }, gates: [{ id: 'test-unit', state: 'passed', exitCode: 0, coverageExport }] }
}

test('checkCiUnitArtifact turns a missing or mismatched artifact into a local-run decision', () => {
  const project = mkdtempSync(join(tmpdir(), 'cowork-heavy-reuse-'))
  try {
    const artifact = { resolved: { headSha: head, baseSha: base }, diff: { sha256: diff } }
    const artifactPath = join(project, 'before.json')
    const ledgerPath = join(project, 'unit-1.json')
    writeFileSync(artifactPath, `${JSON.stringify(artifact)}\n`)
    writeFileSync(ledgerPath, `${JSON.stringify({
      mode: 'unit',
      identity: { headSha: head, baseSha: base, diffSha256: diff, porcelain: [] },
      gates: [{ id: 'test-unit', state: 'passed' }],
    })}\n`)
    const unitDir = join(project, 'unit')
    const proof = unitArtifact(unitDir, head)
    const ledger = JSON.parse(readFileSync(ledgerPath))
    writeFileSync(ledgerPath, JSON.stringify({ ...ledger, ...proof }))
    assert.equal(checkCiUnitArtifact({ ledgerPath, artifactPath, githubRunId: '4242' }).reuse, false)
    assert.equal(checkCiUnitArtifact({ ledgerPath, artifactPath, unitDir, githubRunId: '4243' }).reuse, false)
    assert.deepEqual(checkCiUnitArtifact({ ledgerPath, artifactPath, unitDir, githubRunId: '4242' }), {
      reuse: true,
      reason: 'CI unit coverage identity matches this merge commit',
    })
    const mismatch = checkCiUnitArtifact({ ledgerPath, artifactPath: join(project, 'missing.json'), unitDir })
    assert.equal(mismatch.reuse, false)
    assert.match(mismatch.reason, /not readable JSON/)
    writeFileSync(ledgerPath, `${JSON.stringify({ mode: 'unit', identity: { headSha: 'f'.repeat(40), baseSha: base, diffSha256: diff, porcelain: [] }, gates: [{ id: 'test-unit', state: 'passed' }] })}\n`)
    assert.equal(checkCiUnitArtifact({ ledgerPath, artifactPath, unitDir, githubRunId: '4242' }).reuse, false)
    rmSync(join(unitDir, 'coverage', 'unit.lcov'), { force: true })
    assert.match(checkCiUnitArtifact({ ledgerPath: ledgerPath.replace('unit-1.json', 'no-such.json'), artifactPath, unitDir }).reason, /not readable JSON/)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('the merge-only layered gate binds a standalone lane pair and refuses a moved lane', () => {
  const project = mkdtempSync(join(tmpdir(), 'cowork-heavy-bind-'))
  try {
    mkdirSync(join(project, 'coverage'), { recursive: true })
    const identity = { resolved: { headSha: head, baseSha: base }, diff: { sha256: diff }, porcelain: [] }
    const writeLane = (rel, value) => writeFileSync(join(project, rel), `${JSON.stringify(value)}\n`)
    writeLane('coverage/unit.json', { artifact: { head, gitStatus: [] }, gateArtifact: null })
    writeLane('coverage/client.json', { artifact: { head, gitStatus: [], gateArtifact: null } })
    const unit = bindStandaloneLane({ cwd: project, rel: 'coverage/unit.json', lane: 'unit', artifact: identity })
    const browser = bindStandaloneLane({ cwd: project, rel: 'coverage/client.json', lane: 'browser', artifact: identity })
    assert.deepEqual(unit.gateArtifact, identity)
    assert.deepEqual(browser.artifact.gateArtifact, identity)
    assert.deepEqual(JSON.parse(readFileSync(join(project, 'coverage/unit.json'), 'utf8')).gateArtifact, null)
    assert.deepEqual(JSON.parse(readFileSync(join(project, 'coverage/client.json'), 'utf8')).artifact.gateArtifact, null)
    writeLane('coverage/unit.json', unit)
    assert.throws(() => bindStandaloneLane({ cwd: project, rel: 'coverage/unit.json', lane: 'unit', artifact: identity }), /already carries a layered identity/)
    writeLane('coverage/other.json', { artifact: { head: 'f'.repeat(40), gitStatus: [] }, gateArtifact: null })
    assert.throws(
      () => bindStandaloneLane({ cwd: project, rel: 'coverage/other.json', lane: 'unit', artifact: identity }),
      /not the layered head/,
    )
    assert.equal(mergeOnlyRequested({ DSH_COVERAGE_MERGE_ONLY: '1' }), true)
    assert.equal(mergeOnlyRequested({}), false)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

const prFixture = {
  repo: '',
  baseSha: '',
  headSha: '',
  beforeArtifact: null,
}

async function createPublisherFixture(project) {
  const repo = join(project, 'repo')
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-q', '-b', 'main'])
  git(repo, ['config', 'user.name', 'test'])
  git(repo, ['config', 'user.email', 'test@example.com'])
  writeFileSync(join(repo, 'base.txt'), 'base\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-qm', 'base'])
  const baseSha = git(repo, ['rev-parse', 'HEAD']).trim()
  writeFileSync(join(repo, 'head.txt'), 'head\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-qm', 'head'])
  const headSha = git(repo, ['rev-parse', 'HEAD']).trim()
  const beforeArtifact = collectGateArtifact(['--base', baseSha, '--head', headSha], repo)
  const beforePath = join(project, 'before.json')
  writeFileSync(beforePath, `${JSON.stringify(beforeArtifact, null, 2)}\n`)
  const commandsPath = join(project, 'commands.jsonl')
  writeFileSync(commandsPath, HEAVY_COMMANDS.map((command) => JSON.stringify({
    name: command.name,
    exitCode: command.name === 'test-e2e-bash' ? 1 : 0,
    signal: command.name === 'test-e2e-bash' ? 'SIGTERM' : null,
  })).join('\n') + '\n')
  const gapReportPath = join(project, 'coverage-gaps.txt')
  writeFileSync(gapReportPath, 'coverage gaps: base fixture head fixture\n\nchanged uncovered lines:\n  none\n')
  return {
    repo,
    baseSha,
    headSha,
    beforePath,
    commandsPath,
    gapReportPath,
    resultPath: join(project, 'heavy-result', 'heavy-result.json'),
  }
}

function makeHandler({ fixture, requests, mainSha, failCheck = false }) {
  return async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    let raw = ''
    for await (const chunk of request) raw += chunk
    const body = raw === '' ? undefined : JSON.parse(raw)
    requests.push({ method: request.method, path: url.pathname, body })
    const json = (value, status = 200) => {
      response.statusCode = status
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(value))
    }
    if (request.method === 'GET' && url.pathname === '/repos/owner/repo/git/ref/heads/main') {
      return json({ object: { sha: mainSha } })
    }
    if (request.method === 'POST' && url.pathname === `/repos/owner/repo/statuses/${fixture.headSha}`) {
      return json({ state: body.state })
    }
    if (request.method === 'POST' && url.pathname === '/repos/owner/repo/check-runs') {
      if (failCheck) return json({ message: 'checks unavailable' }, 503)
      return json({ id: 7 })
    }
    return json({ error: `${request.method} ${url.pathname}` }, 404)
  }
}

async function startServer(handler) {
  const server = createServer(handler)
  await new Promise((resolveServer, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolveServer)
  })
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` }
}

async function stopServer(server) {
  await new Promise((resolveServer) => server.close(resolveServer))
}

function runPublisher(env) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, ['scripts/ci/publish-heavy.mjs'], {
      cwd: repoRoot,
      env: {
        ...process.env,
        GH_TOKEN: 'token',
        GITHUB_REPOSITORY: 'owner/repo',
        HEAD_SHA: prFixture.headSha,
        HEAVY_WORKSPACE: prFixture.repo,
        HEAVY_BASE_REF: prFixture.baseSha,
        HEAVY_COMMANDS_FILE: prFixture.commandsPath,
        HEAVY_BEFORE_ARTIFACT: prFixture.beforePath,
        HEAVY_GAP_REPORT: prFixture.gapReportPath,
        HEAVY_RESULT_PATH: prFixture.resultPath,
        RUN_URL: 'https://example.test/run',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => resolveRun({ code, stdout, stderr }))
  })
}

test('the publisher stages the result, command ledger, and gap report and publishes no status or check', async () => {
  const project = mkdtempSync(join(tmpdir(), 'cowork-heavy-publish-'))
  const requests = []
  let server
  try {
    const fixture = await createPublisherFixture(project)
    Object.assign(prFixture, fixture)
    const started = await startServer(makeHandler({ fixture, requests, mainSha: fixture.baseSha }))
    server = started.server
    const summaryPath = join(project, 'summary.md')
    const fragmentDir = join(project, 'fragments')
    mkdirSync(fragmentDir, { recursive: true })
    writeFileSync(join(fragmentDir, 'test-unit.json'), JSON.stringify({
      job: 'unit',
      unit: { ok: true, testFiles: 1, jobs: 1, owner: { ok: true, files: 1, covered: 1, total: 1, failures: [] }, modules: [] },
    }))
    const result = await runPublisher({
      GITHUB_API_URL: started.baseUrl,
      HEAVY_UNIT_COVERAGE_SOURCE: 'ci-run',
      HEAVY_UNIT_COVERAGE_RUN_ID: '424242',
      HEAVY_UNIT_COVERAGE_REASON: 'CI unit coverage identity matches this merge commit',
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_STEP_SUMMARY: summaryPath,
      DSH_SUMMARY_DIR: fragmentDir,
    })
    assert.equal(result.code, 0, result.stderr)
    const summary = readFileSync(summaryPath, 'utf8')
    assert.match(summary, /^## Run host checks on the heavy runner$/mu)
    assert.match(summary, /^✅ passed — heavy result pass/mu)
    assert.match(summary, /^\| test-unit source \| reused \| - \| .*run 424242 \|$/mu)
    assert.match(summary, /^\| build \| passed \| .*blocking; exit 0 \|$/mu)
    assert.match(summary, /^\| coverage-gaps \| passed \| .*observational; exit 0 \|$/mu)
    assert.match(summary, /^\| heavy-result \| pass \| - \| no blocking reasons \|$/mu)
    assert.match(summary, /<details><summary>Coverage gaps<\/summary>/u)
    assert.match(summary, /^### Artifacts$/mu)
    assert.match(summary, /^- `heavy-result`$/mu)
    assert.doesNotMatch(summary, /^## Run unit tests with coverage$/mu)
    assert.doesNotMatch(summary, /^- `test-unit`$/mu)
    const body = JSON.parse(readFileSync(fixture.resultPath, 'utf8'))
    assert.equal(body.result, 'pass')
    assert.deepEqual(body.unitCoverage, {
      source: 'ci-run',
      runId: '424242',
      reason: 'CI unit coverage identity matches this merge commit',
    })
    assert.equal(body.head, fixture.headSha)
    assert.equal(body.base, fixture.baseSha)
    assert.equal(body.currentMain, fixture.baseSha)
    assert.equal(body.commands.find((command) => command.name === 'test-e2e-bash').exitCode, 1)
    assert.equal(body.commands.find((command) => command.name === 'test-e2e-bash').signal, 'SIGTERM')
    assert.equal(body.commands.find((command) => command.name === 'build').signal, null)
    assert.equal(body.coverageGaps.available, true)
    assert.match(body.coverageGaps.text, /changed uncovered lines/)
    const staged = dirname(fixture.resultPath)
    assert.equal(readFileSync(join(staged, 'heavy-commands.jsonl'), 'utf8'), readFileSync(fixture.commandsPath, 'utf8'))
    assert.equal(readFileSync(join(staged, 'coverage-gaps.txt'), 'utf8'), readFileSync(fixture.gapReportPath, 'utf8'))
    assert.ok(requests.every((request) => request.method === 'GET'), 'the publisher must not write GitHub state')
    assert.ok(!requests.some((request) => request.path.includes('/statuses/') || request.path.includes('/check-runs')))
  } finally {
    if (server !== undefined) await stopServer(server)
    Object.assign(prFixture, { repo: '', baseSha: '', headSha: '', beforeArtifact: null })
    rmSync(project, { recursive: true, force: true })
  }
})

test('heavy pipeline step outcomes and labels are read from ci.yml, not written twice', () => {
  const workflow = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8')
  const labels = parseWorkflowStepLabels(workflow, 'heavy')
  const refs = parseWorkflowStepOutcomeRefs(workflow, 'heavy', 'Prepare heavy result')
  assert.ok(refs.length > 0, 'the Prepare heavy result step must expose its step outcome refs')
  for (const { env, id } of refs) {
    assert.ok(typeof labels[id] === 'string' && labels[id] !== '', `${env} must name a step id with a display name in ci.yml`)
  }
  const resolved = workflowStepOutcomeLabels({ workflow: 'ci.yml', job: 'heavy', stepName: 'Prepare heavy result' })
  assert.deepEqual(resolved, refs.map(({ env, id }) => [env, labels[id].toLowerCase()]))
  assert.deepEqual(heavyPipelineReasons({ HEAVY_LANE_OUTCOME: 'failure' }), ['run heavy mode step outcome failure'])
  const source = readFileSync(resolve(repoRoot, 'scripts/ci/publish-heavy.mjs'), 'utf8')
  assert.doesNotMatch(source, /PIPELINE_OUTCOMES|['"]run heavy mode['"]/u, 'publish-heavy must not hand-write step labels')
  const mutated = workflow.replace('steps.heavy_lane.outcome', 'steps.renamed_lane.outcome')
  const mutatedRefs = parseWorkflowStepOutcomeRefs(mutated, 'heavy', 'Prepare heavy result')
  assert.notDeepEqual(mutatedRefs, refs, 'changing the workflow outcome reference must change the parsed refs')
  assert.ok(!mutatedRefs.every(({ id }) => Object.hasOwn(labels, id)), 'an unknown step id must be visible to the guard')
})

test('the publisher fails the heavy result and summary when a heavy workflow step failed', async () => {
  const project = mkdtempSync(join(tmpdir(), 'cowork-heavy-publish-step-'))
  const requests = []
  let server
  try {
    const fixture = await createPublisherFixture(project)
    Object.assign(prFixture, fixture)
    const started = await startServer(makeHandler({ fixture, requests, mainSha: fixture.baseSha }))
    server = started.server
    const summaryPath = join(project, 'summary.md')
    const result = await runPublisher({
      GITHUB_API_URL: started.baseUrl,
      HEAVY_LANE_OUTCOME: 'failure',
      GITHUB_STEP_SUMMARY: summaryPath,
    })
    assert.equal(result.code, 0, result.stderr)
    const body = JSON.parse(readFileSync(fixture.resultPath, 'utf8'))
    assert.equal(body.result, 'fail')
    assert.match(body.reasons.join('\n'), /run heavy mode step outcome failure/)
    const summary = readFileSync(summaryPath, 'utf8')
    assert.match(summary, /^❌ failed — heavy result fail: .*run heavy mode step outcome failure/mu)
    assert.match(summary, /^\| heavy-result \| fail \| - \| .*run heavy mode step outcome failure/mu)
  } finally {
    if (server !== undefined) await stopServer(server)
    Object.assign(prFixture, { repo: '', baseSha: '', headSha: '', beforeArtifact: null })
    rmSync(project, { recursive: true, force: true })
  }
})

test('the publisher writes a failure result for a dirty tree and makes no status request', async () => {
  const project = mkdtempSync(join(tmpdir(), 'cowork-heavy-publish-dirty-'))
  const requests = []
  let server
  try {
    const fixture = await createPublisherFixture(project)
    Object.assign(prFixture, fixture)
    writeFileSync(join(fixture.repo, 'unexpected.txt'), 'dirty\n')
    const started = await startServer(makeHandler({ fixture, requests, mainSha: fixture.baseSha }))
    server = started.server
    const result = await runPublisher({ GITHUB_API_URL: started.baseUrl })
    assert.equal(result.code, 0, result.stderr)
    const body = JSON.parse(readFileSync(fixture.resultPath, 'utf8'))
    assert.equal(body.result, 'fail')
    assert.match(body.reasons.join('\n'), /worktree is dirty/)
    assert.ok(requests.every((request) => request.method === 'GET'), 'a failed result must not publish a status')
  } finally {
    if (server !== undefined) await stopServer(server)
    Object.assign(prFixture, { repo: '', baseSha: '', headSha: '', beforeArtifact: null })
    rmSync(project, { recursive: true, force: true })
  }
})

test('an unexpected publisher failure exits non-zero without publishing an error status', async () => {
  const project = mkdtempSync(join(tmpdir(), 'cowork-heavy-publish-error-'))
  const requests = []
  let server
  try {
    const fixture = await createPublisherFixture(project)
    Object.assign(prFixture, fixture)
    writeFileSync(fixture.commandsPath, '{"name":"unknown","exitCode":0}\n')
    const started = await startServer(makeHandler({ fixture, requests, mainSha: fixture.baseSha }))
    server = started.server
    const result = await runPublisher({ GITHUB_API_URL: started.baseUrl })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /unknown command/)
    assert.ok(requests.every((request) => request.method === 'GET'), 'the error path must not publish a status')
    assert.ok(!requests.some((request) => request.path.includes('/statuses/') || request.path.includes('/check-runs')))
  } finally {
    if (server !== undefined) await stopServer(server)
    Object.assign(prFixture, { repo: '', baseSha: '', headSha: '', beforeArtifact: null })
    rmSync(project, { recursive: true, force: true })
  }
})

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

test('heavy reuses a unit ledger from a clone whose object abbreviation differs, and rejects another base or head', () => {
  const project = mkdtempSync(join(tmpdir(), 'cowork-heavy-reuse-abbrev-'))
  try {
    const git = (cwd, args) => {
      const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
      assert.equal(result.status, 0, result.stderr)
      return result.stdout.trim()
    }
    const unitRepo = join(project, 'unit-repo')
    const heavyRepo = join(project, 'heavy-repo')
    mkdirSync(unitRepo)
    git(unitRepo, ['init', '-q', '-b', 'main'])
    git(unitRepo, ['config', 'user.email', 'fixture@example.invalid'])
    git(unitRepo, ['config', 'user.name', 'Fixture'])
    writeFileSync(join(unitRepo, 'tracked.txt'), 'base\n')
    git(unitRepo, ['add', 'tracked.txt'])
    git(unitRepo, ['commit', '-q', '-m', 'base'])
    const baseSha = git(unitRepo, ['rev-parse', 'HEAD'])
    git(unitRepo, ['checkout', '-q', '-b', 'feature'])
    writeFileSync(join(unitRepo, 'tracked.txt'), 'feature\n')
    git(unitRepo, ['add', 'tracked.txt'])
    git(unitRepo, ['commit', '-q', '-m', 'feature'])
    const headSha = git(unitRepo, ['rev-parse', 'HEAD'])
    git(unitRepo, ['config', 'core.abbrev', '7'])
    execFileSync('git', ['clone', '-q', '--no-hardlinks', unitRepo, heavyRepo], { stdio: ['ignore', 'pipe', 'pipe'] })
    git(heavyRepo, ['config', 'core.abbrev', '8'])

    const unitIdentity = collectGateArtifact(['--base', baseSha, '--head', headSha], unitRepo)
    const heavyIdentity = collectGateArtifact(['--base', baseSha, '--head', headSha], heavyRepo)
    assert.equal(unitIdentity.diff.sha256, heavyIdentity.diff.sha256)

    const unitDir = join(project, 'unit')
    const proof = unitArtifact(unitDir, headSha)
    const ledgerPath = join(unitDir, 'unit-1.json')
    const artifactPath = join(project, 'heavy-before.json')
    writeFileSync(artifactPath, `${JSON.stringify(heavyIdentity)}\n`)
    const writeLedger = (identity) => writeFileSync(ledgerPath, `${JSON.stringify({
      mode: 'unit',
      identity, ...proof,
    })}\n`)
    const ledgerIdentity = {
      headSha: headSha,
      baseSha: baseSha,
      diffSha256: unitIdentity.diff.sha256,
      porcelain: unitIdentity.porcelain,
    }
    writeLedger(ledgerIdentity)
    assert.deepEqual(checkCiUnitArtifact({ ledgerPath, artifactPath, unitDir, githubRunId: '4242' }), {
      reuse: true,
      reason: 'CI unit coverage identity matches this merge commit',
    })

    writeLedger({ ...ledgerIdentity, headSha: 'f'.repeat(40) })
    const wrongHead = checkCiUnitArtifact({ ledgerPath, artifactPath, unitDir, githubRunId: '4242' })
    assert.equal(wrongHead.reuse, false)
    assert.match(wrongHead.reason, /does not match this job's head/)

    writeLedger({ ...ledgerIdentity, baseSha: 'f'.repeat(40) })
    const wrongBase = checkCiUnitArtifact({ ledgerPath, artifactPath, unitDir, githubRunId: '4242' })
    assert.equal(wrongBase.reuse, false)
    assert.match(wrongBase.reason, /does not match this job's base/)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})
