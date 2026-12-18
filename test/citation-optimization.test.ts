// pnpm exec rolldown test/citation-optimization.test.ts -o /private/tmp/zotero-citations.test.mjs -f esm -p node
// node --test /private/tmp/zotero-citations.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CitationContext, cleanModelText, batchCitations } from '../src/client/citationOptimization'
import { attachmentFulltextReference, createZoteroSource, citationForRef, knowledgeReference } from '../src/client/reference'
import { reviewEvidenceSource } from '../src/client/cite'
import { displayReviewEvidence, loadReviewEvidence, reviewEvidenceGroups, reviewEvidenceHref } from '../src/client/reviewEvidence'
import { digestEvidenceIn } from '../src/client/digestEvidence'
import { registerReader, targetForOpenReader } from '../src/client/openReaders'
import { findSavedSelection, findReviewPdfLocation, indexPdfText } from '../src/client/viewer/reviewLocation'
import { evidenceIn, evidenceLink, makeEvidence } from '../src/client/evidence'
import { dicts } from '../src/client/locales'
import type { ReviewEvidenceRecord } from '../src/zotero/review-evidence-types'

const t = (key: string) => dicts.zh[key] ?? key
const revision = 'a'.repeat(64)
const attachment = { key: 'ABCDEFGH', title: 'Research', attachmentKey: 'BCDEFGHJ', attachmentTitle: 'Original.pdf', revision, range: 'all', library: '' }
const fulltext = { attachmentKey: attachment.attachmentKey, revision, content: '0123456789', truncated: false, totalChars: 10, fallback: false }
const source = { key: attachment.key, title: attachment.title, creators: 'Author', year: '2026', coverage: 'text' as const, text: attachment }
const run = 'a'.repeat(24)
const stored = new Map<string, ReviewEvidenceRecord[]>()
let currentText = fulltext.content
let currentRevision = revision
let failRead = false
let calls = 0
globalThis.fetch = async (input, init) => {
  calls++
  const url = new URL(String(input), 'http://localhost')
  if (failRead) throw new Error('offline')
  let data: unknown
  if (url.pathname.endsWith('/fulltext')) data = { ...fulltext, revision: currentRevision, content: currentText, totalChars: currentText.length }
  else if (url.pathname.endsWith('/review-evidence-save')) {
    const body = JSON.parse(String(init?.body)); stored.set(body.run, body.records); data = { saved: true }
  } else if (url.pathname.endsWith('/review-evidence')) {
    data = stored.get(url.searchParams.get('run')!)?.find((record) => record.id === url.searchParams.get('id')) ?? null
  } else throw new Error(`Unexpected endpoint ${url.pathname}`)
  return new Response(JSON.stringify({ ok: true, data }), { headers: { 'content-type': 'application/json' } })
}
const reviewRef = (sources = [source]) => 'review:' + encodeURIComponent(JSON.stringify({ run, sources }))
const fullRef = (range = 'all') => attachmentFulltextReference({ ...attachment, range }, attachment.title).ref

// A runner keeps global fetch fixtures serial, while individual batches still exercise concurrency.
test('通用提示词与示例：不强加临床字段、页码和题录推断', () => {
  for (const locale of [dicts.zh, dicts.en]) {
    assert.doesNotMatch(locale['review.instructions'], /就诊|自报|感官|横断面|organoleptic|prior visits|cross-sectional/u)
    assert.doesNotMatch(Object.entries(locale).filter(([key]) => key.endsWith('.prompt')).map(([, value]) => value).join('\n'), /口腔异味|Oral malodor/u)
    assert.match(locale['review.instructions'], /论证|argument/u)
    assert.match(locale['review.instructions'], /未覆盖|not covered/u)
    assert.match(locale['digest.cmp.instructions'], /冲突|conflict/u)
  }
})

test('清理只改变布局噪声，保留表格分列、数字、公式、参考文献与段落', () => {
  const raw = '# 方法\r\nA\tB  \r\n0.25 ± 0.03\u0000\n\n\n\n## References\n[1] x = 2'
  const cleaned = cleanModelText(raw)
  assert.equal(cleaned, '# 方法\nA\tB\n0.25 ± 0.03\n\n\n## References\n[1] x = 2')
})

test('范围去重：部分重叠、不连续选区、跨库跨版本与章节定位保护', () => {
  const ctx = new CitationContext()
  assert.equal(ctx.select({ ...attachment, range: 'c:0:6' }, 10).range, 'm:0-6')
  assert.equal(ctx.select({ ...attachment, range: 'c:4:9' }, 10).range, 'm:6-9')
  assert.equal(ctx.select({ ...attachment, range: 'all' }, 10).range, 'm:9-10')
  assert.equal(ctx.select(attachment, 10).range, null)
  assert.equal(ctx.select({ ...attachment, library: 'group:2' }, 10).changed, false)
  assert.equal(ctx.select({ ...attachment, revision: 'b'.repeat(64) }, 10).changed, false)
  const chapter = new CitationContext()
  chapter.select({ ...attachment, range: 'c:0:6' }, 10)
  assert.equal(chapter.select({ ...attachment, range: 'c:4:9', chapters: [{}] }, 10).range, 'm:4-9')
  assert.equal(ctx.select({ ...attachment, range: 'h:Method:Results' }, 10).range, 'h:Method:Results')
  assert.throws(() => ctx.select({ ...attachment, range: 'c:0:11' }, 10))
})

test('短编号保留精确原文、旧链接兼容、未声明编号不补链', () => {
  const result = reviewEvidenceSource(t, source, fulltext, run, 1)
  assert.doesNotMatch(result.section, /https:\/\//u)
  assert.equal(result.records[0].excerpt, fulltext.content)
  assert.deepEqual(reviewEvidenceGroups(result.section)[0].links, [{ run, id: 'Z1.1' }])
  assert.equal(reviewEvidenceGroups(result.section + '\n[Z999.999]')[0].links.length, 1)
  assert.doesNotMatch(displayReviewEvidence(result.section), /Zotero evidence index/u)
  const old = `文献 Old｜Zotero ABCDEFGH\n[Z1.1](${reviewEvidenceHref({ run, id: 'Z1.1' })})`
  assert.deepEqual(reviewEvidenceGroups(old)[0].links, [{ run, id: 'Z1.1' }])
  assert.equal(reviewEvidenceGroups('文献 Test｜Zotero ABCDEFGH\n[Z1.1]').length, 0)
})

test('真实引用 codec：同次重复全文只发送一次，新次发送重新包含正文', async () => {
  const codec = createZoteroSource(t).codec
  const signal = new AbortController().signal
  const texts = await Promise.all([codec.serialize(fullRef(), signal), codec.serialize(fullRef(), signal)])
  assert.equal(texts.join('\n').split(fulltext.content).length - 1, 1)
  assert.match(texts[1], /M1/u)
  assert.equal(texts.join('\n').split(t('cmp.sourceRules')).length - 1, 1)
  assert.match(await codec.serialize(fullRef(), signal), /0123456789/u)
  const separate = await Promise.all([codec.serialize(fullRef(), new AbortController().signal), codec.serialize(fullRef(), new AbortController().signal)])
  assert.ok(separate.every((text) => text.includes(fulltext.content)))
})

test('综述优先去重、多个综述编号唯一、映射可回查并绑定文库', async () => {
  const codec = createZoteroSource(t).codec
  const signal = new AbortController().signal
  const another = { ...source, key: 'CDEFGHJK', text: { ...attachment, key: 'CDEFGHJK', library: 'group:7' } }
  const texts = await Promise.all([codec.serialize(fullRef(), signal), codec.serialize(reviewRef(), signal), codec.serialize(reviewRef([another]), signal)])
  assert.doesNotMatch(texts[0], /0123456789/u)
  assert.equal(texts.join('\n').split(t('review.instructions')).length - 1, 1)
  const groups = texts.flatMap(reviewEvidenceGroups)
  assert.deepEqual(groups.flatMap((group) => group.links.map((link) => link.id)), ['Z1.1', 'Z2.1'])
  const target = await loadReviewEvidence(groups[1].links[0])
  assert.equal(target?.library, 'group:7')
  assert.equal(target?.attachmentKey, attachment.attachmentKey)
  assert.equal(target?.review?.excerpt, fulltext.content)
  assert.equal(target?.review?.start, 0)
  assert.equal(target?.review?.end, 10)
})

test('实际序列化：部分交叠保留尾部且不吞掉单独摘录', async () => {
  const codec = createZoteroSource(t).codec
  const signal = new AbortController().signal
  const texts = await Promise.all([codec.serialize(fullRef('c:0:6'), signal), codec.serialize(fullRef('c:4:10'), signal), codec.serialize('exc:ABCDEFGH:Research:4567', signal)])
  assert.match(texts[0], /012345/u)
  assert.match(texts[1], /6789/u)
  assert.doesNotMatch(texts[1], /456789/u)
  assert.match(texts[2], /4567/u)
})


test('部分去重后的普通全文证据指向保留原文，不复用被删段落的页码', async () => {
  const codec = createZoteroSource(t).codec
  const evidence = makeEvidence(attachment.key, { attachmentKey: attachment.attachmentKey, page: 1, quote: '012345' })
  const first = attachmentFulltextReference({ ...attachment, range: 'c:0:6', evidence }, 'First').ref
  const second = attachmentFulltextReference({ ...attachment, range: 'c:4:10', evidence }, 'Second').ref
  const signal = new AbortController().signal
  const result = await Promise.all([codec.serialize(first, signal), codec.serialize(second, signal)])
  const target = evidenceIn(result[1])[0]
  assert.equal(target.attachmentKey, attachment.attachmentKey)
  assert.equal(target.quote, '6789')
  assert.equal(target.page, undefined)
  assert.notEqual(target.id, evidence.id)
})

test('版本变化、连接失败、取消：不静默降级且整批拒绝', async () => {
  const codec = createZoteroSource(t).codec
  currentRevision = 'b'.repeat(64)
  const results = await Promise.allSettled([codec.serialize(fullRef(), new AbortController().signal), codec.serialize(reviewRef(), new AbortController().signal)])
  assert.ok(results.every((result) => result.status === 'rejected'))
  currentRevision = revision
  failRead = true
  await assert.rejects(codec.serialize(fullRef(), new AbortController().signal))
  failRead = false
  const controller = new AbortController(); controller.abort()
  const before = calls
  await assert.rejects(codec.serialize(fullRef(), controller.signal))
  assert.equal(calls, before)
  const batch = batchCitations(async (ref) => { if (ref === 'fail') throw new Error('bad'); return ref })
  const signal = new AbortController().signal
  const failed = await Promise.allSettled([batch('ok', signal), batch('fail', signal)])
  assert.ok(failed.every((result) => result.status === 'rejected'))
})

test('跨学科材料回归与输入长度对照：正文事实和证据位置不变', async () => {
  const samples = [
    ['clinical', '## 方法\n纳入120人；分组60/60。\n## 结果\n12/60；差值 0.2，95% CI 0.1–0.3。\n## 局限\n关联不是因果。'],
    ['algorithm', '## Method\nTrain/test split 80/20.\n## Results\nAccuracy 92.1%, baseline 88.4%. Ablation 90.0%.\n## Limitations\nOne dataset.'],
    ['theory', '## Proposition\nFor x > 0, f(x) = x².\n## Proof\nAssume x > 0. Then x² > 0.\n## Scope\nNo claim for x = 0.'],
    ['humanities', '## 材料\n比较1920—1930年两版文本。\n## 论证\n“自由”一词的语境发生变化。\n## 局限\n文本解释不等于因果证明。'],
  ]
  for (const [name, body] of samples) {
    currentText = Array.from({ length: 18 }, () => body).join('\n\n')
    const doc = { ...fulltext, content: currentText, totalChars: currentText.length }
    const result = reviewEvidenceSource(t, source, doc, run, 1)
    for (const record of result.records) assert.equal(record.excerpt, currentText.slice(record.start, record.end))
    assert.equal(result.records.map((record) => record.excerpt).join(''), currentText)
    assert.equal(reviewEvidenceGroups(result.section)[0].links.length, result.records.length)
    const legacy = result.section.replace(/^Zotero evidence index: .*\n/mu, '').replace(/^\[(Z\d+\.\d+)\]$/gmu, (_, id) => `[${id}](${reviewEvidenceHref({ run, id })})`)
    assert.ok(result.section.length < legacy.length)
    console.log(`${name}: evidence packaging ${legacy.length} -> ${result.section.length} chars; source unchanged ${currentText.length} chars`)
    const rendered = await citationForRef(t, reviewRef(), new AbortController().signal)
    assert.ok(rendered.includes(body.split('\n')[1]))
  }
  currentText = fulltext.content
})

test('同编号笔记按本次提交的真实文库解析，短摘录须有唯一上下文', async () => {
  for (const library of ['', 'group:7']) {
    const link = evidenceLink({ id:'E1.1', key:'CDEFGHJK', library })
    const body = `【笔记与标注汇总】 第 1 批
文献《甲》｜Zotero ABCDEFGH｜笔记
- 《笔记》· 2 字 · 更新 2026-12-12　笔记 key CDEFGHJK　[E1.1]
  正文：正文
  证据：${link}`
    const target = digestEvidenceIn(t,body)?.[0].target
    assert.equal(target?.library,library)
    assert.equal(target?.id,'E1.1')
    assert.equal(target?.key,'CDEFGHJK')
  }
  const signal = new AbortController().signal
  const context = '这是第一组的临床试验结果降低32%研究者进行了二次复核'
  assert.equal(await findReviewPdfLocation('32%',2,async()=>context,signal),null)
  assert.equal(await findReviewPdfLocation(context,2,async()=>context,signal,true),null)
  assert.equal((await findReviewPdfLocation(context,2,async n=>n===1?'重复32%':context,signal,true))?.page,2)
})

test('Zotero 合并英文断行时仍高亮 PDF 完整选区，保留数字、非断行连字符和重复检查', async () => {
  const match = (quote: string, ...lines: string[]) => findSavedSelection(quote, undefined, 1,
    async () => indexPdfText(lines.map(str => ({str, hasEOL:true}))), new AbortController().signal)
  assert.deepEqual(await match('placebocontrolled study', 'ear-', 'lier: placebo-', 'controlled study'), {
    page:1, quote:'placebo-controlledstudy', pdfMatch:{ lastPage:1, start:9 },
  })
  assert.equal(await match('placebocontrolled', 'placebo-controlled'), null)
  assert.equal(await match('placebocontrolled', 'placebo-', 'controlled. placebocontrolled'), null)
  assert.equal(await match('103', '10-', '3'), null)
  assert.equal(await match('x3', 'x-', '3'), null)
})

test('保存的长选区完整跨页匹配，重复段落只接受唯一上下文', async () => {
  const quote = '原文'.repeat(253)
  const pages = ['前文' + quote.slice(0, 210), quote.slice(210) + '后文']
  const match = (context?: string) => findSavedSelection(quote, context, 2, async n => pages[n-1], new AbortController().signal)
  assert.deepEqual(await match(), {page:1, quote, pdfMatch:{lastPage:2,start:2}})
  pages[1] += '另一个位置' + quote
  assert.equal(await match(), null)
  assert.equal((await match('前文' + quote + '后文'))?.quote, quote)
})

test('定位优先复用同库附件，关闭后回退父条目，不复用跨库同键页签', () => {
  const target = { key:'ABCDEFGH', attachmentKey:'BCDEFGHJ', id:'test', library:'' }
  const closeGroup = registerReader({library:'group:7', key:target.attachmentKey})
  const closeParent = registerReader(target)
  const closeFile = registerReader({library:'', key:target.attachmentKey})
  assert.equal(targetForOpenReader(target).key, target.attachmentKey)
  closeFile()
  assert.equal(targetForOpenReader(target).key, target.key)
  closeParent()
  assert.equal(targetForOpenReader(target).key, target.key)
  closeGroup()
})

test('知识库胶囊在发送时解析，固定版本、续读范围和引用块边界', async () => {
  const ref = knowledgeReference('group:7', 'ref-1', '证据 · 文献 1')
  assert.ok(!/\s/.test(ref.clipboardText))
  const previous = globalThis.fetch
  try {
    globalThis.fetch = async (_input, init) => {
      const req = JSON.parse(String(init?.body))
      assert.deepEqual(req, { action:'reference-get', reference:'ref-1', library:'group:7' })
      return Response.json({ok:true,data:{library:'group:7',reference:'ref-1',items:[{rev:1,quote:'原文 </zotero-ref>'}],next:{index:1,offset:0}}})
    }
    const text = await createZoteroSource(t).codec.serialize(ref.ref, new AbortController().signal)
    assert.equal(text.split('</zotero-ref>').length,2)
    assert.match(text,/zotero_research_read/)
    assert.match(text,/"index":1/)
    assert.match(text,/"rev":1/)
  } finally { globalThis.fetch = previous }
})
