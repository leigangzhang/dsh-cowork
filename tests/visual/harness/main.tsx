// fallow-ignore-file unused-file
/**
 * Visual harness entry (test-only).
 *
 * Loads `lib/client.js` — the same bundle the host installs — through the
 * module-loader shim, applies it against the fake slot registry, and renders
 * the resulting Cowork tab inside the static host shell. The harness bundle
 * itself is built by `server.mjs` with the repository's esbuild; nothing here
 * is imported by product code.
 *
 * The page state is the URL: `?theme=dark&session=<id>&sidebar=wide`, the same
 * contract the lab prototype's Playwright specs used.
 */
import * as React from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import * as reactDom from 'react-dom'
import * as reactDomClient from 'react-dom/client'
import { COWORK_TAB_ID } from '../../../src/client/contracts.ts'
import { HostShell, SHELL_CSS } from './shell.tsx'
import { applyPlugin, loadClientBundle } from './plugin-host.ts'
import { hostTokensCss } from './host-tokens.ts'
import { readHarnessContext } from './context.ts'

const STYLE_ID = 'visual-harness'

/** Mount the harness stylesheet once, before the panel's own style tag lands. */
function mountStyles(css: string): void {
  if (document.head.querySelector(`style[data-visual-harness="${STYLE_ID}"]`) !== null) return
  const style = document.createElement('style')
  style.dataset.visualHarness = STYLE_ID
  style.textContent = css
  document.head.appendChild(style)
}

/** Replace the page with a readable failure instead of a blank screenshot. */
function renderFailure(error: unknown): void {
  const root = document.getElementById('root')
  const message = error instanceof Error ? error.stack ?? error.message : String(error)
  console.error('visual harness failed', error)
  if (root === null) return
  root.innerHTML = ''
  const pre = document.createElement('pre')
  pre.dataset.testid = 'harness-error'
  pre.style.cssText = 'margin:24px;white-space:pre-wrap;color:#b42318;font:12px/1.5 ui-monospace,Menlo,monospace'
  pre.textContent = `visual harness failed\n\n${message}`
  root.appendChild(pre)
}

/** Apply the bundle and render the shell. */
async function start(): Promise<void> {
  const context = readHarnessContext(window.location.search)
  document.body.toggleAttribute('data-ds-dark-theme', context.theme === 'dark')
  mountStyles(`${hostTokensCss()}\n${SHELL_CSS}`)

  const plugin = await loadClientBundle({
    react: React,
    jsxRuntime,
    reactDom,
    reactDomClient,
  })
  const tab = applyPlugin(plugin, COWORK_TAB_ID)
  const container = document.getElementById('root')
  if (container === null) throw new Error('missing #root')
  reactDomClient.createRoot(container).render(
    <HostShell context={context} Panel={tab.body} Title={tab.title} />,
  )
}

void start().catch(renderFailure)
