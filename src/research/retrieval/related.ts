import { readResearchItem } from '../../zotero/client.js'
import { itemKey } from '../artifacts.js'
import { generate } from '../extract.js'
import { currentView, link, names } from '../knowledge.js'
import { hash, invalid, string, type Args } from '../store.js'
import type { Runtime } from '../tasks.js'
import { detail, required, search, type Ref } from './search.js'
import { kinds, normalize, scope, type Member, type Scope } from './sources.js'
import type { Cache } from './store.js'

export type Relation = 'claim' | 'method' | 'dataset' | 'notes'
export const RELATIONS: readonly Relation[] = ['claim', 'method', 'dataset', 'notes']
export const MAX_RELATED_PAPERS = 20
export const MAX_RELATE_CHARS = 4000

export type DatasetFields = {
  source?: string
  sampleSize?: string
  period?: string
}
export type OverlapStatus = 'likely_overlap' | 'not_overlap' | 'insufficient'

export type RelatedSnippet = {
  citationId: string
  kind: string
  key: string
  attachment?: string
  attachmentTitle?: string
  pageLabel?: string
  date?: string
  quote: string
  before: string
  after: string
  url: string
  markdown: string
  ref: Ref
}

export type RelatedCandidate = {
  paper: Member
  score: number
  snippets: RelatedSnippet[]
  firstUrl: string
  role?: string
  roleSummary?: string
}

export type RelatedRun = {
  runId: string
  relation: Relation
  anchor: { key: string; title: string; abstract: string; claim?: string }
  scopeLabel: string
  sources: string[]
  candidates: RelatedCandidate[]
  totalPapers: number
  scanned: number
  cacheKey?: string
  termGroups?: string[][]
  expandedByAi?: boolean
  rolesAnnotated?: boolean
}

export type RelatedCacheRecord = {
  response: Record<string, unknown>
  runId: string
  lastResultSetId?: string
  updatedAt: number
}

export function relatedCacheKey(
  paperKey: string,
  relation: string,
  claim?: string,
  question?: string,
  scopeKey?: string,
) {
  return 'relcache-' + hash(JSON.stringify([paperKey, relation, claim ?? '', question ?? '', scopeKey ?? '']))
}

export function relatedRunKey(runId: string) {
  return 'related-' + runId
}

export function updateRelatedCacheResult(c: Cache, runId: string, resultSetId: string) {
  const rel = c.find<RelatedRun>('related', relatedRunKey(runId))
  if (!rel?.cacheKey) return
  const cached = c.find<RelatedCacheRecord>('related-cache', rel.cacheKey)
  if (!cached || cached.runId !== runId) return
  c.put('related-cache', { ...cached, lastResultSetId: resultSetId, updatedAt: Date.now() }, rel.cacheKey)
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const cleaned = raw.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '')
    const parsed = JSON.parse(cleaned)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** 1 次轻量模型调用：生成跨语言（中英文）同义检索词组，失败时静默回退到本地分词。 */
async function expandTermsWithLlm(
  r: Runtime,
  anchor: { title: string; abstract: string; claim?: string },
  relation: Relation,
  explicitQuestion?: string,
): Promise<{ termGroups: string[][]; distilledClaim?: string } | null> {
  const provider = r.preferred?.provider
  const model = r.preferred?.model
  if (!r.llm || !provider || !model || !r.llm.listProviders().some((p) => p.id === provider)) return null
  try {
    const output = await generate(
      r.llm,
      { provider, model },
      '你是文献检索词扩展助手。根据当前论文信息与关联维度，输出 4 到 8 组中英文同义检索词，帮助在 Zotero 文库中跨语言召回相关论文。输出严格 JSON：{"termGroups":[["中文词","english term"]],"coreClaim":"若未提供claim则从摘要提炼一句核心结论，否则留空"}。每组 1 到 4 个短词，不要长句，不要解释。',
      {
        relation,
        explicitQuery: explicitQuestion || '',
        title: anchor.title,
        claim: anchor.claim || '',
        abstract: anchor.abstract.slice(0, 1000),
      },
      AbortSignal.any([r.signal, AbortSignal.timeout(25000)]),
    )
    const v = parseJsonObject(output)
    if (!v || !Array.isArray(v.termGroups)) return null
    const groups: string[][] = []
    for (const g of v.termGroups.slice(0, 10)) {
      if (!Array.isArray(g)) continue
      const terms = [...new Set(g.map((x) => (typeof x === 'string' ? normalize(x) : '')).filter((t) => t.length >= 2 && t.length <= 60))].slice(0, 6)
      if (terms.length) groups.push(terms)
    }
    if (!groups.length) return null
    const distilledClaim = typeof v.coreClaim === 'string' && v.coreClaim.trim() ? v.coreClaim.trim().slice(0, 300) : undefined
    return { termGroups: groups, distilledClaim }
  } catch {
    return null
  }
}

/** 1 次打包模型调用：为候选列表标注简短角色与一句话说明（例如原理 / 应用 / 对比 / 调参）。 */
async function annotateRolesWithLlm(
  r: Runtime,
  anchor: { title: string; claim?: string },
  relation: Relation,
  candidates: RelatedCandidate[],
  explicitQuestion?: string,
): Promise<boolean> {
  const provider = r.preferred?.provider
  const model = r.preferred?.model
  if (!candidates.length || !r.llm || !provider || !model || !r.llm.listProviders().some((p) => p.id === provider))
    return false
  const items: { key: string; title: string; snippet: string }[] = []
  let chars = 0
  for (const cand of candidates.slice(0, MAX_RELATED_PAPERS)) {
    const snippet = cand.snippets.map((s) => s.quote).join(' ').slice(0, 220)
    if (chars + cand.paper.title.length + snippet.length > 4200) break
    items.push({ key: cand.paper.key, title: cand.paper.title, snippet })
    chars += cand.paper.title.length + snippet.length
  }
  if (!items.length) return false
  try {
    const output = await generate(
      r.llm,
      { provider, model },
      '你是科研关联阅读导读助手。根据锚点与候选论文的标题和片段，为每篇候选给出一个简短角色标签（2-4个字，如“原理”“应用”“对比”“调参”“数据”“综述”“相关”）和一句 25 字以内的中文说明（说明它与锚点的关系或主要内容）。输出严格 JSON：{"roles":{"<key>":{"role":"原理","summary":"一句话说明"}}}。只输出 JSON。',
      {
        relation,
        focus: explicitQuestion || anchor.claim || anchor.title,
        candidates: items,
      },
      AbortSignal.any([r.signal, AbortSignal.timeout(25000)]),
    )
    const v = parseJsonObject(output)
    const roles = v?.roles && typeof v.roles === 'object' && !Array.isArray(v.roles) ? (v.roles as Record<string, unknown>) : null
    if (!roles) return false
    let updated = false
    for (const cand of candidates) {
      const entry = roles[cand.paper.key]
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const obj = entry as Record<string, unknown>
      const role = typeof obj.role === 'string' ? obj.role.trim().slice(0, 12) : ''
      const summary = typeof obj.summary === 'string' ? obj.summary.trim().slice(0, 80) : ''
      if (role) cand.role = role
      if (summary) cand.roleSummary = summary
      if (role || summary) updated = true
    }
    return updated
  } catch {
    return false
  }
}

const STOP_EN = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'were', 'have', 'been', 'into', 'more', 'than',
  'also', 'between', 'during', 'after', 'before', 'using', 'used', 'based', 'study', 'studies', 'paper',
  'results', 'result', 'method', 'methods', 'model', 'models', 'data', 'analysis', 'approach', 'proposed',
  'showed', 'shows', 'found', 'however', 'while', 'which', 'their', 'these', 'those', 'such', 'other',
  'about', 'over', 'under', 'both', 'each', 'most', 'only', 'very', 'when', 'where', 'what', 'were',
  'does', 'did', 'not', 'can', 'may', 'might', 'could', 'should', 'would', 'will', 'are', 'was', 'has',
  'had', 'its', 'our', 'we', 'they', 'them', 'then', 'there', 'here', 'all', 'any', 'but', 'out', 'per',
])

const STOP_ZH = /^(?:的|了|在|是|和|与|及|对|中|为|将|把|被|由|从|到|或|而|但|等|进行|通过|基于|研究|论文|方法|结果|模型|数据|分析|使用|采用|提出|表明|发现|可以|能够|没有|存在|相关|关于|我们|本文|该|此|其|这|那|一|一个|加入|提高|能力|信息|所有|来自|同一|容易|回顾|纳入|患者)$/u
const STOP_ZH_CHAR = /^[的了在是和与及对中为将把被由从到或而但等本年例当都家时学后前上下内外个只很更最也却便就并把被给向往于以]/u

const zhSegmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' })

/** 从锚点结论/标题/摘要中提取关键词组（客户端面板无对话模型时使用，不调用模型）。 */
export function extractKeywords(text: string, maxGroups = 10): string[][] {
  const cleaned = normalize(text)
  if (!cleaned) return []

  const scores = new Map<string, number>()
  const addTerm = (term: string, weight = 1) => {
    const t = term.trim()
    if (!t || t.length < 2 || STOP_EN.has(t) || STOP_ZH.test(t)) return
    scores.set(t, (scores.get(t) ?? 0) + weight)
  }

  // 英文词/缩写/带连字符术语（如 LoRA, domain-shift, CT）
  for (const raw of cleaned.match(/[a-z][a-z0-9-]{1,}/g) ?? []) {
    if (raw.length === 2 && !/^(?:ct|mr|ai|ml|dl|nn|qa|rf|gb|cv|os|hr|or|rr|ci)$/i.test(raw)) continue
    addTerm(raw, 1.2)
  }

  // 中文词 + 字母+中文组合（如 a医院）
  const rawSegs = [...zhSegmenter.segment(cleaned)].filter((s) => s.isWordLike).map((s) => s.segment)
  for (let i = 0; i < rawSegs.length; i++) {
    const cur = rawSegs[i]
    // 字母 + 中文词（如 "a" + "医院" -> "a医院"）
    if (/^[a-z]$/i.test(cur) && i + 1 < rawSegs.length && /^[\p{Script=Han}]{2,}$/u.test(rawSegs[i + 1])) {
      addTerm(cur + rawSegs[i + 1], 1.5)
      addTerm(rawSegs[i + 1], 1)
      continue
    }
    if (!/^[\p{Script=Han}]+$/u.test(cur)) continue
    // 合并被分词器拆开的单字领域词（如 病+史 -> 病史, 肺+结+节 -> 肺结节, 泛+化 -> 泛化）
    if (cur.length === 1 && !STOP_ZH_CHAR.test(cur)) {
      let merged = cur
      let j = i + 1
      while (j < rawSegs.length && /^[\p{Script=Han}]$/u.test(rawSegs[j]) && !STOP_ZH_CHAR.test(rawSegs[j]) && merged.length < 4) {
        merged += rawSegs[j]
        j++
      }
      if (merged.length >= 2) {
        addTerm(merged, 1.3)
        i = j - 1
        continue
      }
    }
    // 2字词 + 后缀单字（如 准确+率 -> 准确率）
    if (cur.length === 2 && i + 1 < rawSegs.length && /^[率度性化量法型症瘤炎癌]$/u.test(rawSegs[i + 1])) {
      addTerm(cur + rawSegs[i + 1], 1.3)
      i++
      continue
    }
    addTerm(cur, 1)
  }

  const ranked = [...scores.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .map(([t]) => t)
    .slice(0, maxGroups)

  if (!ranked.length) {
    const fallback = cleaned.split(/\s+/).filter((t) => t.length >= 2).slice(0, 4)
    return fallback.length ? [fallback] : []
  }
  return ranked.map((t) => [t])
}

function normField(v: string | undefined) {
  return (v ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s,，。.;；:：()（）\-—–_/]/gu, '')
    .trim()
}

function parseSampleSize(v: string | undefined): number | null {
  if (!v) return null
  const m = v.replace(/[,，\s]/g, '').match(/\d+/)
  return m ? Number(m[0]) : null
}

function parseYearRange(v: string | undefined): [number, number] | null {
  if (!v) return null
  const years = (v.match(/(?:19|20)\d{2}/g) ?? []).map(Number)
  if (!years.length) return null
  return [Math.min(...years), Math.max(...years)]
}

/** 确定性比对两篇论文的数据集字段（来源 + 样本量 + 采集时间），缺项不推断。 */
export function compareDatasetOverlap(anchor?: DatasetFields, candidate?: DatasetFields): OverlapStatus {
  if (!anchor || !candidate) return 'insufficient'
  const srcA = normField(anchor.source)
  const srcB = normField(candidate.source)
  const nA = parseSampleSize(anchor.sampleSize)
  const nB = parseSampleSize(candidate.sampleSize)
  const pA = parseYearRange(anchor.period)
  const pB = parseYearRange(candidate.period)
  if (!srcA || !srcB || nA === null || nB === null || !pA || !pB) return 'insufficient'
  const sourceMatch = srcA === srcB || (srcA.length >= 2 && srcB.length >= 2 && (srcA.includes(srcB) || srcB.includes(srcA)))
  const sampleMatch = nA === nB
  const periodOverlap = pA[0] <= pB[1] && pB[0] <= pA[1]
  return sourceMatch && sampleMatch && periodOverlap ? 'likely_overlap' : 'not_overlap'
}

async function resolveAnchor(a: Args, session: string) {
  let key: string
  if (a.paperKey !== undefined) {
    key = itemKey(string(a.paperKey))
  } else {
    const view = currentView(session, string(a.library ?? ''), 'reader')
    const first = Array.isArray(view.keys) ? view.keys[0] : undefined
    if (!first) invalid('请先在阅读器中打开一篇文献，或明确传入 paperKey 作为关联锚点')
    key = itemKey(string(first))
  }
  let item = await readResearchItem(key)
  // 子附件打开时自动回溯到所属文献主条目，使各附件共享同一锚点与缓存。
  const seen = new Set<string>([item.key])
  while (item.type === 'attachment' && item.parent) {
    if (seen.has(item.parent)) invalid('条目父级关系异常，无法确定关联锚点')
    seen.add(item.parent)
    item = await readResearchItem(item.parent)
  }
  if (!item.type || ['attachment', 'annotation', 'note'].includes(item.type))
    invalid('关联阅读的锚点必须是文献主条目')
  const claim = a.claim !== undefined ? required(a.claim, 1000) : undefined
  return { key: item.key, title: item.title, abstract: item.abstract, claim }
}

const SCOPE_KEYS = [
  'library',
  'wholeLibrary',
  'collection',
  'recursive',
  'tags',
  'savedSearch',
  'paperKeys',
  'attachment',
  'attachments',
  'sources',
  'fromYear',
  'toYear',
  'tagMode',
]

export async function relatedSearch(c: Cache, a: Args, r: Runtime) {
  const relation = (a.relation === undefined ? 'claim' : string(a.relation)) as Relation
  if (!RELATIONS.includes(relation)) invalid('relation 仅支持 claim、method、dataset、notes')
  if (a.mode === 'hybrid') invalid('关联阅读仅使用本地关键词检索，不支持向量服务')

  const anchor = await resolveAnchor(a, r.session)
  const rangeArgs: Args = {}
  for (const k of SCOPE_KEYS) if (a[k] !== undefined) rangeArgs[k] = a[k]

  if (relation === 'notes') {
    rangeArgs.sources = ['note', 'annotationText', 'annotationComment']
  } else if (rangeArgs.sources !== undefined) {
    const requested = names(rangeArgs.sources, 6)
    if (requested.some((k) => !kinds.includes(k))) invalid('材料类型无效')
    rangeArgs.sources = requested
  } else {
    rangeArgs.sources = ['title', 'abstract', 'fulltext']
  }

  const explicit = a.question !== undefined ? string(a.question).trim() : ''
  const useCache = a.useCache === true
  const refresh = a.refresh === true
  const scopeCacheKey = hash(JSON.stringify(rangeArgs))
  const cacheKey = relatedCacheKey(anchor.key, relation, anchor.claim, explicit, scopeCacheKey)

  if (useCache && !refresh && a.termGroups === undefined) {
    const cached = c.find<RelatedCacheRecord>('related-cache', cacheKey)
    if (cached && c.find<RelatedRun>('related', relatedRunKey(cached.runId)) && c.find('run', cached.runId)) {
      const cachedAnchor =
        cached.response.anchor && typeof cached.response.anchor === 'object'
          ? (cached.response.anchor as Record<string, unknown>)
          : { key: anchor.key, title: anchor.title, claim: anchor.claim }
      return {
        ...cached.response,
        anchor: { ...cachedAnchor, abstract: anchor.abstract },
        fromCache: true,
        lastResultSetId: cached.lastResultSetId,
        cachedAt: cached.updatedAt,
      }
    }
  }

  const baseScope = await scope(rangeArgs, r.session, r.signal)
  const members = baseScope.members.filter((m) => m.key !== anchor.key)
  const filteredScope: Scope = {
    ...baseScope,
    label: baseScope.label + '（已排除当前论文）',
    members,
  }
  const scopeId = c.put('scope', filteredScope)

  const questionText =
    a.question !== undefined
      ? required(a.question, 2000)
      : anchor.claim || anchor.title || anchor.abstract.slice(0, 300) || invalid('锚点缺少可用于检索的标题或结论')

  let termGroups = a.termGroups
  let expandedByAi = false
  let distilledClaim: string | undefined
  if (termGroups === undefined && a.expand === true) {
    const expanded = await expandTermsWithLlm(r, anchor, relation, explicit)
    if (expanded) {
      termGroups = expanded.termGroups
      distilledClaim = expanded.distilledClaim
      expandedByAi = true
    }
  }
  if (termGroups === undefined) {
    // 用户明确传入 question（如搜索指定方法 LoRA 或指定数据集 A 医院）时，只按 question 拆词，不混入整篇摘要噪声。
    const seed = explicit || [anchor.claim, anchor.title, anchor.abstract.slice(0, 600)].filter(Boolean).join(' ')
    const auto = extractKeywords(seed, 10)
    if (!auto.length) invalid('无法从锚点提取检索词，请提供 termGroups')
    termGroups = auto
  }
  if (!anchor.claim && distilledClaim) anchor.claim = distilledClaim

  const library = string(a.library ?? '')
  const searchResult = await search(
    c,
    {
      library,
      scopeId,
      question: questionText,
      termGroups,
      intent: relation === 'notes' ? 'allMatches' : 'discover',
      limit: 50,
    },
    r,
  )

  type StoredRun = { hits: (Ref & { score: number })[]; coverage: Args; mode: string }
  const stored = c.get<StoredRun>('run', searchResult.runId)

  const byPaper = new Map<string, { paper: Member; score: number; snippets: RelatedSnippet[] }>()
  stored.hits.forEach((h, idx) => {
    const citationId = String(idx + 1)
    let group = byPaper.get(h.paper.key)
    if (!group) {
      if (byPaper.size >= MAX_RELATED_PAPERS) return
      group = { paper: h.paper, score: h.score, snippets: [] }
      byPaper.set(h.paper.key, group)
    }
    if (group.snippets.length >= 3) return
    const d = detail(c, h)
    const url = link(library, searchResult.runId, { kind: 'passage', citation: citationId })
    group.snippets.push({
      citationId,
      kind: d.kind,
      key: d.key,
      attachment: d.attachment,
      attachmentTitle: d.attachmentTitle,
      pageLabel: d.pageLabel,
      date: d.date,
      quote: d.quote,
      before: d.before,
      after: d.after,
      url,
      markdown: `[查看原文](${url})`,
      ref: { paper: h.paper, doc: h.doc, index: h.index, quote: h.quote },
    })
  })

  const candidates: RelatedCandidate[] = [...byPaper.values()].map((g) => ({
    paper: g.paper,
    score: g.score,
    snippets: g.snippets,
    firstUrl: g.snippets[0]?.url ?? '',
  }))

  let rolesAnnotated = false
  if (a.annotate === true && candidates.length > 0 && relation !== 'notes') {
    rolesAnnotated = await annotateRolesWithLlm(r, anchor, relation, candidates, explicit)
  }

  const relatedRun: RelatedRun = {
    runId: searchResult.runId,
    relation,
    anchor,
    scopeLabel: filteredScope.label,
    sources: filteredScope.sources,
    candidates,
    totalPapers: candidates.length,
    scanned: Number(stored.coverage.scanned ?? 0),
    cacheKey,
    termGroups: termGroups as string[][],
    expandedByAi,
    rolesAnnotated,
  }
  // objects 表主键为 (owner, id)，必须与 search() 写入的 kind='run' 使用不同 id，
  // 否则会覆盖 run 记录，导致后续「打开」时 retrieval-open 查不到引用。
  c.put('related', relatedRun, relatedRunKey(searchResult.runId))

  const response = {
    runId: searchResult.runId,
    scopeId,
    relation,
    anchor: { key: anchor.key, title: anchor.title, abstract: anchor.abstract, claim: anchor.claim },
    range: filteredScope.label,
    sources: filteredScope.sources,
    mode: 'keyword',
    scanned: relatedRun.scanned,
    totalPapers: candidates.length,
    maxJudgePapers: MAX_RELATED_PAPERS,
    maxCharsPerPaper: MAX_RELATE_CHARS,
    termGroups: termGroups as string[][],
    expandedByAi,
    rolesAnnotated,
    fromCache: false,
    cachedAt: Date.now(),
    coverage: stored.coverage,
    citationGuide:
      '每条结论用候选片段的 [查看原文](url) 返回可定位链接。如需模型逐篇判断支持/分歧或比对数据集重叠，请用 zotero_research_plan(operation="relate", runId) 预览并审批。',
    candidates: candidates.map((cand) => ({
      paperKey: cand.paper.key,
      title: cand.paper.title,
      standalone: cand.paper.standalone,
      score: Number(cand.score.toFixed(3)),
      firstUrl: cand.firstUrl,
      role: cand.role,
      roleSummary: cand.roleSummary,
      snippets: cand.snippets.map(({ ref: _ref, before: _before, after: _after, ...s }) => s),
    })),
  }

  if (useCache || refresh) {
    c.put('related-cache', { response, runId: searchResult.runId, updatedAt: Date.now() }, cacheKey)
  }

  return response
}
