import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { ZoteroWriteToolBridge } from '../lib/host/write-tools.js'
import { getSettings, setSettingsReader } from '../lib/zotero/config.js'
import { authorize } from '../lib/zotero/write.js'

const originalFetch = globalThis.fetch
const settings = getSettings()
setSettingsReader(() => ({...settings,writeEnabled:true}))
after(() => { globalThis.fetch = originalFetch; setSettingsReader(() => settings) })
const writes = []
let storedHtml = '<p>已有笔记</p>'
let storedVersion = 2
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(input)
  if (url.pathname === '/api/') return new Response('',{headers:{'zotero-server-id':'test-note-links'}})
  if (url.pathname === '/api/local/authorize') return Response.json({key:'mock-only',remember:false})
  if (options.method === 'POST' && url.pathname === '/api/users/0/items') {
    writes.push(JSON.parse(options.body)[0])
    return Response.json({successful:{0:{key:'FBCE2345',version:2}}})
  }
  if (options.method === 'PATCH' && url.pathname === '/api/users/0/items/FBCE2345') {
    assert.equal(options.headers['If-Unmodified-Since-Version'] ?? new Headers(options.headers).get('If-Unmodified-Since-Version'),String(storedVersion))
    storedHtml = JSON.parse(options.body).note
    storedVersion++
    writes.push(JSON.parse(options.body))
    return new Response(null,{status:204})
  }
  if (url.pathname === '/api/users/0/items/CGA6JRMA') return Response.json({key:'CGA6JRMA',version:1,data:{itemType:'journalArticle'}})
  if (url.pathname === '/api/users/0/items/ABCE2345') return Response.json({key:'ABCE2345',version:1,
    links:{self:{href:'http://localhost:23119/api/users/42/items/ABCE2345'}},
    data:{itemType:'annotation',parentItem:'Y9JHR3FK',annotationType:'highlight',annotationColor:'#ffd400',annotationPageLabel:'16',
      annotationPosition:JSON.stringify({pageIndex:17,rects:[[10,20,30,40],[10,10,50,20]]})}})
  if (url.pathname === '/api/users/0/items/BBCE2345') return new Response('',{status:404})
  if (url.pathname === '/api/users/0/items/FBCE2345') return Response.json({key:'FBCE2345',version:storedVersion,data:{itemType:'note',parentItem:'CGA6JRMA',note:storedHtml}})
  throw new Error(`Unexpected mock request: ${options.method ?? 'GET'} ${url}`)
}

test('模型写工具从调用方会话补链，新建/更新均原样写入原生 HTML，缺失映射可见',async () => {
  await authorize()
  const tools = new Map()
  const bridge = new ZoteroWriteToolBridge({tools:{register:tool => {tools.set(tool.name,tool);return () => tools.delete(tool.name)}}})
  bridge.sync()
  const target = {id:'E1.19',key:'CGA6JRMA',attachmentKey:'Y9JHR3FK',annotationKey:'ABCE2345',page:18,library:''}
  const href = 'https://zotero-evidence.invalid/'+Buffer.from(JSON.stringify(target)).toString('base64url')
  const exec = {agent:{session:{deriveMessages:() => [{role:'user',content:[{type:'text',text:`<zotero-ref>\n【笔记与标注汇总】第 1/1 批\n[E1.19](${href})\n</zotero-ref>`}]}]}}}
  const created = await tools.get('zotero_note').execute({action:'create',itemKey:'CGA6JRMA',note:'<p>结论 [E1.19][E1.99]</p>'},exec)
  assert.match(created.content[0].text,/已补齐 1 处/u)
  assert.match(created.content[0].text,/保留为文字：E1.99/u)
  assert.equal(writes.at(-1).itemType,'note')
  assert.match(writes.at(-1).note,/<div data-schema-version="10">/u)
  const payload=JSON.parse(decodeURIComponent(/data-annotation="([^"]+)"/u.exec(writes.at(-1).note)[1]))
  assert.equal(payload.attachmentURI,'http://zotero.org/users/42/items/Y9JHR3FK')
  assert.equal(payload.annotationKey,'ABCE2345')
  assert.deepEqual(payload.position,{pageIndex:17,rects:[[10,20,30,40],[10,10,50,20]]})
  assert.doesNotMatch(writes.at(-1).note,/<a /u)
  const html = writes.at(-1).note
  const updated = await tools.get('zotero_note').execute({action:'update',key:'FBCE2345',note:html+'<p>新增 [E1.19]</p>'},exec)
  assert.match(updated.content[0].text,/已补齐 1 处/u)
  assert.ok(writes.at(-1).note.startsWith(html))
  const isolated = await tools.get('zotero_note').execute({action:'create',itemKey:'CGA6JRMA',note:'<p>[E1.19]</p>'},{agent:{session:{deriveMessages:() => []}}})
  assert.equal(writes.at(-1).note,'<p>[E1.19]</p>')
  assert.match(isolated.content[0].text,/保留为文字：E1.19/u)
  const nativeAnchor='<p><a href="zotero://open-pdf/library/items/Y9JHR3FK?page=18&amp;annotation=ABCE2345">[E1.19]</a></p>'
  await tools.get('zotero_note').execute({action:'create',itemKey:'CGA6JRMA',note:nativeAnchor},exec)
  assert.match(writes.at(-1).note,/data-annotation=/u)
  assert.doesNotMatch(writes.at(-1).note,/<a /u)
  const deletedExec={agent:{session:{deriveMessages:()=>exec.agent.session.deriveMessages().map(message=>({...message,content:message.content.map(block=>({...block,text:block.text.replace(href,'https://zotero-evidence.invalid/'+Buffer.from(JSON.stringify({...target,annotationKey:'BBCE2345'})).toString('base64url'))}))}))}}}
  const deleted=await tools.get('zotero_note').execute({action:'create',itemKey:'CGA6JRMA',note:'<p>[E1.19]</p>'},deletedExec)
  assert.equal(writes.at(-1).note,'<p>[E1.19]</p>')
  assert.match(deleted.content[0].text,/保留为文字：E1.19/u)
  bridge.dispose()
  assert.equal(tools.size,0)
})
