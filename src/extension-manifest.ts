import { defaultDefinitions } from './core/schema.ts'
import {
  defaultSchema, type SchemaRegistry, DocumentError, type BlockDefinition, type BlockRecord,
  type JsonObject, type JsonValue, type SchemaBundleIdentity,
} from './core/index.ts'
import { assertKey } from './core/json.ts'
import { validateSchemaBundle } from './core/schema.ts'
import { canonicalString, digestString } from './canonical-json.ts'

export interface ExtensionContract {
  readonly contractVersion: number
  /** 仅能作为其他块的子节点时指定 false。省略时兼容已有顶层扩展。 */
  readonly root?: boolean
  /** 依赖的块类型，版本由同一清单或默认合同绑定。 */
  readonly dependencies?: readonly string[]
  /** 构建阶段校验的规则源文件 SHA-256，不使用受转译器影响的函数文本。 */
  readonly validatorDigest?: string
  /** 校验器所用的配置，包括未写入源文件的闭包参数。 */
  readonly rules?: JsonObject
}

export interface SchemaExtension extends ExtensionContract {
  readonly schema: BlockDefinition
  readonly serialize?: (block: BlockRecord) => JsonValue
  readonly migrate?: (source: JsonValue) => BlockRecord
}

export interface ExtensionManifest {
  readonly identity: SchemaBundleIdentity
  readonly canonical: string
  readonly listItemRetype?: true
  readonly emptyParagraphTargets?: readonly string[]
  readonly cellContent?: readonly string[]
  readonly listItemContent?: readonly string[]
}

export type ExtensionRelease = Pick<SchemaBundleIdentity, 'id' | 'version'> & {
  readonly digest?: string
  /** 与列表项互转时允许保留正文编号，同组内须紧跟同块换父。 */
  readonly listItemRetype?: true
  /** 可与空段落互转的无槽叶子。目标扩展也必须声明反向权限。 */
  readonly emptyParagraphTargets?: readonly string[]
  /** 表格单元格在首个文本槽之后可容纳的正文块。省略时沿用纯文本槽。 */
  readonly cellContent?: readonly string[]
  /** 允许列表项在首行和子列表之外混排的正文块。 */
  readonly listItemContent?: readonly string[]
}

/** 同一个模型负责签发和装配。宿主专属规则在计算摘要前规范化，复核时再次验证。 */
export interface ExtensionModel {
  readonly schema: SchemaRegistry
  readonly definitions: readonly BlockDefinition[]
  rules?(release: ExtensionRelease): object
  configure?(definitions: BlockDefinition[], manifest: ExtensionManifest, paragraphTargets: string[]): void
}

export const baseModel: ExtensionModel = Object.freeze({ schema: defaultSchema, definitions: defaultDefinitions })
const verified = new WeakMap<SchemaBundleIdentity, {
  model: ExtensionModel; manifest: ExtensionManifest; validators: readonly unknown[]
}>()

function contentRules(defaultSchema: SchemaRegistry, extensions: readonly SchemaExtension[], release: ExtensionRelease) {
  const { cellContent, listItemContent, emptyParagraphTargets, listItemRetype } = release
  if (listItemRetype !== undefined && listItemRetype !== true) throw new DocumentError('schema', '列表换父转换声明非法')
  if (!listItemRetype && cellContent === undefined && listItemContent === undefined && emptyParagraphTargets === undefined) return {}
  const allowed = new Set(defaultSchema.require(defaultSchema.rootType).children!.allowed)
  for (const extension of extensions) if (extension.root !== false) allowed.add(extension.schema.type)
  function normalize(input: readonly string[], cell: boolean) {
    const name = cell ? '单元格' : '列表项'
    if (!Array.isArray(input) || !input.length) throw new DocumentError('schema', name + '内容类型不能为空')
    const types = new Set(input)
    if (!cell) types.add('list')
    for (const type of types) {
      if (!allowed.has(type) || cell && type === 'table') throw new DocumentError('schema', '非法' + name + '内容类型')
    }
    return Object.freeze([...types].sort())
  }
  function paragraphTargets(input: readonly string[]) {
    if (!Array.isArray(input) || !input.length) throw new DocumentError('schema', '空段落转换清单不能为空')
    const types = new Set(input)
    for (const target of types) {
      const rule = extensions.find(item => item.schema.type === target)?.schema
      if (!rule?.retypeEmptyBodyTo?.includes('paragraph') || !allowed.has(target) || rule.children ||
          rule.readonlyAttrs || Object.keys(rule.slots ?? {}).length) {
        throw new DocumentError('schema', '非法空段落转换目标')
      }
    }
    return Object.freeze([...types].sort())
  }
  return {
    ...(listItemRetype && { listItemRetype }),
    ...(emptyParagraphTargets !== undefined && { emptyParagraphTargets: paragraphTargets(emptyParagraphTargets) }),
    ...(cellContent !== undefined && { cellContent: normalize(cellContent, true) }),
    ...(listItemContent !== undefined && { listItemContent: normalize(listItemContent, false) }),
  }
}

function describe(model: ExtensionModel, extensions: readonly SchemaExtension[], release: ExtensionRelease) {
  const defaultSchema = model.schema
  const base = defaultSchema.bundle!
  const { id, version } = release
  if (id === base.id) throw new DocumentError('schema', '扩展需要独立的发布标识')
  if (!Number.isSafeInteger(version) || version < 1) throw new DocumentError('schema', '扩展发布版本非法')
  const seen = new Set<string>()
  for (const { schema: { type } } of extensions) {
    assertKey(type, '块类型')
    if (seen.has(type) || defaultSchema.get(type)) throw new DocumentError('schema', '重复块类型 ' + type)
    seen.add(type)
  }
  const ordered = [...extensions].sort((a, b) => a.schema.type < b.schema.type ? -1 : a.schema.type > b.schema.type ? 1 : 0)
  const validators: unknown[] = []
  const blocks = ordered.map(({ schema, root, contractVersion, dependencies = [], validatorDigest, rules }) => {
    if (root !== undefined && typeof root !== 'boolean') throw new DocumentError('schema', '扩展根节点权限非法')
    // 引用的键盘和渲染行为不改变持久化格式，只在本进程校验装配时的一致性。
    const { type, children, slots, invariants, validateAttrs, quoteContainer, ...flags } = schema
    if (!Number.isSafeInteger(contractVersion) || contractVersion < 1) throw new DocumentError('schema', '扩展合同版本非法')
    if (!Array.isArray(dependencies) || dependencies.some(dep => !seen.has(dep) && !defaultSchema.get(dep))) {
      throw new DocumentError('schema', '扩展依赖未注册')
    }
    const validator = validateAttrs || children?.validate || invariants?.length ||
      Object.values(slots ?? {}).some(slot => slot.validate)
    if ((validator || validatorDigest !== undefined) &&
        (typeof validatorDigest !== 'string' || !/^[a-f0-9]{64}$/.test(validatorDigest))) {
      throw new DocumentError('schema', '扩展校验器必须提供受检源摘要')
    }
    // 同步装配时额外核对引用，避免签发后替换回调。跨进程身份只使用受检源摘要。
    validators.push(quoteContainer, validateAttrs, children?.validate, ...Object.values(slots ?? {}).map(slot => slot.validate),
      ...(invariants ?? []).map(rule => rule.validate))
    return {
      type, ...(root === false ? { root } : {}), contractVersion, dependencies: [...new Set(dependencies)].sort(), validatorDigest, rules,
      schema: {
        ...flags, validateAttrs: !!validateAttrs,
        children: children && { ...children, validate: !!children.validate },
        // 运行时按声明顺序遍历文本槽，不能对槽名排序。
        slots: slots && Object.entries(slots).map(([name, slot]) => ({ name, ...slot, validate: !!slot.validate })),
        invariants: invariants?.map(({ descendantDepth, attrDependencies }) => ({ descendantDepth, attrDependencies })),
      },
    }
  })
  const rules = { ...model.rules?.(release), ...contentRules(defaultSchema, extensions, release) }
  return { canonical: canonicalString({ format: 1, id, version, base, blocks, ...rules }), validators, rules }
}

/** 生成清单，或按宿主固定的发布身份验证本地实现。 */
export async function createExtensionManifest(extensions: readonly SchemaExtension[], release: ExtensionRelease): Promise<ExtensionManifest> {
  return issueExtensionManifest(baseModel, extensions, release)
}

export async function issueExtensionManifest(model: ExtensionModel, extensions: readonly SchemaExtension[],
  release: ExtensionRelease): Promise<ExtensionManifest> {
  const { id, version, digest: expected } = release
  const { canonical, validators, rules } = describe(model, extensions, release)
  const digest = await digestString(canonical)
  const identity = Object.freeze({ id, version, digest })
  validateSchemaBundle(identity, version)
  if (expected !== undefined && expected !== digest) throw new DocumentError('schema', '扩展发布摘要不匹配')
  const manifest = Object.freeze({ identity, canonical, ...rules })
  verified.set(identity, { model, manifest, validators })
  return manifest
}

/** 同步构造只信任本进程验证过的清单，且必须核对摘要计算期间声明是否被改动。 */
export function requireExtensionManifest(extensions: readonly SchemaExtension[], identity: SchemaBundleIdentity, model = baseModel): ExtensionManifest {
  const issued = verified.get(identity)
  const { canonical, validators } = describe(model, extensions, { ...issued?.manifest, ...identity })
  if (!issued || issued.model !== model || issued.manifest.canonical !== canonical || issued.validators.length !== validators.length ||
    validators.some((value, i) => value !== issued.validators[i])) {
    throw new DocumentError('schema', '扩展发布清单未验证或已过期')
  }
  return issued.manifest
}
