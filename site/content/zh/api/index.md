# API 速查

包提供 16 个公共入口。第一张表中的 12 个入口无需 DOM。使用时把路径后缀加到包名后面。

## 模型与会话

| 导入路径 | 用途 |
| --- | --- |
| `@drawma/editor-headless` | DocumentEngine、DocumentSession、命令和核心类型 |
| `/core` | 文档模型、TextBuffer、PositionMapping |
| `/core/validation` | 模型校验 |
| `/session` | 本地编辑会话与状态订阅 |
| `/history` | DocumentHistory 与 PositionTimeline |
| `/extensions` | DocumentExtensionRegistry 与扩展清单 |
| `/editor` | createEditor、StandardKit、HistoryPlugin、插件生命周期 |
| `/markdown` | parseMarkdown、serializeMarkdown、MarkdownPlugin |
| `/clipboard` | ClipboardCodec 纯文本和片段校验 |
| `/comments` | AnnotationStore、CommentPlugin 本地评论 |
| `/reactive` | ReactiveDocument 与计算值 |
| `/derived` | DocumentIndexes、提纲与差异历史 |

## 浏览器与 React

| 路径后缀 | 用途 |
| --- | --- |
| `/browser` | mountDOMEditor、NodeViews、AtomView、BrowserClipboardPlugin、createEditorRuntime |
| `/browser/runtime` | 与 `/browser` 相同的运行时 |
| `/browser/commands` | 文本、列表和表格命令工具 |
| `/react` | useEditorView、useDrawmaEditor、useDocumentValue |

## 常见调用

```ts
const snapshot = engine.exportSnapshot()
const canUndo = session.canUndo
const text = session.reader.getText('p', 'body')?.plainText()
const hit = editor.findMatch('Fuji', 0)
if (hit) editor.setSelection(hit.selection)
```

本地会话的撤销跨越外部修改时可能返回历史冲突，请检查返回值。构建包后可查看 `dist/index.d.ts` 和对应入口的声明，也可以[浏览源码](https://github.com/advance-hub/drawma-editor-headless/tree/main/src)。
