import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, readdir } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { extname, join, sep } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'

const base = '/drawma-editor-headless/'
const files = new Map()
const types = { '.js': 'application/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml' }
for (const name of await readdir('.build-site', { recursive: true, withFileTypes: true })) {
  if (!name.isFile()) continue
  const file = join(name.parentPath, name.name)
  const path = base + file.split(sep).slice(1).join('/')
  const text = await readFile(file, 'utf8')
  assert.ok(!text.includes(process.cwd()) && !text.includes('file:///'), path)
  files.set(path, text)
}

test('所有页面在仓库子路径下均可到达，页面只加载本站资源', () => {
  const pages = [...files.keys()].filter(path => path.endsWith('index.html'))
  assert.equal(pages.length, 22)
  assert.ok(files.has(base + '.nojekyll'))
  assert.ok(files.has(base + 'LICENSE.txt') && files.has(base + 'THIRD_PARTY_NOTICES.txt'))
  for (const path of pages) {
    for (const [, value] of files.get(path).matchAll(/(?:src|href)="([^"]+)"/g)) {
      if (/^https?:/.test(value)) continue
      const dest = new URL(value, 'http://localhost' + path).pathname.replace(/\/$/, '/index.html')
      assert.ok(files.has(dest), path + ' → ' + dest)
    }
  }
})

test('双语文档与源码模板明确禁止商用，站点保留完整许可和依赖声明', async () => {
  assert.equal(files.get(base + 'LICENSE.txt'), await readFile('LICENSE', 'utf8'))
  assert.equal(files.get(base + 'THIRD_PARTY_NOTICES.txt'), await readFile('THIRD_PARTY_NOTICES.md', 'utf8'))
  for (const [lang, label, file] of [['', 'Noncommercial use only', 'README.md'], ['zh/', '禁止商用', 'README.zh-CN.md']]) {
    assert.ok((await readFile(file, 'utf8')).includes('[' + label + '](LICENSE)'))
    for (const [path, html] of files) {
      if (!path.endsWith('/index.html') || path.startsWith(base + 'zh/') !== Boolean(lang)) continue
      assert.ok(html.includes('href="' + base + 'LICENSE.txt"') && html.includes(label), path)
    }
  }
})

test('两份 README 的模板链接在仅含运行时的安装包中仍指向公开源码', async () => {
  for (const file of ['README.md', 'README.zh-CN.md']) {
    const markdown = await readFile(file, 'utf8')
    for (const name of ['field-notes.ts', 'nested-list.ts', 'table.ts', 'check-item.ts', 'note-plugin.ts', 'try-extensions.ts']) {
      const path = 'examples/' + name
      assert.ok(markdown.includes('](https://github.com/advance-hub/drawma-editor-headless/blob/main/' + path + ')'), file + ' → ' + path)
      assert.ok((await readFile(path, 'utf8')).trim())
    }
  }
})

test('文档里的无界面示例和自定义命令可直接执行', async () => {
  for (const [path, expected] of [['README.md', 'Hello!\nHello\nHello!'], ['site/content/en/extensions/index.md', '1\n0'],
    ['site/content/zh/extensions/index.md', '1\n0'], ['site/content/en/model/index.md', 'Fuji at dawn'],
    ['site/content/en/lists/index.md', '1'], ['site/content/zh/lists/index.md', '1'],
    ['site/content/en/tables/index.md', '2'], ['site/content/zh/tables/index.md', '2']]) {
    const markdown = await readFile(path, 'utf8')
    const snippet = markdown.match(/```ts\n([\s\S]*?)```/)[1]
    const out = execFileSync(process.execPath, ['--input-type=module-typescript', '-'], { input: snippet, encoding: 'utf8' })
    assert.ok(out.trim().startsWith(expected), out)
  }
})

test('两种语言的可组合编辑器示例支持命令、Markdown 和撤销', async () => {
  for (const path of ['README.md', 'README.zh-CN.md', 'site/content/zh/extensions/index.md', 'site/content/en/extensions/index.md']) {
    const markdown = await readFile(path, 'utf8')
    const snippets = [...markdown.matchAll(/```ts\n([\s\S]*?)```/g)]
    const example = snippets.find(match => match[1].includes('editor.commands.exclaim()'))
    assert.ok(example, path)
    const out = execFileSync(process.execPath, ['--input-type=module-typescript', '-'], { input: example[1], encoding: 'utf8' })
    assert.equal(out.trim(), 'Hello!\nHello')
  }
})

test('中英文清单和插件示例均使用仓库模板，历史和状态可复现', async () => {
  for (const lang of ['en', 'zh']) {
    for (const [chapter, command, expected] of [
      ['extensions', 'editor.dispatch(\'check-item.toggle\'', 'true\nfalse'],
      ['plugins', 'editor.commands.appendNote()', '1\n2\n1\n2'],
    ]) {
      const md = await readFile('site/content/' + lang + '/' + chapter + '/index.md', 'utf8')
      const code = [...md.matchAll(/```ts\n([\s\S]*?)```/g)].find(match => match[1].includes(command))
      assert.ok(code, chapter)
      const text = execFileSync(process.execPath, ['--input-type=module-typescript', '-'], { input: code[1], encoding: 'utf8' })
      assert.equal(text.trim(), expected)
    }
  }
})

async function preview(t, options = {}) {
  const server = createServer((req, res) => {
    const path = req.url.split('?')[0].replace(/\/$/, '/index.html')
    if (!files.has(path)) return res.writeHead(404).end()
    res.writeHead(200, { 'Content-Type': (types[extname(path)] ?? 'text/plain') + '; charset=utf-8' }).end(files.get(path))
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  const browser = await chromium.launch({ timeout: 90000 })
  t.after(() => browser.close())
  const url = 'http://127.0.0.1:' + server.address().port + base
  const page = await browser.newPage({ permissions: ['clipboard-read', 'clipboard-write'], ...options })
  page.setDefaultTimeout(20000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', r => { if (!r.url().startsWith(url)) errors.push(r.url()) })
  page.on('response', r => { if (!r.ok()) errors.push(r.status() + ' ' + r.url()) })
  return { page, url, errors }
}

test('浏览器编辑、格式、快照下载、撤销重做、重置、语言切换与窄屏导航', async t => {
  const { page, url, errors } = await preview(t)
  await page.goto(url)
  await page.waitForSelector('#demo[data-ready]')
  const title = page.locator('#editor h1')
  const state = async () => JSON.parse(await page.locator('#json').textContent())
  assert.equal((await state()).title.body[0].text, 'A morning at Fuji')
  await page.click('[data-view="ops"]')
  await title.click()
  await page.keyboard.insertText('空')
  await page.waitForSelector('#undo:enabled')
  assert.equal((await state())[0].kind, 'text.delta')
  await page.click('#undo')
  await page.waitForSelector('#redo:enabled')
  assert.equal(await title.textContent(), 'A morning at Fuji')
  await page.click('#redo')
  await page.waitForSelector('#redo:disabled')
  assert.ok((await title.textContent()).includes('空'))
  await page.locator('#editor p').last().selectText()
  await page.click('#bold')
  await page.waitForSelector('#editor p:last-of-type strong')
  await page.click('[data-view="snapshot"]')
  await page.click('#copy')
  const data = JSON.parse(await page.evaluate(() => navigator.clipboard.readText()))
  assert.equal(data.texts.end.body[0].marks[0].type, 'bold')
  const download = page.waitForEvent('download')
  await page.click('#download')
  assert.deepEqual(JSON.parse(await readFile(await (await download).path(),'utf8')), data)
  page.once('dialog', d => d.accept())
  await page.click('#reset')
  await page.waitForSelector('#undo:disabled')
  assert.equal(await title.textContent(), 'A morning at Fuji')
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 860 })
    for (const route of ['', 'zh/', 'start/', 'zh/api/']) {
      await page.goto(url + route)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), route + width)
    }
  }
  await page.setViewportSize({ width: 390, height: 840 })
  await switchLanguage(page, 'en')
  await page.waitForSelector('.rp-doc h1:text("API reference")')
  await page.click('.rp-nav-hamburger__sm')
  await page.click('.rp-nav-screen a[href$="#playground"]')
  await page.waitForSelector('#demo[data-ready]')
  assert.deepEqual(errors, [])
})

async function switchLanguage(page, lang, expectedLink) {
  await page.setViewportSize({ width: 390, height: 840 })
  await page.click('.rp-nav-hamburger__sm')
  await page.click('.rp-nav-screen-langs:visible')
  const link = page.locator('.rp-nav-screen a[hreflang="' + lang + '"]:visible')
  if (expectedLink) assert.equal(await link.evaluate(a => a.href), expectedLink)
  await link.click()
  await page.waitForSelector('html[lang="' + lang + '"]')
}

test('中英文指南可搜索嵌套列表、切换外观，并通过章节链接回到演示', async t => {
  const { page, url, errors } = await preview(t)
  await page.setViewportSize({ width: 1440, height: 900 })
  for (const [path, term] of [['zh/', '嵌套列表'], ['', 'Nested lists']]) {
    await page.goto(url + path + 'start/')
    await page.click('.rp-search-button')
    await page.fill('.rp-search-panel__input', term)
    await page.locator('.rp-suggest-item__link[href*="/lists/"]').first().click()
    await page.waitForSelector('.rp-doc h1:text("' + term + '")')
    await page.click('.rp-switch-appearance:visible')
    await page.waitForSelector(path ? 'html.rp-dark' : 'html:not(.rp-dark)')
    await page.click('.rp-doc a[href*="example=lists"]')
    await page.waitForSelector('#demo[data-example-mode=lists]')
    assert.equal(await page.locator('#editor li li li li').count(), 1)
  }
  assert.deepEqual(errors, [])
})

test('从第四层列表末尾反选到首项删除，不残留中间项，撤销重做和继续输入均可用', async t => {
  const { page, url, errors } = await preview(t)
  await page.goto(url)
  await page.waitForSelector('#demo[data-ready]')
  const editor = page.locator('#editor')
  const items = editor.locator('li [data-drawma-slot]')
  await editor.evaluate(host => {
    host.focus()
    getSelection().selectAllChildren(host)
  })
  await page.keyboard.press('Backspace')
  await page.click('#paragraph')
  await page.keyboard.insertText('-')
  await page.keyboard.press('Space')
  const lines = ['第一项', '第二项', '第三项', '第四项']
  for (const [i, value] of lines.entries()) {
    if (i) {
      await page.keyboard.press('Enter')
      await page.keyboard.press('Tab')
    }
    await page.keyboard.insertText(value)
  }
  assert.deepEqual(await items.allTextContents(), lines)
  assert.equal(await editor.locator('li li li li').count(), 1)
  await editor.evaluate(host => {
    const slots = host.querySelectorAll('li [data-drawma-slot]')
    const last = slots[3].firstChild
    getSelection().setBaseAndExtent(last, last.length, slots[0].firstChild, 0)
  })
  await page.keyboard.press('Backspace')
  assert.deepEqual(await items.allTextContents(), [''])
  assert.equal(await editor.locator('ul').count(), 1)
  await page.keyboard.press('ControlOrMeta+z')
  assert.deepEqual(await items.allTextContents(), lines)
  assert.equal(await editor.evaluate(host => {
    const slots = host.querySelectorAll('li [data-drawma-slot]')
    const selection = getSelection()
    return slots[3].contains(selection.anchorNode) && slots[0].contains(selection.focusNode) && !selection.isCollapsed
  }), true)
  await page.click('#redo')
  assert.deepEqual(await items.allTextContents(), [''])
  await page.keyboard.insertText('继续')
  assert.deepEqual(await items.allTextContents(), ['继续'])
  assert.deepEqual(errors, [])
})

test('独立清单、插件状态、输入拒绝、文档切换、键盘和分支历史', async t => {
  const { page, url, errors } = await preview(t)
  await page.goto(url + 'zh/?example=block#playground')
  await page.waitForSelector('#demo[data-example-mode=block]')
  const data = async () => JSON.parse(await page.locator('#json').textContent())
  const mode = async name => {
    await page.click('[data-example=' + name + ']')
    await page.waitForSelector('#demo[data-example-mode=' + name + ']')
  }
  const items = page.getByRole('checkbox')
  assert.equal(await items.count(), 3)
  const tea = items.nth(1)
  await page.locator('.check-item p').first().click()
  await page.keyboard.press('Tab')
  assert.equal(await items.first().evaluate(el => el.matches(':focus')), true)
  await page.keyboard.press('Tab')
  assert.equal(await tea.evaluate(el => el.matches(':focus')), true)
  for (const [key, checked] of [['Space', true], ['Enter', false]]) {
    await page.keyboard.press(key)
    await page.waitForFunction(value => JSON.parse(document.querySelector('#json').textContent)[1].checked === value, checked)
    assert.equal(await tea.evaluate(el => el.matches(':focus')), true)
    assert.equal((await data())[1].text, '带上一壶热茶')
  }
  await tea.click()
  await page.click('[data-view=ops]')
  assert.equal((await data())[0].kind, 'block.setAttrs')
  await page.locator('.check-item p').nth(1).click()
  await page.keyboard.insertText('暖')
  await page.click('[data-view=snapshot]')
  const snapshot = await data()
  assert.ok(snapshot.schemaBundle)
  assert.equal(snapshot.blocks.tea.attrs.checked, true)
  assert.match(snapshot.texts.tea.body[0].text, /暖/)

  await mode('plugin')
  assert.equal((await data()).notes.blocks, 2)
  assert.equal(await page.isDisabled('#undo'), true)
  await page.fill('#entry', '   ')
  await page.click('#append button')
  assert.equal(await page.locator('#entry').evaluate(el => el.validity.valid), false)
  await page.locator('#editor p').first().click()
  await page.keyboard.press('F2')
  await page.waitForSelector('#notice:text("请先输入")')
  assert.equal(await page.isDisabled('#undo'), true)
  const text = '<img src=x> 新手记'
  await page.fill('#entry', text)
  assert.equal(await page.locator('#notice').textContent(), '')
  await page.locator('#entry').press('Enter')
  await page.waitForSelector('#undo:enabled')
  assert.equal((await data()).notes.blocks, 3)
  assert.equal((await data()).operations[0].kind, 'block.insert')
  assert.equal(await page.locator('#editor p').last().textContent(), text)
  assert.equal(await page.locator('#editor img').count(), 0)
  assert.ok(!page.url().includes('img'))
  await page.click('#undo')
  await page.waitForSelector('#redo:enabled')
  assert.equal((await data()).notes.blocks, 2)
  await page.fill('#entry', '第二次')
  await page.locator('#editor p').first().click()
  await page.keyboard.press('F2')
  await page.waitForSelector('#redo:disabled')
  assert.equal((await data()).notes.blocks, 3)
  assert.equal(await page.locator('#editor p').last().textContent(), '第二次')
  await mode('block')
  assert.equal((await data())[1].checked, true)
  assert.match((await data())[1].text, /暖/)
  await page.click('#undo')
  await page.waitForSelector('#redo:enabled')
  assert.equal((await data())[1].text, '带上一壶热茶')
  page.once('dialog', d => d.accept())
  await page.click('#reset')
  await page.waitForSelector('#undo:disabled')
  assert.equal((await data())[1].checked, false)
  await mode('plugin')
  assert.equal(await page.inputValue('#entry'), '第二次')
  assert.equal((await data()).notes.blocks, 3)
  await page.click('#undo')
  await page.waitForSelector('#redo:enabled')
  assert.equal((await data()).notes.blocks, 2)
  assert.deepEqual(errors, [])
})

test('嵌套列表演示支持缩进、反向剪切、粘贴及撤销重做，保留后续行程', async t => {
  const { page, url, errors } = await preview(t)
  await page.goto(url + 'zh/?example=lists#playground')
  await page.waitForSelector('#demo[data-example-mode=lists]')
  const editor = page.locator('#editor')
  const slots = editor.locator('li [data-drawma-slot]')
  const shape = () => slots.evaluateAll(nodes => nodes.map(el => {
    let depth = 0
    for (let p = el.parentElement; p; p = p.parentElement) if (p.tagName === 'LI') depth++
    return [depth, el.textContent]
  }))
  const initial = [[1, '河口湖'], [2, '清晨的渡船'], [3, '北岸码头'], [4, '拍一张倒影'], [2, '湖边早餐'], [1, '返回东京']]
  assert.deepEqual(await shape(), initial)
  await slots.nth(4).click()
  await page.keyboard.press('Tab')
  assert.deepEqual((await shape())[4], [3, '湖边早餐'])
  await page.keyboard.press('Shift+Tab')
  assert.deepEqual(await shape(), initial)
  await slots.evaluateAll(nodes => {
    const end = nodes[4].firstChild
    getSelection().setBaseAndExtent(end, end.length, nodes[0].firstChild, 0)
  })
  await page.keyboard.press('ControlOrMeta+x')
  const cut = [[1, ''], [1, '返回东京']]
  assert.deepEqual(await shape(), cut)
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), initial.slice(0, 5).map(item => item[1]).join('\n'))
  await page.keyboard.press('ControlOrMeta+v')
  await page.waitForSelector('#editor li li li li')
  assert.deepEqual(await shape(), initial)
  await page.keyboard.press('ControlOrMeta+z')
  assert.deepEqual(await shape(), cut)
  await page.click('#redo')
  assert.deepEqual(await shape(), initial)
  // 少选最后一项，早餐还挂在原父项上。粘回去不应在它上方多出空项目。
  for (const key of ['c', 'x']) {
    await slots.evaluateAll(nodes => {
      const end = nodes[3].firstChild
      getSelection().setBaseAndExtent(end, end.length, nodes[0].firstChild, 0)
    })
    await page.keyboard.press('ControlOrMeta+' + key)
    if (key === 'x') assert.deepEqual(await shape(), [[1, ''], ...initial.slice(4)])
    await page.keyboard.press('ControlOrMeta+v')
    await page.waitForFunction(() => getSelection()?.isCollapsed && document.querySelector('#editor li li li li'))
    assert.deepEqual(await shape(), initial, key)
  }
  assert.deepEqual(errors, [])
})

test('触屏候选取消不改正文，确认替换后可撤销到原反选，再跨块输入', async t => {
  const { page, url, errors } = await preview(t, { isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } })
  await page.goto(url + 'zh/?example=basic#playground')
  await page.waitForSelector('#demo[data-ready]')
  const title = page.locator('#editor h1')
  const cdp = await page.context().newCDPSession(page)
  const compose = text => cdp.send('Input.imeSetComposition', {
    text, selectionStart: text.length, selectionEnd: text.length,
  })
  const state = () => page.evaluate(() => JSON.parse(document.querySelector('#json').textContent))
  const offsets = () => page.evaluate(() => [getSelection().anchorOffset, getSelection().focusOffset])
  const initial = await state()
  await title.tap()
  await title.evaluate(el => getSelection().setBaseAndExtent(el.firstChild, 3, el.firstChild, 0))
  await compose('hu')
  await compose('hupan')
  assert.deepEqual(await state(), initial)
  await compose('')
  assert.equal(await title.textContent(), '富士山的清晨')
  assert.deepEqual(await offsets(), [3, 0])
  assert.ok(await page.isDisabled('#undo'))
  await compose('hupan')
  await cdp.send('Input.insertText', { text: '湖畔' })
  assert.equal(await title.textContent(), '湖畔的清晨')
  await page.tap('#undo')
  assert.equal(await title.textContent(), '富士山的清晨')
  assert.deepEqual(await offsets(), [3, 0])
  await page.tap('#redo')
  assert.equal(await title.textContent(), '湖畔的清晨')
  await page.tap('#undo')
  await page.evaluate(() => {
    const start = document.querySelector('#editor h1').firstChild
    const end = document.querySelector('#editor p').firstChild
    getSelection().setBaseAndExtent(end, 2, start, 1)
  })
  await compose('shi')
  await cdp.send('Input.insertText', { text: '是' })
  assert.ok((await title.textContent()).startsWith('富是没亮'))
  assert.equal(await title.locator('strong').textContent(), '河口湖')
  await page.tap('#undo')
  await page.waitForFunction(start => document.querySelector('#editor h1').textContent === start, '富士山的清晨')
  assert.deepEqual(await offsets(), [2, 1])
  await page.waitForFunction(() => JSON.parse(document.querySelector('#json').textContent).opening)
  assert.deepEqual(await state(), initial)
  assert.deepEqual(errors, [])
})

test('渡船表格跨格反选、复制、剪切、删除、粘贴与独立撤销步骤', async t => {
  const { page, url, errors } = await preview(t)
  await page.goto(url + 'zh/?example=table#playground')
  await page.waitForSelector('#demo[data-example-mode=table]')
  const cells = page.locator('#editor td')
  const selected = page.locator('#editor td[data-drawma-cell-selected]')
  const initial = ['出发', '码头', '目的地', '06:10', '北岸', '松林湾', '07:30', '东岸', '白鹭岛',
    '09:15', '西岸', '灯塔', '10:40', '南岸', '老街']
  const cleared = initial.map((text, i) => [3, 4, 6, 7].includes(i) ? '' : text)
  const pasted = initial.map((text, i) => [9, 10, 12, 13].includes(i) ? initial[i - 6] : text)
  const expectCells = async expected => {
    await page.waitForFunction(values => {
      const cells = document.querySelectorAll('#editor td')
      return values.length === cells.length && values.every((text, i) => cells[i].textContent === text)
    }, expected)
    await page.waitForFunction(values => JSON.parse(document.getElementById('json').textContent).flat().join('|') === values.join('|'), expected)
  }
  await expectCells(initial)
  const drag = async (from, to) => {
    const a = await cells.nth(from).boundingBox(), b = await cells.nth(to).boundingBox()
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2)
    await page.mouse.down()
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 })
    await page.mouse.up()
    assert.deepEqual(await selected.allTextContents(), ['06:10', '北岸', '07:30', '东岸'])
  }
  await drag(7, 3)
  await page.keyboard.press('ControlOrMeta+c')
  await cells.nth(9).click()
  await page.keyboard.press('ControlOrMeta+v')
  await expectCells(pasted)
  await page.click('#undo')
  await expectCells(initial)
  await page.click('#redo')
  await expectCells(pasted)
  await page.keyboard.press('ControlOrMeta+z')
  await expectCells(initial)
  await drag(3, 7)
  await page.keyboard.press('Delete')
  await expectCells(cleared)
  await page.click('#undo')
  await expectCells(initial)
  await page.click('#select-cells')
  assert.equal(await selected.count(), 4)
  await page.keyboard.press('ControlOrMeta+x')
  await expectCells(cleared)
  await page.keyboard.press('ControlOrMeta+v')
  await expectCells(initial)
  await page.keyboard.press('ControlOrMeta+z')
  await expectCells(cleared)
  await page.keyboard.press('ControlOrMeta+z')
  await expectCells(initial)
  assert.deepEqual(errors, [])
})

test('跨格输入法确认只写一次，撤销后取消新候选不清空选格', async t => {
  const { page, url, errors } = await preview(t)
  await page.goto(url + 'zh/?example=table#playground')
  await page.waitForSelector('#demo[data-example-mode=table]')
  const cdp = await page.context().newCDPSession(page)
  const cells = page.locator('#editor td')
  const initial = await cells.allTextContents()
  const changed = initial.map((text, i) => i === 3 ? '湖畔' : [4, 6, 7].includes(i) ? '' : text)
  const compose = async text => cdp.send('Input.imeSetComposition', {
    text, selectionStart: text.length, selectionEnd: text.length,
  })
  await page.click('#select-cells')
  await compose('hupan')
  assert.ok(await page.isDisabled('#undo'))
  await cdp.send('Input.insertText', { text: '湖畔' })
  assert.deepEqual(await cells.allTextContents(), changed)
  await page.click('#undo')
  assert.deepEqual(await cells.allTextContents(), initial)
  await page.click('#select-cells')
  await compose('hupan')
  await compose('')
  assert.deepEqual(await cells.allTextContents(), initial)
  assert.ok(await page.isDisabled('#undo'))
  await page.click('#redo')
  assert.deepEqual(await cells.allTextContents(), changed)
  assert.deepEqual(errors, [])
})

test('Tab 跨行和末格追加，切换示例保留历史，重置复原表格', async t => {
  const { page, url, errors } = await preview(t)
  await page.goto(url + '?example=table#playground')
  await page.waitForSelector('#demo[data-example-mode=table]')
  const cells = page.locator('#editor td')
  const active = () => page.evaluate(() =>
    [...document.querySelectorAll('#editor td')].findIndex(cell => cell.contains(getSelection()?.focusNode)))
  await cells.nth(5).click()
  await page.keyboard.press('Tab')
  assert.equal(await active(), 6)
  await page.keyboard.press('Shift+Tab')
  assert.equal(await active(), 5)
  assert.ok(await page.isDisabled('#undo'))
  await cells.last().click()
  await page.keyboard.press('Tab')
  assert.equal(await cells.count(), 18)
  assert.equal(await active(), 15)
  await page.click('[data-example=basic]')
  await page.waitForSelector('#demo[data-example-mode=basic]')
  await page.click('[data-example=table]')
  await page.waitForSelector('#demo[data-example-mode=table]')
  assert.equal(await cells.count(), 18)
  await page.click('#undo')
  assert.equal(await cells.count(), 15)
  assert.equal(await active(), 14)
  await page.click('#redo')
  assert.equal(await active(), 15)
  await page.click('#undo')
  await page.click('#append-row')
  assert.equal(await cells.count(), 18)
  await page.waitForSelector('#redo:disabled')
  await page.keyboard.insertText('11:30')
  assert.equal(await cells.nth(15).textContent(), '11:30')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Tab')
  assert.ok(await page.evaluate(() => !document.getElementById('editor').contains(document.activeElement)))
  page.once('dialog', d => d.accept())
  await page.click('#reset')
  await page.waitForSelector('#undo:disabled')
  assert.equal(await cells.count(), 15)
  await page.click('#guide')
  await page.waitForSelector('.rp-doc h1:text("Tables")')
  await page.click('.rp-doc a[href*="example=table"]')
  await page.waitForSelector('#demo[data-example-mode=table]')
  assert.deepEqual(errors, [])
})

test('模板源码、剪贴板、下载文件与仓库逐字节一致，移动端和语言切换保留示例路径', async t => {
  const { page, url, errors } = await preview(t)
  await page.goto(url + '?example=unknown#playground')
  await page.waitForSelector('#demo[data-example-mode=basic]')
  for (const [mode, name] of [['basic', 'field-notes.ts'], ['lists', 'nested-list.ts'], ['table', 'table.ts'], ['block', 'check-item.ts'], ['plugin', 'note-plugin.ts']]) {
    await page.click('[data-example=' + mode + ']')
    await page.waitForSelector('#demo[data-example-mode=' + mode + ']')
    await page.click('[data-view=source]')
    const source = await readFile('examples/' + name, 'utf8')
    assert.match(source, /^\/\/ Copyright \(c\) 2026 Drawma Editor contributors · 禁止商用 · Noncommercial use only/)
    assert.ok(source.includes('https://advance-hub.github.io/drawma-editor-headless/LICENSE.txt'))
    assert.equal(await page.locator('#json').textContent(), source)
    await page.click('#copy')
    await page.waitForSelector('#notice:text("Source copied")')
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), source)
    const ready = page.waitForEvent('download')
    await page.click('#save-file')
    const download = await ready
    assert.equal(download.suggestedFilename(), name)
    assert.equal(await readFile(await download.path(), 'utf8'), source)
    for (const width of [320, 375, 768, 900, 1024, 1440]) {
      await page.setViewportSize({ width, height: 860 })
      assert.ok(await page.evaluate(() => [document.documentElement, ...document.querySelectorAll('.bar, .examples, #append, .console-foot')]
        .every(el => el.scrollWidth <= el.clientWidth + 1)), mode + width)
    }
  }
  const target = url + 'zh/?example=plugin#playground'
  await switchLanguage(page, 'zh', target)
  await page.waitForSelector('#demo[data-example-mode=plugin]')
  // Rspress 在页面加载后会把目录地址规范化为同目录的 index.html。
  const current = () => page.url().replace(/\/index\.html(?=[?#]|$)/, '/')
  assert.equal(current(), target)
  await page.click('#guide')
  await page.waitForSelector('.rp-doc h1:text("插件开发")')
  assert.equal(current(), url + 'zh/plugins/')
  await page.click('.rp-doc a[href*="example=plugin"]')
  await page.waitForSelector('#demo[data-example-mode=plugin]')
  assert.deepEqual(errors, [])
})
