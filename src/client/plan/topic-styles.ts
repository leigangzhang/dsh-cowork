/**
 * Topics page styles (migrated from the lab topic-list stylesheet).
 * Colours only use --cwk-* / --cwl-*; mounted once by a data key.
 */
const TOPIC_LIST_CSS = `
.cwl-panel-body:has(> .cwl-topics-split) {
  padding: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  container: cwl-topics-page / inline-size;
}

.cwl-topics-split {
  flex: 1;
  display: flex;
  min-height: 0;
  min-width: 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--cwk-ink);
  background: var(--cwk-surface);
}

.cwl-topics-pane {
  flex: 0 1 608px;
  min-width: 0;
  padding: 10px 14px;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow-y: auto;
}

.cwl-topics-live-h {
  margin: 0;
  padding: 4px 8px 2px;
  font-size: 15px;
  font-weight: 500;
  line-height: 1.5;
  color: var(--cwk-ink);
}

.cwl-topics-live-count {
  color: var(--cwk-soft);
  font-weight: 400;
  font-size: 13px;
}

.cwl-topic-grp-wrap {
  display: flex;
  flex-direction: column;
}

.cwl-topic-grp {
  font-size: 14px;
  font-weight: 500;
  line-height: 1.5;
  color: var(--cwk-ink);
  padding: 10px 8px 4px;
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.cwl-topic-grp-toggle {
  width: 100%;
  border: 0;
  background: transparent;
  font: inherit;
  font-size: 14px;
  font-weight: 500;
  line-height: 1.5;
  color: var(--cwk-soft);
  padding: 14px 8px 4px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  cursor: pointer;
  text-align: left;
}
.cwl-topic-grp-toggle:hover { color: var(--cwk-ink); }
.cwl-topic-grp-toggle:focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: -2px; border-radius: var(--cwk-radius-xs); }

.cwl-topic-tr-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
}

.cwl-topic-tr {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px;
  border-radius: var(--cwk-radius-md);
  cursor: pointer;
  position: relative;
}
.cwl-topic-tr:hover:not([data-selected="true"]) {
  background: var(--cwl-panel-tint);
}
.cwl-topic-tr[data-selected="true"] {
  background: var(--cwk-accentSoft);
}

.cwl-topic-tr-dot {
  width: 8px;
  height: 8px;
  border-radius: var(--cwk-radius-panel);
  flex: none;
  box-sizing: border-box;
  background: var(--cwk-soft);
}
.cwl-topic-tr-dot[data-group="blocked"] { background: var(--cwl-dot-danger); }
.cwl-topic-tr-dot[data-group="running"] { background: var(--cwl-dot-ok); }
.cwl-topic-tr-dot[data-group="queued"] {
  background: var(--cwk-surface);
  border: 1.5px dashed var(--cwl-dot-idle);
}
.cwl-topic-tr-dot[data-group="idle"] { background: var(--cwk-soft); }
.cwl-topic-tr-dot[data-group="resolved"] { background: var(--cwl-dot-idle); }

.cwl-topic-tr-main {
  flex: 1;
  min-width: 0;
}

.cwl-topic-tr-top {
  display: flex;
  gap: 6px;
  align-items: center;
  min-width: 0;
}

.cwl-topic-tr-title {
  font-weight: 500;
  font-size: 13px;
  color: var(--cwk-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cwl-topic-tr[data-group="queued"] .cwl-topic-tr-title {
  color: var(--cwk-muted);
}

.cwl-topic-tr-sub {
  font-size: 12px;
  color: var(--cwk-soft);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cwl-topic-tr[data-selected="true"] .cwl-topic-tr-sub {
  color: var(--cwk-muted);
}

.cwl-topic-chip {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border-radius: var(--cwk-radius-sm);
  font-size: 11px;
  font-weight: 400;
  white-space: nowrap;
  flex: none;
  background: var(--cwk-surfaceMuted);
  color: var(--cwk-muted);
}
.cwl-topic-tr[data-selected="true"] .cwl-topic-chip[data-tone="neutral"] {
  background: var(--cwk-surface);
}
.cwl-topic-chip[data-tone="danger"] {
  background: var(--cwk-dangerSoft);
  color: var(--cwk-danger);
}
.cwl-topic-chip[data-tone="warn"] {
  background: var(--cwk-warnSoft);
  color: var(--cwk-warn);
}

.cwl-topic-meter {
  width: 44px;
  height: 4px;
  border-radius: var(--cwk-radius-xs);
  background: var(--cwk-borderSoft);
  flex: none;
  overflow: hidden;
}
.cwl-topic-tr[data-selected="true"] .cwl-topic-meter {
  background: var(--cwk-surface);
}
.cwl-topic-meter-fill {
  display: block;
  height: 4px;
  border-radius: var(--cwk-radius-xs);
  background: var(--cwl-dot-idle);
}
.cwl-topic-meter-fill[data-active="true"] {
  background: var(--cwk-accent);
}

.cwl-topic-time {
  font-size: 11px;
  color: var(--cwk-soft);
  width: 56px;
  text-align: right;
  flex: none;
}
.cwl-topic-tr[data-selected="true"] .cwl-topic-time {
  color: var(--cwk-muted);
}

.cwl-topic-ib {
  width: 30px;
  height: 30px;
  padding: 0;
  border: 0;
  background: transparent;
  border-radius: var(--cwk-radius-md);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--cwk-muted);
  flex: none;
  cursor: pointer;
}
.cwl-topic-ib:hover {
  background: var(--cwk-surfaceMuted);
  color: var(--cwk-ink);
}
.cwl-topic-ib[aria-pressed="true"] {
  background: var(--cwk-accent);
  color: var(--cwk-surface);
}
.cwl-topic-ib[aria-pressed="true"]:hover {
  background: color-mix(in srgb, var(--cwk-accent) 88%, var(--cwk-ink));
  color: var(--cwk-surface);
}
.cwl-topic-ib:focus-visible {
  outline: 2px solid var(--cwk-accent);
  outline-offset: 2px;
}

.cwl-topic-actions-spacer {
  width: 64px;
  flex: none;
}

.cwl-topic-menu-wrap {
  position: relative;
  display: inline-flex;
  flex: none;
}
.cwl-topic-menu-pop {
  position: absolute;
  top: 32px;
  right: 0;
  z-index: 20;
  min-width: 140px;
  padding: 4px;
  border-radius: var(--cwk-radius-md);
  background: var(--cwk-surface);
  box-shadow: 0 4px 16px color-mix(in srgb, var(--cwk-ink) 22%, transparent);
  display: flex;
  flex-direction: column;
}
.cwl-topic-menu-item {
  border: 0;
  background: transparent;
  color: var(--cwk-ink);
  font: inherit;
  font-size: 12px;
  text-align: left;
  padding: 6px 10px;
  border-radius: var(--cwk-radius-sm);
  cursor: pointer;
  white-space: nowrap;
}
.cwl-topic-menu-item:hover {
  background: var(--cwk-surfaceMuted);
}

.cwl-topics-legend {
  margin-top: auto;
  padding: 10px 8px 4px;
  border-top: 1px solid var(--cwk-borderSoft);
  font-size: 12px;
  color: var(--cwk-soft);
  display: flex;
  gap: 16px;
  flex-wrap: wrap;
}

/* 右侧收件箱栏（按主题筛选 / 全部待审核） */
.cwl-topics-inbox {
  flex: 1 1 0;
  min-width: 280px;
  border-left: 1px solid var(--cwk-borderSoft);
  background: var(--cwl-panel-tint);
  padding: 12px 14px;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 10px;
  overflow-y: auto;
}

.cwl-topics-inbox-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.cwl-topics-thread { display: flex; flex-direction: column; gap: 8px; flex: none; }
.cwl-topics-note { width: 100%; box-sizing: border-box; }
.cwl-topics-card:focus-visible, .cwl-topics-card:focus { outline: 2px solid var(--cwk-accent); outline-offset: -2px; }
.cwl-topics-notice { margin: 0; text-align: center; font-size: 12px; color: var(--cwk-soft); }

.cwl-topics-inbox-h {
  font-size: 14px;
  font-weight: 500;
  color: var(--cwk-ink);
}

.cwl-topics-filter-chip {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border-radius: var(--cwk-radius-sm);
  font-size: 11px;
  font-weight: 400;
  white-space: nowrap;
  gap: 6px;
  border: 0;
  font-family: inherit;
  cursor: pointer;
  background: var(--cwk-accentSoft);
  color: var(--cwl-selected-ink);
}

.cwl-topics-inbox-count {
  margin-left: auto;
  font-size: 12px;
  color: var(--cwk-soft);
}

.cwl-topics-lead {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  color: var(--cwk-muted);
  font-size: 13px;
  line-height: 1.5;
}

.cwl-topics-av {
  width: 22px;
  height: 22px;
  border-radius: var(--cwk-radius-panel);
  background: var(--cwk-accentSoft);
  color: var(--cwk-accent);
  font-size: 11px;
  font-weight: 400;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
}
.cwl-topics-av[data-tone="warn"] {
  background: var(--cwk-warnSoft);
  color: var(--cwk-warn);
}
.cwl-topics-av[data-tone="danger"] {
  background: var(--cwk-dangerSoft);
  color: var(--cwk-danger);
}

.cwl-topics-card {
  background: var(--cwk-surface);
  border-radius: var(--cwk-radius-lg);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-shadow: 0 1px 2px color-mix(in srgb, var(--cwk-ink) 12%, transparent);
}

.cwl-topics-card-head {
  display: flex;
  align-items: center;
  gap: 6px;
}

.cwl-topics-card-title {
  font-weight: 500;
  color: var(--cwk-ink);
}

.cwl-topics-card-meta {
  margin-left: auto;
  font-size: 12px;
  color: var(--cwk-soft);
}
.cwl-topics-card-meta[data-tone="warn"] {
  color: var(--cwk-warn);
}

.cwl-topics-card-code {
  font-family: ui-monospace, Menlo, monospace;
  font-size: 12px;
  background: var(--cwk-surfaceMuted);
  color: var(--cwk-ink);
  border-radius: var(--cwk-radius-sm);
  padding: 6px 8px;
  word-break: break-all;
}

.cwl-topics-card-body {
  font-size: 12px;
  color: var(--cwk-muted);
  white-space: pre-wrap;
  line-height: 1.5;
}

.cwl-topics-card-acts {
  display: flex;
  gap: 8px;
  align-items: center;
}

.cwl-topics-link {
  border: 0;
  background: transparent;
  padding: 0;
  color: var(--cwk-accent);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.cwl-topics-link:hover {
  text-decoration: underline;
}

.cwl-topics-act-spacer {
  margin-left: auto;
}

.cwl-topics-act-secondary {
  height: 30px;
  padding: 0 12px;
  border-radius: var(--cwk-radius-md);
  border: 1px solid var(--cwk-border);
  background: var(--cwk-surface);
  font: inherit;
  font-size: 12px;
  font-weight: 400;
  color: var(--cwk-accent);
  cursor: pointer;
}
.cwl-topics-act-secondary:hover {
  background: var(--cwk-surfaceMuted);
}

.cwl-topics-act-primary {
  height: 30px;
  padding: 0 14px;
  border-radius: var(--cwk-radius-md);
  border: 0;
  background: var(--cwk-accent);
  color: var(--cwk-surface);
  font: inherit;
  font-size: 12px;
  font-weight: 400;
  cursor: pointer;
}
.cwl-topics-act-primary:hover {
  background: color-mix(in srgb, var(--cwk-accent) 88%, var(--cwk-ink));
}

.cwl-topics-reply-row {
  display: flex;
  justify-content: flex-end;
}

.cwl-topics-reply-bubble {
  background: var(--cwk-accentSoft);
  border-radius: var(--cwk-radius-lg);
  padding: 6px 12px;
  color: var(--cwl-selected-ink);
  font-size: 13px;
}

.cwl-topics-quiet {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--cwk-soft);
  align-items: center;
  padding-top: 4px;
}

.cwl-topics-inbox-empty {
  margin: 12px 0 0;
  font-size: 12px;
  color: var(--cwk-soft);
}

@container cwl-topics-page (max-width: 640px) {
  .cwl-topics-split {
    flex-direction: column;
    overflow-y: auto;
  }
  .cwl-topics-pane {
    flex: none;
    overflow-y: visible;
  }
  .cwl-topics-inbox {
    flex: none;
    min-width: 0;
    border-left: 0;
    border-top: 1px solid var(--cwk-borderSoft);
    overflow-y: visible;
  }
}

/* 窄栏：标签换行、去掉用量条，让主题名能读（用量条的数值在宽栏看）。 */
.cwl-topic-tr-list { container: cwl-topics / inline-size; }
@container cwl-topics (max-width: 380px) {
  .cwl-topic-tr-top { flex-wrap: wrap; row-gap: 2px; }
  .cwl-topic-tr-title { flex: 1 0 100%; }
  .cwl-topic-meter { display: none; }
}

/* 窄栏筛选提示与错误回执（收件箱写失败时保留卡片并提供重试）。 */
.cwl-topics-feedback {
  margin: 0; padding: 8px 14px; border-bottom: 1px solid var(--cwk-borderSoft);
  background: var(--cwk-accentSoft); color: var(--cwk-ink); font-size: 12px; line-height: 1.5;
}
.cwl-inbox-error {
  margin: 0 4px 4px; padding: 8px 10px; border-radius: var(--cwk-radius-sm);
  background: var(--cwk-dangerSoft); color: var(--cwk-danger); font-size: 12px;
  display: flex; align-items: center; gap: 8px;
}
.cwl-inbox-error .cwl-topics-link { margin-left: auto; }
.cwk-root :focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: 2px; }
`

/** Mount the stylesheet once per screen; a no-op without a document. */
export function ensureTopicListStyles(): void {
  if (typeof document === 'undefined') return
  if (document.querySelector('style[data-cwl-css="topic"]') !== null) return
  const tag = document.createElement('style')
  tag.dataset.cwlCss = 'topic'
  tag.textContent = TOPIC_LIST_CSS
  document.head.appendChild(tag)
}
