import { DocumentError, type DocumentSnapshot, type Mark, type RichTextSlice } from '../core/index.ts'
import { codeLanguage } from '../codec/code-language.ts'
import { maxSourceLength } from './fragment.ts'

function delimiter(text: string, min: number): string {
  let size = min
  for (const match of text.matchAll(/`+/g)) size = Math.max(size, match[0].length + 1)
  return '`'.repeat(size)
}

function literal(text: string): string {
  // 保留正文中的特殊字符，避免二次导入时将普通段落变成块标记或自动链接。
  return text.replace(/[\\`*_~[\]<>|#&@]/g, '\\$&')
    .replace(/^( {0,3}(?:\d{1,9})?)([-+=.)])/gm, '$1\\$2')
    .replace(/(https?|ftp):\/\//gi, '$1\\://').replace(/www\./gi, 'www\\.')
}

function markers(mark: Mark): [string, string] {
  switch (mark.type) {
    case 'bold': return ['**', '**']
    case 'italic': return ['*', '*']
    case 'strike': return ['~~', '~~']
    case 'link': {
      const href = mark.attrs?.href
      if (typeof href === 'string' && !/[<>]/.test(href)) return ['[', '](<' + href + '>)']
    }
  }
  throw new DocumentError('schema', 'Markdown 不支持此标记 ' + mark.type)
}

function inline(runs: RichTextSlice): string {
  // 相邻片段复用外层链接与标记，避免把嵌套格式拼成一串有歧义的星号。
  const open: [string, string][] = []
  const parts: string[] = []
  for (const run of runs) {
    if (!('text' in run)) throw new DocumentError('schema', 'Markdown 不支持此内联原子 ' + run.atomType)
    const next: [string, string][] = []
    let code = false
    for (const mark of run.marks ?? []) {
      if (mark.type === 'code') code = true
      else if (mark.type === 'link') next.unshift(markers(mark))
      else next.push(markers(mark))
    }
    let same = 0
    while (same < next.length && next[same][1] === open[same]?.[1]) same++
    while (open.length > same) parts.push(open.pop()![1])
    for (const pair of next.slice(same)) {
      open.push(pair)
      parts.push(pair[0])
    }
    if (code) {
      const ticks = delimiter(run.text, 1)
      const pad = /^`|`$/.test(run.text) || /^ .* $/.test(run.text) && run.text.trim() ? ' ' : ''
      parts.push(ticks, pad, run.text, pad, ticks)
    } else parts.push(literal(run.text))
  }
  while (open.length) parts.push(open.pop()![1])
  return parts.join('')
}

export function writeMarkdown(snapshot: DocumentSnapshot): string {
  const { blocks, children, texts, rootId } = snapshot
  const rows = (id: string) => children[id] ?? []
  const body = (id: string) => texts[id]?.body ?? []
  const text = (id: string) => inline(body(id))
  let remaining = maxSourceLength
  for (const id of Object.keys(blocks)) {
    for (const run of body(id)) if ('text' in run) remaining -= run.text.length
    if (remaining < 0) throw new DocumentError('limit', 'Markdown 超出同步编码预算')
  }

  function list(id: string): string {
    const { ordered, task, start } = blocks[id].attrs
    return rows(id).map((item, i) => {
      const prefix = ordered ? String(Number(start ?? 1) + i) + '. ' : '- '
      const checked = task ? (blocks[item].attrs.taskChecked ? '[x] ' : '[ ] ') : ''
      const content = [checked + text(item), ...rows(item).map(list)].join('\n')
      return prefix + content.replaceAll('\n', '\n' + ' '.repeat(prefix.length))
    }).join('\n')
  }

  function table(id: string): string {
    const lines: string[] = []
    for (const [i, row] of rows(id).entries()) {
      lines.push('| ' + rows(row).map(text).join(' | ') + ' |')
      if (i === 0) {
        const separator = rows(row).map(cell => {
          const align = blocks[cell].attrs.align
          return align === 'center' ? ':---:' : align === 'right' ? '---:' : align === 'left' ? ':---' : '---'
        })
        lines.push('| ' + separator.join(' | ') + ' |')
      }
    }
    return lines.join('\n')
  }

  return rows(rootId).map(id => {
    const { type, attrs } = blocks[id]
    switch (type) {
      case 'paragraph': return text(id)
      case 'heading': return '#'.repeat(Number(attrs.level ?? 2)) + ' ' + text(id)
      case 'quote': return text(id).replace(/^/gm, '> ')
      case 'list': return list(id)
      case 'table': return table(id)
      case 'code': {
        const code = body(id).map(run => 'text' in run ? run.text : '').join('')
        const fence = delimiter(code, 3)
        return fence + (codeLanguage(attrs.language) ?? '') + '\n' + code + '\n' + fence
      }
      default: throw new DocumentError('schema', 'Markdown 不支持此块 ' + type)
    }
  }).join('\n\n')
}
