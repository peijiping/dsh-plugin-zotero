import { parseWork, saveWork } from './artifacts.js'
import { preview } from './evidence.js'
import { sameSource, staleProof, staleReason } from './linkedEvidence.js'
import { entryProof, usableEvidence } from './materials.js'
import { invalid, type Store } from './store.js'
import type { Snapshot } from './types.js'
import { proofsOf, type Proof, type Work } from './work.js'

/** Only the explicitly confirmed cell may create evidence. Never scan old confirmations for writes. */
export async function confirmEvidence(store: Store, input: Work, rowIndex: number, col: number, auto: boolean) {
  const work = parseWork(input, store.library)
  const row = work.rows[rowIndex]
  const cell = row?.cells[col]
  if (!cell || cell.state !== 'confirmed' || cell.locked) invalid('请先选择可确认的发现')
  const paper = row.paper.key
  const snapshots = new Map<Proof, Snapshot>()
  const proofs = proofsOf(cell)
  const lookup = (q: Proof) => {
    const matches = store.paperEvidence(paper).filter(e => sameSource(e, paper, q))
    const usable = matches.filter(usableEvidence)
    if (usable.length > 1) invalid('已有多条相同摘录，请从长期证据中选择')
    if (matches.length && !usable.length) invalid('相同摘录已归档或驳回，请先复核长期证据')
    return usable[0]
  }
  // Read Zotero before taking the SQLite write lock. Recheck local matches under the lock.
  if (auto) for (const q of proofs) {
    if (q.evidenceId || lookup(q)) continue
    const { matches } = await preview({
      kind: q.kind === 'fulltext' ? 'selection' : q.kind, sourceKey: q.key,
      paperKey: paper, attachmentKey: q.attachment, quote: q.quote,
    }, undefined, undefined, true)
    const hits = matches.filter(e => e.paperKey === paper && e.revision === q.revision &&
      e.start === q.start && e.end === q.end && e.quote === q.quote && e.attachmentKey === q.attachment)
    if (hits.length !== 1) invalid('原文已变化或无法定位，请重新提取或手动关联长期证据')
    snapshots.set(q, hits[0])
  }
  store.db.exec('BEGIN IMMEDIATE')
  try {
    for (const q of proofs) {
      if (q.evidenceId) {
        if (staleProof(store, paper, q)) invalid(staleReason)
        continue
      }
      const existing = lookup(q)
      const snapshot = snapshots.get(q)
      if (!existing && auto && !snapshot) invalid('证据已变化，请重新核对')
      const entry = existing ?? (snapshot && store.write({ reuse: true }, snapshot))
      if (entry) Object.assign(q, entryProof(entry))
    }
    const saved = saveWork(store, work)
    store.db.exec('COMMIT')
    return saved
  } catch (error) {
    store.db.exec('ROLLBACK')
    throw error
  }
}
