import { parseFulltextRange } from './fulltextRange'
import { normalizeIndexedText } from '../zotero/indexedText'

/**
 * Clean layout whitespace plus CJK inter-character gaps for text sent to the model.
 * Source offsets, revisions and saved excerpts always keep the untouched index.
 */
export function cleanModelText(text: string): string {
  return normalizeIndexedText(
    text.replace(/\u0000/gu, '').replace(/\r\n?/gu, '\n')
      .replace(/[\t \u00a0]+(?=\n)/gu, '').replace(/\n{4,}/gu, '\n\n\n'),
  )
}

type Range = [number, number]
function ranges(range: string, length: number): Range[] {
  const parsed = parseFulltextRange(range)
  let result: Range[]
  switch (parsed.mode) {
    case 'all': result = [[0, length]]; break
    case 'chars': case 'offsets': result = [[parsed.start, parsed.end]]; break
    case 'segments': result = parsed.offsets; break
    default: throw new Error('Cannot deduplicate an unresolved range')
  }
  if (result.some(([a, b]) => !Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b <= a || b > length)) {
    throw new Error('Invalid material range')
  }
  return result
}

/** Lives for one synchronous host submission batch, never for a conversation or later turn. */
export class CitationContext {
  paper = 0
  reviewInstructions = false
  sourceRules = false
  private covered = new Map<string, { ranges: Range[]; label: string }[]>()
  private count = 0

  select(source: { library?: string; attachmentKey: string; revision: string; range: string; chapters?: unknown[] }, length: number) {
    // Old heading selections retain the existing resolver and its explicit fallback notice.
    if (parseFulltextRange(source.range).mode === 'headings' || length === 0) {
      return { label: `M${++this.count}`, previous: '', range: source.range, changed: false }
    }
    const key = JSON.stringify([source.library ?? '', source.attachmentKey, source.revision])
    const selected = ranges(source.range, length)
    const previous = this.covered.get(key) ?? []
    let remaining = selected
    const labels: string[] = []
    for (const entry of previous) {
      if (!remaining.some(([a, b]) => entry.ranges.some(([c, d]) => a < d && c < b))) continue
      labels.push(entry.label)
      for (const [c, d] of entry.ranges) {
        remaining = remaining.flatMap(([a, b]): Range[] => a >= d || b <= c ? [[a, b]]
          : [...(a < c ? [[a, c] as Range] : []), ...(b > d ? [[d, b] as Range] : [])])
      }
    }
    // Chapter targets carry their own positional metadata. Retain partial overlaps unchanged.
    if (source.chapters?.length && remaining.length) remaining = selected
    const label = `M${++this.count}`
    if (remaining.length) this.covered.set(key, [...previous, { ranges: remaining, label }])
    return { label, previous: labels.join(', '), range: remaining.length
      ? `m:${remaining.map(([a, b]) => `${a}-${b}`).join(',')}` : null,
    changed: JSON.stringify(remaining) !== JSON.stringify(selected) }
  }
}

/** Host serializes references with Promise.all and a shared attempt signal. Collect only that batch. */
export function batchCitations(render: (ref: string, signal: AbortSignal, context: CitationContext) => Promise<string>) {
  type Request = { ref: string; resolve(text: string): void; reject(error: unknown): void }
  const pending = new WeakMap<AbortSignal, Request[]>()
  return (ref: string, signal: AbortSignal): Promise<string> => new Promise((resolve, reject) => {
    const existing = pending.get(signal)
    if (existing) { existing.push({ ref, resolve, reject }); return }
    const batch: Request[] = [{ ref, resolve, reject }]
    pending.set(signal, batch)
    queueMicrotask(() => {
      pending.delete(signal)
      void (async () => {
        const context = new CitationContext()
        const outputs = new Map<Request, string>()
        try {
          // Preserve review evidence first, then remove overlapping plain full-text material.
          for (const request of [...batch].sort((a, b) => Number(b.ref.startsWith('review:')) - Number(a.ref.startsWith('review:')))) {
            signal.throwIfAborted()
            outputs.set(request, await render(request.ref, signal, context))
          }
          signal.throwIfAborted()
          for (const request of batch) request.resolve(outputs.get(request)!)
        } catch (error) { for (const request of batch) request.reject(error) }
      })()
    })
  })
}
