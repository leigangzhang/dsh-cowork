/**
 * diagram / canvas 文档的占位：本阶段只提供 markdown 的阅读/编辑/源码，
 * 图表与画布的查看器属于后续阶段。
 */
import type { ReactElement } from 'react'
import { BackButton } from './document-tab-header.tsx'
import type { DocumentTabSettings } from './document-tab-model.ts'

export function UnsupportedDocument({ settings }: { readonly settings: DocumentTabSettings }): ReactElement {
  return (
    <section className="cwl-document" data-testid="document-tab" data-mode={settings.view.item.kind}>
      <header className="cwl-document-head">
        <div className="cwl-wi-edit-head-left">
          {settings.onBack === null ? null : <BackButton onBack={settings.onBack} testId="document-back" />}
          <h1 className="cwl-wi-edit-title">{settings.view.item.title}</h1>
          <span className="cwl-document-path" data-testid="document-path">{settings.view.item.path}</span>
        </div>
      </header>
      <p className="cwl-document-unsupported" data-testid="document-unsupported">
        此类型文档将在后续阶段提供查看与编辑。
      </p>
    </section>
  )
}
