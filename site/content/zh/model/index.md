# 文档模型

快照中的 `blocks` 按 ID 保存区块，`children` 里的数组决定子块顺序，`texts` 保存文本槽中的文字和格式。例子里的段落 ID 是 `p`，只有一个名为 `body` 的正文槽。

## 修改段落

在仓库中保存为 `edit.ts`，运行 `node edit.ts`。一次 `session.execute` 调用一起提交整组操作。验证失败时，引擎会拒绝整个事务。

```ts
import { DocumentEngine, DocumentSession } from '@drawma/editor-headless'

const engine = new DocumentEngine({
  schemaVersion: 1, documentId: 'travel', rootId: 'root',
  blocks: {
    root: { type: 'page', attrs: {} },
    p: { type: 'paragraph', attrs: {} },
  },
  children: { root: ['p'] },
  texts: { p: { body: [{ text: 'Fuji' }] } },
})
const session = DocumentSession.local(engine)
try {
  session.execute([{
    kind: 'text.delta', id: 'p', slot: 'body',
    delta: [{ retain: 4 }, { insert: ' at dawn' }],
  }])
  console.log(session.reader.getText('p', 'body')?.plainText())
  const saved = engine.exportSnapshot()
  session.undo()
  console.log(saved.texts.p.body)
} finally {
  session.dispose()
  engine.dispose()
}
```

## 保存和重开

将 `engine.exportSnapshot()` 的结果保存为 JSON。重开时把这个对象传给新的 `DocumentEngine`。新建的本地会话从空的撤销栈开始。如果需要保留界面设置、光标位置或历史，请单独保存。

发起异步任务前先读 `session.version`，提交时将其中的 `localRevision` 作为 `expectedRevision`、`engineGeneration` 作为 `expectedEngineGeneration` 传入。若期间文档已变更，重新读取正文并规划操作。
