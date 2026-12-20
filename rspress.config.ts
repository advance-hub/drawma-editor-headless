import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { defineConfig } from '@rspress/core'

const project = 'https://github.com/advance-hub/drawma-editor-headless'
const locales = [{ lang: 'en', label: 'English' }, { lang: 'zh', label: '简体中文' }]
const guides = [
  ['Essentials', '基础', [['start', 'Quick start', '快速开始'], ['model', 'Document model', '文档模型']]],
  ['Editing', '编辑', [['browser', 'Browser editor', '浏览器编辑器'], ['lists', 'Nested lists', '嵌套列表'], ['tables', 'Tables', '表格编辑'], ['react', 'React', 'React 接入']]],
  ['Extensions', '扩展', [['extensions', 'Custom blocks', '自定义区块'], ['plugins', 'Plugin development', '插件开发']]],
  ['Reference', '参考', [['workers', 'Web Workers', '后台任务'], ['api', 'API reference', 'API 速查']]],
] as const

// 演示依赖已构建的公开入口。源码面板和下载按钮直接读取运行中的同一份模板。
const pkg = JSON.parse(readFileSync('dist/package.json', 'utf8'))
const alias = Object.fromEntries(Object.keys(pkg.exports).map(key =>
  [pkg.name + key.slice(1) + '$', resolve('dist', pkg.exports[key].import)]))
// 本地检索使用 Document。紧凑版不包含 Worker 回退逻辑，以免构建器将模块的绝对文件地址写入网页。
const flex = createRequire(import.meta.url).resolve('flexsearch')
alias['flexsearch$'] = resolve(dirname(flex), 'flexsearch.compact.module.min.js')
const files = { basic: 'field-notes.ts', lists: 'nested-list.ts', table: 'table.ts', block: 'check-item.ts', plugin: 'note-plugin.ts' }
const samples = Object.fromEntries(Object.entries(files).map(([id, name]) =>
  [id, { name, source: readFileSync('examples/' + name, 'utf8') }]))

export default defineConfig({
  root: 'site/content',
  themeDir: 'site/theme',
  outDir: '.build-site',
  base: '/drawma-editor-headless/',
  title: 'Drawma Editor Headless',
  logoText: 'Drawma Editor',
  icon: '/mark.svg',
  logo: '/mark.svg',
  lang: 'en',
  route: { localeRedirect: 'never' },
  locales,
  ssg: true,
  llms: false,
  themeConfig: {
    darkMode: true,
    enableScrollToTop: true,
    socialLinks: [{ icon: 'github', mode: 'link', content: project }],
    locales: locales.map(({ lang, label }) => {
      const zh = lang === 'zh'
      return {
        lang, label,
        nav: [
          { text: zh ? '指南' : 'Guide', link: '/start/' },
          { text: 'API', link: '/api/' },
          { text: zh ? '在线演示' : 'Playground', link: '/#playground' },
        ],
        sidebar: {
          '/': guides.map(([en, cn, items]) => ({
            text: zh ? cn : en, collapsible: false,
            items: items.map(([path, name, title]) => ({ text: zh ? title : name, link: '/' + path + '/' })),
          })),
        },
      }
    }),
  },
  builderConfig: {
    resolve: { alias },
    source: { define: { __SAMPLE_FILES__: JSON.stringify(samples) } },
    output: {
      sourceMap: false,
      copy: [
        { from: 'LICENSE', to: 'LICENSE.txt' },
        { from: 'THIRD_PARTY_NOTICES.md', to: 'THIRD_PARTY_NOTICES.txt' },
      ],
    },
  },
})
