import { semantic } from './semantic.js'
import type { Runtime } from '../tasks.js'
import { link, names, page } from '../knowledge.js'
import { invalid, string, type Args } from '../store.js'
import { normalizeIndexedText } from '../../zotero/indexedText.js'
import { collect, normalize, type Scope, type Member, type Document, type Manifest } from './sources.js'
import type { Cache } from './store.js'

export type Ref = { paper: Member; doc: string; index: number; quote?: string }
type Hit = Ref & { score: number; similarity?: number }
type Run = { hits: Hit[]; coverage: Args; mode: string }
export function required(x: unknown, max = 500) {
  return string(x, max) || invalid('请提供非空参数')
}
function groups(a: Args) {
  const q = required(a.question, 2000)
  const fallback = (q.match(/[a-z0-9]+|[\p{Script=Han}]{2,}/giu) ?? [q]).slice(0, 16).map((t) => t.slice(0, 100))
  // 中文整句不分词，长串几乎不可能字面命中，会静默返回空结果。
  if (a.termGroups === undefined && fallback.some((t) => /[\p{Script=Han}]{7,}/u.test(t)))
    invalid('中文问题请提供 termGroups：按概念拆成 1–12 组中英文同义词，如 [["外部验证","external validation"],["下降","decrease"]]')
  const terms = a.termGroups ?? [fallback]
  if (!Array.isArray(terms) || !terms.length || terms.length > 12) invalid('请提供 1–12 组检索词')
  const out = terms.map((g) =>
    names([...new Set(Array.isArray(g) ? g : [])], 16).map((t) => normalize(required(t, 100))),
  )
  if (a.intent === 'counterexample')
    out.push([
      '下降',
      '未显著',
      '未提高',
      '无显著',
      '降低',
      '更差',
      '不如',
      '劣于',
      '没有提高',
      '未改善',
      '无改善',
      '无明显',
      'decline',
      'worse',
      'no significant',
      'not significant',
      'decreased',
      'failed to',
      'did not',
      'no improvement',
      'no benefit',
      'inferior',
      'underperform',
      'outperformed by',
      'not superior',
    ])
  return out
}
// 把命中片段收窄到含检索词最多的句子，便于高亮定位并减少返回体积。
// 返回原文子串；找不到合适句子时返回 undefined，沿用整段。
export function snippet(text: string, terms: string[][]) {
  if (text.length <= 320) return
  const sentences = Array.from(text.matchAll(/[^。！？；!?\n]+?(?:[。！？；!?\n]|\.(?=\s)|$)/gu), (m) => ({
    start: m.index!,
    text: m[0],
  }))
  let best = -1,
    score = 0
  sentences.forEach((s, i) => {
    const n = normalize(s.text)
    const v = terms.filter((g) => g.some((t) => n.includes(t))).length
    if (v > score) [best, score] = [i, v]
  })
  if (best < 0) return
  let { start, text: quote } = sentences[best]
  if (quote.trim().length < 80 && sentences[best + 1]) quote += sentences[best + 1].text
  quote = quote.slice(0, 400)
  const lead = quote.length - quote.trimStart().length
  quote = quote.trim()
  return quote && text.slice(start + lead).startsWith(quote) ? quote : undefined
}
export function detail(c: Cache, ref: Ref) {
  const { source, chunks } = c.get<Document>('doc', ref.doc)
  const part = chunks[ref.index]
  const quote = ref.quote ?? part.text
  const offset = part.text.indexOf(quote)
  const start = part.start + offset
  const before = ((chunks[ref.index - 1]?.text.slice(-300, -100) ?? '') + part.text.slice(0, offset)).slice(-200)
  const after = (part.text.slice(offset + quote.length) + (chunks[ref.index + 1]?.text.slice(100, 300) ?? '')).slice(0, 200)
  return {
    paperKey: ref.paper.key,
    title: ref.paper.title,
    ...source,
    // 偏移（start/end）仍按原始索引算；回传的文本在出口归一化，定位不受影响。
    quote: normalizeIndexedText(quote),
    start,
    end: start + quote.length,
    before: normalizeIndexedText(before),
    after: normalizeIndexedText(after),
  }
}
function results(c: Cache, library: string, id: string, a: Args) {
  const run = c.get<Run>('run', id)
  const p = page(
    run.hits.map((h, i) => ({ ...h, citationId: String(i + 1) })),
    { ...a, limit: a.limit ?? 12 },
  )
  return {
    ...p,
    runId: id,
    citationGuide:
      '每条结论用命中项的 [查看原文](url) 返回可定位链接，勿用条目链接代替。补读上下文用 zotero_research_read(kind=passage,runId,citationIds)。',
    ...(p.next !== null
      ? {
          nextHint: `继续翻页请调用 zotero_research_search(kind=passage, runId="${id}", offset=${p.next}, limit=${a.limit ?? 12})，不要用 kind=scope 传 scopeId/limit。`,
        }
      : {}),
    coverage: run.coverage,
    mode: run.mode,
    items: p.items.map((h) => {
      const { before, after, ...d } = detail(c, h)
      const url = link(library, id, { kind: 'passage', citation: h.citationId })
      return { ...d, citationId: h.citationId, url, markdown: '[查看原文](' + url + ')' }
    }),
  }
}
export function citation(c: Cache, id: unknown, citation: unknown) {
  const r = c.get<Run>('run', id)
  const key = required(citation)
  if (!/^[1-9]\d*$/.test(key)) invalid('引用编号无效')
  const h = r.hits[Number(key) - 1]
  if (!h) invalid('该引用不属于本次检索')
  return detail(c, h)
}
export async function search(c: Cache, a: Args, r: Runtime) {
  const signal = r.signal
  const library = string(a.library)
  if (a.runId) return results(c, library, string(a.runId), a)
  const s = c.get<Scope>('scope', a.scopeId)
  const selected = a.sources === undefined ? s.sources : names(a.sources, 6)
  if (selected.some((k) => !s.sources.includes(k))) invalid('不能扩大原材料范围')
  const terms = groups(a)
  // Fuzzy clues are for discovery only. Keep exhaustive matching literal.
  const flexible = a.intent === 'discover'
  const variants = terms.map((group) =>
    group.flatMap((term) => {
      if (!flexible || !/^[\p{Script=Han}]{4,12}$/u.test(term)) return []
      const chars = Array.from(term)
      return Array.from(
        { length: chars.length - 3 },
        (_, i) =>
          new RegExp(chars.slice(0, i + 2).join('') + '[\\p{Script=Han}]{1,4}' + chars.slice(i + 2).join(''), 'u'),
      )
    }),
  )
  const clues = flexible
    ? [
        ...new Set(
          Array.from(normalize(required(a.question, 2000)).matchAll(/(?=([\p{Script=Han}]{2}))/gu), (m) => m[1]),
        ),
      ].slice(0, 80)
    : []
  const personalOnly = selected.every((k) => ['note', 'annotationText', 'annotationComment'].includes(k))
  const all = a.intent === 'allMatches' || (personalOnly && a.mode !== 'hybrid')
  if (a.intent === 'allMatches' && a.mode === 'hybrid') invalid('全部匹配请使用关键词检索')
  let engine =
    a.mode === 'hybrid'
      ? await semantic(c, r, required(a.question, 2000), s.label, s.members.length, selected)
      : undefined
  // Reward specific terms that occur in few papers instead of ranking all
  // matching synonyms equally (e.g. a population phrase vs a broad field).
  const frequencies = new Map<string, number>()
  const matchedTerms = new Map<Hit, string[]>()
  const vectors: Hit[] = []
  const hits: Hit[] = []
  const issues: Args[] = []
  let scanned = 0,
    documents = 0
  const kinds: Record<string, number> = {}
  for (const paper of s.members) {
    signal.throwIfAborted()
    let m: Manifest
    try {
      m = await collect(c, paper, selected, signal)
    } catch (e) {
      signal.throwIfAborted()
      issues.push({ key: paper.key, error: e instanceof Error ? e.message : '读取失败' })
      continue
    }
    scanned++
    if (m.warnings.length) issues.push({ key: paper.key, ...m, ids: undefined })
    const local: Hit[] = []
    const related: Hit[] = []
    const pairs = new Map<string, string[]>()
    const annotationFor = new Map<string, string>()
    for (const doc of m.ids) {
      const { source, chunks } = c.get<Document>('doc', doc)
      if (source.kind.startsWith('annotation')) {
        annotationFor.set(doc, source.key)
        pairs.set(source.key, [...(pairs.get(source.key) ?? []), doc])
      }
      documents++
      kinds[source.kind] = (kinds[source.kind] ?? 0) + 1
      if (engine) {
        try {
          const scores = await engine.scores(
            doc,
            chunks.map((v) => v.text),
          )
          scores.forEach((similarity, index) => related.push({ paper, doc, index, score: 0, similarity }))
        } catch {
          signal.throwIfAborted()
          engine = undefined
        }
      }
      chunks.forEach(({ normalized }, index) => {
        const matches = terms.map((g, i) =>
          g.some((t) => normalized.includes(t)) ? 1 : variants[i].some((re) => re.test(normalized)) ? 0.85 : 0,
        )
        if (!(a.intent === 'counterexample' ? matches.slice(0, -1) : matches).some(Boolean)) return
        const score =
          matches.reduce<number>((sum, v) => sum + v, 0) +
          Math.min(0.75, clues.filter((t) => normalized.includes(t)).length * 0.06) +
          (source.kind === 'annotationComment' ? 0.6 : 0) +
          (a.intent === 'counterexample' && matches.at(-1) ? 3 : 0)
        const hit: Hit = { paper, doc, index, score, quote: snippet(chunks[index].text, terms) }
        if (flexible) {
          const words = terms.flatMap((g, i) =>
            matches[i] === 1
              ? g.filter((t) => normalized.includes(t))
              : matches[i]
                ? [variants[i].find((re) => re.test(normalized))!.source]
                : [],
          )
          matchedTerms.set(hit, words)
          if (source.kind === 'abstract') hit.score += 0.3
        }
        local.push(hit)
      })
    }
    if (engine) vectors.push(...related.sort((a, b) => b.similarity! - a.similarity!).slice(0, 3))
    if (flexible) {
      const seen = new Set<string>()
      for (const hit of local) for (const term of matchedTerms.get(hit) ?? []) seen.add(term)
      for (const term of seen) frequencies.set(term, (frequencies.get(term) ?? 0) + 1)
    }
    const matched = new Set(local.map((h) => h.doc))
    for (const match of [...local]) {
      for (const doc of pairs.get(annotationFor.get(match.doc) ?? '') ?? []) {
        if (matched.has(doc)) continue
        matched.add(doc)
        local.push({ paper, doc, index: 0, score: match.score + 0.1 })
      }
    }
    local.sort((x, y) => y.score - x.score)
    if (all) hits.push(...local)
    else hits.push(...local.slice(0, 3))
  }
  signal.throwIfAborted()
  if (flexible)
    for (const hit of hits) {
      const rarity = (matchedTerms.get(hit) ?? []).map((t) =>
        Math.log((scanned + 1) / (1 + (frequencies.get(t) ?? scanned))),
      )
      hit.score += rarity
        .sort((a, b) => b - a)
        .slice(0, 3)
        .reduce((n, x) => n + x * 0.24, 0)
    }
  hits.sort((x, y) => y.score - x.score)
  if (engine) {
    const fused = new Map<string, Hit>()
    for (const list of [hits, vectors.sort((a, b) => b.similarity! - a.similarity!)]) {
      list.slice(0, 50).forEach((h, i) => {
        const key = h.doc + ':' + h.index
        const old = fused.get(key)
        fused.set(key, { ...h, score: (old?.score ?? 0) + 1 / (61 + i) })
      })
    }
    const perPaper = new Map<string, number>()
    hits.length = 0
    for (const h of [...fused.values()].sort((a, b) => b.score - a.score)) {
      const n = perPaper.get(h.paper.key) ?? 0
      if (n < 3) {
        hits.push(h)
        perPaper.set(h.paper.key, n + 1)
      }
    }
  }
  const coverage = {
    embedding: engine ? { model: engine.model, dimension: engine.dimension } : undefined,
    perPaperLimit: all ? null : 3,
    members: s.members.length,
    scanned,
    documents,
    kinds,
    matched: new Set(hits.map((h) => h.paper.key)).size,
    issueCount: issues.length,
    issues: issues.slice(0, 20),
    terms,
    warning:
      '仅检索候选，不能据此推断比例。笔记与评论作者未经核实。' +
      (a.mode === 'hybrid' && !engine ? '语义服务未配置或不可用，使用关键词。' : ''),
  }
  const id = c.put('run', { hits, coverage, mode: engine ? 'hybrid' : 'keyword' })
  return results(c, library, id, a)
}
