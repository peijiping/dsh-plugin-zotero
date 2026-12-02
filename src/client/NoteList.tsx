/**
 * 右栏：条目详情「笔记」tab 里的笔记列表。
 *
 * 笔记是 Zotero 的子条目（`itemType: "note"`），正文在 `data.note` 字段里，是带排版
 * 标签的 HTML（段落、标题、引用、标注高亮、外链图片）。Host 侧另做了一份清洗版供
 * 只读展示（剥掉 `data-*`、脚本与事件属性）。
 *
 * 交互与 Zotero 对齐：**正文摊开就是编辑器**，不再有「编辑」按钮把 HTML 源码塞进
 * textarea。展开时按需取一次**原始 HTML**（`note-raw`，不清洗、不截断）喂给
 * {@link NoteEditor}，改完自动写回，只有一条状态提示在正文下方。
 *
 * 几条约定：
 * - 编辑取原始 HTML、写回也原样落库，锚点（引文 / 标注反链）不做任何改写；
 * - 所有笔记都可编辑。含锚点的在编辑器下方挂一句提醒，但不禁用；
 * - 保存时机是**失焦立刻写 + 输入停 800ms 写**。失焦必须立刻：点别的条目、
 *   点「加入对话」都会让编辑器卸载，等防抖就来不及了；
 * - 412（Zotero 那边改过）会自动重取版本再写一次本地这份，用户眼前的内容优先；
 * - 删除是硬删（不进 Zotero 回收站），因此必须点两次。
 *
 * 「新建」的入口不在这里——它挂在「笔记」区块标题行的加号上，由 {@link InfoPanel}
 * 渲染，所以开合状态用 `composing` / `onComposingChange` 受控传入。
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'

import { Button } from './ui'

import type { ZoteroNote } from '../zotero/types'
import { ApiFailure, createNote, deleteNote, fetchNoteRaw, updateNote } from './api'
import { ChatIcon } from './actionIcons'
import { ChildKindIcon } from './itemType'
import { useNoteAnnotations } from './NoteAnnotationContext'
import { NoteEditor, type NoteEditorHandle } from './NoteEditor'
import { createNoteAutosave } from './noteAutosave'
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

/** 输入停止多久后自动写回。太短会把每次停顿都变成一次 PATCH。 */
const SAVE_DELAY = 800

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
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved'>('idle')
  const [notice, setNotice] = useState<string | null>(null)
  const timer = useRef<number | null>(null)
  const alive = useRef(true)
  const key = useRef<string | null>(null)
  const version = useRef<number | null>(null)
  const callbacks = useRef({ onCreated, onKey })
  callbacks.current = { onCreated, onKey }
  const saver = useRef<ReturnType<typeof createNoteAutosave> | null>(null)
  if (saver.current === null) saver.current = createNoteAutosave(async (html) => {
    if (key.current === null) {
      const created = await createNote({ parentItem: itemKey, note: html, library })
      key.current = created.key
      version.current = created.version
      if (alive.current) callbacks.current.onKey(created.key)
    } else {
      if (version.current === null) version.current = (await fetchNoteRaw(key.current)).version
      try {
        await updateNote({ key: key.current, version: version.current, note: html })
      } catch (error) {
        if (!(error instanceof ApiFailure) || error.code !== 'zotero_stale') throw error
        version.current = (await fetchNoteRaw(key.current)).version
        await updateNote({ key: key.current, version: version.current, note: html })
      }
      version.current = null
    }
    callbacks.current.onCreated()
  })

  useLayoutEffect(() => {
    alive.current = true
    return () => {
      // 先取正文再拆 DOM；请求期间的最后一次输入也保留在 saver 的快照里。
      void flush()
      alive.current = false
    }
  }, [])

  function capture(): boolean {
    const handle = editor.current
    if (handle === null) return false
    const empty = handle.isEmpty()
    saver.current!.snapshot(empty ? null : handle.getHtml())
    return !empty
  }

  function markDirty(): void {
    capture()
    setStatus('idle')
    setNotice(null)
    if (timer.current !== null) window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => { void flush() }, SAVE_DELAY)
  }

  async function flush(): Promise<boolean> {
    if (timer.current !== null) {
      window.clearTimeout(timer.current)
      timer.current = null
    }
    const hasBody = capture()
    if (alive.current) {
      setStatus(hasBody ? 'saving' : 'idle')
      setNotice(!hasBody && key.current !== null ? t('note.emptyBody') : null)
    }
    try {
      await saver.current!.flush()
      if (alive.current && hasBody) setStatus('saved')
      return hasBody || key.current === null
    } catch (error) {
      const message = tpl(t('note.writeFailed'), { message: errorMessage(error) })
      if (alive.current) {
        setStatus('idle')
        setNotice(message)
      } else {
        showToast(message)
      }
      return false
    }
  }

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
        ref={editor}
        html=""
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
  /** 原始 HTML：只在展开且可写时按需取一次，之后由编辑器持有。 */
  const [raw, setRaw] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved'>('idle')
  const [notice, setNotice] = useState<string | null>(null)
  const [armed, setArmed] = useState(false)
  const [removing, setRemoving] = useState(false)

  const editor = useRef<NoteEditorHandle | null>(null)
  const timer = useRef<number | null>(null)
  const saver = useRef<ReturnType<typeof createNoteAutosave> | null>(null)
  if (saver.current === null) saver.current = createNoteAutosave(async (html) => {
    await write(html)
    onChanged()
  })
  /** 最新版本号：Zotero 的 PATCH 前置条件。props 的更新落后于写请求，本地先追。 */
  const version = useRef(note.version)
  /** 卸载后不再 setState；PATCH 还是继续发完（内容已经取出来了）。 */
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      if (timer.current !== null) window.clearTimeout(timer.current)
    }
  }, [])

  // 受控收起、切换笔记或关闭浮层不一定触发 blur。编辑器解除 ref 时 DOM
  // 尚未移除，先读取并保存最后的正文，再清掉 handle。
  const attachEditor = useCallback((handle: NoteEditorHandle | null) => {
    if (handle === null && editor.current !== null) void flush()
    editor.current = handle
  }, [])

  // 保存成功后 `onChanged()` 会带回新版本，本地版本号只涨不退。
  useEffect(() => {
    if (note.version > version.current) version.current = note.version
  }, [note.version])

  async function load(): Promise<void> {
    setLoading(true)
    setNotice(null)
    try {
      const fresh = await fetchNoteRaw(note.key)
      if (fresh.version > version.current) version.current = fresh.version
      if (alive.current) setRaw(fresh.html)
    } catch (error) {
      if (alive.current) setNotice(tpl(t('note.readFailed'), { message: errorMessage(error) }))
    } finally {
      if (alive.current) setLoading(false)
    }
  }

  function toggle(): void {
    if (!open) {
      onOpenChange(true)
      if (canWrite && raw === null && !loading) void load()
      return
    }
    onOpenChange(false)
  }

  function markDirty(): void {
    const handle = editor.current
    if (handle !== null) saver.current!.snapshot(handle.isEmpty() ? null : handle.getHtml())
    setStatus('idle')
    if (timer.current !== null) window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      timer.current = null
      void flush()
    }, SAVE_DELAY)
  }

  /** 串行写入快照，保存期间继续输入、收起或卸载也能完成最后一份正文。 */
  async function flush(): Promise<void> {
    if (timer.current !== null) {
      window.clearTimeout(timer.current)
      timer.current = null
    }
    const handle = editor.current
    if (handle !== null) {
      if (handle.isEmpty()) {
        saver.current!.snapshot(null)
        if (alive.current) setNotice(t('note.emptyBody'))
        return
      }
      const html = handle.getHtml()
      saver.current!.snapshot(html)
      // 收起再打开时，从最新的本地正文恢复编辑器。
      if (alive.current) setRaw(html)
    }
    if (alive.current) {
      setStatus('saving')
      setNotice(null)
    }
    try {
      await saver.current!.flush()
      if (alive.current) setStatus('saved')
    } catch (error) {
      const message = tpl(t('note.writeFailed'), { message: errorMessage(error) })
      if (alive.current) {
        setStatus('idle')
        setNotice(message)
      } else {
        showToast(message)
      }
    }
  }

  async function write(html: string): Promise<void> {
    try {
      await updateNote({ key: note.key, version: version.current, note: html })
    } catch (error) {
      if (!(error instanceof ApiFailure) || error.code !== 'zotero_stale') throw error
      const fresh = await fetchNoteRaw(note.key)
      version.current = fresh.version
      await updateNote({ key: note.key, version: fresh.version, note: html })
    }
  }

  async function remove(): Promise<void> {
    setArmed(false)
    setRemoving(true)
    setNotice(null)
    try {
      // 删除紧跟在一次自动保存后面时，本地版本号已经落后一轮：412 就重取再删。
      try {
        await deleteNote({ key: note.key, version: version.current })
      } catch (error) {
        if (!(error instanceof ApiFailure) || error.code !== 'zotero_stale') throw error
        const fresh = await fetchNoteRaw(note.key)
        version.current = fresh.version
        await deleteNote({ key: note.key, version: fresh.version })
      }
      showToast(t('note.deleted'))
      onChanged()
    } catch (error) {
      if (alive.current) setNotice(tpl(t('note.writeFailed'), { message: errorMessage(error) }))
    } finally {
      if (alive.current) setRemoving(false)
    }
  }

  const busy = removing || status === 'saving'
  const editable = canWrite && open
  const editorVisible = editable && raw !== null

  return (
    <div style={{ marginBottom: 10, border: '1px solid color-mix(in srgb, CanvasText 14%, transparent)', borderRadius: 7, overflow: 'hidden', background: 'Canvas' }}>
      <div style={noteRowStyle}>
        <button type="button" onClick={toggle} style={noteHeaderStyle} aria-expanded={open} title={note.title}>
          <span style={{ display: 'flex', flexShrink: 0, alignSelf: 'center' }}><ChildKindIcon kind="note" /></span>
          <span style={{ flex: 1, minWidth: 0, textAlign: 'left', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{note.title}</span>
          {note.truncated && <span style={{ opacity: 0.55, flexShrink: 0 }}>{t('detail.noteTruncated')}</span>}
        </button>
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
        {canWrite &&
          (armed ? (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void remove()}
              title={t('note.deleteWarn')}
              style={insertButtonStyle}
            >
              {t('note.confirmDelete')}
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => setArmed(true)}
              title={t('note.deleteWarn')}
              style={insertButtonStyle}
            >
              {t('note.delete')}
            </Button>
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
            // 换条目才重建编辑器：光靠 `open` 切换会让同一份 DOM 留着上一条的内容。
            key={note.key}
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
.dsh-zotero-note a { color: #3b7de0; text-decoration: none; }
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
  // 操作按钮保持原宽度，标题随容器宽度缩放并省略，整行不换行。
  flexWrap: 'nowrap',
  alignItems: 'center',
  gap: 6,
  padding: '4px 2px',
  borderBottom: '1px solid rgba(127,127,127,0.18)',
} as const

const noteHeaderStyle = {
  display: 'flex',
  gap: 6,
  alignItems: 'baseline',
  flex: 1,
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

const insertButtonStyle = {
  flexShrink: 0,
  height: 20,
  padding: '0 6px',
  fontSize: 11,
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
  color: '#3b7de0',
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
