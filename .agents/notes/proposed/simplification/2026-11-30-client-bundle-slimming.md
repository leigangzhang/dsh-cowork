# Proposal: 压缩 client bundle，重型查看器按需加载

Status: proposed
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
3. **按需加载**，取决于 R0 探针的结论：
   - **宿主允许插件注入额外的 `<script>`，或者支持 `import()` 一个由插件 HTTP 路由提供的 URL**：Excalidraw 与 CodeMirror 各自构建成一个独立闭包 `lib/client-canvas.js`、`lib/client-editor.js`，经插件路由提供，查看器首次打开时加载。主闭包只保留一个加载桩和加载失败时的降级界面（只读源码视图）。
   - **宿主不允许**：只做第 1、2 点。在 [docs/KNOWN_ISSUES.md](../../../../docs/KNOWN_ISSUES.md) 登记「重型查看器随面板加载」，并写明重估条件。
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
