# V2 真实环境与可重启宿主交接

- 日期：2026-12-01
- 上级计划：[PLAN-V0.3](../PLAN.md)
- 决策记录：[2026-12-01-real-environments-and-restart](../../../../.agents/notes/implemented/testing/2026-12-01-real-environments-and-restart.md)
- 上一阶段：[V1 结果](./VERIFICATION_V1_RESULT.md) · [V1 决策](../../../../.agents/notes/implemented/testing/2026-12-01-verification-contract.md)
- 分支：`agent/verification-v2-environment`
- 基线：`main` `3821f6a`（PR #104 合并后）
- 产出：V2 代码与文档改动、`docs/plan/v0.3/handoff/VERIFICATION_V2_RESULT.md`、迁移到 `implemented/testing/` 的 V2 决策记录

本文件只拥有 V2 的执行顺序、文件边界、停点和检查；承诺与验收以[决策记录](../../../../.agents/notes/implemented/testing/2026-12-01-real-environments-and-restart.md)为准，程序目标以 [PLAN-V0.3](../PLAN.md) V2 为准。

## 开始前

1. 确认当前分支是 `agent/verification-v2-environment`，工作区干净；如果不在该分支，从 `main` 最新的 V1 合并提交创建工作分支，不要回到旧分支重做。
2. 阅读 [PLAN-V0.3](../PLAN.md) V2、[V2 决策](../../../../.agents/notes/implemented/testing/2026-12-01-real-environments-and-restart.md)、[V1 结果](./VERIFICATION_V1_RESULT.md)、[V1 决策](../../../../.agents/notes/implemented/testing/2026-12-01-verification-contract.md)、[当前环境登记](../../../../tests/acceptance/environments.json)、[fixture](../../../../tests/e2e/support/fixture.mjs)、[manifest](../../../../tests/e2e/manifest.json)、[E2E runner](../../../../scripts/evidence/e2e.mjs)、[宿主生命周期](../../../../scripts/evidence/dsh-host-session.mjs)、[heavy lane](../../../../.github/workflows/heavy.yml)、[testing.md](../../../testing.md)、[KNOWN_ISSUES.md](../../../KNOWN_ISSUES.md)。
3. 运行 `npm run change-scope -- --base <verified-base>`，确认脚手架提交只在文档、决策记录和索引内。
4. 本步骤不修改 `src/**` 产品行为；发现必须改产品代码才能完成某项检查时，停下并记录 reproduction 或 KI，不要顺手修复。
5. 本步骤会新增 keyless 场景并改变 `tests/e2e` 目录哈希，最终必须重录 `tests/e2e/evidence/0.2.1.json`。

## 冻结的边界

### inScope

- `tests/acceptance/environments.json`
- `tests/acceptance/invariants.json`（只为 `merge-on-main` 增加 reproduction 行）
- `tests/acceptance/journeys.json`（仅当 `requiredEnvs` 需要随环境登记调整；默认不改）
- `tools/invariant-journeys.mjs`
- `tools/invariant-catalog.mjs`
- `tools/invariant-catalog-selftest.mjs`
- `tools/invariant-rules.mjs`
- `tools/verify-invariants.mjs`（只在读取/传给规则的环境形状变化时）
- `tests/guards/invariants.test.mjs`
- `tools/e2e-coverage.mjs`
- `tools/check-invariants.mjs`
- `tests/e2e/support/fixture.mjs`
- `tests/e2e/support/host-client.mjs`
- `tests/e2e/support/context.mjs`
- `tests/e2e/manifest.json`
- `tests/e2e/scenarios/index.mjs`
- 新增 `tests/e2e/scenarios/host-restart.mjs`
- 新增 `tests/e2e/scenarios/merge-on-main.mjs`
- `scripts/evidence/dsh-host-session.mjs`
- `scripts/evidence/e2e.mjs`
- `.github/workflows/heavy.yml`
- `tests/e2e/evidence/0.2.1.json`（最终 HEAD 重录）
- `docs/testing.md`
- `docs/plan/v0.3/handoff/VERIFICATION_V2_RESULT.md`
- `docs/plan/README.md`
- `docs/README.md`
- `.agents/notes/implemented/testing/2026-12-01-real-environments-and-restart.md`（由提案改写后移入）

### outOfScope

- 所有 `src/**` 产品行为，包括 R9 的 main 合并修复。
- V3 的精确证据引用、negative control 执行、release evidence；V4 的 seam/transcript；V5 的核心旅程；V6 的完整恢复/并发矩阵（V2 只提供最小重启能力）；V7 的浏览器命名 ledger；V8 的 live 评测与 budget runner；V9 的 release gate。
- `tests/browser/scenarios.mjs` 的场景环境声明：V7 才有声明式 browser 场景列表，V2 只登记 `browser` 环境。
- 旧 F/R1 提案、draft 或分支的合并。

## 执行顺序

### 1. 环境登记与契约守卫

1. 把 `environments.json` 升为 `formatVersion: 2`，按提案第 1 节登记 8 个环境；`e2e-work` 标 `variant` 并写明 R9 前的理由，`unit-integration`/`unit-store` 标 `test-only`，`browser`/`live`/`budget` 标 `default`。
2. 更新 `tools/invariant-journeys.mjs` 的环境规则：v2 形状、`fidelity`、非 default 的 `reason`、`fixture` 存在或 `null`+说明。
3. 更新 `tools/invariant-catalog.mjs` 的 `holds` 规则：至少一条 default fidelity 环境的 passing 检查；把 default fidelity 的 env id 集合传给检查层，不再硬编码 `env === 'default'`。
4. 更新 `tools/invariant-catalog-selftest.mjs` 的合成环境夹具与反例；`tests/guards/invariants.test.mjs` 同步。
5. 更新 `docs/testing.md` 的环境段落（V2 完成时一起做）。

### 2. fixture 工厂与场景环境

1. 重写 `tests/e2e/support/fixture.mjs`：五个命名工厂，默认保持 `main`；公共清理保留重试。
2. `tests/e2e/manifest.json` 每个场景加 `env`；按提案第 4 节分配场景环境；新增 `host-restart` 与 `merge-on-main` 两个 keyless 场景。
3. `scripts/evidence/e2e.mjs` 在启动宿主前校验：`env` 已登记；按 `env` 选择 fixture 工厂；场景不能自行切换环境；未知 `env` 失败时给出可定位信息。
4. `tools/e2e-coverage.mjs` 校验 manifest 的 `env` 与登记表一致；`tools/check-invariants.mjs` 接入并在 `check:self-test` 加未登记 `env` 的反例。
5. `tests/e2e/scenarios/index.mjs` 登记两个新场景。

### 3. 宿主重启

1. `scripts/evidence/dsh-host-session.mjs`：最终 `stop()` 仍删除临时树；新增重启入口，停止子进程但复用 `DSH_HOME`、profile、已安装包和 `tempRoot`，在同一目录重新启动并重新打印 URL。
2. `tests/e2e/support/host-client.mjs`：确认客户端绑定当前 host 对象；重启后必须新建客户端，旧 cookie/origin 不得复用。
3. `tests/e2e/support/context.mjs`：新增 `restartHost()`，返回新客户端并更新 scenario context 的 host 引用。
4. `scripts/evidence/e2e.mjs` 的 `finally` 只做一次最终 `stop()`；重启失败也清理临时树并保留重启前后日志尾部。
5. `tests/e2e/scenarios/host-restart.mjs`：建项目与主题 → 停止宿主（保留目录）→ 同目录重启 → 重新认证 → 断言主题、收件箱或面板状态仍在；断言新 origin 与旧 origin 不同。

### 4. merge-on-main、strict 与证据

1. `tests/e2e/scenarios/merge-on-main.mjs`：在 `default` 环境创建主题分支与工作项，尝试合并进 `main`，断言合并被拒绝且 `main` 不变；这是当前行为的 reproduction，不是 passing 承诺。
2. `tests/acceptance/invariants.json`：在 `INV-FLOW-1` 的 `reproductions` 增加 `merge-on-main`，evidence 用 `e2e:merge-on-main#<check 名称>`（V3 再校验 check 名的精确绑定），描述写明 R9 交付后转为 passing 检查的退出条件。
3. `.github/workflows/heavy.yml`：keyless E2E 步骤设置 `DSH_E2E_STRICT=1`；browser/layered 阻塞路径显式设置 `DSH_BROWSER_STRICT=1` 或在步骤注释中指向 `coverage-layered.mjs` 的内部设置，并保持 standalone 的 strict 语义。
4. 在最终代码 HEAD 上运行 `npm run test:e2e -- --record` 重录证据；只重录，不新增无关场景。

### 5. 收口

1. 运行「检查」中的全部命令并记录 exitCode。
2. 写 `docs/plan/v0.3/handoff/VERIFICATION_V2_RESULT.md`：实际改动、命令与结果、未运行项、环境/场景分配、restart 证据、legacy 变化、对 V3–V9 的影响、回滚方式、范围增量。
3. 在 `docs/plan/README.md` 登记 V2 交接与结果；更新 `docs/README.md` 的 V0.3 入口。
4. 把 V2 提案移入 `implemented/testing/` 并按 implemented 骨架改写（`## Proposal` → `## Decision`，验收条目保留在 `## Testing`）。
5. 由独立 reviewer 在最终 HEAD 评审；本步骤触碰 `tests/e2e/**`、`scripts/**`、`.github/**`、`tools/**`，按高敏感规则处理：完成检查后停下等待用户批准，不自动合并。

## 验收映射

- 提案 A1/A2/A3：环境 v2、守卫规则、自测反例。
- 提案 A4/A5/A6：fixture 工厂、manifest `env`、runner 前置校验、场景分配。
- 提案 A7：同 `DSH_HOME` 重启、重新认证、状态持久、最终清理。
- 提案 A8：`merge-on-main` default 场景与 reproduction。
- 提案 A9：heavy strict 前置检查。
- 提案 A10：测试、覆盖率、check、self-test 通过、证据重录、无 `src/` 改动。

## 检查

至少运行并记录：

```sh
npm run change-scope -- --base <verified-base>
npm run check
npm run check:self-test
npm test
npm run test:coverage
npm run check:clean
npm run test:e2e
npm run test:e2e -- --record
npm run fallow:health
npm run fallow:audit -- --base <verified-base>
```

本步骤改到 `scripts/**`、`tests/e2e/**` 与 CI workflow，PR 的 heavy lane 还会运行 typecheck、build、host smoke、browser + layered coverage 与 host-bash；本地不重复这些需要 DSH/Chromium 的步骤，在结果文档写明未运行项。不得用跳过、放宽或删除检查来过关。

## 停点

- 默认 main-only 使某个既有场景必须改产品行为才能通过：停下，把该项登记为 reproduction/KI，不把场景切回变体来掩盖。
- 重启需要修改 `src/**`（例如宿主不重新签发 cookie）：停下汇报，V2 不扩大产品面。
- `merge-on-main` 的实际行为与现状不符（例如合并成功）：停下核对 `INV-FLOW-1` 与 R9 的前提，不伪造 reproduction。
- strict 路径暴露阻塞 lane 缺少 `dsh`/Chromium：如实记录为 blocked，不把 skip 当绿。
- 证据重录无法完成：停下汇报，交付文档写明证据未绑定当前 HEAD。
- 门禁在如实证据下无法通过，或需要改动 `src/` 才能过：停下汇报，不绕过。

## 交付

1. 结果文档与决策记录迁移，按 V1 的同一流程。
2. 独立 reviewer 在最终 HEAD 评审；实现者不自行终审。
3. PR 描述按 [pr-description](../../../../.agents/skills/pr-description/SKILL.md) 写清环境/场景变化、restart 证据、strict 证据和未运行项。
4. V2 属高敏感步骤：检查全绿后停下等待用户批准，不自动合并。
