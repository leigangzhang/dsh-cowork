/**
 * Activity stream styles (migrated from the lab activity-stream stylesheet).
 * Colours only use --cwk-* / --cwl-*; mounted once by a data key.
 */
const ACTIVITY_STREAM_CSS = `
.cwl-panel-body:has(> .cwl-act) { padding: 0; display: flex; }
.cwl-act { flex: 1; min-width: 0; display: flex; flex-direction: column; font-size: 13px; line-height: 1.5; }
.cwl-act-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 12px 14px 0; }
.cwl-act-title { margin: 0; display: flex; align-items: center; gap: 8px; color: var(--cwk-ink); font-size: 14px; font-weight: 500; line-height: 1.5; }
.cwl-act-live { display: inline-flex; align-items: center; gap: 6px; color: var(--cwk-soft); font-size: 12px; font-weight: 400; line-height: 1.5; }
.cwl-act .cwl-wil-live { background: var(--cwl-dot-ok); }
.cwl-btn.cwl-act-link {
  height: auto; padding: 0; border: 0; background: transparent; color: var(--cwk-accent);
  font: inherit; font-size: inherit; line-height: inherit; cursor: pointer;
}
.cwl-btn.cwl-act-link:hover:not(:disabled) { background: transparent; text-decoration: underline; }
.cwl-btn.cwl-act-studio { font-size: 12px; line-height: 1.5; }
.cwl-act-chips { display: flex; flex-wrap: wrap; gap: 6px; padding: 8px 14px 0; }
.cwl-act .cwl-studio-chip {
  gap: 0; height: 28px; padding: 0 10px;
  border: 1px solid var(--cwk-border); border-radius: var(--cwk-radius-sm);
  background: var(--cwk-surface); color: var(--cwk-muted);
  box-shadow: none; font-size: 12px; font-weight: 400; line-height: 1.5;
}
.cwl-act .cwl-studio-chip:hover:not([aria-pressed="true"]) { background: var(--cwk-surfaceMuted); color: var(--cwk-ink); }
.cwl-act .cwl-studio-chip[aria-pressed="true"] {
  border-color: var(--cwl-selected); background: var(--cwl-selected); color: var(--cwl-selected-ink);
  font-weight: 400;
}
.cwl-act-groups { flex: 1; min-height: 0; overflow: auto; padding: 8px 14px; }
.cwl-act-day {
  display: flex; justify-content: space-between; margin: 0; padding: 6px 0;
  color: var(--cwk-soft); font-size: 12px; font-weight: 400; line-height: 1.5;
}
.cwl-act-day-count { color: var(--cwk-soft); }
.cwl-act-rows { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0; }
.cwl-act-row { display: grid; grid-template-columns: 12px 40px minmax(0, 1fr); column-gap: 8px; align-items: start; padding: 8px 0; }
.cwl-act-dot { width: 10px; height: 10px; margin-top: 5px; border-radius: var(--cwk-radius-panel); background: var(--cwl-dot-idle); }
.cwl-act-dot[data-category="plan"] { background: var(--cwl-dot-warn); }
.cwl-act-dot[data-category="merge"] { background: var(--cwl-dot-ok); }
.cwl-act-dot[data-category="asset"] { background: var(--cwk-accent); }
.cwl-act-dot[data-category="rule"] { background: var(--cwk-muted); }
.cwl-act-time { color: var(--cwk-soft); font-size: 12px; line-height: 1.5; }
.cwl-act-body { min-width: 0; display: flex; flex-direction: column; gap: 0; }
.cwl-act-label { color: var(--cwk-soft); font-size: 12px; line-height: 1.5; }
.cwl-act-text { color: var(--cwk-ink); font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
.cwl-act-detail { color: var(--cwk-soft); font-size: 12px; line-height: 1.5; }
.cwl-act-error { color: var(--cwk-danger); font-size: 12px; line-height: 1.5; }
.cwl-act .cwl-act-more {
  width: 100%; margin: 6px 0 0; padding: 8px 12px; gap: 0;
  border: 1px dashed var(--cwk-border); border-radius: var(--cwk-radius-md);
  background: var(--cwk-surface); color: var(--cwk-muted);
  font-size: 12px; line-height: 1.5;
}
.cwl-act .cwl-wil-foot {
  border-top: 1px solid var(--cwk-borderSoft);
  color: var(--cwk-soft); font-size: 12px; line-height: 1.5;
}

/* 复用自工作项列表的基础样式（活动流用到的「更早」框与页脚）。 */
.cwl-wil-none { margin: 16px 12px; color: var(--cwk-muted); font-size: 12px; }
.cwl-wil-done-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cwl-wil-done-chevron { color: var(--cwk-muted); }
.cwl-wil-foot {
  flex: 0 0 auto; display: flex; align-items: center; gap: 6px;
  padding: 10px 14px; border-top: 0.5px solid var(--cwk-borderSoft);
  color: var(--cwk-muted); font-size: 12px;
}
.cwk-root :focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: 2px; }
`

/** Mount the stylesheet once per screen; a no-op without a document. */
export function ensureActivityStreamStyles(): void {
  if (typeof document === 'undefined') return
  if (document.querySelector('style[data-cwl-css="activity"]') !== null) return
  const tag = document.createElement('style')
  tag.dataset.cwlCss = 'activity'
  tag.textContent = ACTIVITY_STREAM_CSS
  document.head.appendChild(tag)
}
