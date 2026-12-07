# E12 结果：复盘与失败分类

- 日期：2026-12-03
- 交接：[ENGINEERING_E12_HANDOFF.md](./ENGINEERING_E12_HANDOFF.md)
- 上级计划：[PLAN-V0.4](../PLAN.md) §7 E12
- 分支：`agent/eng-e12-postmortem`
- 基线：`main` `d09d3e2`（E15 / PR #120 合并后）

本文件只记录实际改动、实际命令与结果；规则以 [PLAN-V0.4](../PLAN.md)、[docs/AGENTS.md](../../../AGENTS.md) 与 [failure-triage](../../../../.agents/skills/failure-triage/SKILL.md) 为准。

## 实际改动

- `docs/postmortem/README.md`（新，kind=index）：触发条件（隐蔽、系统性、重新发现代价高）、与决策记录 / KNOWN_ISSUES / handoff 的分工表、新增记录的四步流程、空的记录索引表；链接 failure-triage 技能。
- `docs/postmortem/TEMPLATE.md`（新，kind=template）：Executive summary / Summary / Impact / Timeline / Root cause / Guardrails added / Lessons 七节，每节带可替换占位正文；另有 Date / Class / Status 三行元数据。
- `.agents/skills/failure-triage/SKILL.md`（新）：触发式 `description`；四节齐全。How 分四步：冻结证据（HEAD、run id、通道账本、首个稳定签名）→ 归入八类之一（宿主资源冲突、生命周期不完整、进程全局污染、负载敏感同步、平台/入口差异、产品并发缺陷、外部 provider 瞬时、runner 基础设施）→ 最小拓扑复现（单文件 → 并发 → 多进程 → 仓库门禁 → 独立 job）→ 决定修复、登记 KI 或写复盘；明确禁止把超时、信号、退出码与断言合并成一个推断结论。
- `tools/kinds.json`：现有 index assignment 的 patterns 追加 `docs/postmortem/README.md`；新增一条 template assignment（`docs/postmortem/TEMPLATE.md`，`skeletonCheck: postmortem-template`）。未改其他 assignment。
- `tools/publish.json`：新增 internal 条目 `docs/postmortem/*`，理由「复盘记录与模板是内部历史，不是用户指南」。
- `docs/AGENTS.md`：Document kinds 表追加 postmortem 索引链接；Directory layout 表追加 `docs/postmortem/` 行；同批压缩其余段落，词数 1849 → 1847（新增 17 词，压缩 19 词），预算 1850 未抬高。
- `tools/workflow.json`：`checks` 末尾追加 `postmortem-template`（required-sections，patterns `docs/postmortem/*.md`，exclude `docs/postmortem/README.md`，七个 section，`minBodyLines: 1`，why 说明用途）。未改既有检查、未动 `surfaces`。
- `tools/doc-gate-engine.mjs`：把 `ENGINEERING_SECTION_PROBES` 改名为 `REQUIRED_SECTION_PROBES`（现在同时服务 handoff/result 与复盘模板），新增 postmortem 探针：缺节的夹具必须红、七节完整的夹具必须绿。
- `docs/KNOWN_ISSUES.md`：只改 KI-79 行——按 failure-triage 八类给出「宿主资源冲突（主因）+ 负载敏感同步（机制）」分类、下一步测量动作（R1 录制时逐命令记录耗时与 `sysctl -n vm.loadavg`，先测再改超时）、收窄后的重估触发条件；未核实的 pack 耗时与本机负载已显式标注。其余 KI 行未动。
- `docs/plan/v0.4/handoff/ENGINEERING_E12_HANDOFF.md`、`docs/plan/v0.4/handoff/ENGINEERING_E12_RESULT.md`（新）；`docs/plan/README.md` 的 V0.4 表在 E15 行后追加 E12 行。

## 命令与结果

| 命令 | exitCode | 结果 |
|---|---|---|
| `npm run check` | 0 | 全部检查 PASS；新增 `postmortem-template` 出现在输出中，`kind-manifest`、`publish-manifest`、`docs-budget` 同时通过 |
| `npm run check:self-test` | 0 | `PASS required-sections-postmortem-template: missing section rejected; complete record accepted`；10 类检查、空语料与 46 个项目负控全部通过 |
| `COVERAGE_JOBS=6 npm run test:coverage` | 0 | 181 个测试文件、6 worker；owner map 100.00%（37,356/37,356），all-src 行覆盖 99.97% |
| `npm run invariant-delta -- --base d09d3e2` | 0 | `0 affected invariant(s), no loss of passing evidence`；13 个未变化的红色项仍为 report-only |
| 反例（临时副本删 `## Root cause` 后 `node tools/check-invariants.mjs`） | 1 | `FAIL postmortem-template` + `docs/postmortem/TEMPLATE.md: missing section '## Root cause'`；副本剩余 6 个 `##` 小节 |
| 反例对照（未修改的原树 `node tools/check-invariants.mjs`） | 0 | `check-invariants: ok` |
| `node scripts/dev/session-cost.mjs --team v04-w3` | 0 | 见 `## 交付度量` 的原始输出 |
| `git diff --check` | 0 | 无空白错误 |

反例的执行方式：`mktemp -d` 建临时目录，`rsync -a --exclude node_modules --exclude .git` 复制本 worktree，把原 `node_modules` 软链进去；用 node 删除 `TEMPLATE.md` 的 `## Root cause` 小节；在原树与副本分别运行 `node tools/check-invariants.mjs`，结果如上表。临时目录随后删除。

## 未运行项

- 降载期（PLAN-V0.4 §6.4）暂停集全部未运行：`fallow:audit`、`fallow-gate`、`fallow:health`、`evidence:record`、`test:coverage:layered`、`test:browser`、`test:e2e*`、`test:budget`、`verify:negative`、`reproduce`、`transcripts:check`、`typecheck`、`build`、host smoke、`verify:release`。本步没有改产品运行路径或任何暂停通道的 runner，因此没有触发 §6.4 的单通道例外。
- `skill-creator` 的触发评测与用例回路未运行：本会话没有子代理权限（delegation depth 0），且仓库对技能的门禁是 `npm run check`；`description` 的实际触发率未核实。

## 回滚方式

- 单个 commit，`git revert <sha>` 即可完整回滚：两个新目录（`docs/postmortem/`、`.agents/skills/failure-triage/`）随提交删除，`tools/kinds.json`、`tools/publish.json`、`docs/AGENTS.md`、`tools/workflow.json`、`tools/doc-gate-engine.mjs`、`docs/KNOWN_ISSUES.md` 与三份 handoff 登记在同一提交内，没有提交外的状态。
- 无依赖变更、无锁文件变更、无仓库设置变更；回滚不需要清理缓存或重新录制证据。

## 交付度量

- 完整录制：0 次。降载期不跑 `evidence:record`；本步没有产品通道需要录制。
- 轻量集：4/4 exitCode 0（见上表）；专项反例 1 红 1 绿，红例绑定具体缺失 section。
- 等待方式：无轮询；`test:coverage` 用后台 job 运行，其余命令串行前台执行。后台运行曾与一次文档编辑重叠，clean-check 在隔离副本里看到当时的断链并失败；断链已在同一提交内修正，上表是最终树上的重跑结果。
- 评审：由独立 reviewer 在 PR HEAD 出 `review-verdict:v2`；本记录不预写结论，轮次以 PR 为准。
- 可合并到合并时长：待队长推送与合并后补录。
- 与 §2.1 对比：本步目标是建立复盘与失败分类路径，不承诺耗时改善；交付成本按团队口径记录在下方。
- `session:cost --team v04-w3` 原始输出（快照 2026-12-03T20:01:42Z / 12:01:42-0800，可直接粘贴）：

```text
session=session-c7840059-5792-40b5-ae20-09bcfc527520 tokens=8867631 steps=63 avgContextTokens=140756 contextPressureTokens=229435
session=93cff780-2f60-4781-8a70-90872a9a11a0 tokens=6038253 steps=52 avgContextTokens=116120 contextPressureTokens=166001
session=85eb7f0a-b8b0-4926-87fe-ef441065532a tokens=3861055 steps=43 avgContextTokens=89792 contextPressureTokens=128518
session=ff14928f-c17a-4c7d-b880-3ce94fc69ea4 tokens=5890485 steps=46 avgContextTokens=128054 contextPressureTokens=194957
not-started verifier
not-started reviewer
not-started visual-checker
total tokens=24657424 steps=204 avgContextTokens=120870 missing=0
```

- 团队平均每步上下文 120,870，低于 §2.1 的 20 万目标；`missing=0`，verifier / reviewer / visual-checker 尚未启动（`not-started`），不计入合计。

## 遗留风险与未核实项

- `docs/README.md` 没有到 `docs/postmortem/README.md` 的路由行，`.agents/skills/README.md` 也没有 failure-triage 的索引行：两者都不在 E12 inScope，新家族目前只能从 `docs/AGENTS.md` 目录表或直接路径进入。建议下一个改这两个索引的步骤各追加一行；未核实是否有其他检查依赖它们。
- `tools/workflow.json` 的 glob 引擎（`tools/doc-gate-engine.mjs` 的 `globToRegex`）不支持 `[0-9]` 字符类，因此新检查用 `docs/postmortem/*.md` + exclude README，同时覆盖模板与未来的 `000N-*.md`；没有为字符类扩大引擎语义。
- 未创建真实复盘记录 000N。第一条记录加入 `docs/postmortem/` 时，必须在 `tools/kinds.json` 同步增加 `record` 登记（排除 README 与 TEMPLATE），否则 `kind-manifest` 会报该文件无 kind；README 已写明这一步。
- `docs/AGENTS.md` 只剩 3 词余量（1847/1850）；下一次在该文件新增内容仍需同批压缩，不能靠抬高预算。
- KI-79 的分类基于该行已有证据；pack 实际耗时与事发时的本机负载未测量，已在该行标「未核实」，下一步在 R1 录制窗口采集。
- `failure-triage` 的 `description` 触发率未做评测；仓库检查只证明它是触发式文本，不证明宿主的加载行为。
- E5 会在 `tools/workflow.json` 的 `surfaces[].evidence` 区段并行改动：本步只改 `checks`，合并时保留双方改动即可，但 rebase 后需要重跑 `npm run check` 与 `npm run check:self-test`。
