/**
 * Shared component stylesheet for `src/client/ui/*`.
 *
 * Two rules decide what belongs here:
 *
 * 1. Colours and radii come from the `--cwk-*` layer ([theme.ts](../theme.ts)),
 *    which resolves every role through a host `--dsw-alias-*` token. The sheet
 *    carries no raw colour and no bare radius: the only literals are the
 *    fallbacks inside `var()`.
 * 2. A component keeps the legacy class its call site already rendered, so the
 *    visible class contract of the panel and the work-item viewer does not
 *    change; this sheet styles only what those sheets never owned (the popup
 *    menu surface and the tooltip anchor).
 *
 * The block is inlined into both existing sheets instead of mounted as a third
 * style tag: each surface must carry the alias layer whether or not the other
 * one is on screen, and a shared tag would need a mount owner neither surface
 * can prove.
 */
import { COWORK_ALIASES, COWORK_THEME_CSS } from '../theme.ts'

/** `var(--cwk-<role>)`: the shared layer, addressed by role, never by value. */
function aliasVar(role: keyof typeof COWORK_ALIASES): string {
  return `var(--cwk-${role})`
}

/**
 * Component rules. Each selector is a `cwk-*` class the components emit beside
 * their legacy class; nothing here re-styles a legacy class.
 */
const COMPONENT_CSS = `
.cwk-menu {
  position: absolute;
  z-index: 30;
  min-width: 132px;
  padding: 4px;
  border: 0.5px solid ${aliasVar('borderSoft')};
  border-radius: var(--cwk-radius-md);
  background: ${aliasVar('surface')};
  color: ${aliasVar('ink')};
  /* The host elevation carries its own hairline stroke and works in both
     themes; the reviewed fallback keeps a readable card on a host without it. */
  box-shadow: var(--dsw-elevation-prominent, 0 6px 16px color-mix(in srgb, ${aliasVar('ink')} 14%, transparent));
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.cwk-menu-item {
  padding: 5px 8px;
  border: 0;
  border-radius: var(--cwk-radius-sm);
  background: transparent;
  color: var(--cwk-ink);
  font: inherit;
  font-size: 11.5px;
  text-align: left;
  cursor: pointer;
}

.cwk-menu-item:hover {
  background: ${aliasVar('surfaceMuted')};
}

.cwk-menu-item:focus-visible {
  outline: 2px solid ${aliasVar('accent')};
  outline-offset: -2px;
}

.cwk-menu-item[aria-checked="true"] {
  color: ${aliasVar('accent')};
}

.cwk-tip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
}

.cwk-menu-trigger {
  border: 0;
  padding: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.cwk-menu-trigger:focus-visible {
  outline: 2px solid ${aliasVar('accent')};
  outline-offset: 2px;
}

/* Shared focus ring for the cwl-* controls migrated from the lab kit. */
.cwk-root :focus-visible {
  outline: 2px solid ${aliasVar('accent')};
  outline-offset: 2px;
}

/* cwl-* shared controls and plan-page styles merged from the lab kit-styles sheet. */
.cwl-panel {
  flex: 1; display: flex; flex-direction: column; min-height: 0; min-width: 0;
  background: var(--cwk-surface); color: var(--cwk-ink);
  font-size: 13px; line-height: 1.5;
  container: cwl-panel / inline-size;
}
.cwl-panel-body { flex: 1; min-height: 0; overflow: auto; padding: 16px; }

/* 面板壳标签与页头（由 lab 面板样式迁入）；每个已访问标签页保持挂载。 */
.cwl-panel-tabs {
  display: flex; gap: 4px; padding: 6px 12px 0;
  border-bottom: 1px solid var(--cwk-borderSoft);
}
.cwl-panel-tab {
  border: 0; border-bottom: 3px solid transparent; background: transparent;
  color: var(--cwk-muted); font: inherit; font-size: 13px; font-weight: 400; line-height: 20px;
  padding: 12px 12px 10px; cursor: pointer;
}
.cwl-panel-tab[aria-selected="true"] {
  color: var(--cwk-accent); border-bottom-color: var(--cwk-accent); font-weight: 500;
}
.cwl-panel-tab:focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: -2px; border-radius: var(--cwk-radius-xs); }
.cwl-panel-status {
  display: flex; align-items: center; gap: 10px; flex: none;
  height: 42px; box-sizing: border-box; padding: 10px 16px 0;
  background: var(--cwk-surface); color: var(--cwk-ink);
}
.cwl-panel-heading { margin: 0; font-size: 15px; font-weight: 500; line-height: 1.5; }
.cwl-panel-project { font-size: 12px; color: var(--cwk-soft); }
.cwl-panel-run {
  margin-left: 4px; display: inline-flex; align-items: center; gap: 6px; height: 24px; padding: 0 10px;
  border-radius: var(--cwk-radius-sm); background: var(--cwk-successSoft); color: var(--cwk-success);
  font-size: 12px; line-height: 1.5; white-space: nowrap;
}
.cwl-panel-run-dot { width: 6px; height: 6px; border-radius: var(--cwk-radius-panel); background: var(--cwk-success); flex: none; }
.cwl-panel-icon {
  margin-left: auto; width: 32px; height: 32px; flex: none;
  display: inline-flex; align-items: center; justify-content: center;
  border: 0; border-radius: var(--cwk-radius-md); background: transparent; color: var(--cwk-muted);
  cursor: pointer;
}
.cwl-panel-icon:hover { background: var(--cwk-surfaceMuted); color: var(--cwk-ink); }
.cwl-panel-icon:focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: -2px; }
@container cwl-panel (max-width: 480px) {
  .cwl-panel-tabs { gap: 2px; padding: 6px 8px 0; }
  .cwl-panel-tab { padding: 10px 12px 8px; }
}
.cwl-panel-tabpage { flex: 1; min-height: 0; min-width: 0; display: flex; }
.cwl-panel-tabpage[hidden] { display: none; }
.cwl-panel-body:has(.cwl-plan-layout),
.cwl-panel-body:has(.cwl-topics-split),
.cwl-panel-body:has(.cwl-mem),
.cwl-panel-body:has(.cwl-act) {
  padding: 0; display: flex; flex-direction: column; overflow: hidden;
}
.cwl-panel-body:has(.cwl-topics-split) { container: cwl-topics-page / inline-size; }
.cwl-panel-body:has(.cwl-mem) { container-type: inline-size; }
.cwl-studio-chip {
  display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 12px;
  border: 0; border-radius: var(--cwk-radius-sm);
  background: var(--cwk-surface); color: var(--cwk-muted);
  box-shadow: 0 0 0 0.5px var(--cwk-border);
  font: inherit; font-size: 12px; cursor: pointer;
}
.cwl-studio-chip:hover { background: var(--cwk-surfaceMuted); color: var(--cwk-ink); }
.cwl-studio-chip[aria-pressed="true"] {
  background: var(--cwk-accentSoft); color: var(--cwk-accent);
  box-shadow: none; font-weight: 500;
}
.cwl-studio-chip:focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: 1px; }

.cwl-btn {
  display: inline-flex; align-items: center; gap: 6px;
  height: 28px; padding: 0 12px;
  border: 0; border-radius: var(--cwk-radius-sm);
  font: inherit; font-size: 12px; font-weight: 500; cursor: pointer;
  background: var(--cwk-surfaceMuted); color: var(--cwk-ink);
}
.cwl-btn[data-variant="primary"] { background: var(--cwk-accent); color: var(--cwk-surface); }
.cwl-btn[data-variant="ghost"] { background: transparent; color: var(--cwk-accent); }
.cwl-btn:hover:not(:disabled) { background: color-mix(in srgb, var(--cwk-accent) 10%, var(--cwk-surfaceMuted)); }
.cwl-btn[data-variant="primary"]:hover:not(:disabled) { background: color-mix(in srgb, var(--cwk-accent) 88%, var(--cwk-ink)); }
.cwl-btn[data-variant="ghost"]:hover:not(:disabled) { background: var(--cwk-accentSoft); }
.cwl-btn:disabled { opacity: 0.45; cursor: default; }
.cwl-btn:focus-visible, .cwl-icon-btn:focus-visible, .cwl-input:focus-visible, .cwl-card[role="button"]:focus-visible, button.cwl-card:focus-visible {
  outline: 2px solid var(--cwk-accent); outline-offset: 2px;
}

.cwl-icon-btn {
  width: 28px; height: 28px; display: inline-flex; align-items: center; justify-content: center;
  border: 0; border-radius: var(--cwk-radius-sm); background: transparent; color: var(--cwk-muted);
  font: inherit; cursor: pointer;
}
.cwl-icon-btn:hover:not(:disabled) { background: var(--cwk-surfaceMuted); color: var(--cwk-ink); }

.cwl-chip {
  display: inline-flex; align-items: center; height: 20px; padding: 0 8px;
  border-radius: var(--cwk-radius-xs); font-size: 11px; font-weight: 500;
  background: var(--cwk-surfaceMuted); color: var(--cwk-muted);
}
.cwl-chip[data-tone="accent"] { background: var(--cwk-accentSoft); color: var(--cwk-accent); }
.cwl-chip[data-tone="ok"] { background: var(--cwk-successSoft); color: var(--cwk-success); }
.cwl-chip[data-tone="warn"] { background: var(--cwk-warnSoft); color: var(--cwk-warn); }
.cwl-chip[data-tone="danger"] { background: var(--cwk-dangerSoft); color: var(--cwk-danger); }
.cwl-chip[data-tone="model"] { background: var(--cwk-modelSoft); color: var(--cwk-model); }

.cwl-card {
  display: block; width: 100%; box-sizing: border-box; text-align: left;
  padding: 12px 14px; border: 0; border-radius: var(--cwk-radius-md);
  background: var(--cwk-surface); color: var(--cwk-ink); font: inherit;
  box-shadow: 0 0 0 0.5px var(--cwk-borderSoft);
}
button.cwl-card { cursor: pointer; }
button.cwl-card:hover { background: var(--cwk-surfaceMuted); }
.cwl-card-title { font-weight: 500; margin-bottom: 4px; }
.cwl-card-meta { color: var(--cwk-muted); font-size: 12px; }

.cwl-field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--cwk-muted); }
.cwl-input {
  height: 30px; padding: 0 10px; box-sizing: border-box;
  border: 0; border-radius: var(--cwk-radius-sm);
  background: var(--cwk-surfaceMuted); color: var(--cwk-ink); font: inherit; font-size: 13px;
}
.cwl-input::placeholder { color: var(--cwk-soft); }
.cwl-input:disabled { opacity: 0.5; }

.cwl-skeleton-row { display: flex; flex-direction: column; gap: 6px; padding: 10px 0; }
.cwl-skeleton-title, .cwl-skeleton-line { height: 10px; border-radius: var(--cwk-radius-xs); background: var(--cwk-surfaceMuted); }
.cwl-skeleton-title { width: 40%; }
.cwl-skeleton-line { width: 80%; }

.cwl-menu-anchor { position: relative; display: inline-block; }
.cwl-empty .cwl-btn { margin-top: 12px; background: var(--cwk-surface); }
/* 共享表没给不可用菜单项样式；先在 lab 补上，迁回时并入 CWK_CSS。 */
.cwk-menu-item:disabled { opacity: 0.45; cursor: default; }
.cwk-menu-item:disabled:hover { background: transparent; }

/* 只给读屏：类型名、任务号在视觉上由图标和标题表达，但 e2e 与读屏仍要读得到。 */
.cwl-sr-only {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0;
}


/* 计划标签页：单栏（收件箱和通知在主题页）。 */
.cwl-panel-body:has(> .cwl-plan-layout) { padding: 0; display: flex; container-type: inline-size; }
.cwl-plan-layout {
  flex: 1 1 auto; min-width: 0; min-height: 0;
  display: flex; flex-direction: column; overflow: auto;
}
.cwl-plan-layout-main { display: flex; flex-direction: column; gap: 12px; min-width: 0; padding: 14px 18px 20px; }

/* 左上：计划区单行头部 + 分段切换 [DAG | 列表 | 甘特]（对齐 PlanList / PlanGantt / PlanDag 设计稿） */
.cwl-plan-quad {
  container-type: inline-size; display: flex; flex-direction: column; gap: 14px;
  padding: 20px 24px; box-sizing: border-box;
  font-size: 13px; line-height: 1.5; color: var(--cwk-ink);
}
.cwl-plan-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.cwl-plan-head-extra { display: contents; }
.cwl-plan-head .cwl-gantt-controls { margin-left: auto; }
.cwl-plan-title {
  margin: 0; font-size: 16px; font-weight: 500; line-height: 1.5; color: var(--cwk-ink);
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.cwl-plan-seg {
  display: inline-flex; flex: 0 0 auto;
  border: 1px solid var(--cwk-border); border-radius: var(--cwk-radius-md); overflow: hidden;
  font-size: 12px; line-height: 1.5;
}
.cwl-plan-seg-btn {
  height: auto; padding: 5px 14px; border: 0; border-left: 1px solid var(--cwk-border);
  background: var(--cwk-surface); color: var(--cwk-muted);
  font: inherit; font-size: 12px; font-weight: 400; line-height: 1.5; cursor: pointer; white-space: nowrap;
}
.cwl-plan-seg-btn:first-child { border-left: 0; }
.cwl-plan-seg-btn:hover { background: var(--cwk-surfaceMuted); color: var(--cwk-ink); }
.cwl-plan-seg-btn[aria-selected="true"] {
  background: var(--cwk-accentSoft); color: var(--cwk-accent); font-weight: 400;
}
/* 运行总览（Main 画板）的紧凑计划区：外层已由计划布局留出 18px，这里不再加内边距。 */
.cwl-plan-planner { display: none; }
.cwl-plan-quad[data-overview="true"] { padding: 0; gap: 8px; }
.cwl-plan-quad[data-overview="true"] .cwl-plan-head { gap: 12px 8px; min-height: 28px; }
.cwl-plan-quad[data-overview="true"] .cwl-plan-planner {
  display: inline-flex; align-items: center; flex: none;
  height: 24px; padding: 0 10px; border-radius: var(--cwk-radius-sm);
  background: var(--cwk-surfaceMuted); color: var(--cwk-muted);
  font-size: 12px; line-height: 1.5; white-space: nowrap;
}
.cwl-plan-quad[data-overview="true"] .cwl-plan-seg { margin-left: auto; }
.cwl-plan-quad[data-overview="true"] .cwl-plan-seg-btn { padding: 5px 12px; }
.cwl-plan-quad[data-overview="true"] .cwl-plan-seg-btn[aria-selected="true"] {
  background: var(--cwk-accentSoft); color: var(--cwk-accent);
}
.cwl-plan-quad[data-overview="true"] .cwl-plan-head-extra { display: flex; flex: 0 0 100%; min-width: 0; }
.cwl-plan-quad[data-overview="true"] .cwl-dag-controls {
  width: 100%; margin-left: 0; gap: 8px; flex-wrap: nowrap; min-height: 22px;
}
.cwl-plan-quad[data-overview="true"] .cwl-dag-chip-critical {
  height: auto; padding: 0; border: 0; background: transparent;
  gap: 8px; font-size: 12px; color: var(--cwk-muted);
}
.cwl-plan-quad[data-overview="true"] .cwl-dag-chip-critical:hover:not(:disabled) { background: transparent; color: var(--cwk-ink); }
.cwl-plan-quad[data-overview="true"] .cwl-dag-chip-critical[aria-pressed="true"] { background: transparent; color: var(--cwk-muted); }
.cwl-plan-quad[data-overview="true"] .cwl-dag-chip-patch { height: 22px; padding: 0 10px; border-radius: var(--cwk-radius-sm); font-size: 12px; }
.cwl-plan-quad[data-overview="true"] .cwl-dag-zoom { order: 1; margin-left: auto; }
.cwl-plan-quad[data-overview="true"] .cwl-dag-chip-patch { order: 2; }
.cwl-plan-quad[data-overview="true"] .cwl-dag-zoom-btn,
.cwl-plan-quad[data-overview="true"] .cwl-dag-zoom-pct { padding: 2px 10px; }
.cwl-dag-crit-detail { display: none; }
.cwl-plan-quad[data-overview="true"] .cwl-dag-crit-detail { display: inline; color: var(--cwk-muted); }

/* 计划列（非总览）：切换和工具与标题同一行；控件收紧，标题放不下时省略。 */
@container (max-width: 599px) {
  .cwl-plan-quad:not([data-overview="true"]) .cwl-plan-head { flex-wrap: nowrap; gap: 8px; }
  .cwl-plan-quad:not([data-overview="true"]) .cwl-plan-title { flex: none; }
  .cwl-plan-quad:not([data-overview="true"]) .cwl-plan-seg-btn { padding: 5px 8px; }
  .cwl-plan-quad:not([data-overview="true"]) .cwl-dag-crit-bar { display: none; }
  .cwl-plan-quad:not([data-overview="true"]) .cwl-plan-head-extra { display: flex; flex: 1 1 auto; justify-content: flex-end; min-width: max-content; }
  .cwl-plan-quad:not([data-overview="true"]) .cwl-plan-head-extra > * { flex: 1 1 auto; justify-content: flex-end; flex-wrap: nowrap; margin-left: 0; }
  .cwl-plan-quad:not([data-overview="true"]) .cwl-dag-controls { gap: 6px; }
  .cwl-plan-quad:not([data-overview="true"]) .cwl-dag-chip { padding: 0 8px; }
  .cwl-plan-quad:not([data-overview="true"]) .cwl-dag-zoom-btn,
  .cwl-plan-quad:not([data-overview="true"]) .cwl-dag-zoom-pct { padding: 5px 7px; }
  .cwl-plan-quad:not([data-overview="true"]) .cwl-dag-patch-more,
  .cwl-plan-quad:not([data-overview="true"]) .cwl-dag-zoom-pct,
  .cwl-plan-quad:not([data-overview="true"]) .cwl-dag-legend-more { display: none; }
}
/* 再窄就分两行：标题和切换在上，工具在下铺满整行。 */
@container (max-width: 504px) {
  .cwl-plan-quad:not([data-overview="true"]) .cwl-plan-head { flex-wrap: wrap; }
  .cwl-plan-quad:not([data-overview="true"]) .cwl-plan-title { flex: 0 1 auto; }
  .cwl-plan-quad:not([data-overview="true"]) .cwl-plan-seg { margin-left: auto; }
  .cwl-plan-quad:not([data-overview="true"]) .cwl-plan-head-extra { flex: 0 0 100%; min-width: 0; justify-content: flex-start; }
  .cwl-plan-quad:not([data-overview="true"]) .cwl-plan-head-extra > * { justify-content: flex-start; flex-wrap: wrap; }
}

/* 列表和甘特的头部工具不多，总览宽度下也和标题排在同一行（DAG 的工具保留第二行）。 */
.cwl-plan-quad[data-overview="true"]:not([data-view="dag"]) .cwl-plan-head { flex-wrap: nowrap; gap: 8px; }
.cwl-plan-quad[data-overview="true"]:not([data-view="dag"]) .cwl-plan-planner { display: none; }
.cwl-plan-quad[data-overview="true"]:not([data-view="dag"]) .cwl-plan-title { flex: none; }
.cwl-plan-quad[data-overview="true"]:not([data-view="dag"]) .cwl-plan-seg { margin-left: 0; }
.cwl-plan-quad:not([data-view="dag"]) .cwl-plan-head-extra {
  display: flex; flex: 1 1 auto; min-width: 0; align-items: center; justify-content: flex-start; gap: 10px;
}
.cwl-plan-quad:not([data-view="dag"]) .cwl-plan-head-extra > .cwl-gantt-eta { flex: 0 0 auto; margin-left: 0; }
.cwl-plan-quad:not([data-view="dag"]) .cwl-plan-head-extra > .cwl-gantt-controls { flex: 0 0 auto; margin-left: auto; }
.cwl-plan-quad:not([data-view="dag"]) .cwl-plan-head-extra > .cwl-pl-tools { flex: 1 1 auto; justify-content: flex-end; }
@container (max-width: 700px) {
  .cwl-plan-quad .cwl-gantt-eta-label { display: none; }
}

/* 左下：运行观测区（四卡 + 按 Feature 时间线 + 指标明细） */
.cwl-obs-section { display: flex; flex-direction: column; gap: 14px; }
.cwl-obs-head { display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; }
.cwl-obs-title { margin: 0; font-size: 13px; font-weight: 500; color: var(--cwk-ink); }
.cwl-obs-subtitle { font-size: 12px; color: var(--cwk-muted); }
.cwl-obs-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
@container (max-width: 560px) {
  .cwl-obs-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
.cwl-obs-tile {
  background: var(--cwk-page); border-radius: var(--cwk-radius-lg); padding: 12px;
  display: flex; flex-direction: column; gap: 6px; min-width: 0;
}
.cwl-obs-tile-label { font-size: 11px; color: var(--cwk-soft); line-height: 1.5; }
.cwl-obs-tile-val { position: relative; top: -1px; font-size: 18px; font-weight: 500; color: var(--cwk-ink); font-variant-numeric: tabular-nums; line-height: 1.5; }
.cwl-obs-tile-sub { font-size: 11px; font-weight: 400; color: var(--cwk-soft); }
.cwl-obs-tile-health { position: relative; top: -1px; font-size: 13px; font-weight: 500; color: var(--cwk-ink); font-variant-numeric: tabular-nums; line-height: 1.5; }
.cwl-obs-warn { color: var(--cwk-warn); }
.cwl-obs-tile-meta { position: relative; top: -1px; font-size: 11px; color: var(--cwk-soft); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; line-height: 1.5; }
.cwl-obs-bar-track { position: relative; top: -1px; height: 4px; border-radius: var(--cwk-radius-xs); background: var(--cwk-borderSoft); overflow: hidden; }
.cwl-obs-bar-fill { height: 4px; border-radius: var(--cwk-radius-xs); background: var(--cwk-accent); }
.cwl-obs-spark { position: relative; top: -1px; width: 100%; height: 18px; fill: none; stroke: var(--cwk-accent); stroke-width: 1.5; }

.cwl-obs-timeline { display: flex; flex-direction: column; gap: 6px; margin-top: -3px; font-size: 11px; color: var(--cwk-soft); }
.cwl-obs-tl-row { display: flex; align-items: center; gap: 8px; }
.cwl-obs-tl-name { width: 64px; flex: 0 0 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--cwk-muted); line-height: 1.5; }
.cwl-obs-tl-track { flex: 1 1 auto; position: relative; height: 10px; border-radius: var(--cwk-radius-xs); background: var(--cwk-surfaceMuted); }
.cwl-obs-tl-seg { position: absolute; top: 0; height: 10px; border-radius: var(--cwk-radius-xs); background: var(--cwk-border); }
.cwl-obs-tl-seg[data-tone="running"] { background: var(--cwk-accent); }
.cwl-obs-tl-seg[data-tone="idle"] { background: var(--cwk-accent); }
.cwl-obs-tl-seg[data-tone="blocked"] { background: var(--cwk-danger); }
.cwl-obs-tl-seg[data-tone="awaiting_approval"] { background: var(--cwk-warn); }
.cwl-obs-tl-seg[data-tone="suspect"] { background: var(--cwk-warn); }
.cwl-obs-tl-seg[data-tone="done"] { background: var(--cwk-success); }
.cwl-obs-tl-now { position: absolute; top: -3px; width: 2px; height: 16px; background: var(--cwk-ink); }
.cwl-obs-tl-axis { display: flex; justify-content: space-between; padding-left: 72px; font-variant-numeric: tabular-nums; color: var(--cwk-soft); line-height: 1.5; }
.cwl-obs-tl-axis-now { color: var(--cwk-ink); font-weight: 500; }

.cwl-observe {
  display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 14px;
  margin: 0; padding: 0; background: transparent;
  font-size: 11px;
}
.cwl-observe-item { display: flex; align-items: baseline; gap: 4px; min-width: 0; }
.cwl-observe-label { color: var(--cwk-soft); font-size: 11px; }
.cwl-observe-value { margin: 0; color: var(--cwk-muted); font-size: 11px; font-variant-numeric: tabular-nums; }
.cwl-plan-tabs {
  display: flex; gap: 4px; margin-bottom: 8px;
  border-bottom: 0.5px solid var(--cwk-borderSoft);
}
.cwl-plan-tab {
  height: auto; padding: 6px 8px 5px; border: 0; border-bottom: 2px solid transparent;
  border-radius: 0; background: transparent; color: var(--cwk-muted);
  font: inherit; font-size: 12px; cursor: pointer;
}
.cwl-plan-tab:hover:not(:disabled) { background: transparent; color: var(--cwk-ink); }
.cwl-plan-tab[aria-selected="true"] { color: var(--cwk-accent); border-bottom-color: var(--cwk-accent); font-weight: 500; }
.cwl-plan-tab:focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: -2px; border-radius: var(--cwk-radius-xs); }
.cwl-plan-view { min-width: 0; }
.cwl-plan-empty { margin: 8px 0; color: var(--cwk-muted); font-size: 12px; line-height: 1.6; }

.cwl-plan-list { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
.cwl-plan-row {
  display: grid;
  grid-template-columns: 36px minmax(0, 1fr) 56px 56px 34px 34px 38px 40px;
  align-items: center; gap: 4px; min-width: 0;
  padding: 4px 8px; border-radius: var(--cwk-radius-sm);
  font-size: 11px; color: var(--cwk-ink);
}
.cwl-plan-list-head { padding-top: 0; padding-bottom: 2px; color: var(--cwk-soft); font-size: 11px; }
.cwl-plan-group { min-width: 0; }
.cwl-plan-group-h { display: flex; align-items: baseline; gap: 8px; margin: 0 0 2px; padding: 0 8px; }
.cwl-plan-group-title { font-size: 12px; font-weight: 500; color: var(--cwk-muted); }
.cwl-plan-group-count { color: var(--cwk-soft); font-size: 11px; font-variant-numeric: tabular-nums; }
.cwl-plan-rows { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 1px; }
.cwl-plan-rows .cwl-plan-row:hover { background: var(--cwk-surfaceMuted); }
.cwl-plan-num { color: var(--cwk-soft); font-size: 11px; font-variant-numeric: tabular-nums; }
.cwl-plan-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cwl-plan-status { display: flex; min-width: 0; }
.cwl-plan-status .cwl-chip { height: 18px; padding: 0 5px; font-size: 10px; white-space: nowrap; max-width: 100%; }
.cwl-plan-col { color: var(--cwk-muted); font-variant-numeric: tabular-nums; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cwl-plan-col-token { text-align: right; }

/* 面板宽度不足时只留任务号、标题、状态、活跃耗时；靠容器查询，不看视口。 */
@container (max-width: 360px) {
  .cwl-plan-row { grid-template-columns: 32px minmax(0, 1fr) 58px 44px; gap: 4px; }
  .cwl-plan-col-session, .cwl-plan-col-start, .cwl-plan-col-finish, .cwl-plan-col-token { display: none; }
}

/* 甘特视图（T-0028）：左侧任务列 + 右侧时间轴；条用 div 画，不引图表库。 */
.cwl-gantt { min-width: 0; }
.cwl-gantt-scroll { overflow-x: auto; overflow-y: hidden; }
.cwl-gantt-inner { display: flex; align-items: stretch; min-width: 0; }
.cwl-gantt-labels {
  flex: 0 0 190px; width: 190px; box-sizing: border-box; padding-right: 10px;
  position: sticky; left: 0; z-index: 2; background: var(--cwk-surface);
}
.cwl-gantt-axis-spacer { height: 24px; }
.cwl-gantt-group {
  display: flex; align-items: center; height: 24px; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--cwk-muted); font-size: 12px; font-weight: 500;
}
.cwl-gantt-label { display: flex; align-items: center; gap: 6px; height: 30px; min-width: 0; }
.cwl-gantt-id { flex: 0 0 auto; color: var(--cwk-soft); font-size: 11px; font-variant-numeric: tabular-nums; }
.cwl-gantt-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.cwl-gantt-time { position: relative; flex: 1 1 0; min-width: 0; }
.cwl-gantt-axis { position: relative; height: 24px; }
.cwl-gantt-tick {
  position: absolute; top: 2px; white-space: nowrap;
  color: var(--cwk-soft); font-size: 10px; font-variant-numeric: tabular-nums;
}
.cwl-gantt-track { position: relative; height: 30px; }
.cwl-gantt-track::before {
  content: ""; position: absolute; left: 0; right: 0; top: 50%;
  border-top: 0.5px dashed var(--cwk-borderSoft);
}
.cwl-gantt-slot { position: absolute; top: 8px; height: 14px; }
.cwl-gantt-slot .cwk-tip { display: block; height: 100%; }
.cwl-gantt-bar {
  display: block; width: 100%; height: 100%; min-width: 2px;
  box-sizing: border-box; border-radius: var(--cwk-radius-xs);
}
.cwl-gantt-bar-done { background: var(--cwk-success); }
.cwl-gantt-bar-active { background: var(--cwk-accent); }
.cwl-gantt-bar-estimated { background: var(--cwk-surface); box-shadow: inset 0 0 0 1px var(--cwk-soft); }
.cwl-gantt-bar-cancelled { background: var(--cwk-surfaceMuted); box-shadow: inset 0 0 0 1px var(--cwk-border); }
.cwl-gantt-rem {
  position: absolute; top: 10px; height: 10px; box-sizing: border-box;
  border: 1px dashed var(--cwk-accent); border-left: 0; opacity: 0.55;
}
.cwl-gantt-note {
  position: absolute; top: 8px; white-space: nowrap;
  color: var(--cwk-muted); font-size: 10px; text-decoration: line-through;
}
.cwl-gantt-now { position: absolute; top: 18px; bottom: 0; width: 1px; background: var(--cwk-accent); opacity: 0.85; }
.cwl-gantt-now::before {
  content: ""; position: absolute; top: 0; left: -3px;
  width: 7px; height: 7px; border-radius: var(--cwk-radius-xs); background: var(--cwk-accent);
}

/* 窄面板：任务列只留任务号，时间轴横向滚动，标签列吸在左边。 */
@container (max-width: 360px) {
  .cwl-gantt-inner { min-width: 520px; }
  .cwl-gantt-labels { flex-basis: 52px; width: 52px; }
  .cwl-gantt-name { display: none; }
  .cwl-gantt-group { height: 14px; }
  .cwl-gantt-labels .cwl-gantt-group { visibility: hidden; }
}

/* 计划列表的任务行入口（T-0030）：有工作项的任务在悬停 / 聚焦时显示「打开文档」。
   绝对定位、不占网格列，既不挤掉标题，也不改既有 plan-list 截图基线。 */
.cwl-plan-row { position: relative; }
.cwl-plan-doc-action {
  position: absolute; right: 8px; top: 50%; transform: translateY(-50%);
  opacity: 0; pointer-events: none;
}
.cwl-plan-row:hover .cwl-plan-doc-action,
.cwl-plan-row:focus-within .cwl-plan-doc-action { opacity: 1; pointer-events: auto; }
.cwl-btn.cwl-plan-open {
  height: 18px; padding: 0 6px;
  font-size: 11px; white-space: nowrap;
  background: var(--cwk-surface);
}


`

/** The shared sheet: the alias layer first, then the component rules. */
export const CWK_CSS = `${COWORK_THEME_CSS}\n${COMPONENT_CSS}`
