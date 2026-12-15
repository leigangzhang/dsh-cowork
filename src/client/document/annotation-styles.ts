/**
 * 批注层与修订视图样式（P4，Claude）。颜色只用 var(--cwk-*)；字重 ≤ 500；圆角只用 --cwk-radius-*。
 * 高亮走 CSS Custom Highlight（::highlight），不改宿主渲染的 DOM；建议预览是唯一写进正文的 DOM 增量。
 */
export const ANNOTATION_CSS = `
.cwl-anno { min-width: 0; }
.cwl-anno-grid {
  position: relative;
  display: grid;
  /* 设计稿 884 宽时批注栏 274；侧栏更窄时按 40% 收，正文不至于被挤成一条。 */
  grid-template-columns: minmax(0, 1fr) min(274px, 40%);
  column-gap: 0;
}
.cwl-anno[data-layout="rail"] .cwl-anno-grid { grid-template-columns: minmax(0, 1fr) 24px; column-gap: 6px; }
.cwl-anno-doc { min-width: 0; padding: 47px 28px 20px; box-sizing: border-box; }
.cwl-anno-doc .cwl-document-md { width: 100%; max-width: none; margin: 0; font-size: 14px; line-height: 1.75; }

/* 阅读态正文：设计稿的 MarkdownText 排版（标题、表格、绿色引用、图稿链接卡）。 */
.cwl-anno-doc .cwl-md h1 { margin: 0 0 6px; font-size: 24px; line-height: 1.4; }
.cwl-anno-doc .cwl-md h2 { margin: 16px 0 4px; font-size: 17px; line-height: 1.75; }
.cwl-anno-doc .cwl-md > p { margin: 0; }
.cwl-anno-doc .cwl-md p + p { margin-top: 12px; }
.cwl-anno-doc .cwl-md table {
  width: auto; margin: 0;
  border-collapse: collapse;
  font-size: 13px; line-height: 1.5;
}
.cwl-anno-doc .cwl-md th, .cwl-anno-doc .cwl-md td {
  padding: 6px 10px;
  border: 1px solid var(--cwk-borderSoft);
  background: transparent;
  color: var(--cwk-ink);
  font-weight: 400;
  text-align: left;
  vertical-align: top;
  overflow-wrap: normal;
}
.cwl-anno-doc .cwl-md th { background: var(--cwl-panel-tint); font-weight: 500; }
/* 窄栏：表格收紧一档，拉丁词（JSON / CSV）不拆行。 */
.cwl-anno[data-layout="rail"] .cwl-anno-doc { padding: 20px 16px; }
.cwl-anno[data-layout="rail"] .cwl-md th, .cwl-anno[data-layout="rail"] .cwl-md td { padding: 5px 8px; font-size: 12px; }
.cwl-anno-doc .cwl-md blockquote {
  margin: 8px 0 0;
  padding: 4px 10px;
  border-left: 3px solid var(--cwl-dot-ok);
  border-radius: 0;
  background: var(--cwk-successSoft);
  color: var(--cwk-success);
  font-size: 14px;
  line-height: 1.75;
}
.cwl-anno-doc .cwl-md blockquote p { margin: 0; }
.cwl-anno-doc .cwl-md a.cwl-md-artifact-link,
.cwl-edit-doc .cwl-md a.cwl-md-artifact-link {
  display: flex;
  width: fit-content;
  max-width: 100%;
  box-sizing: border-box;
  align-items: center;
  gap: 16px;
  padding: 10px 12px;
  border: 1px solid var(--cwk-borderSoft);
  border-radius: var(--cwk-radius-md);
  color: var(--cwk-soft);
  font-size: 12px;
  line-height: 1.75;
  text-decoration: none;
}
.cwl-anno-doc .cwl-md a.cwl-md-artifact-link:hover,
.cwl-edit-doc .cwl-md a.cwl-md-artifact-link:hover { text-decoration: none; color: var(--cwk-soft); }
.cwl-md-artifact-preview { display: inline-flex; flex: none; align-items: center; gap: 4px; color: var(--cwk-ink); }
.cwl-md-artifact-box {
  display: inline-block;
  width: 40px;
  height: 18px;
  box-sizing: content-box;
  border: 1.5px solid var(--cwl-bar-run);
  border-radius: var(--cwk-radius-xs);
}

/* 批注高亮：设计稿的黄色标记；建议是红底删除线。 */
::highlight(cwl-anno) {
  background-color: var(--cwl-bar-idle);
  text-decoration: underline 2px var(--cwl-dot-warn);
  text-underline-offset: 3px;
  text-decoration-skip-ink: none;
}
::highlight(cwl-anno-active) { background-color: color-mix(in srgb, var(--cwl-dot-warn) 32%, transparent); }
::highlight(cwl-anno-sugg) {
  color: var(--cwk-danger);
  background-color: var(--cwk-dangerSoft);
  text-decoration: line-through;
  text-decoration-color: var(--cwk-danger);
}

/* 建议预览：行内替换接在原文后，整块新增落到锚点所在块下面。 */
.cwl-anno-ins-inline {
  background: var(--cwk-successSoft);
  color: var(--cwk-success);
  border-bottom: 2px solid var(--cwl-dot-ok);
  font: inherit;
  text-decoration: none;
}
.cwl-anno-ins-block {
  margin: 8px 0 0;
  padding: 4px 10px;
  border-left: 3px solid var(--cwl-dot-ok);
  background: var(--cwk-successSoft);
  color: var(--cwk-success);
  font-size: 14px;
  line-height: 1.75;
}

/* 贴边卡：设计稿是 16 圆角、1px 阴影的白卡；批注卡带 2px 琥珀描边。 */
.cwl-anno-gutter { position: relative; padding: 20px 14px 14px 0; box-sizing: border-box; }
.cwl-anno-card, .cwl-anno-summary {
  display: flex;
  flex-direction: column;
  gap: 6px;
  box-sizing: border-box;
  padding: 10px 12px;
  border-radius: var(--cwk-radius-lg);
  background: var(--cwk-surface);
  box-shadow: 0 1px 3px color-mix(in srgb, var(--cwk-ink) 25%, transparent);
  font-size: 12px;
  line-height: 1.5;
}
.cwl-anno-gutter .cwl-anno-card, .cwl-anno-gutter .cwl-anno-summary {
  position: absolute;
  left: 0;
  right: 14px;
  margin: 0;
  transition: top 120ms ease-out;
}
.cwl-anno-card { cursor: pointer; }
.cwl-anno-card[data-kind="thread"]:not([data-active]) {
  box-shadow: 0 0 0 2px var(--cwl-dot-warn), 0 2px 6px color-mix(in srgb, var(--cwk-ink) 20%, transparent);
}
.cwl-anno-card:hover:not([data-active]) { box-shadow: 0 0 0 2px var(--cwl-dot-warn), 0 2px 8px color-mix(in srgb, var(--cwk-ink) 26%, transparent); }
.cwl-anno-card[data-active] {
  cursor: default;
  box-shadow: 0 0 0 1px var(--cwk-accent), 0 2px 10px color-mix(in srgb, var(--cwk-ink) 12%, transparent);
  z-index: 2;
}
.cwl-anno-card[data-floating], .cwl-anno-list .cwl-anno-card {
  position: static;
  box-shadow: 0 0 0 0.5px var(--cwk-border), 0 1px 3px color-mix(in srgb, var(--cwk-ink) 18%, transparent);
}
.cwl-anno-list .cwl-anno-card { margin-top: 8px; }
.cwl-anno-float { position: absolute; right: 0; width: min(300px, 100%); z-index: 3; }
.cwl-anno-rail { position: relative; }
.cwl-anno-marker-slot { position: absolute; left: 0; }
.cwl-anno-marker {
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: var(--cwk-radius-sm);
  background: var(--cwk-warnSoft);
  color: var(--cwk-warn);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.cwl-anno-marker[data-kind="suggestion"] { background: var(--cwk-accentSoft); color: var(--cwk-accent); }
.cwl-anno-marker[aria-pressed="true"] { background: var(--cwk-warn); color: var(--cwk-surface); }
.cwl-anno-marker[data-kind="suggestion"][aria-pressed="true"] { background: var(--cwk-accent); }
.cwl-anno-marker:focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: 1px; }

.cwl-anno-toolbar {
  position: absolute;
  z-index: 4;
  display: flex;
  gap: 2px;
  padding: 2px;
  transform: translate(-50%, calc(-100% - 6px));
  border-radius: var(--cwk-radius-sm);
  background: var(--cwk-surface);
  box-shadow: 0 0 0 0.5px var(--cwk-border), 0 2px 10px color-mix(in srgb, var(--cwk-ink) 14%, transparent);
  white-space: nowrap;
}

.cwl-anno-avatar {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: var(--cwk-radius-panel);
  background: var(--cwk-accent);
  color: var(--cwk-surface);
  font-size: 10px;
  line-height: 1;
}
.cwl-anno-avatar[data-author="user"] { background: var(--cwk-danger); }
.cwl-anno-avatar[data-author="master"] { background: var(--cwl-model); }
.cwl-anno-thread-head, .cwl-anno-summary-head { display: flex; align-items: center; gap: 6px; margin: 0; min-height: 20px; }
.cwl-anno-quote-inline { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--cwk-soft); font-size: 12px; }
.cwl-anno-reply { display: flex; align-items: center; gap: 6px; color: var(--cwk-ink); }
.cwl-anno-reply > span:last-child { min-width: 0; overflow-wrap: anywhere; }
.cwl-anno-summary-text { margin: 0; color: var(--cwk-ink); overflow-wrap: anywhere; }
.cwl-anno-summary .cwl-anno-actions { margin: 0; justify-content: flex-end; gap: 8px; }
.cwl-anno-summary .cwl-btn { height: 26px; padding: 0 10px; border-radius: var(--cwk-radius-md); font-weight: 400; }
.cwl-anno-summary .cwl-btn[data-variant="secondary"] { border: 1px solid var(--cwk-border); background: var(--cwk-surface); color: var(--cwk-accent); }

.cwl-anno-comment + .cwl-anno-comment { margin-top: 0; }
.cwl-anno-comment-head { display: flex; align-items: baseline; gap: 6px; margin: 0; }
.cwl-anno-author { font-weight: 500; color: var(--cwk-ink); }
.cwl-anno-time { color: var(--cwk-soft); font-size: 11px; }
.cwl-anno-body { margin: 0; color: var(--cwk-ink); overflow-wrap: anywhere; }
.cwl-anno-more { margin: 0; color: var(--cwk-muted); font-size: 11px; }
.cwl-anno-quote {
  margin: 0 0 6px;
  padding: 2px 6px;
  border-radius: var(--cwk-radius-xs);
  background: var(--cwk-surfaceMuted);
  color: var(--cwk-muted);
  font-size: 12px;
}
.cwl-anno-quote[data-struck="true"] { text-decoration: line-through; }
.cwl-anno-tags { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 0; }
.cwl-anno-tags:empty { display: none; }
.cwl-anno-linked {
  margin-top: 0;
  padding: 6px 8px;
  border-radius: var(--cwk-radius-xs);
  background: var(--cwk-surfaceMuted);
}
.cwl-anno-linked-head { margin: 0; color: var(--cwk-muted); font-size: 11px; }
.cwl-anno-diff { margin: 2px 0 0; overflow-wrap: anywhere; }
.cwl-anno-del {
  color: var(--cwk-danger);
  background: var(--cwk-dangerSoft);
  text-decoration: line-through;
  border-radius: var(--cwk-radius-xs);
}
.cwl-anno-ins {
  color: var(--cwk-success);
  background: var(--cwk-successSoft);
  text-decoration: none;
  border-radius: var(--cwk-radius-xs);
}
.cwl-anno-diff .cwl-anno-ins { margin-left: 2px; }
.cwl-anno-rationale { margin: 4px 0 0; color: var(--cwk-muted); font-size: 12px; }
.cwl-anno-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 6px; }
.cwl-anno-compose { margin-top: 8px; }
.cwl-anno-compose .cwl-input, .cwl-anno-card > .cwl-input { width: 100%; box-sizing: border-box; margin-top: 6px; }
textarea.cwl-comment-input {
  display: block; width: 100%; box-sizing: border-box; min-height: 30px; max-height: 132px; overflow-y: auto; resize: none;
  font: inherit; font-size: 13px; line-height: 1.5;
}
textarea.cwl-comment-input.cwl-input, textarea.cwl-comment-input.cwl-diagram-reply-input, textarea.cwl-comment-input.cwl-canvas-reply-input { height: auto; min-height: 32px; padding-top: 6px; padding-bottom: 6px; }
.cwl-document-outline-slot { display: contents; }
.cwl-thread-drawer {
  width: 232px; flex: none; box-sizing: border-box; overflow-y: auto; padding: 10px;
  display: flex; flex-direction: column; gap: 10px;
  border-left: 1px solid var(--cwk-borderSoft); background: var(--cwl-panel-tint);
}
.cwl-thread-drawer-card {
  display: flex; flex-direction: column; gap: 6px; padding: 10px;
  border-radius: var(--cwk-radius-lg); background: var(--cwk-surface); font-size: 12px; line-height: 1.5;
}
.cwl-thread-drawer-card p { margin: 0; overflow-wrap: anywhere; }
.cwl-thread-drawer-quote { color: var(--cwk-soft); border-left: 3px solid var(--cwl-dot-warn); padding-left: 8px; }
.cwl-thread-drawer-who { color: var(--cwk-soft); }
.cwl-thread-drawer-body { color: var(--cwk-ink); white-space: pre-wrap; }
.cwl-thread-drawer-resolve { align-self: flex-start; }
.cwl-thread-drawer-note { margin: 0; color: var(--cwk-soft); font-size: 12px; }
.cwl-document-split { flex: 1; min-height: 0; min-width: 0; display: flex; align-items: stretch; }
.cwl-document-split > .cwl-document-body { min-width: 0; }
.cwl-anno-error { margin: 4px 0 0; color: var(--cwk-danger); font-size: 12px; }

.cwl-anno-archive { display: flex; flex-direction: column; gap: 12px; padding-top: 12px; }
.cwl-anno-archive-float {
  top: 30px; max-height: 70%; overflow: auto; display: flex; flex-direction: column; gap: 12px; padding: 10px;
  background: var(--cwk-surface); border-radius: var(--cwk-radius-lg);
  box-shadow: 0 2px 10px color-mix(in srgb, var(--cwk-ink) 22%, transparent);
}
.cwl-anno[data-layout="off"] .cwl-anno-grid { grid-template-columns: minmax(0, 1fr); }

/* 文档目录：入口在标签头；展开后在正文左侧占一列（窄栏收窄），不盖正文。 */
.cwl-anno-wrap { position: relative; display: flex; align-items: stretch; }
.cwl-anno-wrap > .cwl-anno-grid { flex: 1; min-width: 0; }
.cwl-toc { flex: none; width: 148px; border-right: 1px solid var(--cwk-borderSoft); }
.cwl-toc[data-docked] { width: 196px; }
.cwl-toc-sticky {
  position: sticky; top: 8px; padding: 8px 6px; box-sizing: border-box;
  display: flex; flex-direction: column; gap: 4px; align-items: flex-start;
  max-height: calc(100vh - 220px); overflow: auto;
}
.cwl-toc-list { list-style: none; margin: 0; padding: 0; width: 100%; }
.cwl-toc-item {
  width: 100%; border: 0; background: transparent; padding: 4px 8px; text-align: left; cursor: pointer;
  font: inherit; font-size: 12px; line-height: 1.5; color: var(--cwk-muted); border-radius: var(--cwk-radius-sm);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.cwl-toc-item:hover { background: var(--cwk-surfaceMuted); color: var(--cwk-ink); }
.cwl-anno-list-title { margin: 0; color: var(--cwk-muted); font-size: 12px; font-weight: 500; }
.cwl-anno-list-toggle { align-self: flex-start; }

.cwl-sugg { max-width: 760px; margin: 0 auto; }
.cwl-sugg-list { list-style: none; margin: 0 0 16px; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.cwl-sugg-item {
  padding: 8px 10px;
  border-radius: var(--cwk-radius-sm);
  background: var(--cwk-surfaceMuted);
  font-size: 12px;
  line-height: 1.5;
}
.cwl-sugg-item[data-selected="true"] { box-shadow: 0 0 0 1px var(--cwk-accent); }
.cwl-sugg-source {
  margin: 0;
  padding: 12px 14px;
  border-radius: var(--cwk-radius-sm);
  background: var(--cwk-surfaceMuted);
  color: var(--cwk-ink);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.cwl-sugg-source [data-selected="true"] { box-shadow: 0 0 0 1px var(--cwk-accent); }
.cwl-edit-workspace {
  flex: 1; min-width: 0; min-height: 0;
  display: flex; background: var(--cwl-panel-tint);
}
.cwl-edit-toc {
  width: 200px; flex: none;
  padding: 18px 12px 18px 20px;
  font-size: 13px; line-height: 1.5;
  display: flex; flex-direction: column; gap: 2px;
  overflow: auto;
}
.cwl-edit-toc-title {
  color: var(--cwk-soft); font-size: 12px; padding-bottom: 6px;
}
.cwl-edit-toc-item {
  border: 0; background: transparent; text-align: left; font: inherit;
  padding: 4px 8px; border-radius: var(--cwk-radius-sm);
  color: var(--cwk-ink); cursor: pointer;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.cwl-edit-toc-item[data-level="2"] { padding-left: 20px; color: var(--cwk-muted); }
.cwl-edit-toc-item[data-level="3"] { padding-left: 30px; color: var(--cwk-muted); font-size: 12px; }
.cwl-edit-toc-item:hover:not([data-active="true"]) { background: var(--cwk-surfaceMuted); }
.cwl-edit-toc-item[data-active="true"] {
  background: var(--cwl-selected); color: var(--cwl-selected-ink);
}
.cwl-edit-stage {
  flex: 1; min-width: 0; min-height: 0; overflow: auto;
  padding: 18px 0; display: flex; justify-content: center; align-items: stretch;
}
.cwl-edit-workspace[data-layout="narrow"] .cwl-edit-stage {
  padding: 12px;
}
.cwl-edit-paper {
  position: relative; width: 700px; max-width: 100%; min-height: 100%;
  background: var(--cwk-surface); border-radius: var(--cwk-radius-md);
  box-shadow: var(--cwl-shadow-card);
  padding: 28px 48px 24px; box-sizing: border-box;
  font-size: 14px; line-height: 1.75; color: var(--cwk-ink);
}
.cwl-edit-workspace[data-layout="narrow"] .cwl-edit-paper {
  width: 100%; padding: 18px 20px 24px; height: fit-content;
}
.cwl-edit-doc { max-width: none; margin: 0; }
.cwl-edit-doc .cwl-md { font-size: 14px; line-height: 1.75; }
.cwl-edit-doc .cwl-md > h1 { margin: 0 0 6px; font-size: 26px; font-weight: 500; line-height: 1.4; }
.cwl-edit-doc .cwl-md > h2 { margin: 18px 0 6px; font-size: 17px; font-weight: 500; line-height: 1.75; }
.cwl-edit-doc .cwl-md > h3 { margin: 14px 0 4px; font-size: 14px; font-weight: 500; line-height: 1.75; }
.cwl-edit-doc .cwl-md > p { margin: 0 0 4px; }
.cwl-edit-doc .cwl-md > ol { margin: 0; padding-left: 22px; }
.cwl-edit-doc .cwl-md li { margin: 0; }
.cwl-edit-doc .cwl-md > table {
  width: 100%; border-collapse: collapse; margin: 0; font-size: 13px; line-height: 1.5;
}
.cwl-edit-doc .cwl-md th, .cwl-edit-doc .cwl-md td {
  padding: 6px 10px; border: 1px solid var(--cwk-borderSoft); text-align: left; vertical-align: middle; overflow-wrap: normal;
}
.cwl-edit-doc .cwl-md th {
  background: var(--cwl-panel-tint); color: var(--cwk-ink); font-weight: 500;
}
.cwl-edit-block {
  margin: 0; padding: 0; border-radius: var(--cwk-radius-xs); cursor: text;
}
.cwl-edit-block:hover:not([data-disabled]) { background: var(--cwl-panel-tint); }
.cwl-edit-block:focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: 2px; }
.cwl-edit-block[data-disabled] { cursor: default; }
.cwl-edit-block-active { margin: 0 0 4px; }
.cwl-edit-block-detached { margin: 8px 0; padding-left: 10px; border-left: 2px solid var(--cwk-warn); }
.cwl-edit-detached-note { margin: 0 0 6px; color: var(--cwk-warn); font-size: 12px; }
.cwl-edit-error { display: flex; align-items: center; gap: 8px; }
.cwl-edit-block-mermaid { margin: 0; }
.cwl-edit-block-mermaid + .cwl-edit-block .cwl-md > p { margin-top: 10px; }
.cwl-edit-mermaid {
  border: 1px solid var(--cwk-borderSoft); border-radius: var(--cwk-radius-md);
  padding: 14px 16px; display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
  font-size: 12px; line-height: 1.4; background: var(--cwl-node-queued);
}
.cwl-edit-mermaid-step { display: inline-flex; align-items: center; gap: 8px; }
.cwl-edit-mermaid-node {
  padding: 8px 10px; border: 1px solid var(--cwl-bar-run); border-radius: var(--cwk-radius-sm);
  background: var(--cwk-surface); color: var(--cwk-ink);
}
.cwl-edit-mermaid-arrow { color: var(--cwl-dot-idle); }
.cwl-edit-mermaid-hint { margin-left: auto; color: var(--cwk-soft); }
.cwl-edit-anno-mark {
  background: var(--cwl-bar-idle); border-bottom: 2px solid var(--cwl-dot-warn);
}
.cwl-edit-sugg-del {
  color: var(--cwk-danger); text-decoration: line-through; background: var(--cwk-dangerSoft);
}
.cwl-edit-sugg-ins {
  color: var(--cwk-success); background: var(--cwk-successSoft); border-bottom: 2px solid var(--cwl-dot-ok);
}

.cwl-edit-aside {
  width: 340px; flex: none;
  padding: 18px 20px 18px 4px; margin-left: -4px;
  display: flex; flex-direction: column; gap: 12px;
  font-size: 13px; line-height: 1.55; color: var(--cwk-ink);
  overflow: auto;
}
.cwl-edit-aside-list { position: relative; flex: 1; min-height: 0; }
.cwl-edit-card {
  position: absolute; left: 0; right: 0; box-sizing: border-box;
  background: var(--cwk-surface); border-radius: var(--cwk-radius-lg);
  box-shadow: var(--cwl-shadow-float);
  padding: 12px 14px; display: flex; flex-direction: column; gap: 8px;
  cursor: pointer;
}
.cwl-edit-card[data-active="true"] {
  box-shadow: 0 0 0 2px var(--cwk-accent), var(--cwl-shadow-active-drop); z-index: 2;
}
.cwl-edit-card-who {
  display: flex; align-items: center; gap: 8px; font-size: 12px; line-height: 1.5;
}
.cwl-edit-card-who-sep {
  padding-top: 6px; border-top: 1px solid var(--cwl-hairline);
}
.cwl-edit-avatar {
  width: 22px; height: 22px; border-radius: var(--cwk-radius-panel); flex: none;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 10px; font-weight: 400; color: var(--cwl-on-accent);
  background: var(--cwk-accent);
}
.cwl-edit-avatar[data-author="user"] { background: var(--cwk-danger); }
.cwl-edit-avatar[data-author="master"] { background: var(--cwl-model); }
.cwl-edit-card-author { font-weight: 500; color: var(--cwk-ink); }
.cwl-edit-card-time { font-size: 12px; color: var(--cwk-soft); }
.cwl-edit-card-tools { margin-left: auto; display: flex; gap: 2px; }
.cwl-edit-card-icon {
  width: 26px; height: 26px; border: 0; border-radius: var(--cwk-radius-sm);
  background: transparent; color: var(--cwk-muted); font: inherit; font-size: 13px;
  display: inline-flex; align-items: center; justify-content: center; cursor: pointer;
}
.cwl-edit-card-icon:hover:not(:disabled) { background: var(--cwk-surfaceMuted); color: var(--cwk-ink); }
.cwl-edit-card-icon:disabled { opacity: 0.5; cursor: default; }
.cwl-edit-card-body { color: var(--cwk-ink); overflow-wrap: anywhere; }
.cwl-edit-card-reply { display: flex; flex-direction: column; gap: 8px; }
.cwl-edit-reply-input {
  width: 100%; box-sizing: border-box; border: 0;
  background: var(--cwk-surfaceMuted); border-radius: var(--cwk-radius-md);
  padding: 8px 12px; color: var(--cwk-ink); font: inherit; font-size: 12px; line-height: 1.5;
}
.cwl-edit-reply-input::placeholder { color: var(--cwk-soft); }
.cwl-edit-card-actions { display: flex; gap: 8px; justify-content: flex-end; }
.cwl-edit-card-btn {
  height: 28px; padding: 0 12px; border-radius: var(--cwk-radius-md);
  font: inherit; font-size: 12px; font-weight: 400; cursor: pointer;
}
.cwl-edit-card-btn-secondary {
  border: 1px solid var(--cwk-border); background: var(--cwk-surface); color: var(--cwk-accent);
}
.cwl-edit-card-btn-primary {
  border: 0; background: var(--cwk-accent); color: var(--cwl-on-accent);
}
.cwl-edit-card-btn:disabled { opacity: 0.45; cursor: default; }
.cwl-edit-aside-archive {
  display: flex; flex-direction: column; gap: 6px; padding-top: 6px;
  border-top: 1px solid var(--cwk-borderSoft); font-size: 12px;
}
.cwl-edit-archive-row { display: flex; align-items: baseline; gap: 6px; color: var(--cwk-muted); }
.cwl-edit-archive-tag {
  flex: none; padding: 1px 6px; border-radius: var(--cwk-radius-xs);
  background: var(--cwk-surfaceMuted); color: var(--cwk-soft); font-size: 11px;
}
.cwl-edit-archive-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cwl-edit-aside-foot {
  margin-top: auto; font-size: 12px; color: var(--cwk-soft);
  display: flex; justify-content: space-between; align-items: center;
  padding: 8px 2px; border-top: 1px solid var(--cwk-borderSoft);
}
.cwl-edit-aside-all {
  border: 0; padding: 0; background: transparent; color: var(--cwk-accent);
  font: inherit; font-size: 12px; cursor: pointer;
}
.cwl-edit-aside-all:hover { text-decoration: underline; }
/* 共享焦点环：悬停规则成对覆盖，见 styling.md。 */
.cwl-document :focus-visible, .cwl-edit-workspace :focus-visible, .cwl-wil :focus-visible {
  outline: 2px solid var(--cwk-accent); outline-offset: 2px;
}
@media (prefers-reduced-motion: reduce) {
  .cwl-anno-gutter .cwl-anno-card, .cwl-anno-gutter .cwl-anno-summary { transition: none; }
}
`

export const ATTACHMENT_CSS = `
.cwl-att-compose { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.cwl-att-tray, .cwl-att-list { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
.cwl-att-pick { font-size: 12px; font-weight: 400; color: var(--cwk-accent); padding: 0 4px; }
.cwl-att-chip {
  display: inline-flex; align-items: center; gap: 4px; max-width: 100%; height: 26px; padding: 0 8px;
  border-radius: var(--cwk-radius-sm); background: var(--cwk-surfaceMuted); color: var(--cwk-ink);
  font-size: 12px; text-decoration: none;
}
.cwl-att-chip img { width: 18px; height: 18px; object-fit: cover; border-radius: var(--cwk-radius-xs); }
.cwl-att-chip button { border: 0; background: transparent; padding: 0; color: var(--cwk-soft); cursor: pointer; font: inherit; }
.cwl-att-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 140px; }
.cwl-att-note { font-size: 11px; color: var(--cwk-soft); }
.cwl-att-thumb { border: 1px solid var(--cwk-borderSoft); background: transparent; padding: 0; border-radius: var(--cwk-radius-sm); overflow: hidden; cursor: zoom-in; }
.cwl-att-thumb img { display: block; width: 72px; height: 54px; object-fit: cover; }
.cwl-att-preview {
  border: 0; padding: 12px; max-width: 86vw; max-height: 86vh; border-radius: var(--cwk-radius-lg);
  background: var(--cwk-surface); color: var(--cwk-ink); cursor: zoom-out;
}
.cwl-att-preview img { display: block; max-width: 100%; max-height: 74vh; }
.cwl-att-preview p { margin: 8px 0 0; font-size: 12px; color: var(--cwk-muted); text-align: center; }
.cwl-att-preview::backdrop { background: color-mix(in srgb, var(--cwk-ink) 55%, transparent); }
`

/** Mount the annotation and attachment sheets together, once per screen. */
export function ensureAnnotationStyles(): void {
  if (typeof document === 'undefined') return
  if (document.querySelector('style[data-cwl-css="annotation"]') !== null) return
  const tag = document.createElement('style')
  tag.dataset.cwlCss = 'annotation'
  tag.textContent = `${ANNOTATION_CSS}\n${ATTACHMENT_CSS}`
  document.head.appendChild(tag)
}
