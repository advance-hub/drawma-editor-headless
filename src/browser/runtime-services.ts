import type { CompositionRecovery } from './composition-controller.ts'
import type { TextUpdates } from './dom-text.ts'
import type { CreateNestedViewport } from './viewport-controller.ts'
import type { CreateChildWindows } from './nested-layout.ts'
import type { CreateMatches } from './search-controller.ts'

/** 由宿主子类在创建实例时选用。执行器、选区、权限和组件生命周期仍归原运行时。 */
export interface RuntimeServices {
  readonly recovery?: CompositionRecovery
  readonly textUpdates?: TextUpdates
  readonly createNestedViewport?: CreateNestedViewport
  readonly createChildWindows?: CreateChildWindows
  readonly LayoutIndex?: typeof import('./layout-index.ts').LayoutIndex
  readonly planFont?: typeof import('./formatting.ts').documentFontOperations
  readonly fill?: typeof import('./table-fill.ts').fillTable
  readonly rectangle?: typeof import('./table-rectangle.ts').rectangle
  readonly planMove?: typeof import('./table-move.ts').planTableMove
  readonly createMatches?: CreateMatches
}
