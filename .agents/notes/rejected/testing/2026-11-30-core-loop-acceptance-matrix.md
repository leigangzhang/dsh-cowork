# Rejected: 用一张可执行的核心闭环验收矩阵约束后续重构

Status: rejected
Date: 2026-11-30
Class: testing

## Problem

核心闭环是「需求 → 主题 → 隔离执行 → 评审 → 合并决定」。它的证据目前分散在三处，没有一张表能回答「这条闭环的每个分支在哪里被证明过」：

- keyless E2E（[tests/e2e/manifest.json](../../../../tests/e2e/manifest.json)）有 6 个场景：`master-chain`、`topic-panel`、`review-merge`、`review-revision`、`artifact-chain`、`artifact-recovery`。前四个覆盖闭环的主路径。
- 部分分支只有单元测试证据，没有真实宿主证据。例如命中已解决主题时返回 `resolvedMatch`（[tests/tools/route.test.mjs](../../../../tests/tools/route.test.mjs)），以及合并冲突保留现场（[tests/domains/isolation/work-item-merge.test.mjs](../../../../tests/domains/isolation/work-item-merge.test.mjs)）。
- 另一些分支没有任何证据：评审进行中宿主重启、收件箱重复投递后的去重（KI-23）、跨进程并发合并（KI-26）。

个人主页项目（`github_homepage`）上的真实使用基本符合预期，但留下了一些小问题和没有充分验证的环节。这些观察没有被整理成可复现的条目。

R2–R7 会改动存储、模块边界、评审和合并。没有一张按分支列出证据的矩阵，就无法判断某次重构是否破坏了闭环。

## Proposal

> 2026-11-30 补充：矩阵的存放形式以 [不变量验证框架](../../implemented/testing/2026-12-01-verification-contract.md) 为准。矩阵的每一行是 `tests/acceptance/invariants.json` 中某条不变量下的一项 `check`，不再单独建立 `core-loop-matrix.json`。下文的字段（`branch`、`evidence`、`level`、`source`）对应 `check` 的字段；`level` 只是该行证据强度的摘要，完整通道以 `check.lane` 为准，`none` 表示还没有任何 `lane` 的检查；守卫规则由框架提案统一规定。

1. **新增矩阵行**：每行一个闭环分支，作为 `tests/acceptance/invariants.json` 中对应不变量下的一项 `check`，字段包括：
   - `id`
   - `branch`：一句话描述
   - `evidence`：能证明它的测试，写成文件 + 用例名，或 E2E 场景 id
   - `level`：`unit` / `keyless-e2e` / `none`
   - `source`：`homepage` / `ki` / `plan`
2. **矩阵至少包含以下分支：**
   - 路由：命中已有主题、新建主题、唯一命中已解决主题、命中多个候选。
   - 评审：`pass`、`needs_revision`、`reject`。
   - 合并：干净合并、冲突保留现场、`main` 不被移动。
   - 收件箱：四类请求各一条。
   - 恢复：评审进行中宿主重启；收件箱已投递但 `deliveredAt` 未落盘后重启。
3. **补齐 keyless E2E 的缺口。** 新增三个场景：
   - `route-resolved-match`：唯一命中已解决主题时新建主题，并返回 `resolvedMatch`。
   - `merge-conflict`：冲突时保留 clone，报告冲突文件，`main` 不动；冲突后主题和工作项的状态以现有实现为准，并由场景断言固定下来。
   - `restart-recovery`：评审 pending 时重启宿主进程，重启后 verdict 仍能落盘，收件箱重放不丢失。
   
   测不了的分支在矩阵里标 `level: none`，并写明对应的 KI。
4. **把个人主页项目的观察写进矩阵。** 每条问题对应一行 `source: homepage`：能复现的补测试，不能复现的写明观察条件。
5. **加一个守卫**（放在 `tests/guards/` 下）：
   - 矩阵里每个 `evidence` 引用的测试文件和 E2E 场景 id 都必须存在。
   - 每个 `level: none` 的行都必须带 `ki` 字段。

## Alternatives considered

**只依赖现有 E2E manifest 的 `covers` 字段。** `covers` 按工具、路由、状态值计数，回答的是「这个工具被调用过」，而不是「这个分支被证明过」。例如 `review-status:reject` 已被覆盖，但「reject 后主题 blocked、收件箱出现 review-reject 条目」是否被断言，从 `covers` 看不出来。

**写一份 Markdown 清单。** 无法机械校验引用是否存在，测试改名后清单会悄悄失效，违反「一个事实一个归宿」。

**R1 直接写在宿主之外运行的场景驱动器。** 那需要先有 R3 的宿主无关核心。R1 先对现有实现建立证据基线，R3 再让同一张矩阵在没有宿主的环境里运行。

## Acceptance criteria

- [A1] `tests/acceptance/invariants.json` 中的 `checks` 包含 Proposal 第 2 点列出的全部分支，每项都有 `evidence` 或带 `ki` 的 `level: none` — `tests`
- [A2] 守卫测试拒绝引用了不存在的测试文件或场景 id 的检查，也拒绝缺少 `ki` 的 `level: none` 行，并有一个反例证明它会失败 — `tests`
- [A3] `route-resolved-match`、`merge-conflict`、`restart-recovery` 三个场景已登记进 manifest 和场景注册表，并在 `npm run test:e2e` 中通过 — `e2e`
- [A4] 个人主页项目的每条观察都在 `invariants.json` 中有一项 `source: homepage` 的 `check` — `tests`

## Risks

- `restart-recovery` 需要在 E2E 中重启宿主进程。R0 P6 已确认改动清单：`scripts/evidence/dsh-host-session.mjs`（保留 `tempRoot` 与已安装的插件，重新 spawn 并重新取 origin/cookie）、`tests/e2e/support/host-client.mjs`（重启后端口与 token 会变，客户端要重新绑定）、`tests/e2e/support/context.mjs`（暴露 `restartHost()`）、`scripts/evidence/e2e.mjs`（重启纳入场景失败与清理路径）。fixture 与临时 `DSH_HOME` 都保留，脚本化模型连接不需要重建；不需要重写 runner 的启动/停止约定。
- 只要场景依赖 keyless 脚本化模型，就仍然证明不了真实模型的路由质量（KI-36）。矩阵只记录确定性路径。
- 当矩阵行数超过 40 行，或 R3 让矩阵可以脱离宿主运行时，重新评估矩阵的形态。

## Delivery stages

1. 建矩阵和守卫，只引用现有证据，空缺标 `none`。
2. 写入个人主页项目的观察。
3. 补 `route-resolved-match` 和 `merge-conflict`。
4. 补 `restart-recovery`（按 R0 P6 的改动清单扩展 `tests/e2e/support/` 与 runner）。

## Why rejected

被 V0.3 取代。V1 把「系统对用户承诺了什么」登记成 `tests/acceptance/invariants.json` 的 `check`，V5 用核心产品旅程与 keyless E2E 覆盖本提案第 2 点的闭环分支；矩阵不再单独建文件，否则同一事实有两个归宿。第 5 点的守卫由 `tools/invariant-catalog.mjs` 的检查规则承担：`evidence` 引用的文件与用例必须存在，`level: none` 由 `state: missing` 加 `ki` 表达。第 3 点补齐的路由、合并冲突与重启恢复场景由 V5 的旅程场景承担。

裁决依据 V0.6 §1 第三问：与 V0.3 的不变量契约冲突。要让本提案重新成立，需要指出某个闭环分支既挂不到现有不变量、也没有任何旅程覆盖，并说明它为什么不能写成一条 `check`。
