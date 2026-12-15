/**
 * Reading-view Markdown renderer (L12a), migrated from the lab host
 * MarkdownText: markdown-it tokens become React elements directly (no HTML
 * strings, no dangerouslySetInnerHTML, `html: false`).
 *
 * Every block token with a `token.map` carries `data-source-line-start` /
 * `data-source-line-end` (1-based, inclusive) so the annotation layer can map
 * selections back to source. The lab's tag structure and class names are kept
 * (`cwl-md`, task lists, tables, code, links, artifact link cards, image alt,
 * `MarkdownHighlight` spans and `onOpenPath`).
 *
 * Browser lane: every function stays at cyclomatic complexity 4 or below and
 * 60 lines or fewer; the token tree is rendered with lookup tables instead of
 * per-type switches.
 */
import MarkdownIt, { type Token } from 'markdown-it'
import {
  createElement,
  useMemo,
  type AllHTMLAttributes,
  type ClassAttributes,
  type ReactElement,
  type ReactNode,
} from 'react'

const MARKDOWN = new MarkdownIt({ html: false, linkify: false, typographer: false })

/** Dynamic tag attributes: allows data-* and every HTML attribute without a branch per tag. */
type ElementAttrs = ClassAttributes<HTMLElement> & AllHTMLAttributes<HTMLElement> & {
  readonly [key: `data-${string}`]: string | number | undefined
}

/** A block token's source line range; tokens without a map (table cells) carry none. */
function sourceAttrs(token: Token): ElementAttrs {
  if (token.map === null) return {}
  return {
    'data-source-line-start': token.map[0] + 1,
    'data-source-line-end': token.map[1],
  }
}

const ABSOLUTE_HREF = /^[a-z][a-z0-9+.-]*:/i
/** Only http/https/mailto absolute links are kept; everything else degrades to a span. */
const SAFE_HREF = /^(?:https?:|mailto:)/i
/** Links to workspace artwork (Mermaid source / Excalidraw scene) render as cards with a thumbnail. */
const ARTIFACT_HREF = /\.(mmd|excalidraw)$/i

/** Token attributes may be string or number; links and titles are always text. */
function attrText(token: Token, name: string): string | null {
  const value = token.attrGet(name)
  return value === null ? null : String(value)
}

function safeHref(raw: string | null): string | null {
  if (raw === null) return null
  return safeHrefText(raw)
}

function safeHrefText(raw: string): string | null {
  if (raw === '') return null
  if (!ABSOLUTE_HREF.test(raw)) return raw
  return SAFE_HREF.test(raw) ? raw : null
}

const TABLE_ALIGN = /^text-align:\s*(left|center|right)\s*;?$/

function alignOf(value: string): 'left' | 'center' | 'right' {
  if (value === 'center') return 'center'
  if (value === 'right') return 'right'
  return 'left'
}

/** markdown-it writes `style="text-align:…"` on aligned th/td; accept only those three values. */
function tableAlign(raw: string | null): 'left' | 'center' | 'right' | null {
  if (raw === null) return null
  const match = TABLE_ALIGN.exec(raw)
  if (match === null) return null
  return alignOf(match[1] as string)
}

const TAG_BY_TYPE: Readonly<Record<string, string>> = {
  paragraph_open: 'p',
  blockquote_open: 'blockquote',
  bullet_list_open: 'ul',
  ordered_list_open: 'ol',
  list_item_open: 'li',
  table_open: 'table',
  thead_open: 'thead',
  tbody_open: 'tbody',
  tr_open: 'tr',
  th_open: 'th',
  td_open: 'td',
  strong_open: 'strong',
  em_open: 'em',
  s_open: 's',
}

/** HTML tag of an open/close token; an unsafe link degrades to a span, headings use `token.tag`. */
function tagOf(token: Token): string {
  if (token.type === 'link_open') return safeHref(attrText(token, 'href')) === null ? 'span' : 'a'
  return TAG_BY_TYPE[token.type] ?? token.tag
}

/** Artifact link attributes: class, data-artifact and the host's open handler. */
function artifactLinkAttrs(href: string, onOpenPath?: (path: string) => void): ElementAttrs {
  const attrs: ElementAttrs = {
    className: 'cwl-md-artifact-link',
    'data-artifact': href.endsWith('.excalidraw') ? 'canvas' : 'diagram',
  }
  if (onOpenPath !== undefined) {
    attrs.onClick = (event) => {
      event.preventDefault()
      onOpenPath(href)
    }
  }
  return attrs
}

function withTitle(attrs: ElementAttrs, token: Token): ElementAttrs {
  const title = attrText(token, 'title')
  return title === null || title === '' ? attrs : { ...attrs, title }
}

/** Link attributes: safe address handled as artifact or external link, title kept verbatim. */
function linkAttrs(token: Token, onOpenPath?: (path: string) => void): ElementAttrs {
  const attrs: ElementAttrs = {}
  const href = safeHref(attrText(token, 'href'))
  if (href === null) return withTitle(attrs, token)
  attrs.href = href
  if (ARTIFACT_HREF.test(href)) Object.assign(attrs, artifactLinkAttrs(href, onOpenPath))
  else {
    attrs.target = '_blank'
    attrs.rel = 'noopener noreferrer'
  }
  return withTitle(attrs, token)
}

function alignAttrs(token: Token): ElementAttrs {
  const attrs: ElementAttrs = {}
  const align = tableAlign(attrText(token, 'style'))
  if (align !== null) attrs.style = { textAlign: align }
  return attrs
}

function attrsOf(token: Token, onOpenPath?: (path: string) => void): ElementAttrs {
  const attrs = sourceAttrs(token)
  if (token.type === 'link_open') return { ...attrs, ...linkAttrs(token, onOpenPath) }
  if (token.type === 'th_open' || token.type === 'td_open') return { ...attrs, ...alignAttrs(token) }
  return attrs
}

function element(tag: string, attrs: ElementAttrs, children: readonly ReactNode[]): ReactElement {
  return createElement(tag, attrs, ...children)
}

export interface MarkdownHighlight {
  readonly text: string
  readonly className: string
  readonly replacement?: string
  readonly replacementClassName?: string
}

interface HighlightHit {
  readonly hl: MarkdownHighlight
  readonly index: number
  readonly at: number
}

function locateHighlight(content: string, highlights: readonly MarkdownHighlight[]): HighlightHit | null {
  return highlights
    .map((hl, index) => ({ hl, index, at: hl.text === '' ? -1 : content.indexOf(hl.text) }))
    .find((hit) => hit.at >= 0) ?? null
}

function highlightParts(content: string, key: string, highlights: readonly MarkdownHighlight[], hit: HighlightHit): ReactNode[] {
  const before = content.slice(0, hit.at)
  const after = content.slice(hit.at + hit.hl.text.length)
  const rest = highlights.filter((_, index) => index !== hit.index)
  const parts: ReactNode[] = []
  if (before !== '') parts.push(renderHighlightedText(before, `${key}-b`, rest))
  parts.push(createElement('span', { key: `${key}-m`, className: hit.hl.className }, hit.hl.text))
  const replacement = replacementNode(hit, key)
  if (replacement !== null) parts.push(replacement)
  if (after !== '') parts.push(renderHighlightedText(after, `${key}-a`, rest))
  return parts
}

function replacementNode(hit: HighlightHit, key: string): ReactElement | null {
  const { hl } = hit
  if (hl.replacement === undefined || hl.replacement === '') return null
  return createElement('span', { key: `${key}-r`, className: hl.replacementClassName }, hl.replacement)
}

function renderHighlightedText(content: string, key: string, highlights: readonly MarkdownHighlight[]): ReactNode {
  if (highlights.length === 0) return content
  const hit = locateHighlight(content, highlights)
  if (hit === null) return content
  return createElement('span', { key }, ...highlightParts(content, key, highlights, hit))
}

function renderCodeBlock(token: Token, key: string): ReactElement {
  const language = token.info.trim().split(/\s+/)[0] ?? ''
  const code = createElement('code', language === '' ? undefined : { className: `language-${language}` }, token.content)
  return createElement('pre', { key, ...sourceAttrs(token) }, code)
}

function renderImage(token: Token, key: string): ReactElement {
  const alt = token.content
  return createElement('span', { key, className: 'cwl-md-image-alt' }, alt === '' ? '（图片）' : `（图片：${alt}）`)
}

const LEAF_BY_TYPE: Readonly<Record<string, (token: Token, key: string, highlights: readonly MarkdownHighlight[]) => ReactNode>> = {
  text: (token, key, highlights) => renderHighlightedText(token.content, key, highlights),
  code_inline: (token, key) => createElement('code', { key }, token.content),
  softbreak: () => ' ',
  hardbreak: (_token, key) => createElement('br', { key }),
  hr: (token, key) => createElement('hr', { key, ...sourceAttrs(token) }),
  fence: (token, key) => renderCodeBlock(token, key),
  code_block: (token, key) => renderCodeBlock(token, key),
  image: (token, key) => renderImage(token, key),
  html_block: (token) => token.content,
  html_inline: (token) => token.content,
}

/** Tokens without children: text, inline code, breaks, code blocks, hr, images (alt text only). */
function leafOf(token: Token, key: string, highlights: readonly MarkdownHighlight[]): ReactNode {
  const render = LEAF_BY_TYPE[token.type]
  if (render !== undefined) return render(token, key, highlights)
  return token.content === '' ? null : token.content
}

interface Frame {
  readonly token: Token
  readonly index: number
  readonly children: ReactNode[]
}

const TASK_PREFIX = /^\[([ xX])\]\s+/

interface ExtractedTaskItem {
  readonly checked: boolean
  readonly rest: readonly ReactNode[]
}

function parseTaskPrefix(text: string): { readonly checked: boolean; readonly remainder: string } | null {
  const match = TASK_PREFIX.exec(text)
  if (match === null) return null
  return { checked: match[1] !== ' ', remainder: text.slice(match[0].length) }
}

function isObjectNode(value: ReactNode): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isReactElement(value: ReactNode): value is ReactElement {
  return isObjectNode(value) && 'props' in (value as object)
}

function isParagraph(node: ReactNode): boolean {
  return isReactElement(node) && node.type === 'p'
}

function paragraphChildren(element: ReactElement<{ readonly children?: ReactNode }>): readonly ReactNode[] {
  const children = element.props.children
  if (Array.isArray(children)) return children as readonly ReactNode[]
  if (children === undefined) return []
  return [children]
}

function taskFromString(first: string, children: readonly ReactNode[]): ExtractedTaskItem | null {
  const parsed = parseTaskPrefix(first)
  if (parsed === null) return null
  return { checked: parsed.checked, rest: [parsed.remainder, ...children.slice(1)] }
}

function taskFromParagraph(first: ReactNode, children: readonly ReactNode[]): ExtractedTaskItem | null {
  if (!isParagraph(first)) return null
  const pChildren = paragraphChildren(first as ReactElement<{ readonly children?: ReactNode }>)
  const head = pChildren[0]
  if (typeof head !== 'string') return null
  const parsed = parseTaskPrefix(head)
  if (parsed === null) return null
  return { checked: parsed.checked, rest: [parsed.remainder, ...pChildren.slice(1), ...children.slice(1)] }
}

function extractTaskItem(children: readonly ReactNode[]): ExtractedTaskItem | null {
  if (children.length === 0) return null
  const first = children[0]
  return typeof first === 'string' ? taskFromString(first, children) : taskFromParagraph(first, children)
}

function classNameOf(node: ReactNode): string | undefined {
  if (!isReactElement(node)) return undefined
  return (node.props as { readonly className?: string }).className
}

function isTaskItem(node: ReactNode): boolean {
  return classNameOf(node) === 'cwl-md-task-item'
}

function taskListItem(attrs: ElementAttrs, task: ExtractedTaskItem): ReactElement {
  const check = createElement('input', {
    key: 'check',
    type: 'checkbox',
    checked: task.checked,
    readOnly: true,
    className: 'cwl-md-check',
    tabIndex: -1,
  })
  const text = createElement(
    'span',
    { key: 'text', className: task.checked ? 'cwl-md-check-done' : undefined },
    ...task.rest,
  )
  const label = createElement('label', { key: 'label', className: 'cwl-md-task' }, check, text)
  return element('li', { ...attrs, className: 'cwl-md-task-item' }, [label])
}

/** Artifact link card thumbnail: three boxes with arrows, purely decorative. */
function artifactPreview(): ReactElement {
  return createElement(
    'span',
    { className: 'cwl-md-artifact-preview', 'aria-hidden': 'true' },
    createElement('span', { key: 'a', className: 'cwl-md-artifact-box' }),
    '→',
    createElement('span', { key: 'b', className: 'cwl-md-artifact-box' }),
    '→',
    createElement('span', { key: 'c', className: 'cwl-md-artifact-box' }),
  )
}

/** Close-token element: artifact links insert the thumbnail before their children. */
function listElement(frame: Frame, tag: string, attrs: ElementAttrs): ReactElement {
  const href = frame.token.type === 'link_open' ? safeHref(attrText(frame.token, 'href')) : null
  const children = href !== null && ARTIFACT_HREF.test(href) ? [artifactPreview(), ...frame.children] : frame.children
  return element(tag, attrs, children)
}

function taskItemOrElement(frame: Frame, tag: string, attrs: ElementAttrs): ReactElement {
  const task = extractTaskItem(frame.children)
  if (task === null) return listElement(frame, tag, attrs)
  return taskListItem(attrs, task)
}

function frameNode(state: RenderState, frame: Frame): ReactNode {
  const tag = tagOf(frame.token)
  const attrs = { key: `${state.prefix}-${frame.index}`, ...attrsOf(frame.token, state.onOpenPath) }
  if (tag === 'li') return taskItemOrElement(frame, tag, attrs)
  if (tag === 'ul' && frame.children.some(isTaskItem)) {
    return element('ul', { ...attrs, className: 'cwl-md-task-list' }, frame.children)
  }
  return listElement(frame, tag, attrs)
}

/** Rendering cursor: root nodes, the open-tag stack, key prefix, highlights and link handler. */
interface RenderState {
  readonly root: ReactNode[]
  readonly stack: Frame[]
  readonly prefix: string
  readonly highlights: readonly MarkdownHighlight[]
  readonly onOpenPath?: (path: string) => void
}

function appendNode(state: RenderState, node: ReactNode): void {
  const frame = state.stack[state.stack.length - 1]
  if (frame === undefined) state.root.push(node)
  else frame.children.push(node)
}

/** Inline token children are inline content: render recursively and append each to the current frame. */
function renderInline(state: RenderState, token: Token, index: number): void {
  const key = `${state.prefix}-${index}`
  const children = token.children ?? []
  for (const child of renderTokens(children, key, state.highlights, state.onOpenPath)) appendNode(state, child)
}

function pushFrame(state: RenderState, token: Token, index: number): void {
  state.stack.push({ token, index, children: [] })
}

function closeFrame(state: RenderState): void {
  const frame = state.stack.pop()
  if (frame === undefined) return
  appendNode(state, frameNode(state, frame))
}

function appendLeaf(state: RenderState, token: Token, index: number): void {
  const node = leafOf(token, `${state.prefix}-${index}`, state.highlights)
  if (node === null) return
  appendNode(state, node)
}

/** Handle one token: inline recursion, open-tag push, close-tag pop, else a leaf. */
function renderToken(state: RenderState, token: Token, index: number): void {
  if (token.type === 'inline') return renderInline(state, token, index)
  if (token.nesting === 1) return pushFrame(state, token, index)
  if (token.nesting === -1) return closeFrame(state)
  appendLeaf(state, token, index)
}

function renderTokens(
  tokens: readonly Token[],
  prefix: string,
  highlights: readonly MarkdownHighlight[],
  onOpenPath?: (path: string) => void,
): ReactNode[] {
  const state: RenderState = { root: [], stack: [], prefix, highlights, onOpenPath }
  tokens.forEach((token, index) => renderToken(state, token, index))
  return state.root
}

export interface MarkdownTextProps {
  readonly text: string
  readonly className?: string
  readonly highlights?: readonly MarkdownHighlight[]
  /** Host handler for artifact links; plain links navigate when omitted. */
  readonly onOpenPath?: (path: string) => void
}

const NO_HIGHLIGHTS: readonly MarkdownHighlight[] = []

/** Reading-view body; blocks carry source line ranges so the annotation layer can locate them. */
export function MarkdownText({ text, className, highlights = NO_HIGHLIGHTS, onOpenPath }: MarkdownTextProps): ReactElement {
  const nodes = useMemo(() => renderTokens(MARKDOWN.parse(text, {}), 'md', highlights, onOpenPath), [text, highlights, onOpenPath])
  return <div className={className === undefined ? 'cwl-md' : `cwl-md ${className}`}>{nodes}</div>
}
