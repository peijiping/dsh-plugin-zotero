import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { registerResearchTools } from '../lib/host/research-tools.js'
import { researchAction } from '../lib/research/service.js'

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'retrieval-'))
  const old = process.env.DSH_ZOTERO_RESEARCH_HOME,
    original = globalThis.fetch
  process.env.DSH_ZOTERO_RESEARCH_HOME = root
  const state = { approve: true, calls: 0, requests: [], bad: false, fail: false }
  const keys = ['ABCDEFGH', 'BCDEFGHJ', 'CDEFGHJK', 'DEFGHJKL']
  const item = (key, type, data) => ({ key, version: 1, data: { itemType: type, ...data } })
  const papers = keys.map((key, i) =>
    item(key, 'journalArticle', {
      title: 'Study ' + i,
      abstractNote: i === 0 ? 'external validation' : i === 1 ? 'internal only' : i === 2 ? 'inconclusive' : '',
    }),
  )
  const file = item('EFGHJKLM', 'attachment', {
    parentItem: keys[0],
    contentType: 'application/pdf',
    title: '原文.pdf',
  })
  const note = item('FGHJKLMN', 'note', { parentItem: keys[0], note: '<p>患者重叠</p>' })
  const annotation = item('GHJKLMNP', 'annotation', {
    parentItem: file.key,
    annotationType: 'highlight',
    annotationText: 'data leakage',
    annotationComment: '可能数据泄漏',
    annotationPageLabel: '5',
  })
  globalThis.fetch = async (url) => {
    const u = new URL(url),
      path = u.pathname
    state.requests.push(path)
    const list = (rows) => Response.json(rows, { headers: { 'Total-Results': String(rows.length) } })
    if (path.endsWith('/items/top')) {
      if (state.top) return list(state.top)
      const i = Number(u.searchParams.get('start'))
      return Response.json([papers[state.bad ? 0 : i]], { headers: { 'Total-Results': '4' } })
    }
    if (path.endsWith('/children')) {
      if (path.includes(file.key))
        return list(state.pair ? [annotation, { ...annotation, key: 'JKLMNPQR' }] : [annotation])
      return list(
        path.includes(keys[0])
          ? [
              file,
              note,
              ...(state.multi
                ? [{ ...file, key: 'HHHHHHHH', data: { ...file.data, title: '中文译本.pdf' } }]
                : []),
              ...(state.snapshot ? [{ ...file, key: 'HHHHHHHH', data: { ...file.data, contentType: 'text/html' } }] : []),
            ]
          : [],
      )
    }
    if (path.endsWith('/fulltext')) {
      const key = path.match(/\/items\/([^/]+)\/fulltext$/)?.[1] ?? ''
      const content = state.fulltext?.[key] ?? state.text ?? 'External validation accuracy decreased in hospital B.'
      return Response.json({ content })
    }
    const match = [...papers, file, ...(state.extra ?? [])].find((x) => path.endsWith('/' + x.key))
    if (!match) throw Error('Unexpected ' + path)
    return Response.json(match)
  }
  const tools = new Map()
  const llm = {
    listProviders: () => [{ id: 'local' }],
    prepareCall: async () => ({
      stream: async function* (req) {
        state.calls++
        if (state.pause) await state.pause()
        if (state.fail && state.calls === 2) throw Error('timeout')
        const input = JSON.parse(req.messages[0].content[0].text)
        assert.equal(input.question, undefined)
        assert.ok(input.criterion)
        assert.ok(input.materials.every((m, i) => m.source === i + 1))
        const first = input.materials[0].text
        yield {
          type: 'text-delta',
          text: JSON.stringify({
            decision: first === 'only internal validation' ? 'no' : 'yes',
            source: 1,
            reason: 'test',
            quote: first === 'inconclusive' ? 'not in source' : first,
          }),
        }
      },
    }),
  }
  const dispose = registerResearchTools({
    tools: {
      register(def) {
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
    get(k) {
      if (k === 'llm') return llm
      if (k === 'approval') return { request: async () => (state.approve ? 'allowed-once' : 'rejected') }
    },
  })
  t.after(async () => {
    dispose()
    globalThis.fetch = original
    if (old === undefined) delete process.env.DSH_ZOTERO_RESEARCH_HOME
    else process.env.DSH_ZOTERO_RESEARCH_HOME = old
    await rm(root, { force: true, recursive: true })
  })
  const call = async (name, args, session = 'chat') =>
    JSON.parse((await tools.get('zotero_research_' + name).execute(args, { agent: { id: session } })).content[0].text)
  const scope = async (args = { wholeLibrary: true }) => (await call('search', { kind: 'scope', ...args })).scopeId
  const plan = async () =>
    call('plan', {
      operation: 'survey',
      scopeId: await scope(),
      provider: 'local',
      model: 'demo',
      question: '验证？',
      criterion: '外部验证',
    })
  return { state, call, keys, scope, plan }
}
test('检索严格限定会话和文库，跨语言找原文，旧链接不能误跳', async (t) => {
  const { state, call, keys, scope } = await setup(t)
  const whole = await call('search', { kind: 'scope' })
  assert.equal(whole.label, '整库')
  assert.equal(whole.papers, keys.length)
  await assert.rejects(scope({ wholeLibrary: true, paperKeys: keys }))
  const id = await scope({ paperKeys: [keys[0]] })
  const args = {
    kind: 'passage',
    scopeId: id,
    question: '跨医院表现下降',
    termGroups: [['external validation'], ['decreased']],
    intent: 'counterexample',
  }
  await assert.rejects(call('search', args, 'other'))
  await assert.rejects(call('search', { ...args, library: 'group:3' }))
  const run = await call('search', args)
  assert.equal(run.items[0].kind, 'fulltext')
  assert.ok(!state.requests.some((path) => path.includes(keys[1]) || path.includes('mcp')))
  const read = { kind: 'passage', runId: run.runId, citationIds: ['1'] }
  assert.match((await call('read', read)).items[0].quote, /decreased/)
  await assert.rejects(call('read', { ...read, citationIds: ['99'] }))
  const open = () =>
    researchAction({
      action: 'retrieval-open',
      library: '',
      session: 'chat',
      kind: 'passage',
      id: run.runId,
      citation: '1',
    })
  assert.equal((await open()).attachmentKey, 'EFGHJKLM')
  state.text = 'changed'
  await assert.rejects(open(), /变化/)
  assert.equal((await call('search', args)).items.length, 1)
})
test('仅笔记标注不读取全文，区分评论与摘录，分页重复时报错', async (t) => {
  const { state, call, scope, keys } = await setup(t)
  state.bad = true
  await assert.rejects(scope(), /重复/)
  const id = await scope({ paperKeys: [keys[0]], sources: ['note', 'annotationText', 'annotationComment'] })
  const args = {
    kind: 'passage',
    scopeId: id,
    question: '泄漏',
    termGroups: [['泄漏', '重叠', 'leakage']],
    intent: 'allMatches',
  }
  const r = await call('search', args)
  assert.deepEqual(
    r.items.map((x) => x.kind),
    ['annotationComment', 'note', 'annotationText'],
  )
  assert.ok(!state.requests.some((p) => p.endsWith('/fulltext')))
  await assert.rejects(call('search', { ...args, sources: ['fulltext'] }))
})
test('统计须审批，拒绝伪造证据，失败重试和分组追问固定版本', async (t) => {
  const { state, call, plan } = await setup(t)
  const { task } = await plan()
  state.approve = false
  await assert.rejects(call('run', { task }))
  assert.equal(state.calls, 0)
  state.approve = true
  state.fail = true
  const partial = await call('run', { task })
  assert.equal(partial.state, 'partial')
  assert.equal(partial.counts.yes, 1)
  assert.equal(partial.counts.missing, 1)
  assert.equal(partial.counts.unclear, 1)
  const done = await call('task', { task, command: 'retry' })
  assert.equal(done.state, 'completed')
  assert.equal(state.calls, 4)
  const read = await call('read', { kind: 'survey', resultSetId: done.resultSetId, bucket: 'yes', limit: 1 })
  assert.equal(read.next, 1)
  for (const [resultSetId, n] of [
    [partial.resultSetId, 1],
    [done.resultSetId, 2],
  ]) {
    const group = await call('search', { kind: 'scope', resultSetId, bucket: 'yes' })
    assert.equal(group.papers, n)
  }
})
test('取消任务后忽略迟到模型结果', async (t) => {
  const { state, call, plan } = await setup(t)
  const { task } = await plan()
  let release, ready
  const wait = new Promise((resolve) => (ready = resolve))
  state.pause = () =>
    new Promise((resolve) => {
      release = resolve
      ready()
    })
  const run = call('run', { task })
  await wait
  await call('task', { task, command: 'cancel' })
  release()
  assert.equal((await run).counts.pending, 4)
})
test('多附件默认全部取文并标注来源，显式映射仍只取指定附件', async (t) => {
  const { state, scope, call, keys } = await setup(t)
  state.multi = true
  state.fulltext = {
    EFGHJKLM: 'Original article on the oral cavity bioreactor and skatole indole putrefaction.',
    HHHHHHHH: '中文译本：口腔生物反应器，类臭素与吲哚参与腐败。',
  }
  const args = { paperKeys: [keys[0]], sources: ['fulltext'] }
  const scopeId = await scope(args)
  const english = await call('search', {
    kind: 'passage',
    scopeId,
    question: 'skatole indole putrefaction',
    termGroups: [['skatole', 'indole', 'putrefaction']],
    intent: 'allMatches',
  })
  assert.equal(english.coverage.kinds.fulltext, 2)
  assert.equal(english.items[0].attachment, 'EFGHJKLM')
  assert.equal(english.items[0].attachmentTitle, '原文.pdf')
  assert.ok(!english.coverage.issues.some((x) => /多个附件/.test(JSON.stringify(x))))
  const chinese = await call('search', {
    kind: 'passage',
    scopeId,
    question: '类臭素',
    termGroups: [['类臭素']],
    intent: 'allMatches',
  })
  assert.equal(chinese.items[0].attachment, 'HHHHHHHH')
  assert.equal(chinese.items[0].attachmentTitle, '中文译本.pdf')
  const opened = await researchAction({
    action: 'retrieval-open',
    library: '',
    session: 'chat',
    kind: 'passage',
    id: chinese.runId,
    citation: '1',
  })
  assert.equal(opened.attachmentKey, 'HHHHHHHH')
  const explicitScope = await scope({ ...args, attachments: [{ paperKey: keys[0], attachment: 'HHHHHHHH' }] })
  const explicit = await call('search', {
    kind: 'passage',
    scopeId: explicitScope,
    question: 'skatole',
    termGroups: [['skatole']],
    intent: 'allMatches',
  })
  assert.equal(explicit.coverage.matched, 0)
  const { task } = await call('plan', { operation: 'index', scopeId: explicitScope })
  assert.equal((await call('run', { task })).counts.indexed, 1)
  assert.ok((await call('task', {})).some((x) => x.id === task))
})
test('混合检索需审批，复用片段向量，服务失败回退关键词', async (t) => {
  const { state, scope, call, keys } = await setup(t)
  const original = globalThis.fetch
  const vars = { DSH_ZOTERO_EMBEDDING_URL: 'http://127.0.0.1:9999/v1/embeddings', DSH_ZOTERO_EMBEDDING_MODEL: 'test' }
  for (const [key, value] of Object.entries(vars)) {
    const old = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (old === undefined) delete process.env[key]
      else process.env[key] = old
    })
  }
  let sent = 0
  globalThis.fetch = async (url, init) => {
    if (String(url) !== vars.DSH_ZOTERO_EMBEDDING_URL) return original(url, init)
    sent++
    if (state.fail) throw Error('offline')
    const { input } = JSON.parse(init.body)
    return Response.json({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) })
  }
  const scopeId = await scope({ paperKeys: [keys[0]], sources: ['abstract'] })
  const run = () => call('search', { kind: 'passage', scopeId, question: '医院', mode: 'hybrid' })
  state.approve = false
  await assert.rejects(run())
  assert.equal(sent, 0)
  state.approve = true
  assert.equal((await run()).mode, 'hybrid')
  assert.equal((await run()).items.length, 1)
  assert.equal(sent, 3)
  state.fail = true
  const fallback = await run()
  assert.equal(fallback.mode, 'keyword')
  assert.equal(fallback.total, 0)
})

test('100 篇清点为 28/52/12/8，读第一页后仍按全部 28 篇追问', async (t) => {
  const { call, plan, state } = await setup(t)
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ'
  const papers = Array.from({ length: 100 }, (_, i) => ({
    key: 'PAPERX' + letters[Math.floor(i / 20)] + letters[i % 20],
    data: { itemType: 'journalArticle', title: '论文 ' + i },
  }))
  const list = (items, total = items.length) => Response.json(items, { headers: { 'Total-Results': String(total) } })
  globalThis.fetch = async (url) => {
    const u = new URL(url)
    if (u.pathname.endsWith('/items/top')) {
      const offset = Number(u.searchParams.get('start'))
      return list(papers.slice(offset, offset + 23), papers.length)
    }
    const key = u.pathname.split('/items/')[1].split('/')[0]
    const i = papers.findIndex((p) => p.key === key.slice(1).padStart(8, 'P'))
    assert.ok(i >= 0)
    if (u.pathname.endsWith('/children'))
      return list(
        i < 92
          ? [
              {
                key: 'F' + key.slice(1),
                data: { itemType: 'attachment', contentType: 'application/pdf', parentItem: key },
              },
            ]
          : [],
      )
    if (u.pathname.endsWith('/fulltext'))
      return Response.json({
        content: i < 28 ? 'external validation' : i < 80 ? 'only internal validation' : 'inconclusive',
      })
    return Response.json(papers[i])
  }
  const { task } = await plan()
  let result = await call('run', { task })
  for (let i = 0; result.state === 'running' && i < 50; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    result = await call('task', { task })
  }
  assert.equal(result.state, 'completed')
  assert.deepEqual(result.counts, { yes: 28, no: 52, unclear: 12, missing: 8, pending: 0, indexed: 0 })
  assert.equal(result.evaluated, 92)
  assert.equal(state.calls, 92)
  const { resultSetId } = result
  const params = new URL(result.urls.yes).searchParams
  const first = await researchAction({
    action: 'retrieval-open',
    session: 'chat',
    library: '',
    ...Object.fromEntries(params),
  })
  assert.equal(first.items.length, 20)
  assert.equal(first.next, 20)
  assert.equal((await call('search', { kind: 'scope', resultSetId, bucket: 'yes' })).papers, 28)
})

test('PDF 中文断词、全角标点可核对，数字和否定词变化不可放行', async () => {
  const { normalize } = await import('../lib/research/retrieval/sources.js')
  const { originalQuote } = await import('../lib/research/retrieval/jobs.js')
  const raw = '选 取 ５６例 医学 院 在校 学 生，进行 鼻 测 法'
  assert.ok(normalize(raw).includes(normalize('56例医学院在校学生')))
  assert.equal(originalQuote(raw, '选取56例医学院在校学生,进行鼻测法'), raw)
  assert.equal(originalQuote(raw, '选取57例医学院在校学生'), undefined)
  assert.equal(originalQuote(raw, '未选取56例医学院在校学生'), undefined)
})

test('同篇两条标注仅评论命中也返回两组完整配对', async (t) => {
  const { state, scope, call, keys } = await setup(t)
  state.pair = true
  const scopeId = await scope({ paperKeys: [keys[0]], sources: ['annotationText', 'annotationComment'] })
  const result = await call('search', { kind: 'passage', scopeId, question: '数据泄漏' })
  assert.equal(result.total, 4)
  for (const key of ['GHJKLMNP', 'JKLMNPQR']) {
    assert.deepEqual(
      result.items
        .filter((item) => item.key === key)
        .map((item) => item.kind)
        .sort(),
      ['annotationComment', 'annotationText'],
    )
  }
})

test('凭记忆检索容忍中文短语中插入修饰语，同时保留原句和严限定范围', async (t) => {
  const { state, keys, call } = await setup(t)
  state.text = '研究对象为医学院在校学生。'
  const input = { kind: 'discover', paperKeys: [keys[0]], question: '医学院学生', termGroups: [['医学院学生']] }
  const hit = await call('search', input)
  assert.equal(hit.items[0].quote, state.text)
  assert.ok(hit.items[0].url.includes(hit.runId))
  assert.equal((await call('search', { ...input, intent: 'allMatches' })).total, 0)
  await assert.rejects(call('search', { ...input, wholeLibrary: true }))
  await assert.rejects(call('search', { ...input, options: { q: '绕过范围' } }))
})

test('discover 后用同一组 paperKeys 批量补读题录，不能混用另一文库 ID', async (t) => {
  const { keys, call, state } = await setup(t)
  const args = { kind: 'metadata', paperKeys: keys.slice(0, 2) }
  const metadata = await call('read', args)
  assert.deepEqual(
    metadata.items.map((row) => row.key),
    args.paperKeys,
  )
  assert.equal(metadata.library, '')
  assert.equal(metadata.items[0].title, 'Study 0')
  assert.equal(metadata.items[0].rev, metadata.items[0].version)
  assert.equal(metadata.items[0].data, undefined)
  assert.equal(state.requests.length, 2)
  await assert.rejects(call('read', { ...args, options: { libraryID: 3 } }))
})

test('不指定范围默认检索整个文库，discover 无需显式整库', async (t) => {
  const { call, keys } = await setup(t)
  const whole = await call('search', { kind: 'scope' })
  assert.equal(whole.label, '整库')
  assert.equal(whole.papers, keys.length)
  const hit = await call('search', {
    kind: 'discover',
    question: '跨医院表现下降',
    termGroups: [['external validation'], ['decreased']],
  })
  assert.equal(hit.range, '整库')
  assert.ok(hit.items.length > 0)
  await assert.rejects(call('search', { kind: 'scope', collection: keys[0], wholeLibrary: true }))
  await assert.rejects(call('search', { kind: 'scope', collection: keys[0], tags: ['x'] }))
})

test('kind=scope 同时带问题时可一步建范围并检索，续页走 runId', async (t) => {
  const { call } = await setup(t)
  const hit = await call('search', {
    kind: 'scope',
    question: 'external validation',
    termGroups: [['external validation']],
    limit: 1,
  })
  assert.equal(hit.range, '整库')
  assert.ok(hit.scopeId && hit.runId)
  assert.equal(hit.items.length, 1)
  assert.ok(typeof hit.next === 'number')
  assert.match(hit.nextHint, /kind=passage.*runId=.*offset=/)
  const next = await call('search', { kind: 'passage', runId: hit.runId, offset: hit.next, limit: 1 })
  assert.equal(next.items.length, 1)
  await assert.rejects(
    call('search', { kind: 'scope', scopeId: hit.scopeId, limit: 50 }),
    /kind=passage\(scopeId, question, termGroups\)/,
  )
  await assert.rejects(call('search', { kind: 'scope', limit: 50 }), /kind=passage/)
})

test('空选区明确提示，已有范围误用 kind=scope 带问题也能检索', async (t) => {
  const { call, scope, keys } = await setup(t)
  await researchAction({
    library: '',
    action: 'panel',
    session: 'chat',
    panel: 'p',
    data: { type: 'selection', keys: [], collection: keys[0] },
  })
  const ctx = await call('search', { kind: 'context' })
  const selection = ctx.panels.find((v) => v.type === 'selection')
  assert.equal(selection.selectedCount, 0)
  assert.equal(selection.collection, keys[0])
  assert.match(selection.selectionHint, /不代表已选文献/)
  await assert.rejects(call('search', { kind: 'scope', current: 'selection' }), /当前没有选中文献.*勾选/)
  const scopeId = await scope({ paperKeys: [keys[0]], sources: ['abstract'] })
  const hit = await call('search', {
    kind: 'scope',
    scopeId,
    question: 'external validation',
    termGroups: [['external validation']],
  })
  assert.equal(hit.items.length, 1)
  await assert.rejects(
    call('search', { kind: 'scope', scopeId, question: 'external validation', collection: keys[1] }),
    /禁止混用不同范围/,
  )
  await researchAction({ library: '', action: 'panel', session: 'chat', panel: 'p' })
})

test('PDF + 网页快照时以 PDF 为正文，长段命中收窄到句子', async (t) => {
  const { state, call, keys } = await setup(t)
  state.snapshot = true
  const filler = 'Background on imaging models and their training regimes. '.repeat(12)
  state.text = filler + 'Accuracy decreased from 94% to 78% on external validation. ' + filler
  const hit = await call('search', {
    kind: 'discover',
    paperKeys: [keys[0]],
    question: 'external validation',
    termGroups: [['external validation'], ['decreased']],
  })
  const item = hit.items.find((x) => x.kind === 'fulltext')
  assert.equal(item.attachment, 'EFGHJKLM')
  assert.ok(item.quote.startsWith('Accuracy decreased from 94% to 78% on external validation.'))
  assert.ok(item.quote.length < 200)
  assert.equal(state.text.slice(item.start, item.end), item.quote)
  assert.equal(item.attachmentTitle, '原文.pdf')
  assert.equal(hit.coverage.issues.length, 0)
})

test('中文长句未给 termGroups 时明确要求拆词，分类内独立笔记可检索', async (t) => {
  const { state, call, keys } = await setup(t)
  await assert.rejects(
    call('search', { kind: 'discover', question: '帮我找一下之前收藏的论文中关于外部验证的研究' }),
    /termGroups/,
  )
  const standalone = { key: 'QRSTUVWX', version: 1, data: { itemType: 'note', note: '<p>思考：数据泄漏风险</p>' } }
  state.top = [standalone]
  state.extra = [standalone]
  const r = await call('search', {
    kind: 'scope',
    collection: keys[1],
    sources: ['note'],
    question: '泄漏',
    termGroups: [['泄漏']],
  })
  assert.equal(r.items[0].key, 'QRSTUVWX')
})
