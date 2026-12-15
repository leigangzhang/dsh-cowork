/**
 * 文档查看器的正文：阅读（批注层）、源码（逐行）与编辑（块内编辑），
 * 以及窄栏编辑/源码时正文旁的批注列。
 */
import type { ReactElement } from 'react'
import { AnnotatedDocument } from './annotation-layer.tsx'
import { EditableDocument } from './editable-document.tsx'
import { ThreadDrawer } from './thread-drawer.tsx'
import {
  drawerShown,
  sourceLineText,
  sourceLines,
  type DocumentTabFlags,
  type DocumentTabSettings,
  type DocumentTabState,
} from './document-tab-model.ts'

function SourceView({ text }: { readonly text: string }): ReactElement {
  const lines = sourceLines(text)
  return (
    <ol className="cwl-document-source" data-testid="document-source">
      {lines.map((line, index) => (
        <li key={index} className="cwl-document-source-line">
          <span className="cwl-document-source-no" aria-hidden="true">{index + 1}</span>
          <code>{sourceLineText(line)}</code>
        </li>
      ))}
    </ol>
  )
}

function ReadBody({ settings, state }: {
  readonly settings: DocumentTabSettings
  readonly state: DocumentTabState
}): ReactElement {
  return (
    <AnnotatedDocument
      view={settings.view}
      actions={settings.actions}
      utcOffsetMinutes={settings.utcOffsetMinutes}
      onOpenPath={settings.onOpenPath}
      showThreads={state.showThreads}
      onShowThreads={state.onShowThreads}
      outlineSlot={state.outlineSlot}
    />
  )
}

function EditBody({ settings, state }: {
  readonly settings: DocumentTabSettings
  readonly state: DocumentTabState
}): ReactElement {
  return (
    <EditableDocument
      view={settings.view}
      actions={settings.actions}
      utcOffsetMinutes={settings.utcOffsetMinutes}
      showThreads={state.showThreads}
      topicName={settings.topicName}
      onOpenPath={settings.onOpenPath}
      onReload={settings.onReload}
    />
  )
}

function BodyContent({ settings, state }: {
  readonly settings: DocumentTabSettings
  readonly state: DocumentTabState
}): ReactElement {
  if (state.mode === 'read') return <ReadBody settings={settings} state={state} />
  if (state.mode === 'source') return <SourceView text={settings.view.item.text} />
  return <EditBody settings={settings} state={state} />
}

export function DocumentBody({ settings, state, flags }: {
  readonly settings: DocumentTabSettings
  readonly state: DocumentTabState
  readonly flags: DocumentTabFlags
}): ReactElement {
  const bodyClass = flags.editDoc ? 'cwl-document-body cwl-document-body-edit' : 'cwl-document-body'
  return (
    <div className="cwl-document-split">
      <div className={bodyClass} data-testid="document-body">
        <BodyContent settings={settings} state={state} />
      </div>
      {drawerShown(flags, state.drawerOpen) ? (
        <ThreadDrawer view={settings.view} actions={settings.actions} utcOffsetMinutes={settings.utcOffsetMinutes} />
      ) : null}
    </div>
  )
}

/** 确认/操作失败的中文错误条；没有错误时不渲染。 */
export function DocumentError({ error }: { readonly error: string | null }): ReactElement | null {
  if (error === null) return null
  return <p className="cwl-document-error" role="alert" data-testid="document-error">{error}</p>
}
