import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

import { defaultDefinitions } from '../src/core/schema.ts'

export const schemaSources = [
  'src/core/atom-index.ts', 'src/core/json.ts', 'src/core/run-tree.ts', 'src/core/schema.ts', 'src/core/text.ts',
]

// 共享计算方式，每个入口明确列出签发的模型、额外约束和需要核对的源码。
export function schemaManifest({ root, id, blocks, files, attributes = {} }) {
  const artifact = new URL('src/core/default-schema-manifest.ts', root)
  const version = 1
  const sha256 = value => createHash('sha256').update(value).digest('hex')
  const sources = Object.fromEntries(files.map(path => [
    path, sha256(readFileSync(new URL(path, root), 'utf8').replaceAll('\r\n', '\n')),
  ]))
  // 函数不参与 JSON 序列化。与持久化有关的校验器语义变化必须同步修改以下声明。
  const contract = {
    id, version, blocks,
    attributes: {
      align: ['left', 'center', 'right', 'justify'], headingLevel: [1, 6], ordered: 'boolean',
      ...attributes,
      table: { columns: [1, 256], colSpan: [1, 256], rowSpan: [1, 100000], grid: 'rectangular-v1' },
    },
    text: { offsets: 'utf16', atoms: 'unique-per-slot', links: ['relative', 'http', 'https', 'mailto', 'tel'] },
    migrations: ['unbundled-v1:validate-and-stamp'],
  }
  const digest = sha256(JSON.stringify(contract))
  const contents = [
    '// 由 node scripts/default-schema-manifest.mjs 生成。修改受检源文件后重新生成。',
    'export const defaultSchemaManifest = Object.freeze({',
    `  identity: Object.freeze({ id: '${id}', version: ${version}, digest: '${digest}' }),`,
    '  sources: Object.freeze({',
    ...Object.entries(sources).map(([path, hash]) => `    '${path}': '${hash}',`),
    '  }),',
    '})',
    '',
  ].join('\n')

  const args = process.argv.slice(2)
  if (args.length === 0) writeFileSync(artifact, contents)
  else if (args.length === 1 && args[0] === '--check') {
    if (readFileSync(artifact, 'utf8').replaceAll('\r\n', '\n') !== contents) {
      throw new Error('默认 Schema 源文件与发布清单不一致，请运行 node scripts/default-schema-manifest.mjs 核对并更新')
    }
    console.log(`默认 Schema ${id} v${version} SHA-256 ${digest}`)
  } else throw new Error('用法 node scripts/default-schema-manifest.mjs [--check]')
}

if (process.argv[1] === import.meta.filename) {
  schemaManifest({ root: new URL('../', import.meta.url), id: 'drawma.editor.headless', blocks: defaultDefinitions, files: schemaSources })
}
