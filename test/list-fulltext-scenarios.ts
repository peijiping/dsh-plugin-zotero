import assert from 'node:assert/strict'
import { attachmentFulltextReference, citationForRef } from '../src/client/reference'
import { evidenceIn, evidenceHref, evidenceFromHref, makeEvidence } from '../src/client/evidence'
import { rememberItemLibrary, setActiveLibrary } from '../src/client/library'
import { dicts } from '../src/client/locales'
import { ITEM_MENU_FULLTEXT, ITEM_MENU_INSERT, itemMenuEntries } from '../src/client/itemContextMenu'
import type { ZoteroItemSummary } from '../src/zotero/types'

const t = (key: string): string => dicts.zh[key] ?? key
const item = (key: string, itemType = 'journalArticle'): ZoteroItemSummary => ({
  key, itemType, title: key, creators: '', year: '', kind: 'pdf', attachments: [], lastRead: null,
})
const single = itemMenuEntries(t, [item('ABCDEFGH')], { copying: false, canReview: true, canDigest: true })
assert.equal(single[0].id, ITEM_MENU_INSERT)
assert.equal(single[0].label, '加入文献信息')
assert.equal(single[1].id, ITEM_MENU_FULLTEXT)
assert.equal(itemMenuEntries(t, [item('ABCDEFGH'), item('BCDEFGHJ')], { copying: false, canReview: true, canDigest: true })[1].id, ITEM_MENU_FULLTEXT)
assert.equal(itemMenuEntries(t, [item('ABCDEFGH', 'note')], { copying: false, canReview: true, canDigest: true }).some((entry) => entry.id === ITEM_MENU_FULLTEXT), false)
assert.equal(itemMenuEntries(t, [item('ABCDEFGH')], { copying: false, canReview: true, canDigest: true, canInsertFulltext: false })[1].disabled, true)

const data = new Map([
  ['BCDEFGHJ', { attachmentKey: 'BCDEFGHJ', revision: 'final-v1', content: '期刊终稿独有结论', truncated: false, fallback: false }],
  ['CDEFGHJK', { attachmentKey: 'CDEFGHJK', revision: 'preprint-v1', content: '预印本独有结论', truncated: false, fallback: false }],
])
let lastUrl = ''
globalThis.fetch = async (input) => {
  lastUrl = String(input)
  const url = new URL(lastUrl, 'http://localhost')
  assert.equal(url.pathname, '/dsh-zotero/api/fulltext')
  const fulltext = data.get(url.searchParams.get('key') ?? '') ?? null
  return new Response(JSON.stringify({ ok: true, data: fulltext }), { headers: { 'content-type': 'application/json' } })
}

const signal = new AbortController().signal
for (const [key, revision, title, expected, absent] of [
  ['BCDEFGHJ', 'final-v1', '终稿.pdf', '期刊终稿独有结论', '预印本独有结论'],
  ['CDEFGHJK', 'preprint-v1', '预印本.pdf', '预印本独有结论', '期刊终稿独有结论'],
]) {
  const evidence = makeEvidence('ABCDEFGH', { attachmentKey: key, library: 'group:42' })
  const source = { key: 'ABCDEFGH', title: '一篇论文', attachmentKey: key, attachmentTitle: title, library: 'group:42', revision, range: 'all', evidence }
  const ref = attachmentFulltextReference(source, title)
  setActiveLibrary('')
  rememberItemLibrary(key, '')
  const body = await citationForRef(t, ref.ref, signal)
  assert.match(lastUrl, /library=group%3A42/)
  assert.ok(body.includes(expected) && !body.includes(absent))
  assert.ok(body.includes(`附件：${title}`))
  const decoded = evidenceIn(body)[0]
  assert.equal(decoded.attachmentKey, key)
  assert.equal(decoded.library, 'group:42')
  assert.equal(evidenceFromHref(evidenceHref(decoded))?.attachmentKey, key)
  const changed = attachmentFulltextReference({ ...source, revision: 'outdated' }, title)
  await assert.rejects(() => citationForRef(t, changed.ref, signal), /全文索引已变化或不可用/)
}
const missing = attachmentFulltextReference({ key: 'ABCDEFGH', title: '一篇论文', attachmentKey: 'DEFGHJKL', attachmentTitle: '缺失.pdf', library: '', revision: 'v1', range: 'all' }, '缺失.pdf')
setActiveLibrary('group:99')
await assert.rejects(() => citationForRef(t, missing.ref, signal), /全文索引已变化或不可用/)
assert.ok(!lastUrl.includes('library='), 'user library must not follow the currently active group')
console.log('List full-text citation scenarios passed')
