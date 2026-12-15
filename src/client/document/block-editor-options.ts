/**
 * The block editor's Markdown toolbar metadata, kept out of the TSX so the
 * format list and heading labels stay testable in the unit lane.
 *
 * Only formats Markdown can express are listed. `heading` is a level selector
 * with its own menu, so it is excluded here and handled by `HEADING_LABELS`.
 */
import type { MarkdownFormat } from './block-edit.ts'

/** One toolbar button: a format, its accessible label, and either text or an icon path. */
export interface FormatItem {
  readonly format: Exclude<MarkdownFormat, 'heading'>
  readonly label: string
  /** Inline text content; omitted when the button renders an icon path. */
  readonly text?: string
  /** SVG path data for the icon; omitted for text buttons. */
  readonly iconPath?: string
  readonly className?: string
}

/** Toolbar groups: inline, block, insert. Order is part of the DOM contract. */
export const FORMAT_GROUPS: ReadonlyArray<readonly FormatItem[]> = [
  [
    { format: 'bold', label: '粗体', text: 'B', className: 'cwl-be-tb-bold' },
    { format: 'italic', label: '斜体', text: 'I', className: 'cwl-be-tb-italic' },
    { format: 'strike', label: '删除线', text: 'S', className: 'cwl-be-tb-strike' },
    { format: 'code', label: '行内代码', text: '{ }', className: 'cwl-be-tb-mono' },
    { format: 'link', label: '链接', iconPath: 'M10 14a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-1 1M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l1-1' },
  ],
  [
    { format: 'bullet', label: '无序列表', iconPath: 'M9 6h11M9 12h11M9 18h11M4 6h.5M4 12h.5M4 18h.5' },
    { format: 'ordered', label: '有序列表', text: '1.' },
    { format: 'task', label: '任务清单', iconPath: 'M4 4h16v16H4zM8 12l3 3 5-6' },
    { format: 'quote', label: '引用', text: '❝' },
  ],
  [
    { format: 'image', label: '图片', iconPath: 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15 9h.5' },
    { format: 'codeblock', label: '代码块', iconPath: 'M8 7l-5 5 5 5M16 7l5 5-5 5' },
    { format: 'table', label: '表格', iconPath: 'M4 5h16v14H4zM4 10h16M10 5v14' },
    { format: 'divider', label: '分隔线', iconPath: 'M4 12h16' },
  ],
]

/** Heading level labels, indexed by the heading level (0 = body text). */
export const HEADING_LABELS = ['正文', '标题 1', '标题 2', '标题 3'] as const

/** The selector label for a heading level; out-of-range levels fall back to a numbered title. */
export function headingLabel(level: number): string {
  return HEADING_LABELS[level] ?? `标题 ${level}`
}
