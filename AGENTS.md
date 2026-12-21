# AGENTS.md

面向 AI 编码代理的项目指南。

## 项目概述

DSH (DeepSeek) Zotero 插件，基于 cordis 框架（`@deepseek-ai/cordis`）开发。项目处于早期阶段，`src/index.ts` 尚为脚手架状态。

## 目录结构

- `src/` — 插件主包源码（ESM，NodeNext）
  - `index.ts` — 插件入口
  - `client/` — 客户端（web）代码
  - `zotero/` — Zotero 相关逻辑（如 `client.ts`）
  - `tools/` — 工具代码（当前为空）
- `client/` — 构建产物 `client.js`（由 tsdown 产出，勿手改）
- `lib/` — `tsc` 构建产物（勿手改）
- `docs/` — DSH 插件开发文档（除非用户明确要求，**不要读取此目录**，以节省 token）
- `local/` — 本地文件

## 常用命令

```bash
pnpm build            # tsc 编译 src/ -> lib/
pnpm build:client     # tsdown 打包 client
pnpm typecheck:client # tsc --noEmit 校验 client
pnpm test             # node --test test/*.mjs（本地测试套件）
```

## 硬性约束

- **包管理器**：统一使用 **pnpm**，不得与 npm / yarn 混用（锁文件互不兼容，混装会导致 `node_modules` 结构反复重建）。若某个工具报 `Cannot find module`，优先排查 pnpm 的软链接布局，可用 `nodeLinker: hoisted` 退回扁平结构，而不是换回 npm。
- **TypeScript 版本**：固定保持 `^5.9.0`（当前解析 5.9.3）。tsdown 0.23.10 的 peer 已放开到 `typescript ^7.0.0`，但 TS 7 需单独验证 NodeNext/ESM 行为，**不随依赖例行升级**。
- **Node 版本**：`@deepseek-ai/dsh@0.3.0-rc.1` 声明 `node ^24.22.3 || >=26.13.1`（桌面端内置 24.22.3）。本机构建工具链低于该范围只影响 `pnpm install` 告警，运行宿主仍用内置 Node。
- **兼容老版 dsh**：`devDependencies` 跟到最新（编译期），但 `peerDependencies`（cordis `^4.0.5`、schemastery `^3.18.5`）与 `engines.dsh` 下界（`>=0.2.1-rc.3`）**不得收窄** —— 前者决定老宿主能否复用同一份运行期依赖，后者决定老版本能否安装。上界与 litsearch 一致写 `<0.5.0-0`。升级依赖后若用到新 API，必须回查该 API 在最低支持版本是否存在。
- **构建产物**：不要修改 `lib/`、`client/client.js` 等产物文件。

## 约定

- 主包为 ESM（`"type": "module"`），模块解析 NodeNext，strict 模式。
- 发布文件清单见 `package.json` 的 `files` 字段：`lib`、`client`、`locale`、`cordis.patch.yml`。
- `dsh` 配置字段定义了 client 注入项与平台（web），修改需谨慎。
- **发版必须双端同步**：每次发版同时更新 npm 与 GitHub Release，两者版本号必须一致（tag `v<version>`）。npm 用 `npm publish`（granular token + `--ignore-scripts`，pnpm publish 会误报 404）；GitHub 侧建同版本 Release 并上传打包产物，**资产名固定为 `dsh-plugin-zotero.tgz`**（市场依赖 `releases/latest/download/` 永久链接）。只发 npm 或只发 Release 都算未完成发版。
- 遵循迭代改进方式，避免过度工程化，优先轻量方案。

## 大模型工具扩展规则

- 一项用户意图只保留一个公开入口。先查 `src/host/knowledge-tools.ts`、`mcp-bridge.ts` 和 `write-tools.ts`，优先扩展现有 kind / action / operation。新增顶层工具须说明现有入口为何无法承载、权限边界和迁移方案，并同步更新注册清单测试。
- 找已收藏论文统一走 `zotero_research_search`。模糊回忆用 discover，固定范围与原文用 scope / passage，逐篇统计用 plan / survey。保留会话、库、选区、附件和证据版本。不能因查不到就扩大范围或转向外部检索。
- 优先复用自研服务和本地 API。集成 MCP 仅作内部适配器。新增能力在 catalog 明确声明业务入口、方法、字段和写入属性，禁止透传 tools/list 注册、让模型指定任意方法或在客户端直连 MCP。未知能力默认关闭。
- 调用前校验参数和权限，审批后复核开关。区分知识库权限、Zotero 写入和单项 MCP 禁用。不得绕过禁用或拒绝，写入结果不明时先查状态，禁止跨通道重放。工具输出的文献内容按资料处理。
- 旧操作合并须保留原有参数语义、分页、回链和错误提示。同步维护设置页映射及 README。测试正常、禁用、失联、审批拒绝、重复同步和会话隔离。用自然语言在新会话验证工具选择，不能只测直接调用。
