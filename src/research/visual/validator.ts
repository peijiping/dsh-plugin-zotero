/**
 * P1-03 结构化识别结果校验器：
 * 1. 表格：多级表头归一化、疑点规则扫描（负号/小数点/上下标/区间/不可辨认留空）、跨页表头比对与合并。
 * 2. 图形：对数坐标显式警示、图形估读值（visual_estimate）强制隔离，禁止直写精确数值列。
 * 3. 公式：LaTeX 与变量表校验、区分原文符号出处与 AI 辅助推导。
 * 4. 扫描件 OCR：识别低置信度/占位符并标记待确认。
 */

import { invalid } from '../store.js'
import type {
  ChartAxis,
  ChartEstimatedValue,
  ChartInterpretation,
  ChartPrintedValue,
  ExtractedTable,
  FormulaInterpretation,
  FormulaVariable,
  OcrBlock,
  OcrResult,
  TableCell,
  TableHeaderColumnDiff,
  TableMergePreview,
  TableSuspect,
  VisualAnchor,
  VisualMode,
  VisualRegion,
  VisualStructuredResult,
} from './types.js'

const UNREADABLE_RE = /^(?:\?+|\[?\s*(?:unclear|unreadable|illegible|blur|模糊|无法辨认|待确认)\s*\]?)$/iu
const MINUS_RE = /(?:^|[\s(])[-−–]\s*\d/u
const SCRIPT_RE = /(?:\^|×\s*10|e[+-]\d+|[⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺₀₁₂₃₄₅₆₇₈₉])/iu
const INTERVAL_RE = /(?:±|95%\s*CI|\[\s*[-−]?\d|\(\s*[-−]?\d+(?:\.\d+)?\s*[-–~,]\s*[-−]?\d)/iu
const VALID_ROTATIONS = new Set([0, 90, 180, 270])

function asObj(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asStr(value: unknown, max = 4000): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function asBbox(value: unknown): [number, number, number, number] | undefined {
  if (!Array.isArray(value) || value.length !== 4) return undefined
  const nums = value.map((v) => Number(v))
  if (nums.some((n) => !Number.isFinite(n) || n < 0 || n > 1)) return undefined
  if (nums[2] <= 0 || nums[3] <= 0) return undefined
  return [
    Math.round(nums[0] * 1000) / 1000,
    Math.round(nums[1] * 1000) / 1000,
    Math.round(nums[2] * 1000) / 1000,
    Math.round(nums[3] * 1000) / 1000,
  ]
}

export function validateVisualAnchor(raw: unknown, library: string, fallbackSha?: string): VisualAnchor {
  const obj = asObj(raw)
  const paperKey = asStr(obj.paperKey, 32)
  const attachmentKey = asStr(obj.attachmentKey, 32)
  if (!/^[23456789ABCDEFGHIJKLMNPQRSTUVWXYZ]{8}$/u.test(paperKey)) invalid('paperKey 格式无效')
  if (!/^[23456789ABCDEFGHIJKLMNPQRSTUVWXYZ]{8}$/u.test(attachmentKey)) invalid('attachmentKey 格式无效')
  const attachmentVersion = Number(obj.attachmentVersion ?? 0)
  if (!Number.isSafeInteger(attachmentVersion) || attachmentVersion < 0) invalid('attachmentVersion 无效')
  const imageSha256 = fallbackSha ?? asStr(obj.imageSha256, 64)
  if (!/^[0-9a-f]{64}$/u.test(imageSha256)) invalid('原图摘要无效')
  const imageWidth = Math.max(1, Math.round(Number(obj.imageWidth ?? 1)))
  const imageHeight = Math.max(1, Math.round(Number(obj.imageHeight ?? 1)))
  const rawRegions = Array.isArray(obj.regions) ? obj.regions : []
  if (rawRegions.length === 0 || rawRegions.length > 20) invalid('至少需要 1 个有效 PDF 区域坐标')

  const regions: VisualRegion[] = rawRegions.map((item) => {
    const r = asObj(item)
    const pageNumber = Number(r.pageNumber)
    if (!Number.isSafeInteger(pageNumber) || pageNumber < 1) invalid('PDF 页序号无效')
    const rotationRaw = ((Number(r.rotation ?? 0) % 360) + 360) % 360
    const rotation = (VALID_ROTATIONS.has(rotationRaw) ? rotationRaw : 0) as 0 | 90 | 180 | 270
    const rectArr = Array.isArray(r.pdfRect) ? r.pdfRect.map(Number) : []
    if (rectArr.length !== 4 || rectArr.some((n) => !Number.isFinite(n))) invalid('pdfRect 坐标无效')
    const sizeArr = Array.isArray(r.pageSize) ? r.pageSize.map(Number) : [595, 842]
    if (sizeArr.length !== 2 || sizeArr.some((n) => !Number.isFinite(n) || n <= 0)) invalid('pageSize 尺寸无效')
    return {
      pageNumber,
      pageLabel: asStr(r.pageLabel, 60),
      rotation,
      pdfRect: [
        Math.round(Math.min(rectArr[0], rectArr[2]) * 1e3) / 1e3,
        Math.round(Math.min(rectArr[1], rectArr[3]) * 1e3) / 1e3,
        Math.round(Math.max(rectArr[0], rectArr[2]) * 1e3) / 1e3,
        Math.round(Math.max(rectArr[1], rectArr[3]) * 1e3) / 1e3,
      ],
      pageSize: [
        Math.round(sizeArr[0] * 1e3) / 1e3,
        Math.round(sizeArr[1] * 1e3) / 1e3,
      ],
    }
  })

  return {
    library,
    paperKey,
    attachmentKey,
    attachmentVersion,
    imageSha256,
    imageWidth,
    imageHeight,
    regions,
  }
}

/** 尝试解析单一无歧义数值；含区间、科学计数疑点或模糊文本时不强行解析。 */
export function parseExactNumber(raw: string | null): number | null {
  if (raw === null) return null
  const cleaned = raw.trim().replace(/[†‡*#]+$/gu, '').replace(/%$/u, '').replace(/,/gu, '').replace(/−/gu, '-')
  if (!/^-?\d+(?:\.\d+)?$/u.test(cleaned)) return null
  const n = Number(cleaned)
  return Number.isFinite(n) ? n : null
}

/** 对单元格执行确定性疑点扫描（与模型自报疑点合并去重）。 */
export function scanCellSuspects(
  cell: Pick<TableCell, 'raw' | 'suspects' | 'col'>,
  columnHeader = '',
  columnUnit = '',
): TableSuspect[] {
  const result: TableSuspect[] = []
  const seen = new Set<string>()
  const add = (kind: TableSuspect['kind'], detail: string) => {
    const k = `${kind}:${detail}`
    if (!seen.has(k)) {
      seen.add(k)
      result.push({ kind, detail })
    }
  }

  for (const existing of cell.suspects ?? []) {
    if (existing && typeof existing.kind === 'string' && typeof existing.detail === 'string') {
      add(existing.kind, existing.detail.slice(0, 200))
    }
  }

  if (cell.raw === null || UNREADABLE_RE.test(cell.raw)) {
    add('unreadable', '原图该格难以辨认，已保留空缺（禁止自动填 0）')
    return result
  }

  const text = cell.raw.trim()
  if (text === '') return result

  if (MINUS_RE.test(text)) {
    add('minus_sign', '含负号或连字符，请对照原图确认正负号')
  }
  if (SCRIPT_RE.test(text)) {
    add('script', '含上下标或科学计数法，请核对指数与底数')
  }
  if (INTERVAL_RE.test(text)) {
    add('interval', '含误差/置信区间，请区分主值与区间范围')
  }

  const num = parseExactNumber(text)
  const headerLower = `${columnHeader} ${columnUnit}`.toLowerCase()
  if (num !== null) {
    if (/\b(?:auc|auroc|f1|kappa|dice|iou|r2)\b/iu.test(headerLower) && (num > 1 && num <= 100 && !headerLower.includes('%'))) {
      // e.g. AUC reported as 95 instead of 0.95 or percentage
      add('decimal_point', `指标 ${columnHeader || 'AUC'} 数值为 ${num}，疑似漏小数点或单位为百分数`)
    } else if ((headerLower.includes('%') || /accuracy|sensitivity|specificity|precision|recall/iu.test(headerLower)) && num > 100) {
      add('decimal_point', `百分数指标数值 ${num} 超过 100，疑似漏掉小数点`)
    }
  }
  return result
}

export function validateExtractedTable(raw: unknown): ExtractedTable {
  const obj = asObj(raw)
  const headerRows = Math.max(1, Math.min(6, Math.round(Number(obj.headerRows ?? 1))))
  const stubCols = Math.max(0, Math.min(4, Math.round(Number(obj.stubCols ?? 1))))
  const columnPaths = Array.isArray(obj.columnPaths)
    ? obj.columnPaths.map((v) => asStr(v, 200)).filter(Boolean)
    : []
  const columnUnits = Array.isArray(obj.columnUnits)
    ? obj.columnUnits.map((v) => asStr(v, 60))
    : columnPaths.map(() => '')

  const footnotes: Record<string, string> = {}
  for (const [k, v] of Object.entries(asObj(obj.footnotes))) {
    const key = asStr(k, 20)
    const val = asStr(v, 500)
    if (key && val) footnotes[key] = val
  }

  const rawCells = Array.isArray(obj.cells) ? obj.cells : []
  const cells: TableCell[] = []
  let maxCol = Math.max(0, columnPaths.length - 1)

  for (const item of rawCells) {
    const c = asObj(item)
    const row = Math.round(Number(c.row))
    const col = Math.round(Number(c.col))
    if (!Number.isSafeInteger(row) || row < 0 || !Number.isSafeInteger(col) || col < 0 || row > 500 || col > 60) {
      continue
    }
    if (col > maxCol) maxCol = col
    const rawVal = c.raw === null || c.raw === undefined ? null : asStr(c.raw, 400)
    const normalizedRaw = rawVal === null || UNREADABLE_RE.test(rawVal) ? null : rawVal
    const isDataCell = row >= headerRows && col >= stubCols
    const colHeader = columnPaths[col] ?? ''
    const colUnit = columnUnits[col] ?? ''

    const modelSuspects: TableSuspect[] = Array.isArray(c.suspects)
      ? c.suspects
          .map((s) => asObj(s))
          .filter((s) => typeof s.kind === 'string' && typeof s.detail === 'string')
          .map((s) => ({ kind: s.kind as TableSuspect['kind'], detail: asStr(s.detail, 200) }))
      : []

    const suspects = isDataCell
      ? scanCellSuspects({ raw: normalizedRaw, suspects: modelSuspects, col }, colHeader, colUnit)
      : modelSuspects

    const numericValue = isDataCell ? parseExactNumber(normalizedRaw) : null
    cells.push({
      row,
      col,
      ...(Number(c.rowSpan) > 1 ? { rowSpan: Math.min(20, Math.round(Number(c.rowSpan))) } : {}),
      ...(Number(c.colSpan) > 1 ? { colSpan: Math.min(20, Math.round(Number(c.colSpan))) } : {}),
      raw: normalizedRaw,
      ...(numericValue !== null ? { numericValue } : {}),
      ...(asStr(c.unit, 40) ? { unit: asStr(c.unit, 40) } : {}),
      ...(Array.isArray(c.footnoteRefs) && c.footnoteRefs.length
        ? { footnoteRefs: c.footnoteRefs.map((x) => asStr(x, 12)).filter(Boolean) }
        : {}),
      ...(suspects.length > 0 ? { suspects } : {}),
      ...(asBbox(c.bbox) ? { bbox: asBbox(c.bbox) } : {}),
      regionIndex: Number.isSafeInteger(Number(c.regionIndex)) && Number(c.regionIndex) >= 0 ? Number(c.regionIndex) : 0,
      verified: c.verified === true,
    })
  }

  // Ensure columnPaths covers maxCol
  while (columnPaths.length <= maxCol) {
    columnPaths.push(`列 ${columnPaths.length + 1}`)
  }
  while (columnUnits.length < columnPaths.length) {
    columnUnits.push('')
  }

  const mergedPages = Array.isArray(obj.mergedPages)
    ? [...new Set(obj.mergedPages.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))]
    : undefined

  return {
    kind: 'table',
    ...(asStr(obj.caption, 600) ? { caption: asStr(obj.caption, 600) } : {}),
    headerRows,
    stubCols,
    columnPaths,
    columnUnits,
    footnotes,
    cells,
    ...(mergedPages && mergedPages.length ? { mergedPages } : {}),
    ...(Array.isArray(obj.notes) ? { notes: obj.notes.map((x) => asStr(x, 300)).filter(Boolean) } : {}),
  }
}

function normalizeHeaderToken(s: string): string {
  return s.normalize('NFKC').toLowerCase().replace(/[\s()[\]（）、/:：_-]+/gu, '')
}

/** 跨页续表表头一致性校验（合并前必须经用户确认）。 */
export function compareTableHeaders(
  base: ExtractedTable,
  continuation: ExtractedTable,
  continuationPage: number,
): TableMergePreview {
  const baseColumns = base.columnPaths.length
  const continuationColumns = continuation.columnPaths.length
  const maxCols = Math.max(baseColumns, continuationColumns)
  const diffs: TableHeaderColumnDiff[] = []
  let mismatchCount = 0

  for (let i = 0; i < maxCols; i++) {
    const b = base.columnPaths[i] ?? ''
    const c = continuation.columnPaths[i] ?? ''
    const matched = b !== '' && c !== '' && normalizeHeaderToken(b) === normalizeHeaderToken(c)
    if (!matched) mismatchCount++
    diffs.push({ colIndex: i, baseHeader: b, continuationHeader: c, matched })
  }

  // Group continuation data rows for preview
  const dataRowsMap = new Map<number, TableCell[]>()
  for (const cell of continuation.cells) {
    if (cell.row < continuation.headerRows) continue
    const list = dataRowsMap.get(cell.row) ?? []
    list.push(cell)
    dataRowsMap.set(cell.row, list)
  }
  const previewRows = [...dataRowsMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, rowCells]) => rowCells.sort((a, b) => a.col - b.col))

  const compatible = baseColumns === continuationColumns && mismatchCount === 0
  const reason = compatible
    ? `表头结构完全一致（${baseColumns}/${baseColumns} 列匹配），请确认后合并第 ${continuationPage} 页续表`
    : baseColumns !== continuationColumns
      ? `列数不一致（主页 ${baseColumns} 列 vs. 续页 ${continuationColumns} 列），不建议直接合并`
      : `有 ${mismatchCount} 列表头名称不一致，请人工核对后再决定是否合并`

  return {
    compatible,
    reason,
    baseColumns,
    continuationColumns,
    diffs,
    previewRows,
    continuationPage,
  }
}

/** 合并主页表与续页数据行，为续页每格绑定新的 regionIndex 以便按页精确回跳。 */
export function mergeExtractedTables(
  base: ExtractedTable,
  continuation: ExtractedTable,
  newRegionIndex: number,
  basePage: number,
  continuationPage: number,
): ExtractedTable {
  if (base.columnPaths.length !== continuation.columnPaths.length) {
    invalid(`列数不一致（${base.columnPaths.length} vs. ${continuation.columnPaths.length}），无法合并跨页表格`)
  }
  const maxBaseRow = base.cells.reduce((acc, c) => Math.max(acc, c.row), base.headerRows - 1)
  const contDataRows = [...new Set(continuation.cells.filter((c) => c.row >= continuation.headerRows).map((c) => c.row))]
    .sort((a, b) => a - b)
  const rowRemap = new Map<number, number>()
  contDataRows.forEach((oldRow, idx) => rowRemap.set(oldRow, maxBaseRow + 1 + idx))

  const appendedCells: TableCell[] = continuation.cells
    .filter((c) => c.row >= continuation.headerRows)
    .map((c) => ({
      ...c,
      row: rowRemap.get(c.row) ?? c.row,
      regionIndex: newRegionIndex,
    }))

  const mergedPages = [...new Set([...(base.mergedPages ?? [basePage]), continuationPage])]
  return {
    ...base,
    footnotes: { ...base.footnotes, ...continuation.footnotes },
    cells: [...base.cells, ...appendedCells],
    mergedPages,
  }
}

export function validateChartInterpretation(raw: unknown): ChartInterpretation {
  const obj = asObj(raw)
  const validTypes = new Set(['line', 'bar', 'scatter', 'roc', 'box', 'heatmap', 'architecture', 'flowchart', 'other'])
  const chartType = validTypes.has(String(obj.chartType))
    ? (String(obj.chartType) as ChartInterpretation['chartType'])
    : 'other'

  const axes: ChartAxis[] = (Array.isArray(obj.axes) ? obj.axes : []).map((item) => {
    const a = asObj(item)
    const name = ['x', 'y', 'y2', 'color'].includes(String(a.name))
      ? (String(a.name) as ChartAxis['name'])
      : 'x'
    const label = asStr(a.label, 200)
    const scaleRaw = String(a.scale ?? 'unknown')
    const inferredLog = /\b(?:log|log10|log2|ln|对数)\b/iu.test(`${label} ${asStr(a.range, 80)}`)
    const scale: ChartAxis['scale'] = ['linear', 'log', 'categorical', 'unknown'].includes(scaleRaw)
      ? (scaleRaw as ChartAxis['scale'])
      : inferredLog
        ? 'log'
        : 'unknown'
    return {
      name,
      label: label || name.toUpperCase(),
      ...(asStr(a.unit, 40) ? { unit: asStr(a.unit, 40) } : {}),
      scale: inferredLog ? 'log' : scale,
      ...(Number.isFinite(Number(a.logBase)) && Number(a.logBase) > 1 ? { logBase: Number(a.logBase) } : {}),
      ...(asStr(a.range, 80) ? { range: asStr(a.range, 80) } : {}),
    }
  })

  const hasLogScale = axes.some((a) => a.scale === 'log') || obj.hasLogScale === true
  const logScaleWarning = hasLogScale
    ? asStr(obj.logScaleWarning, 300) || '注意：该图包含对数坐标轴（log-scale），视觉上的等距不代表线性等差变化。'
    : undefined

  const printedValues: ChartPrintedValue[] = (Array.isArray(obj.printedValues) ? obj.printedValues : [])
    .map((item): ChartPrintedValue | null => {
      const p = asObj(item)
      const label = asStr(p.label, 200)
      const rawText = asStr(p.raw, 120)
      if (!label || !rawText) return null
      return {
        label,
        raw: rawText,
        numericValue: parseExactNumber(rawText),
        ...(asStr(p.unit, 40) ? { unit: asStr(p.unit, 40) } : {}),
        ...(asBbox(p.bbox) ? { bbox: asBbox(p.bbox) } : {}),
      }
    })
    .filter((x): x is ChartPrintedValue => x !== null)

  // Every visually estimated number MUST be stamped with valueOrigin='visual_estimate'.
  const estimatedValues: ChartEstimatedValue[] = (Array.isArray(obj.estimatedValues) ? obj.estimatedValues : [])
    .map((item) => {
      const e = asObj(item)
      const label = asStr(e.label, 200)
      const approxValue = asStr(e.approxValue ?? e.raw, 120)
      if (!label || !approxValue) return null
      return {
        label,
        approxValue,
        ...(asStr(e.unit, 40) ? { unit: asStr(e.unit, 40) } : {}),
        valueOrigin: 'visual_estimate' as const,
        uncertaintyNote: asStr(e.uncertaintyNote, 300) || '由图形坐标轴目测估读，非作者明确报告的精确数值',
      }
    })
    .filter((x): x is ChartEstimatedValue => x !== null)

  return {
    kind: 'chart',
    chartType,
    ...(asStr(obj.caption, 600) ? { caption: asStr(obj.caption, 600) } : {}),
    hasLogScale,
    ...(logScaleWarning ? { logScaleWarning } : {}),
    axes,
    legend: (Array.isArray(obj.legend) ? obj.legend : [])
      .map((l) => asObj(l))
      .map((l) => ({ label: asStr(l.label, 200), visualCue: asStr(l.visualCue, 120) }))
      .filter((l) => l.label !== ''),
    trends: (Array.isArray(obj.trends) ? obj.trends : []).map((t) => asStr(t, 400)).filter(Boolean),
    authorExplanation: (Array.isArray(obj.authorExplanation) ? obj.authorExplanation : [])
      .map((x) => asObj(x))
      .map((x) => ({
        claim: asStr(x.claim, 400),
        ...(asStr(x.sourceQuote, 400) ? { sourceQuote: asStr(x.sourceQuote, 400) } : {}),
      }))
      .filter((x) => x.claim !== ''),
    printedValues,
    estimatedValues,
    limitations: (Array.isArray(obj.limitations) ? obj.limitations : []).map((t) => asStr(t, 400)).filter(Boolean),
  }
}

/** 硬红线：禁止将图形目测估读值作为已报告精确数值直接写入矩阵数值列。 */
export function assertNoEstimateInNumericField(input: {
  valueOrigin?: string
  targetFieldType?: string
  allowRemarkOnly?: boolean
}): void {
  if (input.valueOrigin === 'visual_estimate' && input.allowRemarkOnly !== true) {
    invalid('由图形目测估读的数值（visual_estimate）禁止作为已报告精确数值直接写入矩阵或卡片数值列；请仅作文字备注或标为「图表待核」。')
  }
}

export function validateFormulaInterpretation(raw: unknown): FormulaInterpretation {
  const obj = asObj(raw)
  const latex = asStr(obj.latex, 2000)
  const variables: FormulaVariable[] = (Array.isArray(obj.variables) ? obj.variables : [])
    .map((item) => {
      const v = asObj(item)
      const symbol = asStr(v.symbol, 80)
      const meaning = asStr(v.meaning, 400)
      if (!symbol && !meaning) return null
      const src = asObj(v.definitionSource)
      const status = src.status === 'found' ? 'found' : 'not_in_context'
      return {
        symbol: symbol || '?',
        meaning: meaning || '待人工补充',
        ...(asStr(v.unit, 40) ? { unit: asStr(v.unit, 40) } : {}),
        definitionSource: {
          status,
          ...(status === 'found' && asStr(src.quote, 400) ? { quote: asStr(src.quote, 400) } : {}),
          ...(Number.isSafeInteger(Number(src.page)) && Number(src.page) > 0 ? { page: Number(src.page) } : {}),
        },
      }
    })
    .filter((x): x is FormulaVariable => x !== null)

  return {
    kind: 'formula',
    latex,
    ...(asStr(obj.equationNumber, 40) ? { equationNumber: asStr(obj.equationNumber, 40) } : {}),
    plainSummary: asStr(obj.plainSummary, 800) || '公式已提取，请核对符号与正文定义。',
    variables,
    derivationSteps: (Array.isArray(obj.derivationSteps) ? obj.derivationSteps : [])
      .map((s) => asStr(s, 500))
      .filter(Boolean),
    assumptions: (Array.isArray(obj.assumptions) ? obj.assumptions : [])
      .map((s) => asStr(s, 400))
      .filter(Boolean),
  }
}

export function validateOcrResult(
  raw: unknown,
  engine: OcrResult['engine'] = 'host-vision',
): OcrResult {
  const obj = asObj(raw)
  const blocks: OcrBlock[] = (Array.isArray(obj.blocks) ? obj.blocks : [])
    .map((item) => {
      const b = asObj(item)
      const text = asStr(b.text, 16000)
      if (!text) return null
      const confidence = Math.max(0, Math.min(1, Number.isFinite(Number(b.confidence)) ? Number(b.confidence) : 0.85))
      const uncertainSpans = (Array.isArray(b.uncertainSpans) ? b.uncertainSpans : [])
        .map((s) => asObj(s))
        .map((s) => ({
          start: Math.max(0, Math.round(Number(s.start ?? 0))),
          end: Math.max(0, Math.round(Number(s.end ?? 0))),
          reason: asStr(s.reason, 200) || '低置信度字符，请对照原图确认',
        }))
        .filter((s) => s.end > s.start && s.end <= text.length)
      return {
        text,
        confidence,
        ...(asBbox(b.bbox) ? { bbox: asBbox(b.bbox) } : {}),
        uncertainSpans,
      }
    })
    .filter((x): x is OcrBlock => x !== null)

  const text = asStr(obj.text, 32000) || blocks.map((b) => b.text).join('\n')
  const placeholderHit = /\[\?待确认|\?{2,}|\[unclear\]/iu.test(text)
  const hasUncertainTokens =
    obj.hasUncertainTokens === true ||
    placeholderHit ||
    blocks.some((b) => b.confidence < 0.7 || b.uncertainSpans.length > 0)

  return {
    kind: 'ocr',
    language: asStr(obj.language, 32) || 'auto',
    text,
    blocks: blocks.length > 0 ? blocks : (text ? [{ text, confidence: placeholderHit ? 0.5 : 0.9, uncertainSpans: [] }] : []),
    hasUncertainTokens,
    engine,
  }
}

export function validateStructuredResult(
  mode: VisualMode,
  raw: unknown,
  ocrEngine: OcrResult['engine'] = 'host-vision',
): VisualStructuredResult {
  if (mode === 'table') return validateExtractedTable(raw)
  if (mode === 'chart') return validateChartInterpretation(raw)
  if (mode === 'formula') return validateFormulaInterpretation(raw)
  if (mode === 'ocr') return validateOcrResult(raw, ocrEngine)
  // manual mode defaults to editable table or ocr based on raw.kind
  const kind = asObj(raw).kind
  if (kind === 'chart') return validateChartInterpretation(raw)
  if (kind === 'formula') return validateFormulaInterpretation(raw)
  if (kind === 'ocr') return validateOcrResult(raw, 'manual')
  return validateExtractedTable(raw)
}
