window.__ModuleLoader__.load({
  id: 'dsh-academic-gallery',
  factory(require) {
    const { createElement: element, useEffect, useState } = require('react')
    const { Button, IconPlanOutlineMedium, IconPlanOutlineRegular } = require('@deepseek-ai/dsh-client-ui-primitives/client')
    const panel = 'academic-gallery'
    const locale = 'academicGallery'
    const en = {
      title: 'Academic Gallery',
      search: 'Search papers and topics',
      refresh: 'Refresh',
      loading: 'Loading tutorials…',
      error: 'Could not load the gallery. Refresh to try again.',
      invalid: 'Skipped {count} damaged entries. Reimport the original projects and refresh.',
      forbidden: 'Open the gallery from your local DeepSeek Harness.',
      empty: 'Interactive paper tutorials will appear here after import.',
      noResults: 'No papers match this search.',
      open: 'Open tutorial',
      paper: 'Original paper',
      pages: '{count} slides',
    }
    const zh = {
      title: 'Academic Gallery',
      search: '搜索论文、主题或编号',
      refresh: '刷新',
      loading: '正在加载论文导读…',
      error: '馆藏加载失败，请刷新重试。',
      invalid: '已跳过 {count} 条损坏的记录。请重新导入对应的原项目后刷新。',
      forbidden: '请从本机 DeepSeek Harness 打开馆藏。',
      empty: '入馆后的论文交互导读会显示在这里。',
      noResults: '没有找到匹配的论文。',
      open: '打开交互导读',
      paper: '查看原文',
      pages: '{count} 页',
    }

    const styles = `
      .academic-gallery {
        --gallery-inset: clamp(16px, 4vw, 44px);
        --gallery-border: var(--dsw-alias-border-l3);
        --gallery-muted: var(--dsw-alias-label-secondary);
        height: 100%;
        min-height: 0;
        overflow: auto;
        color: var(--dsw-alias-label-primary);
      }
      .academic-gallery__body {
        box-sizing: border-box;
        max-width: 1280px;
        margin: auto;
        padding: max(24px, var(--dsh-frame-top-clearance, 0px)) var(--gallery-inset) 40px;
        padding-inline-start: max(var(--gallery-inset), var(--dsh-frame-leading-clearance, 0px));
      }
      .academic-gallery__header, .academic-gallery__tools, .academic-gallery__actions {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px 14px;
      }
      .academic-gallery__header { justify-content: space-between; margin-block: 0 24px; }
      .academic-gallery__header h1 { margin: 0; font-size: clamp(22px, 4vw, 30px); font-weight: 650; }
      .academic-gallery__tools { max-width: 100%; }
      .academic-gallery__search {
        width: min(15rem, 62vw);
        max-width: 100%;
        padding: 7px 10px;
        border: 1px solid var(--gallery-border);
        border-radius: 8px;
        box-sizing: border-box;
        background: var(--dsw-alias-bg-base);
        color: inherit;
        font: inherit;
      }
      .academic-gallery__grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(min(100%, 270px), 1fr));
        gap: 18px;
      }
      .academic-gallery__card {
        display: flex;
        flex-direction: column;
        min-width: 0;
        overflow: hidden;
        overflow-wrap: anywhere;
        border: 1px solid var(--gallery-border);
        border-radius: 12px;
        background: var(--dsw-alias-bg-base);
      }
      .academic-gallery__cover { display: block; aspect-ratio: 16 / 9; background: var(--gallery-border); }
      .academic-gallery__cover img { display: block; width: 100%; height: 100%; object-fit: cover; }
      .academic-gallery__content { display: flex; flex: 1; flex-direction: column; padding: 16px; }
      .academic-gallery__content h2 { margin: 0 0 6px; font-size: 17px; line-height: 1.4; }
      .academic-gallery__content p { margin: 0 0 10px; line-height: 1.55; }
      .academic-gallery__secondary, .academic-gallery__status { color: var(--gallery-muted); }
      .academic-gallery__actions { margin-top: auto; padding-top: 6px; }
      .academic-gallery__actions a { color: inherit; text-underline-offset: 3px; }
      .academic-gallery__actions a:first-child { font-weight: 650; }
    `

    function PaperCard({ paper, t }) {
      const browser = { target: '_blank', rel: 'noopener noreferrer' }
      return element('article', { className: 'academic-gallery__card' },
        paper.coverUrl && element('a', {
          className: 'academic-gallery__cover',
          href: paper.tutorialUrl, 'aria-label': `${t('open')} · ${paper.title}`,
          ...browser,
        }, element('img', { src: paper.coverUrl, alt: '', loading: 'lazy' })),
        element('div', { className: 'academic-gallery__content' },
          element('h2', null, paper.title),
          paper.englishTitle && paper.englishTitle !== paper.title
            && element('p', { className: 'academic-gallery__secondary', lang: 'en' }, paper.englishTitle),
          paper.summary && element('p', null, paper.summary),
          paper.pages && element('p', { className: 'academic-gallery__secondary' }, t('pages', { count: paper.pages })),
          element('div', { className: 'academic-gallery__actions' },
            element('a', { href: paper.tutorialUrl, ...browser }, t('open')),
            element('a', { href: paper.source, ...browser }, t('paper')),
          ),
        ),
      )
    }

    function GalleryPanel({ t }) {
      const [query, setQuery] = useState('')
      const [attempt, setAttempt] = useState(0)
      const [view, setView] = useState({ state: 'loading', papers: [] })
      useEffect(() => {
        const request = new AbortController()
        async function load() {
          try {
            const response = await fetch('./api/academic-gallery', { signal: request.signal })
            if (response.status === 401 || response.status === 403) {
              setView({ state: 'forbidden', papers: [] })
              return
            }
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const { papers, invalid } = await response.json()
            if (!request.signal.aborted) setView({ state: 'ready', papers, invalid })
          } catch (error) {
            if (!request.signal.aborted) setView({ state: 'error', papers: [] })
          }
        }
        void load()
        return () => request.abort()
      }, [attempt])

      const words = query.trim().toLowerCase().split(/\s+/)
      const matches = view.papers.filter(paper => {
        const text = [paper.title, paper.englishTitle, paper.summary, paper.source].join(' ').toLowerCase()
        return words.every(word => text.includes(word))
      })
      const status = view.state !== 'ready' ? view.state
        : view.papers.length === 0 ? 'empty' : matches.length === 0 ? 'noResults' : null
      return element('section', { className: 'academic-gallery', 'aria-label': t('title') },
        element('style', null, styles),
        element('div', { className: 'academic-gallery__body' },
          element('header', { className: 'academic-gallery__header' },
            element('h1', null, t('title')),
            element('div', { className: 'academic-gallery__tools' },
              element('input', {
                type: 'search', className: 'academic-gallery__search',
                'aria-label': t('search'), placeholder: t('search'), value: query,
                onChange: event => setQuery(event.target.value),
              }),
              element(Button, {
                size: 'sm',
                disabled: view.state === 'loading',
                onClick: () => {
                  setView({ state: 'loading', papers: [] })
                  setAttempt(previous => previous + 1)
                },
              }, t('refresh')),
            ),
          ),
          view.invalid?.length > 0 && element('details', null,
            element('summary', null, t('invalid', { count: view.invalid.length })),
            view.invalid.map(name => element('p', { key: name, style: { overflowWrap: 'anywhere' } }, name))),
          status
            ? element('p', { className: 'academic-gallery__status', role: 'status' }, t(status))
            : element('div', { className: 'academic-gallery__grid' },
              matches.map(paper => element(PaperCard, { key: paper.id, paper, t }))),
        ),
      )
    }

    function NavIcon({ size, active }) {
      return element(active ? IconPlanOutlineMedium : IconPlanOutlineRegular, { size })
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(locale, { en, zh }))
      const t = ctx.locale.bind(locale)
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist', id: panel, order: 55, locale, label: () => t('title'),
      }, NavIcon))
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main', key: panel, locale,
      }, GalleryPanel))
    }

    return { inject: ['slots', 'locale'], apply }
  },
})
