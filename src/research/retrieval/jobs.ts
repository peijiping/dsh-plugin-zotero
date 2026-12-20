import { randomUUID } from 'node:crypto'
import { generate } from '../extract.js'
import { link, page } from '../knowledge.js'
import { invalid, string, type Args, type Store } from '../store.js'
import type { Runtime } from '../tasks.js'
import { collect, type Scope, type Member, type Document } from './sources.js'
import { detail, required, type Ref } from './search.js'
import { Cache } from './store.js'

type Row = { paper: Member; bucket: string; reason?: string; ref?: Ref; warnings?: string[]; chars?: number }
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
}
const active = new Map<string, AbortController>()
export function stopRetrieval() {
  for (const controller of active.values()) controller.abort()
}
function counts(j: Job) {
  const n: Record<string, number> = { yes: 0, no: 0, unclear: 0, missing: 0, pending: 0, indexed: 0 }
  for (const row of j.rows) n[row.bucket]++
  return n
}
function status(j: Job, library: string) {
  const { task, state, operation, question, criterion, scope, provider, model, resultSetId } = j
  const n = counts(j)
  return {
    task,
    state: state === 'running' && !active.has(task) ? 'interrupted' : state,
    operation,
    question,
    criterion,
    provider,
    model,
    scope: scope.label,
    sources: scope.sources,
    total: j.rows.length,
    done: j.rows.length - n.pending,
    counts: n,
    evaluated: n.yes + n.no + n.unclear,
    determined: n.yes + n.no,
    materialsIncomplete: j.rows.filter((row) => row.warnings?.length).length,
    review: operation === 'survey' ? '模型判断，待人工复核。仅原句经过文本核对。' : undefined,
    resultSetId,
    urls: resultSetId
      ? Object.fromEntries(
          Object.keys(n)
            .filter((k) => n[k])
            .map((bucket) => [bucket, link(library, resultSetId, { kind: 'survey', bucket })]),
        )
      : undefined,
    errors: j.rows.filter((r) => r.bucket === 'pending' && r.reason).slice(0, 10),
    maxCalls: operation === 'survey' ? n.pending : 0,
    maxInputCharsPerPaper: 60000,
  }
}
export function subset(c: Cache, a: Args) {
  const j = c.get<Job>('result', a.resultSetId)
  if (j.operation !== 'survey' || !a.bucket) invalid('请选择已发布的统计分组')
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
    s.replace(/[！-～]/gu, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0)).replace(/\s/gu, '')
  const needle = fold(quote)
  if (needle.length < 6) return
  const body = fold(text)
  const start = body.indexOf(needle)
  if (start < 0 || body.indexOf(needle, start + 1) !== -1) return
  const offsets = Array.from(text.matchAll(/\S/g), (m) => m.index!)
  return text.slice(offsets[start], offsets[start + needle.length - 1] + 1)
}

async function processOne(c: Cache, j: Job, paper: Member, r: Runtime): Promise<Row> {
  const m = await collect(c, paper, j.scope.sources, r.signal)
  const warnings = m.warnings
  if (m.choices) warnings.push(m.choices.map((f) => f.title + ' ' + f.key).join(', '))
  if (j.operation === 'index') return { paper, bucket: m.ids.length ? 'indexed' : 'missing', warnings }
  const materials: { source: number; kind: string; text: string }[] = []
  const refs: Ref[] = []
  let chars = 0
  for (const doc of m.ids) {
    const { source, chunks } = c.get<Document>('doc', doc)
    if (source.kind === 'title') continue
    for (const [index, chunk] of chunks.entries()) {
      if (chars + chunk.text.length > 60000) {
        warnings.push('模型输入达到上限，仅检查部分材料')
        break
      }
      materials.push({ source: materials.length + 1, kind: source.kind, text: chunk.text })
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
