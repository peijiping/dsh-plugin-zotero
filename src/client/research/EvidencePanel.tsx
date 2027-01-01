import { AddChat, useResearchView } from './KnowledgeChat'
import { ResearchProvider, useWorkspace } from './Workspace'
import { createContext, useContext, useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { Entry, Snapshot, Source, Status, Usage, TagCount, EvidenceList } from '../../research/types'
import type {
  ChartInterpretation,
  ExtractedTable,
  FormulaInterpretation,
  OcrResult,
  VisualEvidencePayload,
} from '../../research/visual/types'
import { researchEvidence, visualBlobUrl } from '../api'
import { writeClipboard } from '../clipboard'
import { usableEvidence } from '../../research/materials'
import { paperTitle } from '../../research/work'
import { type EvidenceTarget } from '../evidence'
import { showToast } from '../paneStore'
import { normalizeIndexedText } from '../../zotero/indexedText'
import { UI_COLORS as colors, ACCENT } from '../styles'
import { createEvidenceAutosave, type Draft } from './evidenceAutosave'
import { Button } from '../ui'

type View = { id?: string; source?: Source; cited?: number }
type Candidate = Snapshot & { token: string }
type Check = { reason: string; matches: Candidate[] }
type Detail = { history: Entry[]; usages: Usage[] }
const kinds: Record<string, string> = {
  selection: '阅读器选区',
  review: '综述引用',
  annotation: '标注',
  note: '笔记',
  abstract: '摘要',
  visual: '图表/公式视觉证据',
  ocr: '扫描件 OCR',
}
const states = { pending: '待复核', confirmed: '已确认', rejected: '不采纳' }
const row: CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }
const card: CSSProperties = { border: '1px solid ' + colors.border, padding: 12, borderRadius: 9, marginTop: 10 }
const input: CSSProperties = { ...card, marginTop: 0, padding: '6px 9px', background: colors.surface, color: colors.text, minWidth: 0, font: 'inherit' }
const wide: CSSProperties = { ...input, width: '100%', display: 'block', boxSizing: 'border-box' }
const muted: CSSProperties = { color: colors.muted, fontSize: 12 }
const message = (e: unknown) => e instanceof Error ? e.message : String(e)

export const OPEN_SAVED = 'dsh-zotero:open-saved'
function navigate(s: Snapshot, id: string) {
  const key = s.kind === 'note' ? s.sourceKey : s.paperKey!
  const target: EvidenceTarget = { key, id, library: s.library, attachmentKey: s.attachmentKey, savedId: id }
  if (s.kind === 'annotation') target.annotationKey = s.sourceKey
  else if (s.kind === 'note') target.quote = s.quote
  else if ((s.kind === 'visual' || s.kind === 'ocr') && s.visual) {
    const regionIdx = s.visual.cellFocus?.regionIndex ?? 0
    const region = s.visual.anchor.regions[regionIdx] ?? s.visual.anchor.regions[0]
    if (region) {
      target.page = region.pageNumber
      target.pageLabel = region.pageLabel || undefined
      target.position = { pageIndex: region.pageNumber - 1, rects: [region.pdfRect] }
      target.visual = {
        visualId: s.visual.visualId,
        imageSha256: s.visual.imageSha256,
        attachmentVersion: s.visual.anchor.attachmentVersion,
        rotation: region.rotation,
        pageSize: region.pageSize,
        cellBox: s.visual.cellFocus?.bbox,
        label: s.visual.caption || (s.kind === 'ocr' ? 'OCR 证据' : '视觉证据'),
      }
    }
  } else {
    target.review = { id: s.citation ?? '摘录', revision: s.revision, excerpt: s.quote, start: s.start, end: s.end }
    target.pdfRange = { start: s.start, end: s.end }
    // PDF.js needs enough surrounding text to find a unique match for a short number.
    target.contextQuote = s.before.slice(-32) + s.quote + s.after.slice(0,32)
  }
  document.dispatchEvent(new CustomEvent(OPEN_SAVED, { detail: target }))
}

const Reader = createContext<{ open(view: View): void; attachment?: string; paper: string; note: boolean } | null>(null)
export function EvidenceReader({ library, attachment, paper, note, children }: {
  library: string; attachment?: string; paper: string; note: boolean; children: ReactNode
}) {
  const [view, setView] = useState<View>()
  const sequence = useRef(0)
  function open(next: View) {
    sequence.current++
    setView(next)
  }
  return <Reader.Provider value={{ open, attachment, paper, note }}>
    <div className="dsh-zp-reader-layout">
      <div className="dsh-zp-reader-body">{children}</div>
      {view && <aside className="dsh-zp-reader-evidence">
        <ResearchProvider library={library} papers={[]} active={false}>
          <EvidencePanel key={sequence.current} library={library} initial={view} close={() => setView(undefined)} />
        </ResearchProvider>
      </aside>}
    </div>
  </Reader.Provider>
}

export function SaveEvidence({ source, selection, dismiss, savedId, style }: {
  source?: Source; selection?: string; dismiss?(): void; savedId?: string; style?: CSSProperties
}) {
  const reader = useContext(Reader)
  if (!reader) return null
  const { attachment, paper, note } = reader
  const target = source?.kind === 'annotation' ? { ...source, paperKey: paper }
    : source ?? (note ? { kind: 'note' as const, sourceKey: paper, quote: selection }
    : attachment && selection ? { kind: 'selection' as const, sourceKey: attachment, paperKey: paper, quote: selection } : undefined)
  if (!target && !savedId) return null
  const label = savedId ? '查看证据与历史' : '保存证据'
  return <Button size="sm" title={label} aria-label={label} style={{ flexShrink: 0, ...style }}
    onMouseDown={e => e.preventDefault()} onClick={() => {
      reader.open(savedId ? { id: savedId } : { source: target })
      dismiss?.()
    }}>{label}</Button>
}

export function ReaderEvidence({ target }: { target?: EvidenceTarget }) {
  const reader = useContext(Reader)!
  let source: Source | undefined
  if (target?.review && target.run) source = {kind: 'review', run: target.run, citation: target.review.id, sourceKey: target.key}
  else if (target?.annotationKey) source = {kind: 'annotation', sourceKey: target.annotationKey, quote: target.quote, attachmentKey: target.attachmentKey, paperKey: reader.paper}
  else if (target?.attachmentKey && target.quote) source = {kind: 'selection', sourceKey: target.attachmentKey, paperKey: reader.paper, quote: target.quote}
  if (!source && !target?.savedId && !reader.note) return null
  return <div style={{ ...row, padding: '4px 8px', flexShrink: 0, borderTop: '1px solid ' + colors.divider }}>
    <SaveEvidence source={source} savedId={target?.savedId} />
  </div>
}

const paths = {
  tag: 'M3 3h9l9 9-9 9-9-9z M8 7a1 1 0 1 0 0 2 1 1 0 1 0 0-2',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0 M15 15l6 6',
  back: 'M20 12H4m7-7-7 7 7 7',
  bookmark: 'M5 3h14v18l-7-5-7 5z',
  locate: 'M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0 M12 1v6m0 10v6M1 12h6m10 0h6',
}
function Icon({name}: {name: keyof typeof paths}) {
  return <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{flexShrink:0}}>
    <path d={paths[name]}/>
  </svg>
}

const visualModeLabels: Record<string, string> = {
  table: '表格视觉证据',
  chart: '图表视觉证据',
  formula: '公式视觉证据',
  ocr: '扫描件 OCR',
  manual: '视觉核对证据',
}

function tableDataRowIndices(table: ExtractedTable): number[] {
  const rows = [...new Set(table.cells.filter((c) => c.row >= table.headerRows).map((c) => c.row))].sort((a, b) => a - b)
  return rows
}

function tableToMarkdown(table: ExtractedTable): string {
  const esc = (s: string) => s.replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' ').trim()
  const headers = table.columnPaths.map((col, idx) => esc(`${col}${table.columnUnits[idx] ? ` (${table.columnUnits[idx]})` : ''}`))
  const sep = headers.map(() => '---')
  const rows = tableDataRowIndices(table).map((rIdx) =>
    table.columnPaths.map((_, cIdx) => {
      const cell = table.cells.find((c) => c.row === rIdx && c.col === cIdx)
      return esc(cell?.raw ?? '')
    }),
  )
  return [
    ...(table.caption ? [`**${table.caption}**`, ''] : []),
    `| ${headers.join(' | ')} |`,
    `| ${sep.join(' | ')} |`,
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n')
}

function visualExcerpt(item: Entry): string {
  const s = item.visual?.structured
  if (!s) return normalizeIndexedText(item.quote || item.annotationComment || '')
  if (s.kind === 'table') {
    const rowCount = tableDataRowIndices(s).length
    const colCount = s.columnPaths.length
    const title = s.caption || item.visual?.caption || '结构化表格'
    return `${title}（${rowCount} 行 × ${colCount} 列）`
  }
  if (s.kind === 'chart') {
    const title = s.caption || item.visual?.caption || `图表 (${s.chartType})`
    return s.trends[0] ? `${title} · ${s.trends[0]}` : title
  }
  if (s.kind === 'formula') {
    return [s.equationNumber, s.plainSummary || s.latex].filter(Boolean).join(' ')
  }
  return normalizeIndexedText(s.text || item.quote || '')
}

const evTableStyle: CSSProperties = {
  width: '100%',
  borderCollapse: 'collapse',
  fontSize: 12.5,
  lineHeight: 1.5,
  background: colors.surface,
}
const evThStyle: CSSProperties = {
  border: '1px solid ' + colors.divider,
  padding: '5px 8px',
  background: colors.subtle,
  fontWeight: 600,
  textAlign: 'left',
  whiteSpace: 'nowrap',
}
const evTdStyle: CSSProperties = {
  border: '1px solid ' + colors.divider,
  padding: '5px 8px',
  verticalAlign: 'top',
}

function VisualTableView({ table, cellFocus }: { table: ExtractedTable; cellFocus?: VisualEvidencePayload['cellFocus'] }) {
  const rowIndices = tableDataRowIndices(table)
  const cellMap = new Map<string, ExtractedTable['cells'][number]>()
  for (const c of table.cells) cellMap.set(`${c.row}:${c.col}`, c)

  const occupied = new Set<string>()
  const footnotes = Object.entries(table.footnotes)

  return <div style={{ ...card, marginTop: 8, padding: 10 }}>
    <div style={{ ...row, justifyContent: 'space-between', marginBottom: 6 }}>
      <strong style={{ fontSize: 12.5 }}>{table.caption || '结构化表格'}</strong>
      <Button size="sm" onClick={() => {
        void writeClipboard(tableToMarkdown(table))
        showToast('已复制 Markdown 表格')
      }}>复制表格</Button>
    </div>
    <div style={{ overflowX: 'auto' }}>
      <table style={evTableStyle}>
        <thead>
          <tr>
            {table.columnPaths.map((col, idx) => (
              <th key={idx} style={evThStyle}>
                {col}{table.columnUnits[idx] ? ` (${table.columnUnits[idx]})` : ''}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rowIndices.map((rIdx) => (
            <tr key={rIdx}>
              {table.columnPaths.map((_, cIdx) => {
                if (occupied.has(`${rIdx}:${cIdx}`)) return null
                const cell = cellMap.get(`${rIdx}:${cIdx}`)
                const rSpan = cell?.rowSpan && cell.rowSpan > 1 ? cell.rowSpan : 1
                const cSpan = cell?.colSpan && cell.colSpan > 1 ? cell.colSpan : 1
                if (rSpan > 1 || cSpan > 1) {
                  for (let dr = 0; dr < rSpan; dr++) {
                    for (let dc = 0; dc < cSpan; dc++) {
                      if (dr !== 0 || dc !== 0) occupied.add(`${rIdx + dr}:${cIdx + dc}`)
                    }
                  }
                }
                const focused = cellFocus?.row === rIdx && cellFocus?.col === cIdx
                const unreadable = cell?.raw === null ? cell.suspects?.find((sp) => sp.kind === 'unreadable') : undefined
                return (
                  <td
                    key={cIdx}
                    rowSpan={rSpan > 1 ? rSpan : undefined}
                    colSpan={cSpan > 1 ? cSpan : undefined}
                    style={{
                      ...evTdStyle,
                      ...(cIdx < table.stubCols ? { fontWeight: 500 } : {}),
                      ...(focused ? { background: colors.selected, outline: '2px solid ' + ACCENT } : {}),
                    }}
                  >
                    {cell?.raw ? (
                      cell.raw
                    ) : cell?.raw === null ? (
                      <span style={muted} title={unreadable?.detail || '原图该格空白或未识别'}>—</span>
                    ) : (
                      ''
                    )}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
    {footnotes.length > 0 && (
      <div style={{ ...muted, marginTop: 8, lineHeight: 1.55 }}>
        表注：{footnotes.map(([k, v]) => `${k} ${v}`).join('；')}
      </div>
    )}
    {table.notes && table.notes.length > 0 && (
      <div style={{ ...muted, marginTop: 4 }}>{table.notes.join('；')}</div>
    )}
  </div>
}

function VisualChartView({ chart }: { chart: ChartInterpretation }) {
  return <div style={{ ...card, marginTop: 8, padding: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
    <div style={{ ...row, justifyContent: 'space-between' }}>
      <strong style={{ fontSize: 12.5 }}>{chart.caption || '图表解读'}</strong>
      <span style={muted}>{chart.chartType}</span>
    </div>
    {chart.hasLogScale && (
      <div style={{ fontSize: 12, color: '#b45309', background: 'rgba(245,158,11,0.12)', padding: '5px 8px', borderRadius: 6 }}>
        对数坐标轴警示：{chart.logScaleWarning || '该图含对数坐标轴，视觉等距不代表线性等差。'}
      </div>
    )}
    {chart.axes.length > 0 && (
      <div style={muted}>
        {chart.axes.map((a, i) => (
          <span key={i} style={{ marginRight: 10 }}>
            <strong>{a.name.toUpperCase()}</strong>: {a.label} ({a.scale}{a.unit ? `, ${a.unit}` : ''})
          </span>
        ))}
      </div>
    )}
    {chart.trends.length > 0 && (
      <ul style={{ margin: '2px 0 0 18px', padding: 0, fontSize: 12.5 }}>
        {chart.trends.map((t, i) => <li key={i}>{t}</li>)}
      </ul>
    )}
    {chart.printedValues.length > 0 && (
      <div style={{ fontSize: 12.5 }}>
        <span style={muted}>图面印刷精确值：</span>
        {chart.printedValues.map((p) => `${p.label}=${p.raw}${p.unit ? ` ${p.unit}` : ''}`).join('；')}
      </div>
    )}
    {chart.estimatedValues.length > 0 && (
      <div style={{ fontSize: 12, color: '#b45309' }}>
        <span>图形估读（仅供参考）：</span>
        {chart.estimatedValues.map((e) => `${e.label}≈${e.approxValue}${e.unit ? ` ${e.unit}` : ''}`).join('；')}
      </div>
    )}
  </div>
}

function VisualFormulaView({ formula }: { formula: FormulaInterpretation }) {
  return <div style={{ ...card, marginTop: 8, padding: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
    <div style={{ ...row, justifyContent: 'space-between' }}>
      <strong style={{ fontSize: 12.5 }}>公式 {formula.equationNumber || ''}</strong>
      {formula.latex && (
        <Button size="sm" onClick={() => {
          void writeClipboard(formula.latex)
          showToast('已复制 LaTeX')
        }}>复制 LaTeX</Button>
      )}
    </div>
    {formula.latex && (
      <pre style={{ margin: 0, padding: '6px 8px', borderRadius: 6, background: colors.subtle, border: '1px solid ' + colors.divider, overflowX: 'auto', fontSize: 12 }}>
        {formula.latex}
      </pre>
    )}
    {formula.plainSummary && <div style={{ fontSize: 12.5 }}>{formula.plainSummary}</div>}
    {formula.variables.length > 0 && (
      <div style={{ overflowX: 'auto' }}>
        <table style={evTableStyle}>
          <thead>
            <tr>
              <th style={evThStyle}>符号</th>
              <th style={evThStyle}>含义</th>
              <th style={evThStyle}>出处</th>
            </tr>
          </thead>
          <tbody>
            {formula.variables.map((v, i) => (
              <tr key={i}>
                <td style={evTdStyle}><strong>{v.symbol}</strong>{v.unit ? ` (${v.unit})` : ''}</td>
                <td style={evTdStyle}>{v.meaning}</td>
                <td style={evTdStyle}>
                  <span style={muted}>{v.definitionSource.status === 'found' ? (normalizeIndexedText(v.definitionSource.quote ?? '') || '正文已定义') : '上下文未定义'}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )}
    {formula.derivationSteps.length > 0 && (
      <details>
        <summary style={muted}>AI 辅助分步推导（{formula.derivationSteps.length} 步）</summary>
        <ol style={{ margin: '6px 0 0 18px', padding: 0, fontSize: 12 }}>
          {formula.derivationSteps.map((s, i) => <li key={i}>{s}</li>)}
        </ol>
      </details>
    )}
  </div>
}

function VisualOcrView({ ocr }: { ocr: OcrResult }) {
  return <div style={{ ...card, marginTop: 8, padding: 10 }}>
    <div style={{ ...row, justifyContent: 'space-between', marginBottom: 6 }}>
      <strong style={{ fontSize: 12.5 }}>扫描件识别文本</strong>
      <Button size="sm" disabled={!ocr.text.trim()} onClick={() => {
        void writeClipboard(ocr.text).then((ok) => {
          showToast(ok ? '已复制识别文本' : '复制失败，请手动选中复制')
        })
      }}>复制</Button>
    </div>
    {ocr.hasUncertainTokens && (
      <div style={{ fontSize: 12, color: '#b45309', marginBottom: 6 }}>含低置信度/待确认字符，请对照上方原图核对。</div>
    )}
    <div style={{ whiteSpace: 'pre-wrap', fontSize: 12.5, lineHeight: 1.6 }}>{ocr.text}</div>
  </div>
}

function VisualStructuredView({ visual }: { visual: VisualEvidencePayload }) {
  const s = visual.structured
  if (s.kind === 'table') return <VisualTableView table={s} cellFocus={visual.cellFocus} />
  if (s.kind === 'chart') return <VisualChartView chart={s} />
  if (s.kind === 'formula') return <VisualFormulaView formula={s} />
  return <VisualOcrView ocr={s} />
}

function SnapshotCard({ value: s }: { value: Snapshot }) {
  const isVisual = (s.kind === 'visual' || s.kind === 'ocr') && Boolean(s.visual)
  const kindLabel = isVisual ? (visualModeLabels[s.visual!.mode] ?? kinds[s.kind]) : kinds[s.kind]
  const pageText = isVisual && s.visual!.structured.kind === 'table' && s.visual!.structured.mergedPages && s.visual!.structured.mergedPages.length > 1
    ? ' · 第 ' + s.visual!.structured.mergedPages.join('、') + ' 页'
    : s.page ? ' · 第 ' + s.page + ' 页' : ''

  return <div className="zp-ev-source">
    <strong className="zp-ev-title">{paperTitle(s.title)}</strong>
    <div style={muted}>{kindLabel} · {s.sourceKey} {s.citation}{pageText}
      {!isVisual && s.quote && ' · 文本位置 ' + s.start + '–' + s.end}</div>
    {s.visual?.imageSha256 && <div style={{marginTop:8, padding:6, background:'#fff', border:'1px solid ' + colors.border, borderRadius:6, textAlign:'center'}}>
      <img src={visualBlobUrl(s.visual.imageSha256, s.library)} alt={s.visual.caption || '视觉证据原图'} style={{maxWidth:'100%', maxHeight:220, display:'inline-block', borderRadius:4}} />
    </div>}
    {s.visual?.structured ? <VisualStructuredView visual={s.visual} /> : (s.quote && <div className="zp-ev-quote">{normalizeIndexedText(s.quote)}</div>)}
    {s.annotationComment && <div>标注评论 · {s.annotationComment}</div>}
    {(s.before || s.after) && <details>
      <summary>查看上下文</summary>
      {isVisual ? (
        <div style={{whiteSpace:'pre-wrap', maxHeight:'32vh', overflow:'auto', marginTop:6, fontSize:12, color:colors.muted}}>
          {s.before && <div><strong>图注：</strong>{s.before}</div>}
          {s.after && <div style={{marginTop:s.before ? 6 : 0}}><strong>邻近正文：</strong>{s.after}</div>}
        </div>
      ) : (
        <div style={{whiteSpace:'pre-wrap', maxHeight:'32vh', overflow:'auto', marginTop:6}}>
          <span style={muted}>{normalizeIndexedText(s.before)}</span><mark style={{background: colors.selected, color: colors.text}}>{normalizeIndexedText(s.quote)}</mark><span style={muted}>{normalizeIndexedText(s.after)}</span>
        </div>
      )}
    </details>}
  </div>
}

function VersionPair({ history, cited }: { history: Entry[]; cited: number }) {
  const current = history[0]
  const old = history.find(e => e.versionNumber === cited)
  const status = (e: Entry) => states[e.status] + (e.archived ? ' · 已归档' : '')
  if (!old) return <p role="alert">未找到引用版本 v{cited}，下方为最新版本。</p>
  if (old === current) return <strong>引用版本 v{cited} · 当前最新 · {status(old)}</strong>
  const changes = [
    old.quote !== current.quote && '摘录',
    (old.revision !== current.revision || old.start !== current.start || old.end !== current.end ||
      old.sourceKey !== current.sourceKey || old.attachmentKey !== current.attachmentKey) && '出处',
    status(old) !== status(current) && '复核状态',
    old.judgment !== current.judgment && '个人判断',
    old.purpose !== current.purpose && '用途',
    JSON.stringify(old.tags) !== JSON.stringify(current.tags) && '标签',
  ].filter(Boolean)
  return <div style={card}>
    <strong>引用版本 v{cited} · {status(old)} · 只读</strong>
    <SnapshotCard value={old}/>
    {old.judgment && <p>当时判断 · {old.judgment}</p>}
    <p>{changes.length ? changes.join('、') + '已变化' : '原文和复核状态相同'}</p>
    <strong>最新版本 v{current.versionNumber} · {status(current)}</strong>
  </div>
}

export function RecordEvidence({library, id, cited}: {library: string; id: string; cited: number}) {
  const [data, set] = useState<Detail>()
  const [error, fail] = useState('')
  return <details onToggle={e => {
    if (!e.currentTarget.open) return
    set(undefined)
    fail('')
    researchEvidence<Detail>(library, { action: 'detail', id }).then(set, e => fail(message(e)))
  }}>
    <summary>查看证据版本 · 只读</summary>
    {error || (data ? <><VersionPair history={data.history} cited={cited}/><SnapshotCard value={data.history[0]}/></> : '读取中…')}
  </details>
}

function ResultCard({item, open}: {item: Entry; open(): void}) {
  const text = visualExcerpt(item)
  const kindLabel = item.visual ? (visualModeLabels[item.visual.mode] ?? kinds[item.kind]) : kinds[item.kind]
  return <button type="button" className="zp-ev-result" onClick={open}>
    <span className="zp-ev-result-top" style={{...row,...muted}}>
      <span className="zp-ev-status" data-status={item.status}>{states[item.status]}</span>
      {kindLabel}
      <span style={{marginLeft:'auto'}}>{new Date(item.updated).toLocaleDateString()}</span>
    </span>
    <strong className="zp-ev-title">{paperTitle(item.title)}</strong>
    {text && <span className="zp-ev-excerpt">{text.slice(0,180)}{text.length > 180 && '…'}</span>}
    {item.purpose && <span className="zp-ev-line"><span style={muted}>用途　</span>{item.purpose}</span>}
    {item.judgment && <span className="zp-ev-line"><span style={muted}>判断　</span>{item.judgment}</span>}
    <span style={{...row,...muted,gap:5}}>
      <Icon name="tag"/>
      {item.tags.slice(0,4).map(t => <span className="zp-ev-tag" title={t} key={t}>{t}</span>)}
      {item.tags.length > 4 && '+' + (item.tags.length - 4)}
      {!item.tags.length && '未添加标签'}
    </span>
  </button>
}

function TagManager({catalog, submit}: {
  catalog: TagCount[]; submit(tag: TagCount, to: string | null): Promise<void>
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const mergeId = useId()
  const [from, select] = useState('')
  const [target, rename] = useState('')
  const [removing, remove] = useState(false)
  const [busy, lock] = useState(false)
  const [error, fail] = useState('')
  const tag = catalog.find(t => t.name === from)
  const to = target.trim()
  const merging = catalog.some(t => t.name === to)
  async function commit(current: TagCount) {
    lock(true)
    fail('')
    try {
      await submit(current, removing ? null : to)
      dialog.current?.close()
    } catch (e) { fail(message(e)) }
    finally { lock(false) }
  }
  return <>
    <Button size="sm" aria-haspopup="dialog" onClick={() => {
      select(''); rename(''); remove(false); fail('')
      dialog.current?.showModal()
    }}><Icon name="tag"/>管理证据标签</Button>
    <dialog className="zp-ev-dialog" ref={dialog} aria-label="管理证据标签"
      onCancel={e => { if (busy) e.preventDefault() }}>
      <div style={{...row,justifyContent:'space-between'}}>
        <strong style={{fontSize:16}}>管理证据标签</strong>
        <Button size="sm" disabled={busy} onClick={() => dialog.current?.close()}>关闭</Button>
      </div>
      <p style={muted}>更改会应用到当前文库的所有证据，包括已归档证据。历史版本保持不变。</p>
      <label>选择要管理的证据标签
        <select style={wide} value={from} disabled={busy}
          onChange={e => {select(e.target.value);rename('');remove(false);fail('')}}>
          <option value="">请选择标签</option>
          {catalog.map(t => <option key={t.name} value={t.name}>{t.name}（{t.count}）</option>)}
        </select>
      </label>
      {tag && !removing && <>
        <label>新标签名称
          <input style={wide} disabled={busy} maxLength={200} placeholder="输入新名称或选择已有标签合并"
            value={target} list={mergeId} onChange={e => {rename(e.target.value);fail('')}}/>
        </label>
        <datalist id={mergeId}>{catalog.filter(t => t !== tag).map(t => <option key={t.name} value={t.name}/>)}</datalist>
        <div style={muted}>涉及 {tag.count} 条证据{to && to !== from && ('，将「'+from+'」'+(merging?'合并到':'改为')+'「'+to+'」')}</div>
        <div className="zp-ev-actions">
          <Button size="sm" disabled={busy} className="zp-ev-danger" onClick={() => {remove(true);fail('')}}>删除标签</Button>
          <Button size="sm" variant="primary" disabled={busy || !to || to === from} onClick={() => commit(tag)}>
            {merging ? '确认合并' : '重命名'}
          </Button>
        </div>
      </>}
      {tag && removing && <>
        <p>从 {tag.count} 条证据中移除「{from}」？证据本身会保留。</p>
        <div className="zp-ev-actions">
          <Button size="sm" disabled={busy} onClick={() => {remove(false);fail('')}}>取消</Button>
          <Button size="sm" disabled={busy} className="zp-ev-danger" onClick={() => commit(tag)}>确认删除标签</Button>
        </div>
      </>}
      {error && <p role="alert" className="zp-ev-danger">{error}</p>}
    </dialog>
  </>
}

export function EvidencePanel({ library, initial, adopt, close, refresh = 0, sourcePicker, inline, target, onTargetHandled }: {
  target?: {library:string;id:string}
  adopt?: { paper: string; select(entry: Entry): void }
  onTargetHandled?():void
  library: string; initial?: View; close(): void; refresh?: number; sourcePicker?: ReactNode; inline?: boolean
}) {
  const workspace=useWorkspace()
  const [comments,includeComments]=useState(false)
  const refOf=(e:Entry)=>({id:e.id,kind:'evidence',rev:e.versionNumber,comments})
  const [selected, select] = useState<Entry[]>([])
  function buildMatrix(evidence: Entry[]) {
    workspace.open({ page: 'plan', kind: 'matrix', evidence, papers: [] })
  }
  const tagId = useId()
  const panel = useRef<HTMLElement>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [view, set] = useState<View>(initial ?? {})
  const [notice, notify] = useState('')
  const [busy, lock] = useState(false)
  const [query, search] = useState('')
  const [status, filter] = useState('')
  const [archived, archive] = useState(false)
  const [offset, page] = useState(0)
  const [list, show] = useState<EvidenceList>()
  const [catalog, setCatalog] = useState<TagCount[]>([])
  const [tagsReady, ready] = useState(false)
  const [tag, selectTag] = useState<string | null>(null)
  const [pending, typeTag] = useState('')
  function filterTag(name: string | null) { selectTag(name); page(0) }
  function addTag(name: string) {
    if (!name.trim()) return
    edit({...draft, tags: [...new Set([...draft.tags, name.trim()])]})
    typeTag('')
  }
  const [detail, load] = useState<Detail>()
  const [check, preview] = useState<Check>()
  const [token, choose] = useState('')
  const [replacement, replace] = useState('')
  const [draft, setDraft] = useState<Draft>({ tags: [] as string[], purpose: '', judgment: '', status: 'pending' as Status })
  const saver = useRef<ReturnType<typeof createEvidenceAutosave> | null>(null)
  const timer = useRef<number | undefined>(undefined)
  const [saveError, setSaveError] = useState('')
  const entry = detail?.history[0]
  const browsing = !view.source && !view.id
  const chatRoot=useResearchView(library,{type:'evidence',id:entry?.id,rev:entry?.versionNumber,selected:selected.map(e=>e.id)})
  const args = { id: view.id, expectedVersion: entry?.versionNumber, source: view.source }
  const call = <T,>(action: string, values = {}) => researchEvidence<T>(library, { action, ...args, expectedVersion: saver.current?.version ?? args.expectedVersion, ...values })
  async function flush() {
    window.clearTimeout(timer.current)
    const current = saver.current
    if (!current) return true
    try {
      await current.flush()
      if (current === saver.current) setSaveError('')
      return true
    } catch (e) {
      if (current === saver.current) setSaveError(message(e))
      return false
    }
  }
  function edit(next: Draft, delay = 0) {
    setDraft(next)
    if (!entry || check || !saver.current) return
    notify('')
    saver.current.update(next)
    window.clearTimeout(timer.current)
    if (delay) timer.current = window.setTimeout(() => void flush(), delay)
    else void flush()
  }
  // The panel can remain mounted behind a matrix. Refresh links without replacing unsaved edits.
  useEffect(() => {
    if (!view.id) return
    let seq = 0
    function refreshLinks(event: Event) {
      if ((event as CustomEvent).detail !== library) return
      const n = ++seq
      researchEvidence<Detail>(library, {action:'detail', id:view.id}).then(
        ({usages,history}) => {
          if(n!==seq)return
          if(saver.current && history[0].versionNumber>saver.current.version) notify('知识库中的证据已更新，当前编辑内容已保留。请返回列表重新打开。')
          load(prev => prev && {...prev, usages})
        },
        e => { if (n === seq) notify(message(e)) },
      )
    }
    document.addEventListener('dsh-zotero:research-change', refreshLinks)
    return () => {
      seq++
      document.removeEventListener('dsh-zotero:research-change', refreshLinks)
    }
  }, [library, view.id])
  useEffect(()=>{
    if(!target||target.library!==library)return
    onTargetHandled?.()
    void run(async()=>change({id:target.id}))
  },[library,target])
  const listRefresh = browsing ? refresh : 0
  useEffect(() => {
    panel.current?.scrollTo(0, 0)
    setConfirmDelete(false)
  }, [view, offset])
  useEffect(() => {
    const controller = new AbortController()
    const {signal} = controller
    ready(false)
    researchEvidence<TagCount[]>(library, {action:'tags'}, signal)
      .then(result => { if (!signal.aborted) { setCatalog(result); ready(true) } })
      .catch(e => { if (!signal.aborted) notify(message(e)) })
    typeTag('')
    return () => controller.abort()
  }, [library, view, listRefresh])
  function apply(result: Check) {
    preview(result)
    choose(result.matches.length === 1 ? result.matches[0].token : '')
  }
  useEffect(() => {
    const controller = new AbortController()
    const {signal} = controller
    lock(true)
    setSaveError('')
    load(undefined)
    show(undefined)
    preview(undefined)
    replace('')
    const timer = window.setTimeout(async () => {
      try {
        if (view.source) {
          const result = await researchEvidence<Check>(library, {action:'preview', source:view.source}, signal)
          if (!signal.aborted) apply(result)
        } else if (view.id) {
          const data = await researchEvidence<Detail>(library, {action:'detail', id:view.id}, signal)
          if (!signal.aborted) {
            const {tags,purpose,judgment,status} = data.history[0]
            if (!tags) throw new Error('请重启 DSH 加载证据标签功能')
            load(data)
            setDraft({tags,purpose,judgment,status})
            saver.current = createEvidenceAutosave(data.history[0], async (draft, expectedVersion) => {
              const saved = await researchEvidence<Entry>(library, {action:'edit', id:view.id, expectedVersion, ...draft})
              if (!signal.aborted) load(prev => prev && {...prev, history:[saved, ...prev.history]})
              return saved
            })
          }
        } else {
          const result = await researchEvidence<EvidenceList>(library,
            {action:'list', query, status, archived, tag, untagged:tag === '', offset, limit:10}, signal)
          if (!result.counts) throw new Error('请重启 DSH 加载证据标签功能')
          if (!signal.aborted) show(result)
        }
      } catch (e) { if (!signal.aborted) notify(message(e)) }
      finally { if (!signal.aborted) lock(false) }
    }, browsing ? 160 : 0)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
      void flush()
      saver.current = null
    }
  }, [view, library, query, status, archived, tag, offset, listRefresh])
  async function run(work: () => Promise<void>) {
    lock(true)
    notify('')
    try { if (await flush()) await work() } catch (e) { notify(message(e)); panel.current?.scrollTo({ top: 0, behavior: 'smooth' }) } finally { lock(false) }
  }
  function change(next: View, text = '') { set(next); notify(text) }
  function save() {
    void run(async () => {
      const tags = pending.trim() ? [...new Set([...draft.tags,pending.trim()])] : draft.tags
      const saved = await call<Entry>('save', { ...draft, tags, token, replacement: replacement || undefined })
      change({id:saved.id,cited:view.cited}, entry ? '已重新绑定，请再次人工复核' : '已保存')
    })
  }
  function back() {
    if (initial || browsing) close()
    else change({})
  }
  function locate(manual: boolean) {
    void run(async () => {
      const result = await call<Check>('preview', {replacement: manual && replacement || undefined})
      if (manual || result.reason) { apply(result); return }
      if (entry?.kind === 'abstract') {
        notify('已核对 Zotero 当前摘要，摘录与保存时一致。可展开查看上下文。')
        panel.current?.scrollTo(0, 0)
        return
      }
      navigate(result.matches[0], entry!.id)
      if (initial) close()
    })
  }
  const title = view.source ? '保存证据' : browsing ? '已保存证据' : '证据详情'
  return <section ref={panel} aria-label={title} className="dsh-zp-surface zp-ev"
    style={{ flex: 1, minWidth: 0, minHeight: 0, overflow: 'auto', padding: '0 12px 12px',
      background: colors.surface, color: colors.text, fontSize: 13, lineHeight: 1.65, overflowWrap: 'anywhere' }}>
    <div className="zp-ev-header" style={{ ...row, position: 'sticky', top: 0, zIndex: 1, background: colors.surface,
      padding: '10px 0', borderBottom: '1px solid ' + colors.divider }}>
      <strong style={{...row,fontSize:15}}><span style={{display:'flex',color:ACCENT}}><Icon name="bookmark"/></span>{title}</strong>
      {sourcePicker && browsing ? (
        <div style={{ ...row, flex: 1, justifyContent: 'flex-end', minWidth: 'fit-content' }}>{sourcePicker}</div>
      ) : <span style={{...muted,flex:1}}>{library || '个人文库'}</span>}
      {saveError && <div role="alert" style={row}>
        自动保存失败，{saveError}
        <Button size="sm" disabled={busy} onClick={() => void flush()}>重试</Button>
        <Button size="sm" disabled={busy} onClick={() => {saver.current = null; back()}}>放弃修改并返回</Button>
      </div>}
      {browsing && !!catalog.length && <TagManager catalog={catalog} submit={async (current,to) => {
        await call('changeTag',{from:current.name, count:current.count,to})
        filterTag(tag === current.name ? to : tag)
        change({},'已更新 ' + current.count + ' 条证据的标签')
      }}/>}
      {!browsing && !initial && <Button size="sm" disabled={busy} onClick={() => run(async () => back())}><Icon name="back"/>返回列表</Button>}
      {initial && <Button size="sm" disabled={busy && !browsing} onClick={() => browsing ? close() : run(async () => back())}>
        {inline ? '收起详情' : '返回阅读'}
      </Button>}
    </div>
    <div ref={chatRoot} style={{height:1,width:1}}/>
    {notice && <div role="status" style={{...card, background:colors.selected}}>{notice}</div>}
    {browsing && <>
      <div className="zp-ev-filters">
        <label className="zp-ev-search">
          <Icon name="search"/>
          <input type="search" aria-label="搜索证据" maxLength={200} placeholder="搜索文献、摘录、标签、用途或判断" value={query}
            onChange={e => { search(e.target.value); page(0) }}/>
        </label>
        <div style={row}>
          <select aria-label="复核状态" style={input} value={status} onChange={e => { filter(e.target.value); page(0) }}>
            <option value="">全部复核状态</option>
            {Object.entries(states).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
          </select>
          <select aria-label="按证据标签筛选" style={{...input,flex:'1 1 140px',maxWidth:'100%'}}
            value={tag === null ? '' : ':' + tag} onChange={e => filterTag(e.target.value ? e.target.value.slice(1) : null)}>
            <option value="">全部证据标签{list && `（${list.total}）`}</option>
            <option value=":">未添加标签{list && `（${list.untagged}）`}</option>
            {tag && !list?.counts.some(t => t.name === tag) && <option value={':'+tag}>{tag}（0）</option>}
            {list?.counts.map(t => <option key={t.name} value={':'+t.name}>{t.name}（{t.count}）</option>)}
          </select>
          <label style={{...row,gap:4,cursor:'pointer'}}><input type="checkbox" checked={archived} onChange={e => {archive(e.target.checked);page(0)}}/> 已归档</label>
        </div>
      </div>
      <div style={{...row,marginTop:10}}>
        {list?.counts.slice(0,5).map(t => <button className="zp-ev-tag" type="button" title={t.name} key={t.name}
          aria-pressed={tag === t.name} onClick={() => filterTag(tag === t.name ? null : t.name)}><span>{t.name} · {t.count}</span></button>)}
        {(query || status || tag !== null || archived) && <button type="button" className="zp-ev-reset"
          onClick={() => {search('');filter('');filterTag(null);archive(false)}}>清空筛选</button>}
      </div>
      {workspace?.library === library && !initial && <div style={{...row,marginTop:10}}>
        <AddChat library={library} disabled={busy||!list?.items.length} label={selected.length?'已保存证据 · '+selected.length+' 条':'已保存证据 · 筛选结果'} refs={async()=>{
          if(selected.length)return selected.map(refOf)
          const refs=[];let start:number|null=0
          while(start!==null){
            const result:EvidenceList=await researchEvidence(library,{action:'list',query,status,archived,tag,untagged:tag==='',offset:start,limit:50})
            refs.push(...result.items.map(refOf))
            start=result.next
          }
          return refs
        }}>{selected.length?'所选加入对话 · '+selected.length:'筛选结果加入对话'}</AddChat>
        <label><input type="checkbox" checked={comments} onChange={e=>includeComments(e.target.checked)}/>含个人判断</label>
        <Button size="sm" disabled={busy || !selected.length || !selected.every(usableEvidence)} onClick={() => buildMatrix(selected)}>
          从所选证据建表 · {selected.length}
        </Button>
        {!!selected.length && <Button size="sm" onClick={() => select([])}>清空选择</Button>}
      </div>}
      {list?.items.map(item => <div key={item.id} style={{display:'flex',gap:6,alignItems:'center'}}>
        {workspace?.library === library && !initial &&
          <input type="checkbox" aria-label={'选择证据 ' + normalizeIndexedText(item.quote).slice(0,60)}
            checked={selected.some(e => e.id === item.id)}
            onChange={e => select(e.target.checked ? [...selected,item] : selected.filter(x => x.id !== item.id))}/>}
        <div className="zp-ev-card">
          <ResultCard item={item} open={() => change({id:item.id})}/>
          <div className="zp-ev-card-chat">
            <AddChat library={library} label={'证据 · '+item.title+' · v'+item.versionNumber} refs={[refOf(item)]}/>
          </div>
        </div>
      </div>)}
      {list?.items.length === 0 && <p>未找到证据。可从阅读器选区、回答引用、笔记或标注保存。</p>}
      <div style={{...row,marginTop:10}}>
        {offset > 0 && <Button onClick={() => page(offset - 10)}>上一页</Button>}
        {list?.next != null && <Button onClick={() => page(list.next!)}>下一页</Button>}
      </div>
    </>}
    {busy && <p>处理中…</p>}
    {entry && <>
      {view.cited && <VersionPair history={detail!.history} cited={view.cited}/>}
      <SnapshotCard value={entry}/>
      {view.cited && view.cited !== entry.versionNumber && !check && <div style={row}>
        <Button size="sm" disabled={busy} onClick={() => run(async () => back())}>保留引用版本</Button>
        {adopt && usableEvidence(entry) && entry.paperKey === adopt.paper &&
          <Button size="sm" disabled={busy} onClick={() => run(async () => {
            const latest = await researchEvidence<Detail>(library, {action:'detail',id:entry.id})
            if (latest.history[0].versionNumber !== entry.versionNumber) throw Error('证据已更新，请重新查看后再选择')
            adopt.select(entry)
          })}>选用新版并返回复核</Button>}
        <small>下方操作针对最新版本，不会自动替换引用。</small>
      </div>}
      {!check && <div style={row}>
        <AddChat library={library} label={'证据 · '+entry.title} refs={async()=>{
          await saver.current?.flush()
          return [{...refOf(entry),rev:saver.current?.version??entry.versionNumber}]
        }}/>
        <label><input type="checkbox" checked={comments} onChange={e=>includeComments(e.target.checked)}/>含个人判断</label>
        <Button size="sm" variant="primary" disabled={busy} onClick={() => locate(false)}><Icon name="locate"/>定位原文</Button>
        <Button size="sm" disabled={busy} onClick={() => locate(true)}>重新绑定</Button>
        {workspace?.library===library && usableEvidence(entry) &&
          <Button size="sm" disabled={busy} onClick={()=>void run(async()=>{
            const fresh=await researchEvidence<Detail>(library,{action:'detail',id:entry.id})
            const seed=fresh.history[0]
            if(!usableEvidence(seed))throw Error('不能使用已撤回的证据')
            buildMatrix([seed])
          })}>用此证据建表</Button>}
        <span style={{...muted,marginLeft:'auto'}}>v{entry.versionNumber} · {new Date(entry.updated).toLocaleString()}</span>
      </div>}
      {detail!.usages.length > 0 && <div style={card}>关联位置{detail!.usages.map(u => <div key={JSON.stringify(u)}>
        {workspace?.library===library && (u.kind==='card'||u.kind==='matrix'||u.matrixId) ?
          <button type="button" className="zp-ev-usage" title={paperTitle(u.label)} onClick={()=>void run(async()=>workspace.open({page:'work',id:u.matrixId??u.key,
            record:u.matrixId?u.key:undefined,evidence:entry.id,evidenceRev:u.version,row:u.row,field:u.field}))}>
            <strong>{u.matrixId?'比较记录':u.kind==='card'?'精读卡片':'证据矩阵'}{u.field && ' · '+u.subject+' · '+u.field} · 证据 v{u.version}</strong>
            <span className="zp-ev-line">{paperTitle(u.label)}</span>
          </button> : u.kind+' · '+u.label+' · v'+u.version}
      </div>)}</div>}
    </>}
    {check && <>
      {check.reason && <p role="alert">{check.reason}</p>}
      {!entry && view.source?.quote && check.reason && <div style={card}>原选区 · {normalizeIndexedText(view.source.quote)}</div>}
      {entry && <strong>当前来源 · 重新绑定将保留历史版本并重置为待复核</strong>}
      {check.matches.map(s => <label key={s.token} style={{display:'block',cursor:'pointer'}}>
        <SnapshotCard value={s}/>
        {check.matches.length > 1 && <><input type="radio" checked={token===s.token} onChange={() => choose(s.token)}/>选择此位置</>}
      </label>)}
      {entry && <>
        {(entry.kind === 'abstract' || entry.kind === 'selection' || entry.kind === 'review' || (entry.kind === 'note' && (entry.before || entry.after))) && <div style={{...row,marginTop:10}}>
          <input style={{...input, flex:1}} placeholder="在来源中查找新的原文片段" value={replacement} onChange={e => {replace(e.target.value);choose('');preview({reason:'点击查找以核对新片段',matches:[]})}}/>
          <Button disabled={busy} onClick={() => locate(true)}>查找</Button>
        </div>}
        <Button disabled={busy} onClick={() => {preview(undefined);replace('');setDraft({tags:entry.tags,purpose:entry.purpose,judgment:entry.judgment,status:entry.status});typeTag('')}}>取消绑定</Button>
      </>}
    </>}
    {(entry || check?.matches.length) ? <fieldset disabled={busy} style={{border:0,padding:0,margin:'12px 0 0',minWidth:0}}>
      {entry && !check && <div className="zp-ev-actions" style={{margin:'0 0 10px'}}>
        <strong>证据复核</strong>
        <select aria-label="复核状态" style={{...input,color:ACCENT}} value={draft.status} onChange={e => edit({...draft,status:e.target.value as Status})}>
          {Object.entries(states).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
        </select>
      </div>}
      <div style={{marginBottom:10}}>
        <label htmlFor={tagId}>证据标签</label>
        <div style={{...row,marginBlock:5}}>
          {draft.tags.map(name => <Button key={name} size="sm" aria-label={`移除标签 ${name}`}
            title={name} style={{background:colors.selected,color:ACCENT,maxWidth:'100%'}}
            onClick={() => edit({...draft,tags:draft.tags.filter(t => t !== name)})}><span className="zp-ev-line">{name}</span> ×</Button>)}
          <input id={tagId} style={{...input,flex:'1 1 160px'}} maxLength={200}
            placeholder="输入标签后按回车" value={pending}
            onChange={e => typeTag(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault();addTag(pending) }
            }}/>
          <Button size="sm" disabled={!pending.trim()} onClick={() => addTag(pending)}>添加</Button>
        </div>
        <div style={row}>
          {catalog.filter(t => !draft.tags.includes(t.name) && t.name.toLowerCase().includes(pending.trim().toLowerCase()))
            .slice(0,8).map(t => <Button size="sm" key={t.name} title={t.name} style={{maxWidth:'100%'}}
              onClick={() => addTag(t.name)}><span className="zp-ev-line">{t.name} · {t.count}</span></Button>)}
        </div>
      </div>
      {(['purpose','judgment'] as const).map((f,i) => <label key={f} style={{display:'block',marginBottom:8}}>
        {['用途','个人判断'][i]}
        <textarea rows={i===1?3:1} maxLength={[2000,8000][i]} style={wide} value={draft[f]} onChange={e => edit({...draft,[f]:e.target.value}, 800)} onBlur={() => void flush()}/>
      </label>)}
      <div className="zp-ev-actions" style={{justifyContent:'flex-end'}}>
        {check && <Button variant="primary" disabled={!tagsReady || !token} onClick={save}>{entry ? '确认重新绑定' : '保存证据'}</Button>}
        {entry && !check && <>
          <Button size="sm" onClick={() => run(async () => {await call('edit',{archived:!entry.archived});initial ? close() : change({},entry.archived?'已恢复':'已归档')})}>{entry.archived?'恢复':'归档'}</Button>
          <Button size="sm" className="zp-ev-danger" disabled={!!detail!.usages.length} onClick={() => setConfirmDelete(true)}>删除</Button>
          {confirmDelete && <div style={{...row, width:'100%'}} role="group" aria-label="删除确认">
            <span>永久删除这条证据和全部历史版本？</span>
            <Button onClick={() => setConfirmDelete(false)}>取消</Button>
            <Button style={{color:'#d9534f'}} onClick={() => run(async () => {
              await call('remove')
              if (initial) close()
              else change({}, '已删除')
            })}>确认删除</Button>
          </div>}
        </>}
      </div>
    </fieldset> : null}
    {detail && <details style={{...card,padding:'6px 12px'}}><summary>查看历史（{detail.history.length}）</summary>
      <div style={muted}>证据 ID · {entry?.id}</div>
      {detail.history.map(s => <div key={s.versionNumber} style={{borderTop:'1px solid '+colors.divider,marginTop:10}}>
        <SnapshotCard value={s}/>
        v{s.versionNumber} · {new Date(s.updated).toLocaleString()} · {states[s.status]} · {s.tags.join(' · ') || '未添加标签'} · {s.purpose}
        <div>{s.judgment}</div>
      </div>)}
    </details>}
  </section>
}
