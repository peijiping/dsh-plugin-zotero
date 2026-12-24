import { test } from 'node:test'
import assert from 'node:assert/strict'
import { McpToolBridge, mapping } from '../lib/host/mcp-bridge.js'
import { registerResearchTools } from '../lib/host/research-tools.js'
import { ZoteroWriteToolBridge } from '../lib/host/write-tools.js'
import { getSettings, setSettingsReader } from '../lib/zotero/config.js'

const expected = {
  library: 'get_libraries search_libraries get_collections get_collection_details get_subcollections',
  research_search: 'search_library search_annotations search_collections search_fulltext',
  research_read:
    'get_item_details get_annotations get_content get_collection_items get_item_abstract fulltext_database',
  collection:
    'create_collection update_collection delete_collection add_items_to_collection remove_items_from_collection',
  item: 'trash_item write_item write_metadata',
  tag: 'write_tag',
  note: 'write_note',
  import: 'add_by_identifier',
  citation: 'export_bibliography get_citation list_citation_styles',
}
function setup(t) {
  const settings = getSettings(),
    original = globalThis.fetch
  const config = { ...settings, writeEnabled: true, disabledMcpTools: [] }
  setSettingsReader(() => config)
  const tools = new Map(),
    calls = [],
    approvals = []
  const ctx = {
    tools: {
      register(def) {
        assert.ok(!tools.has(def.name))
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
    get(name) {
      if (name === 'approval')
        return {
          request: async (req) => {
            approvals.push(req)
            return config.approve?.() ?? 'allowed-once'
          },
        }
    },
  }
  const methods = Object.values(expected).join(' ').split(' ')
  globalThis.fetch = async (_, init) => {
    if (config.offline) throw Error('fetch failed')
    const { method, params } = JSON.parse(init.body)
    if (method === 'tools/list')
      return Response.json({
        result: {
          tools: [...methods, 'unknown_write'].map((name) => ({
            name,
            inputSchema: {
              type: 'object',
              properties: Object.fromEntries(
                [
                  'itemKey',
                  'action',
                  'tags',
                  'content',
                  'noteKey',
                  'collectionKey',
                  'deleteItems',
                  'q',
                  'limit',
                  'itemKeys',
                  'name',
                ].map((k) => [k, {}]),
              ),
            },
          })),
        },
      })
    calls.push(params)
    if (config.fail) throw Error('lost response')
    return Response.json({ result: { content: [{ type: 'text', text: 'ok' }] } })
  }
  const mcp = new McpToolBridge(ctx),
    write = new ZoteroWriteToolBridge(ctx)
  const dispose = registerResearchTools(ctx)
  mcp.register()
  write.sync()
  const call = (tool, args) => tools.get('zotero_' + tool).execute(args, { agent: { id: 'chat' } })
  t.after(() => {
    dispose()
    mcp.dispose()
    write.dispose()
    assert.equal(tools.size, 0)
    globalThis.fetch = original
    setSettingsReader(() => settings)
  })
  return { tools, call, config, mcp, write, calls, approvals }
}

test('29 个底层工具全部映射，未知能力不自动开放，反复同步保持 16 个入口', async (t) => {
  const { tools, mcp, write, config } = setup(t)
  for (const [group, list] of Object.entries(expected)) {
    for (const method of list.split(' ')) {
      const entry = mapping(method)
      assert.equal(entry.entry, 'zotero_' + group)
      const props = tools.get(entry.entry).parameters.properties
      for (const name of entry.actions) assert.ok((props.kind ?? props.action).enum.includes(name))
    }
  }
  assert.equal(mapping('unknown_write'), undefined)
  assert.match(tools.get('zotero_item').description, /不要改用 shell\/curl/)
  assert.match(tools.get('zotero_note').description, /纯文本请包成/)
  assert.match(tools.get('zotero_annotation').description, /新建标注不在本工具范围/)
  assert.match(tools.get('zotero_note').parameters.properties.note.description, /script/)
  assert.deepEqual(tools.get('zotero_item').parameters.properties.linkMode.enum, ['imported_file', 'linked_file'])
  assert.match(tools.get('zotero_research_search').description, /options\.libraryID/)
  assert.match(tools.get('zotero_library').description, /list\(limit,offset\)/)
  assert.match(tools.get('zotero_library').parameters.properties.mode.description, /不接受 mode/)
  await mcp.sync()
  await mcp.sync()
  write.sync()
  assert.equal(tools.size, 16)
  assert.ok([...tools.keys()].every((name) => name.startsWith('zotero_')))
  config.writeEnabled = false
  await mcp.sync()
  write.sync()
  assert.equal(tools.size, 10)
  assert.ok(tools.has('zotero_research_search') && !tools.has('zotero_note') && !tools.has('zotero_item'))
})
test('读写隔离，不能在高级查询中混入范围、任意方法、错误参数或已禁用能力', async (t) => {
  const { call, config, calls, approvals } = setup(t)
  const args = { kind: 'advanced', options: { q: 'test' } }
  await call('research_search', args)
  assert.deepEqual(calls, [{ name: 'search_library', arguments: args.options }])
  await assert.rejects(call('research_search', { ...args, library: 'group:7' }))
  await assert.rejects(call('research_read', { kind: 'content', options: { itemKey: 'ABCDEFGH', limit: 8 } }))
  await assert.rejects(
    call('research_read', { kind: 'members', options: { collectionKey: 'ABCDEFGH', mode: 'preview' } }),
    /members 不支持 mode/,
  )
  await assert.rejects(
    call('research_read', { kind: 'members', options: { collectionKey: 'ABCDEFGH', tags: ['x'] } }),
    /members 不支持 tags.*zotero_research_search/,
  )
  await assert.rejects(call('library', { action: 'trash_item', itemKeys: ['ABCDEFGH'] }))
  await assert.rejects(call('library', { action: '__proto__' }))
  config.disabledMcpTools = ['search_library']
  await assert.rejects(call('research_search', args))
  assert.equal(calls.length, 1)
  assert.equal(approvals.length, 0)
})
test('写入须检查总开关、单项禁用、单次审批和审批后配置，失败不重放', async (t) => {
  const { call, config, calls, approvals } = setup(t)
  const remove = () => call('collection', { action: 'delete', collectionKey: 'ABCDEFGH', deleteItems: true })
  config.writeEnabled = false
  await assert.rejects(remove())
  config.writeEnabled = true
  config.disabledMcpTools = ['delete_collection']
  await assert.rejects(remove())
  assert.equal(approvals.length, 0)
  config.disabledMcpTools = []
  config.writeEnabled = true
  config.approve = () => 'rejected'
  await assert.rejects(call('collection', { action: 'delete', collectionKey: 'ABCDEFGH', deleteItems: true }))
  assert.match(approvals.at(-1).reason, /分类结构不可恢复/)
  assert.match(approvals.at(-1).reason, /同时删除分类内条目/)
  await assert.rejects(call('item', { action: 'trash', itemKeys: ['ABCDEFGH'] }))
  assert.match(approvals.at(-1).reason, /可在 Zotero 恢复/)
  await assert.rejects(call('collection', { action: 'remove', collectionKey: 'ABCDEFGH', itemKeys: ['ABCDEFGH'] }))
  assert.match(approvals.at(-1).reason, /条目仍留在文库/)
  // 非破坏性写入不弹审批
  const before = approvals.length
  await call('collection', { action: 'create', name: 'tmp' })
  await call('tag', { action: 'add', itemKey: 'ABCDEFGH', tags: ['test'] })
  assert.equal(approvals.length, before)
  // 审批后开关被关：取消执行
  config.approve = () => {
    config.writeEnabled = false
    return 'allowed-once'
  }
  const beforeCalls = calls.length
  await assert.rejects(call('collection', { action: 'delete', collectionKey: 'ABCDEFGH' }))
  assert.equal(calls.length, beforeCalls)
  config.writeEnabled = true
  config.approve = undefined
  config.fail = true
  const beforeFail = calls.length
  await assert.rejects(call('collection', { action: 'delete', collectionKey: 'ABCDEFGH' }))
  assert.equal(calls.length, beforeFail + 1)
  config.fail = false
  await call('tag', { action: 'add', itemKey: 'ABCDEFGH', tags: ['test'] })
  assert.equal(calls.at(-1).name, 'write_tag')
  assert.equal(calls.at(-1).arguments.action, 'add')
  await call('note', { action: 'append', key: 'ABCDEFGH', note: '<p>test</p>' })
  assert.equal(calls.at(-1).name, 'write_note')
  assert.equal(calls.at(-1).arguments.noteKey, 'ABCDEFGH')
  assert.equal(calls.at(-1).arguments.action, 'append')
})
test('MCP 失联时给出明确错误且不影响工具表', async (t) => {
  const { call, config, tools } = setup(t)
  config.offline = true
  await assert.rejects(call('library', { action: 'list' }), /无法连接集成 MCP/)
  await assert.rejects(call('research_search', { kind: 'advanced', options: { q: 'x' } }), /无法连接集成 MCP/)
  assert.equal(tools.size, 16)
})

test('多路复用工具判别字段置顶带说明，key 描述不被 delete 覆盖，缺参错参给出自纠错提示', async (t) => {
  const { call, tools } = setup(t)
  for (const name of [
    'zotero_note',
    'zotero_annotation',
    'zotero_library',
    'zotero_collection',
    'zotero_item',
    'zotero_tag',
    'zotero_import',
    'zotero_citation',
  ]) {
    const props = tools.get(name).parameters.properties
    assert.equal(Object.keys(props)[0], 'action', `${name} 的 action 应排在 properties 第一位`)
    assert.match(props.action.description ?? '', /必填/, `${name} 的 action 应有说明`)
  }
  assert.equal(Object.keys(tools.get('zotero_research_search').parameters.properties)[0], 'kind')
  assert.match(tools.get('zotero_research_search').parameters.properties.kind.description ?? '', /必填/)
  assert.equal(Object.keys(tools.get('zotero_research_read').parameters.properties)[0], 'kind')
  assert.match(tools.get('zotero_research_read').parameters.properties.kind.description ?? '', /metadata/)
  assert.equal(Object.keys(tools.get('zotero_research_plan').parameters.properties)[0], 'operation')
  assert.match(tools.get('zotero_research_plan').parameters.properties.operation.description ?? '', /必填/)

  // 修复 delete 覆盖 update 的 key 描述 bug
  assert.match(tools.get('zotero_note').parameters.properties.key.description, /update.*append.*delete/)
  assert.match(tools.get('zotero_annotation').parameters.properties.key.description, /update.*delete/)
  assert.match(tools.get('zotero_annotation').parameters.properties.key.description, /kind=annotations/)

  // 复现真实报错 1：zotero_note 漏传 action / 传非法 action / 漏传必填字段
  await assert.rejects(
    call('note', { itemKey: 'L4MGK583', note: '<p>hello</p>' }),
    /zotero_note 缺少必填参数 action.*create \/ update \/ append \/ delete/,
  )
  await assert.rejects(
    call('note', { action: 'add', itemKey: 'L4MGK583', note: '<p>hello</p>' }),
    /zotero_note 的参数 action="add" 无效.*create \/ update \/ append \/ delete/,
  )
  await assert.rejects(
    call('note', { action: 'append', note: '<p>hello</p>' }),
    /zotero_note\(action=append\) 缺少必填参数「key」/,
  )
  await assert.rejects(
    call('annotation', { key: 'ABCDEFGH' }),
    /zotero_annotation 缺少必填参数 action.*update \/ delete/,
  )
  await assert.rejects(
    call('library', {}),
    /zotero_library 缺少必填参数 action.*list \/ byName/,
  )
  await assert.rejects(
    call('library', { action: 'bad' }),
    /zotero_library 的参数 action="bad" 无效.*list \/ byName/,
  )

  // MCP 通道无证据补链时不附加空文本块
  const appended = await call('note', { action: 'append', key: 'ABCDEFGH', note: '<p>plain</p>' })
  assert.equal(appended.content.length, 1)

  // 复现真实报错 2：zotero_research_read 顶层混入未声明参数 mode
  await assert.rejects(
    call('research_read', { kind: 'metadata', mode: 'preview', options: { itemKey: 'L4MGK583', mode: 'standard' } }),
    /不支持顶层参数：mode/,
  )
  await assert.rejects(
    call('research_search', {}),
    /zotero_research_search 缺少必填参数：kind/,
  )
  await assert.rejects(
    call('research_search', { kind: 'invalid_kind' }),
    /zotero_research_search 的参数 kind="invalid_kind" 无效/,
  )
  await assert.rejects(
    call('research_search', { kind: 'context', bogus: 1 }),
    /zotero_research_search 不支持参数：bogus/,
  )
})
