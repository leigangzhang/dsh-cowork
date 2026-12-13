/**
 * 协议入口：宿主侧与浏览器端都只从这里导入协议。
 *
 * 协议只有类型和常量，不依赖 Node 或 DOM，因此它是各层都可以导入的契约叶子
 * （按目录登记在 `tests/guards/architecture.test.mjs`）。这里的名字就是 V0.7 的线格式；
 * 改动属于协议变更，规则与版本历史见 `docs/plan/v0.7/design/super-agent/protocol.md`。
 */
export * from './model.js'
export * from './task-state.js'
export * from './plan-state.js'
export * from './patch.js'
export * from './tools.js'
export * from './events.js'
export * from './panel.js'
export * from './defaults.js'
export * from './document.js'
export * from './studio.js'
export * from './observe.js'
