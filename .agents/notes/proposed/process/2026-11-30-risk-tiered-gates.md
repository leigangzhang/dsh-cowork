# Proposal: E2E 证据与版本号解绑，heavy 门禁只覆盖宿主集成面

Status: proposed
Date: 2026-11-30
Class: process

## Problem

2026-11-04 到 11-30 的提交（含 merge commit，共 1015 次）中，`docs` 前缀占 291 次，`feat` 只有 98 次；97 次提交的说明提到 evidence 或录制。流程开销集中在两处：

- **E2E 证据与插件版本号绑定。** 证据文件路径是 `tests/e2e/evidence/<pluginVersion>.json`（[scripts/evidence/e2e.mjs](../../../../scripts/evidence/e2e.mjs)）。`npm run check` 要求 manifest 的 `pluginVersion` 与 `package.json` 一致，并且当前版本的证据文件存在（[docs/github-workflow.md](../../../../docs/github-workflow.md) §3.1）。所以只要升版本，就要在干净工作区重新录制一次：`0.2.0.json` 和 `0.2.1.json` 都是 17614 字节，v0.2.1 的发布分支上录了两次。
- **所有非文档 PR 都需要 heavy。** block mode 下，非 docs PR 的 `gate-artifact` 必须消费同一 head 的 `heavy-gate`（typecheck、build、host smoke、分层覆盖率、keyless E2E、host-bash）。heavy 跑在一台自托管的本机 runner 上。只改 `src/domains/` 纯函数的 PR，和改 `src/app/apply.ts` 宿主接线的 PR，要付出同样的等待；runner 一离线，所有非 docs PR 都会被阻塞（github-workflow.md §10）。

docs-only 已经只跑 `npm run check` 并豁免 heavy，所以不在本提案范围内。

## Proposal

1. **证据改为与内容绑定，不与版本号绑定。**
   - 证据文件改名为 `tests/e2e/evidence/current.json`，字段保留 `headSha`、`catalogSha256`、`testedHosts` 和场景结果，去掉 `pluginVersion`。
   - `npm run check` 改为校验：证据的 `headSha` 是当前 HEAD 的祖先，并且从证据 head 到当前 HEAD 之间，没有改动 E2E 相关路径（沿用现有 `changedPathsSinceEvidenceHead` 的路径集合）。`package.json` 只改 `version` 字段不算 E2E 相关改动。
   - 发布工作流（[.github/workflows/release.yml](../../../../.github/workflows/release.yml)）照常执行 `npm run check`，因此仍然要求证据是新鲜的。
2. **heavy 只对触及宿主集成面的 PR 必需。**
   - 由可信 classifier 计算一个新类别 `core-only`：改动只落在 `src/domains/**`、`src/store/**`、`tests/domains/**`、`tests/store/**`、`docs/**`、`README.md`、`.agents/**` 之内，并且不涉及 `package.json`、`package-lock.json`、`cordis.patch.yml`。
   - `core-only` PR 和 docs-only PR 一样豁免 heavy，但仍然要通过 `pr-gate`（包括 `npm run test:coverage` 的逐文件 100% 门禁）和独立审查。
   - 在 `main` 上新增 nightly heavy：失败时自动开 issue。发版前必须有一次针对发布 head 的 heavy。
3. **度量。** 在提案落地前后，各记录一次：一个 docs PR、一个 `core-only` PR、一个宿主接线 PR 从 push 到 `gate-artifact` 变绿的时长，写进实施记录。没有改善就回退第 2 点。

## Alternatives considered

**把 heavy 改为全部 nightly，PR 上不跑。** 宿主接线（apply、presets、panel 注册、client bundle）的问题只有真实宿主能发现，这类改动合并后才被 nightly 发现，修复成本更高。

**降低逐文件 100% 覆盖率门禁。** 覆盖率门禁跑在 GitHub runner 上，很快，并不是瓶颈。`core-only` 豁免 heavy，正是以覆盖率门禁和 R1 矩阵为前提；降低覆盖率会动摇这个前提。

**保留按版本命名的证据，但在发版脚本中自动重录。** 重录需要本机宿主和干净工作区，不能在 GitHub runner 上完成；自动化后仍然是一次完整 E2E，只是转移了等待。

## Acceptance criteria

- [A1] 只改 `package.json` 的 `version` 字段时，`npm run check` 不要求重新录制证据；改动 `tests/e2e/scenarios/**` 时仍然要求，并有反例测试证明 — `workflow`
- [A2] classifier 对只改 `src/domains/**` 的 diff 返回 `core-only`，对同时改 `src/domains/**` 和 `src/app/**` 的 diff 不返回 `core-only`；对空 diff 返回 false — `ci-workflow`
- [A3] `Policy V2` 在 block mode 下对 `core-only` PR 不要求 `heavy-gate`，对其他非 docs PR 仍然要求 — `ci-workflow`
- [A4] nightly heavy 工作流存在，失败时创建 issue；发布清单要求发布 head 有一次 heavy — `ci-workflow`
- [A5] 实施记录中有落地前后三类 PR 的计时对比 — `decisions`

## Risks

- **`core-only` 的路径集合定义过宽，会让宿主相关的回归漏过 PR 门禁**，例如 `src/store/` 改了磁盘格式，而面板读取路径在 `src/panel/`。门禁只在 nightly 时才会发现。缓解措施：store 的磁盘格式变化必须伴随 R1 矩阵中对应 E2E 的更新，这一改动会让 diff 落到 `tests/e2e/**`，从而离开 `core-only`。
- **nightly 失败需要有人跟进**，否则主分支上的红会长期累积。
- 连续两次出现 `core-only` PR 合并后 nightly 变红、根因又在宿主集成上时，重新评估路径集合。
