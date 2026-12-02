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
 assert.deepEqual(noteAnnotationTarget(encoded),{key:'PBCE2345',attachmentKey:'FBCE2345',annotationKey:'ABCE2345',library:'group:123',page:3,pageLabel:'ii'})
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
