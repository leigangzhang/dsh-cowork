/**
 * DAG 视图样式（P3，按 PlanDag.dc.html 对齐）。React Flow 的结构样式（base.css，不含主题）经构建以文本引入，
 * 它自己的 --xy-* 颜色变量全部改指到 --cwk-* token；节点、泳道、边、右侧详情栏的外观都在这里。
 * 规则：颜色只用 var(--cwk-*)；字重 ≤ 500；圆角只用 var(--cwk-radius-*)。
 */
import FLOW_BASE_CSS from '@xyflow/react/dist/base.css'

export const DAG_CSS = `
${FLOW_BASE_CSS}
.cwl-dag { display: flex; flex-direction: column; gap: 10px; min-width: 0; }

/* 头部右侧工具组（经 headerSlot 挂进 .cwl-plan-head） */
.cwl-dag-controls {
  margin-left: auto; display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
}
.cwl-dag-chip {
  display: inline-flex; align-items: center; gap: 6px;
  height: 28px; padding: 0 10px; box-sizing: border-box;
  border: 1px solid var(--cwk-border); border-radius: var(--cwk-radius-sm);
  background: var(--cwk-surface); color: var(--cwk-muted);
  font: inherit; font-size: 12px; font-weight: 400; line-height: 1.5;
  white-space: nowrap; cursor: pointer;
}
.cwl-dag-chip:hover:not(:disabled) { background: var(--cwk-surfaceMuted); color: var(--cwk-ink); }
.cwl-dag-chip:disabled { opacity: 0.45; cursor: default; }
.cwl-dag-chip:focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: 2px; }
.cwl-dag-chip-critical[aria-pressed="true"] {
  border: 0; background: var(--cwk-accentSoft); color: var(--cwk-accent);
}
.cwl-dag-chip-patch[aria-pressed="true"] {
  border-color: var(--cwk-warn); background: var(--cwk-warnSoft); color: var(--cwk-warn);
}
.cwl-dag-crit-bar {
  width: 14px; height: 3px; border-radius: var(--cwk-radius-xs); background: var(--cwk-accent); flex: none;
}

.cwl-dag-zoom {
  display: inline-flex; flex: 0 0 auto;
  border: 1px solid var(--cwk-border); border-radius: var(--cwk-radius-md); overflow: hidden;
  font-size: 12px; line-height: 1.5;
}
.cwl-dag-zoom-btn, .cwl-dag-zoom-pct {
  height: auto; padding: 5px 14px; margin: 0;
  border: 0; border-left: 1px solid var(--cwk-border); border-radius: 0;
  background: var(--cwk-surface); color: var(--cwk-muted);
  font: inherit; font-size: 12px; font-weight: 400; line-height: 1.5;
  white-space: nowrap;
}
.cwl-dag-zoom-btn:first-child { border-left: 0; }
.cwl-dag-zoom-btn { cursor: pointer; }
.cwl-dag-zoom-btn:hover:not(:disabled) { background: var(--cwk-surfaceMuted); color: var(--cwk-ink); }
.cwl-dag-zoom-btn:disabled { opacity: 0.45; cursor: default; }
.cwl-dag-zoom-btn:focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: -2px; }

/* 主体：宽容器左右分栏（左 756px 画布 + 图例，右详情栏）；窄容器上下堆叠 */
.cwl-dag-body {
  display: flex; flex-direction: column; gap: 12px; min-width: 0; min-height: 0;
}
.cwl-dag-main {
  display: flex; flex-direction: column; gap: 10px; min-width: 0;
}
.cwl-dag-detail-pane {
  min-width: 0; display: flex; flex-direction: column; gap: 10px;
  border-top: 1px solid var(--cwk-borderSoft); padding-top: 12px;
}
@container (min-width: 960px) {
  .cwl-dag:not([data-compact]) .cwl-dag-body {
    flex-direction: row; gap: 16px; min-height: 436px;
  }
  .cwl-dag:not([data-compact]) .cwl-dag-main { width: 756px; flex: none; }
  .cwl-dag:not([data-compact]) .cwl-dag-detail-pane {
    flex: 1; min-width: 0;
    border-top: 0; padding-top: 0;
    border-left: 1px solid var(--cwk-borderSoft); padding-left: 16px;
  }
}

/* 画布与 React Flow 覆盖 */
.cwl-dag-canvas {
  position: relative; width: 100%; background: transparent; overflow: hidden;
  --xy-background-color: transparent;
  --xy-edge-stroke: var(--cwk-border);
  --xy-edge-stroke-width: 1.5;
  --xy-edge-stroke-selected: var(--cwk-accent);
  --xy-node-color: var(--cwk-ink);
  --xy-node-border: 0;
  --xy-node-border-selected: 0;
  --xy-handle-background-color: transparent;
  --xy-selection-background-color: var(--cwk-accentSoft);
  --xy-selection-border: 1px solid var(--cwk-accent);
}
.cwl-dag-canvas .react-flow__edges { z-index: 1; }
.cwl-dag-canvas .react-flow__node { padding: 0; border: 0; background: transparent; box-shadow: none; }
.cwl-dag-canvas .react-flow__node-lane { pointer-events: none; }
.cwl-dag-canvas .react-flow__node:focus-visible { outline: none; }
.cwl-dag-canvas .react-flow__node:focus-visible .cwl-dag-node { outline: 2px solid var(--cwk-accent); outline-offset: 2px; }
.cwl-dag-handle { width: 1px; height: 1px; min-width: 0; min-height: 0; border: 0; background: transparent; opacity: 0; }

/* 泳道 */
.cwl-dag-lane {
  position: relative; width: 100%; height: 100%; box-sizing: border-box;
  border-radius: var(--cwk-radius-md); background: var(--cwk-page);
  pointer-events: none;
}
.cwl-dag-lane-label {
  position: absolute; left: 12px; top: 8px;
  font-size: 11px; line-height: 1.5; color: var(--cwk-soft); white-space: nowrap;
}

/* 节点卡片（148 × 64） */
.cwl-dag-node {
  box-sizing: border-box; width: 148px; height: 64px; padding: 10px 12px;
  display: flex; align-items: center; gap: 8px;
  border-radius: var(--cwk-radius-md); background: var(--cwk-surface); color: var(--cwk-ink);
  box-shadow: 0 1px 2px color-mix(in srgb, var(--cwk-ink) 18%, transparent);
  font-size: 12px; line-height: 17px; cursor: pointer;
}
.cwl-dag-node[data-queued="true"] {
  background: var(--cwk-surface);
  box-shadow: inset 0 0 0 1px var(--cwk-border);
  color: var(--cwk-muted);
}
.cwl-dag-node[data-selected="true"] {
  box-shadow: 0 0 0 2px var(--cwk-accent), 0 2px 6px color-mix(in srgb, var(--cwk-accent) 25%, transparent);
}
.cwl-dag-node[data-status="cancelled"] { color: var(--cwk-muted); }
.cwl-dag-node[data-status="cancelled"] .cwl-dag-node-title { text-decoration: line-through; }
.cwl-dag-node-icon { flex: none; width: 16px; height: 16px; display: block; }
.cwl-dag-node-text {
  min-width: 0; display: flex; flex-direction: column;
}
.cwl-dag-node-title {
  font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.cwl-dag-node-meta {
  color: var(--cwk-soft); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.cwl-dag-node-meta[data-tone="accent"] { color: var(--cwk-accent); }
.cwl-dag-node-meta[data-tone="danger"] { color: var(--cwk-danger); }
.cwl-dag-node-meta[data-tone="warn"] { color: var(--cwk-warn); }

/* 边 */
.cwl-dag-canvas .cwl-dag-edge .react-flow__edge-path {
  stroke: var(--cwk-border); stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round;
}
.cwl-dag-canvas .cwl-dag-edge-feature .react-flow__edge-path { stroke-dasharray: 4 4; }
.cwl-dag-canvas .cwl-dag-edge-critical .react-flow__edge-path {
  stroke: var(--cwk-accent); stroke-width: 2;
}
.cwl-dag-canvas .cwl-dag-edge-added .react-flow__edge-path { stroke: var(--cwk-success); stroke-width: 1.75; }
.cwl-dag-canvas .cwl-dag-edge-removed .react-flow__edge-path { stroke: var(--cwk-danger); stroke-dasharray: 3 3; opacity: 0.7; }

/* 图例 */
.cwl-dag-legend {
  display: flex; align-items: center; flex-wrap: nowrap; gap: 10px; min-width: 0; overflow-x: auto;
  font-size: 12px; line-height: 1.5; color: var(--cwk-soft);
}
.cwl-dag-legend-item[data-tone="ok"] { color: var(--cwk-success); }
.cwl-dag-legend-item[data-tone="run"] { color: var(--cwk-accent); }
.cwl-dag-legend-item[data-tone="danger"] { color: var(--cwk-danger); }
.cwl-dag-legend-item[data-tone="warn"] { color: var(--cwk-warn); }
.cwl-dag-legend-item[data-tone="idle"] { color: var(--cwk-soft); }
.cwl-dag-legend-item[data-tone="ok"] { color: var(--cwk-success); }
.cwl-dag-legend-dot { color: var(--cwk-soft); font-size: 11px; line-height: 1; }
.cwl-dag-legend-item > [data-tone="ok"] { color: var(--cwk-success); }
.cwl-dag-legend-item { display: inline-flex; align-items: center; gap: 6px; }
.cwl-dag-legend-svg { flex: none; width: 12px; height: 12px; display: block; }
.cwl-dag-legend-item { flex: none; white-space: nowrap; }
.cwl-dag-legend-note { margin-left: auto; flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--cwk-soft); }

/* 右侧选中任务详情栏 */
.cwl-dag-hint { margin: 0; font-size: 12px; line-height: 1.5; color: var(--cwk-soft); }
.cwl-dag-detail-h { display: flex; align-items: center; gap: 8px; min-width: 0; }
.cwl-dag-detail-close {
  margin-left: auto; flex: none;
  width: 22px; height: 22px; padding: 0; border: 0; border-radius: var(--cwk-radius-sm);
  background: transparent; color: var(--cwk-soft);
  font: inherit; font-size: 15px; line-height: 1; cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center;
}
.cwl-dag-detail-close:hover { background: var(--cwk-surfaceMuted); color: var(--cwk-ink); }
.cwl-dag-detail-close:focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: 2px; }
.cwl-dag-detail-title {
  font-size: 15px; font-weight: 500; line-height: 1.5; color: var(--cwk-ink);
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.cwl-dag-status-chip {
  display: inline-flex; align-items: center; flex: none;
  height: 22px; padding: 0 10px; border-radius: var(--cwk-radius-sm);
  font-size: 12px; font-weight: 400; white-space: nowrap;
  background: var(--cwk-surfaceMuted); color: var(--cwk-muted);
}
.cwl-dag-status-chip[data-tone="accent"] { background: var(--cwk-accentSoft); color: var(--cwk-accent); }
.cwl-dag-status-chip[data-tone="ok"] { background: var(--cwk-successSoft); color: var(--cwk-success); }
.cwl-dag-status-chip[data-tone="warn"] { background: var(--cwk-warnSoft); color: var(--cwk-warn); }
.cwl-dag-status-chip[data-tone="danger"] { background: var(--cwk-dangerSoft); color: var(--cwk-danger); }
.cwl-dag-status-chip[data-tone="model"] { background: var(--cwk-modelSoft); color: var(--cwk-model); }

.cwl-dag-detail-sub { font-size: 12px; line-height: 1.5; color: var(--cwk-muted); }
.cwl-dag-progress-track {
  height: 4px; border-radius: var(--cwk-radius-xs); background: var(--cwk-borderSoft); overflow: hidden;
}
.cwl-dag-progress-fill {
  height: 4px; border-radius: var(--cwk-radius-xs); background: var(--cwk-accent);
}
.cwl-dag-kvs { display: flex; flex-direction: column; }
.cwl-dag-kvs-extra { display: flex; flex-direction: column; }
.cwl-dag-kvs-extra .cwl-dag-kv { padding: 1px 0; font-size: 11px; }
.cwl-dag-kv {
  display: flex; justify-content: space-between; align-items: baseline; gap: 8px;
  font-size: 12px; line-height: 1.5; padding: 3px 0;
}
.cwl-dag-kv-label { color: var(--cwk-soft); flex: none; }
.cwl-dag-kv-val {
  color: var(--cwk-ink); text-align: right;
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.cwl-dag-section-label { font-size: 12px; line-height: 1.5; color: var(--cwk-soft); }
.cwl-dag-deps { display: flex; gap: 6px; flex-wrap: wrap; }
.cwl-dag-dep-chip {
  display: inline-flex; align-items: center; gap: 6px;
  height: 24px; padding: 0 10px; border: 0; border-radius: var(--cwk-radius-sm);
  background: var(--cwk-surfaceMuted); color: var(--cwk-muted);
  font: inherit; font-size: 12px; font-weight: 400; white-space: nowrap; cursor: pointer;
}
.cwl-dag-dep-chip:hover { background: var(--cwk-accentSoft); color: var(--cwk-accent); }
.cwl-dag-dep-chip:focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: 2px; }
.cwl-dag-scope {
  display: block; font-family: ui-monospace, Menlo, monospace; font-size: 12px; line-height: 1.5;
  background: var(--cwk-page); color: var(--cwk-ink);
  border-radius: var(--cwk-radius-sm); padding: 6px 8px;
  overflow-wrap: anywhere;
}
.cwl-dag-footer-links {
  margin-top: auto; display: flex; gap: 14px; font-size: 12px; line-height: 1.5; flex-wrap: wrap;
}
.cwl-dag-footer-link {
  border: 0; padding: 0; background: transparent;
  color: var(--cwk-accent); font: inherit; font-size: 12px; font-weight: 400;
  text-decoration: none; cursor: pointer;
}
.cwl-dag-footer-link:hover { color: var(--cwk-accent); text-decoration: underline; }
.cwl-dag-footer-link:disabled { color: var(--cwk-soft); cursor: default; text-decoration: none; }
.cwl-dag-footer-link:focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: 2px; border-radius: var(--cwk-radius-xs); }

/* P5 补丁预览 */
.cwl-dag-patch {
  display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap;
  padding: 6px 8px 6px 10px; border-radius: var(--cwk-radius-md); background: var(--cwk-warnSoft);
}
.cwl-dag-patch-title { flex: 1 1 200px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: var(--cwk-ink); }
.cwl-dag-patch-counts { font-size: 12px; color: var(--cwk-muted); font-variant-numeric: tabular-nums; }
.cwl-dag-patch .cwl-btn { flex-shrink: 0; height: 26px; padding: 0 10px; }
.cwl-dag-node[data-diff="added"] { outline: 1.5px dashed var(--cwk-success); outline-offset: -1.5px; background: var(--cwk-successSoft); }
.cwl-dag-node[data-diff="changed"] { outline: 1.5px solid var(--cwk-warn); outline-offset: -1.5px; }
.cwl-dag-node[data-diff="removed"] { opacity: 0.55; outline: 1.5px dashed var(--cwk-danger); outline-offset: -1.5px; }
.cwl-dag-node[data-diff="removed"] .cwl-dag-node-title { text-decoration: line-through; }
.cwl-dag-node[data-diff] .cwl-dag-node-meta { color: var(--cwk-ink); }

/* 运行总览（Main 画板）紧凑 DAG：120×60 节点、96 高泳道、单行任务摘要条。 */
.cwl-dag[data-compact="true"] { gap: 8px; }
.cwl-dag[data-compact="true"] .cwl-dag-body { flex-direction: column; gap: 12px; min-height: 0; }
.cwl-dag[data-compact="true"] .cwl-dag-main { gap: 8px; width: auto; }
.cwl-dag[data-compact="true"] .cwl-dag-canvas { flex: none; }
.cwl-dag[data-compact="true"] .cwl-dag-body[data-side="true"] { flex-direction: row; gap: 16px; align-items: flex-start; }
.cwl-dag[data-compact="true"] .cwl-dag-body[data-side="true"] .cwl-dag-main { flex: none; }
.cwl-dag[data-compact="true"] .cwl-dag-body[data-side="true"] .cwl-dag-detail-pane {
  flex: 0 0 260px; box-sizing: border-box;
  border-top: 0; padding-top: 0; border-left: 1px solid var(--cwk-borderSoft); padding-left: 16px;
}
.cwl-dag[data-compact="true"] .cwl-dag-node {
  width: 120px; height: 60px; padding: 8px 10px; gap: 6px;
  font-size: 11px; line-height: 15px; border-radius: var(--cwk-radius-md);
}
.cwl-dag[data-compact="true"] .cwl-dag-node-icon { width: 14px; height: 14px; }
.cwl-dag[data-compact="true"] .cwl-dag-node[data-current="true"] {
  box-shadow: 0 0 0 2px var(--cwk-accent), 0 2px 6px color-mix(in srgb, var(--cwk-accent) 25%, transparent);
}
.cwl-dag[data-compact="true"] .cwl-dag-lane-label { left: 10px; top: 5px; }
.cwl-dag[data-compact="true"] .cwl-dag-edge-critical { stroke-width: 2; }
.cwl-dag[data-compact="true"] .cwl-dag-legend { gap: 14px; font-size: 11px; }
.cwl-dag[data-compact="true"] .cwl-dag-legend-note { margin-left: auto; }
.cwl-dag-summary {
  display: flex; align-items: center; gap: 10px; min-width: 0;
  min-height: 36px; box-sizing: border-box; padding: 8px 12px;
  border: 1px solid var(--cwk-borderSoft); border-radius: var(--cwk-radius-md);
  font-size: 12px; line-height: 1.5; color: var(--cwk-muted);
}
.cwl-dag-summary-title { color: var(--cwk-ink); font-weight: 500; flex: none; }
.cwl-dag-summary-meta { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cwl-dag-summary-links { margin-left: auto; display: flex; gap: 12px; flex: none; }
/* 共享焦点环：悬停规则成对覆盖，见 styling.md。 */
.cwk-root :focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: 2px; }

`

/** 挂一次 DAG 样式（含 React Flow 结构 CSS 文本）；用 data 标记避免重复挂。 */
export function ensurePlanDagStyles(): void {
  if (typeof document === 'undefined') return
  if (document.querySelector('style[data-cwl-css="plan-dag"]') !== null) return
  const tag = document.createElement('style')
  tag.dataset.cwlCss = 'plan-dag'
  tag.textContent = DAG_CSS
  document.head.appendChild(tag)
}
