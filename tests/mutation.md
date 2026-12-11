# 变异测试

变异测试的现行规则：范围、命令、状态与分数、存活变异与等价的判定、timeout 复核、基线、门禁、棘轮和完成判定。为什么选自写引擎、算子表的取舍与探针数字见[决策记录](../.agents/notes/implemented/testing/2026-12-09-mutation-testing.md)；本页与代码不一致时以代码为准，并在同一改动里修正本页。处理存活变异与 timeout 的操作步骤见 [test-gaps](../.agents/skills/test-gaps/SKILL.md)。

## 范围

默认范围是 `src/domains/**` 与 `src/store/**`（[engine.mjs](../scripts/evidence/mutation/engine.mjs) 的 `DEFAULT_FILE_PATTERNS`），只变异 TypeScript 源文件，不含 `.d.ts`。范围扩大由当前版本计划决定，并在同一改动里改 `DEFAULT_FILE_PATTERNS` 与门禁的 `inputs`。算子表在 [operators.mjs](../scripts/evidence/mutation/operators.mjs)；不变异类型、JSDoc、日志与错误消息文本、`import` / `export`。

## 命令

| 命令 | 作用 |
|---|---|
| `npm run test:mutation` | 默认范围全量 |
| `npm run test:mutation -- --files '<glob>'` | 指定文件；可重复传，`--files` 不支持 `{a,b}` 花括号 |
| `npm run test:mutation -- --base <ref>` | 只变异相对 `<ref>` 改动的行，并对 `<ref>` 的基线做棘轮检查 |
| `--concurrency <n>` | 首轮并发，默认 `min(8, CPU 数 − 1)` |
| `--no-recheck` | 不复核 timeout；这样的账本不能用来定下限，只用于诊断 |
| `--json <path>` | 另存一份账本副本，供门禁读取 |
| `npm run test:mutation -- --floors-from <账本> [--write]` | 用一份全量账本提出下限；不带 `--write` 只打印 |

- 每个变异只跑基线覆盖证明会执行到被变异语句的测试文件（选择缓存 `.dsh-cowork/mutation/selection-cache.json`）。
- 每次运行写账本 `.dsh-cowork/mutation/<run-id>.json`（gitignored），记录实际并发；不同并发的时长不可比较。
- 不用 `/tmp` 下的旁路脚本代替上面的命令：账本、下限和复核都必须能由仓库里的命令复现。

## 状态与分数

| 状态 | 含义 |
|---|---|
| `killed` | 所选测试失败 |
| `survived` | 所选测试全部通过 |
| `timeout` | 复核后仍超时：变异让被测代码挂住，测试能发现 |
| `equivalent` | 命中基线里登记的等价变异，不运行 |
| `invalid` | 变异后无法解析，属于算子缺陷，留在分母里 |

- 首轮超时是 `max(2s, 所选测试基线时长 × 3 + 2s)`。首轮结束后，运行用 2 个 worker、`max(60s, 首轮超时 × 2)` 重跑每个 timeout，按重跑结果定状态；被重跑的变异在账本里带 `recheckedFrom: "timeout"`，`summary.rechecked` 是重跑数。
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

[tools/mutation-baseline.json](../tools/mutation-baseline.json) 入库，`npm run check` 校验它的结构：

- `floors`：逐文件 `{ score, mutants, killed }`，`score` 必须与 `killed / mutants` 一致到一位小数，源文件必须存在。
- `equivalent`：见上一节。`fingerprint` 是算子名、被替换片段的规范化文本、所在语句的规范化文本三者 SHA-256 的前 16 位，只改行号不会让登记失效；一次运行里没有匹配到任何变异的登记会被列为 stale。
- `floorExceptions`：下调下限的结构化例外，见「棘轮」。
- `invariantOwnerFiles`：某个 critical / high 不变量的检查证据测试直接执行到的源文件。

下限只由 `--floors-from <账本> --write` 生成：账本必须是全量范围、复核过 timeout；命令只上调或新增下限，账本值更低时保留原下限并打印 `KEEP`。

## 门禁状态

变异门禁**默认关闭**：`pr` 与 `record` 不调度 `mutation`，`nightly` 不调度 `mutation-full`。原因是按改动运行对每个 PR 都过重，全量运行可能超过 nightly 的超时上限。引擎、算子、[tools/mutation-baseline.json](../tools/mutation-baseline.json) 与 `npm run test:mutation` 全部保留，仍可手动运行。

开关是 [graph.mjs](../tools/gates/graph.mjs) 的具名常量 `MUTATION_GATES_ENABLED`（当前 `false`），聚合列表由 `buildModes` 按 `MUTATION_MODE_GATES` 生成。重开只改这一个常量：`pr`、`record` 恢复 `mutation`，`nightly` 恢复 `mutation-full`，阻断语义随之恢复。不跑变异也能验证状态：

- 关闭时：`npm run gates -- pr --dry-run` 和 `-- record --dry-run` 不含 `mutation`，`-- nightly --dry-run` 不含 `mutation-full`；
- 打开时：三者恢复列出对应门禁。

`npm run check` 校验开关、`buildModes` 与 `MODES` 的一致性；`npm run check:self-test` 覆盖关闭与打开两种状态。

## 门禁

下表是开关打开时的调度与红的条件。两个门禁都定义在 [graph.mjs](../tools/gates/graph.mjs)，`reuse: 'never'`；按改动的运行不比较下限，因为部分运行的分数与整文件下限不可比。

| 门禁 | 聚合 | 红的条件 |
|---|---|---|
| `mutation`（按改动，`--base {base}`） | `pr`、`record` | 不变量归属文件的改动行上有存活变异；或基线相对 base 违反棘轮 |
| `mutation-full`（全量） | `nightly` | 任一文件的账本分数低于它的下限 |

## 棘轮

- 分数下限只能上调。下调必须带结构化例外 `{ file, from, to, kind: 'measurement-noise' | 'test-debt', reason, exitWhen, reviewedBy }`；删除仍存在的源文件的下限也不允许。`measurement-noise` 必须附复核账本的 run id。
- 新登记的等价必须有 `unclassified` 以外的类别。
- 两条都由按改动运行（`npm run test:mutation -- --base <ref>`，无论经门禁还是手动）的 `ratchetProblems` 执行；`npm run check` 只校验结构。等价数量计入发布报告，新增登记由评审逐条看。

## 完成判定

一个处理存活变异的阶段，在同时满足下面几条时才算完成：

- 最终 head 上，用默认参数跑完目标范围的全量运行，`survived = 0`，timeout 已复核；
- 下限由这份账本经 `--floors-from --write` 生成，`npm run check` 通过；
- 新增的等价登记都有类别和独立评审者，报告写明等价数量与剩余的 `unclassified` 数量。
