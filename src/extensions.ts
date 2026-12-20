import { planDocumentEdit, type EditPlan, type EditReader } from './commands.ts'
import {
  DocumentError, SchemaRegistry, type BlockRecord,
  type DocumentReader, type JsonValue, type Operation, type SchemaBundleIdentity,
} from './core/index.ts'
import {
  baseModel, issueExtensionManifest, requireExtensionManifest, type ExtensionManifest, type ExtensionRelease, type SchemaExtension,
} from './extension-manifest.ts'

export { createExtensionManifest, type ExtensionContract, type ExtensionManifest, type ExtensionRelease, type SchemaExtension } from './extension-manifest.ts'

export interface EditorExtension extends SchemaExtension {
  readonly commands?: Readonly<Record<string, (reader: EditReader, block: BlockRecord, input?: JsonValue) => readonly Operation[]>>
  readonly keymap?: Readonly<Record<string, string>>
  readonly clipboard?: (block: BlockRecord) => string
}

/** 只在建引擎前装配。每个自定义文档合同由宿主发布，禁止复用默认合同的身份。 */
export class DocumentExtensionRegistry {
  protected static readonly model = baseModel
  readonly manifest: ExtensionManifest
  readonly schema: SchemaRegistry
  readonly #extensions = new Map<string, EditorExtension>()
  readonly #model: typeof baseModel

  static accepts(registry: DocumentExtensionRegistry): boolean {
    // 子类可使用不同的默认模型，单独看原型链会把两种合同误判成兼容。
    return registry.#model === this.model
  }

  static async create(extensions: readonly EditorExtension[], release: ExtensionRelease): Promise<DocumentExtensionRegistry> {
    const manifest = await issueExtensionManifest(this.model, extensions, release)
    return new this(extensions, manifest.identity)
  }

  constructor(extensions: readonly EditorExtension[], bundle: SchemaBundleIdentity) {
    const model = new.target.model
    this.#model = model
    const { schema: defaultSchema, definitions: defaultDefinitions } = model
    if (!bundle || bundle.id === defaultSchema.bundle!.id) throw new DocumentError('schema', '扩展需要独立的发布标识')
    const definitions = defaultDefinitions.map(({ type }) => defaultSchema.require(type))
    const root = defaultSchema.require(defaultSchema.rootType)
    const allowed = [...(root.children?.allowed ?? [])]
    for (const extension of extensions) {
      const { type } = extension.schema
      if (defaultSchema.get(type) || this.#extensions.has(type)) throw new DocumentError('schema', `重复块类型 ${type}`)
      const commands = Object.freeze({ ...extension.commands })
      const keymap = Object.freeze({ ...extension.keymap })
      for (const name of Object.values(keymap)) {
        if (!Object.hasOwn(commands, name)) throw new DocumentError('schema', `快捷键指向未知命令 ${name}`)
      }
      // 可复用浏览器声明，但不读取或持有它的渲染器与宿主引用。
      const { schema, contractVersion, root, dependencies, validatorDigest, rules, clipboard, serialize, migrate } = extension
      this.#extensions.set(type, Object.freeze({ schema, contractVersion, root, dependencies, validatorDigest, rules,
        commands, keymap, clipboard, serialize, migrate }))
      if (extension.root !== false) allowed.push(type)
      definitions.push(extension.schema)
    }
    definitions[definitions.indexOf(root)] = { ...root, children: { ...root.children, allowed } }
    this.manifest = requireExtensionManifest(extensions, bundle, model)
    const targets = [...this.manifest.emptyParagraphTargets ?? []]
    model.configure?.(definitions, this.manifest, targets)
    if (targets.length) {
      const paragraph = defaultSchema.require('paragraph')
      definitions[definitions.indexOf(paragraph)] = { ...paragraph, retypeEmptyBodyTo: targets }
    }
    for (const [type, content] of [['table-cell', this.manifest.cellContent], ['list-item', this.manifest.listItemContent]] as const) {
      if (!content) continue
      const base = defaultSchema.require(type)
      definitions[definitions.indexOf(base)] = { ...base, children: { ...base.children, allowed: content } }
    }
    if (this.manifest.listItemRetype) {
      const textBlocks = ['paragraph', 'heading', 'quote', 'code']
      for (const [index, definition] of definitions.entries()) {
        const { type } = definition
        if (type === 'list-item' || textBlocks.includes(type)) {
          definitions[index] = { ...definition, retypeWithParentTo: type === 'list-item' ? textBlocks : ['list-item'] }
        }
      }
    }
    this.schema = new SchemaRegistry(definitions, { version: bundle.version, bundle })
    Object.freeze(this)
  }

  hasExtension(type: string): boolean {
    return this.#extensions.has(type)
  }

  /** 只暴露命令名，调用方仍需用同一份注册表规划并校验目标区块。 */
  *commandNames(): IterableIterator<readonly [type: string, name: string]> {
    for (const [type, extension] of this.#extensions) {
      for (const name of Object.keys(extension.commands ?? {})) yield [type, name]
    }
  }

  plan(reader: DocumentReader, id: string, name: string, input?: JsonValue): EditPlan {
    if (reader.schema !== this.schema) throw new DocumentError('schema', '扩展与文档注册表不匹配')
    return planDocumentEdit(reader, view => {
      const block = view.getBlock(id)
      const commands = block && this.#extensions.get(block.type)?.commands
      if (!block || !commands || !Object.hasOwn(commands, name)) throw new DocumentError('schema', '未注册此区块命令')
      return commands[name](view, block, input)
    })
  }

  key(reader: DocumentReader, id: string, shortcut: string): EditPlan | undefined {
    const block = reader.getBlock(id)
    const keys = block && this.#extensions.get(block.type)?.keymap
    if (keys && Object.hasOwn(keys, shortcut)) return this.plan(reader, id, keys[shortcut])
  }

  copy(block: BlockRecord): string | undefined {
    return this.#extensions.get(block.type)?.clipboard?.(block)
  }

  serialize(block: BlockRecord): JsonValue | undefined {
    return this.#extensions.get(block.type)?.serialize?.(block)
  }

  migrate(type: string, source: JsonValue): BlockRecord {
    const block = this.#extensions.get(type)?.migrate?.(source)
    if (!block || block.type !== type) throw new DocumentError('schema', '扩展迁移类型不匹配')
    this.schema.validateRecord(block)
    return block
  }
}
