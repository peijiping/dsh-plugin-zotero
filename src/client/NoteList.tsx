/**
 * 右栏：条目详情「笔记」tab 里的笔记列表。
 *
 * 笔记是 Zotero 的子条目（`itemType: "note"`），正文在 `data.note` 字段里，是带排版
 * 标签的 HTML（段落、标题、引用、标注高亮、外链图片）。Host 侧另做了一份清洗版供
 * 只读展示（剥掉 `data-*`、脚本与事件属性）。
 *
 * 交互与 Zotero 对齐：**正文摊开就是编辑器**，不再有「编辑」按钮把 HTML 源码塞进
 * textarea。展开时读取并同步**原始 HTML**（`note-raw`，不清洗、不截断）喂给
 * {@link NoteEditor}，改完自动写回，只有一条状态提示在正文下方。
 *
 * 几条约定：
 * - 编辑取原始 HTML、写回也原样落库，锚点（引文 / 标注反链）不做任何改写；
 * - 所有笔记都可编辑。含锚点的在编辑器下方挂一句提醒，但不禁用；
 * - 保存时机是**失焦立刻写 + 输入停 800ms 写**。失焦必须立刻：点别的条目、
 *   点「加入对话」都会让编辑器卸载，等防抖就来不及了；
 * - 模型或其他窗口更新后采用远端正文，过期本地草稿只保留、不强制回写；
 * - 删除是硬删（不进 Zotero 回收站），因此必须点两次。
 *
 * 「新建」的入口不在这里——它挂在「笔记」区块标题行的加号上，由 {@link InfoPanel}
 * 渲染，所以开合状态用 `composing` / `onComposingChange` 受控传入。
 */

import { SaveEvidence } from './research/EvidencePanel'
import { UI_COLORS, ACCENT } from './styles'
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'

import { Button } from './ui'

import type { ZoteroNote } from '../zotero/types'
import { ApiFailure, deleteNote, fetchNoteRaw } from './api'
import { ChatIcon } from './actionIcons'
import { ChildKindIcon } from './itemType'
import { useNoteAnnotations } from './NoteAnnotationContext'
import { NoteEditor, type NoteEditorHandle } from './NoteEditor'
import { useNoteEditing, NoteConflictDrafts } from './useNoteEditing'
import { tpl, type Translate } from './locales'
import { showToast } from './paneStore'

interface Props {
  t: Translate
  notes: ZoteroNote[]
  /** 新建的笔记挂在这个条目下。 */
  parentItem: string | null
  /** 允许在「所有笔记」中新建独立笔记，文库固定为当前详情所属文库。 */
  standaloneLibrary?: string
  /** 配置里的「允许写入 Zotero」是否打开；关着时整块保持只读。 */
  canWrite: boolean
  /** 新建框是否打开（入口在区块标题行的加号上，状态由父级持有）。 */
  composing: boolean
  onComposingChange(open: boolean): void
  onInsert(note: ZoteroNote): void
  /** 写成功后重取整份详情：Zotero 是唯一真相，本地不猜结果。 */
  onChanged(): void
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function NoteList({
  t,
  notes,
  parentItem,
  standaloneLibrary,
  canWrite,
  composing,
  onComposingChange,
  onInsert,
  onChanged,
}: Props): ReactElement {
  const [newNoteKey, setNewNoteKey] = useState<string | null>(null)
  const [openNoteKey, setOpenNoteKey] = useState<string | null>(null)
  useEffect(() => { if (!composing) setNewNoteKey(null) }, [composing])
  useEffect(() => { if (composing) setOpenNoteKey(null) }, [composing])
  return (
    <div>
      <style>{NOTE_CSS}</style>

      {canWrite && (parentItem !== null || standaloneLibrary !== undefined) && composing && (
        <NoteComposer key={parentItem ?? standaloneLibrary} t={t} itemKey={parentItem} library={standaloneLibrary} onCancel={() => onComposingChange(false)} onCreated={onChanged} onKey={setNewNoteKey} />
      )}

      {notes.filter((note) => !composing || note.key !== newNoteKey).map((note) => (
        <NoteItem
          key={note.key}
          t={t}
          note={note}
          canWrite={canWrite}
          open={!composing && openNoteKey === note.key}
          onInsert={onInsert}
          onChanged={onChanged}
          onOpenChange={(open) => {
            setOpenNoteKey(open ? note.key : null)
            if (open) onComposingChange(false)
          }}
        />
      ))}
    </div>
  )
}

/** 新笔记首次自动创建，之后一直更新同一条，保持编辑器与光标不变。 */
function NoteComposer({
  t,
  itemKey,
  library,
  onCancel,
  onCreated,
  onKey,
}: {
  t: Translate
  itemKey: string | null
  library?: string
  onCancel(): void
  onCreated(): void
  onKey(key: string): void
}): ReactElement {
  const editor = useRef<NoteEditorHandle | null>(null)
  const { context: annotationContext } = useNoteAnnotations()
  const root = useRef<HTMLDivElement | null>(null)
  const editing = useNoteEditing({key: null, active: true, t, parentItem: itemKey, library, onSaved: onCreated, onKey})
  const {status, notice} = editing
  const flush = editing.flush
  function markDirty(): void {
    const handle = editor.current
    if (handle) editing.snapshot(handle.isEmpty() ? null : handle.getHtml())
  }
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])

  async function finishOnBlur(): Promise<void> {
    if (!await flush() || !alive.current) return
    // 等保存期间若用户又回到编辑器，继续编辑，不打断光标。
    if (root.current?.contains(document.activeElement)) return
    // Reading annotations in the same reader must not dismiss the append target.
    if (annotationContext?.keepComposerOnBlur()) return
    onCancel()
  }

  return (
    <div
      ref={root}
      style={composerStyle}
      onBlur={(event) => {
        // 正文和格式工具条之间切换仍属于同一次编辑。
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
        void finishOnBlur()
      }}
    >
      <NoteEditor
        key={editing.revision}
        ref={editor}
        html={editing.raw ?? ''}
        t={t}
        autoFocus
        minHeight={600}
        placeholder={t('note.bodyPlaceholder')}
        ariaLabel={t('note.new')}
        onDirty={markDirty}
        onCommit={() => void flush()}
      />
      <div style={editorFootStyle}>
        <span style={statusStyle} role="status">
          {status === 'saving' ? t('note.saving') : status === 'saved' ? t('note.savedShort') : t('note.autosaveHint')}
        </span>
        <Button variant="ghost" size="sm" style={{ marginLeft: 'auto' }} onClick={() => { void flush().then((ok) => { if (ok) onCancel() }) }}>
          {t('note.done')}
        </Button>
      </div>
      {notice !== null && <div role="alert" style={noticeStyle}>{notice}</div>}
      <NoteConflictDrafts drafts={editing.drafts} t={t} />
    </div>
  )
}

/** 一条笔记：折叠成一行标题，展开即编辑器（只读模式下降级为 HTML 展示）。 */
function NoteItem({
  t,
  note,
  canWrite,
  open,
  onInsert,
  onChanged,
  onOpenChange,
}: {
  t: Translate
  note: ZoteroNote
  canWrite: boolean
  open: boolean
  onInsert(note: ZoteroNote): void
  onChanged(): void
  onOpenChange(open: boolean): void
}): ReactElement {
  const [armed, setArmed] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [deleteNotice, setDeleteNotice] = useState<string | null>(null)
  const editor = useRef<NoteEditorHandle | null>(null)
  const editing = useNoteEditing({key: note.key, active: open && canWrite, t, onSaved: onChanged})
  const {raw, status} = editing
  const notice = deleteNotice ?? editing.notice
  const loading = open && canWrite && raw === null
  const flush = editing.flush
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const attachEditor = useCallback((handle: NoteEditorHandle | null) => {
    if (handle === null && editor.current !== null) void flush()
    editor.current = handle
  }, [])
  function toggle(): void { onOpenChange(!open) }
  function markDirty(): void {
    const handle = editor.current
    if (handle) editing.snapshot(handle.isEmpty() ? null : handle.getHtml())
  }

  async function remove(): Promise<void> {
    setArmed(false)
    setRemoving(true)
    setDeleteNotice(null)
    try {
      // 删除紧跟在一次自动保存后面时，本地版本号已经落后一轮：412 就重取再删。
      try {
        await deleteNote({ key: note.key, version: editing.current()?.version ?? note.version })
      } catch (error) {
        if (!(error instanceof ApiFailure) || error.code !== 'zotero_stale') throw error
        const fresh = await fetchNoteRaw(note.key)
        await deleteNote({ key: note.key, version: fresh.version })
      }
      showToast(t('note.deleted'))
      onChanged()
    } catch (error) {
      if (alive.current) setDeleteNotice(tpl(t('note.writeFailed'), { message: errorMessage(error) }))
    } finally {
      if (alive.current) setRemoving(false)
    }
  }

  const busy = removing || status === 'saving'
  const editable = canWrite && open
  const editorVisible = editable && raw !== null

  return (
    <div style={{ marginBottom: 10, border: '1px solid color-mix(in srgb, CanvasText 14%, transparent)', borderRadius: 7, overflow: 'hidden', background: UI_COLORS.surface }}>
      <div style={noteRowStyle}>
        <button type="button" onClick={toggle} style={noteHeaderStyle} aria-expanded={open} title={note.title}>
          <span style={{ display: 'flex', flexShrink: 0, alignSelf: 'center' }}><ChildKindIcon kind="note" /></span>
          <span style={{ flex: 1, minWidth: 0, textAlign: 'left', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{note.title}</span>
          {note.truncated && <span style={{ opacity: 0.55, flexShrink: 0 }}>{t('detail.noteTruncated')}</span>}
        </button>
        <SaveEvidence
          source={{ kind: 'note', sourceKey: note.key, version: note.version, paperKey: note.parentItem || undefined }}
          style={insertButtonStyle}
        />
        <Button
          variant="outline"
          size="sm"
          onClick={() => onInsert(note)}
          title={t('action.insertToChat')}
          style={insertButtonStyle}
          icon={<ChatIcon size={12} />}
        >
          {t('action.insertItemShort')}
        </Button>
        {canWrite && (armed ? (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void remove()}
            title={t('note.deleteWarn')}
            style={{ ...insertButtonStyle, marginLeft: 'auto', color: deleteColor }}
          >
            {t('note.confirmDelete')}
          </Button>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() => setArmed(true)}
            title={t('note.deleteWarn')}
            aria-label={t('note.delete')}
            style={{ ...deleteButtonStyle, opacity: busy ? 0.45 : 1, cursor: busy ? 'default' : 'pointer' }}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 6h18M9 6V3h6v3M5 6l1 14a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1l1-14M10 10v7M14 10v7" />
            </svg>
          </button>
        ))}
      </div>

      {!open && (
        <button type="button" onClick={toggle} style={{ display: 'block', width: '100%', border: 0, borderTop: '1px solid color-mix(in srgb, CanvasText 8%, transparent)', padding: '8px 10px', background: 'transparent', color: 'inherit', textAlign: 'left', cursor: 'pointer' }} aria-label={note.title}>
          <span style={{ display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden', lineHeight: 1.6, overflowWrap: 'anywhere' }}>{notePreview(note.html)}</span>
          {note.dateModified && <time dateTime={note.dateModified} style={{ display: 'block', textAlign: 'right', opacity: 0.55, marginTop: 4, fontSize: 12 }}>{new Date(note.dateModified).toLocaleString()}</time>}
        </button>
      )}

      {open && loading && <div style={hintStyle}>{t('note.loading')}</div>}

      {/* 不可写、或可写但没取到原始正文（加载失败）时，退回只读展示。清洗版 HTML
          已经把 data-* 剥掉了，只能看不能回写，所以只在编辑不可用时用。 */}
      {open && !loading && raw === null && (
        <div
          className="dsh-zotero-note"
          dangerouslySetInnerHTML={{ __html: note.html }}
          style={noteBodyStyle}
        />
      )}

      {editorVisible && (
        <>
          <NoteEditor
            // 切换笔记或采用远端修订时重建，确保 DOM 与编辑基线一致。
            key={`${note.key}:${editing.revision}`}
            ref={attachEditor}
            html={raw ?? ''}
            t={t}
            minHeight={600}
            placeholder={t('note.bodyPlaceholder')}
            ariaLabel={note.title}
            onDirty={markDirty}
            // 失焦立刻写：点别处、点「加入对话」、切换条目都是这条路径。
            onCommit={() => void flush()}
          />
        </>
      )}

      {notice !== null && (
        <div role="alert" style={noticeStyle}>
          {notice}
        </div>
      )}
      <NoteConflictDrafts drafts={editing.drafts} t={t} />
      {open && (
        <div style={{ ...editorFootStyle, flexWrap: 'nowrap', padding: '0 8px 10px' }}>
          {editorVisible && (
            <>
              <span style={{ ...statusStyle, whiteSpace: 'nowrap' }}>
                {status === 'saving' ? t('note.saving') : status === 'saved' ? t('note.savedShort') : t('note.autosaveHint')}
              </span>
              {note.anchored && (
                <span style={{ ...anchorHintStyle, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }} title={t('note.anchorWarn')}>
                  {t('note.anchorWarn')}
                </span>
              )}
            </>
          )}
          <button type="button" style={collapseLinkStyle} onClick={() => onOpenChange(false)} aria-expanded={open}>
            {t('note.collapse')}
          </button>
        </div>
      )}
    </div>
  )
}

/** 预览与搜索共用纯文本，解析实体且不让正文中的链接截走卡片点击。 */
export function notePreview(html: string): string {
  const body = new DOMParser().parseFromString(html, 'text/html').body
  for (const element of body.querySelectorAll('p, div, h1, h2, h3, h4, li, br')) element.append(' ')
  return (body.textContent ?? '').replace(/\s+/gu, ' ').trim()
}

/**
 * 笔记正文里的样式。
 *
 * 笔记 HTML 由 Zotero 生成，段落/标题/引用/高亮都是语义标签，这里补一套贴合右栏
 * 密度的排版。编辑器（`.dsh-zpn-body`）复用同一份 class，所以**在插件里看到的排版
 * 就是写回 Zotero 后的排版**。
 *
 * 独立笔记（条目本身就是 note）在详情「全文」处渲染，那里也引这份样式，因此导出。
 */
export const NOTE_CSS = `
.dsh-zotero-note p { margin: 0 0 6px; }
.dsh-zotero-note p:last-child { margin-bottom: 0; }
.dsh-zotero-note h1 { margin: 10px 0 6px; line-height: 1.45; }
.dsh-zotero-note h2 { margin: 9px 0 5px; line-height: 1.45; }
.dsh-zotero-note h3 { margin: 8px 0 4px; line-height: 1.45; }
.dsh-zotero-note h4 { margin: 6px 0 4px; line-height: 1.45; }
.dsh-zotero-note h1:first-child, .dsh-zotero-note h2:first-child { margin-top: 0; }
.dsh-zotero-note ul, .dsh-zotero-note ol { margin: 4px 0 6px; padding-left: 20px; }
.dsh-zotero-note li { margin: 2px 0; }
.dsh-zotero-note blockquote {
  margin: 6px 0;
  padding-left: 8px;
  border-left: 3px solid rgba(127,127,127,0.3);
  opacity: 0.85;
}
.dsh-zotero-note .highlight {
  background: rgba(255, 213, 79, 0.28);
  border-radius: 2px;
}
.dsh-zotero-note .citation { opacity: 0.75; font-style: italic; }
.dsh-zotero-note a { color: ${ACCENT}; text-decoration: none; }
.dsh-zotero-note a:hover { text-decoration: underline; }
.dsh-zotero-note img { max-width: 100%; height: auto; border-radius: 4px; }
.dsh-zotero-note figure { margin: 6px 0; }
.dsh-zotero-note table { border-collapse: collapse; max-width: 100%; }
.dsh-zotero-note td, .dsh-zotero-note th { border: 1px solid rgba(127,127,127,0.25); padding: 3px 6px; }
.dsh-zotero-note hr { border: none; border-top: 1px solid rgba(127,127,127,0.25); margin: 8px 0; }
.dsh-zotero-note pre {
  margin: 6px 0;
  padding: 6px 8px;
  border-radius: 4px;
  background: rgba(127,127,127,0.1);
  overflow-x: auto;
  font-size: 12px;
}
.dsh-zotero-note code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
`

const noteRowStyle = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 6,
  padding: '6px 8px',
  borderBottom: '1px solid rgba(127,127,127,0.18)',
} as const

const noteHeaderStyle = {
  display: 'flex',
  gap: 6,
  alignItems: 'baseline',
  flex: '0 0 100%',
  minWidth: 0,
  overflow: 'hidden',
  whiteSpace: 'nowrap',
  padding: 0,
  fontSize: 12.5,
  lineHeight: 1.6,
  background: 'transparent',
  border: 'none',
  color: 'inherit',
  cursor: 'pointer',
} as const

const deleteColor = 'light-dark(#c53737, #ff8585)'
const deleteButtonStyle = {
  display: 'grid',
  placeItems: 'center',
  marginLeft: 'auto',
  width: 26,
  height: 24,
  padding: 0,
  background: 'transparent',
  border: 0,
  color: deleteColor,
} as const

const insertButtonStyle = {
  flexShrink: 0,
  height: 24,
  padding: '0 6px',
  fontSize: 12,
  lineHeight: 1.2,
  whiteSpace: 'nowrap',
} as const

/** 不可写时的只读正文（清洗版 HTML）。 */
const noteBodyStyle = {
  marginTop: 6,
  padding: '6px 8px',
  border: '1px solid rgba(127,127,127,0.25)',
  borderRadius: 6,
  fontSize: 12.5,
  lineHeight: 1.75,
  opacity: 0.9,
  overflowWrap: 'break-word',
} as const

const composerStyle = {
  marginBottom: 10,
} as const

const editorFootStyle = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  marginTop: 4,
} as const

const collapseLinkStyle = {
  marginLeft: 'auto',
  flexShrink: 0,
  padding: 0,
  border: 'none',
  background: 'transparent',
  color: ACCENT,
  fontSize: 11,
  lineHeight: 1.5,
  textDecoration: 'underline',
  whiteSpace: 'nowrap',
  cursor: 'pointer',
} as const

/** 保存状态：固定在左侧，别被锚点提示挤动，否则「保存中」一闪就换位置。 */
const statusStyle = {
  flexShrink: 0,
  fontSize: 11,
  opacity: 0.6,
} as const

/** 锚点提示：只是「这几块别指望能改」，别做成错误色。 */
const anchorHintStyle = {
  flex: 1,
  minWidth: 0,
  fontSize: 10.5,
  lineHeight: 1.5,
  color: '#d29922',
  textAlign: 'right',
} as const

const hintStyle = {
  marginTop: 6,
  fontSize: 11.5,
  opacity: 0.6,
} as const

const noticeStyle = {
  marginTop: 6,
  padding: '6px 8px',
  borderRadius: 6,
  fontSize: 12,
  lineHeight: 1.6,
  color: '#d29922',
  background: 'rgba(210,153,34,0.1)',
  overflowWrap: 'break-word',
} as const
