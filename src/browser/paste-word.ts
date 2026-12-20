const metadata = new Set([
  'w:worddocument', 'w:latentstyles', 'w:compatibility', 'o:documentproperties', 'o:customdocumentproperties',
  'o:officedocumentsettings',
])

/** Word 的私有 CSS 声明不会出现在浏览器解析后的 CSSStyleDeclaration 中。 */
export function wordHeading(node: HTMLElement): number | undefined {
  if (node.localName !== 'p') return
  const outline = /(?:^|;)\s*mso-outline-level\s*:\s*([1-6])\s*(?:!important\s*)?(?:;|$)/i.exec(node.getAttribute('style') ?? '')
  const level = outline ?? /(?:^|\s)MsoHeading([1-6])(?:\s|$)/i.exec(node.getAttribute('class') ?? '')
  return level ? Number(level[1]) : undefined
}

/** 只在惰性片段中清理已识别的 Word 数据，保留列表前缀、公式及文字格式供后续白名单解析。 */
export function prepareWord(root: DocumentFragment, html: string): boolean {
  let word = /<html\b[^<>]*\sxmlns:w\s*=|<w:WordDocument\b/i.test(html)
  if (!word && !/MsoListParagraph|MsoNormal|WordSection|mso-list|MsoHeading|mso-outline-level/i.test(html)) return false

  const discard: Element[] = []
  let visited = 0
  // 与 HTML 解析器使用相同预算。先完成检查再修改，避免对未确认来源的片段误删。
  function scan(node: Node, depth: number): boolean {
    if (++visited > 50_000 || depth > 96) throw new Error('Clipboard HTML exceeds the editor structure limit')
    if (node.nodeType === 3) return !node.nodeValue?.trim()
    if (node.nodeType !== 1) return node.nodeType === 8
    const element = node as HTMLElement
    const tag = element.localName
    if (!word && tag === 'p') {
      word = /MsoListParagraph|(?:^|\s)MsoNormal(?:\s|$)/i.test(element.getAttribute('class') ?? '') ||
        /mso-list/i.test(element.getAttribute('style') ?? '') || !!wordHeading(element)
    }
    if (!word && tag === 'div') word = /WordSection/i.test(element.getAttribute('class') ?? '')

    let blank = true
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (!scan(child, depth + 1)) blank = false
    }
    if (metadata.has(tag) || (tag === 'o:p' || tag === 'xml') && blank) {
      discard.push(element)
      return true
    }
    // 空白 span 可能只是 o:p 的样式包装。不可据 textContent 为空就丢掉换行、公式等节点。
    return tag === 'span' && blank
  }
  for (let child = root.firstChild; child; child = child.nextSibling) scan(child, 0)
  if (word) for (const element of discard) element.remove()
  return word
}
