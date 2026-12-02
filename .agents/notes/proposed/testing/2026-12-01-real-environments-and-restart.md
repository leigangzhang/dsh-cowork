# Proposal: 真实默认环境与可重启宿主

Status: proposed
Date: 2026-12-01
Class: testing

## Problem

V1 把验证契约变成了可执行数据，但执行环境仍然不真实，契约里大量检查还不能诚实地支撑 `holds`：

- **默认 E2E 环境偏离真实首次使用。** [fixture.mjs](../../../../tests/e2e/support/fixture.mjs) 在创建 `main` 和第一个提交后固定检出 `e2e-work`；真实仓库停在 `main`，所以 `review-merge` 场景常年是绿的，而用户在 main 上根本走不通合并（L2）。V1 已把这个矛盾登记为 `INV-SAFE-1` 的变体证据，但没有环境可以让它暴露。
- **没有可重启的宿主。** `startDshHost` 的 `stop()` 会删除整个临时树，`tests/e2e/support/host-client.mjs` 在创建时固定 origin 和 cookie。KI-74/KI-75 的「评审 pending 时宿主重启」路径没有任何可执行证据，V6 也无法在此基础上继续。
- **场景没有声明所属环境。** `tests/e2e/manifest.json` 只有 `mode`，没有 `env`；E2E、browser、live、budget 场景无法被环境规则约束，变体环境可以继续支撑 `holds`。`tests/acceptance/environments.json` 还是 v1，只有 `id`/`description`/`reason`/`sources`，无法表达 `fidelity` 和创建入口。
- **缺少 default 环境下的 merge-on-main 证据。** `INV-FLOW-1` 的 `merge-on-main` 仍是 `missing`；现有 green 的合并路径来自变体环境，产品拒绝合并进 main 的现状只写在说明里。
- **缺 dsh/Chromium 时 skip 仍可能被当成绿。** heavy 的 keyless E2E 步骤没有设置 `DSH_E2E_STRICT=1`；browser 步骤依赖 `test:coverage:layered` 内部设置，但 standalone 与 CI 的阻塞语义没有统一命名。

结论：V1 的契约需要一个真实默认环境、显式变体、重启能力和 strict 前置检查，才能让 V2–V9 的证据落在正确环境里。

## Proposal

V2 只改验证环境与宿主 harness，不改产品行为，也不实现 V3 的精确证据生命周期。

### 1. 环境登记 v2

把 [tests/acceptance/environments.json](../../../../tests/acceptance/environments.json) 升为 `formatVersion: 2`，每条环境包含：

- `id`
- `fidelity`：`default | variant | test-only`
- `description`
- `reason`：`fidelity` 不是 `default` 时必填
- `fixture`：创建该环境的入口路径（可带 `#export`）；暂时没有可执行入口时为 `null`，并在 `reason` 说明由哪一步补齐

登记的环境：

- `default`：只有 `main` 分支、主仓库检出 `main`；真实首次使用。
- `default-uninitialized`：尚未 `git init` 的空目录；同样是真实首次使用，`fidelity: default`。
- `e2e-work`：`variant`，仅保留给 `review-merge`，理由写明 R9 之前合并目标必须是非 protected 分支。
- `unit-integration`：`test-only`，合并单测的临时仓库。
- `unit-store`：`test-only`，单元测试自建项目目录。
- `browser`：`fidelity: default`，真实宿主 + Chromium；V7 前只登记，不作为场景证据。
- `live`：`fidelity: default`，真实宿主 + 真实模型 provider；live 场景使用。
- `budget`：`fidelity: default`，真实宿主上的计时环境；`fixture: null`，V8 补齐预算 runner。

### 2. 环境规则接入契约守卫

[tools/invariant-journeys.mjs](../../../../tools/invariant-journeys.mjs) 与 [tools/invariant-catalog.mjs](../../../../tools/invariant-catalog.mjs) 的规则改为：

- 环境必须是 v2 形状；`fidelity` 合法；非 `default` 必须有 `reason`；`fixture` 是存在文件或 `null`+`reason`。
- `checks[].env`、`journeys[].requiredEnvs` 仍必须引用已登记环境。
- `holds` 除了要求每条检查 `passing`、无 reproduction，还必须至少有**一条 default fidelity 环境**的 `passing` 检查；只靠变体或 test-only 环境不能支撑 `holds`。
- `npm run check:self-test` 为每条新规则提供合成反例；[tests/guards/invariants.test.mjs](../../../../tests/guards/invariants.test.mjs) 的合成环境夹具升到 v2。

### 3. fixture 工厂

重写 [tests/e2e/support/fixture.mjs](../../../../tests/e2e/support/fixture.mjs) 为按环境命名的工厂：

- `createDefaultFixture`：`main` + 第一个提交，保持检出 `main`。
- `createUninitializedFixture`：空目录，不执行 `git init`。
- `createDirtyFixture`：main 上留一个未提交改动。
- `createConflictFixture`：main 与主题分支修改同一个文件，形成可复现冲突。
- `createWorkBranchFixture`：当前行为（`main` 后检出 `e2e-work`），只供 `review-merge`。
- 所有工厂共用 `removeFixture` 的重试清理；默认路径不再检出 `e2e-work`。

### 4. 场景环境声明

- [tests/e2e/manifest.json](../../../../tests/e2e/manifest.json) 每个场景新增 `env`，必须是已登记环境 id。
- E2E runner 在启动宿主之前校验：未登记 `env` 直接失败；fixture 由 `env` 选择，场景代码不能自行切换环境来隐藏默认环境失败。
- 场景分配：`master-chain`、`topic-panel`、`review-revision`、`artifact-chain`、`artifact-recovery`、`host-restart`、`merge-on-main`、`topic-bash` → `default`；`review-merge` → `e2e-work`；`live-master-chain`、`live-artifact-chain` → `live`。
- 新增 keyless 场景：
  - `host-restart`：建项目与主题后停止宿主、保留 `DSH_HOME`，在同一目录重启并重新认证，断言主题与面板状态仍在。
  - `merge-on-main`：在 `default` 环境尝试把主题分支合并进 `main`，断言当前被拒绝且 `main` 不变；这是 reproduction，不是 passing 承诺。
- [tools/e2e-coverage.mjs](../../../../tools/e2e-coverage.mjs) 校验 manifest 的 `env` 与登记表一致；`tools/check-invariants.mjs` 接入该规则并给出未登记 `env` 的反例。

### 5. 宿主重启

- [scripts/evidence/dsh-host-session.mjs](../../../../scripts/evidence/dsh-host-session.mjs)：`stop()` 保留「删除临时树」的最终语义；新增 `restart()` / `startDshHost({ reuse })`，停止子进程但复用 `DSH_HOME`、profile 与已安装包，在同一 `tempRoot` 内重新启动。
- [tests/e2e/support/host-client.mjs](../../../../tests/e2e/support/host-client.mjs)：客户端按「当前 host 对象」取 origin/cookie，重启后必须新建客户端，不复用旧 cookie。
- [tests/e2e/support/context.mjs](../../../../tests/e2e/support/context.mjs)：新增 `restartHost()`，返回新客户端并重建 scenario context 可见的 host 引用。
- runner 的 `finally` 仍只调用一次最终 `stop()`，重启失败或场景中断也清理临时树；日志尾部保留重启前后的输出。

### 6. strict 前置检查

- [.github/workflows/heavy.yml](../../../../.github/workflows/heavy.yml) 的 keyless E2E 步骤设置 `DSH_E2E_STRICT=1`；
- browser/layered 路径显式设置 `DSH_BROWSER_STRICT=1`（目前由 `scripts/evidence/coverage-layered.mjs` 内部设置，保留并补 standalone 说明）；
- 缺 `dsh`/Chromium 时阻塞通道失败，不再 skip 算绿；observational 的 host-bash 保持显式命名 skip。

### 7. 非目标

- 不改 `src/**` 产品行为；不实现 R9 的 merge-to-main 产品修复。
- 不实现 V3 的精确证据引用、negative control 执行、release gate。
- 不重写 browser 场景为命名 ledger（V7）、不实现 live 评测与 budget runner（V8）、不做完整恢复/并发旅程（V6）。
- browser/budget 场景在 V7/V8 之前没有声明式场景列表，因此 V2 只登记环境，不为尚不存在的场景伪造 `env`。

## Invariant impact

不新增、放宽或删除任何产品承诺，`statement` 全部不变。变化的是证据与环境：

- `INV-FLOW-1`：新增 `merge-on-main` 的 default 环境 reproduction，继续 `violated`；`merge-main-refused` 保留为单元 reproduction。R9 落地后把 reproduction 改为 passing 检查。
- `INV-SAFE-1`：保持 `unverified`；V2 不改变它的 next action。
- 其余不变量的 `checks[].env` 引用保持不变；`holds` 规则加强为「必须有 default fidelity 的 passing 检查」，这是对现有承诺证据的要求，不是新承诺。
- 当前没有 `holds` 不变量，因此本次规则加强不改动任何现有状态；它是为 V3–V9 的 `holds` 判定提前立好边界。

## Alternatives considered

**保留 `e2e-work` 作为默认 fixture，只加注释说明。** 这正是 L2 的成因：green 的合并路径来自一个真实仓库不会出现的分支，而真实 main 上的合并依旧不可用。注释不会让错误暴露，V2 必须先让默认环境真实。

**由产品代码自己实现宿主重启。** 重启是证据 harness 的能力，不是插件对用户承诺的行为；把临时 `DSH_HOME`、profile 和端口管理塞进 `src/` 会把测试基础设施带进产品面。V2 在 `scripts/evidence/` 与 `tests/e2e/support/` 内解决。

**用容器或 testcontainers 提供环境。** 本机目标就是真实 DSH 宿主与本机 Chromium；引入容器只增加依赖和启动成本，不能更真实。缺失运行时用 strict 失败表达，不用容器伪装。

**只给 keyless 场景加 `env`。** live、host-bash 和未来的 browser/budget 会继续处于未分类状态，之后每个步骤都要补一次声明；V2 一次把所有声明式场景纳入同一登记表，成本更低。

**等 V6 再一起做重启。** V6 的恢复/并发旅程需要重启能力，但 V6 依赖 V2–V4；没有 V2 的通用 restart，V6 会先造一套一次性 harness，重复实现。V2 提供最小的「同 DSH_HOME 重启 + 重新认证」能力，V6 在此之上写恢复矩阵。

## Acceptance criteria

- [A1] `environments.json` 为 formatVersion 2；登记 default、default-uninitialized、e2e-work、unit-integration、unit-store、browser、live、budget；每条有 `fidelity`，非 default 有 `reason`，`fixture` 存在或为 `null` 且有说明 — `tests`
- [A2] 守卫拒绝坏 `fidelity`、缺 `reason` 的 variant、坏 `fixture`、未登记 env；`npm run check:self-test` 覆盖这些反例 — `workflow`
- [A3] `holds` 必须有一条 default fidelity 环境的 passing 检查；只有变体环境时守卫变红，并在 `check:self-test` 有反例 — `workflow`
- [A4] fixture 工厂提供 default（main-only）、default-uninitialized、dirty、conflict、e2e-work 五种入口；默认入口保持检出 `main` — `e2e`
- [A5] manifest 每个场景声明 `env`；runner 在启动宿主前拒绝未登记 env；fixture 由 `env` 选择，场景不能自行切换 — `e2e`
- [A6] keyless 场景除 `review-merge`（显式 `e2e-work`）外都在 default 运行；live 场景声明 `live`；`topic-bash` 声明 `default` — `e2e`
- [A7] 同一 `DSH_HOME` 的宿主重启能重新取得 origin/cookie，并看到重启前的主题与面板状态；最终清理仍删除临时树 — `e2e`
- [A8] `default` 环境存在 `merge-on-main` 场景，断言合并被拒绝且 main 不变，并在目录中登记为 reproduction 而不是 passing — `tests`
- [A9] heavy 的 keyless E2E 设置 `DSH_E2E_STRICT=1`；browser/layered 阻塞路径设置 `DSH_BROWSER_STRICT=1`；缺运行时不被当成绿 — `ci-workflow`
- [A10] `npm test`、`npm run test:coverage`、`npm run check`、`npm run check:self-test` 通过；`npm run test:e2e -- --record` 在最终 HEAD 重录；没有 `src/**` 行为改动 — `tests`

## Risks

- **重启引入 flake。** 端口、cookie、落盘时机都可能是竞态。要求：只等待打印的 URL、健康检查或可观察状态，不用固定 sleep；失败输出保留重启前后日志；同一场景不重试掩盖。
- **默认 main-only 会暴露既有场景对 `e2e-work` 的隐含依赖。** 这是 V2 的目的。确实需要非 main 的场景只能显式登记 `e2e-work` 并在 manifest 写明理由；出现第二个依赖时先评审环境划分，不批量切变体。
- **环境规则加强可能让未来 `holds` 更难。** 这是 G2 的意图：只靠变体环境不能证明承诺。若某项承诺在 default 无法执行，应先补 default 检查或明确登记 `blocked`，不能回退规则。
- **`merge-on-main` 的 reproduction 会随 R9 失效。** 退出条件写在 reproduction 描述里：R9 交付后改为 passing 检查并删除 reproduction；在此之前不得把它算作通过。
- **证据重录成本。** 新增 keyless 场景改变 catalog 哈希，必须在最终 HEAD 重录 0.2.1 证据；重录失败时按 V1 的做法报告，不跳过。
- **strict 暴露既有 skip。** host-bash 依赖 bash sandbox，属于 observational；阻塞的 keyless E2E 与 browser 必须真跑，缺失时失败并记录原因。

## Delivery stages

1. **环境登记与契约守卫**：environments v2、守卫规则、自测反例、journey/check 引用核对。
2. **fixture 与场景环境**：fixture 工厂、manifest `env`、runner 前置校验、场景分配。
3. **宿主重启**：`dsh-host-session` 重启、host-client 重建、context `restartHost()`、`host-restart` 场景。
4. **merge-on-main、strict 与证据**：default 场景与 reproduction、heavy strict、keyless 证据重录。
5. **收口**：结果文档、决策记录移入 implemented、独立评审；高敏感步骤在合并前等待用户批准。
