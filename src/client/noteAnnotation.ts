import type { ZoteroAnnotation, ZoteroItemDetail } from '../zotero/types'
import type { EvidenceLocation } from './evidence'
import { parseComment } from './annotationComment'

export const NOTE_EVIDENCE_EVENT = 'dsh-zotero:note-evidence'

export interface NoteAnnotationTarget extends EvidenceLocation {
  key: string
  attachmentKey: string
  annotationKey?: string
  library: string
  page?: number
  pageLabel?: string
}

function escapeHtml(value: string): string {
  return value.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;').replace(/'/gu, '&#39;')
}

/** Native Zotero annotation payload, plus a plugin navigation fallback. */
export function annotationNoteHtml(annotation: ZoteroAnnotation, detail: Pick<ZoteroItemDetail, 'key' | 'title' | 'creators' | 'year'>, library: string): string {
  const target: NoteAnnotationTarget = {
    key: detail.key, attachmentKey: annotation.attachmentKey, annotationKey: annotation.key, library,
    page: annotation.position ? annotation.position.pageIndex + 1 : undefined,
    pageLabel: annotation.pageLabel || undefined,
  }
  const payload = {
    attachmentURI: annotation.attachmentURI,
    annotationKey: annotation.key, color: annotation.color,
    pageLabel: annotation.pageLabel, position: annotation.position,
    dsh: target,
  }
  const data = escapeHtml(encodeURIComponent(JSON.stringify(payload)))
  const source = [detail.creators[0] || detail.title, detail.year, annotation.pageLabel ? `p. ${annotation.pageLabel}` : target.page ? `p. ${target.page}` : ''].filter(Boolean).join(', ')
  const comment = parseComment(annotation.comment).map(token => {
    if (token.kind === 'break') return '<br>'
    let text = escapeHtml(token.text)
    if (token.bold) text = `<strong>${text}</strong>`
    if (token.italic) text = `<em>${text}</em>`
    if (token.sub) text = `<sub>${text}</sub>`
    if (token.sup) text = `<sup>${text}</sup>`
    return text
  }).join('')
  const quote = annotation.text.trim() || parseComment(annotation.comment).map(token => token.text).join('')
  return `<p><span class="${annotation.type === 'underline' ? 'underline' : 'highlight'}" data-annotation="${data}">“${escapeHtml(quote).replace(/\n/gu, '<br>')}”</span> (${escapeHtml(source)})</p>${annotation.text.trim() && comment ? `<p>${comment}</p>` : ''}`
}

/** Accept our payload and native Zotero annotation backlinks, without trusting arbitrary URLs. */
export function noteAnnotationTarget(encoded: string): NoteAnnotationTarget | null {
  try {
    const data = JSON.parse(decodeURIComponent(encoded))
    const target = data.dsh
    const key = /^[23456789ABCDEFGHIJKLMNPQRSTUVWXYZ]{8}$/u
    if (target && key.test(target.key) && key.test(target.attachmentKey)
      && (target.annotationKey === undefined || key.test(target.annotationKey))
      && (target.library === '' || /^group:\d{1,15}$/u.test(target.library))) {
      const location: NoteAnnotationTarget = { key: target.key, attachmentKey: target.attachmentKey,
        library: target.library, page: Number.isSafeInteger(target.page) && target.page > 0 ? target.page : undefined,
        pageLabel: typeof target.pageLabel === 'string' ? target.pageLabel : undefined }
      if (target.annotationKey) location.annotationKey = target.annotationKey
      if (typeof target.quote === 'string') location.quote = target.quote.slice(0, 20000)
      if (typeof target.anchor === 'string' && /^\d{1,10}$/u.test(target.anchor)) location.anchor = target.anchor
      const validRange = (value: unknown): value is {start:number;end:number} => {
        if (typeof value !== 'object' || value === null) return false
        const range = value as {start?:unknown;end?:unknown}
        return typeof range.start === 'number' && Number.isSafeInteger(range.start) && range.start >= 0
          && typeof range.end === 'number' && Number.isSafeInteger(range.end) && range.end > range.start
      }
      if (validRange(target.pdfRange)) location.pdfRange = {start:target.pdfRange.start,end:target.pdfRange.end}
      if (validRange(target.snapshot) && typeof target.snapshot.selector === 'string' && target.snapshot.selector.length <= 240)
        location.snapshot = {selector:target.snapshot.selector,start:target.snapshot.start,end:target.snapshot.end}
      return location.annotationKey || location.quote || location.page ? location : null
    }
    const uri = /https?:\/\/zotero\.org\/(users\/(?:local\/[A-Za-z0-9]+|\d+)|groups\/(\d+))\/items\/([23456789ABCDEFGHIJKLMNPQRSTUVWXYZ]{8})$/u.exec(data.attachmentURI ?? data.uri ?? '')
    if (!uri || !key.test(data.annotationKey)) return null
    return { key: uri[3], attachmentKey: uri[3], annotationKey: data.annotationKey,
      library: uri[2] ? `group:${uri[2]}` : '',
      page: Number.isSafeInteger(data.position?.pageIndex) && data.position.pageIndex >= 0 ? data.position.pageIndex + 1 : undefined,
      pageLabel: typeof data.pageLabel === 'string' ? data.pageLabel : undefined }
  } catch { return null }
}

/** A temporary excerpt reference: position is retained without creating an annotation item. */
export interface NoteSelection extends EvidenceLocation {
  attachmentKey: string
  text: string
  position?: ZoteroAnnotation['position']
}

export function selectionNoteHtml(selection: NoteSelection, detail: Pick<ZoteroItemDetail, 'key' | 'title' | 'creators' | 'year' | 'attachments'>, library: string): string {
  const {text, position, ...location} = selection
  const target: NoteAnnotationTarget = {...location, key:detail.key, library, quote:text.slice(0,20000)}
  const attachmentURI = detail.attachments.find(item => item.key === selection.attachmentKey)?.uri
  const payload = {attachmentURI, position, pageLabel:selection.pageLabel, dsh:target}
  const source = [detail.creators[0] || detail.title, detail.year,
    selection.pageLabel || selection.page ? `p. ${selection.pageLabel || selection.page}` : ''].filter(Boolean).join(', ')
  return `<p><span class="highlight" data-annotation="${escapeHtml(encodeURIComponent(JSON.stringify(payload)))}">“${escapeHtml(text).replace(/\n/gu,'<br>')}”</span> (${escapeHtml(source)})</p>`
}
