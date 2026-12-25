import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { setSettingsReader, getSettings, runInLibrary } from '../lib/zotero/config.js'
import { createHandler } from '../lib/host/router.js'
import { openStore } from '../lib/research/store.js'
import { saveWork } from '../lib/research/artifacts.js'
import { readKnowledge, searchKnowledge } from '../lib/research/knowledge.js'
import { openVisualStore, validatePngBuffer } from '../lib/research/visual/store.js'
import {
  compareTableHeaders,
  mergeExtractedTables,
  validateChartInterpretation,
  validateExtractedTable,
  validateFormulaInterpretation,
  validateOcrResult,
} from '../lib/research/visual/validator.js'
import { analyzeVisualRegion, detectVisualCapabilities, mergeTableDraft } from '../lib/research/visual/engine.js'
import { commitVisualDraft, summarizeVisualStructured } from '../lib/research/visual/commit.js'
import { evidenceAction } from '../lib/research/evidence.js'

// Valid minimal 1x1 PNG binary (89 50 4E 47 ... IHDR 1x1 ... IEND)
const SAMPLE_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const SAMPLE_PNG_BUF = Buffer.from(SAMPLE_PNG_B64, 'base64')

function makeAnchor(overrides = {}) {
  return {
    paperKey: 'ABCDEFGH',
    attachmentKey: 'EFGHJKLM',
    attachmentVersion: 3,
    regions: [
      {
        pageNumber: 8,
        pageLabel: '8',
        rotation: 90,
        pdfRect: [42.125, 318.4, 552.875, 540.15],
        pageSize: [595.28, 841.89],
      },
    ],
    ...overrides,
  }
}

async function withTempHome(t, settingsPatch = {}) {
  const root = await mkdtemp(join(tmpdir(), 'visual-p103-'))
  const oldHome = process.env.DSH_ZOTERO_RESEARCH_HOME
  const prevSettings = getSettings()
  process.env.DSH_ZOTERO_RESEARCH_HOME = root
  setSettingsReader(() => ({ ...prevSettings, ...settingsPatch }))
  t.after(async () => {
    setSettingsReader(() => prevSettings)
    if (oldHome === undefined) delete process.env.DSH_ZOTERO_RESEARCH_HOME
    else process.env.DSH_ZOTERO_RESEARCH_HOME = oldHome
    await rm(root, { recursive: true, force: true })
  })
  return root
}

test('P1-03 视觉存储：PNG 校验、去重、跨库隔离与 pin_count 防误删', async (t) => {
  await withTempHome(t)
  assert.throws(() => validatePngBuffer(Buffer.from('not-a-png')), /PNG/)
  const info = validatePngBuffer(SAMPLE_PNG_BUF)
  assert.equal(info.width, 1)
  assert.equal(info.height, 1)

  const vStore = await openVisualStore()
  t.after(() => vStore.close())

  const saved1 = vStore.saveBlob(SAMPLE_PNG_BUF)
  const saved2 = vStore.saveBlob(SAMPLE_PNG_BUF)
  assert.equal(saved1.sha256, saved2.sha256)

  const draft = vStore.createDraft({
    sessionId: 'sess-1',
    paperKey: 'ABCDEFGH',
    attachmentKey: 'EFGHJKLM',
    attachmentVersion: 3,
    mode: 'table',
    engine: 'manual',
    imageSha256: saved1.sha256,
    anchor: { ...makeAnchor(), library: '', imageSha256: saved1.sha256, imageWidth: 1, imageHeight: 1 },
    contextSent: {},
    rawResult: validateExtractedTable({ kind: 'table', columnPaths: ['Model', 'Acc'], cells: [] }),
  })

  // Cross-library isolation: group:42 cannot read user library blob or draft
  await runInLibrary('group:42', async () => {
    const gStore = await openVisualStore()
    try {
      assert.throws(() => gStore.readBlob(saved1.sha256), /找不到/)
      assert.throws(() => gStore.getDraft(draft.id), /找不到/)
    } finally {
      gStore.close()
    }
  })

  // Pin blob via markCommitted; expired GC must NOT delete committed draft or pinned blob
  vStore.markCommitted(draft.id, 'ev-1', 1)
  const gc1 = vStore.cleanupExpired(Date.now() + 30 * 24 * 60 * 60 * 1000)
  assert.equal(gc1.draftsRemoved, 0)
  assert.equal(gc1.blobsRemoved, 0)
  assert.equal(vStore.readBlob(saved1.sha256).pinCount, 1)
})

test('P1-03 表格校验器：多级表头、疑点扫描（负号/小数点/上下标/区间/模糊留空）与跨页表头比对合并', () => {
  const base = validateExtractedTable({
    kind: 'table',
    caption: 'Table 3. External Validation',
    headerRows: 2,
    stubCols: 1,
    columnPaths: ['Model', 'External / Accuracy (%)', 'External / Sensitivity (%)', 'External / AUC'],
    columnUnits: ['', '%', '%', ''],
    footnotes: { '†': 'Proposed fusion' },
    cells: [
      { row: 2, col: 0, raw: 'Proposed†' },
      { row: 2, col: 1, raw: '923' }, // >100% -> decimal_point suspect
      { row: 2, col: 2, raw: '94.5±1.2' }, // interval suspect
      { row: 2, col: 3, raw: '95' }, // AUC > 1 without % -> decimal_point suspect
      { row: 3, col: 0, raw: 'Ablation' },
      { row: 3, col: 1, raw: '?' }, // unreadable -> forced null
      { row: 3, col: 2, raw: '-3.4' }, // minus_sign suspect
      { row: 3, col: 3, raw: '1.2×10^-3' }, // script suspect
    ],
  })

  const c21 = base.cells.find((c) => c.row === 2 && c.col === 1)
  assert.ok(c21.suspects.some((s) => s.kind === 'decimal_point'))
  const c22 = base.cells.find((c) => c.row === 2 && c.col === 2)
  assert.ok(c22.suspects.some((s) => s.kind === 'interval'))
  const c23 = base.cells.find((c) => c.row === 2 && c.col === 3)
  assert.ok(c23.suspects.some((s) => s.kind === 'decimal_point'))
  const c31 = base.cells.find((c) => c.row === 3 && c.col === 1)
  assert.equal(c31.raw, null, '不可辨认数字必须保持空缺 null，不能填 0')
  assert.ok(c31.suspects.some((s) => s.kind === 'unreadable'))
  const c32 = base.cells.find((c) => c.row === 3 && c.col === 2)
  assert.ok(c32.suspects.some((s) => s.kind === 'minus_sign'))
  const c33 = base.cells.find((c) => c.row === 3 && c.col === 3)
  assert.ok(c33.suspects.some((s) => s.kind === 'script'))

  // Compatible continuation table on Page 9
  const contOk = validateExtractedTable({
    kind: 'table',
    headerRows: 1,
    stubCols: 1,
    columnPaths: ['Model', 'External / Accuracy (%)', 'External / Sensitivity (%)', 'External / AUC'],
    columnUnits: ['', '%', '%', ''],
    cells: [
      { row: 1, col: 0, raw: 'Proposed (Hosp C)' },
      { row: 1, col: 1, raw: '91.8' },
      { row: 1, col: 2, raw: '93.1' },
      { row: 1, col: 3, raw: '0.94' },
    ],
  })
  const previewOk = compareTableHeaders(base, contOk, 9)
  assert.equal(previewOk.compatible, true)
  const merged = mergeExtractedTables(base, contOk, 1, 8, 9)
  assert.deepEqual(merged.mergedPages, [8, 9])
  const p9Cell = merged.cells.find((c) => c.raw === '91.8')
  assert.equal(p9Cell.regionIndex, 1, '续页行应绑定 regionIndex=1 以便回跳第 9 页')

  // Incompatible continuation table (different column count)
  const contBad = validateExtractedTable({
    kind: 'table',
    columnPaths: ['Model', 'Accuracy (%)'],
    cells: [],
  })
  const previewBad = compareTableHeaders(base, contBad, 9)
  assert.equal(previewBad.compatible, false)
  assert.throws(() => mergeExtractedTables(base, contBad, 1, 8, 9), /列数不一致/)
})

test('P1-03 图形对数轴警示、公式符号出处与 OCR 待确认校验', () => {
  const chart = validateChartInterpretation({
    chartType: 'line',
    axes: [
      { name: 'x', label: 'Training Samples (log10)', scale: 'unknown' },
      { name: 'y', label: 'AUC', scale: 'linear' },
    ],
    printedValues: [{ label: 'Peak @ 10^4', raw: '0.95' }],
    estimatedValues: [{ label: 'Mid @ 10^2', approxValue: '~0.88' }],
  })
  assert.equal(chart.hasLogScale, true)
  assert.ok(chart.logScaleWarning.includes('对数'))
  assert.equal(chart.estimatedValues[0].valueOrigin, 'visual_estimate')

  const formula = validateFormulaInterpretation({
    latex: 'F_1 = 2 \\times \\frac{PR}{P+R}',
    equationNumber: '(3)',
    variables: [
      { symbol: 'P', meaning: 'Precision', definitionSource: { status: 'found', quote: 'Precision denotes...', page: 4 } },
      { symbol: 'R', meaning: 'Recall', definitionSource: { status: 'not_in_context' } },
    ],
    derivationSteps: ['Step 1: substitute TP/(TP+FP)'],
  })
  assert.equal(formula.variables[0].definitionSource.status, 'found')
  assert.equal(formula.variables[1].definitionSource.status, 'not_in_context')
  assert.equal(formula.derivationSteps.length, 1)

  const ocr = validateOcrResult({
    language: 'en',
    text: 'reduced false-positive detections to [?待确认] per image',
    blocks: [{ text: 'reduced false-positive detections to [?待确认] per image', confidence: 0.54, uncertainSpans: [] }],
  })
  assert.equal(ocr.hasUncertainTokens, true)
})

test('P1-03 零远程请求安全闸门、本机 OCR 回环限制与视觉模型隔离调用', async (t) => {
  let llmCalls = 0
  let fetchCalls = 0
  const origFetch = globalThis.fetch
  globalThis.fetch = async (...args) => {
    fetchCalls++
    return origFetch(...args)
  }
  t.after(() => {
    globalThis.fetch = origFetch
  })

  const mockLlm = {
    listProviders: () => [{ id: 'deepseek-account' }],
    listModels: async () => [{ id: 'gpt-4o-vision' }],
    prepareCall: async () => ({
      config: {},
      stream: async function* (opts) {
        llmCalls++
        assert.deepEqual(opts.tools, [], '视觉识别调用禁止挂载任何工具')
        assert.ok(opts.messages[0].content[1].text.includes('<untrusted_paper_material>'))
        // First call returns invalid JSON to verify 1 repair retry
        if (llmCalls === 1) {
          yield { type: 'text-delta', text: 'not json at all' }
        } else {
          yield {
            type: 'text-delta',
            text: JSON.stringify({
              kind: 'chart',
              chartType: 'roc',
              axes: [{ name: 'x', label: 'FPR (log)', scale: 'log' }],
              printedValues: [{ label: 'Proposed AUC', raw: '0.95' }],
              estimatedValues: [{ label: 'Point @ 10^2', approxValue: '~0.88' }],
              trends: ['Proposed outperforms baselines'],
            }),
          }
        }
      },
    }),
  }

  // 1. visualExternalConsent = 'never' => ZERO remote calls
  await withTempHome(t, { visualExternalConsent: 'never', localOcrUrl: 'https://remote.example.com/ocr' })
  await assert.rejects(
    () =>
      analyzeVisualRegion(
        {
          mode: 'chart',
          engine: 'host-vision',
          imageBase64: SAMPLE_PNG_B64,
          anchor: makeAnchor(),
          explicitExternalConsent: true,
        },
        () => mockLlm,
      ),
    /禁止视觉截图外发/,
  )
  assert.equal(llmCalls, 0)
  assert.equal(fetchCalls, 0)

  // 2. Non-loopback localOcrUrl must be rejected with ZERO fetch calls
  const caps = await detectVisualCapabilities(() => mockLlm)
  assert.equal(caps.localOcrConfigured, true)
  assert.equal(caps.localOcrValid, false)
  await assert.rejects(
    () =>
      analyzeVisualRegion({
        mode: 'ocr',
        engine: 'local-ocr',
        imageBase64: SAMPLE_PNG_B64,
        anchor: makeAnchor(),
      }),
    /仅允许回环地址/,
  )
  assert.equal(fetchCalls, 0)

  // 3. visualExternalConsent = 'ask' without explicit consent => ZERO remote calls
  const curSettings = getSettings()
  setSettingsReader(() => ({ ...curSettings, visualExternalConsent: 'ask', localOcrUrl: '' }))
  await assert.rejects(
    () =>
      analyzeVisualRegion(
        {
          mode: 'chart',
          engine: 'host-vision',
          imageBase64: SAMPLE_PNG_B64,
          anchor: makeAnchor(),
          explicitExternalConsent: false,
        },
        () => mockLlm,
      ),
    /需由用户预览并明确同意/,
  )
  assert.equal(llmCalls, 0)

  // 4. With explicit consent => invokes host-vision, repairs malformed JSON once, returns validated chart
  const draft = await analyzeVisualRegion(
    {
      mode: 'chart',
      engine: 'host-vision',
      imageBase64: SAMPLE_PNG_B64,
      anchor: makeAnchor(),
      context: { caption: 'Fig. 4' },
      explicitExternalConsent: true,
    },
    () => mockLlm,
  )
  assert.equal(llmCalls, 2)
  assert.equal(draft.rawResult.kind, 'chart')
  assert.equal(draft.rawResult.hasLogScale, true)
})

test('P1-03 端到端入库：表格/估读拦截/OCR独立层/精读卡片写入与模型工具检索读取', async (t) => {
  await withTempHome(t, { researchAccess: 'review', visualExternalConsent: 'ask' })

  // Create a local-text table draft (zero network)
  const draft = await analyzeVisualRegion({
    mode: 'table',
    engine: 'local-text',
    imageBase64: SAMPLE_PNG_B64,
    anchor: makeAnchor(),
    context: {
      caption: 'Table 3. Diagnostic accuracy',
      regionText: 'Model\tAccuracy (%)\tAUC\nResNet\t85.2\t0.89\nProposed\t92.3\t0.95',
      textLayerStatus: 'normal',
    },
  })
  assert.equal(draft.rawResult.kind, 'table')

  // Cross-page merge via mergeTableDraft (preview then confirm)
  const contTable = validateExtractedTable({
    kind: 'table',
    columnPaths: ['Model', 'Accuracy (%)', 'AUC'],
    cells: [
      { row: 1, col: 0, raw: 'Proposed (Hosp C)' },
      { row: 1, col: 1, raw: '91.8' },
      { row: 1, col: 2, raw: '0.94' },
    ],
  })
  const previewRes = await mergeTableDraft({
    draftId: draft.id,
    action: 'preview',
    continuationTable: contTable,
    continuationAnchor: makeAnchor({
      regions: [{ pageNumber: 9, pageLabel: '9', rotation: 0, pdfRect: [40, 200, 540, 320], pageSize: [595.28, 841.89] }],
    }),
  })
  assert.equal(previewRes.preview.compatible, true)
  const confirmMerge = await mergeTableDraft({
    draftId: draft.id,
    action: 'confirm',
    continuationTable: contTable,
    continuationAnchor: makeAnchor({
      regions: [{ pageNumber: 9, pageLabel: '9', rotation: 0, pdfRect: [40, 200, 540, 320], pageSize: [595.28, 841.89] }],
    }),
  })
  assert.equal(confirmMerge.draft.anchor.regions.length, 2)

  // Seed a Reading Card in research.sqlite to verify direct commit + evidence binding
  const rStore = await openStore()
  const card = saveWork(rStore, {
    id: 'card-p103',
    library: '',
    rev: 0,
    kind: 'card',
    name: 'Zhang 2025 精读卡',
    fields: ['主要发现', '待核事项'],
    instruction: '提取关键指标',
    rows: [
      {
        id: 'row-1',
        paper: { key: 'ABCDEFGH', title: 'Zhang 2025', creators: 'Zhang', year: '2025' },
        subject: '主实验',
        cells: [
          { value: '', state: 'missing' },
          { value: '', state: 'missing' },
        ],
      },
    ],
    updated: Date.now(),
  })
  rStore.close()

  // Hard guard: committing a visual_estimate directly into numeric/exact cell must fail
  await assert.rejects(
    () =>
      commitVisualDraft({
        draftId: draft.id,
        paperTitle: 'Zhang 2025',
        status: 'confirmed',
        targetWork: {
          id: card.id,
          rev: card.rev,
          rowId: 'row-1',
          field: '主要发现',
          value: '~0.88',
          valueOrigin: 'visual_estimate',
        },
      }),
    /禁止作为已报告精确数值/,
  )

  // Valid commit into Reading Card with confirmed reported value
  const committed = await commitVisualDraft({
    draftId: draft.id,
    paperTitle: 'Zhang 2025',
    status: 'confirmed',
    cellFocus: { row: 2, col: 1, regionIndex: 0, bbox: [0.3, 0.5, 0.2, 0.1] },
    targetWork: {
      id: card.id,
      rev: card.rev,
      rowId: 'row-1',
      field: '主要发现',
      value: '92.3%',
      valueOrigin: 'reported',
    },
  })
  assert.equal(committed.evidence.kind, 'visual')
  assert.equal(committed.evidence.status, 'confirmed')
  assert.equal(committed.evidence.page, 8)
  assert.equal(committed.work.rows[0].cells[0].value, '92.3%')
  assert.equal(committed.work.rows[0].cells[0].proof.kind, 'visual')
  assert.equal(committed.work.rows[0].cells[0].proof.evidenceId, committed.evidence.id)

  // Verify model-side knowledge search & read expose the visual evidence cleanly
  const rStore2 = await openStore()
  try {
    const searchRes = await searchKnowledge(
      rStore2,
      { kind: 'evidence', evidenceKind: 'visual' },
      'sess-1',
      new AbortController().signal,
    )
    assert.equal(searchRes.items.length, 1)
    assert.equal(searchRes.items[0].visualMode, 'table')

    const readRes = readKnowledge(rStore2, { kind: 'evidence', id: committed.evidence.id })
    assert.equal(readRes.kind, 'visual')
    assert.equal(readRes.visual.mode, 'table')
    assert.equal(readRes.visual.anchor.regions.length, 2)
  } finally {
    rStore2.close()
  }

  // OCR draft commit saves to independent ocr_page table
  const ocrDraft = await analyzeVisualRegion({
    mode: 'ocr',
    engine: 'local-text',
    imageBase64: SAMPLE_PNG_B64,
    anchor: makeAnchor({
      regions: [{ pageNumber: 3, pageLabel: '3', rotation: 0, pdfRect: [20, 100, 500, 400], pageSize: [595.28, 841.89] }],
    }),
    context: { regionText: 'Archival 1995 sensitivity 78.5% [?待确认]' },
  })
  await commitVisualDraft({ draftId: ocrDraft.id, paperTitle: 'Keller 1995', status: 'pending' })
  const vStoreCheck = await openVisualStore()
  try {
    const pages = vStoreCheck.getOcrPages('EFGHJKLM', 3)
    assert.equal(pages.length, 1)
    assert.equal(pages[0].pageNumber, 3)
    assert.equal(pages[0].hasUncertain, true)
  } finally {
    vStoreCheck.close()
  }

  // Read-only researchAccess must block visual commits
  const curSettings2 = getSettings()
  setSettingsReader(() => ({ ...curSettings2, researchAccess: 'read' }))
  await assert.rejects(
    () => commitVisualDraft({ draftId: ocrDraft.id, status: 'confirmed' }),
    /只读模式/,
  )
})

test('P1-03 HTTP 路由注册与写栅栏校验（visual-capabilities / visual-analyze）', async (t) => {
  await withTempHome(t, { visualExternalConsent: 'ask' })
  const handler = createHandler()

  const invoke = async (method, path, headers = {}, body) => {
    const chunks = body ? [Buffer.from(JSON.stringify(body))] : []
    const req = {
      method,
      url: path,
      headers: { host: '127.0.0.1:3090', ...headers },
      async *[Symbol.asyncIterator]() {
        for (const c of chunks) yield c
      },
    }
    let status = 0
    let raw = ''
    const res = {
      writeHead(code) { status = code },
      end(data) { raw = typeof data === 'string' ? data : data ? Buffer.from(data).toString('utf8') : '' },
      once() {},
      off() {},
    }
    await handler(req, res)
    return { status, json: JSON.parse(raw) }
  }

  // GET /dsh-zotero/api/visual-capabilities must be registered in ROUTE_METHODS
  const capRes = await invoke('GET', '/dsh-zotero/api/visual-capabilities')
  assert.equal(capRes.status, 200)
  assert.equal(capRes.json.ok, true)
  assert.equal(capRes.json.data.consentPolicy, 'ask')

  // POST /dsh-zotero/api/visual-analyze without write header must be rejected with 403
  const noHeader = await invoke('POST', '/dsh-zotero/api/visual-analyze', { 'content-type': 'application/json' }, {})
  assert.equal(noHeader.status, 403)

  // POST /dsh-zotero/api/visual-analyze with write header succeeds for local-text
  const okRes = await invoke(
    'POST',
    '/dsh-zotero/api/visual-analyze',
    { 'content-type': 'application/json', 'x-dsh-zotero-write': '1' },
    {
      mode: 'table',
      engine: 'local-text',
      imageBase64: SAMPLE_PNG_B64,
      anchor: makeAnchor(),
      context: { regionText: 'Model\tAcc\nProposed\t92.3' },
    },
  )
  assert.equal(okRes.status, 200)
  assert.equal(okRes.json.ok, true)
  assert.equal(okRes.json.data.rawResult.kind, 'table')
})

test('P1-03 宿主视觉调用：attachments 协议块、inputModalities 选型、reasoningEffort=off 与 finish 错误透传', async (t) => {
  await withTempHome(t, { visualExternalConsent: 'ask' })

  let savedBatches = 0
  const mockAttachments = {
    async saveImages(inputs) {
      savedBatches++
      assert.equal(inputs.length, 1)
      assert.equal(inputs[0].mediaType, 'image/png')
      assert.ok(inputs[0].data instanceof Uint8Array)
      return [{ attachmentId: 'sha256:test123', mediaType: 'image/png', width: 1, height: 1, bytes: inputs[0].data.byteLength }]
    },
  }

  let preparedCalls = 0
  let seenReasoningEffort
  let seenImageBlock
  const mockLlm = {
    listProviders: () => [{ id: 'deepseek-account' }],
    listModels: async () => [
      // text-only model whose name matches old VISION_MODEL_HINT ("pro") must be skipped
      { id: 'deepseek-v4-pro', inputModalities: ['text'] },
      { id: 'deepseek-flash', inputModalities: ['text', 'image'] },
    ],
    prepareCall: async (config, _signal, configure) => {
      preparedCalls++
      const { provider, model, ...controls } = config
      assert.equal(model, 'deepseek-flash', '应优先按 inputModalities 选中支持图片的 deepseek-flash')
      const configured = configure
        ? configure(controls, {
            defaultMaxTokens: 16384,
            reasoning: { efforts: [{ id: 'off' }, { id: 'high' }], defaultEffort: 'high' },
          })
        : controls
      seenReasoningEffort = configured.reasoningEffort
      return {
        config: { provider, model, ...configured },
        inputModalities: ['text', 'image'],
        stream: async function* (opts) {
          seenImageBlock = opts.messages[0].content[0]
          // Return markdown fenced JSON with a harmless trailing comma
          yield {
            type: 'text-delta',
            text: '以下是提取结果：\n```json\n{"kind":"table","caption":"表1","headerRows":1,"stubCols":1,"columnPaths":["特征","P值",],"columnUnits":["","",],"footnotes":{},"cells":[{"row":1,"col":0,"raw":"年龄"},{"row":1,"col":1,"raw":"<0.001"}],}\n```',
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }

  const draft = await analyzeVisualRegion(
    {
      mode: 'table',
      engine: 'host-vision',
      imageBase64: SAMPLE_PNG_B64,
      anchor: makeAnchor(),
      explicitExternalConsent: true,
    },
    () => mockLlm,
    undefined,
    () => mockAttachments,
  )
  assert.equal(savedBatches, 1)
  assert.equal(preparedCalls, 1)
  assert.equal(seenReasoningEffort, 'off')
  assert.deepEqual(seenImageBlock, {
    type: 'image',
    attachment: { attachmentId: 'sha256:test123', mediaType: 'image/png', width: 1, height: 1, bytes: SAMPLE_PNG_BUF.byteLength },
  })
  assert.equal(draft.rawResult.kind, 'table')
  assert.equal(draft.rawResult.columnPaths[0], '特征')

  // Adapter error emitted via terminal finish chunk must NOT be swallowed as "模型输出不是合法 JSON" and must NOT retry
  let errorStreamCalls = 0
  const failingLlm = {
    listProviders: () => [{ id: 'deepseek-account' }],
    listModels: async () => [{ id: 'deepseek-flash', inputModalities: ['text', 'image'] }],
    prepareCall: async (config) => ({
      config,
      inputModalities: ['text', 'image'],
      stream: async function* () {
        errorStreamCalls++
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: { code: 'QUOTA', message: 'insufficient balance' },
          },
        }
      },
    }),
  }

  await assert.rejects(
    () =>
      analyzeVisualRegion(
        {
          mode: 'table',
          engine: 'host-vision',
          imageBase64: SAMPLE_PNG_B64,
          anchor: makeAnchor(),
          explicitExternalConsent: true,
        },
        () => failingLlm,
        undefined,
        () => mockAttachments,
      ),
    /视觉模型额度不足/,
  )
  assert.equal(errorStreamCalls, 1, 'adapter 错误不得误触发 JSON 修复重试')

  // max-tokens truncation should retry once with compact hint and report truncation clearly if still truncated
  let truncatedCalls = 0
  const truncatedLlm = {
    listProviders: () => [{ id: 'deepseek-account' }],
    listModels: async () => [{ id: 'deepseek-flash', inputModalities: ['text', 'image'] }],
    prepareCall: async (config) => ({
      config,
      inputModalities: ['text', 'image'],
      stream: async function* () {
        truncatedCalls++
        yield { type: 'text-delta', text: '{"kind":"table","cells":[{"row":1' }
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
      },
    }),
  }

  await assert.rejects(
    () =>
      analyzeVisualRegion(
        {
          mode: 'table',
          engine: 'host-vision',
          imageBase64: SAMPLE_PNG_B64,
          anchor: makeAnchor(),
          explicitExternalConsent: true,
        },
        () => truncatedLlm,
        undefined,
        () => mockAttachments,
      ),
    /达到长度上限被截断/,
  )
  assert.equal(truncatedCalls, 2)
})

test('P1-03 视觉证据定位回跳（evidence preview）与空白单元格摘要区分', async (t) => {
  await withTempHome(t, { researchAccess: 'review', visualExternalConsent: 'ask' })

  const table = validateExtractedTable({
    kind: 'table',
    caption: '表 1 参与者的人口学与临床特征',
    headerRows: 1,
    stubCols: 1,
    columnPaths: ['特征', '口腔异味组 (n=45)', '正常组 (n=45)', 'P 值'],
    columnUnits: ['', '', '', ''],
    cells: [
      { row: 1, col: 0, raw: '性别, n (%)' },
      { row: 1, col: 1, raw: '' },
      { row: 1, col: 2, raw: '' },
      { row: 1, col: 3, raw: '0.582' },
      { row: 2, col: 0, raw: '模糊项' },
      { row: 2, col: 1, raw: '?' },
    ],
  })
  const summary = summarizeVisualStructured(table)
  assert.ok(!summary.includes('[无法辨认·空缺]'), '普通空白格不应被标为 [无法辨认·空缺]')
  assert.ok(summary.includes('性别, n (%) |  |  | 0.582'))
  assert.ok(summary.includes('[无法辨认]'))

  const draft = await analyzeVisualRegion({
    mode: 'table',
    engine: 'local-text',
    imageBase64: SAMPLE_PNG_B64,
    anchor: makeAnchor({ attachmentVersion: 0 }),
    context: { caption: table.caption, regionText: '特征\tP 值\n性别\t0.582' },
  })
  const committed = await commitVisualDraft({
    draftId: draft.id,
    editedResult: table,
    paperTitle: '测试论文',
    status: 'confirmed',
  })

  // Mock Zotero local API responses for readResearchItem(attachmentKey) and readResearchItem(paperKey)
  let mockAttachmentVersion = 7
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.includes('/items/EFGHJKLM')) {
      return new Response(
        JSON.stringify({
          key: 'EFGHJKLM',
          version: mockAttachmentVersion,
          links: { self: { href: 'https://api.zotero.org/users/1/items/EFGHJKLM' } },
          data: { itemType: 'attachment', parentItem: 'ABCDEFGH', title: '中文译本.pdf' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (s.includes('/items/ABCDEFGH')) {
      return new Response(
        JSON.stringify({
          key: 'ABCDEFGH',
          version: 2,
          links: { self: { href: 'https://api.zotero.org/users/1/items/ABCDEFGH' } },
          data: { itemType: 'journalArticle', title: '测试论文' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response('not found', { status: 404 })
  }
  t.after(() => {
    globalThis.fetch = origFetch
  })

  const previewRes = await evidenceAction({ action: 'preview', id: committed.evidence.id })
  assert.equal(previewRes.reason, '')
  assert.equal(previewRes.matches.length, 1)
  assert.equal(previewRes.matches[0].kind, 'visual')
  assert.equal(previewRes.matches[0].attachmentKey, 'EFGHJKLM')
  assert.equal(previewRes.matches[0].paperKey, 'ABCDEFGH')
  assert.equal(previewRes.matches[0].page, 8)
  assert.equal(previewRes.matches[0].visual.structured.kind, 'table')
  assert.equal(previewRes.matches[0].visual.anchor.regions[0].pageNumber, 8)

  // Save with explicit attachmentVersion > 0, then bump remote version to verify drift detection
  const draftV = await analyzeVisualRegion({
    mode: 'table',
    engine: 'local-text',
    imageBase64: SAMPLE_PNG_B64,
    anchor: makeAnchor({ attachmentVersion: 7 }),
    context: { caption: table.caption, regionText: '特征\tP 值\n性别\t0.582' },
  })
  const committedV = await commitVisualDraft({
    draftId: draftV.id,
    editedResult: table,
    paperTitle: '测试论文',
    status: 'confirmed',
  })
  mockAttachmentVersion = 9
  const drifted = await evidenceAction({ action: 'preview', id: committedV.evidence.id })
  assert.match(drifted.reason, /附件版本已变化/)
  assert.equal(drifted.matches[0].attachmentVersion, 9)
})
