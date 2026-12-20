import { defaultSchema, DocumentEngine, DocumentError, isSafeLink, type DocumentSnapshot, type JsonObject, type Run } from './core/index.ts'
import { equalJson } from './core/json.ts'
import { markdownFragment, withinMarkdownBudget } from './markdown/fragment.ts'
import { writeMarkdown } from './markdown/write.ts'
export { MarkdownPlugin } from './markdown/plugin.ts'

export interface MarkdownOptions {
  /** 默认识别 GFM 表格、任务与删除线。 */
  readonly gfm?: boolean
}

export interface MarkdownParseOptions extends MarkdownOptions {
  /** 导入生成新的块编号。需要长期保存文档身份时请显式指定。 */
  readonly documentId?: string
}

function normalized(snapshot: DocumentSnapshot) {
  // 走文档的实际打开边界，规范化相邻片段和标记顺序，不向调用者泄漏临时引擎。
  const engine = new DocumentEngine(snapshot)
  try { return engine.exportSnapshot() }
  finally { engine.dispose() }
}

function link(href: string) {
  // 不借用宿主地址补全链接，也不接受可由另一层 Markdown 解码改写协议的实体。
  return isSafeLink(href) && !/[<>]|&(?:#\d+|#x[\da-f]+|[a-z]+);/i.test(href) ? href : undefined
}

/** 将短 Markdown 文档导入默认模型。无法表示的内容整体拒绝，避免生成不完整的副本。 */
export function parseMarkdown(source: string, options: MarkdownParseOptions = {}): DocumentSnapshot {
  if (typeof source !== 'string' || !source.isWellFormed() || source.includes('\0')) {
    throw new DocumentError('invalid-data', 'Markdown 需要合法的 Unicode 文本')
  }
  if (!withinMarkdownBudget(source)) throw new DocumentError('limit', 'Markdown 超出同步解析预算')
  const fragment = markdownFragment(source, link, options.gfm ?? true, 'document')
  if (!fragment) throw new DocumentError('invalid-data', 'Markdown 包含不支持的语法、链接或嵌套结构')

  const rootId = 'page'
  const blocks: Record<string, DocumentSnapshot['blocks'][string]> = { [rootId]: { type: 'page', attrs: {} } }
  const children: Record<string, string[]> = {}
  const texts: Record<string, { body: Run[] }> = {}
  let next = 0
  function append(parent: string, type: string, attrs: JsonObject, body?: Run[]) {
    const id = 'b' + ++next
    blocks[id] = { type, attrs }
    ;(children[parent] ??= []).push(id)
    if (body?.length) texts[id] = { body }
    return id
  }
  const lists: string[] = []
  const items: string[] = []
  for (const [i, row] of fragment.rows.entries()) {
    const body = fragment.lines[i]
    if (row === 'paragraph') append(rootId, 'paragraph', {}, body)
    else if ('depth' in row) {
      const { list, depth, checked } = row
      if (list) {
        const attrs: JsonObject = typeof list === 'object' ? { ordered: true, start: list.start }
          : list === 'task' ? { ordered: false, task: true } : { ordered: false }
        lists[depth] = append(depth ? items[depth - 1] : rootId, 'list', attrs)
      }
      items[depth] = append(lists[depth], 'list-item', checked === undefined ? {} : { taskChecked: checked }, body)
    } else if (row.type === 'table') {
      const table = append(rootId, 'table', { columns: row.cells[0].length })
      for (const [y, cells] of row.cells.entries()) {
        const parent = append(table, 'table-row', {})
        for (const [x, cell] of cells.entries()) {
          const align = row.align[x]
          append(parent, 'table-cell', { ...(!y && { header: true }), ...(align && { align }) }, cell)
        }
      }
    } else if (row.type === 'heading') append(rootId, row.type, { level: row.level }, body)
    else if (row.type === 'code' && row.language) append(rootId, row.type, { language: row.language }, body)
    else append(rootId, row.type, {}, body)
  }
  if (!fragment.rows.length) append(rootId, 'paragraph', {})
  return normalized({ schemaVersion: defaultSchema.version, schemaBundle: defaultSchema.bundle,
    documentId: options.documentId ?? 'markdown', rootId, blocks, children, texts })
}

function attributes(snapshot: DocumentSnapshot, id: string) {
  const { type, attrs } = snapshot.blocks[id]
  if (type === 'heading') return { level: 2, ...attrs }
  if (type === 'list') return { ordered: false, task: false, ...(attrs.ordered && { start: 1 }), ...attrs }
  return attrs
}

/** Markdown 保留可表达的正文结构与格式，块 ID、退役编号和文档身份仅由原生快照保存。 */
export function serializeMarkdown(snapshot: DocumentSnapshot, options: MarkdownOptions = {}): string {
  const before = normalized(snapshot)
  const source = writeMarkdown(before)
  // 相邻标记、缩进和空行可能改变 Markdown 分词。按树序回读核对，不能用新生成的块 ID 比较。
  const after = parseMarkdown(source, { gfm: options.gfm })
  function matches(a: string, b: string): boolean {
    const left = before.children[a] ?? []
    const right = after.children[b] ?? []
    return before.blocks[a].type === after.blocks[b].type &&
      equalJson(attributes(before, a), attributes(after, b)) && equalJson(before.texts[a], after.texts[b]) &&
      left.length === right.length && left.every((id, i) => matches(id, right[i]))
  }
  if (!matches(before.rootId, after.rootId)) throw new DocumentError('schema', '当前 Markdown 配置不能保留文档结构、属性或标记')
  return source
}
