/**
 * Project-memory page styles (migrated from the lab project-memory stylesheet).
 * Colours only use --cwk-* / --cwl-*; mounted once by a data key.
 */
const PROJECT_MEMORY_CSS = `
.cwl-panel-body:has(> .cwl-mem) { padding: 0; display: flex; container-type: inline-size; }
.cwl-mem {
  flex: 1; min-width: 0; min-height: 0;
  display: grid; grid-template-columns: 220px minmax(0, 1fr);
  color: var(--cwk-ink); font-size: 13px; line-height: 1.5;
}

.cwl-mem-nav { display: flex; flex-direction: column; gap: 2px; padding: 14px 10px; overflow: auto; }
.cwl-mem-nav-list { display: flex; flex-direction: column; gap: 2px; }
.cwl-btn.cwl-mem-nav-item {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  width: 100%; height: auto; padding: 8px 14px; border: 0;
  border-radius: var(--cwk-radius-md); background: transparent;
  color: var(--cwk-muted); font: inherit; font-size: 13px; font-weight: 400; line-height: 1.5;
  text-align: left; cursor: pointer;
}
.cwl-btn.cwl-mem-nav-item:not([aria-pressed="true"]):hover:not(:disabled) { background: var(--cwk-surfaceMuted); color: var(--cwk-ink); }
.cwl-btn.cwl-mem-nav-item:not([aria-pressed="true"]) { color: var(--cwk-muted); }
.cwl-btn.cwl-mem-nav-item[aria-pressed="true"] { background: var(--cwl-selected); color: var(--cwl-selected-ink); font-weight: 500; }
.cwl-btn.cwl-mem-nav-item[aria-pressed="true"]:hover:not(:disabled) { background: var(--cwl-selected); color: var(--cwl-selected-ink); }
.cwl-mem-nav-count { flex: 0 0 auto; color: inherit; font-size: inherit; font-variant-numeric: tabular-nums; }
.cwl-mem-note { margin: 16px 14px 0; color: var(--cwk-soft); font-size: 12px; line-height: 1.5; }

.cwl-mem-main {
  min-width: 0; min-height: 0; overflow: auto;
  padding: 14px 22px; border-left: 1px solid var(--cwk-borderSoft);
  display: flex; flex-direction: column; gap: 10px;
}
.cwl-mem-feedback {
  margin: 0; padding: 8px 10px; border-radius: var(--cwk-radius-sm);
  background: var(--cwk-accentSoft); color: var(--cwk-ink); font-size: 12px; line-height: 1.5;
}
.cwl-mem-section { display: flex; flex-direction: column; gap: 10px; }
.cwl-mem-section + .cwl-mem-section { margin-top: 10px; }
.cwl-mem-section-head { display: flex; align-items: center; gap: 10px; margin: 0 0 2px; }
.cwl-mem-section:first-child .cwl-mem-section-head { min-height: 32px; margin: 0; }
.cwl-mem-h { margin: 0; color: var(--cwk-ink); font-size: 14px; font-weight: 500; line-height: 1.5; }
.cwl-mem-section:first-child .cwl-mem-h { font-size: 18px; }
.cwl-mem-section-note { color: var(--cwk-soft); font-size: 12px; font-weight: 400; }
.cwl-mem-cards { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }

.cwl-mem .cwl-chip { height: 22px; padding: 0 8px; border-radius: var(--cwk-radius-sm); font-size: 11px; font-weight: 400; white-space: nowrap; }
.cwl-mem .cwl-btn.cwl-mem-add {
  margin-left: auto; height: 32px; padding: 0 14px;
  border: 1px solid var(--cwk-border); border-radius: var(--cwk-radius-md);
  background: var(--cwk-surface); color: var(--cwk-accent);
  font: inherit; font-size: 13px; font-weight: 400; line-height: 1.5;
}
.cwl-mem .cwl-btn.cwl-mem-add:hover:not(:disabled) { background: var(--cwk-surface); border-color: var(--cwk-accent); }
.cwl-card.cwl-mem-card {
  display: flex; flex-direction: column; gap: 6px;
  padding: 12px 14px; border: 1px solid var(--cwk-borderSoft); border-radius: var(--cwk-radius-lg);
  background: var(--cwk-surface); box-shadow: none;
}
.cwl-card.cwl-mem-card[data-enforced="true"] {
  border-color: var(--cwl-bar-run); background: var(--cwl-panel-tint);
}
/* 决策卡片同时带旧的 .cwl-memory-item（studio.spec 按它计数），外观覆盖回和其它卡片一致。 */
.cwl-card.cwl-mem-card.cwl-memory-item {
  padding: 12px 14px; border: 1px solid var(--cwk-borderSoft); border-radius: var(--cwk-radius-lg); background: var(--cwk-surface);
}
.cwl-mem-card-head { display: flex; align-items: center; gap: 8px; }
.cwl-mem-card-head .cwl-mem-card-title { flex: 1; min-width: 0; }
.cwl-mem-card-head .cwl-chip { margin-left: auto; flex: none; }
.cwl-mem-card-title { margin: 0; color: var(--cwk-ink); font-size: 13px; font-weight: 500; line-height: 1.5; overflow-wrap: anywhere; }
.cwl-mem-card-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; color: var(--cwk-soft); font-size: 12px; line-height: 1.5; }
.cwl-mem-card .cwl-btn.cwl-memory-link {
  height: auto; padding: 0; border: 0; border-radius: 0; background: transparent;
  color: var(--cwk-accent); font-size: 12px; font-weight: 400; line-height: 1.5;
}
.cwl-mem-card .cwl-btn.cwl-memory-link:hover:not(:disabled) {
  background: transparent; color: var(--cwl-selected-ink); text-decoration: underline;
}

.cwl-mem-empty { margin: 0; padding: 8px 2px; color: var(--cwk-muted); font-size: 12px; line-height: 1.5; }
.cwl-mem-placeholder {
  margin: 0; padding: 12px 14px; border: 1px dashed var(--cwk-borderSoft);
  border-radius: var(--cwk-radius-lg); background: var(--cwk-surface);
  color: var(--cwk-muted); font-size: 13px; line-height: 1.5;
}

/* 新增规则：设计稿只有按钮，编辑态是覆盖层（不参与设计稿对齐）。 */
.cwl-mem-dialog-layer {
  position: fixed; inset: 0; z-index: 40; display: flex; align-items: center; justify-content: center;
  background: color-mix(in srgb, var(--cwk-ink) 24%, transparent);
}
.cwl-mem-dialog {
  width: min(420px, calc(100vw - 32px)); box-sizing: border-box;
  display: flex; flex-direction: column; gap: 12px;
  padding: 20px; border-radius: var(--cwk-radius-xl);
  background: var(--cwk-surface); color: var(--cwk-ink);
  box-shadow: 0 12px 40px color-mix(in srgb, var(--cwk-ink) 16%, transparent);
}
.cwl-mem-dialog-title { margin: 0; font-size: 16px; font-weight: 500; line-height: 1.5; }
.cwl-mem-dialog-field { display: flex; flex-direction: column; gap: 6px; color: var(--cwk-muted); font-size: 12px; }
.cwl-mem-dialog-input {
  min-height: 84px; padding: 8px 10px; box-sizing: border-box; resize: vertical; line-height: 1.5;
  border: 1px solid var(--cwk-border); border-radius: var(--cwk-radius-md);
  background: var(--cwk-surface); color: var(--cwk-ink); font: inherit; font-size: 13px;
}
.cwl-mem-dialog-error { margin: 0; color: var(--cwk-danger); font-size: 12px; line-height: 1.5; }
.cwl-mem-dialog-actions { display: flex; justify-content: flex-end; gap: 8px; }
.cwl-mem .cwl-btn.cwl-btn-primary { background: var(--cwk-accent); color: var(--cwk-surface); }
.cwl-mem .cwl-btn.cwl-btn-primary:hover:not(:disabled) { background: var(--cwl-selected-ink); }

@container (max-width: 599px) {
  .cwl-mem { display: flex; flex-direction: column; }
  .cwl-mem-nav { flex: 0 0 auto; padding: 0 8px; border-bottom: 1px solid var(--cwk-borderSoft); overflow: visible; }
  .cwl-mem-nav-list { flex-direction: row; gap: 0; overflow-x: auto; border-bottom: 1px solid var(--cwk-borderSoft); }
  .cwl-btn.cwl-mem-nav-item {
    flex: 0 0 auto; width: auto; padding: 10px 6px 8px;
    border-radius: 0; border-bottom: 2px solid transparent; font-size: 12px;
  }
  .cwl-btn.cwl-mem-nav-item:not([aria-pressed="true"]):hover:not(:disabled) { background: transparent; color: var(--cwk-ink); }
  .cwl-btn.cwl-mem-nav-item[aria-pressed="true"]:hover:not(:disabled) { background: transparent; color: var(--cwk-accent); }
  .cwl-btn.cwl-mem-nav-item[aria-pressed="true"] { background: transparent; border-bottom-color: var(--cwk-accent); color: var(--cwk-accent); }
  .cwl-mem-nav-count { margin-left: 0; font-size: 11px; }
  .cwl-mem-note { margin: 8px 0; }
  .cwl-mem-main { flex: 1; min-height: 0; overflow: auto; border-left: 0; padding: 12px 14px 24px; }
  .cwl-mem-section + .cwl-mem-section { margin-top: 6px; }
  .cwl-mem-section:first-child .cwl-mem-section-head { min-height: 0; }
  .cwl-mem-section:first-child .cwl-mem-h { font-size: 16px; }
  .cwl-mem .cwl-btn.cwl-mem-add { height: 28px; padding: 0 10px; font-size: 12px; }
}

.cwk-root :focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: 2px; }
`

/** Mount the stylesheet once per screen; a no-op without a document. */
export function ensureProjectMemoryStyles(): void {
  if (typeof document === 'undefined') return
  if (document.querySelector('style[data-cwl-css="memory"]') !== null) return
  const tag = document.createElement('style')
  tag.dataset.cwlCss = 'memory'
  tag.textContent = PROJECT_MEMORY_CSS
  document.head.appendChild(tag)
}
