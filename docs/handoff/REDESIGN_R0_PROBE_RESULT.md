# R0 宿主与沙箱探针结果

- 日期：2026-12-01
- 上级交接：[REDESIGN_HANDOFF.md](REDESIGN_HANDOFF.md)、[REDESIGN_R0_PROBE_HANDOFF.md](REDESIGN_R0_PROBE_HANDOFF.md)
- 基线：`main` `c891470`（交接写在 `0252a18` 上；其间只有文档合并）
- 宿主：DSH Desktop 2.0.18，运行时 `dsh 0.2.1-rc.2`（与冻结前提一致），Node v22.22.1，macOS 27.2 arm64
- 沙箱前提：`workspace-write`（KI-5）；会话的 `permissions.currentValue` 实测为 `workspace-write`
- 方式：一次性 `DSH_HOME`（`mkdtemp`）+ 临时 profile + 临时 git 仓库；探针脚本在 gitignored 的 `.dsh-cowork/probe/r0/`，产品代码未改动

## 0. 结论总表

| 问题 | 结论 | 一句话证据 |
|---|---|---|
| P1 会话能否以 `.dsh-cowork/` 子目录为工作区 | **是** | 两种会话都能创建、收到 prompt；每个 clone 成为独立 workspace，归档后 workspace 不自动清理 |
| P2 `workspace-write` 下的写入边界 | **有条件** | 边界是「会话工作区 + `/tmp` + `os.tmpdir()`」，不是 checkout 语义；bash 在嵌套沙箱里不可用，边界用同一根列表的 fs fence 验证 |
| P3 client 端按需加载额外脚本 | **是** | 页面无 CSP；`import()` 与第二条 `<script>` + 第二个 loader id 都成功，`react` 是同一实例 |
| P4 真实项目上的 clone 成本 | **不需要 worktree / `--shared`** | 中位数：本仓库 207 ms / 80 MB、github_homepage 62 ms / 1.9 MB；对象库硬链接 |
| P5 文件锁语义 | **跨进程互斥、可接管、轮询等待** | 持锁进程被 kill 后 90 ms 接管；等待是 20→200 ms 轮询；锁记录只有 pid |
| P6 E2E 能否在一个场景中重启宿主 | **能，需改 4 个文件** | runner 已有全部启动参数，缺的是「保留 `DSH_HOME` 重新 spawn + 重新取 origin/cookie」 |
| P7 能否撤回排队中的 prompt | **能** | `session/updateQueue` 的 `remove` 生效；被撤回的消息没有进入模型调用，重复撤回返回 `session/queue-item-not-found` |

## 1. P1：`.dsh-cowork/` 子目录作为会话工作区

**结论：是。** 宿主的 workspace 注册表接受项目根目录之外的任意现有目录，包括 `.dsh-cowork/` 下的子目录；`cowork-reviewer` 和 `cowork-topic` 两种会话都能以这种目录为 cwd 创建、挂载预设、收到 prompt 并正常完成回合。

**方法。** 用 [host-smoke](REDESIGN_R0_PROBE_HANDOFF.md) 相同的生命周期把当前 `lib/` 打进临时 profile，再通过宿主 Remote API 执行与 [session-slice.ts](../../src/platform/session-slice.ts) 相同的调用序列（`createCheckoutThread` 与 `createReviewSession` 的宿主侧等价物）：

```text
POST /api/workspace/create   {"path": "<repo>/.dsh-cowork/reviews/probe/checkout"}
POST /api/session/create     {"workspaceId": "<id>", "agentPreset": "cowork-reviewer"}
POST /api/session/rename     {"sessionId": "<id>", "title": "cowork review: P1 probe"}
POST /api/session/prompt     {"sessionId": "<id>", "mode": "queue", "content": [{"type": "text", "text": "Say hello."}]}
```

clone 用 `git clone --local <repo> <repo>/.dsh-cowork/...`；项目本身用 `cowork_project_init` 初始化。topic 会话重复同一序列，`agentPreset` 为 `cowork-topic`，目录为 `.dsh-cowork/topics/probe`。

**观察到的输出。** 两个会话各收到 1 次模型调用，`promptSeen=true`，回合结束（`running=false`）；`cwd` 分别是 clone 路径：

```text
reviewer: preset=cowork-reviewer cwd=.../.dsh-cowork/reviews/probe/checkout title="cowork review: P1 probe"
topic:    preset=cowork-topic    cwd=.../.dsh-cowork/topics/probe          title="cowork: P1 probe topic"
```

`$DSH_HOME/storages/workspace.json` 在创建后有三个 workspace，title 由路径最后一段派生：

```text
["fixture-otxOha", "checkout", "probe"]
```

归档两个会话后该文件仍有这三个条目，只多了 `global.archivedSessionIds`；clone 目录也还在（插件自己负责删除）。侧栏用 Chromium 打开真实页面观察：Workspaces 下出现 `probe`、`checkout`、`fixture-…` 三个分组；活动分组展开后显示其中的会话标题，其余分组折叠（截图 `p1-sidebar.png`，见第 8 节）。

**对提案的影响。** R9 第 1 点、第 5 点和 R4 第 6 点的前提成立。但有一个 R9 必须写进实现的新事实：**归档会话不会清理它留下的空 workspace**，所以主题归档删除 clone 时必须同时调用 `workspace/delete`，否则每次主题都会在侧栏永久留下一个分组。KI-39 的启动补建在 `.dsh-cowork` 路径上不做处理，与本次观察不冲突。

## 2. P2：`workspace-write` 下的写入边界

**结论：有条件成立。** 边界是**会话工作区根目录 + `/tmp` + `os.tmpdir()`**，不是「checkout 是否一次性」。主仓库位于这些根之外时，写入被沙箱拒绝；项目本身位于平台临时目录时，写「主仓库根目录」会成功，因为临时目录本来就在允许列表里。本探针的 fixture 位于 `os.tmpdir()`（`mkdtemp` 在 `/var/folders/.../T`）下，所以属于后一种。

**方法。** 在 P1 的 reviewer 会话（cwd = checkout，`permissions.currentValue=workspace-write`）中用脚本化模型让 bash 执行三次写入：会话目录内、`../../../../`（此时主仓库根目录，因为 checkout 在 `.dsh-cowork/reviews/probe/` 下第四层）、临时根目录（`os.tmpdir()` 下）的路径。bash 之后又用 topic 会话的 `write` 工具对同一组目标做了对照，因为文件工具的 in-process fence 与 bash 共用同一个根列表定义（`dsh-sandbox/lib/index.js:158-173` 的 `writableRoots()`，`dsh-sandbox-policy/lib/index.js:75` 的同一条策略文本）。

**观察到的输出。**

1. 在本次探针会话的普通沙箱里，宿主（临时 `DSH_HOME`）的 bash 后端无法启动嵌套 seatbelt 沙箱，三次写入都以同一个错误失败，文件没有产生：

```text
Error: sandbox mode "workspace-write" is requested but no sandbox backend is usable on this host;
refusing to run the command unconfined. ... Runner failure: sandbox-exec: sandbox_apply: Operation not permitted
```

   这是探针进程被外层（本 agent 会话）沙箱包住的后果，不是产品在普通部署下的行为；外层换成更宽权限的同一命令后，内层宿主正常启用 workspace-write。

2. 在外层更宽的一次运行里，同样的三次 bash 写入全部成功：`inside=exists:true isError:false`、`mainRepoRoot=exists:true isError:false`、`tempRoot=exists:true isError:false`。原因如上：该 fixture 仓库整体位于 `os.tmpdir()`，而 `os.tmpdir()` 是 `writableRoots()` 的第三个根。（该次运行的报告文件随后被普通环境的运行覆盖，原始输出没有保留；用同一脚本复跑即可重现，前提是外层进程具备更宽的文件权限。）
3. 文件 fence 的对照结果：topic clone 内写入成功；fixture 主仓库根（`os.tmpdir()`）写入成功；**非临时路径**（探针工作树内）被拒绝：

```text
Error: [sandbox: file access denied under workspace-write mode]
[sandbox: escalation available — retry this exact operation once with sandbox_permissions ...]
```

**对提案的影响。** R4 第 6 点和风险段要改成上面这条边界描述：一次性 checkout 作为会话工作区后，reviewer 写**代码所在的主仓库**会被拒绝——主仓库在正常用户路径下，它既不在会话工作区里、也不是临时目录；文件 fence 对同类的非临时路径实测为拒绝，bash 使用同一个 `writableRoots()`，所以这是源码加实测的推导，不是对用户主仓库的直接测量。真正仍然可写的是 `/tmp` 与 `os.tmpdir()`，它们不承载被审代码。另需写明：宿主无法启动 bash 沙箱时拒绝执行（fail closed），不会降级成无沙箱执行；需要 bash 的验收场景应当在外层未沙箱化的终端里跑。

## 3. P3：client 端按需加载额外脚本

**结论：是。** 在 web profile 的真实 Chromium 页面里，两种按需加载都成功，页面没有 CSP 头，第二个 loader id 被接受，第二个闭包拿到与主闭包**同一个** `react` 实例（18.3.1）。

**方法。** 临时插件（未提交）声明 `dsh.client` 并注册两条 HTTP 路由：`/dsh-probe-client/esm.js`（ES 模块）和 `/dsh-probe-client/extra.js`（经典脚本，内部调用 `window.__ModuleLoader__.load({ id: 'dsh-project-cowork-probe', factory })`）。client 闭包在页面上加一个按钮，点击后先 `import()` ES 模块，再插入 `<script src>`，然后用自己捕获的 `require` 取第二个 id，并把两个 `react` 比较后写入 `window.__probeResult`。插件打进临时 profile 后启动真实宿主，用 Playwright Chromium 打开页面并点击。

**观察到的输出。**

```text
page headers: content-type=text/html; charset=utf-8        （没有 content-security-policy）
esm: HTTP 200, content-type=text/javascript; charset=utf-8
{"import":{"ok":true,"value":"esm-loaded","def":42},
 "loader":{"registered":true,"materialized":true,"reactSameAsShell":true,"reactVersion":"18.3.1"}}
securityViolations=[] consoleErrors=[] secureContext=true
```

**desktop 侧的核对（未直接点击验证）。** Desktop 2.0.18 的主内容窗口加载宿主 web 页面（`lib/electron-runtime-CZkfvyCP.js` 的 `loadURL`），窗口使用 `contextIsolation: true, sandbox: true, webSecurity: true, nodeIntegration: false`；主内容视图加载的宿主页面没有 CSP（宿主 webserver 不发 CSP）；app 里的 native-ui 本地窗口（`desktop-dialog` 等）另有自己的 CSP，不属于这条加载路径。加载器、页面和 `window.__DSH_BOOT__` 都是同一套 web 资产，因此结论按 web 结果推定；**没有在 desktop 窗口内实际点击**，此项标为未直接核实。

**对提案的影响。** R7 第 3 点的「宿主允许」分支成立，按需加载可以落地。实现要带三条探针结论里的事实：第二个 id 不在 boot graph 里，宿主的 HMR/invalidate 不管它（静态闭包合适，热更新不合适）；重复注册同一 id 会抛 `duplicate factory registration`；加载 URL 要带版本或构建哈希避免缓存。R7 的风险段可以补一条「第二个闭包不参与宿主的模块失效与重载」。

## 4. P4：真实项目上的 clone 成本

**结论：还不需要 worktree 或 `--shared`。** 两个仓库的中位耗时分别是 207 ms 与 62 ms；对象库是硬链接，增量磁盘主要是 checkout 出来的工作树（本仓库约 21 MB），不是对象副本。

**方法。** 对每个仓库连续做 5 次 `git clone --local <repo> <tmp>`，用 `performance.now()` 计时、`du -sk` 记体积、`stat -f %i` 比较源与 clone 的 `.git/objects/pack/*.pack` 与松散对象 inode。`github_homepage` 位于本 agent 工作区之外，`workspace-write` 拒绝跨根硬链接（`link(2): Operation not permitted`），因此先 `cp -a` 到临时根再从副本 clone；这是探针进程的沙箱约束，插件的 git 在宿主进程里运行，不受这一条影响。

**观察到的输出。**

| 仓库 | 5 次耗时（ms） | 中位 | clone 体积 | `.git` | 硬链接 |
|---|---|---|---|---|---|
| dsh-cowork | 216 / 203 / 240 / 197 / 207 | **207 ms** | 80.3 MB | 59.0 MB | pack 与松散对象 inode 全部相同 |
| github_homepage | 122 / 62 / 62 / 62 / 64 | **62 ms** | 1.9 MB | 0.97 MB | 松散对象 inode 相同 |

`du` 仍把共享对象计入 clone 体积；实际新增磁盘是工作树（本仓库约 21 MB）加几个 git 元数据文件。KI-1 记录的 101 ms 是早期测量，现仓库更大，R5 里的数字应改为本表。

**对提案的影响。** R5 第 5 点和 R9 的「alternatives considered」引用本次数字；不引入 worktree / `--shared` 的结论不变。

## 5. P5：文件锁的语义

**结论：跨进程互斥；持锁进程退出后可被接管；等待是轮询。** 锁记录只有一个 pid，没有主机名和开始时间；「过期」只表示**记录的进程已不存在**（`kill(pid, 0)` 返回 `ESRCH`），不是「等得太久」。

**方法。** 读 `node_modules/@deepseek-ai/dsh-atomic-write/lib/index.js`，并用两个 Node 子进程竞争同一个锁文件：A 持锁 2.5 s，脚本在确认 A 已获得锁后才启动 B（B 的 start 比 A 晚约 44 ms）；另做「`SIGKILL` 持锁者后接管」与「等待 250 ms 超时」两组；最后 grep 宿主安装与仓库里的锁文件归属。

**观察到的输出。**

```text
竞争：A 持锁 2503 ms；B 在 A 释放后 91 ms 获得锁（start 后 2550 ms），未交错
接管：SIGKILL 持锁者后，等待方 90 ms 内完成接管并释放；锁文件内容 "36235"（仅 pid）
超时：waitMs=250 时抛 "atomic-write: timed out waiting for the writer lock at <path>"
```

源码位置：`holderExited` `:92`（`ESRCH` 才视为退出；pid 复用视为仍存活）、`takeOverExitedLock` `:122`（按记录哈希的 claim 文件串行，二次读记录+复查 pid 后才删除）、等待退避 `:153`（20 ms 起，上限 200 ms）、默认等待 `2e3` ms `:164`、`withFileLock` `:189`、锁文件写入 `${process.pid}\n` `:197`、超时错误 `:208`。PID 只在同一主机/同一 PID 命名空间里有意义（源码注释明说跨机共享目录不支持）。

grep 结果：宿主安装的 `@deepseek-ai/*` 包中引用 `.dsh-cowork` 或 `.write.lock` 的文件数均为 **0**；本插件有两个锁文件——`.dsh-cowork/.write.lock`（`src/store/atomic-json.ts` 的 `withProjectLock`）和 `.dsh-cowork/artifacts/.write.lock`（`src/store/artifact-store.ts`）。

**对提案的影响。** R3 的 `fs-port` 必须同时覆盖两个锁文件，并固定上面这些语义；R5 的锁参数要改：`withFileLock` 只能提供 pid，**拿不到宿主名和开始时间**，超时错误也不带持锁者信息——如果 details 必须有开始时间，就要么自己维护 sidecar，要么直接用自己的锁实现，不能把「用 `withFileLock`」和「details 有开始时间」同时写进第一版。

## 6. P6：E2E 能否在一个场景中重启宿主

**结论：能，不需要重写 runner。** 现有 runner 已经拥有启动宿主所需的全部参数（profile、patch、`DSH_HOME`、tarball、端口 0）；缺的是「保留 `tempRoot` 和安装结果，重新 spawn 并重新认证」这一段，以及把新的 origin/cookie 交回场景。

**改动清单（只列，不实现）。**

1. `scripts/evidence/dsh-host-session.mjs`：把 `spawnHostProcess` + `authenticateHost` 从 `startDshHost` 中提出来，返回对象增加 `restart()`；`restart()` 停掉旧子进程、复用同一 `layout.tempRoot`/`dshHome`/profile/patch（**不要重新 pack / `plugin add`**），重新 spawn、重新读取 URL 并换 cookie，更新 `origin`、`authenticatedUrl`、`cookie`。`stop()` 仍负责最终删除临时树。
2. `tests/e2e/support/host-client.mjs`：客户端在构造时捕获了 `host.origin` 和 `host.cookie`；重启后端口与 token 都会变，需要 `client.rebind(host)`（或让闭包每次读取传入的 host 对象），否则后续 RPC 全部 401/连接失败。
3. `tests/e2e/support/context.mjs`：场景上下文增加 `restartHost()`，内部调用 `host.restart()` + `client.rebind(host)`，返回新 origin；`checks`、`turns`、fixture 引用不变。
4. `scripts/evidence/e2e.mjs`：宿主对象跨场景保留的生命周期不变，但场景超时/失败路径要把「重启」纳入清理（重启失败时仍能 `host.stop()`）；产物身份（tarball sha、HEAD）在重启前后不变，无需重算。

**保留与重建。** fixture 目录在 `runRoot` 下、不在 `DSH_HOME` 里，重启后保留；临时 `DSH_HOME` 保留，会话日志、workspace 注册、store 都在里面，重启后按现有持久化语义恢复；脚本化模型是独立 HTTP server，地址写在 profile patch 里，只要模型进程不重启就**不需要重建连接**（宿主的 HTTP 客户端是新进程的，但 baseURL 不变）。重启会换端口，任何把 origin 写死的辅助（例如浏览器页、诊断 URL）都要重新取。

**对提案的影响。** R1 的 `restart-recovery` 不需要降级为 `level: none`；把风险段改为上面的改动清单，交付阶段 4 按普通场景排期。

## 7. P7：撤回排队中的 prompt

**结论：能可靠撤回尚未开始处理的消息。** 宿主提供 `session/updateQueue`，`action.kind = "remove"`；撤回后该消息既不进入模型调用，也不产生 `user/message` 事件；重复撤回返回 `session/queue-item-not-found`。

**方法。** 用一个正在运行的 `cowork-master` 会话：第一条 prompt 让脚本化模型延迟 15 s 才回包（不需要沙箱工具），期间投第二条 prompt（`mode: "queue"`）。从 `session/projections` / `session/list` 的 `values.inbox.next-turn` 读到 pending 消息，取它的 `id` 调 `session/updateQueue`；等待第一条回合并空闲后，检查模型调用账本和耐久日志。

**观察到的输出。**

```text
queued item: {"content":[{"type":"text","text":"P7-SECOND must never be processed"}],
              "source":{"kind":"user","rpcId":"2f528ac4-..."},"role":"user","id":"a8dccffa-..."}
updateQueue remove -> {"accepted":true}; 再读 inbox 中匹配项 = 0
第一条回合结束后的模型调用账本：[{"prompt":"P7-FIRST hold the turn open"}]   （没有 P7-SECOND）
重复 remove -> session/queue-item-not-found "queued item is no longer pending"
耐久日志（zstd 解压后 37 条）：agent/inbox/spliced 的 removedCount>0 共 3 条；
  user/message 中带 P7- 的只有 "P7-FIRST hold the turn open"
```

可定位性也确认了：排队项的 `source.rpcId` 就是投递时 `session/prompt` 的 `requestId`（插件在 `promptSession` 里自己生成），所以改投逻辑可以按 requestId 从 `inbox.next-turn` 找到 itemId，不需要猜测。

**对提案的影响。** R8 第 6 点不需要退回「追加忽略说明」：改投时用 `session/updateQueue` 撤回；只有消息已被领走（不再是 pending）时撤回失败，此时才追加说明。`session/queue-item-not-found` 是这种情况的稳定错误码。

## 8. 探针留下的东西

- 每次运行的临时 `DSH_HOME`、临时 profile、fixture 仓库和 clone 都在 `finally` 中删除；本次检查 `/var/folders/.../T/r0-*` 为空。探针会话随临时 `DSH_HOME` 一起消失，没有未归档会话或残留 workspace。
- 没有写用户的 `~/Workspace/cowork-livetest`、`github_homepage` 或任何现有 profile；`github_homepage` 只被读取和 `cp -a`。
- 探针脚本（gitignored，未提交）：`.dsh-cowork/probe/r0/`。其中 `p1p2p7.mjs` 覆盖 P1/P2/P7，`p1-sidebar.mjs` 覆盖 P1 侧栏，`p3-client-load.mjs` + `p3-plugin/` 覆盖 P3，`p4-clone-cost.mjs`、`p5-lock.mjs` + `p5-lock-child.mjs` 覆盖 P4/P5；证据 JSON/截图在同目录 `out/`。P6 只读代码，没有脚本。
- 复跑命令（仓库根目录，需要本地 `lib/`、可用的 `dsh` 与 Playwright Chromium）：

```sh
node .dsh-cowork/probe/r0/p1p2p7.mjs    # P1/P2/P7；每次用新临时 DSH_HOME
node .dsh-cowork/probe/r0/p1-sidebar.mjs # P1 侧栏截图
node .dsh-cowork/probe/r0/p3-client-load.mjs # P3 临时插件加载
node .dsh-cowork/probe/r0/p4-clone-cost.mjs  # P4 clone 成本
node .dsh-cowork/probe/r0/p5-lock.mjs        # P5 锁竞争
```

  `p1p2p7.mjs`、`p1-sidebar.mjs`、`p3-client-load.mjs` 把报告/截图写到 `out/`；`p4-clone-cost.mjs` 与 `p5-lock.mjs` 只把结果打印到 stdout（上文的 `run-*.log` 是运行时用 `tee` 重定向保存的）。运行结束都会删除自己创建的临时根。宿主无法在嵌套沙箱里启动 bash 时，P2 的 bash 部分会按 fail-closed 失败，属于预期环境行为（见下条）。
- 一处环境限制值得写进后续交接：**在已被 DSH 文件沙箱包住的 agent 会话里再启动一个宿主，内层 bash 沙箱无法创建（`sandbox_apply: Operation not permitted`），会按 fail-closed 拒绝执行**。R1 的 heavy/E2E 车道应在普通终端运行；P2 的 bash 结论因此用外层更宽的一次运行 + 同根列表的 fs fence 交叉验证。
