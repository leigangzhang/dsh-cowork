# V2 真实环境与可重启宿主结果

- 日期：2026-12-01
- 决策记录：[2026-12-01-real-environments-and-restart](../../../../.agents/notes/implemented/testing/2026-12-01-real-environments-and-restart.md)
- 执行交接：[VERIFICATION_V2_HANDOFF.md](./VERIFICATION_V2_HANDOFF.md)
- 分支：`agent/verification-v2-environment`
- 基线：`main` `3821f6a`；V2 脚手架提交 `7996b78`
- 代码 HEAD：`00a9389`（重录的证据记录的就是这个提交）；其后只有证据与文档提交
- 依赖：[PLAN-V0.3](../PLAN.md)

本文件只记录实际改动、实际运行的命令和结果，以及未运行项。契约内容以决策记录为准。

## 实际改动

### 环境登记与守卫

- `tests/acceptance/environments.json`：升到 `formatVersion: 2`，登记 8 个环境；每条有 `fidelity`、`reason`、`fixture`。`fixture` 是可执行入口（路径可带 `#export`）或 `null` + 理由：`budget` 为 `null` 并写明由 V8 补齐，`browser` 指向 `tests/browser/fixtures.mjs`，`unit-integration`/`unit-store` 指向各自创建临时仓库的测试文件。
- `tools/invariant-journeys.mjs`：校验 v2 形状、合法 `fidelity`、非 default 的 `reason`、`fixture` 存在或 `null` + 理由、`default` 必须是 default fidelity；向契约层返回 default-fidelity 的 id 集合。
- `tools/invariant-catalog.mjs`：`holds` 除了每条检查 `passing` 且无 reproduction，还必须至少有一条 default-fidelity 环境的 `passing` 检查；非 `unverified` 不变量也要有 default-fidelity 检查；环境 id 集合由登记表传入，不再硬编码 `env === 'default'`。
- `tools/invariant-rules.mjs`：环境 formatVersion 2、`FIDELITIES`、`DEFAULT_FIDELITY`。
- `tools/invariant-catalog-selftest.mjs`：合成环境升到 v2，新增坏 fidelity、variant 缺 reason、坏 fixture、`null` fixture 无理由、default 非 default fidelity、`holds` 缺 default 证据等反例；反例总数从 68 升到 75。

### fixture 工厂与场景环境

- `tests/e2e/support/fixture.mjs`：五个命名工厂 `createDefaultFixture`（只检出 `main`）、`createUninitializedFixture`（空目录）、`createDirtyFixture`、`createConflictFixture`、`createWorkBranchFixture`（旧 `e2e-work` 行为），共用带重试的 `removeFixture`；`fixtureFactoryFor(environment)` 解析环境登记的 `fixture` 锚点。
- `tests/e2e/manifest.json`：每个场景新增 `env`；新增 `host-restart`、`merge-on-main` 两个 keyless 场景。
- `scripts/evidence/e2e.mjs`：启动宿主前解析每个场景的环境与 fixture 工厂，未登记环境、无法解析的 fixture、缺少 `env` 都给出可定位信息；场景不能自行切换环境。
- `tools/e2e-coverage.mjs`：`e2eManifestProblems` 校验每个场景的 `env` 已登记；`tools/check-invariants.mjs` 读取环境登记表并传入，`check:self-test` 增加未登记/缺失 `env` 的反例（`project-rules` 反例从 45 升到 47）。
- `tests/guards/e2e-coverage.test.mjs`：范围增量，见下。

### 宿主重启

- `scripts/evidence/dsh-host-session.mjs`：host 对象新增 `restart()`，停止子进程但保留 `DSH_HOME`、profile、安装包和 `tempRoot`，在同一目录重新启动并重新取得 origin 与 cookie；`origin`/`cookie`/`child` 原地更新；`logTail()` 保留重启前后日志尾部；`stop()` 仍是最终清理。
- `tests/e2e/support/host-client.mjs`：客户端创建时固定 origin 与 cookie，重启后必须新建客户端。
- `tests/e2e/support/context.mjs`：新增 `restartHost()`，绑定新客户端并返回新客户端与旧 origin；context 现在自己创建与当前 host 绑定的客户端。
- `tests/e2e/scenarios/host-restart.mjs`：新建项目与主题并写入 digest → 保留目录重启宿主 → 重新认证 → 断言新 origin、新客户端、panel overview 与项目索引里的 digest、同一 master 会话仍可运行。

### merge-on-main 与 strict

- `tests/e2e/scenarios/merge-on-main.mjs`：在 `default` 环境（检出 `main`）中，评审通过并交接后尝试合并，断言合并被拒绝（`checkout/protected-branch`），`main`、文件、工作项与 clone 都不变。这是 reproduction。
- `tests/acceptance/invariants.json`：`INV-FLOW-1` 的 `reproductions` 新增 `merge-on-main`，evidence 为 `e2e:merge-on-main#merge into main is refused and main does not move`，描述写明 R9 交付后转为 passing 检查的退出条件；`status` 仍为 `violated`。
- `.github/workflows/heavy.yml`：keyless E2E 步骤设置 `DSH_E2E_STRICT=1`；browser/layered 阻塞步骤显式设置 `DSH_BROWSER_STRICT=1`；host-bash 保持 observational。
- `tests/e2e/evidence/0.2.1.json`：在代码 HEAD `00a9389` 重录。

### 文档

- `docs/testing.md`：新增环境登记段落；为保持在 1900 词预算内，同时压缩了旧段落。
- `docs/plan/v0.3/handoff/VERIFICATION_V2_RESULT.md`：本文件。
- `docs/plan/README.md`、`docs/README.md`：登记 V2 结果与 implemented 决策记录。
- V2 提案移入 `.agents/notes/implemented/testing/`，按 implemented 骨架改写（`## Proposal` → `## Decision`，验收条目保留在 `## Testing`）。
- `docs/plan/v0.3/handoff/VERIFICATION_V2_HANDOFF.md`：决策记录链接与 inScope 目标路径改为 implemented 路径（范围增量）。

### 范围增量（相对交接的 inScope）

- `tests/guards/e2e-coverage.test.mjs`：`e2eManifestProblems` 新增 `environments` 输入后，该模块的所属测试必须传入登记表，否则真实仓库断言变红；同时新增未登记/缺失 `env` 的反例。不改它无法保持 `npm test` 绿。
- `docs/plan/v0.3/handoff/VERIFICATION_V2_HANDOFF.md`：决策记录移动后旧链接会变成坏链。

分支基线之上的脚手架提交 `7996b78` 改了 4 个路径（V2 交接、V2 提案、handoff 索引、docs 索引），不是本次实现的增量；完整路径以 `npm run change-scope -- --base 3821f6a` 为准。

## 环境与场景分配

| 环境 | fidelity | fixture | 使用的场景 |
|---|---|---|---|
| `default` | default | `createDefaultFixture`（只检出 `main`） | `master-chain`、`topic-panel`、`review-revision`、`artifact-chain`、`artifact-recovery`、`host-restart`、`merge-on-main`、`topic-bash`（observational） |
| `default-uninitialized` | default | `createUninitializedFixture` | 暂无场景使用 |
| `e2e-work` | variant | `createWorkBranchFixture` | `review-merge`（唯一需要非 main 合并目标的场景） |
| `unit-integration` | test-only | `tests/domains/isolation/work-item-merge.test.mjs` | 合并单测 |
| `unit-store` | test-only | `tests/tools/route.test.mjs` | 存储/工具单测 |
| `browser` | default | `tests/browser/fixtures.mjs` | V7 前只登记，不作为场景证据 |
| `live` | default | `createDefaultFixture` | `live-master-chain`、`live-artifact-chain` |
| `budget` | default | `null`（V8 补 runner） | V8 前只登记 |

8 个 keyless 证据场景除 `review-merge`（显式 `e2e-work`）外都在 `default` 运行；`topic-bash` 声明 `default`，两个 live 场景声明 `live`。

## 检查证据

在代码 HEAD `00a9389`（重录的 `tests/e2e/evidence/0.2.1.json` 记录的就是这个提交）及其后的证据与文档提交的最终工作树上运行；文档敏感的命令在文档提交后重跑，数字取自最终树：

| 命令 | exitCode | 结果 |
|---|---|---|
| `npm run change-scope -- --base 3821f6a` | 0 | 26 个 committed 路径；staged/unstaged/untracked 均为空；没有 `src/**` |
| `npm run check` | 0 | 文档规则、`project-rules`、`e2e-catalog`、`coverage-contract`、`invariant-catalog` 全绿；打印 4 条 legacy 迁移项 |
| `npm run check:self-test` | 0 | 10 类文档检查反例、`project-rules` 47 条、`invariant-rules` 75 条合成反例 |
| `npm test` | 0 | 1904 tests，0 fail |
| `npm run test:coverage` | 0 | 102 个 owner 映射文件行覆盖 100%（37356/37356）；报告 `coverage/unit.lcov` |
| `npm run check:clean` | 0 | 630 个文件，无 `.dsh-cowork/`、`lib/`；两个约定脚本都在干净副本中运行 |
| `npm run test:e2e -- --record` | 0 | 8 个 keyless 场景、179 checks、plugin 0.2.1 / DSH 0.2.1-rc.2；写入 `tests/e2e/evidence/0.2.1.json` |
| `npm run fallow:health` | 0 | 0 个新增发现（基线 154 条不变） |
| `npm run fallow:audit -- --base 3821f6a` | 0 | `complexity_introduced: 0`、`complexity_worsened: 0`、`dead_code_introduced: 0` |

证据文件记录的 `artifact.head` 是 `00a938947d1d9177a2e00d7c6805dc7eed6b5496`，`dirty: false`，`tarballSha256` 为 `aef02e4fcd3ee0aeef7f9c439b0ed49fc4556e89b2e5ea8cbcaafe891c91f4de`，`catalogSha256` 为 `61a822a7913cfa979fcaa286f518af6b58bc7f9743d2cfd5ab3d6b14240b1f8c`。之后只有 `tests/e2e/evidence/`、`docs/` 与 `.agents/notes/` 改动，属于证据中性路径。

`npm run fallow:audit` 同时报告 `duplication_introduced: 8`：新增场景与既有场景的脚本处理器之间出现了重复块。该计数器不在 `code-health` 门的失败条件内（门只断言 introduced/worsened complexity），但这里如实记录，不把它当作绿；既有两个评审场景本来就用相同风格重复处理器。

## restart 证据

`host-restart` 场景 11 条检查全绿。记录到的关键事实：重启后宿主打印的 origin 从 `http://127.0.0.1:61153` 变为 `http://127.0.0.1:61167`；`restartHost()` 返回新的客户端对象；重启前写入的 digest 在重启后仍出现在 panel overview 与项目索引中；`session/list` 仍列出 master 会话，且该会话在重启后的宿主上还能执行 `cowork_project_status`；`finally` 的最终 `stop()` 仍删除临时树。测试以「打印的 URL + 可观察状态」同步，没有固定 sleep。

## legacy 变化

迁移清单不变，仍是 4 条场景级引用：`e2e:master-chain`、`e2e:review-merge`、`e2e:review-revision`、`e2e:topic-panel`。新增的 reproduction 使用精确到 check 的 `e2e:merge-on-main#...`，不进入 legacy 清单；keyless 场景从 6 个增加到 8 个。

## 未运行项

- `npm run typecheck`、`npm run build`、`npm run test:host-smoke`：本 PR 不改 `src/**`、构建配置或打包产物；PR 的 heavy lane 仍会运行它们。
- `npm run test:browser`、`npm run test:coverage:layered`：没有 `src/client/**` 或浏览器 lane 改动；heavy lane 仍会运行。
- `npm run test:e2e:live`、`npm run test:e2e:bash`、`npm run test:budget`：live/bash 是 observational 或需要 `DEEPSEEK_API_KEY`/bash sandbox；budget 属于 V8。
- `npm run test:e2e` 只以 `--record` 运行（同一条 lane），没有额外重复一次不带 record 的运行。
- V3 起的精确证据引用、negative control 执行、release gate 不在 V2 范围。

## 对 V3–V9 的影响

- V3：`merge-on-main` reproduction 的 evidence 已写成 `e2e:<scenario>#<check>` 形式，可以直接改造成精确引用并执行 negative control；V3 改动 `tests/e2e/**` 后证据会再次过期，需要按同一流程在最终代码 HEAD 重录。
- V4：`context.restartHost()` 与 `dsh-host-session.restart()` 是恢复类检查的底座；`default` fixture 已经真实，seam runner 不需要另建环境。
- V5：核心旅程直接在 `default` 上补检查；新的非 main 场景必须先复审环境划分，不能悄悄把 `env` 改成 `e2e-work`。
- V6：V2 提供最小的「同 `DSH_HOME` 重启 + 重新认证」能力，恢复/并发矩阵在其上写。
- V7/V8：`browser`、`budget` 只登记了环境；`budget` 目前 `fixture: null`，任何场景引用它都会在启动前失败。
- V9：`holds` 已机械要求 default-fidelity 的 passing 证据，release gate 可以直接复用。

## 回滚

- 本 PR 是单个工作流分支，直接 revert 合并提交即可；没有数据迁移，也没有 `src/**` 改动。
- `environments.json` 单独回到 v1 会让 `npm run check` 变红：必须同时还原 `tools/invariant-*.mjs` 的四条规则、`tests/e2e` 的 fixture/场景环境声明，并重录证据。
- 重录的 `tests/e2e/evidence/0.2.1.json` 可随 revert 一并回到旧 HEAD 的证据；`.dsh-cowork/e2e/` 运行数据是 gitignored，不需要清理。
