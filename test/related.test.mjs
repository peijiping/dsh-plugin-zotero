import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { registerResearchTools } from '../lib/host/research-tools.js'
import { researchAction } from '../lib/research/service.js'
import { compareDatasetOverlap, extractKeywords } from '../lib/research/retrieval/related.js'

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'related-'))
  const old = process.env.DSH_ZOTERO_RESEARCH_HOME
  const original = globalThis.fetch
  process.env.DSH_ZOTERO_RESEARCH_HOME = root

  const state = { approve: true, calls: 0, requests: [], llmMode: 'claim' }
  const keys = ['A2345678', 'B2345678', 'C2345678', 'D2345678', 'E2345678']
  const item = (key, type, data) => ({ key, version: 1, data: { itemType: type, ...data } })

  const papers = [
    item(keys[0], 'journalArticle', {
      title: 'Multimodal LLM for Pulmonary Nodule Diagnosis',
      abstractNote: 'Adding patient clinical history improved diagnostic accuracy from 85% to 92% on Hospital A 1200 patients 2020-2022.',
    }),
    item(keys[1], 'journalArticle', {
      title: 'Clinical History Supports Multimodal Accuracy',
      abstractNote: 'In pulmonary nodule patients, adding clinical history improved accuracy by 5 percentage points.',
    }),
    item(keys[2], 'journalArticle', {
      title: 'Automated History Shows No Benefit',
      abstractNote: 'Pulmonary nodule study using automated EHR history.',
    }),
    item(keys[3], 'journalArticle', {
      title: 'LoRA Fine-Tuning for Medical Imaging',
      abstractNote: 'Detailed guide to LoRA low-rank adaptation for radiology models on Hospital A 850 patients 2018-2019.',
    }),
    item(keys[4], 'journalArticle', {
      title: 'Abstract-Only Contradiction Candidate',
      abstractNote: 'Adding clinical history showed no significant accuracy gain in pulmonary nodule cohort.',
    }),
  ]

  const files = {
    A2345678: item('F2345678', 'attachment', { parentItem: 'A2345678', contentType: 'application/pdf' }),
    B2345678: item('G2345678', 'attachment', { parentItem: 'B2345678', contentType: 'application/pdf' }),
    C2345678: item('H2345678', 'attachment', { parentItem: 'C2345678', contentType: 'application/pdf' }),
    D2345678: item('J2345678', 'attachment', { parentItem: 'D2345678', contentType: 'application/pdf' }),
  }
  const fulltexts = {
    F2345678: 'Hospital A cohort enrolled 1200 pulmonary nodule patients from 2020 to 2022. Adding patient clinical history improved accuracy from 85% to 92%.',
    G2345678: 'Hospital A cohort of 1200 pulmonary nodule patients from 2020 to 2022. Adding clinical history improved diagnostic accuracy by 5 percentage points.',
    H2345678: 'In 3000 pulmonary nodule patients, adding EHR clinical history showed no significant change in accuracy (p=0.41).',
    J2345678: 'LoRA low-rank adaptation reduces trainable parameters. Evaluated on Hospital A 850 patients during 2018-2019.',
  }
  const note2 = item('K2345678', 'note', {
    parentItem: 'B2345678',
    note: '<p>如果所有训练数据来自同一家医院，模型可能学到医院设备特征。</p>',
  })
  const ann2 = item('M2345678', 'annotation', {
    parentItem: 'G2345678',
    annotationType: 'highlight',
    annotationText: 'single hospital training data',
    annotationComment: '医院设备特征导致泛化下降',
    annotationPageLabel: '5',
  })

  globalThis.fetch = async (url) => {
    const u = new URL(url)
    const path = u.pathname
    state.requests.push(path)
    const list = (rows) => Response.json(rows, { headers: { 'Total-Results': String(rows.length) } })
    if (path.endsWith('/items/top')) return list(papers)
    if (path.endsWith('/items')) return list([])
    if (path.endsWith('/children')) {
      for (const [pkey, f] of Object.entries(files)) {
        if (path.includes('/' + pkey + '/')) return list(pkey === 'B2345678' ? [f, note2] : [f])
        if (path.includes('/' + f.key + '/')) return list(pkey === 'B2345678' ? [ann2] : [])
      }
      return list([])
    }
    if (path.endsWith('/fulltext')) {
      for (const [fkey, content] of Object.entries(fulltexts)) {
        if (path.includes('/' + fkey + '/')) return Response.json({ content })
      }
      return new Response('', { status: 404 })
    }
    const match = [...papers, ...Object.values(files), note2, ann2].find((x) => path.endsWith('/' + x.key))
    if (!match) throw Error('Unexpected ' + path)
    return Response.json(match)
  }

  const tools = new Map()
  const llm = {
    listProviders: () => [{ id: 'local' }],
    prepareCall: async () => ({
      stream: async function* (req) {
        state.calls++
        const input = JSON.parse(req.messages[0].content[0].text)
        if (input.title && !input.candidateTitle) {
          // Anchor dataset extraction
          yield {
            type: 'text-delta',
            text: JSON.stringify({ source: 'Hospital A', sampleSize: '1200', period: '2020-2022' }),
          }
          return
        }
        const first = input.materials[0].text
        if (state.llmMode === 'dataset') {
          if (input.candidateTitle.includes('Supports')) {
            yield {
              type: 'text-delta',
              text: JSON.stringify({
                decision: 'same',
                source: 1,
                reason: '同一医院同期同样本量',
                quote: first.slice(0, 48),
                dataset: { source: 'Hospital A', sampleSize: '1200', period: '2020-2022' },
              }),
            }
          } else {
            yield {
              type: 'text-delta',
              text: JSON.stringify({
                decision: 'same',
                source: 1,
                reason: '不同年份与样本量',
                quote: first.slice(0, 48),
                dataset: { source: 'Hospital A', sampleSize: '850', period: '2018-2019' },
              }),
            }
          }
          return
        }
        if (state.llmMode === 'fake_quote') {
          yield {
            type: 'text-delta',
            text: JSON.stringify({ decision: 'support', source: 1, reason: 'fake', quote: 'totally fabricated text' }),
          }
          return
        }
        if (input.candidateTitle.includes('Supports')) {
          const idx = input.materials.findIndex((m) => m.text.includes('improved diagnostic accuracy by 5 percentage points'))
          yield {
            type: 'text-delta',
            text: JSON.stringify({
              decision: 'support',
              source: idx + 1,
              reason: '准确率提高 5 个百分点',
              quote: 'improved diagnostic accuracy by 5 percentage points',
              comparison: { population: '肺结节患者', sampleSize: '1200', result: '准确率提高 5%' },
            }),
          }
        } else if (input.candidateTitle.includes('No Benefit')) {
          const idx = input.materials.findIndex((m) => m.text.includes('showed no significant change in accuracy (p=0.41)'))
          yield {
            type: 'text-delta',
            text: JSON.stringify({
              decision: 'contradict',
              source: idx + 1,
              reason: '电子病历自动提取无显著变化',
              quote: 'showed no significant change in accuracy (p=0.41)',
              comparison: { population: '肺结节患者', sampleSize: '3000', detail: '电子病历自动提取', result: '无显著变化' },
            }),
          }
        } else {
          // Abstract-only contradiction must be demoted to unclear because contradict requires fulltext
          yield {
            type: 'text-delta',
            text: JSON.stringify({
              decision: 'contradict',
              source: 1,
              reason: '仅摘要提到无显著提升',
              quote: 'no significant accuracy gain',
            }),
          }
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

  return { state, call, keys, llm }
}

test('数据集重叠比对严格确定性：来源+样本量+时间一致才标疑似重叠，缺项标信息不全', () => {
  assert.equal(
    compareDatasetOverlap(
      { source: 'A 医院', sampleSize: '1200例', period: '2020—2022' },
      { source: 'A医院', sampleSize: '1,200', period: '2020-2022' },
    ),
    'likely_overlap',
  )
  assert.equal(
    compareDatasetOverlap(
      { source: 'A 医院', sampleSize: '1200', period: '2020-2022' },
      { source: 'A 医院', sampleSize: '850', period: '2018-2019' },
    ),
    'not_overlap',
  )
  assert.equal(
    compareDatasetOverlap(
      { source: 'A 医院', sampleSize: '1200', period: '2020-2022' },
      { source: 'B 医院', sampleSize: undefined, period: '2021' },
    ),
    'insufficient',
  )
  assert.ok(extractKeywords('LoRA low-rank adaptation for medical imaging').length > 0)
})

test('场景 1：关联召回排除锚点本身，审批后仅送片段判定 support/contradict，无正文分歧降为 unclear', async (t) => {
  const { state, call, keys } = await setup(t)
  const rel = await call('search', {
    kind: 'related',
    relation: 'claim',
    paperKey: keys[0],
    claim: 'Adding patient clinical history improved accuracy from 85% to 92%',
    termGroups: [['clinical history'], ['accuracy']],
  })
  assert.equal(state.calls, 0)
  assert.ok(!rel.candidates.some((c) => c.paperKey === keys[0]))
  assert.equal(rel.candidates.length, 3)

  const planned = await call('plan', {
    operation: 'relate',
    runId: rel.runId,
    provider: 'local',
    model: 'demo',
  })
  assert.equal(planned.maxInputCharsPerPaper, 4000)

  // 会话隔离
  await assert.rejects(call('run', { task: planned.task }, 'other-session'))

  // 审批拒绝不调模型
  state.approve = false
  await assert.rejects(call('run', { task: planned.task }))
  assert.equal(state.calls, 0)

  // 审批通过
  state.approve = true
  const done = await call('run', { task: planned.task })
  assert.equal(done.state, 'completed')
  assert.equal(done.counts.support, 1)
  assert.equal(done.counts.contradict, 1)
  assert.equal(done.counts.unclear, 1) // 仅摘要分歧被降为 unclear

  const contradictRows = await call('read', { kind: 'survey', resultSetId: done.resultSetId, bucket: 'contradict' })
  assert.equal(contradictRows.items[0].paper.key, 'C2345678')
  assert.equal(contradictRows.items[0].comparison.sampleSize, '3000')
})

test('场景 2 与 4：同方法与我的旧笔记纯本地关键词召回，不调模型，笔记模式不读全文', async (t) => {
  const { state, call, keys } = await setup(t)
  const method = await call('search', {
    kind: 'related',
    relation: 'method',
    paperKey: keys[0],
    termGroups: [['LoRA', 'low-rank adaptation']],
  })
  assert.equal(state.calls, 0)
  assert.equal(method.candidates.length, 1)
  assert.equal(method.candidates[0].paperKey, 'D2345678')

  state.requests.length = 0
  const notes = await call('search', {
    kind: 'related',
    relation: 'notes',
    paperKey: keys[0],
    termGroups: [['医院设备特征']],
  })
  assert.equal(state.calls, 0)
  assert.equal(notes.candidates.length, 1)
  assert.equal(notes.candidates[0].paperKey, 'B2345678')
  assert.ok(!state.requests.some((p) => p.endsWith('/fulltext')))
})

test('场景 3 与客户端接口：数据集重叠判定 + 伪造原句被拒', async (t) => {
  const { state, keys, llm } = await setup(t)
  state.llmMode = 'dataset'
  const rel = await researchAction(
    {
      action: 'related-search',
      library: '',
      session: 'reader',
      payload: { paperKey: keys[0], relation: 'dataset', termGroups: [['Hospital A']] },
    },
    () => llm,
  )
  assert.equal(rel.candidates.length, 2)
  const plan = await researchAction(
    {
      action: 'related-plan',
      library: '',
      session: 'reader',
      payload: { runId: rel.runId, provider: 'local', model: 'demo' },
    },
    () => llm,
  )
  const done = await researchAction(
    {
      action: 'related-run',
      library: '',
      session: 'reader',
      payload: { task: plan.task },
    },
    () => llm,
  )
  const rows = await researchAction(
    {
      action: 'related-rows',
      library: '',
      session: 'reader',
      payload: { resultSetId: done.resultSetId },
    },
    () => llm,
  )
  const overlaps = Object.fromEntries(rows.items.map((r) => [r.paper.key, r.overlap]))
  assert.equal(overlaps.B2345678, 'likely_overlap')
  assert.equal(overlaps.D2345678, 'not_overlap')

  // 伪造原句被拒，降为 unclear
  state.llmMode = 'fake_quote'
  const plan2 = await researchAction(
    {
      action: 'related-plan',
      library: '',
      session: 'reader',
      payload: { runId: rel.runId, provider: 'local', model: 'demo' },
    },
    () => llm,
  )
  const done2 = await researchAction(
    {
      action: 'related-run',
      library: '',
      session: 'reader',
      payload: { task: plan2.task },
    },
    () => llm,
  )
  assert.equal(done2.counts.unclear, 2)
})

test('端到端还原文档 4 个科研场景（不手传 termGroups，模拟阅读器直接点击）', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'p102-scenarios-'))
  const old = process.env.DSH_ZOTERO_RESEARCH_HOME
  const original = globalThis.fetch
  process.env.DSH_ZOTERO_RESEARCH_HOME = root

  const item = (key, type, data) => ({ key, version: 1, data: { itemType: type, ...data } })
  const papers = [
    // 场景 1 锚点：论文 A
    item('AA234567', 'journalArticle', {
      title: '肺结节多模态融合诊断模型研究',
      abstractNote: '本研究在 500 例肺结节患者中，通过人工整理患者病史信息，将诊断准确率从 85% 提高到 92%。同时采用 LoRA 微调方法并纳入 A 医院 2020-2022 年 1200 例队列。',
    }),
    // 场景 1 支持 2 篇 + 场景 3 重叠 1 篇
    item('BB234567', 'journalArticle', {
      title: '论文 B：病史融合提升肺结节诊断',
      abstractNote: '多中心肺结节患者纳入 A 医院 2020—2022 共 1200 人，加入患者病史后诊断准确率提高 5 个百分点。',
    }),
    item('CC234567', 'journalArticle', {
      title: '论文 C：临床病史对肺结节模型的影响',
      abstractNote: '回顾性收集 A 医院 2018—2019 共 850 例肺结节患者，加入病史后准确率提高 4 个百分点。',
    }),
    // 场景 1 分歧 1 篇
    item('DD234567', 'journalArticle', {
      title: '论文 D：电子病历自动提取病史的局限',
      abstractNote: '在 3000 例肺结节患者中，电子病历自动提取的病史对准确率无显著变化。',
    }),
    // 场景 1 相同方法或数据 3 篇
    item('EE234567', 'journalArticle', {
      title: '论文 E：多模态融合方法在肺结节中的应用',
      abstractNote: '本文采用相同的多模态融合方法处理肺结节影像与文本。',
    }),
    item('FF234567', 'journalArticle', {
      title: '论文 F：A 医院肺结节数据集分析',
      abstractNote: '基于 A 医院 2020-2022 年 1200 例肺结节患者数据集开展验证。',
    }),
    item('GG234567', 'journalArticle', {
      title: '论文 G：肺结节多模态模型架构评估',
      abstractNote: '使用相同的多模态融合模型架构进行肺结节分类。',
    }),
    // 场景 2：LoRA 4 篇
    item('HH234567', 'journalArticle', {
      title: 'LoRA 基本原理详解',
      abstractNote: '详细介绍 LoRA 低秩分解微调方法的基本原理。',
    }),
    item('JJ234567', 'journalArticle', {
      title: 'LoRA 在医学影像中的应用',
      abstractNote: '探讨 LoRA 在医学影像诊断中的迁移效果。',
    }),
    item('KK234567', 'journalArticle', {
      title: 'LoRA 与全参数微调对比研究',
      abstractNote: '系统比较 LoRA 与全参数微调的精度与显存开销。',
    }),
    item('MM234567', 'journalArticle', {
      title: '不同 LoRA 参数对性能的影响',
      abstractNote: '研究不同 LoRA 秩参数对模型泛化性能的影响。',
    }),
    // 场景 4 锚点：模型泛化能力论文
    item('NN234567', 'journalArticle', {
      title: '多中心肺结节影像模型泛化能力研究',
      abstractNote: '当所有训练数据都来自同一家医院时，模型容易学到医院设备特征而非疾病本身特征。',
    }),
  ]

  const files = Object.fromEntries(
    papers.map((p, i) => [p.key, item(`P${i + 2}345678`.slice(0, 8), 'attachment', { parentItem: p.key, contentType: 'application/pdf' })]),
  )
  const fulltexts = {
    [files.BB234567.key]: 'A 医院 2020-2022 1200 例肺结节患者，加入患者病史信息后，模型诊断准确率提高 5 个百分点。',
    [files.CC234567.key]: 'A 医院 2018-2019 850 例肺结节患者，加入患者病史信息后，诊断准确率提高 4 个百分点。',
    [files.DD234567.key]: '3000 例肺结节患者中，采用电子病历自动提取病史，模型诊断准确率没有显著变化。',
    [files.EE234567.key]: '使用相同的多模态融合方法评估肺结节患者。',
    [files.FF234567.key]: '使用相同的数据集：A 医院 2020-2022 年 1200 例肺结节患者。',
    [files.GG234567.key]: '使用相同的多模态模型架构评估肺结节诊断准确率。',
  }
  const oldNote = item('QQ234567', 'note', {
    parentItem: 'BB234567',
    dateModified: '2026-09-12T08:30:00Z',
    note: '<p>如果所有训练数据都来自同一家医院，那么模型可能学到的是医院设备特征，而不是疾病本身的特征。</p>',
  })

  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname
    const list = (rows) => Response.json(rows, { headers: { 'Total-Results': String(rows.length) } })
    if (path.endsWith('/items/top')) return list(papers)
    if (path.endsWith('/items')) return list([])
    if (path.endsWith('/children')) {
      for (const [pkey, f] of Object.entries(files)) {
        if (path.includes('/' + pkey + '/')) return list(pkey === 'BB234567' ? [f, oldNote] : [f])
        if (path.includes('/' + f.key + '/')) return list([])
      }
      return list([])
    }
    if (path.endsWith('/fulltext')) {
      for (const [fkey, content] of Object.entries(fulltexts)) {
        if (path.includes('/' + fkey + '/')) return Response.json({ content })
      }
      return new Response('', { status: 404 })
    }
    const match = [...papers, ...Object.values(files), oldNote].find((x) => path.endsWith('/' + x.key))
    if (!match) throw Error('Unexpected ' + path)
    return Response.json(match)
  }

  let llmCalls = 0
  const llm = {
    listProviders: () => [{ id: 'local' }],
    prepareCall: async () => ({
      stream: async function* (req) {
        llmCalls++
        const input = JSON.parse(req.messages[0].content[0].text)
        if (input.title && !input.candidateTitle) {
          yield { type: 'text-delta', text: JSON.stringify({ source: 'A 医院', sampleSize: '1200', period: '2020-2022' }) }
          return
        }
        const ftIdx = input.materials.findIndex((m) => m.kind === 'fulltext')
        const idx = ftIdx >= 0 ? ftIdx : 0
        const txt = input.materials[idx].text
        if (input.criterion.includes('数据集')) {
          const ds = input.candidateTitle.includes('论文 B') || input.candidateTitle.includes('论文 F')
            ? { source: 'A 医院', sampleSize: '1200', period: '2020-2022' }
            : input.candidateTitle.includes('论文 C')
              ? { source: 'A 医院', sampleSize: '850', period: '2018-2019' }
              : { source: 'A 医院', sampleSize: '', period: '2021' }
          yield {
            type: 'text-delta',
            text: JSON.stringify({ decision: 'same', source: idx + 1, reason: '数据集信息', quote: txt.slice(0, 24), dataset: ds }),
          }
          return
        }
        const title = input.candidateTitle
        if (title.includes('论文 B') || title.includes('论文 C')) {
          yield {
            type: 'text-delta',
            text: JSON.stringify({
              decision: 'support',
              source: idx + 1,
              reason: title.includes('论文 B') ? '准确率提高 5 个百分点' : '准确率提高 4 个百分点',
              quote: txt.slice(0, 30),
              anchorComparison: { population: '肺结节患者', sampleSize: '500 人', detail: '人工整理', result: '准确率提高' },
              comparison: { population: '肺结节患者', sampleSize: title.includes('论文 B') ? '1200 人' : '850 人', detail: '多中心', result: '准确率提高' },
            }),
          }
        } else if (title.includes('论文 D')) {
          yield {
            type: 'text-delta',
            text: JSON.stringify({
              decision: 'contradict',
              source: idx + 1,
              reason: '准确率没有显著变化',
              quote: '模型诊断准确率没有显著变化',
              anchorComparison: { population: '肺结节患者', sampleSize: '500 人', detail: '人工整理', result: '准确率提高' },
              comparison: { population: '肺结节患者', sampleSize: '3000 人', detail: '电子病历自动提取', result: '无显著变化' },
            }),
          }
        } else {
          yield {
            type: 'text-delta',
            text: JSON.stringify({ decision: 'same', source: idx + 1, reason: '相同方法/数据/架构', quote: txt.slice(0, 20) }),
          }
        }
      },
    }),
  }

  t.after(async () => {
    globalThis.fetch = original
    if (old === undefined) delete process.env.DSH_ZOTERO_RESEARCH_HOME
    else process.env.DSH_ZOTERO_RESEARCH_HOME = old
    await rm(root, { force: true, recursive: true })
  })

  // --- 场景 1：阅读论文 A 选中结论，不手传 termGroups，自动召回并分组为 支持(2)/分歧(1)/相同方法或数据(3) ---
  const s1Recall = await researchAction({
    action: 'related-search',
    library: '',
    session: 'reader',
    payload: {
      paperKey: 'AA234567',
      relation: 'claim',
      claim: '加入患者病史信息后，模型诊断准确率从 85% 提高到 92%',
    },
  })
  assert.equal(llmCalls, 0)
  const s1Keys = s1Recall.candidates.map((c) => c.paperKey)
  for (const k of ['BB234567', 'CC234567', 'DD234567', 'EE234567', 'FF234567', 'GG234567']) {
    assert.ok(s1Keys.includes(k), `场景 1 应召回 ${k}`)
  }
  assert.ok(!s1Keys.includes('AA234567'), '场景 1 必须排除当前论文 A')

  const s1Plan = await researchAction(
    { action: 'related-plan', library: '', session: 'reader', payload: { runId: s1Recall.runId, provider: 'local', model: 'demo' } },
    () => llm,
  )
  const s1Done = await researchAction(
    { action: 'related-run', library: '', session: 'reader', payload: { task: s1Plan.task } },
    () => llm,
  )
  assert.equal(s1Done.counts.support, 2)
  assert.equal(s1Done.counts.contradict, 1)
  assert.ok(s1Done.counts.same >= 3)
  const s1Rows = await researchAction({
    action: 'related-rows',
    library: '',
    session: 'reader',
    payload: { resultSetId: s1Done.resultSetId, bucket: 'contradict' },
  })
  assert.equal(s1Rows.items[0].anchorComparison.sampleSize, '500 人')
  assert.equal(s1Rows.items[0].comparison.sampleSize, '3000 人')
  assert.equal(s1Rows.items[0].comparison.detail, '电子病历自动提取')

  // --- 场景 2：点击「相同方法」查 LoRA（0 模型调用，召回 4 篇） ---
  const callsBeforeS2 = llmCalls
  const s2 = await researchAction({
    action: 'related-search',
    library: '',
    session: 'reader',
    payload: { paperKey: 'AA234567', relation: 'method', question: 'LoRA' },
  })
  assert.equal(llmCalls, callsBeforeS2)
  assert.equal(s2.candidates.length, 4)

  // --- 场景 3：发现同一批数据（确定性比对 2 篇疑似重叠、1 篇不重叠） ---
  const s3Recall = await researchAction({
    action: 'related-search',
    library: '',
    session: 'reader',
    payload: { paperKey: 'AA234567', relation: 'dataset', question: 'A 医院' },
  })
  const s3Plan = await researchAction(
    { action: 'related-plan', library: '', session: 'reader', payload: { runId: s3Recall.runId, provider: 'local', model: 'demo' } },
    () => llm,
  )
  const s3Done = await researchAction(
    { action: 'related-run', library: '', session: 'reader', payload: { task: s3Plan.task } },
    () => llm,
  )
  const s3Rows = await researchAction({
    action: 'related-rows',
    library: '',
    session: 'reader',
    payload: { resultSetId: s3Done.resultSetId },
  })
  const overlapByKey = Object.fromEntries(s3Rows.items.map((r) => [r.paper.key, r.overlap]))
  assert.equal(overlapByKey.BB234567, 'likely_overlap')
  assert.equal(overlapByKey.FF234567, 'likely_overlap')
  assert.equal(overlapByKey.CC234567, 'not_overlap')

  // --- 场景 4：阅读模型泛化论文，点「我的笔记」（不手传关键词，0 模型调用，召回 2026-09-12 旧思考） ---
  const callsBeforeS4 = llmCalls
  const s4 = await researchAction({
    action: 'related-search',
    library: '',
    session: 'reader',
    payload: { paperKey: 'NN234567', relation: 'notes' },
  })
  assert.equal(llmCalls, callsBeforeS4)
  assert.equal(s4.candidates.length, 1)
  assert.equal(s4.candidates[0].snippets[0].date, '2026-09-12T08:30:00Z')
  assert.match(s4.candidates[0].snippets[0].quote, /医院设备特征/)
})

test('AI 中英文扩词 + 候选角色标注 + SQLite 缓存与重新关联 + 锚点要素复用', async (t) => {
  const { state, keys, llm } = await setup(t)
  const calls = { expand: 0, roles: 0, anchor: 0, candidate: 0 }
  const customLlm = {
    listProviders: () => [{ id: 'local' }],
    prepareCall: async () => ({
      stream: async function* (req) {
        const sys = req.system ?? req.messages?.[0]?.content?.[0]?.text ?? ''
        const text = req.messages[0].content[0].text
        const input = JSON.parse(text)
        if (input.explicitQuery !== undefined && input.abstract !== undefined) {
          calls.expand++
          yield {
            type: 'text-delta',
            text: JSON.stringify({
              termGroups: [['临床病史', 'clinical history'], ['准确率', 'accuracy']],
              coreClaim: 'Adding patient clinical history improved accuracy',
            }),
          }
          return
        }
        if (Array.isArray(input.candidates)) {
          calls.roles++
          const roles = Object.fromEntries(
            input.candidates.map((c) => [c.key, { role: '原理', summary: '介绍该方法的核心原理与适用条件' }]),
          )
          yield { type: 'text-delta', text: JSON.stringify({ roles }) }
          return
        }
        if (input.title && !input.candidateTitle) {
          calls.anchor++
          yield {
            type: 'text-delta',
            text: JSON.stringify({
              population: '肺结节患者',
              sampleSize: '500 人',
              detail: '人工整理病史',
              result: '准确率 85%→92%',
            }),
          }
          return
        }
        calls.candidate++
        const m = input.materials[0]
        yield {
          type: 'text-delta',
          text: JSON.stringify({
            decision: 'support',
            source: 1,
            reason: '支持锚点结论',
            quote: m.text.slice(0, 24),
            comparison: { population: '肺结节患者', sampleSize: '1200 人', result: '准确率提升' },
          }),
        }
      },
    }),
  }

  // 首次打开：自动扩词 + 角色标注 + 写入 SQLite 缓存
  const first = await researchAction(
    {
      action: 'related-search',
      library: '',
      session: 'reader-cache',
      payload: { paperKey: keys[0], relation: 'method', useCache: true, expand: true, annotate: true },
    },
    () => customLlm,
    undefined,
    () => ({ provider: 'local', model: 'demo' }),
  )
  assert.equal(first.fromCache, false)
  assert.equal(first.expandedByAi, true)
  assert.equal(first.rolesAnnotated, true)
  assert.equal(calls.expand, 1)
  assert.equal(calls.roles, 1)
  assert.ok(first.candidates.length > 0)
  assert.equal(first.candidates[0].role, '原理')
  assert.equal(first.candidates[0].roleSummary, '介绍该方法的核心原理与适用条件')

  // 再次打开：直接命中 SQLite 缓存，0 额外模型调用
  const cached = await researchAction(
    {
      action: 'related-search',
      library: '',
      session: 'reader-cache',
      payload: { paperKey: keys[0], relation: 'method', useCache: true, expand: true, annotate: true },
    },
    () => customLlm,
    undefined,
    () => ({ provider: 'local', model: 'demo' }),
  )
  assert.equal(cached.fromCache, true)
  assert.equal(calls.expand, 1)
  assert.equal(calls.roles, 1)

  // 运行判定任务：锚点要素只抽取 1 次并复用给所有候选
  const plan = await researchAction(
    {
      action: 'related-plan',
      library: '',
      session: 'reader-cache',
      payload: { runId: first.runId, provider: 'local', model: 'demo' },
    },
    () => customLlm,
  )
  const done = await researchAction(
    {
      action: 'related-run',
      library: '',
      session: 'reader-cache',
      payload: { task: plan.task },
    },
    () => customLlm,
  )
  assert.equal(calls.anchor, 1)
  const rows = await researchAction(
    {
      action: 'related-rows',
      library: '',
      session: 'reader-cache',
      payload: { resultSetId: done.resultSetId },
    },
    () => customLlm,
  )
  assert.equal(rows.items[0].anchorComparison.sampleSize, '500 人')
  assert.equal(rows.items[0].anchorComparison.detail, '人工整理病史')

  // 判定完成后重新打开缓存，能带回 lastResultSetId
  const cachedAfterRun = await researchAction(
    {
      action: 'related-search',
      library: '',
      session: 'reader-cache',
      payload: { paperKey: keys[0], relation: 'method', useCache: true, expand: true, annotate: true },
    },
    () => customLlm,
    undefined,
    () => ({ provider: 'local', model: 'demo' }),
  )
  assert.equal(cachedAfterRun.fromCache, true)
  assert.equal(cachedAfterRun.lastResultSetId, done.resultSetId)

  // 从缓存结果点击「打开」（retrieval-open）应能正常定位，不能因 related 覆盖 run 而报错
  const firstParams = new URL(cachedAfterRun.candidates[0].firstUrl).searchParams
  const opened = await researchAction({
    action: 'retrieval-open',
    library: firstParams.get('library') ?? '',
    session: 'reader-cache',
    id: firstParams.get('id'),
    kind: firstParams.get('kind'),
    citation: firstParams.get('citation'),
    bucket: firstParams.get('bucket'),
  })
  assert.equal(opened.key, cachedAfterRun.candidates[0].paperKey)

  // 点击「重新关联」：绕过缓存重新扩词与标注
  const refreshed = await researchAction(
    {
      action: 'related-search',
      library: '',
      session: 'reader-cache',
      payload: { paperKey: keys[0], relation: 'method', useCache: false, refresh: true, expand: true, annotate: true },
    },
    () => customLlm,
    undefined,
    () => ({ provider: 'local', model: 'demo' }),
  )
  assert.equal(refreshed.fromCache, false)
  assert.equal(calls.expand, 2)
  assert.equal(calls.roles, 2)
  void state
})

test('子附件作为锚点时自动回溯父文献主条目，多附件共享同一缓存，独立附件仍拦截', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'related-attach-'))
  const old = process.env.DSH_ZOTERO_RESEARCH_HOME
  const original = globalThis.fetch
  process.env.DSH_ZOTERO_RESEARCH_HOME = root

  const item = (key, type, data) => ({ key, version: 1, data: { itemType: type, ...data } })
  const parentA = item('A2345678', 'journalArticle', {
    title: 'Salivary Flow and Morning Breath Odor',
    abstractNote: 'Basal salivary flow and tongue coating contribute to morning halitosis.',
  })
  const parentB = item('B2345678', 'journalArticle', {
    title: 'Tongue Coating and Halitosis Review',
    abstractNote: 'Tongue coating and salivary flow play key roles in morning halitosis.',
  })
  const attA1 = item('F2345678', 'attachment', { parentItem: 'A2345678', contentType: 'application/pdf', filename: 'orig.pdf' })
  const attA2 = item('F3456789', 'attachment', { parentItem: 'A2345678', contentType: 'application/pdf', filename: 'zh.pdf' })
  const standalone = item('S2345678', 'attachment', { contentType: 'application/pdf', filename: 'orphan.pdf' })
  const cyc1 = item('X2345678', 'attachment', { parentItem: 'Y2345678', contentType: 'application/pdf', filename: 'c1.pdf' })
  const cyc2 = item('Y2345678', 'attachment', { parentItem: 'X2345678', contentType: 'application/pdf', filename: 'c2.pdf' })
  const all = [parentA, parentB, attA1, attA2, standalone, cyc1, cyc2]

  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname
    const list = (rows) => Response.json(rows, { headers: { 'Total-Results': String(rows.length) } })
    if (path.endsWith('/items/top')) return list([parentA, parentB])
    if (path.endsWith('/items')) return list([])
    if (path.endsWith('/children')) {
      if (path.includes('/A2345678/')) return list([attA1, attA2])
      return list([])
    }
    if (path.endsWith('/fulltext')) return new Response('', { status: 404 })
    const match = all.find((x) => path.endsWith('/' + x.key))
    if (!match) throw Error('Unexpected ' + path)
    return Response.json(match)
  }

  t.after(async () => {
    globalThis.fetch = original
    if (old === undefined) delete process.env.DSH_ZOTERO_RESEARCH_HOME
    else process.env.DSH_ZOTERO_RESEARCH_HOME = old
    await rm(root, { force: true, recursive: true })
  })

  // 先用第一个子附件查询：应回溯到父条目并排除父条目自身
  const fromAtt1 = await researchAction({
    action: 'related-search',
    library: '',
    session: 'reader-attach',
    payload: { paperKey: attA1.key, relation: 'claim', useCache: true },
  })
  assert.equal(fromAtt1.fromCache, false)
  assert.equal(fromAtt1.anchor.key, parentA.key)
  assert.equal(fromAtt1.anchor.title, parentA.data.title)
  assert.equal(fromAtt1.anchor.abstract, parentA.data.abstractNote)
  assert.ok(!fromAtt1.candidates.some((c) => c.paperKey === parentA.key))
  assert.ok(fromAtt1.candidates.some((c) => c.paperKey === parentB.key))

  // 第二个子附件与父条目应直接命中同一份缓存
  const fromAtt2 = await researchAction({
    action: 'related-search',
    library: '',
    session: 'reader-attach',
    payload: { paperKey: attA2.key, relation: 'claim', useCache: true },
  })
  assert.equal(fromAtt2.fromCache, true)
  assert.equal(fromAtt2.runId, fromAtt1.runId)
  assert.equal(fromAtt2.anchor.key, parentA.key)
  assert.equal(fromAtt2.anchor.abstract, parentA.data.abstractNote)

  const fromParent = await researchAction({
    action: 'related-search',
    library: '',
    session: 'reader-attach',
    payload: { paperKey: parentA.key, relation: 'claim', useCache: true },
  })
  assert.equal(fromParent.fromCache, true)
  assert.equal(fromParent.runId, fromAtt1.runId)

  // 无父条目的独立附件仍必须拦截
  await assert.rejects(
    researchAction({
      action: 'related-search',
      library: '',
      session: 'reader-attach',
      payload: { paperKey: standalone.key, relation: 'claim', useCache: true },
    }),
    /关联阅读的锚点必须是文献主条目/,
  )

  // 异常循环父级必须安全拦截
  await assert.rejects(
    researchAction({
      action: 'related-search',
      library: '',
      session: 'reader-attach',
      payload: { paperKey: cyc1.key, relation: 'claim', useCache: true },
    }),
    /条目父级关系异常/,
  )
})
