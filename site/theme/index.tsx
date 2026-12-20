import { memo, useCallback, useEffect, useRef, type ComponentProps } from 'react'
import { useLang, useNavigate, withBase } from '@rspress/core/runtime'
import { Layout as DocsLayout, Link as DocsLink } from '@rspress/core/theme-original'
import { landing, project } from '../components.mjs'
import '../style.css'
import './theme.css'

export * from '@rspress/core/theme-original'

function LicenseLinks({ zh }: { zh: boolean }) {
  return <>
    <a href={withBase('/LICENSE.txt')}>{zh ? '禁止商用' : 'Noncommercial use only'}</a>
    <a href={withBase('/THIRD_PARTY_NOTICES.txt')}>{zh ? '第三方声明' : 'Notices'}</a>
  </>
}

// 只有静态、仓库内的模板参与预渲染。更新示例地址时需保留原生选区和编辑器 DOM。
const Notebook = memo(function Notebook({ zh, changeURL }: { zh: boolean, changeURL: (query: string) => void }) {
  useEffect(() => {
    let active = true
    let dispose: (() => void) | undefined
    import('../playground.ts').then(({ mountPlayground }) => {
      if (active) dispose = mountPlayground(changeURL)
    }).catch(() => {
      const notice = document.getElementById('notice')
      if (active && notice) notice.textContent = zh ? '演示加载失败，请刷新页面。' : 'Reload to try the editor again.'
    })
    return () => { active = false; dispose?.() }
  }, [zh, changeURL])
  return <div className="drawma-home" lang={zh ? 'zh-CN' : 'en'}>
    <div dangerouslySetInnerHTML={{ __html: landing(zh, withBase('/')) }} />
    <footer>
      <span>Drawma Editor Headless</span>
      <LicenseLinks zh={zh} />
      <a href={project + '/issues'}>{zh ? '反馈问题' : 'Report an issue'}</a>
    </footer>
  </div>
})

function HomeLayout() {
  const lang = useLang()
  const navigate = useNavigate()
  const go = useRef(navigate)
  go.current = navigate
  const changeURL = useCallback((search: string) => {
    go.current({ pathname: lang === 'zh' ? '/zh/index.html' : '/index.html', search, hash: '#playground' },
      { replace: true, preventScrollReset: true })
  }, [lang])
  return <Notebook key={lang} zh={lang === 'zh'} changeURL={changeURL} />
}

export function Layout() {
  const zh = useLang() === 'zh'
  return <DocsLayout HomeLayout={HomeLayout}
    afterDocContent={<div className="drawma-license"><LicenseLinks zh={zh} /></div>} />
}

export function Link(props: ComponentProps<typeof DocsLink>) {
  // 示例切换语言需要保留查询参数和定位。文档的语言切换仍交给内置导航。
  if (props.rel === 'alternate' && props.href?.includes('?example=')) {
    const { href, ...rest } = props
    const home = withBase('/') + (props.hrefLang === 'zh' ? 'zh/' : '')
    return <a {...rest} href={home + href.slice(href.indexOf('?')).split('#')[0] + '#playground'} />
  }
  return <DocsLink {...props} />
}
