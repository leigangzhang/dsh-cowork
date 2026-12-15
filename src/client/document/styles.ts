/**
 * The document feature's stylesheets, mounted once on first use.
 *
 * `ensureDocumentStyles` injects the four sheets in their dependency order:
 * the shell owns the `.cwl-document` / `.cwl-wil` token scope; the list, the
 * annotation layer and the block editor consume those tokens and the shared
 * `cwl-*` controls from `src/client/ui/styles.ts`.
 */
import { ensureBlockEditorStyles } from './block-editor-styles.ts'
import { ensureAnnotationStyles } from './annotation-styles.ts'
import { ensureDocumentListStyles } from './document-list-styles.ts'
import { ensureDocumentShellStyles } from './document-shell-styles.ts'

/** Mount all four document sheets; each is a no-op without a document. */
export function ensureDocumentStyles(): void {
  ensureDocumentShellStyles()
  ensureDocumentListStyles()
  ensureAnnotationStyles()
  ensureBlockEditorStyles()
}
