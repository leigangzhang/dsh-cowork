import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { main, parseGatesArgs } from '../../tools/gates/cli.mjs'
import { runGates } from '../../tools/gates/scheduler.mjs'
import { GRAPH, MODES } from '../../tools/gates/modes.mjs'
import { withoutLaneEnvironment } from '../../scripts/lib/lane-environment.mjs'

/**
 * The `npm run gates` command line: argument parsing, dry-run plans, ledger
 * writes, exit codes, `report --since`, and the real entry point.
 *
 * Runs use small Node fixtures through an injected graph; the only real-graph
 * call is `--dry-run`, which starts no process.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const cliPath = resolve(root, 'tools/gates/cli.mjs')
const exec = promisify(execFile)
const node = process.execPath
let repo
let lockPath

before(async () => {
  repo = await mkdtemp(join(tmpdir(), 'gates-cli-repo-'))
  lockPath = join(await mkdtemp(join(tmpdir(), 'gates-cli-lock-')), 'heavy.lock')
  await writeFile(join(repo, 'README.md'), '# fixture repository\n')
  await git(['init', '-q', '-b', 'main'])
  await git(['add', 'README.md'])
  await git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'base'])
})

after(async () => {
  await rm(repo, { recursive: true, force: true })
  await rm(dirname(lockPath), { recursive: true, force: true })
})

async function git(args) {
  return exec('git', args, { cwd: repo })
}

function cleanEnv(extra = {}) {
  const env = withoutLaneEnvironment(process.env, { DSH_HEAVY_LOCK: lockPath, ...extra })
  if (!Object.hasOwn(extra, 'GITHUB_STEP_SUMMARY')) delete env.GITHUB_STEP_SUMMARY
  if (!Object.hasOwn(extra, 'GITHUB_ACTIONS')) delete env.GITHUB_ACTIONS
  return env
}

/** One gate declaration with the runner's defaults. */
function gate(id, spec = {}) {
  return {
    id,
    label: id,
    command: node,
    args: ['-e', ''],
    env: {},
    needs: [],
    after: [],
    resource: null,
    exclusive: false,
    reach: [],
    inputs: [],
    requiresBuild: false,
    shards: 0,
    allowFailure: false,
    testGate: false,
    retries: 0,
    retryReason: null,
    releaseLane: null,
    base: 'none',
    cleanupBudgetMs: 15_000,
    summary: id === 'test-unit' ? 'unit' : id === 'check-invariant-delta' ? 'invariant-delta' : 'gate',
    ...spec,
  }
}

function graphOf(gates, modes) {
  return { gates, modes, resources: { host: 1, live: 1 }, releaseLanes: ['unit'] }
}

/** Capture the two output streams. */
function sink() {
  const lines = []
  return { lines, write: (line) => lines.push(line) }
}

/** Run the CLI in-process and return its exit code plus captured output. */
async function runCli(argv, options = {}) {
  const stdout = sink()
  const stderr = sink()
  const code = await main(argv, { cwd: repo, env: cleanEnv(), stdout: stdout.write, stderr: stderr.write, ...options })
  return { code, out: stdout.lines.join('\n'), err: stderr.lines.join('\n') }
}

test('bare record refuses a missing remote tracking ref before writing or spawning', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'record-base-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const gitAt = (...args) => exec('git', args, { cwd })
  await gitAt('init', '-q', '-b', 'main')
  await gitAt('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '--allow-empty', '-qm', 'root')
  const gateId = 'change'
  const command = gate(gateId, { timeoutMs: 10_000, args: ['-e', 'require("node:fs").writeFileSync("started", "")'] })
  const graph = graphOf([command], { record: [gateId] })
  for (const ref of ['refs/heads/refs/remotes/origin/main', 'refs/tags/refs/remotes/origin/main']) {
    await gitAt('update-ref', ref, 'HEAD')
    const result = await runCli(['record'], { graph, cwd })
    assert.equal(result.code, 2, result.err)
    assert.match(result.err, /refs\/remotes\/origin\/main/u)
    await assert.rejects(runGates({ mode: 'record', graph, cwd, env: cleanEnv() }), /refs\/remotes\/origin\/main/u)
    assert.deepEqual(await readdir(cwd), ['.git'])
  }
})

test('record pins the merge base of diverging histories and honors an explicit base', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'record-history-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const gitAt = async (...args) => (await exec('git', args, { cwd })).stdout.trim()
  const commit = name => gitAt('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '--allow-empty', '-qm', name)
  await gitAt('init', '-q', '-b', 'main')
  await commit('root')
  const base = await gitAt('rev-parse', 'HEAD')
  await gitAt('switch', '-qc', 'remote')
  await commit('remote change')
  await gitAt('update-ref', 'refs/remotes/origin/main', 'HEAD')
  await gitAt('switch', '-q', 'main')
  await commit('local change')
  await gitAt('update-ref', 'refs/heads/refs/remotes/origin/main', 'HEAD')
  await gitAt('pack-refs', '--all')
  const command = gate('change', {
    timeoutMs: 10_000, base: 'required',
    args: ['-e', 'require("node:fs").writeFileSync("base", process.argv[1])', '{base}'],
  })
  const graph = graphOf([command], { record: [command.id] })
  assert.equal((await runCli(['record'], { cwd, graph })).code, 0)
  assert.equal(await readFile(join(cwd, 'base'), 'utf8'), base)
  const run = options => runGates({ cwd, graph, mode: 'record', env: cleanEnv(), log: () => {}, ...options })
  const result = await run()
  assert.equal(result.ledger.identity.baseSha, base)
  assert.equal(result.ledger.gates[0].state, 'passed')
  const explicit = await run({ base: 'HEAD' })
  assert.equal(explicit.ledger.gates[0].state, 'skipped')
  await gitAt('update-ref', 'refs/remotes/origin/main', 'HEAD')
  const equal = await run()
  assert.equal(equal.ledger.identity.baseSha, equal.ledger.identity.headSha)
  assert.equal(equal.ledger.gates[0].state, 'skipped')
  await gitAt('update-ref', 'refs/remotes/origin/main', 'HEAD^{tree}')
  await assert.rejects(run(), /tree, expected commit/u)
})

test('parseGatesArgs defaults and options', () => {
  assert.deepEqual(parseGatesArgs(['quick']), {
    command: 'run',
    mode: 'quick',
    base: 'HEAD',
    affected: false,
    failFast: false,
    max: undefined,
    skip: [],
    dryRun: false,
    commandsFile: undefined,
    reuse: undefined,
  })
  const pr = parseGatesArgs(['pr', '--base', 'main', '--affected', '--max', '3', '--skip', 'build, live', '--dry-run'])
  assert.equal(pr.base, 'main')
  assert.equal(pr.affected, true)
  assert.equal(pr.failFast, true)
  assert.equal(pr.max, 3)
  assert.deepEqual(pr.skip, ['build', 'live'])
  assert.equal(pr.dryRun, true)
  assert.equal(parseGatesArgs(['record', '--no-fail-fast']).failFast, false)
  assert.equal(parseGatesArgs(['record', '--no-reuse']).reuse, false)
  assert.equal(parseGatesArgs(['record']).reuse, undefined)
  assert.deepEqual(parseGatesArgs(['run', 'check-repo-rules']), {
    command: 'run-gate',
    gate: 'check-repo-rules',
    base: 'HEAD',
    failFast: true,
    max: undefined,
    skip: [],
    dryRun: false,
    commandsFile: undefined,
    reuse: undefined,
  })
  assert.deepEqual(parseGatesArgs(['report', '--since', 'HEAD']), { command: 'report', since: 'HEAD' })
  assert.equal(parseGatesArgs(['heavy', '--commands-file', '/tmp/heavy-commands.jsonl']).commandsFile, '/tmp/heavy-commands.jsonl')
  assert.equal(parseGatesArgs(['--help']).command, 'help')
})

test('parseGatesArgs rejects malformed invocations', () => {
  assert.throws(() => parseGatesArgs([]), /missing mode/u)
  assert.throws(() => parseGatesArgs(['quick', 'extra']), /unexpected argument/u)
  assert.throws(() => parseGatesArgs(['quick', '--max', 'zero']), /--max needs a positive integer/u)
  assert.throws(() => parseGatesArgs(['quick', '--max', '0']), /--max needs a positive integer/u)
  assert.throws(() => parseGatesArgs(['report']), /report needs --since/u)
  assert.throws(() => parseGatesArgs(['report', '--since', 'HEAD', '--max', '2']), /report does not take --max/u)
  assert.throws(() => parseGatesArgs(['quick', '--since', 'HEAD']), /--since is only valid for report/u)
  assert.throws(() => parseGatesArgs(['report', '--since', 'HEAD', '--affected']), /report takes no run flags/u)
  assert.throws(() => parseGatesArgs(['report', '--since', 'HEAD', '--no-reuse']), /report takes no run flags/u)
  assert.throws(() => parseGatesArgs(['report', '--since', 'HEAD', '--commands-file', 'x']), /report does not take --commands-file/u)
  assert.throws(() => parseGatesArgs(['record', '--affected']), /record always runs the whole graph/u)
  assert.throws(() => parseGatesArgs(['quick', '--unknown']), /Unknown option/u)
  assert.throws(() => parseGatesArgs(['run']), /run takes exactly one gate id/u)
  assert.throws(() => parseGatesArgs(['run', 'a', 'b']), /run takes exactly one gate id/u)
  assert.throws(() => parseGatesArgs(['run', 'a', '--affected']), /run does not take --affected/u)
  assert.throws(() => parseGatesArgs(['run', 'a', '--skip', 'a']), /run does not take --skip/u)
})

test('main prints usage for --help and for a usage error', async () => {
  const help = await runCli(['--help'])
  assert.equal(help.code, 0)
  assert.match(help.out, /usage: npm run gates/u)
  const bad = await runCli([])
  assert.equal(bad.code, 2)
  assert.match(bad.err, /missing mode/u)
  assert.match(bad.err, /usage: npm run gates/u)
})

test('main rejects an invalid graph and an unknown mode before running anything', async () => {
  const invalid = await runCli(['quick'], { graph: { gates: [], modes: {}, resources: {} } })
  assert.equal(invalid.code, 2)
  assert.match(invalid.err, /FAIL gates: invalid gate graph/u)
  const unknown = await runCli(['nowhere'])
  assert.equal(unknown.code, 2)
  assert.match(unknown.err, /unknown mode "nowhere"/u)
  assert.match(unknown.err, /known modes: quick, pr, record, static, unit, release, heavy, nightly/u)
})

test('--dry-run prints the selected gates and their layers for the real graph', async () => {
  const { code, out } = await runCli(['pr', '--dry-run'], { cwd: root })
  assert.equal(code, 0)
  assert.match(out, new RegExp(`gates pr \\(dry run\\): ${MODES.pr.length} selected, 0 not-selected, 0 skipped`, 'u'))
  assert.match(out, /failFast=on max=\d+/u)
  const prLayerZero = MODES.pr.filter((id) => ['check-repo-rules', 'check-rules-self-test', 'check-invariant-delta', 'check-typescript', 'check-plan-check', 'build', 'test-mutation'].includes(id))
  assert.match(out, new RegExp(`layer 0: ${prLayerZero.join(', ')}`, 'u'))
  assert.match(out, /layer 1: .*test-unit/u)
  assert.match(out, /layer 4: .*coverage-gaps/u)
  assert.match(out, /layer 2: .*check-code-health/u)
  assert.match(out, /layer 3: coverage-layered/u)
  assert.ok(!out.includes('evidence-compose'), 'record-only gates stay out of pr')
})

test('gates run <gate> runs only that gate through the runner and writes a ledger', async () => {
  const isolated = await mkdtemp(join(tmpdir(), 'gates-run-cli-'))
  try {
    await writeFile(join(isolated, 'README.md'), '# fixture\n')
    await exec('git', ['init', '-q', '-b', 'main'], { cwd: isolated })
    await exec('git', ['add', 'README.md'], { cwd: isolated })
    await exec('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'base'], { cwd: isolated })
    const graph = graphOf([gate('one'), gate('two')], { quick: ['one', 'two'] })
    const { code, out } = await runCli(['run', 'two'], { graph, cwd: isolated })
    assert.equal(code, 0, out)
    assert.match(out, /START two/u)
    assert.match(out, /gates run: PASSED/u)
    const runs = await readdir(join(isolated, '.dsh-cowork/gates'))
    const ledger = JSON.parse(await readFile(join(isolated, '.dsh-cowork/gates', runs.at(-1)), 'utf8'))
    assert.equal(ledger.mode, 'run')
    assert.deepEqual(ledger.gates.map((entry) => [entry.id, entry.state]), [['two', 'passed']])
    const unknown = await runCli(['run', 'ghost'], { graph, cwd: isolated })
    assert.equal(unknown.code, 2)
    assert.match(unknown.err, /unknown gate "ghost"/u)
    const plan = await runCli(['run', 'two', '--dry-run'], { graph, cwd: isolated })
    assert.equal(plan.code, 0)
    assert.match(plan.out, /gates run \(dry run\): 1 selected/u)
  } finally {
    await rm(isolated, { recursive: true, force: true })
  }
})

test('single gates select exactly the required build and consumer', async () => {
  for (const [gate, producer] of [
    ['test-host-smoke', 'release-build'], ['test-host-smoke-floor', 'release-build'],
    ['test-browser', 'build'], ['test-e2e-bash', 'build'], ['test-e2e-live', 'build'],
    ['test-unit', null], ['check-code-health', null], ['coverage-layered', null], ['release-verify', null],
  ]) {
    const plan = await runCli(['run', gate, '--dry-run'], { cwd: root })
    assert.equal(plan.code, 0, gate)
    const layers = plan.out.split('\n').filter(line => line.startsWith('layer '))
    assert.deepEqual(layers, producer ? ['layer 0: ' + producer, 'layer 1: ' + gate] : ['layer 0: ' + gate])
  }
})

test('--dry-run plans the static and unit lanes', async () => {
  const staticPlan = await runCli(['static', '--dry-run'], { cwd: root })
  assert.equal(staticPlan.code, 0)
  assert.match(staticPlan.out, new RegExp(`gates static \\(dry run\\): ${MODES.static.length} selected, 0 not-selected, 0 skipped`, 'u'))
  assert.match(staticPlan.out, /layer 0: check-repo-rules, check-rules-self-test, check-invariant-delta, check-typescript, check-plan-check/u)
  const unitPlan = await runCli(['unit', '--dry-run'], { cwd: root })
  assert.equal(unitPlan.code, 0)
  assert.match(unitPlan.out, new RegExp(`gates unit \\(dry run\\): ${MODES.unit.length} selected, 0 not-selected, 0 skipped`, 'u'))
  assert.match(unitPlan.out, /layer 0: test-unit/u)
})

test('--dry-run plans the release aggregate with only release gates', async () => {
  const releasePlan = await runCli(['release', '--dry-run'], { cwd: root })
  assert.equal(releasePlan.code, 0)
  assert.match(releasePlan.out, new RegExp(`gates release \\(dry run\\): ${MODES.release.length} selected, 0 not-selected, 0 skipped`, 'u'))
  assert.match(releasePlan.out, /layer 0: build/u)
  assert.match(releasePlan.out, /layer 1: evidence-verify/u)
  assert.match(releasePlan.out, /layer 2: release-verify/u)
  assert.match(releasePlan.out, /layer 3: release-pack-check/u)
})

test('--dry-run follows the mutation switch for pr, record, heavy, and nightly', async () => {
  for (const [mode, gate] of [['pr', 'test-mutation'], ['record', 'test-mutation'], ['heavy', 'test-mutation']]) {
    const { code, out } = await runCli([mode, '--dry-run'], { cwd: root })
    assert.equal(code, 0)
    assert.equal(out.includes(gate), MODES[mode].includes(gate), `${mode} dry-run must mirror MODES for ${gate}`)
  }
  const nightly = await runCli(['nightly', '--dry-run'], { cwd: root })
  assert.equal(nightly.code, 0)
  assert.ok(!nightly.out.includes('test-mutation'), 'nightly never lists a mutation gate; the mutation workflow owns the full run')
})

test('--dry-run ends record at compose and keeps the standalone verify step out', async () => {
  const { code, out } = await runCli(['record', '--dry-run'], { cwd: root })
  assert.equal(code, 0)
  assert.match(out, new RegExp(`gates record \\(dry run\\): ${MODES.record.length} selected, 0 not-selected, 0 skipped`, 'u'))
  assert.match(out, /layer 3: coverage-layered, test-host-smoke-floor/u)
  assert.match(out, /^layer 4: coverage-gaps, evidence-compose$/mu)
  assert.ok(!out.includes('evidence-verify'), 'verify runs after the evidence-only commit, not inside record')
})

test('--dry-run schedules the heavy observation gates after their inputs', async () => {
  const { code, out } = await runCli(['heavy', '--dry-run'], { cwd: root })
  assert.equal(code, 0)
  const layers = new Map()
  for (const match of out.matchAll(/^layer (\d+): (.+)$/gmu)) {
    for (const id of match[2].split(', ')) layers.set(id, Number(match[1]))
  }
  assert.equal(layers.get('build'), 0)
  assert.ok(layers.get('test-e2e-bash') > layers.get('build'), 'test-e2e-bash starts after build')
  assert.equal(layers.has('test-unit'), false, 'heavy uses the externally supplied unit source')
  assert.ok(layers.get('coverage-gaps') > layers.get('test-browser'), 'coverage-gaps starts after browser')
  assert.ok(layers.get('coverage-gaps') > layers.get('coverage-layered'), 'coverage-gaps starts after layered coverage')
})

test('--dry-run --affected marks the unaffected gates not-selected', async () => {
  await mkdir(join(repo, 'tests/acceptance'), { recursive: true })
  await mkdir(join(repo, 'src/client'), { recursive: true })
  await writeFile(join(repo, 'tests/acceptance/journeys.json'), JSON.stringify({
    formatVersion: 2,
    journeys: [{ id: 'J-UI', paths: ['src/client/**'], invariants: ['INV-UI'] }],
  }))
  await writeFile(join(repo, 'tests/acceptance/invariants.json'), JSON.stringify({
    formatVersion: 2,
    invariants: [{ id: 'INV-UI', reach: ['ui'] }],
  }))
  await writeFile(join(repo, 'src/client/panel.tsx'), 'export const panel = 1\n')
  const graph = graphOf([
    gate('static'),
    gate('ui-gate', { reach: ['ui'] }),
    gate('live-gate', { reach: ['model'] }),
  ], { pr: ['static', 'ui-gate', 'live-gate'] })
  const { code, out } = await runCli(['pr', '--affected', '--dry-run'], { graph })
  assert.equal(code, 0)
  assert.match(out, /2 selected, 1 not-selected, 0 skipped/u)
  assert.match(out, /not-selected: live-gate/u)
})

test('a real run writes the ledger, reports each gate, and exits zero on pass', async () => {
  const graph = graphOf([gate('one'), gate('two')], { quick: ['one', 'two'] })
  const { code, out } = await runCli(['quick'], { graph })
  assert.equal(code, 0)
  assert.match(out, /START one/u)
  assert.match(out, /PASS one/u)
  assert.match(out, /gates quick: PASSED in \d+ms \(run /u)
  const runs = await readdir(join(repo, '.dsh-cowork/gates'))
  assert.equal(runs.length, 1)
  const ledger = JSON.parse(await readFile(join(repo, '.dsh-cowork/gates', runs[0]), 'utf8'))
  assert.equal(ledger.mode, 'quick')
  assert.deepEqual(ledger.argv, ['quick'])
  assert.deepEqual(ledger.gates.map((entry) => entry.state), ['passed', 'passed'])
})

test('--commands-file reaches the runner and records the gate exits', async () => {
  const graph = graphOf([gate('one'), gate('two')], { quick: ['one', 'two'] })
  const commandsPath = join(await mkdtemp(join(tmpdir(), 'gates-cli-commands-')), 'heavy-commands.jsonl')
  const { code } = await runCli(['quick', '--commands-file', commandsPath], { graph })
  assert.equal(code, 0)
  assert.deepEqual((await readFile(commandsPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)), [
    { name: 'one', exitCode: 0, signal: null },
    { name: 'two', exitCode: 0, signal: null },
  ])
})

test('a failing gate exits one, records fail-fast, and marks the rest skipped', async () => {
  const graph = graphOf([
    gate('boom', { args: ['-e', 'process.exit(1)'] }),
    gate('never', { needs: ['boom'] }),
  ], { pr: ['boom', 'never'] })
  const { code, out } = await runCli(['pr'], { graph })
  assert.equal(code, 1)
  assert.match(out, /gates pr: FAILED/u)
  assert.match(out, /failed\s+boom/u)
  assert.match(out, /skipped: never/u)
})

test('--no-fail-fast keeps running after a blocking failure', async () => {
  const graph = graphOf([
    gate('boom', { args: ['-e', 'process.exit(1)'] }),
    gate('after', { args: ['-e', 'process.exit(0)'] }),
  ], { pr: ['boom', 'after'] })
  const { code } = await runCli(['pr', '--no-fail-fast'], { graph })
  assert.equal(code, 1)
})

test('--skip records the user skip and the summary does not claim a pass', async () => {
  const graph = graphOf([gate('kept'), gate('dropped')], { quick: ['kept', 'dropped'] })
  const { code, out } = await runCli(['quick', '--skip', 'dropped'], { graph })
  assert.equal(code, 1)
  assert.match(out, /gates quick: INCOMPLETE/u)
  assert.match(out, /SKIP dropped \(user skip\)/u)
  assert.match(out, /skipped: dropped — the verdict does not count these as passed/u)
})

test('report --since aggregates the ledgers written after the ref', async () => {
  const before = await runCli(['quick'], { graph: graphOf([gate('reported')], { quick: ['reported'] }) })
  assert.equal(before.code, 0)
  const { code, out } = await runCli(['report', '--since', 'HEAD'])
  assert.equal(code, 0)
  assert.match(out, /gates report since HEAD \(.+\): \d+ run\(s\)/u)
  assert.match(out, /quick passed/u)
  assert.match(out, /reported: 1 passed, 0 reused, 0 failed, 0 skipped/u)
})

test('report with no ledgers since the ref reports zero runs', async () => {
  const empty = await mkdtemp(join(tmpdir(), 'gates-empty-report-'))
  await writeFile(join(empty, 'README.md'), '# empty\n')
  await exec('git', ['init', '-q', '-b', 'main'], { cwd: empty })
  await exec('git', ['add', '.'], { cwd: empty })
  await exec('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'base'], { cwd: empty })
  const { code, out } = await runCli(['report', '--since', 'HEAD'], { cwd: empty })
  assert.equal(code, 0)
  assert.match(out, /0 run\(s\)/u)
  await rm(empty, { recursive: true, force: true })
})

test('report rejects a missing or unknown ref without writing anything', async () => {
  const missing = await runCli(['report'])
  assert.equal(missing.code, 2)
  assert.match(missing.err, /report needs --since/u)
  const unknown = await runCli(['report', '--since', 'no-such-ref'])
  assert.equal(unknown.code, 2)
  assert.match(unknown.err, /not a git ref/u)
})

test('the real CLI entry point runs --dry-run and report', async () => {
  const dry = await exec(node, [cliPath, 'pr', '--dry-run'], { cwd: root })
  assert.match(dry.stdout, /gates pr \(dry run\)/u)
  const help = await exec(node, [cliPath, '--help'], { cwd: root })
  assert.match(help.stdout, /usage: npm run gates/u)
})
