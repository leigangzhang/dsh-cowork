/**
 * The four document stylesheets mount once per screen under their own data
 * keys, each is a no-op without a document, and ensureDocumentStyles mounts
 * all four in dependency order.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const { ensureAnnotationStyles } = await import('../../../src/client/document/annotation-styles.ts')
const { ensureBlockEditorStyles } = await import('../../../src/client/document/block-editor-styles.ts')
const { ensureDocumentListStyles } = await import('../../../src/client/document/document-list-styles.ts')
const { ensureDocumentShellStyles } = await import('../../../src/client/document/document-shell-styles.ts')
const { ensureDocumentStyles } = await import('../../../src/client/document/styles.ts')

function fakeDocument() {
  const children = []
  const selectors = []
  const document = {
    children,
    selectors,
    createElement(tagName) {
      assert.equal(tagName, 'style')
      return { tagName, dataset: {}, textContent: '' }
    },
    querySelector(selector) {
      selectors.push(selector)
      const match = /data-cwl-css="([^"]+)"/.exec(selector)
      return children.find((node) => match !== null && node.dataset.cwlCss === match[1]) ?? null
    },
    head: {
      appendChild(node) {
        children.push(node)
        return node
      },
    },
  }
  return document
}

const SHEETS = [
  { name: 'document', ensure: ensureDocumentShellStyles, marker: '.cwl-document' },
  { name: 'document-list', ensure: ensureDocumentListStyles, marker: '.cwl-wil' },
  { name: 'annotation', ensure: ensureAnnotationStyles, marker: '.cwl-anno' },
  { name: 'block-editor', ensure: ensureBlockEditorStyles, marker: '.cwl-block-editor' },
]

test('each document sheet mounts once per key and is a no-op without a document', () => {
  for (const sheet of SHEETS) {
    assert.equal(globalThis.document, undefined)
    assert.doesNotThrow(() => sheet.ensure())
  }
  assert.doesNotThrow(() => ensureDocumentStyles())
  for (const sheet of SHEETS) {
    const document = fakeDocument()
    globalThis.document = document
    try {
      sheet.ensure()
      sheet.ensure()
      assert.equal(document.children.length, 1, `${sheet.name} mounts one tag`)
      const [tag] = document.children
      assert.equal(tag.dataset.cwlCss, sheet.name)
      assert.ok(tag.textContent.includes(sheet.marker), `${sheet.name} mounts its stylesheet text`)
      assert.equal(document.selectors.length, 2)
      assert.ok(document.selectors.every((selector) => selector.includes(`data-cwl-css="${sheet.name}"`)))
    } finally {
      delete globalThis.document
    }
  }
})

test('ensureDocumentStyles mounts all four sheets in dependency order, once', () => {
  const document = fakeDocument()
  globalThis.document = document
  try {
    ensureDocumentStyles()
    ensureDocumentStyles()
    assert.deepEqual(document.children.map((node) => node.dataset.cwlCss), [
      'document',
      'document-list',
      'annotation',
      'block-editor',
    ])
    assert.ok(document.children[0].textContent.includes('--cwl-selected'))
    assert.ok(document.children[0].textContent.includes('prefers-reduced-motion') === false)
    assert.ok(document.children[2].textContent.includes('.cwl-att-pick'))
    assert.ok(document.children[2].textContent.includes('prefers-reduced-motion'))
    assert.equal(document.selectors.length, 8)
  } finally {
    delete globalThis.document
  }
})

test('document list shared classes are scoped to .cwl-wil so activity keeps its base look', () => {
  const document = fakeDocument()
  globalThis.document = document
  let css = ''
  try {
    ensureDocumentListStyles()
    css = document.children[0].textContent
  } finally {
    delete globalThis.document
  }
  const shared = ['cwl-wil-done', 'cwl-wil-none', 'cwl-wil-foot', 'cwl-wil-done-text', 'cwl-wil-done-chevron']
  for (const name of shared) {
    const selectors = css.split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('.') && line.includes(`.${name}`))
    assert.ok(selectors.length > 0, `${name} has rules`)
    for (const selector of selectors) {
      // Every selector touching a shared class starts with the document list root.
      assert.ok(selector.startsWith('.cwl-wil .'), selector)
    }
  }
})
