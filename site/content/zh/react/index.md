# React 接入

在渲染编辑器的应用里安装 React 19 和 React DOM 19。让文档所有者创建并持有稳定的会话。Hook 会把会话的写入和历史操作接到浏览器运行时。

```tsx
import type { DocumentSession } from '@drawma/editor-headless'
import { useDrawmaEditor } from '@drawma/editor-headless/react'

export function Editor({ session }: { session: DocumentSession }) {
  const ref = useDrawmaEditor(session, { accessibleName: 'Field notes' })
  return <div ref={ref} />
}
```

## 管理生命周期

从[文档模型](../model/index.md)示例获取会话，在它仍然有效时传给组件。每次渲染传入同一个会话。React 卸载组件时，Hook 会释放挂载的视图。关闭文档时，由创建方释放会话和引擎。

如果传入视口、扩展注册表、渲染器或适配器，尽量保持引用稳定。更换结构性配置会重新挂载。侧边栏只关心单个计算值时，可以把该值传入 `useDocumentValue`。
