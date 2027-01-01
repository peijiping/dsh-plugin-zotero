import { editLabels } from './editLabels.js'
import { executeEdit, prepareEdit, editSummary, validateEditArgs } from './editTasks.js'
import { mappedRows } from './workEdits.js'
import { templates } from './preferences.js'
import { normalizeResearchAccess } from './access.js'
import { randomUUID } from 'node:crypto'
import { getSettings } from '../zotero/config.js'
import { normalizeIndexedText } from '../zotero/indexedText.js'
import type { LlmLike } from '../host/translate.js'
import { openStore, invalid, string, type Args, type Store } from './store.js'
import { fieldsOf, itemKey, loadWork, saveWork, workList } from './artifacts.js'
import { evidenceAction } from './evidence.js'
import { comparisonAction, syncToCard } from './comparison.js'
import { extract, listModels } from './extract.js'
import { attachEvidence, usableEvidence } from './materials.js'
import { decision, modes, type MatrixRule } from './matrix.js'
import { currentView, link, names, numberOf, page, report, resolvePapers, selected } from './knowledge.js'
import {
  builtins,
  cardFor,
  cardsByPaper,
  canReuse,
  defaultFields,
  emptyCell,
  proofsOf,
  replaceValue,
  summaries,
  type Cell,
  type Paper,
  type Plan,
  type Suggestion,
  type Work,
  type WorkRow,
} from './work.js'
import type { Entry, Preview } from './types.js'

export const operations = [
  ...Object.keys(editLabels),
  'card',
  'matrix',
  'append',
  'fill',
  'reextract',
  'verify',
  'evidence',
  'tags',
  'archive',
  'restore',
  'rename',
  'syncToCard',
  'syncFromCard',
  'compare',
  'note',
]
export type Runtime = {
  readBackup?(filename:string): Promise<string>
  session: string
  signal: AbortSignal
  llm?: LlmLike
  preferred?: { provider: string; model: string }
  approve(description: string): Promise<void>
}
type Job = {
  paper: Paper
  row?: string
  subject?: string
  fields: string[]
  token?: string
  coverage?: string
  chars?: number
  error?: string
  done?: boolean
  result?: Args
}
type Candidate = {
  id: string
  row: string
  field: string
  old: Cell
  next: Cell
  job: number
  applied?: boolean
}
export type Task = {
  id: string
  operation: string
  created: number
  state: string
  input: Args
  work?: Work
  version?: { id: string; rev: number }
  model?: Runtime['preferred']
  plan: Plan
  instruction: string
  jobs: Job[]
  skipped: string[]
  candidates: Candidate[]
  evidence: { id: string; rev: number }[]
  cards: { id: string; rev: number }[]
  preview: Args
  result?: Args
  error?: string
}
const running = new Map<string, AbortController>()
const revisionOps = new Set([
  ...Object.keys(editLabels),
  'reextract',
  'tags',
  'archive',
  'restore',
  'rename',
  'syncToCard',
  'syncFromCard',
  'compare',
])
function access(t: Task) {
  const level = normalizeResearchAccess(getSettings().researchAccess)
  if (t.operation === 'note' || t.operation === 'verify') return
  if (level !== 'review')
    invalid('请在 Zotero 插件设置中将「AI 知识库操作权限」切换为「读写」。未改动成果。')
}
function schema(s: Store) {
  s.db.exec(`CREATE TABLE IF NOT EXISTS research_task(
    library TEXT, session TEXT, id TEXT, updated INTEGER NOT NULL, body TEXT NOT NULL CHECK(json_valid(body)),
    PRIMARY KEY(library,session,id))`)
}
function persist(s: Store, session: string, t: Task) {
  // Only unfinished edits need a draft. Completed work and unmodified inputs already have immutable revisions.
  const w = t.work
  const draft = (Object.hasOwn(editLabels,t.operation) || ['fill', 'append'].includes(t.operation)) && ['planned', 'running'].includes(t.state)
  const stored = w?.rev && !draft ? { ...t, work: undefined, version: { id: w.id, rev: w.rev } } : t
  s.db
    .prepare('INSERT OR REPLACE INTO research_task VALUES(?,?,?,?,?)')
    .run(s.library, session, t.id, Date.now(), JSON.stringify(stored))
}
export function panelTask(s: Store, a: Args, signal: AbortSignal, llm?: LlmLike) {
  // The panel supplies only persisted identifiers. The model tools have no access to this dispatch.
  const session = string(a.session)
  const r: Runtime = { session, signal, llm, approve: async () => {} }
  if (a.action === 'task-accept')
    return researchTask(s, 'apply', { task: a.task, candidates: a.candidates }, r)
  const command = a.action === 'task-stop' ? 'cancel' : a.action === 'task-resume' ? 'retry' : 'status'
  return researchTask(s, 'task', { task: a.task, offset: a.offset, command }, r)
}
export function taskFeed(s: Store, session: string) {
  schema(s)
  return s.db
    .prepare(
      `SELECT id, updated,json_extract(body,'$.operation') AS operation,json_extract(body,'$.state') AS state,
    json_extract(body,'$.result') AS result,json_extract(body,'$.error') AS error,
    json_array_length(body,'$.jobs') AS total,
    (SELECT count(*) FROM json_each(research_task.body,'$.jobs') WHERE json_extract(value,'$.done')=1) AS done
    FROM research_task WHERE library=? AND session=? AND json_extract(body,'$.state')<>'planned' ORDER BY updated DESC LIMIT 10`,
    )
    .all(s.library, session)
    .map((v) => ({
      ...v,
      state: v.state === 'running' && !running.has(String(v.id)) ? 'interrupted' : v.state,
      result: v.result ? JSON.parse(String(v.result)) : undefined,
    }))
}
function read(s: Store, session: string, id: unknown): Task {
  const row = s.db
    .prepare('SELECT body FROM research_task WHERE library=? AND session=? AND id=?')
    .get(s.library, session, string(id))
  if (!row) invalid('当前会话或文库找不到任务')
  const task: Task = JSON.parse(String(row.body))
  if (task.version && !task.work) task.work = loadWork(s, task.version.id, task.version.rev)
  if (task.state === 'running' && !running.has(task.id)) task.state = 'interrupted'
  return task
}
function message(e: unknown) {
  return e instanceof Error ? e.message : String(e)
}
function short(c: Cell) {
  return { value: c.value, state: c.state, reason: c.reason, warning: c.warning, proof: c.proof }
}
function status(t: Task, a: Args = {}) {
  const jobs = t.jobs.map(({ paper, fields, subject, row, done, error, coverage, chars, result }) => ({
    paper,
    fields,
    subject,
    row,
    done,
    error,
    coverage,
    chars,
    result,
  }))
  return {
    task: t.id,
    operation: t.operation,
    state: t.state,
    access: normalizeResearchAccess(getSettings().researchAccess),
    model: t.model,
    materials: t.plan,
    instruction: t.instruction,
    preview: t.preview,
    skipped: t.skipped,
    done: jobs.filter((j) => j.done).length,
    failed: jobs.filter((j) => j.error).length,
    calls: t.jobs.filter((j) => j.token).length,
    jobs: page(jobs, a),
    error: t.error,
    result: t.result,
    candidates: page(
      t.candidates.map(({ id, row, field, old, next, applied, job }) => ({
        id,
        row,
        field,
        paper: t.jobs[job].paper,
        subject: t.jobs[job].subject,
        old: short(old),
        next: short(next),
        applied,
      })),
      a,
    ),
  }
}
function row(paper: Paper, fields: string[], subject = '全文'): WorkRow {
  return { id: randomUUID(), paper, subject, cells: fields.map(() => emptyCell()) }
}
function evidenceRefs(s: Store, t: Task) {
  return t.evidence.map((ref) => {
    const e = s.get(ref.id)
    if (e.versionNumber !== ref.rev) invalid('证据已更新，请重新制定计划')
    return e
  })
}
function checkSources(s: Store, t: Task) {
  evidenceRefs(s, t)
  const latest = s.db.prepare('SELECT max(rev) AS rev FROM artifact WHERE library=? AND id=?')
  for (const card of t.cards)
    if (latest.get(s.library, card.id)?.rev !== card.rev) invalid('来源卡片或原矩阵已变化，请重新制定计划')
  if (t.work?.rev && latest.get(s.library, t.work.id)?.rev !== t.work.rev)
    invalid('成果版本已变化，请重新制定计划')
}
function base(s: Store, a: Args) {
  const w = loadWork(s, string(a.id))
  if (w.rev !== numberOf(a.rev, 1)) invalid('成果已变化，请读取最新版后再计划')
  if (w.archived && a.operation !== 'restore' && a.operation !== 'note') invalid('请先恢复归档成果')
  if (
    w.kind === 'matrix' &&
    !w.rule &&
    !['note', 'archive', 'restore', 'rename'].includes(String(a.operation))
  )
    invalid('旧矩阵请先在面板另存新版')
  return w
}
function validateEvidence(s: Store, c: Cell) {
  for (const p of proofsOf(c))
    if (p.evidenceId) {
      const e = s.get(p.evidenceId)
      if (!usableEvidence(e) || e.versionNumber !== p.evidenceRev) invalid('来源证据已变化或撤回，请先核对')
    }
}
function newWork(s: Store, t: Task): Work {
  const a = t.input,
    card = t.operation === 'card'
  const fields = fieldsOf(a.fields ?? (card ? defaultFields : ['研究对象', '方法', '主要发现', '局限']))
  const name = card ? '精读卡片' : string(a.name, 4000)
  let rule: MatrixRule | undefined
  if (!card) {
    const mode = string(a.mode ?? 'theme') as MatrixRule['mode']
    if (!name || !Object.hasOwn(modes, mode) || (mode === 'pair' && fields.length !== 2))
      invalid('请指定研究问题及合法的比较方式，配对矩阵需要两列')
    rule = {
      mode,
      criteria: string(a.criteria ?? '同一主题，保留研究条件与差异', 2000),
      unit: string(a.unit ?? '研究情境', 100),
    }
    if (!rule.unit || !rule.criteria) invalid('请说明比较条件和分析单位')
    t.instruction = [
      name,
      rule.criteria,
      '分析单位 ' + rule.unit,
      mode === 'pair' ? '同条件配对值同一行，保留分子/分母或百分比(n=样本量)。' : '',
      t.instruction,
    ]
      .join(' ')
      .trim()
  }
  return {
    library: s.library,
    id: '',
    rev: 0,
    kind: card ? 'card' : 'matrix',
    template: card && a.template ? { id: string(a.templateId, 4096), name: string(a.template, 4000) } : undefined,
    name,
    fields,
    instruction: string(t.instruction, 4000),
    rows: [],
    rule,
    updated: 0,
  }
}
async function addPapers(s: Store, t: Task, r: Runtime) {
  const a = t.input,
    w = t.work!,
    card = w.kind === 'card'
  if (t.operation === 'append' && card) invalid('只能向矩阵追加文献')
  const evidence = evidenceRefs(s, t)
  if (card && evidence.length) invalid('请按文献创建卡片，已保存证据可直接用于建矩阵')
  const scope =
    a.paperKeys ||
    a.current ||
    a.collection ||
    a.tags ||
    string(a.query ?? '') ||
    a.savedSearch ||
    a.allPapers === true
  if (!scope && !evidence.length) invalid('请指定文献范围')
  const { papers, unknownYear } = scope
    ? await resolvePapers(a, r.session, r.signal)
    : { papers: [], unknownYear: 0 }
  const explicit = new Set(papers.map((p) => p.key))
  for (const e of evidence) {
    if (!usableEvidence(e)) invalid('证据不可用于建表，请重新核对')
    if (!papers.some((p) => p.key === e.paperKey))
      papers.push({ key: e.paperKey!, title: e.title, year: '', creators: '' })
  }
  if (!papers.length || papers.length > 1000) invalid('请缩小或重新选择范围，每次 1–1000 篇')
  const existing = new Set(w.rows.map((v) => v.paper.key))
  const cards = cardsByPaper(workList(s))
  const mapped: Args[] = []
  for (const p of papers) {
    const source = cardFor(cards.get(p.key) ?? [], p.key)
    if (existing.has(p.key) || (card && source)) {
      t.skipped.push(p.title + ' · 已存在 ' + (source && card ? source.id : w.id))
      continue
    }
    if (card) {
      t.jobs.push({ paper: p, fields: w.fields })
      continue
    }
    const reuse =
      source && explicit.has(p.key) && a.reuse !== false && !a.range && !a.attachment && !p.attachment
    const src = reuse ? loadWork(s, source.id) : undefined
    if (src) t.cards.push({ id: src.id, rev: src.rev })
    const matches = evidence.filter((e) => e.paperKey === p.key)
    if (matches.length && src && src.rows.length > 1)
      invalid('证据对应多个实验，请指定单独证据建表或先在面板映射')
    for (const previous of src?.rows ?? [undefined]) {
      const dest = row(p, w.fields, previous?.subject)
      w.rows.push(dest)
      dest.decision = decision(dest)
      for (const [j, field] of w.fields.entries()) {
        const c = previous?.cells[src!.fields.indexOf(field)]
        if (
          src &&
          previous &&
          c &&
          canReuse(c) &&
          !c.locked &&
          proofsOf(c).every((p) =>
            p.kind === 'note'
              ? t.plan.notes
              : p.kind === 'annotation'
                ? t.plan.annotations
                : !a.source || a.source === 'none' || a.source === 'auto' || a.source === p.kind,
          )
        ) {
          validateEvidence(s, c)
          for (const q of proofsOf(c))
            if (q.evidenceId && !t.evidence.some((e) => e.id === q.evidenceId))
              t.evidence.push({ id: q.evidenceId, rev: q.evidenceRev! })
          dest.cells[j] = { ...c, state: 'pending', history: undefined }
          dest.decision.links[j] = { card: src.id, rev: src.rev, row: previous.id, field }
          mapped.push({ key: p.key, field, card: src.id, subject: previous.subject })
        }
      }
      if (matches.length) {
        const j = w.fields.indexOf(string(a.evidenceField ?? '主要发现'))
        if (j < 0) invalid('请指定证据映射的目标列 evidenceField')
        dest.cells[j] = attachEvidence(dest.cells[j], matches)
        mapped.push({ key: p.key, field: w.fields[j], evidence: matches.map((e) => e.id) })
      }
      const fields = w.fields.filter((_, j) => dest.cells[j].state === 'missing')
      if (fields.length && explicit.has(p.key) && t.plan.source !== 'none')
        t.jobs.push({
          paper: p,
          row: dest.id,
          subject: previous?.subject ?? (matches.length ? '全文' : undefined),
          fields,
        })
    }
  }
  if (w.rows.length > 1000) invalid('矩阵超过 1000 行')
  t.preview = {
    ...t.preview,
    paperCount: papers.length,
    unknownYear,
    mapped,
    rows: w.rows.length,
    keys: papers.map((p) => p.key),
  }
}
function planExisting(s: Store, t: Task) {
  const a = t.input,
    w = t.work!,
    op = t.operation
  const { rows, fields } = selected(w, a)
  if (op === 'archive' || op === 'restore' || op === 'rename') {
    t.preview.impact = {
      records: w.rule ? report(s, w).records.length : 0,
      linked:
        w.kind === 'card'
          ? workList(s)
              .filter((x) => x.rule && !x.archived && x.papers.some((p) => p.key === w.rows[0].paper.key))
              .filter((x) =>
                loadWork(s, x.id).rows.some((v) => v.decision?.links.some((l) => l?.card === w.id)),
              )
              .map((x) => x.name)
          : [],
    }
  }
  if (op === 'reextract' && w.rule)
    t.preview.affectedRecords = report(s, w)
      .records.filter((x) => x.rows.some((id) => rows.some((v) => v.id === id)))
      .map((x) => x.id)
  if (op === 'rename') {
    const name = string(a.name, 4000)
    if (!name) invalid('名称不能为空')
    t.preview.newName = name
    return
  }
  if (op === 'archive' || op === 'restore') return
  if (op === 'note') {
    t.preview.draft = [
      w.name,
      ...rows.map((v) =>
        [
          v.paper.title + ' · ' + v.subject,
          ...fields.map((f) => {
            const c = v.cells[w.fields.indexOf(f)]
            return (
              f +
              '（' +
              c.state +
              '） ' +
              (c.value || c.reason) +
              ' ' +
              proofsOf(c)
                .map((p) => p.label + '「' + normalizeIndexedText(p.quote) + '」')
                .join(' ')
            )
          }),
        ].join('\n'),
      ),
    ].join('\n\n')
    return
  }
  if (op === 'compare') {
    if (!w.rule || fields.length !== w.fields.length) invalid('请选择完整的已核矩阵行')
    const data = comparisonAction(s, {
      id: w.id,
      rev: w.rev,
      action: 'comparison-preview',
      rows: rows.map((v) => v.id),
      note: a.note,
    })
    t.preview.comparison = data
    return
  }
  if (op === 'syncToCard' || op === 'syncFromCard') {
    if (!w.rule || rows.length !== 1 || fields.length !== 1) invalid('同步需指定一个矩阵单元格')
    const src = rows[0],
      j = w.fields.indexOf(fields[0]),
      c = src.cells[j]
    const binding = src.decision?.links[j]
    const card = loadWork(s, string(a.card ?? binding?.card))
    const field = string(a.cardField ?? binding?.field ?? fields[0]),
      k = card.fields.indexOf(field)
    const target = card.rows.find((v) => v.id === (a.cardRow ?? binding?.row))
    if (
      card.kind !== 'card' ||
      card.archived ||
      !target ||
      target.paper.key !== src.paper.key ||
      target.subject !== src.subject ||
      k < 0
    )
      invalid('卡片的文献、条件或字段不匹配')
    const other = target.cells[k],
      source = op === 'syncToCard' ? c : other
    if (c.locked || other.locked || !canReuse(source)) invalid('单元格已锁定或缺少可复用原文')
    validateEvidence(s, source)
    t.cards.push({ id: card.id, rev: card.rev })
    t.preview.sync = {
      card: card.id,
      cardRev: card.rev,
      cardRow: target.id,
      cardField: field,
      row: src.id,
      field: fields[0],
      matrixValue: c.value,
      cardValue: other.value,
    }
    return
  }
  if (op === 'append') return
  if (op === 'reextract' && !a.fields && !a.rows) invalid('重提需明确选择行或字段')
  for (const v of rows) {
    const chosen = fields.filter((field) => {
      const c = v.cells[w.fields.indexOf(field)]
      if (op !== 'verify' && c.locked) {
        t.skipped.push(v.id + ' ' + field + ' 已锁定')
        return false
      }
      if (op === 'fill' && c.state !== 'missing') return false
      if (a.abstractOnly === true && (!c.proof || proofsOf(c).some((p) => p.kind !== 'abstract')))
        return false
      return true
    })
    if (chosen.length) t.jobs.push({ paper: v.paper, fields: chosen, subject: v.subject, row: v.id })
  }
}
async function prepare(s: Store, a: Args, r: Runtime) {
  const op = string(a.operation)
  if (!operations.includes(op)) invalid('未知知识库操作')
  if (Object.hasOwn(editLabels,op)) validateEditArgs(a,op)
  if (a.template) {
    const builtIn = builtins.find((v) => v.columns && v.name === a.template)
    const template =
      builtIn ?? templates(s).find(v=>v.name===a.template) ??
      (currentView(r.session, s.library, 'selection').templates as typeof builtins | undefined)?.find(
        (v) => v.name === a.template,
      )
    if (!template || op !== 'card') invalid('请在当前文库打开包含该模板的面板，或直接提供字段和指令')
    a = {
      ...a,
      templateId: template.id ?? 'personal-legacy:' + template.name,
      fields:
        a.fields ??
        template.columns
          .split('\n')
          .map((v) => v.trim())
          .filter(Boolean),
      instruction: [template.instruction, a.instruction].filter(Boolean).join('\n'),
    }
  }
  const source = string(a.source ?? (a.range ? 'fulltext' : 'auto')) as Plan['source']
  if (!['abstract', 'fulltext', 'auto', 'none'].includes(source) || (a.range && source !== 'fulltext'))
    invalid('请明确材料类型，章节范围仅适用于正文')
  if (a.evidenceIds && !['matrix', 'append', 'tags', 'archive', 'restore', 'linkEvidence'].includes(op))
    invalid('此操作不接受证据范围')
  if (['card', 'matrix'].includes(op) && (a.id || a.rows)) invalid('新建不能覆盖已有目标')
  if (op === 'append' && (a.rows || a.fields)) invalid('追加沿用已有矩阵的列及规则，请仅指定新增文献范围')
  const t: Task = {
    id: randomUUID(),
    created: Date.now(),
    state: 'planned',
    operation: op,
    input: a,
    plan: { source, notes: a.notes === true, annotations: a.annotations === true,
      savedEvidence: op === 'card' && source !== 'none' && a.savedEvidence === true },
    instruction: string(a.instruction ?? '', 4000),
    jobs: [],
    candidates: [],
    cards: [],
    skipped: [],
    preview: {},
    evidence: names(a.evidenceIds).map((id) => ({ id, rev: s.get(id).versionNumber })),
  }
  if (a.mappings !== undefined && !['matrix','append'].includes(op)) invalid('映射仅用于新建或追加矩阵')
  if (Object.hasOwn(editLabels,op)) {
    await prepareEdit(s,t,r,args=>newWork(s,{...t,input:args}))
    t.preview.summary=editSummary(t)
  } else if (op === 'evidence') {
    const result = (await evidenceAction({ action: 'preview', source: a.origin })) as Preview
    if (result.matches.length !== 1) invalid('原句无法唯一定位，请提供更完整的原句')
    const match = result.matches[0] as Preview['matches'][number] & { token: string }
    t.preview = { token: match.token, title: match.title, quote: normalizeIndexedText(match.quote), tags: a.tags }
  } else if (op === 'tags' || (['archive', 'restore'].includes(op) && t.evidence.length)) {
    if (!t.evidence.length || a.id) invalid('请按证据 ID 指定目标')
    const tags = names(a.tags, 50)
    if (op === 'tags' && !tags.length) invalid('请选择标签')
    t.preview.entries = evidenceRefs(s, t).map((e) => ({
      id: e.id,
      title: e.title,
      old: e.tags,
      archived: e.archived,
      next:
        a.removeTags === true ? e.tags.filter((k) => !tags.includes(k)) : [...new Set([...e.tags, ...tags])],
      uses: s.usages(e.id).length,
    }))
  } else {
    const creating = op === 'card' || op === 'matrix'
    const w = (t.work = creating ? newWork(s, t) : base(s, a))
    if (
      !creating &&
      op !== 'append' &&
      (a.paperKeys ||
        a.current ||
        a.collection ||
        a.tags ||
        a.query ||
        a.savedSearch ||
        a.fromYear ||
        a.toYear)
    )
      invalid('已有成果请指定稳定行 ID rows，不可用检索条件代替')
    if (!creating && !t.instruction && ['fill', 'append', 'verify', 'reextract'].includes(op))
      t.instruction = w.instruction
    t.preview = { id: w.id, rev: w.rev, name: w.name, rule: w.rule, fields: w.fields }
    if (!creating && op !== 'append' && (a.rows || a.fields) && ['archive', 'restore', 'rename'].includes(op))
      invalid('归档、恢复和重命名仅针对完整成果')
    if (a.mappings !== undefined) {
      if (a.paperKeys || a.current || a.collection || a.query || a.evidenceIds || a.tags || a.savedSearch ||
          a.source && a.source !== 'none') invalid('精确映射请仅提供 mappings，不要混用检索范围或提取材料')
      t.plan.source='none'
      t.preview.mapped=mappedRows(s,w,a.mappings,t.cards,t.evidence)
      t.preview.rows=w.rows.length
    } else if (creating || op === 'append') await addPapers(s, t, r)
    else planExisting(s, t)
    if (a.attachment && new Set(t.jobs.map((j) => j.paper.key)).size > 1) invalid('指定附件仅适用于单篇文献')
    if (source === 'none' && t.jobs.length && op !== 'card') invalid('提取需选择材料')
    if (t.jobs.length && source !== 'none') {
      const models = await listModels(r.llm, r.preferred)
      t.model = a.model ? models.find((m) => m.model === a.model && m.provider === a.provider) : models[0]
      if (!t.model) invalid('请选择可用的 DSH 提取模型')
      for (const job of t.jobs) {
        r.signal.throwIfAborted()
        if (a.attachment && a.attachment !== job.paper.attachment)
          job.paper = {
            ...job.paper,
            attachment: itemKey(a.attachment),
            revision: undefined,
            range: undefined,
          }
        if (a.range) job.paper = { ...job.paper, range: string(a.range, 8000) }
        try {
          const { token, chars, coverage } = await preview(job, t, r.signal)
          Object.assign(job, { token, chars, coverage })
        } catch (e) {
          job.error = message(e)
        }
      }
    }
  }
  checkSources(s, t)
  r.signal.throwIfAborted()
  persist(s, r.session, t)
  return status(t)
}
async function preview(job: Job, t: Task, signal: AbortSignal) {
  const data = await extract(
    { action: 'preview', paper: job.paper, fields: job.fields, plan: t.plan },
    undefined,
    signal,
  )
  if (!('token' in data) || !data.token) invalid('无法预览材料')
  return data
}

function receipt(w: Work) {
  return {
    id: w.id,
    name: w.name,
    rev: w.rev,
    kind: w.kind,
    rows: w.rows.length,
    papers: new Set(w.rows.map((v) => v.paper.key)).size,
    ...summaries(w),
    url: link(w.library, w.id, { kind: w.kind }),
  }
}
function transaction<T>(s: Store, fn: () => T) {
  s.db.exec('BEGIN IMMEDIATE')
  try {
    const v = fn()
    s.db.exec('COMMIT')
    return v
  } catch (e) {
    s.db.exec('ROLLBACK')
    throw e
  }
}
async function executeSimple(s: Store, t: Task, r: Runtime) {
  if (Object.hasOwn(editLabels,t.operation)) {
    t.result=await executeEdit(s,t,r,receipt)
    return
  }
  const a = t.input,
    op = t.operation
  if (op === 'evidence') {
    const e = (await evidenceAction({
      action: 'save',
      source: a.origin,
      token: t.preview.token,
      reuse: true,
      tags: a.tags,
      purpose: a.purpose,
    })) as Entry
    t.result = {
      id: e.id,
      rev: e.versionNumber,
      kind: 'evidence',
      tags: e.tags,
      url: link(s.library, e.id, { kind: 'evidence' }),
    }
    return
  }
  if (t.preview.entries) {
    const entries = t.preview.entries as { id: string; next: string[] }[]
    t.result = transaction(s, () => ({
      entries: evidenceRefs(s, t).map((e, i) => {
        const saved = s.write({
          id: e.id,
          expectedVersion: e.versionNumber,
          ...(op === 'tags' ? { tags: entries[i].next } : { archived: op === 'archive' }),
        })
        return { id: e.id, rev: saved.versionNumber, url: link(s.library, e.id, { kind: 'evidence' }) }
      }),
    }))
    return
  }
  const w = t.work!
  if (op === 'compare') {
    const result = comparisonAction(s, {
      id: w.id,
      rev: w.rev,
      action: 'comparison-save',
      rows: selected(w, a).rows.map((v) => v.id),
      note: a.note,
    }) as { id: string }
    t.result = { ...receipt(w), record: result.id, url: link(s.library, w.id, { record: result.id }) }
    return
  }
  if (op === 'note') {
    t.result = { ...receipt(w), draft: t.preview.draft }
    return
  }
  if (op === 'syncToCard' || op === 'syncFromCard') {
    const args = t.preview.sync as Args
    const card = loadWork(s, string(args.card))
    const c = card.rows.find((v) => v.id === args.cardRow)!.cells[card.fields.indexOf(string(args.cardField))]
    const v = w.rows.find((v) => v.id === args.row)!,
      j = w.fields.indexOf(string(args.field))
    validateEvidence(s, op === 'syncToCard' ? v.cells[j] : c)
    if (op === 'syncToCard') {
      const result = syncToCard(s, { id: w.id, rev: w.rev, ...args }, true)
      t.result = { ...receipt(result), card: receipt(loadWork(s, card.id)) }
      return
    }
    v.cells[j] = replaceValue(v.cells[j], { ...c, state: 'pending', locked: false })
    v.decision = decision(v)
    v.decision.links[j] = {
      card: card.id,
      rev: card.rev,
      row: string(args.cardRow),
      field: string(args.cardField),
    }
  } else if (op === 'rename') w.name = string(a.name, 4000)
  else if (op === 'archive' || op === 'restore') w.archived = op === 'archive'
  else invalid('不支持此操作')
  t.result = receipt(saveWork(s, w))
}
function merge(t: Task, job: Job, results: Suggestion[]) {
  const w = t.work!
  const i = w.rows.findIndex((v) => v.id === job.row)
  if (i < 0) invalid('找不到目标行')
  const v = w.rows[i]
  if (!job.subject) {
    if (w.rows.length + results.length - 1 > 1000) invalid('矩阵超过行数限制')
    w.rows.splice(
      i,
      1,
      ...results.map((value, n) => ({
        ...row({ ...job.paper, coverage: job.coverage }, w.fields, value.subject),
        id: n ? randomUUID() : v.id,
        cells: value.cells,
      })),
    )
    return
  }
  const outcomes: string[] = []
  for (const [idx, field] of job.fields.entries()) {
    const col = w.fields.indexOf(field),
      c = v.cells[col],
      next = results[0].cells[idx]
    if (t.operation === 'reextract' || t.operation === 'verify') {
      const reason = !next.proof
        ? next.reason
        : next.warning || (next.value === c.value ? '值相同' : '有差异')
      outcomes.push(field + ' · ' + reason)
      if (next.proof && !next.warning && next.value !== c.value && t.operation === 'reextract' && !c.locked)
        t.candidates.push({ id: randomUUID(), job: t.jobs.indexOf(job), row: v.id, field, old: c, next })
    } else if (c.state === 'missing' && !c.locked) {
      if (next.proof || !c.reason || c.reason === '尚未提取') v.cells[col] = replaceValue(c, next)
      outcomes.push(field + ' · ' + (next.warning || next.reason || '待复核'))
    }
  }
  job.result = {
    outcomes,
    ...(t.operation === 'verify' || t.operation === 'reextract'
      ? { findings: results[0].cells.map(short) }
      : {}),
  }
}
async function processTask(s: Store, t: Task, r: Runtime) {
  const op = t.operation
  const signal = r.signal
  try {
    checkSources(s, t)
    access(t)
    if (!['matrix', 'append', 'card', 'fill', 'reextract', 'verify'].includes(op)) await executeSimple(s, t, r)
    else {
      const w = t.work!
      for (const job of t.jobs) {
        if (job.done) continue
        signal.throwIfAborted()
        access(t)
        if (job.error && !job.token) continue
        job.error = undefined
        try {
          let suggestions: Suggestion[]
          if (t.plan.source === 'none')
            suggestions = [{ subject: '全文', cells: job.fields.map(() => emptyCell()) }]
          else {
            const result = await extract(
              {
                action: 'extract',
                paper: job.paper,
                fields: job.fields,
                subject: job.subject,
                plan: t.plan,
                token: job.token,
                instruction: t.instruction,
                ...t.model,
              },
              r.llm,
              AbortSignal.any([signal, AbortSignal.timeout(180000)]),
            )
            if (!result.rows?.length) invalid('无提取结果')
            suggestions = result.rows
          }
          signal.throwIfAborted()
          access(t)
          if (op === 'card') {
            const card = {
              ...w,
              name: job.paper.title,
              rows: suggestions.map((v) => ({
                ...row({ ...job.paper, coverage: job.coverage }, job.fields, v.subject),
                cells: v.cells,
              })),
            }
            transaction(s, () => {
              job.result = receipt(saveWork(s, card))
              job.done = true
              persist(s, r.session, t)
            })
          } else {
            merge(t, job, suggestions)
            job.done = true
          }
        } catch (e) {
          if (signal.aborted) break
          job.error = message(e)
        }
        persist(s, r.session, t)
      }
      access(t)
      checkSources(s, t)
      if (op === 'card')
        t.result = { created: t.jobs.filter((v) => v.done).length, first: t.jobs.find((v) => v.done)?.result }
      else if (['verify', 'reextract'].includes(op)) t.result = { ...receipt(w), changed: false }
      else if (
        w.rows.length &&
        (!w.rev ||
          (op === 'append' && w.rows.length > loadWork(s, w.id).rows.length) ||
          t.jobs.some((j) => j.done))
      ) {
        transaction(s, () => {
          const saved = saveWork(s, w)
          t.work = saved
          t.result = receipt(saved)
          persist(s, r.session, t)
        })
      }
    }
    t.state = signal.aborted
      ? 'cancelled'
      : t.jobs.some((v) => v.error)
        ? 'partial'
        : t.candidates.length
          ? 'review'
          : 'done'
  } catch (e) {
    t.state = signal.aborted ? 'cancelled' : 'failed'
    t.error = message(e)
  } finally {
    persist(s, r.session, t)
  }
}
async function apply(s: Store, t: Task, r: Runtime, a: Args) {
  const ids = names(a.candidates)
  if (
    t.operation !== 'reextract' ||
    !ids.length ||
    !t.work ||
    !['partial', 'review', 'cancelled'].includes(t.state)
  )
    invalid('请先读取任务并选择候选 ID')
  const picks = t.candidates.filter((v) => ids.includes(v.id) && !v.applied)
  if (picks.length !== ids.length) invalid('候选已应用或无效')
  const w = t.work
  checkSources(s, t)
  const changes = picks.map((p) => ({
    paper: w.rows.find((v) => v.id === p.row)?.paper.title,
    row: p.row,
    field: p.field,
    old: p.old.value,
    next: p.next.value,
    quote: p.next.proof ? normalizeIndexedText(p.next.proof.quote) : undefined,
  }))
  await r.approve(
    '修改「' +
      w.name +
      '」 ' +
      picks.length +
      ' 格，采纳后待复核，保留旧版本。\n' +
      changes.map((c) => [c.paper, c.field, c.old + ' → ' + c.next, c.quote].join(' · ')).join('\n'),
  )
  for (const job of new Set(picks.map((p) => t.jobs[p.job]))) {
    if ((await preview(job, t, r.signal)).token !== job.token) invalid('材料已变化，请重新提取')
  }
  r.signal.throwIfAborted()
  access(t)
  transaction(s, () => {
    checkSources(s, t)
    const current = loadWork(s, w.id)
    for (const p of picks) {
      const v = current.rows.find((v) => v.id === p.row),
        j = current.fields.indexOf(p.field)
      if (!v || j < 0 || v.cells[j].locked || !p.next.proof || p.next.warning)
        invalid('候选已失效或单元格被锁定')
      validateEvidence(s, v.cells[j])
      v.cells[j] = replaceValue(v.cells[j], { ...p.next, state: 'pending' })
      if (v.decision) v.decision.links[j] = null
      p.applied = true
    }
    t.work = saveWork(s, current)
    t.state = t.jobs.some((v) => !v.done)
      ? 'partial'
      : t.candidates.every((c) => c.applied)
        ? 'done'
        : 'review'
    t.result = { ...receipt(t.work), changed: true }
    persist(s, r.session, t)
  })
  return status(t)
}
function approvalText(t: Task) {
  const labels: Record<string, string> = {
    ...editLabels,
    card: '创建精读卡片',
    matrix: '新建证据矩阵',
    append: '追加文献',
    fill: '补缺',
    reextract: '重提候选（不覆盖）',
    verify: '核查',
    evidence: '保存证据',
    tags: '修改标签',
    archive: '归档',
    restore: '恢复',
    rename: '重命名',
    syncFromCard: '卡片同步到矩阵',
    syncToCard: '矩阵同步到卡片',
    compare: '保存比较记录',
  }
  const p = t.preview
  if (Object.hasOwn(editLabels,t.operation)) return [labels[t.operation]+' · '+(t.input.library || '我的文库'),p.summary].join('\n')
  const source = { auto: '摘要及可用正文', abstract: '摘要', fulltext: '正文', none: '不提取' }[t.plan.source]
  const entries = p.entries as { title: string; old: string[]; next: string[]; uses: number }[] | undefined
  const sync = p.sync as
    | { field: string; cardField: string; matrixValue: string; cardValue: string }
    | undefined
  const comparison = p.comparison as { summary: string; note: string } | undefined
  return [
    labels[t.operation] + ' · ' + (t.input.library || '我的文库'),
    t.input.mappings && Array.isArray(p.mapped) ? p.mapped.map(m=>[m.paper,m.subject,m.field,m.value].join(' · ')).join('\n') : '',
    p.name,
    p.newName ? '新名称 ' + p.newName : '',
    t.model
      ? [t.model.model, source, t.plan.notes ? '含笔记' : '', t.plan.annotations ? '含标注' : '', t.plan.savedEvidence ? '含本文已保存证据原文（不限章节）' : '']
          .filter(Boolean)
          .join(' · ')
      : '',
    t.instruction,
    p.title,
    typeof p.quote === 'string' ? normalizeIndexedText(p.quote) : p.quote,
    Array.isArray(p.tags) ? p.tags.join('、') : '',
    Array.isArray(p.keys) ? '文献 ' + p.keys.length + ' 篇 · ' + p.keys.join('、') : '',
    Array.isArray(p.mapped) ? '复用 ' + p.mapped.length + ' 项' : '',
    ...(entries ?? []).map(
      (e) =>
        e.title +
        ' · ' +
        (t.operation === 'tags' ? e.old.join('、') + ' → ' + e.next.join('、') : '关联 ' + e.uses + ' 处'),
    ),
    sync
      ? '矩阵 ' + sync.field + ' ' + sync.matrixValue + ' / 卡片 ' + sync.cardField + ' ' + sync.cardValue
      : '',
    comparison?.summary,
    comparison?.note,
    p.impact ? JSON.stringify(p.impact) : '',
    ...t.jobs
      .filter((j) => !j.done)
      .map((j) =>
        [j.paper.title, j.subject, j.fields.join('、'), j.coverage, j.error].filter(Boolean).join(' · '),
      ),
  ]
    .filter(Boolean)
    .join('\n')
}
export async function researchTask(s: Store, action: string, a: Args, r: Runtime) {
  if (!r.session) invalid('宿主未提供会话标识，请在 DSH 对话中操作')
  schema(s)
  if (action === 'plan') return prepare(s, a, r)
  if (action === 'task' && !a.task) return taskFeed(s, r.session)
  const t = read(s, r.session, a.task)
  if (action === 'task' && a.command !== 'retry') {
    if (a.command === 'cancel') running.get(t.id)?.abort()
    return status(t, a)
  }
  access(t)
  if (running.has(t.id)) return status(t, a)
  if (action === 'run' && t.state !== 'planned') return status(t, a)
  if (action === 'run' && Date.now() - t.created > 86400000) invalid('计划已过期，请重新预览')
  if (
    action === 'task' &&
    (!['cancelled', 'partial', 'interrupted'].includes(t.state) || !t.jobs.some((j) => !j.done && j.token))
  )
    invalid('无可续传任务，材料不可用请重新计划')
  const controller = new AbortController()
  running.set(t.id, controller)
  let background = false
  try {
    if (action === 'apply') return await apply(s, t, r, a)
    checkSources(s, t)
    if (
      t.operation !== 'note' &&
      (t.input.provider ||
        t.input.allPapers ||
        revisionOps.has(t.operation) ||
        t.jobs.length > 1 ||
        t.plan.notes ||
        t.plan.annotations ||
        t.plan.savedEvidence ||
        t.operation === 'matrix' ||
        t.operation === 'append' ||
        t.operation === 'verify' ||
        action === 'task')
    )
      await r.approve(approvalText(t))
    r.signal.throwIfAborted()
    controller.signal.throwIfAborted()
    access(t)
    checkSources(s, t)
    const db = await openStore()
    if (db.db.location() !== s.db.location()) {
      db.close()
      invalid('研究库已切换，请重新预览')
    }
    t.state = 'running'
    try {
      persist(s, r.session, t)
    } catch (e) {
      db.close()
      throw e
    }
    const run = processTask(db, t, { ...r, signal: controller.signal })
      .catch((err) => {
        t.state = 'failed'
        t.error = message(err)
        console.warn('[dsh-plugin-zotero] 任务保存失败', t.id, t.error)
      })
      .finally(() => {
        db.close()
        running.delete(t.id)
      })
    background = true
    await Promise.race([run, new Promise((resolve) => setTimeout(resolve, 1800).unref())])
    return status(t, a)
  } finally {
    if (!background) running.delete(t.id)
  }
}
