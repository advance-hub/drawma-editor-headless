import type { BrowserTextStyles } from './runtime-configuration.ts'
import { prepareWord, wordHeading } from './paste-word.ts'
import { WordLists } from './paste-word-lists.ts'
import { htmlFonts } from '../codec/font.ts'
import type { Mark, Run } from '../core/index.ts'
import { isHtmlEditorPlaceholder } from '../codec/html-placeholders.ts'
import { dottedColor, safeColor } from '../codec/html-color.ts'
import { safeLink } from './dom-text.ts'
import { htmlNumbering } from '../list-numbering.ts'
import { htmlIndent } from '../block-indent.ts'
import { blockAlignment, type BlockRow, type ListRow } from './block-fragment.ts'
import { htmlLanguage } from '../codec/code-language.ts'
import { htmlCodeSettings } from '../codec/code-settings.ts'
import { htmlCellFormat, type CellFormat } from '../codec/table-format.ts'
import { htmlTableWidths } from '../table-widths.ts'

const ignored = new Set([
  'applet', 'audio', 'button', 'canvas', 'embed', 'head', 'iframe', 'img', 'input', 'link', 'math',
  'meta', 'noscript', 'object', 'script', 'select', 'source', 'style', 'svg', 'template', 'textarea', 'title', 'video',
])
const blocks = new Set([
  'address', 'article', 'aside', 'blockquote', 'dd', 'div', 'dl', 'dt', 'figcaption', 'figure', 'footer',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'li', 'main', 'nav', 'p', 'pre', 'section', 'tr',
])
const inlineMarks = new Map([
  ['b', 'bold'], ['strong', 'bold'], ['i', 'italic'], ['em', 'italic'], ['u', 'underline'],
  ['s', 'strike'], ['strike', 'strike'], ['del', 'strike'], ['code', 'code'],
  ['sup', 'superscript'], ['sub', 'subscript'],
])
const preservedWhiteSpace = new Set(['pre', 'pre-wrap', 'break-spaces'])
const htmlNamespace = 'http://www.w3.org/1999/xhtml'
const maxNodes = 50_000
const maxDepth = 96

function marksFor(document: Document, element: HTMLElement, inherited: readonly Mark[], styles?: BrowserTextStyles): readonly Mark[] {
  const additions: Mark[] = []
  const tag = element.localName
  const type = inlineMarks.get(tag)
  if (type) additions.push({ type })
  if (tag === 'a') {
    const href = safeLink(document, element.getAttribute('href'))
    if (href) additions.push({ type: 'link', attrs: { href } })
  }
  const { style } = element
  if (style.fontWeight === 'bold' || Number(style.fontWeight) >= 600) additions.push({ type: 'bold' })
  if (style.fontStyle === 'italic' || style.fontStyle === 'oblique') additions.push({ type: 'italic' })
  const decorations = (style.textDecorationLine || style.textDecoration).split(/\s+/)
  const dotted = element.dataset.dottedUnderline
  if (dottedColor(dotted)) additions.push({ type: 'dottedUnderline', attrs: { value: dotted } })
  else if (decorations.includes('underline')) additions.push({ type: 'underline' })
  if (decorations.includes('line-through')) additions.push({ type: 'strike' })
  const foreground = style.color || (tag === 'font' ? element.getAttribute('color') ?? '' : '')
  const background = style.backgroundColor || (tag === 'mark' ? 'yellow' : '')
  const ink = styles?.readColor?.(element, foreground)
  if (ink) additions.push(ink)
  else if (safeColor(foreground)) additions.push({ type: 'color', attrs: { value: foreground } })
  if (tag === 'span' && element.dataset.drawmaMark === 'defaultHighlight') additions.push({ type: 'defaultHighlight' })
  else if (safeColor(background)) additions.push({ type: 'highlight', attrs: { value: background } })
  additions.push(...htmlFonts(style.fontSize, style.fontFamily || (tag === 'font' ? element.getAttribute('face') : null), style.verticalAlign))
  if (!additions.length) return inherited
  return [...new Map([...inherited, ...additions].map((mark) => [mark.type, mark])).values()]
}

/** 只从惰性 DOM 提取文本和白名单标记，原节点不进入活动文档。 */
export function parseClipboardHtml(document: Document, html: string, target: 'blocks' | 'items' | 'text', styles?: BrowserTextStyles): { lines: Run[][]; rows?: BlockRow[] } {
  const template = document.createElement('template')
  template.innerHTML = html
  const root = template.content
  const word = target !== 'text' && prepareWord(root, html)
  if (word || /<[ou]l[\s>]/i.test(html) || target === 'blocks' &&
      /<(?:h[1-6]|blockquote|pre)[\s>]|(?:text-align|padding-inline-start)\s*:|\s(?:align|data-drawma-indent|data-block-underline)\s*=/i.test(html)) {
    const structured = clipboardBlocks(document, root, word, target === 'blocks', styles)
    if (structured) return structured
  }
  return { lines: parseChildren(document, root, { visited: 0, styles }) }
}

function spacing(node: Node): boolean {
  return node.nodeType === 8 || node.nodeType === 3 && !node.textContent?.trim()
}

function visible(node: Node): node is HTMLElement {
  if (node.nodeType !== 1) return false
  const element = node as HTMLElement
  return element.namespaceURI === htmlNamespace && !element.hidden && element.style.display !== 'none'
}

/** 只接收正文在前、子列表在后的条目。无法表达的内容由普通富文本路径按原顺序读取。 */
function clipboardBlocks(document: Document, root: DocumentFragment, word: boolean, mixed: boolean, styles?: BrowserTextStyles) {
  const lines: Run[][] = []
  const rows: BlockRow[] = []
  const budget = { visited: 0, styles }
  function body(item: HTMLElement) {
    return parseChildren(document, item, budget, item).flatMap((line, i) => i ? [{ text: '\n' }, ...line] : line)
  }
  function visit(list: HTMLElement, depth: number): boolean {
    if (depth * 2 >= maxDepth || ++budget.visited > maxNodes) throw new Error('Clipboard HTML exceeds the editor structure limit')
    const ordered = list.localName === 'ol'
    if (!ordered && list.localName !== 'ul' || list.hasAttribute('reversed')) return false
    const numbering = ordered ? htmlNumbering(list.getAttribute('start') ?? undefined,
      list.dataset.drawmaNumbering ?? list.dataset.numberingStyle) : undefined
    let task = !ordered && list.dataset.listType === 'task'
    const own: ListRow[] = []
    for (const item of list.childNodes) {
      if (++budget.visited > maxNodes) throw new Error('Clipboard HTML exceeds the editor structure limit')
      if (spacing(item)) continue
      if (!visible(item) || item.localName !== 'li' || item.hasAttribute('value')) return false
      let checked: boolean | undefined
      const nested: HTMLElement[] = []
      if (item.childNodes.length > maxNodes - budget.visited) throw new Error('Clipboard HTML exceeds the editor structure limit')
      for (const node of item.childNodes) {
        if (spacing(node)) continue
        const element = visible(node) ? node : undefined
        if (element && (element.localName === 'ul' || element.localName === 'ol')) nested.push(element)
        else if (nested.length) return false
        else if (element?.localName === 'input' && (element as HTMLInputElement).type === 'checkbox') {
          if (ordered || checked !== undefined) return false
          checked = element.hasAttribute('checked')
          task = true
        } else if (element && (element.localName === 'table' || element.childElementCount && element.querySelector('ol,ul,table'))) return false
      }
      lines.push(body(item))
      const align = blockAlignment((item.style.textAlign || item.getAttribute('align'))?.trim().toLowerCase())
      const row = { depth, checked, ...(align && { align }),
        ...(item.getAttribute('data-block-underline') === 'true' && { blockUnderline: true }) }
      own.push(row)
      rows.push(row)
      for (const child of nested) if (!visit(child, depth + 1)) return false
    }
    if (!own.length) return false
    own[0].list = numbering ?? (task ? 'task' : 'bullet')
    if (task) for (const row of own) row.checked ??= false
    return true
  }
  const lists = new WordLists()
  function collect(parent: ParentNode, depth: number): boolean {
    for (const node of parent.childNodes) {
      if (depth > maxDepth || ++budget.visited > maxNodes) throw new Error('Clipboard HTML exceeds the editor structure limit')
      if (spacing(node) || node.nodeName === 'META' || node.nodeName === 'STYLE' || node.nodeName === 'LINK') continue
      if (!visible(node)) return false
      const tag = node.localName
      if (tag === 'p' || mixed && (/^h[1-6]$/.test(tag) || tag === 'blockquote' || tag === 'pre')) {
        if (node.childElementCount && node.querySelector('ul,ol,table')) return false
        const line = body(node)
        const heading = word && mixed && wordHeading(node)
        const item = word && !heading && tag === 'p' && lists.read(node, line)
        if (item) {
          if ((item.row.depth + 1) * 2 > maxDepth) throw new Error('Clipboard HTML exceeds the editor structure limit')
          lines.push(item.line)
          rows.push(item.row)
          continue
        }
        if (!mixed) return false
        lines.push(line)
        const align = blockAlignment((node.style.textAlign || node.getAttribute('align'))?.trim().toLowerCase())
        const indent = htmlIndent(node.getAttribute('data-drawma-indent'), node.getAttribute('style')) || undefined
        const underline = node.getAttribute('data-block-underline') === 'true'
        if (heading) rows.push({ type: 'heading', level: heading, align, indent })
        else if (tag === 'p') rows.push(align || indent || underline ? { type: 'paragraph', align, indent, ...(underline && { blockUnderline: true }) } : 'paragraph')
        else if (tag === 'blockquote') rows.push({ type: 'quote', align, indent })
        else if (tag === 'pre') {
          const code = node.querySelector(':scope > code')
          rows.push({ type: 'code', indent, ...htmlCodeSettings(name => node.getAttribute(name), styles?.readCodeTheme, styles?.codeFields),
            language: htmlLanguage(code?.getAttribute('class'), node.getAttribute('class')) })
        } else rows.push({ type: 'heading', level: Number(tag[1]), align, indent })
      } else if (tag === 'div' || tag === 'section' || tag === 'article') {
        // 外部程序常在列表外多包布局容器。逐层核对所有子节点，遇到混排内容仍整体回退。
        if (!collect(node, depth + 1)) return false
      } else if (!visit(node, 0)) return false
      lists.reset()
    }
    return true
  }
  if (collect(root, 0) && rows.some(row => row !== 'paragraph')) return { lines, rows }
}

/** 只接管独立表格，混合正文和嵌套表格保留原来的富文本粘贴路径。 */
export function standaloneTable(document: Document, html: string) {
  const template = document.createElement('template')
  template.innerHTML = html
  const tables = template.content.querySelectorAll('table')
  const table = tables[0]
  if (tables.length !== 1 || table.namespaceURI !== htmlNamespace || table.caption?.textContent?.trim()) return
  let depth = 0
  for (let node: Node = table; node.parentNode; node = node.parentNode) {
    if (++depth > maxDepth) throw new Error('Clipboard HTML exceeds the editor structure limit')
    const element = node as HTMLElement
    if (element.hidden || element.style.display === 'none' || ignored.has(element.localName)) return
    for (const sibling of node.parentNode.childNodes) {
      if (sibling === node || sibling.nodeType === 8 || (sibling.nodeType === 3 && !sibling.textContent?.trim())) continue
      if (sibling.nodeType === 1 && (sibling as Element).matches('meta,style,link,script')) continue
      return
    }
  }
  return table
}

export function clipboardTable(document: Document, html: string, limit: number, styles?: BrowserTextStyles) {
  const table = standaloneTable(document, html)
  if (!table) return
  const budget = { visited: 0, styles }
  if (!table.rows.length) return
  if (table.rows.length > limit) throw new Error('粘贴表格过大，请缩小范围。')
  const rows: Run[][][] = Array.from({ length: table.rows.length }, () => [])
  const merged: Array<{ y: number; x: number; rowSpan: number; colSpan: number }> = []
  const formatted: Array<{ y: number; x: number; format: CellFormat }> = []
  let count = 0
  for (const [y, row] of Array.from(table.rows).entries()) {
    if (row.hidden || row.style.display === 'none') return
    let x = 0
    for (const cell of row.cells) {
      if (cell.hidden || cell.style.display === 'none') return
      while (rows[y][x]) x++
      const { colSpan, rowSpan } = cell
      if (!rowSpan || y + rowSpan > rows.length) return
      count += rowSpan * colSpan
      if (count > limit || x + colSpan > 256) throw new Error('粘贴表格过大，请缩小范围。')
      if (rowSpan > 1 || colSpan > 1) {
        merged.push({ y, x, rowSpan, colSpan })
        for (let dy = 0; dy < rowSpan; dy++) for (let dx = 0; dx < colSpan; dx++) {
          if (rows[y + dy][x + dx]) return
          rows[y + dy][x + dx] = []
        }
      }
      const format = htmlCellFormat(cell.localName === 'th', name => cell.getAttribute(name))
      if (Object.keys(format).length) formatted.push({ y, x, format })
      const lines = parseChildren(document, cell, budget, cell)
      rows[y][x] = lines.flatMap((line, i) => i ? [{ text: '\n' }, ...line] : line)
      x += colSpan
    }
    if (!rows[y].length) return
    for (let i = 0; i < rows[y].length; i++) rows[y][i] ??= []
  }
  const width = rows.reduce((max, row) => Math.max(max, row.length), 0)
  const spans = merged.map(({ y, x, rowSpan, colSpan }) => [y * width + x, rowSpan, colSpan])
  const formats = new Map(formatted.map(({ y, x, format }) => [y * width + x, format]))
  const cols = table.querySelectorAll(':scope > colgroup > col')
  const colWidths = htmlTableWidths(width, Array.from(cols, col => col.getAttribute('width')))
  return { rows, width, spans, formats, colWidths }
}

function parseChildren(document: Document, parent: ParentNode, budget: { visited: number; styles?: BrowserTextStyles }, item?: HTMLElement): Run[][] {
  const lines: Run[][] = []
  let current: Run[] = []
  const flush = (force = false) => {
    if (force || current.length) lines.push(current)
    current = []
  }
  const add = (text: string, marks: readonly Mark[]) => {
    if (text) current.push(marks.length ? { text, marks } : { text })
  }

  const visit = (node: Node, depth: number, marks: readonly Mark[], preserve: boolean) => {
    if (++budget.visited > maxNodes || depth > maxDepth) throw new Error('Clipboard HTML exceeds the editor structure limit')
    if (node.nodeType === 3) {
      const original = (node as Text).data.toWellFormed()
      let text = preserve ? original : original.replace(/[\t\r\n\f ]+/g, ' ')
      // 普通 HTML 的列表边缘与子列表之间会折叠排版空白。内部 pre-wrap 片段保留原文。
      if (!preserve && item?.localName === 'li' && node.parentNode === item) {
        if (!current.length) text = text.replace(/^ /, '')
        const next = node.nextSibling?.nodeName
        if (!next || next === 'OL' || next === 'UL') text = text.replace(/ $/, '')
      }
      if (preserve || text !== ' ' || current.length) add(text, marks)
      return
    }
    if (node.nodeType !== 1) return
    const element = node as HTMLElement
    const tag = element.localName
    if (element.namespaceURI !== htmlNamespace || ignored.has(tag) || element.hidden || element.style.display === 'none') return
    if (isHtmlEditorPlaceholder(tag, name => element.getAttribute(name))) return
    if (tag === 'br') {
      if (preserve) add('\n', marks)
      else flush(true)
      return
    }
    const block = blocks.has(tag)
    if (block) flush()
    const lineCount = lines.length
    // 电子表格常在整格设粗体，再对部分字符显式还原常规字重或字形。
    if (cell && marks.length) {
      const { fontWeight, fontStyle } = element.style
      const regular = fontWeight === 'normal' || (Number(fontWeight) > 0 && Number(fontWeight) < 600)
      if (regular || fontStyle === 'normal') marks = marks.filter(mark =>
        !(regular && mark.type === 'bold') && !(fontStyle === 'normal' && mark.type === 'italic'))
    }
    const next = marksFor(document, element, marks, budget.styles)
    const whiteSpace = element.style.whiteSpace
    const keepWhiteSpace = preservedWhiteSpace.has(whiteSpace) ||
      ((preserve || tag === 'pre') && whiteSpace !== 'normal' && whiteSpace !== 'nowrap')
    for (const child of element.childNodes) visit(child, depth + 1, next, keepWhiteSpace)
    if ((tag === 'td' || tag === 'th') && element.nextElementSibling?.matches('td,th')) add('\t', [])
    if (block) flush(lineCount === lines.length && (tag === 'p' || tag === 'li'))
  }
  const cell = item?.localName === 'td' || item?.localName === 'th'
  const inherited = item ? marksFor(document, item, [], budget.styles) : []
  // 表格底色归单元格布局，只有格内元素的背景才是文字高亮。
  const marks = cell ? inherited.filter(mark => mark.type !== 'highlight') : inherited
  const preserve = !!item && (item.localName === 'pre' || preservedWhiteSpace.has(item.style.whiteSpace))
  for (const child of parent.childNodes) {
    if (item && !cell && (child.nodeName === 'UL' || child.nodeName === 'OL')) continue
    visit(child, 0, marks, preserve)
  }
  flush()
  return lines
}
