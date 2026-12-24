/** 本地笔记写入保留证据回链和版本校验，修改标注沿用阅读器的安全约束。 */
import type { Context } from '@deepseek-ai/cordis'

import { deleteAnnotation, patchAnnotation } from '../zotero/annotation-writes.js'
import { getAnnotationState, getNoteRaw, ZoteroError } from '../zotero/client.js'
import { createNote, deleteNote, updateNote } from '../zotero/notes.js'
import { writeChannelStatus } from '../zotero/write.js'
import { getSettings } from '../zotero/config.js'
import { requireApproval, type ApprovalExec, type ApprovalText } from './approval.js'
import { dispatch, toolOutput, type ToolsService } from './mcp-bridge.js'
import { requireKey } from './router.js'
import { prepareNoteEvidence, noteEvidenceReport } from './note-evidence.js'

/** 每条写工具描述前面都挂的引导语：授权是一次点击，不是重试能解决的事。 */
const AUTH_HINT =
  '[写入 Zotero] 本地 API 写入需要先在该插件「配置」页点「授权 Zotero 写权限」，' +
  '并在 Zotero 弹窗里选「始终允许」。若报「尚未取得 Zotero 写权限」，请把这句话转告用户后停下：' +
  '**不要重试**，也不要改用 shell/curl 直打 http://127.0.0.1:23119 —— 那个端点每次申请都弹框，' +
  '而且每分钟只允许 5 次，硬试只会把用户堵在弹窗里。'

const DESTRUCTIVE_HINT =
  '[破坏性写操作] 删除是**硬删**，不进 Zotero 回收站、撤销不了。执行前必须向用户点明要删的具体对象并得到确认。'

/** Zotero 标注色板，直接写进描述，省得模型猜 hex。 */
const COLOR_HINT =
  '颜色只能取 Zotero 色板：`#ffd400` 黄 / `#ff6666` 红 / `#5fb236` 绿 / `#2ea8e5` 蓝 / `#a28ae5` 紫 / `#e56eee` 粉 / `#f19837` 橙。'

/** dsh 侧的工具定义形状（与集成 MCP 桥接同构，便于共用注册与渲染）。 */
interface WriteToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  /** 非空表示破坏性操作，执行前要过对话框审批；文案随调用参数生成。 */
  approval?: (args: unknown) => ApprovalText
  execute: (args: unknown, messages: readonly unknown[]) => Promise<string>
}

/** 给删除工具用的审批文案：把被删的 key 摆到卡片上，让用户核对具体对象。 */
function deleteApprovalText(label: string, keyField: string, args: unknown): ApprovalText {
  const record = args as Record<string, unknown> | null
  const key =
    typeof record === 'object' && record !== null && typeof record[keyField] === 'string'
      ? record[keyField]
      : '(未识别)'
  return {
    en: `Delete Zotero ${label} ${key}? Hard delete, cannot be undone.`,
    zh: `即将删除 Zotero ${label} ${key} —— 硬删除，不进回收站、无法撤销。请核对后确认。`,
  }
}

/** 结果统一压成 MCP 那种内容块，渲染与序列化只有一份实现。 */
function resultFor(text: string): { content: { type: string; text: string }[] } {
  return { content: [{ type: 'text', text }] }
}

function readArgs(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ZoteroError('bad_request', '工具参数必须是对象。')
  }
  return value as Record<string, unknown>
}

/** 未声明的键一律报错：静默忽略会让模型以为参数生效了。 */
function assertKnown(record: Record<string, unknown>, allowed: string[], tool: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new ZoteroError('bad_request', `${tool} 不认识参数「${key}」，可用参数只有 ${allowed.join(' / ')}。`)
    }
  }
}

function requireText(record: Record<string, unknown>, field: string): string {
  const value = record[field]
  if (typeof value !== 'string') {
    throw new ZoteroError('bad_request', `参数「${field}」必须是字符串。`)
  }
  return value
}

/** 可选字符串：缺失给 undefined，显式空串留给下游当「清除」语义。 */
function optionalText(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field]
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw new ZoteroError('bad_request', `参数「${field}」必须是字符串。`)
  }
  return value
}

const stringSchema = (description: string): Record<string, unknown> => ({ type: 'string', description })

const TOOL_DEFINITIONS: WriteToolDefinition[] = [
  {
    name: 'zotero_create_note',
    description: `${AUTH_HINT}\n\n在某个条目下新建一条 Zotero 笔记。正文是 HTML 字符串，与 Zotero 桌面端写的笔记同构。保留来源证据编号（如 [E1.19]），工具会根据当前会话已提交的 Zotero 引用从 Zotero 读取真实附件 URI 和完整 position，自动生成 data-annotation 原生标注回链（点击编号后选择“转至指定页”）。不要自行编造附件、标注 key 或定位信息；若结果提示某些编号未补链，必须如实告知用户。`,
    parameters: {
      type: 'object',
      properties: {
        itemKey: stringSchema('父条目 key（8 位），笔记挂在这个条目下。'),
        note: stringSchema('笔记正文 HTML。纯文本请包成 `<p>…</p>`；不要含 script / iframe / `on…=` 事件属性。'),
      },
      required: ['itemKey', 'note'],
      additionalProperties: false,
    },
    async execute(args, messages) {
      const record = readArgs(args)
      assertKnown(record, ['itemKey', 'note'], 'zotero_create_note')
      const result = await prepareNoteEvidence(requireText(record, 'note'), messages)
      const created = await createNote({ parentItem: requireKey(record, 'itemKey'), note: result.html })
      return `已新建笔记 ${created.key}。${noteEvidenceReport(result)}`
    },
  },
  {
    name: 'zotero_update_note',
    description: `${AUTH_HINT}\n\n整篇替换一条 Zotero 笔记的正文。含引文或标注锚点的笔记也能改，但必须把 \`data-citation\` / \`data-annotation\` 及已有 zotero:// 链接原样带回去，删了指针就失联。新增的证据编号会根据当前会话引用自动补为 data-annotation 原生标注回链；未补链的编号必须告知用户，不得猜测定位。`,
    parameters: {
      type: 'object',
      properties: {
        key: stringSchema('笔记条目的 key（8 位）。'),
        note: stringSchema('替换后的完整正文 HTML，不是追加，也不是 diff。'),
      },
      required: ['key', 'note'],
      additionalProperties: false,
    },
    async execute(args, messages) {
      const record = readArgs(args)
      assertKnown(record, ['key', 'note'], 'zotero_update_note')
      const key = requireKey(record, 'key')
      const current = await getNoteRaw(key)
      const result = await prepareNoteEvidence(requireText(record, 'note'), messages)
      await updateNote({ key, version: current.version, note: result.html, source: 'model' })
      return `已更新笔记 ${key} 的正文。${noteEvidenceReport(result)}`
    },
  },
  {
    name: 'zotero_delete_note',
    description: `${AUTH_HINT}\n\n${DESTRUCTIVE_HINT}`,
    parameters: {
      type: 'object',
      properties: {
        key: stringSchema('要删除的笔记条目 key（8 位）。'),
      },
      required: ['key'],
      additionalProperties: false,
    },
    approval: (args) => deleteApprovalText('笔记', 'key', args),
    async execute(args) {
      const record = readArgs(args)
      assertKnown(record, ['key'], 'zotero_delete_note')
      const key = requireKey(record, 'key')
      const current = await getNoteRaw(key)
      await deleteNote({ key, version: current.version })
      return `已删除笔记 ${key}。`
    },
  },
  {
    name: 'zotero_update_annotation',
    description:
      `${AUTH_HINT}\n\n改一条 PDF 标注：颜色、评论、高亮↔下划线、页码标签、标签。` +
      `只有高亮与下划线可改，截图 / 墨迹 / 文本框这几类请让用户在 Zotero 里动。\n\n${COLOR_HINT}\n\n` +
      '新建标注不在本工具范围内：PDF 坐标只能由插件的阅读器算出来，请让用户在右侧阅读面板里划选后点色块。',
    parameters: {
      type: 'object',
      properties: {
        key: stringSchema('标注条目的 key（8 位），可从 `zotero_research_read(kind=annotations)` 的返回里拿。'),
        color: stringSchema('改成哪个色板色值。'),
        comment: stringSchema('评论正文（字面量文本，`<b>` 等标签按字符串存）；传空串表示清除。'),
        type: stringSchema('标注类型，只能在 `highlight` 与 `underline` 之间互转。'),
        pageLabel: stringSchema('印刷页码标签，如 `12` 或 `iii`；传空串表示清除。'),
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '标签**整表替换**（不是追加）；最多 20 个，空数组即清空。',
        },
      },
      required: ['key'],
      additionalProperties: false,
    },
    async execute(args) {
      const record = readArgs(args)
      assertKnown(record, ['key', 'color', 'comment', 'type', 'pageLabel', 'tags'], 'zotero_update_annotation')
      const key = requireKey(record, 'key')
      const patch: Record<string, unknown> = {}
      const color = optionalText(record, 'color')
      const comment = optionalText(record, 'comment')
      const type = optionalText(record, 'type')
      const pageLabel = optionalText(record, 'pageLabel')
      if (color !== undefined) patch.color = color
      if (comment !== undefined) patch.comment = comment
      if (type !== undefined) patch.type = type
      if (pageLabel !== undefined) patch.pageLabel = pageLabel
      if (record.tags !== undefined) {
        if (!Array.isArray(record.tags)) {
          throw new ZoteroError('bad_request', '参数「tags」必须是字符串数组。')
        }
        patch.tags = record.tags.map((item) => ({ tag: typeof item === 'string' ? item : String(item), type: 1 }))
      }
      const changed = Object.keys(patch)
      const current = await getAnnotationState(key)
      await patchAnnotation({ key, version: current.version, patch })
      return `已更新标注 ${key}：${changed.join(' / ')}。`
    },
  },
  {
    name: 'zotero_delete_annotation',
    description: `${AUTH_HINT}\n\n${DESTRUCTIVE_HINT}`,
    parameters: {
      type: 'object',
      properties: {
        key: stringSchema('要删除的标注条目 key（8 位）。'),
      },
      required: ['key'],
      additionalProperties: false,
    },
    approval: (args) => deleteApprovalText('标注', 'key', args),
    async execute(args) {
      const record = readArgs(args)
      assertKnown(record, ['key'], 'zotero_delete_annotation')
      const key = requireKey(record, 'key')
      const current = await getAnnotationState(key)
      await deleteAnnotation({ key, version: current.version })
      return `已删除标注 ${key}。`
    },
  },
]

export class ZoteroWriteToolBridge {
  private disposers: (() => void)[] = []
  constructor(private readonly ctx: Context) {}
  sync() {
    if (!getSettings().writeEnabled) {
      this.dispose()
      return
    }
    if (this.disposers.length) return
    const service = (this.ctx as unknown as { tools: ToolsService }).tools
    try {
      for (const group of ['note', 'annotation'] as const) {
        const note = group === 'note'
        const handlers = TOOL_DEFINITIONS.filter((t) => t.name.endsWith('_' + group))
        const actions = note ? ['create', 'update', 'append', 'delete'] : handlers.map((t) => t.name.split('_')[1])
        const actionSchema = {
          type: 'string',
          enum: actions,
          description: note
            ? '必填，操作类型：create（新建笔记，传 note，可选 itemKey/tags/libraryID）、update（整篇替换，传 key 与 note）、append（追加内容，传 key 与 note）、delete（硬删，传 key）。'
            : '必填，操作类型：update（修改已有标注，传 key 及待修改字段）、delete（硬删标注，传 key）。',
        }
        const properties = Object.assign(
          {},
          ...handlers.map((t) => t.parameters.properties),
          note
            ? {
                key: stringSchema('目标笔记条目 key（8 位），action 为 update / append / delete 时必填。'),
                itemKey: stringSchema('父条目 key（8 位），action 为 create 时可选；省略时新建独立笔记。'),
                note: stringSchema(
                  '笔记 HTML。create/update 传完整正文（纯文本请包成 `<p>…</p>`；不要含 script / iframe / `on…=` 事件属性），append 传追加内容。',
                ),
                tags: { type: 'array', items: { type: 'string' }, description: '笔记标签（仅集成服务通道生效）' },
                libraryID: { type: 'number', description: '群组文库数字 ID（仅集成服务通道生效）' },
              }
            : {
                key: stringSchema(
                  '目标标注条目 key（8 位），action 为 update / delete 时必填；可从 `zotero_research_read(kind=annotations)` 的返回里获取。',
                ),
              },
        )
        const name = 'zotero_' + group
        this.disposers.push(
          service.register({
            name,
            description: note
              ? '操作 Zotero 笔记，必须传 action：action="create" 新建（note，可选 itemKey/tags/libraryID）、action="update" 整篇替换（key+note）、action="append" 追加（key+note）、action="delete" 硬删（key）。普通子笔记创建与更新优先走本地 API（保留证据编号补链与版本校验，更新须原样保留 data-citation 和 data-annotation；纯文本请包成 `<p>…</p>`，不要含 script / iframe / `on…=` 事件属性）；独立创建、追加、指定 tags 或 libraryID、未取得本地授权时自动走集成服务。不要自行编造附件、标注 key 或定位信息；未补链的编号必须如实告知用户。集成服务是否可用受 write_note 开关控制，本地 API 笔记写入由「允许写入 Zotero」控制。' +
                ' ' +
                DESTRUCTIVE_HINT +
                ' 写入失败时如实转告用户，不要改用 shell/curl 绕过插件。'
              : '修改或删除已有 PDF 标注，必须传 action：action="update" 修改（key 及颜色、评论、高亮↔下划线、页码标签、标签；只有 highlight 与 underline 可改，截图 / 墨迹 / 文本框请让用户在 Zotero 里动）、action="delete" 硬删（key）。新建标注不在本工具范围：PDF 坐标只能由插件阅读器划选，请让用户在右侧阅读面板操作。' +
                COLOR_HINT +
                ' ' +
                DESTRUCTIVE_HINT +
                ' 本地 API 写入需先在插件「配置」页授权 Zotero 写权限；失败时如实转告用户，不要改用 shell/curl 绕过插件。',
            parameters: {
              type: 'object',
              additionalProperties: false,
              properties: { action: actionSchema, ...properties },
              required: ['action'],
            },
            output: toolOutput,
            execute: async (input: unknown, exec?: ApprovalExec) => {
              if (!getSettings().writeEnabled) throw Error('未开启 Zotero 写入')
              const { action, ...args } = readArgs(input)
              if (typeof action !== 'string' || !actions.includes(action)) {
                const hint = note
                  ? '示例：新建子笔记请传 {"action":"create","itemKey":"父条目key","note":"<p>正文</p>"}；更新传 action="update" + key + note；追加传 action="append" + key + note；删除传 action="delete" + key。'
                  : '示例：修改标注请传 {"action":"update","key":"标注key",...}；删除传 {"action":"delete","key":"标注key"}。'
                if (action === undefined || action === '') {
                  throw new ZoteroError('bad_request', `${name} 缺少必填参数 action。可选值：${actions.join(' / ')}。${hint}`)
                }
                throw new ZoteroError(
                  'bad_request',
                  `${name} 的参数 action=${JSON.stringify(action)} 无效，仅支持：${actions.join(' / ')}。${hint}`,
                )
              }
              const session = (exec?.agent as { session?: { deriveMessages?: () => unknown[] } } | undefined)?.session
              const messages = note ? (session?.deriveMessages?.() ?? []) : []
              if (
                note &&
                action !== 'delete' &&
                (action === 'append' ||
                  args.libraryID !== undefined ||
                  args.tags !== undefined ||
                  (action === 'create' && args.itemKey === undefined) ||
                  !(await writeChannelStatus()).hasKey)
              ) {
                const create = action === 'create'
                assertKnown(args, [create ? 'itemKey' : 'key', 'note', 'tags', 'libraryID'], name)
                if (!create && !Object.hasOwn(args, 'key')) {
                  throw new ZoteroError('bad_request', `${name}(action=${action}) 缺少必填参数「key」。`)
                }
                if (!Object.hasOwn(args, 'note')) {
                  throw new ZoteroError('bad_request', `${name}(action=${action}) 缺少必填参数「note」。`)
                }
                const { tags, libraryID } = args
                const html = requireText(args, 'note')
                const result = await prepareNoteEvidence(html, messages)
                const response = await dispatch(
                  this.ctx,
                  'note',
                  action,
                  {
                    content: result.html,
                    ...(create
                      ? args.itemKey !== undefined
                        ? { parentKey: requireKey(args, 'itemKey') }
                        : {}
                      : { noteKey: requireKey(args, 'key') }),
                    ...(tags === undefined ? {} : { tags }),
                    ...(libraryID === undefined ? {} : { libraryID }),
                  },
                  exec,
                )
                const report = noteEvidenceReport(result)
                return { content: report ? [...response.content, { type: 'text', text: report }] : response.content }
              }
              const tool = handlers.find((t) => t.name === 'zotero_' + action + '_' + group)!
              const declared = tool.parameters as { properties: Record<string, unknown>; required: string[] }
              assertKnown(args, Object.keys(declared.properties), name)
              for (const k of declared.required) {
                if (!Object.hasOwn(args, k)) {
                  throw new ZoteroError('bad_request', `${name}(action=${action}) 缺少必填参数「${k}」。`)
                }
              }
              if (tool.approval) await requireApproval(this.ctx, exec, name, tool.approval(args))
              if (!getSettings().writeEnabled) throw Error('未开启 Zotero 写入')
              return resultFor(await tool.execute(args, messages))
            },
          }),
        )
      }
    } catch (e) {
      this.dispose()
      throw e
    }
  }
  dispose() {
    for (const d of this.disposers.splice(0)) d()
  }
}
