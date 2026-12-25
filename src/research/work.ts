import type { MatrixRule, RowDecision } from './matrix.js'
export type WorkKind = 'card' | 'matrix'
export type ReviewState = 'confirmed' | 'pending' | 'missing' | 'personal' | 'rejected'
export const states = {
  confirmed: '已确认',
  pending: '待复核',
  missing: '缺失',
  personal: '个人记录',
  rejected: '已驳回',
}
/** 界面显示用状态：只有待复核的数值冲突才显示「数值待核」，其余显示真实复核状态。 */
export function stateLabel(c: Value): string {
  return c.state === 'pending' && c.warning ? '数值待核' : states[c.state]
}
export const defaultFields = [
  '研究问题',
  '研究对象或材料',
  '方法或论证过程',
  '主要发现',
  '贡献与局限',
  '对我的研究有什么帮助',
  '待核事项',
]
export type CardTemplate = { id: string; name: string; rev?: number }
export type WorkTemplate = { id?: string; name: string; columns: string; instruction: string }
export const generalTemplate: WorkTemplate = {
  id: 'builtin:general', name: '通用精读模板',
  columns: defaultFields.join('\n'),
  instruction: '概括作者提出的问题、采用的方法或论证过程，以及得出的结论。说明结论的依据和适用范围，原文未说明的内容留空。',
}
export const cardTemplateName = '沿用精读卡片'
export const customTemplate: WorkTemplate = { name: '自定义模板', columns: '', instruction: '' }
export const builtins: WorkTemplate[] = [
  generalTemplate,
  {
    id: 'builtin:concepts', name: '核心概念梳理',
    columns: '核心概念\n原文定义\n使用语境\n相关概念\n概念间的联系与区别\n文中示例',
    instruction: '按概念分别整理，说明作者如何定义和使用每个概念。用文中的例子解释概念之间的联系与区别，不补充文外定义。',
  },
  {
    id: 'builtin:methods', name: '研究方法分析',
    columns: '研究目标\n采用的方法\n选择理由\n材料或数据来源\n关键步骤\n结果验证方式\n适用条件与局限',
    instruction: '说明作者为何选择该方法、如何使用材料或数据、怎样验证结果。按原文顺序梳理关键步骤，保留影响方法适用性的条件。',
  },
  {
    id: 'builtin:arguments', name: '观点与证据对照',
    columns: '核心观点\n支持证据\n证据来源\n论证过程\n不同观点或反例\n作者的回应\n结论适用范围',
    instruction: '逐一对应观点和证据，说明证据如何支持观点。区分作者自己的判断与引用的他人观点，保留原文中的限定条件和不确定性。',
  },
  customTemplate,
]

export interface Paper {
  key: string
  title: string
  creators: string
  year: string
  attachment?: string
  range?: string
  revision?: string
  coverage?: string
}
export interface Proof {
  evidenceId?: string
  evidenceRev?: number
  kind: 'abstract' | 'fulltext' | 'note' | 'annotation' | 'visual' | 'ocr'
  key: string
  attachment?: string
  label: string
  quote: string
  revision: string
  start: number
  end: number
}
export interface Value {
  value: string
  state: ReviewState
  ai?: string
  proof?: Proof
  additionalProofs?: Proof[]
  warning?: string
  reason?: string
  model?: string
  locked?: boolean
}
export interface Cell extends Value {
  /** Transient request from an explicit review click. Never persisted by parseCell. */
  confirmEvidence?: 'reuse' | 'save'
  history?: Value[]
}
export interface WorkRow {
  decision?: RowDecision
  id: string
  paper: Paper
  subject: string
  cells: Cell[]
}
export interface Work {
  template?: CardTemplate
  rule?: MatrixRule
  id: string
  library: string
  rev: number
  kind: WorkKind
  name: string
  fields: string[]
  instruction: string
  rows: WorkRow[]
  archived?: boolean
  updated: number
}
export interface WorkInfo extends Omit<Work, 'rows'> {
  papers: Paper[]
  total: number
  confirmed: number
  missing: number
  issues: number
  opened: number
  studies?: number
  waiting?: number
  records?: number
  lastRecord?: number
}
export interface View {
  review?: boolean
  search?: string
  waitOnly?: boolean
  row?: string
  col?: number
  filter?: string
  grouped?: boolean
  hidden?: string[]
  sort?: number
}
export interface Plan {
  savedEvidence?: boolean
  source: 'auto' | 'abstract' | 'fulltext' | 'none'
  notes: boolean
  annotations: boolean
}
export interface Suggestion {
  subject: string
  cells: Cell[]
}
export function emptyCell(reason = '尚未提取'): Cell {
  return { value: '', state: 'missing', reason }
}
export function replaceValue(old: Cell, next: Cell): Cell {
  const { history = [], ...snapshot } = old
  return { ...next, history: [snapshot, ...history].slice(0, 30) }
}
export function distinctPapers(w: Work) {
  return [...new Map(w.rows.map((r) => [r.paper.key, r.paper])).values()]
}
export function summaries(w: Work) {
  const cells = w.rows.flatMap((r) => r.cells)
  return {
    total: cells.length,
    confirmed: cells.filter((c) => c.state === 'confirmed').length,
    missing: cells.filter((c) => c.state === 'missing').length,
    issues: cells.filter((c) => c.state === 'pending' && c.warning).length,
  }
}
// The primary proof remains readable in pre-existing snapshots.
export function proofsOf(c: Value): Proof[] {
  return c.proof ? [c.proof, ...(c.additionalProofs ?? [])] : []
}

export function quotesOf(c: Value) {
  return proofsOf(c)
    .map((q) => q.quote)
    .join('\n')
}

export function numericWarning(value: string, quote: string) {
  const numbers = (text: string) =>
    text
      .normalize('NFKC')
      .replace(/\s+%/g, '%')
      .match(/\d+(?:\.\d+)?%?/g) ?? []
  const actual = new Set<string>(numbers(quote))
  const missing = [...new Set(numbers(value).filter((v) => !actual.has(v)))]
  if (!missing.length) return
  return '摘录中未找到 ' + missing.slice(0, 6).join('、') + (missing.length > 6 ? ' 等数值' : '')
}
export function canReuse(c: Cell) {
  return (c.state === 'confirmed' || (c.state === 'pending' && !c.reason)) && !!c.proof && !c.warning
}

/** Zotero titles may contain inline rich text. Research views and exports use plain text. */
export function paperTitle(title: string) {
  return title.replace(/<\/?(?:i|b|em|strong|sub|sup|span|small|sc)\b[^>]*>/gi, '').trim()
}

// Batch lookups keep all candidates so duplicate papers never overwrite one another.
export function cardsByPaper(entries: WorkInfo[]) {
  const result = new Map<string, WorkInfo[]>()
  for (const entry of entries) {
    if (entry.kind !== 'card' || entry.archived) continue
    const key = entry.papers[0].key
    const group = result.get(key) ?? []
    group.push(entry)
    result.set(key, group)
  }
  return result
}

// Multiple matches must not implicitly select the most recently opened card.
export function cardFor(entries: WorkInfo[], paper: string, selection?: { id?: string; templateId?: string }) {
  const matches = entries.filter(c => c.kind === 'card' && !c.archived && c.papers[0]?.key === paper &&
    (!selection?.id || c.id === selection.id) &&
    (!selection?.templateId || c.template?.id === selection.templateId))
  return matches.length === 1 ? matches[0] : undefined
}
