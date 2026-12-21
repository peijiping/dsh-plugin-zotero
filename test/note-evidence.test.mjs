import assert from 'node:assert/strict'
import { test } from 'node:test'
import { linkNoteEvidence, noteEvidenceSources, noteEvidenceReport } from '../lib/host/note-evidence.js'
import { nativeNoteEvidenceHref, nativeNoteEvidenceTarget } from '../lib/zotero/note-evidence-link.js'
import { sanitizeNoteHtml } from '../lib/zotero/client.js'

const target = {id: 'E1.19', key: 'CGA6JRMA', attachmentKey: 'Y9JHR3FK', annotationKey: 'ABCE2345', page: 18, pageLabel: 'xvi', library: ''}
const href = value => 'https://zotero-evidence.invalid/' + Buffer.from(JSON.stringify(value)).toString('base64url')
const source = value => `[${value.id}](${href(value)})`
const ref = body => `<zotero-ref>\n${body}\n</zotero-ref>`
const message = body => ({role:'user', content:[{type:'text',text:ref(body)}]})
const batch = (n, body, language = 'zh') => message(`${language === 'zh' ? `【笔记与标注汇总】第 ${n}/2 批` : `[Notes & annotations] Batch ${n}/2`}\n${body}`)
const native = 'zotero://open-pdf/library/items/Y9JHR3FK?page=18&annotation=ABCE2345'
const linked = '<a href="' + native.replaceAll('&', '&amp;') + '">[E1.19]</a>'

test('新建笔记的段落、表格及相邻重复编号转换为原生链接，页码使用文件页', () => {
  const html = '<p>结论 [E1.19][E1.19]</p><table><tr><td>[E1.19]</td></tr></table>'
  const result = linkNoteEvidence(html, [batch(1, source(target))])
  assert.equal(result.linked, 3)
  assert.deepEqual(result.unresolved, [])
  assert.equal(result.html, html.replaceAll('[E1.19]', linked))
  assert.equal(sanitizeNoteHtml(result.html), result.html)
  assert.equal(nativeNoteEvidenceHref(target), native)
  assert.deepEqual(nativeNoteEvidenceTarget(native), {key:'Y9JHR3FK',attachmentKey:'Y9JHR3FK',annotationKey:'ABCE2345',page:18,library:''})
})

test('跨批保留映射，新的第一批重置编号，不读取其他会话或助手生成的来源', () => {
  const second = {...target, id:'E1.20', annotationKey:'BBCE2345'}
  const messages = [batch(1,source(target)), batch(2,source(second)), {role:'user',content:[{type:'text',text:'生成笔记'}]}]
  assert.equal(linkNoteEvidence('<p>[E1.19][E1.20]</p>', messages).linked, 2)
  const replacement = {...target, attachmentKey:'FBCE2345'}
  messages.push(batch(1,source(replacement),'en'))
  assert.equal(noteEvidenceSources(messages).get('E1.19'), native.replace('Y9JHR3FK','FBCE2345'))
  assert.equal(noteEvidenceSources(messages).has('E1.20'), false)
  assert.equal(linkNoteEvidence('<p>[E1.19]</p>', []).linked, 0)
  assert.equal(linkNoteEvidence('<p>[E1.19]</p>', [{role:'assistant',content:[{type:'text',text:ref(source(target))}]}]).linked, 0)
  assert.equal(linkNoteEvidence('<p>[E1.19]</p>', [{role:'user',content:[{type:'text',text:source(target)}]}]).linked, 0)
})

test('同一范围内冲突的编号、未知编号和缺少原生位置的片段不猜测，返回提示', () => {
  const result = linkNoteEvidence('<p>[E1.19][E1.20][Z1.1]</p>', [batch(1,source(target)),batch(2,source({...target,annotationKey:'BBCE2345'}))])
  assert.equal(result.linked, 0)
  assert.deepEqual(result.unresolved, ['E1.19','E1.20','Z1.1'])
  assert.match(noteEvidenceReport(result), /保留为文字/u)
  assert.equal(nativeNoteEvidenceHref({...target,annotationKey:undefined,page:undefined}),null)
})

test('原生链接、引文、标注、HTML 属性、注释及代码块原样保留；重复补链幂等', () => {
  const untouched = `<p title="[E1.19] > 原文">${linked}<span data-citation="native > [E1.19]">[E1.19]</span><span data-annotation="native">[E1.19]</span><a href="https://example.org">[E1.19]</a></p><pre><code>[E1.19]</code></pre><!-- [E1.19] -->`
  const result = linkNoteEvidence(untouched,[batch(1,source(target))])
  assert.equal(result.html,untouched)
  assert.equal(result.linked,0)
  const once = linkNoteEvidence('<p>[E1.19]</p>',[batch(1,source(target))])
  assert.equal(linkNoteEvidence(once.html,[batch(1,source(target))]).html,once.html)
})

test('模型复制的 Markdown 和插件专用 HTML 链接转换为相同的原生链接', () => {
  const messages = [batch(1,source(target))]
  assert.equal(linkNoteEvidence(`<p>${source(target)}</p>`,messages).html,`<p>${linked}</p>`)
  assert.equal(linkNoteEvidence(`<p><a href="${href(target)}">[E1.19]</a></p>`,messages).html,`<p>${linked}</p>`)
  const invalid = linkNoteEvidence(`<a href="${href(target)}">[E1.19]</a>`,[])
  assert.equal(invalid.html,'[E1.19]')
  assert.deepEqual(invalid.unresolved,['E1.19'])
})

test('群组文库链接、旧笔记来源以及新的显式笔记来源均保留真实文库', () => {
  const group = {...target,library:'group:123'}
  const uri = nativeNoteEvidenceHref(group)
  assert.equal(uri,native.replace('/library/','/groups/123/'))
  assert.equal(nativeNoteEvidenceTarget(uri).library,'group:123')
  const meta = '- 《研究笔记》· 10 字 · 更新 2026-12-05　笔记 key FBCE2345　[E1.20]'
  const old = noteEvidenceSources([batch(1,meta)])
  assert.equal(old.get('E1.20'),'zotero://select/library/items/FBCE2345')
  const note = {id:'E1.20',key:'FBCE2345',library:'group:123'}
  const explicit = noteEvidenceSources([batch(1,meta+'\n'+source(note))])
  assert.equal(explicit.get('E1.20'),'zotero://select/groups/123/items/FBCE2345')
  const conflict = noteEvidenceSources([batch(1,meta),batch(2,meta.replace('FBCE2345','BBCE2345'))])
  assert.equal(conflict.get('E1.20'),null)
})

test('严格校验原生链接，拒绝外部网址和非标准定位参数', () => {
  for (const uri of ['https://example.org',native+'&sel=arbitrary',native+'&page=3',native+'&annotation=ABCE2345',native.replace('page=18','page=-1'),native.replace('ABCE2345','invalid'),native+'#fragment','zotero://select/library/items/CGA6JRMA?page=3']) {
    assert.equal(nativeNoteEvidenceTarget(uri),null,uri)
  }
  assert.equal(nativeNoteEvidenceTarget('zotero://select/library/items/CGA6JRMA').key,'CGA6JRMA')
})
