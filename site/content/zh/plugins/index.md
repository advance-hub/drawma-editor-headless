# 插件开发

[打开手记演示](../?example=plugin#playground)，写一句提醒，点击「追加」。在新段落末尾输入一个字，再撤销两次。第一次撤销文字修改，第二次移除刚追加的段落。观察「插件状态」里的 `notes.blocks` 在哪一步发生变化。

## 在 Node.js 中运行

[手记插件模板](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/note-plugin.ts)用普通段落保存提醒。即使下次打开快照时没有加载插件，读者仍能看到手记。

按[快速开始](../start/index.md)安装依赖后，将下面的代码保存到仓库根目录的 `try-notes.ts`，运行 `node try-notes.ts`。

```ts
import { createEditor, HistoryPlugin } from '@drawma/editor-headless/editor'
import { parseMarkdown } from '@drawma/editor-headless/markdown'
import { NotePlugin, type NoteState } from './examples/note-plugin.ts'

const editor = await createEditor({
  document: parseMarkdown('Packing list'),
  plugins: [HistoryPlugin(), NotePlugin({ text: () => 'Pack tea' })],
})

const count = () => editor.getPluginState<NoteState>('notes')?.blocks
try {
  console.log(count())
  editor.commands.appendNote()
  console.log(count())
  editor.commands.undo()
  console.log(count())
  editor.commands.redo()
  console.log(count())
} finally {
  editor.destroy()
}
```

终端依次输出 `1`、`2`、`1`、`2`。`blocks` 统计根节点的所有直接子块，包括原来的段落。`HistoryPlugin()` 使用当前会话的历史，追加手记只占一次撤销。

## 接入输入框

在应用里把 `text: () => 'Pack tea'` 换成 `text: () => field.value`，其中 `field` 是输入框。每次调用 `editor.commands.appendNote()` 时才读取内容，按钮和快捷键可以共用这条命令。

- 首尾空白会被移除。剩余文本须为单行，长度为 1 至 120 个 UTF-16 码元。校验失败会抛出 `DocumentError`，保留输入框内容便于用户修改。
- 模板默认快捷键是 `Mod+Shift+K`。在线演示设置了 `shortcut: 'F2'`。填好手记后，把光标放在编辑器正文里，按 F2 追加。部分笔记本需要按 Fn + F2，也可以直接点击「追加」。
- 若只想先预览，调用 `editor.plan('appendNote')` 查看操作。通过 `editor.apply(plan)` 提交。文档修订变化后要重新规划，输入框内容变化时也要重新读取。

## 改成自己的插件

从 `setup` 开始。每个编辑器都会调用一次它，适合存放本实例的状态。`commands` 返回操作数组，由会话一起提交。模板为新段落分配 ID 时还会跳过已删除的编号。

`state.init` 读取初始数量。每次提交后，`state.apply` 从当前文档重新取数，所以撤销、重做和直接编辑都会反映到计数里。各插件状态更新完毕后才调用 `onCommit`。需要绑定视图事件时，在 `mount` 里注册并返回清理函数。用 `destroy` 释放插件自己持有的资源。

同一编辑器内，插件 `key` 和命令名都要唯一。用 `requires` 声明依赖，`conflicts` 声明互斥插件。满足依赖后，优先级高的插件先初始化，同优先级按注册顺序排列。快捷键和输入规则取首个匹配。当前插件 API 版本为 1，只加载可信代码。

## 组合其他能力

用 `presets` 把常用扩展和插件一起注册。已有会话的应用可以用 `createEditor({ session, registry, plugins })` 借用它，关闭时由宿主释放会话。切换文档引擎后需要重建编辑器。

- `/markdown` 提供导入、导出和 `MarkdownPlugin()` 行首输入规则。同步输入最多 32,768 个 UTF-16 码元、2,047 个换行、256 列、10,000 格。无法保留格式时会拒绝导出，长期存储请用原生快照。
- `/clipboard` 的 `ClipboardCodec` 编码可见纯文本并校验基础片段。浏览器负责富文本过滤和附件传输。
- `/comments` 的 `CommentPlugin({ store: new AnnotationStore() })` 把评论保存在正文之外。用同一个 store 创建、回复和解决评论，读取 `getState().threads` 中的 `anchor.segments` 绘制标记。原文被全部删除或修订不连续时，锚点会脱离。

需要把完成状态也写进文档时，可参考[自定义清单项](../extensions/index.md)。
