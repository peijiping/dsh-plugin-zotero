// Run after pnpm build: node --test test/saved-searches.test.mjs
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { listSavedSearches } from '../lib/zotero/client.js'
import { runInLibrary } from '../lib/zotero/config.js'

const originalFetch = globalThis.fetch
after(() => { globalThis.fetch = originalFetch })

test('已保存搜索刷新过滤 Zotero 返回的软删除记录', async () => {
  let searches = [
    { key: 'ACTIVE01', data: { name: '保留的搜索', deleted: false } },
    { key: 'UDVUH6DQ', data: { name: '上海医院DRG' } },
    { key: 'LEGACY01', data: { name: '旧版搜索', deleted: 0 } },
    { key: 'DELETED1', data: { name: '已删除搜索', deleted: 1 } },
  ]
  const paths = []
  globalThis.fetch = async (input) => {
    const url = new URL(input)
    paths.push(url.pathname)
    assert.equal(url.searchParams.get('limit'), '1000')
    return Response.json(searches)
  }
  assert.deepEqual((await listSavedSearches()).map(s => s.key), ['ACTIVE01', 'UDVUH6DQ', 'LEGACY01'])

  // 模拟用户在 Zotero 删除搜索后，同一端点仍返回该条记录但标记 deleted。
  searches = searches.map(s => s.key === 'UDVUH6DQ'
    ? { ...s, data: { ...s.data, deleted: true } }
    : s)
  assert.deepEqual((await listSavedSearches()).map(s => s.key), ['ACTIVE01', 'LEGACY01'])
  assert.deepEqual(paths, ['/api/users/0/searches', '/api/users/0/searches'])

  searches = [{ key: 'GROUP001', data: { name: '群组搜索', deleted: true } }]
  assert.deepEqual(await runInLibrary('group:123', listSavedSearches), [])
  assert.equal(paths.at(-1), '/api/groups/123/searches')
  searches = []
  assert.deepEqual(await listSavedSearches(), [])
})
