/**
 * 工作项阅读态样式（L12a）：从 lab kit-styles 的工作项文档段迁来
 * （.cwl-document*、.cwl-wi-*、.cwl-md*），外加本包 CSS 用到的 --cwl-* token。
 * 颜色只用 var(--cwk-*) / var(--cwl-*)；字重 ≤ 500；圆角只用 --cwk-radius-*。
 */
export const DOCUMENT_SHELL_CSS = `
/* 文档作用域的设计补充 token（lab kit/design-tokens.ts 的值）。
   只定义在 .cwl-document / .cwl-wil 上，不改全局 body，避免影响既有的 plan 页面。
   每个值用仓库已有的 --cwk-* 角色或 var() fallback 承载，守卫不新增豁免。 */
.cwl-document, .cwl-wil {
  --cwl-selected: var(--cwk-accentSoft, #d3e3fd);
  --cwl-selected-ink: var(--cwk-accent, #0b3f9e);
  --cwl-panel-tint: var(--cwk-page, #f8fafd);
  --cwl-hairline: var(--cwk-borderSoft, #f0f0f0);
  --cwl-dot-ok: var(--cwk-success, #1e8e3e);
  --cwl-dot-warn: var(--cwk-warn, #f9ab00);
  --cwl-dot-idle: var(--cwk-soft, #9aa0a6);
  --cwl-bar-run: var(--cwk-accentSoft, #a8c7fa);
  --cwl-bar-idle: var(--cwk-warnSoft, #feefc3);
  --cwl-model: var(--cwk-model, #6941c6);
  --cwl-warn-ink: var(--cwk-warn, #7a4100);
  --cwl-on-accent: var(--dsw-alias-label-primary-inverted, #ffffff);
  --cwl-node-queued: var(--cwk-surface, #fcfcfd);
  --cwl-shadow-card: var(--dsw-shadow-card, 0 1px 2px rgba(60, 64, 67, 0.15));
  --cwl-shadow-float: var(--dsw-shadow-float, 0 1px 3px rgba(60, 64, 67, 0.25));
  --cwl-shadow-toolbar: var(--dsw-shadow-toolbar, 0 2px 8px rgba(60, 64, 67, 0.3));
  --cwl-shadow-active-drop: var(--dsw-shadow-active-drop, 0 2px 6px rgba(60, 64, 67, 0.2));
}
body[data-ds-dark-theme] .cwl-document, body[data-ds-dark-theme] .cwl-wil {
  --cwl-selected: var(--cwk-accentSoft, #1e3a5f);
  --cwl-selected-ink: var(--cwk-accent, #a8c7fa);
  --cwl-panel-tint: var(--cwk-page, #1a1e26);
  --cwl-hairline: var(--cwk-borderSoft, #252a33);
  --cwl-dot-ok: var(--cwk-success, #4ade80);
  --cwl-dot-warn: var(--cwk-warn, #fbbf24);
  --cwl-dot-idle: var(--cwk-soft, #8b93a1);
  --cwl-bar-run: var(--cwk-accentSoft, #3b6db3);
  --cwl-bar-idle: var(--cwk-warnSoft, #4d3d16);
  --cwl-model: var(--cwk-model, #b692f6);
  --cwl-warn-ink: var(--cwk-warn, #fcd34d);
  --cwl-on-accent: var(--dsw-alias-label-primary-inverted, #ffffff);
  --cwl-node-queued: var(--cwk-surfaceMuted, #1e222b);
  --cwl-shadow-card: var(--dsw-shadow-card, 0 1px 2px rgba(0, 0, 0, 0.4));
  --cwl-shadow-float: var(--dsw-shadow-float, 0 1px 4px rgba(0, 0, 0, 0.5));
  --cwl-shadow-toolbar: var(--dsw-shadow-toolbar, 0 2px 10px rgba(0, 0, 0, 0.55));
  --cwl-shadow-active-drop: var(--dsw-shadow-active-drop, 0 2px 8px rgba(0, 0, 0, 0.45));
}

/* 工作项阅读态（T-0030）：标题行 + Markdown 正文；正文容器留给批注层。 */
.cwl-document {
  flex: 1; min-width: 0; min-height: 0;
  display: flex; flex-direction: column;
  background: var(--cwk-surface);
}
.cwl-document-head {
  flex: 0 0 auto; display: flex; align-items: center; justify-content: space-between; gap: 8px 12px; flex-wrap: wrap;
  padding: 8px 14px; border-bottom: 0.5px solid var(--cwk-borderSoft);
}
.cwl-document-head-edit {
  gap: 10px;
  padding: 12px 20px;
  border-bottom: 0;
  font-size: 13px;
  line-height: 1.5;
}
.cwl-wi-edit-head-left {
  display: flex; align-items: center; gap: 10px; flex: 1 1 200px; min-width: 0; flex-wrap: wrap;
}
.cwl-wi-back {
  display: inline-flex; align-items: center; justify-content: center;
  padding: 0; border: 0; background: transparent; color: var(--cwk-muted); cursor: pointer;
}
.cwl-wi-back:hover:not(:disabled) { color: var(--cwk-ink); }
.cwl-wi-back:disabled { opacity: 0.45; cursor: default; }
.cwl-wi-edit-title {
  margin: 0; font-size: 18px; font-weight: 500; line-height: 1.5; color: var(--cwk-ink);
}
.cwl-document-head-edit .cwl-document-path {
  color: var(--cwk-soft);
}
.cwl-wi-edit-badge {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 2px 8px; border-radius: var(--cwk-radius-sm);
  background: var(--cwk-warnSoft); color: var(--cwl-warn-ink);
  font-size: 12px; font-weight: 400; line-height: 1.5;
}
.cwl-wi-edit-badge-dot {
  width: 6px; height: 6px; border-radius: var(--cwk-radius-panel); background: var(--cwl-dot-warn); flex: none;
}
.cwl-document-crumb {
  flex: 1 1 200px; min-width: 0; margin: 0; display: flex; align-items: baseline;
  color: var(--cwk-muted); font-size: 12px; white-space: nowrap; overflow: hidden;
}
.cwl-document-path {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--cwk-ink); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px;
}
.cwl-document-crumb-rest { flex: 0 1 auto; overflow: hidden; text-overflow: ellipsis; }
.cwl-document-tools { display: flex; align-items: center; gap: 8px; flex: 0 0 auto; }
.cwl-document-modes {
  display: inline-flex; overflow: hidden;
  border: 1px solid var(--cwk-border); border-radius: var(--cwk-radius-md);
  background: var(--cwk-surface); font-size: 12px;
}
.cwl-btn.cwl-document-mode {
  height: auto; padding: 4px 10px; border: 0; border-radius: 0;
  background: transparent; color: var(--cwk-muted); font: inherit; font-size: 12px; font-weight: 400; line-height: 1.5; cursor: pointer;
}
.cwl-btn.cwl-document-mode + .cwl-btn.cwl-document-mode {
  border-left: 1px solid var(--cwk-border);
}
.cwl-btn.cwl-document-mode:hover:not([aria-selected="true"]) {
  background: var(--cwk-surfaceMuted); color: var(--cwk-ink);
}
.cwl-btn.cwl-document-mode[aria-selected="true"] {
  background: var(--cwl-selected); color: var(--cwl-selected-ink); box-shadow: none;
}
.cwl-document-head-edit .cwl-btn.cwl-document-mode {
  padding: 5px 12px;
}
.cwl-btn.cwl-document-threads {
  height: 28px; padding: 0 10px;
  border: 1px solid var(--cwk-border); border-radius: var(--cwk-radius-md);
  background: var(--cwk-surface); color: var(--cwk-muted); font-size: 12px; font-weight: 400;
}
.cwl-btn.cwl-document-threads[aria-pressed="true"] { color: var(--cwk-accent); }
.cwl-btn.cwl-document-confirm {
  height: 28px; padding: 0 12px;
  border: 0; border-radius: var(--cwk-radius-md);
  background: var(--cwk-accent); color: var(--cwl-on-accent); font-size: 12px; font-weight: 400;
}
.cwl-document-head-edit .cwl-btn.cwl-document-threads { height: 32px; padding: 0 12px; }
.cwl-document-head-edit .cwl-btn.cwl-document-confirm { height: 32px; padding: 0 14px; }
.cwl-document-error { margin: 0; padding: 6px 14px; color: var(--cwk-danger); font-size: 12px; }
.cwl-document-foot {
  flex: 0 0 auto; display: flex; align-items: center; gap: 12px;
  padding: 6px 14px; border-top: 0.5px solid var(--cwk-borderSoft);
  color: var(--cwk-soft); font-size: 12px; line-height: 1.5; background: var(--cwk-surface);
}
.cwl-document-foot-edit {
  gap: 14px; padding: 8px 20px; border-top: 1px solid var(--cwk-borderSoft);
}
.cwl-document-foot-live { display: inline-flex; align-items: center; gap: 6px; }
.cwl-document-foot .cwl-wil-live { border-radius: var(--cwk-radius-panel); background: var(--cwl-dot-ok); }
/* 阅读态头部与状态行按 WorkItemSidebar 设计稿；编辑 / 图表 / 画布仍用上面的基础样式。 */
.cwl-document[data-mode="read"] .cwl-document-head {
  padding: 8px 16px; border-bottom: 1px solid var(--cwl-hairline);
}
.cwl-document[data-mode="read"] .cwl-document-crumb {
  gap: 8px; color: var(--cwk-soft); line-height: 18px;
}
.cwl-document[data-mode="read"] .cwl-document-path { color: var(--cwk-soft); }
.cwl-document[data-mode="read"] .cwl-document-modes {
  padding: 0; gap: 0; overflow: hidden;
  border: 1px solid var(--cwk-border); border-radius: var(--cwk-radius-md); background: var(--cwk-surface);
}
.cwl-document[data-mode="read"] .cwl-btn.cwl-document-mode {
  height: 26px; line-height: 18px; border: 0; border-radius: 0; background: transparent; color: var(--cwk-muted);
}
.cwl-document[data-mode="read"] .cwl-btn.cwl-document-mode + .cwl-btn.cwl-document-mode { border-left: 1px solid var(--cwk-border); }
.cwl-document[data-mode="read"] .cwl-btn.cwl-document-mode:hover:not([aria-selected="true"]) { background: var(--cwk-surfaceMuted); }
.cwl-document[data-mode="read"] .cwl-btn.cwl-document-mode[aria-selected="true"] {
  background: var(--cwl-selected); color: var(--cwl-selected-ink); box-shadow: none;
}
.cwl-document[data-mode="read"] .cwl-btn.cwl-document-threads {
  height: 28px; padding: 0 10px; line-height: 18px;
  border: 1px solid var(--cwk-border); border-radius: var(--cwk-radius-md);
  background: var(--cwk-surface); color: var(--cwk-accent); font-weight: 400;
}
.cwl-document[data-mode="read"] .cwl-btn.cwl-document-confirm {
  padding: 0 12px; border-radius: var(--cwk-radius-md); font-weight: 400; line-height: 18px;
}
.cwl-document[data-mode="read"] .cwl-document-foot {
  gap: 12px; padding: 8px 16px; border-top: 1px solid var(--cwk-borderSoft);
  color: var(--cwk-soft); line-height: 18px;
}
.cwl-document-live { display: inline-flex; align-items: center; gap: 6px; }
.cwl-document[data-mode="read"] .cwl-wil-live { width: 6px; height: 6px; border-radius: var(--cwk-radius-panel); background: var(--cwl-dot-ok); }
.cwl-document-foot-hint { color: var(--cwk-soft); }
.cwl-document[data-threads="hidden"] .cwl-anno-gutter,
.cwl-document[data-threads="hidden"] .cwl-anno-rail { visibility: hidden; }
.cwl-document[data-threads="hidden"] .cwl-anno-grid { grid-template-columns: minmax(0, 1fr) 0; column-gap: 0; }
.cwl-document-source {
  list-style: none; margin: 0 auto; padding: 0; max-width: 860px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 1.7; color: var(--cwk-ink);
}
.cwl-document-source-line { display: flex; gap: 12px; }
.cwl-document-source-no { flex: 0 0 28px; text-align: right; color: var(--cwk-soft); user-select: none; }
.cwl-document-source-line code { white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; }
.cwl-document-body { flex: 1; min-height: 0; overflow: auto; padding: 16px 18px 32px; }
.cwl-document-body-edit { padding: 0; overflow: hidden; display: flex; background: var(--cwl-panel-tint); }
.cwl-document[data-mode="read"] .cwl-document-body { padding: 0; }
.cwl-document-md { width: 100%; max-width: 760px; margin: 0 auto; box-sizing: border-box; }
.cwl-document-loading { margin: 0; padding: 16px; color: var(--cwk-muted); font-size: 12px; }

/* MarkdownText 的排版（T-0030）：颜色走 token，字重 ≤ 500。 */
.cwl-md { color: var(--cwk-ink); font-size: 13px; line-height: 1.75; overflow-wrap: anywhere; }
.cwl-md strong, .cwl-md b { font-weight: 500; }
.cwl-md > :first-child { margin-top: 0; }
.cwl-md > :last-child { margin-bottom: 0; }
.cwl-md h1, .cwl-md h2, .cwl-md h3, .cwl-md h4, .cwl-md h5, .cwl-md h6 {
  margin: 20px 0 8px; font-weight: 500; line-height: 1.4; color: var(--cwk-ink);
}
.cwl-md h1 { font-size: 18px; margin-top: 0; }
.cwl-md h2 { font-size: 16px; }
.cwl-md h3 { font-size: 13px; }
.cwl-md p { margin: 0 0 10px; }
.cwl-md ul, .cwl-md ol { margin: 0 0 10px; padding-left: 20px; }
.cwl-md li { margin: 2px 0; }
.cwl-md li > p { margin: 0; }
.cwl-md ul.cwl-md-task-list { list-style: none; padding-left: 0; margin: 0; display: flex; flex-direction: column; gap: 2px; }
.cwl-md li.cwl-md-task-item { margin: 0; }
.cwl-md-task { display: flex; align-items: center; gap: 8px; cursor: default; }
.cwl-md-check { width: 16px; height: 16px; accent-color: var(--cwk-accent); flex: none; }
.cwl-md-check-done { color: var(--cwk-soft); text-decoration: line-through; }
.cwl-md code {
  padding: 1px 4px; border-radius: var(--cwk-radius-xs);
  background: var(--cwk-surfaceMuted); color: var(--cwk-ink);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
}
.cwl-md pre {
  margin: 0 0 12px; padding: 10px 12px; overflow: auto;
  border-radius: var(--cwk-radius-sm); background: var(--cwk-surfaceMuted);
}
.cwl-md pre code { padding: 0; background: transparent; font-size: 11px; line-height: 1.6; }
.cwl-md blockquote {
  margin: 0 0 12px; padding: 2px 0 2px 12px;
  border-left: 2px solid var(--cwk-border); color: var(--cwk-muted);
}
.cwl-md blockquote p { margin: 0; }
.cwl-md table {
  width: 100%; border-collapse: collapse;
  margin: 0 0 12px; font-size: 12px;
}
.cwl-md th, .cwl-md td {
  padding: 5px 8px; border-bottom: 0.5px solid var(--cwk-borderSoft);
  text-align: left; vertical-align: top; overflow-wrap: anywhere;
}
.cwl-md th { background: var(--cwk-surfaceMuted); color: var(--cwk-muted); font-weight: 500; }
.cwl-md hr { margin: 14px 0; border: 0; border-top: 0.5px solid var(--cwk-borderSoft); }
.cwl-md a { color: var(--cwk-accent); text-decoration: none; }
.cwl-md a:hover { text-decoration: underline; }
.cwl-md .cwl-md-image-alt { color: var(--cwk-soft); }

/* 共享焦点环：悬停规则成对覆盖，见 styling.md。 */
.cwl-document :focus-visible, .cwl-wil :focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: 2px; }
`

/** Mount the document reading sheet once per screen; a no-op without a document. */
export function ensureDocumentShellStyles(): void {
  if (typeof document === 'undefined') return
  if (document.querySelector('style[data-cwl-css="document"]') !== null) return
  const tag = document.createElement('style')
  tag.dataset.cwlCss = 'document'
  tag.textContent = DOCUMENT_SHELL_CSS
  document.head.appendChild(tag)
}
