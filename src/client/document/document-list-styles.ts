/**
 * 工作项列表（T-0045）与宿主标签图标 / 徽标的样式。颜色只用 var(--cwk-*)；字重 ≤ 500；圆角只用 --cwk-radius-*。
 * 阶段 Chip 复用工作室的 .cwl-studio-chip。
 */
const DOCUMENT_LIST_CSS = `
.cwl-panel-body:has(> .cwl-wil) { padding: 0; display: flex; }
.cwl-wil { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.cwl-wil-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 12px 12px 6px; }
.cwl-wil-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.cwl-wil .cwl-studio-chip-count { color: var(--cwk-soft); font-size: 11px; }
.cwl-wil .cwl-studio-chip[aria-pressed="true"] .cwl-studio-chip-count { color: var(--cwk-accent); }
.cwl-btn.cwl-wil-search-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 28px; height: 28px; padding: 0; border: 0;
  border-radius: var(--cwk-radius-sm); background: transparent; color: var(--cwk-muted); cursor: pointer;
}
.cwl-btn.cwl-wil-search-btn:hover, .cwl-btn.cwl-wil-search-btn[aria-pressed="true"] { background: var(--cwk-surfaceMuted); color: var(--cwk-ink); }
.cwl-wil-search { margin: 4px 12px 4px; }
.cwl-wil-groups { flex: 1; min-height: 0; overflow: auto; padding: 4px 4px 16px; }
.cwl-wil-group { margin-top: 6px; }
.cwl-wil-group-head {
  display: flex; justify-content: space-between; margin: 8px 8px 4px;
  color: var(--cwk-muted); font-size: 12px; font-weight: 400;
}
.cwl-wil-group-count { color: var(--cwk-soft); }
.cwl-wil-rows { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 2px; }
.cwl-wil-row {
  width: 100%; display: flex; align-items: flex-start; gap: 12px;
  padding: 10px 12px; border: 0; border-radius: var(--cwk-radius-md);
  background: transparent; color: var(--cwk-ink); font: inherit; text-align: left; cursor: pointer;
}
.cwl-wil-row:hover { background: var(--cwk-surfaceMuted); }
.cwl-wil-row[data-open="true"] { background: var(--cwk-accentSoft); }
.cwl-wil-row:focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: -2px; }
.cwl-wil-kind {
  flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center;
  width: 30px; height: 30px; border-radius: var(--cwk-radius-sm);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px;
  background: var(--cwk-accentSoft); color: var(--cwk-accent);
  box-shadow: inset 0 0 0 0.5px var(--cwk-borderSoft);
}
.cwl-wil-kind[data-kind="diagram"] { background: var(--cwk-warnSoft); color: var(--cwk-warn); }
.cwl-wil-kind[data-kind="canvas"] { background: var(--cwk-successSoft); color: var(--cwk-success); }
.cwl-wil-kind[data-size="small"] { width: 18px; height: 16px; font-size: 9px; border-radius: var(--cwk-radius-xs); box-shadow: none; }
.cwl-wil-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.cwl-wil-title { font-size: 13px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cwl-wil-sub { color: var(--cwk-muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cwl-wil-time { flex: 0 0 auto; color: var(--cwk-muted); font-size: 12px; }
.cwl-wil .cwl-wil-done {
  width: calc(100% - 8px); margin: 10px 4px 0; display: flex; align-items: center; gap: 10px;
  padding: 10px 12px; border: 1px dashed var(--cwk-border); border-radius: var(--cwk-radius-md);
  background: transparent; color: var(--cwk-ink); font: inherit; font-size: 12px; text-align: left; cursor: pointer;
}
.cwl-wil .cwl-wil-done:hover { background: var(--cwk-surfaceMuted); }
.cwl-wil .cwl-wil-done-check {
  display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px;
  border-radius: var(--cwk-radius-xs); background: var(--cwk-successSoft); color: var(--cwk-success); font-size: 10px;
}
.cwl-wil .cwl-wil-done-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cwl-wil .cwl-wil-done-chevron { color: var(--cwk-muted); }
.cwl-wil .cwl-wil-done[aria-expanded="true"] { margin-bottom: 4px; }
.cwl-wil .cwl-wil-none { margin: 16px 12px; color: var(--cwk-muted); font-size: 12px; }
.cwl-wil .cwl-wil-foot {
  flex: 0 0 auto; display: flex; align-items: center; gap: 6px;
  padding: 10px 14px; border-top: 0.5px solid var(--cwk-borderSoft);
  color: var(--cwk-muted); font-size: 12px;
}
.cwl-wil-live { width: 6px; height: 6px; border-radius: var(--cwk-radius-xs); background: var(--cwk-success); }

/* 宿主右侧栏标签：种类小图标与计数徽标。 */
.cwl-host-tab-inner { display: inline-flex; align-items: center; gap: 6px; }
.cwl-host-tab-icon-cowork {
  display: inline-block; width: 12px; height: 12px; border-radius: var(--cwk-radius-xs); background: var(--cwk-accent);
}
.cwl-host-tab-badge {
  display: inline-flex; align-items: center; justify-content: center; min-width: 16px; height: 16px; padding: 0 4px;
  border-radius: var(--cwk-radius-sm); background: var(--cwk-warnSoft); color: var(--cwk-warn); font-size: 11px;
}
/*
 * 与活动页共用的类名（cwl-wil-done / -none / -foot）都挂在 .cwl-wil 之下，
 * 活动页（.cwl-act）复用同名类时不继承本表的基样式，外观保持基线。
 */
/* 共享焦点环：悬停规则成对覆盖，见 styling.md。 */
.cwl-wil :focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: 2px; }
`

/** Mount the document list sheet once per screen; a no-op without a document. */
export function ensureDocumentListStyles(): void {
  if (typeof document === 'undefined') return
  if (document.querySelector('style[data-cwl-css="document-list"]') !== null) return
  const tag = document.createElement('style')
  tag.dataset.cwlCss = 'document-list'
  tag.textContent = DOCUMENT_LIST_CSS
  document.head.appendChild(tag)
}
