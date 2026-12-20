import assert from 'node:assert/strict'
import test from 'node:test'
import { DocumentEngine, type BlockRecord, type DocumentSnapshot, type Operation } from '../src/core/index.ts'

interface ReferenceLetter {
  readonly letter: string
  readonly bold: boolean
}

interface ReferenceBlock {
  readonly id: string
  letters: ReferenceLetter[]
  color?: string
}

const initial: DocumentSnapshot = {
  schemaVersion: 1,
  documentId: 'reference',
  rootId: 'root',
  blocks: { root: { type: 'page', attrs: {} } },
  children: {},
  texts: {},
}

function canonicalModel(engine: DocumentEngine): ReferenceBlock[] {
  return engine.getChildren('root').map((id) => {
    const letters = (engine.getText(id, 'body')?.toRuns() ?? []).flatMap((run) =>
      'text' in run ? [...run.text].map((letter) => ({ letter, bold: run.marks?.some((mark) => mark.type === 'bold') ?? false })) : [])
    const color = engine.getAttr(id, 'color')
    return typeof color === 'string' ? { id, letters, color } : { id, letters }
  })
}

test('随机局部操作和撤销重做在数组参考模型、在线状态与操作重放中一致', () => {
  let seed = 0xfeb693e1
  let nextId = 0
  const pick = (max: number) => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0
    return Math.floor(seed / 0x100000000 * max)
  }
  const engine = new DocumentEngine(initial)
  const replay = new DocumentEngine(initial)
  const model: ReferenceBlock[] = []
  const liveRetired = new Set<string>()

  function expectModel(iteration: number) {
    assert.deepEqual(canonicalModel(engine), model, `参考模型，第 ${iteration} 次`)
    const snapshot = engine.exportSnapshot()
    assert.deepEqual(replay.exportSnapshot(), snapshot, `操作重放，第 ${iteration} 次`)
    assert.deepEqual([...(snapshot.retiredIds ?? [])], [...liveRetired].sort(), `退役 ID，第 ${iteration} 次`)
    const reopened = new DocumentEngine(snapshot)
    assert.deepEqual(engine.snapshotUsage, reopened.snapshotUsage, `重建快照预算，第 ${iteration} 次`)
    assert.equal(engine.snapshotUsage.utf8Bytes, Buffer.byteLength(JSON.stringify(snapshot)), `UTF-8 快照预算，第 ${iteration} 次`)
    for (const { id } of model) assert.equal(engine.getParent(id), 'root')
    for (const id of liveRetired) assert.equal(engine.getBlock(id), undefined)
  }

  function replaceModel(next: ReferenceBlock[]) {
    const willBeActive = new Set(next.map((block) => block.id))
    for (const block of model) if (!willBeActive.has(block.id)) liveRetired.add(block.id)
    for (const id of willBeActive) liveRetired.delete(id)
    model.splice(0, model.length, ...next)
  }

  for (let iteration = 0; iteration < 500; iteration++) {
    const beforeModel = structuredClone(model)
    const action = !model.length ? 0 : pick(8)
    const index = pick(model.length)
    const block = model[index]
    let operation: Operation
    switch (action) {
      case 0: {
        const id = `new-${nextId++}`
        const at = pick(model.length + 1)
        const before = model[at]?.id ?? null
        const record: BlockRecord = { id, type: 'paragraph', attrs: {} }
        operation = { kind: 'block.insert', record, parent: 'root', before, initialText: [{ text: 'abc' }] }
        model.splice(at, 0, { id, letters: [...'abc'].map((letter) => ({ letter, bold: false })) })
        break
      }
      case 1: {
        model.splice(index, 1)
        const at = pick(model.length + 1)
        operation = { kind: 'block.move', id: block.id, parent: 'root', before: model[at]?.id ?? null }
        model.splice(at, 0, block)
        break
      }
      case 2: {
        operation = { kind: 'block.delete', id: block.id }
        model.splice(index, 1)
        liveRetired.add(block.id)
        break
      }
      case 3: {
        const at = pick(block.letters.length + 1)
        const bold = pick(2) === 1
        const inserted = pick(2) === 1 ? 'x' : 'yz'
        operation = {
          kind: 'text.delta', id: block.id, slot: 'body',
          delta: [...(at ? [{ retain: at }] : []), { insert: inserted, attributes: bold ? { bold: true } : {} }],
        }
        block.letters.splice(at, 0, ...[...inserted].map((letter) => ({ letter, bold })))
        break
      }
      case 4: {
        const newId = `new-${nextId++}`
        const offset = pick(block.letters.length + 1)
        operation = { kind: 'block.split', id: block.id, slot: 'body', offset, newId }
        const right = { ...block, id: newId, letters: block.letters.splice(offset) }
        model.splice(index + 1, 0, right)
        break
      }
      case 5: {
        const right = model[index + 1]
        if (right) {
          operation = { kind: 'block.merge', leftId: block.id, rightId: right.id, slot: 'body' }
          block.letters.push(...right.letters)
          model.splice(index + 1, 1)
          liveRetired.add(right.id)
        } else {
          const color = pick(2) ? 'black' : 'red'
          operation = { kind: 'block.setAttrs', id: block.id, patch: { set: { color } } }
          block.color = color
        }
        break
      }
      default: {
        const offset = pick(block.letters.length)
        const count = pick(block.letters.length - offset) + 1
        const remove = action === 6
        const format = pick(2) === 1
        operation = {
          kind: 'text.delta', id: block.id, slot: 'body', delta: block.letters.length ?
            [...(offset ? [{ retain: offset }] : []), remove ? { delete: count } : { retain: count, attributes: { bold: format ? true : null } }] :
            [],
        }
        if (remove) block.letters.splice(offset, count)
        else {
          for (let index = offset; index < Math.min(offset + count, block.letters.length); index++) {
            block.letters[index] = { letter: block.letters[index].letter, bold: format }
          }
        }
      }
    }
    const commit = engine.execute([operation], { captureInverse: true })
    replay.execute(commit.ops, { origin: 'remote' })
    expectModel(iteration)

    if (iteration % 13 === 0 && commit.inverse?.length) {
      const afterModel = structuredClone(model)
      const undone = engine.execute(commit.inverse, { origin: 'history', captureInverse: true })
      replay.execute(undone.ops, { origin: 'remote' })
      replaceModel(beforeModel)
      expectModel(iteration)
      const redone = engine.execute(undone.inverse!, { origin: 'history' })
      replay.execute(redone.ops, { origin: 'remote' })
      replaceModel(afterModel)
      expectModel(iteration)
    }
  }
})
