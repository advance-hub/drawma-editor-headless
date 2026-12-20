import type { JsonObject } from '../core/index.ts'
import { styleValue, type BlockStyleAdapter } from '../block-style.ts'

/** 仅保留可移植的语言标记，避免把外来类名和迁移扩展一起写出。 */
export function codeLanguage(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_+#.-]{0,63}$/i.test(value) ? value : undefined
}

export function blockLanguage(attrs: JsonObject, styles?: BlockStyleAdapter): string | undefined {
  return codeLanguage(styleValue(attrs, 'language', styles))
}

export function htmlLanguage(codeClass?: string | null, preClass?: string | null): string | undefined {
  for (const value of [codeClass, preClass]) {
    const token = value?.match(/(?:^|\s)language-(\S+)/i)
    const language = codeLanguage(token?.[1])
    if (language) return language
  }
}
