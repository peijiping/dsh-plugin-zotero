import type { Entry } from '../../research/types'
import {
  canReuse,
  defaultFields,
  emptyCell,
  type Paper,
  type Work,
  type WorkKind,
  type WorkRow,
  type Suggestion,
  type Cell,
  type View,
} from '../../research/work'
import { researchEvidence, researchWork } from '../api'
import type { EvidenceTarget } from '../evidence'

export const labels = { card: '精读卡片', matrix: '证据矩阵' }
export type Model = { provider: string; model: string }
export type Screen =
  | { page: 'list'; kind: WorkKind; key?: string }
  | {
      page: 'plan'
      kind: WorkKind
      papers: Paper[]
      work?: Work
      cardIds?: Record<string, string>
      upgrade?: Work
      evidence?: Entry[]
      fill?: boolean
      target?: { row: string; col: number }
    }
  | { page: 'add'; papers: Paper[] }
  | {
      page: 'work'
      id: string
      row?: string
      record?: string
      back?: { id: string; row: string; field?: string }
      evidence?: string
      evidenceRev?: number
      paper?: string
      subject?: string
      field?: string
      retry?: boolean
    }
export const message = (err: unknown) => (err instanceof Error ? err.message : String(err))
export const read = (library: string, id: string) =>
  researchWork<{ work: Work; view: View }>(library, { action: 'open', id })
export async function save(w: Work, evidence: Entry[] = []) {
  const row = w.rows.findIndex(r => r.cells.some(c => c.confirmEvidence))
  const col = row < 0 ? -1 : w.rows[row].cells.findIndex(c => c.confirmEvidence)
  const confirm = row < 0 ? undefined : { row, col, auto: w.rows[row].cells[col].confirmEvidence === 'save' }
  const result = await researchWork<Work>(w.library, {
    action: evidence.length ? 'matrix-create-with-evidence' : 'save',
    work: w,
    confirm,
    evidence: evidence.map(({ id, versionNumber }) => ({ id, versionNumber })),
  })
  if (confirm?.auto) document.dispatchEvent(new CustomEvent('dsh-zotero:evidence-change', { detail: w.library }))
  document.dispatchEvent(new CustomEvent('dsh-zotero:research-change', { detail: w.library }))
  return result
}
export function newWork(
  library: string,
  kind: WorkKind,
  name: string,
  fields = defaultFields,
  instruction = '',
): Work {
  return { id: '', rev: 0, library, kind, name, fields, instruction, rows: [], updated: 0 }
}
export function makeRow(w: Work, paper: Paper, subject = '全文'): WorkRow {
  return { id: crypto.randomUUID(), paper, subject, cells: w.fields.map(() => emptyCell()) }
}
export function reuseRows(w: Work, p: Paper, card?: Work) {
  if (
    !card ||
    card.instruction !== w.instruction ||
    p.range === 'metadata' ||
    ((p.range || p.attachment) &&
      card.rows.some(
        (r) =>
          r.paper.range !== p.range || r.paper.attachment !== p.attachment || r.paper.revision !== p.revision,
      ))
  )
    return [makeRow(w, p)]
  return card.rows.map((row) => {
    const next = makeRow(w, row.paper, row.subject)
    next.cells = w.fields.map((f) => {
      const cell = row.cells[card.fields.indexOf(f)]
      return cell && canReuse(cell) ? structuredClone(cell) : emptyCell()
    })
    return next
  })
}
export const fillable = (c: Cell) => c.state === 'missing' && !c.locked
// Never move values across subjects. Only an untouched placeholder may expand into several experiments.
export function mergeSuggestions(w: Work, p: Paper, fields: string[], suggestions: Suggestion[]) {
  const rows = w.rows.filter((r) => r.paper.key === p.key)
  const blank = rows.length === 1 && rows[0].subject === '全文' && rows[0].cells.every(fillable)
  let count = 0
  let matched = false
  for (const [index, suggestion] of suggestions.entries()) {
    let r = blank && !index ? rows[0] : rows.find((r) => r.subject === suggestion.subject)
    if (!r && blank) {
      r = makeRow(w, p, suggestion.subject)
      w.rows.push(r)
    }
    if (!r) continue
    r.subject = suggestion.subject
    r.paper = p
    fields.forEach((name, j) => {
      const col = w.fields.indexOf(name)
      if (col < 0 || !fillable(r.cells[col])) return
      matched = true
      r.cells[col] = suggestion.cells[j]
      if (r.cells[col].proof) count++
    })
  }
  if (!matched) throw new Error('未匹配到可补充的结果，请按实验逐项重提')
  return count
}
export function locate(p: Paper, c: Cell, library: string) {
  const q = c.proof
  if (!q) return
  if ((q.kind === 'visual' || q.kind === 'ocr') && q.evidenceId) {
    void researchEvidence<{ history: Entry[] }>(library, { action: 'detail', id: q.evidenceId })
      .then((detail) => {
        const entry = detail.history[0]
        const visual = entry?.visual
        const regionIdx = visual?.cellFocus?.regionIndex ?? 0
        const region = visual?.anchor.regions[regionIdx] ?? visual?.anchor.regions[0]
        const target: EvidenceTarget = {
          library,
          key: entry?.paperKey ?? p.key,
          id: q.evidenceId!,
          savedId: q.evidenceId,
          attachmentKey: entry?.attachmentKey ?? q.attachment ?? q.key,
          ...(region
            ? {
                page: region.pageNumber,
                pageLabel: region.pageLabel || undefined,
                position: { pageIndex: region.pageNumber - 1, rects: [region.pdfRect] },
                visual: visual
                  ? {
                      visualId: visual.visualId,
                      imageSha256: visual.imageSha256,
                      attachmentVersion: visual.anchor.attachmentVersion,
                      rotation: region.rotation,
                      pageSize: region.pageSize,
                      cellBox: visual.cellFocus?.bbox,
                      label: visual.caption || (q.kind === 'ocr' ? 'OCR 证据' : '视觉证据'),
                    }
                  : undefined,
              }
            : {}),
        }
        document.dispatchEvent(new CustomEvent('dsh-zotero:open-saved', { detail: target }))
      })
      .catch(() => {
        const fallback: EvidenceTarget = {
          library,
          key: p.key,
          id: 'R-' + p.key,
          attachmentKey: q.attachment ?? q.key,
        }
        document.dispatchEvent(new CustomEvent('dsh-zotero:open-saved', { detail: fallback }))
      })
    return
  }
  const target: EvidenceTarget = {
    library,
    key: q.kind === 'note' ? q.key : p.key,
    id: 'R-' + p.key,
    attachmentKey: q.attachment,
  }
  if (q.kind === 'fulltext') {
    target.review = { id: '摘录', revision: q.revision, excerpt: q.quote, start: q.start, end: q.end }
    target.pdfRange = { start: q.start, end: q.end }
    target.contextQuote = q.quote
  } else if (q.kind === 'annotation') target.annotationKey = q.key
  else if (q.kind === 'note') target.quote = q.quote
  document.dispatchEvent(new CustomEvent('dsh-zotero:open-saved', { detail: target }))
}
