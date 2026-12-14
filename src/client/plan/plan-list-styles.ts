/**
 * 列表视图（T-0051；P7 对齐设计稿 PlanList.dc.html）样式。
 * 颜色只用 var(--cwk-*)；字重 ≤ 500；圆角只用 --cwk-radius-*（进度条/关键路径条用 2px）。
 *
 * 宽面板：筛选条 + 搜索/分组 + 七列表格（任务 26% / 状态 13% / 依赖 11% / 用时预计 17% / 上下文 14% / 更新 11% / 操作 8%）。
 * 窄面板：七列都保留，表格左右滑动。
 */
export const PLAN_LIST_CSS = `
.cwl-plan-list {
  display: flex; flex-direction: column; gap: 14px; min-width: 0;
  color: var(--cwk-ink); font-size: 13px; line-height: 1.5;
}

.cwl-pl-filters {
  display: flex; flex-wrap: nowrap; align-items: center; gap: 6px;
  min-width: 0; overflow-x: auto;
}
.cwl-btn.cwl-pl-filter {
  flex: 0 0 auto; display: inline-flex; align-items: center; gap: 0;
  height: 28px; padding: 0 12px; white-space: nowrap;
  border: 1px solid var(--cwk-border); border-radius: var(--cwk-radius-sm);
  background: var(--cwk-surface); color: var(--cwk-muted);
  font-size: 12px; font-weight: 400; line-height: 1.5;
}
.cwl-btn.cwl-pl-filter:hover:not(:disabled) {
  background: var(--cwk-surfaceMuted); color: var(--cwk-ink);
}
.cwl-btn.cwl-pl-filter[aria-pressed="true"] {
  border-color: var(--cwk-accentSoft); background: var(--cwk-accentSoft);
  color: var(--cwk-accent); font-weight: 400;
}
.cwl-btn.cwl-pl-filter[aria-pressed="true"]:hover:not(:disabled) {
  background: var(--cwk-accentSoft); color: var(--cwk-accent);
}
.cwl-pl-filter-count {
  color: inherit;
}

.cwl-pl-tools {
  margin-left: auto; display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
  min-width: 0;
}
.cwl-btn.cwl-pl-group-mode { flex: none; }
.cwl-pl-search {
  display: inline-flex; align-items: center; gap: 6px;
  width: 224px; height: 32px; padding: 0 12px; box-sizing: border-box;
  border-radius: var(--cwk-radius-md); background: var(--cwk-surfaceMuted);
  color: var(--cwk-soft);
}
.cwl-pl-search svg { flex: 0 0 auto; }
.cwl-pl-search-input {
  border: 0; background: transparent; color: var(--cwk-ink);
  font: inherit; font-size: 12px; width: 150px; min-width: 0; outline-offset: 2px;
  /* input[type=search] 的浏览器自带外观（放大镜、清除按钮、圆角）全部去掉，只留我们自己的图标。 */
  appearance: none; -webkit-appearance: none;
}
.cwl-pl-search-input::-webkit-search-decoration,
.cwl-pl-search-input::-webkit-search-cancel-button,
.cwl-pl-search-input::-webkit-search-results-button,
.cwl-pl-search-input::-webkit-search-results-decoration {
  appearance: none; -webkit-appearance: none; display: none;
}
.cwl-pl-search-input::placeholder { color: var(--cwk-soft); }

.cwl-pl-cp {
  display: inline-block; width: 3px; height: 14px; flex: 0 0 auto;
  border-radius: var(--cwk-radius-xs); background: var(--cwk-accent);
  margin-right: 6px; vertical-align: -2px;
}
.cwl-btn.cwl-pl-filter-cp .cwl-pl-cp { margin-right: 6px; vertical-align: middle; }

/* 表格比栏宽时整体左右滑动，所有列都保留。 */
.cwl-pl-scroll { overflow-x: auto; min-width: 0; }
.cwl-pl-table {
  min-width: 840px; width: 100%; border-collapse: collapse; table-layout: fixed;
  font-size: 13px; color: var(--cwk-ink);
}
.cwl-pl-table th, .cwl-pl-table td { box-sizing: border-box; }
.cwl-pl-table th {
  font-weight: 500; font-size: 12px; color: var(--cwk-soft);
  text-align: left; padding: 8px 10px;
  border-bottom: 1px solid var(--cwk-borderSoft);
  white-space: nowrap;
}
.cwl-pl-table .cwl-pl-col-task { width: 26%; }
.cwl-pl-table .cwl-pl-col-status { width: 13%; }
.cwl-pl-table .cwl-pl-col-deps { width: 11%; }
.cwl-pl-table .cwl-pl-col-time { width: 17%; white-space: nowrap; }
.cwl-pl-table .cwl-pl-col-context { width: 14%; white-space: nowrap; }
.cwl-pl-table .cwl-pl-col-updated { width: 11%; }
.cwl-pl-table .cwl-pl-col-entry { width: 8%; white-space: nowrap; }
/* 表格按最小宽度左右滑动时重新分列：用时和操作列给足。 */
@container (max-width: 900px) {
  .cwl-pl-table .cwl-pl-col-task { width: 22%; }
  .cwl-pl-table .cwl-pl-col-deps { width: 7%; }
  .cwl-pl-table .cwl-pl-col-time { width: 23%; }
  .cwl-pl-table .cwl-pl-col-context { width: 13%; }
  .cwl-pl-table .cwl-pl-col-updated { width: 10%; }
  .cwl-pl-table .cwl-pl-col-entry { width: 12%; }
}

.cwl-btn.cwl-pl-sort {
  display: inline-flex; align-items: center; gap: 2px; height: auto; padding: 0;
  border: 0; border-radius: 0; background: transparent; color: var(--cwk-soft);
  font: inherit; font-size: 12px; font-weight: 500; cursor: pointer;
}
.cwl-btn.cwl-pl-sort:hover:not(:disabled) { background: transparent; color: var(--cwk-ink); }
.cwl-btn.cwl-pl-sort[data-sort] { color: var(--cwk-ink); }
.cwl-pl-sort-mark { font-size: 12px; }

.cwl-pl-group-row td {
  background: var(--cwk-page); font-size: 12px; color: var(--cwk-muted);
  padding: 7px 10px; border-bottom: 1px solid var(--cwk-borderSoft);
}
.cwl-btn.cwl-pl-group-toggle {
  display: block; width: 100%; height: auto;
  padding: 0; border: 0; border-radius: 0;
  background: transparent; color: var(--cwk-muted);
  font: inherit; font-size: 12px; font-weight: 400; line-height: 1.5; text-align: left; cursor: pointer;
}
.cwl-btn.cwl-pl-group-toggle:hover:not(:disabled) { background: transparent; color: var(--cwk-ink); }
.cwl-pl-group-label { font-weight: 400; }

.cwl-plan-list .cwl-pl-table tr.cwl-plan-row {
  display: table-row; padding: 0; border-radius: 0;
  font-size: 13px; color: var(--cwk-ink); cursor: pointer;
}
.cwl-plan-list .cwl-pl-table tr.cwl-plan-row td {
  padding: 9px 10px; border-bottom: 1px solid var(--cwk-borderSoft);
  vertical-align: middle;
}
.cwl-plan-list .cwl-pl-table tr.cwl-plan-row:hover td {
  background: var(--cwk-page);
}
.cwl-plan-list .cwl-pl-table tr.cwl-plan-row[data-running="true"] td {
  background: color-mix(in srgb, var(--cwk-accentSoft) 44%, var(--cwk-surface));
}
.cwl-plan-list .cwl-pl-table tr.cwl-plan-row[data-expanded="true"] td {
  background: var(--cwk-accentSoft);
}

.cwl-btn.cwl-pl-task-btn {
  display: flex; align-items: center; gap: 0; width: 100%; height: auto;
  padding: 0; border: 0; border-radius: 0; background: transparent; color: var(--cwk-ink);
  font: inherit; font-size: 13px; font-weight: 400; text-align: left; cursor: pointer;
}
.cwl-btn.cwl-pl-task-btn:hover:not(:disabled) { background: transparent; }
.cwl-plan-row[data-running="true"] .cwl-btn.cwl-pl-task-btn { font-weight: 500; }
.cwl-plan-row[data-waiting="true"] .cwl-btn.cwl-pl-task-btn { color: var(--cwk-muted); }
.cwl-pl-id { flex: 0 0 auto; margin-right: 3.5px; }
.cwl-pl-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.cwl-pl-status {
  display: inline-flex; align-items: center; gap: 6px;
  font-size: 12px; white-space: nowrap;
}
.cwl-pl-status-ic { flex: 0 0 auto; }
.cwl-pl-status[data-tone="ok"] { color: var(--cwk-success); }
.cwl-pl-status[data-tone="accent"] { color: var(--cwk-accent); }
.cwl-pl-status[data-tone="model"] { color: var(--cwk-model); }
.cwl-pl-status[data-tone="danger"] { color: var(--cwk-danger); }
.cwl-pl-status[data-tone="warn"] { color: var(--cwk-warn); }
.cwl-pl-status[data-tone="neutral"] { color: var(--cwk-soft); }

.cwl-pl-sub {
  color: var(--cwk-soft); font-size: 12px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.cwl-pl-time-cell { display: contents; }
/* 表格窄到时间列放不下时：先压进度条，再截数字，不盖到旁边的上下文列。 */
@container (max-width: 1040px) {
  .cwl-pl-time-cell { display: flex; align-items: baseline; min-width: 0; white-space: nowrap; }
  .cwl-pl-time-text { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .cwl-pl-time-cell .cwl-pl-meter { flex: 0 999 56px; min-width: 0; }
}
.cwl-pl-meter { flex: 0 999 56px; min-width: 0; }
.cwl-pl-meter {
  display: inline-block; flex: 0 0 auto; width: 56px; height: 4px;
  border-radius: var(--cwk-radius-xs); background: var(--cwk-borderSoft);
  vertical-align: middle; margin-right: 6px; overflow: hidden;
}
.cwl-pl-meter-fill { display: block; height: 4px; border-radius: var(--cwk-radius-xs); background: var(--cwk-soft); }
.cwl-pl-meter-fill[data-tone="accent"] { background: var(--cwk-accent); }
.cwl-pl-meter-fill[data-tone="warn"] { background: var(--cwk-warn); }
.cwl-pl-time-text[data-over="true"],
.cwl-pl-time[data-over="true"] { color: var(--cwk-warn); }

.cwl-plan-list .cwl-btn.cwl-plan-open {
  display: inline; height: auto; padding: 0; border: 0; border-radius: 0;
  background: transparent; color: var(--cwk-accent);
  font: inherit; font-size: 12px; font-weight: 400; line-height: 1.5;
}
.cwl-plan-list .cwl-btn.cwl-plan-open + .cwl-btn.cwl-plan-open { margin-left: 6px; }
.cwl-plan-list .cwl-btn.cwl-plan-open:hover:not(:disabled) {
  background: transparent; color: var(--cwk-accent); text-decoration: underline;
}
.cwl-plan-list .cwl-btn.cwl-plan-open.cwl-plan-open-inbox { color: var(--cwk-accent); }
.cwl-pl-entry-text { color: var(--cwk-accent); font-size: 12px; }
.cwl-plan-list .cwl-btn.cwl-plan-open.cwl-pl-hover-only { visibility: hidden; }
.cwl-plan-list .cwl-plan-row:hover .cwl-btn.cwl-plan-open.cwl-pl-hover-only,
.cwl-plan-list .cwl-plan-row:focus-within .cwl-btn.cwl-plan-open.cwl-pl-hover-only { visibility: visible; }

.cwl-pl-detail-row td {
  padding: 4px 10px 10px; border-bottom: 1px solid var(--cwk-borderSoft);
}
.cwl-pl-detail {
  position: sticky; left: 0; box-sizing: border-box; max-width: calc(100cqw - 48px);
  padding: 10px 12px;
  border-radius: var(--cwk-radius-sm);
  background: var(--cwk-surfaceMuted);
}
.cwl-pl-facts {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(96px, 1fr));
  gap: 6px 12px; margin: 0;
}
.cwl-pl-fact dt { color: var(--cwk-soft); font-size: 12px; }
.cwl-pl-fact dd {
  margin: 2px 0 0; color: var(--cwk-ink); font-size: 12px;
  font-variant-numeric: tabular-nums; overflow-wrap: anywhere;
}

.cwl-pl-legend {
  display: flex; flex-wrap: wrap; align-items: center; gap: 16px;
  font-size: 12px; color: var(--cwk-soft);
}
.cwl-pl-legend-item { display: inline-flex; align-items: center; }

/* 窄栏：搜索框让出宽度，和标题、切换同一行。 */
@container (max-width: 640px) {
  .cwl-pl-filters { gap: 4px; }
  .cwl-btn.cwl-pl-filter { padding: 0 8px; }
  .cwl-pl-tools { flex-wrap: nowrap; }
  .cwl-pl-search { flex: 1 1 0; width: auto; min-width: 88px; }
  .cwl-pl-search-input { flex: 1 1 0; width: 0; }
  .cwl-pl-facts { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px 8px; }
}
.cwl-plan-list .cwl-btn.cwl-plan-open.cwl-plan-open-inbox { position: relative; overflow: visible; padding-right: 16px; }
.cwl-pl-inbox-badge {
  position: absolute; top: -6px; right: 0; min-width: 14px; height: 14px; padding: 0 3px; box-sizing: border-box;
  display: inline-flex; align-items: center; justify-content: center; border-radius: var(--cwk-radius-md);
  background: var(--cwk-danger); color: var(--cwk-surface); font-size: 10px; font-weight: 500; line-height: 1;
}
/* 共享焦点环：悬停规则成对覆盖，见 styling.md。 */
.cwk-root :focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: 2px; }

`

/** 挂一次样式（T-0049 同款做法）；用 data 标记避免热重载 / 重复 import 时重复挂。 */
export function ensurePlanListStyles(): void {
  if (typeof document === 'undefined') return
  if (document.querySelector('style[data-cwl-css="plan-list"]') !== null) return
  const tag = document.createElement('style')
  tag.dataset.cwlCss = 'plan-list'
  tag.textContent = PLAN_LIST_CSS
  document.head.appendChild(tag)
}
