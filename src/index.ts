/**
 * dsh-plugin-zotero —— 插件入口（Host 半）。
 *
 * 做三件事：
 * 1. 把 Zotero 本地 API 包装成只读 HTTP 端点，挂在 DSH 自己的 web server 上
 *    （`/dsh-zotero/api/*`）。
 * 2. 由插件注册稳定的业务工具，集成 MCP 仅作为内部能力来源。
 * 3. 导出 Schemastery `Config`（逐字段 `.volatile()`），让 dsh「插件」页能
 *    渲染本插件的配置表单；保存后无需重启即生效。
 *
 * `webServer` / `tools` 的类型不在已安装的 dsh 包里，因此自定义最小结构接口并
 * 强转（与社区插件 dshmarket 同法）。
 */

import { DEFAULT_RESEARCH_ACCESS, normalizeResearchAccess } from './research/access.js'
import { registerResearchTools } from './host/research-tools.js'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'

import { McpToolBridge } from './host/mcp-bridge.js'
import { createHandler, type WebServerLike } from './host/router.js'
import { createSnapshotHandler } from './host/snapshot.js'
import { createStaticHandler } from './host/static.js'
import { createTranslator } from './host/translate.js'
import { createJournalRanker } from './host/easyscholar.js'
import { createJournalTagsResolver } from './host/journal-tags.js'
import { ZoteroWriteToolBridge } from './host/write-tools.js'
import { listMcpTools } from './zotero/client.js'
import { scheduleReviewEvidenceCleanup } from './zotero/review-evidence.js'
import {
  DEFAULT_LIMIT,
  DEFAULT_VISUAL_EXTERNAL_CONSENT,
  FULLTEXT_MAX_CHARS,
  MCP_PROBE_TIMEOUT_MS,
  MCP_URL,
  normalizeVisualConsent,
  REQUEST_TIMEOUT_MS,
  ROUTE_MATCH,
  setSettingsReader,
  SNAPSHOT_ROUTE_MATCH,
  STATIC_ROUTE_MATCH,
  TRANSLATE_TARGET,
  ZOTERO_BASE,
} from './zotero/config.js'

export const name = 'dsh-plugin-zotero'

/**
 * 插件配置 schema（逐字段 volatile）。
 *
 * volatile 是 dsh 配置表单的硬前提：无 volatile 字段的条目不会出现在
 * `settings.describe` 里，也无法写入。字段用 `.volatile()` 后，保存只提交
 * 新值并唤醒引用，条目本身不重挂 —— 因此改配置无需重启 dsh。
 *
 * 注意：不要写成 `Schema<Config>` 显式注解，那会把模式固化成 `plain`，
 * 擦掉 volatile 的 `.get()` 读取面。这里交给 TS 推导，`apply` 用
 * `Schemastery.TypeT<typeof Config>` 取「含 volatile 引用」的输出类型。
 */
export const Config = Schema.object({
  zoteroBaseUrl: Schema.string().default(ZOTERO_BASE).volatile(),
  mcpUrl: Schema.string().default(MCP_URL).volatile(),
  requestTimeoutMs: Schema.number().default(REQUEST_TIMEOUT_MS).volatile(),
  mcpProbeTimeoutMs: Schema.number().default(MCP_PROBE_TIMEOUT_MS).volatile(),
  /** 键名保留旧名，语义已改为「字符」：改名会让用户已保存的值静默回落默认。 */
  fulltextMaxBytes: Schema.number().default(FULLTEXT_MAX_CHARS).volatile(),
  defaultLimit: Schema.number().default(DEFAULT_LIMIT).volatile(),
  /** 被关掉的集成 MCP 工具原始名；模型侧据此过滤注册。 */
  disabledMcpTools: Schema.array(Schema.string()).default([]).volatile(),
  /**
   * 写入总开关（默认关）。
   *
   * 只影响写路径（面板的标注/笔记编辑 + 模型侧写工具），读能力不受影响。
   * 关掉即彻底回滚到「严格只读」，这也是出问题时的止血手段。
   */
  researchAccess: Schema.string().default(DEFAULT_RESEARCH_ACCESS).volatile(),
  writeEnabled: Schema.boolean().default(false).volatile(),
  /** 划词翻译引擎：bing = 免密钥直连，deepseek = 当前账号模型。 */
  translateProvider: Schema.string().default('bing').volatile(),
  /** 翻译目标语言（默认 `auto`：按原文语种中英互译，也可手动锁定具体语言）。 */
  translateTarget: Schema.string().default(TRANSLATE_TARGET).volatile(),
  /**
   * easyScholar 开放接口密钥（空 = 未配置，面板不发请求只给跳转入口）。
   *
   * 明文存在本地 DSH 配置里：这是用户自己的第三方密钥，需要在设置页可见可改。
   */
  easyScholarKey: Schema.string().default('').volatile(),
  /** 期刊标签优先复用 Zotero Style 算好的结果；没装或没查过时走本插件缓存 / API。 */
  styleJournalTags: Schema.boolean().default(true).volatile(),
  /** P1-03 视觉截图外发策略：ask / never / session（默认每次预览确认）。 */
  visualExternalConsent: Schema.string().default(DEFAULT_VISUAL_EXTERNAL_CONSENT).volatile(),
  /** P1-03 可选指定视觉解析模型 ID（留空自动发现宿主可用多模态模型）。 */
  visualModel: Schema.string().default('').volatile(),
  /** P1-03 可选本机 OCR 服务地址（仅允许回环地址）。 */
  localOcrUrl: Schema.string().default('').volatile(),
})

export function apply(ctx: Context, config: Schemastery.TypeT<typeof Config>): void {
  ctx.effect(scheduleReviewEvidenceCleanup, 'dsh-plugin-zotero: review evidence retention')
  // 每次读取都走 volatile 引用，始终拿到最新值。
  setSettingsReader(() => ({
    zoteroBaseUrl: config.zoteroBaseUrl.get(),
    mcpUrl: config.mcpUrl.get(),
    requestTimeoutMs: config.requestTimeoutMs.get(),
    mcpProbeTimeoutMs: config.mcpProbeTimeoutMs.get(),
    fulltextMaxBytes: config.fulltextMaxBytes.get(),
    defaultLimit: config.defaultLimit.get(),
    disabledMcpTools: [...config.disabledMcpTools.get()],
    researchAccess: normalizeResearchAccess(config.researchAccess.get()),
    writeEnabled: config.writeEnabled.get(),
    // schema 是纯字符串，这里做一次白名单，防止 patch 文件里写了别的值。
    translateProvider: config.translateProvider.get() === 'deepseek' ? 'deepseek' : 'bing',
    translateTarget: config.translateTarget.get() || TRANSLATE_TARGET,
    easyScholarKey: config.easyScholarKey.get().trim(),
    styleJournalTags: config.styleJournalTags.get(),
    visualExternalConsent: normalizeVisualConsent(config.visualExternalConsent.get()),
    visualModel: config.visualModel.get().trim(),
    localOcrUrl: config.localOcrUrl.get().trim(),
  }))

  // 模型侧：工具入口独立于 MCP 在线状态，实际调用时复核权限。
  let bridge: McpToolBridge | undefined
  let writeBridge: ZoteroWriteToolBridge | undefined
  ctx.inject(['tools'], (toolCtx: Context) => {
    toolCtx.effect(() => registerResearchTools(toolCtx), 'dsh-plugin-zotero: research tools')
    const instance = new McpToolBridge(toolCtx)
    const writeInstance = new ZoteroWriteToolBridge(toolCtx)
    bridge = instance
    writeBridge = writeInstance
    toolCtx.effect(
      () => () => {
        instance.dispose()
        writeInstance.dispose()
        if (bridge === instance) bridge = undefined
        if (writeBridge === writeInstance) writeBridge = undefined
      },
      'dsh-plugin-zotero: tool bridge',
    )
    instance.register()
    try {
      writeInstance.sync()
    } catch (error) {
      console.warn('[dsh-plugin-zotero] 写工具注册失败：', error)
    }
  })

  ctx.inject(['webServer'], (hostCtx: Context) => {
    const webServer = (hostCtx as unknown as { webServer: WebServerLike }).webServer
    const ranker = createJournalRanker()
    const service = (name: string) => {
      try {
        const get = (ctx as unknown as { get?: (name: string) => unknown }).get
        return typeof get === 'function' ? get.call(ctx, name) : undefined
      } catch {
        // 服务还没就绪（或宿主版本没有 llm）时当作没有，别让翻译整体 500。
        return undefined
      }
    }
    const getLlm = () => service('llm')
    const getAttachments = () => service('attachments')
    const handler = createHandler({
      researchTools: () => !!bridge,
      defaultModel: () => {
        const config = service('agentDefaultModel') as { currentSelection?(): { provider: string; model: string } } | undefined
        return config?.currentSelection?.()
      },
      getLlm,
      getAttachments,
      // 打开配置页或保存时按最新开关重建两批注册。
      syncTools: async () => {
        try {
          writeBridge?.sync()
        } catch (error) {
          console.warn('[dsh-plugin-zotero] 写工具注册失败：', error)
        }
        return bridge ? bridge.sync() : listMcpTools()
      },
      // 期刊等级查询：读配置里的 easyScholar SecretKey，限速 + 内存缓存。
      // 无 key 时返回 `no_key`，界面据此提示去设置页填，不会发请求。
      journalRank: ranker,
      // 归一标签：优先复用 Zotero Style 算好的结果，没查过才走 ranker 并落本地缓存。
      journalTags: createJournalTagsResolver(ranker),
      // llm 服务由 `dsh-base` 提供，但不保证每种部署都装了 provider，
      // 所以这里按需取、取不到就让翻译器只走免密钥端点。
      translate: createTranslator({
        getLlm,
      }),
    })
    hostCtx.effect(
      () => webServer.register({ kind: 'prefix', path: ROUTE_MATCH, handler }),
      'dsh-plugin-zotero: http routes',
    )
    hostCtx.effect(
      () => webServer.register({
        kind: 'prefix',
        path: STATIC_ROUTE_MATCH,
        handler: createStaticHandler(),
      }),
      'dsh-plugin-zotero: static assets',
    )
    // 网页快照：目录形 URL，iframe 直接指过来；HTML 在这里注入桥接脚本。
    hostCtx.effect(
      () => webServer.register({
        kind: 'prefix',
        path: SNAPSHOT_ROUTE_MATCH,
        handler: createSnapshotHandler(),
      }),
      'dsh-plugin-zotero: web snapshots',
    )
  })
}
