# Decision: 在 DSH 0.4.0-rc.1 重录 transcript 快照

Status: implemented
Date: 2026-12-28
Class: testing

## Problem

`npm run check:transcripts` 比较真实宿主发出的预设提示词和工具定义与 [transcript 快照](../../../../tests/acceptance/transcripts/snapshots.json)。快照录制于 DSH 0.2.1-rc.2；宿主升级到 0.4.0-rc.1 后，宿主提示词加入运行时说明与 `cua` 工具，宿主工具集移除了 `working_directory`、加入了 `cua_run_code`，topic 还加入了 `apply_patch`。继续保留 0.2 快照会让所有 PR 的 heavy `check-transcripts` 确定性失败，无法区分真实回归与宿主升级差异。

## Decision

用户在 2026-12-28 明确授权本次只重录 `check-transcripts` 使用的三个预设快照，其他基线、阈值和预算不变；关联 [#281](https://github.com/leigangzhang/dsh-cowork/pull/281)。

- 用本机 DSH 0.4.0-rc.1 执行 `npm run evidence:transcripts-record -- --decision .agents/notes/implemented/testing/2026-12-28-dsh-0-4-transcript-snapshot.md --reason "DSH 0.4.0-rc.1 宿主提示词与工具集；用户 2026-12-28 授权，详见 #281"`。
- 重录范围仅限 [cowork-master.txt](../../../../tests/acceptance/transcripts/cowork-master.txt)、[cowork-reviewer.txt](../../../../tests/acceptance/transcripts/cowork-reviewer.txt)、[cowork-topic.txt](../../../../tests/acceptance/transcripts/cowork-topic.txt) 与 [snapshots.json](../../../../tests/acceptance/transcripts/snapshots.json)；快照的决策绑定改为本记录。
- 逐文件核对新旧差异：变化只来自 DSH 0.4 的宿主提示词、宿主工具定义；`coworkPlanRuntime` 恢复后，计划/上报工具和表述与旧快照一致，不再出现角色过滤失效导致的工具泄漏；不把真实行为错误写进快照。

## Invariant impact

不改变产品不变量。快照继续作为 `INV-COST-1`（角色工具面）与 `INV-COMM-1`（预设提示词与工具能力一致）的 transcript 证据，只更新其宿主版本基线。

## Alternatives considered

**回退到 DSH 0.2.1-rc.2 重录。** 用户已确定 runner 与本机都使用 0.4.0-rc.1，不回退宿主；回退会掩盖当前受支持宿主上的真实提示词和工具面。

**在检查中忽略宿主提示词或工具差异。** 这会放宽断言，无法发现插件预设或工具面回归；检查必须保持对完整捕获的逐字比较。

**不重录并等待后续 PR。** 所有 PR 的 heavy 检查都会被同一漂移阻塞，且本次已把 0.4 纳入正式支持，差异属于正式支持 0.4 的一部分。

## Consequences

- DSH 0.4.0-rc.1 下 `check-transcripts` 以新快照为基线；后续宿主升级仍需新的决策记录重录。
- transcript 快照不再描述 0.2.1-rc.2 的宿主提示词与工具定义；代码中的 0.2 兼容路径不受影响。
- 仅改动三个文本快照与哈希快照，不动工具 schema 预算、阈值或其他基线。

## Testing

- [A1] DSH 0.4.0-rc.1 下 `npm run check:transcripts` 退出 0，三个预设的提示词与工具面与快照一致 — `tests`
- [A2] 快照仍通过结构、决策绑定与文本/哈希一致性守卫 — `tests`
- [A3] 修复后的脚本模型参数解析覆盖参数含标记、尾随 reminder 含标记、嵌套对象与转义，以及无标记尾随 reminder — `source`
