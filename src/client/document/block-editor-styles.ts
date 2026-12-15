/**
 * 块内编辑器的样式（T-0031）。导出常量，由演示页挂上；Claude 接入时并进 `web/src/styles.ts`。
 * 规则：颜色只用 var(--cwk-*)；字重 ≤ 500；圆角只用 token；编辑器不出外框阴影。
 */
export const BLOCK_EDITOR_CSS = `
.cwl-block-editor {
  position: relative; margin: 4px 0; padding: 8px 10px 10px;
  border-radius: var(--cwk-radius-sm); background: var(--cwk-surfaceMuted);
}
.cwl-block-editor-toolbar {
  display: flex; flex-wrap: wrap; align-items: center; gap: 2px;
  margin-bottom: 6px;
}
.cwl-btn.cwl-block-editor-format {
  height: 24px; min-width: 24px; padding: 0 6px;
  font-size: 11px; line-height: 1;
}
.cwl-block-editor-glyph { font-size: 11px; font-weight: 500; }
.cwl-block-editor-glyph-bold { font-weight: 500; }
.cwl-block-editor-glyph-italic { font-style: italic; }
.cwl-block-editor-host {
  padding: 2px 8px; border-radius: var(--cwk-radius-xs);
  background: var(--cwk-surface);
}
.cwl-block-editor-footer {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  margin-top: 8px;
}
.cwl-block-editor-hint { color: var(--cwk-soft); font-size: 11px; white-space: nowrap; }
.cwl-block-editor-actions { display: flex; gap: 6px; flex-shrink: 0; }
.cwl-btn.cwl-block-editor-cancel, .cwl-btn.cwl-block-editor-save {
  height: 24px; padding: 0 10px; font-size: 11px;
}
.cwl-block-editor-dirty {
  position: absolute; right: 10px; bottom: 12px;
  color: var(--cwk-warn); font-size: 10px; pointer-events: none;
}

/* 工作项编辑态内联块编辑器：悬浮格式条 + 14px 原位编辑，不撑开额外高度。 */
.cwl-block-editor-inline {
  position: relative; margin: 0; padding: 0;
  border-radius: var(--cwk-radius-xs); background: transparent;
}
.cwl-block-editor-toolbar-float {
  position: absolute; left: 0; bottom: calc(100% + 8px); width: max-content; max-width: 100%; box-sizing: border-box; z-index: 6;
  display: flex; flex-wrap: wrap; align-items: center; gap: 2px;
  margin: 0; padding: 4px 6px;
  row-gap: 4px; border-radius: var(--cwk-radius-lg); background: var(--cwk-surface);
  box-shadow: var(--cwl-shadow-toolbar); line-height: 1; white-space: nowrap;
}
.cwl-be-tb {
  width: 28px; height: 28px; padding: 0; border: 0;
  border-radius: var(--cwk-radius-sm); background: transparent;
  display: inline-flex; align-items: center; justify-content: center;
  color: var(--cwk-muted); font: inherit; font-size: 13px; font-weight: 400; cursor: pointer;
}
.cwl-be-tb:hover { background: var(--cwk-surfaceMuted); color: var(--cwk-ink); }
.cwl-be-tb-wide { width: auto; min-width: 62px; padding: 0 6px; font-size: 12px; white-space: nowrap; }
.cwl-be-tb[aria-pressed="true"] { background: var(--cwk-accentSoft); color: var(--cwk-accent); }
.cwl-be-tb-strike { text-decoration: line-through; }
.cwl-be-style { position: relative; display: inline-flex; }
.cwl-be-menu {
  position: absolute; left: 0; top: calc(100% + 4px); z-index: 7; display: flex; flex-direction: column; min-width: 108px;
  padding: 4px; border-radius: var(--cwk-radius-md); background: var(--cwk-surface);
  box-shadow: 0 2px 10px color-mix(in srgb, var(--cwk-ink) 22%, transparent);
}
.cwl-be-menu-item {
  border: 0; background: transparent; padding: 6px 10px; text-align: left; cursor: pointer;
  font: inherit; font-size: 13px; color: var(--cwk-ink); border-radius: var(--cwk-radius-sm);
}
.cwl-be-menu-item:hover { background: var(--cwk-surfaceMuted); }
.cwl-be-menu-item[aria-checked="true"] { background: var(--cwk-accentSoft); color: var(--cwk-accent); }
.cwl-be-tb-bold { font-weight: 500; }
.cwl-be-tb-italic { font-style: italic; }
.cwl-be-tb-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
.cwl-be-sep { width: 1px; height: 18px; background: var(--cwk-borderSoft); margin: 0 1px; flex: none; }
.cwl-be-actions { display: inline-flex; gap: 2px; margin-left: auto; }
.cwl-be-action {
  height: 28px; padding: 0 8px; white-space: nowrap; border: 0; border-radius: var(--cwk-radius-sm);
  background: transparent; color: var(--cwk-muted); font: inherit; font-size: 12px; font-weight: 400; cursor: pointer;
}
.cwl-be-action:hover { background: var(--cwk-surfaceMuted); color: var(--cwk-ink); }
.cwl-be-action-save { background: var(--cwk-surfaceMuted); color: var(--cwk-ink); padding: 0 10px; }
.cwl-block-editor-host-inline {
  padding: 0; border-radius: var(--cwk-radius-xs); background: transparent;
}
.cwl-block-editor-dirty-inline {
  position: static; display: inline-block; margin-top: 2px; font-size: 11px;
}
.cwl-edit-workspace[data-layout="narrow"] .cwl-block-editor-toolbar-float {
  position: static; margin-bottom: 6px; width: auto;
}

/* 演示页（web/src/lab/block-editor-demo.tsx）：与宿主阅读态同一套 token。 */
.cwl-lab-block-page {
  min-height: 100%; box-sizing: border-box; padding: 24px 20px 48px;
  background: var(--cwk-page); color: var(--cwk-ink);
}
.cwl-lab-block-card {
  max-width: 800px; margin: 0 auto; box-sizing: border-box;
  padding: 20px 24px 28px; border-radius: var(--cwk-radius-md);
  background: var(--cwk-surface); box-shadow: 0 0 0 0.5px var(--cwk-borderSoft);
}
.cwl-lab-block-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 10px; margin-bottom: 4px; }
.cwl-lab-block-title { margin: 0; font-size: 16px; font-weight: 500; }
.cwl-lab-block-revision { color: var(--cwk-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.cwl-lab-block-hint { margin: 0 0 14px; color: var(--cwk-soft); font-size: 11px; line-height: 1.6; }
.cwl-lab-block { padding: 2px 6px; margin: 0 -6px; border-radius: var(--cwk-radius-sm); cursor: text; }
.cwl-lab-block:hover { background: var(--cwk-surfaceMuted); }
.cwl-lab-block .cwl-md > :first-child { margin-top: 0; }
.cwl-lab-block .cwl-md > :last-child { margin-bottom: 0; }
/* 共享焦点环：悬停规则成对覆盖，见 styling.md。 */
.cwl-block-editor :focus-visible, .cwl-edit-workspace :focus-visible, .cwl-document :focus-visible {
  outline: 2px solid var(--cwk-accent); outline-offset: 2px;
}
`

/** Mount the block editor sheet once per screen; a no-op without a document. */
export function ensureBlockEditorStyles(): void {
  if (typeof document === 'undefined') return
  if (document.querySelector('style[data-cwl-css="block-editor"]') !== null) return
  const tag = document.createElement('style')
  tag.dataset.cwlCss = 'block-editor'
  tag.textContent = BLOCK_EDITOR_CSS
  document.head.appendChild(tag)
}
