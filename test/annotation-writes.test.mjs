// Run after pnpm build. All API responses are isolated mocks.
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { patchAnnotation } from '../lib/zotero/annotation-writes.js'
import { getSettings, setSettingsReader } from '../lib/zotero/config.js'
import { authorize } from '../lib/zotero/write.js'

const originalFetch = globalThis.fetch
const settings = getSettings()
setSettingsReader(() => ({ ...settings, writeEnabled: true }))
after(() => { globalThis.fetch = originalFetch; setSettingsReader(() => settings) })

test('评论 PATCH 返回真实版本；无响应版本时重取；冲突不覆盖或重试', async () => {
  let version = 3
  let withHeader = true
  let writes = 0
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input)
    if (url.pathname === '/api/') return new Response('', { headers: { 'zotero-server-id': 'test' } })
    if (url.pathname === '/api/local/authorize') return Response.json({ key: 'test-only', remember: false })
    if (url.pathname.endsWith('/items/ANNOT001')) {
      if (options.method === 'PATCH') {
        writes++
        if (Number(options.headers['If-Unmodified-Since-Version']) !== version) {
          return new Response('stale', { status: 412 })
        }
        assert.deepEqual(JSON.parse(options.body), { annotationComment: '批注' })
        version += 4
        return new Response(null, { status: 204, headers: withHeader ? { 'last-modified-version': String(version) } : {} })
      }
      return Response.json({ key: 'ANNOT001', version, data: { itemType: 'annotation', annotationType: 'highlight', parentItem: 'ATTACH01' } })
    }
    throw new Error(`Unexpected request: ${url}`)
  }
  await authorize()
  assert.equal(await patchAnnotation({ key: 'ANNOT001', version: 3, patch: { comment: '批注' } }), 7)
  withHeader = false
  assert.equal(await patchAnnotation({ key: 'ANNOT001', version: 7, patch: { comment: '批注' } }), 11)
  await assert.rejects(patchAnnotation({ key: 'ANNOT001', version: 7, patch: { comment: '批注' } }))
  assert.equal(writes, 3)
  assert.equal(version, 11)
})
