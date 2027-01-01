import { randomUUID } from 'node:crypto'
import { generate } from '../extract.js'
import { link, page } from '../knowledge.js'
import { invalid, string, type Args, type Store } from '../store.js'
import { normalizeIndexedText } from '../../zotero/indexedText.js'
import type { Runtime } from '../tasks.js'
import { collect, type Scope, type Member, type Document } from './sources.js'
import { detail, required, type Ref } from './search.js'
import {
  compareDatasetOverlap,
  MAX_RELATE_CHARS,
  MAX_RELATED_PAPERS,
  relatedRunKey,
  updateRelatedCacheResult,
  type DatasetFields,
  type OverlapStatus,
  type RelatedRun,
  type Relation,
} from './related.js'
import { Cache } from './store.js'

type ComparisonFields = { population?: string; sampleSize?: string; detail?: string; result?: string }
type SnippetInput = { source: number; kind: string; text: string; ref: Ref }
type Row = {
  paper: Member
  bucket: string
  reason?: string
  ref?: Ref
  warnings?: string[]
  chars?: number
  dataset?: DatasetFields
  overlap?: OverlapStatus
  comparison?: ComparisonFields
  anchorComparison?: ComparisonFields
}
type Job = {
  task: string
  operation: string
  state: string
  scope: Scope
  question: string
  criterion: string
  provider: string
  model: string
  rows: Row[]
  resultSetId?: string
  created: number
  relation?: Relation
  anchor?: RelatedRun['anchor']
  anchorDataset?: DatasetFields
  anchorComparison?: ComparisonFields
  relatedRunId?: string
  snippetsByPaper?: Record<string, SnippetInput[]>
}
const active = new Map<string, AbortController>()
export function stopRetrieval() {
  for (const controller of active.values()) controller.abort()
}
function counts(j: Job) {
  const n: Record<string, number> =
    j.operation === 'relate'
      ? { support: 0, contradict: 0, same: 0, unclear: 0, missing: 0, pending: 0 }
      : { yes: 0, no: 0, unclear: 0, missing: 0, pending: 0, indexed: 0 }
  for (const row of j.rows) n[row.bucket] = (n[row.bucket] ?? 0) + 1
  return n
}
function status(j: Job, library: string) {
  const { task, state, operation, question, criterion, scope, provider, model, resultSetId } = j
  const n = counts(j)
  const isRelate = operation === 'relate'
  return {
    task,
    state: state === 'running' && !active.has(task) ? 'interrupted' : state,
    operation,
    relation: j.relation,
    anchor: j.anchor,
    anchorDataset: j.anchorDataset,
    anchorComparison: j.anchorComparison,
    question,
    criterion,
    provider,
    model,
    scope: scope.label,
    sources: scope.sources,
    total: j.rows.length,
    done: j.rows.length - n.pending,
    counts: n,
    evaluated: isRelate ? n.support + n.contradict + n.same + n.unclear : n.yes + n.no + n.unclear,
    determined: isRelate ? n.support + n.contradict + n.same : n.yes + n.no,
    materialsIncomplete: j.rows.filter((row) => row.warnings?.length).length,
    review: operation === 'survey' || isRelate ? '模型判断，待人工复核。仅原句经过文本核对。' : undefined,
    resultSetId,
    urls: resultSetId
      ? Object.fromEntries(
          Object.keys(n)
            .filter((k) => n[k])
            .map((bucket) => [bucket, link(library, resultSetId, { kind: 'survey', bucket })]),
        )
      : undefined,
    errors: j.rows.filter((r) => r.bucket === 'pending' && r.reason).slice(0, 10),
    maxCalls: operation === 'survey' || isRelate ? n.pending : 0,
    maxInputCharsPerPaper: isRelate ? MAX_RELATE_CHARS : 60000,
  }
}
export function subset(c: Cache, a: Args) {
  const j = c.get<Job>('result', a.resultSetId)
  if (!['survey', 'relate'].includes(j.operation) || !a.bucket) invalid('请选择已发布的统计分组')
  const members = j.rows.filter((r) => r.bucket === a.bucket).map((r) => r.paper)
  if (!members.length) invalid('分组无成员')
  return { ...j.scope, label: j.resultSetId + ' / ' + string(a.bucket), members }
}
export function rows(c: Cache, a: Args) {
  const j = c.get<Job>('result', a.resultSetId)
  const p = page(
    j.rows.map((r, i) => ({ ...r, index: i })).filter((r) => !a.bucket || r.bucket === a.bucket),
    a,
  )
  return {
    ...status(j, string(a.library)),
    ...p,
    items: p.items.map(({ ref, index, ...r }) => ({
      ...r,
      evidence: ref ? detail(c, ref) : undefined,
      url: ref
        ? link(string(a.library), j.resultSetId!, { kind: 'surveyEvidence', citation: String(index) })
        : undefined,
    })),
  }
}
export function surveyEvidence(c: Cache, id: unknown, index: unknown) {
  const row = c.get<Job>('result', id).rows[Number(index)]
  if (!row?.ref) invalid('此行没有可核验的引文')
  return detail(c, row.ref)
}
// Only tolerate typesetting differences. Return the actual source substring.
export function originalQuote(text: string, quote: string) {
  if (text.includes(quote)) return quote
  const fold = (s: string) =>
    normalizeIndexedText(s).replace(/[！-～]/gu, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0)).replace(/\s/gu, '')
  const needle = fold(quote)
  if (needle.length < 6) return
  const body = fold(text)
  const start = body.indexOf(needle)
  if (start < 0 || body.indexOf(needle, start + 1) !== -1) return
  const offsets = Array.from(text.matchAll(/\S/g), (m) => m.index!)
  return text.slice(offsets[start], offsets[start + needle.length - 1] + 1)
}

function cleanOptional(v: unknown, max = 200): string | undefined {
  if (typeof v !== 'string') return undefined
  const s = v.trim().slice(0, max)
  return s || undefined
}

async function collectAnchorMaterials(c: Cache, anchor: NonNullable<Job['anchor']>, r: Runtime) {
  const m = await collect(c, { key: anchor.key, title: anchor.title }, ['abstract', 'fulltext'], r.signal, {
    singleFulltext: true,
  })
  const materials: { source: number; kind: string; text: string }[] = []
  let chars = 0
  for (const doc of m.ids) {
    const { source, chunks } = c.get<Document>('doc', doc)
    for (const chunk of chunks) {
      if (chars + chunk.text.length > MAX_RELATE_CHARS) break
      materials.push({ source: materials.length + 1, kind: source.kind, text: normalizeIndexedText(chunk.text) })
      chars += chunk.text.length
    }
    if (chars >= MAX_RELATE_CHARS) break
  }
  if (!materials.length && anchor.claim)
    materials.push({ source: 1, kind: 'abstract', text: anchor.claim })
  return materials
}

async function ensureAnchorInfo(c: Cache, j: Job, r: Runtime) {
  if (!j.anchor) return
  if (j.relation === 'dataset') {
    if (j.anchorDataset) return
    const materials = await collectAnchorMaterials(c, j.anchor, r)
    if (!materials.length) return
    const output = await generate(
      r.llm,
      { provider: j.provider, model: j.model },
      '从锚点论文片段中提取数据集信息，输出 JSON {"source":"医院或数据集名(未说明则空)","sampleSize":"样本量(未说明则空)","period":"采集时间如2020-2022(未说明则空)"}。只提取原文明确写出的信息，不得推测。',
      { title: j.anchor.title, claim: j.anchor.claim, materials },
      r.signal,
    )
    try {
      const v = JSON.parse(output.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''))
      j.anchorDataset = {
        source: cleanOptional(v.source, 120),
        sampleSize: cleanOptional(v.sampleSize, 60),
        period: cleanOptional(v.period, 60),
      }
    } catch {
      j.anchorDataset = {}
    }
    return
  }
  if (j.anchorComparison) return
  const materials = await collectAnchorMaterials(c, j.anchor, r)
  if (!materials.length) return
  const output = await generate(
    r.llm,
    { provider: j.provider, model: j.model },
    '从锚点论文片段中提取用于并排对比的关键要素，输出 JSON {"population":"研究对象(未说明则空)","sampleSize":"样本量(未说明则空)","detail":"关键条件如病史来源或方法(未说明则空)","result":"核心研究结果(未说明则空)"}。只提取原文明确写出的信息，不得推测。',
    { title: j.anchor.title, claim: j.anchor.claim, materials },
    r.signal,
  )
  try {
    const v = JSON.parse(output.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''))
    j.anchorComparison = {
      population: cleanOptional(v.population, 120),
      sampleSize: cleanOptional(v.sampleSize, 60),
      detail: cleanOptional(v.detail, 160),
      result: cleanOptional(v.result, 160),
    }
  } catch {
    j.anchorComparison = {}
  }
}

async function processRelate(j: Job, paper: Member, r: Runtime): Promise<Row> {
  const inputs = j.snippetsByPaper?.[paper.key] ?? []
  if (!inputs.length) return { paper, bucket: 'missing', reason: '没有可供判定的命中片段' }
  const materials = inputs.map(({ source, kind, text }) => ({ source, kind, text }))
  const chars = materials.reduce((sum, m) => sum + m.text.length, 0)
  const isDataset = j.relation === 'dataset'
  const prompt = isDataset
    ? '你负责判断候选论文是否与锚点论文使用了相同数据集并提取字段。materials 是候选论文的命中片段，source 是段落编号。输出 JSON {"decision":"same|unclear","reason":"简述","source":1,"quote":"逐字连续原句","dataset":{"source":"医院或数据集名","sampleSize":"样本量","period":"采集时间"}}。quote 必须逐字复制自对应 source 段落。未明确写出的字段留空，不得推测。个人评论和笔记不能作为论文结论。'
    : '你负责判断候选论文与锚点论文结论的关系。materials 是候选论文的命中片段，source 是段落编号。输出 JSON {"decision":"support|contradict|same|unclear","reason":"简述","source":1,"quote":"逐字连续原句","anchorComparison":{"population":"锚点研究对象","sampleSize":"锚点样本量","detail":"锚点关键条件","result":"锚点研究结果"},"comparison":{"population":"候选研究对象","sampleSize":"候选样本量","detail":"候选关键条件","result":"候选研究结果"}}。quote 必须逐字复制自对应 source 段落。support/contradict/same 都必须有原文明确支持，分歧(contradict)必须来自正文(fulltext)。缺少描述、仅引用他人或推测均为 unclear。个人评论和笔记不能作为论文结论。'

  const output = await generate(
    r.llm,
    { provider: j.provider, model: j.model },
    prompt,
    { anchor: j.anchor, candidateTitle: paper.title, criterion: j.criterion, materials },
    r.signal,
  )
  try {
    const v = JSON.parse(output.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''))
    const reason = required(v.reason, 1000)
    if (v.decision === 'unclear') return { paper, bucket: 'unclear', reason, chars }
    const allowed = isDataset ? ['same'] : ['support', 'contradict', 'same']
    const src = inputs[v.source - 1]
    const quote = src && originalQuote(src.text, required(v.quote, 1000))
    if (
      !allowed.includes(v.decision) ||
      !Number.isInteger(v.source) ||
      !quote ||
      ['note', 'annotationComment'].includes(src.kind) ||
      (v.decision === 'contradict' && src.kind !== 'fulltext')
    )
      invalid('依据不足')

    const dataset: DatasetFields | undefined =
      isDataset && v.dataset && typeof v.dataset === 'object'
        ? {
            source: cleanOptional(v.dataset.source, 120),
            sampleSize: cleanOptional(v.dataset.sampleSize, 60),
            period: cleanOptional(v.dataset.period, 60),
          }
        : undefined
    const overlap = isDataset ? compareDatasetOverlap(j.anchorDataset, dataset) : undefined
    const comparison: ComparisonFields | undefined =
      !isDataset && v.comparison && typeof v.comparison === 'object'
        ? {
            population: cleanOptional(v.comparison.population, 120),
            sampleSize: cleanOptional(v.comparison.sampleSize, 60),
            detail: cleanOptional(v.comparison.detail, 160),
            result: cleanOptional(v.comparison.result, 160),
          }
        : undefined
    const anchorComparison: ComparisonFields | undefined =
      !isDataset
        ? (v.anchorComparison && typeof v.anchorComparison === 'object'
            ? {
                population: cleanOptional(v.anchorComparison.population, 120) ?? j.anchorComparison?.population,
                sampleSize: cleanOptional(v.anchorComparison.sampleSize, 60) ?? j.anchorComparison?.sampleSize,
                detail: cleanOptional(v.anchorComparison.detail, 160) ?? j.anchorComparison?.detail,
                result: cleanOptional(v.anchorComparison.result, 160) ?? j.anchorComparison?.result,
              }
            : j.anchorComparison)
        : undefined
    return {
      paper,
      bucket: v.decision,
      reason,
      ref: { ...src.ref, quote },
      chars,
      dataset,
      overlap,
      comparison,
      anchorComparison,
    }
  } catch {
    return { paper, bucket: 'unclear', reason: '判断或原句无法核验，需人工复核', chars }
  }
}

async function processOne(c: Cache, j: Job, paper: Member, r: Runtime): Promise<Row> {
  if (j.operation === 'relate') return processRelate(j, paper, r)
  const m = await collect(c, paper, j.scope.sources, r.signal, { singleFulltext: true })
  const warnings = m.warnings
  if (j.operation === 'index') return { paper, bucket: m.ids.length ? 'indexed' : 'missing', warnings }
  const materials: { source: number; kind: string; text: string }[] = []
  const refs: Ref[] = []
  let chars = 0
  docs: for (const doc of m.ids) {
    const { source, chunks } = c.get<Document>('doc', doc)
    if (source.kind === 'title') continue
    for (const [index, chunk] of chunks.entries()) {
      if (chars + chunk.text.length > 60000) {
        warnings.push('模型输入达到上限，仅检查部分材料')
        break docs
      }
      materials.push({ source: materials.length + 1, kind: source.kind, text: normalizeIndexedText(chunk.text) })
      refs.push({ doc, paper, index })
      chars += chunk.text.length
    }
  }
  if (!chars) return { paper, bucket: 'missing', warnings, reason: '没有可供判定的材料' }
  const output = await generate(
    r.llm,
    { provider: j.provider, model: j.model },
    '你负责一个批次中的一篇论文。Host 已将整批拆开，materials 是同一篇目标文献的分段，source 是段落编号。仅判断这篇是否满足 criterion，绝不能因缺少其他论文而判 unclear。其他论文和汇总由 Host 单独处理。输出 JSON {"decision":"yes|no|unclear","reason":"简述","source":1,"quote":"逐字连续原句"}。source 必须复制原文所在材料的 source 数字。quote 请复制一段短的连续原文，不得更改标点或省略中间的字。肯定和否定都必须有原文明确支持。缺少描述、仅引用他人、冲突、推测均为 unclear。个人评论和笔记不能作为论文结论。',
    { targetTitle: paper.title, criterion: j.criterion, materials },
    r.signal,
  )
  try {
    const v = JSON.parse(output.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''))
    const reason = required(v.reason, 1000)
    if (v.decision === 'unclear') return { paper, bucket: 'unclear', reason, warnings, chars }
    const source = materials[v.source - 1]
    const quote = source && originalQuote(source.text, required(v.quote, 1000))
    if (
      !['yes', 'no'].includes(v.decision) ||
      !Number.isInteger(v.source) ||
      !quote ||
      ['note', 'annotationComment'].includes(source.kind) ||
      (v.decision === 'no' && (warnings.length || source.kind !== 'fulltext'))
    )
      invalid('依据不足')
    return { paper, bucket: v.decision, reason, ref: { ...refs[v.source - 1], quote }, warnings, chars }
  } catch {
    return { paper, bucket: 'unclear', reason: '判断或原句无法核验，需人工复核', warnings, chars }
  }
}
async function execute(c: Cache, j: Job, r: Runtime) {
  try {
    if (j.operation === 'relate') {
      await ensureAnchorInfo(c, j, r)
      c.put('job', j, j.task)
    }
    for (const [i, row] of j.rows.entries()) {
      if (row.bucket !== 'pending') continue
      if (r.signal.aborted) break
      try {
        const next = await processOne(c, j, row.paper, {
          ...r,
          signal: AbortSignal.any([r.signal, AbortSignal.timeout(120000)]),
        })
        if (r.signal.aborted) break
        j.rows[i] = next
      } catch (e) {
        row.reason = e instanceof Error ? e.message : '处理失败'
      }
      c.put('job', j, j.task)
    }
  } finally {
    j.state = r.signal.aborted ? 'cancelled' : counts(j).pending ? 'partial' : 'completed'
    j.resultSetId = randomUUID()
    c.db.exec('BEGIN IMMEDIATE')
    try {
      c.put('result', j, j.resultSetId)
      c.put('job', j, j.task)
      if (j.operation === 'relate' && j.relatedRunId) {
        updateRelatedCacheResult(c, j.relatedRunId, j.resultSetId)
      }
      c.db.exec('COMMIT')
    } catch (e) {
      c.db.exec('ROLLBACK')
      throw e
    }
  }
}
export async function job(store: Store, c: Cache, action: string, a: Args, r: Runtime) {
  const library = store.library
  if (action === 'plan') {
    if (a.operation === 'relate') {
      const rel = c.get<RelatedRun>('related', relatedRunKey(string(a.runId)))
      const candidates = rel.candidates.filter((cand) => !cand.paper.standalone).slice(0, MAX_RELATED_PAPERS)
      if (!candidates.length) invalid('没有可判定的候选文献')
      if (!r.llm || !(a.provider ?? r.preferred?.provider) || !(a.model ?? r.preferred?.model))
        invalid('请选择可用的 DSH 分析模型，仍可使用本地关键词关联召回')
      const provider = required(a.provider ?? r.preferred?.provider ?? '')
      const model = required(a.model ?? r.preferred?.model ?? '')
      if (!r.llm?.listProviders().some((p) => p.id === provider)) invalid('没有可用模型，仍可使用本地召回结果')
      const snippetsByPaper: Record<string, SnippetInput[]> = {}
      for (const cand of candidates) {
        const list: SnippetInput[] = []
        const seenChunk = new Set<string>()
        let chars = 0
        for (const s of cand.snippets) {
          const chunkId = `${s.ref.doc}:${s.ref.index}`
          if (seenChunk.has(chunkId)) continue
          seenChunk.add(chunkId)
          const doc = c.find<Document>('doc', s.ref.doc)
          const text = doc?.chunks[s.ref.index]?.text ?? s.quote
          if (!text || chars + text.length > MAX_RELATE_CHARS) continue
          list.push({ source: list.length + 1, kind: s.kind, text, ref: s.ref })
          chars += text.length
        }
        snippetsByPaper[cand.paper.key] = list
      }
      const question =
        a.question !== undefined
          ? required(a.question, 2000)
          : rel.anchor.claim || `与《${rel.anchor.title}》的关联关系`
      const criterion =
        a.criterion !== undefined
          ? required(a.criterion, 2000)
          : rel.relation === 'dataset'
            ? `判断是否与《${rel.anchor.title}》使用相同数据集，并提取数据来源、样本量和采集时间`
            : `判断候选论文相对锚点结论（${rel.anchor.claim || rel.anchor.title}）是支持(support)、存在分歧(contradict)还是相同方法/数据(same)`
      const j: Job = {
        task: 'retrieval-' + randomUUID(),
        operation: 'relate',
        state: 'planned',
        scope: { label: rel.scopeLabel, sources: rel.sources, members: candidates.map((x) => x.paper) },
        question,
        criterion,
        provider,
        model,
        rows: candidates.map((cand) => ({ paper: cand.paper, bucket: 'pending' })),
        created: Date.now(),
        relation: rel.relation,
        anchor: rel.anchor,
        relatedRunId: rel.runId,
        snippetsByPaper,
      }
      c.put('job', j, j.task)
      return status(j, library)
    }
    const scope = c.get<Scope>('scope', a.scopeId)
    const survey = a.operation === 'survey'
    const members = scope.members.filter((p) => !survey || !p.standalone)
    if (!members.length) invalid('没有可处理的文献')
    if (survey && (!r.llm || !(a.provider ?? r.preferred?.provider) || !(a.model ?? r.preferred?.model)))
      invalid('请选择可用的 DSH 分析模型，仍可用关键词检索')
    const provider = survey ? required(a.provider ?? r.preferred?.provider ?? '') : ''
    const model = survey ? required(a.model ?? r.preferred?.model ?? '') : ''
    if (survey && !r.llm?.listProviders().some((p) => p.id === provider)) invalid('没有可用模型，仍可检索原文')
    const j: Job = {
      task: 'retrieval-' + randomUUID(),
      operation: string(a.operation),
      state: 'planned',
      scope,
      question: survey ? required(a.question, 2000) : '',
      criterion: survey ? required(a.criterion, 2000) : '',
      provider,
      model,
      rows: members.map((paper) => ({ paper, bucket: 'pending' })),
      created: Date.now(),
    }
    c.put('job', j, j.task)
    return status(j, library)
  }
  const j = c.get<Job>('job', a.task)
  if (action === 'task' && a.command === 'cancel') active.get(j.task)?.abort()
  if (active.has(j.task) || (action === 'task' && a.command !== 'retry') || (action === 'run' && j.state !== 'planned'))
    return status(j, library)
  if (action === 'task' && !['partial', 'cancelled', 'running'].includes(j.state)) invalid('没有可恢复任务')
  if (Date.now() - j.created > 86400000) invalid('计划已过期，请重新预览')
  const controller = new AbortController()
  active.set(j.task, controller)
  let started = false
  try {
    const n = counts(j).pending
    await r.approve(
      `${j.scope.label}（${library || '个人库'}），处理 ${n} 篇，材料 ${j.scope.sources.join(', ')}。详见当前范围。` +
        (j.operation === 'index'
          ? '仅建立本地索引。'
          : j.operation === 'relate'
            ? `关联判定将仅发送第一层命中片段给 ${j.provider}/${j.model}，至多 ${n} 次，每篇至多 ${MAX_RELATE_CHARS} 字（不发送全文）。锚点：${j.anchor?.title ?? ''}。判定标准：${j.criterion}`
            : `将逐篇发送给 ${j.provider}/${j.model}，至多 ${n} 次，每篇至多 60000 字。问题：${j.question}。判定标准：${j.criterion}`),
    )
    r.signal.throwIfAborted()
    controller.signal.throwIfAborted()
    // Keep previous result snapshots accessible only by their original IDs.
    delete j.resultSetId
    j.state = 'running'
    c.put('job', j, j.task)
    const worker = new Cache(store, r.session)
    const pending = execute(worker, j, { ...r, signal: controller.signal })
      .catch((e) => console.warn('检索任务保存失败', e))
      .finally(() => {
        worker.db.close()
        active.delete(j.task)
      })
    started = true
    await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 1200).unref())])
    return status(j, library)
  } finally {
    if (!started) active.delete(j.task)
  }
}
