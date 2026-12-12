# 变异测试的结果缓存、PR 增量与两机分片 nightly

Status: proposed（2026-12-12 用户确定方向：本地两机、每晚冷全量、macbook 注册为第二个 self-hosted runner；实现步骤是 [PLAN-V0.6](../../PLAN.md) 的 M6、M7）

本页是设计记录：现状的耗时来源、借鉴项目的做法与取舍，以及 M6、M7 要实现的缓存、分片与调度。现行运行规则仍以 [tests/mutation.md](../../../../../tests/mutation.md) 为准；M6、M7 合并时同步改写那一页，本页不再更新。

## 1. 目标

- **PR 内增量**：PR 只执行与改动有关的变异；同一个 PR 再推一次，只执行新改动的部分。
- **nightly 全量**：在 mac-mini 与 macbook 两台机器上分片并行；中途被打断可以续跑。
- **复核会话不再整轮重跑**：M3c 一类的会话在 head 变化后，只重跑受影响的文件。

## 2. 现状与耗时来源

| 事实 | 来源 | 影响 |
|---|---|---|
| 引擎没有结果缓存，账本只在运行结束时写 | [engine.mjs](../../../../../scripts/evidence/mutation/engine.mjs) `runMutation` | 每次全量都重跑全部变异；中途终止，结果全部作废。M3c 前两次全量在 head 变化后主动终止，未写账本；第三次账本 `2026-12-11T12-56-05Z` 用时 217.9 分钟（M3c 报告，本机 `.dsh-cowork/orchestration/v06-w2-w4/`，未入库） |
| 选择缓存只有一个整体键 | [project.mjs](../../../../../scripts/evidence/mutation/project.mjs) `selectionCacheKey` | 改任意一个源文件或测试，全部候选测试都要带覆盖重跑 |
| 首轮 timeout 偏多 | engine.mjs `recheckTimeouts` 注释（M2 743/6,452，M3a 664/4,301）；M3c 报告（537/4,301，复核后 503 个转为 killed） | 每个首轮 timeout 先耗满一轮超时，再复核一次。成因有两个：8 个 worker，且每个 `node --test` 子进程又按文件起子进程（过订阅）；mac 同时承担 heavy runner、DSH 会话、`gates -- pr` 与 pre-push 钩子 |
| M2 已用两台 M4 手工分块 | M2 两机分块报告（本机，未入库） | 6,452 个变异分 10 块，两机墙钟 100 分 9.8 秒；续跑粒度是整块，macbook 的结果靠手工回传 |
| 变异门禁当前关闭 | [tests/mutation.md「门禁状态」](../../../../../tests/mutation.md#门禁状态) | PR 不验证变异 |

应保留的现有设计：
- timeout 先复核再计分，所以高并发只会拖慢，不会虚高分数；
- 等价登记用 fingerprint；
- `--base` 按改动行运行；
- 下限只升不降的棘轮。

## 3. 借鉴：dsh-plugin-hub 的探索过程

依据 wingsky-1/dsh-plugin-hub @ `fb6383a` 的 `docs/DEVELOPMENT.md`、`docs/mutation-speedup-methodology.md`、`ci.yml`、`observe.yml`、`baseline-overlay.yml`。

| 采纳 | 它的做法与教训（issue） | 本项目的用法 |
|---|---|---|
| 基线存放 | 基线放进 main 分支导致体积膨胀，还多出自动 PR（#204）；改存孤立分支 `baseline/mutation`（#572） | 两机缓存的持久副本放孤立分支，日常同步走局域网 |
| nightly 拆段 | 单 job 串行 90 分钟，被杀时报告与基线都来不及落盘（#718）；改为 plan / shards / collect，按耗时降序分配，单段失败不连坐，收口时并集入档 | 同样三段式；每片自限时、落部分账本，收口总是运行 |
| 合入后 overlay | PR 的增量结果在合入时写进基线，不重跑（#572） | 结果本来就在 mac-mini 本机缓存里，当晚冷全量再验证一遍 |
| 提并发前三项核对 | 并发升到 16 后，负载下 survived 被判成 timeout、计入杀死，分数虚高 1.4–3.3 分（#803） | 用于定 worker 数：比对总数、首轮与复核后的 timeout 数、逐文件分数 |
| 聚合键 | 不能用报告内的 mutant id 去重（#257） | 合并以 `file + fingerprint + ordinal` 为键 |
| 有界轮询 | 轮询次数等于墙钟预算，负载下会假红（#771） | 漂移排查时按同样方法修抖动测试 |

不采纳：
- 换 Stryker：沿用 D3，理由见 [M1 决策记录](../../../../../.agents/notes/implemented/testing/2026-12-09-mutation-testing.md)；
- 测试一改就整段作废基线：本项目的缓存键按内容计算，只让受影响的文件失效；
- 每日多班增量 nightly：plugin-hub 已在 #718 退役；
- 按 diff 行抽样：会静默漏掉变异。

## 4. 引擎：缓存、续跑与分片（M6）

### 4.1 逐变异结果缓存

- **文件环境哈希** `E(file)`：对以下内容做 SHA-256——
  - 引擎格式版本（算子表或判定规则变化时递增）；
  - `.node-version`、`package-lock.json`、`tsconfig.json`；
  - 源文件内容；
  - 该文件每个候选测试的导入闭包内容哈希（复用 `importClosure`）；
  - 全局输入登记表 `tools/mutation-inputs.json`：测试通过 fs 或 spawn 使用、但 import 图看不到的路径，例如 fixtures、helpers、被 spawn 的脚本。
- **变异键** = `H(E(file), operator, fingerprint, ordinal)`。ordinal 是同一文件里相同 fingerprint 的出现序号：M3c 的 project-store.ts 1050 行与 1138 行共用 fingerprint `361d2101198266d6`。
- **值**：`{ status, durationMs, tests, killer, recheckedFrom, machine, runId }`。
- **只存复核后的最终状态**：invalid、未复核的首轮 timeout、`--no-recheck` 运行的结果都不入缓存。
- **失效粒度**：任一输入变化，该文件的全部变异失效。
- **存储**：每台机器一个 worktree 之外的共享目录，例如 `~/.cache/dsh-cowork/mutation/{results,selection}/`。同机所有 worktree、DSH 会话与 runner 共用；写入用临时文件加 rename。

### 4.2 选择缓存按测试文件拆开

键为 `H(选择格式版本, Node 版本, 覆盖范围, 该测试的闭包哈希, 全局输入)`，值是这个测试覆盖到的 `{ 源文件 → 行 }` 与时长。只有键变了的测试才重跑覆盖基线。

### 4.3 进度、自限时与续跑

- 每个变异判定后立即写入缓存。
- `--deadline-minutes` 或 `--deadline-at`：到点后不再派发新变异，写 `complete: false` 的部分账本，以专用退出码 3 退出。
- 同一命令再跑一次，已完成的变异命中缓存。冷跑（`--no-cache-read`）的续跑靠按 run 存放的进度文件，前提是同一 sha。
- 有了这些，`.dsh-cowork/orchestration/v06-w2-w4/mutation-chunks.mjs` 可以退役。

### 4.4 分片与合并

- `plan --shards <n>`：按上一份账本的逐文件耗时做 LPT 分配；单个文件超过总量的 1/n 时，按 ordinal 区间拆开。
- `--shard <k>/<n>`：只跑第 k 片。
- `merge`：校验每个变异恰好出现一次，缺失即判失败；然后计算逐文件结果、下限判定与 stale equivalent。
- `npm run check` 校验：分片的并集等于范围，且两两不相交。

### 4.5 降低首轮 timeout

- 子进程加 `--test-concurrency=1`。
- 首轮超时按负载自适应：用 `已判定变异的实测时长 ÷ 无负载基线` 的滑动中位数放大超时；复核规则不变。
- worker 数由三项核对决定：在 requests 与 store 上取 c = 4 / 6 / 8 / 10，两台机器各定一次，在夜间窗口内跑。
- 探针（只启用逐键结果一致且更快的项）：
  - 先跑上次杀死它的测试；
  - `--experimental-test-isolation=none`；
  - `NODE_COMPILE_CACHE`。

### 4.6 两机同步

- 局域网或 USB-C 直连时，用 `mutation:cache sync <host>`（rsync over SSH 加并集合并，不按文件覆盖）。
- 孤立分支 `baseline/mutation` 每晚由 mac-mini 推送一份 `results/`、`selection/`、`ledger/latest.json`、`manifest.json`，用于审计、换机与新 worktree 引导（`mutation:cache pull`）。
- 只有 nightly collect 写孤立分支。GC：删除不被最近 14 天任何 manifest 引用的 envHash。

## 5. PR 增量与 nightly（M7）

### 5.1 PR 内增量

不新增托管 job：`gates -- pr` 里的 `mutation` 门禁在 heavy 通道运行，并启用缓存。

- **范围** = 改动行（`--base <merge-base>`）∪ 测试闭包有变化的文件上、基线里 survived 与 timeout 的变异（用来确认新补的测试确实杀掉了它们）。
- 测试被削弱导致分数下降，由 nightly 的下限判定发现。
- 自限时 15 分钟；超时以退出码 3 报红，不静默通过。
- 判定语义不变：不变量归属文件的改动行上有存活变异，或违反棘轮，即为红。
- 重开 `MUTATION_GATES_ENABLED` 需要用户批准（PLAN §12 D9）。

### 5.2 nightly：两机、每晚冷全量

- **窗口**：用户确认 PST 02:00–06:00 两机空闲。
  - cron `5 10 * * *`（UTC），即 PST 02:05 / PDT 03:05；每片 deadline 为本地 05:45。
  - heavy-nightly 现在 UTC 09:27 启动、上限 240 分钟，会延伸进窗口，需要移到窗口外。
- **机器**：mac-mini 与 macbook 都注册 self-hosted runner，标签 `mutation`。
  - 矩阵 6–8 片，`max-parallel: 2`。self-hosted runner 一次只接一个 job，空闲的机器领下一片；macbook 不在线时由 mac-mini 独自完成。
  - 两机在窗口内保持唤醒：`pmset repeat wakeorpoweron`；macbook 接电源，关闭自动休眠。
- **流程**：
  - plan（mac-mini）；
  - shards：每片 checkout 当晚 sha → 拿 heavy 锁 → `test:mutation --shard k/n --no-cache-read --deadline-at` → 结果写本机缓存 → 上传部分账本；
  - collect（mac-mini，总是运行）：两机缓存同步 → merge → 下限判定（`mutation-full`）→ 缓存核对 → 推孤立分支 → 工单（失败时开、恢复后关）。
- **缓存核对**：把当晚冷跑结果与运行前的缓存逐键比较，同一 envHash 下状态不同即为漂移。漂移数不为零就开工单：要么是全局输入登记表漏项，要么是测试有抖动。PR 与复核会话用的缓存因此每晚都被验证一次。
- **下限**只从冷全量账本生成。
- **预计墙钟**：两机空载时，M3a 范围约 80–110 分钟，全部默认范围约 2–2.5 小时。这是按 M2 与 M3c 的实测推算的，M7 首周用实测替换。范围扩大后若逼近窗口，先按 §4.5 提速；仍不够时，改为“每晚热跑 + 轮转冷验 + 周末冷全量”，需要用户决定。

### 5.3 macbook 注册 runner（用户在 macbook 上执行）

1. 在 GitHub 仓库 Settings → Actions → Runners → New self-hosted runner 选 macOS / ARM64，按页面命令下载并解压 runner。注册令牌只在该页面显示，不要贴进会话或日志。
2. `./config.sh --url https://github.com/leigangzhang/dsh-cowork --token <页面令牌> --labels mutation --name macbook-mutation`，再 `./svc.sh install && ./svc.sh start`，让 runner 作为服务运行。
3. 安装与 `.node-version` 相同的 Node；`git config --global init.defaultBranch main`；准备与 heavy runner 相同的 npm 缓存目录与 `/tmp/dsh-cowork-heavy.lock` 约定。
4. mac-mini 现有的 runner 加 `mutation` 标签：在 Runners 页面编辑标签，或重新执行 `config.sh`。
5. 两机之间建好免密 SSH（局域网或 USB-C 桥接地址），供 `mutation:cache sync` 使用。
6. 验证：手动触发一次 `mutation-nightly` 的 `workflow_dispatch`，确认两台机器各领到一片。

公开仓库使用 self-hosted runner：`mutation-nightly` 只由 `schedule` 与 `workflow_dispatch` 触发，不对 fork PR 运行，沿用 heavy 的现有约束。

## 6. 复核会话的用法

- 同机共享缓存自动生效；跨机前先 `mutation:cache sync`。
- head 变化后只重跑受影响的文件。阶段完成判定的全量运行照常使用默认参数，账本逐条标明 `source: run | cache`。
- 同一 commit 上白天不做整范围冷跑；需要定下限时，等当晚的冷账本。
- 02:00–06:00 窗口内不派需要 heavy 的任务。

## 7. 风险

| 风险 | 处理 |
|---|---|
| 缓存键漏了输入，导致错误复用 | 每晚冷全量做缓存核对；漂移即开工单，补登记 |
| 测试抖动被缓存“冻结” | 缓存核对会暴露，按 #771 的方法修 |
| 超出夜间窗口 | deadline、部分账本加工单；按 §5.2 末尾处理 |
| macbook 休眠或离线 | 动态领片，由 mac-mini 接手；唤醒设置写进 [heavy-run.md](../../../../heavy-run.md) |
| 夏令时 | 单条 UTC cron 会让夏季窗口少一小时；deadline 按本地时间计 |
