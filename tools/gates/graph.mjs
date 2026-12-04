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
 */

/**
 * Shared-resource concurrency caps. `host` stays at 1 until the observation
 * window in PLAN-V0.4 §4.1 decides otherwise; a gate holding `live` is capped
 * separately because a remote model provider is the scarce resource.
 */
export const RESOURCES = Object.freeze({ host: 1, live: 1 })

/**
 * The blocking lanes `npm run verify:release` expects in recorded evidence.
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
  shards: 0,
  allowFailure: false,
  testGate: false,
  retries: 0,
  retryReason: null,
  releaseLane: null,
  prepare: null,
})

/**
 * Declare one gate with the graph's field defaults filled in.
 *
 * @param {string} id Stable gate id; never renamed (a rename is a delete plus an add).
 * @param {string} label Human-readable name for the ledger and console.
 * @param {object} spec Fields that differ from `DEFAULTS`.
 * @returns {object} A frozen gate declaration.
 */
function gate(id, label, spec) {
  return Object.freeze({ ...DEFAULTS, ...spec, id, label })
}

/**
 * Every check the repository can run, in scheduling preference order.
 *
 * `needs` gates must pass before this gate starts and propagate a skip when an
 * upstream fails or is skipped; `after` only orders and never propagates
 * failure. `reach` names the invariant reaches a gate covers, and an empty
 * `reach` marks a static gate that always runs. `inputs` are the path globs
 * that make a gate affected by a change (PLAN-V0.4 §4.6). `testGate` marks a
 * runner of tests, which may never declare `retries`; no gate declares retries
 * here because every gate that could see a remote transport failure is a test
 * gate. `shards` declares that a gate may be split; the runner still starts one
 * process per gate until the split itself lands. `prepare` names a scheduler
 * step the runner performs in-process once the gate's dependencies are ready;
 * today only `compose` prepares the record lanes that no channel script writes.
 */
export const GATES = Object.freeze([
  gate('check', '文档、工作流与导出约定', { args: ['run', 'check'] }),
  gate('self-test', '守卫负向控制自测', { args: ['run', 'check:self-test'] }),
  gate('typecheck', 'TypeScript 类型检查', {
    args: ['run', 'typecheck'],
    inputs: ['src/**', 'scripts/**', 'tools/**', 'tsconfig.json', 'tsconfig.client.json'],
  }),
  gate('invariant-delta', '不变量目录回归', {
    args: ['run', 'invariant-delta', '--', '--base', '{base}'],
    inputs: ['tests/acceptance/**', 'tools/invariant-*.mjs'],
  }),
  gate('unit-coverage', '单元覆盖率门禁', {
    args: ['run', 'test:coverage'],
    needs: ['build'],
    after: ['check', 'self-test', 'typecheck', 'invariant-delta'],
    reach: ['state'],
    inputs: ['src/**', 'tests/**', 'scripts/**', 'tools/**'],
    testGate: true,
    releaseLane: 'unit',
  }),
  gate('build', '构建宿主与客户端', {
    args: ['run', 'build'],
    inputs: ['src/**', 'scripts/build/**', 'tsconfig.json', 'tsconfig.client.json', 'cordis.patch.yml'],
    releaseLane: 'build',
  }),
  gate('host-smoke', '宿主冒烟', {
    args: ['run', 'test:host-smoke'],
    env: { DSH_HOST_SMOKE_STRICT: '1' },
    needs: ['build'],
    resource: 'host',
    reach: ['cross-process'],
    inputs: ['scripts/evidence/host-smoke.mjs', 'cordis.patch.yml', 'src/**'],
    testGate: true,
  }),
  gate('e2e', '无密钥端到端', {
    args: ['run', 'test:e2e'],
    needs: ['build'],
    resource: 'host',
    reach: ['user-flow', 'cross-process'],
    inputs: ['tests/e2e/**', 'scripts/evidence/e2e.mjs'],
    testGate: true,
    releaseLane: 'keyless-e2e',
  }),
  gate('transcripts', '转录声明校验', {
    args: ['run', 'transcripts:check'],
    needs: ['build'],
    resource: 'host',
    reach: ['model'],
    inputs: ['tests/acceptance/transcripts/**', 'scripts/evidence/transcripts.mjs'],
    testGate: true,
  }),
  gate('browser', '浏览器面板通道', {
    args: ['run', 'test:browser'],
    needs: ['build'],
    resource: 'host',
    reach: ['ui'],
    inputs: ['src/client/**', 'tests/browser/**', 'scripts/evidence/browser-panel.mjs'],
    testGate: true,
    releaseLane: 'browser',
  }),
  gate('live', '真实提供方评估', {
    args: ['run', 'test:e2e:live'],
    needs: ['build'],
    resource: 'live',
    reach: ['model'],
    inputs: ['tests/e2e/scenarios/live-*.mjs'],
    testGate: true,
    releaseLane: 'live',
  }),
  gate('budget', '预算测量（独占）', {
    args: ['run', 'test:budget', '--', '--json', '.dsh-cowork/gates/{runId}/budget.raw.json'],
    needs: ['build'],
    resource: 'host',
    exclusive: true,
    reach: ['nonfunctional'],
    inputs: ['scripts/evidence/budget.mjs', 'tests/e2e/**'],
    testGate: true,
    releaseLane: 'budget',
  }),
  gate('negative', '变异负向控制', {
    args: ['run', 'verify:negative'],
    after: ['build'],
    resource: 'host',
    shards: 2,
    inputs: ['tests/acceptance/negative/**', 'scripts/evidence/negative-controls.mjs'],
    testGate: true,
    releaseLane: 'negative',
  }),
  gate('reproduce', '缺陷复现运行器', {
    args: ['run', 'reproduce'],
    after: ['build'],
    resource: 'host',
    inputs: ['tests/acceptance/reproductions/**', 'tests/acceptance/dispositions.json'],
    testGate: true,
    releaseLane: 'reproduction',
  }),
  gate('release-build', '发布构建（去 sourcemap）', {
    args: ['run', 'build'],
    env: { DSH_COWORK_SOURCEMAP: '0' },
    needs: ['build', 'host-smoke', 'e2e', 'transcripts', 'browser', 'live', 'budget', 'negative', 'reproduce'],
    exclusive: true,
  }),
  gate('layered', '分层覆盖率合并', {
    args: ['run', 'test:coverage:layered', '--', '--base', '{base}'],
    needs: ['unit-coverage', 'browser'],
    after: ['host-smoke', 'e2e', 'transcripts'],
    resource: 'host',
    reach: ['ui', 'state'],
    testGate: true,
  }),
  gate('compose', '证据组装', {
    args: ['run', 'evidence:compose', '--', '--run', '{runId}'],
    needs: ['release-build'],
    prepare: 'record-lanes',
  }),
  // Standalone: `compose` writes the evidence file, and `verify:evidence` can
  // only pass once that evidence-only change is committed. No aggregate runs it.
  gate('verify', '证据绑定校验', { args: ['run', 'verify:evidence'], needs: ['compose'] }),
  gate('coverage-gaps', '改动未覆盖行（观察）', {
    args: ['run', 'coverage:gaps', '--', '--base', '{base}'],
    // The report reads coverage/layered.json. `layered` also binds the shared
    // coverage/unit.json and coverage/client.json sidecars, so running the two
    // together makes the second binder fail with "already carries a layered
    // identity"; `browser` produces the browser report both of them read.
    after: ['browser', 'layered'],
    allowFailure: true,
    inputs: ['tools/coverage-gaps.mjs', 'tools/coverage-*.json'],
    testGate: true,
  }),
  gate('e2e-bash', 'bash 沙箱（观察）', {
    args: ['run', 'test:e2e:bash'],
    // The scenario boots the built host and fails without `lib/` from `build`.
    after: ['build'],
    allowFailure: true,
    resource: 'host',
    inputs: ['tests/e2e/**'],
    testGate: true,
  }),
])

/**
 * Gates that no aggregate schedules because their step runs outside a gate run.
 *
 * `verify` binds the recorded evidence to HEAD, the catalog, and the packed
 * tarball, and it owns the freshness check that the evidence is still current.
 * The `compose` gate writes `tests/acceptance/evidence/release.json`, which
 * leaves the worktree dirty, so the current worktree diff no longer matches the
 * identity the lanes recorded and `verify:evidence` can only pass after that
 * evidence-only change is committed. R1's order is `npm run gates -- record`
 * → commit the evidence-only change → `npm run verify:evidence`; adding this
 * gate back to `record` would make every record run fail at its last step.
 */
export const STANDALONE_GATES = Object.freeze(['verify'])

/**
 * Aggregate name to the gate ids it runs, in scheduling preference order.
 *
 * A mode may name a gate whose `needs` reference gates outside that mode (for
 * example `heavy` merges the CI unit lane); the runner treats an upstream that
 * is not part of the run as satisfied instead of skipping the downstream gate.
 *
 * `record` runs the whole `pr` aggregate, including `layered`, plus its own
 * release lanes, and ends at `compose`; see `STANDALONE_GATES` for why
 * `verify` is not part of it.
 */
export const MODES = Object.freeze({
  quick: Object.freeze(['check', 'self-test', 'invariant-delta', 'typecheck']),
  pr: Object.freeze([
    'check',
    'self-test',
    'invariant-delta',
    'typecheck',
    'unit-coverage',
    'build',
    'host-smoke',
    'e2e',
    'transcripts',
    'browser',
    'layered',
  ]),
  record: Object.freeze([
    'check',
    'self-test',
    'invariant-delta',
    'typecheck',
    'unit-coverage',
    'build',
    'host-smoke',
    'e2e',
    'transcripts',
    'browser',
    'layered',
    'negative',
    'reproduce',
    'live',
    'budget',
    'release-build',
    'compose',
  ]),
  'ci-unit': Object.freeze(['check', 'self-test', 'invariant-delta', 'typecheck', 'unit-coverage']),
  'pre-merge': Object.freeze(['check', 'unit-coverage']),
  heavy: Object.freeze([
    'typecheck',
    'build',
    'host-smoke',
    'e2e',
    'transcripts',
    'browser',
    'layered',
    'coverage-gaps',
    'e2e-bash',
  ]),
})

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
