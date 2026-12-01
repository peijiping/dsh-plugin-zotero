import { useEffect, useState, type CSSProperties, type ReactElement } from 'react'
import type { ZoteroCollection, ZoteroItemDetail, ZoteroTree } from '../zotero/types'
import { fetchLibraryTree, updateItemCollection } from './api'
import { libraryOfItem } from './library'
import { tpl, type Translate } from './locales'
import { loadTree } from './paneStore'
import { collectionHierarchy } from './collectionHierarchy'

const button: CSSProperties = { color: 'inherit', background: 'transparent', border: 0, cursor: 'pointer', padding: '4px 6px', textAlign: 'left' }

export function ItemCollections({ detail, t, adding, onAddingChange, onChanged }: {
  detail: ZoteroItemDetail; t: Translate; adding: boolean; onAddingChange(value: boolean): void; onChanged(): void
}): ReactElement {
  const library = libraryOfItem(detail.key)
  const writable = detail.writeEnabled && library === ''
  const [tree, setTree] = useState<ZoteroTree | null>(null)
  const [members, setMembers] = useState(detail.collections)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [reload, setReload] = useState(0)
  const [form, setForm] = useState<{ kind: 'create' | 'rename'; parentKey: string | false; collectionKey?: string; name: string } | null>(null)
  useEffect(() => setMembers(detail.collections), [detail.collections])
  useEffect(() => {
    const controller = new AbortController()
    void fetchLibraryTree(library, controller.signal).then((value) => { setTree(value); setError('') }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause))
    })
    return () => controller.abort()
  }, [library, reload])
  async function run(input: Parameters<typeof updateItemCollection>[0]): Promise<void> {
    if (busy) return
    setBusy(true); setError('')
    try {
      const result = await updateItemCollection(input)
      if (result.collections) setMembers(result.collections)
      if (input.operation === 'create' && result.collectionKey) {
        setForm(null)
        try {
          const added = await updateItemCollection({ key: detail.key, operation: 'add', collectionKey: result.collectionKey })
          if (added.collections) setMembers(added.collections)
        } catch (cause) {
          setReload((value) => value + 1)
          void loadTree(true)
          onChanged()
          throw new Error(`${t('collection.createdAddFailed')} ${cause instanceof Error ? cause.message : String(cause)}`)
        }
      }
      setForm(null)
      setReload((value) => value + 1)
      void loadTree(true)
      onChanged()
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setBusy(false) }
  }
  const byKey = new Map((tree?.collections ?? []).map((collection) => [collection.key, collection]))
  function path(key: string): string {
    const names: string[] = []; const seen = new Set<string>()
    let current = byKey.get(key)
    while (current && !seen.has(current.key)) { seen.add(current.key); names.unshift(current.name); current = current.parentKey === false ? undefined : byKey.get(current.parentKey) }
    return names.join(' / ') || detail.collectionNames[detail.collections.indexOf(key)] || key
  }
  function rows(parent: string | false, depth: number, visited: Set<string>): ReactElement[] {
    return (tree?.collections ?? []).filter((entry) => entry.parentKey === parent && !visited.has(entry.key)).flatMap((entry: ZoteroCollection) => {
      const next = new Set(visited); next.add(entry.key)
      return [<div key={entry.key} style={{ display: 'flex', alignItems: 'center', paddingLeft: depth * 16 }}>
        <button type="button" disabled={busy || members.includes(entry.key)} style={{ ...button, flex: 1, opacity: members.includes(entry.key) ? 0.5 : 1 }} onClick={() => void run({ key: detail.key, operation: 'add', collectionKey: entry.key })}>📁 {entry.name}</button>
        <button type="button" disabled={busy} style={button} title={t('collection.create')} onClick={() => setForm({ kind: 'create', parentKey: entry.key, name: '' })}>＋</button>
        <button type="button" disabled={busy} style={button} title={t('collection.rename')} onClick={() => setForm({ kind: 'rename', parentKey: entry.parentKey, collectionKey: entry.key, name: entry.name })}>✎</button>
        <button type="button" disabled={busy} style={button} title={t('collection.delete')} onClick={() => { if (window.confirm(tpl(t('collection.deleteConfirm'), { name: entry.name }))) void run({ key: detail.key, operation: 'delete', collectionKey: entry.key }) }}>×</button>
      </div>, ...rows(entry.key, depth + 1, next)]
    })
  }
  const memberRows = collectionHierarchy(tree?.collections ?? [], members,
    new Map(detail.collections.map((key, index) => [key, detail.collectionNames[index] ?? key])))
  return <div>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 6px' }}>
      <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#4381ed" strokeWidth="1.5"><path d="M3 8 12 3l9 5H3Zm0 12h18M5 22h14M6 10v8m4-8v8m4-8v8m4-8v8" /></svg>
      {tree?.libraryName ?? (library === '' ? '我的文库' : library)}
    </div>
    {memberRows.map((row) => <div key={row.key} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 6px', paddingLeft: 6 + row.depth * 24, color: row.member ? 'inherit' : 'var(--muted-foreground, #777)' }}>
      <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#4381ed" strokeWidth="1.5" style={{ flexShrink: 0, opacity: row.member ? 1 : 0.55 }}><path d="M3 7V4h6l2 3h10v13H3V7Zm0 0h18" /></svg>
      <span style={{ flex: 1, overflowWrap: 'anywhere' }}>{row.name}</span>
      {writable && row.member && <button type="button" disabled={busy} style={button} title={t('collection.remove')} aria-label={`${t('collection.remove')}: ${path(row.key)}`} onClick={() => void run({ key: detail.key, operation: 'remove', collectionKey: row.key })}>⊖</button>}
    </div>)}
    {adding && writable && <div style={{ marginTop: 5, border: '1px solid rgba(127,127,127,.35)', borderRadius: 6, maxHeight: 280, overflowY: 'auto' }}>
      <button type="button" style={button} disabled={busy} onClick={() => setForm({ kind: 'create', parentKey: false, name: '' })}>＋ {t('collection.create')}</button>
      {tree === null && !error && <div>{t('collection.loading')}</div>}
      {rows(false, 0, new Set())}
    </div>}
    {form && <form onSubmit={(event) => { event.preventDefault(); if (form.name.trim()) void run({ key: detail.key, operation: form.kind, name: form.name, parentKey: form.parentKey, collectionKey: form.collectionKey }) }} style={{ display: 'flex', gap: 4, marginTop: 6 }}>
      <input autoFocus aria-label={t('collection.name')} value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} style={{ flex: 1, minWidth: 0 }} />
      <button type="submit" disabled={busy || !form.name.trim()}>{t('collection.save')}</button><button type="button" onClick={() => { setForm(null); onAddingChange(false) }}>{t('collection.cancel')}</button>
    </form>}
    {error && <div role="alert" style={{ color: '#c43d3d', fontSize: 12 }}>{error} <button type="button" style={button} onClick={() => setReload((value) => value + 1)}>{t('collection.retry')}</button></div>}
  </div>
}
