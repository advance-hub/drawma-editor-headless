export type JsonValue = null | boolean | number | string | readonly JsonValue[] | JsonObject

export interface JsonObject {
  readonly [key: string]: JsonValue
}

export type BlockId = string
export type TextSlot = string

export interface Mark {
  readonly type: string
  readonly attrs?: JsonObject
}

export interface Atom {
  readonly atomId: string
  readonly atomType: string
  readonly attrs: JsonObject
}

export type Run =
  | { readonly text: string; readonly marks?: readonly Mark[] }
  | (Atom & { readonly marks?: readonly Mark[] })
export type RichTextSlice = readonly Run[]
export type DeltaAttributes = Readonly<Record<string, JsonObject | true | null>>
export type DeltaPart =
  | { readonly retain: number; readonly attributes?: DeltaAttributes }
  | { readonly insert: string | Atom; readonly attributes?: DeltaAttributes }
  | { readonly delete: number }
export type TextDelta = readonly DeltaPart[]

export interface BlockRecord {
  readonly id: BlockId
  readonly type: string
  readonly attrs: JsonObject
}

export interface SchemaBundleIdentity {
  readonly id: string
  readonly version: number
  /** 发布制品的 SHA-256。两端使用同一个由宿主部署的受信 Schema。 */
  readonly digest: string
}

export interface DocumentSnapshot {
  readonly schemaVersion: number
  readonly schemaBundle?: SchemaBundleIdentity
  readonly documentId: string
  readonly rootId: BlockId
  readonly blocks: Readonly<Record<BlockId, Omit<BlockRecord, 'id'>>>
  readonly children: Readonly<Record<BlockId, readonly BlockId[]>>
  readonly texts: Readonly<Record<BlockId, Readonly<Record<TextSlot, RichTextSlice>>>>
  readonly retiredIds?: readonly BlockId[]
}

export interface AttrPatch {
  readonly set?: JsonObject
  readonly unset?: readonly string[]
}

export interface RestorableBlock {
  readonly record: BlockRecord
  readonly children: readonly BlockId[]
  readonly texts: Readonly<Record<TextSlot, RichTextSlice>>
}

export interface BlockSplitOperation {
  readonly kind: 'block.split'
  readonly id: BlockId
  readonly slot: TextSlot
  readonly offset: number
  readonly newId: BlockId
  readonly restoreRecord?: BlockRecord
}

export type Operation =
  | { readonly kind: 'block.insert'; readonly record: BlockRecord; readonly parent: BlockId; readonly before: BlockId | null; readonly initialText?: RichTextSlice | Readonly<Record<TextSlot, RichTextSlice>> }
  | { readonly kind: 'block.move'; readonly id: BlockId; readonly parent: BlockId; readonly before: BlockId | null; readonly expectedParent?: BlockId }
  | { readonly kind: 'block.delete'; readonly id: BlockId }
  | { readonly kind: 'block.setAttrs'; readonly id: BlockId; readonly patch: AttrPatch }
  | { readonly kind: 'block.retype'; readonly id: BlockId; readonly expectedType: string; readonly type: string; readonly attrs: JsonObject;
      /** 空正文槽的创建或移除。普通同槽改型不得携带。 */
      readonly emptyBody?: true }
  | { readonly kind: 'text.delta'; readonly id: BlockId; readonly slot: TextSlot; readonly delta: TextDelta }
  /** 源和目的地均以本条操作应用前为基线，同槽落在源区间边界或内部时不改变文档。 */
  | { readonly kind: 'text.move'; readonly source: TextRange; readonly destination: TextPosition }
  | BlockSplitOperation
  | { readonly kind: 'block.merge'; readonly leftId: BlockId; readonly rightId: BlockId; readonly slot: TextSlot;
      /** Core 从执行基线记录的左槽长度，可由位置映射恢复时可以省略。 */
      readonly prefixLength?: number }
  | { readonly kind: 'block.restore'; readonly parent: BlockId; readonly before: BlockId | null; readonly rootId: BlockId; readonly blocks: readonly RestorableBlock[] }

export interface TextPosition {
  readonly blockId: BlockId
  readonly slot: TextSlot
  readonly offset: number
}

export interface Point extends TextPosition {
  readonly assoc: -1 | 1
}

/** 同一槽内的非空 UTF-16 半开区间，端点须为合法字符边界。 */
export interface TextRange {
  readonly blockId: BlockId
  readonly slot: TextSlot
  readonly from: number
  readonly to: number
}

export interface VersionedPoint {
  readonly documentEpoch: string
  /** PositionTimeline 只解析带当前引擎代际的游标。旧持久位置需要用其保存的文档基线恢复。 */
  readonly engineGeneration?: string
  readonly revision: number
  readonly point: Point
}

export class DocumentError extends Error {
  readonly code: 'invalid-data' | 'schema' | 'limit' | 'conflict' | 'lifecycle'

  constructor(code: DocumentError['code'], message: string) {
    super(message)
    this.name = 'DocumentError'
    this.code = code
  }
}
