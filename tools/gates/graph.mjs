/**
 * The gate graph: every check, the aggregates that run checks together, and the
 * release lanes those checks feed.
 *
 * `GATES` owns each check's declaration and `MODES` owns which checks an
 * aggregate runs; nothing here executes a command. `npm run gates -- <mode>`
 * schedules this graph through `tools/gates/runner.mjs`, which validates it
 * before the first process starts. Plans and handoffs link here instead of
 * copying the list: PLAN-V0.4 §4.1 owns the field contract.
 *
 * Every `command`/`args` pair is one existing npm script, so a failing gate can
 * be reproduced by running that script by hand. `args` may contain `{base}` and
 * `{runId}`, replaced by the runner with the resolved base ref and this run's id.
 *
 * `inputs` owns the path globs that decide a channel's result (PLAN-V0.4 §7 E6).
 * The record aggregate hashes their contents, not their mtimes, plus the build
 * artifact and the toolchain versions, and reuses a passing result only when
 * that whole key still matches. The list must include the channel's own runner
 * script, so editing the runner is never mistaken for an unchanged input; the
 * `gates-graph` guard proves that mechanically for every reusable gate.
 *
 * `reuse` is `'inputs'` for a channel whose result depends only on those files,
 * and `'never'` for a channel that measures the live machine (`test-budget`), writes
 * the evidence (`evidence-compose`), or merges the current run's artifacts (`coverage-layered`,
 * `release-build`). An empty `inputs` list means the channel always reruns.
 */

/**
 * Shared-resource concurrency caps. `host` stays at 1 until the observation
 * window in PLAN-V0.4 §4.1 decides otherwise; a gate holding `test-e2e-live` is capped
 * separately because a remote model provider is the scarce resource.
 */
export const RESOURCES = Object.freeze({ host: 1, live: 1 })

/**
 * The host roles the graph can schedule (PLAN-V0.4 §7 E10).
 *
 * `floor` is the minimum version `package.json` declares in `engines.dsh`;
 * `latest` is the newest binary the runner has. A host gate declares the roles
 * it runs as `roles`; `expandHostRoles` creates one instance per role, sets
 * `hostRole` and `DSH_HOST_ROLE`, orders each floor instance after its latest
 * instance, and derives the covering gate map used for same-version reuse.
 */
export const HOST_ROLES = Object.freeze(['floor', 'latest'])

/** Role suffix and label for an expanded gate instance. */
const HOST_ROLE_INSTANCE = Object.freeze({
  latest: Object.freeze({ idSuffix: '', labelSuffix: '（最新版）' }),
  floor: Object.freeze({ idSuffix: '-floor', labelSuffix: '（地板版）' }),
})

/**
 * The blocking lanes `npm run release:verify` expects in recorded evidence.
 * A gate names its lane in `releaseLane`, or `null` when the release gate does
 * not require it (for example the conditional transcript lane).
 */
export const RELEASE_LANES = Object.freeze([
  'build',
  'unit',
  'keyless-e2e',
  'browser',
  'live',
  'budget',
  'negative',
  'reproduction',
])

/**
 * Whether the changed-line mutation gate joins the default aggregates.
 *
 * On by default: the changed-line run is part of the PR evidence, and it blocks
 * when an invariant-owner file keeps a survivor on a changed line. Set this
 * constant to `false` to take `test-mutation` out of `pr`, `record`, and `heavy`
 * again; no aggregate list changes. The full-scope run has no graph aggregate
 * in either state: `.github/workflows/mutation-nightly.yml` shards it across
 * two machines and its collect job enforces the per-file floors from the
 * merged cold ledger (design record §5.2). The engine, the baseline, and
 * `npm run test:mutation` stay available in either state.
 */
export const MUTATION_GATES_ENABLED = true

/**
 * The mutation gates each aggregate gets while the switch is on.
 *
 * Kept beside the switch so the on/off difference is reviewable in one place:
 * `mutationGatesFor` returns an empty list when the switch is off, and
 * `buildModes` removes these ids from the composed mode lists. A
 * gate's scheduling position therefore stays beside the other gates, and
 * `record` keeps the `pr` prefix and its final `evidence-compose`. `heavy` is the
 * channel a pull request runs, so the changed-line gate has to join it and
 * not only the local `pr` aggregate; there it reads the machine-wide cache, so
 * a branch update re-executes only the mutants the new diff affects.
 */
export const MUTATION_MODE_GATES = Object.freeze({
  pr: Object.freeze(['test-mutation']),
  record: Object.freeze(['test-mutation']),
  heavy: Object.freeze(['test-mutation']),
})

/**
 * The mutation gates one aggregate appends for a switch state.
 *
 * @param {string} mode Aggregate name.
 * @param {boolean} [enabled] Switch state; defaults to the committed constant.
 * @returns {string[]} Gate ids to append, empty when disabled or not mapped.
 */
export function mutationGatesFor(mode, enabled = MUTATION_GATES_ENABLED) {
  return enabled ? [...(MUTATION_MODE_GATES[mode] ?? [])] : []
}

/** Field defaults; every gate below overrides only what it needs. */
const DEFAULTS = Object.freeze({
  command: 'npm',
  args: Object.freeze([]),
  env: Object.freeze({}),
  needs: Object.freeze([]),
  after: Object.freeze([]),
  resource: null,
  exclusive: false,
  reach: Object.freeze([]),
  inputs: Object.freeze([]),
  reuse: 'never',
  requiresBuild: false,
  shards: 0,
  allowFailure: false,
  testGate: false,
  retries: 0,
  retryReason: null,
  releaseLane: null,
  prepare: null,
  roles: Object.freeze([]),
  hostRole: null,
  timeoutMs: null,
  base: null,
})

/**
 * Declare one gate with the graph's field defaults filled in.
 *
 * `base` declares whether the gate consumes a base range: `required` gates
 * skip when base equals HEAD (no change scope), `identity-only` gates bind
 * their result to the artifact identity without needing a non-empty range, and
 * `none` gates do not use a base at all.
 *
 * @param {string} id Stable gate id; an old ledger entry under a previous id simply misses reuse and reruns.
 * @param {string} label Human-readable name for the ledger and console.
 * @param {object} spec Fields that differ from `DEFAULTS`.
 * @returns {object} A frozen gate declaration.
 */
function gate(id, label, spec) {
  return Object.freeze({ ...DEFAULTS, ...spec, id, label })
}

/**
 * Expand role-parameterized host gates into one instance per declared role.
 *
 * A gate declaring `roles: ['latest', 'floor']` becomes `<id>` and
 * `<id>-floor`. The floor instance waits for the latest instance, holds the
 * floor role in `DSH_HOST_ROLE`, and records its covering latest gate so the
 * runner can reuse a passing latest lane when both roles resolve one host
 * version.
 *
 * @param {readonly object[]} declarations Declared gates in source order.
 * @returns {{gates: readonly object[], latest: readonly string[], floor: readonly string[], covering: Record<string, string>}} Expanded gates and role pairs.
 */
function expandHostRoles(declarations) {
  const gates = []
  const latest = []
  const floor = []
  const covering = {}
  for (const declaration of declarations) {
    const roles = declaration.roles ?? []
    if (roles.length === 0) {
      gates.push(declaration)
      continue
    }
    for (const role of roles) gates.push(hostRoleInstance(declaration, role))
    if (roles.includes('latest')) latest.push(declaration.id)
    if (roles.includes('floor')) {
      const floorId = `${declaration.id}-floor`
      floor.push(floorId)
      covering[floorId] = declaration.id
    }
  }
  return {
    gates: Object.freeze(gates),
    latest: Object.freeze(latest),
    floor: Object.freeze(floor),
    covering: Object.freeze(covering),
  }
}

/** One expanded instance of a role-parameterized gate declaration. */
function hostRoleInstance(declaration, role) {
  const instance = HOST_ROLE_INSTANCE[role]
  if (instance === undefined) throw new Error(`gate "${declaration.id}" declares unknown host role "${role}"`)
  const after = role === 'floor' ? [...new Set([...declaration.after, declaration.id])] : declaration.after
  return Object.freeze({
    ...declaration,
    id: `${declaration.id}${instance.idSuffix}`,
    label: `${declaration.label}${instance.labelSuffix}`,
    env: { ...declaration.env, DSH_HOST_ROLE: role },
    hostRole: role,
    after,
  })
}

/**
 * Shared evidence modules the channel runners import.
 *
 * A channel's result depends on every module its runner loads, not only on the
 * runner script itself, so each gate lists the shared imports it takes in
 * `inputs`. The list is explicit rather than a `scripts/evidence/**` glob: a
 * narrower key keeps unrelated channel changes out of this gate's reuse
 * decision. `tests/guards/gates-graph.test.mjs` walks each reusable runner's
 * local import closure and fails when one of these is missing, so a new shared
 * dependency cannot silently escape the key (PLAN-V0.4 §7 E6).
 */
const EVIDENCE_LIBRARY = Object.freeze([
  'scripts/evidence/file-walk.mjs',
  'scripts/evidence/git-state.mjs',
  'scripts/evidence/lane-result.mjs',
])

/** The host-session, version-parser, and machine-lock helpers host lanes import. */
const HOST_LIBRARY = Object.freeze([
  'scripts/dev/heavy-lock.mjs',
  'scripts/evidence/dsh-host-session.mjs',
  'tests/e2e/support/versions.mjs',
])

/** The scripted-host modules the `check-transcripts` and `test-e2e` lanes import. */
const SUPPORT_LIBRARY = Object.freeze([
  'tests/e2e/support/fixture.mjs',
  'tests/e2e/support/host-client.mjs',
  'tests/e2e/support/scripted-model.mjs',
])

/**
 * The heavy job's wall-clock budget and the time reserved around the gate run.
 *
 * `.github/workflows/ci.yml` gives the heavy job 60 minutes. Setup, install,
 * visual-baseline preparation, the optional unit fallback, and the publish and
 * upload steps need time outside the heavy lane, so a single gate timeout plus
 * its cleanup grace (and the total of the heavy gates) must fit below the job
 * timeout minus this reserve; `tests/guards/gates-graph.test.mjs` enforces it.
 */
export const HEAVY_JOB_TIMEOUT_MS = 60 * 60 * 1000
export const HEAVY_JOB_RESERVE_MS = 10 * 60 * 1000

/**
 * The nightly job's wall-clock budget and the time reserved around the gate run.
 *
 * `.github/workflows/heavy-nightly.yml` gives the job 240 minutes. Setup,
 * dependency and Chromium installation, visual baselines, and issue reporting
 * run outside the aggregate, so every nightly gate plus cleanup and the total
 * nightly timeout stay below the job timeout minus this reserve.
 */
export const NIGHTLY_JOB_TIMEOUT_MS = 240 * 60 * 1000
export const NIGHTLY_JOB_RESERVE_MS = 60 * 60 * 1000

/**
 * Every check the repository can run, in scheduling preference order.
 *
 * Heavy and nightly gates declare `timeoutMs` from historical heavy ledger
 * durations (build ~7s, host-smoke ~24s, e2e ~49-66s, transcripts ~23s,
 * browser ~106-112s, visual ~21s, layered ~0.4s), leaving a three-to-five-times
 * margin so a hung process ends as a timeout failure instead of holding the
 * single heavy runner past its job timeout. `test-mutation` keeps the engine's
 * 15-minute deadline and gets five extra minutes for setup and partial ledger
 * writing. `check-typescript` and `test-unit` run in the nightly aggregate,
 * so they also carry bounds (`test-unit` measured ~75-113s locally, given
 * 240s); `test-visual` and the floor host gates carry bounds too. Other non-heavy
 * gates leave `timeoutMs: null` and rely on their job timeout; local pr/record
 * runs have no job timeout for those gates.
 *
 * `needs` gates must pass before this gate starts and propagate a skip when an
 * upstream fails or is skipped; `after` only orders and never propagates
 * failure. `requiresBuild` marks a gate that reads the built `lib/` artifact;
 * `graph-validation` requires a `needs`/`after` path to `build` in the full
 * graph and inside every mode that schedules the gate with `build`. `reach`
 * names the invariant reaches a gate covers, and an empty `reach` marks a
 * static gate that always runs. `inputs` are the path globs
 * that select the gate under `--affected` and decide whether its recorded
 * result is still current (PLAN-V0.4 §4.6, §7 E6). `reuse` is `'inputs'` when a
 * passing result may be reused while `inputs`, the build artifact, and the
 * toolchain versions are unchanged, and `'never'` for a channel that measures
 * the live machine or writes the current run's artifacts. `testGate` marks a
 * runner of tests, which may never declare `retries`; no gate declares retries
 * here because every gate that could see a remote transport failure is a test
 * gate. `shards` declares that a gate may be split; the runner still starts one
 * process per gate until the split itself lands. `prepare` names a scheduler
 * step the runner performs in-process once the gate's dependencies are ready;
 * today only `evidence-compose` prepares the record lanes that no channel script writes.
 */
const GATE_DECLARATIONS = [
  // `check-repo-rules` and `check-rules-self-test` read the whole repository and finish in seconds;
  // an empty `inputs` list means they always rerun rather than reason about a
  // change set, and `reuse: 'never'` states that explicitly. The static gates
  // carry a timeout because `nightly` composes the whole `static` base set.
  gate('check-repo-rules', '文档、工作流与导出约定', { args: ['run', 'check:repo-rules'], base: 'none', timeoutMs: 90_000 }),
  gate('check-rules-self-test', '守卫负向控制自测', { args: ['run', 'check:rules-self-test'], base: 'none', timeoutMs: 90_000 }),
  gate('check-typescript', 'TypeScript 类型检查', {
    args: ['run', 'check:typescript'],
    base: 'none',
    timeoutMs: 90_000,
    inputs: ['src/**', 'scripts/**', 'tools/**', 'tsconfig.json', 'tsconfig.client.json', 'package.json', 'package-lock.json'],
    reuse: 'inputs',
  }),
  // The local `check-code-health` gate runs the same `dev:fallow-audit` + `fallow-gate.mjs`
  // judgement as the hosted job: introduced or worsened complexity fails the
  // aggregate when measured coverage exists, and a missing coverage artifact
  // degrades to a warning that names `npm run test:unit` instead of
  // failing on static CRAP estimates. `reuse: 'never'` because the result
  // depends on the `{base}` ref, which the reuse key does not carry.
  gate('check-code-health', '代码健康复杂度（本地与 CI 同口径）', {
    args: ['run', 'check:code-health', '--', '--base', '{base}'],
    base: 'required',
    inputs: [
      '.fallowrc.jsonc', 'tools/fallow-health-baseline.json', 'tools/fallow-dupes-baseline.json',
      'scripts/ci/fallow-audit.mjs', 'scripts/ci/fallow-gate.mjs', 'scripts/ci/fallow-script-support.mjs',
      'tools/gates/cli.mjs',
      'src/**', 'package.json', 'package-lock.json',
    ],
    reuse: 'never',
  }),
  gate('check-invariant-delta', '不变量目录回归', {
    args: ['run', 'check:invariant-delta', '--', '--base', '{base}', '--json', '.dsh-cowork/gates/{runId}/invariant-delta.json'],
    base: 'required',
    timeoutMs: 90_000,
    // `scripts/ci/invariant-delta.mjs` is the channel's own runner: editing it
    // must rerun the gate, so it stays in `inputs`. The gate always runs: its
    // result depends on the `{base}` ref, which the reuse key does not carry.
    inputs: ['tests/acceptance/**', 'tests/browser/manifest.json', 'tools/invariant-*.mjs', 'scripts/ci/invariant-delta.mjs', 'package.json'],
    reuse: 'never',
  }),
  gate('test-unit', '单元覆盖率门禁', {
    args: ['run', 'test:unit'],
    base: 'none',
    timeoutMs: 240_000,
    needs: ['build'],
    after: ['check-repo-rules', 'check-rules-self-test', 'check-typescript', 'check-invariant-delta'],
    reach: ['state'],
    inputs: ['src/**', 'tests/**', 'scripts/**', 'tools/**', 'tsconfig.json', 'tsconfig.client.json', 'package.json', 'package-lock.json'],
    reuse: 'inputs',
    testGate: true,
    releaseLane: 'unit',
  }),
  gate('build', '构建宿主与客户端', {
    args: ['run', 'build'],
    base: 'none',
    timeoutMs: 60_000,
    inputs: ['src/**', 'scripts/build/**', 'tsconfig.json', 'tsconfig.client.json', 'cordis.patch.yml', 'package.json', 'package-lock.json'],
    reuse: 'inputs',
    releaseLane: 'build',
  }),
  gate('test-host-smoke', '宿主冒烟', {
    args: ['run', 'test:host-smoke'],
    base: 'none',
    timeoutMs: 120_000,
    env: { DSH_HOST_SMOKE_STRICT: '1' },
    needs: ['build'],
    resource: 'host',
    reach: ['cross-process'],
    roles: ['latest', 'floor'],
    inputs: ['scripts/evidence/host-smoke.mjs', 'scripts/cli-entry.mjs', ...EVIDENCE_LIBRARY, ...HOST_LIBRARY, 'cordis.patch.yml', 'src/**', 'package.json'],
    reuse: 'inputs',
    requiresBuild: true,
    testGate: true,
  }),
  gate('test-e2e', '无密钥端到端', {
    args: ['run', 'test:e2e'],
    base: 'none',
    timeoutMs: 240_000,
    needs: ['build'],
    resource: 'host',
    reach: ['user-flow', 'cross-process'],
    roles: ['latest', 'floor'],
    inputs: [
      'tests/e2e/**', 'scripts/evidence/e2e.mjs', 'scripts/evidence/evidence-sanitize.mjs', 'scripts/cli-entry.mjs',
      ...EVIDENCE_LIBRARY, ...HOST_LIBRARY,
      'tests/acceptance/invariants.json', 'tests/acceptance/journeys.json', 'cordis.patch.yml', 'package.json',
    ],
    reuse: 'inputs',
    requiresBuild: true,
    testGate: true,
    releaseLane: 'keyless-e2e',
  }),
  gate('check-transcripts', '转录声明校验', {
    args: ['run', 'check:transcripts'],
    base: 'none',
    timeoutMs: 90_000,
    needs: ['build'],
    resource: 'host',
    reach: ['model'],
    inputs: [
      'tests/acceptance/transcripts/**', 'scripts/evidence/transcripts.mjs', 'scripts/cli-entry.mjs',
      // E11's transcript runner normalizes credential-shaped text through the
      // shared sanitizer, so the transcript lane's result depends on it too.
      'scripts/evidence/evidence-sanitize.mjs',
      ...EVIDENCE_LIBRARY, ...HOST_LIBRARY, ...SUPPORT_LIBRARY,
      'tests/acceptance/invariants.json', 'package.json',
    ],
    reuse: 'inputs',
    requiresBuild: true,
    testGate: true,
  }),
  gate('test-browser', '浏览器面板通道', {
    args: ['run', 'test:browser'],
    base: 'none',
    timeoutMs: 480_000,
    needs: ['build'],
    resource: 'host',
    reach: ['ui'],
    inputs: [
      'src/client/**', 'tests/browser/**', 'tests/e2e/**',
      'scripts/evidence/browser-panel.mjs', 'scripts/evidence/ui-capture.mjs',
      'scripts/evidence/ui-capture-support.mjs', 'scripts/evidence/browser-evidence.mjs',
      'scripts/evidence/evidence-sanitize.mjs', 'scripts/evidence/cli-support.mjs', 'scripts/cli-entry.mjs',
      'scripts/evidence/client-coverage.mjs', 'scripts/evidence/coverage-check.mjs',
      'scripts/evidence/coverage-lcov.mjs', 'scripts/evidence/coverage-istanbul.mjs',
      'scripts/evidence/coverage-owners.mjs',
      'scripts/evidence/test-coverage.mjs', 'scripts/evidence/lane-environment.mjs',
      'scripts/ci/job-summary.mjs', 'scripts/review/change-scope.mjs',
      'scripts/review/gate-artifact.mjs', 'tools/coverage-gaps.mjs',
      ...EVIDENCE_LIBRARY, ...HOST_LIBRARY,
      // The browser scenarios load the inbox/store fixtures through the TS hook,
      // so those modules decide the measured client behaviour too.
      'tests/support/inbox-fixtures.mjs', 'tests/support/ts-hook.mjs',
      'src/domains/requests/request-service.ts', 'src/store/activity.ts', 'src/store/project-store.ts',
      'tests/acceptance/invariants.json', 'package.json',
    ],
    reuse: 'inputs',
    requiresBuild: true,
    testGate: true,
    releaseLane: 'browser',
  }),
  // The darwin component-layer screenshot lane (PLAN-V0.7 §4.6, §4.7). It
  // compares the built client bundle inside the test-only host fixture against
  // local baselines; `reuse: 'never'` because the result also depends on those
  // baselines and the installed browser, neither of which the reuse key carries.
  // `inputs` still select the channel under `--affected`. A client change and a
  // fixture change both have to rerun it; no `releaseLane` because the release
  // evidence set predates this channel.
  gate('test-visual', '视觉回归（darwin）', {
    args: ['run', 'test:visual'],
    base: 'none',
    timeoutMs: 90_000,
    needs: ['build'],
    reach: ['ui'],
    inputs: [
      'src/client/**', 'tests/visual/**',
      'scripts/build/build-client.mjs', 'scripts/build/checkout-paths.mjs',
      'package.json', 'package-lock.json',
    ],
    reuse: 'never',
    requiresBuild: true,
    testGate: true,
  }),
  gate('test-e2e-live', '真实提供方评估', {
    args: ['run', 'test:e2e:live'],
    base: 'none',
    needs: ['build'],
    resource: 'live',
    reach: ['model'],
    // The model id is not a file: the reuse key adds `DEEPSEEK_MODE` and
    // `DEEPSEEK_MODE_LEVEL` (see `record-lanes.mjs`). The prompt, tool schema,
    // and transcript inputs are files and stay in `inputs`.
    inputs: [
      'tests/e2e/**', 'scripts/evidence/e2e.mjs', 'scripts/evidence/evidence-sanitize.mjs',
      'scripts/cli-entry.mjs',
      'tests/acceptance/transcripts/**', 'tests/guards/tool-schema-budget.test.mjs',
      ...EVIDENCE_LIBRARY, ...HOST_LIBRARY,
      'tests/acceptance/invariants.json', 'package.json',
    ],
    reuse: 'inputs',
    requiresBuild: true,
    testGate: true,
    releaseLane: 'live',
  }),
  gate('test-budget', '预算测量（独占）', {
    args: ['run', 'test:budget', '--', '--json', '.dsh-cowork/gates/{runId}/budget.raw.json'],
    base: 'none',
    needs: ['build'],
    resource: 'host',
    exclusive: true,
    reach: ['nonfunctional'],
    // A latency measurement is a statement about this machine at this moment;
    // it is never reused, even when every input file is unchanged.
    inputs: ['scripts/evidence/budget.mjs', 'scripts/evidence/dsh-host-session.mjs', 'tests/e2e/**', 'tests/acceptance/invariants.json', 'package.json'],
    reuse: 'never',
    requiresBuild: true,
    testGate: true,
    releaseLane: 'budget',
  }),
  gate('test-negative-controls', '变异负向控制', {
    args: ['run', 'test:negative-controls'],
    base: 'none',
    after: ['build'],
    resource: 'host',
    shards: 2,
    // The runner refuses to reuse this lane after any `tests/**` change, not
    // only a change inside these globs: a mutated test elsewhere can change the
    // controls' meaning.
    inputs: [
      'tests/acceptance/negative/**', 'scripts/evidence/negative-controls.mjs', 'scripts/cli-entry.mjs',
      'scripts/evidence/budget.mjs', 'tests/acceptance/support/cli.mjs',
      'tests/acceptance/transcripts/faults.mjs', 'tests/browser/faults.mjs',
      'tests/e2e/support/context.mjs', 'tests/e2e/support/faults.mjs',
      'tests/e2e/support/turns.mjs', ...SUPPORT_LIBRARY,
      ...EVIDENCE_LIBRARY, ...HOST_LIBRARY, 'tools/invariant-rules.mjs',
      'tests/acceptance/invariants.json', 'package.json',
    ],
    reuse: 'inputs',
    requiresBuild: true,
    testGate: true,
    releaseLane: 'negative',
  }),
  gate('test-reproductions', '缺陷复现运行器', {
    args: ['run', 'test:reproductions'],
    base: 'none',
    after: ['build'],
    resource: 'host',
    inputs: [
      'tests/acceptance/reproductions/**', 'tests/acceptance/dispositions.json', 'tests/browser/**',
      'tests/acceptance/support/cli.mjs', 'scripts/cli-entry.mjs', ...EVIDENCE_LIBRARY, ...HOST_LIBRARY,
      'tests/acceptance/invariants.json', 'package.json',
    ],
    reuse: 'inputs',
    requiresBuild: true,
    testGate: true,
    releaseLane: 'reproduction',
  }),
  // `release-build` rebuilds `lib/` in release mode, so it always runs; the
  // measurement build it reuses is keyed by the artifact it measured.
  gate('release-build', '发布构建（去 sourcemap）', {
    args: ['run', 'release:build'],
    base: 'none',
    env: { DSH_COWORK_SOURCEMAP: '0' },
    needs: ['build', 'test-host-smoke', 'test-e2e', 'check-transcripts', 'test-browser', 'test-e2e-live', 'test-budget', 'test-negative-controls', 'test-reproductions'],
    exclusive: true,
    reuse: 'never',
  }),
  // `coverage-layered` merges the coverage sidecars of the `test-unit` and `test-browser`
  // gates of this run. It must not run either lane again: a record run that
  // reuses both lanes would otherwise repeat them inside this gate and lose the
  // saving that reuse claims (PLAN-V0.4 §3 G3). `record-lanes.mjs` rebinds a
  // reused lane's sidecar to the current HEAD before this gate starts. The gate
  // never reuses a previous result and declares no inputs.
  gate('coverage-layered', '分层覆盖率合并', {
    args: ['run', 'coverage:layered', '--', '--base', '{base}'],
    base: 'identity-only',
    timeoutMs: 45_000,
    env: { DSH_COVERAGE_MERGE_ONLY: '1' },
    needs: ['test-unit', 'test-browser'],
    after: ['test-host-smoke', 'test-e2e', 'check-transcripts'],
    resource: 'host',
    reach: ['ui', 'state'],
    requiresBuild: true,
    testGate: true,
  }),
  gate('evidence-compose', '证据组装', {
    args: ['run', 'evidence:compose', '--', '--run', '{runId}'],
    base: 'identity-only',
    needs: ['release-build'],
    prepare: 'record-lanes',
    requiresBuild: true,
  }),
  // `evidence-verify` needs `build` directly as well as `evidence-compose`: `release` runs it to
  // re-pack the committed evidence and has no `evidence-compose` gate in the aggregate.
  gate('evidence-verify', '证据绑定校验', {
    args: ['run', 'evidence:verify'],
    needs: ['build', 'evidence-compose'],
    base: 'identity-only',
    requiresBuild: true,
  }),
  // Release-only gates: the release workflow validates the tag commit, then
  // runs only these gates (`release` mode). Both names are reserved for the
  // R3 rename table (`release:verify` / `release:pack-check`).
  gate('release-verify', '发布证据判定', {
    args: ['run', 'release:verify'],
    needs: ['build', 'evidence-verify'],
    base: 'identity-only',
    requiresBuild: true,
  }),
  gate('release-pack-check', '发布产物检查', {
    args: ['run', 'release:pack-check'],
    needs: ['build', 'release-verify'],
    base: 'none',
    requiresBuild: true,
  }),
  gate('coverage-gaps', '改动未覆盖行（观察）', {
    args: ['run', 'coverage:gaps', '--', '--base', '{base}'],
    base: 'required',
    timeoutMs: 45_000,
    // The report reads coverage/layered.json. `coverage-layered` also binds the shared
    // coverage/unit.json and coverage/client.json sidecars, so running the two
    // together makes the second binder fail with "already carries a layered
    // identity"; `test-browser` produces the browser report both of them read.
    after: ['test-browser', 'coverage-layered'],
    allowFailure: true,
    inputs: ['tools/coverage-gaps.mjs', 'tools/coverage-*.json'],
    testGate: true,
  }),
  gate('test-e2e-bash', 'bash 沙箱（观察）', {
    args: ['run', 'test:e2e:bash'],
    base: 'none',
    timeoutMs: 90_000,
    // The scenario boots the built host and fails without `lib/` from `build`.
    after: ['build'],
    allowFailure: true,
    resource: 'host',
    inputs: ['tests/e2e/**'],
    requiresBuild: true,
    testGate: true,
  }),
  // The changed-line mutation gate is declared here but scheduled only while
  // `MUTATION_GATES_ENABLED` is on. It keeps the result cache: the cache root
  // is machine-wide, so a rerun after a branch update executes only the
  // mutants the new diff affects. `--deadline-minutes 15` is the PR self-limit
  // from the M7 design record §5.1; the engine writes a partial ledger and
  // exits 3 when the deadline hits, which fails the gate instead of passing it.
  // `reuse: 'never'` on purpose: a mutation result depends on the `{base}` ref,
  // and a reusable gate that hashed `tests/**` would break the V9 replay rule
  // (only `check-typescript` and `test-unit` may rerun there). The full-scope run
  // is not a graph gate: `.github/workflows/mutation-nightly.yml` owns it.
  gate('test-mutation', '变异测试（按改动）', {
    base: 'required',
    timeoutMs: 1_200_000,
    args: ['run', 'test:mutation', '--',
      '--base', '{base}', '--deadline-minutes', '15',
      '--json', '.dsh-cowork/gates/{runId}/mutation.json',
    ],
    resource: 'host',
    reach: ['state'],
    inputs: [
      'scripts/evidence/mutation.mjs', 'scripts/evidence/mutation/**',
      'tools/mutation-baseline.json', 'src/domains/**', 'src/store/**',
      'tests/**', 'package.json', 'package-lock.json',
    ],
    reuse: 'never',
    testGate: true,
  }),
]

const EXPANDED_HOST_GATES = expandHostRoles(GATE_DECLARATIONS)

/** Every expanded gate, in declaration order. */
export const GATES = EXPANDED_HOST_GATES.gates

/**
 * The host gates each role runs, in record order, derived from the `roles`
 * declarations during expansion.
 *
 * `evidence:compose` reads these ids to build `release.json` `hosts[]`; the
 * floor family is scheduled by `record` and `nightly` only, so a PR's `heavy`
 * aggregate boots the newest host alone.
 */
export const HOST_MATRIX_GATES = Object.freeze({
  floor: EXPANDED_HOST_GATES.floor,
  latest: EXPANDED_HOST_GATES.latest,
})

/**
 * The latest-role gate that covers each floor gate when both roles run one
 * host version, derived from the same expansion. The runner records a floor
 * gate as reused from this gate only when the latest gate passed on the same
 * version in the current run.
 */
export const HOST_FLOOR_COVERING_GATE = EXPANDED_HOST_GATES.covering

/**
 * Gates that no aggregate schedules because their step runs outside a gate run.
 *
 * `evidence-verify` binds the recorded evidence to HEAD, the catalog, and the packed
 * tarball, and it owns the freshness check that the evidence is still current.
 * The `evidence-compose` gate writes `tests/acceptance/evidence/release.json`, which
 * leaves the worktree dirty, so the current worktree diff no longer matches the
 * identity the lanes recorded and `evidence:verify` can only pass after that
 * evidence-only change is committed. R1's order is `npm run gates -- record`
 * → commit the evidence-only change → `npm run gates -- release`; adding `evidence-verify`
 * back to `record` would make every record run fail at its last step. Every
 * gate now belongs to a base set and a mode; this list stays empty.
 */
export const STANDALONE_GATES = Object.freeze([])

/**
 * The base gate sets every mode composes from.
 *
 * Each gate belongs to exactly one base set or the release-dedicated set; no
 * mode hand-lists gate ids. A mode expression is the union of named sets, with
 * the order below serving as the scheduling preference order. `change` holds the diff-dependent gates, `floor`
 * holds the expanded floor host instances, `observe` holds the observation
 * gates, and `evidence` holds the record-only lanes; `evidence-verify` belongs to the
 * release-dedicated set because R1 runs it after the evidence-only commit.
 */
export const BASE_SETS = Object.freeze({
  static: Object.freeze(['check-repo-rules', 'check-rules-self-test', 'check-invariant-delta', 'check-typescript']),
  health: Object.freeze(['check-code-health']),
  unit: Object.freeze(['test-unit']),
  host: Object.freeze(['build', 'test-host-smoke', 'test-e2e', 'check-transcripts']),
  ui: Object.freeze(['test-browser', 'test-visual', 'coverage-layered']),
  change: Object.freeze(['test-mutation', 'coverage-gaps']),
  floor: Object.freeze(['test-host-smoke-floor', 'test-e2e-floor']),
  observe: Object.freeze(['test-e2e-bash']),
  evidence: Object.freeze(['test-negative-controls', 'test-reproductions', 'test-e2e-live', 'test-budget', 'release-build', 'evidence-compose']),
})

/**
 * The release-dedicated gates that run after `build` in the release mode.
 * The workflow's precheck owns the tag, passing-PR, and heavy-nightly
 * requirements before this mode starts.
 */
export const RELEASE_GATES = Object.freeze(['evidence-verify', 'release-verify', 'release-pack-check'])

/** The base sets every `pr`-composed mode starts from. */
const PR_BASE_SETS = Object.freeze(['static', 'health', 'unit', 'host', 'ui', 'change'])

/**
 * The base-set names each mode composes, in scheduling preference order.
 *
 * `nightly` lists `host` before `unit` so `build` starts before
 * `test-unit`; `release` is the one explicit expression because its first
 * gate is `build` and the rest is the release-dedicated set. `record` repeats
 * the `pr` sets so it keeps `pr` as an ordered prefix and still ends at
 * `evidence-compose`.
 */
const MODE_COMPOSITIONS = Object.freeze({
  quick: Object.freeze(['static', 'health']),
  pr: PR_BASE_SETS,
  record: Object.freeze([...PR_BASE_SETS, 'floor', 'evidence']),
  static: Object.freeze(['static']),
  unit: Object.freeze(['unit']),
  release: Object.freeze([]),
  // The nightly backstop owns the host matrix (PLAN-V0.4 §7 E10): static plus
  // the unit, latest host, ui, floor host, and observation sets. `nightly`
  // omits `change` because mutation-nightly.yml owns mutation and the checkout
  // pins `origin/main` to the tested commit itself, so `coverage-gaps` would
  // have an empty changed-line list.
  heavy: Object.freeze(['host', 'ui', 'change', 'observe']),
  nightly: Object.freeze(['static', 'host', 'unit', 'ui', 'floor', 'observe']),
})

/** Compose one mode from its declared base sets for a mutation-switch state. */
function composeMode(mode, enabled) {
  if (mode === 'release') return ['build', ...RELEASE_GATES]
  const ids = []
  for (const setName of MODE_COMPOSITIONS[mode]) {
    const set = BASE_SETS[setName]
    if (set === undefined) throw new Error(`mode "${mode}" references unknown base set "${setName}"`)
    for (const id of set) if (!ids.includes(id)) ids.push(id)
  }
  const switched = new Set(enabled ? [] : mutationGatesFor(mode, true))
  return ids.filter((id) => !switched.has(id))
}

/**
 * The aggregate map for one mutation-switch state.
 *
 * `MODES` uses the committed constant; tests and `--dry-run` build the other
 * state from the same compositions, so flipping `MUTATION_GATES_ENABLED` needs
 * no mode edit.
 *
 * @param {boolean} [enabled] Mutation switch state.
 * @returns {Record<string, readonly string[]>} Aggregate name to gate ids.
 */
export function buildModes(enabled = MUTATION_GATES_ENABLED) {
  return Object.freeze(Object.fromEntries(
    Object.keys(MODE_COMPOSITIONS).map((mode) => [mode, Object.freeze(composeMode(mode, enabled))]),
  ))
}

/**
 * Aggregate name to the gate ids it runs, in scheduling preference order.
 *
 * A mode may name a gate whose `needs` reference gates outside that mode (for
 * example `unit` runs `test-unit`, whose `build` dependency is not part of
 * that mode); the runner treats an upstream that is not part of the run as
 * satisfied instead of skipping the downstream gate.
 *
 * `record` runs the whole `pr` aggregate, including `coverage-layered`, plus its floor
 * and evidence sets, and ends at `evidence-compose`; `evidence-verify` runs in `release` after
 * the evidence-only commit, not inside `record`. `change` gates are filtered
 * out by the switch when it is off (`MUTATION_GATES_ENABLED`), so the lists
 * here carry the on shape.
 */
export const MODES = buildModes()

/** The one object `validateGraph` and the runner consume. */
export const GRAPH = Object.freeze({
  gates: GATES,
  modes: MODES,
  resources: RESOURCES,
  releaseLanes: RELEASE_LANES,
})

/**
 * Whether a mode enables fail-fast unless the caller overrides it.
 *
 * `quick` is the local inner loop, where one failing gate is information, not a
 * reason to abandon the others; every aggregate that reports to CI keeps it on.
 *
 * @param {string} mode Aggregate name.
 * @returns {boolean} True when a blocking failure stops the run.
 */
export function defaultFailFast(mode) {
  return mode !== 'quick'
}
