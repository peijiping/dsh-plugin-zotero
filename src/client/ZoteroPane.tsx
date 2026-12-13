/**
 * 右侧栏面板容器：头部状态栏 + 左侧分类树 / 标签面板 + 右侧条目列表。
 *
 * 与 Zotero 一致：左侧只有分类与标签，条目一律在右侧列表；列表行单击选中、
 * 双击才在本面板顶层开独立 tab（`onOpenItem`），详情不再占列表位置。
 * 标签面板跟随当前目录：选中目录只列该目录自身的标签，切目录清空已选；
 * 「最近阅读」下整块标签面板不渲染（只按最后打开时间列条目，不参与标签筛选）。
 *
 * 两栏之间是可拖动的分隔条（宽度存 localStorage，跨会话/重启都记住）。
 * 数据与选择状态都在 {@link paneStore} 的模块级单例里（跨会话共用同一块面板）。
 * 「添加到会话」走 ui-conversation 下发的会话级标准 prop：条目（含多选批量）、
 * 整目录、标签组都插引用 chip（见 reference.ts），摘录仍插纯文本。
 */

import { useEffect, useRef, useState, type ReactElement } from 'react'

import { Button, SectionTitle } from './ui'

import { openInZotero } from './api'
import { EvidencePanel } from './research/EvidencePanel'
import { CollectionTree } from './CollectionTree'
import { HelpWindow } from './HelpWindow'
import type { ZoteroItemSummary } from '../zotero/types'
import type { InputActions } from './inline'
import { ItemList } from './ItemList'
import { tpl, type Translate } from './locales'
import {
  clearItemSelection,
  clearTags,
  cycleItemSort,
  isRecentSelection,
  loadTree,
  retryItems,
  retryTags,
  selectCollection,
  setEvidenceLibrary,
  selectItem,
  setQuery,
  setSearchMode,
  setTagMode,
  setTagQuery,
  setTreeQuery,
  showToast,
  toggleTag,
  TREE_ROOT_ID,
  usePaneState,
} from './paneStore'
import { reviewReference, type SessionsFace } from './reference'
import { AnnotationDigestDialog } from './AnnotationDigestDialog'
import { ReviewDialog } from './ReviewDialog'
import { ListFulltextDialog } from './ListFulltextDialog'
import { SearchField } from './SearchField'
import { HELP_BUTTON_CLASS, HELP_PRIMARY_STYLE, UI_COLORS, ACCENT } from './styles'
import { TagPanel } from './TagPanel'
import { Toast } from './Toast'
import { useInsertion } from './useInsertion'
import { OpenInZoteroIcon } from './viewer/OpenInZoteroIcon'

/** 左栏宽度的存储键与取值范围。 */
const TREE_WIDTH_KEY = 'dsh-plugin-zotero.treeWidth'
const TREE_WIDTH_DEFAULT = 260
const TREE_WIDTH_MIN = 180
/** 右栏至少留出的宽度。 */
const DETAIL_WIDTH_MIN = 220

function readTreeWidth(): number {
  try {
    const value = Number.parseInt(window.localStorage.getItem(TREE_WIDTH_KEY) ?? '', 10)
    return Number.isFinite(value) && value >= TREE_WIDTH_MIN ? value : TREE_WIDTH_DEFAULT
  } catch {
    return TREE_WIDTH_DEFAULT
  }
}

interface Props {
  t: Translate
  /** ui-conversation 下发的会话级操作集；不在会话上下文时为 undefined。 */
  inputActions?: InputActions
  /** 会话作用域入口（插 chip 用），由入口闭包根 ctx 的 `sessions` 下发。 */
  sessions: SessionsFace
  /** 当前会话 id；chip 只认它自己那一个会话的输入框。 */
  sessionId?: string
  /** 在右侧栏顶层为条目开独立 tab。 */
  onOpenItem(key: string, title?: string): void
}

function StatusDot({ ok, label }: { ok: boolean; label: string }): ReactElement {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11.5, opacity: 0.8 }}>
      <span
        style={{
          width: 6,
          height: 6,
          borderRadius: '50%',
          background: ok ? '#3fb950' : '#d29922',
          flexShrink: 0,
        }}
      />
      {label}
    </span>
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function ZoteroPane({ t, inputActions, sessions, sessionId, onOpenItem }: Props): ReactElement {
  const {
    health,
    libraryName,
    collections,
    treeError,
    treeLoading,
    selectedCollection,
    evidenceLibrary,
    query,
    items,
    itemsTotal,
    itemsLoading,
    itemsError,
    tags,
    tagsLoading,
    tagsError,
    treeQuery,
    recentCount,
    virtualCounts,
    groups,
    groupsError,
    groupTrees,
    searches,
    tagQuery,
    selectedTags,
    tagMode,
    tagUsage,
    tagUsageLoading,
    sort,
    searchMode,
    selectedItemKeys,
  } = usePaneState()

  useEffect(() => {
    void loadTree()
  }, [])

  /**
   * 「最近阅读」下不渲染标签面板：那份名单只来自本插件的阅读记录，
   * 标签过滤在里面筛不出东西，留着只会占掉分类树的高度。
   */
  const recent = isRecentSelection(selectedCollection)

  /**
   * 标题跟着当前文库走：选中群组内容时显示那个群组的名字，否则是「我的文库」。
   */
  const [refreshEvidence, setRefreshEvidence] = useState(0)
  const activeLibrary = evidenceLibrary ?? selectedCollection?.library
  const activeGroup = activeLibrary?.startsWith('group:')
    ? activeLibrary.slice('group:'.length)
    : null
  const title = activeGroup === null
    ? libraryName
    : (groups.find((group) => group.id === activeGroup)?.name
        ?? selectedCollection?.name
        ?? libraryName)

  const insertion = useInsertion(t, sessions, sessionId, inputActions)
  const [review, setReview] = useState<{ sessionId: string | undefined; items: readonly ZoteroItemSummary[] } | null>(null)
  /** 汇总弹层：记下发起时的会话，切会话后不往新草稿里插（与综述同一处理）。 */
  const [digest, setDigest] = useState<{ sessionId: string | undefined; items: readonly ZoteroItemSummary[] } | null>(null)
  const [fulltexts, setFulltexts] = useState<{ sessionId: string | undefined; items: readonly ZoteroItemSummary[] } | null>(null)

  function startFulltexts(items: readonly ZoteroItemSummary[]): void {
    if (items.length === 0) { showToast(t('error.empty')); return }
    setFulltexts({ sessionId, items })
  }

  function startReview(items: readonly ZoteroItemSummary[]): void {
    setReview({ sessionId, items })
  }

  function startDigest(items: readonly ZoteroItemSummary[]): void {
    setDigest({ sessionId, items })
  }

  /**
   * 跳回 Zotero 主窗口。
   *
   * 真实分类带 key 跳到该分类；已保存搜索跳到搜索结果；文库根 / 群组节点 /
   * 「最近阅读」等虚拟分类没有对应的 select URL，只唤起主窗口（群组上下文里
   * Host 会选中那个群组文库）。
   */
  function openCurrentInZotero(): void {
    const collection = selectedCollection
    const input = collection === null || collection.key === TREE_ROOT_ID
      ? { kind: 'library' as const }
      : collection.searchKey !== undefined
        ? { kind: 'search' as const, key: collection.searchKey }
        : collection.scope !== undefined
          ? { kind: 'library' as const }
          : { kind: 'collection' as const, key: collection.key }
    openInZotero(evidenceLibrary === null ? input : { kind: 'library', library: evidenceLibrary }).catch((error: unknown) => {
      showToast(tpl(t('viewer.openFailed'), { message: errorMessage(error) }))
    })
  }

  const [treeWidth, setTreeWidth] = useState(readTreeWidth)
  const [splitHover, setSplitHover] = useState(false)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<{ x: number; width: number } | null>(null)
  /** 「使用帮助」浮窗的开合；包裹触发按钮的 span 作为 useDismiss 的 extraRef。 */
  const [helpOpen, setHelpOpen] = useState(false)
  const helpTriggerRef = useRef<HTMLSpanElement | null>(null)

  /** 左栏宽度夹在 [TREE_WIDTH_MIN, 容器宽 - DETAIL_WIDTH_MIN] 之间。 */
  function clampTreeWidth(next: number): number {
    const total = bodyRef.current?.clientWidth ?? 0
    const max = Math.max(TREE_WIDTH_MIN, total - DETAIL_WIDTH_MIN)
    return Math.min(Math.max(next, TREE_WIDTH_MIN), max)
  }

  function onSplitterDown(event: React.PointerEvent<HTMLDivElement>): void {
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = { x: event.clientX, width: treeWidth }
  }

  function onSplitterMove(event: React.PointerEvent<HTMLDivElement>): void {
    const drag = dragRef.current
    if (drag === null) return
    setTreeWidth(clampTreeWidth(drag.width + event.clientX - drag.x))
  }

  function onSplitterUp(event: React.PointerEvent<HTMLDivElement>): void {
    if (dragRef.current === null) return
    dragRef.current = null
    event.currentTarget.releasePointerCapture(event.pointerId)
    try {
      window.localStorage.setItem(TREE_WIDTH_KEY, String(treeWidth))
    } catch {
      // 隐私模式等禁用 localStorage 时忽略，宽度仍在本会话内生效。
    }
  }

  return (
    <div className="dsh-zp-surface" style={{ position: 'relative', display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, fontSize: 13 }}>
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          padding: '8px 10px',
          borderBottom: `1px solid ${UI_COLORS.divider}`,
          flexShrink: 0,
        }}
      >
        <SectionTitle>{title === '' ? t('tab.title') : title}</SectionTitle>
        <StatusDot ok={health?.zotero.running === true} label={t(health?.zotero.running === true ? 'status.zoteroOn' : 'status.zoteroOff')} />
        <StatusDot ok={health?.mcp.running === true} label={t(health?.mcp.running === true ? 'status.mcpOn' : 'status.mcpOff')} />
        <div style={{ flex: 1 }} />
        <span ref={helpTriggerRef} style={{ display: 'inline-flex', flexShrink: 0 }}>
          <Button
            variant="primary"
            size="sm"
            className={HELP_BUTTON_CLASS}
            style={HELP_PRIMARY_STYLE}
            title={t('help.buttonTitle')}
            aria-expanded={helpOpen}
            onClick={() => setHelpOpen((open) => !open)}
          >
            <span aria-hidden="true" style={{ fontWeight: 600, marginRight: 4 }}>?</span>
            {t('help.button')}
          </Button>
        </span>
        <Button variant="ghost" size="sm" onClick={() => { void loadTree(true); setRefreshEvidence(n => n + 1) }}>
          {t('action.refresh')}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={openCurrentInZotero}
          title={t('viewer.openInZotero')}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
        >
          <OpenInZoteroIcon size={12} />
          {t('viewer.openInZoteroShort')}
        </Button>
      </header>

      <div ref={bodyRef} style={{ display: 'flex', flex: 1, minHeight: 0 }}>
        <aside
          style={{
            width: treeWidth,
            flexShrink: 0,
            display: 'flex',
            flexDirection: 'column',
            minHeight: 0,
          }}
        >
          <div style={{ flexShrink: 0, padding: '8px 8px 2px' }}>
            <SearchField
              value={treeQuery}
              placeholder={t('tree.filterPlaceholder')}
              clearLabel={t('search.clear')}
              onChange={setTreeQuery}
            />
          </div>
          <div style={{ flex: 1, overflow: 'auto', minHeight: 0 }}>
            {treeLoading && collections.length === 0 ? (
              <div style={hintStyle}>{t('status.loading')}</div>
            ) : treeError !== null ? (
              <>
                <div style={{ ...hintStyle, color: '#d29922' }}>{treeError}</div>
                <Button size="sm" onClick={() => setEvidenceLibrary(selectedCollection?.library ?? '')}>{t('tree.savedEvidence')}</Button>
              </>
            ) : (
              <CollectionTree
                t={t}
                libraryName={libraryName}
                collections={collections}
                treeQuery={treeQuery}
                selectedCollection={selectedCollection}
                recentCount={recentCount}
                virtualCounts={virtualCounts}
                groups={groups}
                groupsError={groupsError}
                groupTrees={groupTrees}
                searches={searches}
                evidenceLibrary={evidenceLibrary}
                onOpenEvidence={setEvidenceLibrary}
                onSelectCollection={selectCollection}
                onInsertCollection={insertion.insertCollection}
                onInsertFulltexts={inputActions === undefined ? undefined : startFulltexts}
                onInsertItems={inputActions === undefined ? undefined : insertion.insertItems}
                onReviewItems={inputActions === undefined ? undefined : startReview}
                onDigestItems={inputActions === undefined ? undefined : startDigest}
              />
            )}
          </div>
          {!recent && evidenceLibrary === null && (
            <TagPanel
              t={t}
              tags={tags}
              tagsLoading={tagsLoading}
              tagsError={tagsError}
              tagQuery={tagQuery}
              selectedTags={selectedTags}
              tagMode={tagMode}
              scoped={selectedCollection !== null
                && selectedCollection.key !== TREE_ROOT_ID
                && selectedCollection.scope !== 'recent'
                && selectedCollection.searchKey === undefined}
              tagUsage={tagUsage}
              tagUsageLoading={tagUsageLoading}
              onTagQuery={setTagQuery}
              onToggleTag={toggleTag}
              onClearTags={clearTags}
              onSetTagMode={setTagMode}
              onRetry={retryTags}
              onInsertTag={insertion.insertTag}
              onInsertTagSet={insertion.insertTagSet}
            />
          )}
        </aside>

        <div
          role="separator"
          aria-orientation="vertical"
          onPointerDown={onSplitterDown}
          onPointerMove={onSplitterMove}
          onPointerUp={onSplitterUp}
          onPointerCancel={onSplitterUp}
          onPointerEnter={() => setSplitHover(true)}
          onPointerLeave={() => setSplitHover(false)}
          style={{
            flexShrink: 0,
            width: 5,
            display: 'flex',
            justifyContent: 'center',
            cursor: 'col-resize',
            touchAction: 'none',
            userSelect: 'none',
          }}
        >
          <span
            style={{
              width: 1,
              height: '100%',
              background: splitHover || dragRef.current !== null ? ACCENT : UI_COLORS.border,
            }}
          />
        </div>

        <section style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          {evidenceLibrary !== null ? (
            <EvidencePanel
              key={evidenceLibrary}
              library={evidenceLibrary}
              refresh={refreshEvidence}
              close={() => setEvidenceLibrary(null)}
            />
          ) : (
            <ItemList
              t={t}
              libraryName={title}
              selectedCollection={selectedCollection}
              query={query}
              items={items}
              itemsTotal={itemsTotal}
              itemsLoading={itemsLoading}
              itemsError={itemsError}
              selectedTags={selectedTags}
              tagMode={tagMode}
              sort={sort}
              searchMode={searchMode}
              selectedItemKeys={selectedItemKeys}
              onSearch={setQuery}
              onSearchModeChange={setSearchMode}
              onRemoveTag={toggleTag}
              onRetry={retryItems}
              onCycleSort={cycleItemSort}
              onOpenItem={onOpenItem}
              onSelectItem={selectItem}
              onClearSelection={clearItemSelection}
              onInsertItem={(item) => insertion.insertItem(item.key, item.title, item.itemType)}
              onInsertItems={insertion.insertItems}
              onInsertFulltexts={inputActions === undefined ? undefined : startFulltexts}
              onReviewItems={inputActions === undefined ? undefined : startReview}
              onDigestItems={inputActions === undefined ? undefined : startDigest}
            />
          )}
        </section>
      </div>

      <HelpWindow
        t={t}
        open={helpOpen}
        anchorRef={bodyRef}
        triggerRef={helpTriggerRef}
        onClose={() => setHelpOpen(false)}
      />
      {review !== null && review.sessionId === sessionId && (
        <ReviewDialog
          t={t}
          items={review.items}
          onClose={() => setReview(null)}
          onConfirm={(sources, run) => {
            const label = tpl(t('review.label'), { count: sources.length })
            if (insertion.insertReference(reviewReference(sources, label, run))) setReview(null)
          }}
        />
      )}
      {fulltexts !== null && fulltexts.sessionId === sessionId && (
        <ListFulltextDialog t={t} items={fulltexts.items} onClose={() => setFulltexts(null)} onInsert={insertion.insertAnnotationSet} />
      )}
      {digest !== null && digest.sessionId === sessionId && (
        <AnnotationDigestDialog
          t={t}
          items={digest.items.map(({ key, title }) => ({ key, title }))}
          onClose={() => setDigest(null)}
          onInsert={insertion.insertAnnotationSet}
        />
      )}
      <Toast />
    </div>
  )
}

const hintStyle: React.CSSProperties = { padding: '14px 12px', opacity: 0.6, fontSize: 12.5 }
