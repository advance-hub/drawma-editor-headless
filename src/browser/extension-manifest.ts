import type { SchemaBundleIdentity } from '../core/index.ts'
import {
  createExtensionManifest as createManifest, requireExtensionManifest as requireManifest,
  type ExtensionManifest, type ExtensionRelease,
} from '../extension-manifest.ts'
import type { BlockExtension } from './block-extension.ts'

export type { ExtensionContract, ExtensionManifest, ExtensionRelease } from '../extension-manifest.ts'

// 保留浏览器内联声明的渲染参数类型，签发与复核共用文档层的同一份记录。
export const createExtensionManifest: (extensions: readonly BlockExtension[], release: ExtensionRelease) =>
  Promise<ExtensionManifest> = createManifest
export const requireExtensionManifest: (extensions: readonly BlockExtension[], identity: SchemaBundleIdentity) =>
  ExtensionManifest = requireManifest
