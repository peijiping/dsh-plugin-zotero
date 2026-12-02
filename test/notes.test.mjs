// Run after pnpm build: node --test test/notes.test.mjs
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { getItemCollectionState, getItemDetail, listNotes } from '../lib/zotero/client.js'
import { getSettings, runInLibrary, setSettingsReader } from '../lib/zotero/config.js'
import { createNote } from '../lib/zotero/notes.js'
import { authorize } from '../lib/zotero/write.js'

const originalFetch = globalThis.fetch
const settings = getSettings()
setSettingsReader(() => ({ ...settings, writeEnabled: true }))
after(() => {
  globalThis.fetch = originalFetch
  setSettingsReader(() => settings)
})

const item = (key, itemType, extra = {}) => ({ key, version: 1, data: { itemType, ...extra } })
const article = item('ARTICLE1', 'journalArticle', { collections: ['CHILD001', 'OTHER001'] })
article.version = 7
const attachment = item('ATTACH01', 'attachment', { parentItem: article.key })
attachment.links = {alternate:{href:'https://www.zotero.org/users/local/ABCDEFGH/items/ATTACH01'}}
const standalone = item('ATTACH02', 'attachment', { parentItem: false, collections: ['ROOT0001'] })
const note = item('NOTE0001', 'note', { parentItem: article.key, note: '<p>已有笔记</p>' })
const badParent = item('ATTACH03', 'attachment', { parentItem: note.key })
const raws = new Map([article, attachment, standalone, note, badParent,
  item('ANNOT001', 'annotation', { parentItem: attachment.key }),
].map(raw => [raw.key, raw]))
const linkedAnnotation = item('ABCE2345', 'annotation', {
  parentItem: attachment.key, annotationType: 'highlight', annotationText: '证据原文',
  annotationPosition: JSON.stringify({pageIndex:2,rects:[[1,2,3,4]]}),
})
linkedAnnotation.links = {alternate:{href:'https://www.zotero.org/users/local/ABCDEFGH/items/ABCE2345'}}
const writes = []
const noteQueries = []
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(input)
  if (url.pathname === '/api/') return new Response('', { headers: { 'zotero-server-id': 'test' } })
  if (url.pathname === '/api/local/authorize') return Response.json({ key: 'test-only', remember: false })
  if (options.method === 'POST' && url.pathname.endsWith('/items')) {
    const body = JSON.parse(options.body)
    writes.push({ path: url.pathname, body })
    // Emulate Zotero's constraint: a note cannot have an attachment/note parent.
    if ('parentItem' in body[0]) assert.equal(raws.get(body[0].parentItem)?.data.itemType, 'journalArticle')
    return Response.json({ successful: { 0: { key: 'NEWNOTE1', version: 2 } } })
  }
  if (url.pathname.endsWith('/items') && url.searchParams.get('itemType') === 'note') {
    noteQueries.push(url)
    return Response.json([note], { headers: { 'total-results': '12' } })
  }
  const match = url.pathname.match(/\/items\/([^/]+)(.*)$/u)
  if (match) {
    const [, key, suffix] = match
    if (suffix === '/children') {
      if (key === attachment.key && url.searchParams.get('itemType') === 'annotation') return Response.json([linkedAnnotation])
      return Response.json(!url.searchParams.has('itemType') && key === article.key ? [attachment, note] : [])
    }
    if (suffix === '/fulltext') return new Response('', { status: 404 })
    if (url.searchParams.get('format') === 'bib') return new Response('')
    return raws.has(key) ? Response.json(raws.get(key)) : new Response('', { status: 404 })
  }
  if (url.pathname.endsWith('/collections')) return Response.json([
    { key: 'ROOT0001', data: { name: '口腔异味', parentCollection: false } },
    { key: 'CHILD001', data: { name: '病因与发病机制', parentCollection: 'ROOT0001' } },
    { key: 'OTHER001', data: { name: '其他分类', parentCollection: false } },
  ])
  throw new Error(`Unexpected request: ${url}`)
}

test('笔记保存的父条目与附件详情', async (t) => {
  await authorize() // Mock response only; no real authorization or credential persistence.
  const html = '<h2>研究方法</h2><p data-citation="keep">正文</p>'
  await t.test('普通文献保存保持 HTML 原样', async () => {
    assert.deepEqual(await createNote({ parentItem: article.key, note: html }), { key: 'NEWNOTE1', version: 2 })
    assert.deepEqual(writes.at(-1).body, [{ itemType: 'note', parentItem: article.key, note: html }])
  })
  await t.test('附件 key 自动解析到父文献，群组文库不串库', async () => {
    await runInLibrary('group:123', () => createNote({ parentItem: attachment.key, note: html }))
    assert.equal(writes.at(-1).path, '/api/groups/123/items')
    assert.equal(writes.at(-1).body[0].parentItem, article.key)
  })
  await t.test('所有笔记可新建独立笔记，并固定在指定文库', async () => {
    await runInLibrary('group:123', () => createNote({ parentItem: null, note: html }))
    assert.equal(writes.at(-1).path, '/api/groups/123/items')
    assert.deepEqual(writes.at(-1).body, [{ itemType: 'note', note: html }])
  })
  await t.test('所有笔记按修改时间分页，搜索正文并保持群组上下文', async () => {
    const result = await runInLibrary('group:123', () => listNotes({ q: '  研究 & 方法  ', offset: 7, limit: 7 }))
    assert.equal(result.total, 12)
    assert.deepEqual(result.notes.map(({ key, parentItem }) => ({ key, parentItem })), [{ key: note.key, parentItem: article.key }])
    assert.equal(noteQueries.at(-1).pathname, '/api/groups/123/items')
    assert.deepEqual(Object.fromEntries(noteQueries.at(-1).searchParams), {
      itemType: 'note', sort: 'dateModified', direction: 'desc', start: '7', limit: '7', q: '研究 & 方法', qmode: 'everything',
    })
  })
  await t.test('独立附件、笔记、标注和非法父条目在 POST 前拒绝', async () => {
    const count = writes.length
    for (const key of [standalone.key, note.key, 'ANNOT001', badParent.key, 'MISSING1']) {
      await assert.rejects(createNote({ parentItem: key, note: html }))
    }
    assert.equal(writes.length, count)
  })
  await t.test('标注详情将原生条目 URI 转为附件 URI，并保留标注 key', async () => {
    const detail = await getItemDetail(attachment.key, 'apa')
    assert.equal(detail.annotations[0].attachmentURI, 'http://zotero.org/users/local/ABCDEFGH/items/ATTACH01')
    assert.equal(detail.annotations[0].key, linkedAnnotation.key)
    assert.equal(detail.attachments[0].uri, 'http://zotero.org/users/local/ABCDEFGH/items/ATTACH01')
  })
  await t.test('附件视图读取父文献的笔记，刷新后能看到保存结果', async () => {
    const detail = await getItemDetail(attachment.key, 'apa')
    assert.equal(detail.noteParentItem, article.key)
    assert.equal(detail.noteSource.key, article.key)
    assert.deepEqual(detail.notes.map(n => n.key), [note.key])
    assert.deepEqual(detail.attachments.map(a => a.key), [attachment.key])
  })
  await t.test('子附件和子笔记继承父文献的所有分类及完整目录路径', async () => {
    for (const key of [article.key, attachment.key, note.key]) {
      const detail = await getItemDetail(key, 'apa')
      assert.deepEqual(detail.collections, ['CHILD001', 'OTHER001'])
      assert.deepEqual(detail.collectionNames, ['口腔异味 / 病因与发病机制', '其他分类'])
      assert.deepEqual(await getItemCollectionState(key), {
        key: article.key, version: 7, collections: ['CHILD001', 'OTHER001'],
      })
    }
  })
  await t.test('独立附件使用自身分类，群组读取仍在当前文库内解析父文献', async () => {
    const detail = await getItemDetail(standalone.key, 'apa')
    assert.deepEqual(detail.collections, ['ROOT0001'])
    assert.deepEqual(detail.collectionNames, ['口腔异味'])
    assert.equal((await getItemCollectionState(standalone.key)).key, standalone.key)
    await runInLibrary('group:123', async () => {
      assert.deepEqual((await getItemDetail(attachment.key, 'apa')).collectionNames,
        ['口腔异味 / 病因与发病机制', '其他分类'])
      assert.equal((await getItemCollectionState(attachment.key)).key, article.key)
    })
  })
  await t.test('独立附件及笔记不提供新建挂载点，原笔记仍可读取', async () => {
    assert.equal((await getItemDetail(standalone.key, 'apa')).noteParentItem, null)
    const detail = await getItemDetail(note.key, 'apa')
    assert.equal(detail.noteParentItem, null)
    assert.equal(detail.notes[0].key, note.key)
    const regular = await getItemDetail(article.key, 'apa')
    assert.equal(regular.noteParentItem, article.key)
    assert.equal(regular.notes[0].key, note.key)
  })
})
