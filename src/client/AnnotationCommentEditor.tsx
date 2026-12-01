import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'

import type { ZoteroAnnotation } from '../zotero/types'
import { commentForEditor } from './annotationComment'
import { patchAnnotation } from './api'
import { tpl, type Translate } from './locales'
import { createAnnotationCommentAutosave } from './annotationCommentAutosave'
import { showToast } from './paneStore'

interface Props {
  t: Translate
  annotation: ZoteroAnnotation
  onChanged(): void
}

/** 切换标注时保留旧编辑器的保存队列，草稿不会写到新标注上。 */
export function AnnotationCommentEditor(props: Props): ReactElement {
  return <CommentEditor key={props.annotation.key} {...props} />
}

function CommentEditor({ t, annotation, onChanged }: Props): ReactElement {
  const initial = commentForEditor(annotation.comment)
  const [draft, setDraft] = useState(initial)
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved'>('idle')
  const [notice, setNotice] = useState<string | null>(null)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const saved = useRef(initial)
  const dirty = useRef(false)
  const version = useRef(annotation.version)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const composing = useRef(false)
  const alive = useRef(true)
  const callbacks = useRef({ t, onChanged })
  callbacks.current = { t, onChanged }
  const saver = useRef<ReturnType<typeof createAnnotationCommentAutosave> | null>(null)
  if (saver.current === null) saver.current = createAnnotationCommentAutosave(initial, async (comment) => {
    if (comment === saved.current) return
    const result = await patchAnnotation({ key: annotation.key, version: version.current, patch: { comment } })
    if (result.version !== null) version.current = result.version
    saved.current = comment
    callbacks.current.onChanged()
  })

  useLayoutEffect(() => {
    const element = textarea.current
    if (!element) return
    const fitHeight = (): void => {
      // 20px 行高，另加上下内边距 12px 和边框 2px；先收起才能随删字缩小。
      element.style.height = '34px'
      element.style.height = `${Math.min(element.scrollHeight + 2, 94)}px`
    }
    fitHeight()
    let width = element.clientWidth
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === width) return
      width = element.clientWidth
      fitHeight()
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [draft])

  useEffect(() => {
    if (annotation.version < version.current) return
    version.current = annotation.version
    if (!dirty.current) {
      saved.current = commentForEditor(annotation.comment)
      saver.current!.sync(saved.current)
      setDraft(saved.current)
    }
  }, [annotation.version, annotation.comment])

  function clearTimer(): void {
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = null
  }

  async function flush(): Promise<void> {
    clearTimer()
    if (!dirty.current) return
    if (alive.current) setStatus('saving')
    try {
      await saver.current!.flush()
      dirty.current = false
      if (alive.current) {
        setNotice(null)
        setStatus('saved')
      }
    } catch (error) {
      const message = tpl(callbacks.current.t('annotation.writeFailed'), {
        message: error instanceof Error ? error.message : String(error),
      })
      if (alive.current) {
        setStatus('idle')
        setNotice(message)
      } else showToast(message)
    }
  }

  useLayoutEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      void flush()
    }
  }, [])

  function schedule(): void {
    clearTimer()
    timer.current = setTimeout(() => { void flush() }, 450)
  }

  return (
    <div style={{ marginTop: 6 }}>
      <textarea
        ref={textarea}
        value={draft}
        rows={1}
        placeholder={t('annotation.commentPlaceholder')}
        aria-label={t('annotation.comment')}
        onChange={(event) => {
          const value = event.target.value
          setDraft(value)
          dirty.current = true
          saver.current!.snapshot(value)
          setNotice(null)
          setStatus('idle')
          if (!composing.current) schedule()
        }}
        onCompositionStart={() => { composing.current = true; clearTimer() }}
        onCompositionEnd={() => { composing.current = false; if (dirty.current) schedule() }}
        onBlur={() => { void flush() }}
        style={{
          display: 'block', width: '100%', height: 34, minHeight: 34, maxHeight: 94,
          boxSizing: 'border-box', padding: '6px 8px', overflowY: 'auto',
          fontSize: 12.5, lineHeight: '20px', borderRadius: 6,
          border: '1px solid rgba(127,127,127,0.35)', background: 'Canvas',
          color: 'inherit', fontFamily: 'inherit', resize: 'none',
        }}
      />
      <div role="status" style={{ fontSize: 10.5, opacity: 0.65 }}>
        {t(status === 'saving' ? 'note.saving' : status === 'saved' ? 'note.savedShort' : 'note.autosaveHint')}
      </div>
      <div style={{ fontSize: 10.5, opacity: 0.6 }}>{t('annotation.commentHint')}</div>
      {notice !== null && <div role="alert" style={{ color: '#d29922', overflowWrap: 'break-word' }}>{notice}</div>}
    </div>
  )
}
