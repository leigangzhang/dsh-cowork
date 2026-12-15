/**
 * 工作项编辑态的左目录与中间白纸：白纸按顶层块渲染，点块后该块就地换成
 * 内联 BlockEditor（同一时刻只有一块在编辑）；mermaid 围栏块显示节点链预览。
 */
import type { KeyboardEvent, ReactElement, RefObject } from 'react'
import { MarkdownText, type MarkdownHighlight } from './markdown-text.tsx'
import { BlockEditor } from './block-editor.tsx'
import { blockSource } from './block-edit.ts'
import type { DocumentActions } from './document-actions.ts'
import {
  blockClassName,
  blockDataDisabled,
  blockTabIndex,
  isEditingBlock,
  parseMermaidChain,
  type HeadingItem,
  type TopBlock,
} from './editable-blocks.ts'

export interface EditTocProps {
  readonly wide: boolean
  readonly headings: readonly HeadingItem[]
  readonly activeHeadingLine: number | null
  readonly onJump: (lineStart: number) => void
}

/** 左目录：只在宽屏且文档有标题时显示；当前章节高亮。 */
export function EditToc(props: EditTocProps): ReactElement | null {
  if (!props.wide || props.headings.length === 0) return null
  return (
    <nav className="cwl-edit-toc" aria-label="目录" data-testid="edit-toc">
      <div className="cwl-edit-toc-title">目录</div>
      {props.headings.map((heading) => (
        <button
          key={heading.lineStart}
          type="button"
          className="cwl-edit-toc-item"
          data-level={heading.level}
          data-active={props.activeHeadingLine === heading.lineStart ? 'true' : undefined}
          onClick={() => props.onJump(heading.lineStart)}
        >
          {heading.title}
        </button>
      ))}
    </nav>
  )
}

/** mermaid 围栏块的节点链预览（不是真实渲染，只提示结构）。 */
function MermaidPreview({ nodes }: { readonly nodes: readonly string[] }): ReactElement {
  return (
    <div className="cwl-edit-mermaid">
      {nodes.map((label, idx) => (
        <span key={`${label}-${idx}`} className="cwl-edit-mermaid-step">
          {idx > 0 ? <span className="cwl-edit-mermaid-arrow" aria-hidden="true">→</span> : null}
          <span className="cwl-edit-mermaid-node">{label}</span>
        </span>
      ))}
      <span className="cwl-edit-mermaid-hint">Mermaid · 点击编辑源码</span>
    </div>
  )
}

export interface EditBlockProps {
  readonly block: TopBlock
  readonly text: string
  readonly revision: number
  readonly editing: TopBlock | null
  readonly actions: DocumentActions | null
  readonly error: string | null
  readonly blockHighlights: ReadonlyMap<number, MarkdownHighlight[]>
  readonly onSave: (nextText: string, baseRevision: number) => void
  readonly onCancelEdit: () => void
  readonly onBeginEdit: (block: TopBlock) => void
  readonly onRegister: (lineStart: number, el: HTMLElement | null) => void
  readonly onOpenPath?: (path: string) => void
}

interface ActiveBlockProps extends Pick<EditBlockProps, 'block' | 'text' | 'revision' | 'error' | 'onSave' | 'onCancelEdit'> {
  readonly register: (el: HTMLDivElement | null) => void
}

/** 当前正在编辑的块：内联编辑器与保存错误。 */
function ActiveBlock(props: ActiveBlockProps): ReactElement {
  const { block } = props
  return (
    <div className="cwl-edit-block-active" data-testid="edit-block-active" ref={props.register}>
      <BlockEditor
        text={props.text}
        revision={props.revision}
        lineStart={block.lineStart}
        lineEnd={block.lineEnd}
        variant="inline"
        onSave={props.onSave}
        onCancel={props.onCancelEdit}
      />
      {props.error === null ? null : <p className="cwl-anno-error" role="alert">{props.error}</p>}
    </div>
  )
}

interface RenderedBlockProps extends Omit<EditBlockProps, 'error' | 'onSave' | 'onCancelEdit' | 'onRegister'> {
  readonly register: (el: HTMLDivElement | null) => void
}

/** 阅读态的块：点击或回车进入编辑；mermaid 围栏显示节点预览。 */
function RenderedBlock(props: RenderedBlockProps): ReactElement {
  const { block } = props
  const source = blockSource(props.text, block.lineStart, block.lineEnd)
  const mermaidNodes = parseMermaidChain(source)
  const hasActions = props.actions !== null
  const canEdit = props.editing === null && hasActions
  const begin = (): void => {
    if (canEdit) props.onBeginEdit(block)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Enter' && canEdit) props.onBeginEdit(block)
  }
  return (
    <div
      className={blockClassName(mermaidNodes !== null)}
      role="button"
      tabIndex={blockTabIndex(hasActions)}
      aria-label={`编辑第 ${block.lineStart}–${block.lineEnd} 行`}
      data-testid={`edit-block-${block.lineStart}`}
      data-disabled={blockDataDisabled(props.editing !== null, hasActions)}
      ref={props.register}
      onClick={begin}
      onKeyDown={onKeyDown}
    >
      {mermaidNodes !== null ? (
        <MermaidPreview nodes={mermaidNodes} />
      ) : (
        <MarkdownText
          text={source}
          highlights={props.blockHighlights.get(block.lineStart)}
          onOpenPath={props.onOpenPath}
        />
      )}
    </div>
  )
}

/** 一个顶层块：编辑中显示 BlockEditor，否则显示渲染后的正文或 mermaid 预览。 */
function EditBlock(props: EditBlockProps): ReactElement {
  const editing = isEditingBlock(props.editing, props.block)
  const register = (el: HTMLDivElement | null): void => props.onRegister(props.block.lineStart, el)
  if (editing) {
    return (
      <ActiveBlock
        block={props.block}
        text={props.text}
        revision={props.revision}
        error={props.error}
        onSave={props.onSave}
        onCancelEdit={props.onCancelEdit}
        register={register}
      />
    )
  }
  return (
    <RenderedBlock
      block={props.block}
      text={props.text}
      revision={props.revision}
      editing={props.editing}
      actions={props.actions}
      blockHighlights={props.blockHighlights}
      onBeginEdit={props.onBeginEdit}
      onOpenPath={props.onOpenPath}
      register={register}
    />
  )
}

export interface EditPaperProps {
  readonly blocks: readonly TopBlock[]
  readonly text: string
  readonly revision: number
  readonly editing: TopBlock | null
  readonly saving: boolean
  readonly error: string | null
  readonly actions: DocumentActions | null
  readonly blockHighlights: ReadonlyMap<number, MarkdownHighlight[]>
  readonly paperRef: RefObject<HTMLElement>
  readonly onSave: (nextText: string, baseRevision: number) => void
  readonly onCancelEdit: () => void
  readonly onBeginEdit: (block: TopBlock) => void
  readonly onRegister: (lineStart: number, el: HTMLElement | null) => void
  readonly onOpenPath?: (path: string) => void
}

/** 中间的白色纸张与按块渲染的编辑区。 */
export function EditPaper(props: EditPaperProps): ReactElement {
  return (
    <div className="cwl-edit-stage" data-testid="edit-doc">
      <article className="cwl-edit-paper" data-testid="edit-paper" ref={props.paperRef}>
        <div className="cwl-edit-doc cwl-document-md" data-testid="editable-document" aria-busy={props.saving}>
          {props.blocks.map((block) => (
            <EditBlock
              key={`${block.lineStart}-${block.lineEnd}`}
              block={block}
              text={props.text}
              revision={props.revision}
              editing={props.editing}
              actions={props.actions}
              error={props.error}
              blockHighlights={props.blockHighlights}
              onSave={props.onSave}
              onCancelEdit={props.onCancelEdit}
              onBeginEdit={props.onBeginEdit}
              onRegister={props.onRegister}
              onOpenPath={props.onOpenPath}
            />
          ))}
        </div>
      </article>
    </div>
  )
}
