# Drawma Editor Headless

用 TypeScript 构建自己的块编辑器。核心处理文档校验、事务、位置映射和历史。浏览器适配负责可编辑 DOM、选区、输入法、复制粘贴与视口虚拟化。宿主提供界面、样式、业务扩展和持久化。

**[禁止商用](LICENSE)**。仅限非商业用途，可从 GitHub 获取源码，尚未发布到 npm。开发需要 Node.js 24 及以上版本。

[在线演示](https://advance-hub.github.io/drawma-editor-headless/zh/#playground) · [接入指南](https://advance-hub.github.io/drawma-editor-headless/zh/start/) · [API 速查](https://advance-hub.github.io/drawma-editor-headless/zh/api/) · [English](README.md)

[![编辑行前清单，实时查看勾选状态和正文](https://raw.githubusercontent.com/advance-hub/drawma-editor-headless/main/site/preview-zh.png)](https://advance-hub.github.io/drawma-editor-headless/zh/?example=block#playground)

## 从一个示例开始

| 在线演示 | 试一试 | TypeScript 模板 |
| --- | --- | --- |
| [基础编辑](https://advance-hub.github.io/drawma-editor-headless/zh/#playground) | 选中一句话并加粗，查看操作，然后撤销。 | [旅行手记](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/field-notes.ts) |
| [嵌套列表](https://advance-hub.github.io/drawma-editor-headless/zh/?example=lists#playground) | 按 Tab 缩进一行，反选四层后删除、撤销。对照[列表指南](https://advance-hub.github.io/drawma-editor-headless/zh/lists/)观察层级。 | [出行路线](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/nested-list.ts) |
| [表格](https://advance-hub.github.io/drawma-editor-headless/zh/?example=table#playground) | 反选四格、复制粘贴、撤销，再按 Tab 增加一行。参见[表格指南](https://advance-hub.github.io/drawma-editor-headless/zh/tables/)。 | [渡船时刻表](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/table.ts) |
| [自定义块](https://advance-hub.github.io/drawma-editor-headless/zh/?example=block#playground) | 勾选一项，再修改文字。对照快照里的区块属性和文本槽。 | [清单项与 NodeView](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/check-item.ts) |
| [插件开发](https://advance-hub.github.io/drawma-editor-headless/zh/?example=plugin#playground) | 点击追加，或在正文中按 F2。撤销后观察顶层区块数量。 | [手记插件](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/note-plugin.ts) |

「源码」中可以直接复制、下载当前示例使用的模板。每个示例都有独立的撤销历史，切换时保留，刷新后清空。改写模板时可参考[自定义区块指南](https://advance-hub.github.io/drawma-editor-headless/zh/extensions/)和[插件开发指南](https://advance-hub.github.io/drawma-editor-headless/zh/plugins/)。

## 获取源码

- 拿到源码 ZIP 时，解压后在包含 `package.json` 的目录运行下方命令。示例、测试和构建脚本只随源码提供。
- 拿到本地构建的 `.tgz` 时，在宿主项目中运行 `pnpm add ./实际文件名.tgz`，然后按下方示例导入。这个包提供 ESM 和类型声明，使用 React 入口还需在宿主中安装 React 19。

普通查找按当前正文顺序遍历。历史入口保留本地位置与范围映射。跨重开的锚点保存与恢复由宿主管理。

浏览器入口按根区块进行视口虚拟化，已挂载区块的子项由原生 DOM 展开。拖动限一个完整行组或列组，矩形边界不能截断合并格。向已有表格填入普通单元格时请先留足空间，跨格或含子块的数据可以插入为新表。全文换字超出事务预算会整体拒绝。组合输入期间出现其他提交时，使用 `onCompositionConflict` 或 `drainCompositionConflicts()` 取回有变化的候选草稿。

## 运行示例

以下命令在源码目录中运行，验证使用 pnpm 10.33.0。

```sh
git clone https://github.com/advance-hub/drawma-editor-headless.git
cd drawma-editor-headless
pnpm install --frozen-lockfile
pnpm example
pnpm example:extensions
pnpm typecheck
pnpm test
```

`pnpm example` 运行源码中的 `examples/basic.ts`，创建一段文字，插入感叹号后撤销、重做。输出依次为 `Hello!`、`Hello`、`Hello!`。这个例子无需浏览器或 React。

`pnpm example:extensions` [组合两个模板](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/try-extensions.ts)，依次勾选清单项、追加手记、撤销和重做。最后只加载清单扩展重开快照，仍能读出刚才写入的普通段落。

在宿主项目中可以直接使用下面的代码写入文本并导出快照。

```ts
import { DocumentEngine, DocumentSession } from '@drawma/editor-headless'

const engine = new DocumentEngine({
  schemaVersion: 1, documentId: 'demo', rootId: 'page',
  blocks: { page: { type: 'page', attrs: {} }, p: { type: 'paragraph', attrs: {} } },
  children: { page: ['p'] }, texts: { p: { body: [] } },
})
const session = DocumentSession.local(engine)
try {
  session.execute([{ kind: 'text.delta', id: 'p', slot: 'body', delta: [{ insert: 'Hello' }] }])
  console.log(session.reader.getText('p', 'body')?.plainText())
  const snapshot = engine.exportSnapshot()
  console.log(snapshot.documentId)
} finally {
  session.dispose()
  engine.dispose()
}
```

## 本地文档与演示

运行以下命令后打开 [本地演示](http://localhost:4173/drawma-editor-headless/zh/)。选中文字修改格式，在右侧切换「文本片段」「操作」「快照」。刷新后不会保留编辑，点击下载可保存 JSON。

运行 `pnpm docs:dev` 可以实时预览 `site/content/zh` 和 `site/content/en` 下的 Rspress 指南。修改后依次运行 `pnpm docs:build` 和 `pnpm docs:test`，用 Chromium 检查发布产物。

```sh
pnpm docs:build
pnpm docs:preview
```

遇到输入法、选区或粘贴问题，欢迎[提交反馈](https://github.com/advance-hub/drawma-editor-headless/issues)。请提供浏览器、复现步骤、预期结果和不含个人数据的最小示例。

## 组合编辑器

已有 `DocumentEngine` 和 `DocumentSession` 的应用可以继续使用原入口。新应用可以让 `createEditor` 负责装配。下面的例子无需浏览器，输出 `Hello!` 和 `Hello`。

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

- `StandardKit` 沿用默认模型，已包含表格和行内公式。新类型放进 `extensions` 并传 `release`。新文档可通过 `document: schema => ({ … })` 引用 `schema.version` 与 `schema.bundle`，重开时传入原快照。扩展命令使用 `editor.commands['counter.set']({ blockId: 'c', input: 3 })` 这样的限定名称。
- `presets` 可以组合多组扩展和插件。插件的 `requires` 与 `conflicts` 使用插件 key。满足依赖后按优先级从高到低执行，同分按声明顺序。重复命令拒绝注册，快捷键和输入规则按顺序取首个匹配。插件 API 版本为 1，插件是受信代码。
- `setup` 为每个编辑器创建独立状态。一次提交先执行各自的 `state.apply`，再通知 `onCommit`。命令只规划操作。需要延迟提交时使用 `editor.plan` 和 `editor.apply`，修订改变后重新规划。撤销和重做由 `HistoryPlugin()` 复用会话历史。传 `{ session, registry }` 可借用宿主会话，切换引擎时重建编辑器。
- `/markdown` 支持短 Markdown 导入、导出和 `MarkdownPlugin()` 行首输入规则。同步输入最多 32,768 个 UTF-16 单元、2,047 个换行、256 列、10,000 格。无法保留的格式会被拒绝，长期存储使用原生快照。`/clipboard` 的 `ClipboardCodec` 只编码可见纯文本并校验基础片段。浏览器继续负责富文本过滤和附件传输。
- `/comments` 的 `CommentPlugin({ store: new AnnotationStore() })` 将本地线程保存在正文之外。保留 store 引用来创建、回复和解决评论，读取 `getState().threads` 的 `anchor.segments` 绘制标记。删除全部原文或失去连续修订时锚点脱离，不自动重新挂靠。

### 挂载 DOM 视图

在编辑器销毁前，将它挂到空元素。视图可以单独卸载，销毁编辑器会逆序卸载剩余视图并回收插件。借用的会话由宿主关闭。

```ts
import { mountDOMEditor } from '@drawma/editor-headless/browser'

const view = mountDOMEditor(editor, {
  host, theme: { className: 'notes' },
  nodeViews: {
    paragraph({ document }) {
      const dom = document.createElement('article')
      const body = dom.appendChild(document.createElement('p'))
      return { dom, contentSlots: { body } }
    },
  },
})
view.destroy()
```

节点可提供`contentSlots` 和 `childrenHost` 指定空容器，正文、选区和组字由编辑器维护。属性变化时 `update` 返回 true 才复用。焦点变化触发 `selectNode` 和 `deselectNode`。装饰区可通过 `stopEvent` 放行控件事件，`ignoreMutation` 仅影响装饰测量。行内对象通过 `atomViews` 装饰。只读视图不提供可写的节点上下文。

React 19 使用 `useEditorView(editor, options)` 取得回调 ref。为结构选项保持稳定引用。传统嵌入式 `renderers`、`createEditorRuntime` 与 `useDrawmaEditor` 保持可用。

## 接入宿主

| 入口 | 用途 |
| --- | --- |
| 根入口、`/core`、`/core/validation` | 文档、快照、位置与校验。根入口还导出命令和会话 |
| `/session`、`/history` | 本地会话、撤销重做、历史选区与锚点 |
| `/extensions` | 扩展合同、命令和序列化 |
| `/editor` | 高层编辑器、预设与插件 API |
| `/markdown`、`/clipboard`、`/comments` | Markdown 互转、剪贴板数据与本地批注 |
| `/reactive`、`/derived` | 订阅、派生值、提纲和索引 |
| `/browser`、`/browser/runtime` | 挂载可编辑区域，管理 DOM、输入与选区 |
| `/browser/commands` | 在宿主中规划文本、列表、表格等编辑操作 |
| `/react` | 可选的 React 19 绑定，提供 `useEditorView`、`useDrawmaEditor` 和 `useDocumentValue` |

源码中的 `examples/browser.ts` 将运行时挂到空元素上，返回读取快照和卸载的方法。宿主可以为文本槽、任务框、表格选区等设置 CSS，也可用 `renderers` 自定义块视图。编辑器负责挂载元素的子节点，框架组件放在该元素外。

React 宿主应将会话保存在组件外或稳定的引用中。下面的组件只负责挂载，创建会话的一方负责最终释放会话和引擎。

```tsx
import type { DocumentSession } from '@drawma/editor-headless'
import { useDrawmaEditor } from '@drawma/editor-headless/react'

export function Editor({ session }: { session: DocumentSession }) {
  const ref = useDrawmaEditor(session, { accessibleName: '正文' })
  return <div ref={ref} />
}
```

自定义数据模型时，用 `DocumentExtensionRegistry.create` 为扩展生成版本化合同。打开快照时传入对应的 `schema`，文档保存合同的 `version` 和完整的 `identity`。命令先根据只读视图规划，再由会话提交。过期计划会被拒绝。源码中的 `__tests__/public-api.test.ts` 包含完整用例。

默认模型标识为 `drawma.editor.headless`，版本为 1。当前富文本槽内置公式和表情。本次收窄了默认原子集合，旧预览版签名快照的摘要可能不同。先用原注册表打开，再按目标合同转换并校验，避免直接替换签名。未携带模型标识的基础快照仍按默认模型校验。其他模型的快照需要对应的注册表或显式迁移，未知块会被拒绝。`DocumentIndexes` 通过 `referenceOf` 接收宿主的引用提取规则。

本地会话不提供协同变换。出现未经映射的外部编辑后，跨该编辑的撤销与重做会返回 `conflict`，不会覆盖外部内容。

视口、渲染器、扩展注册表、`renderInlineFormula`、`adapters` 与 `clipboardBlock` 属于单次挂载的配置。React 宿主应为这些对象保持稳定引用。变更只读状态等动态选项可用 `updateOptions`。

`DocumentEngine` 的 `blockStyles` 可指定排版属性的读取与重置规则。它随引擎的只读视图传递，快照仍保留原始属性。复制子树默认保留自定义字段。如需同步更新指向副本的引用，可通过 `adapters.remapDuplicateAttrs` 使用本次复制的 ID 映射，直接调用 `duplicateSubtrees` 时将同一函数作为第六个参数传入。

多段引用容器由扩展在 `schema` 中显式声明 `quoteContainer: true`。例如 `{ type: 'citation', quoteContainer: true, children: { allowed: ['paragraph'], min: 1 } }`。这会启用引用标签、缩进和边界解包。容器只承载子块，不应再声明自己的文本槽。该选项不改变文档签名。仅将类型命名为 `blockquote` 不会启用上述行为，旧扩展如依赖这一行为，需要补上声明。

结构化剪贴板会重编行内对象的 ID，保留展示标签和有效公式。扩展块默认不导出自定义属性。通过 `clipboardBlock` 返回的 `attrs` 会进入系统剪贴板，可用 `portableAttrs` 限制外发字段，或用 `portableText` 将需要私有配置的叶子块导出为段落。挂载实例最多保留一份需要还原的原始片段，只有同一实例读回完全匹配的副本才能还原，销毁时清除。内置块和标记只保留支持的展示字段。宿主仍需检查正文、链接、显示标签和自定义渲染内容是否适合复制。

原生跨格文字选区止于最后一格的正文末尾时，不包含该格后面的子块。显式选格可复制完整子树。活动的原生选区超出编辑器或无法映射时，复制和剪切会取消。清空原生范围后，命令仍可使用保存的逻辑选区。片段链接保留相对引用。`adapters.textStyles` 的 `portableColor` 与 `codeFields` 只应用于允许交换的展示数据，请按白名单重新构造返回值。

## 构建浏览器 Worker 示例

在源码目录中运行下面的命令。第一条命令构建并解包真实的本地 tar 包，在独立消费目录用 esbuild 生成静态文件。第二条命令只在本机启动 HTTP 服务。

```sh
pnpm example:workers
pnpm exec esbuild --servedir=.build-workers --serve=127.0.0.1:8000
```

打开 `http://127.0.0.1:8000/`。页面显示分词结果 `["hello", "42"]`，将 `Hello 42` 中的数字替换成 `17`，再撤销并确认旧的匹配结果已失效。可在开发者工具的网络面板确认两个 Worker 均成功加载。示例用完后按 Ctrl+C 停止服务。

已有应用安装本地构建包和开发依赖 `esbuild` 后，可将源码中的 `examples/build-workers.ts` 复制到宿主项目，运行 `node examples/build-workers.ts src/app.ts static`。指定应用入口时脚本生成三个 ESM 文件和许可目录，HTML 由宿主提供。下面是同样的入口配置，可直接写进宿主的 Node.js 构建脚本中。

```js
import { build } from 'esbuild'
import { copyFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const outdir = 'static'
const browser = dirname(fileURLToPath(import.meta.resolve('@drawma/editor-headless/browser')))
await build({
  entryPoints: {
    app: 'src/app.ts',
    'regex.worker': join(browser, 'regex.worker.js'),
    'text-index.worker': join(browser, 'text-index.worker.js'),
  },
  bundle: true,
  format: 'esm',
  minify: true,
  legalComments: 'inline',
  banner: { js: '/*! Drawma Editor · Noncommercial use only · licenses/editor-headless/LICENSE · licenses/editor-headless/THIRD_PARTY_NOTICES.md */' },
  outdir,
})
const licenses = join(outdir, 'licenses', 'editor-headless')
await mkdir(licenses, { recursive: true })
for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
  await copyFile(join(browser, '..', name), join(licenses, name))
}
```

分发或部署时请一并保留 `licenses/editor-headless/`，其中包含安装包的 `LICENSE` 和 `THIRD_PARTY_NOTICES.md`。示例首页提供了两个文件的链接。若应用另外打包了其他依赖或替换了版本，请按实际内容补齐声明。

在页面用 `<script type="module" src="./app.js"></script>` 加载应用。默认 Worker 地址相对调用模块的 `import.meta.url` 解析，部署时请将 `regex.worker.js` 和 `text-index.worker.js` 与 `app.js` 放在同一目录。若拆分共享代码或使用文件名哈希，需让构建工具同步处理这两个 URL，并通过 HTTP 提供 JavaScript 模块。

## 从源码构建与验证

```sh
pnpm build
pnpm pack:local
pnpm verify:package
pnpm exec playwright install chromium
pnpm verify:package --browser
```

构建输出 ESM 和类型声明到 `dist/`。`pack:local` 只在本地生成压缩包，可交给另一个项目通过文件路径安装。消费验证会解包真实产物并检查各入口和声明，浏览器验证仅托管宿主打包后的静态目录，覆盖两条 Worker 路径、编辑、撤销和 React 卸载。已有匹配的 Chromium 时可跳过浏览器安装。

修改默认模型及其校验时先评估旧文档兼容性。测试会核对默认合同的源码摘要，确认需要更新后再运行 `node scripts/default-schema-manifest.mjs`，并审查差异。

## 许可与来源

[非商业许可](LICENSE)涵盖本项目自有代码、构建产物、文档、示例、模板和演示站点。允许非商业学习、使用、修改和分享。分发时须保留许可与声明，并标明改动。禁止用于商业产品、收费或广告支持的服务、客户交付、企业内部业务和商业研发，即使用户可以免费使用。此前版本已授予的权利不变。

运行时依赖包括 `@preact/signals-core` 和 `marked`，使用 React 入口时需由宿主提供 React 19。依赖及另有许可的材料保留各自的许可，见[第三方声明](THIRD_PARTY_NOTICES.md)。源码和构建产物都保留 `private: true`，防止意外发布。
