import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { openStore } from '../lib/research/store.js'
import { researchAction } from '../lib/research/service.js'
import { parseSuggestions } from '../lib/research/extract.js'
import { runInLibrary } from '../lib/zotero/config.js'
import { canReuse, replaceValue, stateLabel, emptyCell } from '../lib/research/work.js'

const paper = { key: 'ABCDEFGH', title: '研究甲', year: '2026', creators: '张' }
const source = {
  kind: 'abstract',
  key: paper.key,
  revision: 'a',
  label: '摘要',
  content: '样本共 20 例。甲甲',
  selected: '样本共 20 例。甲甲',
}
function modelRows(quote, value = '20 例') {
  return JSON.stringify({ rows: [{ subject: '全文', cells: [{ field: '样本', value, quote, source: 1 }] }] })
}
const sample = (...args) => parseSuggestions(modelRows(...args), ['样本'], [source], 'mock')[0].cells[0]
test('AI 摘录只接受范围内唯一命中，数值冲突提示人工核对', () => {
  assert.equal(sample('甲').state, 'missing')
  assert.equal(sample('不存在').state, 'missing')
  assert.equal(sample('20 例').state, 'pending')
  assert.ok(sample('20 例', '30 例').warning)
  assert.throws(() => parseSuggestions('bad', [], [], 'mock'), /JSON/)
})
async function isolate(t) {
  const prev = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), 'zot-work-'))
  process.env.DSH_HOME = home
  t.after(async () => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    await rm(home, { recursive: true, force: true })
  })
}
const request = (action, args = {}) => researchAction({ action, library: '', ...args })
const save = (work) => request('save', { work })
const draft = () => ({
  rev: 0,
  kind: 'card',
  library: '',
  name: '实验',
  instruction: '',
  fields: ['样本', '方法'],
  rows: [{ id: 'a', paper, subject: '全文', cells: [sample('20 例'), emptyCell()] }],
})
test('数值不匹配时允许人工确认原值与修订值，复开保留确认，退回待核后重新提醒', async (t) => {
  await isolate(t)
  const w = draft()
  const initial = sample('20 例', '20 例、30 例、40 例')
  assert.match(initial.warning, /30、40/)
  assert.equal(canReuse(initial), false)
  w.rows[0].cells[0] = initial
  let card = await save(w)
  for (const value of [initial.value, '修订为 35 例']) {
    const c = card.rows[0].cells[0]
    card.rows[0].cells[0] = replaceValue(c, { ...c, value, state: 'confirmed' })
    await save(card)
    card = (await request('open', { id: card.id })).work
    const confirmed = card.rows[0].cells[0]
    assert.equal(confirmed.value, value)
    assert.equal(confirmed.state, 'confirmed')
    assert.equal(confirmed.warning, undefined)
    assert.equal(confirmed.history[0].state, c.state)
    assert.equal(confirmed.history[0].warning, c.warning)
    assert.equal(canReuse(confirmed), true)
    const [info] = await request('list')
    assert.equal(info.confirmed, 1)
    assert.equal(info.issues, 0)
  }
  const cell = card.rows[0].cells[0]
  cell.state = 'pending'
  assert.match((await save(card)).rows[0].cells[0].warning, /35/)
})
test('人工确认仍要求有内容和出处', async (t) => {
  await isolate(t)
  const w = draft()
  const c = w.rows[0].cells[0]
  c.state = 'confirmed'
  c.value = ' '
  await assert.rejects(save(w), /字段值/)
  c.value = '35 例'
  delete c.proof
  await assert.rejects(save(w), /核对原文/)
})
test('卡片和矩阵独立修订、复开、冲突保护、归档和跨库隔离', async (t) => {
  await isolate(t)
  const card = await save(draft())
  const id = card.id
  await assert.rejects(save(draft()), /已有/)
  const matrix = await save({ ...card, rev: 0, kind: 'matrix' })
  const view = { row: 'a', col: 1, hidden: ['样本'] }
  await request('open', { id, view, rev: 1 })
  const c = card.rows[0].cells[0]
  card.rows[0].cells[0] = replaceValue(c, { ...c, state: 'confirmed', locked: true })
  const next = await save(card)
  await assert.rejects(save(card), /另一窗口/)
  const reopened = await request('open', { id })
  assert.deepEqual(reopened.view, view)
  assert.equal(reopened.work.rows[0].cells[0].history[0].state, 'pending')
  assert.equal(reopened.work.rows[0].cells[0].locked, true)
  assert.equal((await request('open', { id: matrix.id })).work.rows[0].cells[0].state, 'pending')
  assert.equal((await request('list')).find((w) => w.id === id).confirmed, 1)
  await runInLibrary('group:12', async () => {
    await assert.rejects(request('list'), /不匹配/)
    assert.deepEqual(await request('list', { library: 'group:12' }), [])
  })
  await save({ ...next, archived: true })
  await save(draft())
  const db = await openStore()
  try {
    assert.deepEqual(db.db.prepare('pragma foreign_key_check').all(), [])
  } finally {
    db.close()
  }
})
test('旧证据库升级前备份，绑定摘录须匹配论文、版本和原文，失败时回滚', async (t) => {
  await isolate(t)
  const store = await openStore()
  const dir = dirname(store.db.location())
  const q = sample('20 例').proof
  const entry = { ...q, kind: 'selection', paperKey: paper.key, sourceKey: 'BCDEFGHJ', id: 'x', versionNumber: 1 }
  store.db.prepare('insert into evidence values(?,?,?,?)').run('', 'x', 1, JSON.stringify(entry))
  store.db.exec('pragma foreign_keys=off; drop view artifact_current')
  for (const { name } of store.db
    .prepare(
      "select name from sqlite_master where type='table' and name not in ('evidence','evidence_links') and name not like 'sqlite_%'",
    )
    .all())
    store.db.exec('drop table "' + name + '"')
  store.db.exec('pragma user_version=1')
  store.close()
  const w = draft()
  const proof = (w.rows[0].cells[0].proof = {
    ...q,
    kind: 'fulltext',
    key: entry.sourceKey,
    evidenceId: 'x',
    evidenceRev: 1,
    quote: '错误',
  })
  await assert.rejects(save(w), /不匹配/)
  await access(join(dir, 'research-v1.backup.sqlite'))
  proof.quote = q.quote
  const card = await save(w)
  const db = await openStore()
  try {
    assert.equal(db.db.prepare('pragma user_version').get().user_version, 4)
    assert.deepEqual(
      db.usages('x').map((u) => u.key),
      [card.id],
    )
  } finally {
    db.close()
  }
})
test('模型预览与提取之间拒绝材料漂移，模拟 DSH 流式回复', async (t) => {
  await isolate(t)
  const fetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = fetch
  })
  let abstractNote = source.content,
    calls = 0,
    response = modelRows('20 例')
  globalThis.fetch = async (url) =>
    new URL(url).pathname.endsWith('/' + paper.key)
      ? Response.json({
          key: paper.key,
          version: 1,
          data: { itemType: 'journalArticle', title: paper.title, abstractNote },
        })
      : Response.json([])
  const args = {
    library: '',
    paper,
    fields: ['样本'],
    plan: { source: 'abstract' },
    model: 'm',
    provider: 'p',
    instruction: '',
  }
  const llm = () => ({
    listProviders: () => [{ id: 'p' }],
    prepareCall: async () => ({
      stream: async function* () {
        calls++
        yield { type: 'text-delta', text: response }
      },
    }),
  })
  const { token } = await request('preview', args)
  const run = () => researchAction({ ...args, action: 'extract', token }, llm)
  abstractNote += '变更'
  await assert.rejects(run(), /变化/)
  assert.equal(calls, 0)
  abstractNote = source.content
  assert.equal((await run()).rows[0].cells[0].proof.quote, '20 例')
  assert.equal(calls, 1)
  response = modelRows('', '')
  const missing = (await run()).rows[0].cells[0]
  assert.equal(missing.state, 'missing')
  assert.equal(missing.reason, '所选材料未报告')
  response = modelRows('原文没有此句')
  await assert.rejects(run(), /可核验/)
  response = JSON.stringify({ rows: [{ subject: '全文', cells: [] }] })
  await assert.rejects(run(), /可核验/)
})

test('模型选择遵循 DSH 配置的渠道与模型，保留其他可用选项', async () => {
  const llm = () => ({
    listProviders: () => [{ id: 'api' }, { id: 'account' }],
    listModels: async () => [{ id: 'flash' }, { id: 'pro' }],
  })
  const configured = { provider: 'account', model: 'pro' }
  const options = await researchAction({ library: '', action: 'models' }, llm, undefined, () => configured)
  assert.deepEqual(options[0], configured)
  assert.equal(options.length, 4)
})

async function mockAbstract(t) {
  await isolate(t)
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = async url => new URL(url).pathname.endsWith('/' + paper.key)
    ? Response.json({ key: paper.key, version: 1,
        data: { itemType: 'journalArticle', title: paper.title, abstractNote: source.content } })
    : Response.json([])
  const { hash } = await import('../lib/research/store.js')
  const w = draft()
  const c = w.rows[0].cells[0]
  c.proof.revision = hash(source.content)
  const store = await openStore()
  t.after(() => store.close())
  return { w, c, store }
}
const confirm = (work, auto = false) => request('save', { work, confirm: { row: 0, col: 0, auto } })

test('仅人工确认时自动保存，关闭时复用，卡片与矩阵共用出处，冲突回滚', async t => {
  const { w, c, store } = await mockAbstract(t)
  const pending = await save(w)
  assert.equal(store.paperEvidence(paper.key).length, 0)
  await assert.rejects(confirm(pending, true), /确认/)
  pending.rows[0].cells[0].state = 'confirmed'
  const plain = await confirm(pending)
  assert.equal(plain.rows[0].cells[0].proof.evidenceId, undefined)
  await assert.rejects(confirm(pending, true), /另一窗口/)
  assert.equal(store.paperEvidence(paper.key).length, 0)
  const card = await confirm(plain, true)
  const [entry] = store.paperEvidence(paper.key)
  assert.equal(card.rows[0].cells[0].proof.evidenceId, entry.id)
  assert.equal(entry.status, 'pending')
  c.state = 'confirmed'
  w.kind = 'matrix'
  const copies = await Promise.all([confirm(w), confirm(w, true)])
  for (const m of copies) assert.equal(m.rows[0].cells[0].proof.evidenceId, entry.id)
  assert.equal(store.paperEvidence(paper.key).length, 1)
  assert.equal(store.usages(entry.id).length, 3)
  store.write({ id: entry.id, expectedVersion: 1, archived: true })
  await assert.rejects(confirm(card, true), /归档/)
  await assert.rejects(confirm(w, true), /归档/)
  assert.equal(store.paperEvidence(paper.key).length, 1)
})

test('精读额外材料按文献过滤，保留证据原始偏移及版本，预览后撤回拒绝发给模型', async t => {
  const { w, c, store } = await mockAbstract(t)
  c.state = 'confirmed'
  const card = await confirm(w, true)
  const id = card.rows[0].cells[0].proof.evidenceId
  const entry = store.write({ id, expectedVersion: 1, status: 'confirmed', judgment: '不发送的个人判断' })
  const { id: ignored, ...other } = entry
  store.write({}, { ...other, paperKey: 'BCDEFGHJ' })
  const counts = await request('evidence-counts', { keys: [paper.key] })
  assert.deepEqual(counts[paper.key], { total: 1, confirmed: 1 })
  const args = { library: '', paper, fields: ['样本'], plan: { source: 'abstract' },
    model: 'm', provider: 'p', instruction: '' }
  assert.equal((await request('preview', args)).excerpts.length, 0)
  args.plan.savedEvidence = true
  const preview = await request('preview', args)
  assert.equal(preview.excerpts.length, 1)
  assert.doesNotMatch(JSON.stringify(preview), /不发送的个人判断/)
  let n = 0
  const llm = () => ({ listProviders: () => [{ id: 'p' }], prepareCall: async () => ({
    stream: async function* () {
      n++
      yield { type: 'text-delta', text: modelRows('20 例').replace('"source":1', '"source":' + n) }
    },
  }) })
  const run = () => researchAction({ ...args, action: 'extract', token: preview.token }, llm)
  for (let i = 0; i < 2; i++) {
    const next = (await run()).rows[0].cells[0]
    assert.equal(next.proof.evidenceId, id)
    assert.equal(next.proof.evidenceRev, 2)
    assert.equal(next.proof.start, entry.start)
    assert.equal(next.state, 'pending')
  }
  store.write({ id, expectedVersion: 2, status: 'rejected' })
  await assert.rejects(run(), /变化/)
  assert.equal(n, 2)
  assert.equal((await request('evidence-counts', { keys: [paper.key] }))[paper.key].total, 0)
})

test('撤销证据确认影响当前发现，修改标签无影响，换绑出处后不可继续复用', async t => {
  const { w, c, store } = await mockAbstract(t)
  c.state = 'confirmed'
  const card = await confirm(w, true)
  const id = card.rows[0].cells[0].proof.evidenceId
  const read = async () => (await request('open', { id: card.id })).work.rows[0].cells[0]
  store.write({ id, expectedVersion: 1, status: 'confirmed' })
  store.write({ id, expectedVersion: 2, tags: ['样本'] })
  assert.equal((await read()).state, 'confirmed')
  store.write({ id, expectedVersion: 3, status: 'pending' })
  assert.equal((await read()).state, 'pending')
  assert.equal(canReuse(await read()), false)
  store.write({ id, expectedVersion: 4, status: 'confirmed' })
  const { status, ...snapshot } = store.get(id)
  store.write({ id, expectedVersion: 5 }, { ...snapshot, quote: '样本', start: 0, end: 2 })
  const stale = await read()
  assert.equal(stale.state, 'pending')
  assert.equal(stale.proof.quote, '20 例')
  assert.equal(stale.value, '20 例')
})

test('卡片模板按库和稳定 ID 保存版本，字段顺序、修改、重命名独立于发现和卡片版本', async t => {
  await isolate(t)
  const {loadWork} = await import('../lib/research/artifacts.js')
  const {cardFor, cardsByPaper} = await import('../lib/research/work.js')
  const db = await openStore()
  t.after(() => db.close())
  const template = {id: 'personal:test', name: '样本分析'}
  const first = await save({...draft(), template: {...template, rev: 99}})
  assert.deepEqual(first.template, {...template, rev: 1})
  const edited = await save({...first, name:'修订卡片', template: undefined})
  assert.deepEqual(edited.template, first.template)
  const reordered = await save({...edited, fields: [...edited.fields].reverse(),
    rows: edited.rows.map(r => ({...r, cells:[...r.cells].reverse()}))})
  assert.equal(reordered.template.rev, 2)
  const next = await save({...reordered, instruction:'只看外部验证'})
  assert.equal(next.template.rev, 3)
  assert.deepEqual(loadWork(db, first.id, 1).template, first.template)
  const names = db.db.prepare(`SELECT f.name FROM template_field tf JOIN field f
    ON f.library=tf.library AND f.id=tf.field_id AND f.rev=tf.field_rev
    WHERE tf.library='' AND tf.template_id=? AND tf.template_rev=2 ORDER BY tf.ordinal`).all(template.id)
  assert.deepEqual(names.map(x => x.name), reordered.fields)
  const other = draft()
  other.rows[0].paper = {...paper, key:'BCDEFGHJ'}
  const same = await save({...other, template})
  assert.equal(same.template.rev, 1)
  await assert.rejects(save({...draft(),template:{id:'personal:second',name:'另一模板'}}), /已有精读卡片/)
  await save({...next,archived:true})
  const renamed = await save({...draft(),template:{...template,name:'新名称'}})
  assert.equal(renamed.template.rev, 4)
  const list = await request('list')
  assert.deepEqual(cardFor(list,paper.key).template, renamed.template)
  const archived = await save({...renamed,archived:true})
  const second = await save({...draft(),template:{id:'builtin:methods',name:'研究方法分析'}})
  await assert.rejects(save({...archived,archived:false}), /已有精读卡片/)
  // Simulate the future policy in SQLite only, while the application still blocks duplicate cards.
  db.db.prepare("UPDATE artifact SET body=json_set(body,'$.archived',0) WHERE id=? AND rev=?")
    .run(archived.id,archived.rev)
  const all = await request('list')
  assert.equal(cardsByPaper(all).get(paper.key).length, 2)
  assert.equal(cardFor(all,paper.key), undefined)
  assert.equal(cardFor(all,paper.key,{id:renamed.id}).id, renamed.id)
  assert.equal(cardFor(all,paper.key,{templateId:template.id}).id, renamed.id)
  assert.equal(cardFor(all,paper.key,{templateId:'builtin:methods'}).id, second.id)
  assert.equal(cardFor(all,paper.key,{id:same.id}), undefined)
  assert.equal(db.db.prepare('pragma foreign_key_check').get(), undefined)
})

test('旧 v3 库自动备份并补齐每版卡片模板，保留原始卡片数据和矩阵', async t => {
  await isolate(t)
  const one = await save(draft())
  const two = await save({...one,name:'更名'})
  const three = await save({...two,instruction:'修改指令'})
  const matrix = await save({...draft(),kind:'matrix'})
  const old = await openStore()
  const dir = dirname(old.db.location())
  old.db.exec(`UPDATE artifact SET template_id=NULL,template_rev=NULL;
    DELETE FROM template_field; DELETE FROM template; DROP INDEX card_template_lookup; PRAGMA user_version=3`)
  const before = old.db.prepare('SELECT id,rev,body FROM artifact ORDER BY id,rev').all()
  old.close()
  const store = await openStore()
  t.after(() => store.close())
  await access(join(dir,'research-v3.backup.sqlite'))
  const {loadWork} = await import('../lib/research/artifacts.js')
  assert.equal(store.db.prepare('pragma user_version').get().user_version,4)
  assert.deepEqual(store.db.prepare('SELECT id,rev,body FROM artifact ORDER BY id,rev').all(),before)
  const initial = loadWork(store,one.id,1)
  assert.equal(initial.template.id,'legacy:'+one.id)
  assert.deepEqual(initial.template,loadWork(store,two.id,2).template)
  const current = loadWork(store,three.id)
  assert.notEqual(current.template.rev,initial.template.rev)
  assert.equal(loadWork(store,matrix.id).template,undefined)
  assert.deepEqual((await save(current)).template,current.template)
  assert.equal(store.db.prepare('pragma foreign_key_check').get(),undefined)
})

test('个人记录与驳回不再带数值待核，退回待复核后重新提醒', async (t) => {
  await isolate(t)
  const {loadWork} = await import('../lib/research/artifacts.js')
  const store = await openStore()
  t.after(() => store.close())
  const w = draft()
  w.rows[0].cells[0] = sample('20 例', '20 例、30 例')
  let card = await save(w)
  assert.match(card.rows[0].cells[0].warning, /30/)
  for (const state of ['personal', 'rejected']) {
    card.rows[0].cells[0] = replaceValue(card.rows[0].cells[0], { ...card.rows[0].cells[0], state })
    card = await save(card)
    assert.equal(card.rows[0].cells[0].state, state)
    assert.equal(card.rows[0].cells[0].warning, undefined)
    assert.equal((await request('list')).find((x) => x.id === card.id).issues, 0)
    assert.equal(loadWork(store, card.id).rows[0].cells[0].warning, undefined)
  }
  card.rows[0].cells[0] = replaceValue(card.rows[0].cells[0], { ...card.rows[0].cells[0], state: 'pending' })
  card = await save(card)
  assert.match(card.rows[0].cells[0].warning, /30/)
  // Older snapshots that stored warnings on non-pending cells are cleared on load.
  const body = JSON.stringify({ ...card.rows[0].cells[0], state: 'personal' })
  store.db.prepare('UPDATE finding SET body=? WHERE id=(SELECT finding_id FROM cell WHERE artifact_id=? AND rev=? AND row_id=?)')
    .run(body, card.id, card.rev, card.rows[0].id)
  assert.equal(loadWork(store, card.id).rows[0].cells[0].warning, undefined)
})

test('显示标签：只有待复核的数值冲突显示数值待核', () => {
  const base = sample('20 例', '20 例、30 例')
  assert.ok(base.warning)
  assert.equal(stateLabel(base), '数值待核')
  assert.equal(stateLabel({ ...base, state: 'personal' }), '个人记录')
  assert.equal(stateLabel({ ...base, state: 'rejected' }), '已驳回')
  assert.equal(stateLabel({ ...base, warning: undefined }), '待复核')
  assert.equal(stateLabel({ ...base, state: 'confirmed' }), '已确认')
  assert.equal(stateLabel(emptyCell()), '缺失')
})
