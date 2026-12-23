/**
 * Zotero 本地 API 客户端（只读）。
 *
 * 全部走 Node 全局 `fetch`；无鉴权（本地 API 的读端点不需要），
 * 失败统一归一化为 {@link ZoteroError}，由 router 转成 §6 的错误码。
 *
 * 实测要点（本机 Zotero 10.0.6 / Zotero-API-Version 3）：
 * - 列表端点的总数在响应头 `Total-Results` 里。
 * - 顶层条目本身可能是附件（直接导入的 PDF），此时 `itemType === 'attachment'`。
 * - 附件大小来自 `links.enclosure.length`（`data` 里没有 size）。
 * - `/collections/<key>/items?format=bib` 返回**空** csl-bib-body；
 *   要拿整目录引用必须走 `/items?itemKey=a,b&format=bib`（每批 ≤ 50）。
 * - `?include=bib` 会让响应**丢掉 `data`**，因此条目详情与 bib 必须分两次请求。
 */

import { createHash } from 'node:crypto'
import { open, stat } from 'node:fs/promises'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { anchorAnnotations, type RawAnnotation } from './annotations.js'
import { parsePdfPosition } from './pdf-position.js'
import { isBibliographicItem, type BibliographyStyle, type ZoteroBibliography } from './bibliography.js'
import {
  currentGroupId,
  currentLibrary,
  getSettings,
  libraryBase,
  MCP_CALL_TIMEOUT_MS,
  zoteroProbeUrl,
} from './config.js'
import { readZoteroPaths } from './prefs.js'
import { itemURIFromLinks } from './item-uri.js'
import { tagsForSummary } from './journal-tags.js'
import type {
  ApiErrorCode,
  ApiFix,
  ZoteroAnnotation,
  ZoteroAnnotationState,
  ZoteroAttachment,
  ZoteroAttachmentFile,
  ZoteroChildAttachment,
  ZoteroChildKind,
  ZoteroCollection,
  ZoteroFulltext,
  ZoteroGroup,
  ZoteroHealth,
  ZoteroItemDetail,
  ZoteroItemScope,
  ZoteroItemSummary,
  ZoteroNote,
  ZoteroNoteRaw,
  ZoteroReadPosition,
  ZoteroRelatedItem,
  ZoteroSavedSearch,
  ZoteroSearchMode,
  ZoteroTag,
  ZoteroTagRef,
  ZoteroTags,
} from './types.js'

/** 归一化后的 Zotero 访问错误。 */
export class ZoteroError extends Error {
  readonly code: ApiErrorCode
  /** 可一键执行的修复动作；有值时前端会多出一个「去修复」按钮。 */
  readonly fix?: ApiFix

  constructor(code: ApiErrorCode, message: string, fix?: ApiFix) {
    super(message)
    this.name = 'ZoteroError'
    this.code = code
    this.fix = fix
  }
}

// ---- 原始响应形状（只声明用到的字段） --------------------------------------

interface RawCreator {
  name?: string
  firstName?: string
  lastName?: string
  creatorType?: string
}

interface RawTag {
  tag?: string
  /** 条目 `data.tags` 上的类型（0 自动标签，1 手动标签）；`/tags` 端点在 `meta.type`。 */
  type?: number
  meta?: {
    /** 0 自动标签，1 手动标签。 */
    type?: number
    numItems?: number
  }
}

interface RawItemData {
  itemType?: string
  /** 条目版本：写操作的并发前置条件。顶层 `raw.version` 的兜底来源。 */
  version?: number
  title?: string
  abstractNote?: string
  date?: string
  publicationTitle?: string
  /** 期刊 ISSN；Zotero 里多值以空格分隔，单值也可能没有连字符。 */
  ISSN?: string
  /** 期刊缩写，`J. Am. Chem. Soc.` 这种形态。 */
  journalAbbreviation?: string
  /**
   * 自由文本备注。Zotero 官方没有影响因子 / 分区 / 被引字段，社区插件一律写这里，
   * 所以它也是本插件唯一能读到这类指标的通道（只读，不回写）。
   */
  extra?: string
  url?: string
  DOI?: string
  creators?: RawCreator[]
  tags?: RawTag[]
  collections?: string[]
  contentType?: string
  filename?: string
  /** 附件形态：`imported_file` / `linked_file` / `imported_url` / `linked_url`。 */
  linkMode?: string
  /**
   * 链接附件的路径，只有 `linkMode: linked_file` 才有。
   *
   * 相对路径以 `attachments:` 开头，由 Zotero 的「链接附件基础目录」补全 ——
   * 这个补全过程只在 Zotero 进程里发生，本地 API 的 `links.enclosure` 可能因此
   * 缺席，插件拿不到绝对路径。
   */
  path?: string
  /** 笔记正文（HTML），仅 `itemType === 'note'` 有。 */
  note?: string
  /** 标注所属附件，仅 `itemType === 'annotation'` 有。 */
  parentItem?: string | false
  /** 附件最后阅读时间（Unix 秒）；本地 API 在附件 JSON 里直接给出。 */
  lastRead?: number
  /** 关联关系：谓词 → 条目 URI（`dc:relation` 即信息栏的「相关」）。 */
  relations?: Record<string, string[] | string>
  annotationType?: string
  annotationText?: string
  annotationComment?: string
  annotationColor?: string
  annotationPageLabel?: string
  annotationSortIndex?: string
  /** PDF 几何或网页选择器的 JSON 字符串；PDF 墨迹使用 paths 而非 rects。 */
  annotationPosition?: string
  dateAdded?: string
  dateModified?: string
}

interface RawEnclosure {
  href?: string
  type?: string
  title?: string
  length?: number
}

interface RawItem {
  key: string
  version?: number
  meta?: {
    creatorSummary?: string
    parsedDate?: string
    numChildren?: number
    numItems?: number
  }
  links?: {
    self?: { href?: string }
    alternate?: { href?: string }
    enclosure?: RawEnclosure
  }
  data?: RawItemData
}

/** `/groups` 的元素：只有识别信息，没有成员与权限。 */
interface RawGroup {
  id?: number
  meta?: { numItems?: number }
  data?: { id?: number; name?: string }
}

/** `/searches` 的元素：只用到 key 与 name。 */
interface RawSearch {
  key: string
  data?: { name?: string; deleted?: boolean | number }
}

// ---- 底层请求 ---------------------------------------------------------------

function shortMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 把连接失败转为面向普通用户的提示，避免直接暴露本地端口与 `fetch failed`。 */
export function zoteroUnreachableMessage(error: unknown): string {
  if (error instanceof Error && error.name === 'TimeoutError') {
    return '连接 Zotero 超时，请确认 Zotero 桌面应用仍在运行且未卡顿，然后重试。'
  }
  return '无法连接到 Zotero，请先打开 Zotero 桌面应用后重试。如果已打开，请检查 Zotero「设置 → 高级 → 其他」中的「允许本机其他应用与 Zotero 通信」是否已勾选。'
}

async function request(url: string): Promise<Response> {
  let res: Response
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(getSettings().requestTimeoutMs) })
  } catch (error) {
    throw new ZoteroError('zotero_unreachable', zoteroUnreachableMessage(error))
  }
  if (res.status === 403) {
    throw new ZoteroError(
      'zotero_disabled',
      'Zotero 本地 API 未开放：请在 Zotero「设置 → 高级 → 其他」中勾选「允许本机其他应用与 Zotero 通信」。',
    )
  }
  if (res.status === 404) {
    throw new ZoteroError('zotero_not_found', `Zotero 中找不到该资源（404）：${url}`)
  }
  if (!res.ok) {
    throw new ZoteroError('bad_request', `Zotero 本地 API 返回 ${res.status} ${res.statusText}`)
  }
  return res
}

async function requestJson<T>(url: string): Promise<{ body: T; total: number | null }> {
  const res = await request(url)
  const raw = (await res.json()) as T
  const totalHeader = res.headers.get('total-results')
  const total = totalHeader === null ? null : Number.parseInt(totalHeader, 10)
  return { body: raw, total: Number.isNaN(total as number) ? null : total }
}

async function requestText(url: string): Promise<{ body: string; total: number | null }> {
  const res = await request(url)
  const body = await res.text()
  const totalHeader = res.headers.get('total-results')
  const total = totalHeader === null ? null : Number.parseInt(totalHeader, 10)
  return { body, total: Number.isNaN(total as number) ? null : total }
}

function encode(value: string): string {
  return encodeURIComponent(value)
}

// ---- 归一化辅助 -------------------------------------------------------------

function creatorName(creator: RawCreator): string {
  if (creator.name) return creator.name
  const parts = [creator.lastName, creator.firstName].filter(Boolean)
  return parts.join(', ')
}

function yearOf(meta: RawItem['meta'], data: RawItemData): string {
  const parsed = meta?.parsedDate
  if (parsed && /^\d{4}/.test(parsed)) return parsed.slice(0, 4)
  if (data.date && /^\d{4}/.test(data.date)) return data.date.slice(0, 4)
  return ''
}

/**
 * 不适合当作「一行元数据」下发的键。
 *
 * 分三类：条目自身的标识（`key` / `version` / `itemType`）、子结构（`creators` /
 * `tags` / `collections` / `relations` / 标注系列字段）、以及由 Client 单独成块渲染
 * 的字段（标题进浮层标题栏、摘要与 extra 各有自己的区块）。除此之外凡是标量，
 * 一律原样交给面板 —— Zotero 的字段集随版本增加，Host 侧不做白名单才不会漏。
 */
const STRUCTURAL_KEYS = new Set([
  'key',
  'version',
  'itemType',
  'creators',
  'tags',
  'collections',
  'relations',
  'deleted',
  'inPublications',
  'parentItem',
  'note',
  'annotationType',
  'annotationText',
  'annotationComment',
  'annotationColor',
  'annotationPageLabel',
  'annotationSortIndex',
  'annotationPosition',
  'annotationAuthorName',
  'annotationIsExternal',
])

/**
 * 除结构化字段外的全部标量字段（键 = Zotero 字段 id，如 `publisher` / `pages`）。
 *
 * 只在 Host 侧做「是不是标量」的判断，顺序与文案都留给 Client：面板要按 Zotero
 * 信息栏的次序排，而那份次序是纯展示问题，改它不该动构建产物。
 */
function itemFieldMap(data: RawItemData): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [id, value] of Object.entries(data as unknown as Record<string, unknown>)) {
    if (STRUCTURAL_KEYS.has(id)) continue
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed !== '') out[id] = trimmed
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out[id] = String(value)
    }
  }
  return out
}

function attachmentTitle(raw: RawItem): string {
  return raw.data?.title || raw.data?.filename || '(无标题附件)'
}

/** 单次解析的相关条目上限：本地 API 一次 `itemKey` 查询最多 50 个 key。 */
const RELATED_MAX = 20

/** 条目 URI 尾部的 key（`http://zotero.org/users/1/items/ABCD2345`）。 */
const ITEM_URI_KEY = /\/items\/([A-Z0-9]{8})(?:$|[/?#])/u

/**
 * `data.relations` 里 `dc:relation` 指向的条目 key。
 *
 * 只认这一个谓词：`owl:sameAs` 之类是别的语义（同一文献在别库的副本），
 * 混进来会让「相关」冒出用户没建过的条目。
 */
function relatedItemKeys(relations: RawItemData['relations']): string[] {
  const uris = relations?.['dc:relation']
  const list = typeof uris === 'string' ? [uris] : Array.isArray(uris) ? uris : []
  const keys = new Set<string>()
  for (const uri of list) {
    if (typeof uri !== 'string') continue
    const match = ITEM_URI_KEY.exec(uri)
    if (match !== null) keys.add(match[1])
  }
  return [...keys].slice(0, RELATED_MAX)
}

/**
 * 相关条目：只取标题与类型，够面板列一行。
 *
 * `/items?itemKey=` 会把命中条目的子条目（附件 / 标注 / 笔记）一并带出来，
 * 所以必须按 key 回查、只保留请求的那几条。查不到的（别库条目 / 已删除）
 * 静默跳过：相关只是附加信息，不能因为它拖垮整份详情。
 */
async function getRelatedItems(relations: RawItemData['relations'], selfKey: string): Promise<ZoteroRelatedItem[]> {
  const keys = relatedItemKeys(relations).filter((key) => key !== selfKey)
  if (keys.length === 0) return []
  try {
    const { body } = await requestJson<RawItem[]>(
      `${libraryBase()}/items?itemKey=${keys.join(',')}&includeTrashed=1&limit=100`,
    )
    const found = new Map((Array.isArray(body) ? body : []).map((raw) => [raw.key, raw] as const))
    const out: ZoteroRelatedItem[] = []
    for (const key of keys) {
      const raw = found.get(key)
      if (raw === undefined) continue
      const itemType = raw.data?.itemType ?? ''
      out.push({
        key,
        title: raw.data?.title || (itemType === 'note' ? noteTitle(raw.data?.note ?? '') : attachmentTitle(raw)),
        itemType,
      })
    }
    return out
  } catch {
    return []
  }
}

function toAttachment(raw: RawItem): ZoteroAttachment {
  return {
    uri: itemURIFromLinks(raw.links),
    key: raw.key,
    title: attachmentTitle(raw),
    filename: raw.data?.filename ?? '',
    contentType: raw.data?.contentType ?? '',
    // 本地 API 只在 links.enclosure.length 上暴露大小；缺失时记 0。
    size: raw.links?.enclosure?.length ?? 0,
  }
}

/**
 * 列表行子项的图标分类。
 *
 * 只认 Zotero 子条目 JSON 里现成的字段，不额外请求详情：
 * - `note` 是子笔记（itemType 就是 note，不是附件）；
 * - PDF 看规范化后的 MIME，MIME 缺失时按文件名后缀兜底；
 * - `linked_url` 是「链接到网页」，与 `imported_url` 存下来的网页快照分开画；
 * - HTML / XHTML 一律按快照（Zotero 的 SingleFile 快照就是本地 HTML）；
 * - 其余附件（Word / 图片 / 音频 / EPUB …）统一用通用文件图标。
 */
function childKind(raw: RawItem): ZoteroChildKind {
  const data = raw.data ?? {}
  if (data.itemType === 'note') return 'note'
  const filename = data.filename ?? ''
  const mime = normalizeContentType(data.contentType ?? '', filename)
  if (mime === 'application/pdf' || /\.pdf$/iu.test(filename)) return 'pdf'
  if (data.linkMode === 'linked_url') return 'webpage'
  if (
    mime === 'text/html'
    || mime === 'application/xhtml+xml'
    || /\.x?html?$/iu.test(filename)
  ) return 'snapshot'
  return 'file'
}

/** 子项标题：笔记没有 title 字段，跟顶层摘要行一样取正文首段。 */
function childTitle(raw: RawItem): string {
  const data = raw.data ?? {}
  return data.itemType === 'note' ? noteTitle(data.note ?? '') : attachmentTitle(raw)
}

// ---- 笔记正文清洗 ------------------------------------------------------------

/**
 * 笔记正文清洗。
 *
 * Zotero 的笔记 HTML 里塞了大量冗余标记，必须处理后再交给前端渲染：
 * - `data-citation-items`：整份被引条目的 JSON（URL 编码），单条笔记能占几 KB；
 * - `data-pid` / `data-first-child` 等 ProseMirror 内部标记；
 * - `data-original-token` / `data-rawwidth` 等图片内部属性。
 *
 * 同时去掉脚本类标签与事件属性，避免正文里的原始 HTML 被直接注入 DOM。
 * 图片的 `src` 保留（外链图），并去掉 `data-original-token` 等冗余属性。
 */
const NOTE_BLOCKED_TAGS = /<(script|style|noscript|iframe|object|embed)\b[\s\S]*?<\/\1\s*>/giu
/** 无闭合标签的阻塞元素（base / link / meta 等）。 */
const NOTE_BLOCKED_VOID = /<\/?(?:base|link|meta)\b[^>]*>/giu
const NOTE_EVENT_ATTR = /\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/giu
const NOTE_DATA_ATTR = /\s+data-[a-z-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/giu
const NOTE_JS_URL = /\s+(?:href|src)\s*=\s*(?:"javascript:[^"]*"|'javascript:[^']*'|javascript:[^\s>]+)/giu

/** 笔记正文最大字节数，超出截断。 */
const NOTE_MAX_BYTES = 200 * 1024

/** HTML 实体解码表（用字符码拼装，避免源码里直接写实体被二次解码）。 */
const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: String.fromCharCode(38),
  lt: String.fromCharCode(60),
  gt: String.fromCharCode(62),
  quot: String.fromCharCode(34),
  apos: String.fromCharCode(39),
}

/** 解码 HTML 实体（命名实体 + 数字实体）。 */
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/giu, (match, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : match
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : match
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match
  })
}

/** 去标签后取纯文本（用于笔记标题摘要）。 */
export function toPlainText(html: string): string {
  return decodeEntities(
    html
      .replace(/<[^>]*>/gu, ' ')
      .replace(/&nbsp;/giu, ' '),
  )
    .replace(/\s+/gu, ' ')
    .trim()
}

/** 清洗笔记正文 HTML。 */
export function sanitizeNoteHtml(html: string): string {
  return html
    .replace(NOTE_BLOCKED_TAGS, '')
    .replace(NOTE_BLOCKED_VOID, '')
    .replace(NOTE_EVENT_ATTR, '')
    .replace(NOTE_JS_URL, '')
    .replace(NOTE_DATA_ATTR, '')
    // 笔记里的图是外链图，限宽避免撑破右栏。
    .replace(/<img\b([^>]*)>/giu, (match, attrs: string) =>
      attrs.includes('style=') ? match : `<img${attrs} style="max-width:100%;height:auto">`)
    .trim()
}

/** 笔记标题：正文纯文本的前 60 个字符（笔记条目本身没有 title 字段）。 */
function noteTitle(html: string): string {
  const text = toPlainText(html)
  if (text === '') return '(空笔记)'
  return text.length > 60 ? `${text.slice(0, 60)}…` : text
}

/**
 * 条目版本。
 *
 * 写操作（PATCH / DELETE）缺它就直接 428，因此宁可给 0 也不要给 undefined：
 * 真拿 0 去写会被 Zotero 判成版本不符（412），比「静默盲写」安全。
 * 顶层 `version` 与 `data.version` 实测同时存在，取任一份即可。
 */
function versionOf(raw: RawItem): number {
  const version = raw.version ?? raw.data?.version
  return typeof version === 'number' && Number.isInteger(version) && version > 0 ? version : 0
}

/** 父条目 key；顶层条目、独立笔记一律归一成空串。 */
function parentKeyOf(raw: RawItem): string {
  const parent = raw.data?.parentItem
  return typeof parent === 'string' ? parent : ''
}

/**
 * 正文里是否含 Zotero 的结构锚点。
 *
 * 引文（`class="citation"` / `data-citation-items`）与「添加至笔记」生成的标注反链
 * （`data-annotation`）都靠这些属性回指库里的对象。插件的编辑器读写的是**原始 HTML**
 * 且不做规范化，只要用户不动这些标签就完好；这个判定用来在编辑器里提示一句风险。
 */
const NOTE_ANCHOR = /\b(?:data-(?:citation|annotation|pid)\b|class="citation")/u

/**
 * 正文是否含 Zotero 的结构锚点。
 *
 * 导出给界面复用：判定口径只能有一处，不同地方各写一份正则，早晚会漂移。
 */
export function hasZoteroAnchors(html: string): boolean {
  return NOTE_ANCHOR.test(html)
}

function toNote(raw: RawItem): ZoteroNote {
  const source = raw.data?.note ?? ''
  const html = sanitizeNoteHtml(source)
  const maxBytes = NOTE_MAX_BYTES
  const truncated = html.length > maxBytes
  return {
    key: raw.key,
    title: noteTitle(html),
    html: truncated ? html.slice(0, maxBytes) : html,
    dateModified: raw.data?.dateModified ?? '',
    truncated,
    version: versionOf(raw),
    parentItem: parentKeyOf(raw),
    anchored: hasZoteroAnchors(source),
  }
}

/**
 * 笔记原始正文（编辑器取数用）。
 *
 * 与 {@link toNote} 的区别刻意为之：不清洗、不截断。清洗会剥掉 `data-*`，截断会腰斩
 * 标签，两者回写进 Zotero 都是数据损伤。
 */
export async function getNoteRaw(key: string): Promise<ZoteroNoteRaw> {
  const { body: raw } = await requestJson<RawItem>(`${libraryBase()}/items/${encode(key)}`)
  if (raw.data?.itemType !== 'note') {
    throw new ZoteroError('bad_request', '该条目不是笔记，无法按笔记编辑。')
  }
  return {
    key: raw.key,
    version: versionOf(raw),
    parentItem: parentKeyOf(raw),
    html: raw.data.note ?? '',
  }
}

/** 当前文库的全部笔记，包含子笔记与独立笔记；按最近修改分页。 */
export async function listNotes(options: { q?: string; offset: number; limit: number }): Promise<{ notes: ZoteroNote[]; total: number }> {
  const params = new URLSearchParams({
    itemType: 'note', sort: 'dateModified', direction: 'desc',
    start: String(options.offset), limit: String(options.limit),
  })
  if (options.q?.trim()) {
    params.set('q', options.q.trim())
    params.set('qmode', 'everything')
  }
  const { body, total } = await requestJson<RawItem[]>(`${libraryBase()}/items?${params}`)
  const notes = (Array.isArray(body) ? body : []).filter((raw) => raw.data?.itemType === 'note').map(toNote)
  return { notes, total: total ?? options.offset + notes.length }
}

/** 笔记只能挂在普通文献下；附件视图的新笔记归属其父文献。 */
function noteParentKeyOf(raw: RawItem): string | null {
  const type = raw.data?.itemType
  if (isBibliographicItem(type)) return raw.key
  return type === 'attachment' ? parentKeyOf(raw) || null : null
}

/** 写入前重新读取并核对归属，面板与模型工具共用。 */
export async function getNoteParent(key: string): Promise<string> {
  const { body: raw } = await requestJson<RawItem>(`${libraryBase()}/items/${encode(key)}`)
  const parent = noteParentKeyOf(raw)
  if (parent === null) {
    throw new ZoteroError('bad_request', raw.data?.itemType === 'attachment'
      ? '该附件没有父文献，无法在其下新建笔记。请先在 Zotero 中为附件创建父条目，再重试。'
      : '只能在普通文献条目下新建笔记，不能把笔记或标注作为父条目。')
  }
  if (parent !== raw.key) {
    const { body: host } = await requestJson<RawItem>(`${libraryBase()}/items/${encode(parent)}`)
    if (!isBibliographicItem(host.data?.itemType)) {
      throw new ZoteroError('bad_request', '该附件的父条目不是普通文献，无法新建笔记。')
    }
  }
  return parent
}

/** 子附件、子笔记的分类归属父文献；独立条目仍使用自身。 */
async function collectionOwner(raw: RawItem): Promise<RawItem> {
  const seen = new Set<string>()
  let current = raw
  while (parentKeyOf(current)) {
    seen.add(current.key)
    const parent = parentKeyOf(current)
    if (seen.has(parent)) throw new ZoteroError('bad_request', '条目父级关系异常，无法读取分类。')
    const { body } = await requestJson<RawItem>(`${libraryBase()}/items/${encode(parent)}`)
    current = body
  }
  return current
}

export async function getItemCollectionState(key: string): Promise<{ key: string; version: number; collections: string[] }> {
  const { body: raw } = await requestJson<RawItem>(`${libraryBase()}/items/${encode(key)}`)
  const owner = await collectionOwner(raw)
  return { key: owner.key, version: versionOf(owner), collections: owner.data?.collections ?? [] }
}

export async function getCollectionVersion(key: string): Promise<number> {
  const { body: raw } = await requestJson<RawItem>(`${libraryBase()}/collections/${encode(key)}`)
  return versionOf(raw)
}

export function invalidateCollectionCache(): void { collectionCache = null }

/** 写标签前读取完整标签及版本，保留未修改标签的自动/手动属性。 */
export async function getItemTagState(key: string): Promise<{ version: number; tags: { tag: string; type?: number }[] }> {
  const { body: raw } = await requestJson<RawItem>(`${libraryBase()}/items/${encode(key)}`)
  return {
    version: versionOf(raw),
    tags: (raw.data?.tags ?? []).filter((tag): tag is RawTag & { tag: string } => typeof tag.tag === 'string' && tag.tag !== '')
      .map(({ tag, type }) => type === undefined ? { tag } : { tag, type }),
  }
}

/**
 * 标注的当前状态（写入前的核对用）。
 *
 * 只回校验用得着的字段：写侧需要确认「这确实是一条标注、而且是高亮/划线」，
 * 而不是把整条数据拉过来再丢掉。目标不存在时这里就抛 404，不会白跑一次 PATCH。
 */
export async function getAnnotationState(key: string): Promise<ZoteroAnnotationState> {
  const { body: raw } = await requestJson<RawItem>(`${libraryBase()}/items/${encode(key)}`)
  if (raw.data?.itemType !== 'annotation') {
    throw new ZoteroError('bad_request', '该条目不是标注，本插件的标注写入不会改动它。')
  }
  return {
    key: raw.key,
    version: versionOf(raw),
    parentItem: parentKeyOf(raw),
    type: raw.data.annotationType ?? '',
  }
}

/** Read native backlink data from Zotero, rather than asking the model to invent coordinates. */
export async function getNoteAnnotationData(key: string) {
  const { body: raw } = await requestJson<RawItem>(`${libraryBase()}/items/${encode(key)}`)
  if (raw.data?.itemType !== 'annotation') return null
  const attachmentKey = parentKeyOf(raw)
  const position = parsePdfPosition(raw.data.annotationPosition)
  if (!attachmentKey || !position?.rects?.length) return null
  let attachmentURI = itemURIFromLinks(raw.links)?.replace(/\/items\/[^/]+$/u, `/items/${attachmentKey}`)
  if (!attachmentURI) {
    const { body: attachment } = await requestJson<RawItem>(`${libraryBase()}/items/${encode(attachmentKey)}`)
    attachmentURI = itemURIFromLinks(attachment.links)
  }
  if (!attachmentURI) return null
  return {attachmentKey, attachmentURI, annotationKey: raw.key, position,
    color: raw.data.annotationColor ?? '#ffd400', pageLabel: raw.data.annotationPageLabel ?? ''}
}

/** 标注挂载点（父条目）的校验信息。 */
export interface AnnotationHostInfo {
  key: string
  /** Zotero 的条目类型，如 `attachment` / `journalArticle`。 */
  itemType: string
  /** 附件的 MIME；非附件为空串。 */
  contentType: string
  /** 磁盘文件名；MIME 不可靠时用它判扩展名（网页快照常给 `text/html`）。 */
  filename: string
  /** 文件名或条目标题，只用于错误文案。 */
  title: string
}

/**
 * 读一条「准备挂标注」的条目，回够校验用的几个字段。
 *
 * Zotero 只允许标注长在附件（PDF/EPUB）下面，把 key 递错成父条目时它那边报的是一句
 * 英文内部错误；与其让用户看见那种话，不如在这里挡住并说清该选哪一层。
 */
export async function getAnnotationHost(key: string): Promise<AnnotationHostInfo> {
  const { body: raw } = await requestJson<RawItem>(`${libraryBase()}/items/${encode(key)}`)
  return {
    key: raw.key,
    itemType: raw.data?.itemType ?? '',
    contentType: raw.data?.contentType ?? '',
    filename: raw.data?.filename ?? '',
    title: raw.data?.title ?? '',
  }
}

async function toSummary(raw: RawItem, child: ChildState): Promise<ZoteroItemSummary> {
  const data = raw.data ?? {}
  const itemType = data.itemType ?? ''
  // 笔记没有 title 字段，用正文首段摘要当标题。
  const title = data.title
    || data.filename
    || (itemType === 'note' ? noteTitle(data.note ?? '') : '')
    || '(无标题)'
  // 列表只带「已经算好」的标签：Style 结果或本插件缓存，绝不在这里发请求。
  // 一屏最多 200 条，逐条查接口会被 easyScholar 限速挡死。
  const journalName = (data.publicationTitle ?? '').trim() !== ''
    ? data.publicationTitle
    : (data.journalAbbreviation ?? '')
  return {
    key: raw.key,
    title,
    creators: raw.meta?.creatorSummary ?? '',
    year: yearOf(raw.meta, data),
    itemType,
    kind: childKind(raw),
    attachments: child.children,
    lastRead: child.lastRead,
    journalTags: await tagsForSummary(journalName ?? ''),
  }
}

/** 列表行额外要的子条目状态：一次 children 请求算齐已读时间与子项清单。 */
interface ChildState {
  lastRead: number | null
  /** 附件 + 子笔记；供列表行按形态计数与展开。 */
  children: ZoteroChildAttachment[]
}

const NO_CHILD_STATE: ChildState = { lastRead: null, children: [] }

/** 附件自己的 `lastRead` 就在它的 JSON 里，笔记没有，其余条目去问子附件。 */
function childStateOf(raw: RawItem): Promise<ChildState> {
  const data = raw.data ?? {}
  if (data.itemType === 'attachment') {
    const value = data.lastRead
    // 顶层附件没有子附件可展开，但它自己的阅读时间仍要报。
    return Promise.resolve({
      lastRead: typeof value === 'number' && value > 0 ? value : null,
      children: [],
    })
  }
  if (data.itemType === 'note') return Promise.resolve(NO_CHILD_STATE)
  return itemChildState(raw.key)
}

/** 列表归一化：已读状态与附件清单并发取，单条失败按未读 / 无附件（不拖垮整页）。 */
async function toSummaries(raws: RawItem[]): Promise<ZoteroItemSummary[]> {
  return Promise.all(raws.map(async (raw) => toSummary(raw, await childStateOf(raw))))
}

/** 从库名 `library.name` 或条目数据里取文库名（缺省回退）。 */
function libraryNameOf(raw: RawItem[]): string {
  const first = raw[0] as (RawItem & { library?: { name?: string } }) | undefined
  return first?.library?.name || '我的文库'
}

// ---- 探活 -------------------------------------------------------------------

/** 探活 Zotero 本地 API，返回版本信息；不可达时 running=false。 */
export async function probe(): Promise<ZoteroHealth['zotero']> {
  try {
    const res = await fetch(zoteroProbeUrl(), { signal: AbortSignal.timeout(getSettings().requestTimeoutMs) })
    return {
      running: res.ok,
      apiVersion: res.headers.get('zotero-api-version'),
      serverId: res.headers.get('zotero-server-id'),
      schemaVersion: res.headers.get('zotero-schema-version'),
    }
  } catch {
    return { running: false, apiVersion: null, serverId: null, schemaVersion: null }
  }
}

/** 用 TCP 连接探活 Zotero 集成 MCP 端口（轻量、不建会话）。 */
export function probeMcp(): Promise<boolean> {
  const url = new URL(getSettings().mcpUrl)
  const port = Number.parseInt(url.port, 10)
  return new Promise<boolean>((resolve) => {
    const socket = connect({ host: url.hostname, port })
    const finish = (running: boolean): void => {
      socket.destroy()
      resolve(running)
    }
    socket.setTimeout(getSettings().mcpProbeTimeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

// ---- 集成 MCP（只读 + 工具桥接） --------------------------------------------

/** 集成 MCP 暴露的一个工具。 */
export interface McpToolInfo {
  name: string
  description: string
  /** 上游 JSON Schema，直接作为 dsh 工具的参数声明。 */
  parameters: unknown
}

/** 集成 MCP 一次工具调用的结果。 */
export interface McpCallResult {
  content: unknown[]
  isError: boolean
}

interface RawMcpTool {
  name?: string
  description?: string
  inputSchema?: unknown
}

/**
 * 兼容 JSON 与 SSE 两种响应的 JSON-RPC 解析。
 *
 * 实测 Zotero 集成 MCP 对每个请求都直接回 `application/json`，但
 * Streamable HTTP 规范允许用 `text/event-stream` 逐帧下发，故两种都接。
 */
function parseMcpPayload(contentType: string, text: string): unknown {
  if (!contentType.includes('text/event-stream')) return JSON.parse(text) as unknown
  const line = text.split('\n').find((candidate) => candidate.startsWith('data:'))
  if (line === undefined) throw new Error('集成 MCP 返回了空的 SSE 响应')
  return JSON.parse(line.slice('data:'.length).trim()) as unknown
}

/**
 * 发一帧 JSON-RPC。
 *
 * 本机实测该服务**完全无状态**：`tools/list` 与 `tools/call` 都不要求先
 * `initialize`、也不校验 `Mcp-Session-Id`，因此无需维护会话，直接 POST 即可。
 */
async function mcpRpc(
  method: string,
  params: unknown,
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<Record<string, unknown>> {
  const url = getSettings().mcpUrl
  const timeout = AbortSignal.timeout(options.timeoutMs)
  const signal = options.signal === undefined ? timeout : AbortSignal.any([timeout, options.signal])
  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal,
    })
  } catch (error) {
    throw new ZoteroError('zotero_unreachable', `无法连接集成 MCP（${url}）：${shortMessage(error)}`)
  }
  if (!res.ok) {
    throw new ZoteroError('bad_request', `集成 MCP 返回 ${res.status} ${res.statusText}`)
  }
  const payload = parseMcpPayload(res.headers.get('content-type') ?? '', await res.text()) as {
    result?: Record<string, unknown>
    error?: { message?: string }
  }
  if (payload.error) {
    throw new ZoteroError('bad_request', `集成 MCP 返回错误：${payload.error.message ?? '未知'}`)
  }
  return payload.result ?? {}
}

/** 拉取集成 MCP 的工具清单。 */
export async function listMcpTools(): Promise<McpToolInfo[]> {
  const result = await mcpRpc('tools/list', {}, { timeoutMs: getSettings().requestTimeoutMs })
  const tools = Array.isArray(result.tools) ? (result.tools as RawMcpTool[]) : []
  return tools
    .map((tool) => ({
      name: tool.name ?? '',
      description: tool.description ?? '',
      parameters: tool.inputSchema ?? { type: 'object', properties: {} },
    }))
    .filter((tool) => tool.name !== '')
}

/** 调用一个集成 MCP 工具（原始名，非 `mcp__zotero__*` 公开名）。 */
export async function callMcpTool(
  name: string,
  args: unknown,
  signal?: AbortSignal,
): Promise<McpCallResult> {
  const result = await mcpRpc(
    'tools/call',
    { name, arguments: args ?? {} },
    signal === undefined
      ? { timeoutMs: MCP_CALL_TIMEOUT_MS }
      : { timeoutMs: MCP_CALL_TIMEOUT_MS, signal },
  )
  return {
    content: Array.isArray(result.content) ? result.content : [],
    isError: result.isError === true,
  }
}

// ---- 文库 -------------------------------------------------------------------

/**
 * 探测文库名。
 *
 * 用户文库取自条目 / 分类上的 `library.name`；群组文库没有这层元数据，直接问
 * `/api/groups/<id>`（本地端点只回群组识别信息，足够拿名字）。
 */
export async function getLibraryName(): Promise<string> {
  const groupId = currentGroupId()
  if (groupId !== null) {
    const { body } = await requestJson<{ data?: { name?: string } }>(
      `${getSettings().zoteroBaseUrl}/api/groups/${groupId}`,
    )
    const name = body?.data?.name
    return typeof name === 'string' && name !== '' ? name : '群组文库'
  }
  const { body } = await requestJson<RawItem[]>(`${libraryBase()}/collections?limit=1`)
  return Array.isArray(body) && body.length > 0 ? libraryNameOf(body) : '我的文库'
}

/** 当前用户可访问的群组文库（本地 API 只读）。 */
export async function listGroups(): Promise<ZoteroGroup[]> {
  const { body } = await requestJson<RawGroup[]>(`${libraryBase()}/groups`)
  if (!Array.isArray(body)) return []
  return Promise.all(body.map(async (raw) => {
    const data = (raw.data ?? {}) as { id?: number; name?: string }
    const id = String(data.id ?? raw.id)
    // 群组元数据的 numItems 不能代表当前本地有效条目数；与根节点列表
    // 使用同一个顶层条目端点，排除已删除项及子附件 / 标注。
    let itemCount: number | undefined
    try {
      const { total } = await requestJson<RawItem[]>(
        `${getSettings().zoteroBaseUrl}/api/groups/${encode(id)}/items/top?limit=1`,
      )
      if (total !== null && Number.isInteger(total) && total >= 0) itemCount = total
    } catch {
      // 计数失败仍展示群组，但不把未知数量显示为 0 或退回过时元数据。
    }
    return {
      id,
      name: data.name ?? '(未命名群组)',
      ...(itemCount === undefined ? {} : { itemCount }),
    }
  }))
}

/** 当前文库的已保存搜索（本地 API 只给元数据，执行另走 {@link listSavedSearchItems}）。 */
export async function listSavedSearches(): Promise<ZoteroSavedSearch[]> {
  const { body } = await requestJson<RawSearch[]>(`${libraryBase()}/searches?limit=1000`)
  if (!Array.isArray(body)) return []
  return body
    // Zotero 本地 API 仍返回软删除的搜索；左栏只展示未删除的记录。
    .filter((raw) => !raw.data?.deleted)
    .map((raw) => ({
      key: raw.key,
      name: (raw.data?.name ?? '').trim() || '(未命名搜索)',
    }))
    .filter((search) => search.key !== '')
}

/**
 * 执行一条已保存搜索。
 *
 * 条件由 Zotero 在本地求值（本地 API 独有的能力，Web API 只能读元数据）；
 * 结果集上仍支持 `q` / 标签 / 排序 / 分页，与面板其它列表口径一致。
 */
export async function listSavedSearchItems(
  searchKey: string,
  options: ListItemsOptions,
): Promise<{ total: number; items: ZoteroItemSummary[] }> {
  const params = new URLSearchParams({
    limit: String(options.limit),
    start: String(options.offset),
    itemType: '-annotation',
  })
  appendItemFilters(params, options)
  appendItemSort(params, options)
  const { body, total } = await requestJson<RawItem[]>(
    `${libraryBase()}/searches/${encode(searchKey)}/items?${params.toString()}`,
  )
  const raws = (Array.isArray(body) ? body : []).filter((raw) => raw.data?.itemType !== 'annotation')
  const tags = (options.tags ?? []).map((tag) => tag.trim()).filter((tag) => tag !== '')
  const kept = tags.length === 0 ? raws : raws.filter((raw) => itemHasTags(raw, tags, options.tagMode))
  return {
    total: tags.length === 0 ? total ?? raws.length : kept.length,
    items: await toSummaries(kept),
  }
}

/** 全量分类（扁平，含 parentCollection 与 numItems）。 */
export async function listCollections(strict=false): Promise<ZoteroCollection[]> {
  const { body,total } = await requestJson<RawItem[]>(`${libraryBase()}/collections?limit=1000`)
  if(strict&&(!Array.isArray(body)||total!==null&&body.length!==total||total===null&&body.length>=1000))
    throw new ZoteroError('bad_request','分类清单不完整，请选择单个分类')
  if (!Array.isArray(body)) return []
  return body.map((raw) => {
    const data = (raw.data ?? {}) as RawItemData & { parentCollection?: string | false } & { name?: string }
    return {
      key: raw.key,
      name: data.name ?? '(未命名分类)',
      parentKey: data.parentCollection ?? false,
      itemCount: raw.meta?.numItems ?? 0,
    }
  })
}

/** 条目详情里解析分类路径用；60s 内复用，避免每开一条文献都多打一次 Zotero。 */
let collectionCache: { at: number; library: string; collections: ZoteroCollection[] } | null = null
const COLLECTION_CACHE_MS = 60_000

async function cachedCollections(): Promise<ZoteroCollection[]> {
  const library = currentLibrary()
  if (
    collectionCache !== null
    && collectionCache.library === library
    && Date.now() - collectionCache.at < COLLECTION_CACHE_MS
  ) {
    return collectionCache.collections
  }
  const collections = await listCollections()
  collectionCache = { at: Date.now(), library, collections }
  return collections
}

/** 分类 key → 完整路径名（父分类在前，用 ` / ` 连接）。 */
function collectionPaths(collections: ZoteroCollection[], keys: string[]): string[] {
  const byKey = new Map(collections.map((collection) => [collection.key, collection] as const))
  const paths: string[] = []
  for (const key of keys) {
    const parts: string[] = []
    const seen = new Set<string>()
    let current = byKey.get(key)
    while (current !== undefined && !seen.has(current.key)) {
      seen.add(current.key)
      parts.unshift(current.name)
      current = current.parentKey === false ? undefined : byKey.get(current.parentKey)
    }
    if (parts.length > 0) paths.push(parts.join(' / '))
  }
  return paths
}

// ---- 标签 -------------------------------------------------------------------

/** 标签分页大小（本地 API 上限 1000）与总量上限。 */
const TAG_PAGE_SIZE = 1000
const TAG_MAX = 5000

/**
 * 文库级标签列表。
 *
 * 本地 API 没有「按分类的标签」端点（`/tags` 上的 `collectionKey` / `q` 实测被忽略），
 * 所以计数是**全库**的；范围用量另走 {@link listTagUsage}。
 * 按名称去重（同名标签只可能来自分页重复），`meta.type` / `numItems` 缺失时
 * 分别按手动标签与 0 处理，避免 UI 出现 `NaN`。
 */
export async function listTags(): Promise<ZoteroTags> {
  const seen = new Map<string, ZoteroTag>()
  let total = 0
  for (let start = 0; start < TAG_MAX; start += TAG_PAGE_SIZE) {
    const { body, total: pageTotal } = await requestJson<RawTag[]>(
      `${libraryBase()}/tags?limit=${TAG_PAGE_SIZE}&start=${start}`,
    )
    const page = Array.isArray(body) ? body : []
    if (pageTotal !== null) total = pageTotal
    for (const raw of page) {
      const name = raw.tag?.trim() ?? ''
      if (name === '' || seen.has(name)) continue
      seen.set(name, {
        name,
        count: raw.meta?.numItems ?? 0,
        type: raw.meta?.type ?? 1,
      })
    }
    if (page.length < TAG_PAGE_SIZE) break
    if (total > 0 && start + page.length >= total) break
  }
  return { total: total || seen.size, tags: [...seen.values()] }
}

/** 标签用量扫描的分页大小（本地 API 单页上限 100）与扫描条目上限。 */
const USAGE_PAGE_SIZE = 100
const USAGE_SCAN_MAX = 3000

export interface ListTagUsageOptions {
  /** 虚拟分类范围；缺省或 `library` 走真实分类/全库。 */
  scope?: ZoteroItemScope
  /**
   * 真实分类 key 列表（可含子目录）；空/缺省 = 全库。
   * 分类本身不含子分类条目，子树集合由调用方展开后传进来。
   */
  collectionKeys?: readonly string[]
  /** 与条目列表同一个搜索词，标签可用性才跟列表口径一致。 */
  q?: string
  /** 搜索口径；缺省按 Zotero 默认的标题 / 作者 / 年份。 */
  qmode?: ZoteroSearchMode
}

/**
 * 当前范围（分类 / 虚拟分类 + 搜索词）内的标签用量。
 *
 * 只能扫条目现算：逐页取范围内的顶层条目，读每条的 `data.tags` 累加计数。
 * 传多个 `collectionKeys` 时分目录扫描，并按条目 key 去重——同一篇条目可能
 * 同时挂在父分类与子分类里，不能重复计数。超过 `USAGE_SCAN_MAX` 条的大范围
 * 按前若干页截断，超大目录可能漏掉靠后的标签（本地 API 没有按分类列标签的端点）。
 *
 * 回收站走 `/items/trash/top`：不带 `/top` 会把子附件也扫进来，与列表口径不一致。
 */
export async function listTagUsage(options: ListTagUsageOptions): Promise<ZoteroTags> {
  // 「最近阅读」没有可按分类扫描的端点，也没有必要：面板在选它时不请求标签用量。
  if (options.scope === 'recent') return { total: 0, tags: [] }

  const search = options.q?.trim() ?? ''
  const counts = new Map<string, ZoteroTag>()
  const seenItems = new Set<string>()

  const bases =
    options.scope === 'publications'
      ? [`${libraryBase()}/publications/items`]
      : options.scope === 'trash'
        ? [`${libraryBase()}/items/trash/top`]
        : (options.collectionKeys ?? []).length > 0
          ? options.collectionKeys!.map((key) => `${libraryBase()}/collections/${encode(key)}/items/top`)
          : [`${libraryBase()}/items/top`]

  let scanned = 0
  for (const base of bases) {
    for (let start = 0; scanned < USAGE_SCAN_MAX; start += USAGE_PAGE_SIZE) {
      const params = new URLSearchParams({ limit: String(USAGE_PAGE_SIZE), start: String(start) })
      if (search !== '') {
        params.set('q', search)
        params.set('qmode', options.qmode ?? 'titleCreatorYear')
      }
      const { body } = await requestJson<RawItem[]>(`${base}?${params.toString()}`)
      const page = Array.isArray(body) ? body : []
      if (page.length === 0) break
      scanned += page.length
      for (const raw of page) {
        if (seenItems.has(raw.key)) continue
        seenItems.add(raw.key)
        // 「未分类条目」没有专用端点，与列表一样靠 data.collections 筛。
        if (options.scope === 'unfiled' && (raw.data?.collections ?? []).length > 0) continue
        for (const tag of raw.data?.tags ?? []) {
          const name = tag.tag?.trim() ?? ''
          if (name === '') continue
          const existing = counts.get(name)
          if (existing === undefined) counts.set(name, { name, count: 1, type: tag.type ?? 1 })
          else existing.count += 1
        }
      }
      if (page.length < USAGE_PAGE_SIZE) break
    }
    if (scanned >= USAGE_SCAN_MAX) break
  }

  const tags = [...counts.values()]
  return { total: tags.length, tags }
}

// ---- 条目 -------------------------------------------------------------------

export interface ListItemsOptions {
  /** 虚拟分类范围；缺省或 `library` 走真实分类/全库。 */
  scope?: ZoteroItemScope
  collectionKey?: string
  q?: string
  /** 搜索口径，与列表搜索框左侧的选择保持一致。 */
  qmode?: ZoteroSearchMode
  /** 标签过滤：AND（默认）逐个 `tag=`，OR 合并成 `tag=A || B`。 */
  tags?: readonly string[]
  tagMode?: 'all' | 'any'
  /** 排序字段；缺省用 Zotero 的原始顺序。 */
  sort?: 'title'
  direction?: 'asc' | 'desc'
  limit: number
  offset: number
}

/** 「未分类条目」推导时最多扫描的顶层条目数（避免超大口库长时间扫描）。 */
const UNFILED_SCAN_MAX = 1000

/** 一页扫描条数（本地 API 上限 100）。 */
const PAGE_SIZE = 100

// ---- 子附件状态（已读 + 附件清单） -----------------------------------------

/** 子附件状态缓存时长：`lastRead` 由 Zotero 阅读器写入，分钟级刷新足够。 */
const CHILD_STATE_TTL_MS = 60_000

/** 单条子附件状态缓存的上限；超了就整体丢弃（重新查一遍即可）。 */
const CHILD_STATE_CACHE_MAX = 5000

interface ChildStateEntry {
  at: number
  state: ChildState
}

const childStateCache = new Map<string, ChildStateEntry>()

/**
 * 父条目的子项状态：最晚阅读时间 + 附件与子笔记清单。
 *
 * 两样都来自同一次 `/children`：列表行要画已读标志、按形态计数、展开子项，
 * 没必要多打一份请求。本机 API 不带 `itemType` 时不返回标注（标注要显式
 * `itemType=annotation` 才给），这里再按 itemType 兜一层；已读时间只记在附件上，
 * 父条目要问它的子附件（原生 `getItemLastRead()` 同理）。按条目查而不是扫全库：
 * 单条约 6ms，只查当前列表里的条目，大口库也不会卡。
 * 取不到按「无子项、未读」处理——附加信息不能拖垮条目列表。
 */
async function itemChildState(key: string): Promise<ChildState> {
  // 缓存键带上文库：不同文库的 8 位 key 理论上可能撞车，串用会显示别人的附件。
  const cacheKey = `${currentLibrary()}/${key}`
  const cached = childStateCache.get(cacheKey)
  if (cached !== undefined && Date.now() - cached.at < CHILD_STATE_TTL_MS) return cached.state
  try {
    const { body } = await requestJson<RawItem[]>(
      `${libraryBase()}/items/${encode(key)}/children`,
    )
    let lastRead: number | null = null
    const children: ZoteroChildAttachment[] = []
    for (const child of Array.isArray(body) ? body : []) {
      const itemType = child.data?.itemType ?? ''
      if (itemType !== 'attachment' && itemType !== 'note') continue
      const value = child.data?.lastRead
      if (typeof value === 'number' && value > 0 && (lastRead === null || value > lastRead)) {
        lastRead = value
      }
      children.push({ key: child.key, title: childTitle(child), kind: childKind(child) })
    }
    const state: ChildState = { lastRead, children }
    if (childStateCache.size >= CHILD_STATE_CACHE_MAX) childStateCache.clear()
    childStateCache.set(cacheKey, { at: Date.now(), state })
    return state
  } catch {
    return NO_CHILD_STATE
  }
}

/** 把 `q` 与搜索口径写进查询参数。 */
function appendSearchFilter(params: URLSearchParams, options: ListItemsOptions): void {
  const search = options.q?.trim() ?? ''
  if (search === '') return
  params.set('q', search)
  params.set('qmode', options.qmode ?? 'titleCreatorYear')
}

/** 把标签过滤写进查询参数（AND 逐个 `tag=`，OR 合并成 `tag=A || B`）。 */
function appendTagFilter(params: URLSearchParams, options: ListItemsOptions): void {
  const tags = (options.tags ?? []).map((tag) => tag.trim()).filter((tag) => tag !== '')
  if (tags.length === 0) return
  if (options.tagMode === 'any') {
    params.set('tag', tags.join(' || '))
  } else {
    for (const tag of tags) params.append('tag', tag)
  }
}

/** 把 `q` 与标签过滤写进查询参数（列表与未分类扫描共用）。 */
function appendItemFilters(params: URLSearchParams, options: ListItemsOptions): void {
  appendSearchFilter(params, options)
  appendTagFilter(params, options)
}

/** 把排序写进查询参数（本地 API 支持 `sort=title` + `direction=asc|desc`）。 */
function appendItemSort(params: URLSearchParams, options: ListItemsOptions): void {
  if (options.sort === undefined) return
  params.set('sort', options.sort)
  params.set('direction', options.direction === 'desc' ? 'desc' : 'asc')
}

/**
 * 范围内的顶层条目端点基址（条目列表与标签用量共用同一套范围规则）。
 *
 * 回收站必须用 `/items/trash/top`：Zotero 本地 API 的 `/items/trash` 会把
 * 子附件一并列出，`Total-Results` 因此比客户端回收站的顶层条目数多（实测
 * 126 = 94 顶层 + 32 子附件），列表里也会多出一批子附件行。
 */
function itemListBase(options: { scope?: ZoteroItemScope; collectionKey?: string }): string {
  return options.scope === 'publications'
    ? `${libraryBase()}/publications/items`
    : options.scope === 'trash'
      ? `${libraryBase()}/items/trash/top`
      : options.collectionKey
        ? `${libraryBase()}/collections/${encode(options.collectionKey)}/items/top`
        : `${libraryBase()}/items/top`
}

/** 把 options 折成「顶层条目」端点基址 + 查询参数。 */
function itemListQuery(options: ListItemsOptions): { base: string; params: URLSearchParams } {
  const params = new URLSearchParams({
    limit: String(options.limit),
    start: String(options.offset),
  })
  appendItemFilters(params, options)
  appendItemSort(params, options)
  return { base: itemListBase(options), params }
}

/**
 * 混合层级端点基址（不带 `/top`）：全文命中落在子附件 / 子笔记上，
 * 必须把子条目一起取回来，才能归并到父条目展示。
 */
function multiLevelListBase(options: ListItemsOptions): string {
  return options.scope === 'publications'
    ? `${libraryBase()}/publications/items`
    : options.scope === 'trash'
      ? `${libraryBase()}/items/trash`
      : options.collectionKey
        ? `${libraryBase()}/collections/${encode(options.collectionKey)}/items`
        : `${libraryBase()}/items`
}

/** 全文搜索最多扫描的命中条目数；超出后按已扫到的结果展示。 */
const ROLLUP_SCAN_MAX = 2000

/** 条目是否命中所选标签（与列表的 AND / OR 口径一致）。 */
function itemHasTags(
  raw: RawItem,
  tags: readonly string[],
  tagMode: 'all' | 'any' | undefined,
): boolean {
  if (tags.length === 0) return true
  const names = new Set((raw.data?.tags ?? []).map((tag) => tag.tag?.trim() ?? ''))
  return tagMode === 'any'
    ? tags.some((tag) => names.has(tag))
    : tags.every((tag) => names.has(tag))
}

/**
 * 「所有内容」搜索：本地 API 的 `/items/top?q=…&qmode=everything` 只看顶层
 * 条目，PDF 全文命中落在子附件上时会被漏掉。这里改扫混合层级端点，把每条命中
 * 的 `data.parentItem` 归并到父条目，再在插件侧做标签过滤、排序与分页。
 *
 * 标签过滤不交给服务端：`includeChildren` 会按「命中条目的子条目」展开，
 * 子附件本身没有父条目的标签，交给服务端会把全文命中全部筛掉。
 */
async function searchItemsWithRollup(
  options: ListItemsOptions,
): Promise<{ total: number; items: ZoteroItemSummary[] }> {
  const base = multiLevelListBase(options)
  const rawByKey = new Map<string, RawItem>()
  const wantedKeys = new Set<string>()

  for (let start = 0; start < ROLLUP_SCAN_MAX; start += PAGE_SIZE) {
    const params = new URLSearchParams({
      limit: String(PAGE_SIZE),
      start: String(start),
      itemType: '-annotation',
    })
    appendSearchFilter(params, options)
    const { body } = await requestJson<RawItem[]>(`${base}?${params.toString()}`)
    const raws = Array.isArray(body) ? body : []
    if (raws.length === 0) break
    for (const raw of raws) {
      rawByKey.set(raw.key, raw)
      const parent = raw.data?.parentItem
      wantedKeys.add(typeof parent === 'string' && parent !== '' ? parent : raw.key)
    }
    if (raws.length < PAGE_SIZE) break
  }

  // 命中的是子附件 / 子笔记时，父条目本身不在结果里，要单独补取元数据。
  const missing = [...wantedKeys].filter((key) => !rawByKey.has(key))
  for (const raw of await fetchItemsByKeys(missing)) rawByKey.set(raw.key, raw)

  const tags = (options.tags ?? []).map((tag) => tag.trim()).filter((tag) => tag !== '')
  const rows: ZoteroItemSummary[] = []
  for (const key of wantedKeys) {
    const raw = rawByKey.get(key)
    if (raw === undefined) continue
    const parent = raw.data?.parentItem
    if (typeof parent === 'string' && parent !== '') continue
    if (options.scope === 'unfiled' && (raw.data?.collections ?? []).length > 0) continue
    if (!itemHasTags(raw, tags, options.tagMode)) continue
    rows.push(await toSummary(raw, { lastRead: null, children: [] }))
  }
  if (options.sort === 'title') {
    const sign = options.direction === 'desc' ? -1 : 1
    rows.sort((a, b) => sign * a.title.localeCompare(b.title, 'zh'))
  }
  const page = rows.slice(options.offset, options.offset + options.limit)
  const items = await Promise.all(page.map(async (row) => {
    const raw = rawByKey.get(row.key)
    if (raw === undefined) return row
    return toSummary(raw, await childStateOf(raw))
  }))
  return { total: rows.length, items }
}

/**
 * 「未分类条目」：本地 API 没有专用端点，改为取顶层条目后筛掉已归类的
 * （`data.collections` 非空即已归类），分页在筛完后作用于结果集。
 */
async function listUnfiled(
  options: ListItemsOptions,
): Promise<{ total: number; items: ZoteroItemSummary[] }> {
  const all: RawItem[] = []
  for (let start = 0; start < UNFILED_SCAN_MAX; start += PAGE_SIZE) {
    const params = new URLSearchParams({ limit: String(PAGE_SIZE), start: String(start) })
    appendItemFilters(params, options)
    // 排序也交给服务端：筛完再排会与分页对不上（扫描顺序决定筛后结果顺序）。
    appendItemSort(params, options)
    const { body } = await requestJson<RawItem[]>(
      `${libraryBase()}/items/top?${params.toString()}`,
    )
    if (!Array.isArray(body) || body.length === 0) break
    for (const raw of body) {
      if ((raw.data?.collections ?? []).length === 0) all.push(raw)
    }
    if (body.length < PAGE_SIZE) break
  }
  const page = all.slice(options.offset, options.offset + options.limit)
  return { total: all.length, items: await toSummaries(page) }
}

/** 顶层条目列表（按虚拟分类、真实分类、或全库，或关键字搜索）。 */
export async function listItems(
  options: ListItemsOptions,
): Promise<{ total: number; items: ZoteroItemSummary[] }> {
  const search = options.q?.trim() ?? ''
  if (search !== '' && options.qmode === 'everything') {
    return searchItemsWithRollup(options)
  }
  if (options.scope === 'unfiled') return listUnfiled(options)

  const { base, params } = itemListQuery(options)
  const { body, total } = await requestJson<RawItem[]>(`${base}?${params.toString()}`)
  const raws = Array.isArray(body) ? body : []
  return { total: total ?? raws.length, items: await toSummaries(raws) }
}

/** 子条目（附件 / 笔记）。 */
export async function getItemChildren(key: string): Promise<RawItem[]> {
  const { body } = await requestJson<RawItem[]>(`${libraryBase()}/items/${encode(key)}/children`)
  return Array.isArray(body) ? body : []
}

// ---- 最近阅读 ---------------------------------------------------------------

/** 「最近阅读」列表的筛选 / 排序参数（口径与普通条目列表一致）。 */
export interface RecentItemsOptions {
  q?: string
  /** 搜索口径；默认与 Zotero 一致。 */
  qmode?: ZoteroSearchMode
  tags?: readonly string[]
  tagMode?: 'all' | 'any'
  sort?: 'title'
  direction?: 'asc' | 'desc'
  limit: number
  offset: number
}

/** `/items?itemKey=` 单批 key 数。 */
const RECENT_BATCH = 20

/**
 * 单次请求的条数上限（本地 API 上限 100）。
 *
 * 留足余量：`itemKey` 过滤会把命中条目的**子条目**（附件 / 笔记）一起带出来，
 * 批次太大时真正的 key 会被挤出这一页。
 */
const RECENT_PAGE = 100

/**
 * 按 key 批量取条目（附件与父条目共用）。
 *
 * 本地 API 的 `itemKey` 查询不只要的那些条目：命中条目的子条目也会一起返回。
 * `itemType=-annotation` 先滤掉数量最多的标注；仍缺的 key 再逐条补取——通常是 0 条，
 * 只有批次被页大小截断时才会走到。
 */
async function fetchItemsByKeys(keys: readonly string[]): Promise<RawItem[]> {
  if (keys.length === 0) return []
  const wanted = new Set(keys)
  const found = new Map<string, RawItem>()
  const collect = (raws: unknown): void => {
    if (!Array.isArray(raws)) return
    for (const raw of raws as RawItem[]) {
      if (wanted.has(raw.key) && !found.has(raw.key)) found.set(raw.key, raw)
    }
  }
  for (let index = 0; index < keys.length; index += RECENT_BATCH) {
    const batch = keys.slice(index, index + RECENT_BATCH)
    const { body } = await requestJson<RawItem[]>(
      `${libraryBase()}/items?itemKey=${batch.map(encode).join(',')}`
      + `&limit=${RECENT_PAGE}&itemType=-annotation`,
    )
    collect(body)
  }
  for (const key of keys) {
    if (found.has(key)) continue
    try {
      const { body } = await requestJson<RawItem>(`${libraryBase()}/items/${encode(key)}`)
      if (body !== null && typeof body === 'object' && body.key === key) found.set(key, body)
    } catch {
      // 条目已被删除：留给调用方跳过。
    }
  }
  return keys
    .map((key) => found.get(key))
    .filter((raw): raw is RawItem => raw !== undefined)
}

/**
 * 用 Zotero 自己的搜索口径过滤一组条目 key（「最近阅读」用）。
 *
 * 这份名单来自本插件的阅读记录，不能直接套 `/items/top?q=` 的范围；把候选 key
 * 作为 `itemKey` 作用域交给本地 API，`q` / `qmode` 就与列表搜索完全同口径。
 * `itemKey` 会把命中条目的子条目一起带出来，批次可能被页大小挤掉，漏掉的 key
 * 再单独补查一次。
 */
async function searchItemKeys(
  keys: readonly string[],
  q: string,
  qmode: ZoteroSearchMode,
): Promise<Set<string>> {
  const wanted = new Set(keys)
  const matched = new Set<string>()
  const seen = new Set<string>()
  /** 全文命中会以子附件 / 子笔记的形态返回，按 `parentItem` 记到父条目上。 */
  const collect = (raws: unknown): void => {
    if (!Array.isArray(raws)) return
    for (const raw of raws as RawItem[]) {
      const parent = raw.data?.parentItem
      const key = typeof parent === 'string' && parent !== '' ? parent : raw.key
      if (!wanted.has(key)) continue
      seen.add(key)
      matched.add(key)
    }
  }
  for (let index = 0; index < keys.length; index += RECENT_BATCH) {
    const batch = keys.slice(index, index + RECENT_BATCH)
    const params = new URLSearchParams({
      itemKey: batch.map(encode).join(','),
      q,
      qmode,
      limit: String(RECENT_PAGE),
      itemType: '-annotation',
    })
    const { body } = await requestJson<RawItem[]>(`${libraryBase()}/items?${params.toString()}`)
    collect(body)
  }
  for (const key of keys) {
    if (seen.has(key)) continue
    const params = new URLSearchParams({
      itemKey: encode(key),
      q,
      qmode,
      limit: String(RECENT_PAGE),
      itemType: '-annotation',
    })
    const { body } = await requestJson<RawItem[]>(`${libraryBase()}/items?${params.toString()}`)
    collect(body)
  }
  return matched
}

/**
 * 「最近阅读」：把本插件的阅读进度记录解析成条目摘要。
 *
 * 记录按**附件** key 存，所以先按附件找到父条目（同一篇文献被多份附件读到过时
 * 只保留最近一次），再批量取父条目元数据。列表里的「最后阅读」用**本插件记录的
 * 时间**，而不是 Zotero 的 `lastRead`——两边各读各的，排序口径不该混。
 *
 * 找不到的 key（条目已在 Zotero 里删除）直接跳过，不留空壳行。
 */
export async function listRecentItems(
  positions: readonly ZoteroReadPosition[],
  options: RecentItemsOptions,
): Promise<{ total: number; items: ZoteroItemSummary[] }> {
  if (positions.length === 0) return { total: 0, items: [] }

  const attachments = await fetchItemsByKeys(positions.map((position) => position.key))
  const attachmentByKey = new Map(attachments.map((raw) => [raw.key, raw] as const))

  /** 按记录倒序去重后的条目 key 与阅读时间（Unix 秒）。 */
  const itemKeys: string[] = []
  const readAtByKey = new Map<string, number | null>()
  for (const position of positions) {
    const attachment = attachmentByKey.get(position.key)
    if (attachment === undefined) continue
    const parent = attachment.data?.parentItem
    const itemKey = typeof parent === 'string' && parent !== '' ? parent : attachment.key
    if (readAtByKey.has(itemKey)) continue
    const time = Date.parse(position.updatedAt)
    readAtByKey.set(itemKey, Number.isNaN(time) ? null : Math.floor(time / 1000))
    itemKeys.push(itemKey)
  }

  // 顶层条目本身就是附件的，直接用自己的 JSON；其余去取父条目。
  const itemByKey = new Map<string, RawItem>()
  for (const key of itemKeys) {
    const own = attachmentByKey.get(key)
    if (own !== undefined) itemByKey.set(key, own)
  }
  const parentKeys = itemKeys.filter((key) => !itemByKey.has(key))
  for (const raw of await fetchItemsByKeys(parentKeys)) itemByKey.set(raw.key, raw)

  const search = (options.q ?? '').trim()
  const matched = search === ''
    ? null
    : await searchItemKeys(itemKeys, search, options.qmode ?? 'titleCreatorYear')
  const tags = (options.tags ?? []).map((tag) => tag.trim()).filter((tag) => tag !== '')
  // 附件清单只给当前页取：筛选 / 排序都只用到标题与作者，没必要为整份名单打请求。
  const rows: ZoteroItemSummary[] = []
  for (const key of itemKeys) {
    const raw = itemByKey.get(key)
    if (raw === undefined) continue
    if (matched !== null && !matched.has(key)) continue
    const row = await toSummary(raw, { lastRead: readAtByKey.get(key) ?? null, children: [] })
    if (tags.length > 0) {
      const names = new Set((raw.data?.tags ?? []).map((tag) => tag.tag?.trim() ?? ''))
      const hit = options.tagMode === 'any'
        ? tags.some((tag) => names.has(tag))
        : tags.every((tag) => names.has(tag))
      if (!hit) continue
    }
    rows.push(row)
  }
  if (options.sort === 'title') {
    const sign = options.direction === 'desc' ? -1 : 1
    rows.sort((a, b) => sign * a.title.localeCompare(b.title, 'zh'))
  }
  const page = rows.slice(options.offset, options.offset + options.limit)
  const items = await Promise.all(page.map(async (row) => {
    const raw = itemByKey.get(row.key)
    if (raw === undefined) return row
    const child = await childStateOf(raw)
    // 阅读时间保持本插件记录的，别被 Zotero 的 lastRead 覆盖。
    return { ...row, attachments: child.children }
  }))
  return { total: rows.length, items }
}

/**
 * 展示的标注类型。墨迹通过 paths 在 PDF 上叠加。
 */
const ANNOTATION_TYPES = new Set(['highlight', 'underline', 'note', 'text', 'image', 'ink'])

/** 标注分页大小（本地 API 单页上限 100）与总量上限。 */
const ANNOTATION_PAGE_SIZE = 100
const ANNOTATION_MAX = 1000

/**
 * 解析网页快照的 `annotationPosition`。
 *
 * Zotero 对 snapshot / EPUB 写的是 Web Annotation 形态（`CssSelector` +
 * `refinedBy: TextPositionSelector`），没有 `pageIndex`/`rects`，所以
 * {@link toPosition} 对它返回 null —— 两个字段各解析各的。
 */
function toWebPosition(value: unknown): RawAnnotation['webPosition'] {
  if (typeof value !== 'string' || value === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const record = parsed as { type?: unknown; value?: unknown; refinedBy?: unknown }
  if (record.type !== 'CssSelector') return null
  if (typeof record.value !== 'string' || record.value.trim() === '') return null
  // Zotero 各版本里 refinedBy 有时是对象、有时是数组，两种都收。
  const candidates = Array.isArray(record.refinedBy) ? record.refinedBy : [record.refinedBy]
  for (const candidate of candidates) {
    if (typeof candidate !== 'object' || candidate === null) continue
    const selector = candidate as { type?: unknown; start?: unknown; end?: unknown }
    if (selector.type !== 'TextPositionSelector') continue
    const start = selector.start
    const end = selector.end
    if (typeof start !== 'number' || !Number.isInteger(start) || start < 0) continue
    if (typeof end !== 'number' || !Number.isInteger(end) || end <= start) continue
    return { selector: record.value.trim(), start, end }
  }
  return null
}

/** 原始标注 → 展示用标注；未知类型返回 null。 */
function toAnnotation(raw: RawItem): RawAnnotation | null {
  const data = raw.data ?? {}
  const type = data.annotationType ?? ''
  if (!ANNOTATION_TYPES.has(type)) return null
  return {
    key: raw.key,
    attachmentKey: parentKeyOf(raw),
    attachmentURI: itemURIFromLinks(raw.links)?.replace(/\/items\/[^/]+$/u, `/items/${parentKeyOf(raw)}`),
    type,
    text: data.annotationText ?? '',
    comment: data.annotationComment ?? '',
    color: data.annotationColor ?? '',
    pageLabel: data.annotationPageLabel ?? '',
    sortIndex: data.annotationSortIndex ?? '',
    position: parsePdfPosition(data.annotationPosition),
    webPosition: toWebPosition(data.annotationPosition),
    version: versionOf(raw),
    tags: (data.tags ?? [])
      .filter((tag) => typeof tag.tag === 'string' && tag.tag !== '')
      .map((tag) => ({ tag: tag.tag as string, type: tag.type ?? 1 })),
  }
}

/**
 * 条目下所有 PDF 附件上的标注。
 *
 * 必须显式带 `itemType=annotation`：实测 `/children` 不带参数时不返回标注。
 * 失败降级为空数组——标注是详情的附加信息，不能拖垮整个条目。
 */
export async function getItemAnnotations(key: string): Promise<RawAnnotation[]> {
  const out: RawAnnotation[] = []
  try {
    for (let start = 0; start < ANNOTATION_MAX; start += ANNOTATION_PAGE_SIZE) {
      const { body, total } = await requestJson<RawItem[]>(
        `${libraryBase()}/items/${encode(key)}/children`
        + `?itemType=annotation&limit=${ANNOTATION_PAGE_SIZE}&start=${start}`,
      )
      const page = Array.isArray(body) ? body : []
      for (const raw of page) {
        const annotation = toAnnotation(raw)
        if (annotation !== null) out.push(annotation)
      }
      if (page.length < ANNOTATION_PAGE_SIZE) break
      if (total !== null && start + page.length >= total) break
    }
  } catch {
    return out
  }
  return out
}

/** 附件全文；仅附件条目可用。 */
export async function getItemFulltext(attachmentKey: string): Promise<ZoteroFulltext | null> {
  let body: { content?: string } | null
  try {
    body = (await requestJson<{ content?: string }>(
      `${libraryBase()}/items/${encode(attachmentKey)}/fulltext`,
    )).body
  } catch (error) {
    // 该附件未索引 / 无全文时返回 404：视为「无全文」而不是错误。
    if (error instanceof ZoteroError && error.code === 'zotero_not_found') return null
    throw error
  }
  const content = body?.content ?? ''
  if (content === '') return null
  // 量纲是字符不是字节（见 `FULLTEXT_MAX_CHARS` 的注释）。
  const maxChars = getSettings().fulltextMaxBytes
  const truncated = content.length > maxChars
  return {
    attachmentKey,
    revision: createHash('sha256').update(String(maxChars)).update(':').update(content).digest('hex'),
    content: truncated ? content.slice(0, maxChars) : content,
    truncated,
    // 截断前长度：展开文本与面板据此说明「缺了多少」，而不是只丢一句「已截断」。
    totalChars: content.length,
    fallback: false,
  }
}

/** 按后缀兜底的 MIME（Zotero 记录里 `contentType` 偶尔为空）。 */
const MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  html: 'text/html',
  htm: 'text/html',
  xhtml: 'text/html',
  epub: 'application/epub+zip',
  txt: 'text/plain',
}

/**
 * 附件内容类型的规范形态：小写、去掉 `;` 之后的参数，缺失时按后缀兜底。
 *
 * 不规范化的后果是同一份 PDF 在有的库里能预览、有的库里被 415 挡掉——判断
 * 「能不能直接流出去」和「用哪个渲染器」都依赖这一个值。
 */
export function normalizeContentType(contentType: string, filename: string): string {
  const base = contentType.split(';')[0].trim().toLowerCase()
  if (base !== '') return base
  const ext = /\.([a-z0-9]+)$/iu.exec(filename)?.[1]?.toLowerCase() ?? ''
  return MIME_BY_EXT[ext] ?? ''
}

/** 读不到文件时的**人话**原因：用户据此能自己判断该去哪修。 */
function unreadableReason(error: unknown, path: string): { message: string; fix?: ApiFix } {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code ?? '')
    : ''
  if (code === 'ENOENT' || code === 'ENOTDIR') return { message: `附件文件不存在：${path}` }
  if (code === 'EACCES' || code === 'EPERM') {
    // Zotero 自己读得到、插件读不到时，八成是系统级目录授权（macOS 的 TCC）没过：
    // 那个弹窗每台机器只问一次，误点「不允许」之后就只会一直失败。
    if (process.platform === 'darwin') {
      return {
        message: `没有权限读取附件文件：${path}`
          + '（在「系统设置 → 隐私与安全性 → 文件与文件夹」里允许 DSH 读取该目录）',
        fix: 'privacy-files',
      }
    }
    return { message: `没有权限读取附件文件：${path}（检查该目录的访问权限）` }
  }
  if (code === 'ELOOP') return { message: `附件文件是失效的符号链接：${path}` }
  const detail = error instanceof Error ? error.message : String(error)
  return { message: `无法读取附件文件：${path}（${code === '' ? detail : code}）` }
}

/** 数据目录：prefs 优先，其次 Zotero 的默认位置 `~/Zotero`。 */
async function dataDirectory(): Promise<string> {
  const { dataDir } = await readZoteroPaths()
  return dataDir === '' ? join(homedir(), 'Zotero') : dataDir
}

/**
 * 把 Zotero 条目里的 `path` 字段解析成磁盘路径。
 *
 * 只在 `links.enclosure` 缺席时才会走到这里，`path` 有三种形态：
 * - `attachments:xxx`——相对「链接附件的基础目录」。补全这层目录只发生在 Zotero
 *   进程内，所以插件必须自己去 prefs 里把基础目录读出来，否则「Zotero 打得开、
 *   插件 404」；
 * - `storage:xxx`——相对数据目录下的 `storage/<附件key>/`；
 * - 绝对路径——Zotero 已经指好位置，直接用。
 *
 * 解析不出来返回 `null`，由调用方给出可操作的提示。
 */
async function resolveAttachmentPath(key: string, raw: string, filename: string): Promise<string | null> {
  const at = raw.indexOf(':')
  const scheme = at === -1 ? '' : raw.slice(0, at).toLowerCase()
  const rest = at === -1 ? raw : raw.slice(at + 1)
  if (scheme === '' || scheme === 'file') {
    return isAbsolute(raw) ? raw : null
  }
  if (scheme === 'storage') {
    return join(await dataDirectory(), 'storage', key, rest === '' ? filename : rest)
  }
  if (scheme === 'attachments') {
    const { baseAttachmentPath } = await readZoteroPaths()
    if (baseAttachmentPath === '') return null
    // 基础目录本身也可能被写成相对数据目录的形式。
    const base = isAbsolute(baseAttachmentPath)
      ? baseAttachmentPath
      : join(await dataDirectory(), baseAttachmentPath)
    return join(base, rest)
  }
  return null
}

/**
 * 解析附件在磁盘上的真实路径。
 *
 * 路径只来自 Zotero 条目 JSON（`links.enclosure.href`，其次 `data.path`），
 * 客户端传来的任何路径都不接受。用 `stat` 而不是 `lstat`：把大文件放外置盘、
 * storage 里留软链是很常见的用法，`lstat` 会把这种附件当成「不是普通文件」拒掉。
 * 链接附件（`linkMode: linked_file`）同样走这里，不限制必须在 storage 下。
 */
export async function getAttachmentFile(key: string): Promise<ZoteroAttachmentFile> {
  const { body: raw } = await requestJson<RawItem>(`${libraryBase()}/items/${encode(key)}`)
  const data = raw.data ?? {}
  if (data.itemType !== 'attachment') {
    throw new ZoteroError('bad_request', `条目 ${key} 不是附件`)
  }
  const filename = data.filename ?? attachmentTitle(raw)
  const href = raw.links?.enclosure?.href ?? ''
  const zoteroPath = typeof data.path === 'string' ? data.path : ''

  let path: string | null = null
  if (href !== '') {
    try {
      path = fileURLToPath(href)
    } catch {
      const scheme = /^([a-z][a-z0-9+.-]*):/iu.exec(href)?.[1] ?? ''
      throw new ZoteroError(
        'zotero_not_found',
        scheme === '' || scheme === 'file'
          ? `附件 ${key} 的文件地址无法解析：${href}`
          : `附件 ${key} 不是本地文件（${scheme}:）`,
      )
    }
  } else if (zoteroPath !== '') {
    path = await resolveAttachmentPath(key, zoteroPath, filename)
    if (path === null) {
      // 相对路径但没有可用的基础目录 —— 这就是「Zotero 里正常、插件里 404」的
      // 典型形态：Zotero 自己知道基础目录，插件只能靠 prefs 猜。
      throw new ZoteroError(
        'zotero_not_found',
        `附件 ${key} 是相对路径的链接附件（${zoteroPath}），而 Zotero 里还没有设置「链接附件的基础目录」：`
        + '请在 Zotero「设置 → 高级 → 文件和文件夹」里设置后重试',
      )
    }
  }
  if (path === null) {
    throw new ZoteroError(
      'zotero_not_found',
      `附件 ${key} 没有本地文件（Zotero 里可能尚未下载）：可在 Zotero 里对它「查找可用的 PDF」或重新下载`,
    )
  }
  let stats
  try {
    stats = await stat(path)
  } catch (error) {
    const reason = unreadableReason(error, path)
    throw new ZoteroError('zotero_not_found', reason.message, reason.fix)
  }
  if (!stats.isFile()) {
    throw new ZoteroError('zotero_not_found', `附件路径不是文件：${path}`)
  }
  // `stat` 只证明路径存在，不证明读得到：权限（macOS 目录授权、ACL）要到真正
  // 打开文件时才暴露。在这里先试开一次，失败就能给出准确原因，而不是等到
  // 响应头已经发出、流读到一半才断掉。
  try {
    await (await open(path, 'r')).close()
  } catch (error) {
    const reason = unreadableReason(error, path)
    throw new ZoteroError('zotero_not_found', reason.message, reason.fix)
  }
  return {
    key,
    path,
    size: stats.size,
    contentType: normalizeContentType(data.contentType ?? '', filename),
    filename,
  }
}

/**
 * 依次尝试候选附件的全文，返回第一份可用的。
 *
 * 条目常同时挂原文与中文译本：译本若尚未建索引（`/fulltext` 404），
 * 不能直接判定整条无全文，应回退到原文等其他附件。
 */
async function getFirstFulltext(candidates: RawItem[]): Promise<ZoteroFulltext | null> {
  const preferredKey = candidates[0]?.key ?? ''
  for (const attachment of candidates) {
    const fulltext = await getItemFulltext(attachment.key)
    if (fulltext !== null) return { ...fulltext, fallback: attachment.key !== preferredKey }
  }
  return null
}

/** 单条条目的 CSL HTML（`format=bib`）；失败返回 null。 */
export async function getItemBib(key: string, style: string): Promise<string | null> {
  try {
    const { body } = await requestText(
      `${libraryBase()}/items/${encode(key)}?format=bib&style=${encode(style)}`,
    )
    return body.trim() === '' ? null : body
  } catch {
    return null
  }
}

/** 条目详情：元数据 + 附件 + 笔记 + 标注 + 首个可读附件全文 + CSL。 */
export async function getItemDetail(key: string, style: string): Promise<ZoteroItemDetail> {
  const { body: raw } = await requestJson<RawItem>(`${libraryBase()}/items/${encode(key)}`)
  const data = raw.data ?? {}
  const itemType = data.itemType ?? ''
  const isAttachment = itemType === 'attachment'
  const noteParentItem = noteParentKeyOf(raw)

  // 子附件与父文献共用附件、笔记列表；独立附件没有父条目，只展示自身。
  const childrenKey = isAttachment ? noteParentItem : key
  const [children, rawAnnotations, collections, related, owner] = await Promise.all([
    childrenKey === null ? Promise.resolve<RawItem[]>([]) : getItemChildren(childrenKey),
    itemType === 'note' ? Promise.resolve<RawAnnotation[]>([]) : getItemAnnotations(key),
    cachedCollections().catch(() => [] as ZoteroCollection[]),
    getRelatedItems(data.relations, raw.key),
    collectionOwner(raw),
  ])
  const childAttachments = children.filter((c) => c.data?.itemType === 'attachment')
  const attachments =
    isAttachment
      ? [toAttachment(raw), ...childAttachments.filter((child) => child.key !== raw.key).map(toAttachment)]
      : childAttachments.map(toAttachment)

  // 笔记是子条目（itemType=note）；条目本身就是笔记时（独立笔记），正文即自身。
  const childNotes = children.filter((c) => c.data?.itemType === 'note')
  const notes = (itemType === 'note' ? [raw] : childNotes).map(toNote)

  // 候选顺序：PDF 优先，其余附件随后；逐份尝试直到拿到全文。
  const candidates =
    isAttachment
      ? [raw]
      : [
          ...childAttachments.filter((c) => c.data?.contentType === 'application/pdf'),
          ...childAttachments.filter((c) => c.data?.contentType !== 'application/pdf'),
        ]

  const [fulltext, bib] = await Promise.all([
    getFirstFulltext(candidates),
    getItemBib(key, style),
  ])

  // 展示顺序：当前附件的标注排前，同附件内按 PDF 位置（annotationSortIndex 零填充，可字典序比较）。
  const rank = new Map(attachments.map((attachment, index) => [attachment.key, index] as const))
  rawAnnotations.sort((a, b) =>
    (rank.get(a.attachmentKey) ?? Number.MAX_SAFE_INTEGER)
      - (rank.get(b.attachmentKey) ?? Number.MAX_SAFE_INTEGER)
    || (a.sortIndex < b.sortIndex ? -1 : a.sortIndex > b.sortIndex ? 1 : 0))

  const annotations: ZoteroAnnotation[] = anchorAnnotations(rawAnnotations, fulltext).map((annotation) => ({
    key: annotation.key,
    attachmentKey: annotation.attachmentKey,
    attachmentURI: annotation.attachmentURI,
    type: annotation.type,
    text: annotation.text,
    comment: annotation.comment,
    color: annotation.color,
    pageLabel: annotation.pageLabel,
    position: annotation.position,
    webPosition: annotation.webPosition,
    range: annotation.range,
    version: annotation.version,
    sortIndex: annotation.sortIndex,
    tags: annotation.tags,
  }))

  return {
    key: raw.key,
    itemType,
    title: data.title || data.filename || (itemType === 'note' ? notes[0]?.title ?? '(无标题)' : '(无标题)'),
    creators: (data.creators ?? []).map(creatorName).filter((n) => n !== ''),
    year: yearOf(raw.meta, data),
    publicationTitle: data.publicationTitle ?? '',
    issn: data.ISSN ?? '',
    journalAbbreviation: data.journalAbbreviation ?? '',
    extra: data.extra ?? '',
    url: data.url ?? '',
    doi: data.DOI ?? '',
    abstract: data.abstractNote ?? '',
    fields: itemFieldMap(data),
    tags: (data.tags ?? []).map((tag) => tag.tag ?? '').filter((tag) => tag !== ''),
    related,
    collections: owner.data?.collections ?? [],
    collectionNames: collectionPaths(collections, owner.data?.collections ?? []),
    attachments,
    notes,
    noteParentItem,
    noteSource: isBibliographicItem(owner.data?.itemType) ? {
      key: owner.key,
      title: owner.data?.title ?? '',
      creators: (owner.data?.creators ?? []).map(creatorName).filter(name => name !== ''),
      year: yearOf(owner.meta, owner.data ?? {}),
    } : undefined,
    annotations,
    fulltext,
    bib,
    writeEnabled: getSettings().writeEnabled,
  }
}

// ---- 参考文献 ---------------------------------------------------------------

/**
 * Resolve the selected keys before rendering. Read top-level items and filter
 * their types directly: adding itemType filters can bring children into the results.
 * The final request must render the complete set together for CSL sorting/numbering.
 */
export async function getBibliography(
  keys: readonly string[],
  style: BibliographyStyle,
): Promise<ZoteroBibliography> {
  const params = new URLSearchParams({
    itemKey: keys.join(','),
    includeTrashed: '1',
    limit: '100',
    sort: 'title',
    direction: 'asc',
  })
  const endpoint = `${libraryBase()}/items/top`
  const { body } = await requestJson<RawItem[]>(`${endpoint}?${params}`)
  const found = new Set(body.filter(({ data }) => isBibliographicItem(data?.itemType)).map(({ key }) => key))
  const renderKeys = keys.filter((key) => found.has(key))
  const skippedKeys = keys.filter((key) => !found.has(key))
  if (renderKeys.length === 0) return { html: '', count: 0, skippedKeys }

  params.set('itemKey', renderKeys.join(','))
  params.set('format', 'bib')
  params.set('style', style)
  params.set('limit', String(renderKeys.length))
  const { body: html, total } = await requestText(`${endpoint}?${params}`)
  const count = pageCount(html)
  if (count !== renderKeys.length || (total !== null && total !== count)) {
    throw new ZoteroError('bad_request', 'Zotero 返回的参考文献条数与可导出的条目不一致，请重试。')
  }
  return { html, count, skippedKeys }
}

// ---- 整目录引用 -------------------------------------------------------------

/** 单批 itemKey 数量上限（Zotero 本地 API 要求 ≤ 50）。 */
const BIB_BATCH = 50

/** 一个目录最多导出多少条引用。 */
const BIB_MAX_ITEMS = 200

function stripBibWrapper(html: string): string {
  return html
    .replace(/^\s*<div class="csl-bib-body"[^>]*>\s*/u, '')
    .replace(/\s*<\/div>\s*$/u, '')
    .trim()
}

function pageCount(html: string): number {
  const matches = html.match(/class="csl-entry"/gu)
  return matches ? matches.length : 0
}

/**
 * 整目录参考文献列表。
 *
 * 实测 `/collections/<key>/items?format=bib` 返回空 body，因此改为
 * 「先取条目标题 key，再按 ≤50 一批走 `/items?itemKey=` 取 bib」。
 */
export async function getCollectionBib(
  collectionKey: string,
  style: string,
): Promise<{ bib: string; count: number }> {
  const keys: string[] = []
  let offset = 0

  while (keys.length < BIB_MAX_ITEMS) {
    const { body } = await requestJson<RawItem[]>(
      `${libraryBase()}/collections/${encode(collectionKey)}/items/top?limit=100&start=${offset}`,
    )
    if (!Array.isArray(body) || body.length === 0) break
    for (const raw of body) keys.push(raw.key)
    offset += body.length
    if (body.length < 100) break
  }

  const parts: string[] = []
  for (let i = 0; i < keys.length; i += BIB_BATCH) {
    const batch = keys.slice(i, i + BIB_BATCH)
    const { body } = await requestText(
      `${libraryBase()}/items?itemKey=${batch.map(encode).join(',')}&format=bib&style=${encode(style)}`,
    )
    const inner = stripBibWrapper(body)
    if (inner !== '') parts.push(inner)
  }

  const inner = parts.join('\n')
  // 注意：附件类条目（无元数据的裸 PDF）不产生 csl-entry，因此 count 是
  // 「实际导出到的条目数」，可能小于目录的条目总数。
  const bib =
    inner === ''
      ? ''
      : `<div class="csl-bib-body" style="line-height: 2; margin-left: 2em; text-indent:-2em;">\n${inner}\n</div>`
  return { bib, count: pageCount(inner) }
}

/** Read only the requested record. Never substitute the first attachment or the abstract. */
export async function readResearchItem(key: string) {
  const { body: raw } = await requestJson<RawItem>(`${libraryBase()}/items/${encode(key)}`)
  const data = raw.data
  if (!data || raw.key !== key || (data as {deleted?: number}).deleted) {
    throw new ZoteroError('bad_request', '来源已删除或条目不匹配')
  }
  return {
    key, parent: parentKeyOf(raw), type: data.itemType, version: versionOf(raw), date: data.date || data.dateModified || data.dateAdded || '',
    uri: itemURIFromLinks(raw.links), title: data.title || data.filename || '',
    abstract: data.abstractNote ?? '',
    note: data.itemType === 'note' ? toPlainText(sanitizeNoteHtml(data.note ?? '')) : '',
    annotation: data.itemType === 'annotation' ? toAnnotation(raw) : null,
  }
}

// Retrieval must distinguish an exhausted list from a partial response.
export async function retrievalPages(
  options: {
    collectionKey?: string
    savedSearch?: string
    tags?: string[]
    tagMode?: 'any' | 'all'
    parent?: string
    type?: 'annotation' | 'note'
  },
  signal: AbortSignal,
) {
  const { parent, type, savedSearch } = options
  const { base, params } = itemListQuery({ ...options, offset: 0, limit: 100 })
  const path = parent
    ? `${libraryBase()}/items/${encode(parent)}/children`
    : savedSearch
      ? `${libraryBase()}/searches/${encode(savedSearch)}/items`
      : type === 'note'
        ? `${libraryBase()}/items`
        : base
  if (type) params.set('itemType', type)
  const rows: RawItem[] = []
  const seen = new Set<string>()
  let expected: number | null = null
  let version: string | null = null
  while (true) {
    signal.throwIfAborted()
    params.set('start', String(rows.length))
    const response = await request(path + '?' + params)
    const batch = (await response.json()) as RawItem[]
    const total = response.headers.get('Total-Results')
    const revision = response.headers.get('Last-Modified-Version')
    if (
      !Array.isArray(batch) ||
      (total !== null && !/^\d+$/.test(total)) ||
      (expected !== null && Number(total) !== expected) ||
      (version && revision !== version)
    )
      throw new ZoteroError('bad_request', '分页期间文库变化，请重新检索')
    version = revision
    expected = total === null ? null : Number(total)
    for (const raw of batch) {
      if (!raw.key || !raw.data?.itemType || seen.has(raw.key) || (parent && parentKeyOf(raw) !== parent))
        throw new ZoteroError('bad_request', '条目重复或归属异常，请刷新文库')
      seen.add(raw.key)
      rows.push(raw)
    }
    if (rows.length === expected || (!batch.length && expected === null)) break
    if (!batch.length || (expected !== null && rows.length > expected))
      throw new ZoteroError('bad_request', '文库分页不完整，请刷新后重试')
  }
  return rows.map((raw) => ({
    key: raw.key,
    parent: parentKeyOf(raw),
    type: raw.data!.itemType!,
    title: raw.data!.title || raw.data!.filename || '',
    date: raw.data!.date || raw.data!.dateModified || raw.data!.dateAdded || '',
    mime: raw.data!.contentType,
    version: versionOf(raw),
    note: raw.data!.itemType === 'note' ? toPlainText(sanitizeNoteHtml(raw.data!.note ?? '')) : '',
    annotation: raw.data!.itemType === 'annotation' ? toAnnotation(raw) : null,
  }))
}

export async function checkRetrievalAccess() {
  if (currentLibrary()) await requestJson<RawItem[]>(`${libraryBase()}/items/top?limit=1`)
}

/** Only the bibliographic record, without fetching attachments, notes or full text; fields stay flat like MCP details. */
export async function readBibliographicData(key: string) {
  const { body } = await requestJson<RawItem>(`${libraryBase()}/items/${encode(key)}`)
  if (body.key !== key || !isBibliographicItem(body.data?.itemType) || (body.data as { deleted?: number })?.deleted)
    throw new ZoteroError('bad_request', '文献条目已删除或类型不匹配')
  const version = versionOf(body)
  return { ...body.data, key: body.key ?? key, version, rev: version }
}
