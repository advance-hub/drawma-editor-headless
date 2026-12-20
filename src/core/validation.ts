/** 快照边界校验与 JSON 预算，独立导入时不创建编辑会话。 */
export { assertKey, assertObject, emptyJsonContainer, measureJson, cloneJson, copySnapshotInput } from './json.ts'
export { validateSchemaBundle } from './schema.ts'
export { defaultLimits, indexTree } from './snapshot.ts'
export { MarkPool, TextBuffer } from './text.ts'
