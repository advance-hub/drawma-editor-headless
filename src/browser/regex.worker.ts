import { matchBatch, type RegexBatch, type RegexReply } from './regex-batch.ts'

const scope = globalThis as unknown as {
  onmessage(event: MessageEvent<RegexBatch>): void
  postMessage(reply: RegexReply, transfer?: Transferable[]): void
}

scope.onmessage = ({ data }) => {
  try {
    const result = matchBatch(data)
    scope.postMessage(result, 'offsets' in result ? result.offsets.map(array => array.buffer) : [])
  } catch {
    scope.postMessage({ error: '正则表达式无效或过于复杂' })
  }
}
