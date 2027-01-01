import { randomUUID } from 'node:crypto'
import { fieldsOf, loadWork, parseWork } from './artifacts.js'
import { decision } from './matrix.js'
import { invalid, string, type Args, type Store } from './store.js'
import { names, numberOf, selected } from './knowledge.js'
import { attachEvidence, usableEvidence } from './materials.js'
import { staleProof } from './linkedEvidence.js'
import { canReuse, emptyCell, proofsOf, replaceValue, type Work, type WorkRow } from './work.js'
import { normalizeIndexedText } from '../zotero/indexedText.js'

function required(value: unknown, max = 200) {
  const v = string(value,max)
  if (!v) invalid('请填写非空内容')
  return v
}

// Apply changes to a draft only. The task rechecks its sources and saves after approval.
export function editWork(s: Store, w: Work, a: Args) {
  const op = a.operation
  if (op === 'addFields') {
    if (w.kind !== 'card' || a.rows) invalid('追加字段仅适用于整张精读卡片')
    const added = fieldsOf(a.fields)
    w.fields = fieldsOf([...w.fields,...added])
    for (const row of w.rows) row.cells.push(...added.map(() => emptyCell()))
    return { added }
  }
  const { rows,fields } = selected(w,a)
  if (rows.length !== 1 || !a.rows) invalid('请指定一个行 ID')
  const r = rows[0], d = decision(r)
  const target = { paper:r.paper.title, row:r.id, subject:r.subject }
  if (op === 'addRow' || op === 'editRow') {
    if (a.fields) invalid('行操作请勿指定字段')
    const subject = required(op === 'addRow' ? a.subject : a.subject ?? r.subject)
    if (w.rows.some(v => v.paper.key === r.paper.key && v.subject === subject && (op === 'addRow' || v !== r)))
      invalid('此文献已有同名条件')
    if (op === 'addRow') {
      if (w.rows.length >= 1000) invalid('最多 1000 行')
      const added: WorkRow = { id:randomUUID(),paper:r.paper,subject,cells:w.fields.map(() => emptyCell()) }
      if (w.rule) added.decision = {...decision(added),study:d.study,rationale:d.rationale}
      w.rows.push(added)
      return {...target, newSubject:subject, newRow:added.id}
    }
    if (!w.rule) invalid('研究条件设置仅适用于矩阵')
    if (subject !== r.subject && r.cells.some(c => c.locked)) invalid('请先解锁本行字段')
    const study = required(a.study ?? d.study), rationale = string(a.rationale ?? d.rationale,1000)
    if (study !== r.paper.key && !rationale) invalid('请说明研究关联依据')
    const excluded = a.excludeReason === undefined ? d.excluded : string(a.excludeReason,1000)
    r.subject = subject
    r.decision = {...d,study,rationale,excluded,checked:false}
    return {...target,newSubject:subject,study,rationale,excluded,checked:false}
  }
  if (!a.fields || fields.length !== 1) invalid('请指定一个字段')
  const field = fields[0], j = w.fields.indexOf(field), old = r.cells[j]
  const change = {...target,field,old:old.value}
  if (op === 'lockCell') {
    if (typeof a.locked !== 'boolean') invalid('请指定 locked')
    old.locked = a.locked
    return {...change,locked:a.locked}
  }
  if (old.locked) invalid('字段已锁定，请单独解锁')
  if (op === 'unlinkCard') {
    if (!w.rule || !d.links[j]) invalid('该字段没有卡片映射')
    const removed = d.links[j]
    d.links[j] = null
    d.checked = false
    return {...change,removed}
  }
  let next = {...old}
  if (op === 'editCell') {
    next.value = required(a.value,8000)
    next.reason = undefined
  } else if (op === 'restoreCell') {
    const index = numberOf(a.index)
    const past = old.history?.[index]
    if (!past) invalid('历史序号无效')
    next = {...past,locked:false}
  } else if (op === 'linkEvidence') {
    const entries = names(a.evidenceIds).map(id => s.get(id))
    if (!entries.length || entries.some(e => !usableEvidence(e) || e.paperKey !== r.paper.key))
      invalid('请选择本文有效证据')
    next = attachEvidence(old,entries)
    const linked = entries.map(e => {
      const text = normalizeIndexedText(e.quote)
      const quote = text.length > 40 ? text.slice(0, 40) + '…' : text
      return [e.title, quote ? '「' + quote + '」' : ''].filter(Boolean).join(' ')
    })
    r.cells[j] = replaceValue(old,next)
    if (r.decision) r.decision.checked = false
    return {...change,next:next.value,state:next.state,index:a.index,evidenceIds:a.evidenceIds,linked}
  } else if (op === 'removeProof') {
    const sources = proofsOf(old)
    if (sources.length < 2) invalid('至少保留一个出处')
    const index = numberOf(a.index,0,sources.length-1)
    const removed = sources.splice(index,1)[0]
    next.proof = sources[0]
    next.additionalProofs = sources.slice(1)
    r.cells[j] = replaceValue(old,next)
    if (r.decision) r.decision.checked = false
    return {...change,next:next.value,state:next.state,index:a.index,
      removedProof:removed.label || normalizeIndexedText(removed.quote).slice(0, 40), remainingProofs:sources.length}
  } else invalid('未知字段操作')
  next.state = next.value ? 'pending' : 'missing'
  r.cells[j] = replaceValue(old,next)
  if (r.decision) r.decision.checked = false
  return {...change,next:next.value,state:next.state,index:a.index,evidenceIds:a.evidenceIds}
}

export function copyRows(source: Work, dest: Work) {
  if (source.kind !== 'matrix') invalid('仅能另存矩阵')
  const indexes = dest.fields.map(f => source.fields.indexOf(f))
  dest.rows = source.rows.map(r => {
    const d = decision(r)
    return {...r,id:randomUUID(),cells:indexes.map(i => i<0 ? emptyCell() : r.cells[i]),
      decision:{...d,checked:false,links:indexes.map(i => d.links[i] ?? null)}}
  })
  return source.fields.filter(f => !dest.fields.includes(f))
}

type Ref = {id:string;rev:number}
export function mappedRows(s: Store,w: Work,input: unknown,cards:Ref[],evidence:Ref[]) {
  if (!w.rule || !Array.isArray(input) || !input.length || input.length>1000) invalid('请选择 1–1000 项矩阵映射')
  const added = new Map<string,WorkRow>()
  const loaded = new Map<string,Work>()
  const prior = new Set(w.rows.map(r => r.paper.key))
  const mapped = input.map((m:Args) => {
    const field = required(m?.field,80), j = w.fields.indexOf(field)
    if (j<0) invalid('映射目标字段不存在')
    const entries = names(m.evidenceIds).map(id => s.get(id))
    let paper, subject, binding, cell = emptyCell()
    if (m.card !== undefined) {
      const id = required(m.card)
      const card = loaded.get(id) ?? loadWork(s,id)
      loaded.set(id,card)
      const row = card.rows.find(r => r.id === m.cardRow)
      const k = card.fields.indexOf(required(m.cardField,80))
      if (card.kind !== 'card' || card.archived || card.rev !== m.rev || !row || k<0)
        invalid('请核对卡片版本、来源行和字段')
      const c = row.cells[k]
      if (c.locked || !canReuse(c) || proofsOf(c).some(q => staleProof(s,row.paper.key,q)))
        invalid('卡片发现已锁定或无法复用，请先复核')
      paper = row.paper
      subject = row.subject
      binding = {card:id,rev:card.rev,row:row.id,field:card.fields[k]}
      cards.push({id,rev:card.rev})
      cell = {...c,state:'pending',history:undefined}
      for (const q of proofsOf(c)) if (q.evidenceId)
        evidence.push({id:q.evidenceId,rev:s.get(q.evidenceId).versionNumber})
    }
    const first = entries[0]
    if (!paper && first?.paperKey) paper = {key:first.paperKey,title:first.title,creators:'',year:''}
    if (!paper || prior.has(paper.key)) invalid('请选择新文献的卡片发现或已保存证据')
    for (const e of entries) {
      if (!usableEvidence(e) || e.paperKey !== paper.key) invalid('映射证据无效或不属于同一论文')
      evidence.push({id:e.id,rev:e.versionNumber})
    }
    subject = required(m.subject ?? subject ?? '全文')
    const key = JSON.stringify([paper.key,subject])
    let dest = added.get(key)
    if (!dest) {
      dest = {id:randomUUID(),paper,subject,cells:w.fields.map(() => emptyCell())}
      dest.decision = decision(dest)
      added.set(key,dest)
    }
    if (dest.cells[j].state !== 'missing') invalid('同一格请合并为一项映射')
    dest.cells[j] = attachEvidence(cell,entries)
    dest.decision!.links[j] = binding ?? null
    return {paper:paper.key,subject,field,binding,evidenceIds:m.evidenceIds,value:dest.cells[j].value}
  })
  w.rows.push(...added.values())
  parseWork(w,s.library)
  return mapped
}
