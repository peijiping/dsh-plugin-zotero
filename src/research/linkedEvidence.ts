import type { Store } from './store.js'
import type { Entry } from './types.js'
import { entryProof } from './materials.js'
import { proofsOf, type Proof, type WorkRow } from './work.js'

export const staleReason = '长期证据已变更、归档或撤回，请重新关联并核对'

export function sameSource(e: Entry, paper: string, q: Proof) {
  const p = entryProof(e)
  return e.paperKey === paper && p.kind === q.kind && p.key === q.key &&
    p.attachment === q.attachment && p.revision === q.revision &&
    p.start === q.start && p.end === q.end && p.quote === q.quote
}

export function staleProof(store: Store, paper: string, q: Proof) {
  if (!q.evidenceId) return false
  const current = store.get(q.evidenceId)
  if (current.archived || current.status === 'rejected' || !sameSource(current, paper, q)) return true
  if (current.versionNumber === q.evidenceRev) return false
  const original = store.get(q.evidenceId, q.evidenceRev)
  if (original.status === 'rejected' || original.archived) return true
  // The excerpt may have been confirmed after the finding was saved, then returned to pending.
  return current.status === 'pending' && !!store.db.prepare(`SELECT 1 FROM evidence
    WHERE library=? AND id=? AND version>=? AND json_extract(body,'$.status')='confirmed' LIMIT 1`)
    .get(store.library, current.id, original.versionNumber)
}

// Project current validity without modifying historical revisions.
export function reviewCard(store: Store, rows: WorkRow[]) {
  for (const row of rows) for (const cell of row.cells) {
    if (cell.state === 'confirmed' && proofsOf(cell).some(q => staleProof(store, row.paper.key, q))) {
      cell.state = 'pending'
      cell.reason = staleReason
    }
  }
}
