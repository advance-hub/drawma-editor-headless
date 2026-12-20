import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { defaultSchema, DocumentEngine, DocumentError, type Run } from '../src/core/index.ts'
import { parseMarkdown, serializeMarkdown } from '../src/markdown.ts'
import { clipboardMarkdown } from '../src/browser/paste-markdown.ts'

function roundTrip(source: string) {
  const snapshot = parseMarkdown(source, { documentId: 'example' })
  const output = serializeMarkdown(snapshot)
  assert.deepEqual(parseMarkdown(output, { documentId: 'example' }), snapshot)
  return { snapshot, output }
}

test('无 DOM 下 Markdown 生成标准快照，格式和代码围栏可往返', () => {
  const { snapshot, output } = roundTrip([
    '# 标题', '## H2', '**外层 *内层* 末尾**、~~删除~~、[相对链接](?q=a&b=2) 和 ``a`b``',
    '> quote\n> next', '~~~ts\nconst n = 1\n```\n~~~',
  ].join('\n\n'))
  assert.equal(snapshot.documentId, 'example')
  assert.deepEqual(snapshot.schemaBundle, defaultSchema.bundle)
  const engine = new DocumentEngine(snapshot)
  try {
    const ids = engine.getChildren(engine.rootId)
    assert.deepEqual(ids.map(id => engine.getBlock(id)?.type), ['heading', 'heading', 'paragraph', 'quote', 'code'])
    assert.equal(engine.getAttr(ids[1], 'level'), 2)
    const runs = engine.getText(ids[2], 'body')!.toRuns()
    assert.deepEqual(runs[1].marks?.map(mark => mark.type), ['bold', 'italic'])
    assert.equal(runs.find(run => run.marks?.[0].type === 'link')?.marks?.[0].attrs?.href, '?q=a&b=2')
    assert.equal(engine.getText(ids[3], 'body')!.plainText(), 'quote\nnext')
    assert.equal(engine.getAttr(ids[4], 'language'), 'ts')
    assert.match(output, /````ts\nconst n = 1\n```\n````$/)
  } finally { engine.dispose() }
})

test('嵌套列表保留编号、待办状态和父项，GFM 表格保留转义管道、对齐和超宽行', () => {
  const source = '3. Third\n   - nested\n4. Fourth\n\n- [ ] todo\n- [x] done\n\nA | B\n:--- | ---:\na\\|b | **bold** | extra'
  const { snapshot: { rootId, blocks, texts, children } } = roundTrip(source)
  const [numbered, tasks, table] = children[rootId]
  assert.equal(blocks[numbered].attrs.start, 3)
  const [nested] = children[children[numbered][0]]
  assert.deepEqual(texts[children[nested][0]].body, [{ text: 'nested' }])
  assert.deepEqual(children[tasks].map(id => blocks[id].attrs.taskChecked), [false, true])
  assert.equal(blocks[table].attrs.columns, 3)
  const [header, body] = children[table].map(row => children[row])
  assert.equal(blocks[header[0]].attrs.header, true)
  assert.deepEqual(texts[body[0]].body, [{ text: 'a|b' }])
  assert.equal(blocks[body[1]].attrs.align, 'right')
  assert.equal(texts[body[1]].body[0].marks?.[0].type, 'bold')
  assert.deepEqual(texts[body[2]].body, [{ text: 'extra' }])
})

test('关闭 GFM 时不推断扩展格式，不能保留的输出整体拒绝', () => {
  const literal = parseMarkdown('~~删除~~', { gfm: false })
  assert.deepEqual(literal.texts.b1.body, [{ text: '~~删除~~' }])
  assert.deepEqual(parseMarkdown(serializeMarkdown(literal, { gfm: false }), { gfm: false }), literal)
  assert.throws(() => serializeMarkdown(parseMarkdown('~~删除~~'), { gfm: false }), { code: 'schema' })
  for (const source of ['x\n\n<script>alert(1)</script>', '![图片](https://example.invalid)', '[x](javascript:alert(1))',
    '[x](javascript&#58;alert(1))', '[x](https://example.invalid "标题")', '```ts\nunclosed', 'a\u0000b', '\uD800']) {
    assert.throws(() => parseMarkdown(source), DocumentError, source)
  }
  assert.throws(() => parseMarkdown('ok', { documentId: '__proto__' }), { code: 'invalid-data' })
})

test('导出任意块编号时转义字面量，拒绝展示属性、未支持的标记、原子和非法快照', () => {
  const snapshot = parseMarkdown('text')
  const input = (run: Run) => ({ ...snapshot, children: { page: ['p'] },
    blocks: { page: snapshot.blocks.page, p: snapshot.blocks.b1 }, texts: { p: { body: [run] } } })
  const value = '# 文本 <img> **literal** [x](javascript:alert(1))'
  const result = serializeMarkdown(input({ text: value }))
  assert.deepEqual(parseMarkdown(result).texts.b1.body, [{ text: value }])
  assert.throws(() => serializeMarkdown(input({ text: 'text', marks: [{ type: 'underline' }] })), { code: 'schema' })
  assert.throws(() => serializeMarkdown(input({ atomType: 'formula', atomId: 'one', attrs: {} })), { code: 'schema' })
  assert.throws(() => serializeMarkdown({ ...snapshot, blocks: { ...snapshot.blocks,
    b1: { type: 'paragraph', attrs: { align: 'right' } } } }), { code: 'schema' })
  assert.throws(() => serializeMarkdown({ ...snapshot, children: { page: ['missing'] } }), { code: 'schema' })
})

test('空输入产生可编辑段落，先检查同步预算再分词', () => {
  const { snapshot, output } = roundTrip('')
  assert.equal(snapshot.blocks[snapshot.children[snapshot.rootId][0]].type, 'paragraph')
  assert.equal(output, '')
  assert.equal(roundTrip('a'.repeat(32768)).output.length, 32768)
  for (const source of ['a'.repeat(32769), '\n'.repeat(2048), '|---'.repeat(257), '>'.repeat(96)]) {
    assert.throws(() => parseMarkdown(source), { code: 'limit' })
  }
})

test('剪贴板共享词法规则，保留 HTML 优先级、宿主链接策略及不支持片段的回退', () => {
  const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
    JSDOM: new (html: string, options: { url: string }) => { window: Window }
  }
  const { window } = new JSDOM('', { url: 'https://example.invalid/private/page?query=1' })
  try {
    const paste = (source: string, html = '') => clipboardMarkdown(window.document, source, html, 'blocks')
    assert.equal(paste('ordinary'), undefined)
    assert.equal(paste('**bold**', '<p>ordinary</p>'), undefined)
    assert.equal(paste('# A\n# B', '<div class="MsoNormal">text</div>'), undefined)
    assert.deepEqual(paste('# A\n# B', '<pre>text</pre>')?.rows, [{ type: 'heading', level: 1 }, { type: 'heading', level: 1 }])
    assert.equal(paste('**ok** ![pic](url)'), undefined)
    assert.equal(paste('[x](javascript:alert(1))'), undefined)
    assert.equal(paste('[x](/docs)')?.lines[0][0].marks?.[0].attrs?.href, 'https://example.invalid/docs')
    assert.equal(parseMarkdown('[x](/docs)').texts.b1.body[0].marks?.[0].attrs?.href, '/docs')
    assert.equal(clipboardMarkdown(window.document, '# Heading', '', 'items'), undefined)
    assert.equal(clipboardMarkdown(window.document, '- item', '', 'cells'), undefined)
  } finally { window.close() }
})
