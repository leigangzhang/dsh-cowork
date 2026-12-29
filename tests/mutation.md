# 变异测试

变异测试的现行规则：范围、命令、缓存与续跑、分片、状态与分数、存活变异与等价的判定、timeout 复核、基线、门禁、棘轮和完成判定。为什么选自写引擎、算子表的取舍与探针数字见[决策记录](../.agents/notes/implemented/testing/2026-12-09-mutation-testing.md)；本页与代码不一致时以代码为准，并在同一改动里修正本页。处理存活变异与 timeout 的操作步骤见 [test-gaps](../.agents/skills/test-gaps/SKILL.md)。

## 范围

默认范围是 `src/domains/**` 与 `src/store/**`（[engine.mjs](../scripts/lanes/mutation/engine.mjs) 的 `DEFAULT_FILE_PATTERNS`），只变异 TypeScript 源文件，不含 `.d.ts`。范围扩大由当前版本计划决定，并在同一改动里改 `DEFAULT_FILE_PATTERNS` 与门禁的 `inputs`。算子表在 [operators.mjs](../scripts/lanes/mutation/operators.mjs)；不变异类型、JSDoc、日志与错误消息文本、`import` / `export`。

## 命令

| 命令 | 作用 |
|---|---|
| `npm run test:mutation` | 默认范围全量；读本机结果缓存 |
| `npm run test:mutation -- --files '<glob>'` | 指定文件；可重复传，`--files` 不支持 `{a,b}` 花括号 |
| `npm run test:mutation -- --base <ref>` | 只变异相对 `<ref>` 改动的行，并对 `<ref>` 的基线做棘轮检查 |
| `npm run test:mutation -- --no-cache-read` | 冷跑：忽略结果缓存；进度日志仍可用于同 sha 续跑 |
| `npm run test:mutation -- --deadline-minutes <n>` / `--deadline-at <ISO>` | 到点停止派发；写 `complete: false` 的部分账本并退出 3 |
| `npm run test:mutation -- plan --shards <n> [--from <账本>]` | 按上一份账本的逐文件耗时做 LPT 分配，写 `.dsh-cowork/mutation/shard-plan.json` |
| `npm run test:mutation -- --shard <k>/<n> [--plan <path>]` | 只跑计划中的第 k 片，写分片账本 |
| `npm run test:mutation -- merge <账本>... [--plan <path>]` | 校验每个变异恰好一次后合并分片账本 |
| `npm run evidence:mutation-cache -- sync <host>` | 经 rsync/SSH 双向并集合并两机缓存 |
| `npm run evidence:mutation-cache -- pull` | 从孤立分支 `baseline/mutation` 取缺失缓存（只有 nightly collect 写这个分支） |
| `npm run evidence:mutation-cache -- snapshot --out <path>` | 把本机缓存写成运行前索引，nightly 的 plan 用它核对漂移 |
| `npm run evidence:mutation-cache -- verify --ledger <账本> --snapshot <快照>` | 逐键比较冷跑账本与运行前索引；状态不同即漂移，打印每条并非零退出 |
| `--concurrency <n>` | 首轮并发，默认 `min(6, CPU 数 − 1)`（2026-12-12 两台 10 核机器的定标结果：8/10 并发首轮 timeout 明显上升且更慢） |
| `--no-recheck` | 不复核 timeout；这样的账本不能用来定下限，只用于诊断 |
| `--json <path>` | 另存一份账本副本，供门禁读取 |
| `npm run test:mutation -- --floors-from <账本> [--write]` | 用一份冷全量账本提出下限；不带 `--write` 只打印 |

- 每个变异只跑基线覆盖证明会执行到被变异语句的测试文件。
- 每次运行写账本 `.dsh-cowork/mutation/<run-id>.json`（gitignored），逐条带 `source: run | cache` 与 `ordinal`。
- 不用 `/tmp` 下的旁路脚本代替上面的命令：账本、下限和复核都必须能由仓库里的命令复现。

## 缓存与续跑

- 结果缓存在 `~/.cache/dsh-cowork/mutation/{results,selection}/`，同机所有 worktree、会话与 runner 共用；`DSH_MUTATION_CACHE` 可改根目录。每个变异一个 JSON 文件，写入用临时文件加 rename。
- 文件环境哈希 `E(file)` 覆盖引擎格式版本与算子表、`.node-version`、`package-lock.json`、`tsconfig.json`、源文件、该文件每个候选测试的导入闭包，以及 [tools/mutation-inputs.json](../tools/mutation-inputs.json)（测试通过 fs 或 spawn 使用、import 图看不到的路径）。任一输入变化，该文件的全部变异失效。
- 变异键是 `H(E(file), operator, fingerprint, ordinal)`；`ordinal` 是同一文件里相同 fingerprint 的出现序号。
- 只缓存复核后的最终状态：`invalid`、未复核的首轮 timeout、`--no-recheck` 的结果都不入缓存。每个判定后立即写缓存；热跑执行数为 0。
- 冷跑（`--no-cache-read`）按 sha 与范围写进度日志；中途被杀后同一 sha 再跑同一命令，只补未完成的变异。成功完成后日志标记完成，下一次冷跑重新执行全部。
- 选择缓存按测试文件拆分，键覆盖选择格式、Node 版本、覆盖范围、该测试的导入闭包与全局输入；只有键变了的测试重跑覆盖基线。

## 分片与合并

- `plan` 按上一份账本的逐文件耗时降序分配；单个文件超过总量的 `1/n` 时按 `ordinal` 区间拆开。没有上一份账本时按变异数加权。
- 计划的并集必须等于范围且两两不相交；`npm run check:repo-rules` 在真实范围上校验这条契约，`plan` 写盘前也校验一次。
- `--shard` 只运行计划中的一片；分片账本 `complete: true` 且带 `shard: { index, total }`。
- `merge` 要求片数、片号齐全且各片 `complete`，然后按计划顺序合并；缺一片、重复一片、多一个变异或少一个变异都非零退出。合并后的账本才是下限与全量门禁的输入。
- `tools/mutation-baseline.json` 的数值只能由冷全量（或合并后的冷全量）账本经 `--floors-from --write` 生成。

## nightly（两机）

- [mutation-nightly.yml](../.github/workflows/mutation-nightly.yml) 只由 `schedule`（cron `5 10 * * *`，PST 02:05 / PDT 03:05）与 `workflow_dispatch` 触发；fork PR 不会在 self-hosted 上运行。每片在当晚本地 05:45 前结束。
- 拓扑：每台机器各有一个 `[self-hosted, heavy]` heavy runner（只接 heavy job）和一个 `[self-hosted, mutation]` mutation runner；mac-mini 的 mutation runner 另带 `mutation-hub` 标签，`plan`、`collect` 精确使用 `[self-hosted, mutation, mutation-hub]`，普通分片使用 `[self-hosted, mutation]`。两台机器的 `heavy` 与 `mutation` 任务可同时运行，因此 npm 缓存分目录：heavy 用 `~/.cache/dsh-cowork/npm`，mutation 用 `~/.cache/dsh-cowork/mutation-npm`；两者只测量并清理自己的目录。
- job 不从 GitHub 取仓库：plan 从 mac-mini 本地 checkout 取当晚 sha（本地已有对象就跳过 fetch），把 worktree rsync 给 macbook，每片从本机 stage 复制。之后 plan 合并两机缓存、快照运行前索引、`plan --shards 6` 写本次 run 的 plan，经 SSH 交给 macbook。
- 矩阵 6 片、`max-parallel: 2`：每片 checkout 当晚 sha，直接运行 `npm run test:mutation -- --shard k/6 --plan <本次 plan> --no-cache-read --deadline-at <当晚 05:45>`（不拿机器级 heavy 锁），结果写本机缓存，账本与运行信息落到 `~/.cache/dsh-cowork/mutation/nightly/<run>/`。
- collect（mac-mini，`if: always()`）再同步缓存并取回 macbook 的账本，`merge` 得完整账本（缺片、重复、部分账本都失败）并判下限；`evidence:mutation-cache verify` 用运行前快照逐键比较冷跑结果，漂移非零即开工单，逐条列出缓存状态、冷跑状态与来源文件。
- 只有 collect 写孤立分支 `baseline/mutation`：`results/`、`selection/` 并集复制，加 `ledger/latest.json`、`manifest.json` 与 `manifest/<日期>.json`；14 天内没有 manifest 引用的 `results/<envHash>` 被清理，`evidence:mutation-cache pull` 从这两个缓存目录取缺失条目。
- 分片缺失、merge 不过、下限跌破、漂移非零或推分支失败时开或更新 `mutation-nightly` 工单，恢复后评论并关闭；macbook 离线时 mac-mini 的 mutation-hub runner 独自跑，到 05:45 未完成的片写部分账本并开工单。分片派出后 macbook 掉线或分片重跑不会自动回退到 mac-mini。
- 分片重跑：`gh run rerun --failed` 在同一 run 上重跑失败 job，复用原 run 的 plan 输出且不重跑 plan、不重算 `shards_runs_on`。重跑的分片若落到没有当晚 stage 的机器，会因缺少 stage 失败；不要依赖自动回退，需要时重新 dispatch 整个 nightly。

## 状态与分数

| 状态 | 含义 |
|---|---|
| `killed` | 所选测试失败 |
| `survived` | 所选测试全部通过 |
| `timeout` | 复核后仍超时：变异让被测代码挂住，测试能发现 |
| `equivalent` | 命中基线里登记的等价变异，不运行 |
| `invalid` | 变异后无法解析，属于算子缺陷，留在分母里 |

- 子进程加 `--test-concurrency=1`，避免每个 `node --test` 再按文件起子进程造成过订阅。
- 首轮超时是 `max(2s, 所选测试基线时长 × 放大系数 × 3 + 2s)`；放大系数取最近已判定变异 `实测时长 ÷ 基线` 的滑动中位数，至少 8 个样本后生效，上限 4。首轮结束后，运行用 2 个 worker、`max(60s, 首轮超时 × 2)` 重跑每个 timeout，按重跑结果定状态；被重跑的变异在账本里带 `recheckedFrom: "timeout"`，`summary.rechecked` 是重跑数。复核不采用放大系数。
- 分数 = `(killed + timeout) / (mutants − equivalent)`。账本分数、门禁和下限用同一个公式；下限的 `killed` 同样计入复核后的 timeout。

## 存活变异的处置

按下面的顺序处理每个存活变异，前一步成立就不进入下一步：

1. **补行为测试**：断言被测代码拥有、返回、持久化或拒绝的东西。手工应用该变异后跑这条测试，确认它失败，把命令写进提交说明或报告。
2. **删死代码**：能证明该分支到不了或该语句多余时删除；不改变行为，有调用方的代码不删。
3. **登记等价**：符合下一节的类别时登记。
4. **登记测试债务**：确实存在但这一步不补的缺口，用 `floorExceptions` 的 `test-debt` 写明退出条件。**难测不等于等价**。
5. **停下报告**：变异暴露的是行为缺陷时，不在变异测试的改动里修。

## 等价判定

等价变异指对任何输入都不改变可观察行为的变异。每条登记 `{ file, operator, fingerprint, category, reason, reviewedBy, exitWhen }`：

| `category` | 成立条件 | `reason` 要写 |
|---|---|---|
| `semantic-identity` | 取值域使两种写法对所有输入结果相同 | 取值域从哪里来 |
| `redundant-guard` | 同一条件已在别处守住 | 守住它的代码位置 `file:line` |
| `unreachable-branch` | 类型或不变量证明分支到不了 | 证明它的类型或不变量 |
| `unclassified` | 只给本规则之前已入库的登记 | — |

- 下列理由不构成等价，要补测试（必要时做故障注入）或登记测试债务：只在崩溃、竞态或 I/O 失败时有差别；依赖本机平台或文件系统（例如目录项顺序）；夹具难构造；只影响错误文案或日志。
- `reviewedBy` 写独立评审者，不写做登记的执行会话；`exitWhen` 写什么事实出现后该登记失效。
- 新登记不能用 `unclassified`（按改动门禁对 base 检查）；已有的 `unclassified` 登记在下一次处理该文件时归类或删除。

## 基线

[tools/mutation-baseline.json](../tools/mutation-baseline.json) 入库，`npm run check:repo-rules` 校验它的结构：

- `floors`：逐文件 `{ score, mutants, killed }`，`score` 必须与 `killed / mutants` 一致到一位小数，源文件必须存在。
- `equivalent`：见上一节。`fingerprint` 是算子名、被替换片段的规范化文本、所在语句的规范化文本三者 SHA-256 的前 16 位，只改行号不会让登记失效；一次运行里没有匹配到任何变异的登记会被列为 stale。
- `floorExceptions`：下调下限的结构化例外，见「棘轮」。
- `invariantOwnerFiles`：某个 critical / high 不变量的检查证据测试直接执行到的源文件。

下限只由 `--floors-from <账本> --write` 生成：账本必须是全量范围、`complete: true`、复核过 timeout，且不含 `source: cache` 的变异（分片账本要先 `merge`）；命令只上调或新增下限，账本值更低时保留原下限并打印 `KEEP`。

## 门禁状态

变异门禁**默认开启**：`pr`、`record` 与 `heavy` 调度 `mutation`。PR 由 heavy 通道执行，读机器级缓存，`--deadline-minutes 15`，超时以退出码 3 报红。全量运行不在门禁图里：[mutation-nightly.yml](../.github/workflows/mutation-nightly.yml) 在两台机器上分片执行，collect 用合并后的冷账本判下限（见「nightly」）。引擎、算子、[tools/mutation-baseline.json](../tools/mutation-baseline.json) 与 `npm run test:mutation` 始终保留。

开关是 [graph.mjs](../tools/gates/graph.mjs) 的具名常量 `MUTATION_GATES_ENABLED`，聚合列表由 `buildModes` 按 `MUTATION_MODE_GATES` 生成。关闭时把这个常量改为 `false`，聚合列表无需改动：`pr`、`record`、`heavy` 不再调度 `mutation`，其余门禁与手动运行不变，本文与 `tools/workflow.json` 的证据标记按关闭状态同步。`nightly` 在两种状态下都不含变异门禁。不跑变异也能验证状态：

- 开启时（当前提交）：`npm run gates -- pr --dry-run`、`-- record --dry-run` 与 `-- heavy --dry-run` 列出 `mutation`；
- 关闭时：三者都不含 `mutation`；两种状态下 `-- nightly --dry-run` 都不含任何变异门禁。

`npm run check:repo-rules` 校验开关、`buildModes` 与 `MODES` 的一致性；`npm run check:rules-self-test` 覆盖关闭与打开两种状态。

## 门禁

下表是开关打开时 `mutation` 的调度与红的条件，定义在 [graph.mjs](../tools/gates/graph.mjs)，`reuse: 'never'`；按改动的运行不比较下限，因为部分运行的分数与整文件下限不可比。

| 门禁 | 聚合 | 红的条件 |
|---|---|---|
| `mutation`（按改动，`--base {base}`，heavy 通道） | `pr`、`record`、`heavy` | 不变量归属文件的改动行上有存活变异；或基线相对 base 违反棘轮 |

全量的下限判定不经过门禁图：`merge` 对合并后的冷账本逐文件比较 `floors`，低于下限即非零退出；nightly 的 collect 用它判绿。

## 棘轮

- 分数下限只能上调。下调必须带结构化例外 `{ file, from, to, kind: 'measurement-noise' | 'test-debt', reason, exitWhen, reviewedBy }`；删除仍存在的源文件的下限也不允许。`measurement-noise` 必须附复核账本的 run id。
- 新登记的等价必须有 `unclassified` 以外的类别。
- 两条都由按改动运行（`npm run test:mutation -- --base <ref>`，无论经门禁还是手动）的 `ratchetProblems` 执行；`npm run check:repo-rules` 只校验结构。等价数量计入发布报告，新增登记由评审逐条看。

## 完成判定

一个处理存活变异的阶段，在同时满足下面几条时才算完成：

- 最终 head 上，用默认参数跑完目标范围的全量运行，`survived = 0`，timeout 已复核；
- 下限由这份账本经 `--floors-from --write` 生成，`npm run check:repo-rules` 通过；
- 新增的等价登记都有类别和独立评审者，报告写明等价数量与剩余的 `unclassified` 数量。
