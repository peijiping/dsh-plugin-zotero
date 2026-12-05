import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { updateNote } from '../lib/zotero/notes.js'
import { getSettings, setSettingsReader, runInLibrary } from '../lib/zotero/config.js'
import { authorize } from '../lib/zotero/write.js'
const originalFetch=globalThis.fetch,settings=getSettings();setSettingsReader(()=>({...settings,writeEnabled:true}));after(()=>{globalThis.fetch=originalFetch;setSettingsReader(()=>settings)})
const notes=new Map();const record=path=>{if(!notes.has(path))notes.set(path,{html:'原笔记',version:1});return notes.get(path)}
const writes=[]
globalThis.fetch=async(input,options={})=>{
 const url=new URL(input)
 if(url.pathname==='/api/')return new Response('',{headers:{'zotero-server-id':'note-concurrency-test'}})
 if(url.pathname==='/api/local/authorize')return Response.json({key:'mock-only',remember:false})
 if(url.pathname.endsWith('/items/CGA6JRMA')){
  const note=record(url.pathname)
  if(options.method==='PATCH'){
   const version=Number(new Headers(options.headers).get('If-Unmodified-Since-Version'))
   if(version!==note.version)return new Response('',{status:412})
   note.html=JSON.parse(options.body).note;note.version++;writes.push({path:url.pathname,...note});return new Response(null,{status:204})
  }
  return Response.json({key:'CGA6JRMA',version:note.version,data:{itemType:'note',note:note.html}})
 }
 throw new Error(`unexpected request ${url}`)
}
test('服务端串行写入：模型覆盖先到的编辑请求，拒绝后到的旧编辑请求，文库隔离',async()=>{
 await authorize()
 const first=updateNote({key:'CGA6JRMA',version:1,note:'先到的本地输入'})
 const model=updateNote({key:'CGA6JRMA',version:1,note:'模型正文',source:'model'})
 const old=updateNote({key:'CGA6JRMA',version:1,note:'迟到的缓存'})
 const results=await Promise.allSettled([first,model,old]);assert.equal(results[0].status,'fulfilled');assert.equal(results[1].status,'fulfilled');assert.equal(results[2].reason.code,'zotero_stale')
 assert.equal(record('/api/users/0/items/CGA6JRMA').html,'模型正文');assert.equal(writes.length,2)
 const continued=await updateNote({key:'CGA6JRMA',version:3,note:'在最新正文上继续编辑'});assert.equal(continued.version,4)
 await runInLibrary('group:123',()=>updateNote({key:'CGA6JRMA',version:1,note:'群组正文',source:'model'}))
 assert.equal(record('/api/groups/123/items/CGA6JRMA').html,'群组正文');assert.equal(record('/api/users/0/items/CGA6JRMA').html,'在最新正文上继续编辑')
})
