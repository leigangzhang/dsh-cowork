/**
 * 块内编辑器（T-0031）：点开一个块后，用 CodeMirror 6 编辑它的 Markdown 源码行。
 *
 * CodeMirror 只在 `client.codemirror.js` 分块里：本文件只 `import type`
 * CodeMirror 类型，运行时由 `loadClientChunk('codemirror')` 取回导出，
 * 首屏包不因此变大。保存时 `onSave(replaceBlock(...), revision)`；内容没变等同取消。
 * 工具条只放 Markdown 能表达的格式，外观全部走 `var(--cwk-*)`（样式在 block-editor-styles.ts）。
 */
import {
  Fragment,
  useEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type MutableRefObject,
  type ReactElement,
  type RefObject,
} from 'react'
import type { EditorView, ViewUpdate } from '@codemirror/view'
import { Button } from '../ui/button.tsx'
import { Tooltip } from '../ui/tooltip.tsx'
import { CLIENT_CHUNK_LOADING, loadClientChunk, type ChunkLoad } from '../chunk-loader.ts'
import { blockSource, type FormatState, type MarkdownFormat } from './block-edit.ts'
import {
  FORMAT_GROUPS,
  HEADING_LABELS,
  headingLabel,
  type FormatItem,
} from './block-editor-options.ts'
import {
  applyFormatToView,
  applyHeadingToView,
  initialFormatState,
  formatSnapshot,
  mountBlockEditor,
  saveOutcome,
} from './block-editor-session.ts'
import type { EditorExtensionsOptions, EditorVendor } from './block-editor-extensions.ts'

const icon = (d: string): ReactElement => (
  <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2">
    <path d={d} />
  </svg>
)

/** 取回 CodeMirror 分块；加载中与失败都留在同一个 `ChunkLoad` 里。 */
function useCodeMirrorVendor(): ChunkLoad<EditorVendor> {
  const [vendor, setVendor] = useState<ChunkLoad<EditorVendor>>({
    ok: false,
    message: CLIENT_CHUNK_LOADING,
  })
  useEffect(() => {
    void loadClientChunk<EditorVendor>('codemirror').then(setVendor)
  }, [])
  return vendor
}

interface HeadingMenuProps {
  readonly heading: number
  readonly onHeading: (level: number) => void
}

/** 段落样式下拉：当前格式亮起，点一项切换标题级别。 */
function HeadingMenu({ heading, onHeading }: HeadingMenuProps): ReactElement {
  const [menuOpen, setMenuOpen] = useState(false)
  const closeIfOutside = (event: FocusEvent<HTMLSpanElement>): void => {
    if (!event.currentTarget.contains(event.relatedTarget)) setMenuOpen(false)
  }
  const closeOnEscape = (event: KeyboardEvent<HTMLSpanElement>): void => {
    if (event.key === 'Escape') setMenuOpen(false)
  }
  return (
    <span className="cwl-be-style" onBlur={closeIfOutside} onKeyDown={closeOnEscape}>
      <Button
        variant="ghost"
        className="cwl-be-tb cwl-be-tb-wide"
        testId="block-format-heading"
        ariaLabel={`段落样式：${headingLabel(heading)}`}
        ariaExpanded={menuOpen}
        onClick={() => setMenuOpen((value) => !value)}
      >
        {headingLabel(heading)} ▾
      </Button>
      {menuOpen ? (
        <span className="cwl-be-menu" role="menu">
          {HEADING_LABELS.map((label, level) => (
            <button
              key={label}
              type="button"
              role="menuitemradio"
              aria-checked={heading === level}
              className="cwl-be-menu-item"
              data-testid={`block-style-${level}`}
              onClick={() => {
                setMenuOpen(false)
                onHeading(level)
              }}
            >
              {label}
            </button>
          ))}
        </span>
      ) : null}
    </span>
  )
}

/** 一个格式按钮：共享 Button + Tooltip，当前格式按下时亮起。 */
function FormatButton(props: {
  readonly item: FormatItem
  readonly active: boolean
  readonly onFormat: (format: MarkdownFormat) => void
}): ReactElement {
  const { item } = props
  const content = item.iconPath === undefined ? item.text : icon(item.iconPath)
  return (
    <Button
      variant="ghost"
      className={`cwl-be-tb${item.className === undefined ? '' : ` ${item.className}`}`}
      testId={`block-format-${item.format}`}
      ariaLabel={`格式化：${item.label}`}
      ariaPressed={props.active}
      onClick={() => props.onFormat(item.format)}
    >
      <Tooltip label={item.label}>
        <span>{content}</span>
      </Tooltip>
    </Button>
  )
}

interface FormatGroupsProps {
  readonly state: FormatState
  readonly onFormat: (format: MarkdownFormat) => void
}

/** 三组格式按钮，组间用细竖线分开。 */
function FormatGroups({ state, onFormat }: FormatGroupsProps): ReactElement {
  return (
    <>
      {FORMAT_GROUPS.map((group, index) => (
        <Fragment key={index}>
          <span className="cwl-be-sep" aria-hidden="true" />
          {group.map((item) => (
            <FormatButton
              key={item.format}
              item={item}
              active={state.active.has(item.format)}
              onFormat={onFormat}
            />
          ))}
        </Fragment>
      ))}
    </>
  )
}

interface ToolbarProps {
  readonly state: FormatState
  readonly onFormat: (format: MarkdownFormat) => void
  readonly onHeading: (level: number) => void
}

/** 两种外观共用的格式按钮；段落样式是下拉，当前格式亮起。 */
function FormatTools({ state, onFormat, onHeading }: ToolbarProps): ReactElement {
  return (
    <>
      <HeadingMenu heading={state.heading} onHeading={onHeading} />
      <FormatGroups state={state} onFormat={onFormat} />
    </>
  )
}

export interface BlockEditorProps {
  /** 整篇工作项文本（编辑态传进入编辑时的快照）。 */
  readonly text: string
  /** 编辑开始时的版本号；挂载时捕获，保存时原样回给 onSave 作为 baseRevision。 */
  readonly revision: number
  /** 要编辑的块在全文中的行范围（1 起、闭区间）；挂载时捕获。 */
  readonly lineStart: number
  readonly lineEnd: number
  /** card：独立演示卡片样式；inline：工作项编辑态悬浮工具条 + 无撑高内联编辑。 */
  readonly variant?: 'card' | 'inline'
  /** 块源文本；缺省从 text 与行范围取。编辑态传捕获的开始文本，作取消/脏标记的比较基准。 */
  readonly baseSource?: string
  /** 重新挂载时要恢复的草稿；缺省打开 baseSource。 */
  readonly draft?: string
  /** 每次编辑器状态变化时回报当前文档，供编辑器卸载重挂时保留草稿。 */
  readonly onDraftChange?: (draft: string) => void
  /** 保存整篇新文本；内容没变时不会调用（等同取消）。 */
  readonly onSave: (nextText: string, baseRevision: number) => void
  readonly onCancel: () => void
}

interface EditorLayoutProps {
  readonly hostRef: RefObject<HTMLDivElement>
  readonly tools: ReactElement
  readonly dirty: boolean
  readonly lineStart: number
  readonly lineEnd: number
  readonly revision: number
  readonly onSave: () => void
  readonly onCancel: () => void
}

/** inline：工作项编辑态悬浮工具条 + 无撑高内联编辑。 */
function InlineEditorLayout(props: EditorLayoutProps): ReactElement {
  return (
    <div
      className="cwl-block-editor cwl-block-editor-inline"
      data-testid="block-editor"
      data-line-start={props.lineStart}
      data-line-end={props.lineEnd}
      data-revision={props.revision}
    >
      <div
        className="cwl-block-editor-toolbar cwl-block-editor-toolbar-float"
        role="toolbar"
        aria-label="Markdown 格式"
        onMouseDown={(event) => event.preventDefault()}
      >
        {props.tools}
        <span className="cwl-be-actions">
          <Button
            variant="ghost"
            className="cwl-be-action cwl-be-action-cancel"
            testId="block-cancel"
            ariaLabel="取消编辑（Escape）"
            onClick={props.onCancel}
          >
            取消
          </Button>
          <Button
            variant="ghost"
            className="cwl-be-action cwl-be-action-save"
            testId="block-save"
            ariaLabel="保存编辑（Mod-Enter）"
            onClick={props.onSave}
          >
            保存
          </Button>
        </span>
      </div>
      <div className="cwl-block-editor-host cwl-block-editor-host-inline" ref={props.hostRef} />
      {props.dirty ? <span className="cwl-block-editor-dirty cwl-block-editor-dirty-inline" data-testid="block-editor-dirty">未保存</span> : null}
    </div>
  )
}

/** card：独立演示卡片样式。 */
function CardEditorLayout(props: EditorLayoutProps): ReactElement {
  return (
    <div
      className="cwl-block-editor"
      data-testid="block-editor"
      data-line-start={props.lineStart}
      data-line-end={props.lineEnd}
      data-revision={props.revision}
    >
      <div className="cwl-block-editor-toolbar" role="toolbar" aria-label="Markdown 格式" onMouseDown={(event) => event.preventDefault()}>
        {props.tools}
      </div>
      <div className="cwl-block-editor-host" ref={props.hostRef} />
      <div className="cwl-block-editor-footer">
        <span className="cwl-block-editor-hint">Mod-Enter 保存 · Escape 取消</span>
        <div className="cwl-block-editor-actions">
          <Button
            variant="ghost"
            className="cwl-btn cwl-block-editor-cancel"
            testId="block-cancel"
            onClick={props.onCancel}
          >
            取消
          </Button>
          <Button
            variant="primary"
            className="cwl-btn cwl-block-editor-save"
            testId="block-save"
            onClick={props.onSave}
          >
            保存
          </Button>
        </div>
      </div>
      {props.dirty ? <span className="cwl-block-editor-dirty" data-testid="block-editor-dirty">未保存</span> : null}
    </div>
  )
}

interface EditorLoadingProps {
  readonly variant: 'card' | 'inline'
  readonly message: string
  readonly lineStart: number
  readonly lineEnd: number
  readonly revision: number
}

/** 分块到达前的占位：保留块的外壳与行范围，显示中文加载/失败文案。 */
function EditorLoading(props: EditorLoadingProps): ReactElement {
  const className = props.variant === 'inline'
    ? 'cwl-block-editor cwl-block-editor-inline'
    : 'cwl-block-editor'
  return (
    <div
      className={className}
      data-testid="block-editor"
      data-line-start={props.lineStart}
      data-line-end={props.lineEnd}
      data-revision={props.revision}
    >
      <div className="cwl-block-editor-host" role="status" data-testid="block-editor-loading">{props.message}</div>
    </div>
  )
}

/** 编辑器挂载所需的 props 与分块导出。 */
interface ReadyBlockEditorProps extends Omit<BlockEditorProps, 'variant'> {
  readonly variant: 'card' | 'inline'
  readonly vendor: EditorVendor
}

/** 已取回 CodeMirror 后的编辑器实例状态与命令。 */
interface EditorSession {
  readonly hostRef: RefObject<HTMLDivElement>
  readonly dirty: boolean
  readonly formatState: FormatState
  readonly lineStart: number
  readonly lineEnd: number
  readonly revision: number
  readonly save: () => void
  readonly cancel: () => void
  readonly format: (format: MarkdownFormat) => void
  readonly heading: (level: number) => void
}

interface EditorCallbacks extends Pick<EditorExtensionsOptions, 'onUpdate'> {
  readonly onSave: () => void
  readonly onCancel: () => void
  readonly onFormat: (format: MarkdownFormat) => void
}

/** 编辑器挂载时捕获的保存基准与块文本；挂载后的 props 变化不改变它。 */
interface EditorCapture {
  readonly text: string
  readonly revision: number
  readonly lineStart: number
  readonly lineEnd: number
  readonly source: string
}

/** 把回调和 ref 变成编辑器回调，保证挂载后的重渲染不会重建编辑器或换保存基准。 */
function editorCallbacks(
  props: Pick<ReadyBlockEditorProps, 'onSave' | 'onCancel' | 'onDraftChange'>,
  refs: {
    readonly viewRef: MutableRefObject<EditorView | null>
    readonly captureRef: MutableRefObject<EditorCapture>
  },
  setDirty: (value: boolean) => void,
  setFormatState: (value: FormatState) => void,
): EditorCallbacks {
  return {
    onSave: () => {
      const view = refs.viewRef.current
      if (view === null) return
      const capture = refs.captureRef.current
      const outcome = saveOutcome(
        capture.text,
        capture.revision,
        capture.lineStart,
        capture.lineEnd,
        capture.source,
        view.state.doc.toString(),
      )
      if (outcome.kind === 'cancel') props.onCancel()
      else props.onSave(outcome.text, outcome.baseRevision)
    },
    onCancel: props.onCancel,
    onFormat: (format) => applyFormatToView(refs.viewRef.current, format),
    onUpdate: (update) => {
      if (!update.docChanged && !update.selectionSet) return
      const doc = update.state.doc.toString()
      props.onDraftChange?.(doc)
      const { from, to } = update.state.selection.main
      const snapshot = formatSnapshot(refs.captureRef.current.source, doc, from, to)
      setFormatState(snapshot.formatState)
      setDirty(snapshot.dirty)
    },
  }
}

/** 挂载编辑器生命周期；回调通过 ref 读取最新值。 */
function useEditorInstance(
  vendor: EditorVendor,
  variant: 'card' | 'inline',
  initialSource: string,
  hostRef: RefObject<HTMLDivElement>,
  viewRef: MutableRefObject<EditorView | null>,
  callbacks: MutableRefObject<EditorCallbacks>,
): void {
  useEffect(() => {
    const host = hostRef.current
    if (host === null) return undefined
    let disposed = false
    const mounted = mountBlockEditor(vendor, host, {
      initialSource,
      variant,
      onSave: () => callbacks.current.onSave(),
      onCancel: () => callbacks.current.onCancel(),
      onFormat: (format) => callbacks.current.onFormat(format),
      onUpdate: (update: ViewUpdate) => {
        if (!disposed) callbacks.current.onUpdate(update)
      },
    })
    viewRef.current = mounted.view
    return () => {
      disposed = true
      mounted.destroy()
      viewRef.current = null
    }
  }, [variant, vendor])
}

const NO_CALLBACKS: EditorCallbacks = {
  onSave: () => {},
  onCancel: () => {},
  onFormat: () => {},
  onUpdate: () => {},
}

/** 编辑器的 refs、草稿状态与格式命令。 */
function useEditorSession(props: ReadyBlockEditorProps): EditorSession {
  const { vendor, variant } = props
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const captureRef = useRef<EditorCapture>({
    text: props.text,
    revision: props.revision,
    lineStart: props.lineStart,
    lineEnd: props.lineEnd,
    source: props.baseSource ?? blockSource(props.text, props.lineStart, props.lineEnd),
  })
  const initialDraftRef = useRef(props.draft ?? captureRef.current.source)
  const [dirty, setDirty] = useState(initialDraftRef.current !== captureRef.current.source)
  const [formatState, setFormatState] = useState<FormatState>(() => initialFormatState(initialDraftRef.current))
  const callbacks = useRef<EditorCallbacks>(NO_CALLBACKS)
  callbacks.current = editorCallbacks(props, { viewRef, captureRef }, setDirty, setFormatState)
  useEditorInstance(vendor, variant, initialDraftRef.current, hostRef, viewRef, callbacks)
  const capture = captureRef.current
  return {
    hostRef,
    dirty,
    formatState,
    lineStart: capture.lineStart,
    lineEnd: capture.lineEnd,
    revision: capture.revision,
    save: () => callbacks.current.onSave(),
    cancel: () => callbacks.current.onCancel(),
    format: (format) => applyFormatToView(viewRef.current, format),
    heading: (level) => applyHeadingToView(viewRef.current, level),
  }
}

/** 分块到达后的完整编辑器。 */
function ReadyBlockEditor(props: ReadyBlockEditorProps): ReactElement {
  const { variant } = props
  const editor = useEditorSession(props)
  const tools = <FormatTools state={editor.formatState} onFormat={editor.format} onHeading={editor.heading} />
  const layout: EditorLayoutProps = {
    hostRef: editor.hostRef,
    tools,
    dirty: editor.dirty,
    lineStart: editor.lineStart,
    lineEnd: editor.lineEnd,
    revision: editor.revision,
    onSave: editor.save,
    onCancel: editor.cancel,
  }
  if (variant === 'inline') return <InlineEditorLayout {...layout} />
  return <CardEditorLayout {...layout} />
}

export function BlockEditor(props: BlockEditorProps): ReactElement {
  const vendor = useCodeMirrorVendor()
  const variant = props.variant ?? 'card'
  if (!vendor.ok) {
    return (
      <EditorLoading
        variant={variant}
        message={vendor.message}
        lineStart={props.lineStart}
        lineEnd={props.lineEnd}
        revision={props.revision}
      />
    )
  }
  return <ReadyBlockEditor {...props} variant={variant} vendor={vendor.module} />
}
