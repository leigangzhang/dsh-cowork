# Decision: 真实默认环境与可重启宿主

Status: implemented
Date: 2026-12-01
Class: testing

## Problem

V1 把验证契约变成了可执行数据，但执行环境仍然不真实，契约里大量检查还不能诚实地支撑 `holds`：

- **默认 E2E 环境偏离真实首次使用。** E2E fixture 在创建 `main` 和第一个提交后固定检出 `e2e-work`；真实仓库停在 `main`，所以 `review-merge` 场景常年是绿的，而用户在 main 上根本走不通合并（L2）。V1 已把这个矛盾登记为 `INV-SAFE-1` 的变体证据，但没有环境可以让它暴露。
- **没有可重启的宿主。** `startDshHost` 的 `stop()` 会删除整个临时树，host client 在创建时固定 origin 和 cookie。KI-74/KI-75 的「评审 pending 时宿主重启」路径没有任何可执行证据，V6 也无法在此基础上继续。
- **场景没有声明所属环境。** E2E manifest 只有 `mode`，没有 `env`；E2E、browser、live、budget 场景无法被环境规则约束，变体环境可以继续支撑 `holds`。环境登记还是 v1，只有 `id`/`description`/`reason`/`sources`，无法表达 `fidelity` 和创建入口。
- **缺少 default 环境下的 merge-on-main 证据。** `INV-FLOW-1` 的 `merge-on-main` 仍是 `missing`；现有 green 的合并路径来自变体环境，产品拒绝合并进 main 的现状只写在说明里。
- **缺 dsh/Chromium 时 skip 仍可能被当成绿。** heavy 的 keyless E2E 步骤没有设置 `DSH_E2E_STRICT=1`；browser 步骤依赖 `test:coverage:layered` 内部设置，阻塞语义没有出现在 workflow 上。

## Decision

V2 只改验证环境与宿主 harness，不改产品行为，也不实现 V3 的精确证据生命周期。

### 1. 环境登记 v2

[tests/acceptance/environments.json](../../../../tests/acceptance/environments.json) 是 `formatVersion: 2`，每条环境有 `id`、`fidelity`、`description`、`reason`、`fixture`、`sources`。登记的环境：`default`（只有 `main`、检出 `main`）、`default-uninitialized`（未 `git init` 的空目录，同样是 `fidelity: default`）、`e2e-work`（`variant`，只为 `review-merge` 保留）、`unit-integration`/`unit-store`（`test-only`）、`browser`/`live`/`budget`（`fidelity: default`）。

`fidelity` 取 `default | variant | test-only`。`variant`/`test-only` 必须写明 `reason`；`fixture` 是创建该环境的可执行入口（文件路径，可带 `#export` 锚点），暂时没有入口时必须是 `null` 且 `reason` 说明由哪一步补齐。`default` 环境必须声明 `fidelity: default`。

### 2. 环境规则接入契约守卫

[tools/invariant-journeys.mjs](../../../../tools/invariant-journeys.mjs) 校验 v2 形状、`fidelity`、`reason`、`fixture`，并把 default-fidelity 的 id 集合交给契约层；[tools/invariant-catalog.mjs](../../../../tools/invariant-catalog.mjs) 的 `holds` 除了要求每条检查 `passing`、无 reproduction，还必须至少有一条 default-fidelity 环境的 `passing` 检查；非 `unverified` 的不变量也要有 default-fidelity 检查。环境集合不再硬编码为 `env === 'default'`。[tools/invariant-catalog-selftest.mjs](../../../../tools/invariant-catalog-selftest.mjs) 的合成环境升到 v2，并为每条新规则提供反例，由 `npm run check:self-test` 运行。

### 3. fixture 工厂

[tests/e2e/support/fixture.mjs](../../../../tests/e2e/support/fixture.mjs) 提供五个命名工厂：`createDefaultFixture`（`main` + 第一个提交，保持检出 `main`）、`createUninitializedFixture`（空目录，不执行 `git init`）、`createDirtyFixture`、`createConflictFixture`、`createWorkBranchFixture`（旧 `e2e-work` 行为，只供 `review-merge`）。所有工厂共用 `removeFixture` 的重试清理；`fixtureFactoryFor(environment)` 按环境登记里的 `fixture` 锚点解析工厂。

### 4. 场景环境声明与 runner 前置校验

[tests/e2e/manifest.json](../../../../tests/e2e/manifest.json) 每个场景声明 `env`；[scripts/evidence/e2e.mjs](../../../../scripts/evidence/e2e.mjs) 在启动宿主前解析环境与 fixture 工厂，未登记 `env`、无法解析的 fixture 锚点、缺少 `env` 都以可定位信息失败。fixture 由 `env` 选择，场景代码不能自行切换环境。keyless 场景除 `review-merge`（显式 `e2e-work`）外都在 `default` 运行，`topic-bash` 声明 `default`，live 场景声明 `live`。

[tools/e2e-coverage.mjs](../../../../tools/e2e-coverage.mjs) 校验 manifest 的 `env` 与登记表一致；[tools/check-invariants.mjs](../../../../tools/check-invariants.mjs) 读取登记表并接入该规则，`npm run check:self-test` 增加未登记与缺失 `env` 的反例。

### 5. 宿主重启

[scripts/evidence/dsh-host-session.mjs](../../../../scripts/evidence/dsh-host-session.mjs) 返回的 host 对象新增 `restart()`：停止子进程但复用 `DSH_HOME`、profile、已安装包和 `tempRoot`，在同一目录重新启动，重新取得 origin 与 cookie，并原地更新 host 字段。`logTail()` 保留重启前后的日志尾部；`stop()` 仍是最终清理，只删除一次临时树。

[tests/e2e/support/host-client.mjs](../../../../tests/e2e/support/host-client.mjs) 在创建时固定 origin 与 cookie，重启后必须新建客户端；[tests/e2e/support/context.mjs](../../../../tests/e2e/support/context.mjs) 新增 `restartHost()`，重启后重新绑定客户端并返回新客户端与旧 origin。

[tests/e2e/scenarios/host-restart.mjs](../../../../tests/e2e/scenarios/host-restart.mjs)：建项目、建主题并写入 digest → 保留目录重启宿主 → 重新认证 → 断言新 origin、新客户端、panel overview 与项目索引里的 digest、同一 master 会话仍可运行。runner 的 `finally` 只做一次最终 `stop()`。

### 6. merge-on-main 与 strict

[tests/e2e/scenarios/merge-on-main.mjs](../../../../tests/e2e/scenarios/merge-on-main.mjs)：在 `default` 环境创建主题分支与工作项，评审通过并交接后尝试合并，断言合并被拒绝（`checkout/protected-branch`）、`main`/文件/工作项/clone 不变。这是当前行为的 reproduction，不是 passing 承诺；[tests/acceptance/invariants.json](../../../../tests/acceptance/invariants.json) 在 `INV-FLOW-1` 的 `reproductions` 登记 `merge-on-main`，evidence 为 `e2e:merge-on-main#<check>`，描述写明 R9 交付后删除 reproduction 并把同名检查恢复为 passing。

[.github/workflows/heavy.yml](../../../../.github/workflows/heavy.yml) 的 keyless E2E 步骤设置 `DSH_E2E_STRICT=1`；browser/layered 阻塞步骤显式设置 `DSH_BROWSER_STRICT=1`；observational 的 host-bash 保持具名 skip。

### 7. 证据与文档

在最终代码 HEAD 上以 `npm run test:e2e -- --record` 重录 `tests/e2e/evidence/0.2.1.json`；[docs/testing.md](../../../../docs/testing.md) 增加环境登记段落。

## Invariant impact

不新增、放宽或删除任何产品承诺，`statement` 全部不变。变化只在证据与环境：

- `INV-FLOW-1`：新增 `merge-on-main` 的 default 环境 reproduction，`status` 仍为 `violated`；R9 交付后把 reproduction 改成 passing 检查。
- `INV-SAFE-1`：保持 `unverified`，`nextAction` 不变。
- 其余不变量的 `checks[].env` 引用不变；`holds` 规则加强为「必须有 default fidelity 的 passing 检查」，这是对现有承诺证据的要求，不是新承诺。当前没有 `holds` 不变量，所以规则加强不改动任何现有状态。

## Alternatives considered

**保留 `e2e-work` 作为默认 fixture，只加注释说明。** 这正是 L2 的成因：green 的合并路径来自一个真实仓库不会出现的分支，而真实 main 上的合并依旧不可用。注释不会让错误暴露，V2 必须先让默认环境真实。

**由产品代码自己实现宿主重启。** 重启是证据 harness 的能力，不是插件对用户承诺的行为；把临时 `DSH_HOME`、profile 和端口管理塞进 `src/` 会把测试基础设施带进产品面。V2 在 `scripts/evidence/` 与 `tests/e2e/support/` 内解决。

**用容器或 testcontainers 提供环境。** 本机目标就是真实 DSH 宿主与本机 Chromium；引入容器只增加依赖和启动成本，不能更真实。缺失运行时用 strict 失败表达，不用容器伪装。

**只给 keyless 场景加 `env`。** live、host-bash 和未来的 browser/budget 会继续处于未分类状态，之后每个步骤都要补一次声明；V2 一次把所有声明式场景纳入同一登记表，成本更低。

**等 V6 再一起做重启。** V6 的恢复/并发旅程需要重启能力，但 V6 依赖 V2–V4；没有 V2 的通用 restart，V6 会先造一套一次性 harness，重复实现。V2 提供最小的「同 `DSH_HOME` 重启 + 重新认证」能力，V6 在此之上写恢复矩阵。

## Consequences

- 默认环境现在是真实的 main-only 仓库；`review-merge` 是唯一显式使用 `e2e-work` 的场景。出现第二个需要非 main 的场景时先复审环境划分，不批量切变体。
- 同一 `DSH_HOME` 的宿主重启可以重新认证并看到重启前的项目与面板状态；最终清理仍删除临时树，重启失败由 runner 的统一 `stop()` 收口。
- 只靠 variant 或 test-only 环境不能支撑 `holds`；某项承诺若在 default 无法执行，必须补 default 检查或明确登记 `blocked`，不能回退规则。
- `merge-on-main` 的 reproduction 会随 R9 失效：R9 交付后删除 reproduction、把同名检查恢复为 passing；在此之前不得把它算作通过。
- `browser` 与 `budget` 只登记了环境：V7 前没有声明式 browser 场景列表，`budget` 的 `fixture` 为 `null`，任何场景引用它都会在启动前失败。
- 新增 keyless 场景会改变目录哈希，必须在最终代码 HEAD 重录证据；重录失败时按 V1 的做法报告，不跳过。
- strict 让缺失 `dsh`/Chromium 的阻塞通道失败而不是 skip；observational 的 host-bash 仍是显式具名 skip。
- 本决策不触碰 `src/**`，没有产品行为或发布面变化。

## Testing

- [A1] `environments.json` 为 formatVersion 2；登记 default、default-uninitialized、e2e-work、unit-integration、unit-store、browser、live、budget；每条有 `fidelity`，非 default 有 `reason`，`fixture` 存在或为 `null` 且有说明 — `tests`
- [A2] 守卫拒绝坏 `fidelity`、缺 `reason` 的 variant/test-only、坏 `fixture`、未登记 env；`npm run check:self-test` 覆盖这些反例 — `workflow`
- [A3] `holds` 必须有一条 default fidelity 环境的 passing 检查；只有变体环境时守卫变红，并在 `check:self-test` 有反例 — `workflow`
- [A4] fixture 工厂提供 default（main-only）、default-uninitialized、dirty、conflict、e2e-work 五种入口；默认入口保持检出 `main` — `e2e`
- [A5] manifest 每个场景声明 `env`；runner 在启动宿主前拒绝未登记 env；fixture 由 `env` 选择，场景不能自行切换 — `e2e`
- [A6] keyless 场景除 `review-merge`（显式 `e2e-work`）外都在 default 运行；live 场景声明 `live`；`topic-bash` 声明 `default` — `e2e`
- [A7] 同一 `DSH_HOME` 的宿主重启能重新取得 origin/cookie，并看到重启前的主题与面板状态；最终清理仍删除临时树 — `e2e`
- [A8] `default` 环境存在 `merge-on-main` 场景，断言合并被拒绝且 main 不变，并在目录中登记为 reproduction 而不是 passing — `tests`
- [A9] heavy 的 keyless E2E 设置 `DSH_E2E_STRICT=1`；browser/layered 阻塞路径设置 `DSH_BROWSER_STRICT=1`；缺运行时不被当成绿 — `ci-workflow`
- [A10] `npm test`、`npm run test:coverage`、`npm run check`、`npm run check:self-test` 通过；`npm run test:e2e -- --record` 在最终 HEAD 重录；没有 `src/**` 行为改动 — `tests`
