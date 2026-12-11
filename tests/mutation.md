# 变异测试

变异测试的现行规则：范围、命令、状态与分数、基线、门禁与棘轮。为什么选自写引擎、算子表的取舍与探针数字见[决策记录](../.agents/notes/implemented/testing/2026-12-09-mutation-testing.md)；本页与代码不一致时以代码为准，并在同一改动里修正本页。

## 范围

默认范围是 `src/domains/**` 与 `src/store/**`（[engine.mjs](../scripts/evidence/mutation/engine.mjs) 的 `DEFAULT_FILE_PATTERNS`），只变异 TypeScript 源文件，不含 `.d.ts`。范围扩大由当前版本计划决定，并在同一改动里改 `DEFAULT_FILE_PATTERNS` 与门禁的 `inputs`。算子表在 [operators.mjs](../scripts/evidence/mutation/operators.mjs)；不变异类型、JSDoc、日志与错误消息文本、`import` / `export`。

## 命令

| 命令 | 作用 |
|---|---|
| `npm run test:mutation` | 默认范围全量 |
| `npm run test:mutation -- --files '<glob>'` | 指定文件；可重复传，`--files` 不支持 `{a,b}` 花括号 |
| `npm run test:mutation -- --base <ref>` | 只变异相对 `<ref>` 改动的行 |
| `--json <path>` | 另存一份账本副本，供门禁读取 |

- 每个变异只跑基线覆盖证明会执行到被变异语句的测试文件（选择缓存 `.dsh-cowork/mutation/selection-cache.json`）。
- 每个变异的超时是 `max(2s, 所选测试基线时长 × 3 + 2s)`；并发默认 `min(8, CPU 数 − 1)`，账本记录实际并发，不同并发的时长不可比较。
- 每次运行写账本 `.dsh-cowork/mutation/<run-id>.json`（gitignored，`<run-id>` 为 UTC 时间戳），含 `summary`、`perFile`、逐变异的 `status`、`fingerprint` 与所跑测试。

## 状态与分数

| 状态 | 含义 |
|---|---|
| `killed` | 所选测试失败 |
| `survived` | 所选测试全部通过 |
| `timeout` | 超过该变异的超时被杀 |
| `equivalent` | 命中基线里登记的等价变异，不运行 |
| `invalid` | 变异后无法解析，属于算子缺陷，留在分母里 |

账本分数 = `(killed + timeout) / (mutants − equivalent)`，即 timeout 记为已发现、但在账本里单独计数。基线 `floors` 的 `score` = `killed / mutants`，其中 `mutants` 已排除等价变异。

## 基线

[tools/mutation-baseline.json](../tools/mutation-baseline.json) 入库，`npm run check` 校验它的结构：

- `floors`：逐文件 `{ score, mutants, killed }`，`score` 必须与 `killed / mutants` 一致到一位小数，源文件必须存在。
- `equivalent`：每条 `{ file, operator, fingerprint, reason, reviewedBy, exitWhen }`。`fingerprint` 是算子名、被替换片段的规范化文本、所在语句的规范化文本三者 SHA-256 的前 16 位，只改行号不会让登记失效；一次运行里没有匹配到任何变异的登记会被列为 stale。
- `floorExceptions`：下调下限的结构化例外，见「棘轮」。
- `invariantOwnerFiles`：某个 critical / high 不变量的检查证据测试直接执行到的源文件。

## 门禁

| 门禁 | 聚合 | 红的条件 |
|---|---|---|
| `mutation`（按改动，`--base {base}`） | `pr`、`record` | 不变量归属文件的改动行上有存活变异；其他文件只报告 |
| `mutation-full`（全量） | `nightly` | 任一文件的账本分数低于它的下限 |

两个门禁都定义在 [graph.mjs](../tools/gates/graph.mjs)，`reuse: 'never'`；按改动的运行只看存活数，不比较下限，因为部分运行的分数与整文件下限不可比。

## 棘轮

- 分数下限只能上调。下调必须带结构化例外 `{ file, from, to, kind: 'measurement-noise' | 'test-debt', reason, exitWhen, reviewedBy }`；删除仍存在的源文件的下限也不允许。比较 base 的 `ratchetProblems`（[baseline.mjs](../scripts/evidence/mutation/baseline.mjs)）目前没有接入门禁：`npm run check` 只校验例外的结构与它是否对得上当前下限，下调由评审对照 base 检查。
- 新增等价登记也是一条例外：除 `{ file, operator, fingerprint, reason }` 外还要 `reviewedBy` 与 `exitWhen`，数量计入发布报告。等价数量只减不增——新登记让等价数量上升时，同时删除一条旧登记或说明为什么不能。这一条由评审执行，基线校验不检查。
