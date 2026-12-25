/**
 * P1-03 图表、公式解读与扫描件识别：共享领域类型。
 *
 * Host（store / validator / engine / commit）与 Client（workbench / highlight）
 * 共用此契约，确保坐标、结构化结果、估读隔离与疑点标记两端一致。
 */

import type { VisualExternalConsent } from '../../zotero/config.js'

export type VisualMode = 'chart' | 'table' | 'formula' | 'ocr' | 'manual'

export type VisualEngineKind = 'local-text' | 'local-ocr' | 'host-vision' | 'manual'

export type VisualDraftStatus = 'draft' | 'committed' | 'discarded'

/** 单个 PDF 区域在用户空间中的不可变位置锚点。 */
export interface VisualRegion {
  /** 1-based PDF 物理页序号。 */
  pageNumber: number
  /** 印刷页码标签，如 "8"、"iv"、"S3"，无则空串。 */
  pageLabel: string
  /** 捕获时的页面有效旋转角（0 / 90 / 180 / 270）。 */
  rotation: 0 | 90 | 180 | 270
  /** PDF 用户空间矩形 [x1, y1, x2, y2]（roundPosition 保留 3 位小数）。 */
  pdfRect: [number, number, number, number]
  /** 该页未缩放 PDF 尺寸 [width, height]，用于附件替换/重排检测。 */
  pageSize: [number, number]
}

export interface VisualAnchor {
  library: string
  paperKey: string
  attachmentKey: string
  /** 附件当前版本（Zotero item version）。 */
  attachmentVersion: number
  /** 原图 PNG 的 SHA-256（内容寻址与完整性校验）。 */
  imageSha256: string
  imageWidth: number
  imageHeight: number
  /** 单页选区长度为 1；跨页续表可包含多页区域。 */
  regions: VisualRegion[]
}

export interface VisualContextInput {
  /** 选区文本层提取结果（若存在）。 */
  regionText?: string
  /** 自动探测并由用户确认的图注。 */
  caption?: string
  /** 自动探测并由用户确认的邻近正文。 */
  nearbyText?: string
  /** 文本层质量探针结论。 */
  textLayerStatus?: 'normal' | 'sparse_or_image' | 'garbled'
}

// ---- 1. 表格提取 -----------------------------------------------------------

export type TableSuspectKind =
  | 'unreadable'
  | 'minus_sign'
  | 'decimal_point'
  | 'script'
  | 'interval'
  | 'merged_span'
  | 'unit_mismatch'

export interface TableSuspect {
  kind: TableSuspectKind
  detail: string
}

export interface TableCell {
  row: number
  col: number
  rowSpan?: number
  colSpan?: number
  /** 原图字面值；无法辨认时必须为 null，禁止猜数或填 0。 */
  raw: string | null
  numericValue?: number | null
  unit?: string
  footnoteRefs?: string[]
  suspects?: TableSuspect[]
  /** 相对裁切原图的归一化坐标 [x, y, w, h]（0–1），用于原图联动高亮。 */
  bbox?: [number, number, number, number]
  /** 该行所属的 VisualAnchor.regions 下标（跨页续表回跳用）。 */
  regionIndex?: number
  verified?: boolean
}

export interface ExtractedTable {
  kind: 'table'
  caption?: string
  headerRows: number
  stubCols: number
  columnPaths: string[]
  columnUnits: string[]
  footnotes: Record<string, string>
  cells: TableCell[]
  mergedPages?: number[]
  notes?: string[]
}

export interface TableHeaderColumnDiff {
  colIndex: number
  baseHeader: string
  continuationHeader: string
  matched: boolean
}

export interface TableMergePreview {
  compatible: boolean
  reason: string
  baseColumns: number
  continuationColumns: number
  diffs: TableHeaderColumnDiff[]
  previewRows: TableCell[][]
  continuationPage: number
}

// ---- 2. 图形解读（估读隔离） ------------------------------------------------

export type ChartType =
  | 'line'
  | 'bar'
  | 'scatter'
  | 'roc'
  | 'box'
  | 'heatmap'
  | 'architecture'
  | 'flowchart'
  | 'other'

export interface ChartAxis {
  name: 'x' | 'y' | 'y2' | 'color'
  label: string
  unit?: string
  scale: 'linear' | 'log' | 'categorical' | 'unknown'
  logBase?: number
  range?: string
}

export interface ChartPrintedValue {
  label: string
  raw: string
  numericValue?: number | null
  unit?: string
  bbox?: [number, number, number, number]
}

export interface ChartEstimatedValue {
  label: string
  approxValue: string
  unit?: string
  /** 硬标记：禁止作为已报告精确数值直接写入矩阵 numeric_value。 */
  valueOrigin: 'visual_estimate'
  uncertaintyNote: string
}

export interface ChartInterpretation {
  kind: 'chart'
  chartType: ChartType
  caption?: string
  hasLogScale: boolean
  logScaleWarning?: string
  axes: ChartAxis[]
  legend: Array<{ label: string; visualCue: string }>
  trends: string[]
  authorExplanation: Array<{ claim: string; sourceQuote?: string }>
  printedValues: ChartPrintedValue[]
  estimatedValues: ChartEstimatedValue[]
  limitations: string[]
}

// ---- 3. 公式解读 -----------------------------------------------------------

export interface FormulaVariable {
  symbol: string
  meaning: string
  unit?: string
  definitionSource: {
    status: 'found' | 'not_in_context'
    quote?: string
    page?: number
  }
}

export interface FormulaInterpretation {
  kind: 'formula'
  latex: string
  equationNumber?: string
  plainSummary: string
  variables: FormulaVariable[]
  /** AI 辅助推导另列，不与原文陈述混排。 */
  derivationSteps: string[]
  assumptions: string[]
}

// ---- 4. 扫描件 OCR ---------------------------------------------------------

export interface OcrUncertainSpan {
  start: number
  end: number
  reason: string
}

export interface OcrBlock {
  text: string
  confidence: number
  bbox?: [number, number, number, number]
  uncertainSpans: OcrUncertainSpan[]
}

export interface OcrResult {
  kind: 'ocr'
  language: string
  text: string
  blocks: OcrBlock[]
  hasUncertainTokens: boolean
  engine: 'local-ocr' | 'host-vision' | 'local-text' | 'manual'
}

export type VisualStructuredResult =
  | ExtractedTable
  | ChartInterpretation
  | FormulaInterpretation
  | OcrResult

// ---- 草稿、证据负载与能力探测 -----------------------------------------------

export interface VisualDraft {
  id: string
  library: string
  sessionId: string
  paperKey: string
  attachmentKey: string
  attachmentVersion: number
  mode: VisualMode
  engine: string
  imageSha256: string
  anchor: VisualAnchor
  contextSent: VisualContextInput
  rawResult: VisualStructuredResult
  editedResult?: VisualStructuredResult
  status: VisualDraftStatus
  evidenceId?: string
  evidenceRev?: number
  created: number
  updated: number
}

export interface VisualEvidencePayload {
  visualId: string
  mode: VisualMode
  imageSha256: string
  anchor: VisualAnchor
  caption?: string
  structured: VisualStructuredResult
  /** 单格回跳焦点（如矩阵单元格指向表格内特定格子）。 */
  cellFocus?: {
    row: number
    col: number
    regionIndex?: number
    bbox?: [number, number, number, number]
  }
}

export interface OcrPageRecord {
  library: string
  attachmentKey: string
  attachmentVersion: number
  pageNumber: number
  pageLabel: string
  engine: string
  text: string
  blocks: OcrBlock[]
  hasUncertain: boolean
  created: number
}

export interface FigureCatalogEntry {
  ordinal: number
  kind: 'figure' | 'table' | 'equation'
  label: string
  caption: string
  pageNumber: number
  pageLabel: string
  pdfRect: [number, number, number, number]
}

export interface VisualCapabilities {
  consentPolicy: VisualExternalConsent
  localOcrConfigured: boolean
  localOcrValid: boolean
  localOcrUrl?: string
  hostVisionAvailable: boolean
  hostVisionProvider?: string
  hostVisionModel?: string
  configuredModel?: string
}
