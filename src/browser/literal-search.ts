import type { DocumentReader } from '../core/index.ts'
import { documentTextSlots, type LogicalSelection } from './text-traversal.ts'

export interface BrowserFindOptions {
  readonly caseSensitive?: boolean
  readonly wholeWord?: boolean
  readonly limit?: number
}

export function findDocumentText(engine: DocumentReader, query: string, options: BrowserFindOptions = {}): LogicalSelection[] {
  const limit = options.limit ?? 100
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > 1000) throw new RangeError('Document find limit must be between 0 and 1000')
  if (!limit) return []
  const results: LogicalSelection[] = []
  for (const match of documentMatches(engine, query, options)) {
    results.push(match)
    if (results.length === limit) break
  }
  return results
}

export function findPattern(query: string, options: Omit<BrowserFindOptions, 'limit'>) {
  if (!query || query.length > 4096 || !query.isWellFormed()) return
  const regexSyntax = '^$\\.*+?()[]{}|'
  const literal = Array.from(query, (char) => regexSyntax.includes(char) ? '\\' + char : char).join('')
  return new RegExp(options.wholeWord ? `\\b${literal}\\b` : literal, options.caseSensitive ? 'gu' : 'giu')
}

export function* documentMatches(engine: DocumentReader, query: string, options: Omit<BrowserFindOptions, 'limit'>): Generator<LogicalSelection> {
  const pattern = findPattern(query, options)
  if (!pattern) return
  for (const { blockId, slot, text } of documentTextSlots(engine)) {
    for (const match of text.matchAll(pattern)) {
      yield {
        anchor: { blockId, slot, offset: match.index, assoc: 1 },
        focus: { blockId, slot, offset: match.index + match[0].length, assoc: -1 },
      }
    }
  }
}
