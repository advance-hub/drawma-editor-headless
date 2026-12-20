import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

test('分发声明完整保留运行依赖和可选 React 对应版本的许可原文', () => {
  const root = resolve(import.meta.dirname, '..')
  const notices = readFileSync(join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8').replaceAll('\r\n', '\n')
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  assert.equal(manifest.license, 'SEE LICENSE IN LICENSE')
  assert.equal(manifest.private, true)
  const license = readFileSync(join(root, 'LICENSE'), 'utf8')
  assert.match(license, /^Drawma Editor Headless Noncommercial License 1\.0/)
  assert.match(license, /Copyright \(c\) 2026 Drawma Editor contributors/)
  assert.match(license, /Commercial use is prohibited\./)
  assert.match(license, /禁止商用。/)
  assert.match(license, /THIRD_PARTY_NOTICES\.md/)
  assert.match(readFileSync(join(root, 'README.md'), 'utf8'), /\[(Noncommercial use only|禁止商用)\]\(LICENSE\)/)
  for (const name of [...Object.keys(manifest.dependencies), ...Object.keys(manifest.peerDependencies)]) {
    const library = join(root, 'node_modules', name)
    const { version } = JSON.parse(readFileSync(join(library, 'package.json'), 'utf8'))
    assert.ok(notices.toLowerCase().includes('## ' + name.toLowerCase() + ' ' + version), name)
    assert.ok(notices.includes(readFileSync(join(library, 'LICENSE'), 'utf8').replaceAll('\r\n', '\n')), name)
  }
})

test('构建只转换模块和真实 Worker 路径，保留同名局部变量及数据中的源码文件名', t => {
  const root = resolve(import.meta.dirname, '..')
  const dir = mkdtempSync(join(root, '.build-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'src'))
  mkdirSync(join(dir, 'scripts'))
  for (const file of ['tsconfig.json', 'tsconfig.build.json', 'scripts/build.mjs', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    copyFileSync(join(root, file), join(dir, file))
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    type: 'module', license: 'SEE LICENSE IN LICENSE', exports: { '.': './src/index.ts', './internal/generator': './scripts/generator.mjs', './internal/*': './src/*.ts' },
  }))
  writeFileSync(join(dir, 'src/types.ts'), 'export type Data<T> = T')
  writeFileSync(join(dir, 'src/regex.worker.ts'), 'export {}')
  writeFileSync(join(dir, 'src/index.ts'), `
    export type File = import('./types.ts').Data<'./regex.worker.ts'>
    export const real = () => new Worker(new URL('./regex.worker.ts', import.meta.url))
    export const localURL = (URL: typeof globalThis.URL) => new Worker(new URL('./regex.worker.ts', import.meta.url))
    export const localWorker = (Worker: typeof globalThis.Worker) => new Worker(new URL('./regex.worker.ts', import.meta.url))
    export const asset = new URL('./regex.worker.ts', import.meta.url)
  `)
  execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: dir })
  const output = (name: string) => readFileSync(join(dir, 'dist', name), 'utf8')
  assert.match(output('index.d.ts'), /import\(["']\.\/types\.js["']\)\.Data<["']\.\/regex\.worker\.ts["']>/)
  const urls = output('index.js').matchAll(/new URL\(["']\.\/regex\.worker\.(\w+)["']/g)
  assert.deepEqual(Array.from(urls, match => match[1]), ['js', 'ts', 'ts', 'ts'])
  const manifest = JSON.parse(output('package.json'))
  assert.deepEqual(Object.keys(manifest.exports), ['.'])
  assert.equal(manifest.private, true)
  assert.equal(manifest.license, 'SEE LICENSE IN LICENSE')
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    assert.equal(output(file), readFileSync(join(root, file), 'utf8'))
  }
  // 残缺的分发件不能覆盖已验证的产物。
  writeFileSync(join(dir, 'LICENSE'), 'Unrestricted use')
  assert.throws(() => execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: dir, stdio: 'pipe' }), /LICENSE/)
  assert.equal(output('LICENSE'), readFileSync(join(root, 'LICENSE'), 'utf8'))
  copyFileSync(join(root, 'LICENSE'), join(dir, 'LICENSE'))
  writeFileSync(join(dir, 'THIRD_PARTY_NOTICES.md'), '')
  assert.throws(() => execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: dir, stdio: 'pipe' }), /THIRD_PARTY_NOTICES/)
  assert.equal(output('THIRD_PARTY_NOTICES.md'), readFileSync(join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8'))
  copyFileSync(join(root, 'THIRD_PARTY_NOTICES.md'), join(dir, 'THIRD_PARTY_NOTICES.md'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...manifest, license: 'ISC' }))
  assert.throws(() => execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: dir, stdio: 'pipe' }), /许可声明/)
  assert.equal(JSON.parse(output('package.json')).license, manifest.license)
})
