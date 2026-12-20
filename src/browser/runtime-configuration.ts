import { DocumentEngine, readDocument, type Atom, type BlockRecord, type Commit, type DocumentReader, type Mark, type Operation, type Point } from '../core/index.ts'
import type { CodeFieldAdapter, CodeThemeReader } from '../codec/code-settings.ts'
import type { HistoryResult, HistorySelection } from '../history/index.ts'
import type { BlockExtensionRegistry } from './block-extension.ts'
import type { BlockRenderer } from './block-view-manager.ts'
import type { ClipboardBlockRenderer } from './clipboard-children.ts'
import type { ClipboardTransfer } from './clipboard-controller.ts'
import type { CompositionConflict } from './composition-controller.ts'
import type { BrowserEdit, LogicalSelection, RemapDuplicateAttrs } from './editing.ts'
import type { LinkDisplayFactory, LinkEdit } from './format-controller.ts'
import type { NodeViews } from './node-view.ts'
import type { PluginInput } from './plugin-input.ts'
import type { Editor } from '../editor/editor.ts'
import type { LayoutResetReason } from './root-layout.ts'
import type { TextProjectionDiagnostic } from './text-projection.ts'

export interface BrowserViewportOptions {
  readonly element: HTMLElement
  /** 初始化和结构变化时先按新模型判断，避免大段粘贴或撤销时短暂挂载全文。 */
  readonly shouldVirtualize?: (reader: DocumentReader) => boolean
  readonly overscan?: number
  readonly estimateHeight?: (block: BlockRecord) => number
}

export type BrowserRuntimeDiagnostic =
  | { readonly type: 'layout-reset'; readonly reason: LayoutResetReason; readonly origin: Commit['origin'] | 'initial';
    readonly nodeCount: number; readonly discardedMeasurements: number; readonly durationMs: number }
  | TextProjectionDiagnostic

export interface BrowserEditOptions {
  readonly group?: string
  readonly selectionBefore?: LogicalSelection
  readonly selectionAfter?: HistorySelection
}

type BrowserHistoryAction = (() => void) | (() => HistoryResult | undefined)

/** 同一实例的正文、剪贴板片段和 HTML 共享样式规则。 */
export interface BrowserTextStyles {
  /** 已处理的标记返回 true，其他标记继续使用标准 HTML 语义。 */
  readonly apply?: (element: HTMLElement, mark: Mark, marks: readonly Mark[], clipboard: boolean) => boolean
  readonly gradientMark?: (id: string) => Mark | undefined
  readonly readColor?: (element: HTMLElement, foreground: string) => Mark | undefined
  /** 仅为已识别的预设重建可公开的颜色标记。未识别时只交换实际使用的颜色字面值。 */
  readonly portableColor?: (mark: Mark) => Mark | undefined
  /** 仅交换宿主认可的代码主题，未配置时忽略主题。 */
  readonly readCodeTheme?: CodeThemeReader
  readonly codeFields?: CodeFieldAdapter
  readonly underlineBorder?: string
}

/** 宿主行为只属于本次挂载，不能影响同页的其他实例。 */
export interface BrowserRuntimeAdapters {
  readonly textStyles?: BrowserTextStyles
  readonly linkDisplay?: LinkDisplayFactory
  readonly containerShortcut?: (reader: DocumentReader, point: Point, newId: () => string) => BrowserEdit | undefined
  readonly fallbackRenderers?: Readonly<Record<string, BlockRenderer>>
  readonly canIndent?: (type: string) => boolean
  readonly canExit?: (type: string) => boolean
  readonly defaultFontFamily?: string
  /** 宿主可为整篇字体变更设置比引擎更低的单次操作上限。 */
  readonly fontOperationLimit?: number
  readonly decorateUnderline?: (body: HTMLElement, active: boolean) => void
  readonly decorateTask?: (checkbox: HTMLInputElement) => void
  /** 仅装饰当前编辑区的行内对象，复制 HTML 时不调用。 */
  readonly decorateAtom?: (element: HTMLElement, atom: Atom) => void
  /** 复制快捷键与 duplicateSubtrees 可共享同一套文档内引用规则。 */
  readonly remapDuplicateAttrs?: RemapDuplicateAttrs
  /** 子列表即将折叠时，暂停由当前宿主管理的嵌入内容。 */
  readonly suspendEmbeds?: (container: HTMLElement) => void
  readonly cellOutline?: string
}

export interface BrowserRuntimeOptions {
  /** 只在挂载时注册。节点视图优先于同类型的嵌入式渲染器。 */
  readonly nodeViews?: NodeViews
  readonly nodeViewEditor?: Editor
  readonly input?: PluginInput
  readonly adapters?: BrowserRuntimeAdapters
  /** 仅用于本次挂载的正文，剪贴板与其他实例不会调用。缺失或失败时显示公式源码。 */
  readonly renderInlineFormula?: (host: HTMLElement, latex: string) => void
  /** 仅在实例创建时配置，决定表格、列表中子块的剪贴板表示。 */
  readonly clipboardBlock?: ClipboardBlockRenderer
  readonly clipboardTransfer?: ClipboardTransfer
  readonly extensions?: BlockExtensionRegistry
  readonly onRequestLink?: (edit: LinkEdit) => void
  readonly readOnly?: boolean
  readonly accessibleName?: string
  readonly createBlockId?: () => string
  readonly execute?: (operations: readonly Operation[], options?: BrowserEditOptions) => Commit
  /** 表格最后一个单元格的 Tab 追加一行。宿主支持 Esc 后以 Tab 离开。 */
  readonly tableTabAddsRow?: boolean
  /** 按当前实例保存子列表折叠状态，不写入文档。 */
  readonly foldLists?: boolean
  /** 静态打包宿主可指定编译入口，每次查询独占一个线程，由运行时销毁。 */
  readonly createRegexWorker?: () => Worker
  /** 在恢复选区或显示搜索结果前，让宿主同步展开遮挡目标的视图。 */
  readonly onRevealBlock?: (id: string) => void
  /** 正文 Tab 调整块缩进，Esc 后的 Tab 仍交给浏览器。 */
  readonly tabIndentsBlocks?: boolean
  /** 提供外部写入时，由宿主报告是否允许提交块类型转换。 */
  readonly canRetypeBlock?: () => boolean
  readonly canRetypeQuote?: () => boolean
  readonly canRetypeCode?: () => boolean
  /** 外部执行器须能在同一分组内执行列表项改型与换父。 */
  readonly canRetypeListItem?: () => boolean
  /** 外部写入端仅在支持原子文本移动时开启语义拖放。 */
  readonly canMoveText?: () => boolean
  readonly undo?: BrowserHistoryAction
  readonly redo?: BrowserHistoryAction
  readonly renderers?: Readonly<Record<string, BlockRenderer>>
  readonly viewport?: BrowserViewportOptions
  readonly onError?: (error: unknown) => void
  /** 视图持续故障时传出暂停原因。修复完成后传入 undefined。 */
  readonly onProjectionPause?: (error?: Error) => void
  readonly onCompositionConflict?: (conflict: CompositionConflict) => void
  readonly onDiagnostic?: (event: BrowserRuntimeDiagnostic) => void
}

export type BrowserRuntimeDynamicOptions = Omit<BrowserRuntimeOptions,
  'viewport' | 'renderers' | 'extensions' | 'clipboardBlock' | 'adapters' | 'renderInlineFormula' |
  'nodeViews' | 'nodeViewEditor' | 'input'>

export type ProjectionStyles = BrowserTextStyles & Pick<BrowserRuntimeOptions, 'renderInlineFormula'> & Pick<BrowserRuntimeAdapters, 'decorateAtom'>

/** 统一解析写入端与宿主策略。控制器长期持有回调，每次执行时读取当前配置。 */
export class RuntimeConfiguration {
  readonly reader: DocumentReader
  readonly document: Document
  readonly fallbackExecute: BrowserRuntimeOptions['execute']
  #options: BrowserRuntimeOptions

  constructor(engine: DocumentReader, document: Document, options: BrowserRuntimeOptions) {
    this.reader = engine instanceof DocumentEngine ? readDocument(engine) : engine
    this.fallbackExecute = engine instanceof DocumentEngine ? operations => engine.execute(operations) : undefined
    this.document = document
    this.#options = { ...options, readOnly: this.#readOnly(options) }
  }

  #readOnly(options: BrowserRuntimeDynamicOptions) {
    return options.readOnly || !(options.execute ?? this.fallbackExecute)
  }

  readonly current = () => this.#options

  update(options: BrowserRuntimeDynamicOptions) {
    const { viewport, renderers, extensions, clipboardBlock, adapters, renderInlineFormula, nodeViews, nodeViewEditor,
      input, readOnly: previous, accessibleName } = this.#options
    const readOnly = this.#readOnly(options)
    const rename = options.accessibleName !== accessibleName
    // 即使值相同也更换快照，旧宿主发起的粘贴和拖动不能沿用新权限。
    this.#options = { ...options, viewport, renderers, extensions, clipboardBlock, adapters, renderInlineFormula,
      nodeViews, nodeViewEditor, input, readOnly }
    if (readOnly !== previous) return readOnly ? 'read-only' : 'writable'
    if (rename) return 'rename'
  }

  writeGuard(blocked: (writing: boolean) => boolean) {
    const options = this.#options
    const active = this.document.activeElement
    return () => options === this.#options && !blocked(true) && active === this.document.activeElement
  }

  readonly canRetype = (type: 'heading' | 'quote' | 'code'): boolean => {
    const allowed = type === 'code' ? this.#options.canRetypeCode :
      type === 'quote' ? this.#options.canRetypeQuote : this.#options.canRetypeBlock
    return allowed?.() ?? (!this.#options.execute && !!this.fallbackExecute)
  }

  readonly canMoveText = (): boolean => {
    return this.#options.canMoveText?.() ?? (!this.#options.execute && !!this.fallbackExecute)
  }

  readonly canRetypeListItem = (): boolean => {
    return this.#options.canRetypeListItem?.() ?? (!this.#options.execute && !!this.fallbackExecute)
  }

  readonly newId = (): string => {
    if (this.#options.createBlockId) return this.#options.createBlockId()
    const crypto = this.document.defaultView?.crypto ?? globalThis.crypto
    if (crypto.randomUUID) return crypto.randomUUID()
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  }

  readonly fail = (error: unknown): void => {
    try { this.#options.onError?.(error) }
    catch {
      // 观察错误的宿主回调不参与编辑器提交或 DOM 清理。
    }
  }

  readonly diagnose = (event: BrowserRuntimeDiagnostic): void => {
    try { this.#options.onDiagnostic?.(event) }
    catch (error) { this.fail(error) }
  }
}
