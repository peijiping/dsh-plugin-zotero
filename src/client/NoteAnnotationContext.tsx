import { createContext, useContext, useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react'
import type { ZoteroAnnotation, ZoteroItemDetail } from '../zotero/types'
import { annotationNoteHtml, selectionNoteHtml, type NoteSelection, type NoteAnnotationTarget } from './noteAnnotation'
import { libraryOfItem } from './library'

interface Target { append(html: string): void }
/** One registry per reader; hidden readers and other tabs never become append targets. */
export function createNoteTargets() {
  const targets = new Set<Target>()
  const listeners = new Set<() => void>()
  const notify = () => { for (const listener of listeners) listener() }
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    current: () => [...targets].at(-1) ?? null,
    register(target: Target) { targets.add(target); notify(); return () => { targets.delete(target); notify() } },
    select(target: Target) { if (targets.has(target)) { targets.delete(target); targets.add(target); notify() } },
  }
}
const Context = createContext<{
  targets: ReturnType<typeof createNoteTargets>
  detail: ZoteroItemDetail
  navigate(target: NoteAnnotationTarget): void
  keepComposerOnBlur(): boolean
} | null>(null)
export const ActiveNoteContext = createContext(false)

export function NoteAnnotationProvider({ detail, navigate, children }: {
  detail: ZoteroItemDetail
  navigate(target: NoteAnnotationTarget): void
  children: ReactNode
}) {
  const root = useRef<HTMLDivElement | null>(null)
  const pointerInside = useRef(false)
  useEffect(() => {
    const pointer = (event: PointerEvent) => { pointerInside.current = event.target instanceof Node && root.current?.contains(event.target) === true }
    const keyboard = () => { pointerInside.current = false }
    document.addEventListener('pointerdown', pointer, true)
    document.addEventListener('keydown', keyboard, true)
    return () => {
      document.removeEventListener('pointerdown', pointer, true)
      document.removeEventListener('keydown', keyboard, true)
    }
  }, [])
  const targets = useRef<ReturnType<typeof createNoteTargets>>()
  if (!targets.current) targets.current = createNoteTargets()
  return <Context.Provider value={{ targets: targets.current, detail, navigate,
    keepComposerOnBlur: () => pointerInside.current || (document.activeElement?.tagName === 'IFRAME' && root.current?.contains(document.activeElement) === true),
  }}><div ref={root} style={{ display: 'contents' }}>{children}</div></Context.Provider>
}

const subscribeEmpty = () => () => {}
const empty = () => null
export function useNoteAnnotations() {
  const context = useContext(Context)
  const target = useSyncExternalStore(context?.targets.subscribe ?? subscribeEmpty, context?.targets.current ?? empty, empty)
  return {
    context,
    canAppend: target !== null,
    async appendSelections(load: () => NoteSelection[] | Promise<NoteSelection[]>): Promise<boolean> {
      const current = context?.targets.current()
      if (!current || !context) return false
      const selections = await load()
      // Do not append into a different note if the user closes or switches it while preparing PDF geometry.
      if (current !== context.targets.current() || selections.length === 0) return false
      const source = {...context.detail, ...context.detail.noteSource}
      current.append(selections.map(selection => selectionNoteHtml(selection, source, libraryOfItem(context.detail.key))).join(''))
      return true
    },
    append(annotation: ZoteroAnnotation): boolean {
      const current = context?.targets.current()
      if (!current || !context) return false
      current.append(annotationNoteHtml(annotation, context.detail.noteSource ?? context.detail, libraryOfItem(context.detail.key)))
      return true
    },
  }
}
