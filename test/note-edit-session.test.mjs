import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createNoteEditSession } from '../src/client/noteEditSession.ts'
const deferred = () => { let resolve; const promise=new Promise(done=>{resolve=done}); return {promise,resolve} }
function fixture() {
 let remote={key:'CGA6JRMA',html:'原笔记',version:1}
 const drafts=[],writes=[],adopted=[]
 const started=deferred()
 let gate=null
 let fail=false
 const session=createNoteEditSession({key:remote.key,read:async()=>({...remote}),
  write:async input=>{writes.push(input);started.resolve();if(gate)await gate.promise;if(fail)throw new Error('offline');if(input.version!==remote.version)throw Object.assign(new Error('stale'),{code:'zotero_stale'});remote={key:input.key,html:input.note,version:remote.version+1};return {key:remote.key,version:remote.version}},
  adopted:(note,draft)=>{adopted.push(note);if(draft!==null)drafts.push(draft)},saved:()=>{}})
 return {session,drafts,writes,adopted,started:started.promise,model:html=>{remote={...remote,html,version:remote.version+1}},remote:()=>remote,gate:value=>{gate=value},fail:value=>{fail=value}}
}
test('只展开和失焦不写库；模型更新同时替换正文与版本，之后手工编辑仍可保存',async()=>{
 const f=fixture();await f.session.sync();await f.session.flush();assert.equal(f.writes.length,0)
 f.model('模型正文');await f.session.sync();assert.deepEqual(f.session.current(),f.remote())
 f.session.snapshot('在模型正文上继续编辑');await f.session.flush();assert.equal(f.remote().html,'在模型正文上继续编辑');assert.equal(f.writes[0].version,2)
})
test('延迟保存、失焦和卸载排队遇到模型更新时不重写旧快照，保留最近输入',async()=>{
 const f=fixture();await f.session.sync();const gate=deferred();f.gate(gate)
 f.session.snapshot('旧编辑');const writing=f.session.flush();await f.started;f.session.snapshot('保存期间又输入');f.model('模型新正文')
 const blur=f.session.flush(),unmount=f.session.flush();gate.resolve();await Promise.all([writing,blur,unmount])
 assert.equal(f.remote().html,'模型新正文');assert.deepEqual(f.drafts,['保存期间又输入']);assert.equal(f.writes.length,1);assert.equal(f.session.current().version,2)
})
test('轮询发现远端更新时清除旧快照，后续收起不会回写；保留所有原生 HTML 属性',async()=>{
 const f=fixture();await f.session.sync();f.session.snapshot('未保存草稿')
 const html='<div data-schema-version="10"><span data-annotation="native">[E1.1]</span></div>'
 f.model(html);await f.session.sync();await f.session.flush();assert.equal(f.writes.length,0);assert.equal(f.session.current().html,html);assert.deepEqual(f.drafts,['未保存草稿'])
})
test('本地保存期间撤回到旧正文仍正常保存撤回结果',async()=>{
 const f=fixture();await f.session.sync();const gate=deferred();f.gate(gate)
 f.session.snapshot('B');const saving=f.session.flush();await f.started;f.session.snapshot('原笔记');gate.resolve();await saving
 assert.equal(f.remote().html,'原笔记');assert.deepEqual(f.writes.map(w=>w.note),['B','原笔记'])
})
test('模型写入失败未产生新版本时不丢本地草稿；网络失败后可重试',async()=>{
 const f=fixture();await f.session.sync();f.session.snapshot('本地草稿');await f.session.sync();f.fail(true);await assert.rejects(f.session.flush(),/offline/)
 f.fail(false);await f.session.flush();assert.equal(f.remote().html,'本地草稿');assert.deepEqual(f.drafts,[])
})
test('首次创建期间继续输入只创建一次，后续请求使用创建回执版本',async()=>{
 let creates=0;const gate=deferred();const started=deferred();const writes=[]
 const session=createNoteEditSession({key:null,read:async()=>{throw Error('unexpected read')},create:async()=>{creates++;started.resolve();await gate.promise;return {key:'CGA6JRMA',version:7}},write:async input=>{writes.push(input);started.resolve();return {key:input.key,version:8}},adopted:()=>{},saved:()=>{}})
 session.snapshot('首句');const pending=session.flush();await started.promise;session.snapshot('最后输入');gate.resolve();await pending
 assert.equal(creates,1);assert.equal(writes[0].version,7);assert.equal(writes[0].note,'最后输入')
})
