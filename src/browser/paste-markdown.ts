import { hasCodeFence, markdownFragment, maxSourceLength, withinMarkdownBudget } from '../markdown/fragment.ts'
import type { Run } from '../core/index.ts'
import { isListRow, type PasteRow } from './block-fragment.ts'
import { safeLink } from './dom-text.ts'

export { fields, hasCodeFence } from '../markdown/fragment.ts'

// 同步粘贴只尝试短源码。普通文本不启动词法分析，语法高亮包装需有更强的块信号。
function candidate(text: string, html: string, cells: boolean): boolean {
  if (!text || text.length > maxSourceLength || html.length > 262144) return false
  const table = text.includes('|') && /^ {0,3}\|? *:?-+:? *\|[ |:-]*$/m.test(text)
  if (cells && !table) return false
  const fence = hasCodeFence(text)
  const block = /^ {0,3}(?:#{1,6}|>|[-*+]|\d{1,9}[.)])[ \t]+\S/gm
  if (html) {
    if (!table && !fence && !(block.test(text) && block.test(text))) return false
    if (!/<(?:pre|span|div)\b/i.test(html) ||
      /<(?!\/?(?:html|head|body|meta|div|span|br|pre|code)\b|!--)|\b(?:MsoNormal|WordSection|docs-internal-guid|data-block-type|data-slate-node)/i.test(html)) return false
  } else if (!table && !fence && !block.test(text) && !/\*\*|~~|\]\(|`[^\n`]+`|(?:^|\s)\*\S[^*\n]*\*/.test(text)) return false
  return withinMarkdownBudget(text)
}

/** 遇到无法表示的块时，把整个片段交还原剪贴板路径。 */
export function clipboardMarkdown(document: Document, text: string, html: string, target: 'blocks' | 'items' | 'cells'):
  { lines: Run[][]; rows?: PasteRow[] } | undefined {
  if (!candidate(text, html, target === 'cells')) return
  const fragment = markdownFragment(text, href => safeLink(document, href), true, target)
  if (!fragment) return
  const { lines, rows, formatted } = fragment
  if (target === 'cells' && rows.length !== 1) return
  if (rows.every(row => row === 'paragraph')) return formatted && !html ? { lines } : undefined
  if (target === 'items' && !rows.every(isListRow)) return
  return { lines, rows }
}
