# Decision: 变异测试的 timeout 复核、等价类别与下限生成

Status: implemented
Date: 2026-12-10
Class: testing

## Problem

[M1 决策](2026-12-09-mutation-testing.md)定下了引擎、基线和门禁，但处理存活变异和 timeout 没有可执行的统一标准，M3a 的五段执行会话各自定口径：

- **同一个 timeout 有两种算法。** 引擎的账本分数把 timeout 记为已发现（`killed + timeout`）；M3a 用 `/tmp/m3a4/floors-from-ledgers.mjs` 算下限时只计 `killed`。按下限自己的口径，`src/store/schema.ts` 的下限是 99（598/604），最终账本 `2026-12-11T00-55-08Z` 只杀死 588 个、另有 16 个 timeout，门禁却因为把 timeout 当发现而放行。
- **timeout 多半是负载噪声。** 默认 8 个 worker 的全范围账本 `2026-12-10T22-01-35Z` 有 664 个 timeout（requests 域 552 个）；同一范围用 6 个 worker、固定 60s 超时的 `2026-12-11T00-55-08Z` 只剩 58 个。M2 首轮记录过 743 个。
- **下限和对照运行靠私有脚本**（`/tmp/m3a4/run-scope.mjs`、`floors-from-ledgers.mjs`），不在仓库里，机器重启后无法复现。
- **棘轮没有接入任何门禁。** `ratchetProblems` 只在自测里运行，`npm run check` 只做静态校验，下调下限不会被任何门禁拦下。
- **等价登记没有判定标准。** M3a 从 0 登记到 155 条，`reviewedBy` 都是执行会话自己；部分理由是「只影响崩溃」「本机 APFS 按名排序」「只在竞态窗口可达」，按常理不构成等价。
- **MacBook 上的运行器整轮崩溃。** 超时杀进程组时收到 `EPERM`，`killGroup` 只容忍 `ESRCH`，异常从 `setTimeout` 回调抛出，整轮账本丢失。

## Decision

- **timeout 自动复核。** 首轮结束后，`recheckTimeouts`（[engine.mjs](../../../../scripts/evidence/mutation/engine.mjs)）用至多 2 个 worker、`recheckTimeoutMs = max(60s, 首轮超时 × 2)` 重跑每个 timeout，状态以重跑结果为准；账本行带 `recheckedFrom: "timeout"`，`summary.rechecked` 记重跑数。`--no-recheck` 关闭复核，这样的账本不能定下限。
- **一个公式。** 账本分数、两个门禁和下限都用 `(killed + timeout) / (mutants − equivalent)`；复核后剩下的 timeout 视为测试能发现的挂起。
- **下限由账本命令生成。** `npm run test:mutation -- --floors-from <账本> [--write]`（`floorsFromLedger`，[baseline.mjs](../../../../scripts/evidence/mutation/baseline.mjs)）只上调或新增下限；账本值更低时保留原下限并打印 `KEEP`；拒绝按改动账本与未复核账本。`--concurrency <n>` 取代 `/tmp` 下的并发旁路。
- **棘轮进入按改动门禁。** `mutation` 门禁（`pr`、`record`）读取 `git show <base>:tools/mutation-baseline.json`，执行 `ratchetProblems`：无例外的下调、删除仍存在文件的下限、以及 base 里没有的 `unclassified` 等价登记都会变红。
- **等价登记带类别。** `category` ∈ `semantic-identity`、`redundant-guard`、`unreachable-branch`、`unclassified`；`unclassified` 只给本决定之前入库的 155 条，新登记必须选前三类之一。崩溃或竞态才有差别、依赖平台、夹具难构造、只影响错误文案，这些都不构成等价（[tests/mutation.md](../../../../tests/mutation.md)）。
- **`killGroup` 容忍 `EPERM`。** 和 `ESRCH` 一样视为进程组已无法再发信号，该变异仍记为 timeout；其他 errno 照旧抛出。
- **规则只放一处。** 现行规则在 [tests/mutation.md](../../../../tests/mutation.md)，测试缺口与棘轮的通用规则在 [docs/testing.md](../../../../docs/testing.md) 的 `## Test gaps`、`## Ratchets and exceptions`；操作步骤在 [test-gaps](../../../skills/test-gaps/SKILL.md) 技能。本决定替换 M1 第 5 节「`score = killed / mutants`」的分数口径与第 7 节「由基线校验拒绝下调」的执行方式。

## Invariant impact

不改变任何产品承诺，也不新增产品不变量：变更只涉及测试工具、基线格式与评审规则。`invariants.json` 里 `mutation` 类控制所证明的检查不变；`check:self-test` 的变异反例从 3 个增至 4 个（新等价无类别即红）。

## Alternatives considered

**只计 killed，timeout 一律不算发现。** 被否决：确实让被测代码挂住的变异（如循环条件）也会被算作存活，逼执行会话为它登记等价或例外；而复核能把噪声与真实挂起分开。

**固定降低并发或固定 60s 超时，不做复核。** 被否决：M3a 的对照只说明 6 个 worker 加 60s 噪声更少，不能证明在别的机器、别的负载下没有噪声；复核把判断落到每个 timeout 上，并发仍可用 `--concurrency` 调。是否把默认并发从 8 降下来，留待复核数据积累后再定。

**下调下限也自动写入。** 被否决：下调需要说明原因（噪声还是测试债务），这是人写的结构化例外，命令只打印 `KEEP`。

**把 155 条既有等价逐条归类后再合并本规则。** 被否决：归类是对 M3a 结果的审计，属于后续阶段；先用 `unclassified` 标出它们、用棘轮挡住新增，标准即可先生效。

**把棘轮放进 `npm run check`。** 被否决：`check` 没有 base 引用，在浅克隆与发布 CI 上也拿不到；按改动门禁天然带 `{base}`。

## Consequences

- 一次运行的时长随 timeout 数量增加。按 `2026-12-10T22-01-35Z`（8 个 worker、664 个 timeout）估算，复核在全是噪声时约 96 分钟、全是挂起时约 351 分钟；按 `2026-12-11T00-55-08Z`（6 个 worker、58 个）估算约 4–58 分钟。估算用同文件已杀死变异的中位时长，未经实测。nightly 的全量时长若明显超过 4 小时，重估默认并发。
- 换成新口径后，nightly 是否仍然达到下限，取决于复核结果。按 `2026-12-11T00-55-08Z` 只算 killed 的下界：`src/store/schema.ts` 是 588/604（97.4%，下限 99），16 个 timeout 中至少 10 个要在复核后仍被发现；`src/store/inbox.ts` 是 43/48（89.6%，下限 89.6），已经等于下限，5 个 timeout 一个都不必在复核后仍被发现。该账本里 `src/store/request-store.ts` 另有 1 个存活变异（killed 63/64，98.4%，下限 100）；它在该账本之后由定向账本 `2026-12-11T03-36-20Z` 登记为等价（83 mutants、63 killed、0 survived、20 equivalent），基线分母回到 63、分数 100，且没有 timeout，复核与它无关。其余文件只算 killed 均达到下限。低于下限时按 [tests/mutation.md](../../../../tests/mutation.md) 处理，不静默下调。
- 155 条 `unclassified` 等价仍未审计；下一次处理该文件的阶段负责归类或删除。
- 门禁不能判断 `reason` 是否成立，也不能判断 `reviewedBy` 是否独立；这两点靠 `code-review` 的变异条目约束。
- `ratchetProblems` 只在按改动运行时执行；不跑 `gates -- pr` 或 `record` 的改动不受棘轮约束。

## Testing

- [A1] 首轮超时过短时，复核找到真实状态（全部 `killed`、带 `recheckedFrom`）；真正挂起的变异复核后仍为 `timeout`；`--no-recheck` 的账本没有 `recheckedFrom` — `tests`
- [A2] 按改动运行对 base 基线执行棘轮：无例外的下调让 `runMutation` 的 `problems` 非空、exit 1 — `mutation-scope`
- [A3] 新增 `unclassified` 等价让棘轮变红，base 已有的保持绿色，带类别的新登记为绿色；`check:self-test` 有对应反例 — `workflow`
- [A4] `category` 缺失或不在枚举里时基线静态校验报错 — `workflow`
- [A5] `floorsFromLedger` 只上调或新增下限，`KEEP` 较低值，拒绝按改动账本与未复核账本；CLI 只在 `--write` 时写文件 — `tests`
- [A6] `killGroup` 忽略 `EPERM` 与 `ESRCH`，其他 errno 照旧抛出 — `tests`
- [A7] 复核在真实宿主上的耗时与 nightly 结果：unpinned。CI 与 heavy 都不运行变异门禁，只能由合并前 `schema.ts`/`inbox.ts` 的定向运行和合并后的第一次 nightly 确认 — `mutation-scope`

A1–A6 的用例都在 [tests/guards/mutation.test.mjs](../../../../tests/guards/mutation.test.mjs)。
