# E5 结果：收拢清单

- 日期：2026-12-03
- 交接：[ENGINEERING_E5_HANDOFF.md](./ENGINEERING_E5_HANDOFF.md)
- 上级计划：[PLAN-V0.4](../PLAN.md) §7 E5
- 分支：`agent/eng-e5-gate-list`（worktree `.dsh-cowork/wt/e5`，基线 `origin/main` `d09d3e2`）

本文件只记录实际改动、实际命令与结果；图与账本契约由 [PLAN-V0.4 §4.1–§4.2](../PLAN.md#41-门禁图) 拥有，降载期范围由 [降载期交接](./ENGINEERING_REDUCED_LOAD_HANDOFF.md) 拥有。

## 实际改动

- `tools/gates/runner.mjs`：新增 `commandsFile` 选项。每条完成的 gate 按聚合声明顺序写一行 `{"name","exitCode"}`（名字是 gate id）；重试只保留最终一行；`skipped`、`not-selected`、fail-fast 中断的 gate 不写。`tools/gates/cli.mjs` 新增 `--commands-file <path>` 并透传；`report` 拒绝该选项。
- `scripts/lib/heavy-contract.mjs`：`HEAVY_COMMANDS` 改为从 `MODES.heavy` + `GATES` 派生（name/command/blocking；名字与 runner 写给 JSONL 的 gate id 一致）。新增 `ciUnitIdentityProblems`、`checkCiUnitArtifact` 与 `check-unit` CLI：比对 CI `ci-unit` 账本的 head/base/diff/porcelain 和本 job 预跑 artifact，输出 `reuse` 与单行 `reason`；不匹配只返回可回退决定，不伪造通过。
- `scripts/ci/publish-heavy.mjs`：heavy 结果新增 `unitCoverage: {source, runId, reason}`，来源为 `HEAVY_UNIT_COVERAGE_*`；未知 source 或缺失 run id 让 publisher 失败（重放 `error` 状态），不静默。
- `.github/workflows/ci.yml`：`unit` job 增加 merge-base 解析，改跑 `npm run gates -- ci-unit --base <merge-base>`；上传固定名 `ci-unit-coverage`（`coverage/unit.lcov`、`coverage/unit.json`、`.dsh-cowork/gates/*.json`）。触发条件、权限、env、node 缓存、job 名、`pr-gate` 聚合不变。
- `.github/workflows/pre-merge.yml`：`check` + `test:coverage` 两步改为 `npm run gates -- pre-merge`；classify、临时 merge、publish 与 summary 字段不变。
- `.github/workflows/heavy.yml`：逐条测试命令改为一步 `npm run gates -- heavy --base <base> --commands-file $RUNNER_TEMP/heavy-commands.jsonl`；`heavy-commands.jsonl` 由 runner 写。新增 `actions/download-artifact`（固定 `d3f86a106a0bac45b974a628896c90dbdf5c8093`，`v4.3.0`，`run-id: github.event.workflow_run.id`）下载 CI 单测工件，用 `check-unit` 校验 head/base/diff/porcelain；缺失或不一致时本地跑 `npm run test:coverage` 并把原因写入 `HEAVY_UNIT_COVERAGE_*`（进入 heavy 结果）。保留触发条件、可信源准备、strict env（`DSH_HOST_SMOKE_STRICT`/`DSH_E2E_STRICT`/`DSH_BROWSER_STRICT`）、docs_only 分支、artifact 身份、npm cache、Chromium、publish 与展示步骤。
- `scripts/evidence/coverage-layered.mjs`：新增 `DSH_COVERAGE_MERGE_ONLY=1`。heavy 聚合的 `browser` gate 与 CI/本地 unit lane 分别是独立 lane 时，layered 只把两份 standalone sidecar 校验后绑定到本次 gate identity 再合并，不重跑 unit/browser、不重建 `lib/`；head/porcelain 不一致或 sidecar 已带其他 identity 时失败，不覆盖。
- `tools/release-gate.mjs`：阻塞通道 `RELEASE_LANES` 从 graph 的 `releaseLane` 派生；graph 声明了通道但没有 matcher 时 import 即失败，避免漏项静默通过。
- `tools/workflow.json`（共享登记文件例外，只改 `surfaces[].evidence`）：代码类 surface 改为 `gates:<mode>` / `gates:<mode>/<gate>` 记号（source/tests/packaging/ci-workflow/transcripts→`gates:pr`，coverage-policy/e2e/release-evidence→`gates:record`，browser→`gates:pr` + `gates:heavy/coverage-gaps`，workflow→`gates:pr` + `npm run check:clean`，release-evidence 保留 `verify:evidence`/`verify:release` 两条非 gate 命令）。
- `tools/check-invariants.mjs`：新增 `gateEvidenceProblems`（未知 mode、未知 gate、gate 不在该聚合中报错；纯文字与普通命令放行）与 `gatesDocProblems`（`docs/testing.md` 的聚合名必须存在且六个聚合都出现）；两项各带 `check:self-test` 合成反例。
- `docs/testing.md`：命令表改为六个聚合的表；删除逐条命令块与逐 surface 命令清单，`## Evidence per change` 改为 `tools/workflow.json` 记号说明；词数 1811（预算 1900）。
- `.agents/skills/pre-push-checks/SKILL.md`：改为引用 `npm run gates -- pr` 与 `gates:<mode>` 记号，删除手抄 lane 清单；四节与触发式 description 保留。
- 守卫：`tests/guards/{heavy-workflow,heavy-gate,release-gate,gates-runner,gates-cli,ci-workflow,pre-merge-workflow,workflow}.test.mjs` 更新；未放宽已有断言（旧断言改为指向聚合与图，或换成更强的派生一致性断言）。
- `docs/plan/v0.4/handoff/ENGINEERING_E5_HANDOFF.md`、本文件、`docs/plan/README.md` 的 V0.4 表。

## 命令与结果

快照 HEAD 见任务输出；以下命令都在 worktree `.dsh-cowork/wt/e5` 实跑。

| 命令 | exitCode | 结果 |
|---|---|---|
| `npm run check` | 0 | `check-invariants: ok`、`verify-invariants: ok`；testing.md 预算通过 |
| `npm run check:self-test` | 0 | `project-rules: 50 negative controls`（含新增 `gates:` 记号与聚合表反例） |
| `COVERAGE_JOBS=6 npm run test:coverage` | 0 | 181 test files、6 workers、约 27–29 s；owner map line 100.00%（37356/37356）；`.dsh-cowork/lanes/<runId>/unit-coverage.json` 写出 |
| `npm run invariant-delta -- --base "$(git merge-base origin/main HEAD)"` | 0 | 0 affected invariants |
| `node --test tests/guards/gates-runner.test.mjs` | 0 | 33 pass（含 `--commands-file` 顺序、跳过与重试去重） |
| `node --test tests/guards/gates-cli.test.mjs` | 0 | 16 pass（含 CLI 选项与非法组合） |
| `node --test tests/guards/gates-graph.test.mjs tests/guards/gates-record.test.mjs` | 0 | 图与 record 聚合不变 |
| `node --test tests/guards/heavy-gate.test.mjs` | 0 | 16 pass（派生命令表、身份校验、CLI 决定、merge-only 绑定、publisher unitCoverage） |
| `node --test tests/guards/heavy-workflow.test.mjs` | 0 | 8 pass（聚合调用、固定 SHA 下载、缺失回退、strict env、pinned action） |
| `node --test tests/guards/ci-workflow.test.mjs tests/guards/pre-merge-workflow.test.mjs` | 0 | 13 pass（ci-unit 聚合与工件；pre-merge 单聚合） |
| `node --test tests/guards/release-gate.test.mjs` | 0 | 7 pass（lane 与 graph 一致） |
| `node --test tests/guards/workflow.test.mjs` | 0 | 14 pass（surface 记号与聚合表） |
| `node scripts/lib/heavy-contract.mjs check-unit ...`（fixture 手工冒烟） | 0 | `reuse=true` 与 `reuse=false + reason` 两条路径 |

### 负向控制

- 在临时副本 `tools/gates/graph.mjs` 把 heavy gate `layered` 重命名为 `layered-x`（同步改 `MODES.heavy`），`node --test tests/guards/heavy-gate.test.mjs` exitCode 1：`not ok 9 - the heavy contract derives from the graph and keeps the plan-named gate ids`（16 项中 1 项红）。原树未改动，同一测试此前 16/16 绿。
- 在临时副本把 `tools/workflow.json` 的 `source.evidence` 改为 `gates:nowhere`，`node tools/check-invariants.mjs` exitCode 1，报 `names unknown aggregate nowhere`；改为 `gates:pr/no-such-gate` 同样 exitCode 1，报 `names unknown gate no-such-gate`。
- `npm run check:self-test` 的合成反例证明未知聚合、未知 gate、漏聚合名都会变红（`project-rules: 50 negative controls`）。

### Heavy 验证窗口（2026-12-04）

窗口由队长执行一次（用户批准），在 self-hosted heavy runner 上手动 dispatch [run 47253694947](https://github.com/leigangzhang/dsh-cowork/actions/runs/47253694947)：`workflow_dispatch`，head `54a68a0d5316050184942fc5c0e7cd4552186f54`，`--base a53e710fc3328a4e1fce66184b4da22157290054`，run `2026-12-04T02:42:41Z`–`02:46:15Z`（约 3m34s；job `02:42:47Z`–`02:46:14Z`）。聚合摘要（日志原文）：

```text
gates heavy: PASSED in 130434ms (run 2026-12-04T02-43-52-421Z-0bf0c0d2)
  passed       typecheck
  passed       build
  passed       host-smoke
  passed       e2e
  passed       transcripts
  passed       browser
  passed       layered
  failed       coverage-gaps
  failed       e2e-bash
```

`gates heavy: PASSED in 130394ms` 这个数值与日志不符，本条取日志原文 `130434ms`。

- 7 个 blocking gate 全 pass：`typecheck` 3944ms、`build` 5875ms、`host-smoke` 3326ms（5/5 checks）、`e2e` 32373ms（14 scenarios、238 checks、DSH 0.2.1-rc.2）、`transcripts` 3587ms（3 presets）、`browser` 84915ms（63 counted client files）、`layered` 347ms。
- merge-only 生效：`PASS layered 347ms` 只把同一次 run 的 `browser` sidecar 与 unit lane 绑定后合并，未重跑 unit/browser、未重建 `lib/`；`layered coverage: 140 counted files, line 99.71% (43882/44011)`。
- unit 回退：手动 dispatch 没有 `workflow_run`，download 步骤 skipped，`##[warning]CI unit coverage cannot be reused: not triggered by a CI run; running unit-coverage locally`；本地 `test:coverage` 30568ms、182 files、owner map `line 100.00% (37356/37356)`；`HEAVY_UNIT_COVERAGE_SOURCE=local`、`HEAVY_UNIT_COVERAGE_REASON=not triggered by a CI run` 进入 publisher env。
- 两个 `allowFailure` gate 失败，原文：``FAIL e2e: lib/index.js is missing; run `npm run build` first`` → `FAIL e2e-bash exit=1`；`FAIL coverage-gaps: coverage reports are not readable; run npm run test:coverage:layered -- --base <ref>: ENOENT: no such file or directory, open '.../coverage/browser.lcov'` → `FAIL coverage-gaps exit=1`。两者在聚合开头与 `build` 并发启动：`e2e-bash` 需要 `lib/`，`coverage-gaps` 需要 `browser` lane 的 `coverage/browser.lcov`，fresh checkout 上会先失败（`tools/gates/graph.mjs:204`、`tools/gates/graph.mjs:210` 没有 `after`/`needs`）。这是聚合内 gate 启动顺序的缺陷，未在本次修复。
- publish 失败：`publish-heavy: command result names unknown command: e2e`。heavy 按设计执行 `origin/main` 的可信 publisher（`$RUNNER_TEMP/heavy-trusted/scripts/ci/publish-heavy.mjs`）；main 的 `scripts/lib/heavy-contract.mjs` 仍是手写旧命令表（`e2e-keyless`、`coverage-layered`、`invariant-delta` 等 9 项），与本分支 `--commands-file` 写出的 gate id（`e2e`、`layered`、`browser`）不一致。结果：`heavy-result.json was not produced`，`heavy-gate` commit status 为 `error`（`heavy publisher failed`），`heavy-gate-result` display check 不存在，job 结论 failure。
- 因此本次只证明聚合在 7 个 blocking gate 上通过；`heavy-gate` 本身没有发布通过状态，E5 的 heavy 门禁留待 R1 在 `main` 上补验。
- 窗口结束立即 disable Heavy（`disabled_manually`，workflow 419736915；`heavy-comment` 同步 disable）。同一 head 的 `pr-gate`、`pre-merge`、`unit` 在 02:40–02:42 各自 success（`gh api .../check-runs` 查询）。

## 未运行项

- 降载期（PLAN-V0.4 §6.4）暂停集：`fallow:audit`、`fallow:gate`、`fallow:health`、`evidence:record`、`test:budget`、`verify:negative`、`reproduce`、`test:e2e:live`、`verify:release` 在实施会话中未跑；`typecheck`、`build`、`test:host-smoke`、`test:e2e`、`test:browser`、`test:coverage:layered`、`transcripts:check` 由 2026-12-04 heavy 窗口实际执行并通过，`test:e2e:bash` 也执行但失败（原因见上）。R1/R2 在 `main` 上补齐。
- Heavy 窗口只跑了这一次，且 publish 失败：CI `unit` 工件的跨 run 下载与身份复用未执行（download 步骤 skipped），`heavy-gate` 没有发布通过状态。R1 在 `main` 上补验（用户已批准）：CI 触发的 heavy 能下载并复用 `ci-unit-coverage`（`unitCoverage.source=ci-run`）、`heavy-commands.jsonl` 写出 9 行、`heavy-result.json` 与 `heavy-gate`（pass 状态和 `heavy-gate-result` display check）发布成功。
- 实施会话本地未跑真实 `npm run gates -- heavy`，也未跑 `test:e2e:live`、`test:budget`、`verify:release`；真实 workflow 证据是同一 head 上 02:40–02:42 的 `pr-gate`、`pre-merge`、`unit` success（`gh api .../check-runs`），本文件不据此断言 heavy 门禁通过。本地只做了 YAML 结构守卫与脚本级冒烟（见上表）。

## 回滚方式

- 逻辑回滚：`git revert <本步提交>`。workflow 回到逐条命令；`heavy-contract` 回到手写清单；`release-gate` 回到本地 lane 表；`workflow.json` evidence 回到命令清单。
- 部分回滚：只 revert `.github/workflows/*.yml` 即可保持图、CLI 与记号（不推送就不会触发 CI/heavy）；`tools/workflow.json` 的 `gates:` 记号依赖 `tools/check-invariants.mjs` 的校验，两者同批回滚。
- 无迁移、无持久化格式变化；`.dsh-cowork/gates/`、`coverage/` 均为 gitignored 运行时数据。

## 交付度量

### session:cost

快照时间：2026-12-03 18:49:23 -0800（命令在仓库根 `/Users/ray/Workspace/dsh-cowork` 运行，`node scripts/dev/session-cost.mjs --team v04-w3`，exitCode 0；同一团队仍有成员在跑，数值是快照不是终值）：

```
session=session-c7840059-5792-40b5-ae20-09bcfc527520 tokens=36164211 steps=153 avgContextTokens=236367 contextPressureTokens=357499
session=93cff780-2f60-4781-8a70-90872a9a11a0 tokens=11568494 steps=83 avgContextTokens=139379 contextPressureTokens=201513
session=85eb7f0a-b8b0-4926-87fe-ef441065532a tokens=10164790 steps=85 avgContextTokens=119586 contextPressureTokens=180608
session=ff14928f-c17a-4c7d-b880-3ce94fc69ea4 tokens=36870628 steps=155 avgContextTokens=237875 contextPressureTokens=364740
session=195fd58a-803f-4849-93a8-518376e19f1c tokens=3419869 steps=55 avgContextTokens=62179 contextPressureTokens=118697
session=b958f955-022b-4ae7-ad85-00424e355d6a tokens=5836451 steps=66 avgContextTokens=88431 contextPressureTokens=139758
session=5bb92a66-b912-4216-9eda-9059ee8ac59d tokens=1596743 steps=30 avgContextTokens=53225 contextPressureTokens=64572
session=2e498b45-1026-4206-bbd6-f9bfcb620e6f tokens=457456 steps=18 avgContextTokens=25414 contextPressureTokens=30858
session=97b64958-37c2-4049-a716-7d40a8256784 tokens=157326 steps=4 avgContextTokens=39332 contextPressureTokens=39825
session=4d71ddc8-6f61-40cb-a30c-f212eb7fd3b4 tokens=564075 steps=19 avgContextTokens=29688 contextPressureTokens=37444
session=4a279a89-d5a1-47f4-9326-b4bc50e85b9c tokens=802174 steps=24 avgContextTokens=33424 contextPressureTokens=42747
not-started visual-checker
not-started reviewer-2
not-started reviewer-delta-e5
total tokens=107602217 steps=692 avgContextTokens=155495 missing=0
```

### 其他度量

- 命令表去手抄：`heavy-contract` 的 9 行命令、`release-gate` 的 8 条阻塞通道、`docs/testing.md` 的命令表、`pre-push-checks` 的 lane 清单都改为从 graph/聚合派生；手工维护点从 4 处降为 0（文本里的解释性提及除外）。
- 检查重复运行：CI `unit` 仍跑静态组 + unit coverage（E4 的 `ci-unit` 聚合定义）；heavy 不再重复 `invariant-delta`（`pr-gate` 已在同一 head 跑过），也不再重跑 unit coverage（除非 CI 工件缺失/不一致）。
- 窗口实测耗时：heavy 聚合 130434ms，其中 `browser` 84915ms、`e2e` 32373ms、`build` 5875ms、`typecheck` 3944ms、`transcripts` 3587ms、`host-smoke` 3326ms、`layered` 347ms；unit 回退 30568ms。没有同环境的窗口前基线，不做同比结论。

## 遗留风险与未核实项

- **跨 run 工件下载未验证**：手动 dispatch 没有 `workflow_run`，`actions/download-artifact` 步骤 skipped，只验证了「缺失 → 本地 unit 回退」分支；`actions: read` 权限、工件内相对路径（`coverage/` 与 `.dsh-cowork/`）与 `find` 匹配在 self-hosted runner 上的表现仍未核实。R1 必须用 CI 触发（`workflow_run`）重跑，失败则回退下载步骤并保留本地 unit 回退。
- **trusted main 的 publisher 已实测不兼容**：`publish-heavy: command result names unknown command: e2e`（见上节）。main 的命令表仍是旧 9 项（`e2e-keyless`、`coverage-layered`、`invariant-delta` 等），与本分支 gate id 不一致；即使改名通过，旧表要求的 `invariant-delta`、`coverage-layered` 也没有对应结果。E5 合并后 R1 用 main 上的新 publisher 重新发布，才能得到 `heavy-result.json` 与通过状态的 `heavy-gate`。
- **coverage-gaps 与 e2e-bash 每次 fresh heavy 都失败**：聚合开始时它们与 `build` 并发启动，`e2e-bash` 没有 `lib/`，`coverage-gaps` 没有 `browser` lane 的 `coverage/browser.lcov`；`tools/gates/graph.mjs:204` 与 `tools/gates/graph.mjs:210` 没有 `after`/`needs`。两者是 `allowFailure` 观测项，不阻塞聚合，但长期红会掩盖真实回归。修复（例如把 `e2e-bash` 放到 `build` 后、`coverage-gaps` 放到 `browser` 后）留给 R1 在 `main` 上处理。另：旧 heavy 把 `coverage:gaps` 输出重定向到 `HEAVY_GAP_REPORT`，聚合后该文件不存在，`publish-heavy` 记为 `available:false`，Heavy Comment 的 gap 段消失；这一观测性损失与启动顺序缺陷同源。
- **merge-only layered 的绑定**：窗口里 `PASS layered 347ms` 只合并同 run 的 `browser` sidecar 与本地 unit lane，未重跑、未重建 `lib/`。但这次 unit 来自本地回退而非 CI 工件，`bindStandaloneLane` 对 CI 工件身份（head/base/diff/porcelain）的绑定仍未实测；`check-unit` 的 base/diff 校验只在 CI 触发路径执行。R1 需在 `unitCoverage.source=ci-run` 下复核。
- **`docs/testing.md` 预算**：1811 words（预算 1900），但 `gate: check` 的计数口径是空白分词；后续加段落时仍需复核。
- **负向控制的范围**：重命名 heavy gate 的负向控制验证的是契约测试（固定计划 gate id），不是 workflow 测试；workflow 测试只断言聚合调用与不再出现逐条命令。二者合起来覆盖计划要求，但没有「重命名后 workflow 测试也红」的机械证据。
- **heavy 少了 invariant-delta**：`MODES.heavy`（E4 定义、PLAN-V0.4 §4.1）不含 `invariant-delta`，派生的 heavy command 表因此不再要求它；`pr-gate` 在同一 head 上仍会跑。`heavy` 标签或 `workflow_dispatch` 触发的 heavy 没有独立 delta 证据，属图定义的既有取舍，E5 不擅自改图；若需要，应由后续步骤在图中加回。
- **CI unit job 的成本上升**：`ci-unit` 聚合按 E4 定义运行静态组 + unit coverage（`check`/`self-test`/`invariant-delta`/`typecheck`），比旧的单跑 `test:coverage` 重；这是计划 §4.1 的 `ci-unit` 定义，未在本次调整。同一 head 的 `unit` job 在 2026-12-04T02:40 成功，但耗时未采集。
