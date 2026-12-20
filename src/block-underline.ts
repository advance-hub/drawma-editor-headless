import type { AttrPatch, JsonObject } from './core/index.ts'
import { resetStyles, styleValue, type BlockStyleAdapter } from './block-style.ts'

export function blockUnderline(attrs: JsonObject, styles?: BlockStyleAdapter): boolean {
  return styleValue(attrs, 'blockUnderline', styles) === true
}

export function underlinePatch(attrs: JsonObject, enabled: boolean, styles?: BlockStyleAdapter): AttrPatch {
  return enabled ? { set: { blockUnderline: true } } : resetStyles(attrs, ['blockUnderline'], styles)
}
