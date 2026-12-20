// 扩展合同按确定性的键顺序构建，避免对象插入顺序影响摘要。
const unsupportedKeys = new Set(['__proto__', 'prototype', 'constructor'])
const encoder = new TextEncoder()
const canonicalLimits = { jsonDepth: 128, transactionBytes: Number.MAX_SAFE_INTEGER }
type LimitError = (field: keyof typeof canonicalLimits, limit: number) => Error
interface JsonBudget {
  remaining: number
  readonly limits: typeof canonicalLimits
  readonly limitError?: LimitError
}

function limitError(budget: JsonBudget, field: keyof typeof canonicalLimits): Error {
  return budget.limitError?.(field, budget.limits[field]) ?? new RangeError('JSON exceeds ' + field)
}

export function plainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

export function cloneJson(value: unknown, depth: number, budget: JsonBudget): unknown {
  if (depth < 0) throw limitError(budget, 'jsonDepth')
  if (--budget.remaining < 0) throw limitError(budget, 'transactionBytes')
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'string') {
    budget.remaining -= value.length
    if (budget.remaining < 0) throw limitError(budget, 'transactionBytes')
    return value
  }
  if (typeof value === 'number' && Number.isFinite(value)) return Object.is(value, -0) ? 0 : value
  if (Array.isArray(value)) return Object.freeze(Array.from(value, (item) => cloneJson(item, depth - 1, budget)))
  if (!plainRecord(value)) throw new Error('JSON 包含不可序列化的值')

  const output: Record<string, unknown> = Object.create(null)
  for (const key of Object.keys(value).sort()) {
    budget.remaining -= key.length
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (unsupportedKeys.has(key) || !descriptor || !('value' in descriptor)) throw new Error('JSON 包含非法属性')
    if (descriptor.value !== undefined) output[key] = cloneJson(descriptor.value, depth - 1, budget)
  }
  return Object.freeze(output)
}

export function canonicalString(value: unknown, limitError?: LimitError): string {
  return JSON.stringify(cloneJson(value, canonicalLimits.jsonDepth, {
    remaining: canonicalLimits.transactionBytes, limits: canonicalLimits, limitError,
  }))
}

export async function digestString(serialized: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(serialized))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}
