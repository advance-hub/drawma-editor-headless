// Copyright (c) 2026 Drawma Editor contributors · 禁止商用 · Noncommercial use only
// https://advance-hub.github.io/drawma-editor-headless/LICENSE.txt
import { defaultSchema, type JsonObject } from '@drawma/editor-headless'
import type { DocumentExtension } from '@drawma/editor-headless/editor'
import type { NodeViewContext, NodeViewFactory } from '@drawma/editor-headless/browser'

export const checkItemRelease = { id: 'travel.check-item', version: 1 }

const validateAttrs = (attrs: JsonObject) => Object.hasOwn(attrs, 'checked') && typeof attrs.checked === 'boolean'

export const CheckItemExtension: DocumentExtension = {
  contractVersion: 1,
  // 测试核对上面校验器源码行的 SHA-256，视图和命令不影响文档身份。
  validatorDigest: '5208d56f4ad2a5cee4c7bd0a26f1089030773ebb3450e8746963c3e3c2ef8810',
  schema: { type: 'check-item', slots: defaultSchema.require('paragraph').slots, validateAttrs },
  commands: {
    toggle(_, block) {
      return [{ kind: 'block.setAttrs', id: block.id, patch: { set: { checked: !block.attrs.checked } } }]
    },
  },
}

let nextSlot = 0

export function checkItemView(label: string): NodeViewFactory {
  return context => {
    const { document } = context
    const dom = document.createElement('div')
    dom.className = 'check-item'
    const button = dom.appendChild(document.createElement('button'))
    button.className = 'check-toggle'
    button.type = 'button'
    button.setAttribute('contenteditable', 'false')
    button.setAttribute('role', 'checkbox')
    button.setAttribute('aria-label', label)
    const body = dom.appendChild(document.createElement('p'))
    // 同一文档可同时挂载编辑与预览视图，朗读时应引用本视图的实时文本。
    do { body.id = 'drawma-check-' + ++nextSlot } while (document.getElementById(body.id))
    button.setAttribute('aria-describedby', body.id)

    function render(next: NodeViewContext) {
      const checked = next.block.attrs.checked
      dom.dataset.checked = String(checked)
      button.setAttribute('aria-checked', String(checked))
      button.textContent = checked ? '✓' : ''
      button.disabled = next.readOnly || !next.editor
      button.onclick = button.disabled ? null : () => {
        // 提交可能恢复上次的正文选区，键盘操作要把焦点留在勾选按钮。
        const focused = button.matches(':focus')
        next.editor?.dispatch('check-item.toggle', { blockId: next.block.id })
        if (focused) button.focus({ preventScroll: true })
      }
    }

    render(context)
    return {
      dom, contentSlots: { body },
      // Enter 和空格由原生按钮生成一次 click，正文编辑器不再解释这些按键。
      stopEvent: event => event.target === button,
      update(_, next) { render(next); return true },
      destroy() { button.onclick = null },
    }
  }
}
