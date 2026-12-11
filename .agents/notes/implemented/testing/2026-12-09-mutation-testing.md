# Decision: 变异测试的引擎、算子、门禁与棘轮

Status: implemented
Date: 2026-12-09
Class: testing

## Problem

V0.6 的 G3 要求「变异测试可用且能失败」。今天仓库里只有 13 个 `kind = mutation` 的负向控制：每个控制证明一条已经存在的检查能失败，但不回答被测代码里有多少逻辑没有测试约束。没有这个度量，M3a/M3b 无法判断哪些测试值得补，也无法把「测试执行过这段代码」和「测试约束了这段行为」分开。

计划 §4.4 把引擎决定点 D3 留给 M1：默认方案 A（用已有 `typescript` 依赖解析 AST），当探针的全量估算超过 60 分钟、或自写引擎超过 900 行时改选方案 B（StrykerJS）。D3 已定为方案 A，M1 的真实数字是它是否仍然成立的唯一证据。

## Decision

### 1. 引擎

选方案 A：`scripts/evidence/mutation.mjs` 用 devDependency 里的 `typescript` 解析源码，按下面的算子表生成变异，复用 [negative-controls.mjs](../../../../scripts/evidence/negative-controls.mjs) 的复制树机制（复制 `src/`、`tests/`、`package.json`，`node_modules` 以符号链接共享），每个变异只跑基线覆盖证明会执行到该源文件的测试文件。

方案 A 的数字见第 8 节。它没有触发 §4.4 的任何一个切换条件：外推全量约 39 分钟（上限 60），引擎估计 750–850 行（上限 900）——探针核心 356 行（生成器 165、运行器 191），M2 再加改动行选择、缓存、账本、基线校验、棘轮和门禁接入约 400–500 行，不含测试。2026-12-09 的 D3 选择在探针数字下仍然成立。若 M2 的第一次全量运行实测超过 60 分钟，按 §4.4 重新报告用户，由用户决定改选 B，不自行切换。

### 2. 算子表（首批）

| 算子 | 变异 | 例子 |
|---|---|---|
| `comparison-boundary` | `<` ↔ `<=`、`>` ↔ `>=` | `score < ROUTE_THRESHOLD` → `score <= ROUTE_THRESHOLD` |
| `equality-negation` | `===` ↔ `!==` | `topic.status === 'resolved'` → `!==` |
| `logical` | `&&` ↔ `||` | `a && b` → `a || b` |
| `logical-not` | 去掉 `!` | `!seen.has(token)` → `seen.has(token)` |
| `condition-true` | 条件替换为 `true` | `if (focus !== null)` → `if (true)` |
| `condition-false` | 条件替换为 `false` | `if (room <= 0)` → `if (false)` |
| `arithmetic` | `+` ↔ `-` | `budget - prefix.length` → `budget + prefix.length` |
| `boolean-return-flip` | `return true` ↔ `return false` | 仅字面量布尔返回值 |
| `delete-guard` | 删除 `if (...) return ...` / `throw ...`（无 `else`） | 删除 `if (topicId === null) return null` |
| `delete-call` | 删除无返回值的调用语句 | 删除 `known.add(token)` |
| `nullish-fallback` | `a ?? b` → `a` | 去掉兜底值 |

不变异：类型、JSDoc、日志与错误消息文本、`import` / `export`。条件替换覆盖 `if`、`while`、`do-while`、`for` 的条件和三元表达式；`delete-call` 只删由块或源文件直接拥有的调用语句，避免产生没有 block 的悬空 `if`/`for` 体。

### 3. 测试选择与缓存

对每个源文件，先用一次带 `NODE_V8_COVERAGE` 的基线运行，逐个测试文件记录它是否执行了该源文件的任意一行；执行到的测试文件构成该源文件的测试集。每个变异只跑这个集合，超时取该集合基线时长 × 3 + 2 秒，超时计为杀死并单列。

选择结果按输入哈希缓存：键是源文件内容、集合内每个测试文件内容、Node 版本（行号保持的类型剥离取决于它）的 SHA-256，值是 `{ sourceFile: [testFiles] }`。门禁通道对整次运行的结果复用同一套输入哈希规则：`inputs` 覆盖被变异范围、测试、运行器、基线文件、`package.json`/锁文件；带 `--base` 的按改动运行不入复用键（与 `code-health` 同理），全量运行可复用。

### 4. 范围

| 阶段 | 路径 | 规模 |
|---|---|---|
| M2 基线 | `src/domains/**`、`src/store/**` | 38 个文件，约 1.43 万行 |
| V0.7 起 | 迁入的 `src/domains/plan/**`、`src/domains/document/**`、`src/protocol/**` 中的函数 | 随 L4、L5 自动纳入 |
| 以后再定 | `src/platform/**`、`src/tools/**` 的纯函数部分 | 不在本版 |

### 5. 账本与基线

每次运行写 `.dsh-cowork/mutation/<run-id>.json`（gitignored）。`<run-id>` 是 UTC 时间戳；按改动运行记录 base 与改动行。

```json
{
  "formatVersion": 1,
  "runId": "2026-12-09T14-54-40Z",
  "base": "83c67d4",
  "mode": "files",
  "startedAt": "2026-12-09T14:54:40.068Z",
  "selection": {
    "src/domains/routing/routing.ts": ["tests/domains/routing/routing.test.mjs"]
  },
  "summary": {
    "mutants": 310, "killed": 234, "survived": 76,
    "equivalent": 25, "timeout": 0, "invalid": 0, "durationMs": 133570
  },
  "mutants": [{
    "id": "src/domains/routing/routing.ts#12",
    "file": "src/domains/routing/routing.ts",
    "line": 330, "column": 32, "endLine": 330, "endColumn": 34,
    "operator": "comparison-boundary",
    "fingerprint": "3c1f0a9e5b7d2a64",
    "status": "survived",
    "durationMs": 280,
    "tests": ["tests/domains/routing/routing.test.mjs"]
  }]
}
```

`tools/mutation-baseline.json`（入库）保存逐文件分数下限、等价变异清单，以及 M3a 生成的「不变量归属文件」清单：

```json
{
  "formatVersion": 1,
  "updatedAt": "2026-12-09",
  "floors": {
    "src/domains/routing/routing.ts": { "score": 87.6, "mutants": 177, "killed": 155 }
  },
  "equivalent": [{
    "file": "src/domains/routing/routing.ts",
    "operator": "condition-false",
    "fingerprint": "3c1f0a9e5b7d2a64",
    "reason": "room 为 0 时循环条件 additions.length >= room 立即成立，删除 room <= 0 守卫后仍返回 topic"
  }],
  "invariantOwnerFiles": []
}
```

`mutants` 是排除等价变异后的分母，`score = killed / mutants × 100`。`fingerprint` 是算子名、被替换片段的规范化文本、所在语句的规范化文本三者的 SHA-256 前 16 位，因此只改行号不会让登记失效。

### 6. 门禁

| 门禁 | 聚合 | 范围 | M2 合并时 | M3a 合并后 |
|---|---|---|---|---|
| `mutation`（按改动）`npm run test:mutation -- --base {base}` | `pr`、`record` | 改动行上的变异 | `allowFailure: true`，只报告 | 不变量归属文件上有未处理存活变异 → 红；其他文件只报告 |
| `mutation-full`（全量）`npm run test:mutation` | `nightly`、发版前 | §4.4 范围全部 | `allowFailure: true`，只报告 | 任一文件分数低于下限 → 红 |

「不变量归属文件」= 某个 critical / high 不变量的检查证据测试直接执行到的源文件，由 M3a 生成并写进基线文件。M2 的两个门禁都进 [workflow.json](../../../../tools/workflow.json) 的 `src/domains/**`、`src/store/**` surface，`mutation-full` 由 `heavy-nightly.yml` 消费；`pr`、`record`、`nightly` 的聚合名单在 [graph.mjs](../../../../tools/gates/graph.mjs) 里各加一项。发布报告按不变量列出变异分数，只报告，不改 `holds` 的计算。

### 7. 棘轮

- 分数下限只能上调。下调必须带结构化例外：`{ file, from, to, kind: 'measurement-noise' | 'test-debt', reason, exitWhen, reviewedBy }`，由 `npm run check` 的基线校验拒绝无例外的下调。
- 新增等价变异登记也是一条例外：`{ file, operator, fingerprint, reason }` 之外还要 `reviewedBy` 与 `exitWhen`；数量计入发布报告，且只减不增（新登记让下一次运行的等价数量上升时必须同时删除一条旧登记或说明为什么不能）。
- M3a 建立初始下限；M3b 只把剩余文件纳入，不改已有下限的数值。

### 8. 探针（2026-12-09）

环境：macOS，Node v22.22.1，`typescript` 5.9.3，`@stryker-mutator/core` 10.1.1；对象 `src/domains/routing/routing.ts`（435 行）与 `router-model.ts`（378 行），合计 813 行；测试 `tests/domains/routing/routing.test.mjs`、`router-model.test.mjs`。探针代码在 `$TMPDIR/m1-probe/`，不入库；重跑方式是按本节记录的算子表、选择规则与命令重建。

同一输入、同一测试选择规则：`routing.ts` 由 1 个测试文件执行到，`router-model.ts` 由 2 个。

| 方案 | 变异数 | 总时长 | 存活数 | 等价变异数 / 比例 | 每变异测试文件数 | 外推全量（38 文件 / 1.43 万行） |
|---|---|---|---|---|---|---|
| A 自有引擎 | 310 | 133.6 s | 76 | 25 / 8.1%（占全部）；32.9% 占存活 | 1.37 | 约 39 分钟（×17.6） |
| B StrykerJS | 397（669 生成，272 按配置忽略） | 284 s | 85（另有 1 个超时，计为杀死） | 21 / 5.3%（占全部）；24.7% 占存活 | 2.00 | 约 83 分钟（按 B 自身密度）；按 A 的 310 条计约 65 分钟 |

方案 A 的分数：`routing.ts` 155/177 = 87.6%，`router-model.ts` 79/108 = 73.1%，合计 234/285 = 82.1%，非等价存活 51 条。25 条等价变异按类别是：空值守卫被下游等值判断吸收（12）、排序比较器在 topicId 唯一前提下的相等分支（3）、`tokenize` 已去重后仍 `known.add`（1）、其余等价（9，含循环末次 NaN 迭代 1、`truncate` 的 1 字符/预算分支 4、promise 已 settle 后的定时器与监听器清理 3、空候选数组的长度比较 1）。51 条非等价存活是真实的测试缺口，例如排序比较器的分数分支、`runnerUp === undefined` 与 `margin >= ROUTE_MARGIN` 边界、`truncate` 的 `maxChars` 边界、可选链与缺省值路径，以及 8 个码元边界删点（`>= X → > X`、`<= X → < X` 排除边界码点；测试没有覆盖 0x30/0x39、U+3400/U+4DBF、U+4E00/U+9FFF、U+F900/U+FAFF）。两个文件没有 `??`，所以 `nullish-fallback` 这一算子的成本未被本次探针覆盖。

方案 B 的原始分数 312/397 = 78.6%，扣除 21 条等价后 312/376 = 83.0%，与 A 的 82.1% 接近，差别在成本。B 的 21 条等价是：被下游吸收的守卫 10、`confidence` 的类型检查被 `Number.isFinite` 吸收 1、promise 已 settle 之后的定时器/监听器清理 4（含 `{ once: true }`）、常量等价 3（`candidates.length > 0 → true`、`candidates.length >= 0`、`room < 0`）、其余 3（`known.add`、排序相等分支、循环末次 NaN 迭代）。

方案 B 的算子集与 A 不完全相同，这是它的实际限制而不是配置遗漏：

- `EqualityOperator` 同时覆盖相等取反与边界比较（`<` → `<=` / `>=`，`<=` → `<` / `>`，每个站点两个替换），所以它的 109 个变异大于 A 的 53 个相等取反；A 的边界算子只生成放宽方向的一种替换。
- `LogicalOperator` 与 A 的 `logical` 一一对应（30 个）；`BooleanLiteral` 覆盖去掉 `!` 和所有布尔字面量翻转（13 个，A 的 `logical-not` + `boolean-return-flip` 是 8 个）；`ArithmeticOperator` 也变异 `*` / `/`（22 个，A 的 `arithmetic` 只做 `+` / `-`，15 个）；`ConditionalExpression` 对条件和任意布尔表达式生成 true/false（190 个）；`CallExpression`（empty-expression）删除裸调用语句与 `throw new`，并把表达式位置的调用替换为 `void 0`（33 个）。
- Stryker 10.1.1 没有独立命名的边界比较算子（`EqualityOperator` 顺带覆盖了它，但一个站点出两个方向）、没有删除守卫算子（最接近的是 `ConditionalExpression` 把守卫条件换成 `false`）、没有去掉 `??` 的算子；`PluginKind` 只有 `Checker` / `TestRunner` / `Reporter` / `Ignore`，没有 Mutator 插件类型，补齐算子只能 fork instrumenter。
- 因此 B 的 397 个实际变异与 A 的 310 个不是同一集合；可比较的是每变异成本与外推时长。B 的 command runner 每个变异都跑完整测试集（2 个文件），没有按源文件选择。
- B 的两次源码纯度断言（读取 `routing.ts` / `router-model.ts` 文本，禁止 `process.`、动态 import 等）会被 Stryker 的插桩代码本身触发，因此在临时副本里把这两条 `test` 改为 `test.skip`；它们不执行行为，不参与杀死判定。

B 的 1 个超时是 `routing.ts:162` 的 `i >= lowered.length`，它应当只让循环不执行，不会挂起；本次按规则计为杀死并单列，视为 runner 的偶发超时而不是有效杀死。

结论：D3 的自有引擎选择在数字下成立。A 的外推约 39 分钟、引擎估计 750–850 行，均未触发切换条件；B 每个变异的固定开销更高，且有三类算子没有等价的原生实现，反而需要额外的自写代码或 fork。

## Invariant impact

本变更不新增任何产品不变量，也不修改或删除既有不变量。G3 是计划完成标准，不是 `tests/acceptance/invariants.json` 的条目；本记录只增加测试门禁与流程规则，不改变任何 check 的 state 或 owner。

## Alternatives considered

**方案 B：StrykerJS。** 实测见第 8 节：command runner 不能按源文件选择测试，每个变异跑整组测试（2 个测试文件对 A 的 1.37 个）；10.1.1 没有独立的边界、删除守卫和 `??` 算子，`PluginKind` 也不开放 Mutator 插件，补齐要 fork；插桩会触发两条源码纯度断言，需要跳过或改写测试；临时安装引入 186 个包。它的报告与算子成熟度没有换来更低的单变异成本，外推还比 A 慢约一倍。

**不建变异测试。** 13 个手写负向控制只证明「某条检查会失败」，不能回答「还有多少逻辑没有被约束」；M3a/M3b 的完成标准（「没有未处理的存活变异」）没有可核对的度量，G3 无法验收。代价是这条路线无法量化测试缺口，收益不足以抵消。

## Testing

- [A1] `npm run test:mutation -- --files 'src/domains/routing/**'` 写出带每个变异的 file/line/operator/result/duration/tests 的 `.dsh-cowork/mutation/<run-id>.json`，exit 0；两个文件生成 315 个变异（M1 探针 310，差异来自算子实现的边界处理） — `tests`
- [A2] 行号平移后等价变异的 fingerprint 不变；缺 `reason` 或源文件不存在的等价登记让基线校验非零退出 — `workflow`
- [A3] 下调分数下限、或在没有结构化例外时新增等价登记，让棘轮检查非零退出；`check:self-test` 有对应反例 — `workflow`
- [A4] `npm run gates -- pr --base origin/main` 在 `pr` / `record` 聚合里调度 `mutation`，`nightly` 调度 `mutation-full`；M2 两个门禁均为 `allowFailure: true` — `workflow`
- [A5] 运行器自身达到 100% 行覆盖（或 `coverage-debt` 条目写明原因），`fallow:audit` 无新增 — `source`

## Consequences

- 第 5 节的分数口径与第 7 节棘轮的执行方式已被 [2026-12-10 决策](2026-12-10-mutation-timeout-recheck-and-equivalence-standard.md) 替换：timeout 先复核再计入，棘轮在按改动门禁里对照 base 执行；现行规则见 [tests/mutation.md](../../../../tests/mutation.md)。
- 探针只覆盖 813 行 / 38 个文件中的 2 个；外推假设变异密度与单变异测试成本不变。2026-12-09 的首次全量运行（并发度 8）在 66 分钟内完成 2,679 / 6,452 个变异（2,027 killed、430 survived、222 timeout），按已完成域的速率外推约需 130–165 分钟，超过 §4.4 的 60 分钟上限；本次按该节停下报告用户，由用户决定接受更长时长、缩小全量范围或算子集，或改选方案 B，不单方面改选 B。
- 等价变异登记可能被滥用成让分数变绿的手段。登记必须写理由、计数进发布报告，并按第 7 节走结构化例外；评审逐条看。
- 按改动的门禁依赖 `git diff` 的改动行映射；新增文件、重命名和纯格式改动要有单元测试覆盖，否则会漏变异或重复变异。
- 选择缓存的键包含 Node 版本与源/测试文件内容；升级 Node 或改测试断言都会让缓存失效，这是有意的，不按时间过期。
- 单变异进程启动是主要成本；并行会改变机器负载下的时长读数，账本记录 `machine.concurrency` 与机器，不跨并发度比较绝对值。
- M2（2026-12-09，已交付）：`scripts/evidence/mutation.mjs` 与 `scripts/evidence/mutation/**`（算子、项目机制与选择、基线、引擎、自测）、`npm run test:mutation`（经 `scripts/dev/heavy-lock.mjs`）、`tools/mutation-baseline.json`、门禁 `mutation`（`pr`/`record`）与 `mutation-full`（`nightly`）、`tests/guards/mutation.test.mjs` 与 `check:self-test` 的两个反例。两个门禁在 M2 都是 `allowFailure: true`。
- M2 的实现相对本记录的三处取舍：
  1. 测试选择先用导入图取候选测试，再用一次逐测试文件的带覆盖基线确认「哪些测试真的执行了被变异的行」。全量 220 个测试文件逐个跑基线要十分钟以上，而导入闭包会把只 import 未执行的文件也算进来；按行确认把每个变异要跑的测试压到实际执行该行的 1–6 个文件。代价是绕过相对 import、靠 spawn 子进程执行的测试不会被发现——这只会多出存活变异，不会造成假绿。
  2. 变异执行用最多 8 个 worker，每个 worker 一份复制树。单进程实测每个变异约 1.3 秒（M1 探针的 0.43 秒没有覆盖这里的测试选择与进程模型），串行全量会超出 §4.4 的 60 分钟上限；账本记录 `machine.concurrency`，不跨并发度比较绝对时长。
  3. 每个变异只跑「执行过该行」的测试；该行没有行覆盖时退到所在语句覆盖的测试，再退到该文件的全部测试，因此超时基线也按行取。
- M2 的第一次全量运行没有在 60 分钟内完成，摘要（含部分数据与外推）随阶段报告交给用户；落库的 `floors` 与 `invariantOwnerFiles` 在 M3a 才建立。
- **2026-12-10 用户裁决（覆盖 PLAN §4.4「超过 60 分钟改选 B」）**：接受第一次全量运行外推的 130–165 分钟，保留方案 A（自有引擎），不缩小全量范围、不删减算子集、不降低任何门槛；`heavy-nightly.yml` 的 job 超时从 150 分钟提高到 240 分钟，容纳「heavy 聚合 + 全量变异」并留 75 分钟以上余量（没有拆 job）。这是用户对切换条件的显式覆盖，不是实现会话自行改判。
- M3a：高风险 domain 的存活变异处理、等价登记、不变量归属文件清单，门禁转阻断。
- M3b：其余 domain 的存活变异处理，§4.4 范围内不留未处理存活变异。
