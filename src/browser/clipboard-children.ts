import { portableContent, portableBlockAttrs, type ClipboardSession } from './clipboard-session.ts'
import type { BrowserTextStyles } from './runtime-configuration.ts'
import { documentFontScope, portableRuns } from '../codec/font.ts'
import { tableHeaders, type HeaderScope } from '../codec/table-format.ts'
import { blockLanguage } from '../codec/code-language.ts'
import { codeSettings } from '../codec/code-settings.ts'
import { blockIndent } from '../block-indent.ts'
import { clipboardElement } from './clipboard-element.ts'
import type { BlockRecord, DocumentReader, JsonObject, Operation, Point, Run } from '../core/index.ts'
import { clipboardMarker, clipboardNumbering, writeCodeSettings, type ClipboardList } from './block-fragment.ts'
import { htmlNumbering, listNumbering, resolvedNumbering } from '../list-numbering.ts'
import { fitClipboardLine, plainText, type ClipboardChild } from './clipboard.ts'
import { renderRun } from './dom-text.ts'

/** 宿主只应将可公开的内容放入 element 和 text。attrs 用于过滤内部片段的属性。 */
export type ClipboardBlockRenderer = (context: {
  readonly document: Document
  readonly engine: DocumentReader
  readonly block: BlockRecord
  readonly scope?: HeaderScope
  readonly leaf: boolean
  /** 显式选择的完整叶子块，表格、列表内随父级复制的子块不满足此条件。 */
  readonly standalone: boolean
}) => {
  element: HTMLElement
  text?: string
  attrs?: JsonObject
  /** 限制外发属性。如叶子块无法在缺少原始配置时重建，可改用可读段落。 */
  portableAttrs?: JsonObject
  portableText?: string
} | undefined

export interface ClipboardRenderOptions {
  readonly session?: ClipboardSession
  readonly clipboardBlock?: ClipboardBlockRenderer
  readonly textStyles?: BrowserTextStyles
}

export { plainText }

export function copyChildren(engine: DocumentReader, owner: string | readonly string[], host: HTMLElement, family: string | undefined, plain: string[],
  options?: ClipboardRenderOptions, selected?: ReadonlySet<string>, end?: Point) {
  const children: ClipboardChild[] = []
  function visit(id: string, parent: number, container: HTMLElement, headers?: ReadonlyMap<string, HeaderScope>,
    level?: ClipboardList) {
    if (children.length >= engine.limits.maxOperations) throw new Error('复制块过多，请缩小范围。')
    const block = engine.getBlock(id)!
    const { type, attrs } = block
    // 表格、列表的首行在父节点的文本槽。只为混排内容标记边界，普通子列表仍走列表粘贴。
    if ((container.localName === 'li' && type !== 'list') || container.localName === 'td' || container.localName === 'th') {
      container.dataset.drawmaMixed = 'true'
    }
    const detached = parent < 0 && typeof owner !== 'string'
    const definition = engine.schema.require(type)
    const slots = Object.keys(definition.slots ?? {})
    const leaf = !slots.length && !engine.getChildCount(id)
    const document = host.ownerDocument
    const scope = headers?.get(id)
    const rendered = options?.clipboardBlock?.({ document, engine, block, scope, leaf, standalone: detached && !selected && !end && leaf })
    const styles = options?.textStyles
    const { blockStyles } = engine
    const { quoteContainer } = definition
    const div = container.appendChild(rendered?.element ?? clipboardElement(document, block, scope, styles, blockStyles, quoteContainer))
    const tag = div.localName
    let code: JsonObject | undefined
    if (tag === 'pre') {
      if (end?.blockId !== id || end.offset === engine.getText(id, 'body')?.length) {
        code = codeSettings(attrs, styles?.readCodeTheme, styles?.codeFields, blockStyles)
        writeCodeSettings(div, code, styles?.codeFields)
      } else {
        // 仅复制部分代码时，不附带整块说明与折叠配置。
        const language = blockLanguage(attrs, blockStyles)
        const indent = blockIndent(attrs, blockStyles)
        code = { ...(language && { language }), ...(indent && { indent }) }
      }
    }
    // 单独复制子列表时，保留继承的编号方案，去掉不在复制范围内的祖先序号。
    const numbering = tag === 'ol' && (detached ? resolvedNumbering(engine, block) : listNumbering(attrs, engine.blockStyles))
    if (numbering && detached) delete numbering.ancestors
    const childList = numbering ? { numbering: clipboardNumbering(div, numbering, level), rank: 0 } : tag === 'li' ? level : undefined
    if (tag === 'li') clipboardMarker(div, level)
    if (tag === 'ul' && attrs.task === true) div.dataset.listType = 'task'
    if (tag === 'li' && container.dataset.listType === 'task') {
      const box = div.appendChild(host.ownerDocument.createElement('input'))
      box.type = 'checkbox'
      box.disabled = true
      box.defaultChecked = attrs.taskChecked === true
    }
    const texts: ClipboardChild['texts'] = Object.create(null)
    let copied = rendered?.attrs ?? attrs
    if (numbering && detached && numbering.numberingStyle && !listNumbering(attrs, engine.blockStyles)?.numberingStyle) {
      copied = { ...copied, numberingStyle: numbering.numberingStyle }
    }
    const visible = rendered?.portableAttrs ?? (rendered?.attrs ? undefined :
      portableBlockAttrs(type, copied, { document, blockStyles, quoteContainer, code }))
    const content = leaf ? rendered?.portableText ?? visible : visible
    const child = { parent, type, attrs: copied, texts, ...(content !== undefined && { [portableContent]: content }) }
    const index = children.push(child) - 1
    if (rendered?.text !== undefined) plain.push(rendered.text)
    for (const slot of slots) {
      const runs = portableRuns(engine, id, slot, id === end?.blockId && slot === end.slot
        ? engine.getText(id, slot)!.slice(0, end.offset) : engine.getText(id, slot)!.toRuns(), family)
      texts[slot] = [...runs]
      plain.push(plainText(runs))
      const line = div.appendChild(host.ownerDocument.createElement(tag === 'pre' ? 'code' : 'span'))
      if (code?.language) line.className = 'language-' + code.language
      line.style.whiteSpace = 'pre-wrap'
      for (const run of runs) line.append(renderRun(host.ownerDocument, run, options?.textStyles))
      if (id === end?.blockId && slot === end.slot) break
    }
    if (rendered?.text === undefined && leaf && type !== 'table-row') {
      // 未注册的叶子块不能猜测哪些属性允许对外展示。
      const text = '[' + type + ']'
      if (!rendered) div.textContent = text
      plain.push(text)
    }
    const childHeaders = type === 'table' ? tableHeaders(engine, block) : headers
    for (const child of engine.iterateChildren(id)) {
      if (selected && !selected.has(child)) break
      visit(child, index, div, childHeaders, childList)
    }
  }
  // 手柄复制单项时，外层列表由调用方按选中项的实际起点生成。
  const level = host.localName === 'ol' ? { numbering: htmlNumbering(host.getAttribute('start') ?? undefined,
    host.dataset.drawmaNumbering), rank: 0 } : undefined
  for (const child of typeof owner === 'string' ? engine.iterateChildren(owner) : owner) {
    if (selected && !selected.has(child)) break
    visit(child, -1, host, undefined, level)
  }
  return children
}

export function insertChildren(engine: DocumentReader, owner: string, ownerType: string, children: ClipboardChild[] | undefined,
  newId: () => string, add: (op: Operation) => void) {
  if (!children) return
  const ids: string[] = []
  let first: { id: string; type: string; body: Run[] } | undefined
  const scope = documentFontScope(engine)
  for (const { parent, type, attrs, texts } of children) {
    const container = engine.schema.get(parent < 0 ? ownerType : children[parent].type)?.children
    if (!container || (container.allowed && !container.allowed.includes(type)) || !engine.schema.get(type)) {
      throw new Error('当前文档不支持这类子块，已取消粘贴。')
    }
    const initialText: Record<string, Run[]> = Object.create(null)
    for (const [name, runs] of Object.entries(texts)) {
      const slot = engine.schema.slot(type, name)
      if (!slot) throw new Error('子块的文本槽不兼容，已取消粘贴。')
      initialText[name] = fitClipboardLine(runs, slot, scope)
    }
    const id = newId()
    first ??= { id, type, body: initialText.body ?? [] }
    add({ kind: 'block.insert', parent: parent < 0 ? owner : ids[parent], before: null,
      record: { id, type, attrs }, initialText })
    ids.push(id)
  }
  return first
}
