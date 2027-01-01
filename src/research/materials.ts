import type { Entry } from './types.js'
import { paperTitle, proofsOf, type Cell, type Paper, type Proof } from './work.js'
import { normalizeIndexedText } from '../zotero/indexedText.js'

export function usableEvidence(e: Entry) {
  return !!e.paperKey && !e.archived && e.status !== 'rejected' && !!e.quote?.trim() && e.quote.length <= 4000
}

export function materialPapers(papers: Paper[], evidence: Entry[]) {
  const result = new Map(papers.map((p) => [p.key, p]))
  for (const e of evidence) {
    const key = e.paperKey
    if (key && !result.has(key))
      result.set(key, { key, title: paperTitle(e.title) || key, year: '', creators: '' })
  }
  return [...result.values()]
}

export function entryProof(e: Entry): Proof {
  const prefix = e.kind === 'visual' ? '视觉证据' : e.kind === 'ocr' ? 'OCR 证据' : '已保存证据'
  return {
    evidenceId: e.id,
    evidenceRev: e.versionNumber,
    key: e.sourceKey,
    kind: e.kind === 'review' || e.kind === 'selection' ? 'fulltext' : e.kind,
    attachment: e.attachmentKey,
    revision: e.revision,
    quote: e.quote,
    start: e.start,
    end: e.end,
    label: prefix + ' · ' + (e.page ? '第 ' + e.page + ' 页' : '版本 ' + e.versionNumber),
  }
}

// A card's conclusion remains editable. New excerpts supplement its citations
// and require review, even if the original conclusion was already confirmed.
export function attachEvidence(cell: Cell, entries: Entry[]): Cell {
  if (!entries.length) return cell
  const sources = proofsOf(cell)
  for (const e of entries) {
    const q = entryProof(e)
    const index = sources.findIndex(
      (p) =>
        p.evidenceId === e.id ||
        (!p.evidenceId &&
          p.kind === q.kind &&
          p.key === q.key &&
          p.revision === q.revision &&
          p.start === q.start &&
          p.end === q.end &&
          p.quote === q.quote),
    )
    if (index < 0) sources.push(q)
    else sources[index] = q
  }
  const joined = normalizeIndexedText(sources.map((q) => q.quote).join('\n'))
  return {
    ...cell,
    value: cell.value || (joined.length <= 8000 ? joined : normalizeIndexedText(sources[0].quote)),
    state: 'pending',
    reason: undefined,
    proof: sources[0],
    additionalProofs: sources.length > 1 ? sources.slice(1) : undefined,
  }
}
