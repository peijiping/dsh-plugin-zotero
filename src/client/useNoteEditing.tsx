import { useEffect, useRef, useState } from 'react'
import { createNote, fetchNoteRaw, updateNote } from './api'
import { createNoteEditSession } from './noteEditSession'
import { libraryOfItem } from './library'
import { writeClipboard } from './clipboard'
import { noteHtmlToText } from './compose'
import { showToast } from './paneStore'
import { tpl, type Translate } from './locales'

interface Draft { html: string; at: string }
const memoryDrafts = new Map<string, Draft[]>()
function draftKey(key: string): string { return `dsh-zotero.note-conflicts:${libraryOfItem(key)}/${key}` }
function readDrafts(key: string): Draft[] {
  try {
    const stored = localStorage.getItem(draftKey(key))
    if (stored === null) return memoryDrafts.get(draftKey(key)) ?? []
    const value: unknown = JSON.parse(stored)
    return Array.isArray(value) ? value.filter((draft): draft is Draft => typeof draft?.html === 'string' && typeof draft?.at === 'string').slice(-5) : []
  }
  catch { return memoryDrafts.get(draftKey(key)) ?? [] }
}
function preserveDraft(key: string, html: string): Draft[] {
  const drafts = [...readDrafts(key), {html, at: new Date().toISOString()}].slice(-5)
  memoryDrafts.set(draftKey(key), drafts)
  try { localStorage.setItem(draftKey(key), JSON.stringify(drafts)) } catch { /* In-memory fallback. */ }
  return drafts
}

/** The editor never changes its version separately from its source HTML. */
export function useNoteEditing(options: {
  key: string | null; active: boolean; t: Translate
  parentItem?: string | null; library?: string
  onSaved(): void; onKey?(key: string): void
}) {
  const callbacks = useRef(options)
  callbacks.current = options
  const alive = useRef(true)
  const loaded = useRef(false)
  const generation = useRef(0)
  const [raw, setRaw] = useState<string | null>(options.key ? null : '')
  const [revision, setRevision] = useState(0)
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved'>('idle')
  const [notice, setNotice] = useState<string | null>(null)
  const [drafts, setDrafts] = useState<Draft[]>(() => options.key ? readDrafts(options.key) : [])
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const session = useRef<ReturnType<typeof createNoteEditSession> | null>(null)
  if (!session.current) session.current = createNoteEditSession({
    key: options.key,
    read: fetchNoteRaw,
    write: updateNote,
    create: html => createNote({parentItem: callbacks.current.parentItem ?? null, library: callbacks.current.library, note: html}),
    adopted: (fresh, draft) => {
      generation.current++
      if (timer.current) clearTimeout(timer.current)
      timer.current = null
      const retained = draft !== null ? preserveDraft(fresh.key, draft) : readDrafts(fresh.key)
      if (alive.current) {
        setDrafts(retained)
        setRaw(fresh.html)
        setRevision(generation.current)
        setStatus('saved')
        if (loaded.current) setNotice(callbacks.current.t('note.remoteUpdated'))
      } else if (draft !== null) showToast(callbacks.current.t('note.remoteUpdated'))
      callbacks.current.onSaved()
      loaded.current = true
    },
    saved: fresh => {
      loaded.current = true
      if (alive.current) { setRaw(fresh.html); setStatus('saved') }
      callbacks.current.onKey?.(fresh.key)
      callbacks.current.onSaved()
    },
  })
  const report = (error: unknown) => {
    const message = tpl(callbacks.current.t('note.writeFailed'), {message: error instanceof Error ? error.message : String(error)})
    if (alive.current) { setStatus('idle'); setNotice(message) }
    else showToast(message)
  }
  async function flush(): Promise<boolean> {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    if (alive.current) setStatus('saving')
    try {
      await session.current!.flush()
      if (alive.current) setStatus('saved')
      return true
    } catch (error) { report(error); return false }
  }
  function snapshot(html: string | null, editorGeneration = revision): void {
    if (editorGeneration !== generation.current) return
    session.current!.snapshot(html)
    setStatus('idle')
    if (html === null && session.current!.current()) setNotice(callbacks.current.t('note.emptyBody'))
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => { void flush() }, 800)
  }
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      if (timer.current) clearTimeout(timer.current)
      void session.current!.flush().catch(report)
    }
  }, [])
  useEffect(() => {
    if (!options.active) return
    let stopped = false
    let pending = false
    const sync = async () => {
      if (stopped || pending) return
      pending = true
      try { await session.current!.sync() }
      catch (error) { if (!loaded.current) report(error) }
      finally { pending = false }
    }
    void sync()
    // Also covers model writes from another browser window; focus/open catches missed polls.
    const interval = setInterval(() => { if (!document.hidden) void sync() }, 1500)
    const focus = () => { void sync() }
    window.addEventListener('focus', focus)
    document.addEventListener('visibilitychange', focus)
    return () => { stopped = true; clearInterval(interval); window.removeEventListener('focus', focus); document.removeEventListener('visibilitychange', focus) }
  }, [options.active])
  return {raw, revision, status, notice, drafts, snapshot, flush, current: () => session.current!.current()}
}

export function NoteConflictDrafts({drafts, t}: {drafts: Draft[]; t: Translate}) {
  if (!drafts.length) return null
  return <details style={{padding: 8}}><summary>{t('note.conflictDrafts')}</summary>
    {drafts.map((draft, index) => <div key={index}>
      <time>{new Date(draft.at).toLocaleString()}</time>
      <button type="button" onClick={() => { void writeClipboard(noteHtmlToText(draft.html), draft.html).then(ok => { if (!ok) showToast(t('toast.copyFailed')) }) }}>{t('note.copyDraft')}</button>
      <textarea readOnly value={noteHtmlToText(draft.html)} style={{width: '100%', minHeight: 100}} />
    </div>)}
  </details>
}
