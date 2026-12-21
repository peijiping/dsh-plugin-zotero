import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Readable } from 'node:stream'
import { createHandler } from '../lib/host/router.js'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { evidenceAction, positions } from '../lib/research/evidence.js'
import { Store, openStore } from '../lib/research/store.js'
import { readEvidence, registerResearchTools } from '../lib/host/research-tools.js'
import { cleanExpiredReviewEvidence, saveReviewEvidence } from '../lib/zotero/review-evidence.js'
import { getSettings, runInLibrary, setSettingsReader } from '../lib/zotero/config.js'

test('保留索引中的空白、重复位置和 UTF-16 偏移', () => {
  assert.deepEqual(positions('😀Ａ\nB，AB','AB'), [[2,5],[6,8]])
  assert.deepEqual(positions('aaaa','aaa'), [[0,3],[1,4]])
  assert.deepEqual(positions('😀','😀'), [[0,2]])
})

test('SQLite 证据、模型读取和原文复核', async t => {
  const home = await mkdtemp(join(tmpdir(),'dsh-research-'))
  const previous = process.env.DSH_HOME
  const settings = getSettings()
  const original = globalThis.fetch
  process.env.DSH_HOME = home
  t.after(async () => {
    globalThis.fetch = original
    setSettingsReader(() => settings)
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home,{recursive:true,force:true})
  })
  const paperKey = 'ABCDEFGH', attachmentKey = 'BCDEFGHJ'
  const records = {
    [paperKey]: {itemType:'journalArticle',title:'研究甲'},
    [attachmentKey]: {itemType:'attachment',parentItem:paperKey},
    CDEFGHJK: {itemType:'note',parentItem:paperKey,note:'<p>笔记原文</p>'},
    DEFGHJKL: {itemType:'annotation',parentItem:attachmentKey,annotationType:'highlight',
      annotationText:'高亮原文',annotationComment:'作者意见',annotationPosition:JSON.stringify({pageIndex:2,rects:[[1,2,3,4]]})},
  }
  let content = 'before target after'
  globalThis.fetch = async input => {
    const {pathname} = new URL(input)
    const [,key,tail] = pathname.match(/items\/(\w+)(.*)$/u)
    if (tail === '/fulltext') return Response.json({content: pathname.includes('/groups/') ? 'group content' : content})
    return records[key] ? Response.json({key,version:1,data:records[key]}) : new Response('',{status:404})
  }
  const request = (action,values) => evidenceAction({action,...values})
  async function save(source, extra={}) {
    const result = await request('preview',{source})
    assert.equal(result.matches.length,1)
    return request('save',{source,token:result.matches[0].token,...extra})
  }
  await t.test('摘要摘录复用相同位置，拒绝错误来源和失效预览，重新绑定保留旧版', async () => {
    records[paperKey].abstractNote = '摘要开头 目标原文 结尾'
    const src = {kind:'abstract', sourceKey:paperKey, paperKey, quote:'目标原文'}
    const first = await save(src, {reuse:true})
    assert.equal(first.start, 5)
    assert.equal((await save(src, {reuse:true})).id, first.id)
    assert.equal((await request('list',{kind:'abstract'})).total, 1)
    await assert.rejects(save({...src, sourceKey:attachmentKey}), /主条目/)
    const before = await request('preview',{source:src})
    records[paperKey].abstractNote = '新摘要 目标原文 结尾'
    await assert.rejects(request('save',{source:src,token:before.matches[0].token}), /已变化/)
    const check = await request('preview',{id:first.id})
    assert.match(check.reason, /重新绑定/)
    const next = await request('save',{id:first.id, expectedVersion:1, token:check.matches[0].token})
    assert.equal(next.start, 4)
    assert.equal((await request('detail',{id:first.id})).history[1].before,'摘要开头 ')
    await request('remove',{id:first.id,expectedVersion:2})
  })
  const selection = {kind:'selection',sourceKey:attachmentKey,paperKey,quote:'target'}
  const first = await save(selection,{judgment:'重要',field:'有效性',status:'confirmed'})
  assert.equal(first.before,'before ')
  assert.equal(first.after,' after')
  assert.equal(first.status,'pending')
  const id = first.id
  const route = createHandler()
  async function send(headers,library='') {
    const req = Object.assign(Readable.from([JSON.stringify({action:'detail',id})]),{
      url:'/dsh-zotero/api/research-evidence?library='+library,method:'POST',
      headers:{host:'localhost','content-type':'application/json',...headers},
    })
    const response = {}
    await route(req,{writeHead:status=>response.status=status,end:data=>response.body=JSON.parse(data)})
    return response
  }
  assert.equal((await send({})).status,403)
  const intent = {'x-dsh-zotero-write':'1'}
  assert.equal((await send({...intent,'sec-fetch-site':'cross-site'})).status,403)
  assert.equal((await send(intent,'group:7')).status,400)
  assert.equal((await send(intent)).body.data.history[0].quote,first.quote)
  await request('preview',{id})
  assert.equal((await request('detail',{id})).history[0].status,'pending')
  await request('edit',{id,expectedVersion:1,status:'confirmed'})
  await assert.rejects(request('edit',{id,expectedVersion:1,status:'rejected'}),/已更新/)
  const tools = new Map()
  const dispose = registerResearchTools({tools:{register(def){tools.set(def.name,def);return () => tools.delete(def.name)}}})
  const result = await tools.get('zotero_research_search').execute({
    kind: 'evidence',
    field: '有效性',
    status: 'confirmed',
    query: '研究',
  })
  const searched = JSON.parse(result.content[0].text)
  const item = searched.items[0]
  assert.equal(item.id, id)
  for (const key of ['rev', 'versionNumber', 'title', 'kind', 'status', 'excerpt', 'paperKey', 'tags', 'url'])
    assert.ok(key in item, key)
  assert.equal(searched.library, '')
  assert.match(item.url, /kind=evidence/)
  // 带 evidenceKind/tag 与不带筛选返回同一种条目字段集合，可传 field 也不再换结构
  const byTag = JSON.parse(
    (await tools.get('zotero_research_search').execute({ kind: 'evidence', evidenceKind: 'selection' })).content[0].text,
  )
  assert.ok(byTag.items.length > 0)
  assert.deepEqual(Object.keys(byTag.items[0]).sort(), Object.keys(item).sort())
  const data = await readEvidence('zotero_extract_evidence', { ids: [id], fields: ['quote', 'judgment'] })
  assert.equal(data[0].quote, 'target')
  assert.equal(data[0].judgment, '重要')
  assert.equal(data[0].rev, data[0].versionNumber)
  assert.match(data[0].url, /kind=evidence/)
  assert.ok(!('before' in data[0]))
  await assert.rejects(readEvidence('zotero_extract_evidence',{ids:[id],library:'group:7'}))
  await assert.rejects(readEvidence('zotero_extract_evidence',{ids:[id],fields:['__proto__']}))
  dispose()
  assert.equal(tools.size,0)
  const note = await save({kind:'note',sourceKey:'CDEFGHJK'})
  assert.equal(note.quote,'笔记原文')
  const mark = await save({kind:'annotation',sourceKey:'DEFGHJKL'})
  const [extracted] = await readEvidence('zotero_extract_evidence',{ids:[mark.id]})
  assert.equal(extracted.zoteroLink,'zotero://open-pdf/library/items/BCDEFGHJ?page=3&annotation=DEFGHJKL')
  assert.equal(mark.page,3)
  assert.equal(mark.annotationComment,'作者意见')
  assert.deepEqual(mark.rects,[[1,2,3,4]])
  delete records.DEFGHJKL
  await assert.rejects(request('preview',{id:mark.id}))
  assert.equal((await request('detail',{id:mark.id})).history[0].quote,'高亮原文')
  for (const [char,library,excerpt] of [['a','','target'],['b','group:7','group']]) {
    const run = char.repeat(24)
    const start = library ? 0 : 7
    await saveReviewEvidence(run,[{id:'Z1.1',library,key:paperKey,attachmentKey,revision:'a'.repeat(64),
      start,end:start+excerpt.length,excerpt}])
    const source = {kind:'review',run,citation:'Z1.1'}
    const entry = await runInLibrary(library,()=>save(source))
    assert.equal(entry.quote,excerpt)
    if (library) await assert.rejects(request('preview',{source}),/文库/)
    const file = join(home,'storages','dsh-plugin-zotero','review-evidence',run+'.json')
    await utimes(file,new Date(0),new Date(0))
    await cleanExpiredReviewEvidence()
    await assert.rejects(runInLibrary(library,()=>request('preview',{source})),/失效/)
    const script = `import {readEvidence} from './lib/host/research-tools.js'
      const [entry] = await readEvidence('zotero_extract_evidence',${JSON.stringify({ids:[entry.id],library})})
      process.stdout.write(entry.quote)`
    assert.equal(execFileSync(process.execPath,['--input-type=module','-e',script], {encoding:'utf8'}),excerpt)
    assert.equal((await runInLibrary(library,()=>request('preview',{id:entry.id}))).matches[0].quote,excerpt)
  }
  setSettingsReader(()=>({...settings,fulltextMaxBytes:4}))
  assert.equal((await request('preview',{id})).matches.length,0)
  setSettingsReader(()=>settings)
  content = 'target xx target'
  const duplicate = await request('preview',{id})
  assert.match(duplicate.reason,/重复/)
  assert.equal(duplicate.matches.length,2)
  const bound = await request('save',{source:selection,token:(await request('preview',{source:selection})).matches[1].token})
  assert.equal((await request('preview',{id:bound.id})).matches[0].start,10)
  content = 'updated text'
  await assert.rejects(request('save',{id,expectedVersion:2,token:duplicate.matches[1].token}),/变化/)
  const replacement = 'updated'
  const {matches} = await request('preview',{id,replacement})
  const updated = await request('save',{id,expectedVersion:2,replacement,token:matches[0].token})
  assert.equal(updated.status,'pending')
  assert.equal(updated.quote,'updated')
  assert.equal((await request('detail',{id})).history[1].quote,'target')
  const db = await openStore()
  try {
    const pinned = db.pin(id,{version:1,kind:'card',key:'test',label:'甲卡片'})
    assert.equal(pinned.quote,'target')
    assert.equal(db.usages(id)[0].label,'甲卡片')
  }
  finally { db.close() }
  await assert.rejects(request('remove',{id,expectedVersion:3}),/归档/)
  await request('edit',{id,expectedVersion:3,archived:true})
  assert.equal((await request('list',{archived:true})).items[0].id,id)
  await assert.rejects(readEvidence('zotero_extract_evidence',{ids:[id]}),/已归档/)
  await request('remove',{id:note.id,expectedVersion:1})
  await assert.rejects(request('detail',{id:note.id}))
  const tagged = await save({...selection,quote:'updated'},{tags:[' 病因 ','微生物','病因','']})
  assert.deepEqual(tagged.tags,['病因','微生物'])
  const found = await readEvidence('zotero_search_evidence',{tag:'微生物',query:'微生'})
  assert.deepEqual(found.items.map(item=>item.id),[tagged.id])
  assert.deepEqual(found.items[0].tags,tagged.tags)
  assert.deepEqual((await readEvidence('zotero_extract_evidence',{ids:[tagged.id],fields:['tags']}))[0].tags,tagged.tags)
  assert.equal((await request('tags')).find(t=>t.name==='微生物').count,1)
  await request('changeTag',{from:'病因',to:'微生物',count:1})
  assert.deepEqual((await request('detail',{id:tagged.id})).history.map(e=>e.tags),[['微生物'],tagged.tags])

})

test('证据标签兼容旧主题，按库管理，计数不受分页和历史版本影响', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec('CREATE TABLE evidence(library TEXT,id TEXT,version INTEGER,body TEXT,PRIMARY KEY(library,id,version))')
  const store = new Store(db,'user')
  const old = '病因、机制'
  for (const [library,id,field,archived] of [
    ['user','a',old,false],['user','b',old,true],['user','c','',false],['group:1','a',old,false],
  ]) {
    const entry = {library,id,field,archived,versionNumber:1,status:'confirmed'}
    db.prepare('INSERT INTO evidence VALUES(?,?,1,?)').run(library,id,JSON.stringify(entry))
  }
  assert.deepEqual(store.get('a').tags,[old])
  assert.equal(store.catalog()[0].count,2)
  const list = store.list({limit:1})
  assert.equal(list.total,2)
  assert.equal(list.counts[0].count,1)
  assert.equal(list.untagged,1)
  assert.equal(store.list({untagged:true}).items[0].id,'c')
  assert.throws(()=>store.changeTag({from:old,to:null,count:1}),/变化/)
  assert.equal(store.changeTag({from:old,to:'机制',count:2}),2)
  assert.deepEqual(store.get('a',1).tags,[old])
  assert.equal(store.get('a').status,'confirmed')
  assert.equal(store.list({tag:'机制',archived:true}).items[0].id,'b')
  assert.deepEqual(new Store(db,'group:1').get('a').tags,[old])
  assert.equal(store.changeTag({from:'机制',to:null,count:2}),2)
  assert.deepEqual(store.catalog(),[])
  assert.equal(store.list({}).untagged,2)
  assert.deepEqual(store.get('b').tags,[])
  assert.throws(()=>store.write({id:'a',expectedVersion:3,tags:['a'.repeat(201)]}),/200/)
})
