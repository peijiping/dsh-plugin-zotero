import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import vm from 'node:vm'
import { test } from 'node:test'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const cache = new Map()
function load(path) {
  if (cache.has(path)) return cache.get(path).exports
  const mod = { exports: {} }
  cache.set(path, mod)
  const compiled = ts.transpileModule(readFileSync(path, 'utf8'), { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText
  const localRequire = name => {
    if (!name.startsWith('.')) return require(name)
    const base = resolve(dirname(path), name)
    return load(['.ts', '.tsx'].map(ext => base + ext).find(existsSync))
  }
  vm.runInThisContext(`(function(require,module,exports){${compiled}\n})`, { filename: path })(localRequire, mod, mod.exports)
  return mod.exports
}
const { annotationNoteHtml, noteAnnotationTarget } = load(resolve('src/client/noteAnnotation.ts'))
const annotation = {
 key: 'ABCE2345', attachmentKey: 'FBCE2345', attachmentURI: 'http://zotero.org/users/local/ABCDEFGH/items/FBCE2345',
 type: 'highlight', text: '<script>原文 & 内容</script>', comment: '评论 <b>加粗</b>',
 color: '#ffd400', pageLabel: 'ii', position: {pageIndex: 2, rects: [[1,2,3,4]]},
}
const detail = {key:'PBCE2345',title:'论文',creators:['张三'],year:'2025'}

test('短证据编号回链按原生坐标定位，不把编号误当作 PDF 原文搜索', () => {
 const encoded=encodeURIComponent(JSON.stringify({attachmentURI:annotation.attachmentURI,annotationKey:annotation.key,position:annotation.position}))
 const location=noteAnnotationTarget(encoded,'[E1.19]')
 assert.equal(location.quote,undefined)
 assert.equal(location.annotationKey,annotation.key)
 assert.deepEqual(location.position,annotation.position)
})

test('插入内容安全转义，保留评论格式、原生标注结构及群组来源', () => {
 const html=annotationNoteHtml(annotation,detail,'group:123')
 assert.match(html,/&lt;script&gt;原文 &amp; 内容&lt;\/script&gt;/u)
 assert.doesNotMatch(html,/<script>/u)
 assert.match(html,/<strong>加粗<\/strong>/u)
 assert.match(html,/张三, 2025, p\. ii/u)
 const encoded=/data-annotation="([^"]+)"/u.exec(html)[1]
 const payload=JSON.parse(decodeURIComponent(encoded))
 assert.equal(payload.attachmentURI, annotation.attachmentURI)
 assert.equal(payload.annotationKey,annotation.key)
 assert.deepEqual(payload.position,annotation.position)
 assert.deepEqual(noteAnnotationTarget(encoded),{key:'PBCE2345',attachmentKey:'FBCE2345',annotationKey:'ABCE2345',library:'group:123',page:3,pageLabel:'ii',position:annotation.position})
})

test('原生笔记反链可解析，印刷页码与实际页面分开', () => {
 for(const [uri,library] of [['http://zotero.org/users/local/ABCDEFGH/items/FBCE2345',''],['http://zotero.org/groups/123/items/FBCE2345','group:123']]){
 const target=noteAnnotationTarget(encodeURIComponent(JSON.stringify({...annotation,annotationKey:annotation.key,attachmentURI:uri})))
 assert.equal(target.library,library)
 assert.equal(target.key,'FBCE2345')
 assert.equal(target.page,3)
 assert.equal(target.pageLabel,'ii')
 }
 assert.equal(noteAnnotationTarget(encodeURIComponent(JSON.stringify({attachmentURI:'https://example.com/items/FBCE2345',annotationKey:'ABCE2345'}))),null)
 assert.equal(noteAnnotationTarget('%invalid'),null)
})

test('划线和纯评论标注仍携带关联，评论不重复插入', () => {
 const underline=annotationNoteHtml({...annotation,type:'underline'},detail,'')
 assert.match(underline,/class="underline"/u)
 const comment=annotationNoteHtml({...annotation,text:'',comment:'只有评论'},detail,'')
 assert.equal(comment.split('只有评论').length-1,1)
 assert.match(comment,/data-annotation=/u)
})

const { selectionNoteHtml } = load(resolve('src/client/noteAnnotation.ts'))
test('原生笔记的摘录随跳转传递，去除模板引号并保留完整跨行原文', () => {
 const encoded=encodeURIComponent(JSON.stringify({attachmentURI:annotation.attachmentURI,pageLabel:'ii',position:annotation.position}))
 for (const text of ['“中文第一行\n第二行”','「中文第一行\n第二行」','中文第一行\n第二行']) {
  const target=noteAnnotationTarget(encoded,text)
  assert.equal(target.quote,'中文第一行\n第二行')
  assert.equal(target.page,3)
  assert.deepEqual(target.position,annotation.position)
  const routed=noteAnnotationTarget(encodeURIComponent(JSON.stringify({dsh:target})))
  assert.equal(routed.quote,target.quote)
 }
 const html=annotationNoteHtml(annotation,detail,'')
 const linked=/data-annotation="([^"]+)"/u.exec(html)[1]
 assert.equal(noteAnnotationTarget(linked,'“原文”').quote,'原文')
 assert.equal(noteAnnotationTarget(encoded).quote,undefined)
})
const { normalizeNoteAnnotation } = load(resolve('src/client/noteAnnotation.ts'))
const { canonicalItemURI, itemURIFromLinks } = load(resolve('src/zotero/item-uri.ts'))

test('真实问题回归：网页链接转为 Zotero.URI 接受的前缀，原生摘录没有 annotationKey', () => {
 const uri='https://www.zotero.org/users/123456/items/FBCE2345'
 const html=selectionNoteHtml({text:'原生摘录',attachmentKey:'FBCE2345',page:3,pageLabel:'ii',position:annotation.position},
  {...detail,attachments:[{key:'FBCE2345',uri}]},'')
 const payload=JSON.parse(decodeURIComponent(/data-annotation="([^"]+)"/u.exec(html)[1]))
 assert.equal(payload.attachmentURI,'http://zotero.org/users/123456/items/FBCE2345')
 assert.deepEqual(payload.citationItem,{uris:['http://zotero.org/users/123456/items/PBCE2345'],locator:'ii'})
 assert.match(html,/class="citation" data-citation=/u)
 // Zotero reserializes its own schema and discards the plugin-only fallback.
 delete payload.dsh
 const target=noteAnnotationTarget(encodeURIComponent(JSON.stringify(payload)))
 assert.equal(target.attachmentKey,'FBCE2345')
 assert.equal(target.annotationKey,undefined)
 assert.equal(target.page,3)
 assert.deepEqual(target.position,annotation.position)
})

test('修复已有错误反链时保留原文位置及其他元数据，重复读取不变', () => {
 const payload={attachmentURI:'https://www.zotero.org/groups/123/items/FBCE2345',position:annotation.position,
  pageLabel:'ii',citationItem:{uris:['http://zotero.org/groups/123/items/PBCE2345']},custom:'保留'}
 const normalized=normalizeNoteAnnotation(encodeURIComponent(JSON.stringify(payload)))
 assert.deepEqual(JSON.parse(decodeURIComponent(normalized)),{...payload,attachmentURI:'http://zotero.org/groups/123/items/FBCE2345'})
 assert.equal(normalizeNoteAnnotation(normalized),normalized)
 assert.equal(noteAnnotationTarget(normalized).library,'group:123')
 assert.equal(normalizeNoteAnnotation('%invalid'),'%invalid')
})

test('未同步文库缺少 alternate 时使用本地 API self，拒绝外站及非法位置', () => {
 assert.equal(itemURIFromLinks({self:{href:'http://localhost:23119/api/users/0/items/FBCE2345'}}),'http://zotero.org/users/0/items/FBCE2345')
 assert.equal(itemURIFromLinks({self:{href:'http://127.0.0.1:23119/api/groups/123/items/FBCE2345'}}),'http://zotero.org/groups/123/items/FBCE2345')
 assert.equal(itemURIFromLinks({self:{href:'https://example.com/api/users/0/items/FBCE2345'}}),undefined)
 assert.equal(canonicalItemURI('https://www.zotero.org.evil.test/users/123/items/FBCE2345'),undefined)
 for (const position of [null,{pageIndex:-1,rects:[]},{pageIndex:'1',rects:[]}]) {
  assert.equal(noteAnnotationTarget(encodeURIComponent(JSON.stringify({attachmentURI:annotation.attachmentURI,position}))),null)
 }
 const target=noteAnnotationTarget(encodeURIComponent(JSON.stringify({attachmentURI:annotation.attachmentURI,position:{pageIndex:0,rects:[[1,2,3,4],['1',2,3,4],[1,2,3]]}})))
 assert.deepEqual(target.position,{pageIndex:0,rects:[[1,2,3,4]]})
})

test('选中文本直接形成笔记引用，保留完整原文、印刷页码、选区偏移，无虚构标注 key', () => {
 const text='长段原文 '.repeat(100)+'<script> & 末尾'
 const html=selectionNoteHtml({text,attachmentKey:'FBCE2345',page:3,pageLabel:'ii',pdfRange:{start:10,end:10+text.length},position:annotation.position},
  {...detail,attachments:[{key:'FBCE2345',uri:annotation.attachmentURI}]},'group:123')
 assert.match(html,/&lt;script&gt; &amp; 末尾/u)
 const encoded=/data-annotation="([^"]+)"/u.exec(html)[1]
 const payload=JSON.parse(decodeURIComponent(encoded))
 assert.equal(payload.annotationKey,undefined)
 assert.equal(payload.attachmentURI,annotation.attachmentURI)
 assert.deepEqual(payload.position,annotation.position)
 const target=noteAnnotationTarget(encoded)
 assert.equal(target.quote,text)
 assert.equal(target.annotationKey,undefined)
 assert.deepEqual(target.pdfRange,{start:10,end:10+text.length})
 assert.equal(target.page,3)
 assert.equal(target.pageLabel,'ii')
})

test('网页快照摘录保留定位选择器和字符区间，损坏范围不参与跳转', () => {
 const html=selectionNoteHtml({text:'网页选中文本',attachmentKey:'FBCE2345',snapshot:{selector:'p:nth-child(2)',start:8,end:15}}, {...detail,attachments:[]},'')
 const encoded=/data-annotation="([^"]+)"/u.exec(html)[1]
 assert.deepEqual(noteAnnotationTarget(encoded).snapshot,{selector:'p:nth-child(2)',start:8,end:15})
 const payload=JSON.parse(decodeURIComponent(encoded))
 payload.dsh.pdfRange={start:-1,end:3}
 payload.dsh.snapshot.end=0
 const target=noteAnnotationTarget(encodeURIComponent(JSON.stringify(payload)))
 assert.equal(target.pdfRange,undefined)
 assert.equal(target.snapshot,undefined)
})
