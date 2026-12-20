import type { EditPlan } from '../commands.ts'
import {
  DocumentError, type BlockRecord, type DocumentReader, type JsonValue, type SchemaBundleIdentity, type SchemaRegistry,
} from '../core/index.ts'
import { DocumentExtensionRegistry, type EditorExtension } from '../extensions.ts'
import type { BlockRenderer } from './block-view-manager.ts'
import type { ExtensionManifest, ExtensionRelease } from './extension-manifest.ts'

export interface BlockExtension extends EditorExtension {
  readonly renderer: BlockRenderer
}

type Renderers = Readonly<Record<string, BlockRenderer>>

/** 浏览器视图可以共享既有的文档注册表，渲染映射只属于当前视图。 */
export class BlockExtensionRegistry {
  protected static readonly documents = DocumentExtensionRegistry
  readonly manifest: ExtensionManifest
  readonly schema: SchemaRegistry
  readonly renderers: Renderers
  readonly #registry: DocumentExtensionRegistry

  static async create(extensions: readonly BlockExtension[], release: ExtensionRelease): Promise<BlockExtensionRegistry> {
    const registry = await this.documents.create(extensions, release)
    return new this(registry, Object.fromEntries(extensions.map(item => [item.schema.type, item.renderer])))
  }

  constructor(registry: DocumentExtensionRegistry, renderers: Renderers)
  constructor(extensions: readonly BlockExtension[], bundle: SchemaBundleIdentity)
  constructor(source: readonly BlockExtension[] | DocumentExtensionRegistry, options: SchemaBundleIdentity | Renderers) {
    const Registry = new.target.documents
    const renderers: Record<string, BlockRenderer> = Object.create(null)
    if (source instanceof DocumentExtensionRegistry) {
      if (!Registry.accepts(source)) throw new DocumentError('schema', '扩展与宿主不匹配')
      this.#registry = source
      for (const [type, render] of Object.entries(options as Renderers)) {
        if (!source.hasExtension(type) || typeof render !== 'function') {
          throw new DocumentError('schema', '渲染器必须绑定已注册的扩展类型')
        }
        renderers[type] = render
      }
    } else {
      this.#registry = new Registry(source, options as SchemaBundleIdentity)
      for (const extension of source) renderers[extension.schema.type] = extension.renderer
    }
    this.manifest = this.#registry.manifest
    this.schema = this.#registry.schema
    this.renderers = Object.freeze(renderers)
    Object.freeze(this)
  }

  plan(reader: DocumentReader, id: string, name: string, input?: JsonValue): EditPlan {
    return this.#registry.plan(reader, id, name, input)
  }

  key(reader: DocumentReader, id: string, shortcut: string): EditPlan | undefined {
    return this.#registry.key(reader, id, shortcut)
  }

  copy(block: BlockRecord): string | undefined {
    return this.#registry.copy(block)
  }

  serialize(block: BlockRecord): JsonValue | undefined {
    return this.#registry.serialize(block)
  }

  migrate(type: string, source: JsonValue): BlockRecord {
    return this.#registry.migrate(type, source)
  }
}
