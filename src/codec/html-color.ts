export function dottedColor(value: unknown): value is string {
  return typeof value === 'string' && /^#(?:[a-f\d]{3,4}|[a-f\d]{6}|[a-f\d]{8})$/i.test(value)
}

/** 粘贴与文件交换共用。只允许颜色字面值，不透传变量、资源地址或额外声明。 */
export function safeColor(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 &&
    /^(?:#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|[a-z]{1,24}|(?:rgba?|hsla?)\([\d\s.%+\-,/]+\))$/i.test(value)
}

/** 外发前由当前文档的 CSSOM 验证具体色名和函数参数。无 DOM 时只接受十六进制。 */
export function clipboardColor(value: unknown, document?: Document): value is string {
  if (dottedColor(value)) return true
  if (!document || !safeColor(value)) return false
  const style = document.createElement('span').style
  style.color = value
  return !!style.color
}
