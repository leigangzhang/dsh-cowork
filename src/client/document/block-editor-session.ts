/**
 * Pure block-editor session logic: what a save returns, which format state a
 * CodeMirror update implies, and how a mount creates the view.
 *
 * The React component owns the refs and state; these functions take the
 * values they need so the save/format/update rules can be unit tested without
 * a browser or a real CodeMirror chunk.
 */
import type { EditorView, ViewUpdate } from '@codemirror/view'
import {
  applyFormat,
  formatStateAt,
  replaceBlock,
  setHeading,
  type EditorSelection,
  type FormatResult,
  type FormatState,
  type MarkdownFormat,
} from './block-edit.ts'
import { buildEditorExtensions, type EditorExtensionsOptions, type EditorVendor } from './block-editor-extensions.ts'

/** Result of pressing save: a cancel when nothing changed, otherwise the whole new text. */
export type SaveOutcome =
  | { readonly kind: 'cancel' }
  | { readonly kind: 'save'; readonly text: string; readonly baseRevision: number }

/**
 * Decide what a save does with the draft currently in the editor.
 *
 * @param text - the whole document text.
 * @param revision - the base revision echoed back to the caller.
 * @param lineStart - first line of the edited block (1-based, inclusive).
 * @param lineEnd - last line of the edited block (1-based, inclusive).
 * @param initial - the source the editor opened with.
 * @param draft - the source the editor currently holds.
 * @returns cancel when the draft is unchanged, else the replaced whole text.
 */
export function saveOutcome(
  text: string,
  revision: number,
  lineStart: number,
  lineEnd: number,
  initial: string,
  draft: string,
): SaveOutcome {
  if (draft === initial) return { kind: 'cancel' }
  return { kind: 'save', text: replaceBlock(text, lineStart, lineEnd, draft), baseRevision: revision }
}

/** The toolbar state for a freshly opened editor (no selection yet). */
export function initialFormatState(source: string): FormatState {
  return formatStateAt(source, { from: 0, to: 0 })
}

/** The format state and dirty flag implied by one editor document snapshot. */
export function formatSnapshot(
  initial: string,
  doc: string,
  from: number,
  to: number,
): { readonly dirty: boolean; readonly formatState: FormatState } {
  return { dirty: doc !== initial, formatState: formatStateAt(doc, { from, to }) }
}

/** Replace one whole editor document and place the selection the format produced. */
function applyEditorChange(
  view: EditorView | null,
  change: (source: string, selection: EditorSelection) => FormatResult,
): void {
  if (view === null) return
  const state = view.state
  const result = change(state.doc.toString(), {
    from: state.selection.main.from,
    to: state.selection.main.to,
  })
  view.dispatch({
    changes: { from: 0, to: state.doc.length, insert: result.source },
    selection: { anchor: result.selection.from, head: result.selection.to },
  })
  view.focus()
}

/** Apply a toolbar format at the current selection. */
export function applyFormatToView(view: EditorView | null, format: MarkdownFormat): void {
  applyEditorChange(view, (source, selection) => applyFormat(source, selection, format))
}

/** Apply a heading level at the current selection. */
export function applyHeadingToView(view: EditorView | null, level: number): void {
  applyEditorChange(view, (source, selection) => setHeading(source, selection, level))
}

/** Options for mounting an editor: the extensions plus the initial source. */
export interface MountBlockEditorOptions extends EditorExtensionsOptions {
  readonly initialSource: string
}

/** A mounted editor and its teardown. */
export interface MountedBlockEditor {
  readonly view: EditorView
  destroy(): void
}

/**
 * Create the EditorState and EditorView inside a host element.
 *
 * @param vendor - the runtime CodeMirror exports from the chunk.
 * @param host - the DOM element that receives the editor.
 * @param options - initial source, variant and callbacks.
 * @returns the view and a teardown that destroys it.
 */
export function mountBlockEditor(
  vendor: EditorVendor,
  host: HTMLElement,
  options: MountBlockEditorOptions,
): MountedBlockEditor {
  const state = vendor.EditorState.create({
    doc: options.initialSource,
    extensions: buildEditorExtensions(vendor, options),
  })
  const view = new vendor.EditorView({ state, parent: host })
  view.focus()
  return { view, destroy: () => { view.destroy() } }
}

/** `ViewUpdate` is part of the session contract; re-exported for callers that type handlers. */
export type { ViewUpdate }
