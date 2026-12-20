# 表格编辑

打开[渡船时刻表](../?example=table#playground)，把前两班船的时间和码头复制到后两班。右侧「单元格」按行显示数据，适合核对目的地这一列有没有被改动。

## 复制四个单元格

1. 从「东岸」反向拖到「06:10」，或点击「选中 2 × 2」。蓝框包住两行、两列。只在一格内拖动时，选中的是文字。
2. 按 **Ctrl + C** 复制，点击「09:15」，再按 **Ctrl + V**。在 macOS 上用 **⌘** 代替 **Ctrl**。
3. 后两班的出发时间变成「06:10」和「07:30」，目的地仍是「灯塔」和「老街」。点击一次撤销，四格一起恢复。点击重做，再检查一次。

从电子表格粘贴前，确认右边和下方有足够的普通单元格。超出表格边界的粘贴会整次拒绝。需要更多行时，先点「添加行」。

## 清空和切换

| 操作 | 结果 |
| --- | --- |
| 框选后按 Backspace 或 Delete | 清空框内内容，保留行列结构 |
| 框选后剪切，再原位粘贴 | 剪切和粘贴分别占一个撤销步骤 |
| Tab / Shift + Tab | 按行前进或后退一格 |
| 在「老街」按 Tab | 本示例追加一行，光标进入新行首格 |
| Esc 后按 Tab | 将焦点移出编辑器 |

## 在自己的页面中接入

从 Markdown 创建表格时，第一行自动成为表头。运行下方代码，输出为 `2`，即一行表头和一行数据。

```ts
import { parseMarkdown } from '@drawma/editor-headless/markdown'

const doc = parseMarkdown('| 出发 | 码头 |\n| --- | --- |\n| 06:10 | 北岸 |')
const table = doc.children[doc.rootId][0]
console.log(doc.children[table].length)
```

[示例源码](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/table.ts)中，`mountDOMEditor` 通过 `browser.tableTabAddsRow` 显式开启末格追加。拖选时把起点和终点的区块 ID 传给 `runtime.selectTableRectangle(start, end)`。返回 `true` 后可通过 `runtime.tableSelection` 读取行数、列数和选中 ID。跨表或只覆盖合并格一部分的选区会被拒绝。
