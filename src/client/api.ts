/**
 * Client 侧调 Host 端点（同源 fetch，前缀见 config.ROUTE_PREFIX）。
 *
 * 响应信封由 Host 产出：`{ok:true,data}` / `{ok:false,error}`。
 */

import type { ReviewEvidenceRecord } from '../zotero/review-evidence-types'
import type { BibliographyStyle, ZoteroBibliography } from '../zotero/bibliography'
import type {
  ExtractedTable,
  OcrPageRecord,
  TableMergePreview,
  VisualCapabilities,
  VisualContextInput,
  VisualDraft,
  VisualEngineKind,
  VisualEvidencePayload,
  VisualMode,
  VisualStructuredResult,
} from '../research/visual/types'
import type { Entry } from '../research/types'
import type { Work } from '../research/work'
import type {
  ApiFix,
  ZoteroAnnotationDraft,
  ZoteroAnnotationPatch,
  ZoteroAttachmentInfo,
  ZoteroAuthResult,
  ZoteroFulltext,
  ZoteroGroup,
  ZoteroHealth,
  JournalRankOutcome,
  JournalTagsOutcome,
  ZoteroInfoTab,
  ZoteroItemDetail,
  ZoteroItemScope,
  ZoteroItems,
  ZoteroNoteRaw,
  ZoteroNote,
  ZoteroPanelKind,
  ZoteroPanelPos,
  ZoteroPanelSize,
  ZoteroReadPosition,
  ZoteroSearchMode,
  ZoteroTags,
  ZoteroTree,
  ZoteroViewState,
  ZoteroWriteRef,
  ZoteroWriteStatus,
} from '../zotero/types'
import { getActiveLibrary, itemLibraryQuery, libraryOfItem, rememberItemLibrary } from './library'
import { createAnnotationWriteQueue } from './annotationWriteQueue'

const BASE = '/dsh-zotero/api'

/** 写端点的自定义头名（与 `src/zotero/config.ts` 的 WRITE_HEADER 同步）。 */
const WRITE_HEADER = 'x-dsh-zotero-write'

/** Host 返回的错误，携带 §6 的错误码。 */
export class ApiFailure extends Error {
  readonly code: string
  /** 有值时表示这个错误可以一键去修（页面上多一个按钮）。 */
  readonly fix?: ApiFix

  constructor(code: string, message: string, fix?: ApiFix) {
    super(message)
    this.name = 'ApiFailure'
    this.code = code
    this.fix = fix
  }
}

type QueryValue = string | number | readonly string[] | undefined
type Query = Record<string, QueryValue>

function buildUrl(action: string, query: Query = {}): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === '') continue
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== '') params.append(key, item)
      }
    } else {
      params.set(key, String(value))
    }
  }
  const search = params.toString()
  return `${BASE}/${action}${search === '' ? '' : `?${search}`}`
}

async function readEnvelope<T>(res: Response): Promise<T> {
  const payload = (await res.json().catch(() => null)) as
    | { ok: true; data: T }
    | { ok: false; error: { code: string; message: string; fix?: ApiFix } }
    | null
  if (payload === null) throw new ApiFailure('internal_error', `Host 返回了非 JSON 响应（HTTP ${res.status}）`)
  if (!payload.ok) throw new ApiFailure(payload.error.code, payload.error.message, payload.error.fix)
  return payload.data
}

async function get<T>(action: string, query: Query = {}, signal?: AbortSignal): Promise<T> {
  let res: Response
  try {
    res = await fetch(buildUrl(action, query), { signal })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new ApiFailure('network_error', `无法访问 Host 端点：${message}`)
  }
  return readEnvelope<T>(res)
}

/**
 * 写端点的文库上下文。
 *
 * 带条目 key 的写（笔记 / 标注 / 打开 Zotero）按「条目所在文库」，其余按当前
 * 浏览的文库 —— 详情 tab 里的写操作可能发生在用户切回别的文库之后。
 */
function bodyLibrary(body: unknown): string {
  const record = body as Record<string, unknown> | null
  if (typeof record?.library === 'string') return record.library
  const key = typeof record?.key === 'string'
    ? record.key
    : typeof record?.parentItem === 'string'
      ? record.parentItem
      : null
  return key === null ? getActiveLibrary() : libraryOfItem(key)
}

/**
 * 打写端点。
 *
 * Host 对写请求同时要求 JSON content-type 和自定义头，缺一个就 403 —— 这两样
 * 也正是「本插件的界面在操作」的证明，跨源网页凑不出来（要先过 CORS 预检）。
 */
async function post<T>(action: string, body: unknown, signal?: AbortSignal): Promise<T> {
  let res: Response
  try {
    res = await fetch(buildUrl(action, { library: bodyLibrary(body) }), {
      method: 'POST',
      headers: { 'content-type': 'application/json', [WRITE_HEADER]: '1' },
      body: JSON.stringify(body),
      signal,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new ApiFailure('network_error', `无法访问 Host 端点：${message}`)
  }
  return readEnvelope<T>(res)
}

export function fetchHealth(): Promise<ZoteroHealth> {
  return get<ZoteroHealth>('health')
}

export function fetchTree(signal?: AbortSignal): Promise<ZoteroTree> {
  return get<ZoteroTree>('tree', { library: getActiveLibrary() }, signal)
}

/** 指定文库的分类树（展开群组节点时懒加载用，不改「当前文库」）。 */
export function fetchLibraryTree(library: string, signal?: AbortSignal): Promise<ZoteroTree> {
  return get<ZoteroTree>('tree', { library }, signal)
}

/** 用户可访问的群组文库（只读）。 */
export function fetchGroups(signal?: AbortSignal): Promise<ZoteroGroup[]> {
  return get<ZoteroGroup[]>('groups', {}, signal)
}

export function fetchItems(
  query: {
    /** 文库标识；缺省 = 当前浏览的文库。 */
    library?: string
    scope?: ZoteroItemScope
    collectionKey?: string
    /** 已保存搜索的 key：与 scope / collectionKey 互斥。 */
    searchKey?: string
    q?: string
    /** 搜索框左侧三档：标题 / 所有字段与标签 / 所有内容。 */
    qmode?: ZoteroSearchMode
    tags?: readonly string[]
    tagMode?: 'all' | 'any'
    /** 排序字段；目前只支持按标题。 */
    sort?: 'title'
    direction?: 'asc' | 'desc'
    limit?: number
    offset?: number
  } = {},
  signal?: AbortSignal,
): Promise<ZoteroItems> {
  const { tags, ...rest } = query
  // Host 侧标签参数名是 `tag`（AND 靠重复出现，OR 由 Host 拼成 `A || B`）。
  return get<ZoteroItems>(
    'items',
    { library: getActiveLibrary(), ...rest, ...(tags === undefined ? {} : { tag: tags }) },
    signal,
  )
}

export function fetchTags(signal?: AbortSignal): Promise<ZoteroTags> {
  return get<ZoteroTags>('tags', { library: getActiveLibrary() }, signal)
}

/** 当前范围（分类子树 / 虚拟分类 + 搜索词）内的标签用量。 */
export function fetchTagUsage(
  query: {
    library?: string
    scope?: ZoteroItemScope
    collectionKeys?: readonly string[]
    q?: string
    qmode?: ZoteroSearchMode
  } = {},
  signal?: AbortSignal,
): Promise<ZoteroTags> {
  const { collectionKeys, ...rest } = query
  // Host 侧参数名是 `collectionKey`（子树靠重复出现传多个 key）。
  return get<ZoteroTags>(
    'tag-usage',
    {
      library: getActiveLibrary(),
      ...rest,
      ...(collectionKeys === undefined ? {} : { collectionKey: collectionKeys }),
    },
    signal,
  )
}

export async function fetchItem(key: string, style = 'apa', signal?: AbortSignal, library = libraryOfItem(key)): Promise<ZoteroItemDetail> {
  const detail = await get<ZoteroItemDetail>('item', { key, style, library }, signal)
  // 附件详情中的父文献与笔记可能未在列表出现；切库后仍须向原文库保存。
  if (detail.noteParentItem) rememberItemLibrary(detail.noteParentItem, library)
  for (const note of detail.notes) rememberItemLibrary(note.key, library)
  for (const annotation of detail.annotations) rememberItemLibrary(annotation.key, library)
  return { ...detail, library }
}

export function fetchBibliography(
  keys: readonly string[],
  style: BibliographyStyle,
  signal?: AbortSignal,
): Promise<ZoteroBibliography> {
  const first = keys[0]
  return get('bibliography', {
    key: keys,
    style,
    ...(first === undefined ? { library: getActiveLibrary() } : itemLibraryQuery(first)),
  }, signal)
}

export function fetchFulltext(key: string, signal?: AbortSignal, library?: string): Promise<ZoteroFulltext | null> {
  return get<ZoteroFulltext | null>('fulltext', { key, ...(library === undefined ? itemLibraryQuery(key) : { library }) }, signal)
}

export function fetchReviewEvidence(run: string, id: string): Promise<ReviewEvidenceRecord | null> {
  return get('review-evidence', { run, id })
}

export function saveReviewEvidence(run: string, records: readonly ReviewEvidenceRecord[], signal: AbortSignal): Promise<unknown> {
  return post('review-evidence-save', { run, records }, signal)
}

/** 附件文件地址；直接交给 PDF.js / Word 渲染器按 Range 取流。 */
export function fileUrl(key: string, library = libraryOfItem(key)): string {
  return buildUrl('file', { key, library })
}

/**
 * 附件可读性探测。
 *
 * 文件流的失败只会给 pdf.js 一个 HTTP 状态码，真正的原因（文件不存在 /
 * 无权限 / 没有本地文件）在这个端点里以 `ApiFailure.message` 给出。
 */
export function fetchAttachmentInfo(key: string, signal?: AbortSignal): Promise<ZoteroAttachmentInfo> {
  return get<ZoteroAttachmentInfo>('attachment-info', { key, ...itemLibraryQuery(key) }, signal)
}

/**
 * 网页快照的目录形地址，直接作为 iframe 的 `src`。
 *
 * 尾斜杠必须在：浏览器按它解析快照里的相对资源。`library` 放在斜杠之后
 * （`/…/<key>/?library=…`），不影响这个相对解析。
 */
export function snapshotUrl(key: string, library = libraryOfItem(key)): string {
  const query = library === '' ? '' : `?library=${encodeURIComponent(library)}`
  return `/dsh-zotero/snapshot/${encodeURIComponent(key)}/${query}`
}

/** 用系统 Zotero 打开条目、附件页、分类或已保存搜索；`library` 只唤起主窗口。 */
export type OpenInZoteroInput =
  | { kind: 'item' | 'collection' | 'search'; key: string }
  | { kind: 'attachment'; key: string; page?: number }
  | { kind: 'library'; library?: string }

export async function openInZotero(input: OpenInZoteroInput): Promise<void> {
  await post<{ opened: boolean }>('open-in-zotero', input)
}

/**
 * 在默认浏览器里打开期刊查询页。
 *
 * 站点白名单在 Host 侧（`router.ts` 的 `ALLOWED_EXTERNAL_HOSTS`），客户端不再
 * 校验一遍：两处各写一份迟早会漂移，而真正的安全边界本来就在 Host。
 */
export async function openJournalUrl(url: string): Promise<void> {
  await post<{ opened: boolean }>('open-url', { url })
}

/**
 * 打开「去那儿修」的系统面板。
 *
 * 目前只支持 macOS 的「文件与文件夹」授权：插件读不到 Zotero 附件时，最需要
 * 用户动手的那一步就在那里，让他在系统设置里翻半天不如给个按钮。
 */
export async function openSystemSettings(target: ApiFix): Promise<void> {
  await post<{ opened: boolean }>('open-settings', { target })
}

/** 写通道当前状态（开关 + 内存里有没有 key）。 */
export function fetchWriteStatus(signal?: AbortSignal): Promise<ZoteroWriteStatus> {
  return get<ZoteroWriteStatus>('auth-status', {}, signal)
}

/**
 * 申请 Zotero 写权限。
 *
 * Zotero 会弹框并**挂住本请求直到用户点按钮**，调用方须在等待期间禁用按钮：
 * 重复触发会撞上 Zotero 每分钟 5 次的授权限流。
 */
export function authorizeWrites(signal?: AbortSignal): Promise<ZoteroAuthResult> {
  return post<ZoteroAuthResult>('authorize', {})
}

// ---- 阅读位置 ---------------------------------------------------------------

/**
 * 某附件上次读到第几页（0 基）；两边都没记录时为 `null`。
 *
 * Host 会合并「Zotero 自己记的」与「本插件记的」，取较新的那份。
 */
export function fetchReadPosition(key: string, signal?: AbortSignal): Promise<ZoteroReadPosition | null> {
  return get<ZoteroReadPosition | null>('read-position', { key }, signal)
}

/** 记下本插件读到第几页（0 基）。写不回 Zotero，只在插件自己的存储里留一份。 */
export function saveReadPosition(input: { key: string; pageIndex: number }): Promise<ZoteroReadPosition> {
  return post<ZoteroReadPosition>('read-position-save', input)
}

// ---- 视图状态（信息浮层开合 + 浮层几何）-------------------------------------

/** 一条浮层几何改动：只带这次真的动过的那一项。 */
export interface PanelBoxPatch {
  itemKey: string
  kind: ZoteroPanelKind
  pos?: ZoteroPanelPos
  size?: ZoteroPanelSize
}

export interface ViewStatePatch {
  infoTab?: ZoteroInfoTab
  /** 信息浮层六块的开合，整表替换。 */
  sections?: Record<string, boolean>
  /** 目录 / 信息浮层的几何，逐条合并。 */
  boxes?: PanelBoxPatch[]
}

/** 本机存下来的视图状态；Host 不可达时调用方退回默认值。 */
export function fetchViewState(signal?: AbortSignal): Promise<ZoteroViewState> {
  return get<ZoteroViewState>('view-state', {}, signal)
}

/** 落盘一次视图状态改动（`view-state.json`，与阅读进度同一个文件）。 */
export function saveViewState(patch: ViewStatePatch): Promise<{ saved: boolean }> {
  return post<{ saved: boolean }>('view-state-save', patch)
}

// ---- 笔记 -------------------------------------------------------------------

/**
 * 笔记的原始 HTML（未清洗、未截断），编辑器的初始值。
 *
 * 详情里那份 `note.html` 是展示用的：属性被剥过、超长被切过，拿它回写等于毁数据。
 */
export function fetchNoteRaw(key: string, signal?: AbortSignal, library = libraryOfItem(key)): Promise<ZoteroNoteRaw> {
  return get<ZoteroNoteRaw>('note-raw', { key, library }, signal)
}

/** 新建子笔记或独立笔记；`note` 是 HTML，独立笔记可显式固定文库。 */
export async function createNote(input: { parentItem: string | null; note: string; library?: string }): Promise<ZoteroWriteRef> {
  const library = input.library ?? (input.parentItem === null ? getActiveLibrary() : libraryOfItem(input.parentItem))
  const created = await post<ZoteroWriteRef>('note-create', input)
  // 自动创建后可能立即排队更新，此时详情刷新尚未返回。
  rememberItemLibrary(created.key, library)
  return created
}

export async function fetchNotes(input: { library: string; q: string; offset: number; limit: number }, signal?: AbortSignal): Promise<{ notes: ZoteroNote[]; total: number }> {
  const result = await get<{ notes: ZoteroNote[]; total: number }>('notes', input, signal)
  for (const note of result.notes) rememberItemLibrary(note.key, input.library)
  return result
}

/** 替换笔记正文。`version` 必须是面板里那条笔记当前的版本，否则 Host 会报「已被改动」。 */
export function updateNote(input: { key: string; version: number; note: string; library?: string }): Promise<ZoteroWriteRef> {
  return post<ZoteroWriteRef>('note-update', input)
}

/** 删除笔记。硬删，不进回收站。 */
export function deleteNote(input: { key: string; version: number }): Promise<ZoteroWriteRef> {
  return post<ZoteroWriteRef>('note-delete', input)
}

export function updateItemTag(input: { key: string; operation: 'add' | 'edit' | 'delete'; oldTag?: string; newTag?: string }): Promise<{ tags: string[]; version: number | null }> {
  // 标注本身也是条目：标签写入与评论自动保存共用队列和写回版本。
  return enqueueAnnotationWrite(`${libraryOfItem(input.key)}:${input.key}`, 0,
    () => post<{ tags: string[]; version: number | null }>('item-tag', input))
}

export function updateItemCollection(input: { key: string; operation: 'add' | 'remove' | 'create' | 'rename' | 'delete'; collectionKey?: string; parentKey?: string | false; name?: string }): Promise<{ collections?: string[]; collectionKey?: string }> {
  return post('item-collection', input)
}

// ---- 标注 -------------------------------------------------------------------

/**
 * 局部改一条标注（色 / 评论 / 高亮↔划线 / 页码 / 标签）。
 *
 * 只发想改的字段，Host 按字段 PATCH；标签是整表替换，所以要给全表。
 */
const enqueueAnnotationWrite = createAnnotationWriteQueue()

export function patchAnnotation(input: {
  key: string
  version: number
  patch: ZoteroAnnotationPatch
}): Promise<ZoteroWriteRef> {
  return enqueueAnnotationWrite(`${libraryOfItem(input.key)}:${input.key}`, input.version,
    (version) => post<ZoteroWriteRef>('annotation-patch', { ...input, version }))
}

/** 删除标注。硬删，不进回收站。 */
export function deleteAnnotation(input: { key: string; version: number }): Promise<ZoteroWriteRef> {
  return enqueueAnnotationWrite(`${libraryOfItem(input.key)}:${input.key}`, input.version,
    (version) => post<ZoteroWriteRef>('annotation-delete', { ...input, version }))
}

/**
 * 在附件下新建标注（选区跨页时一次多条）。
 *
 * 单请求批量：一次授权可能被首个写请求消耗掉，逐条发会在中途失去写权限。
 */
export function createAnnotations(input: {
  parentItem: string
  annotations: ZoteroAnnotationDraft[]
}): Promise<ZoteroWriteRef[]> {
  return post<ZoteroWriteRef[]>('annotation-create', input)
}

// ---- 划词翻译 ---------------------------------------------------------------

/** 引擎取值；与 Host `TranslateProvider`、设置页下拉、浮层下拉同步。 */
export type TranslateProvider = 'bing' | 'deepseek'

/** 译文与实际使用的引擎（失败不回退，因此恒等于本次请求的引擎）。 */
export interface TranslateResult {
  text: string
  provider: TranslateProvider
  target: string
}

/** 单次翻译的可选覆盖：引擎由译文浮层临时指定，缺省时 Host 读设置里的默认引擎。 */
export interface TranslateOptions {
  provider?: TranslateProvider
  signal?: AbortSignal
}

/**
 * 翻译一段选区文本。
 *
 * 引擎与目标语言默认由 Host 读设置决定（含按原文语种自动判向）；只有用户在浮层里
 * 临时切换引擎时才传 `provider` 覆盖 —— 长期默认值仍只有设置页一个来源。
 * 请求经 Host 代理：webview 直连微软端点会被 CORS 挡掉。
 */
export function translateSelection(text: string, options: TranslateOptions = {}): Promise<TranslateResult> {
  return post<TranslateResult>('translate', { text, provider: options.provider }, options.signal)
}

// 期刊等级与归一标签的类型统一定义于 zotero/types.ts，Host 与 Client 共用。
export type {
  JournalRank,
  JournalRankOutcome,
  JournalTags,
  JournalTagsOutcome,
} from '../zotero/types'

/**
 * 按刊名查期刊等级。
 *
 * 必须走 Host：渲染层直连 easyScholar 会被 CORS 挡，密钥也不该落到这里。
 */
export function fetchJournalRank(
  publicationName: string,
  signal?: AbortSignal,
): Promise<JournalRankOutcome> {
  return post<JournalRankOutcome>('journal-rank', { publicationName }, signal)
}

/**
 * 按刊名查归一标签：Style 结果 → 本插件缓存 → easyScholar 接口。
 *
 * 命中 Style 或缓存时不会打接口；接口查到后会写回本地缓存，供列表下次直接渲染。
 */
export function fetchJournalTags(
  publicationName: string,
  signal?: AbortSignal,
): Promise<JournalTagsOutcome> {
  return post<JournalTagsOutcome>('journal-tags', { publicationName }, signal)
}

export async function researchEvidence<T>(library: string, args: Record<string, unknown>, signal?: AbortSignal) {
  const result = await post<T>('research-evidence', { ...args, library }, signal)
  if (args.action === 'save' || args.action === 'remove' || (args.action === 'edit' && ('archived' in args || 'status' in args))) {
    document.dispatchEvent(new CustomEvent('dsh-zotero:evidence-change', { detail: library }))
  }
  return result
}

export function researchWork<T>(library: string, args: Record<string, unknown>, signal?: AbortSignal) {
  return post<T>('research-work', { ...args, library }, signal)
}

// ---- P1-03 图表、公式解读与扫描件识别 ---------------------------------------

export function fetchVisualCapabilities(signal?: AbortSignal): Promise<VisualCapabilities> {
  return get<VisualCapabilities>('visual-capabilities', { library: getActiveLibrary() }, signal)
}

export function visualBlobUrl(sha256: string, library = getActiveLibrary()): string {
  return buildUrl('visual-blob', { sha256, library })
}

export function fetchVisualDrafts(paperKey?: string, library = getActiveLibrary(), signal?: AbortSignal): Promise<VisualDraft[]> {
  return get<VisualDraft[]>('visual-draft', { paperKey, library }, signal)
}

export function analyzeVisual(
  input: {
    library: string
    sessionId?: string
    mode: VisualMode
    engine: VisualEngineKind
    imageBase64: string
    anchor: unknown
    context?: VisualContextInput
    explicitExternalConsent?: boolean
    model?: string
  },
  signal?: AbortSignal,
): Promise<VisualDraft> {
  return post<VisualDraft>('visual-analyze', input, signal)
}

export function mergeVisualTable(
  input: {
    library: string
    draftId: string
    action: 'preview' | 'confirm'
    continuationImageBase64?: string
    continuationAnchor?: unknown
    continuationContext?: VisualContextInput
    engine?: VisualEngineKind
    explicitExternalConsent?: boolean
    continuationTable?: ExtractedTable
  },
  signal?: AbortSignal,
): Promise<{ preview: TableMergePreview; continuationTable: ExtractedTable; draft?: VisualDraft }> {
  return post('visual-merge-table', input, signal)
}

export function saveVisualDraft(
  library: string,
  id: string,
  editedResult: VisualStructuredResult,
  signal?: AbortSignal,
): Promise<VisualDraft> {
  return post<VisualDraft>('visual-draft-save', { library, id, editedResult }, signal)
}

export async function commitVisual(
  input: {
    library: string
    draftId: string
    editedResult?: VisualStructuredResult
    paperTitle?: string
    tags?: string[]
    purpose?: string
    judgment?: string
    status?: 'pending' | 'confirmed'
    cellFocus?: VisualEvidencePayload['cellFocus']
    targetWork?: {
      id: string
      rev: number
      rowId: string
      field: string
      value?: string
      valueOrigin?: 'reported' | 'visual_estimate'
      markChartPending?: boolean
      cellFocus?: VisualEvidencePayload['cellFocus']
    }
  },
  signal?: AbortSignal,
): Promise<{ draft: VisualDraft; evidence: Entry; work?: Work }> {
  const result = await post<{ draft: VisualDraft; evidence: Entry; work?: Work }>('visual-commit', input, signal)
  document.dispatchEvent(new CustomEvent('dsh-zotero:evidence-change', { detail: input.library }))
  return result
}

export function fetchOcrPages(
  attachmentKey: string,
  library = getActiveLibrary(),
  version?: number,
  signal?: AbortSignal,
): Promise<OcrPageRecord[]> {
  return get<OcrPageRecord[]>('visual-ocr-pages', { attachmentKey, library, version }, signal)
}
