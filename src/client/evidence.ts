import type { ReviewEvidenceRecord } from '../zotero/review-evidence-types'
import type { Translate } from './locales'
import { tpl } from './locales'

export interface EvidenceLocation {
  attachmentKey?: string
  library?: string
  /** 1-based PDF file page number, independent of the printed label. */
  page?: number
  pageLabel?: string
  chapterStart?: boolean
  annotationKey?: string
  anchor?: string
  quote?: string
  pdfRange?: { start: number; end: number }
  /** Native note references remain navigable after the original annotation is deleted. */
  position?: { pageIndex: number; rects: [number, number, number, number][] }
  snapshot?: { selector: string; start: number; end: number }
  /** P1-03 视觉证据回跳锚点（原图摘要、旋转角、页尺寸及表内单元格相对框）。 */
  visual?: {
    visualId: string
    imageSha256: string
    attachmentVersion?: number
    rotation?: 0 | 90 | 180 | 270
    pageSize?: [number, number]
    cellBox?: [number, number, number, number]
    label?: string
  }
}

export interface EvidenceTarget extends EvidenceLocation {
  key: string
  id: string
  run?: string
  savedId?: string
  contextQuote?: string
  pdfMatch?: { lastPage: number; start: number }
  review?: Omit<ReviewEvidenceRecord, 'key' | 'attachmentKey'>
}

export const EVIDENCE_LINK_PREFIX = 'https://zotero-evidence.invalid/'
export const DIGEST_EVIDENCE_ID = String.raw`E[1-9]\d{0,5}\.[1-9]\d{0,5}`
const KEY = /^[23456789ABCDEFGHIJKLMNPQRSTUVWXYZ]{8}$/u
const ANNOTATION_ID = `E-[0-9a-f]{12}|${DIGEST_EVIDENCE_ID}`
const ID = new RegExp(`^(?:${ANNOTATION_ID}|N-[23456789ABCDEFGHIJKLMNPQRSTUVWXYZ]{8})$`, 'u')
const LINK = new RegExp(String.raw`\[(${ANNOTATION_ID})\]\((https://zotero-evidence\.invalid/[A-Za-z0-9_-]{1,2400})\)`, 'gu')

export function makeEvidence(key: string, location: EvidenceLocation = {}): EvidenceTarget {
  const random = crypto.getRandomValues(new Uint8Array(6))
  const id = `E-${Array.from(random, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
  const { snapshot, ...position } = location
  const target = { ...position, key, id }
  return snapshot && snapshot.selector.length > 0 && snapshot.selector.length <= 240
    ? { ...target, snapshot }
    : target
}

/** Notes are directly addressable as Zotero items, including child notes. */
export function noteEvidence(key: string, quote?: string, id = `N-${key}`): EvidenceTarget {
  return { id, key, quote: quote?.slice(0, 240) }
}

export function evidenceHref(target: EvidenceTarget): string {
  const bytes = new TextEncoder().encode(JSON.stringify(target))
  const encoded = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))
    .replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '')
  return EVIDENCE_LINK_PREFIX + encoded
}

export function evidenceLink(target: EvidenceTarget): string {
  return `[${target.id}](${evidenceHref(target)})`
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function validRange(value: unknown): value is { start: number; end: number } {
  if (typeof value !== 'object' || value === null) return false
  const { start, end } = value as { start?: unknown; end?: unknown }
  return (start === 0 || positive(start)) && positive(end) && end > start
}

export function evidenceFromHref(href: string): EvidenceTarget | null {
  const encoded = href.slice(EVIDENCE_LINK_PREFIX.length)
  if (!href.startsWith(EVIDENCE_LINK_PREFIX) || !/^[A-Za-z0-9_-]{1,2400}$/u.test(encoded)) return null
  try {
    const decoded = atob(encoded.replace(/-/gu, '+').replace(/_/gu, '/'))
    const value = JSON.parse(new TextDecoder().decode(Uint8Array.from(decoded, (char) => char.charCodeAt(0))))
    if (typeof value?.key !== 'string' || !KEY.test(value.key) || typeof value.id !== 'string' || !ID.test(value.id)) return null
    if (value.id.startsWith('N-') && value.id !== `N-${value.key}`) return null
    const target: EvidenceTarget = { key: value.key, id: value.id }
    if (typeof value.attachmentKey === 'string' && KEY.test(value.attachmentKey)) target.attachmentKey = value.attachmentKey
    if (value.library === '' || (typeof value.library === 'string' && /^group:\d{1,15}$/u.test(value.library))) target.library = value.library
    if (typeof value.annotationKey === 'string' && KEY.test(value.annotationKey)) target.annotationKey = value.annotationKey
    if (positive(value.page)) target.page = value.page
    if (value.chapterStart === true) target.chapterStart = true
    if (typeof value.pageLabel === 'string') target.pageLabel = value.pageLabel.slice(0, 60)
    if (typeof value.anchor === 'string' && /^\d{1,10}$/u.test(value.anchor)) target.anchor = value.anchor
    if (typeof value.quote === 'string') target.quote = value.quote.slice(0, 240)
    if (validRange(value.pdfRange)) target.pdfRange = { start: value.pdfRange.start, end: value.pdfRange.end }
    const snapshot: { selector?: unknown } | undefined = value.snapshot
    if (typeof snapshot?.selector === 'string' && snapshot.selector.length <= 240 && validRange(snapshot)) {
      target.snapshot = { selector: snapshot.selector, start: snapshot.start, end: snapshot.end }
    }
    return target
  } catch {
    return null
  }
}

export function evidenceLine(t: Translate, target: EvidenceTarget, compact = false): string {
  const link = evidenceLink(target)
  const label = target.pageLabel ?? target.page
  const page = label === undefined ? '' : tpl(t(target.chapterStart ? 'evidence.chapterPage' : 'evidence.page'), { page: label })
  return tpl(t(compact ? 'evidence.compact' : 'evidence.cite'), { link, page })
}

export function evidenceIn(text: string): EvidenceTarget[] {
  const targets = new Map<string, EvidenceTarget>()
  for (const match of text.matchAll(LINK)) {
    const target = evidenceFromHref(match[2])
    if (target?.id === match[1]) targets.set(target.id, target)
  }
  return [...targets.values()]
}

/** Display the evidence number while keeping the navigation controls in the history UI. */
export function evidenceDisplayText(text: string): string {
  return text.replace(LINK, '[$1]')
}
