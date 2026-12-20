import type { BlockRecord, BlockStyleAdapter } from '../core/index.ts'
import { columnWidth, defaultColumnWidth, tableWidths } from '../table-widths.ts'

/** 保留 tbody 和文字节点。自动排版也挂空的 col，首次拖动可直接读取各列实际宽度。 */
export function projectWidths(table: HTMLElement, block: BlockRecord, widths?: number[], styles?: BlockStyleAdapter): void {
  widths ??= tableWidths(block.attrs, styles)
  const group = table.querySelector(':scope > colgroup') ?? table.ownerDocument.createElement('colgroup')
  if (!group.parentNode) table.prepend(group)
  const count = Number(block.attrs.columns)
  if (!Number.isInteger(count) || count < 1 || count > 256) return
  while (group.childElementCount < count) group.append(table.ownerDocument.createElement('col'))
  while (group.childElementCount > count) group.lastElementChild!.remove()
  const fixed = !!widths || table.hasAttribute('aria-rowcount')
  table.toggleAttribute('data-drawma-widths', !!widths)
  table.style.tableLayout = fixed ? 'fixed' : ''
  table.style.width = widths ? widths.reduce((sum, width) => sum + width, 0) + 'px' : fixed ? '100%' : ''
  table.style.maxInlineSize = widths ? 'none' : ''
  for (const [index, col] of table.querySelectorAll<HTMLTableColElement>(':scope > colgroup > col').entries()) {
    col.style.width = widths ? widths[index] + 'px' : ''
  }
}

/** 列边界使用视口坐标。WebKit 的 col 没有布局框，改用首行的单元格实测。 */
export function columnEdges(table: HTMLElement): number[] {
  const cols = table.querySelectorAll<HTMLTableColElement>(':scope > colgroup > col')
  if (!cols.length) return []
  const first = cols[0].getBoundingClientRect()
  if (first.width) return [first.left, ...Array.from(cols, col => col.getBoundingClientRect().right)]

  const row = table.querySelector<HTMLTableRowElement>(':scope > tbody > tr[data-drawma-block]')
  const edges: number[] = []
  if (row) for (const cell of row.cells) {
    const box = cell.getBoundingClientRect()
    if (!box.width) break
    if (!edges.length) edges.push(box.left)
    const index = edges.length - 1
    // 跨列格内部没有可测的边框，按已投影的列宽比例分配，自动布局则均分。
    if (cell.colSpan > 1) {
      const weights = Array.from({ length: cell.colSpan }, (_, i) => parseFloat(cols[index + i]?.style.width) || 1)
      const total = weights.reduce((sum, value) => sum + value, 0)
      let prefix = 0
      for (let i = 0; i < weights.length - 1; i++) {
        prefix += weights[i]
        edges.push(box.left + box.width * prefix / total)
      }
    }
    edges.push(box.right)
  }
  if (edges.length === cols.length + 1) return edges
  const bounds = table.getBoundingClientRect()
  return Array.from({ length: cols.length + 1 }, (_, i) => bounds.left + bounds.width * i / cols.length)
}

export function currentWidths(table: HTMLElement, block: BlockRecord, styles?: BlockStyleAdapter): number[] {
  const stored = tableWidths(block.attrs, styles)
  if (stored) return stored
  const edges = columnEdges(table)
  return edges.slice(1).map((edge, index) => columnWidth(Math.abs(edge - edges[index]) || defaultColumnWidth))
}

/** 预览不触发历史和保存。取消时还原原有自动布局或显式宽度。 */
export function dragColumn(event: PointerEvent, table: HTMLElement, block: BlockRecord, index: number,
  commit: (widths: number[]) => void, done: () => void, styles?: BlockStyleAdapter): () => void {
  const widths = currentWidths(table, block, styles)
  const initial = widths[index]
  const rest = widths.reduce((sum, width) => sum + width, 0) - initial
  let preview: HTMLTableColElement | undefined
  const win = table.ownerDocument.defaultView!
  const pointer = event.pointerId
  const update = (next: PointerEvent) => {
    if (next.pointerId !== pointer) return
    const width = columnWidth(initial + next.clientX - event.clientX)
    if (width === widths[index]) return
    widths[index] = width
    // 第一次移动才锁定其他列，后续只改当前列和表格总宽度，不再读取布局。
    if (!preview) {
      projectWidths(table, block, widths, styles)
      preview = table.querySelectorAll<HTMLTableColElement>(':scope > colgroup > col')[index]
    } else {
      preview.style.width = width + 'px'
      table.style.width = rest + width + 'px'
    }
  }
  const cancel = () => {
    win.removeEventListener('pointermove', update)
    win.removeEventListener('pointerup', finish)
    win.removeEventListener('pointercancel', interrupt)
    win.removeEventListener('keydown', escape, true)
    win.removeEventListener('blur', cancel)
    table.removeEventListener('lostpointercapture', interrupt)
    if (table.hasPointerCapture?.(pointer)) table.releasePointerCapture(pointer)
    table.removeAttribute('data-drawma-resizing')
    projectWidths(table, block, undefined, styles)
    done()
  }
  const interrupt = (next: PointerEvent) => { if (next.pointerId === pointer) cancel() }
  const escape = (key: KeyboardEvent) => {
    if (key.key !== 'Escape') return
    key.preventDefault()
    key.stopPropagation()
    cancel()
  }
  const finish = (next: PointerEvent) => {
    if (next.pointerId !== pointer) return
    update(next)
    cancel()
    if (initial !== widths[index] && table.isConnected) commit(widths)
  }
  event.preventDefault()
  table.setPointerCapture?.(pointer)
  table.setAttribute('data-drawma-resizing', '')
  table.addEventListener('lostpointercapture', interrupt)
  win.addEventListener('pointermove', update)
  win.addEventListener('pointerup', finish)
  win.addEventListener('pointercancel', interrupt)
  win.addEventListener('keydown', escape, true)
  win.addEventListener('blur', cancel)
  return cancel
}
