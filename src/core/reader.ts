import type { DocumentEngine } from './engine.ts'

export type DocumentReader = Pick<DocumentEngine,
  'documentId' | 'rootId' | 'epoch' | 'engineGeneration' | 'revision' | 'schema' | 'schemaVersion' | 'limits' | 'blockStyles' |
  'getBlock' | 'getAttr' | 'getChildren' | 'getChildCount' | 'getChildAt' | 'getChildRank' | 'iterateChildren' |
  'getParent' | 'getText' | 'exportSnapshot' | 'readonly' | 'subscribe'> &
  Partial<Pick<DocumentEngine, 'visitTextBuffers'>>

const readers = new WeakMap<DocumentEngine, DocumentReader>()

/** 每个引擎实例只建一个读视图，宿主可用它的身份识别实例替换。 */
export function readDocument(engine: DocumentEngine): DocumentReader {
  const cached = readers.get(engine)
  if (cached) return cached
  const reader: DocumentReader = Object.freeze({
    blockStyles: engine.blockStyles,
    documentId: engine.documentId,
    rootId: engine.rootId,
    epoch: engine.epoch,
    engineGeneration: engine.engineGeneration,
    get revision() { return engine.revision },
    schema: engine.schema,
    schemaVersion: engine.schemaVersion,
    limits: engine.limits,
    getBlock: engine.getBlock.bind(engine),
    getAttr: engine.getAttr.bind(engine),
    getChildren: engine.getChildren.bind(engine),
    getChildCount: engine.getChildCount.bind(engine),
    getChildAt: engine.getChildAt.bind(engine),
    getChildRank: engine.getChildRank.bind(engine),
    iterateChildren: engine.iterateChildren.bind(engine),
    getParent: engine.getParent.bind(engine),
    getText: engine.getText.bind(engine),
    visitTextBuffers: engine.visitTextBuffers.bind(engine),
    exportSnapshot: engine.exportSnapshot.bind(engine),
    readonly: engine.readonly.bind(engine),
    subscribe: engine.subscribe.bind(engine),
  })
  readers.set(engine, reader)
  return reader
}
