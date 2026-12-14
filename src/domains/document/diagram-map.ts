/**
 * 图表源码映射（P6）：Mermaid 源码行 ↔ Pele SVG 元素 id 的双向定位。纯函数，不依赖 Pele。
 * 规则以 tests/domains/document/diagram-map.test.mjs（模块 diagram-map）为准。
 *
 * 探针（2026-12-06，pele 1.13.0，dsh-cowork 同版本）：Pele 的 SVG 不带行号，只带 data-id：
 * - 流程图节点 `<g class="pele-node …" data-id="<节点 id>">`，分组 `pele-cluster` data-id = subgraph id；
 * - 连线 `pele-edge` data-id = `L_<起点>_<终点>_<序号>`；同一对节点的序号不连续（实测 0、2、3），不能当「第几条」；
 * - 时序图参与者 data-id = 参与者 id（不是别名）；消息 data-id = `i<语句序号>`（注释、loop 也占号），不映射。
 * 所以行号映射由本模块从源码算；连线按「起点 → 终点」整对映射。
 *
 * 记号：ID = 一个或多个 Unicode 字母、数字或下划线（正则 /[\p{L}\p{N}_]+/u）。行号从 1 开始。
 *
 * 一、diagramSourceMap(source) → DiagramSourceMap
 *  1. 按 '\n' 切行，每行去掉行尾 '\r'。去首尾空白后为空、或以 '%%' 开头的行跳过。
 *     第一条不跳过的行是头：以 'flowchart' 或 'graph' 开头（后接空白、';' 或行尾）→ type 'flowchart'；
 *     是 'sequenceDiagram' → 'sequence'；其他（或全是空行）→ { type: 'unsupported', elements: [] }。
 *  2. flowchart：头行里第一个 ';' 之后的部分和后面各行都是语句来源。每行按 ';' 切成语句（不在 [] () {} 或双引号里的 ';'），
 *     去首尾空白，空的跳过。语句按下列规则处理，不认识或解析不完的整条语句跳过（不产生、也不更新任何元素）：
 *     a. 以 classDef / class / style / linkStyle / click / direction / accTitle / accDescr 开头且其后是空白、':' 或行尾 → 跳过。
 *     b. 'end' → 关闭最近一个未关闭的 subgraph，把本行记为它的结束行；没有未关闭的就忽略。
 *     c. 'subgraph <ID>'、'subgraph <ID>[<标签>]'、'subgraph <ID> [<标签>]' → 分组（cluster）；标签规则同节点；
 *        subgraph 后面不是这三种形式（例如带空格的标题）→ 跳过，但仍压栈（让后面的 'end' 配对）。
 *     d. 其他是一条链：节点组 (连线 节点组)+，或者单独一个节点组。
 *        - 节点引用 = ID，后面紧跟（中间不能有空白）可选的形状：按顺序试下列定界符，第一组左右都对上的生效：
 *          '(((' ')))'、'((' '))'、'([' '])'、'[[' ']]'、'[(' ')]'、'{{' '}}'、'[/' '/]'、'[\' '\]'、'[/' '\]'、'[\' '/]'、
 *          '[' ']'、'(' ')'、'{' '}'、'>' ']'。标签 = 定界符之间的文字去首尾空白；整段被一对双引号包住时去掉引号、再去首尾空白。
 *          形状后可再跟 ':::<类名>'，忽略。
 *        - 节点组 = 节点引用用 '&' 连起来（'&' 两侧可有空白）。
 *        - 连线（两侧可有空白）是下列之一，先试带文字的形式、再试箭头：
 *          · 箭头 /<?(?:-{2,}>?|={2,}>?|-\.+->?)/（'-->'、'---'、'-.->'、'-.-'、'==>'、'==='、'<-->' 和更长的变体），
 *            后面可跟 '|<文字>|' 作为连线文字（去首尾空白）；
 *          · 带文字的 '-- <文字> -->'、'== <文字> ==>'、'-. <文字> .->'（文字两侧至少一个空白，文字去首尾空白）。
 *          'x'、'o' 结尾的箭头（'--x'、'--o'）不支持，按解析不完处理。
 *        - 一条连线连接左右两个节点组的每一对（左 × 右），每一对是一条从左到右的边。
 *  3. 元素（DiagramElement）：
 *     - node：每个出现过的节点 id 一个。lines = 出现过它的全部行（升序、去重）。defineLine = 第一次带形状出现的行，
 *       从没带形状就取第一次出现的行。label = defineLine 上那次带形状的标签，没有就等于 id。
 *     - cluster：每个 subgraph id 一个。defineLine = subgraph 那行；lines = subgraph 行、配对的 end 行、
 *       以及这个 id 在链里当节点出现的行（升序、去重）。label = subgraph 的标签，没有就等于 id。
 *       同一个 id 既是 subgraph 又在链里当节点 → 只出一个 cluster 元素，不另出 node。
 *     - edge：每个有序的（起点, 终点）一对一个，elementId = `L_<起点>_<终点>`（与 Pele 去掉末尾 `_<序号>` 后相同）。
 *       defineLine = 第一次出现的行；lines = 这一对出现过的全部行；label = 第一条带文字的连线的文字，没有为空串。
 *     - elements 顺序：按第一次被遇到的先后（逐行、行内从左到右；一条链里先左节点组、再右节点组、再这条边）。
 *       cluster 的位置是 subgraph 语句或它第一次当节点出现时，取更早者。
 *  4. sequence：每行一条语句（不切 ';'），去首尾空白：
 *     - 'participant <ID>'、'actor <ID>'，可接 ' as <别名>'，可带前缀 'create ' → participant；label = 别名（去首尾空白），没有为 id。
 *     - 消息 '<ID><箭头>[+|-]<ID>:<文字>'，箭头之一：'<<-->>'、'<<->>'、'-->>'、'->>'、'-->'、'->'、'--x'、'-x'、'--)'、'-)'
 *       （箭头两侧可有空白）。两端参与者各把本行加进 lines；没声明过的参与者在第一次出现时隐式创建（label = id）。
 *     - 其他语句（Note、loop、alt、else、end、activate、autonumber……）跳过。
 *     participant：defineLine = 声明行（隐式创建的取第一次出现的行；后面再声明不改 defineLine 和顺序，但会把别名设为 label、
 *     把声明行加进 lines）；lines 升序去重。顺序按第一次遇到。
 *
 * 二、elementsAtLine(map, line) → string[]：lines 包含该行的元素 id，按 map.elements 的顺序。
 *
 * 三、resolveDiagramElement(map, svgId) → DiagramElement | null：先找 elementId 完全相等的元素；
 *    没有且 svgId 匹配 /^(L_.+)_\d+$/ → 找 elementId 等于捕获组的 edge 元素；都没有为 null。
 *
 * 四、elementDefinitionRange(source, map, elementId) → { start, end } | null：元素 defineLine 那一行去掉首尾空白后的
 *    范围（UTF-16 下标，end 不含；行尾 '\r' 不算）。元素不存在为 null。工作项用它给图上点出的批注生成文字锚点。
 */
const DIAGRAM_TYPES = ['flowchart', 'sequence', 'unsupported'] as const
export type DiagramType = (typeof DIAGRAM_TYPES)[number]

const DIAGRAM_ELEMENT_KINDS = ['node', 'cluster', 'edge', 'participant'] as const
export type DiagramElementKind = (typeof DIAGRAM_ELEMENT_KINDS)[number]

export interface DiagramElement {
  readonly elementId: string
  readonly kind: DiagramElementKind
  readonly label: string
  readonly defineLine: number
  /** 升序、去重；包含 defineLine。 */
  readonly lines: readonly number[]
}

export interface DiagramSourceMap {
  readonly type: DiagramType
  readonly elements: readonly DiagramElement[]
}

/** ID 记号：Unicode 字母、数字、下划线。 */
const ID_TOKEN = /[\p{L}\p{N}_]+/uy

/** 节点形状定界符，按规则里的顺序逐个尝试，第一组左右都对上的生效。 */
const SHAPE_DELIMITERS: readonly (readonly [string, string])[] = [
  ['(((', ')))'],
  ['((', '))'],
  ['([', '])'],
  ['[[', ']]'],
  ['[(', ')]'],
  ['{{', '}}'],
  ['[/', '/]'],
  ['[\\', '\\]'],
  ['[/', '\\]'],
  ['[\\', '/]'],
  ['[', ']'],
  ['(', ')'],
  ['{', '}'],
  ['>', ']'],
]

/** 不参与映射的语句。 */
const SKIPPED_STATEMENT = /^(?:classDef|class|style|linkStyle|click|direction|accTitle|accDescr)(?=\s|:|$)/u

/** 带文字的连线：文字两侧至少一个空白。 */
const EDGE_TEXT_FORMS: readonly RegExp[] = [/^--\s+(.+?)\s+-->/u, /^==\s+(.+?)\s+==>/u, /^-\.\s+(.+?)\s+\.->/u]

/** 箭头 /<?(?:-{2,}>?|={2,}>?|-\.+->?)/。 */
const EDGE_ARROW = /^(?:<?(?:-{2,}>?|={2,}>?|-\.+->?))/u

const SEQUENCE_PARTICIPANT =
  /^(?:create\s+)?(?:participant|actor)\s+([\p{L}\p{N}_]+)(?:\s+as\s+(.+))?$/u

/** 消息：箭头按从长到短排列，避免 '-->>' 被 '-->' 抢先匹配。 */
const SEQUENCE_MESSAGE =
  /^([\p{L}\p{N}_]+)\s*(<<-->>|<<->>|-->>|->>|-->|->|--x|-x|--\)|-\))\s*[+-]?\s*([\p{L}\p{N}_]+)\s*:(.*)$/u

interface MutableElement {
  readonly elementId: string
  kind: DiagramElementKind
  label: string
  defineLine: number
  /** 是否已由带形状的出现定过标签。 */
  shaped: boolean
  readonly lines: Set<number>
}

interface NodeRef {
  readonly id: string
  readonly label: string | null
  readonly end: number
}

interface NodeGroup {
  readonly nodes: readonly NodeRef[]
  readonly end: number
}

interface EdgeToken {
  readonly label: string | null
  readonly end: number
}

interface ChainStep {
  readonly right: readonly NodeRef[]
  readonly label: string | null
}

interface Chain {
  readonly first: readonly NodeRef[]
  readonly steps: readonly ChainStep[]
}

function splitLines(source: string): string[] {
  return source.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
}

function skipSpaces(text: string, pos: number): number {
  let cursor = pos
  while (cursor < text.length && /\s/u.test(text[cursor])) cursor += 1
  return cursor
}

function matchId(text: string, pos: number): { readonly id: string; readonly end: number } | null {
  ID_TOKEN.lastIndex = pos
  const match = ID_TOKEN.exec(text)
  if (match === null) return null
  return { id: match[0], end: pos + match[0].length }
}

/** 标签：去首尾空白；整段被一对双引号包住时去掉引号再 trim。 */
function cleanLabel(raw: string): string {
  let label = raw.trim()
  if (label.length >= 2 && label.startsWith('"') && label.endsWith('"')) label = label.slice(1, -1).trim()
  return label
}

function parseNodeRef(text: string, pos: number): NodeRef | null {
  const token = matchId(text, pos)
  if (token === null) return null
  let end = token.end
  let label: string | null = null
  for (const [left, right] of SHAPE_DELIMITERS) {
    if (!text.startsWith(left, end)) continue
    const close = text.indexOf(right, end + left.length)
    if (close < 0) continue
    label = cleanLabel(text.slice(end + left.length, close))
    end = close + right.length
    break
  }
  if (label !== null) {
    const className = /^:::[^\s;&|]+/u.exec(text.slice(end))
    if (className !== null) end += className[0].length
  }
  return { id: token.id, label, end }
}

function parseNodeGroup(text: string, pos: number): NodeGroup | null {
  let cursor = skipSpaces(text, pos)
  const first = parseNodeRef(text, cursor)
  if (first === null) return null
  const nodes: NodeRef[] = [first]
  cursor = first.end
  for (;;) {
    const amp = skipSpaces(text, cursor)
    if (text[amp] !== '&') break
    const next = parseNodeRef(text, skipSpaces(text, amp + 1))
    if (next === null) return null
    nodes.push(next)
    cursor = next.end
  }
  return { nodes, end: cursor }
}

function parseEdge(text: string, pos: number): EdgeToken | null {
  const rest = text.slice(pos)
  for (const form of EDGE_TEXT_FORMS) {
    const match = form.exec(rest)
    if (match !== null) {
      const label = match[1].trim()
      return { label: label === '' ? null : label, end: pos + match[0].length }
    }
  }
  const arrow = EDGE_ARROW.exec(rest)
  if (arrow === null) return null
  const token = arrow[0]
  let end = pos + token.length
  // '--x'、'--o' 是不支持的箭头结尾，整条语句按解析不完处理。
  const next = text[end]
  if (!token.endsWith('>') && (next === 'x' || next === 'o')) return null
  let label: string | null = null
  if (text[end] === '|') {
    const close = text.indexOf('|', end + 1)
    if (close < 0) return null
    const raw = text.slice(end + 1, close).trim()
    label = raw === '' ? null : raw
    end = close + 1
  }
  return { label, end }
}

function parseChain(text: string): Chain | null {
  const first = parseNodeGroup(text, 0)
  if (first === null) return null
  let cursor = first.end
  const steps: ChainStep[] = []
  for (;;) {
    cursor = skipSpaces(text, cursor)
    if (cursor >= text.length) break
    const edge = parseEdge(text, cursor)
    if (edge === null) return null
    const right = parseNodeGroup(text, edge.end)
    if (right === null) return null
    steps.push({ right: right.nodes, label: edge.label })
    cursor = right.end
  }
  return { first: first.nodes, steps }
}

interface StatementScanState {
  readonly depth: number
  readonly quoted: boolean
  readonly skip: boolean
}

function scanStatementChar(state: StatementScanState, char: string): StatementScanState {
  if (state.skip) return { ...state, skip: false }
  if (state.quoted && char === '\\') return { ...state, skip: true }
  if (char === '"') return { ...state, quoted: !state.quoted }
  if (state.quoted) return state
  if (char === '[' || char === '(' || char === '{') return { ...state, depth: state.depth + 1 }
  if (char === ']' || char === ')' || char === '}') {
    return state.depth > 0 ? { ...state, depth: state.depth - 1 } : state
  }
  return state
}

/** 按不在 [] () {} 或双引号里的 ';' 切语句，去首尾空白、丢掉空语句。 */
function splitStatements(text: string): string[] {
  const parts: string[] = []
  let start = 0
  let state: StatementScanState = { depth: 0, quoted: false, skip: false }
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    const skipped = state.skip
    state = scanStatementChar(state, char)
    if (!skipped && char === ';' && state.depth === 0 && !state.quoted) {
      parts.push(text.slice(start, index))
      start = index + 1
    }
  }
  parts.push(text.slice(start))
  return parts.map((part) => part.trim()).filter((part) => part !== '')
}

function parseSubgraph(statement: string): { readonly id: string; readonly label: string | null } | null {
  const rest = statement.slice('subgraph'.length)
  const start = skipSpaces(rest, 0)
  const token = matchId(rest, start)
  if (token === null) return null
  const labelStart = skipSpaces(rest, token.end)
  if (labelStart >= rest.length) return { id: token.id, label: null }
  if (rest[labelStart] !== '[') return null
  const close = rest.indexOf(']', labelStart + 1)
  if (close < 0) return null
  if (rest.slice(close + 1).trim() !== '') return null
  return { id: token.id, label: cleanLabel(rest.slice(labelStart + 1, close)) }
}

function toDiagramElement(element: MutableElement): DiagramElement {
  return {
    elementId: element.elementId,
    kind: element.kind,
    label: element.label,
    defineLine: element.defineLine,
    lines: [...element.lines].sort((a, b) => a - b),
  }
}

function parseFlowchart(lines: readonly string[], headerIndex: number): readonly DiagramElement[] {
  const elements = new Map<string, MutableElement>()
  const order: string[] = []
  /** 未关闭的 subgraph；null 表示形式不认识、只为配对 end 而压栈。 */
  const stack: (string | null)[] = []

  const touchNode = (node: NodeRef, line: number): void => {
    const existing = elements.get(node.id)
    if (existing !== undefined) {
      if (existing.kind === 'cluster') {
        existing.lines.add(line)
        return
      }
      if (existing.kind !== 'node') return
      existing.lines.add(line)
      if (node.label !== null && !existing.shaped) {
        existing.label = node.label
        existing.defineLine = line
        existing.shaped = true
      }
      return
    }
    elements.set(node.id, {
      elementId: node.id,
      kind: 'node',
      label: node.label ?? node.id,
      defineLine: line,
      shaped: node.label !== null,
      lines: new Set([line]),
    })
    order.push(node.id)
  }

  const openSubgraph = (id: string | null, label: string | null, line: number): void => {
    stack.push(id)
    if (id === null) return
    const existing = elements.get(id)
    if (existing !== undefined) {
      if (existing.kind === 'node') {
        existing.kind = 'cluster'
        existing.label = label ?? id
        existing.defineLine = line
        existing.shaped = true
      }
      existing.lines.add(line)
      return
    }
    elements.set(id, {
      elementId: id,
      kind: 'cluster',
      label: label ?? id,
      defineLine: line,
      shaped: true,
      lines: new Set([line]),
    })
    order.push(id)
  }

  const closeSubgraph = (line: number): void => {
    const id = stack.pop()
    if (id === undefined || id === null) return
    elements.get(id)?.lines.add(line)
  }

  const touchEdge = (left: string, right: string, label: string | null, line: number): void => {
    const elementId = `L_${left}_${right}`
    const existing = elements.get(elementId)
    if (existing !== undefined) {
      existing.lines.add(line)
      if (existing.kind === 'edge' && existing.label === '' && label !== null) existing.label = label
      return
    }
    elements.set(elementId, {
      elementId,
      kind: 'edge',
      label: label ?? '',
      defineLine: line,
      shaped: true,
      lines: new Set([line]),
    })
    order.push(elementId)
  }

  const processChain = (chain: Chain, line: number): void => {
    for (const node of chain.first) touchNode(node, line)
    let left = chain.first
    for (const step of chain.steps) {
      for (const node of step.right) touchNode(node, line)
      for (const from of left) {
        for (const to of step.right) touchEdge(from.id, to.id, step.label, line)
      }
      left = step.right
    }
  }

  const processStatement = (statement: string, line: number): void => {
    if (SKIPPED_STATEMENT.test(statement)) return
    if (statement === 'end') {
      closeSubgraph(line)
      return
    }
    if (/^subgraph(?:\s|$)/u.test(statement)) {
      const subgraph = parseSubgraph(statement)
      if (subgraph === null) stack.push(null)
      else openSubgraph(subgraph.id, subgraph.label, line)
      return
    }
    const chain = parseChain(statement)
    if (chain !== null) processChain(chain, line)
  }

  const emit = (text: string, line: number): void => {
    for (const statement of splitStatements(text)) processStatement(statement, line)
  }

  const header = lines[headerIndex]
  const headerSemicolon = header.indexOf(';')
  if (headerSemicolon >= 0) emit(header.slice(headerSemicolon + 1), headerIndex + 1)
  for (let index = headerIndex + 1; index < lines.length; index += 1) emit(lines[index], index + 1)

  const result: DiagramElement[] = []
  for (const id of order) {
    const element = elements.get(id)
    if (element !== undefined) result.push(toDiagramElement(element))
  }
  return result
}

interface SequenceParticipant {
  readonly id: string
  readonly label: string | null
  readonly declared: boolean
}

function sequenceParticipants(statement: string): readonly SequenceParticipant[] {
  const participant = SEQUENCE_PARTICIPANT.exec(statement)
  if (participant !== null) {
    const alias = participant[2] === undefined ? null : participant[2].trim()
    return [{ id: participant[1], label: alias === '' ? null : alias, declared: true }]
  }
  const message = SEQUENCE_MESSAGE.exec(statement)
  if (message !== null) {
    return [
      { id: message[1], label: null, declared: false },
      { id: message[3], label: null, declared: false },
    ]
  }
  return []
}

function parseSequence(lines: readonly string[], start: number): readonly DiagramElement[] {
  const elements = new Map<string, MutableElement>()
  const order: string[] = []

  const touch = (id: string, label: string | null, line: number, declared: boolean): void => {
    const existing = elements.get(id)
    if (existing === undefined) {
      elements.set(id, {
        elementId: id,
        kind: 'participant',
        label: label ?? id,
        defineLine: line,
        shaped: true,
        lines: new Set([line]),
      })
      order.push(id)
      return
    }
    existing.lines.add(line)
    // 后面再声明不改 defineLine 和顺序；带别名时更新 label。
    if (declared && label !== null) existing.label = label
  }

  for (let index = start; index < lines.length; index += 1) {
    const statement = lines[index].trim()
    if (statement === '') continue
    for (const participant of sequenceParticipants(statement)) {
      touch(participant.id, participant.label, index + 1, participant.declared)
    }
  }

  const result: DiagramElement[] = []
  for (const id of order) {
    const element = elements.get(id)
    if (element !== undefined) result.push(toDiagramElement(element))
  }
  return result
}

export function diagramSourceMap(source: string): DiagramSourceMap {
  const lines = splitLines(source)
  let headerIndex = -1
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim()
    if (trimmed === '' || trimmed.startsWith('%%')) continue
    headerIndex = index
    break
  }
  if (headerIndex < 0) return { type: 'unsupported', elements: [] }
  const header = lines[headerIndex].trim()
  if (/^sequenceDiagram(?=\s|;|$)/u.test(header)) {
    return { type: 'sequence', elements: parseSequence(lines, headerIndex + 1) }
  }
  if (!/^(?:flowchart|graph)(?=\s|;|$)/u.test(header)) return { type: 'unsupported', elements: [] }
  return { type: 'flowchart', elements: parseFlowchart(lines, headerIndex) }
}

export function elementsAtLine(map: DiagramSourceMap, line: number): string[] {
  return map.elements.filter((element) => element.lines.includes(line)).map((element) => element.elementId)
}

export function resolveDiagramElement(map: DiagramSourceMap, svgId: string): DiagramElement | null {
  const exact = map.elements.find((element) => element.elementId === svgId)
  if (exact !== undefined) return exact
  const match = /^(L_.+)_\d+$/u.exec(svgId)
  if (match === null) return null
  return map.elements.find((element) => element.kind === 'edge' && element.elementId === match[1]) ?? null
}

export function elementDefinitionRange(
  source: string,
  map: DiagramSourceMap,
  elementId: string,
): { readonly start: number; readonly end: number } | null {
  const element = map.elements.find((candidate) => candidate.elementId === elementId)
  if (element === undefined) return null
  const lines = source.split('\n')
  const index = element.defineLine - 1
  const raw = lines[index]
  if (raw === undefined) return null
  const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
  const start = line.length - line.trimStart().length
  const end = line.trimEnd().length
  let offset = 0
  for (let previous = 0; previous < index; previous += 1) offset += lines[previous].length + 1
  return { start: offset + start, end: offset + end }
}
