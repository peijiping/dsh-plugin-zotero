import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm, writeFile, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerResearchTools } from '../lib/host/research-tools.js'
import { getSettings, setSettingsReader } from '../lib/zotero/config.js'
import { researchAction } from '../lib/research/service.js'
import { authorize } from '../lib/zotero/write.js'
import { openStore } from '../lib/research/store.js'
import { loadWork } from '../lib/research/artifacts.js'

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-tools-'))
  const home = process.env.DSH_ZOTERO_RESEARCH_HOME
  process.env.DSH_ZOTERO_RESEARCH_HOME = root
  const settings = getSettings(),
    original = globalThis.fetch
  const data = {
    access: 'review',
    allow: true,
    approvals: [],
    value: '120',
    quote: '120',
    source: '共入组120人，最终纳入108人。',
    calls: 0,
  }
  const keys = ['ABCDEFGH', 'BCDEFGHJ']
  const item = (key) => ({
    key,
    version: 1,
    data: { key, title: '文献' + key, itemType: 'journalArticle', date: '2025', abstractNote: data.source },
  })
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    const key = keys.find((k) => u.pathname.endsWith('/' + k))
    if (key) return Response.json(item(key))
    if (u.pathname.endsWith('/items/top')) {
      const offset = Number(u.searchParams.get('start'))
      return Response.json([item(keys[offset])], { headers: { 'Total-Results': '2' } })
    }
    return Response.json([])
  }
  const tools = new Map()
  setSettingsReader(() => ({ ...settings, researchAccess: data.access, writeEnabled: !!data.writable }))
  const llm = {
    listProviders: () => [{ id: 'mock' }],
    listModels: async () => [{ id: 'mock-model' }],
    prepareCall: async () => ({
      stream: async function* (request) {
        data.calls++
        const body = JSON.parse(request.messages[0].content[0].text)
        if (data.rejectAt === data.calls) throw Error('提取暂不可用')
        if (data.pause) await data.pause()
        const fields = body.fields
        yield {
          type: 'text-delta',
          text: JSON.stringify({
            rows: [
              {
                subject: data.subject ?? (body.subject || '全文'),
                cells: fields.map((field) => ({ field, source: 1, value: data.value, quote: data.quote })),
              },
            ],
          }),
        }
      },
    }),
  }
  const dispose = registerResearchTools({
    tools: {
      register(def) {
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
    get(name) {
      if (name === 'sessionPersistence')
        return { stat: async (id) => id === 'chat' ? { header: { cwd: root } } : undefined }
      if (name === 'llm') return llm
      if (name === 'approval')
        return {
          request: async (req) => {
            data.approvals.push(req.reason)
            return data.allow ? 'allowed-once' : 'rejected'
          },
        }
    },
  })
  t.after(async () => {
    dispose()
    setSettingsReader(() => settings)
    globalThis.fetch = original
    if (home === undefined) delete process.env.DSH_ZOTERO_RESEARCH_HOME
    else process.env.DSH_ZOTERO_RESEARCH_HOME = home
    await rm(root, { recursive: true, force: true })
  })
  const call = async (name, args = {}, session = 'chat') =>
    JSON.parse(
      (await tools.get('zotero_research_' + name).execute(args, { agent: { id: session } })).content[0].text,
    )
  const run = async (operation, rest = {}) => {
    const { task } = await call('plan', { operation, ...rest })
    return call('run', { task })
  }
  const read = async (id) => (await researchAction({ library: '', action: 'open', id })).work
  const save = (work) => researchAction({ library: '', action: 'save', work })
  const card = () => run('card', { paperKeys: [keys[0]], fields: ['人数'], source: 'abstract' })
  return { data, tools, call, run, read, save, card, keys }
}

test('会话范围、材料与权限绑定，重复调用同一个任务不会再建卡', async (t) => {
  const { data, tools, call, read, keys } = await setup(t)
  assert.equal(tools.size, 10)
  await researchAction({
    library: '',
    action: 'panel',
    session: 'chat',
    panel: 'p',
    data: {
      type: 'selection',
      keys: [keys[0]],
      templates: [{ name: '指定模板', columns: '人数', instruction: '取入组人数' }],
    },
  })
  const a = { operation: 'card', current: 'selection', template: '指定模板', source: 'abstract' }
  const plan = await call('plan', a)
  assert.equal(plan.instruction, '取入组人数')
  await assert.rejects(call('plan', a, 'other'), /面板/)
  const task = plan.task
  await assert.rejects(call('run', { task }, 'other'), /找不到/)
  await assert.rejects(call('run', { task, library: 'group:7' }), /找不到/)
  await assert.rejects(call('run', { task, approved: true }), /参数/)
  data.access = 'read'
  await assert.rejects(call('run', { task }), /只读|权限/)
  data.access = undefined
  const result = await call('run', { task })
  assert.equal(result.state, 'done')
  const saved = await read(result.result.first.id)
  assert.equal(saved.rows[0].cells[0].value, '120')
  assert.equal(saved.template.name, '指定模板')
  assert.equal(saved.template.rev, 1)
  assert.deepEqual(await call('run', { task }), result)
  const later = await call('plan', a)
  assert.equal(later.skipped.length, 1)
  assert.equal(later.calls, 0)
  assert.equal(data.calls, 1)
})
test('完整分页、复用摘要卡片、矩阵局部重提、版本化引用及审批', async (t) => {
  const { data, call, read, keys, card } = await setup(t)
  const cardId = (await card()).result.first.id
  const plan = await call('plan', {
    operation: 'matrix',
    name: '人群',
    fields: ['人数'],
    source: 'abstract',
    collection: 'CDEFGHJK',
  })
  assert.equal(plan.preview.paperCount, 2)
  assert.equal(plan.calls, 1)
  assert.equal(plan.preview.mapped.length, 1)
  data.allow = false
  await assert.rejects(call('run', { task: plan.task }), /拒绝/)
  assert.equal((await call('search', { kind: 'matrix' })).total, 0)
  data.allow = true
  const { result } = await call('run', { task: plan.task })
  const w = await read(result.id)
  assert.equal(w.rows.length, 2)
  const row = w.rows[0]
  assert.equal(row.decision.links[0].card, cardId)
  const args = { id: w.id, rev: w.rev, rows: [row.id], fields: ['人数'] }
  const ref = await researchAction({
    action: 'reference-create',
    library: '',
    refs: [{ ...args, kind: 'matrix' }],
  })
  await assert.rejects(call('plan', { operation: 'compare', ...args }), /未核实/)
  await assert.rejects(
    call('plan', { operation: 'reextract', id: w.id, rev: w.rev, paperKeys: [keys[0]], fields: ['人数'] }),
    /行 ID/,
  )
  data.value = data.quote = '108'
  const task = (
    await call('plan', { ...args, operation: 'reextract', source: 'abstract', instruction: '只取最终人数' })
  ).task
  const response = await call('run', { task })
  assert.equal(response.state, 'review')
  const candidates = response.candidates.items.map((v) => v.id)
  assert.equal((await read(w.id)).rev, w.rev)
  data.allow = false
  await assert.rejects(call('apply', { task, candidates }), /拒绝/)
  data.allow = true
  const previous = data.source
  data.source += '附录'
  await assert.rejects(call('apply', { task, candidates }), /变化/)
  data.source = previous
  await call('apply', { task, candidates })
  const next = await read(w.id)
  assert.deepEqual(next.rows[1], w.rows[1])
  assert.equal(next.rows[0].cells[0].state, 'pending')
  assert.equal(next.rows[0].cells[0].history[0].value, '120')
  assert.equal(next.rows[0].cells[0].value, '108')
  assert.equal((await read(cardId)).rev, 1)
  const old = await call('read', { reference: ref })
  assert.equal(old.items[0].items.length, 1)
  assert.equal(old.items[0].items[0].cells[0].value, '120')
  assert.equal(old.items[0].current, 2)
  assert.ok(!JSON.stringify(old).includes(keys[1]))
  await assert.rejects(call('apply', { task, candidates }), /先读取|无效/)
  await assert.rejects(call('plan', { operation: 'fill', ...args }), /变化/)
})
test('锁定、核查、条件不匹配与并发版本保护', async (t) => {
  const { data, call, run, read, save, card } = await setup(t)
  const w = await read((await card()).result.first.id)
  const a = { id: w.id, rev: w.rev, fields: w.fields }
  data.subject = '其他实验'
  const rejected = await run('reextract', a)
  assert.equal(rejected.state, 'partial')
  assert.match(rejected.jobs.items[0].error, /条件不匹配/)
  data.subject = undefined
  data.value = '888'
  const warning = await run('reextract', a)
  assert.equal(warning.candidates.total, 0)
  data.value = data.quote = '108'
  const proposal = await run('reextract', a)
  w.rows[0].cells[0].locked = true
  const locked = await save(w)
  await assert.rejects(
    call('apply', { task: proposal.task, candidates: [proposal.candidates.items[0].id] }),
    /变化/,
  )
  const plan = await call('plan', { ...a, rev: locked.rev, operation: 'reextract' })
  assert.equal(plan.calls, 0)
  assert.match(plan.skipped[0], /锁定/)
  const verified = await run('verify', { ...a, rev: locked.rev })
  assert.equal(verified.candidates.total, 0)
  assert.equal((await read(w.id)).rev, locked.rev)
})
test('批量执行中断后只重试失败条目，不重复保存已成功项', async (t) => {
  const { data, keys, call, run } = await setup(t)
  data.rejectAt = 2
  const partial = await run('card', { paperKeys: keys, fields: ['人数'] })
  assert.equal(partial.failed, 1)
  assert.equal(partial.done, 1)
  const next = await call('task', { task: partial.task, command: 'retry' })
  assert.equal(next.done, 2)
  assert.equal(data.calls, 3)
  assert.equal((await call('search', { kind: 'card' })).total, 2)
})
test('证据来源去重、批量标签、归档恢复和无卡直建', async (t) => {
  const { call, run, keys, data, read } = await setup(t)
  const params = { origin: { kind: 'abstract', quote: data.source, sourceKey: keys[0] }, tags: ['标签一'] }
  const { result } = await run('evidence', params)
  const { id } = result
  assert.equal((await run('evidence', params)).result.id, id)
  await run('tags', { evidenceIds: [id], tags: ['标签二'] })
  assert.deepEqual((await call('read', { kind: 'evidence', id })).tags, ['标签一', '标签二'])
  const m = await run('matrix', { name: '来自证据', evidenceIds: [id], fields: ['主要发现'] })
  assert.equal((await read(m.result.id)).rows[0].cells[0].proof.evidenceId, id)
  await run('archive', { evidenceIds: [id] })
  assert.equal((await call('search', { kind: 'evidence' })).total, 0)
  assert.match((await call('read', { id: m.result.id })).items[0].reason, /证据/)
  await run('restore', { evidenceIds: [id] })
  assert.equal((await call('search', { kind: 'evidence' })).total, 1)
  const db = await openStore()
  try {
    assert.equal(loadWork(db, m.result.id).kind, 'matrix')
    assert.equal(db.db.prepare('pragma integrity_check').get().integrity_check, 'ok')
  } finally {
    db.close()
  }
})
test('双向同步、笔记草稿、比较记录与归档权限', async (t) => {
  const { call, run, keys, data, read, card, save } = await setup(t)
  const c = (await card()).result.first.id
  const result = await run('matrix', { name: '试验', paperKeys: [keys[0]], fields: ['人数'] })
  const w = await read(result.result.id)
  const pos = { id: w.id, rows: [w.rows[0].id], fields: w.fields }
  const first = await run('syncToCard', { ...pos, rev: w.rev })
  assert.equal(first.result.card.rev, 2)
  const second = await run('syncFromCard', { ...pos, rev: first.result.rev })
  const current = await read(w.id)
  current.rows[0].cells[0].state = 'confirmed'
  const checked = await save(current)
  checked.rows[0].decision.checked = true
  const reviewed = await save(checked)
  const comparison = await run('compare', { ...pos, rev: reviewed.rev, note: '仅描述' })
  assert.equal((await call('read', { id: w.id, record: comparison.result.record })).record.note, '仅描述')
  const exported = await call('export', { id: w.id, format: 'json' })
  const { history } = JSON.parse(await readFile(exported.path, 'utf8'))
  assert.equal(history[0].record.note, '仅描述')
  assert.equal(history[0].work.rev, reviewed.rev)
  const draft = await run('note', { ...pos, rev: reviewed.rev })
  assert.match(draft.result.draft, /120/)
  assert.equal((await read(c)).rev, 2)
  assert.equal(second.result.rev, 3)
  data.access = 'read'
  await assert.rejects(run('archive', { id: w.id, rev: reviewed.rev }), /权限/)
  data.access = 'create'
  const archived = await run('archive', { id: w.id, rev: reviewed.rev })
  assert.equal((await read(w.id)).archived, true)
  const restored = await run('restore', { id: w.id, rev: archived.result.rev })
  assert.equal((await read(w.id)).archived, false)
  assert.equal(restored.state, 'done')
})

test('追加文献跳过重复项，补缺不覆盖锁定，引用按指定行列分页', async (t) => {
  const { call, run, read, save, keys } = await setup(t)
  const first = (
    await run('matrix', { name: '测试表', fields: ['人数', '方法'], source: 'none', paperKeys: [keys[0]] })
  ).result
  const add = await run('append', { id: first.id, rev: first.rev, paperKeys: keys, source: 'none' })
  assert.equal(add.skipped.length, 1)
  const w = await read(first.id)
  assert.equal(w.rows.length, 2)
  w.rows[0].cells[0].locked = true
  await save(w)
  const locked = await read(w.id)
  const target = { id: w.id, rev: locked.rev, fields: ['人数'] }
  const ref = await researchAction({
    library: '',
    action: 'reference-create',
    refs: [{ ...target, kind: 'matrix' }],
  })
  const fill = await run('fill', target)
  assert.equal(fill.calls, 1)
  const next = await read(w.id)
  assert.equal(next.rows[1].cells[0].value, '120')
  assert.equal(next.rows[1].cells[1].state, 'missing')
  assert.deepEqual(next.rows[0], locked.rows[0])
  next.rows[0].cells[0].locked = false
  next.rows[0].cells[0].value = '无法绕过锁定'
  next.rows[0].cells[0].state = 'personal'
  await assert.rejects(save(next), /解锁/)
  const old = await researchAction({ action: 'reference-get', library: '', reference: ref })
  assert.equal(old.changed, 1)
  assert.ok(
    old.items.every((x) => x.items.every((v) => v.cells.length === 1 && v.cells[0].state === 'missing')),
  )
  const firstPage = await call('read', { id: w.id, limit: 1, fields: ['人数'] })
  assert.equal(firstPage.next, 1)
  assert.equal((await call('read', { id: w.id, limit: 1, offset: 1 })).items[0].paper.key, keys[1])
})
test('取消批量任务保留首份卡片，面板恢复只调用其余任务', async (t) => {
  const { data, keys, call } = await setup(t)
  const { task } = await call('plan', { operation: 'card', paperKeys: keys, fields: ['人数'] })
  let release, started
  const paused = new Promise((resolve) => (started = resolve))
  data.pause = () =>
    data.calls === 2
      ? new Promise((resolve) => {
          release = resolve
          started()
        })
      : undefined
  const pending = call('run', { task })
  await paused
  await call('task', { task, command: 'cancel' })
  release()
  const stopped = await pending
  assert.equal(stopped.state, 'cancelled')
  assert.equal(stopped.done, 1)
  const resume = await researchAction({ library: '', action: 'task-resume', session: 'chat', task }, () => ({
    listProviders: () => [{ id: 'mock' }],
    prepareCall: async () => ({
      stream: async function* () {
        yield {
          type: 'text-delta',
          text: JSON.stringify({
            rows: [{ subject: '全文', cells: [{ field: '人数', value: '108', quote: '108', source: 1 }] }],
          }),
        }
      },
    }),
  }))
  assert.equal(resume.state, 'done')
  assert.equal(resume.done, 2)
  assert.equal((await call('search', { kind: 'card' })).total, 2)
})
test('内置模板无面板可用，证据直接进矩阵后引用仍按当时版本读取', async (t) => {
  const { call, keys, run, data } = await setup(t)
  const plan = await call('plan', { operation: 'card', paperKeys: [keys[0]], template: '研究方法分析' })
  assert.ok(plan.preview.fields.includes('采用的方法'))
  const { id } = (
    await run('evidence', { origin: { kind: 'abstract', sourceKey: keys[0], quote: data.source } })
  ).result
  const reference = await researchAction({
    action: 'reference-create',
    library: '',
    refs: [{ kind: 'evidence', id, rev: 1 }],
  })
  await run('tags', { evidenceIds: [id], tags: ['研究方法'] })
  const chunk = await researchAction({ action: 'reference-get', library: '', reference })
  assert.equal(chunk.changed, 1)
  assert.deepEqual(chunk.items[0].tags, [])
  assert.equal(chunk.items[0].personalJudgment, undefined)
  assert.equal((await call('search', { kind: 'evidence', tag: '不存在' })).total, 0)
  await assert.rejects(call('read', { library: 'group:3', reference }), /失效/)
})

test('导出引用固定版本和行列，文件留在本会话且不覆盖', async (t) => {
  const { call, run, read, keys } = await setup(t)
  const { id } = (await run('matrix', {
    name: '口臭/测试', fields: ['人数', '研究方法'], source: 'none', paperKeys: keys,
  })).result
  const w = await read(id)
  const whole = { id, rev: w.rev, kind: 'matrix' }
  const fullRef = await researchAction({ action: 'reference-create', library: '', refs: [whole] })
  const target = { ...whole, rows: [w.rows[0].id], fields: ['人数'] }
  const reference = await researchAction({ action: 'reference-create', library: '', refs: [target] })
  await run('rename', { id, rev: w.rev, name: '新标题' })
  const args = { reference, format: 'csv' }
  const file = await call('export', args)
  assert.equal(file.rev, w.rev)
  assert.equal(file.rows, 1)
  assert.match(file.filename, /^口臭_测试_证据矩阵_v\d+\.csv$/)
  const csv = await readFile(file.path, 'utf8')
  assert.ok(csv.startsWith('\ufeff"行 ID"'))
  const full = await call('export', { reference: fullRef, format: 'csv' })
  const table = await readFile(full.path, 'utf8')
  assert.ok(table.startsWith('\ufeff"问题","固定条件"'))
  assert.ok(table.includes(keys[1]) && table.includes('研究方法') && !table.includes('新标题'))
  assert.ok(csv.includes(keys[0]) && csv.includes('"人数"'))
  assert.ok(!csv.includes(keys[1]) && !csv.includes('研究方法') && !csv.includes('新标题'))
  assert.notEqual((await call('export', args)).path, file.path)
  await assert.rejects(call('export', { ...args, id }), /固定/)
  await assert.rejects(call('export', { ...args, format: 'json' }), /完整/)
  await assert.rejects(call('export', args, 'other'), /工作目录/)
  await assert.rejects(call('export', { ...args, path: '/tmp/output' }), /参数/)
  const latest = await call('export', { id, format: 'json' })
  const backup = JSON.parse(await readFile(latest.path, 'utf8'))
  assert.equal(backup.schema, 2)
  assert.equal(backup.work.name, '新标题')
  assert.deepEqual(backup.history, [])
  const excel = await call('export', { id, format: 'xlsx' })
  const bytes = await readFile(excel.path)
  assert.equal(bytes.readUInt32LE(0), 0x04034b50)
  assert.ok(bytes.includes('比较记录') && bytes.includes('新标题'))
})

test('精读卡片导出复用原文与备份格式，不触发模型提取', async (t) => {
  const { card, data, call } = await setup(t)
  const { id } = (await card()).result.first
  const calls = data.calls
  const txt = await call('export', { id, format: 'txt' })
  assert.match(await readFile(txt.path, 'utf8'), /「120」 摘要/)
  const json = await call('export', { id, format: 'json' })
  assert.equal(JSON.parse(await readFile(json.path, 'utf8')).schema, 1)
  assert.equal(data.calls, calls)
})

test('修改证据与合并全库标签需要审批，读写权限和版本受保护', async t=>{
  const {call,run,keys,data}=await setup(t)
  const {id,rev}=(await run('evidence',{origin:{kind:'abstract',quote:data.source,sourceKey:keys[0]},tags:['旧','新']})).result
  const plan=await call('plan',{operation:'editEvidence',id,rev,purpose:'讨论',judgment:'保留'})
  data.allow=false
  await assert.rejects(call('run',{task:plan.task}),/拒绝/)
  data.allow=true
  data.access='read'
  await assert.rejects(call('run',{task:plan.task}),/权限/)
  data.access='review'
  await call('run',{task:plan.task})
  const saved=await call('read',{kind:'evidence',id,comments:true})
  assert.equal(saved.personalJudgment,'保留')
  assert.equal(saved.purpose,'讨论')
  await assert.rejects(run('editEvidence',{id,rev,purpose:'覆盖'}),/更新/)
  await run('archive',{evidenceIds:[id]})
  assert.equal((await run('changeTag',{tag:'旧',name:'新'})).result.count,1)
  assert.deepEqual((await call('search',{kind:'tag'})).items,[{name:'新',count:1}])
  await run('changeTag',{tag:'新',removeTags:true})
  assert.deepEqual((await call('read',{kind:'evidence',id})).tags,[])
})

test('个人模板可无面板建卡，旧模板只导入一次，冲突不覆盖',async t=>{
  const {call,run,keys}=await setup(t)
  const legacy=[{id:'personal:abc',name:'个人模板',columns:'时间',instruction:'测试'}]
  const old=await researchAction({library:'',action:'templates',legacy})
  const item=(await run('createTemplate',{name:'临床',fields:['入组','结局'],instruction:'原文'})).result.template
  await assert.rejects(researchAction({library:'',action:'templates-save',previous:old,next:[]}),/变化/)
  await run('updateTemplate',{id:item.id,name:'临床研究',fields:['人数']})
  const list=await researchAction({library:'',action:'templates',legacy})
  assert.equal(list[1].name,'临床研究')
  assert.equal((await call('search',{kind:'template',query:'临床'})).items[0].instruction,'原文')
  const plan=await call('plan',{operation:'card',template:'临床研究',paperKeys:[keys[0]]})
  assert.deepEqual(plan.preview.fields,['人数'])
  await researchAction({library:'',action:'templates-save',previous:list,next:[]})
  assert.deepEqual(await researchAction({library:'',action:'templates',legacy}),[])
})

test('卡片字段、条件、修订、锁定、恢复和出处不绕过复核',async t=>{
  const {call,card,read,run,data,keys}=await setup(t)
  const {id}=(await card()).result.first
  const w=await read(id)
  const target={id,rows:[w.rows[0].id],fields:['人数']}
  const edit=async(operation,args={})=>{
    const result=await run(operation,{...target,rev:(await read(id)).rev,...args})
    assert.equal(result.state,'done',result.error)
    return (await read(id)).rows[0].cells[0]
  }
  const stale=await call('plan',{operation:'editCell',...target,rev:w.rev,value:'不得覆盖'})
  await edit('editCell',{value:'108'})
  await assert.rejects(call('run',{task:stale.task}),/版本/)
  await edit('lockCell',{locked:true})
  await assert.rejects(edit('editCell',{value:'12'}),/锁定/)
  await edit('lockCell',{locked:false})
  const cell=await edit('restoreCell',{index:0})
  assert.equal(cell.value,'120')
  assert.equal(cell.state,'pending')
  const e=(await run('evidence',{origin:{kind:'abstract',quote:data.source,sourceKey:keys[0]}})).result
  const linked=await edit('linkEvidence',{evidenceIds:[e.id]})
  assert.equal(linked.additionalProofs[0].evidenceId,e.id)
  assert.equal((await edit('removeProof',{index:0})).proof.evidenceId,e.id)
  await assert.rejects(edit('removeProof',{index:0}),/至少保留/)
  await run('addFields',{id,rev:(await read(id)).rev,fields:['随访']})
  await run('addRow',{id,rev:(await read(id)).rev,rows:target.rows,subject:'12个月'})
  assert.equal((await read(id)).rows[1].cells[1].state,'missing')
})

test('精确映射与反向引用、处理记录、拆分、另存和解绑',async t=>{
  const {run,call,card,read}=await setup(t)
  const c=await read((await card()).result.first.id)
  const mappings=[{card:c.id,rev:c.rev,cardRow:c.rows[0].id,cardField:'人数',subject:'试验组',field:'样本'}]
  const m=await run('matrix',{name:'对照',fields:['样本'],mappings})
  const w=await read(m.result.id)
  assert.equal(w.rows[0].cells[0].value,'120')
  assert.equal((await call('read',{kind:'uses',id:c.id})).items[0].field,'样本')
  const target={id:w.id,rev:w.rev,rows:[w.rows[0].id]}
  const changed=await run('editRow',{...target,study:'研究一',rationale:'同一试验',subject:'短期',excludeReason:'待核'})
  const split=await run('addRow',{...target,rev:changed.result.rev,subject:'远期'})
  assert.equal((await read(w.id)).rows[1].decision.study,'研究一')
  assert.equal((await call('read',{kind:'log',id:w.id})).total,3)
  const copy=await run('copyMatrix',{id:w.id,rev:split.result.rev,fields:['样本','疗效'],mode:'pair',criteria:'随访'})
  const newer=await read(copy.result.id)
  assert.notEqual(newer.id,w.id)
  assert.equal(newer.rows[0].cells[0].value,'120')
  assert.equal(newer.rows[0].decision.checked,false)
  assert.equal(newer.rule.criteria,'随访')
  await run('unlinkCard',{...target,rev:split.result.rev,fields:['样本']})
  assert.equal((await read(w.id)).rows[0].decision.links[0],null)
})

test('已确认发现反向建卡，导入校验目录、内容和审批时版本',async t=>{
  const {call,run,read,save,keys}=await setup(t)
  const {id}=(await run('matrix',{name:'验证',fields:['人数'],paperKeys:[keys[0]]})).result
  const w=await read(id)
  w.rows[0].cells[0].state='confirmed'
  const saved=await save(w)
  const result=await run('cardFromMatrix',{id,rev:saved.rev,rows:[w.rows[0].id],fields:w.fields})
  assert.equal((await read(id)).rows[0].decision.links[0].card,result.result.card.id)
  const {filename,path}=await call('export',{id,format:'json'})
  await assert.rejects(call('import',{filename:'../'+filename}),/文件名/)
  await symlink(path,path+'.json')
  await assert.rejects(call('import',{filename:filename+'.json'}))
  const {task}=await call('import',{filename})
  const copied=await call('run',{task})
  assert.notEqual(copied.result.id,id)
  assert.equal((await read(copied.result.id)).rows[0].cells[0].state,'pending')
  const next=await call('import',{filename})
  await writeFile(path,(await readFile(path,'utf8'))+' ')
  assert.match((await call('run',{task:next.task})).error,/文件已变化/)
})

test('卡片新建和更新笔记共享回执，拒绝覆盖用户修改',async t=>{
  const {call,run,card,keys,data}=await setup(t)
  const {id,rev}=(await card()).result.first
  const create={id,rev,noteMode:'create'}
  await assert.rejects(run('writeNote',create),/写入权限/)
  data.writable=true
  const original=globalThis.fetch
  const key='FBCE2345'
  let version=1,note='',writes=0
  globalThis.fetch=async (url,options={})=>{
    const path=new URL(url).pathname
    if(path==='/api/') return new Response('',{headers:{'zotero-server-id':'knowledge-mock'}})
    if(path==='/api/local/authorize') return Response.json({key:'mock-only',remember:false})
    if(options.method==='POST'&&path.endsWith('/items')){
      note=JSON.parse(options.body)[0].note
      writes++
      return Response.json({successful:{0:{key,version}}})
    }
    if(path.endsWith('/items/'+key)){
      if(options.method==='PATCH'){
        assert.equal(new Headers(options.headers).get('If-Unmodified-Since-Version'),String(version))
        note=JSON.parse(options.body).note
        version++
        writes++
        return new Response(null,{status:204})
      }
      return Response.json({key,version,data:{itemType:'note',note,parentItem:keys[0]}})
    }
    return original(url,options)
  }
  await authorize()
  const made=await run('writeNote',create)
  assert.equal(made.state,'done',made.error)
  assert.match(note,/120/)
  const update={id,rev,noteMode:'update'}
  assert.equal((await run('writeNote',update)).result.note.version,2)
  assert.equal((await call('read',{id,history:true})).noteReceipt.version,2)
  version++
  assert.match((await run('writeNote',update)).error,/未覆盖/)
  assert.equal(writes,2)
})

test('旧表另存新版保留原表，精确追加按证据版本拦截过期计划',async t=>{
  const {run,call,read,save,keys,data}=await setup(t)
  const m=(await run('matrix',{name:'旧表',paperKeys:[keys[0]],fields:['发现'],source:'none'})).result
  const original=await read(m.id)
  const old=await save({...original,id:'',rev:0,rule:undefined})
  const copied=(await run('copyMatrix',{id:old.id,rev:old.rev,mode:'single',unit:'人',criteria:'同人群'})).result
  assert.equal((await read(old.id)).rule,undefined)
  assert.equal((await read(copied.id)).rule.unit,'人')
  const {id}=(await run('evidence',{origin:{kind:'abstract',quote:data.source,sourceKey:keys[1]}})).result
  const args={id:copied.id,rev:copied.rev,mappings:[{field:'发现',evidenceIds:[id]}]}
  const {task}=await call('plan',{operation:'append',...args})
  await run('tags',{evidenceIds:[id],tags:['例子']})
  await assert.rejects(call('run',{task}),/证据已更新/)
  const added=await run('append',args)
  assert.equal(added.result.rows,2)
  assert.equal((await read(copied.id)).rows[1].cells[0].proof.evidenceId,id)
  await assert.rejects(run('changeTag',{tag:'例子',name:'局部',paperKeys:keys}),/不接受/)
  await assert.rejects(run('writeNote',{id:m.id,rev:m.rev,noteMode:'create',fields:['发现']}),/不接受/)
})

test('审批与预览用中文变更摘要，拒绝时不改数据，过期计划不覆盖',async t=>{
  const {call,run,read,keys,data}=await setup(t)
  const {id}= (await run('card',{paperKeys:[keys[0]],fields:['人数'],source:'abstract'})).result.first
  const w=await read(id)
  const target={id,rows:[w.rows[0].id],fields:['人数']}
  const plan=await call('plan',{operation:'editCell',...target,rev:w.rev,value:'108'})
  assert.match(plan.preview.summary,/人数\n值　120 → 108/)
  assert.doesNotMatch(plan.preview.summary,/":"|\{"/)
  data.allow=false
  await assert.rejects(call('run',{task:plan.task}),/拒绝/)
  assert.equal((await read(id)).rows[0].cells[0].value,'120')
  data.allow=true
  await call('run',{task:plan.task})
  assert.match(data.approvals.at(-1),/^修订字段 · 我的文库\n[\s\S]*人数\n值　120 → 108/)
  const e=(await run('evidence',{origin:{kind:'abstract',quote:data.source,sourceKey:keys[0]}})).result
  const linked=await call('plan',{operation:'linkEvidence',...target,rev:(await read(id)).rev,evidenceIds:[e.id]})
  assert.match(linked.preview.summary,/关联证据　文献ABCDEFGH 「共入组120人，最终纳入108人。」/)
  assert.doesNotMatch(linked.preview.summary,new RegExp(e.id))
  const stale=await call('plan',{operation:'editCell',...target,rev:(await read(id)).rev,value:'96'})
  await call('run',{task:linked.task})
  await assert.rejects(call('run',{task:stale.task}),/版本|更新/)
  assert.equal((await read(id)).rows[0].cells[0].value,'108')
})
