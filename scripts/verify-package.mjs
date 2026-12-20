import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import ts from 'typescript'

const root = resolve(import.meta.dirname, '..')
const consumer = mkdtempSync(join(tmpdir(), 'editor-consumer-'))
const installed = join(consumer, 'node_modules', '@drawma/editor-headless')
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
const run = (command, args) => execFileSync(command, args, { cwd: consumer, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })

// 仅复用已安装的声明依赖，避免消费测试访问注册表或误用工作区源码入口。
function link(name) {
  const target = join(consumer, 'node_modules', name)
  mkdirSync(dirname(target), { recursive: true })
  symlinkSync(join(root, 'node_modules', name), target, 'junction')
}

function typecheck(entries, lib, files = []) {
  writeFileSync(join(consumer, 'entries.ts'), entries.map((name, i) => `export * as e${i} from "${name}"`).join('\n'))
  writeFileSync(join(consumer, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { strict: true, noEmit: true, target: 'ES2024', module: 'NodeNext', lib, types: [] },
    files: ['entries.ts', ...files],
  }))
  execFileSync(process.execPath, [createRequire(import.meta.url).resolve('typescript/bin/tsc'), '-p', consumer], { stdio: 'inherit' })
}

function verify() {
  const [info] = JSON.parse(run('npm', ['pack', join(root, 'dist'), '--offline', '--ignore-scripts', '--loglevel=error', '--json']))
  mkdirSync(installed, { recursive: true })
  run('tar', ['-xzf', info.filename, '--strip-components=1', '-C', installed])
  // 同时检查独立源码和实际解包结果，避免开发目录中的文件掩盖断链。
  for (const dir of [root, installed]) {
    const readme = readFileSync(join(dir, 'README.md'), 'utf8')
    for (const [, href] of readme.matchAll(/\]\(([^\s)]+)\)/g)) {
      if (/^(?:https?:|#)/.test(href)) continue
      const target = resolve(dir, href.split('#')[0])
      assert.ok(target.startsWith(dir + sep) && statSync(target, { throwIfNoEntry: false })?.isFile(), 'README 缺少链接目标 ' + href)
    }
  }
  const pkg = readJson(join(installed, 'package.json'))
  assert.equal(pkg.private, true)
  assert.equal(pkg.license, 'SEE LICENSE IN LICENSE')
  const notices = ['LICENSE', 'THIRD_PARTY_NOTICES.md']
  for (const name of notices) {
    const original = readFileSync(join(root, name))
    assert.ok(original.toString().trim(), '空的许可文件 ' + name)
    assert.ok(readFileSync(join(installed, name)).equals(original), '归档许可文件内容不一致 ' + name)
  }
  assert.equal(pkg.name, '@drawma/editor-headless')
  assert.equal(pkg.peerDependenciesMeta.react.optional, true)
  assert.doesNotMatch(JSON.stringify(pkg), /workspace:|catalog:|file:|link:|\.\/internal\//)
  for (const { path } of info.files) {
    if (path === 'package.json' || path === 'README.md' || notices.includes(path)) continue
    assert.match(path, /\.(js|d\.ts)$/)
    const imports = ts.preProcessFile(readFileSync(join(installed, path), 'utf8')).importedFiles
    for (const { fileName } of imports) {
      if (fileName.startsWith('.')) assert.match(fileName, /\.js$/, path + ' → ' + fileName)
      else assert.ok(fileName in pkg.dependencies || fileName in pkg.peerDependencies, path + ' → ' + fileName)
    }
  }
  for (const name of Object.keys(pkg.dependencies)) link(name)
  const samples = ['examples/basic.ts', 'examples/browser.ts', 'examples/workers.ts', '__tests__/package-browser.ts']
  for (const path of [...samples, 'examples/build-workers.ts']) {
    mkdirSync(dirname(join(consumer, path)), { recursive: true })
    copyFileSync(join(root, path), join(consumer, path))
  }
  writeFileSync(join(consumer, 'package.json'), '{"type":"module","private":true}')
  link('esbuild')
  if (process.argv.includes('--example')) {
    const output = join(root, '.build-workers')
    bundle('', output)
    console.log('静态示例已生成，使用 HTTP 服务打开 ' + output)
    return
  }
  const example = cwd => execFileSync(process.execPath, ['examples/basic.ts'], { cwd, encoding: 'utf8' })
  const output = example(consumer)
  assert.equal(output, example(root))
  assert.deepEqual(output.trim().split(/\r?\n/), ['Hello!', 'Hello', 'Hello!'])
  const entries = Object.keys(pkg.exports).map(key => pkg.name + key.slice(1))
  const load = names => run(process.execPath, ['--input-type=module', '--eval', names.map(name => `import "${name}"`).join('\n')])
  load(entries.filter(name => !name.endsWith('/react')))
  typecheck(entries.filter(name => !/\/(browser|react)(\/|$)/.test(name)), ['ES2024'])
  for (const name of ['react', 'react-dom', '@types/react', '@types/react-dom']) link(name)
  load(entries)
  typecheck(entries, ['ES2024', 'DOM', 'DOM.Iterable'], samples)
  console.log(`解包验证通过，${entries.length} 个入口及声明可用，无 DOM 示例与源码输出一致。`)
}

function bundle(entry, output) {
  run(process.execPath, ['examples/build-workers.ts', entry, output])
  for (const name of ['app.js', 'regex.worker.js', 'text-index.worker.js']) {
    const source = readFileSync(join(output, name), 'utf8')
    assert.ok(source.includes('Noncommercial use only · licenses/editor-headless/'), '脚本未指明非商业许可位置 ' + name)
    assert.ok(!source.includes(consumer) && !source.includes(root), '静态脚本中不应出现本地路径')
  }
  if (!entry) assert.match(readFileSync(join(output, 'index.html'), 'utf8'), />禁止商用<\/a>/)
  for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    const path = 'licenses/editor-headless/' + name
    assert.ok(readFileSync(join(output, path)).equals(readFileSync(join(installed, name))), '静态示例许可不一致 ' + name)
    if (!entry) assert.ok(readFileSync(join(output, 'index.html'), 'utf8').includes('href="./' + path + '"'))
  }
}

async function verifyBrowser() {
  const { context } = await import('esbuild')
  const { chromium } = await import('playwright')
  // 只托管应用实际构建的目录。解包目录中的脚本不能掩盖缺失的 Worker。
  const site = join(consumer, 'static')
  bundle('', site)
  bundle('__tests__/package-browser.ts', join(site, 'react'))
  const ctx = await context({ absWorkingDir: consumer, write: false })
  let browser
  try {
    const { port } = await ctx.serve({ host: '127.0.0.1', port: 0, servedir: site })
    browser = await chromium.launch()
    const page = await browser.newPage()
    const errors = []
    const workers = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('worker', worker => workers.push(new URL(worker.url()).pathname))
    page.on('response', response => {
      if (response.status() >= 400 && new URL(response.url()).pathname !== '/favicon.ico') {
        errors.push(response.url() + ' ' + response.status())
      }
    })
    page.on('requestfailed', request => errors.push(request.url()))
    await page.goto(`http://127.0.0.1:${port}/`)
    const output = page.locator('pre[data-ready]')
    const text = await output.textContent()
    assert.equal(await output.getAttribute('data-ready'), 'true', text)
    assert.deepEqual(workers.sort(), ['/regex.worker.js', '/text-index.worker.js'])
    assert.deepEqual(JSON.parse(text), { terms: ['hello', '42'], replaced: 1, edited: 'Hello 17', stale: true, restored: 'Hello 42' })
    await page.evaluate(async () => {
      const { mountReact } = await import('/react/app.js')
      window.unmount = mountReact()
    })
    const editor = page.locator('[contenteditable=true]')
    await editor.click()
    await page.keyboard.press('End')
    await page.keyboard.insertText('!')
    assert.equal(await editor.textContent(), 'Hello 42!')
    await page.evaluate(() => window.unmount())
    assert.equal(await editor.count(), 0)
    await page.evaluate(async () => {
      const { mountComposable } = await import('/react/app.js')
      window.releaseView = await mountComposable()
    })
    const paragraph = editor.locator('article p')
    await paragraph.click()
    await page.keyboard.press('End')
    await page.keyboard.insertText('文')
    assert.equal(await paragraph.textContent(), 'Hello 42文')
    await page.keyboard.press('F2')
    assert.equal(await paragraph.textContent(), '*Hello 42文')
    await page.keyboard.press('ControlOrMeta+z')
    assert.equal(await paragraph.textContent(), 'Hello 42文')
    assert.deepEqual(await page.evaluate(() => window.releaseView()), ['mount', 'unmount', 'node', 'destroy'])
    assert.equal(await editor.count(), 0)
    assert.deepEqual(errors, [])
    console.log('Chromium 已验证两种 Worker、替换撤销、React 双入口、节点文本槽、插件快捷键和卸载顺序。')
  } finally {
    await browser?.close()
    await ctx.dispose()
  }
}

try {
  verify()
  if (process.argv.includes('--browser')) await verifyBrowser()
} finally {
  rmSync(consumer, { recursive: true, force: true })
}
