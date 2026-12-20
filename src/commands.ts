import { DocumentError, type Commit, type DocumentEngine, type DocumentReader, type Operation } from './core/index.ts'
import { cloneJson } from './core/json.ts'

export type EditReader = Pick<DocumentReader, 'documentId' | 'rootId' | 'epoch' | 'engineGeneration' | 'revision'
  | 'getBlock' | 'getAttr' | 'getChildren' | 'getParent' | 'getText'>

export interface EditBase {
  readonly documentId: string
  readonly epoch: string
  readonly engineGeneration: string
  readonly revision: number
}

export interface EditPlan extends EditBase {
  readonly ops: readonly Operation[]
}

export function captureEditBase(reader: DocumentReader): EditBase {
  return Object.freeze({ documentId: reader.documentId, epoch: reader.epoch, engineGeneration: reader.engineGeneration, revision: reader.revision })
}

export function planDocumentEdit(engine: DocumentReader, resolve: (reader: EditReader) => readonly Operation[]): EditPlan {
  const reader: EditReader = Object.freeze({
    ...captureEditBase(engine),
    rootId: engine.rootId,
    getBlock: engine.getBlock.bind(engine),
    getAttr: engine.getAttr.bind(engine),
    getChildren: engine.getChildren.bind(engine),
    getParent: engine.getParent.bind(engine),
    getText: engine.getText.bind(engine),
  })
  const ops = engine.readonly(() => cloneJson(resolve(reader)))
  return Object.freeze({ ...captureEditBase(engine), ops })
}

export function applyDocumentEdit(engine: DocumentEngine, plan: EditPlan): Commit {
  if (plan.documentId !== engine.documentId || plan.epoch !== engine.epoch || plan.engineGeneration !== engine.engineGeneration) {
    throw new DocumentError('conflict', '编辑计划属于其他文档或文档世代')
  }
  return engine.execute(plan.ops, { expectedRevision: plan.revision })
}
