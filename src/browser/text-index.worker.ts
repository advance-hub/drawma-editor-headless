import { segmentText, type TextIndexWorkerMessage, type TextIndexWorkerReply } from '../derived/text-index-worker.ts'

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<TextIndexWorkerMessage>) => void) | null
  postMessage(reply: TextIndexWorkerReply): void
}

scope.onmessage = ({ data }) => {
  try { scope.postMessage({ id: data.id, result: segmentText(data) }) }
  catch (error) { scope.postMessage({ id: data.id, error: String(error) }) }
}
