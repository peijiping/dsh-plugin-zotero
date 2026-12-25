/**
 * 右栏：单条条目详情（文档优先）。
 *
 * 版面只有文档本身，元数据 / 摘要 / 标注 / 笔记 / 附件收进左上角的悬浮信息按钮。
 * 具体格式交给 `viewer/registry`：PDF 走 PDF.js，其余回退到全文文本；
 * 新增 Word 等格式只需注册新的渲染器。
 *
 * 标注定位跨附件：当前展示的 PDF 与标注不属于同一份时，先切到标注所在附件，
 * 等渲染器就绪后再滚动并闪烁。
 */

import { useResearchView } from './research/KnowledgeChat'
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from 'react'

import type { ZoteroAnnotation, ZoteroFulltext, ZoteroItemDetail, ZoteroNote } from '../zotero/types'
import { fetchFulltext, fileUrl, openInZotero, snapshotUrl } from './api'
import { isLocatable, type AnnotationFilter } from './annotationRuns'
import type { EvidenceLocation, EvidenceTarget } from './evidence'
import type { AttachmentCitation } from './cite'
import { EvidenceReader, ReaderEvidence } from './research/EvidencePanel'
import { RelatedReaderProvider } from './research/RelatedPanel'
import { NoteAnnotationProvider } from './NoteAnnotationContext'
import { registerReader } from './openReaders'
import { libraryOfItem } from './library'
import { NOTE_EVIDENCE_EVENT } from './noteAnnotation'
import { InfoPanel } from './InfoPanel'
import { itemTypeLabel } from './itemType'
import type { InsertOutcome } from './inline'
import { tpl, type Translate } from './locales'
import { OutlinePanel } from './OutlinePanel'
import { showToast } from './paneStore'
import { shotWatermark } from './compose'
import { bootstrapViewState, setInfoTab } from './viewStateStore'
import { DocumentView } from './viewer/DocumentView'
import { useShotController } from './viewer/shot/controller'
import { buildShotMeta } from './viewer/shot/metadata'
import type { CaptureAdapter, CaptureFrame, ClientRect, ShotMeta } from './viewer/shot/types'
import { buildVisualAnchor, buildVisualContext, cropCleanSelectionPng } from './viewer/visual/context'
import { VisualWorkbench, type PendingVisualRequest } from './viewer/visual/VisualWorkbench'
import type { VisualMode } from '../research/visual/types'
import { pickRenderer } from './viewer/registry'
import {
  extensionOf,
  isHtml,
  isPdf,
  type DocumentOutlineItem,
  type DocumentSource,
  type ViewerHandle,
} from './viewer/types'

interface Props {
  t: Translate
  detail: ZoteroItemDetail
  evidence?: EvidenceTarget
  /** 左上角「加入对话」：普通条目插元数据，独立笔记插笔记正文（见 `useInsertion`）。 */
  onInsertItem(): void
  /** 插入全文选区摘录。 */
  onInsertExcerpt(quote: string, location?: EvidenceLocation): void
  /** 插入全文（range 表达式 + 人读范围标注由选择器产出）。 */
  onInsertFulltext(source: AttachmentCitation, scope: string): void
  /** 插入一段划词翻译（原文 + 译文）。 */
  onInsertTranslation(quote: string, translated: string, location?: EvidenceLocation): void
  /** 插一条标注的引用 chip（chip 里是原文摘要，提交时展开为完整引用文本）。 */
  onInsertAnnotation(annotation: ZoteroAnnotation): void
  /** 插一条笔记的引用 chip（提交时展开为笔记正文）。 */
  onInsertNote(note: ZoteroNote): void
  /** 面板里写成功后重取详情（静默，不打断当前阅读位置）。 */
  onChanged(): void
  /** 打开「相关」里另一条条目的 tab；缺失时相关条目只展示标题。 */
  onOpenItem?(key: string, title: string): void
  /** 阅读器工具条上的页面级刷新：重取整份详情，返回 Promise 供按钮显示进行中。 */
  onRefresh(): Promise<void>
  /** 截图插入（图片附件 + `shot:` chip）；缺失时截图按钮仍可点，插入给出明确提示。 */
  onInsertShot?(png: Blob, meta: ShotMeta): InsertOutcome
  /** 「汇总笔记与标注」：交给上层打开确认弹层（弹层要能取数、要能插 chip）。 */
  onDigest(): void
}

/** 定位重试：渲染器刚就绪时页面占位可能还没提交，最多试几次。 */
const LOCATE_RETRIES = 6
const LOCATE_RETRY_MS = 60

/**
 * 目录缓存按「当前文档」归属。
 *
 * 存 key 而不是清空：切附件 / 切条目时新渲染器要重新解析（PDF 书签、快照网页标题、
 * 笔记标题都是几十到几百毫秒），这段时间面板若拿上一条的目录顶上，就会跳错位置。
 * 归属对不上就当作「还没读到」。独立笔记没有附件，所以 key 里要带上条目自身。
 */
interface OutlineState {
  documentKey: string
  /** `null` = 还没读到；空数组 = 这份文档没有目录。 */
  items: DocumentOutlineItem[] | null
}

/**
 * 「正文读到哪一条目录」。
 *
 * 和目录本身一样按当前文档归属：切附件 / 切条目时旧下标属于上一份文档，绝不能
 * 拿去高亮新文档的同序号条目（那一条可能完全是另一节）。
 */
interface OutlineActiveState {
  documentKey: string
  /** 上报数组里的下标；`null` = 判断不了（没目录 / 文档还没就绪）。 */
  index: number | null
}

/** 目录来源说明：同一份浮层服务三类文档，给用户一句口径。 */
const OUTLINE_SOURCE_LABEL: Record<string, string> = {
  pdf: 'outline.source.pdf',
  snapshot: 'outline.source.snapshot',
  note: 'outline.source.note',
  text: 'outline.source.text',
  webpage: 'outline.source.text',
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function attachmentSource(attachment: ZoteroItemDetail['attachments'][number], library: string): DocumentSource {
  const ext = extensionOf(attachment.filename || attachment.title)
  const source: DocumentSource = {
    attachmentKey: attachment.key,
    contentType: attachment.contentType,
    ext,
    title: attachment.title,
    url: '',
  }
  // 网页快照走目录形路由（iframe 直接指过来），其余仍是原始文件流。
  source.url = isHtml(source) ? snapshotUrl(attachment.key, library) : fileUrl(attachment.key, library)
  return source
}

export function ItemDetail({ t, detail, evidence: externalEvidence, onInsertItem, onInsertExcerpt, onInsertFulltext, onInsertTranslation, onInsertAnnotation, onInsertNote, onChanged, onOpenItem, onRefresh, onInsertShot, onDigest }: Props): ReactElement {
  const [noteEvidence, setNoteEvidence] = useState<EvidenceTarget>()
  useEffect(() => { setNoteEvidence(undefined) }, [externalEvidence, detail.key])
  const evidence = noteEvidence ?? externalEvidence
  const [infoOpen, setInfoOpen] = useState(false)
  const [outlineOpen, setOutlineOpen] = useState(false)
  const [relatedClaim, setRelatedClaim] = useState<string | undefined>(undefined)
  const [outline, setOutline] = useState<OutlineState>({ documentKey: '', items: null })
  const [outlineActive, setOutlineActive] = useState<OutlineActiveState>({ documentKey: '', index: null })
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [annotationFilter, setAnnotationFilter] = useState<AnnotationFilter>({ type: 'all', color: null })
  /** 页面级刷新的进行中状态：工具条按钮在 `DocumentView`，动作来源在 `ZoteroItemPane`。 */
  const [refreshing, setRefreshing] = useState(false)
  const [stateKey, setStateKey] = useState(detail.key)
  const viewerRef = useRef<ViewerHandle | null>(null)
  /** 截图范围的唯一边界：正文容器（不含 30px 工具条与左上角悬浮按钮）。 */
  const contentRef = useRef<HTMLDivElement | null>(null)
  /**
   * 网页快照自注册的采集通道；`null` 表示当前渲染器不需要（PDF / 纯文本由
   * `shot/` 直接采）。切换附件时 `SnapshotViewer` 会重新写一遍。
   */
  const captureRef = useRef<CaptureAdapter | null>(null)
  /** 采集能力变化时重渲染一次，让「截图」按钮的禁用态跟着桥接脚本走。 */
  const [, bumpCapture] = useState(0)
  const handleCaptureChange = useCallback((): void => {
    bumpCapture((value) => value + 1)
  }, [])
  /**
   * 悬浮按钮行的宽度驱动工具条 paddingLeft；42 = 行 left(34) + 右侧留白(8)。
   * 初值与 `barStyle` 的 CSS 兜底一致（只有 `i` 与「加入对话 ▾」时的行宽），
   * ResizeObserver 量完真实宽度会立刻覆盖，避免首帧标题被按钮压住。
   */
  const [topbarPad, setTopbarPad] = useState(160)
  const handleRowWidth = useCallback((width: number): void => {
    setTopbarPad(Math.ceil(width) + 42)
  }, [])
  const [readyDocumentKey, setReadyDocumentKey] = useState('')
  const handledEvidence = useRef<EvidenceTarget>()
  const [reviewPosition, setReviewPosition] = useState<{
    target: EvidenceTarget
    status: 'excerpt' | 'page' | 'located'
    page?: number
  }>()
  const pendingLocate = useRef<string | null>(null)
  const locateTimer = useRef<number | null>(null)

  // 切条目时重置（渲染期调整态，React 认可的 props 派生写法）。
  if (stateKey !== detail.key) {
    setStateKey(detail.key)
    setSelectedKey(null)
    setAnnotationFilter({ type: 'all', color: null })
    setInfoOpen(false)
    setOutlineOpen(false)
    setRelatedClaim(undefined)
    setRefreshing(false)
    pendingLocate.current = null
  }

  useEffect(() => () => {
    if (locateTimer.current !== null) window.clearTimeout(locateTimer.current)
  }, [])

  // 浮层几何 / 区块开合存在 Host 的 `view-state.json` 里：进阅读页时补一次拉取，
  // 这样浮层打开的那一帧就是记住的摆法（首屏失败的话，下次切条目再试）。
  useEffect(() => {
    bootstrapViewState()
  }, [])

  const library = detail.library ?? evidence?.library ?? libraryOfItem(detail.key)
  const isNote = detail.itemType === 'note'
  const attachments = detail.attachments
  const attachment = attachments.find((item) => item.key === selectedKey)
    ?? attachments.find((item) => item.key === detail.key)
    ?? attachments.find((item) => item.key === detail.fulltext?.attachmentKey)
    ?? attachments.find((item) => isPdf({ contentType: item.contentType, ext: extensionOf(item.filename || item.title) }))
    ?? attachments[0]
    ?? null

  const source: DocumentSource | null = isNote
    ? null
    : attachment !== null
      ? attachmentSource(attachment, library)
      : detail.fulltext !== null
        ? {
            attachmentKey: detail.fulltext.attachmentKey,
            contentType: '',
            ext: '',
            title: detail.title,
            url: '',
          }
        : null

  const attachmentKey = source?.attachmentKey
  const researchRoot=useResearchView(library,{type:'reader',keys:[detail.noteSource?.key??detail.key],attachment:attachmentKey,title:detail.title})
  useEffect(() => registerReader({ library, key: detail.key, attachmentKey }), [library, detail.key, attachmentKey])
  const fromDetail = detail.fulltext?.attachmentKey === attachmentKey ? detail.fulltext : null
  const [index, setIndex] = useState<{
    key: string; owner: ZoteroItemDetail; data: ZoteroFulltext | null; failed: boolean
  } | null>(null)
  useEffect(() => {
    if (attachmentKey === undefined || fromDetail?.revision !== undefined) return
    const controller = new AbortController()
    fetchFulltext(attachmentKey, controller.signal, library).then((data) => {
      if (!controller.signal.aborted) setIndex({ key: attachmentKey, owner: detail, data, failed: false })
    }).catch(() => {
      if (!controller.signal.aborted) setIndex({ key: attachmentKey, owner: detail, data: null, failed: true })
    })
    return () => controller.abort()
  }, [attachmentKey, fromDetail, detail, library])
  const currentIndex = index !== null && index.key === attachmentKey && index.owner === detail ? index : null
  const fulltext = fromDetail?.revision !== undefined ? fromDetail : currentIndex?.data ?? fromDetail
  const readingDetail = useMemo(
    () => detail.fulltext === fulltext ? detail : { ...detail, fulltext },
    [detail, fulltext],
  )
  const fulltextUnavailable = fulltext?.revision !== undefined ? ''
    : currentIndex?.failed ? t('fulltext.loadFailed')
    : attachmentKey !== undefined && currentIndex === null ? t('status.loading')
    : t('fulltext.noIndex')

  /** 收起信息浮层；`InfoPanel` 内部再用 `useDismiss` 接管「点浮层外 / Esc」。 */
  const closeInfo = useCallback((): void => setInfoOpen(false), [])
  const handleFindRelated = useCallback((text: string): void => {
    const trimmed = text.trim()
    if (trimmed) setRelatedClaim(trimmed)
    setOutlineOpen(false)
    setInfoTab('related')
    setInfoOpen(true)
  }, [])

  /**
   * 页面级刷新：状态放这一层，工具条按钮与整份详情共用同一份。
   *
   * `ZoteroItemPane` 的刷新已经吞掉错误（只出 toast），这里只负责「进行中」，
   * 按钮在此期间禁用并显示「正在刷新…」，避免连点叠出一串请求。
   */
  async function handleRefresh(): Promise<void> {
    if (refreshing) return
    setRefreshing(true)
    try {
      await onRefresh()
    } finally {
      setRefreshing(false)
    }
  }

  // 独立笔记没有附件，光用 attachmentKey 会让两篇笔记共用一份缓存。
  const documentKey = `${detail.key}:${source?.attachmentKey ?? 'self'}`
  /** 归属对不上的目录一律当「还没读到」，绝不用上一条文献的书签跳页。 */
  const outlineItems = outline.documentKey === documentKey ? outline.items : null
  const handleOutlineChange = useCallback((items: DocumentOutlineItem[]): void => {
    setOutline({ documentKey, items })
  }, [documentKey])
  /** 渲染器报上来的高亮下标；越界（目录刚换、条数还是旧的）一律当作「没高亮」。 */
  const handleOutlineActiveChange = useCallback((index: number | null): void => {
    setOutlineActive({ documentKey, index })
  }, [documentKey])
  const activeOutlineIndex = outlineActive.documentKey === documentKey
    && outlineItems !== null
    && outlineActive.index !== null
    && outlineActive.index >= 0
    && outlineActive.index < outlineItems.length
    ? outlineActive.index
    : null
  const renderer = pickRenderer(source, detail)
  /** 目录按钮按渲染器能力出现：PDF / 快照 / 笔记 / 全文共用左上角那一个浮层。 */
  const outlineAvailable = renderer.capabilities.outline

  const [pendingVisual, setPendingVisual] = useState<PendingVisualRequest | null>(null)
  const lastShotMetaRef = useRef<ShotMeta | null>(null)

  const closeVisualWorkbench = useCallback((): void => {
    setPendingVisual((prev) => {
      if (prev) URL.revokeObjectURL(prev.previewUrl)
      return null
    })
  }, [])

  useEffect(() => () => {
    setPendingVisual((prev) => {
      if (prev) URL.revokeObjectURL(prev.previewUrl)
      return null
    })
  }, [])

  const handleVisualSelect = useCallback((
    mode: Exclude<VisualMode, 'manual'>,
    frame: CaptureFrame,
    rect: ClientRect,
  ): void => {
    const library = libraryOfItem(detail.key)
    const meta = buildShotMeta({
      detail,
      source,
      outline: outlineItems,
      frame,
      rect,
      typeLabel: itemTypeLabel(t, detail.itemType),
    })
    lastShotMetaRef.current = meta
    void (async () => {
      try {
        const cropped = await cropCleanSelectionPng(frame, rect)
        const anchor = buildVisualAnchor(
          frame,
          rect,
          detail,
          source,
          library,
          contentRef.current,
          cropped.width,
          cropped.height,
        )
        const context = buildVisualContext(frame, rect)
        const previewUrl = URL.createObjectURL(cropped.blob)
        setPendingVisual((prev) => {
          if (prev) URL.revokeObjectURL(prev.previewUrl)
          return {
            mode,
            pngBlob: cropped.blob,
            imageBase64: cropped.base64,
            previewUrl,
            anchor,
            context,
            paperTitle: detail.title,
            library,
          }
        })
      } catch {
        showToast(t('shot.captureFailed'))
      }
    })()
  }, [detail, source, outlineItems, t])

  /** 截图状态机：能力来自渲染器，位图统一交给 shot/ 的 adapter 合成。 */
  const shot = useShotController({
    t,
    kind: renderer.capabilities.capture,
    getRoot: () => contentRef.current,
    getAdapter: () => captureRef.current,
    buildMeta: (frame, rect) => buildShotMeta({
      detail,
      source,
      outline: outlineItems,
      frame,
      rect,
      typeLabel: itemTypeLabel(t, detail.itemType),
    }),
    watermark: (meta) => shotWatermark(t, meta),
    insert: (png, meta) => onInsertShot?.(png, meta) ?? 'no-conversation',
    onVisualSelect: handleVisualSelect,
  })
  /** 启动前显式清场：两个浮层盖在同一块位置，定格图里不该出现它们。 */
  const startScreenshot = useCallback((): void => {
    setInfoOpen(false)
    setOutlineOpen(false)
    setRelatedClaim(undefined)
    shot.start()
  }, [shot.start])
  const outlineSourceLabel = t(OUTLINE_SOURCE_LABEL[detail.itemType === 'note' ? 'note' : renderer.id]
    ?? 'outline.source.text')

  const flushPendingLocate = useCallback((key: string, attempt: number): void => {
    if (locateTimer.current !== null) {
      window.clearTimeout(locateTimer.current)
      locateTimer.current = null
    }
    if (viewerRef.current?.locate(key) === true) return
    if (attempt >= LOCATE_RETRIES) return
    locateTimer.current = window.setTimeout(() => {
      locateTimer.current = null
      flushPendingLocate(key, attempt + 1)
    }, LOCATE_RETRY_MS)
  }, [])

  const onReady = useCallback((): void => {
    setReadyDocumentKey(documentKey)
    const key = pendingLocate.current
    if (key === null) return
    pendingLocate.current = null
    flushPendingLocate(key, 0)
  }, [documentKey, flushPendingLocate])

  useEffect(() => {
    if (evidence === undefined || handledEvidence.current === evidence) return
    const targetAttachment = evidence.attachmentKey
    if (targetAttachment !== undefined && !attachments.some((item) => item.key === targetAttachment)) {
      handledEvidence.current = evidence
      if (evidence.review) setReviewPosition({ target: evidence, status: 'excerpt' })
      else showToast(t('evidence.fallback'))
      return
    }
    if (targetAttachment !== undefined && attachmentKey !== targetAttachment) {
      setReadyDocumentKey('')
      setSelectedKey(targetAttachment)
      return
    }
    if (evidence.review !== undefined) {
      if (readyDocumentKey !== documentKey) return
      const viewer = viewerRef.current
      if (viewer === null) return
      const controller = new AbortController()
      let timer: number | undefined
      const target = evidence
      const { excerpt } = evidence.review
      function finish(status: 'excerpt' | 'page' | 'located', page?: number): void {
        handledEvidence.current = target
        setReviewPosition({ target, status, page })
      }
      if (!viewer.findReviewLocation) {
        const quoted = { ...target, quote: renderer.id === 'snapshot' ? excerpt.trim().slice(0, 160) : excerpt }
        const matched = viewer.goToEvidence?.(quoted) === true
        finish(matched && renderer.id === 'text' ? 'located' : 'excerpt')
        return
      }
      void viewer.findReviewLocation(target, controller.signal).catch(() => null).then((position) => {
        if (controller.signal.aborted) return
        if (position === null) {
          finish('excerpt')
          return
        }
        const positioned = { ...target, ...position }
        let attempts = 0
        function reveal(): void {
          const currentViewer = viewerRef.current
          if (currentViewer?.goToEvidence?.(positioned) === true) finish('located', positioned.page)
          else if (++attempts < 30) timer = window.setTimeout(reveal, 100)
          else {
            currentViewer?.goToPage(positioned.page)
            finish('page', positioned.page)
          }
        }
        reveal()
      })
      return () => {
        controller.abort()
        window.clearTimeout(timer)
      }
    }
    const hasPosition = evidence.annotationKey !== undefined || evidence.page !== undefined
      || evidence.anchor !== undefined || (evidence.quote !== undefined && renderer.id !== 'pdf')
    if (!hasPosition) {
      handledEvidence.current = evidence
      return
    }
    if (readyDocumentKey !== documentKey) return
    let timer: number | undefined
    let attempts = 0
    function locate(): void {
      const viewer = viewerRef.current
      if (viewer !== null && evidence !== undefined) {
        const annotated = !evidence.quote && renderer.id !== 'snapshot' && evidence.annotationKey !== undefined
          && viewer.locate(evidence.annotationKey)
        if (annotated || viewer.goToEvidence?.(evidence) === true) {
          handledEvidence.current = evidence
          return
        }
      }
      if (++attempts < 30) timer = window.setTimeout(locate, 100)
      else {
        handledEvidence.current = evidence
        showToast(t('evidence.fallback'))
      }
    }
    locate()
    return () => window.clearTimeout(timer)
  }, [evidence, attachmentKey, attachments, readyDocumentKey, documentKey, renderer.id, t])

  function locateAnnotation(annotation: ZoteroAnnotation): void {
    const shownKey = source?.attachmentKey ?? null
    // 网页标注的 `position` 恒为 null，只看它会把「切到快照再定位」整条路堵死。
    const onOtherAttachment = isLocatable(annotation)
      && annotation.attachmentKey !== shownKey
      && attachments.some((item) => item.key === annotation.attachmentKey)
    if (onOtherAttachment) {
      pendingLocate.current = annotation.key
      setSelectedKey(annotation.attachmentKey)
      return
    }
    flushPendingLocate(annotation.key, 0)
  }

  function selectAttachment(key: string): void {
    pendingLocate.current = null
    setSelectedKey(key)
  }

  function openInZoteroAt(page: number): void {
    // `zotero://open-pdf` 只对 PDF 有效；HTML 快照改成「选中这个附件」，
    // 否则点了没反应，用户会以为插件坏了。
    const isSnapshot = source !== null && isHtml(source)
    const input = source === null
      ? { key: detail.key, kind: 'item' as const }
      : isSnapshot
        ? { key: source.attachmentKey, kind: 'item' as const }
        : { key: source.attachmentKey, kind: 'attachment' as const, page }
    openInZotero(input).catch((error: unknown) => {
      showToast(tpl(t('viewer.openFailed'), { message: errorMessage(error) }))
    })
  }

  /**
   * 跳到一条目录项。
   *
   * 目标原样交给渲染器：PDF 按页、网页快照 / 笔记按标题锚点，面板不解释。
   * **跳完不收起**：目录浮层保持打开，可以连着点好几条反复导航；收起交给
   * `OutlinePanel` 的 `useDismiss`（点浮层外 / 按 Esc）或再点一次目录按钮。
   *
   * 点下去就先把这条标成当前项：平滑滚动的几百毫秒里高亮不该在中途那些章节上
   * 乱跳，等渲染器停稳后再由滚动跟随接手（各渲染器有自己的静默窗口）。
   */
  function jumpToOutline(item: DocumentOutlineItem, index: number): void {
    if (item.target === null) return
    setOutlineActive({ documentKey, index })
    viewerRef.current?.goToOutline(item.target)
  }

  const status = reviewPosition?.target === evidence ? reviewPosition?.status : undefined

  return (
    <RelatedReaderProvider onFindRelated={handleFindRelated}>
    <EvidenceReader key={`${library}:${detail.key}`}
      library={library} paper={detail.key} attachment={attachmentKey} note={isNote}>
    <NoteAnnotationProvider key={`${library}:${detail.key}`} detail={readingDetail} navigate={(target) => {
      const annotation = target.library === library && detail.annotations.find(item => item.key === target.annotationKey && item.attachmentKey === target.attachmentKey)
      if (annotation && !target.quote) locateAnnotation(annotation)
      else if (target.library === library
        && (target.key === detail.key || attachments.some(item => item.key === target.attachmentKey))) {
        setNoteEvidence({...target, key:detail.key, id:`N-${detail.key}`})
      } else {
        // Preserve long excerpts when opening their source in another reader.
        document.dispatchEvent(new CustomEvent(NOTE_EVIDENCE_EVENT, {
          detail:encodeURIComponent(JSON.stringify({dsh:target})),
        }))
      }
    }}><div ref={researchRoot} className="dsh-zp-surface" style={{ ...rootStyle, '--dsh-zp-topbar-pad': `${topbarPad}px` } as CSSProperties}>
      {evidence?.review !== undefined && (status === 'page' || status === 'excerpt') && (
        <details key={evidence.id} open style={reviewExcerptStyle}>
          <summary>
            {tpl(t('review.evidenceExcerpt'), { id: evidence.review.id })}
            <span aria-live="polite"> · {status === 'page'
              ? tpl(t('review.evidencePage'), { page: reviewPosition?.page ?? '' })
              : t('review.evidenceIndexOnly')}</span>
          </summary>
          <div style={reviewExcerptTextStyle}>{evidence.review.excerpt}</div>
        </details>
      )}
      <DocumentView
        t={t}
        detail={readingDetail}
        source={source}
        annotations={detail.annotations}
        viewerRef={viewerRef}
        onReady={onReady}
        onInsertExcerpt={(quote, location) => onInsertExcerpt(quote, { attachmentKey, ...location })}
        onInsertTranslation={(quote, translated, location) => onInsertTranslation(quote, translated, { attachmentKey, ...location })}
        onInsertAnnotation={onInsertAnnotation}
        onOpenInZotero={openInZoteroAt}
        onChanged={onChanged}
        refreshing={refreshing}
        onRefresh={() => void handleRefresh()}
        onOutlineChange={handleOutlineChange}
        onOutlineActiveChange={handleOutlineActiveChange}
        contentRef={contentRef}
        shot={shot}
        captureRef={captureRef}
        onCaptureChange={handleCaptureChange}
      />
      <ReaderEvidence target={evidence}/>
      {/*
        采集中的短暂提示。故意挂在正文容器**外面**：`html-to-image` 会克隆
        contentRef 子树，提示层若在里面就会被拍进定格图。
      */}
      {shot.phase === 'capturing' && (
        <div style={capturingStyle} aria-live="polite">{t('shot.capturing')}</div>
      )}
      {outlineAvailable && (
        <OutlinePanel
          t={t}
          itemKey={detail.key}
          items={outlineItems}
          activeIndex={activeOutlineIndex}
          sourceLabel={outlineSourceLabel}
          open={outlineOpen}
          onToggle={() => {
            // 两个浮层同一块位置，开一个就收另一个，否则压在一起互相挡。
            if (!outlineOpen) setInfoOpen(false)
            setOutlineOpen(!outlineOpen)
          }}
          onClose={() => setOutlineOpen(false)}
          onJump={jumpToOutline}
        />
      )}
      <InfoPanel
        t={t}
        detail={readingDetail}
        attachmentTitle={source?.title || attachment?.filename || attachmentKey || ''}
        fulltextUnavailable={fulltextUnavailable}
        currentAttachmentKey={source?.attachmentKey ?? null}
        open={infoOpen}
        onToggle={() => {
          if (!infoOpen) setOutlineOpen(false)
          setInfoOpen(!infoOpen)
        }}
        onClose={closeInfo}
        onCite={onInsertItem}
        outline={outlineItems}
        onInsertFulltext={onInsertFulltext}
        onSelectAttachment={selectAttachment}
        onOpenItem={onOpenItem}
        onLocateAnnotation={locateAnnotation}
        onInsertAnnotation={onInsertAnnotation}
        onInsertNote={onInsertNote}
        onChanged={onChanged}
        onRefresh={onRefresh}
        annotationFilter={annotationFilter}
        onAnnotationFilterChange={setAnnotationFilter}
        onScreenshot={startScreenshot}
        screenshotAvailable={shot.available}
        screenshotReason={shot.unavailableReason}
        onDigest={onDigest}
        digestHint={tpl(t('digest.menu.hint'), {
          a: readingDetail.annotations.length,
          n: readingDetail.notes.length,
        })}
        onRowWidth={handleRowWidth}
        relatedClaim={relatedClaim}
        onClearRelatedClaim={() => setRelatedClaim(undefined)}
      />
      {pendingVisual && (
        <VisualWorkbench
          t={t}
          request={pendingVisual}
          onClose={closeVisualWorkbench}
          onAskInChat={(pngBlob) => {
            if (lastShotMetaRef.current && onInsertShot) {
              const outcome = onInsertShot(pngBlob, lastShotMetaRef.current)
              if (outcome === 'inserted') showToast(t('toast.inserted'))
              else if (outcome === 'model-no-image') showToast(t('shot.modelNoImage'))
            }
          }}
        />
      )}
    </div></NoteAnnotationProvider>
    </EvidenceReader>
    </RelatedReaderProvider>
  )
}

const rootStyle = {
  position: 'relative',
  display: 'flex',
  flexDirection: 'column',
  height: '100%',
  minHeight: 0,
} as const

const reviewExcerptStyle: CSSProperties = {
  flex: '0 0 auto',
  padding: '6px 10px',
  borderBottom: '1px solid color-mix(in srgb, CanvasText 15%, transparent)',
  fontSize: 12,
}
const reviewExcerptTextStyle: CSSProperties = {
  maxHeight: 'min(130px, 24vh)',
  overflow: 'auto',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  marginTop: 4,
}

/** 采集进行中的覆盖提示：只遮正文（工具条 30px 高），不拦指针。 */
const capturingStyle = {
  position: 'absolute',
  top: 30,
  left: 0,
  right: 0,
  bottom: 0,
  zIndex: 23,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  background: 'rgba(0,0,0,0.18)',
  color: 'CanvasText',
  fontSize: 12,
  letterSpacing: '0.02em',
  pointerEvents: 'none',
} as const
