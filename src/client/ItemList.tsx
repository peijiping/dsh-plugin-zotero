/**
 * 右栏：当前选择范围的条目列表。
 *
 * 头部含范围名、条数与搜索框；条目行单击选中、双击才开独立 tab，ctrl / cmd 点选
 * 多选。条目的三个动作（加入对话 / 复制参考文献 / 综述对比）统一走右键菜单：
 * 菜单按整批选中条目生成，单选两项、多选三项，头部不再堆多选按钮。
 * 列表不分页：当前范围的条目一次加载完（与 Zotero 一致），大口库分批追加，
 * 底部只显示加载进度。筛选后为空与本来为空分开提示。
 *
 * 标题排序按钮只在真实分类 / 虚拟分类下出现：「最近阅读」恒按最后打开时间倒序，
 * 那一栏不给排序入口（见 {@link isRecentSelection}）。
 *
 * 行内排版是两行：第一行只放标题，第二行小字灰色放「类型 + 年份 + 作者」，
 * 右端依次是期刊标签胶囊与附件图标；行与行之间用一条浅色细线分隔。
 */

import { useState, type ReactElement } from 'react'

import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'

import { isBibliographyStyle, MAX_BIBLIOGRAPHY_ITEMS, type BibliographyStyle } from '../zotero/bibliography'
import type { ZoteroChildKind, ZoteroCollection, ZoteroItemSummary, ZoteroSearchMode } from '../zotero/types'
import { ItemMenuIcon } from './actionIcons'
import { bibliographySkipReason, bibliographyStyles } from './bibliography'
import { copyBibliography } from './copyBibliography'
import { ChildKindIcon, childKindLabel, ItemTypeIcon, itemTypeLabel } from './itemType'
import { MenuAtPoint, type MenuPoint } from './pointMenu'
import {
  ITEM_MENU_DIGEST,
  ITEM_MENU_INSERT,
  ITEM_MENU_FULLTEXT,
  ITEM_MENU_REVIEW,
  itemMenuEntries,
  type ItemMenuEntry,
} from './itemContextMenu'
import { journalTagChips } from './journalMetrics'
import type { Translate } from './locales'
import { tpl } from './locales'
import { journalChipStyle, UI_COLORS } from './styles'
import type { ItemSort } from './paneStore'
import { isRecentSelection, showToast, TREE_ROOT_ID } from './paneStore'
import { isRead, itemTooltip, readTitleStyle } from './readState'
import { SearchField, type SearchModeItem } from './SearchField'
import { cardFor } from '../research/work'
import { papersOf, related, useWorkspace, WorkBadges } from './research/Workspace'
import { Button, SectionTitle } from './ui'

interface Props {
  t: Translate
  libraryName: string
  selectedCollection: ZoteroCollection | null
  query: string
  items: ZoteroItemSummary[]
  itemsTotal: number
  itemsLoading: boolean
  itemsError: string | null
  selectedTags: ReadonlySet<string>
  tagMode: 'all' | 'any'
  /** 当前标题排序状态（原始 / 正序 / 倒序）。 */
  sort: ItemSort
  /** 搜索口径：与 Zotero 搜索框左侧的三档一致。 */
  searchMode: ZoteroSearchMode
  /** 列表里被点选的条目 key；引用按钮按这批插 chip。 */
  selectedItemKeys: ReadonlySet<string>
  onSearch(text: string): void
  onSearchModeChange(mode: ZoteroSearchMode): void
  onRemoveTag(name: string): void
  onRetry(): void
  /** 点排序图标：原始 → 正序 → 倒序 循环。 */
  onCycleSort(): void
  onOpenItem(key: string, title: string): void
  /** 单击选中；`append`（ctrl / cmd）时切换该项，支持多选。右键未选中行时排他选中它。 */
  onSelectItem(key: string, append: boolean): void
  onClearSelection(): void
  onInsertItem(item: ZoteroItemSummary): void
  /** 选中几条插几个条目 chip。 */
  onInsertItems(items: readonly ZoteroItemSummary[]): void
  onInsertFulltexts?(items: readonly ZoteroItemSummary[]): void
  onReviewItems?(items: readonly ZoteroItemSummary[]): void
  /** 汇总笔记与标注：打开确认弹层（不直插，篇级入口要先看清条数）。 */
  onDigestItems?(items: readonly ZoteroItemSummary[]): void
}

function selectionName(t: Translate, libraryName: string, collection: ZoteroCollection | null): string {
  if (collection === null || collection.key === TREE_ROOT_ID) {
    return libraryName === '' ? t('tab.title') : libraryName
  }
  return collection.name
}

const hintStyle: React.CSSProperties = { padding: '14px 12px', opacity: 0.6, fontSize: 12.5 }

const bibliographyBarStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  fontSize: 12,
}

const bibliographyResultStyle: React.CSSProperties = {
  padding: '6px 8px',
  border: '1px solid color-mix(in srgb, currentColor 16%, transparent)',
  borderRadius: 6,
  fontSize: 12,
}

const bibliographySkippedStyle: React.CSSProperties = {
  margin: '4px 0 0',
  paddingInlineStart: 18,
  maxHeight: 100,
  overflowY: 'auto',
  overflowWrap: 'anywhere',
}

/** 底部分批进度：列表仍在追加后面几批时露一行，取满即消失。 */
const progressStyle: React.CSSProperties = {
  padding: '6px 8px 2px',
  color: UI_COLORS.muted,
  fontSize: 11.5,
  textAlign: 'center',
}

/** 分批加载中途失败时贴在末尾的提示行。 */
const partialStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '8px 4px 2px',
  fontSize: 11.5,
  color: '#d29922',
}

const headerStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
  padding: '8px 10px 6px',
  borderBottom: `1px solid ${UI_COLORS.divider}`,
  flexShrink: 0,
}

const titleRowStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  minWidth: 0,
}

/** 底色（hover / 选中）统一挂在通栏外壳上。 */
const ITEM_CSS = [
  `.dsh-zotero-item-shell:hover{background:${UI_COLORS.hover}}`,
  '.dsh-zotero-disclosure:hover{opacity:0.8}',
  `.dsh-zotero-child-row:hover{background:${UI_COLORS.hover}}`,
].join('')

/** 选中行底色：整行（外壳）通栏染色，色值与列表 chip 同一支蓝。 */
const ITEM_SELECTED_BG = UI_COLORS.selected

/**
 * 行外壳：承载整行底色 + 那条浅色分隔线，通栏铺满。
 *
 * 单列 grid 给内层一个明确的行宽，允许轨道收窄，让长标题正常显示省略号。
 */
const itemShellStyle: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
  width: '100%',
  boxSizing: 'border-box',
  borderRadius: 6,
  borderBottom: `1px solid ${UI_COLORS.divider}`,
}

const itemRowStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 7,
  width: '100%',
  boxSizing: 'border-box',
  padding: '7px 8px',
  cursor: 'pointer',
}

/** 标题独占第一行，可截断。 */
const itemTitleStyle: React.CSSProperties = {
  display: 'block',
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  fontSize: 13,
  lineHeight: 1.45,
}

/**
 * 第二行：类型 + 年份 + 作者，小字灰；右端依次是期刊标签与附件统计。
 *
 * 透明度只加在文字元素上，不能加在这一行本身 —— 胶囊要和标题一样清晰，
 * 整行 opacity 会把彩色胶囊一起冲淡。
 */
const itemMetaStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  gap: 6,
  minWidth: 0,
  marginTop: 1,
  fontSize: 11,
  lineHeight: 1.4,
}

/** 类型与年份比作者再淡一点：作者是主要识别信息。 */
const itemMetaTypeStyle: React.CSSProperties = { flex: '0 0 auto', color: UI_COLORS.muted }

const itemMetaYearStyle: React.CSSProperties = { flex: '0 0 auto', color: UI_COLORS.muted }

/** 第二行末尾的子项统计：一组「类型图标 + 数字」，靠右且不参与作者截断。 */
const itemMetaChildKindsStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  flex: '0 0 auto',
  color: UI_COLORS.muted,
}

/** 单种类型的「图标 + 个数」。 */
const itemMetaChildKindStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 2,
  flex: '0 0 auto',
}

const itemMetaTextStyle: React.CSSProperties = {
  flex: '1 1 auto',
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  color: UI_COLORS.muted,
}

/**
 * 第二行右端的期刊标签胶囊：贴在附件统计左侧，整组靠右、不换行、不被挤压。
 * 没有已算好的数据就不渲染，列表绝不实时查接口。
 */
const itemJournalTagsStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  justifyContent: 'flex-end',
  gap: 4,
  // 字段全带出来时可能有很多枚：允许收缩并换行，别把标题挤没。
  flex: '0 1 auto',
  minWidth: 0,
  marginLeft: 'auto',
}

const itemBodyStyle: React.CSSProperties = { flex: 1, minWidth: 0 }

/**
 * 展开三角的占位槽：始终占 12px，没有附件的行也留着，
 * 这样整列类型图标和标题起点才对齐（与 Zotero 的树列一致）。
 */
const disclosureSlotStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexShrink: 0,
  width: 12,
  height: 24,
  marginTop: 1,
}

const disclosureButtonStyle: React.CSSProperties = {
  ...disclosureSlotStyle,
  padding: 0,
  border: 'none',
  background: 'transparent',
  color: 'inherit',
  opacity: 0.45,
  cursor: 'pointer',
}

/** 展开后的子附件列表：缩进到主行标题的起点，与父条目的标题左对齐。 */
const childListStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  padding: '0 6px 4px',
}

const childRowStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  minWidth: 0,
  // 6(列表内边距) + 52 = 58，正好对上主行标题起点。
  padding: '2px 4px 2px 52px',
  borderRadius: 5,
  cursor: 'pointer',
  fontSize: 12,
  opacity: 0.85,
}

const childIconStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexShrink: 0,
  width: 16,
  height: 16,
}

const childTitleStyle: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

/** 图标固定占位 24px，只居中图标本身，不铺底色。 */
const itemIconStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexShrink: 0,
  width: 24,
  height: 24,
  marginTop: 1,
}

/** 排序图标按钮：与列表标题行同高，只放图标。 */
const sortButtonStyle: React.CSSProperties = {
  flexShrink: 0,
  height: 20,
  padding: '0 4px',
  lineHeight: 1,
}

/** 排序生效时的图标颜色（与列表选中态同一支蓝）。 */
const SORT_ACTIVE_COLOR = '#508cff'

/** 副标题统计的固定顺序：先看得到 PDF / 快照，再看笔记与其余文件。 */
const CHILD_KIND_ORDER: readonly ZoteroChildKind[] = ['pdf', 'snapshot', 'webpage', 'note', 'file']

/**
 * 排序图标：三条长短不一的横线 + 右侧方向箭头。
 *
 * 未排序时箭头两头都画（提示「可点」）且整体偏淡；正序朝上、倒序朝下并染色。
 */
function SortIcon({ sort }: { sort: ItemSort }): ReactElement {
  const active = sort !== 'none'
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.3}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      focusable="false"
    >
      <path d="M2.4 3.6h7.2M2.4 8h4.8M2.4 12.4h2.8" opacity={active ? 1 : 0.75} />
      {sort === 'none' ? (
        <path d="M13 4.2v7.6M13 4.2l-1.5 1.7M13 4.2l1.5 1.7M13 11.8l-1.5-1.7M13 11.8l1.5-1.7" opacity={0.5} />
      ) : (
        <path d={sort === 'asc' ? 'M13 12.2V4M13 4l-1.7 1.9M13 4l1.7 1.9' : 'M13 3.8V12M13 12l-1.7-1.9M13 12l1.7-1.9'} />
      )}
    </svg>
  )
}

/** 展开 / 收起的小三角，Zotero 树里同款：收起朝右、展开朝下。 */
function DisclosureIcon({ open }: { open: boolean }): ReactElement {
  return (
    <svg
      width={8}
      height={8}
      viewBox="0 0 8 8"
      aria-hidden
      focusable="false"
      style={{ transform: open ? 'rotate(90deg)' : 'none', transition: 'transform 120ms ease' }}
    >
      <path d="M2.4 1.4 6.1 4l-3.7 2.6z" fill="currentColor" />
    </svg>
  )
}

/** 排序按钮的提示文案随状态变，点了知道下一步会变成什么。 */
function sortHint(t: Translate, sort: ItemSort): string {
  if (sort === 'asc') return t('list.sortAsc')
  if (sort === 'desc') return t('list.sortDesc')
  return t('list.sortNone')
}

/** 筛选摘要里的小胶囊。 */
const chipStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 3,
  maxWidth: 160,
  padding: '1px 6px',
  borderRadius: 9,
  background: UI_COLORS.selected,
  fontSize: 11.5,
  lineHeight: '17px',
}

const chipRemoveStyle: React.CSSProperties = {
  padding: 0,
  border: 'none',
  background: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
  fontSize: 11,
  opacity: 0.65,
  lineHeight: 1,
}

function toMenuEntry(entry: ItemMenuEntry): MenuEntry {
  return {
    id: entry.id,
    label: entry.label,
    disabled: entry.disabled,
    icon: entry.icon === undefined ? undefined : <ItemMenuIcon name={entry.icon} />,
    submenu: entry.submenu?.map((style) => ({
      ...style,
      icon: <ItemMenuIcon name={style.icon} />,
    })),
  }
}

function ItemRow({ t, item, selected, onSelect, onOpen, menuItems, onMenuSelect }: {
  t: Translate
  item: ZoteroItemSummary
  selected: boolean
  onSelect(key: string, append: boolean): void
  onOpen(key: string, title: string): void
  menuItems: readonly MenuEntry[]
  onMenuSelect(id: string): void
}): ReactElement {
  const [menuPoint, setMenuPoint] = useState<MenuPoint | null>(null)
  const [expanded, setExpanded] = useState(false)
  const read = isRead(item)
  const typeLabel = itemTypeLabel(t, item.itemType)
  const children = item.attachments
  const hasChildren = children.length > 0
  const kindCounts = new Map<ZoteroChildKind, number>()
  for (const child of children) {
    kindCounts.set(child.kind, (kindCounts.get(child.kind) ?? 0) + 1)
  }
  // 只画摘要里已经带出来的标签（Style 结果 / 本插件缓存）；未命中留空，
  // 列表渲染绝不打接口 —— 一屏几十条会把 easyScholar 限速打满。
  const journalChips = item.journalTags == null ? [] : journalTagChips(item.journalTags)
  const shownKinds = CHILD_KIND_ORDER.filter((kind) => kindCounts.has(kind))
  const countTitle = shownKinds
    .map((kind) => `${childKindLabel(t, kind)} ${kindCounts.get(kind)}`)
    .join(' · ')
  return (
    <div
      className="dsh-zotero-item-shell"
      style={selected ? { ...itemShellStyle, background: ITEM_SELECTED_BG } : itemShellStyle}
    >
      <div
        className="dsh-zotero-item-row"
        title={itemTooltip(t, item)}
        onClick={(event) => onSelect(item.key, event.ctrlKey || event.metaKey)}
        onDoubleClick={() => onOpen(item.key, item.title)}
        onContextMenu={(event) => {
          event.preventDefault()
          // 右键未选中的行先排他选中它：菜单针对整批选中项，不能悄悄混进别的条目。
          if (!selected) onSelect(item.key, false)
          const { clientX, clientY } = event
          const row = event.currentTarget.getBoundingClientRect()
          const insideRow = clientX >= row.left && clientX <= row.right && clientY >= row.top && clientY <= row.bottom
          setMenuPoint(insideRow ? { x: clientX, y: clientY } : { x: row.left, y: row.bottom })
        }}
        style={itemRowStyle}
      >
        {hasChildren ? (
          <button
            type="button"
            className="dsh-zotero-disclosure"
            aria-expanded={expanded}
            aria-label={t(expanded ? 'list.collapseAttachments' : 'list.expandAttachments')}
            title={t(expanded ? 'list.collapseAttachments' : 'list.expandAttachments')}
            onClick={(event) => {
              // 只开合子项，不连带选中 / 打开条目。
              event.stopPropagation()
              setExpanded((open) => !open)
            }}
            onDoubleClick={(event) => event.stopPropagation()}
            style={disclosureButtonStyle}
          >
            <DisclosureIcon open={expanded} />
          </button>
        ) : (
          <span style={disclosureSlotStyle} aria-hidden />
        )}
        <span style={itemIconStyle}>
          {item.itemType === 'attachment'
            ? <ChildKindIcon kind={item.kind} read={read} size={22} />
            : <ItemTypeIcon itemType={item.itemType} read={read} />}
        </span>
        <div style={itemBodyStyle}>
          <span style={{ ...itemTitleStyle, ...readTitleStyle(read) }}>{item.title}</span>
          {(typeLabel !== '' || item.year !== '' || item.creators !== '' || hasChildren || journalChips.length > 0) && (
            <div style={itemMetaStyle}>
              {typeLabel !== '' && <span style={itemMetaTypeStyle}>{typeLabel}</span>}
              {item.year !== '' && <span style={itemMetaYearStyle}>{item.year}</span>}
              {item.creators !== '' && <span style={itemMetaTextStyle}>{item.creators}</span>}
              {journalChips.length > 0 && (
                <span style={itemJournalTagsStyle}>
                  {journalChips.map((chip, index) => (
                    <span key={`${chip.label}-${String(index)}`} style={journalChipStyle(chip.tone, true)}>
                      {chip.value === '' ? chip.label : `${chip.label} ${chip.value}`}
                    </span>
                  ))}
                </span>
              )}
              {hasChildren && (
                <span
                  style={journalChips.length > 0
                    ? itemMetaChildKindsStyle
                    : { ...itemMetaChildKindsStyle, marginLeft: 'auto' }}
                  title={countTitle}
                >
                  {shownKinds.map((kind) => (
                    <span
                      key={kind}
                      style={itemMetaChildKindStyle}
                      title={childKindLabel(t, kind)}
                    >
                      <ChildKindIcon kind={kind} size={12} />
                      {kindCounts.get(kind)}
                    </span>
                  ))}
                </span>
              )}
            </div>
          )}
          <WorkBadges item={item} />
        </div>
      </div>
      {menuPoint !== null && (
        <MenuAtPoint
          point={menuPoint}
          items={menuItems}
          onClose={() => setMenuPoint(null)}
          onSelect={(id) => {
            setMenuPoint(null)
            onMenuSelect(id)
          }}
        />
      )}
      {expanded && hasChildren && (
        <div style={childListStyle}>
          {children.map((child) => (
            <div
              key={child.key}
              className="dsh-zotero-child-row"
              title={`${child.title}\n${t('list.openAttachment')}`}
              onClick={() => onOpen(child.key, child.title)}
              onContextMenu={(event) => event.preventDefault()}
              style={childRowStyle}
            >
              <span style={childIconStyle}>
                <ChildKindIcon kind={child.kind} size={15} />
              </span>
              <span style={childTitleStyle}>{child.title}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function ItemList(props: Props): ReactElement {
  const {
    t,
    libraryName,
    selectedCollection,
    query,
    items,
    itemsTotal,
    itemsLoading,
    itemsError,
    selectedTags,
    tagMode,
    sort,
    searchMode,
    selectedItemKeys,
    onSearch,
    onSearchModeChange,
    onRemoveTag,
    onRetry,
    onCycleSort,
    onOpenItem,
    onSelectItem,
    onClearSelection,
    onInsertItem,
    onInsertItems,
    onInsertFulltexts,
    onReviewItems,
    onDigestItems,
  } = props

  const name = selectionName(t, libraryName, selectedCollection)
  /** 「最近阅读」恒按最后打开时间倒序：不给标题排序入口，省得点了没反应。 */
  const recent = isRecentSelection(selectedCollection)
  const tags = [...selectedTags]
  const filtered = tags.length > 0 || query.trim() !== ''
  /** 三档口径与 Zotero 搜索框左侧一致，当前档位同时充当占位提示。 */
  const modeItems: SearchModeItem[] = [
    { value: 'titleCreatorYear', label: t('search.mode.titleCreatorYear') },
    { value: 'fields', label: t('search.mode.fields') },
    { value: 'everything', label: t('search.mode.everything') },
  ]
  const modePlaceholder = modeItems.find((item) => item.value === searchMode)?.label
    ?? t('list.searchPlaceholder')
  /** 按列表顺序取选中项，插进草稿的 chip 顺序才与眼前一致。 */
  const chosen = items.filter((item) => selectedItemKeys.has(item.key))
  const [copying, setCopying] = useState(false)
  const [copyResult, setCopyResult] = useState<{
    count: number
    style: BibliographyStyle
    skipped: ZoteroItemSummary[]
  } | null>(null)
  const selectionTooLarge = chosen.length > MAX_BIBLIOGRAPHY_ITEMS

  async function copyReferences(selection: readonly ZoteroItemSummary[], style: BibliographyStyle): Promise<void> {
    if (copying || selection.length === 0 || selection.length > MAX_BIBLIOGRAPHY_ITEMS) return
    setCopying(true)
    setCopyResult(null)
    try {
      const outcome = await copyBibliography(selection, style)
      if (!outcome.ok) {
        if (outcome.reason === 'clipboard') showToast(t('toast.copyFailed'))
        else showToast(tpl(t('bibliography.failed'), { message: outcome.message }))
        return
      }
      if (selection.length > 1 || outcome.skipped.length > 0) {
        setCopyResult({ count: outcome.count, style, skipped: outcome.skipped })
      } else {
        showToast(tpl(t('bibliography.copied'), { n: outcome.count }))
      }
    } finally {
      setCopying(false)
    }
  }

  /** 右键菜单按整批选中项生成，所有行共用同一份；单选三项、多选四项。 */
  const menuItems = itemMenuEntries(t, chosen, {
    copying,
    canReview: onReviewItems !== undefined,
    canDigest: onDigestItems !== undefined,
    canInsertFulltext: onInsertFulltexts !== undefined,
  }).map(toMenuEntry)
  const research = useWorkspace()
  const papers = papersOf(chosen)
  const single = papers.length === 1
  const card = single ? cardFor(research.entries, papers[0].key) : undefined
  if (papers.length && papers.length === chosen.length) {
    menuItems.push({ id: 'work-card', label: single ? card ? '查看精读卡片' : '生成精读卡片' : '批量生成精读卡片', icon: <ItemMenuIcon name="text"/> })
    menuItems.push({ id: 'work-matrix', label: single ? '加入证据矩阵' : '建立证据矩阵', icon: <ItemMenuIcon name="review"/> })
    if (!single && research.entries.some(w => w.kind === 'matrix' && !w.archived)) menuItems.push({id:'work-add',label:'加入已有证据矩阵'})
    if (single && related(research.entries,papers[0].key,'matrix').length) menuItems.push({id:'work-linked',label:'查看关联矩阵'})
  }

  function onMenuSelect(id: string): void {
    if (id === 'work-card') return research.open(card ? {page:'work',id:card.id} : {page:'plan',kind:'card',papers})
    if (id === 'work-add' || (single && id === 'work-matrix')) return research.open({page:'add',papers})
    if (id === 'work-matrix') return research.open({page:'plan',kind:'matrix',papers})
    if (id === 'work-linked') return research.open({page:'list',kind:'matrix',key:papers[0].key})
    if (id === ITEM_MENU_FULLTEXT) {
      onInsertFulltexts?.(chosen)
      return
    }
    if (id === ITEM_MENU_INSERT) {
      if (chosen.length === 1) onInsertItem(chosen[0])
      else onInsertItems(chosen)
      return
    }
    if (id === ITEM_MENU_DIGEST) {
      onDigestItems?.(chosen)
      return
    }
    if (id === ITEM_MENU_REVIEW) {
      onReviewItems?.(chosen)
      return
    }
    // 样式 id 才真的复制；「复制参考文献」父项只负责展开子菜单。
    if (isBibliographyStyle(id)) void copyReferences(chosen, id)
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div style={headerStyle}>
        <div style={titleRowStyle}>
          <SectionTitle title={name}>{name}</SectionTitle>
          <span style={{ flexShrink: 0, fontSize: 11.5, opacity: 0.55 }}>
            {tpl(t('list.count'), { n: itemsTotal })}
          </span>
          <div style={{ flex: 1 }} />
          {!recent && (
            <Button
              variant="ghost"
              size="sm"
              title={sortHint(t, sort)}
              aria-label={sortHint(t, sort)}
              style={sort === 'none'
                ? sortButtonStyle
                : { ...sortButtonStyle, color: SORT_ACTIVE_COLOR }}
              onClick={onCycleSort}
            >
              <SortIcon sort={sort} />
            </Button>
          )}
        </div>
        <SearchField
          value={query}
          placeholder={modePlaceholder}
          clearLabel={t('search.clear')}
          onChange={onSearch}
          modeItems={modeItems}
          mode={searchMode}
          modeLabel={t('search.modeLabel')}
          onModeChange={onSearchModeChange}
        />
        {/* 选中数只是状态提示；三个动作已全部收进右键菜单，这里不再放按钮。 */}
        {chosen.length > 1 && (
          <div style={bibliographyBarStyle}>
            <span>{tpl(t('bibliography.selected'), { n: chosen.length })}</span>
            {selectionTooLarge && (
              <span role="status">{tpl(t('bibliography.limit'), { n: MAX_BIBLIOGRAPHY_ITEMS })}</span>
            )}
          </div>
        )}
        {copyResult !== null && (
          <div style={bibliographyResultStyle}>
            <div style={bibliographyBarStyle}>
              <strong role="status">
                {tpl(t(copyResult.count === 0 ? 'bibliography.empty'
                  : copyResult.skipped.length > 0 ? 'bibliography.partial' : 'bibliography.copied'), {
                  n: copyResult.count,
                  skipped: copyResult.skipped.length,
                })}
              </strong>
              <button
                type="button"
                aria-label={t('bibliography.dismiss')}
                style={chipRemoveStyle}
                onClick={() => setCopyResult(null)}
              >×</button>
            </div>
            <div style={{ opacity: 0.7 }}>
              {bibliographyStyles(t).find(({ id }) => id === copyResult.style)?.label}
            </div>
            {copyResult.skipped.length > 0 && (
              <ul style={bibliographySkippedStyle}>
                {copyResult.skipped.map((item) => (
                  <li key={item.key}>{item.title} · {t(bibliographySkipReason(item.itemType))}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        {tags.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 4, fontSize: 11.5 }}>
            {tags.map((tag) => (
              <span key={tag} style={chipStyle} title={tag}>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{tag}</span>
                <button
                  type="button"
                  aria-label={t('tags.clear')}
                  title={t('tags.clear')}
                  onClick={() => onRemoveTag(tag)}
                  style={chipRemoveStyle}
                >
                  ×
                </button>
              </span>
            ))}
            {tags.length > 1 && (
              <span style={{ opacity: 0.6 }}>
                {t(tagMode === 'any' ? 'tags.matchAnyHint' : 'tags.matchAllHint')}
              </span>
            )}
          </div>
        )}
      </div>

      <div
        onClick={(event) => {
          if (event.target === event.currentTarget) onClearSelection()
        }}
        style={{ flex: 1, minHeight: 0, overflowX: 'hidden', overflowY: 'auto', padding: '2px 6px 8px' }}
      >
        <style>{ITEM_CSS}</style>
        {itemsError !== null && items.length === 0 ? (
          <div style={{ padding: '12px 8px', fontSize: 12.5, color: '#d29922' }}>
            <p style={{ margin: '0 0 8px' }}>{tpl(t('list.loadFailed'), { message: itemsError })}</p>
            <Button variant="outline" size="sm" onClick={onRetry}>{t('action.retry')}</Button>
          </div>
        ) : itemsLoading && items.length === 0 ? (
          <div style={hintStyle}>{t('status.loading')}</div>
        ) : items.length === 0 ? (
          <div style={hintStyle}>{t(filtered ? 'list.emptyFiltered' : 'list.empty')}</div>
        ) : (
          <>
            {items.map((item) => (
              <ItemRow
                key={item.key}
                t={t}
                item={item}
                selected={selectedItemKeys.has(item.key)}
                onSelect={onSelectItem}
                onOpen={onOpenItem}
                menuItems={menuItems}
                onMenuSelect={onMenuSelect}
              />
            ))}
            {itemsLoading && items.length > 0 && items.length < itemsTotal && (
              <div style={progressStyle} role="status">
                {tpl(t('list.loadingProgress'), { loaded: items.length, total: itemsTotal })}
              </div>
            )}
            {/* 分批加载中途失败：已到的行照旧显示，这里补一条可点重试的提示，别静默截断。 */}
            {!itemsLoading && itemsError !== null && items.length < itemsTotal && (
              <div style={partialStyle}>
                <span style={{ minWidth: 0 }}>{tpl(t('list.loadIncomplete'), { message: itemsError })}</span>
                <Button variant="outline" size="sm" onClick={onRetry}>{t('action.retry')}</Button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
