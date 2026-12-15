/**
 * Document outline (reading view, left of the body): open on wide panels,
 * collapsed on narrow ones; the toggle sits left of 「阅读」 in the work-item
 * header. Entries come from the core `markdownOutline`; clicking one scrolls
 * the body to the heading with the same index.
 */
import type { ReactElement, RefObject } from 'react'
import type { OutlineEntry } from '../../protocol/index.ts'

export interface DocumentOutlineProps {
  readonly entries: readonly OutlineEntry[]
  /** Use the wider column when there is room. */
  readonly docked: boolean
  readonly docRef: RefObject<HTMLDivElement>
}

export function DocumentOutline({ entries, docked, docRef }: DocumentOutlineProps): ReactElement {
  const top = Math.min(...entries.map((entry) => entry.level))

  const headingAt = (index: number): Element | undefined =>
    docRef.current?.querySelectorAll('.cwl-md :is(h1, h2, h3, h4, h5, h6)')[index]

  const jump = (index: number): void => {
    const heading = headingAt(index)
    if (heading === undefined) return
    const scroller = heading.closest('.cwl-document-body')
    if (!(scroller instanceof HTMLElement)) return
    scroller.scrollTo({ top: scroller.scrollTop + heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 12 })
  }

  return (
    <nav className="cwl-toc" aria-label="文档目录" data-testid="document-outline" data-docked={docked || undefined}>
      <div className="cwl-toc-sticky">
        <ul className="cwl-toc-list">
          {entries.map((entry, index) => (
            <li key={entry.slug}>
              <button
                type="button"
                className="cwl-toc-item"
                style={{ paddingLeft: 8 + (entry.level - top) * 12 }}
                title={entry.text}
                onClick={() => jump(index)}
              >
                {entry.text}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </nav>
  )
}
