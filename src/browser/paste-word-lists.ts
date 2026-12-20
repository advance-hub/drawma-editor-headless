import type { Run } from '../core/index.ts'
import { orderedMarker, type Numbering } from '../list-numbering.ts'
import type { ListRow } from './block-fragment.ts'

/** 只信任首个可见文字所在的编号 span，不能用正文后面的 Ignore 删除前面的手写数字。 */
function automaticNumber(node: HTMLElement, marker: string): Numbering | undefined {
  let first: Node | undefined = node
  while (first?.nodeType === 1) {
    const element: HTMLElement = first as HTMLElement
    if (element.hidden || element.style.display === 'none') return
    if (element.localName === 'span' && /(?:^|;)\s*mso-list\s*:\s*Ignore\s*(?:;|$)/i.test(element.getAttribute('style') ?? '')) {
      if (element.textContent.trim() === marker) return orderedMarker(marker)
      return
    }
    first = Array.from(element.childNodes).find(child => child.nodeType === 1 || child.nodeType === 3 && child.textContent?.trim())
  }
}

/** Word 的 Symbol 字形和间隔常跨多个 span。只截掉前缀覆盖的文字，不改后续链接和标记。 */
function stripMarker(line: Run[], count: number): Run[] | undefined {
  let skip = count
  for (const [index, run] of line.entries()) {
    if (!('text' in run)) return
    if (skip < run.text.length) return [{ ...run, text: run.text.slice(skip) }, ...line.slice(index + 1)]
    skip -= run.text.length
    if (!skip) return line.slice(index + 1)
  }
}

interface Level {
  level: number
  next?: number
  style?: Numbering['numberingStyle']
}

export class WordLists {
  #group?: string
  #levels: Level[] = []

  reset() {
    this.#levels.length = 0
  }

  read(node: HTMLElement, line: Run[]): { line: Run[]; row: ListRow } | undefined {
    const info = /(?:^|;)\s*mso-list\s*:\s*(l\d+)\s+level(\d{1,2})(?:\s+(lfo\d+))?\s*(?:;|$)/i.exec(node.getAttribute('style') ?? '')
    const text = line.map(run => 'text' in run ? run.text : '\ufffc').join('')
    const match = /^[^\S\n]*(\S+)[^\S\n]+/.exec(text)
    if (!match) return
    const bullet = /^[·•◦▪‣⁃§\uf0b7]$/.test(match[1])
    const numbering = !bullet && info ? automaticNumber(node, match[1]) : undefined
    if (!bullet && !numbering) return
    const body = stripMarker(line, match[0].length)
    if (!body) return
    const key = info ? info[1] + '/' + (info[3] ?? '') : ''
    const level = info ? Number(info[2]) : 1
    if (this.#group !== key) this.reset()
    this.#group = key
    const levels = this.#levels
    while (levels.length && levels.at(-1)!.level > level) levels.pop()
    const previous = levels.at(-1)
    const first = previous?.level !== level || previous.next !== numbering?.start || previous.style !== numbering?.numberingStyle
    if (previous?.level === level) levels.pop()
    levels.push({ level, next: numbering && numbering.start + 1, style: numbering?.numberingStyle })
    return { line: body, row: { depth: levels.length - 1, list: first ? numbering ?? 'bullet' : undefined } }
  }
}
