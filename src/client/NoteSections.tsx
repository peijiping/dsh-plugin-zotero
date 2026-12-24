import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import type { ZoteroItemDetail, ZoteroNote } from '../zotero/types'
import { isBibliographicItem } from '../zotero/bibliography'
import { fetchNotes } from './api'
import { libraryOfItem } from './library'
import { tpl, type Translate } from './locales'
import { ActiveNoteContext } from './NoteAnnotationContext'
import { NoteList, notePreview } from './NoteList'
import { setInfoSection, useInfoSections } from './viewStateStore'

const PAGE_SIZE = 7

function Section({ label, count, open, onToggle, onCreate, composing, t, children }: {
  label: string
  count?: number
  open: boolean
  onToggle(): void
  onCreate?: () => void
  composing: boolean
  t: Translate
  children: ReactNode
}): ReactElement {
  return (
    <section style={{ borderTop: '1px solid color-mix(in srgb, CanvasText 12%, transparent)', paddingTop: 8, marginTop: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
        <button type="button" aria-expanded={open} onClick={onToggle} style={{ ...headingButton, flex: 1, textAlign: 'left', fontWeight: 600 }}>
          {label}{count !== undefined && <span style={{ marginLeft: 8, opacity: 0.55, fontSize: 12 }}>{count}</span>}
        </button>
        {onCreate && <button type="button" style={headingButton} onMouseDown={(event) => event.preventDefault()} onClick={onCreate} title={composing ? t('note.done') : t('note.new')} aria-label={`${label} · ${t('note.new')}`}>{composing ? '×' : '+'}</button>}
        <button type="button" style={headingButton} onClick={onToggle} aria-label={open ? t('detail.sectionCollapse') : t('detail.sectionExpand')} aria-expanded={open}>{open ? '⌃' : '⌄'}</button>
      </div>
      {open && children}
    </section>
  )
}

const headingButton = { border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer', padding: '4px 2px', fontSize: 15 } as const
const refreshButtonStyle = { flexShrink: 0, display: 'grid', placeItems: 'center', width: 36, height: 36, padding: 0, borderRadius: 6, border: '1px solid color-mix(in srgb, CanvasText 15%, transparent)', background: 'Canvas', color: 'inherit' } as const

/** Zotero 风格：当前条目笔记与当前文库全部笔记分别折叠、分别新建。 */
export function NoteSections({ t, detail, active, onInsert, onChanged, onRefresh }: {
  t: Translate
  detail: ZoteroItemDetail
  active: boolean
  onInsert(note: ZoteroNote): void
  onChanged(): void
  onRefresh(): Promise<void>
}): ReactElement {
  const sections = useInfoSections()
  const library = libraryOfItem(detail.key)
  const parentItem = detail.noteParentItem === undefined ? (isBibliographicItem(detail.itemType) ? detail.key : null) : detail.noteParentItem
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')
  const [composing, setComposing] = useState<'notes' | 'allNotes' | null>(null)
  const [limit, setLimit] = useState(PAGE_SIZE)
  const [revision, setRevision] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  const [result, setResult] = useState<{ library: string; search: string; notes: ZoteroNote[]; total: number } | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 快速点击「更多」或切文库时，只接收最新请求；旧数据不参与另一文库的渲染。
  const requestId = useRef(0)

  useEffect(() => {
    const timer = window.setTimeout(() => { setSearch(query.trim()); setLimit(PAGE_SIZE) }, 250)
    return () => window.clearTimeout(timer)
  }, [query])
  useEffect(() => { setComposing(null); setQuery(''); setSearch(''); setLimit(PAGE_SIZE) }, [detail.key])
  useEffect(() => { if (!active) setComposing(null) }, [active])

  useEffect(() => {
    if (!active || !sections.allNotes) return
    const controller = new AbortController()
    const id = ++requestId.current
    setLoading(true)
    setError(null)
    // 重取已展开的范围，保存或删除后保持列表位置；每次底层 API 最多取 100 条。
    void (async () => {
      const notes: ZoteroNote[] = []
      let total = 0
      do {
        const page = await fetchNotes({ library, q: search, offset: notes.length, limit: Math.min(100, limit - notes.length) }, controller.signal)
        notes.push(...page.notes)
        total = page.total
        if (page.notes.length === 0) break
      } while (notes.length < limit && notes.length < total)
      if (!controller.signal.aborted && id === requestId.current) setResult({ library, search, notes, total })
    })().catch((reason: unknown) => {
      if (!controller.signal.aborted && id === requestId.current) setError(reason instanceof Error ? reason.message : String(reason))
    }).finally(() => {
      if (!controller.signal.aborted && id === requestId.current) setLoading(false)
    })
    return () => controller.abort()
  }, [active, sections.allNotes, library, search, limit, revision, detail])

  const current = result?.library === library && result.search === search ? result : null
  const itemNotes = detail.notes.filter((note) => `${note.title} ${notePreview(note.html)}`.toLocaleLowerCase().includes(search.toLocaleLowerCase()))
  function changed(): void { setRevision((value) => value + 1); onChanged() }
  function toggle(section: 'notes' | 'allNotes'): void {
    if (sections[section] && composing === section) setComposing(null)
    setInfoSection(section, !sections[section])
  }
  function create(section: 'notes' | 'allNotes'): void {
    setInfoSection(section, true)
    setComposing((value) => value === section ? null : section)
  }
  // 全局刷新：重取详情（含条目笔记）并重拉「所有笔记」列表。
  // 编辑器只在挂载时注入一次正文，重取详情不会收起已展开笔记或重置光标；不抢焦点，避免打断输入。
  async function refreshAll(): Promise<void> {
    if (refreshing) return
    setRefreshing(true)
    setRevision((value) => value + 1)
    try {
      await onRefresh()
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <ActiveNoteContext.Provider value={active}><div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <input type="search" value={query} onChange={(event) => setQuery(event.currentTarget.value)} placeholder={t('note.search')} aria-label={t('note.search')} style={{ boxSizing: 'border-box', flex: 1, minWidth: 0, padding: '9px 10px', borderRadius: 6, border: '1px solid color-mix(in srgb, CanvasText 15%, transparent)', background: 'Canvas', color: 'CanvasText' }} />
        <button type="button" disabled={refreshing} onMouseDown={(event) => event.preventDefault()} onClick={() => void refreshAll()} title={refreshing ? t('detail.refreshing') : t('note.refreshHint')} aria-label={refreshing ? t('detail.refreshing') : t('action.refresh')} style={{ ...refreshButtonStyle, opacity: refreshing ? 0.55 : 0.85, cursor: refreshing ? 'default' : 'pointer' }}>
          <svg className={refreshing ? 'dsh-zp-refresh-spin' : undefined} width="15" height="15" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M13 8a5 5 0 1 1-1.5-3.55" />
              <path d="M13.2 3.1v3.2H10" />
            </g>
          </svg>
        </button>
      </div>
      <Section t={t} label={t('note.itemNotes')} count={itemNotes.length} open={sections.notes} onToggle={() => toggle('notes')} onCreate={detail.writeEnabled && parentItem !== null ? () => create('notes') : undefined} composing={composing === 'notes'}>
        {itemNotes.length === 0 && composing !== 'notes' && <p style={{ opacity: 0.6 }}>{t('detail.noNotes')}</p>}
        <NoteList key={`${library}:${detail.key}`} t={t} notes={itemNotes} parentItem={parentItem} canWrite={detail.writeEnabled} composing={composing === 'notes'} onComposingChange={(open) => setComposing(open ? 'notes' : null)} onInsert={onInsert} onChanged={changed} />
      </Section>
      <Section t={t} label={t('note.allNotes')} count={current?.total} open={sections.allNotes} onToggle={() => toggle('allNotes')} onCreate={detail.writeEnabled ? () => create('allNotes') : undefined} composing={composing === 'allNotes'}>
        {error && <div role="alert" style={{ marginBottom: 8 }}>{error} <button type="button" onClick={() => setRevision((value) => value + 1)}>{t('note.retry')}</button></div>}
        {loading && <p role="status" style={{ opacity: 0.6 }}>{t('note.loading')}</p>}
        {!loading && !error && current?.total === 0 && composing !== 'allNotes' && <p style={{ opacity: 0.6 }}>{t('detail.noNotes')}</p>}
        <NoteList key={library} t={t} notes={current?.notes ?? []} parentItem={null} standaloneLibrary={library} canWrite={detail.writeEnabled} composing={composing === 'allNotes'} onComposingChange={(open) => setComposing(open ? 'allNotes' : null)} onInsert={onInsert} onChanged={changed} />
        {current && current.notes.length < current.total && <button type="button" disabled={loading} onClick={() => setLimit((value) => value + PAGE_SIZE)} style={{ width: '100%', padding: 7, color: 'inherit', background: 'transparent', border: '1px solid color-mix(in srgb, CanvasText 15%, transparent)', borderRadius: 6 }}>{tpl(t('note.more'), { count: current.total - current.notes.length })}</button>}
      </Section>
    </div></ActiveNoteContext.Provider>
  )
}
