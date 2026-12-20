# 自定义区块

[打开清单演示](../?example=block#playground)，勾选「带上一壶热茶」，在「快照」里查看 `blocks.tea.attrs.checked`。把「热茶」改成「咖啡」，再看 `texts.tea.body`。勾选状态和文字各自保存在区块属性和文本槽里。

## 从一个计数器开始

先用一个数字看清自定义命令如何工作。`increment` 读出计数并返回一次属性修改，`session.apply` 提交这次修改。按[快速开始](../start/index.md)安装依赖后，把代码保存为仓库根目录的 `counter.ts`。执行 `node counter.ts`，输出依次为 `1` 和 `0`。

```ts
import { DocumentEngine, DocumentSession } from '@drawma/editor-headless'
import { DocumentExtensionRegistry } from '@drawma/editor-headless/extensions'

const registry = await DocumentExtensionRegistry.create([{
  schema: { type: 'counter' },
  contractVersion: 1,
  commands: {
    increment(reader, block) {
      const count = Number(reader.getAttr(block.id, 'count'))
      return [{ kind: 'block.setAttrs', id: block.id,
        patch: { set: { count: count + 1 } } }]
    },
  },
}], { id: 'notes.counter', version: 1 })

const engine = new DocumentEngine({
  schemaVersion: registry.schema.version,
  schemaBundle: registry.manifest.identity,
  documentId: 'notes', rootId: 'page',
  blocks: {
    page: { type: 'page', attrs: {} },
    c: { type: 'counter', attrs: { count: 0 } },
  },
  children: { page: ['c'] }, texts: {},
}, { schema: registry.schema })
const session = DocumentSession.local(engine)
try {
  session.apply(registry.plan(session.reader, 'c', 'increment'))
  console.log(session.reader.getAttr('c', 'count'))
  session.undo()
  console.log(session.reader.getAttr('c', 'count'))
} finally {
  session.dispose()
  engine.dispose()
}
```

## 给清单项加上正文

[清单项模板](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/check-item.ts)里的 `CheckItemExtension` 复用段落的文本槽，要求 `checked` 为布尔值，并提供 `toggle` 命令。用 `createEditor` 组合区块扩展和会话历史，编辑器会替你创建注册表。

把下面的代码保存为仓库根目录的 `try-checklist.ts`，执行 `node try-checklist.ts`。勾选后输出 `true`，撤销后输出 `false`。

```ts
import { createEditor, HistoryPlugin } from '@drawma/editor-headless/editor'
import { CheckItemExtension, checkItemRelease } from './examples/check-item.ts'

const editor = await createEditor({
  extensions: [CheckItemExtension],
  release: checkItemRelease,
  plugins: [HistoryPlugin()],
  document: schema => ({
    schemaVersion: schema.version,
    schemaBundle: schema.bundle,
    documentId: 'trip',
    rootId: 'page',
    blocks: {
      page: { type: 'page', attrs: {} },
      tea: { type: 'check-item', attrs: { checked: false } },
    },
    children: { page: ['tea'] },
    texts: { tea: { body: [{ text: 'Pack tea' }] } },
  }),
})

try {
  editor.dispatch('check-item.toggle', { blockId: 'tea' })
  console.log(editor.reader.getAttr('tea', 'checked'))
  editor.commands.undo()
  console.log(editor.reader.getAttr('tea', 'checked'))
} finally {
  editor.destroy()
}
```

`check-item.toggle` 由区块类型和命令名组成。`blockId` 指向具体的清单项。给其他类型的区块发送这条命令会被拒绝。

## 让复选框和正文分别响应输入

在浏览器中，把上面例子的 `try` 和 `finally` 部分换成 `const view = mountChecklist(editor, host)`。`host` 是页面上一个空元素。将下面的函数添加到同一文件，和清单项模板一起打包。

```ts
import type { Editor } from '@drawma/editor-headless/editor'
import { mountDOMEditor } from '@drawma/editor-headless/browser'
import { checkItemView } from './examples/check-item.ts'

export function mountChecklist(editor: Editor, host: HTMLElement) {
  return mountDOMEditor(editor, {
    host,
    nodeViews: { 'check-item': checkItemView('切换完成状态') },
  })
}
```

按钮获得焦点后，按空格或 Enter 会执行同一条命令。`stopEvent` 把按钮事件留给原生控件。只读视图会禁用按钮。用 `.check-item[data-checked="true"]` 设置已完成样式，`aria-checked` 会随撤销和重做同步变化。

在 `contentSlots.body` 里返回空元素，让编辑器维护正文、选区和输入法。属性变化时，`update` 返回 `true` 复用节点，返回 `false` 则重新创建。用 `destroy` 清理节点监听。界面卸载时调用 `view.destroy()`，关闭文档时调用 `editor.destroy()`。

改成其他类型的节点时，允许子块的节点可以用 `childrenHost` 提供独立空容器。用 `selectNode` 和 `deselectNode` 跟随选区焦点，`ignoreMutation` 仅忽略装饰区的额外测量。行内对象可用 `atomViews` 定制显示。

React 19 可以用 `useEditorView(editor, { nodeViews })` 获取回调 ref，保持 `nodeViews` 引用稳定即可。已有的嵌入式 `renderers`、`createEditorRuntime` 与 `useDrawmaEditor` 仍可使用。

## 保存和重开

用 `editor.reader.exportSnapshot()` 保存完整快照。重开时保留相同的 `extensions` 和 `release`，将原快照作为 `document` 传入，保留它的 `schemaBundle`。已有的 `DocumentEngine` 应用也可以像计数器示例那样重建注册表并传入 `registry.schema`。

修改校验逻辑时，按[模板测试](https://github.com/advance-hub/drawma-editor-headless/blob/main/__tests__/check-item.test.ts)更新 `validatorDigest`。文档结构变化时，为新规则分配新版本并迁移旧数据。按钮文案和样式可以独立修改。请勿把应用密钥放入区块属性或剪贴板。

## 给现有段落加命令

如果只想给第一段加一个感叹号，可以直接注册行为插件。下面的 Node.js 示例依次输出 `Hello!` 和 `Hello`。

```ts
import { createEditor, HistoryPlugin, StandardKit } from '@drawma/editor-headless/editor'
import { parseMarkdown, serializeMarkdown } from '@drawma/editor-headless/markdown'

const editor = await createEditor({
  document: parseMarkdown('Hello'),
  extensions: [StandardKit],
  plugins: [HistoryPlugin(), {
    key: 'punctuation',
    setup() {
      return {
        commands: {
          exclaim(reader) {
            const id = reader.getChildren(reader.rootId)[0]
            const length = reader.getText(id, 'body')!.length
            return [{ kind: 'text.delta', id, slot: 'body',
              delta: [{ retain: length }, { insert: '!' }] }]
          },
        },
        keymap: { 'Mod+K': 'exclaim' },
      }
    },
  }],
})
try {
  editor.commands.exclaim()
  console.log(serializeMarkdown(editor.reader.exportSnapshot()))
  editor.commands.undo()
  console.log(serializeMarkdown(editor.reader.exportSnapshot()))
} finally {
  editor.destroy()
}
```

`StandardKit` 使用默认模型，已包含表格和行内公式。更多关于状态、快捷键和清理的用法，见[插件模板](../plugins/index.md)。
