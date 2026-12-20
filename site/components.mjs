const icons = {
  arrow: 'M5 12h14m-6-6 6 6-6 6', external: 'M6 18 18 6M7 6h11v11',
  undo:'M8 4 3 9l5 5M3 9h11a6 6 0 1 1 0 12h-3',
  redo:'m16 4 5 5-5 5m5-5H10a6 6 0 1 0 0 12h3',
  reset:'M3 4v6h6M3 10a9 9 0 1 1 1 7',
  download:'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  copy:'M9 9h11v12H9zM5 15H3V3h11v2',
  language:'M2 5h13M8 2v3M5 8l6 6m1-9c-1 6-5 10-9 12m9 4 5-12 5 12m-8-4h6',
  quote:'M4 6h6v6l-4 5H4l2-5H4zM14 6h6v6l-4 5h-2l2-5h-2z',
  code:'m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',
  menu:'M4 6h16M4 12h16M4 18h16', play:'m7 4 12 8-12 8z',
  journal:'M6 3h11a2 2 0 0 1 2 2v16H7a2 2 0 0 1-2-2V5a2 2 0 0 1 1-2M5 19a2 2 0 0 1 2-2h12M9 7h6M9 11h4',
  list:'m3 6 2 2 4-4m-6 9 2 2 4-4M12 6h9M12 13h9M3 20h18',
  tree:'M5 4h5M5 4v15h5M5 11h5M14 11h5M14 19h5',
  table:'M3 5h18v14H3zM3 10h18M3 15h18M10 10v9',
  plugin:'m14 7 4-4m-1 7 4-4M4 20l5-5m-3-4 6-6 7 7-6 6H9l-3-3z',
  plus:'M12 5v14M5 12h14',
}
export function icon(name) {
  return `<svg width="18" height="18" viewBox="0 0 24 24" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" fill="none" stroke-width="1.8" aria-hidden="true"><path d="${icons[name]}"/></svg>`
}
export const project = 'https://github.com/advance-hub/drawma-editor-headless'
export const chapters = [
  ['start','Quick start','快速开始'], ['model','Document model','文档模型'],
  ['browser','Browser editor','浏览器编辑器'], ['lists','Nested lists','嵌套列表'],
  ['tables','Tables','表格编辑'], ['react','React','React 接入'],
  ['extensions','Custom blocks','自定义区块'], ['plugins','Plugin development','插件开发'],
  ['workers','Web Workers','后台任务'], ['api','API reference','API 速查'],
]

export function landing(zh, asset) {
  const t = (en,cn) => zh ? cn : en
  const control = (id,en,cn,label) => `<button type="button" id="${id}" data-format="${id}" title="${t(en,cn)}" aria-label="${t(en,cn)}">${label || icon(id)}</button>`
  const divider = '<i class="split"></i>'
  const tool = (id,label) => `<button type="button" id="${id}" aria-label="${label}" title="${label}">${icon(id)}</button>`
  const example = (key, symbol, en, cn) => `<button type="button" data-example="${key}" aria-pressed="${key === 'basic'}">${icon(symbol)} ${t(en,cn)}</button>`
  return `<main id="main">
    <section class="hero">
      <h1>${t('Headless editing, <em>block by block.</em>', '无头编辑器，<em>从一个块开始。</em>')}</h1>
      <p>${t('A TypeScript document engine with transactions, undo, and JSON snapshots. <br>Run it in Node.js, in the browser, or with React.', '用 TypeScript 处理文档、事务、撤销和 JSON 快照。<br>在 Node.js、浏览器或 React 中使用同一套文档模型。')}</p>
      <div class="actions"><a class="primary" href="./start/">${t('Get started','快速开始')} ${icon('arrow')}</a>
      <a class="secondary" href="${project}">${t('View source','查看源码')} ${icon('external')}</a></div>
    </section>
    <section id="playground" aria-label="${t('Playground','在线演示')}">
      <div class="demo-head"><h2><span class="dot"></span>${t('Live playground','在线演示')}</h2>
        <div class="examples" role="group" aria-label="${t('Examples','切换示例')}">
          ${example('basic','journal','Editor','基础编辑')}
          ${example('lists','tree','Lists','嵌套列表')}
          ${example('table','table','Table','表格')}
          ${example('block','list','Custom block','自定义块')}
          ${example('plugin','plugin','Plugin','插件开发')}
        </div>
        <a id="guide" href="./browser/">${t('Guide','指南')} ${icon('arrow')}</a>
        ${tool('download',t('Download snapshot','下载快照'))}${tool('reset',t('Reset example','重置示例'))}
      </div>
      <div id="demo" aria-busy="true">
        <div class="paper">
          <div class="bar tools" role="group" aria-label="${t('Format text','文本样式')}">
          ${control('undo','Undo','撤销')}${control('redo','Redo','重做')}${divider}
          <button id="select-cells" type="button" hidden>${icon('table')}${t('Select 2 × 2','选中 2 × 2')}</button>
          <button id="append-row" type="button" hidden>${icon('plus')}${t('Add row','添加行')}</button>
          ${control('paragraph','Paragraph','正文','¶')}${control('h1','Heading 1','一级标题','H1')}${control('h2','Heading 2','二级标题','H2')}${divider}
          ${control('bold','Bold','加粗','<b>B</b>')}${control('italic','Italic','斜体','<i>I</i>')}${control('underline','Underline','下划线','<u>U</u>')}${control('strike','Strikethrough','删除线','<s>S</s>')}
          ${control('code','Inline code','行内代码')}${control('quote','Quote','引用')}</div>
          <div class="note">
            <div class="postmark"><span id="chapter">${t('Field notes','旅行手记')} &nbsp; / &nbsp; 01</span>
              <img width="150" height="92" alt="" src="${asset}stamp.svg"></div>
            <div id="editor"></div>
          </div>
          <div id="example-controls">
            <p id="instruction"></p>
            <form id="append" hidden>
              <input type="text" id="entry" autocomplete="off" required aria-label="${t('New note','新手记')}" placeholder="${t('Write a field note','写一条手记')}">
              <button type="submit">${icon('plus')} ${t('Append','追加')}</button>
            </form>
          </div>
        </div>
        <div class="inspector">
          <div class="bar" role="group" aria-label="${t('Inspect document','查看数据')}">
          <button data-view="texts" aria-pressed="true">${t('Text runs','文本片段')}</button>
          <button data-view="ops" aria-pressed="false">${t('Operations','操作')}</button>
          <button data-view="snapshot" aria-pressed="false">${t('Snapshot','快照')}</button>
          <button data-view="source" aria-pressed="false">${t('Source','源码')}</button>
          ${tool('copy',t('Copy JSON','复制 JSON'))}</div>
          <div id="scroll" tabindex="0" aria-label="JSON">
            <div id="hint" hidden>${t('Type in the editor to inspect your first operation.','开始输入，查看产生的第一条操作。')}</div>
            <pre id="json"></pre>
          </div>
          <div class="console-foot"><span id="filename">JSON</span><a id="save-file" hidden>${icon('download')} ${t('Save .ts','保存 .ts')}</a><span id="revision"></span></div>
        </div>
      </div>
      <p class="memory" role="status"><span id="notice">${t('Opening editor…','正在打开编辑器…')}</span><span id="privacy" hidden>${t('Each example keeps its edits until you reload. Download a snapshot to keep a copy.', '切换示例会保留各自的修改。刷新前，可下载快照留存。')}</span></p>
      <noscript>${t('Enable JavaScript to edit these examples.','请启用 JavaScript 以编辑示例。')}</noscript>
    </section>
    <section class="paths"><h2>${t('Build with Drawma','开始接入')}</h2>
      ${chapters.map((chapter,index) => `<a href="./${chapter[0]}/"><span>${String(index+1).padStart(2,'0')}</span>${chapter[zh?2:1]}${icon('arrow')}</a>`).join('')}
    </section>
    </main>`
}
