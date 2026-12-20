import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

// 在安装了本地构建包的宿主中运行。两个模块 Worker 的相对地址以应用 ESM 为基准。
const runtime = fileURLToPath(import.meta.resolve('@drawma/editor-headless/browser'))
if (!runtime.endsWith('.js')) throw new Error('源码目录请运行 pnpm example:workers，宿主请先安装构建包。')
const browser = dirname(runtime)
const [, , entry, outdir = 'static'] = process.argv
await build({
  entryPoints: {
    app: entry || 'examples/workers.ts',
    'regex.worker': join(browser, 'regex.worker.js'),
    'text-index.worker': join(browser, 'text-index.worker.js'),
  },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  minify: true,
  legalComments: 'inline',
  banner: { js: '/*! Drawma Editor · Noncommercial use only · licenses/editor-headless/LICENSE · licenses/editor-headless/THIRD_PARTY_NOTICES.md */' },
  outdir,
})

// 从实际安装的包复制，独立部署静态站点时仍可查阅原文，不覆盖宿主自己的 LICENSE。
const licenses = join(outdir, 'licenses', 'editor-headless')
await mkdir(licenses, { recursive: true })
for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
  await copyFile(join(browser, '..', name), join(licenses, name))
}

// 指定宿主入口时不写 HTML，避免覆盖宿主页面。
if (!entry) await writeFile(join(outdir, 'index.html'), `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<title>Drawma Editor Worker 示例</title>
<h1>正则替换与文本索引</h1>
<pre>正在运行…</pre>
<p><a href="./licenses/editor-headless/LICENSE">禁止商用</a> · <a href="./licenses/editor-headless/THIRD_PARTY_NOTICES.md">第三方声明</a></p>
<script type="module">
  import { exercise } from './app.js'
  const output = document.querySelector('pre')
  try {
    output.textContent = JSON.stringify(await exercise(), null, 2)
    output.dataset.ready = 'true'
  } catch (error) {
    output.textContent = String(error)
    output.dataset.ready = 'false'
    throw error
  }
</script>
</html>`)
