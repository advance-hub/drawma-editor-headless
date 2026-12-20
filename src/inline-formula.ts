export function validInlineLatex(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 16384 && !!value.trim() && value.isWellFormed() && !/[\u0000\ufffc]/.test(value)
}

export function inlineFormulaAttrs(latex: string) {
  return { latex, label: '$' + latex + '$' }
}
