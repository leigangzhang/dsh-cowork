/**
 * 文档查看器的状态行：实时/已保存版本、编辑态待处理建议数、阅读态栏宽提示。
 */
import type { ReactElement } from 'react'
import { RAIL_BELOW } from './annotation-layer.tsx'
import type {
  DocumentMode,
  DocumentTabCounts,
  DocumentTabFlags,
  DocumentTabSettings,
  DocumentTabState,
} from './document-tab-model.ts'

function FooterLive({ revision, editDoc }: {
  readonly revision: number
  readonly editDoc: boolean
}): ReactElement {
  return (
    <span className="cwl-document-live">
      <span className="cwl-wil-live" aria-hidden="true" />
      {editDoc ? (
        <span>已保存 · <span data-testid="document-revision">r{revision}</span> · 实时</span>
      ) : (
        <span>实时 · <span data-testid="document-revision">r{revision}</span></span>
      )}
    </span>
  )
}

function PendingNote({ editDoc, count }: {
  readonly editDoc: boolean
  readonly count: number
}): ReactElement | null {
  if (!editDoc || count === 0) return null
  return <span>主题建议修改 {count} 处待处理</span>
}

function FooterHint({ mode }: { readonly mode: DocumentMode }): ReactElement | null {
  if (mode !== 'read') return null
  // 阈值和批注层共用 RAIL_BELOW，文案不再描述不存在的底部抽屉。
  return <span className="cwl-document-foot-hint">栏宽 &lt; {RAIL_BELOW} 时批注收成右侧标记轨</span>
}

export function DocumentFooter({ settings, state, counts, flags }: {
  readonly settings: DocumentTabSettings
  readonly state: DocumentTabState
  readonly counts: DocumentTabCounts
  readonly flags: DocumentTabFlags
}): ReactElement {
  const className = flags.editDoc ? 'cwl-document-foot cwl-document-foot-edit' : 'cwl-document-foot'
  return (
    <footer className={className}>
      <FooterLive revision={settings.view.item.revision} editDoc={flags.editDoc} />
      <PendingNote editDoc={flags.editDoc} count={counts.pendingSuggestions} />
      <FooterHint mode={state.mode} />
    </footer>
  )
}
