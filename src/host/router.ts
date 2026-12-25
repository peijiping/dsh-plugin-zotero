/**
 * Host 侧 HTTP 路由：`/dsh-zotero/api/<action>`。
 *
 * 统一信封 `{ok:true,data}` / `{ok:false,error:{code,message}}`（设计方案 §6）。
 * 信任栅栏：拒绝 `sec-fetch-site: cross-site`，且 Host 头必须是回环地址
 * （防御 DNS rebinding）。读端点无需会话 cookie。
 *
 * 写端点（{@link WRITE_ACTIONS}）在此之上再加两道：必须带自定义头
 * `x-dsh-zotero-write` 且 `content-type: application/json`。跨源要凑出这两样就成了
 * 非简单请求，必须先过 CORS 预检 —— 而我们从不回应预检，于是任何网页都驱动不了
 * 本插件的写入与删除。
 */

import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'

import * as zotero from '../zotero/client.js'
import { ZoteroError } from '../zotero/client.js'
import { createAnnotations, deleteAnnotation, patchAnnotation } from '../zotero/annotation-writes.js'
import { isBibliographyStyle, MAX_BIBLIOGRAPHY_ITEMS } from '../zotero/bibliography.js'
import {
  currentGroupId,
  DEFAULT_LIMIT,
  getSettings,
  normalizeLibrary,
  ROUTE_PREFIX,
  runInLibrary,
  USER_LIBRARY,
  WRITE_HEADER,
} from '../zotero/config.js'
import { createNote, deleteNote, updateNote } from '../zotero/notes.js'
import { evidenceAction } from '../research/evidence.js'
import { commitVisualDraft, type CommitVisualInput } from '../research/visual/commit.js'
import { analyzeVisualRegion, detectVisualCapabilities, mergeTableDraft, type AnalyzeVisualInput, type MergeTableInput } from '../research/visual/engine.js'
import { openVisualStore } from '../research/visual/store.js'
import { validateStructuredResult } from '../research/visual/validator.js'
import { getReviewEvidence, requireReviewEvidenceId, requireReviewRun, saveReviewEvidence } from '../zotero/review-evidence.js'
import { listRecent, loadPosition, loadViewState, RECENT_LIMIT, savePosition, saveViewState, type ViewStatePatch } from '../zotero/view-state.js'
import { authorize, patchItem, requestWrite, writeChannelStatus } from '../zotero/write.js'
import type { TranslateInput, TranslateResult } from './translate.js'
import type { JournalRankInput, JournalRankOutcome } from './easyscholar.js'
import type { JournalTagsInput, JournalTagsOutcome } from './journal-tags.js'
import type {
  ApiEnvelope,
  ApiError,
  ApiErrorCode,
  ApiFix,
  ZoteroAuthResult,
  ZoteroAttachmentInfo,
  ZoteroCollectionBib,
  ZoteroHealth,
  ZoteroItemDetail,
  ZoteroItemScope,
  ZoteroItems,
  ZoteroSearchMode,
  ZoteroNoteRaw,
  ZoteroPanelPos,
  ZoteroPanelSize,
  ZoteroTags,
  ZoteroTree,
  ZoteroWriteRef,
  ZoteroWriteStatus,
} from '../zotero/types.js'

/** dsh `webServer` 的最小结构接口（类型不在已安装的 dsh 包里）。 */
export interface WebServerLike {
  register(options: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

/** 路由可注入的钩子。 */
import { researchAction } from '../research/service.js'
export interface HandlerDeps {
  researchTools?: () => boolean
  getLlm?: () => unknown
  getAttachments?: () => unknown
  defaultModel?: () => { provider: string; model: string } | undefined
  /**
   * 读取工具清单时顺带重建注册（卡片打开/保存后调用），返回同一份清单。
   * 缺省时只读清单、不动注册。
   */
  syncTools?: () => Promise<zotero.McpToolInfo[]>
  /** 划词翻译：由入口注入（要拿宿主 llm 服务），缺省时该端点返回不可用。 */
  translate?: (input: TranslateInput, signal?: AbortSignal) => Promise<TranslateResult>
  /**
   * easyScholar 期刊等级查询：由入口注入。缺省时该端点返回不可用。
   *
   * 之所以不在这里直接实现，是因为它要读配置里的 SecretKey 并做限速缓存 ——
   * 状态属于创建它的那个实例，不该散在路由层。
   */
  journalRank?: (input: JournalRankInput) => Promise<JournalRankOutcome>
  /** 期刊标签归一查询：Style → 本地缓存 → easyScholar，由入口注入。 */
  journalTags?: (input: JournalTagsInput) => Promise<JournalTagsOutcome>
}

/** 单条条目列表的条数上限，防止 Client 拉爆宿主。 */
const MAX_LIMIT = 200

function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false
  const host = hostHeader.replace(/:\d+$/u, '').toLowerCase()
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'
}

export function isTrusted(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site']
  if (typeof site === 'string' && site.toLowerCase() === 'cross-site') return false
  return isLoopbackHost(req.headers.host)
}

/**
 * 会改动 Zotero 数据、或会触发 Zotero 弹窗的 action。
 *
 * 光靠回环 + `sec-fetch-site` 挡不住「本机上别的网页/内嵌视图诱导的表单式请求」；
 * 这批 action 额外要求 {@link hasWriteIntent}。
 */
const WRITE_ACTIONS = new Set([
  'open-in-zotero',
  'open-settings',
  // 会启动用户的默认浏览器并带上刊名/ISSN，跟 open-in-zotero 同类：
  // 不改 Zotero 数据，但要确认「是本插件的界面在操作」。
  'open-url',
  'authorize',
  'note-create',
  'note-update',
  'note-delete',
  'item-tag',
  'item-collection',
  'annotation-patch',
  'annotation-delete',
  'annotation-create',
  'read-position-save',
  'view-state-save',
  'research-work',
  'research-evidence',
  'review-evidence-save',
  // 不改 Zotero 数据，但会代表用户外发选中文本，同样要求「本插件的界面在操作」。
  'translate',
  // 同样不改 Zotero 数据，但会把刊名发给 easyScholar，并发起外部网络请求。
  'journal-rank',
  'journal-tags',
  // P1-03 视觉识别 / 跨页合并 / 草稿编辑 / 入库 / OCR 缓存写端点
  'visual-analyze',
  'visual-merge-table',
  'visual-draft-save',
  'visual-commit',
  'visual-ocr-save',
])

/** 自定义写头 + JSON content-type：让任何跨源写都变成需要预检的非简单请求。 */
function hasWriteIntent(req: IncomingMessage): boolean {
  if (req.headers[WRITE_HEADER] !== '1') return false
  const type = req.headers['content-type']
  return typeof type === 'string' && type.toLowerCase().includes('application/json')
}

function sendJson(res: ServerResponse, status: number, payload: ApiEnvelope<unknown>): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function fail(
  res: ServerResponse,
  status: number,
  code: ApiErrorCode,
  message: string,
  fix?: ApiFix,
): void {
  const error: ApiError = fix === undefined ? { code, message } : { code, message, fix }
  sendJson(res, status, { ok: false, error })
}

function ok<T>(res: ServerResponse, data: T): void {
  sendJson(res, 200, { ok: true, data })
}

/**
 * 错误码 → 对外 HTTP 状态。
 *
 * 保持与旧行为一致（读端点的 unreachable/disabled 仍是 502），写通道新增的码按
 * Zotero 自己的语义透传，Client 据此区分「重新授权」与「刷新重试」。
 */
const STATUS_BY_CODE: Record<ApiErrorCode, number> = {
  zotero_unreachable: 502,
  zotero_disabled: 502,
  zotero_not_found: 404,
  bad_request: 400,
  internal_error: 500,
  zotero_need_auth: 401,
  zotero_denied: 403,
  zotero_stale: 412,
  zotero_conflict: 409,
  zotero_rate_limited: 429,
  translate_failed: 502,
  translate_unavailable: 503,
}

function toApiError(error: unknown): { status: number; error: ApiError } {
  if (error instanceof ZoteroError) {
    const apiError: ApiError = error.fix === undefined
      ? { code: error.code, message: error.message }
      : { code: error.code, message: error.message, fix: error.fix }
    return { status: STATUS_BY_CODE[error.code] ?? 500, error: apiError }
  }
  const message = error instanceof Error ? error.message : String(error)
  return { status: 500, error: { code: 'internal_error', message } }
}

function clampLimit(raw: string | null): number {
  const fallback = Math.floor(getSettings().defaultLimit) || DEFAULT_LIMIT
  const parsed = raw === null ? fallback : Number.parseInt(raw, 10)
  if (Number.isNaN(parsed) || parsed <= 0) return fallback
  return Math.min(parsed, MAX_LIMIT)
}

function parseOffset(raw: string | null): number {
  const parsed = raw === null ? 0 : Number.parseInt(raw, 10)
  return Number.isNaN(parsed) || parsed < 0 ? 0 : parsed
}

async function handleHealth(res: ServerResponse, deps:HandlerDeps): Promise<void> {
  const [zoteroInfo, mcpRunning, libraryName] = await Promise.all([
    zotero.probe(),
    zotero.probeMcp(),
    zotero.getLibraryName().catch(() => '我的文库'),
  ])
  const groupId = currentGroupId()
  const data: ZoteroHealth = {
    zotero: zoteroInfo,
    library: { id: groupId === null ? 'users/0' : `groups/${groupId}`, name: libraryName },
    mcp: { running: mcpRunning },
    researchTools: deps.researchTools?.(),
  }
  ok(res, data)
}

/**
 * 集成 MCP 的工具清单（供插件页「MCP 设置」组渲染开关）。
 * 有 `syncTools` 时顺带按最新 `disabledMcpTools` 重建工具注册。
 */
async function handleMcpTools(res: ServerResponse, deps: HandlerDeps): Promise<void> {
  const tools = deps.syncTools ? await deps.syncTools() : await zotero.listMcpTools()
  ok(res, { tools })
}

/**
 * 写通道状态（开关 + 是否持有可复用的 key）。
 *
 * 只报状态、不碰 Zotero：配置卡每次展开都会读一次，不该为此发请求。key 的读取
 * 全在本机（本插件副本 / Zotero 密钥库），也不涉及网络。
 */
async function handleAuthStatus(res: ServerResponse): Promise<void> {
  const data: ZoteroWriteStatus = await writeChannelStatus()
  ok(res, data)
}

/**
 * 申请 Zotero 写权限。
 *
 * 这条请求会挂住直到用户在 Zotero 弹窗里点按钮（分钟级），因此前端必须在等待期
 * 间禁用按钮 —— 重复触发只会撞上 Zotero 的每分钟 5 次授权限流。
 */
async function handleAuthorize(res: ServerResponse): Promise<void> {
  const data: ZoteroAuthResult = await authorize()
  ok(res, data)
}

async function handleTree(res: ServerResponse): Promise<void> {
  const [collections, libraryName, recent, searches] = await Promise.all([
    zotero.listCollections(),
    zotero.getLibraryName().catch(() => '我的文库'),
    listRecent().catch(() => []),
    // 已保存搜索是可选能力：群组文库或旧版 Zotero 上取不到时不该拖垮整棵树。
    zotero.listSavedSearches().catch(() => []),
  ])
  const data: ZoteroTree = { collections, libraryName, recentCount: recent.length, searches }
  ok(res, data)
}

/**
 * 用户可访问的群组文库。
 *
 * 群组列表永远挂在用户文库前缀下（`/api/users/0/groups`），所以这里显式回到
 * 用户文库上下文执行，避免调用方把 `library` 参数一路带进来时打错地址。
 */
async function handleGroups(res: ServerResponse): Promise<void> {
  ok(res, await runInLibrary(USER_LIBRARY, () => zotero.listGroups()))
}

/** 合法的条目列表范围（虚拟分类）。 */
const SCOPES = ['library', 'publications', 'unfiled', 'trash', 'recent'] as const

function isScope(value: string): value is ZoteroItemScope {
  return (SCOPES as readonly string[]).includes(value)
}

/** 搜索框左侧三档；不认识的值退回 Zotero 默认的标题 / 作者 / 年份。 */
const SEARCH_MODES = ['titleCreatorYear', 'fields', 'everything'] as const

function parseSearchMode(value: string | null): ZoteroSearchMode {
  return (SEARCH_MODES as readonly string[]).includes(value ?? '')
    ? value as ZoteroSearchMode
    : 'titleCreatorYear'
}

async function handleItems(res: ServerResponse, params: URLSearchParams): Promise<void> {
  const scopeParam = params.get('scope')
  if (scopeParam !== null && !isScope(scopeParam)) {
    fail(res, 400, 'bad_request', `未知 scope ${scopeParam}`)
    return
  }
  const collectionKey = params.get('collectionKey') ?? undefined
  const q = params.get('q') ?? undefined
  const qmode = parseSearchMode(params.get('qmode'))
  const tags = params.getAll('tag').map((tag) => tag.trim()).filter((tag) => tag !== '')
  const tagMode = params.get('tagMode') === 'any' ? 'any' : 'all'
  // 排序：只认按标题，方向缺省正序；不认识的取值一律退回原始顺序。
  const sortDirection = params.get('direction') === 'desc' ? 'desc' : 'asc'
  const sort = params.get('sort') === 'title' ? 'title' as const : undefined
  const limit = clampLimit(params.get('limit'))
  const offset = parseOffset(params.get('offset'))
  const searchKey = params.get('searchKey')
  if (searchKey !== null && searchKey !== '') {
    // 已保存搜索由 Zotero 自己在本地求值（本地 API 独有），结果集上仍能搜索/筛选。
    if (!KEY_PATTERN.test(searchKey)) {
      fail(res, 400, 'bad_request', 'searchKey 格式不合法')
      return
    }
    const result = await zotero.listSavedSearchItems(searchKey, {
      q,
      qmode,
      tags,
      tagMode,
      sort,
      direction: sortDirection,
      limit,
      offset,
    })
    ok(res, { total: result.total, items: result.items })
    return
  }
  if (scopeParam === 'recent') {
    // Zotero 本地 API 不含「最近阅读」；这份名单完全来自本插件的阅读进度记录。
    const result = await zotero.listRecentItems(await listRecent(RECENT_LIMIT), {
      q,
      qmode,
      tags,
      tagMode,
      sort,
      direction: sortDirection,
      limit,
      offset,
    })
    ok(res, { total: result.total, items: result.items })
    return
  }
  const result = await zotero.listItems({
    scope: scopeParam === null ? undefined : scopeParam,
    collectionKey,
    q,
    qmode,
    tags,
    tagMode,
    sort,
    direction: sort === undefined ? undefined : sortDirection,
    limit,
    offset,
  })
  const data: ZoteroItems = { total: result.total, items: result.items }
  ok(res, data)
}

async function handleTags(res: ServerResponse): Promise<void> {
  const data: ZoteroTags = await zotero.listTags()
  ok(res, data)
}

/** 当前范围内的标签用量（供标签面板列出范围标签）。 */
async function handleTagUsage(res: ServerResponse, params: URLSearchParams): Promise<void> {
  const scopeParam = params.get('scope')
  if (scopeParam !== null && !isScope(scopeParam)) {
    fail(res, 400, 'bad_request', `未知 scope ${scopeParam}`)
    return
  }
  const collectionKeys = params.getAll('collectionKey')
    .map((key) => key.trim())
    .filter((key) => key !== '')
  const data: ZoteroTags = await zotero.listTagUsage({
    scope: scopeParam === null ? undefined : scopeParam,
    collectionKeys: collectionKeys.length === 0 ? undefined : collectionKeys,
    q: params.get('q') ?? undefined,
    qmode: parseSearchMode(params.get('qmode')),
  })
  ok(res, data)
}

async function handleItem(res: ServerResponse, params: URLSearchParams): Promise<void> {
  const key = params.get('key')
  if (!key) {
    fail(res, 400, 'bad_request', '缺少必填参数 key')
    return
  }
  const style = params.get('style') ?? 'apa'
  const data: ZoteroItemDetail = await zotero.getItemDetail(key, style)
  ok(res, data)
}

async function handleFulltext(res: ServerResponse, params: URLSearchParams): Promise<void> {
  const key = requireKey({ key: params.get('key') }, 'key')
  ok(res, await zotero.getItemFulltext(key))
}

async function handleBibliography(res: ServerResponse, params: URLSearchParams): Promise<void> {
  const keys = [...new Set(params.getAll('key'))]
  const style = params.get('style')
  if (keys.length === 0 || keys.length > MAX_BIBLIOGRAPHY_ITEMS || keys.some((key) => !KEY_PATTERN.test(key))) {
    throw new ZoteroError('bad_request', `请提供 1 至 ${MAX_BIBLIOGRAPHY_ITEMS} 个有效的 Zotero 条目 key`)
  }
  if (!isBibliographyStyle(style)) throw new ZoteroError('bad_request', '不支持的参考文献样式')
  ok(res, await zotero.getBibliography(keys, style))
}

async function handleCollectionBib(res: ServerResponse, params: URLSearchParams): Promise<void> {
  const key = params.get('key')
  if (!key) {
    fail(res, 400, 'bad_request', '缺少必填参数 key')
    return
  }
  const style = params.get('style') ?? 'apa'
  const data: ZoteroCollectionBib = await zotero.getCollectionBib(key, style)
  ok(res, data)
}

/** Zotero key：8 位，字母表排除了易混淆的 0 / 1 / O。 */
export const KEY_PATTERN = /^[23456789ABCDEFGHIJKLMNPQRSTUVWXYZ]{8}$/u

/** 允许直接流式读取的附件类型；后续加 Word 等格式只需在此追加。 */
const SERVABLE_TYPES = new Set(['application/pdf'])

interface ByteRange {
  start: number
  end: number
}

/** 只支持单段 Range；`null` 表示无 Range，`'invalid'` 表示应回 416。 */
function parseRange(header: string | undefined, size: number): ByteRange | 'invalid' | null {
  if (header === undefined || header.trim() === '') return null
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header.trim())
  if (match === null) return 'invalid'
  const rawStart = match[1] ?? ''
  const rawEnd = match[2] ?? ''
  if (rawStart === '' && rawEnd === '') return 'invalid'
  let start: number
  let end: number
  if (rawStart === '') {
    const suffix = Number.parseInt(rawEnd, 10)
    if (!Number.isFinite(suffix) || suffix <= 0) return 'invalid'
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number.parseInt(rawStart, 10)
    end = rawEnd === '' ? size - 1 : Number.parseInt(rawEnd, 10)
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= size || start > end) return 'invalid'
  return { start, end: Math.min(end, size - 1) }
}

/** RFC 5987 的 `filename*` 编码。 */
function encodeFilename(filename: string): string {
  return encodeURIComponent(filename).replace(/['()*]/gu, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}

async function handleFile(req: IncomingMessage, res: ServerResponse, params: URLSearchParams): Promise<void> {
  const key = params.get('key') ?? ''
  if (!KEY_PATTERN.test(key)) {
    fail(res, 400, 'bad_request', '附件 key 格式不合法')
    return
  }
  const file = await zotero.getAttachmentFile(key)
  // `getAttachmentFile` 已经把 MIME 规范化过了（小写、无参数、缺失时按后缀兜底）。
  const contentType = file.contentType
  if (!SERVABLE_TYPES.has(contentType)) {
    fail(res, 415, 'bad_request', `暂不支持预览 ${file.contentType || '该附件类型'}`)
    return
  }
  const range = parseRange(req.headers.range, file.size)
  if (range === 'invalid') {
    res.writeHead(416, {
      'content-range': `bytes */${file.size}`,
      'cache-control': 'no-store',
    })
    res.end()
    return
  }
  const headers: Record<string, string | number> = {
    'content-type': contentType,
    'content-disposition': `inline; filename*=UTF-8''${encodeFilename(file.filename)}`,
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  }
  let stream
  if (range === null) {
    headers['content-length'] = file.size
    res.writeHead(200, headers)
    stream = createReadStream(file.path)
  } else {
    headers['content-range'] = `bytes ${range.start}-${range.end}/${file.size}`
    headers['content-length'] = range.end - range.start + 1
    res.writeHead(206, headers)
    stream = createReadStream(file.path, { start: range.start, end: range.end })
  }
  // 客户端中途关掉（关面板、pdf.js 放弃这次请求）就把文件句柄一起放掉，
  // 否则大 PDF 的读流会一直挂到进程结束。
  res.on('close', () => stream.destroy())
  stream.on('error', () => res.destroy())
  stream.pipe(res)
}

/**
 * 附件可读性探测：只回答「这个附件的文件在不在、是什么、能不能预览」。
 *
 * 存在的唯一理由是**把 `/api/file` 的失败原因说清楚**。那条路径的响应体是
 * 二进制流，失败时 pdf.js 只能看到状态码，用户拿到的是
 * 「Unexpected server response (404) while retrieving PDF "dsh-app://…"」；
 * 前端在此之后调一次本端点，就能把「附件文件不存在：/path/xxx.pdf」
 * 这种能自己动手修的信息显示出来。
 */
async function handleAttachmentInfo(res: ServerResponse, params: URLSearchParams): Promise<void> {
  const key = params.get('key') ?? ''
  if (!KEY_PATTERN.test(key)) {
    fail(res, 400, 'bad_request', '附件 key 格式不合法')
    return
  }
  const file = await zotero.getAttachmentFile(key)
  const data: ZoteroAttachmentInfo = {
    key: file.key,
    filename: file.filename,
    contentType: file.contentType,
    size: file.size,
    servable: SERVABLE_TYPES.has(file.contentType),
  }
  ok(res, data)
}

/** 分离进程启动外部命令；参数数组传递，不经过 shell。 */
function spawnDetached(command: string, args: string[]): Promise<void> {
  return new Promise<void>((resolvePromise, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' })
    child.once('spawn', () => {
      child.unref()
      resolvePromise()
    })
    child.once('error', (error: Error) => {
      reject(new ZoteroError('internal_error', `无法打开外部应用：${error.message}`))
    })
  })
}

/** 用系统默认处理器打开 `zotero://` URL。 */
function openExternal(url: string): Promise<void> {
  const command = process.platform === 'darwin'
    ? 'open'
    : process.platform === 'win32'
      ? 'rundll32'
      : 'xdg-open'
  const args = process.platform === 'win32'
    ? ['url.dll,FileProtocolHandler', url]
    : [url]
  return spawnDetached(command, args)
}

/**
 * 启动 / 激活 Zotero 主窗口：没有可定位的分类 key 时用（文库根、虚拟分类）。
 * `zotero://select/library` 不是合法的 select URL，只能交给系统唤起应用。
 */
function activateZotero(): Promise<void> {
  if (process.platform === 'darwin') return spawnDetached('open', ['-a', 'Zotero'])
  if (process.platform === 'win32') return spawnDetached('cmd.exe', ['/c', 'start', '', 'zotero'])
  return spawnDetached('zotero', [])
}

/** 读取小请求体；超过上限直接拒绝，避免被大 body 拖住。 */
async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    size += buffer.length
    if (size > limit) throw new ZoteroError('bad_request', '请求体过大')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function handleOpenInZotero(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const record = await readJsonBody(req, 4096)
  const key = typeof record.key === 'string' ? record.key : ''
  const kind = record.kind === 'item'
    || record.kind === 'attachment'
    || record.kind === 'collection'
    || record.kind === 'search'
    || record.kind === 'library'
    ? record.kind
    : null
  if (kind === null) {
    fail(res, 400, 'bad_request', 'kind 不合法')
    return
  }
  if (kind === 'library') {
    // 群组上下文：直接选中那个群组文库，而不是用户文库。
    const groupId = currentGroupId()
    if (groupId === null) {
      await activateZotero()
    } else {
      await openExternal(`zotero://select/groups/${groupId}`)
    }
    ok(res, { opened: true })
    return
  }
  if (!KEY_PATTERN.test(key)) {
    fail(res, 400, 'bad_request', 'key 格式不合法')
    return
  }
  // 群组与用户文库的 select URL 只差前缀：`groups/<id>` 对 `library`。
  const groupId = currentGroupId()
  const libraryPath = groupId === null ? 'library' : `groups/${groupId}`
  if (kind === 'collection') {
    // Zotero 主窗口选中该分类，右侧即为该分类的文献列表。
    await openExternal(`zotero://select/${libraryPath}/collections/${key}`)
    ok(res, { opened: true })
    return
  }
  if (kind === 'search') {
    // 已保存搜索同样可以定位：左栏选中它，右侧是搜索结果。
    await openExternal(`zotero://select/${libraryPath}/searches/${key}`)
    ok(res, { opened: true })
    return
  }
  let url = `zotero://select/${libraryPath}/items/${key}`
  if (kind === 'attachment') {
    if (
      record.page !== undefined
      && (typeof record.page !== 'number'
        || !Number.isInteger(record.page)
        || record.page < 1
        || record.page > 10000)
    ) {
      fail(res, 400, 'bad_request', 'page 必须是 1–10000 的整数')
      return
    }
    url = `zotero://open-pdf/${libraryPath}/items/${key}`
    if (record.page !== undefined) url += `?page=${record.page}`
  }
  await openExternal(url)
  ok(res, { opened: true })
}

/**
 * 允许 `open-url` 打开的站点白名单。
 *
 * 三个站各管一段，能力不重叠：WoS MJL 给收录核验、LetPub 给投稿参考、
 * Scimago 给 SJR。**easyScholar 不在里面** —— 它有官方开放接口，指标由
 * `journal-rank` 在服务端查回、就地显示，不需要打开它的网页（而且它是单页
 * 应用，URL 带不进具体期刊，打开了也只能落到首页）。
 *
 * 不给「打开任意 URL」的能力：那等于把系统默认浏览器变成可由渲染层驱动的
 * 任意跳转原语 —— 网页里注入一行就能把用户送去钓鱼页。这里只放期刊查询站，
 * 而且是 https + host 精确匹配，不做后缀匹配（`letpub.com.cn.evil.com` 不通过）。
 */
const ALLOWED_EXTERNAL_HOSTS = new Set([
  'mjl.clarivate.com',
  'letpub.com.cn',
  'www.letpub.com.cn',
  'www.scimagojr.com',
])

/**
 * 在用户的默认浏览器里打开一个期刊查询页。
 *
 * 只做跳转，不在插件里请求、缓存或存储任何第三方数据 —— 影响因子与分区是
 * 商业授权数据，插件既不内置也不代为查询，数据责任留在用户和那些站点之间。
 */
async function handleOpenUrl(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const record = await readJsonBody(req, 4096)
  const raw = typeof record.url === 'string' ? record.url : ''
  let target: URL
  try {
    target = new URL(raw)
  } catch {
    fail(res, 400, 'bad_request', 'url 不合法')
    return
  }
  if (target.protocol !== 'https:') {
    fail(res, 400, 'bad_request', '只允许 https 链接')
    return
  }
  const host = target.hostname.toLowerCase()
  if (!ALLOWED_EXTERNAL_HOSTS.has(host)) {
    fail(res, 400, 'bad_request', `不在允许的站点列表内：${host}`)
    return
  }
  await openExternal(target.toString())
  ok(res, { opened: true })
}

/**
 * 打开「去那儿修」的系统面板。
 *
 * 目前只认 macOS 的「文件与文件夹」授权：插件读不到 Zotero 附件时，绝大多数是
 * 这个开关没给（Zotero 自己有权限，所以「Zotero 里正常」）。入口埋得深
 * （系统设置 → 隐私与安全性 → 文件与文件夹），与其让用户自己找，不如给个按钮。
 */
async function handleOpenSettings(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const record = await readJsonBody(req, 4096)
  if (record.target !== 'privacy-files') {
    fail(res, 400, 'bad_request', '未知的设置面板')
    return
  }
  if (process.platform !== 'darwin') {
    fail(res, 400, 'bad_request', '只有 macOS 提供「文件与文件夹」授权面板')
    return
  }
  await openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders')
  ok(res, { opened: true })
}

// ---- 阅读位置 ---------------------------------------------------------------

/**
 * 某个附件在**本插件里**上次读到第几页；没记过时数据为 `null`。
 *
 * 与 Zotero 无关：不读它的数据目录、不读它的库文件（Zotero 运行期对
 * `zotero.sqlite` 持独占锁，而 `dataDir` 又可能是任意位置，靠不住）。
 */
async function handleReadPosition(res: ServerResponse, params: URLSearchParams): Promise<void> {
  const key = params.get('key') ?? ''
  if (!KEY_PATTERN.test(key)) {
    fail(res, 400, 'bad_request', '附件 key 格式不合法')
    return
  }
  ok(res, await loadPosition(key))
}

/** 记下本插件读到第几页（0 基）。与 Zotero 不同步，只记在自己这儿。 */
async function handleReadPositionSave(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const record = await readJsonBody(req, 4096)
  const key = requireKey(record, 'key')
  const pageIndex = record.pageIndex
  if (
    typeof pageIndex !== 'number'
    || !Number.isInteger(pageIndex)
    || pageIndex < 0
    || pageIndex > 100_000
  ) {
    throw new ZoteroError('bad_request', 'pageIndex 必须是从 0 开始的整数页码')
  }
  ok(res, await savePosition(key, pageIndex))
}

// ---- 视图状态（信息浮层开合 + 浮层几何）-------------------------------------

/** 视图状态写请求的 body 上限：几十条「位置 + 尺寸」，几 KB 就打住了。 */
const VIEW_STATE_BODY_LIMIT = 32 * 1024

/** 一次最多写这么多条浮层几何（正常一次只拖一个窗口）。 */
const MAX_BOX_PATCHES = 20

/** 开合表：只收布尔值，键名限短字母，免得被塞进任意垃圾。 */
function optionalSections(raw: unknown): Record<string, boolean> | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ZoteroError('bad_request', 'sections 必须是对象')
  }
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > 32) throw new ZoteroError('bad_request', 'sections 项目过多')
  const result: Record<string, boolean> = {}
  for (const [key, value] of entries) {
    if (!/^[A-Za-z]{1,24}$/u.test(key)) throw new ZoteroError('bad_request', `sections 的键名不合法：${key}`)
    if (typeof value !== 'boolean') throw new ZoteroError('bad_request', `sections.${key} 必须是布尔值`)
    result[key] = value
  }
  return result
}

/** 浮层坐标：两维都必须是有限数字（允许负数，多屏时窗口左边可能为负）。 */
function optionalPos(raw: unknown): ZoteroPanelPos | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'object' || raw === null) throw new ZoteroError('bad_request', 'pos 必须是对象')
  const record = raw as Record<string, unknown>
  const read = (field: 'left' | 'top'): number => {
    const value = record[field]
    if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 20_000) {
      throw new ZoteroError('bad_request', `pos.${field} 必须是有效坐标`)
    }
    return Math.round(value)
  }
  return { left: read('left'), top: read('top') }
}

/** 浮层尺寸：给个宽松但有界的范围，避免存档里出现 0 或天文数字。 */
function optionalSize(raw: unknown): ZoteroPanelSize | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'object' || raw === null) throw new ZoteroError('bad_request', 'size 必须是对象')
  const record = raw as Record<string, unknown>
  const read = (field: 'width' | 'height', min: number): number => {
    const value = record[field]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > 20_000) {
      throw new ZoteroError('bad_request', `size.${field} 超出范围`)
    }
    return Math.round(value)
  }
  return { width: read('width', 100), height: read('height', 80) }
}

/**
 * 信息浮层各区块开合 + 每个条目的浮层几何。
 *
 * 与阅读进度同一个文件（`view-state.json`），但不与它共用请求：翻页写得勤，
 * 没必要把几何一起搬来搬去。
 */
async function handleViewState(res: ServerResponse): Promise<void> {
  ok(res, await loadViewState())
}

async function handleViewStateSave(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const record = await readJsonBody(req, VIEW_STATE_BODY_LIMIT)
  const patch: ViewStatePatch = {}
  if (record.infoTab !== undefined) {
    if (record.infoTab !== 'details' && record.infoTab !== 'notes' && record.infoTab !== 'annotations' && record.infoTab !== 'reading' && record.infoTab !== 'matrices') {
      throw new ZoteroError('bad_request', 'infoTab 无效')
    }
    patch.infoTab = record.infoTab
  }
  const sections = optionalSections(record.sections)
  if (sections !== undefined) patch.sections = sections
  if (record.boxes !== undefined) {
    if (!Array.isArray(record.boxes)) throw new ZoteroError('bad_request', 'boxes 必须是数组')
    if (record.boxes.length > MAX_BOX_PATCHES) throw new ZoteroError('bad_request', 'boxes 一次写太多条')
    patch.boxes = record.boxes.map((entry) => {
      if (typeof entry !== 'object' || entry === null) {
        throw new ZoteroError('bad_request', 'boxes 的元素必须是对象')
      }
      const item = entry as Record<string, unknown>
      const itemKey = requireKey(item, 'itemKey')
      const kind = item.kind
      if (kind !== 'outline' && kind !== 'info') {
        throw new ZoteroError('bad_request', 'kind 只能是 outline 或 info')
      }
      const pos = optionalPos(item.pos)
      const size = optionalSize(item.size)
      if (pos === undefined && size === undefined) {
        throw new ZoteroError('bad_request', '浮层几何至少要带 pos 或 size')
      }
      return {
        itemKey,
        kind,
        ...(pos === undefined ? {} : { pos }),
        ...(size === undefined ? {} : { size }),
      }
    })
  }
  if (patch.infoTab === undefined && patch.sections === undefined && patch.boxes === undefined) {
    throw new ZoteroError('bad_request', '没有要保存的内容')
  }
  ok(res, await saveViewState(patch))
}

// ---- 笔记读写 ---------------------------------------------------------------

/**
 * 笔记写请求的 body 上限。
 *
 * 正文本身另有一条 512 KB 的语义上限（在 `notes.ts` 里查），这里给的是 JSON 信封
 * 加转义后的宽松天花板——`"` 会变成 `\"`，按最坏情况留 4 倍余量。
 */
const NOTE_BODY_LIMIT = 2 * 1024 * 1024

/** 读取并解析 JSON 请求体；非对象一律按空对象处理，交给字段校验报错。 */
async function readJsonBody(req: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  let input: unknown
  try {
    input = JSON.parse(await readBody(req, limit))
  } catch (error) {
    if (error instanceof ZoteroError) throw error
    throw new ZoteroError('bad_request', '请求体不是合法 JSON')
  }
  return (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>
}

/** 取一个合法的 Zotero key。 */
export function requireKey(record: Record<string, unknown>, field: string): string {
  const value = record[field]
  if (typeof value !== 'string' || !KEY_PATTERN.test(value)) {
    throw new ZoteroError('bad_request', `${field} 不是合法的 Zotero key`)
  }
  return value
}

/**
 * 取条目版本。
 *
 * 缺失就不发请求，而不是让 Zotero 收到一个 `NaN` / `0` 的前置条件：前者会被判 428，
 * 后者判 412，两种都要用户在错误文案里猜「我什么都没填，怎么就版本不符」。
 */
function requireVersion(record: Record<string, unknown>): number {
  const version = record.version
  if (typeof version !== 'number' || !Number.isInteger(version) || version <= 0) {
    throw new ZoteroError('bad_request', '缺少 version：写入必须带上该条目当前的版本号。')
  }
  return version
}

function requireNoteBody(record: Record<string, unknown>): string {
  const note = record.note
  if (typeof note !== 'string') throw new ZoteroError('bad_request', 'note 必须是字符串')
  return note
}

/** 笔记原始正文：不经清洗、不截断，只给编辑器用。 */
async function handleNoteRaw(res: ServerResponse, params: URLSearchParams): Promise<void> {
  const raw = params.get('key')
  if (raw === null || !KEY_PATTERN.test(raw)) {
    fail(res, 400, 'bad_request', '笔记 key 格式不合法')
    return
  }
  const data: ZoteroNoteRaw = await zotero.getNoteRaw(raw)
  ok(res, data)
}

async function handleNoteCreate(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const record = await readJsonBody(req, NOTE_BODY_LIMIT)
  const data: ZoteroWriteRef = await createNote({
    parentItem: record.parentItem === null ? null : requireKey(record, 'parentItem'),
    note: requireNoteBody(record),
  })
  ok(res, data)
}

async function handleNoteUpdate(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const record = await readJsonBody(req, NOTE_BODY_LIMIT)
  const key = requireKey(record, 'key')
  const updated = await updateNote({ key, version: requireVersion(record), note: requireNoteBody(record) })
  ok(res, updated)
}

async function handleNoteDelete(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const record = await readJsonBody(req, 4096)
  const key = requireKey(record, 'key')
  await deleteNote({ key, version: requireVersion(record) })
  ok(res, { key, version: null })
}

async function handleItemTag(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const record = await readJsonBody(req, 16 * 1024)
  const key = requireKey(record, 'key')
  const operation = record.operation
  const oldTag = record.oldTag
  const newTag = typeof record.newTag === 'string' ? record.newTag.trim() : ''
  if (!['add', 'edit', 'delete'].includes(String(operation)) ||
      (operation !== 'add' && (typeof oldTag !== 'string' || oldTag === '')) ||
      (operation !== 'delete' && (newTag === '' || newTag.length > 255 || /[\r\n]/u.test(newTag)))) {
    throw new ZoteroError('bad_request', '标签名称或操作不合法。')
  }
  const current = await zotero.getItemTagState(key)
  if (current.version <= 0) throw new ZoteroError('bad_request', '无法获取条目版本，请刷新后重试。')
  if (operation !== 'add' && !current.tags.some((entry) => entry.tag === oldTag)) {
    throw new ZoteroError('bad_request', '该标签已被移除，请刷新详情。')
  }
  if (operation !== 'delete' && current.tags.some((entry) => entry.tag === newTag && entry.tag !== oldTag)) {
    throw new ZoteroError('bad_request', '该条目已有同名标签。')
  }
  const tags = operation === 'add'
    ? [...current.tags, { tag: newTag }]
    : current.tags.flatMap((entry) => entry.tag !== oldTag ? [entry] : operation === 'delete' ? [] : [{ tag: newTag }])
  const written = await requestWrite('PATCH', `/items/${encodeURIComponent(key)}`, { body: { tags }, version: current.version })
  const version = written.version ?? (await zotero.getItemTagState(key)).version
  ok(res, { tags: tags.map((entry) => entry.tag), version })
}

async function handleItemCollection(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (currentGroupId() !== null) throw new ZoteroError('bad_request', '群组文库暂不支持分类写入。')
  const record = await readJsonBody(req, 16 * 1024)
  const key = requireKey(record, 'key')
  const operation = record.operation
  const collectionKey = operation === 'create' ? undefined : requireKey(record, 'collectionKey')
  if (operation === 'add' || operation === 'remove') {
    const current = await zotero.getItemCollectionState(key)
    if (current.version <= 0) throw new ZoteroError('bad_request', '无法获取条目版本，请刷新后重试。')
    const collections = operation === 'add'
      ? [...new Set([...current.collections, collectionKey!])]
      : current.collections.filter((entry) => entry !== collectionKey)
    await patchItem(current.key, { collections }, current.version)
    ok(res, { collections })
    return
  }
  if (operation === 'create' || operation === 'rename') {
    const name = typeof record.name === 'string' ? record.name.trim() : ''
    if (!name || name.length > 255 || /[\r\n]/u.test(name)) throw new ZoteroError('bad_request', '分类名称不合法。')
    if (operation === 'create') {
      const parent = record.parentKey
      if (parent !== false && (typeof parent !== 'string' || !/^[A-Z0-9]{8}$/u.test(parent))) throw new ZoteroError('bad_request', '父分类不合法。')
      const result = await requestWrite<{ successful?: Record<string, { key?: string }>; success?: Record<string, string>; failed?: Record<string, unknown> }>('POST', '/collections', { body: [{ name, parentCollection: parent }] })
      const created = result.data?.successful?.['0']?.key ?? result.data?.success?.['0']
      if (!created || Object.keys(result.data?.failed ?? {}).length) throw new ZoteroError('bad_request', `新建分类失败：${JSON.stringify(result.data?.failed ?? {})}`)
      zotero.invalidateCollectionCache()
      ok(res, { collectionKey: created })
      return
    }
    const version = await zotero.getCollectionVersion(collectionKey!)
    if (version <= 0) throw new ZoteroError('bad_request', '无法获取分类版本，请刷新后重试。')
    await requestWrite('PATCH', `/collections/${encodeURIComponent(collectionKey!)}`, { body: { name }, version })
  } else if (operation === 'delete') {
    const version = await zotero.getCollectionVersion(collectionKey!)
    if (version <= 0) throw new ZoteroError('bad_request', '无法获取分类版本，请刷新后重试。')
    await requestWrite('DELETE', `/collections/${encodeURIComponent(collectionKey!)}`, { version })
  } else throw new ZoteroError('bad_request', '分类操作不合法。')
  zotero.invalidateCollectionCache()
  ok(res, {})
}

// ---- 标注写 -----------------------------------------------------------------

/**
 * 标注写请求的 body 上限。
 *
 * 标注只有短字段（评论、页码、标签），64 KB 已经是「把整段论文粘进评论」的量级；
 * 真正的语义上限（评论 16 KB）在 `annotation-writes.ts` 里查。
 */
const ANNOTATION_BODY_LIMIT = 64 * 1024

async function handleAnnotationPatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const record = await readJsonBody(req, ANNOTATION_BODY_LIMIT)
  const key = requireKey(record, 'key')
  // `patch` 的字段白名单与取值规则都在 annotation-writes 里查：面板和模型工具共用同一套。
  const version = await patchAnnotation({ key, version: requireVersion(record), patch: record.patch })
  ok(res, { key, version })
}

async function handleAnnotationDelete(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const record = await readJsonBody(req, 4096)
  const key = requireKey(record, 'key')
  await deleteAnnotation({ key, version: requireVersion(record) })
  ok(res, { key, version: null })
}

/**
 * 新建标注的 body 上限。
 *
 * 比改字段宽得多：一条 drafts 里带着选中原文，整段跨页选区能有几万字。真正的条数与
 * 长度上限在 `annotation-writes.ts` 里查。
 */
const ANNOTATION_CREATE_BODY_LIMIT = 512 * 1024

async function handleAnnotationCreate(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const record = await readJsonBody(req, ANNOTATION_CREATE_BODY_LIMIT)
  const created = await createAnnotations({
    parentItem: requireKey(record, 'parentItem'),
    annotations: record.annotations,
  })
  ok(res, created)
}

/** 翻译请求的 body 上限：4000 字原文按最坏转义情况留 8 倍余量。 */
const TRANSLATE_BODY_LIMIT = 64 * 1024

/**
 * 划词翻译。
 *
 * `text` 必填，`provider` / `target` 只是覆盖项，缺省时由翻译器读设置里的默认值 ——
 * 面板不需要知道用户配了什么，改设置也不用刷新面板。
 */
async function handleTranslate(
  req: IncomingMessage,
  res: ServerResponse,
  deps: HandlerDeps,
): Promise<void> {
  const translate = deps.translate
  if (translate === undefined) {
    throw new ZoteroError('translate_unavailable', '翻译通道未就绪：插件入口没有注入翻译器')
  }
  const record = await readJsonBody(req, TRANSLATE_BODY_LIMIT)
  const text = record.text
  if (typeof text !== 'string') {
    throw new ZoteroError('bad_request', 'text 必须是字符串')
  }
  const provider = record.provider
  if (provider !== undefined && provider !== 'bing' && provider !== 'deepseek') {
    throw new ZoteroError('bad_request', 'provider 只能是 bing 或 deepseek')
  }
  const target = record.target
  if (target !== undefined && typeof target !== 'string') {
    throw new ZoteroError('bad_request', 'target 必须是字符串')
  }
  ok(res, await translate({ text, provider, target }))
}

/** 查询 body 上限：只带一个期刊名，4 KB 足够。 */
const JOURNAL_RANK_BODY_LIMIT = 4096

/**
 * 按刊名查期刊等级。
 *
 * 返回的 `status` 决定界面怎么显示：`no_key` 与 `miss` 都是正常态（前者提示去
 * 设置页填密钥，后者说明这刊不在 easyScholar 库里），只有 `failed` 是异常。
 * 一律走 200，让渲染层按 status 分支处理，而不是拿 HTTP 状态码表达业务语义。
 */
async function handleJournalRank(
  req: IncomingMessage,
  res: ServerResponse,
  deps: HandlerDeps,
): Promise<void> {
  const journalRank = deps.journalRank
  if (journalRank === undefined) {
    throw new ZoteroError('internal_error', '期刊等级查询未就绪：插件入口没有注入查询器')
  }
  const record = await readJsonBody(req, JOURNAL_RANK_BODY_LIMIT)
  const name = record.publicationName
  if (typeof name !== 'string' || name.trim() === '') {
    throw new ZoteroError('bad_request', 'publicationName 必须是非空字符串')
  }
  // 刊名长度上限：真实刊名没有这么长，超长只可能是构造出来的请求。
  if (name.length > 300) {
    throw new ZoteroError('bad_request', 'publicationName 过长')
  }
  ok(res, await journalRank({ publicationName: name }))
}

/** 按刊名查归一标签（Style / 本地缓存 / API），一律 200 + status 表达业务语义。 */
async function handleJournalTags(
  req: IncomingMessage,
  res: ServerResponse,
  deps: HandlerDeps,
): Promise<void> {
  const journalTags = deps.journalTags
  if (journalTags === undefined) {
    throw new ZoteroError('internal_error', '期刊标签查询未就绪：插件入口没有注入查询器')
  }
  const record = await readJsonBody(req, JOURNAL_RANK_BODY_LIMIT)
  const name = record.publicationName
  if (typeof name !== 'string' || name.trim() === '') {
    throw new ZoteroError('bad_request', 'publicationName 必须是非空字符串')
  }
  if (name.length > 300) {
    throw new ZoteroError('bad_request', 'publicationName 过长')
  }
  ok(res, await journalTags({ publicationName: name }))
}

/**
 * action → 允许的 HTTP 方法。
 *
 * 写 action 一律走 `POST /<verb>` 形态（真实 Zotero 动词由 write.ts 决定），这样
 * 面板侧只需一个 `post()` 助手，方法白名单也只有一 GET / POST 两种，好核对。
 * 用 Map 而非对象字面量：`action` 来自 URL，`constructor` 之类的名字不该命中原型链。
 */
const ROUTE_METHODS = new Map<string, 'GET' | 'POST'>([
  ['health', 'GET'],
  ['tree', 'GET'],
  ['groups', 'GET'],
  ['items', 'GET'],
  ['tags', 'GET'],
  ['tag-usage', 'GET'],
  ['item', 'GET'],
  ['bibliography', 'GET'],
  ['collection-bib', 'GET'],
  ['fulltext', 'GET'],
  ['file', 'GET'],
  ['attachment-info', 'GET'],
  ['mcp-tools', 'GET'],
  ['auth-status', 'GET'],
  ['read-position', 'GET'],
  ['view-state', 'GET'],
  ['review-evidence', 'GET'],
  ['note-raw', 'GET'],
  ['notes', 'GET'],
  ['open-in-zotero', 'POST'],
  ['open-settings', 'POST'],
  ['open-url', 'POST'],
  ['authorize', 'POST'],
  ['note-create', 'POST'],
  ['note-update', 'POST'],
  ['note-delete', 'POST'],
  ['item-tag', 'POST'],
  ['item-collection', 'POST'],
  ['annotation-patch', 'POST'],
  ['annotation-delete', 'POST'],
  ['annotation-create', 'POST'],
  ['read-position-save', 'POST'],
  ['view-state-save', 'POST'],
  ['research-work', 'POST'],
  ['research-evidence', 'POST'],
  ['review-evidence-save', 'POST'],
  ['translate', 'POST'],
  ['journal-rank', 'POST'],
  ['journal-tags', 'POST'],
  ['visual-capabilities', 'GET'],
  ['visual-blob', 'GET'],
  ['visual-draft', 'GET'],
  ['visual-ocr-pages', 'GET'],
  ['visual-catalog', 'GET'],
  ['visual-analyze', 'POST'],
  ['visual-merge-table', 'POST'],
  ['visual-draft-save', 'POST'],
  ['visual-commit', 'POST'],
  ['visual-ocr-save', 'POST'],
])

/** 构造挂在 `webServer` 上的前缀路由处理器。 */
export function createHandler(
  deps: HandlerDeps = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    if (!isTrusted(req)) {
      fail(res, 403, 'bad_request', '拒绝非回环来源的请求')
      return
    }

    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
    if (!url.pathname.startsWith(ROUTE_PREFIX)) {
      fail(res, 404, 'bad_request', `未知路由 ${url.pathname}`)
      return
    }
    const action = url.pathname.slice(ROUTE_PREFIX.length)
    const method = req.method ?? 'GET'
    const allowedMethod = ROUTE_METHODS.get(action)
    if (allowedMethod === undefined) {
      fail(res, 404, 'bad_request', `未知 action ${action}`)
      return
    }
    if (method !== allowedMethod) {
      fail(res, 405, 'bad_request', `该端点仅支持 ${allowedMethod}，收到 ${method}`)
      return
    }
    if (WRITE_ACTIONS.has(action) && !hasWriteIntent(req)) {
      fail(res, 403, 'bad_request', '拒绝未带写标记的请求')
      return
    }
    // 文库上下文：整条请求（含写请求）都在指定的文库前缀下执行。
    const library = normalizeLibrary(url.searchParams.get('library'))
    if (library === null) {
      fail(res, 400, 'bad_request', 'library 参数不合法')
      return
    }

    try {
      await runInLibrary(library, async () => {
        switch (action) {
          case 'health':
            await handleHealth(res,deps)
            return
          case 'tree':
            await handleTree(res)
            return
          case 'groups':
            await handleGroups(res)
            return
          case 'items':
            await handleItems(res, url.searchParams)
            return
          case 'tags':
            await handleTags(res)
            return
          case 'tag-usage':
            await handleTagUsage(res, url.searchParams)
            return
          case 'item':
            await handleItem(res, url.searchParams)
            return
          case 'bibliography':
            await handleBibliography(res, url.searchParams)
            return
          case 'fulltext':
            await handleFulltext(res, url.searchParams)
            return
          case 'collection-bib':
            await handleCollectionBib(res, url.searchParams)
            return
          case 'file':
            await handleFile(req, res, url.searchParams)
            return
          case 'attachment-info':
            await handleAttachmentInfo(res, url.searchParams)
            return
          case 'open-in-zotero':
            await handleOpenInZotero(req, res)
            return
          case 'open-settings':
            await handleOpenSettings(req, res)
            return
          case 'open-url':
            await handleOpenUrl(req, res)
            return
          case 'mcp-tools':
            await handleMcpTools(res, deps)
            return
          case 'auth-status':
            await handleAuthStatus(res)
            return
          case 'read-position':
            await handleReadPosition(res, url.searchParams)
            return
          case 'view-state':
            await handleViewState(res)
            return
          case 'review-evidence':
            ok(res, await getReviewEvidence(
              requireReviewRun(url.searchParams.get('run')),
              requireReviewEvidenceId(url.searchParams.get('id')),
            ))
            return
          case 'research-work': {
            const input = await readJsonBody(req, 16 * 1024 * 1024)
            const cancel = new AbortController()
            const abort = () => cancel.abort()
            res.once?.('close', abort)
            try {
              const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(180000)])
              ok(res, await researchAction(input, deps.getLlm, signal, deps.defaultModel))
            } finally { res.off?.('close', abort) }
            return
          }
          case 'research-evidence':
            ok(res, await evidenceAction(await readJsonBody(req, 256 * 1024)))
            return
          case 'review-evidence-save': {
            const body = await readJsonBody(req, 16 * 1024 * 1024)
            await saveReviewEvidence(requireReviewRun(body.run), body.records)
            ok(res, { saved: true })
            return
          }
          case 'authorize':
            await handleAuthorize(res)
            return
          case 'note-raw':
            await handleNoteRaw(res, url.searchParams)
            return
          case 'notes': {
            const offset = Number(url.searchParams.get('offset') ?? 0)
            const limit = Number(url.searchParams.get('limit') ?? 7)
            if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
              fail(res, 400, 'bad_request', '笔记分页参数不合法')
              return
            }
            ok(res, await zotero.listNotes({ q: url.searchParams.get('q') ?? '', offset, limit }))
            return
          }
          case 'note-create':
            await handleNoteCreate(req, res)
            return
          case 'note-update':
            await handleNoteUpdate(req, res)
            return
          case 'note-delete':
            await handleNoteDelete(req, res)
            return
          case 'item-collection':
            await handleItemCollection(req, res)
            return
          case 'item-tag':
            await handleItemTag(req, res)
            return
          case 'annotation-patch':
            await handleAnnotationPatch(req, res)
            return
          case 'annotation-delete':
            await handleAnnotationDelete(req, res)
            return
          case 'annotation-create':
            await handleAnnotationCreate(req, res)
            return
          case 'read-position-save':
            await handleReadPositionSave(req, res)
            return
          case 'view-state-save':
            await handleViewStateSave(req, res)
            return
          case 'translate':
            await handleTranslate(req, res, deps)
            return
          case 'journal-rank':
            await handleJournalRank(req, res, deps)
            return
          case 'journal-tags':
            await handleJournalTags(req, res, deps)
            return
          case 'visual-capabilities':
            ok(res, await detectVisualCapabilities(deps.getLlm))
            return
          case 'visual-blob': {
            const sha = url.searchParams.get('sha256') ?? ''
            const vStore = await openVisualStore()
            try {
              const { buffer } = vStore.readBlob(sha)
              res.writeHead(200, {
                'content-type': 'image/png',
                'cache-control': 'private, max-age=3600',
                'content-length': buffer.length,
              })
              res.end(buffer)
            } finally {
              vStore.close()
            }
            return
          }
          case 'visual-draft': {
            const vStore = await openVisualStore()
            try {
              const id = url.searchParams.get('id')
              if (id) {
                ok(res, vStore.getDraft(id))
              } else {
                const paperKey = url.searchParams.get('paperKey') ?? undefined
                const limit = Number(url.searchParams.get('limit') ?? 20)
                ok(res, vStore.listDrafts(paperKey, Number.isFinite(limit) ? limit : 20))
              }
            } finally {
              vStore.close()
            }
            return
          }
          case 'visual-analyze': {
            const body = await readJsonBody(req, 10 * 1024 * 1024)
            const cancel = new AbortController()
            const abort = () => cancel.abort()
            res.once?.('close', abort)
            try {
              ok(res, await analyzeVisualRegion(body as unknown as AnalyzeVisualInput, deps.getLlm, cancel.signal, deps.getAttachments))
            } finally {
              res.off?.('close', abort)
            }
            return
          }
          case 'visual-merge-table': {
            const body = await readJsonBody(req, 10 * 1024 * 1024)
            const cancel = new AbortController()
            const abort = () => cancel.abort()
            res.once?.('close', abort)
            try {
              ok(res, await mergeTableDraft(body as unknown as MergeTableInput, deps.getLlm, cancel.signal, deps.getAttachments))
            } finally {
              res.off?.('close', abort)
            }
            return
          }
          case 'visual-draft-save': {
            const body = await readJsonBody(req, 2 * 1024 * 1024)
            const vStore = await openVisualStore()
            try {
              const existing = vStore.getDraft(body.id)
              const validated = validateStructuredResult(existing.mode, body.editedResult)
              ok(res, vStore.updateDraftEdit(existing.id, validated))
            } finally {
              vStore.close()
            }
            return
          }
          case 'visual-commit': {
            const body = await readJsonBody(req, 2 * 1024 * 1024)
            ok(res, await commitVisualDraft(body as unknown as CommitVisualInput))
            return
          }
          case 'visual-ocr-pages': {
            const attachmentKey = url.searchParams.get('attachmentKey') ?? ''
            const versionParam = url.searchParams.get('version')
            const vStore = await openVisualStore()
            try {
              ok(
                res,
                vStore.getOcrPages(
                  attachmentKey,
                  versionParam !== null && versionParam !== '' ? Number(versionParam) : undefined,
                ),
              )
            } finally {
              vStore.close()
            }
            return
          }
          case 'visual-ocr-save': {
            const body = await readJsonBody(req, 2 * 1024 * 1024)
            const vStore = await openVisualStore()
            try {
              ok(
                res,
                vStore.saveOcrPage({
                  attachmentKey: String(body.attachmentKey ?? ''),
                  attachmentVersion: Number(body.attachmentVersion ?? 0),
                  pageNumber: Number(body.pageNumber ?? 1),
                  pageLabel: String(body.pageLabel ?? ''),
                  engine: String(body.engine ?? 'manual'),
                  text: String(body.text ?? ''),
                  blocks: Array.isArray(body.blocks) ? body.blocks : [],
                  hasUncertain: body.hasUncertain === true,
                }),
              )
            } finally {
              vStore.close()
            }
            return
          }
          case 'visual-catalog': {
            const attachmentKey = url.searchParams.get('attachmentKey') ?? ''
            const versionParam = url.searchParams.get('version')
            const vStore = await openVisualStore()
            try {
              ok(
                res,
                vStore.getCatalog(
                  attachmentKey,
                  versionParam !== null && versionParam !== '' ? Number(versionParam) : undefined,
                ),
              )
            } finally {
              vStore.close()
            }
            return
          }
          default:
            fail(res, 404, 'bad_request', `未知 action ${action}`)
            return
        }
      })
    } catch (error) {
      const { status, error: apiError } = toApiError(error)
      fail(res, status, apiError.code, apiError.message, apiError.fix)
    }
  }
}
