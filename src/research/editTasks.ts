import { randomUUID } from 'node:crypto'
import { getSettings } from '../zotero/config.js'
import { getNoteRaw } from '../zotero/client.js'
import { createNote, updateNote } from '../zotero/notes.js'
import { fieldsOf, importMatrix, loadWork, parseWork, saveWork } from './artifacts.js'
import { cardFromMatrix } from './comparison.js'
import { noteReceipt, saveTemplates, templates, validateTemplates } from './preferences.js'
import { hash, invalid, string, type Args, type Store } from './store.js'
import { link, numberOf, selected } from './knowledge.js'
import { copyRows, editWork } from './workEdits.js'
import { noteHtml, workText } from './workExport.js'
import type { Runtime, Task } from './tasks.js'
import type { Work, WorkTemplate } from './work.js'

async function backup(r:Runtime, a:Args) {
  if (!r.readBackup) invalid('当前会话不支持文件导入')
  const raw = await r.readBackup(string(a.filename,255))
  const data = JSON.parse(raw)
  if (![1,2].includes(data?.schema) || data.work?.kind !== 'matrix' || data.work.library !== a.library)
    invalid('请选择当前文库导出的矩阵 JSON')
  return { data, digest:hash(raw) }
}

export async function prepareEdit(s:Store,t:Task,r:Runtime,makeMatrix:(args:Args)=>Work) {
  const a=t.input, op=t.operation
  if (op === 'importMatrix') {
    const {data,digest}=await backup(r,a)
    const w=parseWork({...data.work,rev:0},s.library)
    t.preview={filename:a.filename,digest,name:w.name,rows:w.rows.length,fields:w.fields,records:data.history?.length ?? 0,
      notice:'仅另存独立副本，已确认项需重新复核'}
    return
  }
  if (op === 'editEvidence') {
    const e=s.get(a.id)
    if (numberOf(a.rev,1)!==e.versionNumber || e.archived) invalid('证据已更新或归档')
    if (a.purpose === undefined && a.judgment === undefined) invalid('请指定用途或个人判断')
    t.evidence.push({id:e.id,rev:e.versionNumber})
    t.preview={id:e.id,title:e.title,old:{purpose:e.purpose,judgment:e.judgment},
      purpose:string(a.purpose ?? e.purpose,2000),judgment:string(a.judgment ?? e.judgment,8000)}
    return
  }
  if (op === 'changeTag') {
    if (a.removeTags!==undefined && typeof a.removeTags!=='boolean') invalid('请指定是否移除标签')
    const from=string(a.tag), to=a.removeTags === true ? null : string(a.name)
    const tags=s.catalog(), count=tags.find(v=>v.name===from)?.count
    if (!count || from===to || to==='' || (to===null && a.name!==undefined)) invalid('请检查原标签和目标名称')
    t.preview={from,to,count,revision:s.tagRevision(from,to),merge:tags.some(v=>v.name===to),scope:'全库含归档，移除标签不会删除证据'}
    return
  }
  if (op === 'createTemplate' || op === 'updateTemplate') {
    const list=templates(s)
    const old=op==='updateTemplate' ? list.find(v=>v.id===string(a.id,4096)) : undefined
    if (op==='updateTemplate' && !old) invalid('请选择个人模板 ID')
    const item={id:old?.id ?? 'personal:'+randomUUID(),name:string(a.name ?? old?.name,4000),
      columns:a.fields===undefined && old ? old.columns : fieldsOf(a.fields).join('\n'),
      instruction:string(a.instruction ?? old?.instruction ?? '',4000)}
    validateTemplates([...list.filter(v=>v!==old),item])
    t.preview={old,item}
    return
  }
  const w=loadWork(s,string(a.id))
  if (w.rev!==numberOf(a.rev,1) || w.archived) invalid('成果已更新或归档，请重新读取')
  t.work=w
  t.preview={id:w.id,name:w.name,rev:w.rev}
  if (op==='copyMatrix') {
    const dest=makeMatrix({...w.rule,...a,operation:'matrix',name:a.name ?? w.name+' · 新版',fields:a.fields ?? w.fields})
    const omitted=copyRows(w,dest)
    t.cards.push({id:w.id,rev:w.rev})
    t.work=dest
    t.preview={...t.preview,newName:dest.name,rule:dest.rule,fields:dest.fields,omitted,notice:'保留原表，按同名列复制，重新检查纳入条件'}
  } else if (op==='cardFromMatrix') {
    if (!w.rule || !a.rows || !a.fields) invalid('请选择矩阵行和字段')
    const {rows,fields}=selected(w,a)
    const paper=rows[0].paper.key
    if (rows.some(row=>row.paper.key!==paper)) invalid('每次仅能为一篇论文建卡')
    const picks=rows.flatMap(row=>fields.map(field=>({row:row.id,field})))
    t.preview={...t.preview,paper,picks}
  } else if (op==='writeNote') {
    if (!getSettings().writeEnabled) invalid('请先开启 Zotero 写入权限')
    if (w.kind!=='card' || (a.noteMode!=='create' && a.noteMode!=='update')) invalid('请选择卡片和新建或更新笔记模式')
    const previous=noteReceipt(s,w.id)
    if (a.noteMode==='update' && !previous?.version) invalid('没有可验证的上次笔记回执，请打开卡片同步或另存新笔记')
    t.preview={...t.preview,mode:a.noteMode,parentItem:w.rows[0].paper.key,previous,draft:workText(w)}
  } else {
    if (w.kind==='matrix' && !w.rule) invalid('请先用 copyMatrix 另存新版')
    t.preview.change=editWork(s,w,a)
  }
  parseWork(t.work,s.library)
}

export async function executeEdit(s:Store,t:Task,r:Runtime,receipt:(w:Work)=>Args):Promise<Args> {
  const a=t.input,p=t.preview,op=t.operation
  if (op==='importMatrix') {
    const {data,digest}=await backup(r,a)
    if (digest!==p.digest) invalid('文件已变化，请重新预览')
    r.signal.throwIfAborted()
    return receipt(importMatrix(s,data))
  }
  if (op==='editEvidence') {
    const e=s.write({id:a.id,expectedVersion:a.rev,purpose:p.purpose,judgment:p.judgment})
    return {id:e.id,rev:e.versionNumber,url:link(s.library,e.id,{kind:'evidence'})}
  }
  if (op==='changeTag') return {count:s.changeTag(p),from:p.from,to:p.to}
  if (op==='createTemplate'||op==='updateTemplate') {
    const list=templates(s),item=p.item as WorkTemplate
    if (JSON.stringify(list.find(v=>v.id===item.id))!==JSON.stringify(p.old)) invalid('模板已变化，请重新预览')
    saveTemplates(s,list,p.old ? list.map(v=>v.id===item.id?item:v) : [...list,item])
    return {template:item}
  }
  const w=t.work!
  if (op==='cardFromMatrix') {
    const result=cardFromMatrix(s,p)
    return {...receipt(result.matrix),card:receipt(result.card)}
  }
  if (op==='writeNote') {
    if (!getSettings().writeEnabled) invalid('Zotero 写入权限已关闭')
    const previous=noteReceipt(s,w.id)
    if (JSON.stringify(previous)!==JSON.stringify(p.previous)) invalid('笔记回执已变化，请重新预览')
    const parentItem=w.rows[0].paper.key
    const note=noteHtml(w)
    if (a.noteMode==='update') {
      if (!previous?.version) invalid('无法验证上次笔记版本')
      const remote=await getNoteRaw(previous.key)
      if (remote.version!==previous.version || remote.parentItem!==parentItem) invalid('笔记已变化，未覆盖，请另存')
    }
    r.signal.throwIfAborted()
    const result=a.noteMode==='update' && previous?.version
      ? await updateNote({key:previous.key,version:previous.version,note})
      : await createNote({parentItem,note})
    try { noteReceipt(s,w.id,result) }
    catch { return {...receipt(w),note:result,warning:'已写入笔记，回执保存失败，请勿重复写入'} }
    return {...receipt(w),note:result}
  }
  return receipt(saveWork(s,w))
}

// Never silently widen an operation (e.g. a partial selection into a full note or global tag edit).
const target = ['id','rev']
const cell = [...target,'rows','fields']
const parameters:Record<keyof typeof import('./editLabels.js').editLabels,string[]> = {
  editEvidence:[...target,'purpose','judgment'],
  changeTag:['tag','name','removeTags'],
  createTemplate:['name','fields','instruction'],
  updateTemplate:['id','name','fields','instruction'],
  addFields:[...target,'fields'],
  addRow:[...target,'rows','subject'],
  editRow:[...target,'rows','subject','study','rationale','excludeReason'],
  editCell:[...cell,'value'],
  lockCell:[...cell,'locked'],
  restoreCell:[...cell,'index'],
  linkEvidence:[...cell,'evidenceIds'],
  removeProof:[...cell,'index'],
  unlinkCard:cell,
  cardFromMatrix:cell,
  copyMatrix:[...target,'name','fields','mode','criteria','unit','instruction'],
  importMatrix:['filename'],
  writeNote:[...target,'noteMode'],
}
export function validateEditArgs(a:Args,op:string){
  const allowed=parameters[op as keyof typeof parameters]
  const extra=Object.keys(a).filter(k=>!['operation','library',...allowed].includes(k))
  if(extra.length)invalid('此操作不接受以下参数：'+extra.join('、'))
}

export function editSummary(t:Task){
  const p=t.preview, a=t.input
  const detail = p.change as Args | undefined
  const old=p.old as Args|undefined
  const item=p.item as WorkTemplate|undefined
  const rule=p.rule as Work['rule']
  const previous=p.previous as {key:string;version:number}|undefined
  const show=(v:unknown)=>Array.isArray(v)?v.join('、'):String(v||'（空）')
  const lines=[
    p.name ? p.name + (p.rev ? ' · v'+p.rev : '') : p.title,
    p.notice,
  ]
  if (t.operation==='editEvidence') lines.push('用途　'+show(old?.purpose)+' → '+show(p.purpose),'个人判断　'+show(old?.judgment)+' → '+show(p.judgment))
  if (t.operation==='changeTag') lines.push(p.scope,'影响 '+p.count+' 条证据',p.to ? (p.merge?'合并 ':'重命名 ')+p.from+' → '+p.to:'移除标签「'+p.from+'」')
  if (item) lines.push((old ? old.name+' → ' : '')+item.name,'字段　'+item.columns.split('\n').join('、'),'提取指令　'+show(item.instruction))
  if (t.operation==='importMatrix') lines.push(p.filename,p.rows+' 行 · '+p.records+' 份历史记录')
  if (rule) lines.push('新名称　'+p.newName,'比较条件　'+rule.criteria,'单位　'+rule.unit,
    Array.isArray(p.omitted)&&p.omitted.length?'新表不含　'+show(p.omitted):'')
  if (p.fields) lines.push('字段　'+show(p.fields))
  if (t.operation==='cardFromMatrix') lines.push('文献　'+p.paper,'条件　'+show(t.work?.rows.filter(v=>(a.rows as string[]).includes(v.id)).map(v=>v.subject)),'关联字段　'+show(a.fields))
  if (t.operation==='writeNote') lines.push(p.mode==='update'?'更新笔记 '+previous?.key+' · v'+previous?.version:'新建子笔记','父条目　'+p.parentItem,p.draft)
  if (detail) {
    const where=[detail.paper,detail.subject,detail.field].filter(Boolean)
    if (t.operation==='addRow') lines.push(detail.paper,'基于条件　'+show(detail.subject),'新增条件　'+show(detail.newSubject))
    else if (t.operation==='editRow') lines.push(detail.paper,
      '条件　'+show(detail.subject)+(detail.newSubject===detail.subject?'':' → '+show(detail.newSubject)),
      '研究标识　'+show(detail.study),'取舍依据　'+show(detail.rationale),
      detail.excluded?'暂不纳入　'+detail.excluded:'重新核对纳入条件')
    else lines.push(...where)
    if(detail.added) lines.push('追加字段　'+show(detail.added))
    if(detail.locked!==undefined) lines.push(detail.locked?'锁定字段，解锁前不可修改':'解除锁定')
    if(detail.removed) lines.push('仅解除与卡片的关联，保留字段值')
    if(detail.linked) lines.push('关联证据　'+show(detail.linked),'修改后需重新复核')
    if(detail.removedProof) lines.push('移除出处　'+detail.removedProof+'（剩余 '+detail.remainingProofs+' 个）','修改后需重新复核')
    if(detail.next!==undefined&&['editCell','restoreCell'].includes(t.operation))
      lines.push((t.operation==='restoreCell'?'恢复历史值 · 第 '+(Number(detail.index)+1)+' 项\n':'')+'值　'+show(detail.old)+' → '+show(detail.next),'修改后需重新复核')
  }
  return lines.filter(Boolean).join('\n')
}
