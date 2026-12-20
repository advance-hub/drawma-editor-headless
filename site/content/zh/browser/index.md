# 浏览器编辑器

在一个空元素上挂载运行时。它负责可编辑 DOM、选区、原生输入和粘贴。把工具栏放在这个元素外面。下面的适配器接收[文档示例](../model/index.md)中的快照。

```ts
import { DocumentEngine, DocumentSession, type DocumentSnapshot } from '@drawma/editor-headless'
import { createEditorRuntime } from '@drawma/editor-headless/browser'

export function mount(host: HTMLElement, snapshot: DocumentSnapshot) {
  const engine = new DocumentEngine(snapshot)
  const session = DocumentSession.local(engine)
  const editor = createEditorRuntime(session.reader, host, {
    accessibleName: 'Field notes',
    execute: (ops, options) => session.execute(ops, options),
    undo: () => session.undo(),
    redo: () => session.redo(),
  })
  return {
    editor,
    save: () => engine.exportSnapshot(),
    dispose() {
      editor.dispose()
      session.dispose()
      engine.dispose()
    },
  }
}
```

## 连接工具栏

选中文字后调用 `editor.toggleMark('bold')`，或使用 `editor.formatBlocks({ type: 'heading', level: 2 })` 更改区块类型。在工具栏按下鼠标时阻止默认的焦点转移，以保留浏览器选区。同时保留键盘触发按钮的能力。

## 输入法与布局

在[旅行手记](../?example=basic#playground)中从右向左选中标题里的「富士山」，用拼音输入「湖畔」。先取消一次，标题应保留「富士山的清晨」。再输入并确认，标题变成「湖畔的清晨」。点一次撤销即可恢复原文和反选方向。也可以从第一段拖回标题，再试一次跨块替换。

把组字期间的拼音和候选留给浏览器处理。保存时读取 `engine.exportSnapshot()`，避免把候选词从 DOM 写进正文。移动键盘可能只触发输入事件，接入时保留运行时的 `beforeinput` 和 `input` 监听，不要再按每次按键重复提交。

组合输入被其他提交打断时，用 `onCompositionConflict` 或 `editor.drainCompositionConflicts()` 取回草稿，交由用户决定是否继续使用。配置 `viewport: { element: scroller }` 可以虚拟化根区块。滚动容器必须包住挂载元素，或与它是同一个元素。离屏区块可能尚未挂载。

用 `editor.updateOptions({ readOnly: true })` 即时切换只读界面。写入权限仍应在会话和存储层检查。组件卸载时调用返回的 `dispose()`。
