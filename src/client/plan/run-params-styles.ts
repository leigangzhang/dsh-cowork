/**
 * Run-params dialog styles (migrated from the lab kit stylesheet).
 * Colours only use --cwk-* / --cwl-*; mounted once by a data key.
 */
const RUN_PARAMS_CSS = `.cwl-params-error { margin: 2px 0 0; color: var(--cwk-danger); font-size: 11px; line-height: 1.4; }

.cwl-rp-scrim {
  position: fixed; inset: 0; z-index: 50; display: flex; align-items: center; justify-content: center; padding: 16px;
  background: color-mix(in srgb, var(--cwk-ink) 18%, transparent);
}
.cwl-rp-dialog {
  container-type: inline-size;
  display: flex; flex-direction: column; width: min(600px, 100%); max-height: 100%;
  background: var(--cwk-surface); color: var(--cwk-ink); border-radius: var(--cwk-radius-lg);
  box-shadow: 0 12px 40px color-mix(in srgb, var(--cwk-ink) 16%, transparent); outline: none;
  font-size: 13px; line-height: 1.5;
}
.cwl-rp-head { display: flex; align-items: center; gap: 10px; flex: 0 0 auto; padding: 16px 24px 8px; }
.cwl-rp-heading { flex: 1 1 auto; margin: 0; font-size: 18px; font-weight: 500; line-height: 1.5; }
.cwl-rp-close.cwl-icon-btn, .cwl-rp-close {
  width: 32px; height: 32px; flex: 0 0 auto; border-radius: var(--cwk-radius-md); color: var(--cwk-muted);
}
.cwl-rp-scope { display: flex; align-items: center; gap: 10px; flex: 0 0 auto; padding: 0 24px 8px; flex-wrap: wrap; }
.cwl-rp-scope-hint { color: var(--cwk-soft); font-size: 12px; line-height: 1.5; }
.cwl-rp-seg {
  display: inline-flex; box-sizing: border-box; border: 1px solid var(--cwk-border); border-radius: var(--cwk-radius-md); overflow: hidden;
}
.cwl-rp-seg-btn {
  display: inline-flex; align-items: center; box-sizing: border-box; padding: 6px 14px;
  border: 0; border-left: 1px solid var(--cwk-border); background: var(--cwk-surface);
  color: var(--cwk-muted); font: inherit; font-size: 13px; font-weight: 400; line-height: 1.5; cursor: pointer; white-space: nowrap;
}
.cwl-rp-seg-btn:first-child { border-left: 0; }
.cwl-rp-seg-btn[aria-selected="true"], .cwl-rp-seg-btn[aria-checked="true"] {
  background: var(--cwl-selected); color: var(--cwl-selected-ink);
}
.cwl-rp-seg-small .cwl-rp-seg-btn { padding: 6px 10px; font-size: 12px; }
.cwl-rp-seg-btn:disabled { color: var(--cwk-soft); cursor: default; }
.cwl-rp-seg-btn:focus-visible, .cwl-rp-switch:focus-visible, .cwl-rp-select:focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: 2px; }
.cwl-rp-body { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 0 24px; }
.cwl-rp-section { flex: 0 0 auto; padding: 6px 0 10px; border-bottom: 1px solid var(--cwk-borderSoft); }
.cwl-rp-section-h { margin: 0; padding: 10px 0 4px; font-size: 14px; font-weight: 500; line-height: 1.5; }
.cwl-rp-row { display: flex; align-items: center; gap: 16px; padding: 8px 0; }
.cwl-rp-text { flex: 1 1 0%; min-width: 0; display: flex; flex-direction: column; }
.cwl-rp-title { display: flex; align-items: center; gap: 6px; min-width: 0; font-size: 13px; line-height: 1.5; }
.cwl-rp-hint { color: var(--cwk-soft); font-size: 12px; line-height: 1.5; }
.cwl-rp-control { flex: 0 0 auto; display: flex; align-items: center; justify-content: flex-end; gap: 16px; }
.cwl-rp-dot { width: 6px; height: 6px; flex: 0 0 auto; border-radius: var(--cwk-radius-panel); background: var(--cwk-accent); }
.cwl-rp-rule {
  padding: 0 6px; border-radius: var(--cwk-radius-sm); background: var(--cwk-modelSoft); color: var(--cwk-model);
  font-size: 11px; line-height: 1.5; white-space: nowrap;
}
.cwl-rp-select {
  box-sizing: border-box; width: 168px; height: 34px; padding: 0 10px;
  border: 1px solid var(--cwk-border); border-radius: var(--cwk-radius-md);
  background: var(--cwk-surface); color: var(--cwk-ink); font: inherit; font-size: 13px;
}
.cwl-rp-select-narrow { width: auto; min-width: 110px; }
.cwl-rp-select-tiny { width: 76px; }
.cwl-rp-select:disabled { color: var(--cwk-soft); background: var(--cwl-panel-tint); }
.cwl-rp-number, .cwl-rp-time {
  box-sizing: border-box; height: 34px; padding: 0 10px;
  border: 1px solid var(--cwk-border); border-radius: var(--cwk-radius-md);
  background: var(--cwk-surface); color: var(--cwk-ink); font: inherit; font-size: 13px; font-variant-numeric: tabular-nums;
}
.cwl-rp-number { width: 76px; text-align: right; }
.cwl-rp-time { width: 120px; text-align: center; }
.cwl-rp-time:disabled { color: var(--cwk-soft); }
.cwl-rp-number:focus-visible, .cwl-rp-time:focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: 0; }
.cwl-rp-unit { width: 40px; flex: 0 0 auto; color: var(--cwk-soft); font-size: 12px; line-height: 1.5; }
.cwl-rp-stepper { display: flex; align-items: center; gap: 16px; }
.cwl-rp-step.cwl-icon-btn, .cwl-rp-step {
  width: 30px; height: 30px; padding: 0; border: 1px solid var(--cwk-border); border-radius: var(--cwk-radius-md);
  background: var(--cwk-surface); color: var(--cwk-accent); font-size: 13px;
}
.cwl-rp-step-value { width: 24px; flex: 0 0 auto; text-align: center; font-size: 15px; line-height: 1.5; font-variant-numeric: tabular-nums; }
.cwl-rp-switch {
  position: relative; width: 36px; height: 20px; flex: 0 0 auto; padding: 0; border: 0; border-radius: var(--cwk-radius-panel);
  background: var(--cwk-border); cursor: pointer;
}
.cwl-rp-switch[aria-checked="true"] { background: var(--cwk-accent); }
.cwl-rp-knob {
  position: absolute; top: 3px; left: 3px; width: 14px; height: 14px; border-radius: var(--cwk-radius-panel); background: var(--cwk-surface);
  transition: transform 120ms ease;
}
.cwl-rp-switch[aria-checked="true"] .cwl-rp-knob { transform: translateX(16px); }
.cwl-rp-foot {
  display: flex; align-items: center; gap: 10px; flex: 0 0 auto; padding: 14px 24px; border-top: 1px solid var(--cwk-borderSoft);
}
.cwl-rp-foot-note { flex: 1 1 auto; margin: 0; color: var(--cwk-soft); font-size: 12px; line-height: 1.5; }
.cwl-rp-cancel.cwl-btn, .cwl-rp-save.cwl-btn {
  flex: 0 0 auto; white-space: nowrap; box-sizing: border-box; height: 36px; padding: 0 16px;
  border-radius: var(--cwk-radius-md); font-size: 13px; font-weight: 400;
}
.cwl-rp-save.cwl-btn { padding: 0 18px; }
.cwl-btn.cwl-rp-cancel { border: 1px solid var(--cwk-border); background: var(--cwk-surface); color: var(--cwk-accent); }
.cwl-rp-body .cwl-params-error { margin: 0 0 8px; text-align: right; }

/* 窄面板：标签与控件改为上下两行，避免 600px 设计稿的单行布局挤在一起。 */
@container (max-width: 520px) {
  .cwl-rp-head { padding: 16px 16px 8px; }
  .cwl-rp-scope { padding: 0 16px 8px; }
  .cwl-rp-body { padding: 0 16px; }
  .cwl-rp-row { flex-wrap: wrap; gap: 10px; }
  .cwl-rp-text { flex: 1 1 100%; }
  .cwl-rp-control { width: 100%; justify-content: flex-start; flex-wrap: wrap; }
  .cwl-rp-foot { flex-wrap: wrap; padding: 14px 16px; }
  .cwl-rp-foot-note { flex: 1 1 100%; }
  .cwl-rp-cancel.cwl-btn { margin-left: auto; }
}
@media (prefers-reduced-motion: reduce) {
  .cwl-rp-knob { transition: none; }
}
.cwk-root :focus-visible { outline: 2px solid var(--cwk-accent); outline-offset: 2px; }
`

/** Mount the stylesheet once per screen; a no-op without a document. */
export function ensureRunParamsStyles(): void {
  if (typeof document === 'undefined') return
  if (document.querySelector('style[data-cwl-css="run-params"]') !== null) return
  const tag = document.createElement('style')
  tag.dataset.cwlCss = 'run-params'
  tag.textContent = RUN_PARAMS_CSS
  document.head.appendChild(tag)
}
