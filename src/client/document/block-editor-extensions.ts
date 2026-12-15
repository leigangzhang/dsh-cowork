/**
 * CodeMirror extensions for the block editor, built from the lazily loaded
 * vendor chunk.
 *
 * CodeMirror ships in `client.codemirror.js`; the block editor imports only
 * types at module scope and receives the runtime exports as `EditorVendor`.
 * Passing the vendor through keeps the first-screen bundle free of CodeMirror
 * while the extension list stays deterministic and testable with a fake vendor.
 */
import type { Extension } from '@codemirror/state'
import type { ViewUpdate } from '@codemirror/view'
import type { MarkdownFormat } from './block-edit.ts'

/** Exports of the lazily loaded CodeMirror chunk. */
export type EditorVendor = typeof import('@codemirror/state')
  & typeof import('@codemirror/view')
  & typeof import('@codemirror/commands')
  & typeof import('@codemirror/language')
  & typeof import('@codemirror/lang-html')
  & typeof import('@codemirror/lang-markdown')

/** Theme spec for the standalone card presentation. */
const CARD_THEME = {
  '&': { color: 'var(--cwk-ink)', backgroundColor: 'transparent', fontSize: '13px' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'inherit', lineHeight: '1.75', overflow: 'visible' },
  '.cm-content': { padding: '2px 0', minHeight: 'calc(3 * 1.75em)', caretColor: 'var(--cwk-accent)' },
  '.cm-line': { padding: '0' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--cwk-accent)' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': {
    backgroundColor: 'var(--cwk-accentSoft)',
  },
  '.cm-gutters': { display: 'none' },
  '.cm-activeLine': { backgroundColor: 'transparent' },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
    backgroundColor: 'var(--cwk-accentSoft)',
    outline: '1px solid var(--cwk-accent)',
  },
} as const

/** Theme spec for the inline in-place editor (aligned with the 14px / 1.75 paper body). */
const INLINE_THEME = {
  '&': { color: 'var(--cwk-ink)', backgroundColor: 'transparent', fontSize: '14px' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'inherit', lineHeight: '1.75', overflow: 'visible' },
  '.cm-content': { padding: '0', minHeight: '1.75em', caretColor: 'var(--cwk-accent)' },
  '.cm-line': { padding: '0' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--cwk-accent)' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': {
    backgroundColor: 'var(--cwl-selected)',
  },
  '.cm-gutters': { display: 'none' },
  '.cm-activeLine': { backgroundColor: 'transparent' },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
    backgroundColor: 'var(--cwk-accentSoft)',
    outline: '1px solid var(--cwk-accent)',
  },
} as const

/** Callbacks the editor calls back into the React layer. */
export interface EditorExtensionsOptions {
  readonly variant: 'card' | 'inline'
  readonly onSave: () => void
  readonly onCancel: () => void
  readonly onFormat: (format: MarkdownFormat) => void
  readonly onUpdate: (update: ViewUpdate) => void
}

/**
 * Build the extension list for one editor variant.
 *
 * @param vendor - the runtime CodeMirror exports.
 * @param options - variant, save/cancel/format handlers and the update listener.
 * @returns the extensions in the order CodeMirror applies them.
 */
export function buildEditorExtensions(vendor: EditorVendor, options: EditorExtensionsOptions): Extension[] {
  const theme = vendor.EditorView.theme(options.variant === 'inline' ? INLINE_THEME : CARD_THEME)
  return [
    vendor.markdown(),
    vendor.history(),
    vendor.bracketMatching(),
    vendor.keymap.of([
      { key: 'Mod-Enter', run: () => { options.onSave(); return true } },
      { key: 'Escape', run: () => { options.onCancel(); return true } },
      { key: 'Mod-b', run: () => { options.onFormat('bold'); return true } },
      { key: 'Mod-i', run: () => { options.onFormat('italic'); return true } },
      ...vendor.defaultKeymap,
      ...vendor.historyKeymap,
    ]),
    vendor.EditorView.lineWrapping,
    theme,
    vendor.EditorView.contentAttributes.of({
      'aria-label': '块内 Markdown 编辑',
      'data-testid': 'block-editor-input',
      'spellcheck': 'false',
    }),
    vendor.EditorView.updateListener.of(options.onUpdate),
  ]
}
