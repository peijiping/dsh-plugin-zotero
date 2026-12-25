import { DEFAULT_RESEARCH_ACCESS } from '../research/access.js'
/**
 * Zotero 侧常量：本地 API 端点、文库前缀、超时与截断阈值。
 *
 * 全部端点均为回环地址：这既是安全边界（不对外暴露），也是硬限制
 * （异机 / 容器内不可用）。
 */

import { AsyncLocalStorage } from 'node:async_hooks'

/** Zotero 本地 API 根地址。 */
export const ZOTERO_BASE = 'http://127.0.0.1:23119'

/** 探活端点（响应头带 Zotero-API-Version / Server-ID / Schema-Version）。 */
export const ZOTERO_PROBE_URL = `${ZOTERO_BASE}/api/`

/** 用户文库前缀；群组文库由 {@link libraryPrefix} 按请求替换。 */
export const LIBRARY_PREFIX = '/api/users/0'

/**
 * 文库标识：`''` = 用户文库，`group:<id>` = 群组文库。
 *
 * 群组是只读浏览（本地 API 对群组只暴露识别信息，写权限取决于用户在组里的角色），
 * 但读路径与用户文库完全同构，所以统一用前缀切换，业务代码不必分支。
 */
export type LibraryId = string

/** 用户文库标识（默认值）。 */
export const USER_LIBRARY: LibraryId = ''

/**
 * 请求级文库上下文。
 *
 * 所有 Zotero 读取都散落在几十个函数里，逐个加参数改动面太大；用 ALS 把「这次
 * 请求属于哪个文库」隐式带下去，`libraryBase()` 一处读取即可，嵌套调用天然生效。
 */
const libraryContext = new AsyncLocalStorage<LibraryId>()

/**
 * 校验并归一化外部传入的文库标识。
 *
 * 只接受 `user`（或空）与 `group:<数字>`，其余一律视为非法（返回 null），
 * 避免把任意字符串拼进请求路径。
 */
export function normalizeLibrary(raw: string | null | undefined): LibraryId | null {
  if (raw === null || raw === undefined || raw === '' || raw === 'user') return USER_LIBRARY
  const match = /^group:(\d{1,15})$/u.exec(raw)
  return match === null ? null : `group:${match[1]}`
}

/** 在一个文库上下文里执行（路由每进一次请求包一层）。 */
export function runInLibrary<T>(library: LibraryId, fn: () => Promise<T>): Promise<T> {
  return libraryContext.run(library, fn)
}

/** 当前请求所属文库。 */
export function currentLibrary(): LibraryId {
  return libraryContext.getStore() ?? USER_LIBRARY
}

/** 群组文库的数字 id；用户文库返回 null。 */
export function currentGroupId(): string | null {
  const library = currentLibrary()
  return library.startsWith('group:') ? library.slice('group:'.length) : null
}

/** 当前文库的 API 前缀。 */
export function libraryPrefix(): string {
  const groupId = currentGroupId()
  return groupId === null ? LIBRARY_PREFIX : `/api/groups/${groupId}`
}

/** Zotero 集成 MCP 的 Streamable HTTP 端点。 */
export const MCP_URL = 'http://127.0.0.1:23120/mcp'

/** 单次本地 API 请求超时。 */
export const REQUEST_TIMEOUT_MS = 5000

/** 探活 MCP 端口的 TCP 连接超时。 */
export const MCP_PROBE_TIMEOUT_MS = 800

/** 单次集成 MCP 工具调用的超时（精读 PDF 可能很慢）。 */
export const MCP_CALL_TIMEOUT_MS = 120_000

/** 单次写请求超时（笔记正文较大，比读请求宽松）。 */
export const WRITE_TIMEOUT_MS = 15_000

/**
 * 授权请求超时。
 *
 * `/api/local/authorize` 会挂住直到用户在 Zotero 弹窗里点按钮，因此这里等的是
 * 「人读完一句话并挪一次鼠标」的时间，不能用 {@link REQUEST_TIMEOUT_MS}。
 */
export const AUTHORIZE_TIMEOUT_MS = 5 * 60_000

/**
 * 全文单条最大返回**字符**数，超出则以 truncated 标记。
 *
 * 量纲是字符（JS 的 UTF-16 码元），不是字节 —— 一个中文字符在 UTF-8 里占 3 字节，
 * 按字节卡等于惩罚中文。200 × 1024 字符大致是 5–6 万英文 token、12–13 万中文
 * token，够读完一整篇论文，也还在 128k 窗口的安全线内。
 *
 * 配置键名仍叫 `fulltextMaxBytes`（历史包袱）：改名会让已保存的用户配置静默
 * 失效回落默认值，代价比一个不准的名字大。对外文案一律写「字符」。
 */
export const FULLTEXT_MAX_CHARS = 200 * 1024

/** 条目列表每批拉取的条数（面板会把当前范围全部条目分批拉完，上限见 Host 的 MAX_LIMIT）。 */
export const DEFAULT_LIMIT = 50

/** Host 路由前缀（Client 的 fetch 路径与 handler 的剥离基准）。 */
export const ROUTE_PREFIX = '/dsh-zotero/api/'

/**
 * 注册到 `webServer` 的 prefix 路径。
 *
 * 必须**不带尾斜杠**：宿主按 `pathname === prefix || pathname.startsWith(prefix + '/')`
 * 匹配，带尾斜杠会变成 `.../api//health`，永远匹配不上。
 */
export const ROUTE_MATCH = '/dsh-zotero/api'

/** PDF.js 静态资产路由；与 API 路由分开注册。 */
export const STATIC_ROUTE_MATCH = '/dsh-zotero/static'

/** 静态资产路由的剥离基准（带尾斜杠）。 */
export const STATIC_ROUTE_PREFIX = `${STATIC_ROUTE_MATCH}/`

/**
 * 网页快照路由，形如 `/dsh-zotero/snapshot/<附件key>/[子路径]`。
 *
 * 用**目录形** URL 而不是 `?key=`：iframe 的 `src` 指向带尾斜杠的目录，
 * 快照里的相对资源就会自然落到 `/snapshot/<key>/foo.png`，不需要改写 HTML。
 * 与 `/api/file` 分开是因为 HTML 要注入脚本、要一套自己的 CSP，且注入后字节数
 * 变了，和 PDF 的 Range 语义没法共存。
 */
export const SNAPSHOT_ROUTE_MATCH = '/dsh-zotero/snapshot'

/** 快照路由的剥离基准（带尾斜杠）。 */
export const SNAPSHOT_ROUTE_PREFIX = `${SNAPSHOT_ROUTE_MATCH}/`

/** 超过这个大小的快照不做注入（直接流式送出，高亮不可用）。 */
export const SNAPSHOT_INJECT_MAX_BYTES = 32 * 1024 * 1024

/**
 * 写端点要求的自定义请求头。
 *
 * 回环 + `sec-fetch-site` 只挡住「浏览器直接访问本机端口」，挡不住被诱发的表单
 * 式请求。带上自定义头后任何跨源写都成为非简单请求，必须先过 preflight ——
 * 而我们从不回应 CORS 预检，网页就驱动不了删除。头值内容无意义，存在即可。
 */
export const WRITE_HEADER = 'x-dsh-zotero-write'

/** 授权弹窗里展示给用户的应用名。 */
export const AUTHORIZE_APP_NAME = 'DSH Zotero 插件'

// ---- 划词翻译 ---------------------------------------------------------------

/**
 * Bing / Edge 浏览器翻译端点（免密钥）。
 *
 * 就是微软网页翻译自己用的那个接口：`POST ["text"]`，`?to=<target>` 指定目标语言。
 * 国内直连可用，因此作为默认引擎；它是网页接口而非正式 API，协议可能变，
 * 所以设置里留了 DeepSeek 精翻这条路，Host 侧也有 401 取 token 的兜底。
 */
export const TRANSLATE_BING_ENDPOINT = 'https://edge.microsoft.com/translate/translatetext'

/** Edge 翻译的临时 token 端点（上面那个端点偶发要求 Bearer，取一次用一次）。 */
export const TRANSLATE_BING_AUTH_URL = 'https://edge.microsoft.com/translate/auth'

/** 单次翻译超时：Bing 基本 1 秒内回，DeepSeek 走模型要多给点余量。 */
export const TRANSLATE_TIMEOUT_MS = 20_000

/** 单次翻译的字符上限，与划选摘录的 4000 字上限保持一致。 */
export const TRANSLATE_MAX_CHARS = 4000

/** DeepSeek 精翻使用的模型；宿主 provider 若没有它则退到该 provider 的第一个模型。 */
export const TRANSLATE_MODEL = 'deepseek-flash'

/** 进程内翻译缓存条数上限（同一段反复选不该反复花额度）。 */
export const TRANSLATE_CACHE_SIZE = 100

/** 默认翻译引擎。 */
export type TranslateProvider = 'bing' | 'deepseek'

/**
 * 目标语言的「自动」取值：按选区语种在中 / 英之间互换，与 Zotero 翻译插件一致。
 * 中文 → 英文，其它语种（英 / 日 / 德…）→ 中文简体。
 */
export const TRANSLATE_AUTO = 'auto'

/** 自动判向里，中文原文译入的语言。 */
export const TRANSLATE_AUTO_CHINESE = 'en'

/** 自动判向里，非中文原文译入的语言。 */
export const TRANSLATE_AUTO_FOREIGN = 'zh-CN'

/** 默认目标语言：自动判向；设置里仍可手动锁定某一门语言。 */
export const TRANSLATE_TARGET = TRANSLATE_AUTO

/** 视觉识别外发策略：ask 每次确认、never 严禁远程、session 单会话免重复弹窗。 */
export type VisualExternalConsent = 'ask' | 'never' | 'session'

export const DEFAULT_VISUAL_EXTERNAL_CONSENT: VisualExternalConsent = 'ask'

export function normalizeVisualConsent(value: unknown): VisualExternalConsent {
  if (value === 'never' || value === 'session') return value
  return 'ask'
}

/** 校验可选的本机 OCR URL：仅允许回环地址（防 SSRF 或意外外发）。 */
export function isLoopbackUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

// ---- 运行时设置（可由插件页配置覆盖） ---------------------------------------

/** 可在 dsh「插件」页里编辑的字段；默认值即上面的常量。 */
export interface ZoteroSettings {
  zoteroBaseUrl: string
  mcpUrl: string
  requestTimeoutMs: number
  mcpProbeTimeoutMs: number
  /** 单条附件全文最多返回多少**字符**（键名沿用旧名 `fulltextMaxBytes`）。 */
  fulltextMaxBytes: number
  defaultLimit: number
  /** 被用户关闭的集成 MCP 工具**原始名**（模型侧据此过滤）。 */
  disabledMcpTools: string[]
  researchAccess?: 'read' | 'review'
  /**
   * 写入总开关（默认关）。
   *
   * 同时是回滚开关：关掉后面板与模型侧的写端点一律拒绝，读能力不受影响。
   * 面板是只读的，但写路径一旦可达就可能被误操作，故显式开关比隐式可用安全。
   */
  writeEnabled: boolean
  /** 划词翻译引擎：`bing` 免密钥直连，`deepseek` 走宿主当前账号模型。 */
  translateProvider: TranslateProvider
  /** 翻译目标语言（BCP 47 或 `auto`；auto 按原文语种在中 / 英之间互换）。 */
  translateTarget: string
  /**
   * easyScholar 开放接口的 SecretKey。
   *
   * 空串表示未配置：此时面板只显示「外部查询」跳转入口，不发起任何请求。
   * 密钥由用户自己在 easyScholar 注册后取得（用户信息 → 开放接口），免登录、
   * 不绑会员。它只用于查询期刊等级，插件不写回 Zotero，也不缓存结果到磁盘。
   */
  easyScholarKey: string
  /**
   * 是否优先复用 Zotero 其它插件算好的期刊标签（Zotero Style 的
   * `zoterostyle.json`）。默认开；关掉后只用本插件的缓存 / API。
   */
  styleJournalTags: boolean
  /** 视觉截图外发策略（默认 ask：每次发送远程前预览并确认）。 */
  visualExternalConsent?: VisualExternalConsent
  /** 可选指定用于视觉解析的模型 ID（空串表示自动发现宿主多模态模型）。 */
  visualModel?: string
  /** 可选本机回环 OCR 服务地址（仅接受 127.0.0.1 / localhost / [::1]）。 */
  localOcrUrl?: string
}

/** 默认读取器：入口未注入时回落到常量。 */
let readSettings = (): ZoteroSettings => ({
  zoteroBaseUrl: ZOTERO_BASE,
  mcpUrl: MCP_URL,
  requestTimeoutMs: REQUEST_TIMEOUT_MS,
  mcpProbeTimeoutMs: MCP_PROBE_TIMEOUT_MS,
  fulltextMaxBytes: FULLTEXT_MAX_CHARS,
  defaultLimit: DEFAULT_LIMIT,
  disabledMcpTools: [],
  researchAccess: DEFAULT_RESEARCH_ACCESS,
  writeEnabled: false,
  translateProvider: 'bing',
  translateTarget: TRANSLATE_TARGET,
  easyScholarKey: '',
  styleJournalTags: true,
  visualExternalConsent: DEFAULT_VISUAL_EXTERNAL_CONSENT,
  visualModel: '',
  localOcrUrl: '',
})

/**
 * 由插件入口在 `apply` 时注入。
 *
 * 回调内部逐次读取 volatile 引用，因此用户保存配置后**无需重启**即取到新值。
 */
export function setSettingsReader(reader: () => ZoteroSettings): void {
  readSettings = reader
}

/** 读取当前生效的设置。 */
export function getSettings(): ZoteroSettings {
  return readSettings()
}

/** 探活 URL（由 `zoteroBaseUrl` 派生）。 */
export function zoteroProbeUrl(): string {
  return `${getSettings().zoteroBaseUrl}/api/`
}

/** 文库端点前缀（由 `zoteroBaseUrl` 派生）。 */
export function libraryBase(): string {
  return `${getSettings().zoteroBaseUrl}${libraryPrefix()}`
}

/** 指定文库的端点前缀（不依赖请求上下文，批量取群组数据时用）。 */
export function baseForLibrary(library: LibraryId): string {
  const groupId = library.startsWith('group:') ? library.slice('group:'.length) : null
  return `${getSettings().zoteroBaseUrl}${groupId === null ? LIBRARY_PREFIX : `/api/groups/${groupId}`}`
}
