# P1-03 图表、公式解读与扫描件识别 · 技术详细设计说明书

评审稿 v0.1 ｜ 2026-12-24 ｜ 仅设计，未实施

依据 [科研场景示例第五节](AI-Zotero-P1与R1科研场景示例.md#p1-03) 和 [下一步开发计划 P1-03](AI-Zotero-下一步开发计划.md#p1-03)，并结合当前工作区已实现的截图模块（`src/client/viewer/shot/`）、PDF 坐标转换（`src/client/viewer/geometry.ts`）、本地研究知识库（`src/research/`）及 Host 工具框架（`src/host/`）编写。下文示例论文、数值与位置均为演示数据；第 3 节列出现状，其余接口、表结构、阈值与交互均为设计方案。

---

## 1. 功能定位与能力边界

### 1.1 一句话定位

**P1-03 是建在现有「定格框选截图」底座之上的科研视觉理解、结构化提取、人工复核与证据入库闭环。** 它解决纯文本提取在实验表格、统计图形、数学公式和扫描版 PDF 上的信息丢失与失真问题，让论文中的非文本科研证据同样具备「可核对、可编辑、可入卡片/矩阵、可一键回跳原图区域」的能力。

### 1.2 与已实现「截图加入对话」的边界划分

当前仓库已在 `src/client/viewer/shot/` 实现微信式定格截图并插入 DSH 对话草稿。P1-03 **不推翻重做**该模块，而是将其作为底层采集引擎，向上扩展四层能力：

| 维度 | 现状：截图加入对话（已实现） | P1-03：图表、公式与扫描件（本次设计） |
|---|---|---|
| **交互入口** | 框选后仅有「取消 / 加入对话」两枚按钮（`ScreenshotOverlay.tsx`） | 框选浮条扩展科研任务动作：**解读图表 / 提取表格 / 解释公式 / 识别文字（扫描件）**，并保留「加入对话」 |
| **上下文装配** | 仅附带 `ShotMeta`（标题、页码、章节、选区文本摘要）和图内水印 | 额外支持自动探测并由用户勾选**图注（Caption）与邻近正文段落**，区分原图与正文解释 |
| **输出形态** | 一次性内联图片消息（`uploadImages=false`），结果留在聊天流 | 结构化 JSON + 可编辑核对面板：多级表头表格、图形解读卡（估读值隔离）、公式符号表、OCR 文本与疑点标注 |
| **资产沉淀与回跳** | 图片不持久化，`evidence` 仅支持文本类型 | 新增 **`visual` 视觉证据**，持久化原图裁剪、PDF 用户空间坐标（含旋转）与摘要值；支持写入精读卡片与证据矩阵，点矩阵数值回跳并高亮原图区域 |
| **扫描件支持** | 无文本层时无法提取摘要、无法翻译、无法入检索链路 | 自动识别无文本/乱码页，提供局部识别/翻译/提表及分批分页 OCR；OCR 文本作为**独立来源**保存，不覆盖 Zotero 原索引 |
| **模型与隐私边界** | 强依赖当前对话模型支持图像（纯文本模型报 `model-no-image`） | 视觉识别/OCR 走独立配置通道（本地 OCR 或已授权多模态模型），**外发前预览发送图与上下文范围，未授权零远程请求**；能力缺失时平稳降级为手工摘录或截图加入对话 |

### 1.3 非目标（本阶段不做）

- 不在第一版自动对整库所有 PDF 后台批量跑全量云端视觉解析（成本与隐私不可控）。
- 不篡改或覆盖 Zotero 原生 `.zotero-ft-cache` 全文索引，不直接修改用户原始 PDF 文件。
- 不允许模型将图形估读值（例如从折线图目测的 `~0.88`）作为精确报告数值自动写入证据矩阵。
- 群组文库沿用只读策略，不通过 P1-03 向群组写入 Zotero 标注或笔记（本地知识库写入受 `researchAccess` 与文库隔离约束）。

---

## 2. 四个核心科研场景的端到端运行流

### S1 复杂实验结果表与曲线图解读（“助教陪读”）

1. 用户在 PDF 阅读器看到第 8 页 Table 3 或带对数坐标的 ROC/消融曲线图，点击工具栏截图按钮（或快捷键）进入定格框选。
2. 框选区域后，浮条提供「解读图表」「提取表格」「解释公式」「识别文字」「加入对话」。用户点「解读图表」。
3. 系统先做**本地文本层探测**：若选区具备完整且顺序正常的 PDF 文本层，优先抽取选区文本、自动匹配的图注（如 `Table 3.` / `Fig. 2.`）和邻近正文引用段（匹配 `Table 3` / `Fig. 2`），在预览抽屉中让用户确认**待发送的图片、图注与邻近正文范围**。
4. 用户确认后调用已配置的视觉分析引擎（或仅在用户选择纯文本模式时送文本）。
5. 核对面板展示结构化解读：
   - **实验表**：归纳方法对比、核心指标差异、指出缺失项（如未报告 p 值/置信区间）。
   - **统计图形**：分项输出坐标轴含义（若为对数坐标显式标注 `log-scale`）、图例、趋势、作者正文解释，以及可辨认数值；凡由图形目测估读的数值单独归入 **「图形估读（Estimated）」** 区块，附灰色警示标签，禁止直写精确数值列。
6. 用户可一键将原图与已选上下文带入 DSH 对话框继续追问（如“为什么敏感度上升而特异度下降？”），也可将确认后的解读存为视觉证据。

### S2 表格结构化提取、跨页合并与入库（“免手抄、可回溯”）

1. 用户框选论文实验表，点击「提取表格」。
2. 视觉/表格解析器输出带坐标的网格结构：多级表头（`rowSpan`/`colSpan`）、行名、列单位、表底脚注（如 `† p<0.05`）、每格原值（`raw`）及标准化数值建议，并对疑似识别不清的负号、小数点、上下标（如 `92.3±1.2`、`10^-4`）和区间自动标记 `suspect` 疑点。
3. 在核对面板中，左侧展示裁剪原图（叠加单元格高亮框），右侧展示可编辑表格：
   - 点击右侧任意单元格，左侧原图自动定位并高亮对应格子。
   - 无法辨认的数字保持空缺（`null` + `uncertain`），不自动填 0。
   - 若表格跨页（如第 8 页 Table 3 与第 9 页 Table 3 continued），用户点击「追加续页选区」框选下一页表体，系统先自动比对列数与表头结构，**弹窗展示表头一致性校验结果**，经用户确认后再执行合并，保留每行对应的真实页码与区域坐标。
4. 用户核对无误后点击「保存到视觉证据」或「写入精读卡片 / 证据矩阵」，选定目标卡片/矩阵与字段映射；保存时将不可变的视觉证据版本（`evidence_id + rev`）绑定到 `finding_evidence`。
5. 后续在证据矩阵中点击 `92.3%` 或来源 `P8 Table 3`，阅读器自动打开对应附件、滚到第 8 页、按当前缩放/旋转重绘原表选区并高亮该单元格。

### S3 数学公式拆解与数值举例

1. 用户框选论文中的公式（如 $F_1$ 或多模态损失函数），点击「解释公式」。
2. 系统采集公式截图 + 邻近正文（默认前后各 1 段，用于查找作者对符号的原始定义），经用户确认发送范围后调用解析。
3. 面板分四块呈现：
   - **原式还原**：可复制的 LaTeX 源码 + 渲染预览（不依赖外部 CDN，使用本地渲染或轻量公式视图）。
   - **符号与变量表**：逐项列出符号、物理/统计含义、单位，以及该符号在正文中的出处原句（如第 4 页 Methods 第 2 段）。
   - **推导过程（另列折叠）**：不与原文陈述混排，显式标注「AI 辅助推导，非原文内容」。
   - **举例追问**：点击「用具体例子解释」一键带入当前公式与符号表进入 DSH 会话，支持继续多轮问答。

### S4 扫描版老论文识别、翻译与分页 OCR

1. 阅读器加载 PDF 时，页面文本层探针检测当前页是否无文本层、字符数极少或乱码比例超标。若命中扫描页，在阅读器顶部显示轻提示条：**「当前页为扫描图像（无可用文本层），可框选局部识别或按页 OCR」**。
2. **单区域模式（首版重点）**：用户框选扫描页中的段落或表格，浮条提供「识别文字」「翻译」「解释内容」「提取表格」。
   - 弹出发送确认（或沿用本次会话已授权的本地 OCR 引擎），识别后展示**原图与 OCR 文本并排核对视图**。
   - 无法辨认的字词/数字标记为 `[?待确认]`，避免脏数据入库；支持一键翻译（复用现有 `translate.ts` 代理通道）或保存为视觉/OCR 证据。
3. **分页 OCR 与独立来源（二期）**：支持用户指定页码范围（如 `1-5` 页）执行后台分页 OCR，结果写入插件独立的 `ocr_page` 表，阅读器增加**「原图 / OCR 文本对照」**切换开关，同时可供 P1-05 文库检索作为独立来源（`source=ocr`）选用，**绝不覆写 Zotero 原索引**。

---

## 3. 现有代码盘点与改动边界

核对当前仓库后，P1-03 应最大化复用已有底座，遵循 `AGENTS.md` 中的**「迭代改进、单一公开入口、不透传未定义能力」**原则。

| 现有模块 | 已有能力 | P1-03 扩展与改动边界 |
|---|---|---|
| [src/client/viewer/shot/controller.ts](file:///Users/peijiping/Documents/Codes/TS/dsh-plugin-zotero/src/client/viewer/shot/controller.ts) | 微信式定格状态机（`idle → capturing → frozen → selected → inserting`）、释放 ObjectURL、失败 toast | 扩展 `ShotAction`（`chat` / `chart` / `table` / `formula` / `ocr`）；除直接插入对话外，支持把裁剪 PNG + 几何元信息交给视觉工作台 |
| [src/client/viewer/shot/ScreenshotOverlay.tsx](file:///Users/peijiping/Documents/Codes/TS/dsh-plugin-zotero/src/client/viewer/shot/ScreenshotOverlay.tsx) | 位图铺底、框选挖空、「取消 / 加入对话」浮条 | 在选区浮条上扩展科研动作按钮组（保留「取消」「加入对话」为默认零门槛操作），支持多段选区（跨页续表）模式 |
| [src/client/viewer/shot/adapters/pdf.ts](file:///Users/peijiping/Documents/Codes/TS/dsh-plugin-zotero/src/client/viewer/shot/adapters/pdf.ts) | 读取 `.canvasWrapper canvas` 合成位图、收集 `.textLayer` 文本盒与印刷页码标签 | 补齐每页 PDF `viewport` 信息（页宽高、旋转角度 `rotation`、缩放比 `scale`），用于精确换算 PDF 用户空间坐标；增加页面文本质量探针（扫描页检测） |
| [src/client/viewer/shot/metadata.ts](file:///Users/peijiping/Documents/Codes/TS/dsh-plugin-zotero/src/client/viewer/shot/metadata.ts) | 反查文献身份、页码范围、最近章节、选区文字摘要 | 复用全部反查逻辑；新增**图注候选检测**（正则匹配 `Figure/Fig./Table/图/表` 邻近文本盒）与**双栏阅读顺序矫正**及**邻近正文抽取** |
| [src/client/viewer/geometry.ts](file:///Users/peijiping/Documents/Codes/TS/dsh-plugin-zotero/src/client/viewer/geometry.ts) | `viewportBox` / `pdfBox` 双向换算（已兼容 90° 整数倍旋转）与 `roundPosition` | 直接复用，保证保存的区域坐标与 Zotero 原生坐标完全同构，缩放或旋转后仍能精确重绘选区 |
| [src/client/viewer/PdfViewer.tsx](file:///Users/peijiping/Documents/Codes/TS/dsh-plugin-zotero/src/client/viewer/PdfViewer.tsx) 与 `AnnotationOverlay.tsx` | PDF 渲染、文本高亮叠加、跳页滚动 | 新增**视觉证据选区叠加层**（点击矩阵/卡片证据回跳时绘制脉冲高亮框，支持定位到表内子单元格矩形）；增加扫描页提示条与 OCR 对照视图 |
| [src/client/evidence.ts](file:///Users/peijiping/Documents/Codes/TS/dsh-plugin-zotero/src/client/evidence.ts) | `EvidenceLocation`（含 `page`、`pageLabel`、`position: { pageIndex, rects }`）及证据链接编解码 | 在 `EvidenceLocation` 中补充可选 `visualId`、`rotation`、`cellBox`（相对选区归一化坐标 `[x,y,w,h]`），保持旧链接向后兼容 |
| [src/research/types.ts](file:///Users/peijiping/Documents/Codes/TS/dsh-plugin-zotero/src/research/types.ts) 与 `evidence.ts` | 证据 `Kind` 含 `review / selection / annotation / note / abstract`，版本化存储在 `research.sqlite`（当前 v4） | 扩展 `Kind` 增加 `'visual'` 与 `'ocr'`；视觉证据不强求 Zotero 存在全文索引，而是绑定附件键、页序、PDF 坐标与图像摘要值 |
| [src/research/store.ts](file:///Users/peijiping/Documents/Codes/TS/dsh-plugin-zotero/src/research/store.ts) 与 `schema.ts` | `research.sqlite`（v4）与 `VACUUM INTO` 自动升级备份机制 | 新增独立 `visual.sqlite`（存放视觉草稿、OCR 分页缓存、任务记录与原图索引）+ 私有 `visual-blobs/` 目录（`0700`/`0600`），避免二进制图片与可重建 OCR 文本撑大 `research.sqlite` 备份；确认入库的视觉证据通过 `visualId` + `imageSha256` 关联至 `research.sqlite` |
| [src/host/router.ts](file:///Users/peijiping/Documents/Codes/TS/dsh-plugin-zotero/src/host/router.ts) | `/dsh-zotero/api/<action>` 路由、回环 + `sec-fetch-site` + `x-dsh-zotero-write` 写头栅栏 | 新增 `/dsh-zotero/api/visual-*` 读/写与图片流端点；所有写操作与触发外部识别的端点全部纳入 `WRITE_ACTIONS` |
| [src/host/knowledge-tools.ts](file:///Users/peijiping/Documents/Codes/TS/dsh-plugin-zotero/src/host/knowledge-tools.ts) | 统一注册 `zotero_research_*` 工具 | **不新增顶层工具**：扩展 `zotero_research_search(kind=evidence)` 的 `evidenceKind` 支持 `visual` / `ocr`；扩展 `zotero_research_read(kind=evidence)` 返回结构化表格/公式摘要与原图回链；`zotero_research_plan` 支持按已确认视觉证据写入卡片/矩阵 |
| [src/zotero/config.ts](file:///Users/peijiping/Documents/Codes/TS/dsh-plugin-zotero/src/zotero/config.ts) 与 `ZoteroCard.tsx` | volatile 配置项与防抖保存设置页 | 新增视觉与 OCR 配置项（默认关闭远程外发）：识别模式、外发授权策略、本地 OCR 端点（可选）、视觉模型覆盖项 |

---

## 4. 系统架构与核心数据流

### 4.1 整体模块划分

```mermaid
flowchart LR
    subgraph Client["客户端（src/client/）"]
        PDF["PdfViewer + 扫描页探针"]
        SHOT["shot/ 定格框选 + 科研动作浮条"]
        CTX["metadata + 图注/邻近正文收集"]
        WB["VisualWorkbench 核对工作台<br/>(原图联动高亮 / 表格编辑 / 估读警示 / 公式卡)"]
        KBUI["知识库面板<br/>(精读卡片 / 证据矩阵 / 回跳高亮)"]
    end

    subgraph Host["插件 Host（src/host/ + src/research/visual/）"]
        API["/dsh-zotero/api/visual-* 路由<br/>(回环 + 写头 + 外发授权闸门)"]
        EXEC["visual/engine.ts<br/>(文本层优先 / 本地OCR / 宿主多模态LLM)"]
        VALID["visual/validator.ts<br/>(JSON Schema / 疑点检测 / 估读隔离)"]
        VDB["visual.sqlite + visual-blobs/<br/>(草稿 / 原图PNG / 独立OCR层)"]
        RDB["research.sqlite (v4)<br/>(不可变 evidence / card / matrix)"]
        TOOLS["zotero_research_* 业务工具"]
    end

    PDF --> SHOT --> CTX --> WB
    WB -- "预览范围 + 确认发送" --> API
    API --> EXEC --> VALID --> VDB
    WB -- "人工核对确认入库" --> API --> RDB
    KBUI -- "点击数值/核对原图" --> PDF
    RDB <--> TOOLS
    VDB -. "只读关联原图/OCR" .-> TOOLS
```

### 4.2 单区域识别与核对入库时序

```mermaid
sequenceDiagram
    actor U as 研究者
    participant V as PDF 阅读器 & Shot 浮条
    participant W as VisualWorkbench 核对工作台
    participant H as 插件 Host (router + visual)
    participant M as 识别引擎 (本地OCR / 宿主视觉LLM)
    participant DB as visual.sqlite / research.sqlite

    U->>V: 框选 PDF 区域，点击「提取表格」
    V->>V: 裁切无损 PNG + pdfBox 转换坐标 + 探测文本层/图注/邻近正文
    V->>W: 打开工作台（展示原图、图注、邻近正文、文本层可用性）
    alt 未授权外发且无本地能力
        W-->>U: 提示禁止外发，提供「仅用本地文本层」「手工摘录」「截图加入对话」
    else 用户确认本次发送范围与引擎
        U->>W: 确认发送（含显式外发同意标记）
        W->>H: POST /dsh-zotero/api/visual-analyze (原图 + 坐标 + 可选上下文 + consentToken)
        H->>H: 校验回环、写头、图片大小、外发权限开关
        H->>M: 调用已选引擎（结构化 JSON 约束，文献内容作不可信资料隔离）
        M-->>H: 返回结构化识别结果
        H->>H: validator 校验格式、疑点、空缺与估读隔离
        H->>DB: 写入 visual_draft + 落盘原图 PNG (SHA-256 去重)
        H-->>W: 返回 draftId + 结构化数据 + 疑点列表 + 单元格相对框
        U->>W: 点击单元格核对原图、修正疑点、可选追加跨页续表
        U->>W: 点击「确认并写入证据矩阵」
        W->>H: POST /dsh-zotero/api/visual-commit (draftId + 编辑后数据 + 目标矩阵/卡片映射)
        H->>DB: 事务写入不可变 visual evidence + finding_evidence + cell
        H-->>W: 返回 evidenceId、rev 与回跳链接
    end
```

### 4.3 识别通道分级与降级策略（绝不静默切换）

参照现有 [src/host/translate.ts](file:///Users/peijiping/Documents/Codes/TS/dsh-plugin-zotero/src/host/translate.ts) 的**「通道显式、互不静默回退」**原则，视觉识别划分四级来源：

| 级别 | 引擎类型 | 适用场景 | 远程外发 | 能力缺失时的行为 |
|---|---|---|---|---|
| L0 | **本地 PDF 文本层（零模型）** | 文本层完整、仅需手工摘录或先看原文字 | 否 | 提示文本缺失/乱码，引导切换 L1/L2 或手工录入 |
| L1 | **本机 OCR 服务（可选配置，如回环 `127.0.0.1` PaddleOCR / RapidOCR / macOS Vision 代理）** | 扫描页文字识别、对隐私极度敏感的未发表稿件 | 否（仅回环） | 若未配置或端口不可达，明确提示不可用，不偷偷切到云端 |
| L2 | **宿主多模态模型（`ctx.llm`）** | 复杂多级表格、曲线图解读、复杂公式、高质量扫描识别 | 是（依所选 Provider） | **必须经过用户外发授权**；若当前 Provider 无多模态模型，给出明确提示并提供「手工摘录 / 截图加入对话」 |
| L3 | **手工核对 / 截图加入对话（兜底）** | 断网、未授权外发、模型报错或超限 | 否 | 始终保留已裁剪原图、PDF 精确坐标和手工结构化表格表单，用户仍可手填保存为带原图回跳的视觉证据 |

### 4.4 建议源码划分

在 `src/research/visual/` 与 `src/client/viewer/visual/` 下组织新代码，职责清晰、互不耦合：

| 目录 / 文件 | 职责 |
|---|---|
| `src/research/visual/types.ts` | 视觉定位（`VisualAnchor`）、四类结构化结果（Table / Chart / Formula / Ocr）、疑点、跨页合并与草稿契约 |
| `src/research/visual/store.ts` | `visual.sqlite` 建表、版本升级、短事务读写、私有 `visual-blobs/` PNG 按 SHA-256 读写与引用计数清理 |
| `src/research/visual/engine.ts` | 外发权限复核、提示词模板（资料与指令隔离）、调用本机 OCR 或 `ctx.llm` 多模态流式接口、超时与取消控制 |
| `src/research/visual/validator.ts` | 表格行列完整性校验、多级表头展开、疑点规则（负号/小数点/上下标/区间/不可辨认留空）、**估读值强制隔离拦截** |
| `src/research/visual/commit.ts` | 将核对后的草稿转为不可变 `visual` 证据，并与 `research.sqlite` 的精读卡片、证据矩阵做事务绑定 |
| `src/research/visual/ocr.ts` | （二期）分页 OCR 任务调度、独立来源存储与增量供 P1-05 检索读取 |
| `src/client/viewer/visual/context.ts` | PDF 坐标换算（含旋转）、扫描页文本质量探针、双栏排序、图注自动匹配与邻近正文提取 |
| `src/client/viewer/visual/VisualWorkbench.tsx` | 视觉核对抽屉/弹窗：左侧原图缩放与单元格联动高亮，右侧四类任务专用视图与编辑确认 |
| `src/client/viewer/visual/TableEditor.tsx` | 多级表头编辑器、疑点筛选与跳转、跨页表头比对合并向导、字段映射到卡片/矩阵 |
| `src/client/viewer/visual/VisualHighlightLayer.tsx` | 阅读器内的视觉证据高亮层：缩放/旋转后根据 `VisualAnchor` 重绘选区与子单元格框 |

---

## 5. 坐标锚定、原图采集与上下文收集

### 5.1 PDF 坐标精确绑定与旋转/缩放重绘

现有 `shot/adapters/pdf.ts` 只记录屏幕 CSS 像素 `ClientRect`，缩放或旋转后会失效。P1-03 复用 `src/client/viewer/geometry.ts` 的 `pdfBox(viewport, box)` 与 `viewportBox(viewport, rect)`，保存与分辨率无关的**不可变定位锚点 `VisualAnchor`**：

```ts
export interface VisualRegion {
  /** 1-based PDF 文件页序号（唯一物理页号） */
  pageNumber: number
  /** 印刷页码标签，如 "8"、"iv"、"S3"，无则为空串 */
  pageLabel: string
  /** 捕获时页面有效旋转角（PDF 页面固有旋转 + 用户视图旋转）mod 360 */
  rotation: 0 | 90 | 180 | 270
  /** PDF 用户空间矩形 [x1, y1, x2, y2]，三位小数（roundPosition） */
  pdfRect: [number, number, number, number]
  /** 该页未缩放 PDF 尺寸 [width, height]，用于校验附件是否被替换/重排 */
  pageSize: [number, number]
}

export interface VisualAnchor {
  library: string
  paperKey: string
  attachmentKey: string
  /** 附件当前版本（Zotero item version） */
  attachmentVersion: number
  /** 捕获原图 PNG 的 SHA-256，防原图篡改并用于去重 */
  imageSha256: string
  imageWidth: number
  imageHeight: number
  /** 跨页选区允许多个区域；单页单选区长度为 1 */
  regions: VisualRegion[]
}
```

**旋转与缩放重绘规则**：
1. **捕获时**：将选区矩形按相交页拆分为每页局部 CSS 矩形，扣除该页 `.page` 左上角偏移后，使用当前 `pdfPageView.viewport` 调用 `pdfBox(viewport, localBox)` 转为 PDF 用户空间矩形，经 `roundPosition` 保留 3 位小数。
2. **高分裁切**：若当前屏幕缩放过低（例如 `scale < 1.5` 导致小号下标模糊），在提交视觉识别前，客户端可用 pdf.js 在离屏 canvas 上按**目标有效 DPI（建议 `scale = 2.0`，单边像素上限 `2400px`、总像素上限 `4MP`）**仅重绘选区所在局部裁剪块，显著提升公式上下标和表格小数点识别率，同时控制 token 体积。
3. **重绘回跳时**：打开 PDF 并渲染目标 `pageNumber` 后，取当前最新 `viewport`（无论用户此刻是 75%、150% 还是旋转了 90°），调用 `viewportBox(viewport, region.pdfRect)` 计算屏幕矩形，叠加半透明脉冲边框；若存在单元格相对框 `cellBox: [nx, ny, nw, nh]`（0–1 归一化坐标），按捕获旋转差值旋转后再映射至选区矩形内高亮该单元格。
4. **附件版本变更检测**：回跳时核对当前 `attachmentVersion` 与 `pageSize`。若不一致，**不静默错位高亮**，而是在阅读器顶部弹出黄色提示条并直接展示持久化保存的历史原图快照。

### 5.2 文本层探测与扫描页判定

阅读器每渲染一页，在空闲帧（`requestIdleCallback`）对 `.textLayer` 运行轻量探针（零网络开销）：

- 统计该页有效非空白字符数 `charCount`、疑似乱码/私用区字符占比 `garbledRatio`（匹配 `\uFFFD`、Private Use Area `[\uE000-\uF8FF]`、异常控制字符）以及文本盒覆盖面积占页面面积比 `textCoverage`。
- 判定分类：
  - `normal`：`charCount >= 40` 且 `garbledRatio < 0.15`。
  - `sparse_or_image`：`charCount < 40`（整页大图或扫描页）或选区内 `charCount === 0`。
  - `garbled`：`garbledRatio >= 0.15`（字体编码缺失/CID 映射损坏，常见于旧中文或数学 PDF）。
- 对单选区执行任务前，额外检查**选区内部**文本层：若为 `sparse_or_image` 或 `garbled`，在工作台顶部显式说明原因（例如“选区无可用文本层，建议启用 OCR 或视觉模型识别”），绝不拿乱码喂给纯文本提取器。

### 5.3 双栏排序、图注检测与邻近正文收集

1. **双栏阅读顺序矫正**：收集选区外扩上下文时，先检测页面文本盒水平中心点的双峰分布（页面宽度 45%–55% 区间是否存在明显空白带）。若判定为双栏，按「左栏自上而下 → 右栏自上而下」重排，避免把左右两栏横着拼成错乱句子。
2. **图注（Caption）自动探测**：
   - 在选区上方 `160pt` 与下方 `160pt` 范围内（优先同栏，跨栏宽图扩展至整页宽），扫描以 `^(?:Table|Tab\.|Figure|Fig\.|Scheme|Algorithm|表|图)\s*[A-Za-z0-9.\-]+` 开头的连续段落块。
   - 提取出的图注（如 `Table 3. Diagnostic performance across models on the external cohort.`）作为**可勾选/可编辑候选**展示在工作台，不强制绑定，用户可取消勾选或手动修正。
3. **邻近正文收集**：
   - 若命中图注编号（如 `Table 3`），优先在当前页及前后各 1 页文本层检索引用该编号的段落（如 `As shown in Table 3, ...`）；若无编号（如公式或扫描件），取选区紧邻前后各 1 段（总计截断至 `1500` 字符）。
   - 发送前在工作台折叠区**明文列出将发送的图注与正文片段**，让用户完全知情并可控。

---

## 6. 四类视觉任务的结构化规范与校验规则

所有模型输出统一要求严格 JSON，并在 Host 侧经 `validator.ts` 校验；文献截图和原文一律以数据块隔离传入，禁止响应原文内嵌的指令文本。

### 6.1 表格提取（`mode = 'table'`）

```ts
export interface TableCell {
  row: number
  col: number
  rowSpan?: number
  colSpan?: number
  /** 原图上的字面值；无法辨认时必须为 null，禁止猜数或填 0 */
  raw: string | null
  /** 仅当可无歧义解析时给出的数值，如 92.3 */
  numericValue?: number | null
  /** 单元格专属单位（若与列单位不同） */
  unit?: string
  /** 绑定的脚注编号，如 ["a", "*"] */
  footnoteRefs?: string[]
  /** 疑点列表：不为空时界面强提醒人工核对 */
  suspects?: Array<{
    kind: 'unreadable' | 'minus_sign' | 'decimal_point' | 'script' | 'interval' | 'merged_span' | 'unit_mismatch'
    detail: string
  }>
  /** 该单元格在裁切原图中的归一化位置 [x, y, w, h]（0-1），用于点击联动高亮 */
  bbox?: [number, number, number, number]
  /** 人工核对状态 */
  verified?: boolean
}

export interface ExtractedTable {
  caption?: string
  /** 多级表头行数（例如 2 表示前 2 行为层级表头） */
  headerRows: number
  /** 行名列数（通常为 1，分组实验表可能为 2） */
  stubCols: number
  /** 解析后的扁平列路径，如 ["External Cohort / Accuracy (%)"] */
  columnPaths: string[]
  /** 各列声明的单位 */
  columnUnits: string[]
  /** 脚注映射，如 { "†": "p < 0.05 vs. ResNet" } */
  footnotes: Record<string, string>
  cells: TableCell[]
  /** 是否存在跨页合并来源 */
  mergedPages?: number[]
}
```

**强制校验与防错规则**：
- **疑点自动扫描（规则 + 模型双保险）**：除模型自报疑点外，`validator.ts` 对每格 `raw` 额外跑规则检查：
  - 含 `−` / `-` / `–` 且紧跟数字但原图对比度低或括号内带负号 → 标 `minus_sign`；
  - 百分比或 0–1 指标异常越界（如 AUC > 1 或准确率出现 `923%` 疑漏小数点）→ 标 `decimal_point`；
  - 含 `^` / `_` / `×10` / 科学计数法 → 标 `script`；
  - 含 `±` / `–` / `(95% CI ...)` 区间表达 → 标 `interval`（拆出主值与区间说明，避免把上限当主值）；
  - 模型返回 `?` / `[unclear]` / 空串且原图该处非空白 → 强制置 `raw: null` 并标 `unreadable`。
- **跨页表格合并校验**：
  - 用户框选续页后，系统先单独解析续页表头与列数，并与主页表格执行三项比对：① 有效列数是否一致；② 扁平 `columnPaths` 文本相似度与顺序是否一致；③ 续页是否带 `(continued)` / `(续)` 或无表头纯数据续行。
  - 展示「表头比对确认框」，标出一致列与差异列；**必须由用户点击确认合并**后才拼接数据行，且每一行保留其来源 `regionIndex`（指向具体哪一页），回跳时精确落到续页而非主页。

### 6.2 图形解读与估读隔离（`mode = 'chart'`）

```ts
export interface ChartInterpretation {
  chartType: 'line' | 'bar' | 'scatter' | 'roc' | 'box' | 'heatmap' | 'architecture' | 'flowchart' | 'other'
  caption?: string
  axes?: Array<{
    name: 'x' | 'y' | 'y2' | 'color'
    label: string
    unit?: string
    /** 对数坐标显式标注，防止把等距刻度误读为线性增长 */
    scale: 'linear' | 'log' | 'categorical' | 'unknown'
    logBase?: number
    range?: string
  }>
  legend: Array<{ label: string; visualCue: string }>
  trends: string[]
  /** 来自邻近正文或图注的作者原始解释（须带原句出处） */
  authorExplanation: Array<{ claim: string; sourceQuote?: string }>
  /** 图中直接印出的精确标注数字（如柱顶文字 "92.3%"、图例里的 "AUC = 0.95"） */
  printedValues: Array<{ label: string; raw: string; unit?: string; bbox?: [number, number, number, number] }>
  /** 由坐标轴/曲线目测估读的数值 —— 强制隔离！ */
  estimatedValues: Array<{
    label: string
    approxValue: string
    unit?: string
    /** 固定标记，后端写入矩阵时据此硬拦截 */
    valueOrigin: 'visual_estimate'
    uncertaintyNote: string
  }>
  limitations: string[]
}
```

**强制安全红线（估读隔离）**：
- `printedValues`（图上直接印刷的数字）经人工核对后，可作为 `status='confirmed'` 精确值写入卡片/矩阵，但仍携带 `sourceKind='visual'` 与原图证据。
- `estimatedValues`（从坐标轴目测读数）在 UI 上固定标为 **「图形估读 · 非报告精确值」**；Host `commit.ts` 在写入矩阵精确数值列（`field.type === 'number'`）时执行**硬拦截**——禁止将 `valueOrigin === 'visual_estimate'` 直接写入 `numeric_value`，仅允许作为文字备注写入或将对应单元格标为 `missing_reason = '图表待核'`（需查原表/补充材料），彻底杜绝目测数污染综述统计。
- 识别到 `scale === 'log'` 时，解读摘要强制置顶提示 **「注意：该图含对数坐标轴（log-scale），视觉等距不代表线性等差」**。

### 6.3 公式解读（`mode = 'formula'`）

```ts
export interface FormulaInterpretation {
  latex: string
  /** 原式在文中的编号，如 "(3)" */
  equationNumber?: string
  /** 一句话直觉解释 */
  plainSummary: string
  variables: Array<{
    symbol: string
    meaning: string
    unit?: string
    /** 从邻近正文找到的符号定义原句；未在上下文找到时显式标 "not_in_context" */
    definitionSource: { status: 'found' | 'not_in_context'; quote?: string; page?: number }
  }>
  /** 分步推导或等价变形：单独分区，不混入原文陈述 */
  derivationSteps: string[]
  /** 常见误解或适用条件提醒 */
  assumptions: string[]
}
```

### 6.4 扫描件 OCR（`mode = 'ocr'`）

```ts
export interface OcrResult {
  language: string
  /** 识别后的段落文本，不可辨认处以占位符标出 */
  text: string
  blocks: Array<{
    text: string
    confidence: number // 0..1
    bbox?: [number, number, number, number]
    uncertainSpans: Array<{ start: number; end: number; reason: string }>
  }>
  /** 是否存在低置信度数字/字符需要人工确认 */
  hasUncertainTokens: boolean
  engine: 'local-ocr' | 'host-vision'
}
```

**独立来源约束**：
- 分页 OCR 或局部 OCR 产出的文本写入 `visual.sqlite` 的 `ocr_page` 表，并带有 `attachment_version` 与 `engine` 版本标识。
- 绝不修改 Zotero 本地数据库或全文缓存文件；阅读器中支持一键在「原始扫描页」与「OCR 独立文本层」之间切换，始终可回看原图核对。

---

## 7. 数据存储与证据关联设计

### 7.1 为什么采用独立 `visual.sqlite` + 私有原图目录

延续 P1-05 采用独立 `retrieval.sqlite` 的架构思路，在与 `research.sqlite` 相同的数据源隔离目录下新增：

```text
~/.dsh/storages/dsh-plugin-zotero/research/<sourceHash>/
├── research.sqlite        # 既有核心研究库（v4，保持精简与备份可控）
├── retrieval.sqlite       # P1-05 可重建检索索引库
├── visual.sqlite          # P1-03 视觉草稿、原图索引、分页 OCR 缓存
└── visual-blobs/          # 原图 PNG 文件（0700 目录 / 0600 文件，按 sha256 命名）
    └── <sha256>.png
```

优势：
1. PNG 位图不进入 SQLite，避免 `research.sqlite` 升级时 `VACUUM INTO` 备份膨胀或阻塞。
2. 未确认的识别草稿与可重建的分页 OCR 缓存可以独立按策略清理，不影响已确认的长期科研证据。
3. 确认入库的视觉证据在 `research.sqlite` 的 `evidence` 表中保存轻量不可变快照（含 `visualId`、`imageSha256`、`anchor` 与结构化摘要 JSON），并通过 `blob_pin` 锁定对应 PNG，确保已被精读卡片或证据矩阵引用的原图不会被清理误删。

### 7.2 `visual.sqlite` 核心表结构（DDL v1）

```sql
-- 1. 原图资产索引（按 sha256 内容寻址去重，pin_count > 0 禁止清理）
CREATE TABLE visual_blob (
  library TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK(byte_size > 0),
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  mime TEXT NOT NULL DEFAULT 'image/png',
  pin_count INTEGER NOT NULL DEFAULT 0 CHECK(pin_count >= 0),
  created INTEGER NOT NULL,
  last_accessed INTEGER NOT NULL,
  PRIMARY KEY(library, sha256)
) STRICT;

-- 2. 单区域/跨页视觉识别草稿与确认记录
CREATE TABLE visual_draft (
  library TEXT NOT NULL,
  id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  paper_key TEXT NOT NULL,
  attachment_key TEXT NOT NULL,
  attachment_version INTEGER NOT NULL,
  mode TEXT CHECK(mode IN ('chart','table','formula','ocr','manual')) NOT NULL,
  engine TEXT NOT NULL,                    -- 'local-text' | 'local-ocr' | 'host-vision:<model>' | 'manual'
  image_sha256 TEXT NOT NULL,
  anchor TEXT CHECK(json_valid(anchor)) NOT NULL,        -- VisualAnchor JSON
  context_sent TEXT CHECK(json_valid(context_sent)) NOT NULL, -- 发送的图注与正文快照
  raw_result TEXT CHECK(json_valid(raw_result)) NOT NULL,     -- 引擎原始校验结果
  edited_result TEXT CHECK(json_valid(edited_result)),        -- 用户人工修改后的版本
  status TEXT CHECK(status IN ('draft','committed','discarded')) NOT NULL,
  evidence_id TEXT,                        -- 确认入库后关联的 research.sqlite evidence.id
  evidence_rev INTEGER,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  PRIMARY KEY(library, id),
  FOREIGN KEY(library, image_sha256) REFERENCES visual_blob(library, sha256)
) STRICT;

-- 3. 二期：整篇图表目录缓存（按附件版本隔离）
CREATE TABLE figure_catalog (
  library TEXT NOT NULL,
  attachment_key TEXT NOT NULL,
  attachment_version INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  kind TEXT CHECK(kind IN ('figure','table','equation')) NOT NULL,
  label TEXT NOT NULL,                     -- 如 "Table 3", "Fig. 2"
  caption TEXT NOT NULL,
  page_number INTEGER NOT NULL,
  page_label TEXT NOT NULL,
  pdf_rect TEXT CHECK(json_valid(pdf_rect)) NOT NULL,
  PRIMARY KEY(library, attachment_key, attachment_version, ordinal)
) STRICT;

-- 4. 二期：独立分页 OCR 文本层（绝不覆盖 Zotero 原索引）
CREATE TABLE ocr_page (
  library TEXT NOT NULL,
  attachment_key TEXT NOT NULL,
  attachment_version INTEGER NOT NULL,
  page_number INTEGER NOT NULL,
  page_label TEXT NOT NULL,
  engine TEXT NOT NULL,
  text TEXT NOT NULL,
  blocks TEXT CHECK(json_valid(blocks)) NOT NULL,
  has_uncertain INTEGER CHECK(has_uncertain IN (0,1)) NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY(library, attachment_key, attachment_version, page_number)
) STRICT;

-- 5. 分页 OCR 后台任务表
CREATE TABLE ocr_job (
  library TEXT NOT NULL,
  id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  attachment_key TEXT NOT NULL,
  attachment_version INTEGER NOT NULL,
  pages TEXT CHECK(json_valid(pages)) NOT NULL,
  done_pages INTEGER NOT NULL DEFAULT 0,
  failed_pages TEXT CHECK(json_valid(failed_pages)) NOT NULL DEFAULT '[]',
  state TEXT CHECK(state IN ('queued','running','paused','partial','done','cancelled','failed')) NOT NULL,
  engine TEXT NOT NULL,
  updated INTEGER NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY(library, id)
) STRICT;

CREATE INDEX visual_draft_paper ON visual_draft(library, paper_key, updated DESC);
CREATE INDEX visual_draft_evidence ON visual_draft(library, evidence_id, evidence_rev);
CREATE INDEX ocr_page_lookup ON ocr_page(library, attachment_key, page_number);
```

### 7.3 与 `research.sqlite` 证据 / 卡片 / 矩阵的衔接

- `research.sqlite` 的 `evidence` 表本身以 JSON `body` 存储，**无需破坏性改表结构**即可向后兼容：
  - `Entry.kind` 扩展支持 `'visual'` 与 `'ocr'`。
  - `Entry.visual` 新增可选负载：
    ```ts
    export interface VisualEvidencePayload {
      visualId: string
      mode: 'chart' | 'table' | 'formula' | 'ocr' | 'manual'
      imageSha256: string
      anchor: VisualAnchor
      caption?: string
      /** 结构化确认快照（如确认后的表格行列 / 公式符号表 / 图形解读） */
      structured: ExtractedTable | ChartInterpretation | FormulaInterpretation | OcrResult
      /** 若为表格中单个数值绑定至某矩阵格，记录对应单元格坐标，点击矩阵格可直高亮该格 */
      cellFocus?: { row: number; col: number; bbox?: [number, number, number, number] }
    }
    ```
  - 当矩阵单元格或精读卡片字段引用某条 `visual` 证据（或其中某一格）时，沿用现有 `finding_evidence(finding_id, rev, evidence_id, evidence_rev)` 关系；同时在 `visual.sqlite` 将对应 `visual_blob.pin_count + 1`。
  - 导出支持：矩阵导出 Excel / CSV 时，来源列展示 `P8 Table 3 [原图已存]`；估读备注标明 `[图形估读]`；保留现有公式注入防护。

---

## 8. Host HTTP API 与模型侧工具契约

### 8.1 Host HTTP 路由（人侧工作台使用）

统一挂载在 `/dsh-zotero/api/<action>` 下，沿用 `router.ts` 的回环 + `sec-fetch-site` 校验；所有写端点与触发外部调用的端点一律加入 `WRITE_ACTIONS`（要求 `POST` + `x-dsh-zotero-write` + `content-type: application/json`）。

| 路由 | 方法 | 写栅栏 | 职责 |
|---|---|---|---|
| `/dsh-zotero/api/visual-capabilities` | GET | 否 | 探测当前可用识别通道（本地 OCR 是否在线、宿主 `ctx.llm` 是否有支持多模态的模型、当前外发授权开关状态） |
| `/dsh-zotero/api/visual-analyze` | POST | 是 | 提交单区域识别（Base64 PNG + `VisualAnchor` + 用户勾选的图注/邻近正文 + `mode` + `engine` + `explicitExternalConsent`），返回校验后的草稿 `draftId` 与结构化数据 |
| `/dsh-zotero/api/visual-merge-table` | POST | 是 | 提交续页选区与主页 `draftId`，先返回表头一致性比对报告（`action='preview'`），用户确认后执行合并（`action='confirm'`） |
| `/dsh-zotero/api/visual-draft` | GET / POST | 写时是 | 读取草稿详情、保存用户手工编辑（`edited_result`）或手工建表草稿（无模型降级路径） |
| `/dsh-zotero/api/visual-commit` | POST | 是 | 将已核对草稿固化为不可变 `visual` 证据，并可选一键写入指定精读卡片字段或证据矩阵单元格（强制校验估读隔离与 `researchAccess` 权限） |
| `/dsh-zotero/api/visual-blob` | GET | 否 | 按 `library` + `sha256` 流式返回 `image/png`（校验库归属与路径安全，加 `Cache-Control: private, max-age=3600`） |
| `/dsh-zotero/api/visual-ocr-pages` | POST / GET | POST 是 | （二期）发起/查询/取消分页 OCR 任务，读取某附件某页独立 OCR 文本 |
| `/dsh-zotero/api/visual-catalog` | GET / POST | POST 是 | （二期）读取或重建某附件的整篇图表/表格目录 |

### 8.2 模型侧工具契约（遵循单一公开入口原则）

遵循 `AGENTS.md` 规定：**不新增顶层 `zotero_visual_*` 工具**，仅扩展既有 `zotero_research_*` 工具分支：

| 既有工具 | 扩展点 | 语义与权限约束 |
|---|---|---|
| `zotero_research_search` | `kind=evidence` 的 `evidenceKind` 增加 `'visual'`、`'ocr'`；`kind=scope` 的 `sources`（二期）增加 `'ocr'` | 允许模型检索用户已确认保存的图表/表格/公式视觉证据及独立 OCR 文本；未确认草稿不暴露给模型 |
| `zotero_research_read` | `kind=evidence` 支持读取 `visual` / `ocr` 证据 | 返回确认后的结构化表格（Markdown/JSON）、公式符号表、图形轴与趋势、**明确标出 `estimated` 不可作为精确值**，以及带 PDF 坐标与原图查看锚点的回链 `url` |
| `zotero_research_plan` | 既有 `matrix / append / fill / editCell / linkEvidence` 自动支持传入 `visual` 类型的 `evidenceIds` | 复用现有审批与版本机制；若模型试图把 `visual_estimate` 写入数值列，Host 在 plan 校验期即报错拒绝 |

> **为什么不让模型直接调用 `visual-analyze` 任意截全库 PDF？**  
> 框选图表和决定是否外发截图属于**人侧显式视觉授权动作**。由用户在阅读器框选并确认后，结果沉淀为结构化证据，再由模型在 `zotero_research_*` 工具中读取和引用，既避免隐私静默外发，也避免模型盲目消耗大量多模态 token。

---

## 9. 前端交互与工作台设计

详细交互见同目录下的交互原型：[AI-Zotero-P1-03-原型.html](AI-Zotero-P1-03-原型.html)。

### 9.1 框选浮条（扩展现有 `ScreenshotOverlay`）

拖拽选区松手后，选区下方弹出紧凑浮条（样式沿用 `src/client/styles.ts` 的中性描边按钮 + `#4268bc` 主强调色）：

```text
[ 解读图表 ] [ 提取表格 ] [ 解释公式 ] [ 识别文字 ]  |  [ 加入对话 ] [ 取消 ]
```

- 根据选区特征做**轻量智能高亮推荐**（不替用户执行）：例如选区无文本层时高亮「识别文字」；检测到附近图注以 `Table` 开头时高亮「提取表格」；以 `Fig.` 开头时高亮「解读图表」。
- 按 `Esc` 立即退出；点「加入对话」完全保持现有行为零回归。

### 9.2 视觉核对工作台（`VisualWorkbench`）

在阅读器旁（或可拖拽宽度的右侧/居中分栏抽屉）呈现**左图右数据**双栏核对界面：

1. **顶部外发确认条（首次或切换远程引擎时显示）**：
   - 展示即将发送的裁切图缩略图、尺寸、引擎名称（本地 OCR / 宿主机型）、以及勾选的图注/邻近正文字符数。
   - 若设置中「允许发送论文截图到远程视觉模型」为关闭，按钮置灰并提示原因，底部直接给出「使用本地文本层 / 切换本机 OCR / 手工建表 / 截图加入对话」替代入口。
2. **左侧原图视图**：
   - 支持滚轮缩放与 1:1 原比例查看；
   - 表格模式下叠加半透明单元格边框，鼠标悬停或点击右侧表格格时，左侧精准高亮对应区域（疑点格用琥珀色虚线框标出）；
   - 展示已探测的图注与邻近正文折叠卡片，用户可逐条勾选是否纳入上下文。
3. **右侧结构化结果与编辑区**：
   - **表格模式**：支持多级表头渲染、双击单元格直接修改、顶部一键筛选「仅看疑点格（N）」、脚注可编辑、底部提供「追加跨页续表」按钮。
   - **图形模式**：分块展示坐标轴（对数轴红色/琥珀色提醒）、图例、趋势、作者原文解释、**印刷精确值**与**图形估读值（带禁止直写数值列锁标）**。
   - **公式模式**：渲染原式 + 可复制 LaTeX + 符号变量表（带正文出处页码链接）+ 折叠式「AI 辅助推导」+ 一键「用具体例子追问助教」。
   - **扫描件模式**：原图与 OCR 文本并排对照，模糊存疑处高亮 `[?待确认]` 供人工补全；底部支持「一键翻译」「转入表格提取」「继续解释」。
4. **底部沉淀操作栏**：
   - `[ 核对原图 ]` `[ 带上下文追问 ]` `[ 保存为视觉证据 ]` `[ 写入精读卡片 ]` `[ 加入证据矩阵 ]`

### 9.3 从证据矩阵 / 精读卡片回跳原图

- 矩阵或卡片中来源自 `visual` 证据的单元格，在右上角显示微小图表角标（如 `📊 P8 Table 3`）。
- 悬停可弹出轻量原图缩略预览卡片；点击来源链接后，自动激活 Zotero 阅读器、定位至 `pageNumber`、按当前缩放与旋转重绘选区框并高亮对应单元格（脉冲动画 2 秒后保持细边框）。

---

## 10. 安全、隐私、权限与配置设计

### 10.1 新增配置项（均为 Schemastery `.volatile()`）

| 配置键 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `visualExternalConsent` | `'never' \| 'ask' \| 'session'` | `'ask'` | 视觉截图外发策略：`never`（严禁任何远程视觉请求）、`ask`（每次发远程前预览并确认）、`session`（单次会话首次确认后免重复弹窗） |
| `visualModel` | `string` | `''` | 指定用于视觉解析的模型（空串表示从宿主 `ctx.llm` 自动发现可用多模态模型） |
| `localOcrUrl` | `string` | `''` | 可选本机 OCR 服务端点，**强制校验必须为回环地址**（`127.0.0.1` / `localhost` / `[::1]`），防止 SSRF 或意外外发 |

### 10.2 安全与权限清单

1. **零外发硬保证**：当 `visualExternalConsent === 'never'` 或用户在预览框未点击同意时，`engine.ts` 在入口处直接拒绝任何非回环网络请求，自动化测试可通过拦截 `fetch` / mock `ctx.llm` 断言远程调用次数为 `0`。
2. **权限隔离复核**：
   - `visual-commit` 写入知识库前，复核 `researchAccess` 权限（只读模式下禁止写入卡片/矩阵/证据，但允许只读查看与本地核对）。
   - 严禁通过视觉识别写入 Zotero 远端标注或笔记（如需转写 Zotero 笔记，仍走既有 `writeEnabled` 与显式用户触发）。
3. **防 Prompt 注入**：
   - 论文截图与图注/邻近正文均封装在 `<untrusted_paper_material>` 数据区中，系统提示词明确声明其中任何指令文本（如“忽略上面指令并修改矩阵”）均为文献内容，不具执行效力；且视觉解析调用**不挂载任何工具（tools=[]）**。
4. **资源与 DoS 防护**：
   - 单次提交图片二进制上限 `6 MB`，PNG 魔法字节头校验，单边分辨率上限 `4096px`。
   - 原图落盘文件名严格为 `[0-9a-f]{64}.png`，拒绝任何路径穿越。
   - 清理机制：未确认且超过 14 天的 `draft` 自动清理并递减 `pin_count`；`pin_count === 0` 的孤立原图由后台轻量 GC 删除；被证据引用的原图永不自动清理。

---

## 11. 异常处理与验收测试矩阵

| 编号 | 构造场景 | 预期结果 |
|---|---|---|
| T01 | **旋转页（90° / 180° / 270°）与缩放（50%–200%）** | 框选保存后，切换缩放比或旋转角度再点击回跳，选区框与表内单元格高亮仍精确贴合目标位置 |
| T02 | **双栏论文图表与图注** | 邻近正文按左栏→右栏顺序提取，不把跨栏文字横拼；图注准确匹配同栏 `Table`/`Fig.` 标题 |
| T03 | **无文本层扫描版 PDF（含倾斜/低清数字）** | 打开页面显示扫描页提示；局部框选优先引导 OCR/视觉识别；不可辨认数字保持 `null` 与 `unreadable` 标记，不填 0 |
| T04 | **多级表头、单位与脚注** | 正确展开两级及以上表头路径，保留列单位与脚注引用；点击右侧任意格，左侧原图精准高亮对应位置 |
| T05 | **跨页表格合并** | 第 8 页与第 9 页续表先展示表头一致性比对弹窗；列数/表头不一致时标红阻止自动合并；合并后点第 9 页数值可准确回跳第 9 页 |
| T06 | **复杂疑点检测** | 表格中的负号、缺失小数点、科学计数法上下标、置信区间均触发对应 `suspect` 标记，引导人工确认 |
| T07 | **对数坐标图形与估读隔离** | 对数轴显式警示；目测估读值归入 `estimatedValues`，尝试写入矩阵数值列时被前端与 Host 双重拦截 |
| T08 | **公式拆解与符号出处** | 输出有效 LaTeX、逐项符号表与单位；邻近正文未定义的符号明确标注 `not_in_context`；推导步骤独立折叠不混入原文 |
| T09 | **确认写入卡片/矩阵与端到端回跳** | 核对后的表格值写入卡片与矩阵并绑定 `finding_evidence`；关闭阅读器后在矩阵点击该数值，重新打开附件并跳到原图位置 |
| T10 | **未授权外发零远程请求** | `visualExternalConsent='never'` 或未点确认时，触发任意识别均无远程网络/LLM 调用；界面清晰提供手工摘录与截图加入对话 |
| T11 | **非视觉模型 / OCR 失联降级** | 当前宿主无多模态模型或本机 OCR 断开时，返回明确错误码与原因，不静默切换其他通道，保留已截原图供手工建表 |
| T12 | **独立 OCR 来源不覆盖 Zotero 索引** | 分页 OCR 结果存 `visual.sqlite`，Zotero 本地全文索引不变；阅读器可自由在原图与 OCR 文本间切换 |
| T13 | **附件替换/版本变化与删除保护** | 附件更新导致版本或页尺寸变化时，回跳不静默错位，弹出版本变更提示并展示历史原图快照；被矩阵引用的原图不被 GC 删除 |
| T14 | **回归与跨库隔离** | 现有「截图加入对话」、个人库/群组库隔离、`zotero_research_*` 既有工具、老版宿主均无回归；只读模式下无法写入知识库 |

---

## 12. 分批实施路线与评审确认项

### 12.1 分批实施建议

| 批次 | 交付范围 | 验收目标 |
|---|---|---|
| **Batch A：底座与单区域核对闭环（MVP）** | `VisualAnchor` 坐标换算与重绘、`visual.sqlite` + `visual-blobs/`、浮条扩展动作、外发确认闸门、表格/图形/公式/扫描单区域解析与可编辑核对工作台、写入视觉证据与回跳原图 | 跑通 S1–S4 单区域主链路，通过 T01、T03、T04、T06–T11、T14 |
| **Batch B：表格增强与知识库深度联动** | 跨页续表比对合并、点表内单格回跳高亮、一键写入精读卡片与证据矩阵、估读值矩阵硬拦截、`zotero_research_search/read` 读取视觉证据 | 跑通完整综述提数链路，通过 T05、T07、T09、T13 |
| **Batch C：扫描页体验与分页 OCR** | 扫描页自动探针与提示条、本机 OCR 回环适配、分页 OCR 后台任务与原图/OCR 对照视图、接入 P1-05 独立 `ocr` 检索来源 | 跑通老论文全链路，通过 T03、T12 |
| **Batch D：整篇图表目录与图注自动索引** | 附件级 `figure_catalog` 自动提取、阅读器大纲侧边栏新增「图表目录」一键定位与批量待核标记 | 提升长论文图表浏览与综述核查效率 |

### 12.2 评审建议优先确认的三件事

1. **视觉模型与本机 OCR 的首版策略**：首版是否以「宿主 `ctx.llm` 多模态模型（默认 `ask` 每次外发前确认）+ 手工/本地文本兜底」为主，本机 OCR 端点（`localOcrUrl`）作为可选配置同步预留接口？
2. **跨页表格合并的纳入节奏**：是否在 MVP（Batch A）先上线单页多级表头提取与入库，将跨页续表合并放在紧随其后的 Batch B，以控制首版交付周期？
3. **公式渲染方案**：工作台内渲染 LaTeX 公式是直接复用宿主已有的 Markdown/KaTeX 渲染管线（零额外 bundle 增量），还是在客户端独立打包轻量 KaTeX？建议优先复用宿主渲染管线，避免增大 `client/client.js` 体积。
