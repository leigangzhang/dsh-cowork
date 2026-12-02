/** Helpers and fixture constants shared by the work-item journey modules. */
import assert from 'node:assert/strict'
import { BROWSER_ARTIFACT, BROWSER_SPEC_PATH } from '../fixtures.mjs'
import { openWorkItemTab } from './shared.mjs'

export const GHOST_OWNER = 'session-browser-missing'

export const CONFIRMED_ARTIFACT = 'artifact-browser-confirmed'
/** A second unresolved item used to prove the server search narrows the list. */
export const OTHER_ARTIFACT = 'artifact-browser-other'

/** Injected rows, keyed by the projection the scenario is exercising. */
export const INJECTED_LIST_ROWS = {
  confirmed: (base) => ({
    ...base,
    artifactId: CONFIRMED_ARTIFACT,
    title: '已完成的浏览器交付物',
    status: 'confirmed',
    activeDispatch: null,
  }),
  other: (base) => ({
    ...base,
    artifactId: OTHER_ARTIFACT,
    title: '其他交付物',
    status: 'needs-feedback',
    activeDispatch: null,
    commentCount: 0,
  }),
}

export const FRONTMATTER_MARKDOWN = [
  '---',
  'status: proposed',
  'owner: 工作项页设计',
  '---',
  '# 元数据文档',
  '',
  '正文。',
].join('\n')

export const TABLE_COMMENT = {
  version: 1,
  eventId: 'comment-event-browser-table',
  artifactId: BROWSER_ARTIFACT,
  commentId: 'comment-browser-table',
  threadId: 'comment-browser-table',
  type: 'create',
  author: 'user',
  body: '表格批注',
  anchor: {
    kind: 'line-range',
    path: BROWSER_SPEC_PATH,
    startLine: 14,
    endLine: 14,
    quote: '| 1 | 2 | 3 |',
  },
  createdAt: '2026-01-01T00:00:00.000Z',
}

export const REBOUND_PATH = 'docs/rebound.md'
export const REBOUND_SPEC = '# 已重新绑定\n\n新文件内容。'

/** Whether one list request carries the server-side `q` filter. */
export function listRequestIsFiltered(route) {
  return new URL(route.request().url()).searchParams.get('q') !== null
}

/** The row one injected list read appends, or null when it appends none. */
export function injectedRowFor(kind, base, filtered) {
  if (filtered || base === undefined) return null
  const build = INJECTED_LIST_ROWS[kind]
  return build === undefined ? null : build(base)
}

/**
 * Append the row the current projection injects to one list response.
 *
 * A server-filtered read keeps the server's result: injecting rows into a `q`
 * response would fake the search the assertion is supposed to prove.
 */
export async function injectListRows(route, kindOf) {
  const response = await route.fetch()
  const body = await response.json()
  const row = injectedRowFor(kindOf(), body.items[0], listRequestIsFiltered(route))
  if (row !== null) body.items = [...body.items, row]
  await route.fulfill({ response, json: body })
}

/** Whether the rail grip settled on its default width inside the container clamp. */
export function railWidthSettledInContainer() {
  const probe = railWidthProbe()
  if (probe === null) return false
  const upperBound = Math.max(280, Math.min(560, probe.containerWidth - 360))
  return probe.containerWidth > 900 && probe.width === 336 && probe.width <= upperBound

  /** The grip width and the rail container width, or null before they mount. */
  function railWidthProbe() {
    const railElement = document.querySelector('[data-testid="cwi-rail"]')
    const gripElement = document.querySelector('[data-testid="cwi-rail-grip"]')
    if (railElement === null || gripElement === null) return null
    const parent = railElement.parentElement
    if (parent === null) return null
    return { containerWidth: parent.clientWidth, width: Number(gripElement.getAttribute('aria-valuenow')) }
  }
}

/** Dispatch a context-menu event on the current selection; false when unavailable. */
export function dispatchContextMenuOnSelection() {
  const target = selectedElement()
  if (target === null) return false
  target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
  return true

  /** The element that owns the selection start, or null. */
  function selectedElement() {
    const selection = window.getSelection()
    if (selection === null || selection.rangeCount === 0) return null
    const start = selection.getRangeAt(0).startContainer
    return start.nodeType === Node.TEXT_NODE ? start.parentElement : start
  }
}

/** Close the viewer and reopen the work-item rail for the next mocked type. */
export async function closeViewerAndReopenList(page) {
  await page.getByTestId('cwi-back').click()
  await page.getByTestId('cwi-viewer').waitFor({ state: 'detached' })
  await openWorkItemTab(page)
}

/** Switch the viewer to its numbered source and assert the visible text. */
export async function assertSourceText(page, pattern) {
  await page.getByTestId('cwi-mode').click()
  await page.locator('[data-testid="cwi-line"][data-line="1"]').waitFor()
  assert.match(await page.getByTestId('cwi-lines').innerText(), pattern)
}

/** Enter the text editor and leave it without changing the draft. */
export async function toggleTextEditing(page) {
  await page.getByTestId('cwi-edit').click()
  await page.getByTestId('cwi-editor').waitFor({ timeout: 10_000 })
  await page.getByTestId('cwi-edit').click()
}

/** One mocked file response for the Markdown scenario. */
export function markdownFile(content) {
  return {
    ok: true,
    artifactId: BROWSER_ARTIFACT,
    path: BROWSER_SPEC_PATH,
    mediaType: 'text/markdown',
    content,
    size: Buffer.byteLength(content, 'utf8'),
    sha256: '',
    revision: 1,
    fsVersion: 'fixture-markdown',
  }
}

/** The rich Markdown fixture; all three table rows stay on lines 14–16. */
export function richMarkdown(imageBase) {
  return [
    '# 富文本标题',
    '',
    '正文含 **粗体**、*斜体*、~~删除~~、`行内代码`、[外链](https://example.com/spec) 与 [相对](./docs/x.md)。',
    '',
    '- [x] 已完成任务',
    '- [ ] 未完成任务',
    '',
    '> 引用段落',
    '',
    '```ts',
    'const a = 1',
    '```',
    '',
    '| 左 | 中 | 右 |',
    '|:--|:-:|--:|',
    '| 1 | 2 | 3 |',
    '',
    '3. 三',
    '4. 四',
    '',
    `![成功的图片](${imageBase}/pixel.png)`,
    '![有说明的图片](https://127.0.0.1:9/a.png)',
    '![](https://127.0.0.1:9/b.png)',
    '',
    '![坏图](data:image/png;base64,AAAA)',
    '',
    '<img src=x onerror=alert(1)> 按字面显示',
    '',
    ...Array.from({ length: 40 }, (_, index) => `填充段落 ${index}。`).flatMap(line => [line, '']),
    '滚动锚点段落。',
    '',
    ...Array.from({ length: 20 }, (_, index) => `尾部段落 ${index}。`).flatMap(line => [line, '']),
    '---',
  ].join('\n')
}

/** One comments-route row; the paging scenario owns its own page. */
export function commentEvent({ eventId, threadId = eventId, body = '批注', line = null }) {
  return {
    version: 1,
    eventId,
    artifactId: BROWSER_ARTIFACT,
    commentId: threadId,
    threadId,
    type: 'create',
    author: 'user',
    body,
    ...(line === null
      ? {}
      : { anchor: { kind: 'line-range', path: BROWSER_SPEC_PATH, startLine: line, endLine: line, quote: '' } }),
    createdAt: '2026-11-20T00:00:00.000Z',
  }
}

/** The mocked comment rows one `before` cursor returns. */
export function pagedComments(before) {
  if (before === null) {
    return [
      commentEvent({ eventId: 'event-a', threadId: 'thread-a', line: 1 }),
      commentEvent({ eventId: 'event-b', threadId: 'thread-b', line: 4 }),
    ]
  }
  if (before === 'event-a') {
    return [
      commentEvent({ eventId: 'event-old', threadId: 'thread-old', line: 2 }),
      commentEvent({ eventId: 'event-a', threadId: 'thread-a', line: 1 }),
    ]
  }
  return []
}
