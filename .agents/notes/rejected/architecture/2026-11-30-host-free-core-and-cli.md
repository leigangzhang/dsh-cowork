# Rejected: 宿主无关的核心层、单一宿主端口与 cowork CLI

Status: rejected
Date: 2026-11-30
Class: architecture

## Problem

闭环的规则大部分已经与宿主无关：[tests/guards/architecture.test.mjs](../../../../tests/guards/architecture.test.mjs) 规定 domain 只能 import 其他 domain 或纯叶子模块。评审门禁（`mergeGate`）、路由模型、隔离 checkout 也都通过注入的端口取得 git、时钟和存储。但还有三处缺口：

- **store 依赖宿主包。** [atomic-json.ts](../../../../src/store/atomic-json.ts) 和 [project-store.ts](../../../../src/store/project-store.ts) 从 `@deepseek-ai/dsh-atomic-write` 引入 `withFileLock` 与 `writeFileAtomic`，而它是 peer 依赖。离开宿主，store 就无法加载。
- **宿主能力分散在多个模块里。** 会话创建/投递/归档在 `platform/session-slice.ts`，模型调用在 `platform/llm-port.ts`，路由和面板注册在 `app/apply.ts`。没有一个接口能回答「插件到底依赖宿主哪些能力」。宿主 rc 升级时只能靠完整的 host-smoke 和 E2E 去发现破坏。
- **没有宿主就无法操作项目。** 查看状态、合并已通过评审的工作项、运行验收矩阵，都要先启动 DSH。离线排查、CI 和其他仓库都用不上这些规则。

## Proposal

1. **定义核心层**：`src/domains/` + `src/store/` + 纯叶子模块（`store/schema.ts`、`platform/tool-model.ts`、`panel/*-contract.ts`）。
   - 在架构守卫中新增一条规则：核心层不得出现任何 `@deepseek-ai/*` 的 import。
   - 不移动目录，只用守卫定义边界，避免一次性的大规模改名。
2. **文件原子写和文件锁改为核心层自有实现。** 新增 `src/store/fs-port.ts`，基于 Node `fs` 实现「临时文件 + rename + 目录 fsync」和排他锁文件（`open(..., 'wx')` + 过期判定）。
   - 语义必须与现有的 `withFileLock` 等价：等待上限仍是 `LOCK_WAIT_MS`，文件模式 0600，目录模式 0700；锁记录是持有者 pid 一行，等待用 20→200 ms 指数退避，只有记录中的进程已不存在（`ESRCH`）才接管（R0 P5 实测）。
   - 覆盖本插件的两个锁文件：`.dsh-cowork/.write.lock`（`withProjectLock`）和 `.dsh-cowork/artifacts/.write.lock`（`ArtifactStore`）。
   - 当前锁记录只有 pid，没有主机名和开始时间；自有实现如果要多带信息，属于格式变更，需要自己定义并兼容旧锁。
   - `@deepseek-ai/dsh-atomic-write` 改为只由适配层使用，或者完全移除。
3. **单一宿主端口。** 新增 `src/platform/host-port.ts`，声明插件需要的全部宿主能力：创建/投递/归档会话、读取会话元信息、准备 LLM 调用、注册工具/路由/预设/面板。
   - `app/apply.ts` 是唯一把真实宿主对象适配成这个端口的地方。
   - 对每个受支持的宿主版本跑一组端口契约测试，复用 host-smoke 的临时 profile。
4. **新增 cowork CLI**：在 `package.json` 的 `bin` 中加入 `cowork`，入口 `src/cli/index.ts`。它只依赖核心层，首批命令：
   - `cowork status [--json]`：主题、工作项、待处理请求，数据和 `cowork_project_status` 的有界视图同源。
   - `cowork merge <workItemId>`：执行与 `cowork_checkout_merge` 相同的 `mergeGate` 和合并路径，并持有同一把锁。
   - `cowork matrix`：在 R1 矩阵中，对 `level` 为 `unit` 的行运行对应测试并汇总。
   - 需要会话的操作（路由投递、创建 reviewer）不进入 CLI。CLI 遇到这类操作时返回稳定错误码 `cli/host-required`。
5. **与 R2 的关系。** 如果 R2 已经落地，CLI 读取事件视图；否则读 `index.json`。两种情况下 CLI 都不另写一份状态。

## Alternatives considered

**拆成 monorepo，`packages/core` 单独发包。** 边界最硬，但插件是一个 tarball，用 `dsh plugin add` 安装。拆包后需要处理包内依赖打包、版本锁步、发布流程翻倍，而这些都不是当前的瓶颈。守卫已经能机械地执行边界；只有当核心层被第二个宿主或其他工具直接 import 时，再拆包。

**CLI 通过 HTTP 调用正在运行的宿主。** 实现最少，但没有解决「离开宿主不可用」这个问题，CLI 也会和面板 API 的鉴权、超时绑在一起。

**保留 `dsh-atomic-write`，CLI 自己声明它为依赖。** 宿主包是 rc 版本的 peer 依赖。CLI 单独安装时可能与宿主内置的版本不一致，而且锁语义会跟着宿主包变化。自有实现只有几十行，语义能被测试固定。

## Acceptance criteria

- [A1] 架构守卫拒绝核心层中的 `@deepseek-ai/*` import，并有一个合成的反例图证明规则会失败 — `tests`
- [A2] `fs-port` 的锁与原子写，在等待超时、过期锁、并发两个进程三种情况下的行为与原 `withFileLock` 一致，测试用两个子进程竞争同一把锁 — `source`
- [A3] `host-port.ts` 是 `src/` 中唯一声明宿主能力类型的模块；端口契约测试在 host-smoke 的临时 profile 上通过 — `packaging`
- [A4] `cowork status --json` 和 `cowork_project_status` 对同一夹具输出等价的主题与工作项集合；`cowork merge` 在门禁拒绝时返回与工具相同的错误码 — `tests`
- [A5] 打包后的 tarball 中 `bin/cowork` 可执行，在没有安装 DSH 的临时目录中 `cowork status` 退出码为 0 — `packaging`
- [A6] [不变量目录](../../implemented/testing/2026-12-01-verification-contract.md)中的 `INV-COST-1` 由 `violated`（或 `unverified`）转为 `holds`，并且它们在 `default` 环境中的检查全部通过 — `tests`

## Risks

- **自有锁实现与宿主锁共存。** 如果宿主侧还有其他组件使用 `dsh-atomic-write` 锁同一个文件，两套实现必须互斥。R0 P5 已确认宿主安装的 `@deepseek-ai/*` 包不引用 `.dsh-cowork` 或 `.write.lock`；本插件自己的两个锁文件都需要随 `fs-port` 切换。
- **公开面扩大。** CLI 一旦发布，命令名和 `--json` 输出就是公开契约，需要登记到 `tests/support/public-surface.mjs`。
- **端口契约测试只能覆盖已安装的宿主版本。** 兼容矩阵之外的版本仍然只能靠用户反馈。宿主发布 0.3 时重新评估端口。

## Delivery stages

1. 架构守卫规则和 `fs-port`，替换 store 中的宿主包 import。
2. `host-port.ts`，把 `apply.ts` 中的宿主适配集中到这里，并加上端口契约测试。
3. CLI 的 `status` 与 `merge`。
4. CLI 的 `matrix`（依赖 R1）。

## Why rejected

核心与端口并入 V0.7 L3/L4：lab 的 `core/` 与 `ports/` 是同一意图的定稿实现，迁入时由 L3 迁协议、L4 迁核心与调度层。CLI 放弃：它依赖一个在 V0.7 之前不存在的宿主无关核心，且与 lab 的宿主端口重复。角色工具隔离转给 L8 的 `TOOL_ACCESS`。

裁决依据 V0.6 §1 第二、四问：V0.7 L4 之后核心层由 lab 重写，本提案的 `host-port.ts` 与 CLI 会与新核心并存或立刻被删除；从零重做 CLI 超过一个会话，而它在 V0.6 没有使用者。要让 CLI 重新提出，需要先有 V0.7 之后的宿主无关核心，并给出至少一个不依赖宿主的真实使用场景。
