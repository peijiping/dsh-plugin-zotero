# dsh-plugin-zotero

**把 Zotero 文献库搬进 DSH：用 AI 检索、精读、整理文献，让原文与模型直接对话。**

基于 `@deepseek-ai/cordis` 与 `@deepseek-ai/schemastery` 构建的 DSH 插件。通过自注册 HTTP 路由接入 Zotero 本地 API，提供右侧栏文献浏览、独立 PDF / 快照阅读器、原文引用与证据回跳、本地 SQLite 科研知识库，并向模型注册统一的 `zotero_*` 业务工具（集成 MCP 仅作内部适配器）。

- **快速开始**：[安装与设置](docs/setup.md)（5 步配置、设置项说明、常见问题）
- **功能总览**：[功能介绍](docs/features.md)（最新功能、知识库、智能检索与 AI 指令示例）
- **完整手册**：[插件使用说明](docs/插件使用说明/dsh-plugin-zotero使用说明.zh.md)（入口、交互、toast 与错误对照表）

[![DSH 右侧栏中的 Zotero 文献库面板与条目右键菜单](docs/images/zotero-pane.png)](docs/images/zotero-pane.png)

## 架构

插件分为人侧面板与模型侧工具两半，职责解耦、互不依赖：

| 半边 | 职责 | 代码位置 | 通道 |
|---|---|---|---|
| **人侧面板** | 浏览个人 / 群组文库与已保存搜索、阅读 PDF / 快照 / 文本、管理标注与笔记、使用「我的知识库」、把引用胶囊写入会话草稿、点击回复中的 `zotero://` 与证据链接直开 | `src/client/` → `src/host/` → `src/zotero/` / `src/research/` | 同源 `fetch` → `/dsh-zotero/api/*` |
| **模型侧工具** | 模糊回忆找论文、固定范围检索、逐篇统计、精读与知识库读写、引用格式化与导出、分类 / 条目 / 标签 / 笔记 / 标注管理 | `src/host/knowledge-tools.ts`、`research-tools.ts`、`mcp-bridge.ts`、`write-tools.ts` | `zotero_*` 业务工具 → 本地 API / SQLite / 集成 MCP |

两条数据流：

```text
人侧    浏览器面板 ──同源 fetch──▶ /dsh-zotero/api/*（Host 路由）──HTTP──▶ Zotero 本地 API（127.0.0.1:23119）
模型侧  DSH ──▶ zotero_* 业务工具 ──▶ 本地 API / 本地 SQLite 知识库 / 集成 MCP（127.0.0.1:23120）
```

- **HTTP 路由**：`GET /dsh-zotero/api/<action>`（写与触发弹窗的 action 走 `POST`），另有 `/dsh-zotero/static/*`（pdf.js 资源）与网页快照路由（注入桥接脚本与 CSP）。
- **信任栅栏**：拒绝 `sec-fetch-site: cross-site`，且 `Host` 必须是回环地址（防 DNS rebinding）；写端点额外要求自定义头 `x-dsh-zotero-write` 与 `content-type: application/json`。
- **响应信封**：统一 `{ok:true,data}` / `{ok:false,error:{code,message}}`，错误码见 [src/zotero/types.ts](src/zotero/types.ts)。
- **文库上下文隔离**：路由解析一次 `library` 参数后经 `AsyncLocalStorage` 承载，后续读取自动落到 `/api/users/0` 或 `/api/groups/<id>`；群组文库在面板与写工具侧均按只读处理。
- **状态管理**：面板状态保存在 [src/client/paneStore.ts](src/client/paneStore.ts) 模块级单例中，跨会话共享同一块面板；阅读器 tab、浮层状态与右侧栏开合按会话持久。无会话时仍可通过右侧栏 guide 入口打开。

## 目录结构

```text
src/                      # 插件源码（主包，ESM / NodeNext / strict）
├── index.ts              # Host 入口：volatile Config schema、三组 HTTP 路由、工具桥接注册
├── host/
│   ├── router.ts         # /dsh-zotero/api/<action> 路由、回环 + 写头栅栏、文库上下文
│   ├── mcp-bridge.ts     # 集成 MCP 内部适配器：固定 catalog 映射、参数校验、权限复核
│   ├── knowledge-tools.ts# zotero_research_* 工具定义与参数分发
│   ├── research-tools.ts # 研究工具注册与证据读取逻辑
│   ├── write-tools.ts    # 笔记 / 标注写工具（受 writeEnabled 控制，普通子笔记走本地 API）
│   ├── note-evidence.ts  # 笔记写入时的证据编号 → data-annotation 原生回链补全
│   ├── knowledge-export.ts # 知识库矩阵 / 卡片导出（CSV / XLSX / JSON / TXT）
│   ├── approval.ts       # 破坏性操作宿主审批（取不到服务一律 fail closed）
│   ├── easyscholar.ts    # easyScholar 期刊等级查询 + 限速
│   ├── journal-tags.ts   # 期刊标签三源归一：Zotero Style → 本地缓存 → easyScholar
│   ├── translate.ts      # 划词翻译宿主代理（bing / deepseek，互不回退）
│   ├── snapshot.ts       # 网页快照注入与 CSP
│   └── static.ts         # pdf.js 运行期静态资源
├── research/             # 本地 SQLite 知识库与智能检索核心
│   ├── store.ts / schema.ts / service.ts  # 存储、表结构升级与 HTTP 服务分发
│   ├── evidence.ts / knowledge.ts / work.ts / matrix.ts / comparison.ts
│   ├── tasks.ts / artifacts.ts / cardTemplates.ts / preferences.ts
│   ├── retrieval/        # 检索范围、关键词/混合检索、关联阅读与逐篇统计任务
│   └── visual/           # 图表/公式/表格视觉识别、OCR、校验与原图锚点落盘
├── zotero/               # Zotero 协议与领域层
│   ├── client.ts         # 本地 API 读取 + 笔记提取清洗 + 集成 MCP JSON-RPC
│   ├── write.ts / key-store.ts  # 本地 API 写通道、版本前置条件、凭据落盘（0600）
│   ├── annotation-writes.ts / notes.ts / note-evidence-link.ts
│   ├── bibliography.ts   # APA 7 / GB/T 7714-2025 参考文献格式化
│   ├── review-evidence.ts / view-state.ts / palette.ts
│   ├── journal-tags.ts / publicationTags.ts / prefs.ts
│   ├── config.ts         # 端点 / 超时 / 截断阈值 / AsyncLocalStorage 文库上下文
│   └── types.ts          # Host ↔ Client 数据契约
├── snapshot/             # 网页快照运行时脚本
└── client/               # Client 半（浏览器，react / tsdown）
    ├── index.ts          # 注册右侧栏 tab、面板正文、设置页与原生链接导航
    ├── ZoteroCard.tsx    # 设置页（写权限 / API / MCP / 翻译 / 期刊指标，防抖自动保存）
    ├── ZoteroPane.tsx / CollectionTree.tsx / TagPanel.tsx / ItemList.tsx / itemContextMenu.ts
    ├── ZoteroItemPane.tsx / ItemDetail.tsx / InfoPanel.tsx / OutlinePanel.tsx
    ├── NoteSections.tsx / NoteEditor.tsx / AnnotationTags.tsx / AnnotationCommentEditor.tsx
    ├── InsertMenu.tsx / ReviewDialog.tsx / AnnotationDigestDialog.tsx / ListFulltextDialog.tsx
    ├── answerEvidenceLinks.ts / noteEvidenceNavigation.ts  # 回复证据链接与 zotero:// 直开
    ├── research/         # 我的知识库工作区（证据 / 精读卡片 / 证据矩阵 / 比较历史 / 模板）
    ├── viewer/           # pdf.js / 快照 / 文本渲染器、标注叠加、截图（shot/）与视觉工作台（visual/）
    ├── reference.ts / cite.ts / evidence.ts / reviewEvidence.ts / paneStore.ts
    └── api.ts / compose.ts / styles.ts / locales.ts

client/                   # tsdown 产物与 pdf.js / 快照资产（勿手改）
lib/                      # tsc 编译产物（勿手改）
test/                     # node --test 测试套件
cordis.patch.yml          # bundle patch 层：把本插件插入 profile 层栈
```

## 环境要求

- Node + **pnpm**（统一使用 `pnpm`，勿与 `npm` / `yarn` 混用）。
- **TypeScript `^5.9.0`**：固定保持 5.9.x，不随依赖例行升级到 TS 7。
- **DSH `>=0.2.1-rc.3 <0.5.0-0`**：`peerDependencies` 为 `@deepseek-ai/cordis ^4.0.5` 与 `@deepseek-ai/schemastery ^3.18.5`。
- **Zotero 桌面版**：开启本地 API（默认 `127.0.0.1:23119`）。
- **Zotero MCP Plugin**（`zotero-integrated-mcp`，默认 `127.0.0.1:23120/mcp`）：使用 MCP 补充检索、分类管理、导入与导出能力时需要；写操作需同时在 MCP 插件设置中开启「允许写操作」。

## 构建与测试

```sh
pnpm install
pnpm build            # tsc：src/ -> lib/（Host 半）
pnpm build:client     # tsdown + 拷贝 pdf.js / 快照资产 -> client/（Client 半）
pnpm typecheck:client # tsc -p tsconfig.client.json --noEmit
pnpm test             # node --test "test/*.mjs"
```

### 本地测试启动

完整步骤见 [方案一：本地路径安装](docs/插件发布/方案一本地路径安装.zh.md)，核心三步：

```sh
dsh plugin --profile zotero add ./
dsh --profile zotero --dump-config   # 确认出现 dsh-plugin-zotero
dsh --profile zotero                 # 启动，默认访问 http://127.0.0.1:3080
```

`dsh` 既可以是桌面端内置 CLI，也可以用仓库 devDependency 里的 `pnpm dsh --profile zotero`（共享 `~/.dsh/profiles/zotero`）。

### 日常迭代

| 改了什么 | 要做什么 |
|---|---|
| `src/`（Host 半） | `pnpm build` → 重启 dsh |
| `src/client/`（Client 半） | `pnpm build:client` → 刷新页面（多数改动无需重启） |
| `cordis.patch.yml` | 重启 dsh |

客户端 bundle 无热更新；构建产物（`lib/`、`client/`）不要手改。发版时需同步更新 npm（`npm publish --ignore-scripts`）与 GitHub Release（tag `v<version>`，资产名固定 `dsh-plugin-zotero.tgz`）。

## 配置层与权限实现

界面操作见 [安装与设置](docs/setup.md)，这里仅记录实现约束。

### 设置落盘

- 入口注册在设置对话框的 `settings.section` 席位（id `zotero`，`order: 30`），命名空间 `dsh-plugin-zotero` 与 [cordis.patch.yml](cordis.patch.yml) 的 insert id 同步。
- **无保存按钮**：改动后防抖 600ms 写入 `~/.dsh/profiles/<profile>/cordis.patch.yml`；离开页面时合法草稿立即冲盘，写盘失败不自动重试。
- `Config` 所有字段均为 Schemastery `.volatile()`，保存后即时生效无需重启。表单露出 13 个字段（`zoteroBaseUrl`、`requestTimeoutMs`、`fulltextMaxBytes`、`defaultLimit`、`mcpUrl`、`mcpProbeTimeoutMs`、`translateProvider`、`translateTarget`、`visualExternalConsent`、`visualModel`、`localOcrUrl`、`easyScholarKey`、`styleJournalTags`），另有 `writeEnabled`、`researchAccess`、`disabledMcpTools` 三个权限控制字段（`fulltextMaxBytes` 为历史键名，单位实为字符）。

### 模型侧 MCP 与权限边界

插件向 DSH 注册 **8 个科研工具**和 **2 个只读文库工具**；开启 `writeEnabled` 后再提供 **6 个管理工具**。集成 MCP 仅由 [src/host/mcp-bridge.ts](src/host/mcp-bridge.ts) 按 `catalog` 显式映射调用，**禁止透传 `tools/list` 注册或让模型指定任意方法**。

| 用户需求 | 模型入口 |
|---|---|
| 根据线索找收藏的论文、关联阅读、检索证据和标注 | `zotero_research_search`（模糊回忆 `discover`，关联阅读 `related`，固定范围 `scope` / `passage`，高级布尔或标注过滤走 `options`） |
| 查看文献、原句、卡片、矩阵与统计名单 | `zotero_research_read`（按批次提取证据用 `kind=evidence` 和 `ids`） |
| 规划、执行、查看进度、采纳科研结果 | `zotero_research_plan`（含 `survey` 逐篇统计、`relate` 关联关系判定与数据集重叠比对）/ `run` / `task` / `apply` |
| 研究成果导入导出 | `zotero_research_import`、`zotero_research_export` |
| 查文库结构、生成引用和导出 BibTeX | `zotero_library`、`zotero_citation` |
| 修改分类、条目、标签，导入文献 | `zotero_collection`、`zotero_item`、`zotero_tag`、`zotero_import` |
| 管理笔记与已有标注 | `zotero_note`、`zotero_annotation`（新建标注仍在阅读器划选） |

- 没有启动 MCP 时，插件原生的文库检索和知识库仍可使用；旧的 MCP 原始工具名、单独的证据查询与笔记标注工具已不再注册。
- 关闭「允许写入 Zotero」（`writeEnabled`）同时关闭本地 API 与 MCP 写入口；知识库权限（`researchAccess`）单独控制。
- MCP 破坏性写入（删除分类 / 移出分类 / 移入回收站）与本地硬删（删除笔记 / 标注）均走宿主审批（[src/host/approval.ts](src/host/approval.ts)），无审批服务时一律拒绝（fail closed）。
- 普通子笔记创建与修改优先走已授权的本地 API（并自动补全 `data-annotation` 原生证据回链）；独立笔记创建、追加、带标签或未获本地授权时走集成 MCP。操作失败不会跨通道自动重试。

### 写权限与授权

- 本地 API 写请求走 `POST /api/local/authorize` 获取授权；选「始终允许」拿到的长期 key 存 `~/.dsh/storages/dsh-plugin-zotero/local-api-key.json`（`0600`，仅 Host 进程内读写，不进配置存储），重启复用。
- 升级后会自动从 Zotero profile 下的 `localAPIKeys.json` 导入已授权的「始终允许」key；在 Zotero 侧撤销后，下次写入收到 401 即清理本地副本并回到「未授权」。
- 写请求一律携带条目版本前置条件，并发冲突直接报错而不覆盖。

## 相关文档

- [功能介绍](docs/features.md) — 最新功能清单、知识库、智能检索与 AI 指令示例
- [安装与设置](docs/setup.md) — 5 步安装、设置项表与常见问题
- [插件使用说明](docs/插件使用说明/dsh-plugin-zotero使用说明.zh.md) — 完整交互、toast 与错误对照表
- [Zotero 本地 API 参考](docs/Zotero文档/Zotero本地API参考.md)
- [Zotero 集成 MCP 服务参考](docs/Zotero文档/Zotero集成MCP服务参考.md)
- [方案一：本地路径安装](docs/插件发布/方案一本地路径安装.zh.md)
- [DSH 插件开发文档](docs/DSH插件开发文档/README.zh.md)
- [开发与设计方案](.trae/documents/Zotero-DSH插件开发与设计方案.md)（本地）

## License

[MIT](LICENSE)
