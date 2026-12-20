import { copyFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import ts from 'typescript'

const root = resolve(import.meta.dirname, '..')
const source = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

// TypeScript 只替换 JS 模块说明符。声明中的相对引用以及静态 Worker 地址也要指向同一份 JS。
function rewritePaths(context, checker) {
  function constructs(node, name) {
    if (!ts.isNewExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== name) return false
    const global = checker.resolveName(name, undefined, ts.SymbolFlags.Value, false)
    return global && checker.getSymbolAtLocation(node.expression) === global
  }
  function visit(node, parent, grandparent) {
    if (ts.isStringLiteral(node) && /^\.{1,2}\/.*\.ts$/.test(node.text)) {
      // import('...').Type<'...'> 的类型实参、局部同名构造函数以及普通 URL 都可能包含源码文件名。
      const module = parent.moduleSpecifier === node || (grandparent && ts.isImportTypeNode(grandparent) && grandparent.argument === parent)
      const worker = checker && (node.text === './regex.worker.ts' || node.text === './text-index.worker.ts') &&
        constructs(parent, 'URL') && constructs(grandparent, 'Worker') && grandparent.arguments?.[0] === parent &&
        parent.arguments?.[0] === node && parent.arguments[1]?.getText() === 'import.meta.url'
      if (module || worker) return context.factory.createStringLiteral(node.text.slice(0, -3) + '.js')
    }
    return ts.visitEachChild(node, child => visit(child, node, parent), context)
  }
  return file => visit(file)
}

function check(diagnostics) {
  if (diagnostics.length) throw new Error(ts.formatDiagnostics(diagnostics, ts.createCompilerHost({})))
}

function build(stage) {
  if (source.license !== 'SEE LICENSE IN LICENSE') throw new Error('请核对无头包的非商业许可声明')
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    const path = join(root, file)
    const text = lstatSync(path).isFile() ? readFileSync(path, 'utf8').trim() : ''
    if (!text) throw new Error('无效的许可文件 ' + file)
    if (file === 'LICENSE' && (!text.startsWith('Drawma Editor Headless Noncommercial License 1.0') ||
        !text.includes('禁止商用。') || !text.includes('Commercial use is prohibited.'))) {
      throw new Error('LICENSE 与非商业许可声明不符')
    }
    copyFileSync(path, join(stage, file))
  }
  const config = ts.getParsedCommandLineOfConfigFile(join(root, 'tsconfig.build.json'), { outDir: stage }, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: diagnostic => check([diagnostic]),
  })
  check(config.errors)
  const program = ts.createProgram(config.fileNames, config.options)
  const result = program.emit(undefined, undefined, undefined, false, {
    before: [context => rewritePaths(context, program.getTypeChecker())], afterDeclarations: [rewritePaths],
  })
  check(result.diagnostics)
  if (result.emitSkipped) throw new Error('未生成编辑器模块')

  // 只保留明确的公共入口。工作区兼容映射、开发依赖、构建命令不进入消费包。
  const exports = {}
  for (const [key, target] of Object.entries(source.exports)) {
    if (key.startsWith('./internal/')) continue
    if (!/^\.\/src\/[\w/-]+\.ts$/.test(target)) throw new Error('无法打包入口 ' + key)
    const prefix = './' + target.slice(6, -3)
    const entry = { types: prefix + '.d.ts', import: prefix + '.js' }
    for (const file of Object.values(entry)) {
      if (!existsSync(join(stage, file))) throw new Error('缺少入口 ' + file)
    }
    exports[key] = entry
  }
  const { name, version, description, license, engines, dependencies, peerDependencies, peerDependenciesMeta } = source
  const manifest = {
    name, version, private: true, type: 'module', description, license, engines,
    types: exports['.'].types, main: exports['.'].import, exports, dependencies, peerDependencies, peerDependenciesMeta,
  }
  writeFileSync(join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  if (existsSync(join(root, 'README.md'))) copyFileSync(join(root, 'README.md'), join(stage, 'README.md'))
}

// 编译失败时保留上一次构建，成功后整目录替换，避免已移除的源码残留在压缩包中。
const stage = mkdtempSync(join(root, '.build-'))
try {
  build(stage)
  const dist = join(root, 'dist')
  rmSync(dist, { recursive: true, force: true })
  renameSync(stage, dist)
} finally {
  rmSync(stage, { recursive: true, force: true })
}
