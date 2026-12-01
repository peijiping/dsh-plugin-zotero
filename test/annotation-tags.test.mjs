// Run after pnpm build. No real Zotero data or authorization is used.
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { after, test } from 'node:test'
import { createHandler } from '../lib/host/router.js'
import { getSettings, setSettingsReader } from '../lib/zotero/config.js'
import { getItemTagState } from '../lib/zotero/client.js'
import { authorize } from '../lib/zotero/write.js'

const originalFetch = globalThis.fetch
const settings = getSettings()
setSettingsReader(() => ({ ...settings, writeEnabled: true }))
after(() => { globalThis.fetch = originalFetch; setSettingsReader(() => settings) })

async function tagRequest(operation, fields = {}, library = '') {
  const req = Readable.from([Buffer.from(JSON.stringify({ key: 'ABCD2345', operation, ...fields }))])
  req.url = `/dsh-zotero/api/item-tag?library=${encodeURIComponent(library)}`
  req.method = 'POST'
  req.headers = { host: '127.0.0.1', 'content-type': 'application/json', 'x-dsh-zotero-write': '1' }
  let status, body
  const res = { writeHead(value) { status = value }, end(value) { body = JSON.parse(value) } }
  await createHandler()(req, res)
  return { status, body }
}

test('标注标签增删改查、保留未修改标签类型、版本回执及冲突保护', async () => {
  let version = 5
  let tags = [{ tag: '保留自动标签', type: 0 }, { tag: '旧名称', type: 1 }]
  let conflict = false
  let writes = 0
  const paths = []
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input)
    if (url.pathname === '/api/') return new Response('', { headers: { 'zotero-server-id': 'test' } })
    if (url.pathname === '/api/local/authorize') return Response.json({ key: 'test-only', remember: false })
    if (url.pathname.endsWith('/items/ABCD2345')) {
      paths.push(url.pathname)
      if (options.method === 'PATCH') {
        writes++
        assert.equal(Number(options.headers['If-Unmodified-Since-Version']), version)
        if (conflict) return new Response('stale', { status: 412 })
        tags = JSON.parse(options.body).tags
        version += 3
        return new Response(null, { status: 204, headers: { 'last-modified-version': String(version) } })
      }
      return Response.json({ key: 'ABCD2345', version, data: { itemType: 'annotation', annotationType: 'highlight', tags } })
    }
    throw new Error(`Unexpected request: ${url}`)
  }
  await authorize()
  assert.deepEqual((await getItemTagState('ABCD2345')).tags, tags)
  const added = await tagRequest('add', { newTag: '口臭机制' })
  assert.equal(added.status, 200, JSON.stringify(added.body))
  assert.equal(added.body.data.version, 8)
  assert.deepEqual(added.body.data.tags, ['保留自动标签', '旧名称', '口臭机制'])
  assert.deepEqual(tags[0], { tag: '保留自动标签', type: 0 })
  assert.equal((await tagRequest('edit', { oldTag: '旧名称', newTag: '研究方法' })).status, 200)
  assert.deepEqual(tags.map(tag => tag.tag), ['保留自动标签', '研究方法', '口臭机制'])
  assert.equal((await tagRequest('delete', { oldTag: '口臭机制' })).status, 200)
  assert.deepEqual(tags.map(tag => tag.tag), ['保留自动标签', '研究方法'])
  const before = writes
  assert.equal((await tagRequest('add', { newTag: '研究方法' })).status, 400)
  assert.equal((await tagRequest('edit', { oldTag: '已不存在', newTag: '新名字' })).status, 400)
  assert.equal(writes, before)
  conflict = true
  assert.equal((await tagRequest('delete', { oldTag: '研究方法' })).status, 412)
  assert.deepEqual(tags.map(tag => tag.tag), ['保留自动标签', '研究方法'])
  conflict = false
  const group = await tagRequest('add', { newTag: '群组标注标签' }, 'group:123')
  assert.equal(group.status, 200)
  assert.equal(paths.at(-1), '/api/groups/123/items/ABCD2345')
})
