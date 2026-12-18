// Run after pnpm build: node --test test/group-refresh.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import { after, test } from 'node:test'
import ts from 'typescript'
import { listGroups } from '../lib/zotero/client.js'

const originalFetch = globalThis.fetch
after(() => { globalThis.fetch = originalFetch })

test('群组计数取本地有效顶层条目总数，删除后刷新为 0', async () => {
  let total = 3
  globalThis.fetch = async (input) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/groups')) {
      return Response.json([{ data: { id: 123, name: '测试群组' }, meta: { numItems: 3 } }])
    }
    assert.equal(url.pathname, '/api/groups/123/items/top')
    assert.equal(url.searchParams.get('limit'), '1')
    return Response.json([], { headers: { 'Total-Results': String(total) } })
  }
  assert.equal((await listGroups())[0].itemCount, 3)
  total = 0
  assert.equal((await listGroups())[0].itemCount, 0)
  total = 120
  assert.equal((await listGroups())[0].itemCount, 120)
})

test('计数接口失败或缺少总数时保留群组，不误报 0 或旧计数', async () => {
  let failed = true
  globalThis.fetch = async (input) => {
    if (new URL(input).pathname.endsWith('/groups')) {
      return Response.json([{ data: { id: 123, name: '测试群组' }, meta: { numItems: 3 } }])
    }
    return failed ? new Response('', { status: 500 }) : Response.json([])
  }
  assert.deepEqual(await listGroups(), [{ id: '123', name: '测试群组' }])
  failed = false
  assert.deepEqual(await listGroups(), [{ id: '123', name: '测试群组' }])
})

test('手动刷新重取已展开的群组树，删除当前分类后回到群组根并刷新列表', async () => {
  let collections = [{ key: 'COLL0001', name: '待删除目录', parentKey: false }]
  let groupTreeReads = 0
  const itemQueries = []
  const storage = new Map([['dsh-plugin-zotero.treeState', JSON.stringify({
    selected: { key: 'COLL0001', name: '待删除目录', library: 'group:123' },
    expanded: ['group:123'],
  })]])
  const api = {
    fetchHealth: async () => ({}),
    fetchGroups: async () => [{ id: '123', name: '测试群组', itemCount: 0 }],
    fetchLibraryTree: async library => {
      if (library) groupTreeReads++
      return { libraryName: library ? '测试群组' : '我的文库',
        collections: library ? collections : [], recentCount: 0, searches: [] }
    },
    fetchItems: async query => { itemQueries.push(query); return { total: 0, items: [] } },
    fetchTags: async () => ({ tags: [] }),
    fetchTagUsage: async () => ({ tags: [] }),
  }
  const require = createRequire(import.meta.url)
  const context = vm.createContext({
    exports: {}, AbortController, console,
    window: { localStorage: { getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value) }, setTimeout, clearTimeout },
    require: name => name === './api' ? api : name === './library'
      ? { setActiveLibrary() {}, rememberItemLibrary() {} } : require(name),
  })
  const source = readFileSync(new URL('../src/client/paneStore.ts', import.meta.url), 'utf8')
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText
  vm.runInContext(compiled, context)
  const store = context.exports
  // 旧存档默认展开知识库。独立折叠后即使重载，也不影响原文库的展开与选中。
  assert.equal(store.getPaneState().knowledgeOpen, true)
  store.toggleKnowledge()
  const restored = { ...context, exports: {} }
  vm.runInNewContext(compiled, restored)
  assert.equal(restored.exports.getPaneState().knowledgeOpen, false)
  assert.ok(restored.exports.getPaneState().expanded.has('group:123'))
  assert.equal(restored.exports.getPaneState().selectedCollection.key, 'COLL0001')
  await store.loadTree()
  assert.equal(store.getPaneState().knowledgeOpen, false)
  store.toggleKnowledge()
  assert.equal(JSON.parse(storage.get('dsh-plugin-zotero.treeState')).knowledgeOpen, true)
  assert.equal(groupTreeReads, 1)
  assert.equal(store.getPaneState().groupTrees['123'].collections.length, 1)
  collections = []
  itemQueries.length = 0
  await store.loadTree(true)
  assert.equal(groupTreeReads, 2)
  assert.equal(store.getPaneState().groupTrees['123'].collections.length, 0)
  assert.equal(store.getPaneState().selectedCollection.key, store.TREE_ROOT_ID)
  assert.equal(store.getPaneState().selectedCollection.library, 'group:123')
  assert.ok(itemQueries.some(q => q.library === 'group:123' && !q.collectionKey && !q.scope))
  assert.equal(JSON.parse(storage.get('dsh-plugin-zotero.treeState')).selected.key, store.TREE_ROOT_ID)
  // 文库页签重新挂载会再次 loadTree。个人库空串与未选中必须区分。
  const groupRoot = store.getPaneState().selectedCollection
  for (const library of ['', 'group:123']) {
    for (const kind of ['evidence', 'card', 'matrix']) {
      store.setLibraryPanel({ library, kind })
      await store.loadTree()
      assert.deepEqual(store.getPaneState().libraryPanel, { library, kind })
      assert.equal(store.getPaneState().selectedCollection, groupRoot)
    }
    store.selectCollection(groupRoot)
    assert.equal(store.getPaneState().libraryPanel, null)
  }
  store.setLibraryPanel({ library: 'group:123', kind: 'card' })
  // 切回个人文库后刷新，已展开的群组也必须更新。
  store.selectCollection({ key: store.TREE_ROOT_ID, name: '我的文库', parentKey: false })
  await store.loadTree(true)
  assert.equal(groupTreeReads, 3)
  assert.equal(store.getPaneState().libraryPanel, null)
})
