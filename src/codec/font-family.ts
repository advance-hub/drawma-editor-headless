/** 限制为字体族列表，避免导出的内联 CSS 带入其他声明或 URL。 */
export function safeFontFamily(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 1024) return undefined
  const trimmed = value.trim()
  return trimmed && trimmed.split(',').every((part) => /^\s*(?:'[^'";:{}()<>\\\x00-\x1f]+'|"[^'";:{}()<>\\\x00-\x1f]+"|[\p{L}\p{N}_ -]+)\s*$/u.test(part))
    ? trimmed : undefined
}

/** 浏览器 CSSOM 会把单引号改为双引号；选中状态按实际字体族比较。 */
export function fontFamiliesEqual(left: string | undefined, right: string | undefined): boolean {
  const normalize = (value?: string) => value?.split(',').map((part) => part.trim().replace(/^(['"])(.*)\1$/, '$2').toLowerCase()).join(',')
  return normalize(left) === normalize(right)
}
