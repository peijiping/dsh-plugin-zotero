import { nativeNoteEvidenceTarget } from '../zotero/note-evidence-link'
import type { EvidenceTarget } from './evidence'

/** Native links stay in the saved HTML; inside our notes they open our reader. */
export function installNoteEvidenceNavigation(open: (target: EvidenceTarget) => void): () => void {
  function navigate(event: MouseEvent | KeyboardEvent): void {
    if (event instanceof KeyboardEvent && event.key !== 'Enter') return
    const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null
    const target = anchor?.closest('.dsh-zotero-note')
      ? nativeNoteEvidenceTarget(anchor.getAttribute('href') ?? '') : null
    if (!target) return
    event.preventDefault()
    event.stopPropagation()
    open({...target, id: `N-${target.key}`})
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
