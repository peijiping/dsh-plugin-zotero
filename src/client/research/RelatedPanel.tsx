import { createContext, useCallback, useContext, useEffect, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

import type { ZoteroItemDetail } from '../../zotero/types'
import { normalizeIndexedText } from '../../zotero/indexedText'
import { researchWork } from '../api'
import type { EvidenceTarget } from '../evidence'
import { rememberItemTitle } from '../itemTitles'
import { rememberItemLibrary } from '../library'
import type { Translate } from '../locales'
import { showToast } from '../paneStore'
import {
  ACCENT,
  PRIMARY_BUTTON_CLASS,
  PRIMARY_BUTTON_STYLE,
  SOFT_BUTTON_CLASS,
  SOFT_BUTTON_STYLE,
  SOFT_BUTTON_ACTIVE_STYLE,
  TREE_GREEN,
  TREE_ORANGE,
  TREE_RED,
  UI_COLORS,
} from '../styles'
import { OPEN_SAVED } from './EvidencePanel'
import { KnowledgeChat } from './KnowledgeChat'
import { showRetrieval } from './retrieval'

export type RelationKind = 'claim' | 'method' | 'dataset' | 'notes'

type RelatedSnippetView = {
  citationId: string
  kind: string
  key: string
  attachment?: string
  attachmentTitle?: string
  pageLabel?: string
  date?: string
  quote: string
  url: string
}

type RelatedCandidateView = {
  paperKey: string
  title: string
  standalone?: boolean
  score: number
  firstUrl: string
  role?: string
  roleSummary?: string
  snippets: RelatedSnippetView[]
}

type RelatedSearchResponse = {
  runId: string
  relation: RelationKind
  anchor: { key: string; title: string; abstract?: string; claim?: string }
  range: string
  scanned: number
  totalPapers: number
  maxJudgePapers: number
  maxCharsPerPaper: number
  expandedByAi?: boolean
  rolesAnnotated?: boolean
  fromCache?: boolean
  lastResultSetId?: string
  cachedAt?: number
  candidates: RelatedCandidateView[]
}

type DatasetFieldsView = {
  source?: string
  sampleSize?: string
  period?: string
}

type RelateRowView = {
  paper: { key: string; title: string }
  bucket: string
  reason?: string
  warnings?: string[]
  dataset?: DatasetFieldsView
  overlap?: 'likely_overlap' | 'not_overlap' | 'insufficient'
  comparison?: { population?: string; sampleSize?: string; detail?: string; result?: string }
  anchorComparison?: { population?: string; sampleSize?: string; detail?: string; result?: string }
  evidence?: { quote: string; before?: string; after?: string; kind: string; pageLabel?: string }
  url?: string
}

type RelateJobView = {
  task: string
  state: string
  provider: string
  model: string
  total: number
  done: number
  counts: Record<string, number>
  resultSetId?: string
  maxInputCharsPerPaper: number
  anchorDataset?: DatasetFieldsView
}

type RelateRowsResponse = RelateJobView & {
  items: RelateRowView[]
}

type CompareItem = {
  title: string
  paperKey: string
  bucket?: string
  reason?: string
  quote: string
  before?: string
  after?: string
  url?: string
  kind?: string
  comparison?: { population?: string; sampleSize?: string; detail?: string; result?: string }
  anchorComparison?: { population?: string; sampleSize?: string; detail?: string; result?: string }
  dataset?: DatasetFieldsView
  overlap?: 'likely_overlap' | 'not_overlap' | 'insufficient'
}

const RelatedReaderCtx = createContext<{ findRelated(text: string): void } | null>(null)

export function RelatedReaderProvider({
  onFindRelated,
  children,
}: {
  onFindRelated(text: string): void
  children: ReactNode
}): ReactElement {
  return <RelatedReaderCtx.Provider value={{ findRelated: onFindRelated }}>{children}</RelatedReaderCtx.Provider>
}

export function useRelatedReader() {
  return useContext(RelatedReaderCtx)
}

const RELATION_TABS: { id: RelationKind; label: string }[] = [
  { id: 'claim', label: '结论支持/分歧' },
  { id: 'method', label: '相同方法' },
  { id: 'dataset', label: '同一数据集' },
  { id: 'notes', label: '我的笔记' },
]

const BUCKET_META: { id: string; label: string; color?: string }[] = [
  { id: 'support', label: '支持该结论', color: TREE_GREEN },
  { id: 'contradict', label: '存在分歧', color: TREE_RED },
  { id: 'same', label: '相同方法或数据', color: ACCENT },
  { id: 'unclear', label: '无法判断' },
  { id: 'missing', label: '缺少材料' },
]

const OVERLAP_LABELS: Record<string, { text: string; color: string }> = {
  likely_overlap: { text: '疑似重叠', color: TREE_ORANGE },
  not_overlap: { text: '不重叠', color: UI_COLORS.muted },
  insufficient: { text: '信息不全', color: UI_COLORS.muted },
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function openTargetUrl(
  url: string,
  session: string,
  library: string,
  onOpenItem?: (key: string, title: string) => void,
  fallback?: { key: string; title: string },
  sourceKind?: string,
) {
  if (fallback?.title) rememberItemTitle(fallback.key, fallback.title)
  const openDirectly = fallback && onOpenItem
    ? () => {
        rememberItemLibrary(fallback.key, library)
        onOpenItem(fallback.key, fallback.title)
        return true
      }
    : undefined
  // 摘要/标题命中无需正文定位，直接打开文献 tab（不弹前置摘要框，也不必多余走一次 retrieval-open）。
  if ((sourceKind === 'abstract' || sourceKind === 'title') && openDirectly) {
    openDirectly()
    return
  }
  if (url) {
    try {
      const params = new URL(url).searchParams
      void showRetrieval(
        params,
        session,
        () => true,
        (target: EvidenceTarget) => {
          document.dispatchEvent(new CustomEvent(OPEN_SAVED, { detail: target }))
        },
        { directOpen: true, onFallback: openDirectly },
      )
      return
    } catch {
      // fall through
    }
  }
  openDirectly?.()
}

function SideBySideCompareDialog({
  anchorTitle,
  anchorText,
  anchorIsClaim,
  anchorDataset,
  item,
  onClose,
  onOpen,
}: {
  anchorTitle: string
  anchorText: string
  anchorIsClaim: boolean
  anchorDataset?: DatasetFieldsView
  item: CompareItem
  onClose(): void
  onOpen(): void
}): ReactElement {
  const bucketLabel = BUCKET_META.find((b) => b.id === item.bucket)?.label
  const isNarrowQuote = item.quote.length <= 420 && item.quote.split('\n').length <= 6
  const rows: { label: string; left: string; right: string }[] = []
  if (item.dataset) {
    rows.push(
      { label: '数据来源', left: anchorDataset?.source || '未说明', right: item.dataset.source || '未说明' },
      { label: '样本量', left: anchorDataset?.sampleSize || '未说明', right: item.dataset.sampleSize || '未说明' },
      { label: '采集时间', left: anchorDataset?.period || '未说明', right: item.dataset.period || '未说明' },
    )
    if (item.overlap) {
      rows.push({ label: '重叠比对', left: '锚点论文', right: OVERLAP_LABELS[item.overlap]?.text ?? item.overlap })
    }
  } else if (item.comparison || item.anchorComparison) {
    const a = item.anchorComparison
    const c = item.comparison
    if (a?.population || c?.population) rows.push({ label: '研究对象', left: a?.population || '见当前论文', right: c?.population || '未说明' })
    if (a?.sampleSize || c?.sampleSize) rows.push({ label: '样本量', left: a?.sampleSize || '见当前论文', right: c?.sampleSize || '未说明' })
    if (a?.detail || c?.detail) rows.push({ label: '条件差异', left: a?.detail || '见当前论文', right: c?.detail || '未说明' })
    if (a?.result || c?.result) rows.push({ label: '研究结果', left: a?.result || anchorText.slice(0, 80) || '见当前论文', right: c?.result || '未说明' })
  }

  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  // 对比窗挂在 body portal 上，按 Esc 应在 capture 阶段优先拦截，
  // 避免连带触发底层文献详情浮层的 Esc 关闭。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onCloseRef.current()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [])

  return createPortal(
    <div
      style={backdropStyle}
      onClick={(e) => {
        e.stopPropagation()
        onClose()
      }}
      role="dialog"
      aria-modal="true"
      aria-label="并排对比"
    >
      <div style={modalStyle} onClick={(e) => e.stopPropagation()}>
        <div style={modalHeaderStyle}>
          <strong style={{ fontSize: 13 }}>
            并排对比 · {anchorTitle.slice(0, 36)} vs {item.title.slice(0, 36)}
          </strong>
          <button
            type="button"
            className={SOFT_BUTTON_CLASS}
            style={{ ...SOFT_BUTTON_STYLE, padding: '3px 10px', fontSize: 12 }}
            onClick={(e) => {
              e.stopPropagation()
              onClose()
            }}
          >
            关闭
          </button>
        </div>

        <div style={modalBodyStyle}>
          <div style={compareGridStyle}>
            <div style={compareCardStyle}>
              <div style={compareCardHeaderStyle}>
                <strong style={{ fontSize: 12 }}>当前论文</strong>
                <span style={{ color: UI_COLORS.muted, fontSize: 11.5 }}>{anchorIsClaim ? '已选结论' : anchorText ? '摘要' : '锚点'}</span>
              </div>
              <div style={{ fontSize: 12, fontWeight: 500, marginBottom: 6 }}>{anchorTitle}</div>
              <div style={quoteBoxStyle}>
                {anchorIsClaim ? (
                  <mark style={markStyle}>{anchorText}</mark>
                ) : anchorText ? (
                  <span>{anchorText}</span>
                ) : (
                  <span style={{ color: UI_COLORS.muted }}>（未选中具体结论，按题名与摘要关联）</span>
                )}
              </div>
            </div>

            <div style={compareCardStyle}>
              <div style={compareCardHeaderStyle}>
                <strong style={{ fontSize: 12 }}>
                  关联论文{bucketLabel ? ` · ${bucketLabel}` : ''}
                </strong>
                <button type="button" style={linkBtnStyle} onClick={onOpen}>
                  在侧栏打开并高亮 →
                </button>
              </div>
              <div style={{ fontSize: 12, fontWeight: 500, marginBottom: 6 }}>{item.title}</div>
              {item.reason && <div style={{ fontSize: 12, color: UI_COLORS.muted, marginBottom: 6 }}>{item.reason}</div>}
              {!isNarrowQuote && (
                <div style={{ fontSize: 11, color: UI_COLORS.muted, marginBottom: 4 }}>
                  未定位到单句，以下为命中段落
                </div>
              )}
              <div style={quoteBoxStyle}>
                {item.before && <span style={{ color: UI_COLORS.muted }}>{normalizeIndexedText(item.before)}</span>}
                {isNarrowQuote ? <mark style={markStyle}>{normalizeIndexedText(item.quote)}</mark> : <span>{normalizeIndexedText(item.quote)}</span>}
                {item.after && <span style={{ color: UI_COLORS.muted }}>{normalizeIndexedText(item.after)}</span>}
              </div>
            </div>
          </div>

          {rows.length > 0 && (
            <table style={tableStyle}>
              <thead>
                <tr style={{ background: UI_COLORS.subtle }}>
                  <th style={thStyle}>对比内容</th>
                  <th style={thStyle}>当前论文</th>
                  <th style={thStyle}>关联论文</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.label}>
                    <td style={{ ...tdStyle, color: UI_COLORS.muted, width: 96 }}>{r.label}</td>
                    <td style={tdStyle}>{r.left}</td>
                    <td style={tdStyle}>{r.right}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <div style={{ fontSize: 11.5, color: UI_COLORS.muted }}>
            说明：模型判断待人工复核，仅原句经过文本核对；正文命中无页码，点击打开按原句定位高亮。
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}

export function RelatedTab({
  t: _t,
  detail,
  library,
  active,
  claim,
  onClearClaim,
  onOpenItem,
}: {
  t: Translate
  detail: ZoteroItemDetail
  library: string
  active: boolean
  claim?: string
  onClearClaim(): void
  onOpenItem?(key: string, title: string): void
}): ReactElement {
  const chat = useContext(KnowledgeChat)
  const session = chat?.session || 'reader'
  // 子附件视图与父文献共享同一个关联锚点、缓存和后台判定任务。
  const anchorKey = detail.noteSource?.key ?? detail.key
  const anchorTitle = detail.noteSource?.title || detail.title

  const [relation, setRelation] = useState<RelationKind>('claim')
  const [keyword, setKeyword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [recall, setRecall] = useState<RelatedSearchResponse | null>(null)

  const [pendingPlan, setPendingPlan] = useState<RelateJobView | null>(null)
  const [planning, setPlanning] = useState(false)
  const [job, setJob] = useState<RelateJobView | null>(null)
  const [rows, setRows] = useState<RelateRowView[]>([])
  const [anchorDataset, setAnchorDataset] = useState<DatasetFieldsView | undefined>(undefined)
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({ unclear: true, missing: true })
  const [comparing, setComparing] = useState<CompareItem | null>(null)
  const [runningKeys, setRunningKeys] = useState<string[]>([])

  const reqSeq = useRef(0)
  const activeJobsRef = useRef<Map<string, RelateJobView>>(new Map())
  const pollTimersRef = useRef<Map<string, number>>(new Map())
  const currentJobKeyRef = useRef(`${anchorKey}:${relation}`)
  currentJobKeyRef.current = `${anchorKey}:${relation}`
  const loadedRecallKeyRef = useRef<string | null>(null)

  const syncRunningKeys = useCallback(() => {
    setRunningKeys([...activeJobsRef.current.keys()])
  }, [])

  const clearPollFor = useCallback((jobKey: string) => {
    const timer = pollTimersRef.current.get(jobKey)
    if (timer !== undefined) {
      window.clearTimeout(timer)
      pollTimersRef.current.delete(jobKey)
    }
  }, [])

  const clearAllPolls = useCallback(() => {
    for (const timer of pollTimersRef.current.values()) {
      window.clearTimeout(timer)
    }
    pollTimersRef.current.clear()
  }, [])

  useEffect(() => () => clearAllPolls(), [clearAllPolls])

  const loadResultRows = useCallback(
    async (resultSetId: string) => {
      const data = await researchWork<RelateRowsResponse>(library, {
        action: 'related-rows',
        session,
        payload: { resultSetId, limit: 50, offset: 0 },
      })
      setRows(data.items ?? [])
      setAnchorDataset(data.anchorDataset)
      return data
    },
    [library, session],
  )

  const runRecall = useCallback(
    async (rel: RelationKind, kw: string, activeClaim?: string, refresh = false) => {
      const seq = ++reqSeq.current
      const jobKey = `${anchorKey}:${rel}`
      const runningJob = activeJobsRef.current.get(jobKey)
      loadedRecallKeyRef.current = `${anchorKey}:${rel}:${activeClaim ?? ''}`
      setLoading(true)
      setError(null)
      setPendingPlan(null)
      setJob(runningJob ?? null)
      setRows([])
      setAnchorDataset(undefined)
      try {
        const trimmed = kw.trim()
        const payload: Record<string, unknown> = {
          paperKey: anchorKey,
          relation: rel,
          useCache: !refresh,
          refresh,
          expand: true,
          annotate: rel === 'method',
        }
        if (activeClaim && rel === 'claim') payload.claim = activeClaim
        if (trimmed) {
          payload.question = trimmed
          payload.termGroups = [trimmed.split(/[\s,，;；]+/).filter(Boolean)]
        }
        const res = await researchWork<RelatedSearchResponse>(library, {
          action: 'related-search',
          session,
          payload,
        })
        if (seq !== reqSeq.current) return
        setRecall(res)
        // 若该标签当前有后台判定任务在跑，保持其进度显示，不被旧缓存结果覆盖。
        const activeNow = activeJobsRef.current.get(jobKey)
        if (activeNow) {
          setJob(activeNow)
        } else if (res.lastResultSetId && !refresh) {
          const restored = await loadResultRows(res.lastResultSetId)
          if (seq === reqSeq.current && !activeJobsRef.current.get(jobKey)) setJob(restored)
        }
      } catch (e) {
        if (seq !== reqSeq.current) return
        setError(errorMessage(e))
        setRecall(null)
      } finally {
        if (seq === reqSeq.current) setLoading(false)
      }
    },
    [anchorKey, library, session, loadResultRows],
  )

  useEffect(() => {
    if (!active) return
    const nextKey = `${anchorKey}:${relation}:${claim ?? ''}`
    // 从「详情/笔记/精读」等顶层标签切回「关联」时，不打断已加载内容与判定进度。
    if (loadedRecallKeyRef.current === nextKey) return
    void runRecall(relation, keyword, claim, false)
  }, [active, anchorKey, relation, claim]) // eslint-disable-line react-hooks/exhaustive-deps

  const pollJob = useCallback(
    async (task: string, jobKey: string) => {
      try {
        const st = await researchWork<RelateJobView>(library, {
          action: 'related-task',
          session,
          payload: { task, command: 'status' },
        })
        if (st.state === 'running') {
          activeJobsRef.current.set(jobKey, st)
          syncRunningKeys()
          if (currentJobKeyRef.current === jobKey) setJob(st)
          const timer = window.setTimeout(() => void pollJob(task, jobKey), 800)
          pollTimersRef.current.set(jobKey, timer)
          return
        }
        clearPollFor(jobKey)
        activeJobsRef.current.delete(jobKey)
        syncRunningKeys()
        if (currentJobKeyRef.current === jobKey) {
          setJob(st)
          if (st.resultSetId) await loadResultRows(st.resultSetId)
        } else if (st.state === 'completed' || st.resultSetId) {
          showToast(`后台关联判定已完成（${st.done} / ${st.total}），切回对应标签可查看结果`)
        }
      } catch (e) {
        clearPollFor(jobKey)
        activeJobsRef.current.delete(jobKey)
        syncRunningKeys()
        showToast(errorMessage(e))
      }
    },
    [library, session, loadResultRows, clearPollFor, syncRunningKeys],
  )

  async function requestPlan() {
    if (!recall) return
    setPlanning(true)
    try {
      const plan = await researchWork<RelateJobView>(library, {
        action: 'related-plan',
        session,
        payload: { runId: recall.runId },
      })
      setPendingPlan(plan)
    } catch (e) {
      showToast(errorMessage(e))
    } finally {
      setPlanning(false)
    }
  }

  async function confirmRun() {
    if (!pendingPlan) return
    const task = pendingPlan.task
    const jobKey = `${anchorKey}:${relation}`
    setPendingPlan(null)
    try {
      const st = await researchWork<RelateJobView>(library, {
        action: 'related-run',
        session,
        payload: { task },
      })
      if (st.state === 'running') {
        clearPollFor(jobKey)
        activeJobsRef.current.set(jobKey, st)
        syncRunningKeys()
        if (currentJobKeyRef.current === jobKey) setJob(st)
        const timer = window.setTimeout(() => void pollJob(task, jobKey), 800)
        pollTimersRef.current.set(jobKey, timer)
      } else {
        if (currentJobKeyRef.current === jobKey) {
          setJob(st)
          if (st.resultSetId) await loadResultRows(st.resultSetId)
        }
      }
    } catch (e) {
      showToast(errorMessage(e))
    }
  }

  async function cancelJob() {
    if (!job) return
    const jobKey = `${anchorKey}:${relation}`
    clearPollFor(jobKey)
    activeJobsRef.current.delete(jobKey)
    syncRunningKeys()
    try {
      const st = await researchWork<RelateJobView>(library, {
        action: 'related-task',
        session,
        payload: { task: job.task, command: 'cancel' },
      })
      if (currentJobKeyRef.current === jobKey) {
        setJob(st)
        if (st.resultSetId) await loadResultRows(st.resultSetId)
      }
    } catch (e) {
      showToast(errorMessage(e))
    }
  }

  const overlapCount = rows.filter((r) => r.overlap === 'likely_overlap').length
  const anchorText = claim || detail.abstract || recall?.anchor.abstract || ''

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, fontSize: 12 }}>
      {/* 锚点与维度切换 */}
      <div style={boxStyle}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, marginBottom: 6 }}>
          <strong style={{ fontSize: 12 }}>关联锚点</strong>
          <span style={{ color: UI_COLORS.muted, fontSize: 11 }}>仅 Zotero 文库 · 已排除本文</span>
        </div>

        <div style={anchorBoxStyle}>
          {claim ? (
            <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 6 }}>
              <span>已选结论：{claim.slice(0, 140)}{claim.length > 140 ? '…' : ''}</span>
              <button type="button" style={linkBtnStyle} onClick={onClearClaim}>清除</button>
            </div>
          ) : (
            <span>当前论文：{anchorTitle}</span>
          )}
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 8 }}>
          {RELATION_TABS.map((tab) => {
            const selected = relation === tab.id
            const tabRunning = runningKeys.includes(`${anchorKey}:${tab.id}`)
            return (
              <button
                key={tab.id}
                type="button"
                className={SOFT_BUTTON_CLASS}
                style={{
                  ...(selected ? SOFT_BUTTON_ACTIVE_STYLE : SOFT_BUTTON_STYLE),
                  padding: '2px 8px',
                  fontSize: 11.5,
                }}
                onClick={() => setRelation(tab.id)}
              >
                {tab.label}{tabRunning ? ' · 判定中' : ''}
              </button>
            )
          })}
        </div>

        <div style={{ display: 'flex', gap: 4, marginTop: 8 }}>
          <input
            type="text"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void runRecall(relation, keyword, claim) }}
            placeholder={relation === 'method' ? '输入方法名，如 LoRA' : relation === 'dataset' ? '输入数据集/医院名' : '可选：补充检索词'}
            style={inputStyle}
          />
          <button
            type="button"
            className={SOFT_BUTTON_CLASS}
            style={{ ...SOFT_BUTTON_STYLE, padding: '3px 8px', fontSize: 11.5, flexShrink: 0 }}
            disabled={loading}
            onClick={() => void runRecall(relation, keyword, claim, true)}
            title="忽略本地缓存，重新扩展关键词并检索关联文献"
          >
            {loading ? '关联中…' : '重新关联'}
          </button>
        </div>
      </div>

      {/* 状态栏 */}
      {error && (
        <div style={{ ...boxStyle, borderColor: TREE_RED, color: TREE_RED }}>
          {error}
        </div>
      )}

      {recall && !loading && (
        <div style={{ ...boxStyle, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, padding: '6px 9px', flexWrap: 'wrap' }}>
          <span style={{ color: UI_COLORS.muted }}>
            扫描 {recall.scanned} 篇，候选 <strong style={{ color: UI_COLORS.text }}>{recall.totalPapers}</strong> 篇
            {recall.fromCache ? ' · 已读缓存' : ''}
            {recall.expandedByAi ? ' · AI 扩词' : ''}
            {recall.rolesAnnotated ? ' · AI 导读' : ''}
          </span>
          <span style={{ color: job ? ACCENT : TREE_GREEN, fontSize: 11, fontWeight: 500 }}>
            {job ? (job.state === 'running' ? '判定中' : '已判定') : recall.expandedByAi || recall.rolesAnnotated ? '已增强' : '本地关键词'}
          </span>
        </div>
      )}

      {/* 触发第二层按钮（仅 claim / dataset） */}
      {recall && recall.totalPapers > 0 && (relation === 'claim' || relation === 'dataset') && !job && (
        <div style={boxStyle}>
          <button
            type="button"
            className={PRIMARY_BUTTON_CLASS}
            style={{ ...PRIMARY_BUTTON_STYLE, width: '100%', padding: '6px 10px', fontSize: 12 }}
            disabled={planning}
            onClick={() => void requestPlan()}
          >
            {planning
              ? '准备计划…'
              : relation === 'dataset'
                ? `抽取并比对数据集重叠（${recall.totalPapers} 篇，需审批）`
                : `判断支持 / 分歧（${recall.totalPapers} 篇，需审批）`}
          </button>
          <div style={{ color: UI_COLORS.muted, fontSize: 11, marginTop: 5 }}>
            仅发送第一层命中片段（每篇至多 {recall.maxCharsPerPaper} 字），不发送全文。
          </div>
        </div>
      )}

      {/* 审批确认框 */}
      {pendingPlan && (
        <div style={{ ...boxStyle, borderColor: ACCENT }}>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>审批确认 · 关联关系判定</div>
          <div style={{ color: UI_COLORS.muted, lineHeight: 1.6, marginBottom: 8 }}>
            <div>候选篇数：{pendingPlan.total} 篇（至多 20 篇）</div>
            <div>模型：{pendingPlan.provider} / {pendingPlan.model}</div>
            <div>字数上限：每篇至多 {pendingPlan.maxInputCharsPerPaper} 字（仅命中片段，不发全文）</div>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
            <button
              type="button"
              className={SOFT_BUTTON_CLASS}
              style={{ ...SOFT_BUTTON_STYLE, padding: '4px 10px', fontSize: 12 }}
              onClick={() => setPendingPlan(null)}
            >
              拒绝
            </button>
            <button
              type="button"
              className={PRIMARY_BUTTON_CLASS}
              style={{ ...PRIMARY_BUTTON_STYLE, padding: '4px 10px', fontSize: 12 }}
              onClick={() => void confirmRun()}
            >
              允许一次
            </button>
          </div>
        </div>
      )}

      {/* 运行中进度 */}
      {job && job.state === 'running' && (
        <div style={boxStyle}>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
            <span>正在逐篇判定…</span>
            <span>{job.done} / {job.total}</span>
          </div>
          <div style={{ height: 6, borderRadius: 3, background: UI_COLORS.divider, overflow: 'hidden', marginBottom: 6 }}>
            <div style={{ height: '100%', width: `${job.total ? Math.round((job.done / job.total) * 100) : 0}%`, background: ACCENT }} />
          </div>
          <div style={{ fontSize: 11, color: UI_COLORS.muted, marginBottom: 8 }}>
            切换标签不影响后台判定，可随时切回查看进度。
          </div>
          <button
            type="button"
            className={SOFT_BUTTON_CLASS}
            style={{ ...SOFT_BUTTON_STYLE, padding: '2px 8px', fontSize: 11.5, color: TREE_RED }}
            onClick={() => void cancelJob()}
          >
            取消任务
          </button>
        </div>
      )}

      {/* 第二层结果：dataset 重叠表 */}
      {job && job.state !== 'running' && relation === 'dataset' && rows.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {overlapCount > 0 && (
            <div style={{ ...boxStyle, borderColor: TREE_ORANGE, color: TREE_ORANGE }}>
              ⚠ 发现 {overlapCount} 篇疑似样本重叠（来源、样本量、采集时间一致，由插件按字段比对）
            </div>
          )}
          <table style={tableStyle}>
            <thead>
              <tr style={{ background: UI_COLORS.subtle }}>
                <th style={thStyle}>论文</th>
                <th style={thStyle}>来源 / 样本 / 时间</th>
                <th style={thStyle}>重叠</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const badge = OVERLAP_LABELS[r.overlap ?? 'insufficient']
                return (
                  <tr key={r.paper.key}>
                    <td style={tdStyle}>
                      <div style={{ fontWeight: 500 }}>{r.paper.title}</div>
                      <div style={{ display: 'flex', gap: 6, marginTop: 2 }}>
                        <button
                          type="button"
                          style={linkBtnStyle}
                          onClick={() =>
                            setComparing({
                              title: r.paper.title,
                              paperKey: r.paper.key,
                              bucket: r.bucket,
                              reason: r.reason,
                              quote: r.evidence?.quote ?? '',
                              before: r.evidence?.before,
                              after: r.evidence?.after,
                              url: r.url,
                              kind: r.evidence?.kind,
                              dataset: r.dataset,
                              overlap: r.overlap,
                            })
                          }
                        >
                          对比
                        </button>
                        <button
                          type="button"
                          style={linkBtnStyle}
                          onClick={() => openTargetUrl(r.url ?? '', session, library, onOpenItem, r.paper, r.evidence?.kind)}
                        >
                          打开
                        </button>
                      </div>
                    </td>
                    <td style={tdStyle}>
                      {[r.dataset?.source || '未说明', r.dataset?.sampleSize || '未说明', r.dataset?.period || '未说明'].join(' · ')}
                    </td>
                    <td style={{ ...tdStyle, color: badge.color, whiteSpace: 'nowrap' }}>{badge.text}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* 第二层结果：claim 分组折叠 */}
      {job && job.state !== 'running' && relation !== 'dataset' && rows.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ fontSize: 11, color: TREE_ORANGE }}>
            模型判断，待人工复核。仅原句经过文本核对。
          </div>
          {BUCKET_META.map((meta) => {
            const group = rows.filter((r) => r.bucket === meta.id)
            if (!group.length) return null
            const isCollapsed = !!collapsed[meta.id]
            return (
              <div key={meta.id} style={groupBoxStyle}>
                <button
                  type="button"
                  style={groupHeaderStyle}
                  onClick={() => setCollapsed((prev) => ({ ...prev, [meta.id]: !prev[meta.id] }))}
                >
                  <span style={{ color: meta.color ?? UI_COLORS.text, fontWeight: 500 }}>{meta.label}</span>
                  <span style={{ color: UI_COLORS.muted }}>{group.length} {isCollapsed ? '▸' : '▾'}</span>
                </button>
                {!isCollapsed && (
                  <div style={{ padding: '6px 8px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {group.map((r) => (
                      <div key={r.paper.key} style={itemRowStyle}>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontWeight: 500 }}>{r.paper.title}</div>
                          {r.reason && <div style={{ color: UI_COLORS.muted, marginTop: 2 }}>{r.reason}</div>}
                        </div>
                        <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                          <button
                            type="button"
                            style={linkBtnStyle}
                            onClick={() =>
                              setComparing({
                                title: r.paper.title,
                                paperKey: r.paper.key,
                                bucket: r.bucket,
                                reason: r.reason,
                                quote: r.evidence?.quote ?? '',
                                before: r.evidence?.before,
                                after: r.evidence?.after,
                                url: r.url,
                                kind: r.evidence?.kind,
                                comparison: r.comparison,
                                anchorComparison: r.anchorComparison,
                              })
                            }
                          >
                            对比
                          </button>
                          <button
                            type="button"
                            style={linkBtnStyle}
                            onClick={() => openTargetUrl(r.url ?? '', session, library, onOpenItem, r.paper, r.evidence?.kind)}
                          >
                            打开
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {/* 第一层本地召回候选列表（未判定时，或 method / notes 场景） */}
      {recall && !loading && !job && (
        recall.candidates.length === 0 ? (
          <div style={{ color: UI_COLORS.muted, padding: '8px 2px' }}>
            文库内未找到相关候选（已排除当前论文）。可尝试更换或补充中英文关键词后点击「召回」。
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {recall.candidates.map((cand) => {
              const first = cand.snippets[0]
              return (
                <div key={cand.paperKey} style={boxStyle}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 6 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', flex: 1, minWidth: 0 }}>
                      <strong style={{ fontSize: 12, wordBreak: 'break-word' }}>{cand.title || cand.paperKey}</strong>
                      {cand.role && (
                        <span style={{ fontSize: 10.5, padding: '1px 5px', borderRadius: 4, background: UI_COLORS.selected, color: ACCENT, whiteSpace: 'nowrap' }}>
                          {cand.role}
                        </span>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                      {first && (
                        <button
                          type="button"
                          style={linkBtnStyle}
                          onClick={() =>
                            setComparing({
                              title: cand.title || cand.paperKey,
                              paperKey: cand.paperKey,
                              quote: first.quote,
                              url: first.url,
                              kind: first.kind,
                            })
                          }
                        >
                          对比
                        </button>
                      )}
                      <button
                        type="button"
                        style={linkBtnStyle}
                        onClick={() =>
                          openTargetUrl(
                            cand.firstUrl,
                            session,
                            library,
                            onOpenItem,
                            { key: cand.paperKey, title: cand.title },
                            first?.kind,
                          )
                        }
                      >
                        打开
                      </button>
                    </div>
                  </div>
                  {cand.roleSummary && (
                    <div style={{ fontSize: 11.5, color: UI_COLORS.text, marginTop: 4 }}>
                      {cand.roleSummary}
                    </div>
                  )}
                  {first && (
                    <div style={{ color: UI_COLORS.muted, marginTop: 4, lineHeight: 1.5 }}>
                      {first.date ? `[${first.date.slice(0, 10)}] ` : ''}
                      {first.pageLabel ? `[第 ${first.pageLabel} 页] ` : ''}
                      {first.attachmentTitle ? `[${first.attachmentTitle}] ` : ''}
                      {normalizeIndexedText(first.quote).slice(0, 160)}{first.quote.length > 160 ? '…' : ''}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )
      )}

      {comparing && (
        <SideBySideCompareDialog
          anchorTitle={anchorTitle}
          anchorText={anchorText}
          anchorIsClaim={Boolean(claim)}
          anchorDataset={anchorDataset}
          item={comparing}
          onClose={() => setComparing(null)}
          onOpen={() => {
            const target = comparing
            setComparing(null)
            openTargetUrl(target.url ?? '', session, library, onOpenItem, { key: target.paperKey, title: target.title }, target.kind)
          }}
        />
      )}
    </div>
  )
}

const boxStyle: CSSProperties = {
  border: `1px solid ${UI_COLORS.border}`,
  borderRadius: 8,
  padding: 9,
  background: UI_COLORS.subtle,
}

const anchorBoxStyle: CSSProperties = {
  border: `1px solid ${UI_COLORS.border}`,
  borderRadius: 6,
  padding: '5px 8px',
  background: UI_COLORS.surface,
  lineHeight: 1.5,
  wordBreak: 'break-word',
}

const inputStyle: CSSProperties = {
  flex: 1,
  minWidth: 0,
  border: `1px solid ${UI_COLORS.border}`,
  borderRadius: 6,
  padding: '3px 7px',
  background: UI_COLORS.surface,
  color: UI_COLORS.text,
  fontSize: 12,
}

const groupBoxStyle: CSSProperties = {
  border: `1px solid ${UI_COLORS.border}`,
  borderRadius: 8,
  overflow: 'hidden',
  background: UI_COLORS.surface,
}

const groupHeaderStyle: CSSProperties = {
  width: '100%',
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
  padding: '6px 9px',
  border: 'none',
  background: UI_COLORS.subtle,
  cursor: 'pointer',
  fontSize: 12,
}

const itemRowStyle: CSSProperties = {
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'flex-start',
  gap: 8,
  paddingBottom: 6,
  borderBottom: `1px solid ${UI_COLORS.divider}`,
}

const linkBtnStyle: CSSProperties = {
  border: 'none',
  background: 'transparent',
  color: ACCENT,
  cursor: 'pointer',
  padding: 0,
  fontSize: 11.5,
  whiteSpace: 'nowrap',
}

const backdropStyle: CSSProperties = {
  position: 'fixed',
  inset: 0,
  zIndex: 60,
  background: 'rgba(0,0,0,0.45)',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 16,
}

const modalStyle: CSSProperties = {
  width: 'min(860px, 94vw)',
  maxHeight: '88vh',
  overflow: 'auto',
  background: UI_COLORS.surface,
  color: UI_COLORS.text,
  border: `1px solid ${UI_COLORS.border}`,
  borderRadius: 12,
  boxShadow: UI_COLORS.shadow,
}

const modalHeaderStyle: CSSProperties = {
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
  padding: '10px 14px',
  borderBottom: `1px solid ${UI_COLORS.border}`,
  background: UI_COLORS.subtle,
}

const modalBodyStyle: CSSProperties = {
  padding: 14,
  display: 'flex',
  flexDirection: 'column',
  gap: 12,
}

const compareGridStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
  gap: 12,
}

const compareCardStyle: CSSProperties = {
  border: `1px solid ${UI_COLORS.border}`,
  borderRadius: 8,
  padding: 10,
  background: UI_COLORS.subtle,
}

const compareCardHeaderStyle: CSSProperties = {
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
  marginBottom: 6,
}

const quoteBoxStyle: CSSProperties = {
  fontSize: 12,
  lineHeight: 1.6,
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
  background: UI_COLORS.surface,
  border: `1px solid ${UI_COLORS.border}`,
  borderRadius: 6,
  padding: 8,
}

const markStyle: CSSProperties = {
  background: UI_COLORS.selected,
  color: UI_COLORS.text,
  padding: '0 2px',
  borderRadius: 2,
}

const tableStyle: CSSProperties = {
  width: '100%',
  borderCollapse: 'collapse',
  fontSize: 11.5,
  border: `1px solid ${UI_COLORS.border}`,
}

const thStyle: CSSProperties = {
  textAlign: 'left',
  padding: '5px 8px',
  borderBottom: `1px solid ${UI_COLORS.border}`,
  fontWeight: 500,
}

const tdStyle: CSSProperties = {
  padding: '5px 8px',
  borderBottom: `1px solid ${UI_COLORS.divider}`,
  verticalAlign: 'top',
}
