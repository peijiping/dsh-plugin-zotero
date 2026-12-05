import type { ZoteroAnnotation, ZoteroItemDetail } from '../zotero/types'
import type { EvidenceLocation } from './evidence'
import { parseComment } from './annotationComment'
import { canonicalItemURI } from '../zotero/item-uri'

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

function citationFor(uri: string | undefined, key: string, pageLabel: string | undefined, source: string) {
  const citationItem = uri ? {uris:[uri.replace(/\/items\/[^/]+$/u, `/items/${key}`)], locator:pageLabel} : undefined
  return {
    citationItem,
    html: citationItem
      ? `<span class="citation" data-citation="${escapeHtml(encodeURIComponent(JSON.stringify({citationItems:[citationItem], properties:{}})))}">(${escapeHtml(source)})</span>`
      : `(${escapeHtml(source)})`,
  }
}

/** Repair website URLs in earlier plugin notes without discarding native metadata. */
export function normalizeNoteAnnotation(encoded: string): string {
  try {
    const data = JSON.parse(decodeURIComponent(encoded))
    const uri = canonicalItemURI(data.attachmentURI ?? data.uri)
    if (!uri || uri === data.attachmentURI) return encoded
    return encodeURIComponent(JSON.stringify({...data, attachmentURI:uri}))
  } catch { return encoded }
}

/** Native Zotero annotation payload, plus a plugin navigation fallback. */
export function annotationNoteHtml(annotation: ZoteroAnnotation, detail: Pick<ZoteroItemDetail, 'key' | 'title' | 'creators' | 'year'>, library: string): string {
  const target: NoteAnnotationTarget = {
    key: detail.key, attachmentKey: annotation.attachmentKey, annotationKey: annotation.key, library,
    page: annotation.position ? annotation.position.pageIndex + 1 : undefined,
    pageLabel: annotation.pageLabel || undefined,
  }
  const source = [detail.creators[0] || detail.title, detail.year, annotation.pageLabel ? `p. ${annotation.pageLabel}` : target.page ? `p. ${target.page}` : ''].filter(Boolean).join(', ')
  const citation = citationFor(canonicalItemURI(annotation.attachmentURI), detail.key, annotation.pageLabel, source)
  const payload = {
    attachmentURI: canonicalItemURI(annotation.attachmentURI),
    annotationKey: annotation.key, color: annotation.color,
    pageLabel: annotation.pageLabel, position: annotation.position,
    citationItem: citation.citationItem,
    dsh: target,
  }
  const data = escapeHtml(encodeURIComponent(JSON.stringify(payload)))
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
  return `<p><span class="${annotation.type === 'underline' ? 'underline' : 'highlight'}" data-annotation="${data}">“${escapeHtml(quote).replace(/\n/gu, '<br>')}”</span> ${citation.html}</p>${annotation.text.trim() && comment ? `<p>${comment}</p>` : ''}`
}

/** Accept our payload and native Zotero annotation backlinks, without trusting arbitrary URLs. */
export function noteAnnotationTarget(encoded: string, excerpt?: string): NoteAnnotationTarget | null {
  // Evidence numbers label a reference; they are not text to search for in the PDF.
  if (excerpt && /^\s*\[(?:E\d+\.\d+|E-[\da-f]+|Z\d+\.\d+)\]\s*$/u.test(excerpt)) excerpt = undefined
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
      const position = notePosition(data.position ?? target.position)
      if (position) location.position = position
      if (typeof target.quote === 'string') location.quote = target.quote.slice(0, 20000)
      else if (excerpt?.trim()) location.quote = noteExcerpt(excerpt)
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
    const uri = /^http:\/\/zotero\.org\/(users\/(?:local\/\w+|\d+)|groups\/(\d+))\/items\/([23456789ABCDEFGHIJKLMNPQRSTUVWXYZ]{8})$/u.exec(canonicalItemURI(data.attachmentURI ?? data.uri) ?? '')
    const position = notePosition(data.position)
    if (!uri || (!key.test(data.annotationKey) && !position)) return null
    const location: NoteAnnotationTarget = { key: uri[3], attachmentKey: uri[3],
      library: uri[2] ? `group:${uri[2]}` : '',
      page: position ? position.pageIndex + 1 : undefined,
      pageLabel: typeof data.pageLabel === 'string' ? data.pageLabel : undefined }
    if (key.test(data.annotationKey)) location.annotationKey = data.annotationKey
    if (position) location.position = position
    if (excerpt?.trim()) location.quote = noteExcerpt(excerpt)
    return location
  } catch { return null }
}

/** Native note templates surround excerpts with display quotation marks. */
function noteExcerpt(text: string): string {
  const value = text.trim()
  const pairs = ['“”', '「」', '『』', '""']
  return (pairs.some(pair => value.startsWith(pair[0]) && value.endsWith(pair[1]))
    ? value.slice(1, -1).trim() : value).slice(0, 20000)
}

/** A temporary excerpt reference: position is retained without creating an annotation item. */
export interface NoteSelection extends Omit<EvidenceLocation, 'position'> {
  attachmentKey: string
  text: string
  position?: ZoteroAnnotation['position']
}

export function selectionNoteHtml(selection: NoteSelection, detail: Pick<ZoteroItemDetail, 'key' | 'title' | 'creators' | 'year' | 'attachments'>, library: string): string {
  const {text, position, ...location} = selection
  const target: NoteAnnotationTarget = {...location, key:detail.key, library, quote:text.slice(0,20000)}
  const attachmentURI = canonicalItemURI(detail.attachments.find(item => item.key === selection.attachmentKey)?.uri)
  const source = [detail.creators[0] || detail.title, detail.year,
    selection.pageLabel || selection.page ? `p. ${selection.pageLabel || selection.page}` : ''].filter(Boolean).join(', ')
  const citation = citationFor(attachmentURI, detail.key, selection.pageLabel, source)
  const payload = {attachmentURI, position, color:'#ffd400', pageLabel:selection.pageLabel, citationItem:citation.citationItem, dsh:target}
  return `<p><span class="highlight" data-annotation="${escapeHtml(encodeURIComponent(JSON.stringify(payload)))}">“${escapeHtml(text).replace(/\n/gu,'<br>')}”</span> ${citation.html}</p>`
}

/** Only finite PDF geometry may reach the viewer. Printed page labels are not file indices. */
function notePosition(value: unknown): NoteAnnotationTarget['position'] {
  if (!value || typeof value !== 'object') return undefined
  const {pageIndex, rects} = value as {pageIndex?: unknown; rects?: unknown}
  if (typeof pageIndex !== 'number' || !Number.isSafeInteger(pageIndex) || pageIndex < 0 || !Array.isArray(rects)) return undefined
  const valid = rects.filter((rect): rect is [number, number, number, number] =>
    Array.isArray(rect) && rect.length === 4 && rect.every(coordinate => typeof coordinate === 'number' && Number.isFinite(coordinate)))
  return {pageIndex, rects:valid}
}
