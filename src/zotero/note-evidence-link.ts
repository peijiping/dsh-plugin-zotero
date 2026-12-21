/** Links stored in note HTML must work without the DSH plugin. */
export interface NoteEvidenceLinkTarget {
  key: string
  library?: string
  attachmentKey?: string
  annotationKey?: string
  page?: number
}

const KEY = /^[23456789ABCDEFGHIJKLMNPQRSTUVWXYZ]{8}$/u

export function nativeNoteEvidenceHref(target: NoteEvidenceLinkTarget): string | null {
  if (!KEY.test(target.key) || (target.library !== undefined && target.library !== '' && !/^group:\d{1,15}$/u.test(target.library))) return null
  const library = target.library?.startsWith('group:') ? `groups/${target.library.slice(6)}` : 'library'
  if (!target.attachmentKey) return `zotero://select/${library}/items/${target.key}`
  if (!KEY.test(target.attachmentKey) || (target.annotationKey !== undefined && !KEY.test(target.annotationKey))) return null
  const params = new URLSearchParams()
  if (typeof target.page === 'number' && Number.isSafeInteger(target.page) && target.page > 0) params.set('page', String(target.page))
  if (target.annotationKey) params.set('annotation', target.annotationKey)
  if (!params.size) return null // A fragment without a native location must not pretend to be precise.
  return `zotero://open-pdf/${library}/items/${target.attachmentKey}?${params}`
}

/** Only accept the item links that we can route in the plugin reader too. */
export function nativeNoteEvidenceTarget(href: string): NoteEvidenceLinkTarget | null {
  const match = /^zotero:\/\/(open-pdf|select)\/(library|groups\/(\d{1,15}))\/items\/([23456789ABCDEFGHIJKLMNPQRSTUVWXYZ]{8})(?:\?([^#]*))?$/u.exec(href)
  if (!match) return null
  const target: NoteEvidenceLinkTarget = {key: match[4], library: match[3] ? `group:${match[3]}` : ''}
  const params = new URLSearchParams(match[5])
  if (match[1] === 'select') return params.size ? null : target
  if ([...params.keys()].some(key => key !== 'page' && key !== 'annotation')) return null
  if (params.getAll('page').length > 1 || params.getAll('annotation').length > 1) return null
  const page = params.get('page')
  const annotation = params.get('annotation')
  if (page !== null && (!/^[1-9]\d*$/u.test(page) || !Number.isSafeInteger(Number(page)))) return null
  if (annotation !== null && !KEY.test(annotation)) return null
  target.attachmentKey = target.key
  if (page !== null) target.page = Number(page)
  if (annotation !== null) target.annotationKey = annotation
  return target
}
