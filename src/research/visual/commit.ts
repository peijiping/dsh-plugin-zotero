/**
 * P1-03 视觉草稿核对入库：
 * 1. 将核对后的视觉草稿（表格/图形/公式/扫描件）写入 research.sqlite 作为不可变 `visual`/`ocr` 证据；
 * 2. 同步锁定 visual.sqlite 对应原图 `pin_count + 1`，避免 GC 误删；
 * 3. 可选一步写入指定的精读卡片字段或证据矩阵单元格，并执行估读值硬拦截与权限校验。
 */

import { getSettings } from '../../zotero/config.js'
import { normalizeResearchAccess } from '../access.js'
import { loadWork, saveWork } from '../artifacts.js'
import { attachEvidence } from '../materials.js'
import { hash, invalid, openStore, string } from '../store.js'
import type { Entry, Snapshot } from '../types.js'
import { replaceValue, type Work } from '../work.js'
import { openVisualStore } from './store.js'
import type {
  ChartInterpretation,
  ExtractedTable,
  FormulaInterpretation,
  OcrResult,
  VisualDraft,
  VisualEvidencePayload,
  VisualStructuredResult,
} from './types.js'
import { assertNoEstimateInNumericField, validateStructuredResult } from './validator.js'

export interface CommitTargetWork {
  id: string
  rev: number
  rowId: string
  field: string
  /** 要写入该单元格的文本值（缺省时使用视觉证据摘要）。 */
  value?: string
  /** 若值来自图形目测估读，必须传 'visual_estimate'，将触发硬拦截或降级为图表待核。 */
  valueOrigin?: 'reported' | 'visual_estimate'
  /** 若允许以「图表待核」备注方式记录估读（不写入精确数值）。 */
  markChartPending?: boolean
  cellFocus?: VisualEvidencePayload['cellFocus']
}

export interface CommitVisualInput {
  draftId: string
  /** 可选：用户最终编辑后的结构化数据（传入前会再次通过 validator 校验）。 */
  editedResult?: unknown
  /** 文献显示标题（缺省时回落 paperKey）。 */
  paperTitle?: string
  tags?: string[]
  purpose?: string
  judgment?: string
  /** 是否标记为已人工确认（默认 confirmed，若用户仍留待核可传 pending）。 */
  status?: 'pending' | 'confirmed'
  cellFocus?: VisualEvidencePayload['cellFocus']
  /** 可选：同时写入某张精读卡片或证据矩阵的指定行和字段。 */
  targetWork?: CommitTargetWork
}

function summarizeTable(table: ExtractedTable): string {
  const parts: string[] = []
  if (table.caption) parts.push(table.caption)
  const header = table.columnPaths.join(' | ')
  if (header) parts.push(`表头：${header}`)
  const byRow = new Map<number, string[]>()
  for (const c of table.cells) {
    if (c.row < table.headerRows) continue
    const arr = byRow.get(c.row) ?? Array(table.columnPaths.length).fill('')
    const isUnreadable = c.raw === null && (c.suspects?.some((s) => s.kind === 'unreadable') ?? false)
    arr[c.col] = c.raw === null ? (isUnreadable ? '[无法辨认]' : '') : c.raw
    byRow.set(c.row, arr)
  }
  const rows = [...byRow.entries()]
    .sort((a, b) => a[0] - b[0])
    .slice(0, 12)
    .map(([, cols]) => cols.join(' | '))
  if (rows.length) parts.push(rows.join('\n'))
  const footnoteEntries = Object.entries(table.footnotes)
  if (footnoteEntries.length) {
    parts.push('脚注：' + footnoteEntries.map(([k, v]) => `${k} ${v}`).join('；'))
  }
  return parts.join('\n').slice(0, 3800) || '表格视觉证据'
}

function summarizeChart(chart: ChartInterpretation): string {
  const parts: string[] = []
  if (chart.caption) parts.push(chart.caption)
  if (chart.hasLogScale && chart.logScaleWarning) parts.push(`[对数坐标警示] ${chart.logScaleWarning}`)
  if (chart.axes.length) {
    parts.push('坐标轴：' + chart.axes.map((a) => `${a.name.toUpperCase()}=${a.label}(${a.scale}${a.unit ? ', ' + a.unit : ''})`).join('；'))
  }
  if (chart.trends.length) parts.push('趋势：' + chart.trends.join('；'))
  if (chart.printedValues.length) {
    parts.push('图面印刷精确值：' + chart.printedValues.map((p) => `${p.label}=${p.raw}${p.unit ? ' ' + p.unit : ''}`).join('；'))
  }
  if (chart.estimatedValues.length) {
    parts.push(
      '图形估读（非精确报告值）：' +
        chart.estimatedValues.map((e) => `${e.label}≈${e.approxValue}${e.unit ? ' ' + e.unit : ''}`).join('；'),
    )
  }
  return parts.join('\n').slice(0, 3800) || '图形视觉证据'
}

function summarizeFormula(formula: FormulaInterpretation): string {
  const parts: string[] = []
  if (formula.equationNumber) parts.push(`公式 ${formula.equationNumber}`)
  if (formula.latex) parts.push(`原式：${formula.latex}`)
  if (formula.plainSummary) parts.push(`说明：${formula.plainSummary}`)
  if (formula.variables.length) {
    parts.push(
      '符号：' +
        formula.variables
          .map((v) => `${v.symbol}: ${v.meaning}${v.unit ? ` (${v.unit})` : ''}`)
          .join('；'),
    )
  }
  return parts.join('\n').slice(0, 3800) || '公式视觉证据'
}

function summarizeOcr(ocr: OcrResult): string {
  const prefix = ocr.hasUncertainTokens ? '[含待确认字符] ' : ''
  return (prefix + ocr.text).slice(0, 3800) || '扫描件 OCR 证据'
}

export function summarizeVisualStructured(structured: VisualStructuredResult): string {
  if (structured.kind === 'table') return summarizeTable(structured)
  if (structured.kind === 'chart') return summarizeChart(structured)
  if (structured.kind === 'formula') return summarizeFormula(structured)
  return summarizeOcr(structured)
}

export async function commitVisualDraft(input: CommitVisualInput): Promise<{
  draft: VisualDraft
  evidence: Entry
  work?: Work
}> {
  if (normalizeResearchAccess(getSettings().researchAccess) !== 'review') {
    invalid('当前知识库为只读模式，无法保存视觉证据或写入卡片/矩阵')
  }

  // Enforce visual estimate guard BEFORE touching any database.
  if (input.targetWork && input.targetWork.valueOrigin === 'visual_estimate') {
    assertNoEstimateInNumericField({
      valueOrigin: input.targetWork.valueOrigin,
      allowRemarkOnly: input.targetWork.markChartPending === true,
    })
  }

  const vStore = await openVisualStore()
  const rStore = await openStore()
  try {
    let draft = vStore.getDraft(input.draftId)
    if (draft.status === 'discarded') invalid('草稿已废弃，无法保存')

    let structured: VisualStructuredResult = draft.editedResult ?? draft.rawResult
    if (input.editedResult !== undefined) {
      structured = validateStructuredResult(draft.mode, input.editedResult)
      draft = vStore.updateDraftEdit(draft.id, structured)
    }

    const firstRegion = draft.anchor.regions[0]
    const quote = summarizeVisualStructured(structured)
    const caption =
      structured.kind === 'table' || structured.kind === 'chart'
        ? structured.caption || draft.contextSent.caption
        : draft.contextSent.caption

    const visualPayload: VisualEvidencePayload = {
      visualId: draft.id,
      mode: draft.mode,
      imageSha256: draft.imageSha256,
      anchor: draft.anchor,
      ...(caption ? { caption } : {}),
      structured,
      ...(input.cellFocus ?? input.targetWork?.cellFocus
        ? { cellFocus: input.cellFocus ?? input.targetWork?.cellFocus }
        : {}),
    }

    const kind = draft.mode === 'ocr' ? 'ocr' : 'visual'
    const revision = hash(
      JSON.stringify([draft.attachmentVersion, draft.imageSha256, draft.anchor.regions, quote]),
    )
    const snapshot: Snapshot = {
      kind,
      sourceKey: draft.attachmentKey,
      paperKey: draft.paperKey,
      attachmentKey: draft.attachmentKey,
      attachmentVersion: draft.attachmentVersion,
      library: rStore.library,
      title: string(input.paperTitle ?? '', 300) || draft.paperKey,
      revision,
      quote,
      hash: hash(quote),
      before: (draft.contextSent.caption ?? '').slice(0, 160),
      after: (draft.contextSent.nearbyText ?? '').slice(0, 160),
      start: 0,
      end: quote.length,
      page: firstRegion?.pageNumber,
      rects: draft.anchor.regions.map((r) => [...r.pdfRect]),
      visual: visualPayload,
    }

    const tags = Array.isArray(input.tags)
      ? input.tags
      : [draft.mode === 'table' ? '实验表格' : draft.mode === 'chart' ? '论文图表' : draft.mode === 'formula' ? '公式' : '扫描件OCR']

    const saved = rStore.write(
      {
        tags,
        purpose: input.purpose ?? (caption ? `视觉核对：${caption.slice(0, 200)}` : `视觉核对（${draft.mode}）`),
        judgment: input.judgment ?? '',
      },
      snapshot,
    )

    // Transition to confirmed if caller explicitly confirmed the visual verification.
    const evidence =
      input.status === 'confirmed'
        ? rStore.write({
            id: saved.id,
            expectedVersion: saved.versionNumber,
            status: 'confirmed',
          })
        : saved

    const committedDraft = vStore.markCommitted(draft.id, evidence.id, evidence.versionNumber)

    // Optionally save OCR result into independent ocr_page cache as well.
    if (structured.kind === 'ocr' && firstRegion) {
      vStore.saveOcrPage({
        attachmentKey: draft.attachmentKey,
        attachmentVersion: draft.attachmentVersion,
        pageNumber: firstRegion.pageNumber,
        pageLabel: firstRegion.pageLabel,
        engine: draft.engine,
        text: structured.text,
        blocks: structured.blocks,
        hasUncertain: structured.hasUncertainTokens,
      })
    }

    let updatedWork: Work | undefined
    if (input.targetWork) {
      const tw = input.targetWork
      const work = loadWork(rStore, tw.id, tw.rev)
      if (work.rev !== tw.rev) invalid('目标卡片或矩阵已更新，请刷新后再写入')
      const row = work.rows.find((r) => r.id === tw.rowId)
      if (!row) invalid('找不到目标行')
      if (row.paper.key !== draft.paperKey) invalid('视觉证据与目标行所属论文不一致')
      const colIdx = work.fields.indexOf(tw.field)
      if (colIdx < 0) invalid(`找不到目标字段「${tw.field}」`)
      const oldCell = row.cells[colIdx]
      if (oldCell.locked) invalid('目标单元格已锁定，请先解锁后再写入')

      const linked = attachEvidence(oldCell, [evidence])
      const nextCell =
        tw.valueOrigin === 'visual_estimate' && tw.markChartPending === true
          ? {
              ...linked,
              value: '',
              state: 'missing' as const,
              reason: `图表待核（估读参考：${string(tw.value ?? '', 200)}）`,
            }
          : {
              ...linked,
              value: tw.value !== undefined ? string(tw.value, 8000) : linked.value,
              state: input.status === 'confirmed' ? ('confirmed' as const) : ('pending' as const),
              reason: undefined,
            }

      row.cells[colIdx] = replaceValue(oldCell, nextCell)
      if (row.decision) row.decision.checked = false
      updatedWork = saveWork(rStore, work)
    }

    return { draft: committedDraft, evidence, ...(updatedWork ? { work: updatedWork } : {}) }
  } finally {
    rStore.close()
    vStore.close()
  }
}
