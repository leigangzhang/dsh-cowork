# V1 验证契约结果

- 日期：2026-12-01
- 决策记录：[2026-12-01-verification-contract](../../../../.agents/notes/implemented/testing/2026-12-01-verification-contract.md)
- 执行交接：[VERIFICATION_V1_HANDOFF.md](./VERIFICATION_V1_HANDOFF.md)
- 分支：`agent/verification-v1-contract`
- 基线：`main` `dd5eb4f`；V1 脚手架提交 `f92a661`
- 依赖：[PLAN-V0.3](../PLAN.md)

本文件只记录实际改动、实际运行的命令和结果，以及未运行项。契约内容以决策记录为准。

## 实际改动

### 契约数据

- `tests/acceptance/invariants.json`：升到 `formatVersion: 2`，14 个 ID 保持不变；每条补 `severity`、`owner`、`decisions`、`journeys`、`reach`、`reproductions`，`unverified` 行补 `nextAction`。
- 语义修正：`INV-SAFE-1` 从 `holds` 改为 `unverified`（`merge-cross-process` 仍是 `missing`，`nextAction` 指向 KI-26）；`INV-PERF-1` 的 owner 从 `KI` 改为 `V8`（KI-76 仍是来源）；`route-last-route-fallback` 与 `merge-main-refused` 从 `checks` 移入 `reproductions`；`failing-expected` 不再出现。
- 新增 `tests/acceptance/journeys.json`：8 条旅程（路由、主题、工作项/评审/合并、收件箱、面板、附件、宿主装配、存储），`paths` 覆盖当前 `src/**` 的全部产品源文件，与不变量双向引用。

### 守卫与命令

- 新增 `tools/invariant-catalog.mjs`：入口、不变量/状态/记录规则和编排；输入为已解析的目录、旅程、环境、manifest、决策记录、模板和源文件列表。
- 新增 `tools/invariant-checks.mjs`、`tools/invariant-journeys.mjs`、`tools/invariant-rules.mjs`：证据/检查、环境/旅程/覆盖、共享原语。拆分原因是规则总集超过单文件读取上限，且 `npm run fallow:health` 要求新函数低于已复核的复杂度基线。
- 新增 `tools/invariant-catalog-selftest.mjs`：一个绿色合成契约和每条规则一个反例。
- 新增 `tools/verify-invariants.mjs`：读仓库文件、调用纯规则、打印 `PASS`/`FAIL`/`NOTE legacy-evidence` 和退出码；`--self-test` 运行每条规则的合成反例。
- `package.json`：`check` 改为 `node tools/check-invariants.mjs && node tools/verify-invariants.mjs`；`check:self-test` 同样追加 `verify-invariants --self-test`。
- `scripts/evidence/clean-check.mjs`：干净副本现在同时运行两个约定脚本，否则 `check:clean` 的证据不覆盖新守卫。
- `tools/workflow.json`：`workflow` surface 登记六个新工具。
- `tests/guards/invariants.test.mjs`：改为测试纯函数，对真实目录跑绿灯，并逐一执行全部合成反例。

### 文档与决策

- `.agents/notes/proposed/TEMPLATE.md`、`.agents/notes/implemented/TEMPLATE.md`：在 `## Proposal` / `## Decision` 之后、`## Alternatives considered` 之前加入 `## Invariant impact`。
- V1 决策记录从 `proposed/testing/` 移到 `implemented/testing/`，按 implemented 骨架改写（`## Proposal` → `## Decision`，验收条目保留在 `## Testing`）。
- `docs/testing.md`：新增 Verification contract 一节，说明目录、旅程、`reach`、静态守卫和 V1 边界；在预算内压缩了旧段落，未提高 1900 词上限。
- `docs/plan/README.md`：登记 V1 结果与决策记录。
- `docs/plan/v0.3/handoff/VERIFICATION_V1_HANDOFF.md`：决策记录链接改为 implemented 路径。

### 范围增量（相对交接的 inScope）

以下增量不在交接 inScope 内，但被验收条目或门禁直接要求，单独列出：

- `package.json`：A4 要求 `npm run check` 运行新守卫，脚本入口在这里。
- `scripts/evidence/clean-check.mjs`：`check:clean` 的证据需要覆盖新守卫。
- `tools/invariant-catalog-selftest.mjs`、`tools/invariant-checks.mjs`、`tools/invariant-journeys.mjs`、`tools/invariant-rules.mjs`：新增文件，分别承接合成反例和拆分后的规则模块；不拆会同时超过单文件读取上限与 fallow 复杂度基线。
- `docs/plan/v0.3/handoff/VERIFICATION_V1_HANDOFF.md`：决策记录移动后，旧链接会变成坏链。
- `tests/e2e/evidence/0.2.1.json`：`tests/**` 与 `tools/**` 改动使旧 keyless 证据过期，必须在同一 PR 重录；只重录，不新增场景。

另外，分支基线之上的脚手架提交 `f92a661` 改了 10 个路径（根 `AGENTS.md` +1 行、`docs/plan/v0.3/PLAN.md` +463 行，以及 `docs/` 索引、`tools/kinds.json`、`tools/publish.json`、`docs/plan/` 与 V1 提案）。那是 V1 的前置文档提交，不是本次实现的增量；完整路径以 `npm run change-scope -- --base dd5eb4f` 为准。

## 检查证据

在代码 HEAD `dfd5e90`（`tests/e2e/evidence/0.2.1.json` 记录的就是这个提交）上运行：

| 命令 | exitCode | 结果 |
|---|---|---|
| `npm run check` | 0 | 全部文档规则、`project-rules`、`e2e-catalog`、`coverage-contract`、`invariant-catalog` 通过；打印 4 条 legacy 迁移项 |
| `npm run check:self-test` | 0 | 10 类文档检查反例、`project-rules` 45 条、`invariant-rules` 68 条合成反例 |
| `npm test` | 0 | 1903 tests，0 fail |
| `npm run test:coverage` | 0 | 102 个 owner 映射文件行覆盖 100%（37356/37356）；报告 `coverage/unit.lcov` |
| `npm run check:clean` | 0 | 625 个文件，无 `.dsh-cowork/`、`lib/`；两个约定脚本都在干净副本中运行 |
| `npm run test:e2e -- --record` | 0 | 6 个 keyless 场景、153 checks、plugin 0.2.1 / DSH 0.2.1-rc.2；写入 `tests/e2e/evidence/0.2.1.json` |
| `npm run fallow:health` | 0 | 0 个新增复杂度发现（基线 154 条不变） |
| `npm run fallow:audit -- --base dd5eb4f` | 0 | `0 introduced, 0 worsened complexity findings`；dead code 0 introduced |
| `npm run change-scope -- --base dd5eb4f` | 0 | 脚手架提交 + V1 实现 + 重录证据 + 文档；没有 `src/**`，没有 staged/untracked |

证据文件记录的 `artifact.head` 是 `dfd5e90511ba9a679a4a3a1647f1f69678fb07fb`，`dirty: false`，`tarballSha256` 为 `aef02e4fcd3ee0aeef7f9c439b0ed49fc4556e89b2e5ea8cbcaafe891c91f4de`。之后只有 `tests/e2e/evidence/` 与 `docs/` 改动，属于证据中性路径。

## 未运行项

- `npm run typecheck`、`npm run build`、`npm run test:host-smoke`：本 PR 不改 `src/**`、构建配置或打包产物；`package.json` 只改 `scripts`。PR 的 heavy lane 仍会运行它们。
- `npm run test:browser`、`npm run test:coverage:layered`：没有 `src/client/**` 或浏览器 lane 改动。
- `npm run test:e2e:live`、`npm run test:budget`：属于 V8，本地无 live key 与预算 runner。
- `npm run test:e2e` 只重录了 keyless release 证据；没有新增或修改任何场景。
- V3 起的精确证据引用、negative control 执行、release gate：不在 V1 范围。

## legacy 证据引用清单

V1 保留、V3 前必须清零的场景级引用（`verify-invariants` 每次运行都会打印）：

- `e2e:master-chain`（`INV-ROUTE-1/route-new-e2e`）
- `e2e:review-merge`（`INV-FLOW-1/review-pass`）
- `e2e:review-revision`（`INV-FLOW-2/review-needs-revision`、`review-reject`）
- `e2e:topic-panel`（`INV-UI-1/inbox-four-kinds`）

没有新增 legacy 引用；迁移清单由守卫输出，不需要在目录里另存一份。

## 对 V2–V9 的影响

- V2：`environments.json` 仍是 `formatVersion: 1`；V2 升级它并给 E2E 场景加 `env` 声明时，`verify-invariants` 的环境规则已经就位。
- V3：`reproductions`、`negativeControl` 形状和 legacy 清单已存在；V3 需要把 legacy 引用改成 `<scenario>#<check>` 并执行负向控制，然后让 `verify-invariants` 重算 `violated`。
- V4–V8：`reach` 已记录每条承诺需要的通道；V4/V7/V8 据此补 seam、browser、live、budget 检查，不需要改目录形状。
- V9：severity、owner、决策记录影响字段已可被 release gate 读取；`holds` 的机械一致性规则可直接复用。

## 回滚

- 本 PR 是单个工作流分支，可直接 revert 合并提交；没有数据迁移。
- 契约 schema 有 `formatVersion: 2`；回到 v1 需要同时还原 `tests/acceptance/invariants.json`、`journeys.json` 和两个 `tools/*.mjs`。
- 重录的 `tests/e2e/evidence/0.2.1.json` 可随 revert 一并回到旧 HEAD 的证据；旧的 `.dsh-cowork/e2e/` 运行数据是 gitignored，不需要清理。
