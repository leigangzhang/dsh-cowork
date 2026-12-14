// fallow-ignore-file unused-file
/**
 * The host shell around the Cowork panel (test-only).
 *
 * A screenshot needs the panel inside something that looks like the host's
 * right sidebar: a title bar, the main conversation area, one active sidebar
 * tab and the panel body. The lab prototype's `web/src/host/shell.tsx` carried
 * far more (tabs, drag-resize, document tabs); this fixture keeps only the
 * static chrome the four shell states exercise. It deliberately renders the
 * bundle's registered components instead of importing panel modules, so a
 * bundle that fails to register the tab shows up as a red screenshot test.
 *
 * Colours come from the `--cwk-*` alias layer (`src/client/theme.ts`), which
 * the panel stylesheet mounts on `.cwk-root`; every use keeps a fallback so the
 * shell is readable before the panel's `<style>` tag lands.
 */
import type { ComponentType } from 'react'
import type { HarnessContext } from './context.ts'

/** The shell fixture's own stylesheet; mounted by the harness entry. */
export const SHELL_CSS = `
html, body { margin: 0; height: 100%; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", "WenQuanYi Zen Hei", sans-serif;
  font-size: 13px;
  -webkit-font-smoothing: antialiased;
}
#root { height: 100%; }
.vs-host {
  height: 100%;
  display: grid;
  grid-template-columns: minmax(0, 1fr) var(--vs-sidebar-width, minmax(360px, 34%));
  grid-template-rows: 44px minmax(0, 1fr);
  gap: 8px;
  padding: 0 8px 8px;
  box-sizing: border-box;
  background: var(--cwk-page, #eef1f5);
  color: var(--cwk-ink, #1f2329);
}
.vs-bar {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}
.vs-brand { font-weight: 500; letter-spacing: 0.01em; }
.vs-meta { color: var(--cwk-muted, #475467); font-size: 12px; }
.vs-session {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 320px;
}
.vs-theme {
  margin-left: auto;
  padding: 1px 8px;
  border: 1px solid var(--cwk-border, #e4e7ec);
  border-radius: var(--cwk-radius-sm, 8px);
  color: var(--cwk-muted, #475467);
  font-size: 11px;
}
.vs-main, .vs-sidebar {
  min-height: 0;
  overflow: hidden;
  border-radius: var(--cwk-radius-md, 12px);
  background: var(--cwk-surface, #ffffff);
}
.vs-main { display: flex; flex-direction: column; }
.vs-main-head {
  flex: none;
  padding: 14px 20px 0;
  border-bottom: 1px solid var(--cwk-borderSoft, #eef0f3);
}
.vs-main-title {
  margin: 0;
  display: flex;
  align-items: baseline;
  gap: 8px;
  color: var(--cwk-ink, #1f2329);
  font-size: 13px;
  font-weight: 500;
}
.vs-main-project { color: var(--cwk-soft, #98a2b3); font-size: 12px; font-weight: 400; }
.vs-main-tabs { display: flex; gap: 4px; margin-top: 4px; }
.vs-main-tab {
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--cwk-muted, #475467);
  font: inherit;
  padding: 8px 12px 7px;
}
.vs-main-tab[aria-selected="true"] {
  color: var(--cwk-accent, #175cd3);
  border-bottom-color: var(--cwk-accent, #175cd3);
  font-weight: 500;
}
.vs-chat {
  flex: 1;
  min-height: 0;
  padding: 20px 24px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  color: var(--cwk-muted, #475467);
}
.vs-chat-line { margin: 0; }
.vs-chat-card {
  max-width: 520px;
  padding: 10px 12px;
  border: 1px solid var(--cwk-border, #e4e7ec);
  border-radius: var(--cwk-radius-sm, 8px);
  background: var(--cwk-surfaceMuted, #f2f4f7);
  color: var(--cwk-ink, #1f2329);
}
.vs-chat-card p { margin: 0 0 4px; }
.vs-chat-hint { margin: 0; color: var(--cwk-soft, #98a2b3); font-size: 12px; }
.vs-sidebar { display: flex; flex-direction: column; }
.vs-sidebar-tabs {
  flex: none;
  display: flex;
  align-items: stretch;
  gap: 2px;
  padding: 0 8px;
  border-bottom: 1px solid var(--cwk-border, #e4e7ec);
}
.vs-sidebar-tab {
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--cwk-muted, #475467);
  font: inherit;
  font-size: 12px;
  padding: 8px 10px 7px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.vs-sidebar-tab[aria-selected="true"] {
  color: var(--cwk-ink, #1f2329);
  border-bottom-color: var(--cwk-accent, #175cd3);
}
.vs-sidebar-tab:focus-visible { outline: 2px solid var(--cwk-accent, #175cd3); outline-offset: -2px; }
.vs-sidebar-body { flex: 1; min-height: 0; display: flex; }
.vs-sidebar-body > * { flex: 1; min-width: 0; }
`

/** Props the harness passes to the bundle-registered tab body and title. */
export interface HostShellProps {
  readonly context: HarnessContext
  readonly Panel: ComponentType<{ sessionId: string }>
  readonly Title: ComponentType
}

/** Static host chrome plus the live panel body. */
export function HostShell({ context, Panel, Title }: HostShellProps) {
  return (
    <div
      className="vs-host cwk-root"
      data-testid="host-shell"
      style={context.sidebarWidth === null ? undefined : { '--vs-sidebar-width': context.sidebarWidth } as Record<string, string>}
    >
      <header className="vs-bar">
        <span className="vs-brand">DSH · Cowork</span>
        <span className="vs-meta">主会话</span>
        <span className="vs-session" data-testid="host-session">{context.sessionId}</span>
        <span className="vs-theme" data-testid="host-theme">{context.theme === 'dark' ? '暗色' : '亮色'}</span>
      </header>

      <main className="vs-main">
        <div className="vs-main-head">
          <h1 className="vs-main-title">
            主会话
            <span className="vs-main-project">dsh-cowork</span>
          </h1>
          <div className="vs-main-tabs" role="tablist" aria-label="主区视图">
            <button type="button" role="tab" aria-selected="true" className="vs-main-tab" data-testid="main-tab-chat">Chat</button>
            <button type="button" role="tab" aria-selected="false" className="vs-main-tab" data-testid="main-tab-cowork">Cowork</button>
          </div>
        </div>
        <div className="vs-chat">
          <p className="vs-chat-line">主会话已就绪。右侧是 Cowork 面板。</p>
          <div className="vs-chat-card">
            <p>把「补齐计划三视图」拆给一个主题会话。</p>
            <p className="vs-chat-hint">调度会创建隔离工作项，评审通过后再交付。</p>
          </div>
          <p className="vs-chat-line">面板数据来自测试夹具的内存路由，不读写真实项目。</p>
        </div>
      </main>

      <aside className="vs-sidebar">
        <div className="vs-sidebar-tabs" role="tablist" aria-label="右侧栏视图">
          <button type="button" role="tab" aria-selected="true" className="vs-sidebar-tab" data-testid="sidebar-tab-cowork">
            <Title />
          </button>
        </div>
        <div className="vs-sidebar-body" data-testid="cowork-panel-body">
          <Panel sessionId={context.sessionId} />
        </div>
      </aside>
    </div>
  )
}
