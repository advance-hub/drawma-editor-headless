# Nested lists

Open the [itinerary](../?example=lists#playground). The editor starts with four levels of bullet points. **Tree** shows each block ID and its children, so you can tell a text edit from a move.

## Change the depth

1. Place the caret in “Breakfast by the lake”. It starts at the same depth as “Morning ferry”.
2. Press **Tab**. Find the breakfast item in **Tree** under the previous item.
3. Press **Shift + Tab** to lift it back. Open **Operations** to inspect the change and try undo.

| Selection | What Tab does |
| --- | --- |
| Start of “Morning ferry” to the very start of “Breakfast by the lake” | Breakfast stays put. The ferry is the first item in its list, so there is no previous sibling to take it. |
| Middle of “Return to Tokyo” back to the middle of “Breakfast by the lake” | These items have different parents. Indenting would also move an unselected ancestor, so the editor leaves them in place. |
| Only “Return to Tokyo” | The return trip moves under the lake item, at the same depth as breakfast. |

Undo or reset the example between trials so you always start with the original itinerary.

## Select across levels

Select backwards from the end of “Photograph the reflection” to the start of “Lake Kawaguchi”. Press Backspace. Check that breakfast and the return trip are still there. Undo to recover the four levels and the selection direction. Type a word over that selection to compare replacement with deletion.

## Copy and paste

Select from the start of the lake item through the end of breakfast. Cut the selection. The first item is empty and the return trip remains. Paste at the same position to restore all four levels. Undo once to reverse the paste and again to reverse the cut.

Copying a few words within a line transfers the selected text and inline formatting. When copying several items, look in **Snapshot** for `children`, `blocks` and `texts`. Spacing and numbering in other apps depend on the clipboard formats they accept.

## Start a list

In the [basic editor](../#playground), type `-` followed by a space in an empty paragraph. Enter a line and press **Enter** for the next item. You can also import Markdown as in the [itinerary source](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/nested-list.ts).

```ts
import { parseMarkdown } from '@drawma/editor-headless/markdown'

const doc = parseMarkdown('- Lake Kawaguchi\n  - Breakfast by the lake\n- Return to Tokyo')
console.log(doc.children[doc.rootId].length)
```

This prints `1`. The page has one list containing two top-level items. The nested list belongs to the lake item.
