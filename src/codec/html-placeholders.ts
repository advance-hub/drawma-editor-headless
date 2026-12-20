/** 编辑器用下面的节点承载光标，HTML 剪贴板和快照导入都只读取正文。 */
export function isHtmlEditorPlaceholder(tag: string, attribute: (name: string) => string | null | undefined): boolean {
  if (tag === 'br') {
    return attribute('data-drawma-placeholder') != null ||
      (attribute('class') ?? '').split(/[\t\n\f\r ]+/).includes('ProseMirror-trailingBreak')
  }
  if (tag !== 'span') return false
  const zeroWidth = attribute('data-slate-zero-width')
  return zeroWidth === 'z' || zeroWidth === 'n'
}
