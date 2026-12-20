import assert from 'node:assert/strict'
import test from 'node:test'
import { ClipboardCodec, clipboardMime, maxClipboardBytes } from '../src/clipboard.ts'
import { ClipboardSession, encodeClipboard } from '../src/browser/clipboard-session.ts'
import { checkedClipboardText, plainText, readBlockForest } from '../src/browser/clipboard.ts'
import type { Run } from '../src/core/index.ts'

const runs: Run[] = [
  { text: '正文', marks: [{ type: 'link', attrs: { href: '/docs', extra: 'private-value' } }] },
  { atomId: 'private-id', atomType: 'formula', attrs: { latex: 'x^2', label: 'private-label' } },
  { atomId: 'private-emoji', atomType: 'emoji', attrs: { label: '🗻', extra: 'private-code' } },
  { atomId: 'private-unknown', atomType: 'unknown', attrs: {} },
]

test('无 DOM 纯文本只输出展示值，统一换行并保留空行', () => {
  assert.equal(ClipboardCodec.mime, clipboardMime)
  assert.equal(ClipboardCodec.maxBytes, maxClipboardBytes)
  const content = ClipboardCodec.encodeText([runs, [], [{ text: '末行' }]])
  assert.equal(content, '正文$x^2$🗻\ufffc\n\n末行')
  assert.equal(plainText(runs), content.split('\n')[0])
  assert.doesNotMatch(content, /private|href|docs/)
  assert.deepEqual(ClipboardCodec.decodeText('首行\r\n\r末行\ud800\n'), [
    [{ text: '首行' }], [], [{ text: '末行\ufffd' }], [],
  ])
})

test('UTF-8 精确计费，超限文本、内部片段和会话副本都按原路径拒绝', () => {
  const limit = '🗻'.repeat(maxClipboardBytes / 4)
  const over = limit + 'a'
  assert.equal(ClipboardCodec.withinLimit(limit), true)
  assert.equal(ClipboardCodec.withinLimit(over), false)
  assert.equal(ClipboardCodec.encodeText(ClipboardCodec.decodeText(limit)), limit)
  assert.throws(() => ClipboardCodec.decodeText(over), /exceeds/)
  assert.throws(() => ClipboardCodec.encodeText([[{ text: over }]]), /exceeds/)
  assert.throws(() => checkedClipboardText(over), /exceeds/)
  assert.equal(ClipboardCodec.decodeFragment(JSON.stringify({ version: 1, lines: [[{ text: over }]] })), undefined)
  const session = new ClipboardSession()
  session.remember('a', limit)
  assert.throws(() => session.remember('b', over), /上限/)
  assert.equal(session.read('a') === limit, true)
  assert.equal(session.read('b'), 'b')
})

test('解码 v1 仅校验行及片段结构，表格和列表元数据留给绑定层', () => {
  const source = { version: 1, lines: [runs, []], table: { columns: 2, spans: [] } }
  assert.deepEqual(ClipboardCodec.decodeFragment(JSON.stringify(source)), source)
  for (const raw of ['', '{', 'null', '[]', '{"version":2,"lines":[]}', '{"version":1,"lines":[null]}']) {
    assert.equal(ClipboardCodec.decodeFragment(raw), undefined)
  }
  for (const run of [null, {}, { text: 5 }, { text: '\ud800' }, { text: 'x', marks: {} },
    { text: 'x', marks: [{ type: 'bold', attrs: [] }] }, { atomType: 'emoji', attrs: {} },
    { atomId: 'a', atomType: 'formula', attrs: null }]) {
    assert.equal(ClipboardCodec.decodeFragment(JSON.stringify({ version: 1, lines: [[run]] })), undefined)
    assert.throws(() => readBlockForest([{ parent: -1, type: 'paragraph', attrs: {}, texts: { body: [run] } }], 1, () => 'new'), /无效/)
  }
})

test('浏览器富文本只对原会话完整副本恢复私有字段，纯数据解码不补回这些字段', () => {
  const session = new ClipboardSession()
  const source = { version: 1, lines: [runs] }
  const portable = encodeClipboard(source, session)
  assert.doesNotMatch(portable, /private/)
  const fragment = ClipboardCodec.decodeFragment(portable)!
  assert.equal(ClipboardCodec.encodeText(fragment.lines), plainText(runs))
  assert.deepEqual(ClipboardCodec.decodeFragment(session.read(portable)), source)
  assert.equal(new ClipboardSession().read(portable), portable)
  assert.equal(session.read(portable + ' '), portable + ' ')
  session.clear()
  assert.equal(session.read(portable), portable)
})
