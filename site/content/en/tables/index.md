# Tables

Open the [ferry timetable](../?example=table#playground). Copy the departure times and piers of the first two boats to the last two. The **Cells** panel shows one array per row. Use it to check that the destinations stay put.

## Copy four cells

1. Drag backwards from **East** to **06:10**, or click **Select 2 × 2**. The blue outline covers two rows and two columns. Drag inside one cell to select text.
2. Press **Ctrl + C**, click **09:15** and press **Ctrl + V**. On macOS use **⌘** in place of **Ctrl**.
3. The last two departures now read **06:10** and **07:30**. Their destinations are still **Lighthouse** and **Old Town**. Undo once to restore all four cells, then redo the paste.

When pasting from a spreadsheet, leave enough ordinary cells below and to the right. A paste that would go beyond the table is rejected in full. Use **Add row** first if you need more room.

## Clear and navigate

| Action | Result |
| --- | --- |
| Backspace or Delete on a rectangle | Clears the contents and keeps the rows and columns |
| Cut a rectangle and paste it back | Creates two separate undo steps |
| Tab / Shift + Tab | Moves forward or backward in row order |
| Tab in **Old Town** | Adds a row in this example and places the caret in its first cell |
| Esc followed by Tab | Moves focus out of the editor |

## Use a table in your page

The Markdown parser makes the first row a header. This snippet prints `2` for one header row and one data row.

```ts
import { parseMarkdown } from '@drawma/editor-headless/markdown'

const doc = parseMarkdown('| Departs | Pier |\n| --- | --- |\n| 06:10 | North |')
const table = doc.children[doc.rootId][0]
console.log(doc.children[table].length)
```

The [example source](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/table.ts) opts into adding a row with `browser.tableTabAddsRow` when calling `mountDOMEditor`. For dragging, pass the block IDs of the two cells to `runtime.selectTableRectangle(start, end)`. If it returns `true`, read the dimensions and selected IDs from `runtime.tableSelection`. The range must stay in one table and include every merged cell it touches in full.
