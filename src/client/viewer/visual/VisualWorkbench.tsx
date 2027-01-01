/**
 * P1-03 视觉核对工作台（Client）：
 * 1. 发送前外发闸门与图注/邻近正文范围确认（未授权时零远程请求）；
 * 2. 四类任务专用核对视图（表格可编辑+原图单元格联动、图形对数轴警示+估读隔离、
 *    公式符号表+独立推导折叠、扫描件原图/OCR/翻译对照）；
 * 3. 一键固化为不可变 `visual`/`ocr` 证据，或写入精读卡片/证据矩阵并绑定原图回跳。
 */

import { useEffect, useMemo, useState, type CSSProperties, type ReactElement } from 'react'

import type {
  ChartInterpretation,
  ExtractedTable,
  FormulaInterpretation,
  OcrResult,
  VisualAnchor,
  VisualCapabilities,
  VisualContextInput,
  VisualDraft,
  VisualMode,
  VisualStructuredResult,
} from '../../../research/visual/types'
import type { WorkInfo } from '../../../research/work'
import { normalizeIndexedText } from '../../../zotero/indexedText'
import {
  analyzeVisual,
  commitVisual,
  fetchVisualCapabilities,
  researchWork,
  saveVisualDraft,
  translateSelection,
} from '../../api'
import { writeClipboard } from '../../clipboard'
import type { Translate } from '../../locales'
import { showToast } from '../../paneStore'
import {
  ACCENT,
  PRIMARY_BUTTON_CLASS,
  PRIMARY_BUTTON_STYLE,
  SOFT_BUTTON_CLASS,
  SOFT_BUTTON_STYLE,
  UI_COLORS,
  UI_FONT,
} from '../../styles'

export interface PendingVisualRequest {
  mode: VisualMode
  pngBlob: Blob
  imageBase64: string
  previewUrl: string
  anchor: VisualAnchor
  context: VisualContextInput
  paperTitle: string
  library: string
}

interface Props {
  t: Translate
  request: PendingVisualRequest
  sessionId?: string
  onClose(): void
  onAskInChat(pngBlob: Blob, promptHint?: string): void
}

const MODE_LABELS: Record<VisualMode, string> = {
  chart: '解读图表',
  table: '提取表格',
  formula: '解释公式',
  ocr: '识别扫描件文字',
  manual: '手工核对摘录',
}

function formatVisualError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  if (msg.includes('未知 action visual-')) {
    return `Host 进程尚未加载新版视觉路由（${msg}）。请先重启 DSH（让新的 Host 路由生效），再刷新页面重试。`
  }
  return msg
}

type AutoVisualEngine = 'host-vision' | 'local-ocr'

function describeResultEngine(engine: string): string {
  if (engine.startsWith('host-vision')) {
    const model = engine.includes('/') ? engine.slice(engine.lastIndexOf('/') + 1) : ''
    return model ? `宿主多模态视觉模型 (${model})` : '宿主多模态视觉模型'
  }
  if (engine === 'local-ocr') return '本机回环 OCR'
  return engine
}

export function VisualWorkbench({ t: _t, request, sessionId, onClose, onAskInChat }: Props): ReactElement {
  const [caps, setCaps] = useState<VisualCapabilities | null>(null)
  const [engine, setEngine] = useState<AutoVisualEngine>('host-vision')
  const [includeCaption, setIncludeCaption] = useState(Boolean(request.context.caption))
  const [includeNearby, setIncludeNearby] = useState(Boolean(request.context.nearbyText))
  const [captionDraft, setCaptionDraft] = useState(request.context.caption ?? '')
  const [nearbyDraft, setNearbyDraft] = useState(request.context.nearbyText ?? '')
  const [consentChecked, setConsentChecked] = useState(false)

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState<VisualDraft | null>(null)
  const [edited, setEdited] = useState<VisualStructuredResult | null>(null)

  // Table UI state
  const [activeCell, setActiveCell] = useState<{ row: number; col: number } | null>(null)
  const [onlySuspects, setOnlySuspects] = useState(false)

  // Chart estimate block message
  const [estimateNotice, setEstimateNotice] = useState<string | null>(null)

  // Formula UI state
  const [showDeriv, setShowDeriv] = useState(false)

  // OCR translation state
  const [ocrTab, setOcrTab] = useState<'ocr' | 'translate'>('ocr')
  const [translation, setTranslation] = useState<string | null>(null)
  const [translating, setTranslating] = useState(false)

  // Target card/matrix picker for direct commit
  const [works, setWorks] = useState<WorkInfo[]>([])
  const [targetWorkId, setTargetWorkId] = useState('')
  const [targetField, setTargetField] = useState('')
  const [targetValue, setTargetValue] = useState('')

  useEffect(() => {
    let active = true
    void fetchVisualCapabilities()
      .then((res) => {
        if (!active) return
        setCaps(res)
        if (res.consentPolicy === 'never') {
          setEngine('local-ocr')
        } else if (request.mode === 'ocr' && res.localOcrValid) {
          setEngine('local-ocr')
        } else if (res.hostVisionAvailable) {
          setEngine('host-vision')
          if (res.consentPolicy === 'session') setConsentChecked(true)
        } else if (res.localOcrValid) {
          setEngine('local-ocr')
        } else {
          setEngine('host-vision')
        }
      })
      .catch((err) => {
        if (!active) return
        setEngine('host-vision')
        const msg = formatVisualError(err)
        if (msg.includes('重启 DSH')) setError(msg)
      })

    void researchWork<WorkInfo[]>(request.library, { action: 'list' })
      .then((list) => {
        if (!active || !Array.isArray(list)) return
        const relevant = list.filter((w) => !w.archived && w.papers.some((p) => p.key === request.anchor.paperKey))
        setWorks(relevant)
      })
      .catch(() => {})

    return () => { active = false }
  }, [request])

  const selectedWork = useMemo(() => works.find((w) => w.id === targetWorkId), [works, targetWorkId])

  const needsRemoteConsent = engine === 'host-vision'
  const remoteBlocked = needsRemoteConsent && caps?.consentPolicy === 'never'
  const hostVisionUnavailable = engine === 'host-vision' && caps !== null && !caps.hostVisionAvailable
  const localOcrUnavailable = engine === 'local-ocr' && caps !== null && !caps.localOcrValid
  const canRunAnalyze =
    !busy &&
    !remoteBlocked &&
    !hostVisionUnavailable &&
    !localOcrUnavailable &&
    (!needsRemoteConsent || consentChecked)

  async function runAnalyze(overrideEngine?: AutoVisualEngine): Promise<void> {
    const chosenEngine = overrideEngine ?? engine
    setBusy(true)
    setError(null)
    try {
      const ctx: VisualContextInput = {
        ...(request.context.regionText ? { regionText: request.context.regionText } : {}),
        ...(includeCaption && captionDraft.trim() ? { caption: captionDraft.trim() } : {}),
        ...(includeNearby && nearbyDraft.trim() ? { nearbyText: nearbyDraft.trim() } : {}),
        ...(request.context.textLayerStatus ? { textLayerStatus: request.context.textLayerStatus } : {}),
      }
      const res = await analyzeVisual({
        library: request.library,
        sessionId,
        mode: request.mode,
        engine: chosenEngine,
        imageBase64: request.imageBase64,
        anchor: request.anchor,
        context: ctx,
        explicitExternalConsent: chosenEngine === 'host-vision' ? consentChecked : undefined,
      })
      setActiveCell(null)
      setOnlySuspects(false)
      setEstimateNotice(null)
      setTranslation(null)
      setOcrTab('ocr')
      setDraft(res)
      setEdited(res.editedResult ?? res.rawResult)
    } catch (err) {
      setError(formatVisualError(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleCommit(confirmStatus: 'confirmed' | 'pending' = 'confirmed'): Promise<void> {
    if (!draft || !edited) return
    setBusy(true)
    setError(null)
    try {
      await saveVisualDraft(request.library, draft.id, edited)
      let targetWorkPayload: Parameters<typeof commitVisual>[0]['targetWork']
      if (selectedWork && targetField) {
        // Load full work row id matching this paper
        const full = await researchWork<{ id: string; rev: number; rows: Array<{ id: string; paper: { key: string } }> }>(
          request.library,
          { action: 'get', id: selectedWork.id },
        )
        const row = full.rows.find((r) => r.paper.key === request.anchor.paperKey)
        if (row) {
          targetWorkPayload = {
            id: full.id,
            rev: full.rev,
            rowId: row.id,
            field: targetField,
            ...(targetValue.trim() ? { value: targetValue.trim() } : {}),
            ...(activeCell ? { cellFocus: { row: activeCell.row, col: activeCell.col } } : {}),
          }
        }
      }

      const res = await commitVisual({
        library: request.library,
        draftId: draft.id,
        editedResult: edited,
        paperTitle: request.paperTitle,
        status: confirmStatus,
        ...(activeCell ? { cellFocus: { row: activeCell.row, col: activeCell.col } } : {}),
        ...(targetWorkPayload ? { targetWork: targetWorkPayload } : {}),
      })
      setDraft(res.draft)
      showToast(targetWorkPayload ? '已保存视觉证据并写入所选卡片/矩阵' : '已保存为不可变视觉证据（保留原图与回跳坐标）')
      onClose()
    } catch (err) {
      setError(formatVisualError(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleTranslateOcr(): Promise<void> {
    if (!edited || edited.kind !== 'ocr' || !edited.text.trim()) return
    setTranslating(true)
    setOcrTab('translate')
    try {
      const res = await translateSelection(edited.text.slice(0, 4000))
      setTranslation(res.text)
    } catch (err) {
      setTranslation(`翻译失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setTranslating(false)
    }
  }

  // Active cell bbox highlight on original cropped image
  const activeBbox = useMemo(() => {
    if (!edited || edited.kind !== 'table' || !activeCell) return undefined
    return edited.cells.find((c) => c.row === activeCell.row && c.col === activeCell.col)?.bbox
  }, [edited, activeCell])

  return (
    <div style={backdropStyle} onPointerDown={(e) => e.stopPropagation()}>
      <div style={panelStyle} role="dialog" aria-label="P1-03 视觉核对工作台">
        {/* Header */}
        <div style={headerStyle}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span style={titleAccentStyle} />
            <strong style={{ fontSize: 13.5, whiteSpace: 'nowrap' }}>{MODE_LABELS[request.mode]}</strong>
            <span style={pillStyle}>
              P{request.anchor.regions[0]?.pageLabel || request.anchor.regions[0]?.pageNumber || 1}
              {request.anchor.regions[0]?.rotation ? ` · ${request.anchor.regions[0].rotation}°` : ''}
            </span>
            {request.context.textLayerStatus && request.context.textLayerStatus !== 'normal' && (
              <span style={{ ...pillStyle, background: 'rgba(245,158,11,0.16)', color: '#b45309' }}>
                {request.context.textLayerStatus === 'garbled' ? '文本层乱码' : '扫描页/无文本层'}
              </span>
            )}
          </div>
          <button type="button" className={SOFT_BUTTON_CLASS} style={{ ...SOFT_BUTTON_STYLE, padding: '3px 9px', fontSize: 12 }} onClick={onClose}>
            关闭
          </button>
        </div>

        {/* Body */}
        <div style={bodyStyle}>
          {/* Left column: Original cropped PNG + PDF anchor */}
          <div style={leftColStyle}>
            <div style={sectionLabelStyle}>原图裁切核对（无水印）</div>
            <div style={imgWrapStyle}>
              <div style={{ position: 'relative', display: 'inline-block', maxWidth: '100%' }}>
                <img src={request.previewUrl} alt="选区原图" style={{ display: 'block', maxWidth: '100%', maxHeight: 300, borderRadius: 4 }} />
                {activeBbox && (
                  <div
                    style={{
                      position: 'absolute',
                      left: `${activeBbox[0] * 100}%`,
                      top: `${activeBbox[1] * 100}%`,
                      width: `${activeBbox[2] * 100}%`,
                      height: `${activeBbox[3] * 100}%`,
                      border: '2px solid #4268bc',
                      background: 'rgba(66,104,188,0.22)',
                      pointerEvents: 'none',
                      borderRadius: 2,
                    }}
                  />
                )}
              </div>
            </div>
            <div style={mutedTextStyle}>
              尺寸 {request.anchor.imageWidth}×{request.anchor.imageHeight}px · PDF 坐标已绑定（缩放/旋转自动重绘）
            </div>

            {/* Context checkboxes (always editable so user can adjust and re-extract) */}
            <div style={cardStyle}>
              <div style={sectionLabelStyle}>发送范围预览（可勾选控制）</div>
              <label style={checkLabelStyle}>
                <input
                  type="checkbox"
                  checked={includeCaption}
                  disabled={busy}
                  onChange={(e) => setIncludeCaption(e.target.checked)}
                />
                <span>附带图注（Caption）</span>
              </label>
              {includeCaption && (
                <textarea
                  value={captionDraft}
                  disabled={busy}
                  onChange={(e) => setCaptionDraft(e.target.value)}
                  rows={2}
                  placeholder="自动探测或手动补充图注（如 Table 3 ...）"
                  style={textareaStyle}
                />
              )}
              <label style={{ ...checkLabelStyle, marginTop: 6 }}>
                <input
                  type="checkbox"
                  checked={includeNearby}
                  disabled={busy}
                  onChange={(e) => setIncludeNearby(e.target.checked)}
                />
                <span>附带邻近正文（双栏排序，限 1500 字）</span>
              </label>
              {includeNearby && (
                <textarea
                  value={nearbyDraft}
                  disabled={busy}
                  onChange={(e) => setNearbyDraft(e.target.value)}
                  rows={3}
                  placeholder="邻近引用段落（用于核对作者解释与符号定义）"
                  style={textareaStyle}
                />
              )}
            </div>
          </div>

          {/* Right column: Always-available extraction controls + Structured Workbench */}
          <div style={rightColStyle}>
            <div style={cardStyle}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 4, flexWrap: 'wrap' }}>
                <div style={{ ...sectionLabelStyle, marginBottom: 0 }}>识别通道选择（互不静默回退）</div>
                {draft && (
                  <span style={mutedTextStyle}>当前结果：{describeResultEngine(draft.engine)}</span>
                )}
              </div>

              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <select
                  value={engine}
                  disabled={busy}
                  onChange={(e) => setEngine(e.target.value as AutoVisualEngine)}
                  style={{ ...selectStyle, flex: 1, minWidth: 200 }}
                >
                  <option value="host-vision" disabled={caps?.consentPolicy === 'never' || (caps !== null && !caps.hostVisionAvailable)}>
                    宿主多模态视觉模型{caps?.hostVisionModel ? ` (${caps.hostVisionModel})` : caps?.hostVisionAvailable === false ? '（未检测到可用视觉模型）' : ''}
                  </option>
                  <option value="local-ocr" disabled={caps !== null && !caps.localOcrValid}>
                    本机回环 OCR{caps?.localOcrValid ? ` (${caps.localOcrUrl})` : '（未配置）'}
                  </option>
                </select>
                {draft && (
                  <button
                    type="button"
                    className={PRIMARY_BUTTON_CLASS}
                    style={{ ...PRIMARY_BUTTON_STYLE, padding: '5px 12px', fontSize: 12, whiteSpace: 'nowrap', opacity: canRunAnalyze ? 1 : 0.5 }}
                    disabled={!canRunAnalyze}
                    onClick={() => void runAnalyze()}
                  >
                    {busy ? '正在重新识别…' : '重新识别'}
                  </button>
                )}
              </div>

              {remoteBlocked && (
                <div style={warnBoxStyle}>
                  当前设置已禁止远程外发（<code>visualExternalConsent = never</code>），未发起任何远程请求。请改用本机回环 OCR 或「截图加入对话」。
                </div>
              )}

              {hostVisionUnavailable && !remoteBlocked && (
                <div style={warnBoxStyle}>
                  当前宿主未检测到可用的多模态视觉模型。请配置支持视觉的模型、切换至本机回环 OCR 或使用「截图加入对话」。
                </div>
              )}

              {localOcrUnavailable && (
                <div style={warnBoxStyle}>
                  尚未配置有效的本机回环 OCR 服务地址（<code>localOcrUrl</code>）。请在插件设置中填写回环地址，或切换至宿主多模态视觉模型。
                </div>
              )}

              {needsRemoteConsent && !remoteBlocked && !hostVisionUnavailable && (
                <label style={{ ...checkLabelStyle, marginTop: 8, color: UI_COLORS.text }}>
                  <input
                    type="checkbox"
                    checked={consentChecked}
                    disabled={busy}
                    onChange={(e) => setConsentChecked(e.target.checked)}
                  />
                  <span>我已预览左侧原图与所选图注/正文，同意本次发送至宿主多模态模型解析（资料隔离，不改 Zotero）</span>
                </label>
              )}

              {!draft && (
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                  <button
                    type="button"
                    className={PRIMARY_BUTTON_CLASS}
                    style={{ ...PRIMARY_BUTTON_STYLE, padding: '6px 14px', fontSize: 12.5, opacity: canRunAnalyze ? 1 : 0.5 }}
                    disabled={!canRunAnalyze}
                    onClick={() => void runAnalyze()}
                  >
                    {busy ? '正在识别与校验…' : '开始识别'}
                  </button>
                  <button
                    type="button"
                    className={SOFT_BUTTON_CLASS}
                    style={{ ...SOFT_BUTTON_STYLE, padding: '6px 12px', fontSize: 12 }}
                    disabled={busy}
                    onClick={() => {
                      onAskInChat(request.pngBlob)
                      onClose()
                    }}
                  >
                    截图加入对话
                  </button>
                </div>
              )}
            </div>

            {error && <div style={errorBoxStyle}>{error}</div>}

            {draft && edited && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10, opacity: busy ? 0.6 : 1, pointerEvents: busy ? 'none' : 'auto' }}>
                  {edited.kind === 'table' && (
                    <TableResultEditor
                      table={edited}
                      activeCell={activeCell}
                      onlySuspects={onlySuspects}
                      onToggleSuspects={() => setOnlySuspects((v) => !v)}
                      onSelectCell={(row, col, rawVal) => {
                        setActiveCell({ row, col })
                        if (rawVal) setTargetValue(rawVal)
                      }}
                      onChange={setEdited}
                    />
                  )}
                  {edited.kind === 'chart' && (
                    <ChartResultView
                      chart={edited}
                      estimateNotice={estimateNotice}
                      onPickPrinted={(val) => {
                        setTargetValue(val)
                        setEstimateNotice(null)
                        showToast(`已填入图面印刷精确值：${val}`)
                      }}
                      onTryEstimate={(label, approx) => {
                        setEstimateNotice(
                          `已拦截：${label} (${approx}) 属于图形目测估读值（visual_estimate），禁止直接写入精确数值列；请先核对原表或仅在备注中说明「图表待核」。`,
                        )
                      }}
                    />
                  )}
                  {edited.kind === 'formula' && (
                    <FormulaResultView
                      formula={edited}
                      showDeriv={showDeriv}
                      onToggleDeriv={() => setShowDeriv((v) => !v)}
                      onCopyLatex={() => {
                        void writeClipboard(edited.latex)
                        showToast('已复制 LaTeX 原式')
                      }}
                    />
                  )}
                  {edited.kind === 'ocr' && (
                    <OcrResultEditor
                      ocr={edited}
                      tab={ocrTab}
                      translation={translation}
                      translating={translating}
                      onSwitchTab={(next) => {
                        setOcrTab(next)
                        if (next === 'translate' && translation === null) void handleTranslateOcr()
                      }}
                      onChange={setEdited}
                    />
                  )}

                  {/* Optional write-back target card/matrix selector */}
                  {works.length > 0 && (
                    <div style={cardStyle}>
                      <div style={sectionLabelStyle}>可选：同时写入已有精读卡片 / 证据矩阵</div>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <select
                          value={targetWorkId}
                          onChange={(e) => {
                            setTargetWorkId(e.target.value)
                            setTargetField('')
                          }}
                          style={{ ...selectStyle, flex: 1, minWidth: 150 }}
                        >
                          <option value="">仅保存为视觉证据（不写卡片/矩阵）</option>
                          {works.map((w) => (
                            <option key={w.id} value={w.id}>
                              [{w.kind === 'matrix' ? '矩阵' : '卡片'}] {w.name}
                            </option>
                          ))}
                        </select>
                        {selectedWork && (
                          <select
                            value={targetField}
                            onChange={(e) => setTargetField(e.target.value)}
                            style={{ ...selectStyle, flex: 1, minWidth: 120 }}
                          >
                            <option value="">选择目标字段</option>
                            {selectedWork.fields.map((f) => (
                              <option key={f} value={f}>{f}</option>
                            ))}
                          </select>
                        )}
                      </div>
                      {selectedWork && targetField && (
                        <input
                          type="text"
                          value={targetValue}
                          onChange={(e) => setTargetValue(e.target.value)}
                          placeholder="留空则写入完整摘要，或填入选中的单个精确数值"
                          style={{ ...textareaStyle, marginTop: 6 }}
                        />
                      )}
                    </div>
                  )}
              </div>
            )}
          </div>
        </div>

        {/* Footer when result is ready */}
        {draft && edited && (
          <div style={footerStyle}>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className={SOFT_BUTTON_CLASS}
                style={{ ...SOFT_BUTTON_STYLE, padding: '5px 10px', fontSize: 12 }}
                onClick={() => {
                  onAskInChat(request.pngBlob)
                  onClose()
                }}
              >
                带原图进对话追问
              </button>
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className={SOFT_BUTTON_CLASS}
                style={{ ...SOFT_BUTTON_STYLE, padding: '5px 10px', fontSize: 12 }}
                disabled={busy}
                onClick={() => void handleCommit('pending')}
              >
                暂存为待核证据
              </button>
              <button
                type="button"
                className={PRIMARY_BUTTON_CLASS}
                style={{ ...PRIMARY_BUTTON_STYLE, padding: '5px 12px', fontSize: 12 }}
                disabled={busy}
                onClick={() => void handleCommit('confirmed')}
              >
                {busy ? '保存中…' : targetWorkId && targetField ? '核对确认并写入卡片/矩阵' : '核对确认并保存证据'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function TableResultEditor({
  table,
  activeCell,
  onlySuspects,
  onToggleSuspects,
  onSelectCell,
  onChange,
}: {
  table: ExtractedTable
  activeCell: { row: number; col: number } | null
  onlySuspects: boolean
  onToggleSuspects(): void
  onSelectCell(row: number, col: number, raw: string | null): void
  onChange(next: ExtractedTable): void
}): ReactElement {
  const suspectCount = table.cells.filter((c) => (c.suspects?.length ?? 0) > 0).length
  const maxRow = table.cells.reduce((m, c) => Math.max(m, c.row), table.headerRows)
  const rowIndices = Array.from({ length: maxRow - table.headerRows + 1 }, (_, i) => i + table.headerRows)
    .filter((r) => !onlySuspects || table.cells.some((c) => c.row === r && (c.suspects?.length ?? 0) > 0))

  function updateCell(row: number, col: number, value: string): void {
    const nextCells = table.cells.map((c) =>
      c.row === row && c.col === col
        ? { ...c, raw: value, verified: true, suspects: [] }
        : c,
    )
    if (!nextCells.some((c) => c.row === row && c.col === col)) {
      nextCells.push({ row, col, raw: value, verified: true })
    }
    onChange({ ...table, cells: nextCells })
  }

  return (
    <div style={cardStyle}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
        <span style={sectionLabelStyle}>结构化表格（可编辑 · 点击格定位原图）</span>
        {suspectCount > 0 && (
          <button
            type="button"
            className={SOFT_BUTTON_CLASS}
            style={{ ...SOFT_BUTTON_STYLE, padding: '2px 8px', fontSize: 11, color: '#b45309' }}
            onClick={onToggleSuspects}
          >
            {onlySuspects ? '显示全部行' : `仅看疑点 (${suspectCount})`}
          </button>
        )}
      </div>
      <div style={{ overflowX: 'auto' }}>
        <table style={tableStyle}>
          <thead>
            <tr>
              {table.columnPaths.map((col, idx) => (
                <th key={idx} style={thStyle}>
                  {col}{table.columnUnits[idx] ? ` (${table.columnUnits[idx]})` : ''}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rowIndices.map((rIdx) => (
              <tr key={rIdx}>
                {table.columnPaths.map((_, cIdx) => {
                  const cell = table.cells.find((c) => c.row === rIdx && c.col === cIdx)
                  const isAct = activeCell?.row === rIdx && activeCell?.col === cIdx
                  const hasSuspect = (cell?.suspects?.length ?? 0) > 0
                  return (
                    <td
                      key={cIdx}
                      onClick={() => onSelectCell(rIdx, cIdx, cell?.raw ?? null)}
                      style={{
                        ...tdStyle,
                        background: isAct ? UI_COLORS.selected : hasSuspect ? 'rgba(245,158,11,0.14)' : 'transparent',
                        outline: isAct ? `2px solid ${ACCENT}` : undefined,
                      }}
                    >
                      <input
                        type="text"
                        value={cell?.raw ?? ''}
                        placeholder={cell?.raw === null ? '无法辨认(待核)' : ''}
                        onChange={(e) => updateCell(rIdx, cIdx, e.target.value)}
                        style={cellInputStyle}
                      />
                      {hasSuspect && (
                        <div style={{ fontSize: 10, color: '#b45309', lineHeight: 1.3 }}>
                          ⚠ {cell!.suspects![0].detail}
                        </div>
                      )}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {Object.keys(table.footnotes).length > 0 && (
        <div style={{ ...mutedTextStyle, marginTop: 6 }}>
          脚注：{Object.entries(table.footnotes).map(([k, v]) => `${k} ${v}`).join('；')}
        </div>
      )}
      {table.notes && table.notes.length > 0 && (
        <div style={{ ...mutedTextStyle, marginTop: 4 }}>{table.notes.join('；')}</div>
      )}
    </div>
  )
}

function ChartResultView({
  chart,
  estimateNotice,
  onPickPrinted,
  onTryEstimate,
}: {
  chart: ChartInterpretation
  estimateNotice: string | null
  onPickPrinted(val: string): void
  onTryEstimate(label: string, approx: string): void
}): ReactElement {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {chart.hasLogScale && (
        <div style={warnBoxStyle}>
          <strong>对数坐标轴警示：</strong>{chart.logScaleWarning || '该图含 log-scale 坐标轴，视觉等距不代表线性等差。'}
        </div>
      )}
      <div style={cardStyle}>
        <div style={sectionLabelStyle}>坐标轴与趋势（{chart.chartType}）</div>
        {chart.axes.length > 0 && (
          <div style={mutedTextStyle}>
            {chart.axes.map((a, i) => (
              <span key={i} style={{ marginRight: 10 }}>
                <strong>{a.name.toUpperCase()}</strong>: {a.label} ({a.scale}{a.unit ? `, ${a.unit}` : ''})
              </span>
            ))}
          </div>
        )}
        {chart.trends.length > 0 && (
          <ul style={{ margin: '6px 0 0 16px', padding: 0, fontSize: 12 }}>
            {chart.trends.map((t, i) => <li key={i}>{t}</li>)}
          </ul>
        )}
      </div>

      {chart.printedValues.length > 0 && (
        <div style={cardStyle}>
          <div style={sectionLabelStyle}>图面印刷精确数值（核对后可写入矩阵）</div>
          {chart.printedValues.map((p, i) => (
            <div key={i} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 4 }}>
              <span style={{ fontSize: 12 }}>{p.label}: <strong>{p.raw}{p.unit ? ` ${p.unit}` : ''}</strong></span>
              <button type="button" className={SOFT_BUTTON_CLASS} style={{ ...SOFT_BUTTON_STYLE, padding: '2px 7px', fontSize: 11 }} onClick={() => onPickPrinted(p.raw)}>
                选用此精确值
              </button>
            </div>
          ))}
        </div>
      )}

      {chart.estimatedValues.length > 0 && (
        <div style={{ ...cardStyle, borderColor: 'rgba(217,119,6,0.45)' }}>
          <div style={{ ...sectionLabelStyle, color: '#b45309' }}>图形目测估读值（强制隔离 · 禁止直写数值列）</div>
          {chart.estimatedValues.map((e, i) => (
            <div key={i} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 4 }}>
              <span style={{ fontSize: 12 }}>{e.label}: <code>{e.approxValue}</code></span>
              <button
                type="button"
                className={SOFT_BUTTON_CLASS}
                style={{ ...SOFT_BUTTON_STYLE, padding: '2px 7px', fontSize: 11, color: '#b91c1c' }}
                onClick={() => onTryEstimate(e.label, e.approxValue)}
              >
                为何不可直写数值列？
              </button>
            </div>
          ))}
          {estimateNotice && <div style={errorBoxStyle}>{estimateNotice}</div>}
        </div>
      )}
    </div>
  )
}

function FormulaResultView({
  formula,
  showDeriv,
  onToggleDeriv,
  onCopyLatex,
}: {
  formula: FormulaInterpretation
  showDeriv: boolean
  onToggleDeriv(): void
  onCopyLatex(): void
}): ReactElement {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={cardStyle}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={sectionLabelStyle}>公式原式 {formula.equationNumber || ''}</span>
          <button type="button" className={SOFT_BUTTON_CLASS} style={{ ...SOFT_BUTTON_STYLE, padding: '2px 8px', fontSize: 11 }} onClick={onCopyLatex}>
            复制 LaTeX
          </button>
        </div>
        <pre style={codeBoxStyle}>{formula.latex || '（请补充 LaTeX）'}</pre>
        <div style={{ fontSize: 12, marginTop: 6 }}>{formula.plainSummary}</div>
      </div>

      {formula.variables.length > 0 && (
        <div style={cardStyle}>
          <div style={sectionLabelStyle}>符号、单位与正文出处</div>
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>符号</th>
                <th style={thStyle}>含义</th>
                <th style={thStyle}>出处</th>
              </tr>
            </thead>
            <tbody>
              {formula.variables.map((v, i) => (
                <tr key={i}>
                  <td style={tdStyle}><strong>{v.symbol}</strong>{v.unit ? ` (${v.unit})` : ''}</td>
                  <td style={tdStyle}>{v.meaning}</td>
                  <td style={tdStyle}>
                    {v.definitionSource.status === 'found'
                      ? <span style={{ color: '#237a4b', fontSize: 11 }}>{normalizeIndexedText(v.definitionSource.quote ?? '') || '正文已定义'}</span>
                      : <span style={{ color: '#b45309', fontSize: 11 }}>上下文未定义</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {formula.derivationSteps.length > 0 && (
        <div style={cardStyle}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={sectionLabelStyle}>AI 辅助分步推导（另列，非原文陈述）</span>
            <button type="button" className={SOFT_BUTTON_CLASS} style={{ ...SOFT_BUTTON_STYLE, padding: '2px 8px', fontSize: 11 }} onClick={onToggleDeriv}>
              {showDeriv ? '收起' : '展开'}
            </button>
          </div>
          {showDeriv && (
            <ol style={{ margin: '6px 0 0 18px', padding: 0, fontSize: 12 }}>
              {formula.derivationSteps.map((s, i) => <li key={i}>{s}</li>)}
            </ol>
          )}
        </div>
      )}
    </div>
  )
}

function OcrResultEditor({
  ocr,
  tab,
  translation,
  translating,
  onSwitchTab,
  onChange,
}: {
  ocr: OcrResult
  tab: 'ocr' | 'translate'
  translation: string | null
  translating: boolean
  onSwitchTab(next: 'ocr' | 'translate'): void
  onChange(next: OcrResult): void
}): ReactElement {
  const copyText = tab === 'translate' ? (translation ?? '') : ocr.text
  async function handleCopy(): Promise<void> {
    if (!copyText.trim()) return
    const ok = await writeClipboard(copyText)
    showToast(ok ? (tab === 'translate' ? '已复制译文' : '已复制识别文本') : '复制失败，请手动选中复制')
  }

  return (
    <div style={cardStyle}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
        <span style={sectionLabelStyle}>扫描件独立 OCR 来源（不覆盖 Zotero 原索引）</span>
        <div style={{ display: 'flex', gap: 4 }}>
          <button
            type="button"
            className={SOFT_BUTTON_CLASS}
            style={{ ...SOFT_BUTTON_STYLE, padding: '2px 8px', fontSize: 11, opacity: copyText.trim() ? 1 : 0.5 }}
            disabled={!copyText.trim()}
            onClick={() => void handleCopy()}
          >
            复制
          </button>
          <button
            type="button"
            className={SOFT_BUTTON_CLASS}
            style={{ ...SOFT_BUTTON_STYLE, padding: '2px 8px', fontSize: 11, background: tab === 'translate' ? UI_COLORS.selected : UI_COLORS.subtle }}
            onClick={() => onSwitchTab(tab === 'translate' ? 'ocr' : 'translate')}
          >
            {tab === 'translate' ? '返回原文' : '翻译对照'}
          </button>
        </div>
      </div>
      {ocr.hasUncertainTokens && (
        <div style={{ ...warnBoxStyle, marginBottom: 6 }}>
          识别结果含模糊或低置信度字符（已标待确认），请对照左侧原图核对修改后再保存。
        </div>
      )}
      {tab === 'ocr' ? (
        <textarea
          value={ocr.text}
          onChange={(e) => onChange({ ...ocr, text: e.target.value, hasUncertainTokens: /\[\?待确认/u.test(e.target.value) })}
          rows={8}
          style={textareaStyle}
        />
      ) : (
        <div style={{ fontSize: 12.5, whiteSpace: 'pre-wrap', padding: 8, background: UI_COLORS.surface, borderRadius: 6, border: `1px solid ${UI_COLORS.divider}` }}>
          {translating ? '正在翻译…' : (translation ?? '')}
        </div>
      )}
    </div>
  )
}

// ---- Styles ---------------------------------------------------------------

const backdropStyle: CSSProperties = {
  position: 'absolute',
  inset: 0,
  zIndex: 420,
  background: 'rgba(15, 23, 42, 0.36)',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 12,
  fontFamily: UI_FONT,
}

const panelStyle: CSSProperties = {
  width: 'min(920px, 100%)',
  maxHeight: '100%',
  background: UI_COLORS.surface,
  color: UI_COLORS.text,
  border: `1px solid ${UI_COLORS.border}`,
  borderRadius: 10,
  boxShadow: UI_COLORS.shadow,
  display: 'flex',
  flexDirection: 'column',
  overflow: 'hidden',
}

const headerStyle: CSSProperties = {
  padding: '8px 12px',
  borderBottom: `1px solid ${UI_COLORS.divider}`,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  flexShrink: 0,
}

const titleAccentStyle: CSSProperties = {
  width: 3,
  height: 14,
  borderRadius: 2,
  background: ACCENT,
  flexShrink: 0,
}

const pillStyle: CSSProperties = {
  fontSize: 11,
  padding: '1px 6px',
  borderRadius: 999,
  background: UI_COLORS.selected,
  color: ACCENT,
}

const bodyStyle: CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflow: 'auto',
  padding: 12,
  display: 'grid',
  gridTemplateColumns: 'minmax(220px, 0.85fr) minmax(280px, 1.15fr)',
  gap: 12,
}

const leftColStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  minWidth: 0,
}

const rightColStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  minWidth: 0,
}

const footerStyle: CSSProperties = {
  padding: '8px 12px',
  borderTop: `1px solid ${UI_COLORS.divider}`,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  flexShrink: 0,
  flexWrap: 'wrap',
}

const cardStyle: CSSProperties = {
  background: UI_COLORS.subtle,
  border: `1px solid ${UI_COLORS.border}`,
  borderRadius: 8,
  padding: 10,
}

const imgWrapStyle: CSSProperties = {
  background: '#ffffff',
  border: `1px solid ${UI_COLORS.border}`,
  borderRadius: 6,
  padding: 6,
  textAlign: 'center',
}

const sectionLabelStyle: CSSProperties = {
  fontSize: 12,
  fontWeight: 600,
  marginBottom: 4,
}

const mutedTextStyle: CSSProperties = {
  fontSize: 11,
  color: UI_COLORS.muted,
}

const checkLabelStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 6,
  fontSize: 12,
  cursor: 'pointer',
}

const textareaStyle: CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  marginTop: 4,
  padding: '5px 7px',
  borderRadius: 6,
  border: `1px solid ${UI_COLORS.border}`,
  background: UI_COLORS.surface,
  color: UI_COLORS.text,
  fontFamily: UI_FONT,
  fontSize: 12,
  resize: 'vertical',
}

const selectStyle: CSSProperties = {
  width: '100%',
  padding: '5px 8px',
  borderRadius: 6,
  border: `1px solid ${UI_COLORS.border}`,
  background: UI_COLORS.surface,
  color: UI_COLORS.text,
  fontFamily: UI_FONT,
  fontSize: 12,
}

const warnBoxStyle: CSSProperties = {
  marginTop: 6,
  padding: '7px 9px',
  borderRadius: 6,
  background: 'light-dark(rgba(245, 158, 11, 0.14), rgba(245, 158, 11, 0.22))',
  border: '1px solid light-dark(rgba(217, 119, 6, 0.45), rgba(245, 158, 11, 0.55))',
  color: 'light-dark(#b45309, #fcd34d)',
  fontSize: 12,
}

const errorBoxStyle: CSSProperties = {
  marginTop: 4,
  padding: '7px 9px',
  borderRadius: 6,
  background: 'light-dark(rgba(220, 38, 38, 0.12), rgba(239, 68, 68, 0.22))',
  border: '1px solid light-dark(rgba(220, 38, 38, 0.35), rgba(248, 113, 113, 0.5))',
  color: 'light-dark(#b91c1c, #fca5a5)',
  fontSize: 12,
}

const tableStyle: CSSProperties = {
  width: '100%',
  borderCollapse: 'collapse',
  fontSize: 12,
  background: UI_COLORS.surface,
}

const thStyle: CSSProperties = {
  border: `1px solid ${UI_COLORS.divider}`,
  padding: '4px 6px',
  background: UI_COLORS.subtle,
  fontWeight: 600,
  textAlign: 'left',
}

const tdStyle: CSSProperties = {
  border: `1px solid ${UI_COLORS.divider}`,
  padding: '3px 5px',
  verticalAlign: 'top',
}

const cellInputStyle: CSSProperties = {
  width: '100%',
  border: 'none',
  background: 'transparent',
  color: UI_COLORS.text,
  fontFamily: UI_FONT,
  fontSize: 12,
  outline: 'none',
}

const codeBoxStyle: CSSProperties = {
  margin: '6px 0 0',
  padding: '6px 8px',
  borderRadius: 6,
  background: UI_COLORS.surface,
  border: `1px solid ${UI_COLORS.divider}`,
  fontSize: 12,
  overflowX: 'auto',
  whiteSpace: 'pre-wrap',
}
