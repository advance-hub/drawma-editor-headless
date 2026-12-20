import { buildAtomIndex, insertAtomId, removeAtomId, type AtomIndex } from './atom-index.ts'
import { defaultSchemaManifest } from './default-schema-manifest.ts'
import { assertArray, assertKey, assertObject } from './json.ts'
import type { AppliedTextDelta, TextBuffer } from './text.ts'
import { DocumentError, type BlockRecord, type JsonObject, type Mark, type SchemaBundleIdentity } from './types.ts'

export function validateSchemaBundle(value: unknown, version: number): asserts value is SchemaBundleIdentity {
  assertObject(value, 'Schema 发布标识')
  const { id, digest, version: bundleVersion } = value as Partial<SchemaBundleIdentity>
  if (typeof id !== 'string' || !/^[a-z][a-z0-9._-]{0,79}$/.test(id) || bundleVersion !== version ||
    typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) || Object.keys(value).length !== 3) {
    throw new DocumentError('schema', 'Schema 发布标识无效')
  }
}

export function sameSchemaBundle(left: SchemaBundleIdentity | undefined, right: SchemaBundleIdentity | undefined): boolean {
  return left === right || !!left && !!right && left.id === right.id && left.version === right.version && left.digest === right.digest
}

export interface TextSlotDefinition {
  readonly marks?: readonly string[]
  readonly atoms?: readonly string[]
  readonly atomMarks?: readonly string[]
  readonly validate?: (text: TextBuffer, block: BlockRecord) => boolean | void
}

export interface InvariantNode {
  readonly block: BlockRecord
  /** 读取所属块的后代，超出声明深度时返回空数组。 */
  readonly children: readonly InvariantNode[]
}

export interface BlockInvariant {
  /** 从所属块开始读取的最大后代深度。验证只接触属性和顺序。 */
  readonly descendantDepth: number
  /** 列出验证器读取的属性键，深度 0 表示规则所属块。只有经校对的内置规则据此跳过检查。 */
  readonly attrDependencies?: readonly { readonly depth: number; readonly keys: readonly string[] }[]
  readonly validate: (root: InvariantNode) => boolean | void
}

const noInvariantChildren: readonly InvariantNode[] = Object.freeze([])

export interface BlockDefinition {
  readonly type: string
  readonly slots?: Readonly<Record<string, TextSlotDefinition>>
  readonly children?: {
    readonly allowed?: readonly string[]
    readonly min?: number
    readonly max?: number
    readonly validate?: (children: readonly BlockRecord[], block: BlockRecord) => boolean | void
  }
  readonly validateAttrs?: (attrs: JsonObject) => boolean | void
  readonly invariants?: readonly BlockInvariant[]
  /** 无文本槽的引用容器启用引用视图、缩进和边界解包。只影响本地编辑行为。 */
  readonly quoteContainer?: true
  readonly canSplit?: boolean
  readonly canMerge?: boolean
  readonly readonlyAttrs?: boolean
  /** 两种类型都需授权转换，且必须保留相同名称的文本槽。 */
  readonly retypeTo?: readonly string[]
  /** 仅允许与同块换父一起提交，不能据此单独原地改型。 */
  readonly retypeWithParentTo?: readonly string[]
  /** 两端都需声明。只允许唯一的空 body 与无槽叶子互转，不允许丢弃正文或子节点。 */
  readonly retypeEmptyBodyTo?: readonly string[]
}

function immutableList(values: readonly string[] | undefined): readonly string[] | undefined {
  if (values === undefined) return undefined
  for (const value of values) assertKey(value, 'Schema 类型')
  return Object.freeze([...values])
}

function sameMembers(left: readonly string[] = [], right: readonly string[] = []): boolean {
  return left === right || left.length === right.length && left.every(value => right.includes(value)) && right.every(value => left.includes(value))
}

function validateMarkType(name: string, type: string, allowed: readonly string[] | undefined): void {
  if (!allowed?.includes(type)) throw new DocumentError('schema', `文本 slot ${name} 不支持标记 ${type}`)
}

function validateMarks(name: string, marks: readonly Mark[], allowed: readonly string[] | undefined): void {
  for (const mark of marks) {
    validateMarkType(name, mark.type, allowed)
    if (mark.type === 'link' && !isSafeLink(mark.attrs?.href)) {
      throw new DocumentError('schema', '链接标记缺少安全的 href')
    }
  }
}

function markSummaryIsValid(types: readonly string[] | undefined, allowed: readonly string[] | undefined): boolean {
  // 类型摘要无法代替 href 的逐属性校验。
  return !!types && !types.includes('link') && types.every(type => allowed?.includes(type))
}

export class SchemaRegistry {
  readonly #definitions = new Map<string, BlockDefinition>()
  readonly #atomIndexes = new WeakMap<TextBuffer, AtomIndex | null>()
  readonly version: number
  readonly bundle?: SchemaBundleIdentity
  readonly rootType: string
  readonly maxInvariantDepth: number

  constructor(definitions: Iterable<BlockDefinition>, options: { version?: number; rootType?: string; bundle?: SchemaBundleIdentity } = {}) {
    this.version = options.version ?? 1
    this.rootType = options.rootType ?? 'page'
    if (!Number.isSafeInteger(this.version) || this.version < 1) throw new DocumentError('schema', 'Schema 版本必须是正整数')
    if (options.bundle !== undefined) {
      validateSchemaBundle(options.bundle, this.version)
      this.bundle = Object.freeze({ ...options.bundle })
    }
    let maxInvariantDepth = -1
    for (const definition of definitions) {
      const { type, slots, children, invariants } = definition
      assertKey(type, '块类型')
      if (this.#definitions.has(type)) throw new DocumentError('schema', `重复块类型 ${type}`)
      const frozenSlots = slots && Object.freeze(Object.fromEntries(Object.entries(slots).map(([name, slot]) => {
        assertKey(name, '文本 slot')
        return [name, Object.freeze({ ...slot, marks: immutableList(slot.marks), atoms: immutableList(slot.atoms), atomMarks: immutableList(slot.atomMarks) })]
      })))
      const frozenChildren = children && Object.freeze({ ...children, allowed: immutableList(children.allowed) })
      const frozenInvariants = invariants && Object.freeze(invariants.map(invariant => {
        const { attrDependencies, descendantDepth, validate } = invariant
        if (!Number.isSafeInteger(descendantDepth) || descendantDepth < 0 || typeof validate !== 'function') {
          throw new DocumentError('schema', `块类型 ${type} 的不变量定义非法`)
        }
        maxInvariantDepth = Math.max(maxInvariantDepth, descendantDepth)
        // 保留不可变内置规则的身份。扩展不能通过复制声明获得跳过权限。
        if (invariant === tableGridInvariant) return invariant
        if (attrDependencies === undefined) return Object.freeze({ descendantDepth, validate })
        assertArray(attrDependencies, '不变量属性依赖')
        const dependencies = Object.freeze(attrDependencies.map(dependency => {
          assertObject(dependency, '不变量属性依赖项')
          const { depth, keys } = dependency
          if (!Number.isSafeInteger(depth) || depth < 0 || depth > descendantDepth) {
            throw new DocumentError('schema', `块类型 ${type} 的属性依赖深度非法`)
          }
          assertArray(keys, '不变量属性依赖键')
          return Object.freeze({ depth, keys: immutableList(keys)! })
        }))
        return Object.freeze({ descendantDepth, attrDependencies: dependencies, validate })
      }))
      if (definition.quoteContainer !== undefined &&
          (definition.quoteContainer !== true || !children || Object.keys(frozenSlots ?? {}).length)) {
        throw new DocumentError('schema', '引用容器必须声明子块且不能含有自己的文本槽')
      }
      if ((definition.canSplit || definition.canMerge) && (!frozenSlots || Object.keys(frozenSlots).length !== 1)) {
        throw new DocumentError('schema', `可分割或合并类型 ${type} 必须只有一个文本 slot`)
      }
      this.#definitions.set(type, Object.freeze({ ...definition, slots: frozenSlots, children: frozenChildren,
        ...(definition.retypeTo ? { retypeTo: immutableList(definition.retypeTo) } : {}),
        ...(definition.retypeWithParentTo ? { retypeWithParentTo: immutableList(definition.retypeWithParentTo) } : {}),
        ...(definition.retypeEmptyBodyTo ? { retypeEmptyBodyTo: immutableList(definition.retypeEmptyBodyTo) } : {}),
        ...(frozenInvariants ? { invariants: frozenInvariants } : {}) }))
    }
    this.maxInvariantDepth = maxInvariantDepth
    if (!this.#definitions.has(this.rootType)) throw new DocumentError('schema', 'Schema 缺少根类型')
    Object.freeze(this)
  }

  get(type: string): BlockDefinition | undefined {
    return this.#definitions.get(type)
  }

  require(type: string): BlockDefinition {
    const definition = this.get(type)
    if (!definition) throw new DocumentError('schema', `未知块类型 ${type}`)
    return definition
  }

  slot(type: string, name: string): TextSlotDefinition | undefined {
    const slots = this.get(type)?.slots
    return slots && Object.hasOwn(slots, name) ? slots[name] : undefined
  }

  canRetype(from: string, to: string, emptyBody = false): boolean {
    return this.#allowsRetype(from, to, emptyBody ? 'retypeEmptyBodyTo' : 'retypeTo')
  }

  canRetypeWithParent(from: string, to: string): boolean {
    return this.#allowsRetype(from, to, 'retypeWithParentTo')
  }

  #allowsRetype(from: string, to: string, rule: 'retypeTo' | 'retypeWithParentTo' | 'retypeEmptyBodyTo'): boolean {
    if (from === to || from === this.rootType || to === this.rootType) return false
    const before = this.get(from)
    const after = this.get(to)
    if (!before || !after || before.readonlyAttrs || after.readonlyAttrs) return false
    if (!before[rule]?.includes(to) || !after[rule]?.includes(from)) return false
    if (rule === 'retypeEmptyBodyTo') {
      if (before.children || after.children) return false
      const slots = [...Object.keys(before.slots ?? {}), ...Object.keys(after.slots ?? {})]
      return slots.length === 1 && slots[0] === 'body'
    }
    return sameMembers(Object.keys(before.slots ?? {}), Object.keys(after.slots ?? {}))
  }

  validateRetypedText(previous: BlockRecord, next: BlockRecord, name: string, text: TextBuffer): void {
    const before = this.slot(previous.type, name)!
    const after = this.slot(next.type, name)!
    // 相同标记与原子规则共用原校验结果，自定义回调仍需读取新的块类型和属性。
    if (this.validateText === SchemaRegistry.prototype.validateText && !after.validate &&
        sameMembers(before.marks, after.marks) && sameMembers(before.atoms, after.atoms) &&
        sameMembers(before.atomMarks, after.atomMarks)) return
    this.validateText(next, name, text)
  }

  validateRecord(record: BlockRecord) {
    assertKey(record.id, '块 ID')
    assertKey(record.type, '块类型')
    assertObject(record.attrs, '块属性')
    if (this.require(record.type).validateAttrs?.(record.attrs) === false) {
      throw new DocumentError('schema', `块 ${record.id} 的属性非法`)
    }
  }

  validateChildType(parent: BlockRecord, child: BlockRecord) {
    const constraint = this.require(parent.type).children
    if (!constraint || (constraint.allowed && !constraint.allowed.includes(child.type))) {
      throw new DocumentError('schema', `父块 ${parent.id} 不允许子块 ${child.id}`)
    }
  }

  validateChildren(
    record: BlockRecord,
    ids: Iterable<string> & { readonly length: number },
    get: (id: string) => BlockRecord | undefined,
    typesChecked = false,
  ) {
    const constraint = this.require(record.type).children
    const min = constraint?.min ?? 0
    const max = constraint ? constraint.max ?? Infinity : 0
    if (ids.length < min || ids.length > max) {
      throw new DocumentError('schema', `父块 ${record.id} 的子块数量非法`)
    }
    if ((!constraint?.allowed || typesChecked) && !constraint?.validate) return
    const children: BlockRecord[] | undefined = constraint.validate ? [] : undefined
    for (const id of ids) {
      const child = get(id)
      if (!child || (!typesChecked && constraint.allowed && !constraint.allowed.includes(child.type))) {
        throw new DocumentError('schema', `父块 ${record.id} 不允许子块 ${id}`)
      }
      children?.push(child)
    }
    if (children && constraint.validate?.(Object.freeze(children), record) === false) {
      throw new DocumentError('schema', `父块 ${record.id} 的子结构非法`)
    }
  }

  validateInvariants(
    record: BlockRecord,
    childrenOf: (id: string) => Iterable<string>,
    blockOf: (id: string) => BlockRecord | undefined,
    selected?: ReadonlySet<BlockInvariant>,
  ): void {
    const invariants = this.require(record.type).invariants
    if (!invariants?.length) return
    let active = true
    const node = (block: BlockRecord, depth: number): InvariantNode => {
      if (depth === 0) return Object.freeze({ block, children: noInvariantChildren })
      let cached: readonly InvariantNode[] | undefined
      return Object.freeze({
        block,
        get children() {
          if (!active) throw new DocumentError('lifecycle', '结构视图只在 Schema 验证阶段有效')
          if (cached) return cached
          const children: InvariantNode[] = []
          for (const id of childrenOf(block.id)) {
            const child = blockOf(id)
            if (!child) throw new DocumentError('schema', `子块 ${id} 不存在`)
            children.push(node(child, depth - 1))
          }
          return cached = Object.freeze(children)
        },
      })
    }
    try {
      for (const invariant of invariants) {
        if (selected && !selected.has(invariant)) continue
        if (invariant.validate(node(record, invariant.descendantDepth)) === false) {
          throw new DocumentError('schema', `块 ${record.id} 的结构不变量未满足`)
        }
      }
    } finally {
      active = false
    }
  }

  validateText(record: BlockRecord, name: string, text: TextBuffer) {
    const definition = this.slot(record.type, name)
    if (!definition) throw new DocumentError('schema', `块 ${record.id} 不支持文本 slot ${name}`)
    let atoms: Set<string> | undefined
    if (text.uniformMarks) validateMarks(name, text.uniformMarks, definition.marks)
    else {
      const summary = text.readMarkSummary()
      const textMarksVerified = markSummaryIsValid(summary?.textMarkTypes, definition.marks)
      const atomMarksVerified = markSummaryIsValid(summary?.atomMarkTypes, definition.atomMarks)
      if (summary?.containsAtom !== false || !textMarksVerified) {
        atoms = new Set<string>()
        const verifiedTextMarks = new Set<readonly Mark[]>()
        const verifiedAtomMarks = new Set<readonly Mark[]>()
        for (const run of text.iterateRuns()) {
          const isText = 'text' in run
          if (!isText) {
            if (!definition.atoms?.includes(run.atomType)) {
              throw new DocumentError('schema', `文本 slot ${name} 不支持内联原子 ${run.atomType}`)
            }
            if (atoms.has(run.atomId)) throw new DocumentError('schema', `重复内联原子 ID ${run.atomId}`)
            atoms.add(run.atomId)
          }
          if (run.marks && !(isText ? textMarksVerified : atomMarksVerified)) {
            const verified = isText ? verifiedTextMarks : verifiedAtomMarks
            if (!verified.has(run.marks)) {
              validateMarks(name, run.marks, isText ? definition.marks : definition.atomMarks)
              verified.add(run.marks)
            }
          }
        }
      }
    }
    if (definition.validate?.(text, record) === false) throw new DocumentError('schema', `块 ${record.id} 的文本非法`)
    if (text.usesRunTree) this.#atomIndexes.set(text, (atoms && buildAtomIndex(atoms)) ?? null)
  }

  /** Delta 的基线已经在同一 slot 下通过 Schema，尚未提交的 ID 更新单独验证。 */
  validateTextDelta(record: BlockRecord, name: string, before: TextBuffer, result: AppliedTextDelta): void {
    const { text, changes } = result
    const definition = this.slot(record.type, name)
    const index = this.#atomIndexes.get(before)
    if (!definition || definition.validate || !changes || index === undefined ||
        this.validateText !== SchemaRegistry.prototype.validateText) {
      this.validateText(record, name, text)
      return
    }
    for (const run of changes.revisedRuns) {
      if (run.marks) validateMarks(name, run.marks, 'text' in run ? definition.marks : definition.atomMarks)
    }
    let atoms = index ?? undefined
    // 先移除本次 Delta 消费掉的 ID，同一 Delta 内移动该原子仍是合法操作。
    for (const id of changes.deletedAtomIds) atoms = removeAtomId(atoms, id)
    for (const atom of changes.insertedAtoms) {
      if (!definition.atoms?.includes(atom.atomType)) {
        throw new DocumentError('schema', `文本 slot ${name} 不支持内联原子 ${atom.atomType}`)
      }
      const inserted = insertAtomId(atoms, atom.atomId)
      if (!inserted) throw new DocumentError('schema', `重复内联原子 ID ${atom.atomId}`)
      atoms = inserted
    }
    if (text.usesRunTree) this.#atomIndexes.set(text, atoms ?? null)
  }
}

export function isSafeLink(href: unknown): href is string {
  if (typeof href !== 'string' || href.length === 0 || href.trim() !== href || /[\x00-\x20\x7f\\]/.test(href)) return false
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(href)
  return !scheme || ['http', 'https', 'mailto', 'tel'].includes(scheme[1].toLowerCase())
}

const richText: TextSlotDefinition = {
  marks: ['bold', 'italic', 'underline', 'dottedUnderline', 'strike', 'code', 'link', 'color', 'highlight', 'defaultHighlight', 'fontSize', 'fontFamily', 'superscript', 'subscript'],
  atoms: ['formula', 'emoji'],
  atomMarks: ['bold', 'italic', 'underline', 'dottedUnderline', 'strike', 'link', 'color', 'highlight', 'defaultHighlight', 'fontSize', 'fontFamily', 'superscript', 'subscript'],
}
const body = { body: richText }
const documentChildren = ['paragraph', 'heading', 'list', 'quote', 'code', 'table']
const alignment = (attrs: JsonObject) => attrs.align === undefined ||
  typeof attrs.align === 'string' && ['left', 'center', 'right', 'justify'].includes(attrs.align)
const integer = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
const optionalInteger = (value: unknown, min: number, max: number) => value === undefined || integer(value, min, max)

const tableGridInvariant = Object.freeze({
  descendantDepth: 2,
  attrDependencies: Object.freeze([
    Object.freeze({ depth: 0, keys: Object.freeze(['columns']) }),
    Object.freeze({ depth: 2, keys: Object.freeze(['colSpan', 'rowSpan']) }),
  ]),
  validate: validateTableGrid,
} satisfies BlockInvariant)

export function invariantReadsChangedAttrs(schema: SchemaRegistry, rule: BlockInvariant, depth: number, changedAttrs: readonly string[]): boolean {
  // 扩展声明可能遗漏属性。只用已核对的内置读取范围缩小调度。
  if (rule !== tableGridInvariant || schema.validateInvariants !== SchemaRegistry.prototype.validateInvariants) return true
  return tableGridInvariant.attrDependencies.some(({ depth: at, keys }) => at === depth && keys.some(key => changedAttrs.includes(key)))
}

export const defaultDefinitions: readonly BlockDefinition[] = [
  { type: 'page', children: { allowed: documentChildren } },
  { type: 'paragraph', slots: body, canSplit: true, canMerge: true, retypeTo: ['heading', 'quote', 'code'], validateAttrs: alignment },
  { type: 'heading', slots: body, canSplit: true, canMerge: true, retypeTo: ['paragraph'],
    validateAttrs: (attrs) => alignment(attrs) && optionalInteger(attrs.level, 1, 6) },
  { type: 'quote', slots: body, canSplit: true, canMerge: true, retypeTo: ['paragraph'], validateAttrs: alignment },
  { type: 'code', slots: { body: {} }, canSplit: true, canMerge: true, retypeTo: ['paragraph'] },
  { type: 'list', children: { allowed: ['list-item'] }, validateAttrs: (attrs) =>
    attrs.ordered === undefined || typeof attrs.ordered === 'boolean' },
  { type: 'list-item', slots: body, children: { allowed: ['list'] }, canSplit: true, canMerge: true },
  { type: 'table', validateAttrs: (attrs) => integer(attrs.columns, 1, 256), children: { allowed: ['table-row'], min: 1 },
    invariants: [tableGridInvariant] },
  { type: 'table-row', children: { allowed: ['table-cell'] } },
  { type: 'table-cell', slots: body, validateAttrs: (attrs) =>
    optionalInteger(attrs.colSpan, 1, 256) && optionalInteger(attrs.rowSpan, 1, 100_000) },
]

export const defaultSchema = new SchemaRegistry(defaultDefinitions, {
  version: defaultSchemaManifest.identity.version, bundle: defaultSchemaManifest.identity,
})

function validateTableGrid({ block: table, children: rows }: InvariantNode): void {
  const columns = table.attrs.columns
  if (!integer(columns, 1, 256)) throw new DocumentError('schema', `表格 ${table.id} 的列数非法`)
  const occupiedUntil = Array.from({ length: columns }, () => 0)
  for (let row = 0; row < rows.length; row++) {
    let column = 0
    for (const { block: cell } of rows[row].children) {
      const width = cell.attrs.colSpan ?? 1
      const height = cell.attrs.rowSpan ?? 1
      if (!integer(width, 1, columns) || !integer(height, 1, rows.length - row)) {
        throw new DocumentError('schema', `表格 ${table.id} 的单元格跨度超出边界`)
      }
      while (column < columns && occupiedUntil[column] > row) column++
      for (let index = 0; index < width; index++) {
        const target = column + index
        if (target >= columns || occupiedUntil[target] > row) {
          throw new DocumentError('schema', `表格 ${table.id} 的单元格重叠或超出列数`)
        }
        occupiedUntil[target] = row + height
      }
      column += width
    }
    if (occupiedUntil.some((end) => end <= row)) throw new DocumentError('schema', `表格 ${table.id} 的行未填满`)
  }
}
