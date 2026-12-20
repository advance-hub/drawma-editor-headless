import { get, inspect, getLabels, t, type Example, type Notebook } from './notebook.ts'

declare const __SAMPLE_FILES__: Record<Example, { name: string, source: string }>
export function createInspector() {
  const code = get('json')
  const copy = get('copy')
  const save = document.querySelector<HTMLAnchorElement>('#save-file')!
  const tabs = document.querySelectorAll<HTMLButtonElement>('[data-view]')
  const scroll = get('scroll')
  let selected = 'texts'
  let payload = ''

  // 源码和用户输入都只写入文本节点。限制长文的着色范围，复制和下载仍保留完整内容。
  function display(text: string, source: boolean) {
    if (payload === text && code.dataset.kind === (source ? 'ts' : 'json')) return
    payload = text
    code.dataset.kind = source ? 'ts' : 'json'
    const fragment = document.createDocumentFragment()
    const max = 32000
    const tokens = source ? /(\/\/.*|'(?:\\.|[^'\\])*'|\b(?:const|return|export|import|function|type|from|if|let|new)\b)/g
      : /("(?:\\.|[^"\\])*"\s*:?|\b(?:true|false|null)\b)/g
    let rows = 0
    for (const line of payload.slice(0, max).trimEnd().split('\n')) {
      if (++rows > 500) break
      const row = document.createElement('span')
      row.className = 'line'
      if (line.length > 1800) row.textContent = line
      else line.split(tokens).forEach((part, i) => {
        if (i % 2 === 0) row.append(part)
        else {
          const token = document.createElement('span')
          token.className = part.startsWith('//') ? 'comment' : part.endsWith(':') ? 'key'
            : /^['"]/.test(part) ? 'value' : 'keyword'
          token.textContent = part
          row.append(token)
        }
      })
      fragment.append(row, '\n')
    }
    if (payload.length > max || rows > 500) {
      fragment.append(t('Preview truncated. Copy for the full data.', '预览已截断，复制可获得完整内容。'))
    }
    code.replaceChildren(fragment)
  }

  function updatePanel(mode: Example, notebook: Notebook) {
    const source = selected === 'source'
    const sample = __SAMPLE_FILES__[mode]
    const label = source ? t('Copy TypeScript', '复制 TypeScript') : t('Copy JSON', '复制 JSON')
    copy.title = label
    copy.setAttribute('aria-label', label)
    scroll.setAttribute('aria-label', source ? sample.name : 'JSON')
    get('filename').textContent = source ? sample.name : 'JSON'
    get('hint').hidden = selected !== 'ops' || !!notebook.editor.reader.revision
    save.hidden = !source
    if (source && save.download !== sample.name) {
      save.download = sample.name
      save.href = 'data:text/plain;charset=utf-8,' + encodeURIComponent(sample.source)
    }
    if (source) return display(sample.source, true)
    const data = inspect(mode, notebook, selected)
    // 每行对应表格中的一班船，仍可直接复制为标准 JSON。
    if (mode === 'table' && selected === 'texts' && Array.isArray(data)) {
      const rows = data.map(row => '  ' + JSON.stringify(row))
      return display('[\n' + rows.join(',\n') + '\n]', false)
    }
    display(JSON.stringify(data, null, 2), false)
  }

  function openPanel(name: string) {
    selected = name
    for (const item of tabs) item.setAttribute('aria-pressed', String(item.dataset.view === selected))
    scroll.scrollTop = scroll.scrollLeft = 0
  }

  function resetPanel(mode: Example) {
    tabs[0].textContent = getLabels()[mode].panel
    openPanel('texts')
  }

  function bindPanels(render: () => void, notify: (message: string) => void) {
    for (const tab of tabs) tab.onclick = () => {
      openPanel(tab.dataset.view!)
      render()
    }
    copy.onclick = async () => {
      render()
      const source = selected === 'source'
      try {
        await navigator.clipboard.writeText(payload)
        notify(source ? t('Source copied', '已复制源码') : t('JSON copied', '已复制 JSON'))
      } catch {
        const range = document.createRange()
        range.selectNodeContents(code)
        window.getSelection()?.removeAllRanges()
        window.getSelection()?.addRange(range)
        notify(t('Copy the selected preview manually.', '已选中预览内容，请手动复制。'))
      }
    }
  }
  return { bindPanels, resetPanel, updatePanel }
}
