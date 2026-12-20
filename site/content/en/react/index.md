# React

Install React 19 and React DOM 19 in the app that renders the editor. Start with a stable session, created once by the document owner. The hook connects the session's write and history callbacks to the browser.

```tsx
import type { DocumentSession } from '@drawma/editor-headless'
import { useDrawmaEditor } from '@drawma/editor-headless/react'

export function Editor({ session }: { session: DocumentSession }) {
  const ref = useDrawmaEditor(session, { accessibleName: 'Field notes' })
  return <div ref={ref} />
}
```

## Keep ownership clear

Render the component with the session from the [model guide](../model/index.md) while that session is open. Pass the same session on each render. The hook releases its mounted view when React unmounts it. The owner must release the session and engine when the document closes.

If you supply a viewport, registry, renderers or adapters, preserve their identities across renders. Replacing structural options creates a new mounted view. For a sidebar that reads one computed field, pass that field to `useDocumentValue`.
