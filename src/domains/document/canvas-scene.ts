/**
 * 画布场景（P6）：Excalidraw 场景 JSON 的解析、规范化输出、按元素应用修改、按元素三方合并。纯函数。
 * 规则以 tests/domains/document/canvas-scene.test.mjs（模块 canvas-scene）为准。
 *
 * 「整文件锁」取消后，模型的修改是一组 ElementChange（按元素的建议），用户保存时按元素三方合并：
 * 只有同一个元素两边都改了（且改得不一样）才算冲突。
 *
 * 一、parseCanvasScene(text) → CanvasScene | null
 *  - JSON.parse 失败、顶层不是对象、type !== 'excalidraw'、elements 不是数组 → null。
 *  - 每个元素必须是对象（不是数组），id 是非空字符串，version 是 ≥ 1 的整数；否则 null。id 重复 → null。
 *  - isDeleted === true 的元素丢掉（Excalidraw 的软删除；规范化后删除 = 不在数组里），其余按原顺序、原样保留。
 *  - appState、files：缺省为 {}；存在但不是对象（或是数组）→ null。顶层其他字段丢掉。
 *
 * 二、serializeCanvasScene(scene) → string：
 *    JSON.stringify({ type: 'excalidraw', version: 2, source: 'dsh-cowork', elements, appState, files }, null, 2) + '\n'。
 *    工作项 canvas 的 text 一律是这个输出，所以「文本相同」= 场景相同。
 *
 * 三、canvasElementLabel(element) → string：element.text 是字符串时为它，否则空串。
 *
 * 四、checkElementChanges(scene, changes) → { ok: true } | { ok: false, error, elementId }：
 *    按 changes 顺序逐条检查，第一条不过的返回：
 *    1. elementId 在前面的修改里出现过 → duplicate_element；
 *    2. element 非 null 且 element.id !== elementId，或 element 与 baseVersion 都为 null → invalid_element；
 *    3. baseVersion 为 null（新增）：场景里已有这个 id → stale_element；
 *       baseVersion 非 null：场景里没有这个 id，或它的 version !== baseVersion → stale_element。
 *
 * 五、applyElementChanges(scene, changes) → { ok: true, scene } | { ok: false, error, elementId }：
 *    先 checkElementChanges，不过原样返回它的结果。然后按 changes 顺序：
 *    - 删除（element 为 null）：从数组里去掉；
 *    - 修改（baseVersion 非 null）：在原位置换成 { ...element, id: elementId, version: 当前 version + 1 }；
 *    - 新增（baseVersion 为 null）：追加到末尾，{ ...element, id: elementId, version: 1 }。
 *    appState、files 不变。不修改输入。
 *
 * 六、mergeCanvasScenes(base, ours, theirs) → { scene, conflicts }：ours = 用户这次保存，theirs = 当前版本，base = 用户开始编辑时的版本。
 *    「一边改过元素 X」= 这一边和 base 相比：X 一边有一边没有，或两边都有但 version 不同。
 *    对 base、ours、theirs 里出现过的每个 id：
 *    - ours 没改 → 取 theirs（theirs 没有就没有）；
 *    - ours 改了、theirs 没改 → 取 ours（ours 没有就没有）；
 *    - 两边都改了：两边都没有，或两边都有且结构相等（对象键顺序无关）→ 取 ours，不算冲突；
 *      否则冲突，取 ours：两边都有时 version 改为 max(ours.version, theirs.version) + 1，其余情况取 ours 原样（ours 没有就没有）。
 *    结果顺序：先按 theirs 的顺序列出结果里有的元素，再按 ours 的顺序列出其余结果里有的元素。
 *    conflicts：冲突元素 id，按字符串升序。appState 取 ours；files = { ...theirs.files, ...ours.files }。
 */
import type { CanvasElement, ElementChange, JsonValue } from '../../protocol/index.js'

export interface CanvasScene {
  readonly elements: readonly CanvasElement[]
  readonly appState: { readonly [key: string]: JsonValue }
  readonly files: { readonly [key: string]: JsonValue }
}

const ELEMENT_CHANGE_ERRORS = ['duplicate_element', 'invalid_element', 'stale_element'] as const
export type ElementChangeError = (typeof ELEMENT_CHANGE_ERRORS)[number]

export type ElementChangeCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: ElementChangeError; readonly elementId: string }

export type ElementChangeApply =
  | { readonly ok: true; readonly scene: CanvasScene }
  | { readonly ok: false; readonly error: ElementChangeError; readonly elementId: string }

export interface CanvasMerge {
  readonly scene: CanvasScene
  readonly conflicts: readonly string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null) return true
  const kind = typeof value
  if (kind === 'string' || kind === 'boolean') return true
  if (kind === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(isJsonValue)
  // 其余非对象的值（function / symbol / bigint / undefined）不是 JSON 值。
  return isRecord(value) && Object.values(value).every(isJsonValue)
}

function toJsonObject(value: unknown): { readonly [key: string]: JsonValue } | null {
  if (!isRecord(value)) return null
  const result: { [key: string]: JsonValue } = {}
  for (const [key, field] of Object.entries(value)) {
    if (!isJsonValue(field)) return null
    result[key] = field
  }
  return result
}

function toCanvasElement(value: Record<string, unknown>): CanvasElement | null {
  const id = value['id']
  const version = value['version']
  if (typeof id !== 'string' || id === '') return null
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return null
  const fields: { [key: string]: JsonValue } = {}
  for (const [key, field] of Object.entries(value)) {
    if (!isJsonValue(field)) return null
    fields[key] = field
  }
  return { ...fields, id, version }
}

function byId(elements: readonly CanvasElement[]): Map<string, CanvasElement> {
  const map = new Map<string, CanvasElement>()
  for (const element of elements) map.set(element.id, element)
  return map
}

/** 改了没有：这一边和 base 相比，元素在不在或 version 是否不同。 */
function changedFromBase(
  side: ReadonlyMap<string, CanvasElement>,
  base: ReadonlyMap<string, CanvasElement>,
  id: string,
): boolean {
  const current = side.get(id)
  const original = base.get(id)
  if (current === undefined || original === undefined) {
    return (current === undefined) !== (original === undefined)
  }
  return current.version !== original.version
}

/** JSON 结构相等，对象键顺序无关。 */
function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false
    return left.every((value, index) => sameJson(value, right[index]))
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left)
    if (leftKeys.length !== Object.keys(right).length) return false
    return leftKeys.every((key) => Object.hasOwn(right, key) && sameJson(left[key], right[key]))
  }
  return false
}

function parseSceneElements(rawElements: readonly unknown[]): CanvasElement[] | null {
  const elements: CanvasElement[] = []
  const seen = new Set<string>()
  for (const raw of rawElements) {
    if (!isRecord(raw)) return null
    const element = toCanvasElement(raw)
    if (element === null) return null
    if (seen.has(element.id)) return null
    seen.add(element.id)
    if (raw['isDeleted'] === true) continue
    elements.push(element)
  }
  return elements
}

function readJsonObjectField(record: Record<string, unknown>, key: string): { readonly [key: string]: JsonValue } | null {
  const raw = record[key]
  return raw === undefined ? {} : toJsonObject(raw)
}

export function parseCanvasScene(text: string): CanvasScene | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  if (parsed['type'] !== 'excalidraw') return null
  const rawElements = parsed['elements']
  if (!Array.isArray(rawElements)) return null
  const elements = parseSceneElements(rawElements)
  if (elements === null) return null
  const appState = readJsonObjectField(parsed, 'appState')
  if (appState === null) return null
  const files = readJsonObjectField(parsed, 'files')
  if (files === null) return null
  return { elements, appState, files }
}

export function serializeCanvasScene(scene: CanvasScene): string {
  return `${JSON.stringify(
    {
      type: 'excalidraw',
      version: 2,
      source: 'dsh-cowork',
      elements: scene.elements,
      appState: scene.appState,
      files: scene.files,
    },
    null,
    2,
  )}\n`
}

export function canvasElementLabel(element: CanvasElement): string {
  const text = element['text']
  return typeof text === 'string' ? text : ''
}

function changeError(
  change: ElementChange,
  current: ReadonlyMap<string, CanvasElement>,
): { readonly ok: false; readonly error: 'invalid_element' | 'stale_element'; readonly elementId: string } | null {
  if (change.element !== null && change.element.id !== change.elementId) {
    return { ok: false, error: 'invalid_element', elementId: change.elementId }
  }
  if (change.element === null && change.baseVersion === null) {
    return { ok: false, error: 'invalid_element', elementId: change.elementId }
  }
  const existing = current.get(change.elementId)
  if (change.baseVersion === null) {
    if (existing !== undefined) return { ok: false, error: 'stale_element', elementId: change.elementId }
  } else if (existing === undefined || existing.version !== change.baseVersion) {
    return { ok: false, error: 'stale_element', elementId: change.elementId }
  }
  return null
}

export function checkElementChanges(scene: CanvasScene, changes: readonly ElementChange[]): ElementChangeCheck {
  const current = byId(scene.elements)
  const seen = new Set<string>()
  for (const change of changes) {
    if (seen.has(change.elementId)) {
      return { ok: false, error: 'duplicate_element', elementId: change.elementId }
    }
    seen.add(change.elementId)
    const error = changeError(change, current)
    if (error !== null) return error
  }
  return { ok: true }
}

export function applyElementChanges(scene: CanvasScene, changes: readonly ElementChange[]): ElementChangeApply {
  const check = checkElementChanges(scene, changes)
  if (!check.ok) return check
  const elements = [...scene.elements]
  for (const change of changes) {
    if (change.element === null) {
      const index = elements.findIndex((element) => element.id === change.elementId)
      if (index >= 0) elements.splice(index, 1)
      continue
    }
    if (change.baseVersion === null) {
      elements.push({ ...change.element, id: change.elementId, version: 1 })
      continue
    }
    const index = elements.findIndex((element) => element.id === change.elementId)
    if (index >= 0) {
      elements[index] = { ...change.element, id: change.elementId, version: elements[index].version + 1 }
    }
  }
  return { ok: true, scene: { elements, appState: scene.appState, files: scene.files } }
}

interface MergedElement {
  readonly element: CanvasElement | null
  readonly conflict: boolean
}

function resolveMergedElement(
  id: string,
  baseById: ReadonlyMap<string, CanvasElement>,
  oursById: ReadonlyMap<string, CanvasElement>,
  theirsById: ReadonlyMap<string, CanvasElement>,
): MergedElement {
  const oursChanged = changedFromBase(oursById, baseById, id)
  const theirsChanged = changedFromBase(theirsById, baseById, id)
  if (!oursChanged) return { element: theirsById.get(id) ?? null, conflict: false }
  if (!theirsChanged) return { element: oursById.get(id) ?? null, conflict: false }
  const oursElement = oursById.get(id)
  const theirsElement = theirsById.get(id)
  if (oursElement === undefined && theirsElement === undefined) return { element: null, conflict: false }
  if (oursElement !== undefined && theirsElement !== undefined) {
    if (sameJson(oursElement, theirsElement)) return { element: oursElement, conflict: false }
    return {
      element: { ...oursElement, version: Math.max(oursElement.version, theirsElement.version) + 1 },
      conflict: true,
    }
  }
  return { element: oursElement ?? null, conflict: true }
}

function emitMergedElements(
  merged: ReadonlyMap<string, CanvasElement>,
  theirsElements: readonly CanvasElement[],
  oursElements: readonly CanvasElement[],
): CanvasElement[] {
  const elements: CanvasElement[] = []
  const emitted = new Set<string>()
  for (const element of [...theirsElements, ...oursElements]) {
    const result = merged.get(element.id)
    if (result !== undefined && !emitted.has(element.id)) {
      elements.push(result)
      emitted.add(element.id)
    }
  }
  return elements
}

export function mergeCanvasScenes(base: CanvasScene, ours: CanvasScene, theirs: CanvasScene): CanvasMerge {
  const baseById = byId(base.elements)
  const oursById = byId(ours.elements)
  const theirsById = byId(theirs.elements)
  const merged = new Map<string, CanvasElement>()
  const conflicts: string[] = []
  const ids = new Set<string>([...baseById.keys(), ...oursById.keys(), ...theirsById.keys()])

  for (const id of ids) {
    const resolved = resolveMergedElement(id, baseById, oursById, theirsById)
    if (resolved.element !== null) merged.set(id, resolved.element)
    if (resolved.conflict) conflicts.push(id)
  }

  return {
    scene: {
      elements: emitMergedElements(merged, theirs.elements, ours.elements),
      appState: ours.appState,
      files: { ...theirs.files, ...ours.files },
    },
    conflicts: conflicts.sort(),
  }
}
