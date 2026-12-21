import { nativeNoteEvidenceTarget } from '../zotero/note-evidence-link'
import { ASSISTANT_TEXT_SELECTOR } from './answerEvidenceLinks'
import type { EvidenceTarget } from './evidence'

/** Delegate native links in notes and assistant replies, including restored chat history. */
export function installNoteEvidenceNavigation(
  open: (target: EvidenceTarget) => void,
  unavailable: () => void,
): () => void {
  function navigate(event: MouseEvent | KeyboardEvent): void {
    if (event.defaultPrevented) return
    if (event instanceof KeyboardEvent) {
      if (event.key !== 'Enter' || event.repeat || event.isComposing) return
    } else if (event.button !== 0 && event.button !== 1) return
    const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null
    if (!anchor) return
    const href = anchor.getAttribute('href') ?? ''
    if (!href.startsWith('zotero://')) return
    const inNote = anchor.closest('.dsh-zotero-note')
    if (!inNote && !anchor.closest(ASSISTANT_TEXT_SELECTOR)) return
    const target = nativeNoteEvidenceTarget(href)
    // Leave other Zotero operations (collections, searches, etc.) to the host.
    if (!target && (inNote || !/^zotero:\/\/(?:select|open-pdf)\/(?:library|groups\/[^/]+)\/items\//u.test(href))) return
    event.preventDefault()
    event.stopPropagation()
    if (!target) return unavailable()
    try {
      open({ ...target, id: `N-${target.key}` })
    } catch {
      unavailable()
    }
  }
  document.addEventListener('click', navigate, true)
  document.addEventListener('auxclick', navigate, true)
  document.addEventListener('keydown', navigate, true)
  return () => {
    document.removeEventListener('click', navigate, true)
    document.removeEventListener('auxclick', navigate, true)
    document.removeEventListener('keydown', navigate, true)
  }
}
