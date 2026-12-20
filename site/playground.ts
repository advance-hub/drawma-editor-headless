import { NOTE_MAX_LENGTH } from '../examples/note-plugin.ts'
import { attach, getEntry, exampleKey, getFirstNote, get, getLabels, openNotebook, t, type Example, type Notebook } from './notebook.ts'
import { createInspector } from './inspector.ts'

// 文档通过客户端路由反复挂载首页，编辑实例与监听器均跟随本次挂载。
export function mountPlayground(changeURL: (query: string) => void) {
  const { bindPanels, resetPanel, updatePanel } = createInspector()
  const firstNote = getFirstNote()
  const entry = getEntry()
  const events = new AbortController()
  const examples = document.querySelectorAll<HTMLButtonElement>('[data-example]')
  const paper = document.querySelector<HTMLElement>('.note')!
  const records = new Map<Example, Notebook>()
  const demo = get('demo')
  const notice = get('notice')
  let active: { mode: Example, book: Notebook, view: ReturnType<typeof attach> } | undefined
  let pending = 0
  let switching = false
  let closed = false
  let messageTimer: number
  entry.maxLength = NOTE_MAX_LENGTH
  entry.value = firstNote

  function notify(message: string) {
    clearTimeout(messageTimer)
    notice.textContent = message
    get('privacy').hidden = !!message
    if (message) messageTimer = window.setTimeout(() => notify(''), 4200)
  }

  function report(error: unknown) {
    if (active?.mode === 'plugin' && (!entry.value.trim() || /[\u2028\u2029]/.test(entry.value))) {
      notify(t('Write a single line before appending.', '请先输入一行非空手记。'))
      entry.focus()
    } else notify(t('Edit failed. ', '操作失败。') + String(error))
  }

  function render() {
    if (!active) return
    const { mode, book } = active
    const session = book.editor.getState()
    const revision = book.editor.reader.revision
    get('revision').textContent = t('Revision ', '修订 ') + revision
    get('undo').toggleAttribute('disabled', !session.canUndo)
    get('redo').toggleAttribute('disabled', !session.canRedo)
    get('reset').toggleAttribute('disabled', !revision && !(mode === 'plugin' && entry.value !== firstNote))
    updatePanel(mode, book)
  }

  function changed(book: Notebook) {
    if (active?.book !== book) return
    cancelAnimationFrame(pending)
    pending = requestAnimationFrame(() => {
      render()
      if (active?.book === book && active.mode === 'plugin' && book.latest.some(op => op.kind === 'block.insert')) {
        paper.scrollTop = paper.scrollHeight
      }
    })
  }

  function showMode(mode: Example, initial: boolean) {
    const { title, page, instruction, guide } = getLabels()[mode]
    demo.dataset.exampleMode = mode
    get('chapter').textContent = title + '  /  ' + page
    get('instruction').textContent = instruction
    get('append').hidden = mode !== 'plugin'
    get('select-cells').hidden = get('append-row').hidden = mode !== 'table'
    get('undo').parentElement!.setAttribute('aria-label', mode === 'table'
      ? t('Table tools', '表格工具') : t('Format text', '文本样式'))
    get('guide').setAttribute('href', './' + guide + '/')
    for (const button of examples) button.setAttribute('aria-pressed', String(button.dataset.example === mode))
    for (const button of document.querySelectorAll('.tools [aria-pressed]')) button.removeAttribute('aria-pressed')
    const query = mode === 'basic' ? '' : '?example=' + mode
    if (!initial) changeURL(query)
    paper.scrollTop = 0
    resetPanel(mode)
    notify('')
    render()
  }

  async function select(mode: Example, reset = false) {
    if (switching || closed || (!reset && active?.mode === mode)) return
    const initial = !active
    const previous = records.get(mode)
    switching = true
    demo.setAttribute('aria-busy', 'true')
    demo.inert = true
    try {
      const book = previous && !reset ? previous : await openNotebook(mode, changed)
      if (closed) { book.dispose(); return }
      // 新视图准备好后才换掉旧视图。切换只释放 DOM，重置才释放对应的文档和历史。
      const host = document.createElement('div')
      host.id = 'editor'
      let view
      try { view = attach(mode, book.editor, host, report) }
      catch (error) {
        if (book !== previous) book.dispose()
        throw error
      }
      cancelAnimationFrame(pending)
      active?.view.destroy()
      get('editor').replaceWith(host)
      if (reset) {
        previous?.dispose()
        if (mode === 'plugin') entry.value = firstNote
      }
      records.set(mode, book)
      active = { mode, book, view }
      showMode(mode, initial)
      demo.dataset.ready = 'true'
    } catch (error) {
      notify(t('Could not open this example. ', '示例打开失败。') + String(error))
    } finally {
      switching = false
      demo.inert = !active
      demo.setAttribute('aria-busy', 'false')
    }
  }

  for (const button of examples) button.onclick = () => select(exampleKey(button.dataset.example))
  for (const id of ['select-cells', 'append-row']) {
    const button = get(id)
    button.onmousedown = event => event.preventDefault()
    button.onclick = () => {
      if (active?.mode !== 'table') return
      const { runtime } = active.view
      const table = get('editor').querySelector('table')
      const tableId = table?.closest<HTMLElement>('[data-drawma-type=table]')?.dataset.drawmaBlock
      const start = table?.rows[1]?.cells[0]?.dataset.drawmaBlock
      const end = table?.rows[2]?.cells[1]?.dataset.drawmaBlock
      try {
        const done = id === 'select-cells' ? start && end && runtime.selectTableRectangle(start, end)
          : table && tableId && runtime.insertTableLineAt(tableId, 'row', table.rows.length)
        if (done) runtime.focusSelection()
        else notify(t('Reset the example to restore the original table.', '重置示例可以恢复原始表格。'))
      } catch (error) { report(error) }
    }
  }
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-format]')) {
    button.onmousedown = event => event.preventDefault()
    button.onclick = () => {
      if (!active) return
      const { runtime } = active.view
      const name = button.dataset.format!
      try {
        if (name === 'undo' || name === 'redo') runtime.applyHistory(name)
        else if (name === 'h1' || name === 'h2') runtime.formatBlocks({ type: 'heading', level: name === 'h1' ? 1 : 2 })
        else if (name === 'paragraph' || name === 'quote') runtime.formatBlocks({ type: name })
        else runtime.toggleMark(name)
        runtime.focusSelection()
      } catch (error) { report(error) }
    }
  }

  entry.oninput = () => {
    notify('')
    entry.setCustomValidity(entry.value.trim() ? '' : t('Enter a note.', '请输入手记。'))
    render()
  }
  get('append').onsubmit = event => {
    event.preventDefault()
    if (active?.mode !== 'plugin') return
    try {
      active.book.editor.commands.appendNote()
      entry.focus()
      entry.select()
    } catch (error) { report(error) }
  }
  bindPanels(render, notify)

  get('reset').onclick = async () => {
    if (!active || !confirm(t('Discard changes to this example?', '丢弃当前示例的修改？'))) return
    await select(active.mode, true)
    entry.setCustomValidity('')
    get('editor').focus({ preventScroll: true })
  }
  get('download').onclick = () => {
    if (!active) return
    const data = active.book.editor.reader.exportSnapshot()
    const file = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(file)
    a.download = data.documentId + '.json'
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }

  document.addEventListener('selectionchange', () => {
    const anchor = window.getSelection()?.anchorNode
    if (active?.mode === 'table') {
      const editor = get('editor')
      const previous = editor.querySelector('td[data-current-cell]')
      const next = anchor && editor.contains(anchor) ? anchor.parentElement?.closest('td') : null
      if (previous !== next) {
        previous?.removeAttribute('data-current-cell')
        next?.setAttribute('data-current-cell', '')
      }
    }
    if (!anchor || !get('editor').contains(anchor)) return
    const el = anchor.nodeType === 1 ? anchor as Element : anchor.parentElement
    for (const [name, tag] of Object.entries({ bold: 'strong', italic: 'em', underline: 'u', strike: 's', code: 'code', quote: 'blockquote', h1: 'h1', h2: 'h2', paragraph: 'p' })) {
      get(name).setAttribute('aria-pressed', String(!!el?.closest(tag)))
    }
  }, { signal: events.signal })

  void select(exampleKey(new URL(location.href).searchParams.get('example')))
  return () => {
    closed = true
    events.abort()
    clearTimeout(messageTimer)
    cancelAnimationFrame(pending)
    active?.view.destroy()
    for (const record of records.values()) record.dispose()
    records.clear()
  }
}
