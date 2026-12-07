# Decision: 宿主版本矩阵——地板与最新

Status: implemented
Date: 2026-12-03
Class: testing

## Problem

`package.json` 的 `engines.dsh` 声明 `>=0.2.1-rc.2`，但 V0.4 之前所有宿主通道只启动本机最新的 `dsh`。地板版本从未被真实启动过：升级宿主后，一个在旧版本上必然失败的插件仍可能通过 PR，直到用户在生产环境遇到。发布证据也没有字段能证明它跑过哪个宿主。PLAN-V0.4 §7 E10 要求把 `engines.dsh` 变成可执行承诺：发布 lane 同时启动最新宿主和最低声明版本。

## Decision

- 宿主角色由环境变量选择：`DSH_BIN_LATEST` 缺省回退 `DSH_BIN`、再回退 `dsh`；`DSH_BIN_FLOOR` 必填、没有回退；`DSH_HOST_ROLE` 取 `floor` 或 `latest`，只由图中的宿主 gate 设置。其他 lane（browser、budget、live）始终用 latest。
- [tools/gates/graph.mjs](../../../../tools/gates/graph.mjs) 增加 `host-smoke-floor` 与 `e2e-floor` 两个 gate，声明 `hostRole: 'floor'` 并占用 `host` 资源；`pr` 与 `heavy` 只跑 latest，`record` 与 `nightly` 跑 floor + latest。E10 新增 `nightly` 聚合（`heavy` 加地板 lane）。
- [scripts/evidence/dsh-host-session.mjs](../../../../scripts/evidence/dsh-host-session.mjs) 的 `hostMatrixPreflight` 在启动前检查：地板二进制报告一个满足 `engines.dsh` 的版本，latest 不低于地板，两个路径都可读。strict lane（`DSH_HOST_SMOKE_STRICT=1`、`DSH_E2E_STRICT=1`）失败时给出期望范围；非 strict 只记为具名 skip，不静默通过。
- [scripts/evidence/host-smoke.mjs](../../../../scripts/evidence/host-smoke.mjs) 与 [scripts/evidence/e2e.mjs](../../../../scripts/evidence/e2e.mjs) 写 `.dsh-cowork/lanes/<runId>/host-smoke[-floor].json`、`e2e[-floor].json`，lane 的 `host` 块记录角色、报告的版本与二进制路径哈希；复用会复制该身份。
- [scripts/evidence/evidence-compose.mjs](../../../../scripts/evidence/evidence-compose.mjs) 的 `hostRows` 把两个角色的 lane 合成 `release.json` 的 `hosts[]`：`role`、`version`、二进制路径 SHA-256、通过的 matrix gate。`verify:evidence` 的完整模式和 `verify:release` 要求两个角色都有记录；只跑一个角色的录制被拒绝。
- [.github/workflows/heavy-nightly.yml](../../../../.github/workflows/heavy-nightly.yml) 导出两个二进制并运行 `gates -- nightly`；[.github/workflows/heavy.yml](../../../../.github/workflows/heavy.yml) 保持 latest-only，不要求 PR 提供一个只存在于 PR 的环境变量。
- 度量：R2 的 `gates record` 双宿主 319,313 ms；nightly 双宿主 190,425 ms；V0.4 收尾 `gates record` 360,901 ms，floor/latest 两条记录都在。来源：PR #140、[交付台账](../../../../docs/plan/v0.4/handoff/ENGINEERING_REDUCED_LOAD_HANDOFF.md)。
- 已知限制：2026-12-05 的两次矩阵运行中 floor 与 latest 都指向 `0.2.1-rc.2`，两者的二进制版本相同（KI-95）；矩阵的管线、身份和拒绝路径已被证明，但“两个不同版本同时通过”尚未在真实的不同版本上验证。

## Invariant impact

不改变产品承诺。[tests/acceptance/invariants.json](../../../../tests/acceptance/invariants.json) 的 statement、severity、journeys、reach 与检查状态不变；宿主矩阵只增加交付 lane 和 `release.json` 的 `hosts[]` 字段，`host-smoke` 与 `e2e` 仍覆盖原来的 `cross-process` / `user-flow`，地板 lane 在旧宿主上跑同一组断言。

## Alternatives considered

**只跑最新宿主。** 否决：`engines.dsh` 会变成没有执行证据的声明；旧宿主上的失败只能在用户环境发现。

**只跑地板宿主。** 否决：最新宿主的兼容性回退同样会漏过；地板通过不代表最新通过。

**每个 PR 的 heavy 都跑两个宿主。** 否决：PR 的 heavy 在自托管 runner 上已经是分钟级，双宿主会让每个非 docs PR 再付一份；地板检查放在 nightly 和 `record`，PR 仍跑 latest。

**把宿主版本固定为 `package.json` 里的精确版本。** 否决：`engines.dsh` 是范围承诺，固定精确版本会让每次宿主升级都改 `package.json`；地板 + 最新两个二进制正好对应范围的两端。

**地板二进制缺失时跳过，不失败。** 否决：跳过会让“没有地板证据”看起来像通过；strict 预检失败，非 strict 记具名 skip，`verify:evidence` 完整模式拒绝缺少 floor 的记录。

**让 PR 的 heavy 也读取 floor 环境变量。** 否决：PR 的 heavy 使用默认分支的 workflow 文件，PR 里新增的环境变量在合并前不存在；要求它会让所有 PR 的 heavy 失败。

**只在 release 前跑一次双宿主。** 否决：nightly 是持续兜底，能在合并后第二天发现旧宿主回归；只在发版前跑会把发现时间推迟到发布窗口。

## Consequences

- heavy runner 现在需要两个可读的宿主二进制；缺少 `DSH_BIN_FLOOR` 时 strict 预检直接失败，不再有“只跑 latest 就算通过”的路径。
- `release.json` 的 `hosts[]` 让发布证据第一次能回答“在哪个宿主上通过”；`verify:release` 在缺少地板记录时失败。
- `pr` 与 `heavy` 保持 latest-only，普通 PR 的等待不因矩阵增加；代价是旧宿主的回归只能在 nightly 或 `record` 发现。
- 本机两个角色同版本（KI-95）时，矩阵的拒绝路径仍能测，但不能证明两个版本之间的兼容差异；在获得第二个真实版本之前，这项能力标为**未核实**。
- 当 `engines.dsh` 改变而地板二进制未同步时，预检报出期望范围；这要求维护者在升级宿主时同时更新地板二进制与 `docs/heavy-run.md` 的路径。

## Testing

- [A1] 版本语义（prerelease 排序、`>=` 地板解析、角色/二进制解析）用假 `--version` 二进制做表驱动测试 — `tests/guards/host-matrix.test.mjs` — `tests`
- [A2] 地板低于范围、latest 低于 floor、地板不可读、缺少 `DSH_BIN_FLOOR` 各自报出具名错误；strict 失败、非 strict 记具名 skip — `tests/guards/host-matrix.test.mjs`, `tests/guards/host-smoke.test.mjs` — `tests`
- [A3] `hostRows` 合成两个角色；缺失、版本不一致、角色错误都被拒绝；无 host lane 的旧串行录制仍可 compose — `tests/guards/evidence-compose.test.mjs` — `tests`
- [A4] `verify:evidence` 完整模式与 `verify:release` 在缺少 floor 记录时失败；`release-gate` 自检覆盖缺行 — `tests/guards/evidence-gate.test.mjs`, `tests/guards/release-gate.test.mjs` — `tests`
- [A5] 图声明 `host-smoke-floor`/`e2e-floor` 的角色与资源；`pr`/`heavy` 不含地板 gate，`record`/`nightly` 含；变异图让 `DSH_HOST_ROLE` 守卫变红 — `tests/guards/gates-graph.test.mjs` — `tests`
- [A6] R2 `gates record` 与 nightly 都有 floor/latest 两条记录；两次都是 `0.2.1-rc.2`（KI-95，真实不同版本**未核实**） — `docs/plan/v0.4/handoff/ENGINEERING_REDUCED_LOAD_HANDOFF.md`, PR #140 — `plan-docs`
