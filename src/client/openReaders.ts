import type { EvidenceTarget } from './evidence'

// Resource tabs stay mounted when hidden. The same PDF can be opened by
// its own attachment address or inside the parent item's reader.
type Reader = { library: string; key: string; attachmentKey?: string }
const readers = new Set<Reader>()

export function registerReader(reader: Reader) {
  readers.add(reader)
  return () => { readers.delete(reader) }
}

export function targetForOpenReader(target: EvidenceTarget): EvidenceTarget {
  if (!target.attachmentKey || target.library === undefined) return target
  const matches = [...readers].filter(r => r.library === target.library)
  const reader = matches.find(r => r.key === target.attachmentKey)
    ?? matches.find(r => r.attachmentKey === target.attachmentKey)
  return reader ? { ...target, key: reader.key } : target
}
