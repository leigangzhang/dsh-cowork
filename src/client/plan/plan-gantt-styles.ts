/**
 * 甘特视图（T-0052；按设计稿 PlanGantt.dc.html 对齐）样式：
 * 顶部预计完成 / 截止 / 统一分段 [小时 | 天 | 适应]，纵线网格，现在时间徽标与竖线，
 * 40px 任务行（220px 标签列 + 16px 进度条 + 斜纹预计条 + 1.5px 关键路径蓝框），底部图例。
 *
 * 状态区间用条内分段画：实际运行浅蓝、已完成绿、阻塞红、等审批黄、空闲未上报浅黄；
 * 每段单独 4px 圆角（设计稿里相邻两段也是各自圆角）。
 *
 * 颜色只用 var(--cwk-*)；字重 ≤ 500；圆角只用 --cwk-radius-*（图例色块 3px）。
 * 覆盖 kit-styles.ts 里旧的甘特样式；样式由组件挂一次 <style>。
 */
export const PLAN_GANTT_CSS = `
.cwl-gantt {
  min-width: 0;
  display: flex; flex-direction: column; gap: 14px;
  font-size: 13px; line-height: 1.5; color: var(--cwk-ink);
}
.cwl-gantt-head {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: 8px 12px;
}
.cwl-gantt-eta { color: var(--cwk-soft); font-size: 12px; white-space: nowrap; font-variant-numeric: normal; }
.cwl-gantt-eta-value { color: var(--cwk-soft); font-weight: 400; font-variant-numeric: normal; }
.cwl-gantt-deadline { color: var(--cwk-soft); }

.cwl-gantt-controls {
  display: inline-flex; align-items: stretch; gap: 0;
  border: 1px solid var(--cwk-border); border-radius: var(--cwk-radius-md);
  overflow: hidden; background: var(--cwk-surface);
}
.cwl-gantt-controls .cwl-btn.cwl-gantt-scale-btn,
.cwl-gantt-controls .cwl-btn.cwl-gantt-fit {
  height: 28px; padding: 0 14px; border: 0; border-radius: 0;
  background: transparent; color: var(--cwk-muted);
  font-size: 12px; font-weight: 400; line-height: 1.5;
}
.cwl-gantt-controls .cwl-btn + .cwl-btn { border-left: 1px solid var(--cwk-border); }
.cwl-gantt-controls .cwl-btn:hover:not(:disabled) { background: var(--cwk-surfaceMuted); color: var(--cwk-ink); }
.cwl-gantt-controls .cwl-btn[aria-pressed="true"] {
  background: var(--cwk-accentSoft); color: var(--cwk-accent); font-weight: 400;
}
.cwl-gantt-controls .cwl-btn[aria-pressed="true"]:hover:not(:disabled) {
  background: var(--cwk-accentSoft); color: var(--cwk-accent);
}

.cwl-gantt[data-fit="true"] .cwl-gantt-scroll { overflow-x: hidden; }
.cwl-gantt[data-fit="true"] .cwl-gantt-inner { min-width: 0; }

.cwl-gantt .cwl-gantt-scroll { overflow-x: auto; overflow-y: hidden; }
.cwl-gantt .cwl-gantt-inner { display: flex; align-items: stretch; min-width: 0; }
.cwl-gantt .cwl-gantt-labels {
  flex: 0 0 220px; width: 220px; padding-right: 0;
  position: sticky; left: 0; z-index: 2;
  background: var(--cwk-surface);
}
.cwl-gantt .cwl-gantt-axis-spacer {
  display: flex; align-items: center; height: 28px;
  font-size: 11px; color: var(--cwk-soft); font-variant-numeric: normal;
}
.cwl-gantt .cwl-gantt-group {
  display: flex; align-items: center; height: 28px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 12px; font-weight: 400; color: var(--cwk-soft);
}
.cwl-gantt .cwl-gantt-label {
  display: flex; align-items: center; gap: 3.6px; height: 40px;
  min-width: 0; overflow: hidden;
  font-size: 13px; color: var(--cwk-ink); white-space: nowrap;
}
.cwl-gantt .cwl-gantt-label[data-running="true"] {
  background: var(--cwk-accentSoft);
  border-radius: var(--cwk-radius-md) 0 0 var(--cwk-radius-md);
  font-weight: 500;
}
.cwl-gantt .cwl-gantt-label[data-waiting="true"] { color: var(--cwk-muted); }
.cwl-gantt .cwl-gantt-id {
  flex: 0 0 auto; font-size: 13px; color: inherit;
  font-variant-numeric: normal;
}
.cwl-gantt .cwl-gantt-name {
  min-width: 0; overflow: hidden; text-overflow: ellipsis;
  font-size: 13px; color: inherit;
}

.cwl-gantt .cwl-gantt-time { position: relative; flex: 1 1 0; min-width: 0; }
.cwl-gantt .cwl-gantt-axis { position: relative; height: 28px; }
.cwl-gantt .cwl-gantt-tick {
  position: absolute; top: 6px; padding-left: 4px; white-space: nowrap;
  font-size: 11px; color: var(--cwk-soft); font-variant-numeric: normal;
}

.cwl-gantt-grid { position: absolute; inset: 0; pointer-events: none; z-index: 1; }
.cwl-gantt-gridline {
  position: absolute; top: 0; bottom: 0; width: 1px;
  background: var(--cwk-borderSoft);
}

.cwl-gantt .cwl-gantt-track {
  position: relative; height: 40px;
}
.cwl-gantt .cwl-gantt-track::before { content: none; }
.cwl-gantt .cwl-gantt-track[data-running="true"] {
  background: var(--cwk-accentSoft);
  border-radius: 0 var(--cwk-radius-md) var(--cwk-radius-md) 0;
}

.cwl-gantt .cwl-gantt-slot { position: absolute; top: 12px; height: 16px; z-index: 2; }
.cwl-gantt .cwl-gantt-slot .cwk-tip {
  position: absolute; inset: 0; display: block; height: 100%;
}
.cwl-gantt .cwl-gantt-bar {
  position: absolute; inset: 0; display: block; min-width: 0;
  border-radius: var(--cwk-radius-xs);
}
.cwl-gantt-seg {
  position: absolute; top: 0; height: 100%; display: block;
  border-radius: var(--cwk-radius-xs);
}
.cwl-gantt-seg[data-tone="active"] { background: var(--cwk-accent); }
.cwl-gantt-seg[data-tone="done"] { background: var(--cwk-success); }
.cwl-gantt-seg[data-tone="estimated"] {
  background: repeating-linear-gradient(135deg, var(--cwk-accentSoft) 0 4px, var(--cwk-accentSoft) 4px 8px);
}
.cwl-gantt-seg[data-tone="cancelled"] {
  background: var(--cwk-surfaceMuted); box-shadow: inset 0 0 0 1px var(--cwk-border);
}
.cwl-gantt-seg[data-tone="idle"] { background: var(--cwk-warnSoft); }
.cwl-gantt-seg[data-tone="wait"] { background: var(--cwk-warn); }
.cwl-gantt-seg[data-tone="block"] { background: var(--cwk-danger); }

.cwl-gantt-seg[data-critical="true"],
.cwl-gantt .cwl-gantt-rem[data-critical="true"] {
  outline: none;
  box-shadow: 0 0 0 1.5px var(--cwk-accent);
}

.cwl-gantt .cwl-gantt-rem {
  position: absolute; top: 12px; height: 16px; box-sizing: border-box;
  border: 0; border-radius: var(--cwk-radius-xs); opacity: 1; z-index: 2;
  background: repeating-linear-gradient(135deg, var(--cwk-accentSoft) 0 4px, var(--cwk-accentSoft) 4px 8px);
}

.cwl-gantt .cwl-gantt-now {
  position: absolute; top: 22px; bottom: 0; width: 2px;
  background: var(--cwk-accent); opacity: 1; z-index: 3;
}
.cwl-gantt .cwl-gantt-now::before { content: none; }
.cwl-gantt-now-badge {
  position: absolute; top: 0; z-index: 4;
  padding: 1px 6px; border-radius: var(--cwk-radius-md);
  background: var(--cwk-accent); color: var(--cwk-surface);
  font-size: 11px; line-height: 1.5; font-variant-numeric: normal;
  white-space: nowrap; pointer-events: none;
}

.cwl-gantt .cwl-gantt-note {
  position: absolute; top: 11px; padding-left: 0; white-space: nowrap;
  font-size: 11px; line-height: 1.5; text-decoration: none; z-index: 2;
}
.cwl-gantt .cwl-gantt-note[data-cancelled="true"] { text-decoration: line-through; }
.cwl-gantt .cwl-gantt-note[data-placement="before"] { padding-left: 0; padding-right: 6px; }
.cwl-gantt .cwl-gantt-note[data-placement="below"] { top: 31px; padding-left: 4px; }
/* 状态文字放到条下方时这一行加高，避免压到下一行的条。 */
.cwl-gantt .cwl-gantt-label[data-note-below="true"],
.cwl-gantt .cwl-gantt-track[data-note-below="true"] { height: 50px; }
.cwl-gantt .cwl-gantt-note-danger { color: var(--cwk-danger); text-decoration: none; }
.cwl-gantt .cwl-gantt-note-warn { color: var(--cwk-warn); text-decoration: none; }
.cwl-gantt .cwl-gantt-note-accent { color: var(--cwk-accent); text-decoration: none; }
.cwl-gantt .cwl-gantt-note-neutral { color: var(--cwk-soft); }
.cwl-gantt .cwl-gantt-note-btn {
  border: 0; padding: 0; background: transparent;
  font: inherit; font-size: 11px; line-height: 1.5; cursor: pointer;
}
.cwl-gantt .cwl-gantt-note-btn[data-placement="before"] { padding: 0 6px 0 0; }
.cwl-gantt .cwl-gantt-note-btn:hover { text-decoration: underline; }

.cwl-gantt-legend {
  display: flex; flex-wrap: wrap; align-items: center; gap: 6px 16px;
  padding: 0; color: var(--cwk-soft); font-size: 12px;
}
.cwl-gantt-legend-item { display: inline-flex; align-items: center; gap: 6px; }
.cwl-gantt-legend-swatch {
  width: 18px; height: 10px; flex: 0 0 auto;
  border-radius: var(--cwk-radius-xs);
}
.cwl-gantt-legend-swatch[data-kind="active"] { background: var(--cwk-accent); }
.cwl-gantt-legend-swatch[data-kind="done"] { background: var(--cwk-success); }
.cwl-gantt-legend-swatch[data-kind="estimated"] {
  background: repeating-linear-gradient(135deg, var(--cwk-accentSoft) 0 4px, var(--cwk-accentSoft) 4px 8px);
}
.cwl-gantt-legend-swatch[data-kind="idle"] { background: var(--cwk-warnSoft); }
.cwl-gantt-legend-swatch[data-kind="wait"] { background: var(--cwk-warn); }
.cwl-gantt-legend-swatch[data-kind="block"] { background: var(--cwk-danger); }
.cwl-gantt-legend-swatch[data-kind="critical"] {
  background: var(--cwk-surface); box-shadow: 0 0 0 1.5px var(--cwk-accent);
}
.cwl-gantt-legend-swatch[data-kind="cancelled"] {
  background: var(--cwk-surfaceMuted); box-shadow: inset 0 0 0 1px var(--cwk-border);
}

@container (max-width: 360px) {
  .cwl-gantt .cwl-gantt-inner { min-width: 520px; }
  .cwl-gantt .cwl-gantt-labels { flex: 0 0 52px; width: 52px; }
  .cwl-gantt .cwl-gantt-name { display: none; }
  .cwl-gantt .cwl-gantt-group { height: 16px; }
  .cwl-gantt .cwl-gantt-labels .cwl-gantt-group { visibility: hidden; }
}
/* 共享焦点环：悬停规则成对覆盖，见 styling.md。 */
.cwk-root :focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: 2px; }

`

/** 挂一次样式；用 data 标记避免热重载 / 重复 import 时重复挂。 */
export function ensurePlanGanttStyles(): void {
  if (typeof document === 'undefined') return
  if (document.querySelector('style[data-cwl-css="plan-gantt"]') !== null) return
  const tag = document.createElement('style')
  tag.dataset.cwlCss = 'plan-gantt'
  tag.textContent = PLAN_GANTT_CSS
  document.head.appendChild(tag)
}
