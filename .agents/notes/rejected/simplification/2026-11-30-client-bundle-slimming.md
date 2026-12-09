# Rejected: 压缩 client bundle，重型查看器按需加载

Status: rejected
Date: 2026-11-30
Class: simplification

## Problem

[scripts/build/build-client.mjs](../../../../scripts/build/build-client.mjs) 把整个浏览器端打成一个 CJS 闭包 `lib/client.js`，由宿主的 `window.__ModuleLoader__.load` 注入。本地构建产物约 15.9 MB，没有压缩，也没有代码分割。

- Excalidraw（含其 CSS 文本）、CodeMirror 6 和 markdown-it 都随面板首次加载一起解析，即使用户从未打开画布或编辑器。
- 构建参数里没有 `--minify`。
- 脚本注释说 sourcemap 默认不生成、设置 `DSH_COWORK_SOURCEMAP=1` 才生成。但代码在该变量不等于 `'0'` 时就会生成。发布工作流显式设置了 `DSH_COWORK_SOURCEMAP: '0'`，所以发布包不受影响，只是本地默认行为和注释不一致。

宿主加载器要求每个插件只有一个闭包（脚本注释和产物首行检查）。按需加载能否成立，取决于宿主是否允许插件在运行时加载额外的脚本，这一点没有验证过。

## Proposal

1. **压缩。** 构建参数加入 `--minify`。
   - 产物检查改为不依赖源码中的符号名：现有检查通过 `__export(index_exports` 和字面量 slot 名定位入口导出，压缩后可能失效。
   - 改为构建后在 Node 中用一个模拟的 `__ModuleLoader__` 加载产物，断言导出的 `inject` 包含 `slots`、存在 `apply`、包含两个 slot 名。
2. **修正 sourcemap 开关**：改为只有 `DSH_COWORK_SOURCEMAP=1` 时才生成，与注释一致。
3. **按需加载**（R0 P3 已确认可行）：在真实 Chromium 页面里，页面没有 CSP，`import()` 插件路由提供的 ES 模块成功；`<script src>` 注入的脚本调用 `window.__ModuleLoader__.load({ id, factory })` 注册第二个 id 成功，主闭包能用 `require(id)` 取到它；第二个闭包 `require('react')` 与主闭包是同一实例。desktop 的主内容视图加载同一页面与同一加载器；该宿主页面同样没有 CSP（native-ui 的本地窗口另有 CSP，不属于这条加载路径）。此项为静态核对，未在 desktop 窗口内直接点击。
   - Excalidraw 与 CodeMirror 各自构建成一个独立闭包 `lib/client-canvas.js`、`lib/client-editor.js`，经插件路由提供，查看器首次打开时加载。主闭包只保留一个加载桩和加载失败时的降级界面（只读源码视图）。
   - 第二个 id 不在 boot graph 里：宿主的 HMR/invalidate 不管理它，静态闭包合适；重复注册同一 id 会抛 `duplicate factory registration`；URL 必须带插件版本或构建哈希。
   - 如果落地时发现上面任一条件在目标宿主版本不成立，退回只做第 1、2 点，并在 [docs/KNOWN_ISSUES.md](../../../../docs/KNOWN_ISSUES.md) 登记「重型查看器随面板加载」和重估条件。
4. **记录体积。** 构建输出主闭包和各个懒加载闭包的字节数。`npm run pack:check` 对主闭包设一个上限：取落地时的实测值加 10%。

## Alternatives considered

**移除 Excalidraw 和所见即所得编辑器。** 这样体积下降最多，但会去掉已经交付并有设计记录的功能（[WYSIWYG 编辑器](../../implemented/feature/2026-11-23-wysiwyg-markdown-editor.md)）。这是产品决定，不是构建优化，应当单独提出。

**把 React 以外的公共依赖也交给宿主的模块表。** 宿主的模块表只承诺提供 `react`、`react-dom` 和 `@deepseek-ai/*`。依赖宿主没有承诺提供的模块，会让插件在宿主升级时失效。

**只压缩，不做按需加载。** 这是第 3 点在探针失败时的退路，但它没有解决「首次打开面板就要解析全部查看器」的问题。

## Acceptance criteria

- [A1] 构建产物经过压缩；模拟加载器测试在压缩产物上断言 `inject` / `apply` / 两个 slot 名，对一个删掉 `apply` 的合成产物会失败 — `packaging`
- [A2] 未设置 `DSH_COWORK_SOURCEMAP` 时不生成 `lib/client.js.map`，设置为 `1` 时生成 — `packaging`
- [A3] 采用按需加载时，在 browser lane 中先打开面板再打开 Markdown 文档，不请求 canvas 闭包；打开画布后才请求，并且画布正常渲染 — `browser`
- [A4] `pack:check` 对主闭包的字节上限生效，超过时失败 — `packaging`

## Risks

- **压缩会让宿主报错时的堆栈难以阅读。** 开发构建可以用 `DSH_COWORK_SOURCEMAP=1` 获取 sourcemap，发布包不带。
- **懒加载闭包与主闭包必须版本一致。** 路由要以插件版本或构建哈希作为 URL 的一部分，避免浏览器缓存拿到旧的闭包。
- **宿主加载器未来如果改为原生支持代码分割**，第 3 点的自建加载桩应该被替换掉。

## Why rejected

并入 V0.7 L10。§4.8 的按需加载与构建守卫由 L10 实施，本提案的压缩、sourcemap 开关修正、产物加载检查与主闭包体积上限作为 L10 的参考。

裁决依据 V0.6 §1 第二问：V0.7 L10 重做面板路由与前端产物加载，构建脚本的产物路径随 lab 迁入改变；在 V0.6 先改一遍构建脚本，会在 L10 立刻被改写。要让本提案重新成立，需要证明 L10 的加载方案不覆盖压缩或懒加载，或者某个体积回归必须在 L10 之前就阻断。
