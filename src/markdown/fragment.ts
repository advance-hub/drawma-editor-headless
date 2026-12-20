import { Lexer, type MarkedToken, type Token, type Tokens } from 'marked'
import { codeLanguage } from '../codec/code-language.ts'
import type { Mark, Run } from '../core/index.ts'

export type MarkdownRow = 'paragraph' | { type: 'heading'; level: number } | { type: 'quote' }
  | { type: 'code'; language?: string } | { type: 'table'; cells: Run[][][]; align: (string | null)[] }
  | { depth: number; list?: 'bullet' | 'task' | { start: number }; checked?: boolean }

export const maxSourceLength = 32768

export function hasCodeFence(text: string): boolean {
  if (text.length > maxSourceLength) return false
  const fence = /^ {0,3}(`{3,}|~{3,})/m.exec(text)
  if (!fence) return false
  const end = text.indexOf('\n', fence.index)
  if (end < 0 || text.slice(fence.index, end).includes('\t')) return false
  for (const match of text.slice(end + 1).matchAll(/^ {0,3}(`+|~+)[ \t]*$/gm)) {
    if (match[1].startsWith(fence[1])) return true
  }
  return false
}

export function withinMarkdownBudget(text: string): boolean {
  if (text.length > maxSourceLength) return false
  if (/^[ \t>]{96}/m.test(text) || (text.match(/\r\n?|\n/g)?.length ?? 0) >= 2048) return false
  // marked 会在分词时按表头补格。先限制潜在矩阵，避免很宽的表头放大后续短行。
  if (text.includes('|')) {
    let width = 0, cost = 0
    for (const line of text.split(/\r\n?|\n/)) {
      if (!line.trim()) width = 0
      else if (line.includes('|') && /^[ |:\t-]+$/.test(line)) width = Math.max(width, (line.match(/-+/g) ?? []).length)
      cost += width
      if (width > 256 || cost > 10000) return false
    }
  }
  return true
}

/** 奇数个反斜杠转义管道。首尾边界可省略，连续分隔符保留空格子。 */
export function fields(line: string): string[] {
  const source = line.trim()
  const result: string[] = []
  let start = source.startsWith('|') ? 1 : 0
  let escaped = false
  for (let i = start; i < source.length; i++) {
    if (source[i] === '|' && !escaped) {
      result.push(source.slice(start, i).trim())
      start = i + 1
    }
    escaped = source[i] === '\\' && !escaped
  }
  if (start < source.length) result.push(source.slice(start).trim())
  return result
}

/** 只读取内建令牌，不渲染 HTML。剪贴板和文档导入各自决定链接策略及不支持内容的处理。 */
export function markdownFragment(text: string, link: (href: string) => string | undefined, gfm: boolean,
  target: 'document' | 'blocks' | 'items' | 'cells') {
  const lines: Run[][] = []
  const rows: MarkdownRow[] = []
  let cellCount = 0
  let formatted = false
  function inline(tokens: Token[], line: Run[], marks: Mark[] = []): boolean {
    if (marks.length > 16) return false
    for (const token of tokens as MarkedToken[]) {
      switch (token.type) {
        // 宽松列表把复选框放进首段，状态由所属条目统一写入。
        case 'checkbox': break
        case 'text':
        case 'escape':
        case 'br':
        case 'codespan': {
          const value = token.type === 'br' ? '\n' : token.text
          const styles = token.type === 'codespan' ? [...marks, { type: 'code' }] : marks
          if (styles.length) formatted = true
          if (value) line.push(styles.length ? { text: value, marks: styles } : { text: value })
          break
        }
        case 'link': {
          if (target === 'document' && (token.title || !token.text)) return false
          const href = link(token.href)
          if (!href || !inline(token.tokens, line, [...marks, { type: 'link', attrs: { href } }])) return false
          break
        }
        case 'strong':
        case 'em':
        case 'del': {
          const type = token.type === 'strong' ? 'bold' : token.type === 'em' ? 'italic' : 'strike'
          if (!inline(token.tokens, line, [...marks, { type }])) return false
          break
        }
        default: return false
      }
    }
    return true
  }

  function body(tokens: Token[], line: Run[], depth?: number): boolean {
    let nested = false
    for (const token of tokens as MarkedToken[]) {
      if (token.type === 'space' || token.type === 'checkbox') continue
      if (token.type === 'list' && depth !== undefined) {
        if (!list(token, depth + 1)) return false
        nested = true
      } else {
        if (nested || token.type !== 'paragraph' && token.type !== 'text' || !token.tokens) return false
        if (line.length) line.push({ text: '\n\n' })
        if (!inline(token.tokens, line)) return false
      }
    }
    return true
  }

  function list(token: Tokens.List, depth: number): boolean {
    if (depth >= 32) return false
    // 按相邻待办状态分组，切回编号时计入中间待办占用的位置。
    for (const [i, item] of token.items.entries()) {
      const first = !i || item.task !== token.items[i - 1].task
      const kind = item.task ? 'task' : token.ordered ? { start: Math.max(1, Number(token.start)) + i } : 'bullet'
      rows.push({ depth, list: first ? kind : undefined, checked: item.checked })
      const line: Run[] = []
      lines.push(line)
      if (!body(item.tokens, line, depth)) return false
    }
    return true
  }

  function table(token: Tokens.Table): boolean {
    // marked 会截断比表头长的行。按最宽行恢复多出的列。
    const source = token.raw.trimEnd().split('\n').slice(2)
    if (source.length !== token.rows.length) return false
    const extras = source.map(line => fields(line).slice(token.header.length))
    const width = token.header.length + Math.max(0, ...extras.map(row => row.length))
    cellCount += width * (source.length + 1)
    if (width > 256 || cellCount > 10000) return false
    const cells: Run[][][] = []
    for (const [y, row] of [token.header, ...token.rows].entries()) {
      const values: Run[][] = []
      for (let x = 0; x < width; x++) {
        const runs: Run[] = []
        const extra = extras[y - 1]?.[x - token.header.length]
        const tokens = row[x]?.tokens ?? (extra ? Lexer.lexInline(extra.replace(/\\\|/g, '|'), { gfm }) : [])
        if (!inline(tokens, runs)) return false
        values.push(runs)
      }
      cells.push(values)
    }
    rows.push({ type: 'table', cells, align: token.align })
    // 自定义宿主若未注册表格，块写入会退回线性正文，不能吞掉整张表。
    lines.push([{ text: token.raw.trimEnd() }])
    return true
  }

  try {
    for (const token of Lexer.lex(text.toWellFormed(), { gfm }) as MarkedToken[]) {
      if (token.type === 'space') continue
      if (token.type === 'table') {
        if (target === 'items' || !table(token)) return
        continue
      }
      if (target === 'cells') return
      if (token.type === 'list') {
        if (!list(token, 0)) return
        continue
      }
      const line: Run[] = []
      if (token.type === 'paragraph' || token.type === 'heading') {
        if (!inline(token.tokens, line)) return
        rows.push(token.type === 'paragraph' ? 'paragraph' : { type: 'heading', level: token.depth })
      } else if (token.type === 'blockquote') {
        if (!body(token.tokens, line)) return
        rows.push({ type: 'quote' })
      } else if (token.type === 'code') {
        if (token.codeBlockStyle !== 'indented' && !hasCodeFence(token.raw)) return
        if (token.text) line.push({ text: token.text })
        const language = codeLanguage(token.lang?.split(/\s/, 1)[0])
        if (target === 'document' && token.lang && token.lang !== language) return
        rows.push({ type: 'code', language })
      } else return
      lines.push(line)
    }
  } catch {
    return
  }
  return { lines, rows, formatted }
}
