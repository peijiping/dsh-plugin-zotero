import { useEffect, useRef, useState, type CSSProperties, type ReactElement } from 'react'

import type { ZoteroAnnotation } from '../zotero/types'
import { updateItemTag } from './api'
import { tpl, type Translate } from './locales'
import { refreshTagData, showToast } from './paneStore'
import { SOFT_BUTTON_STYLE } from './styles'

interface Props {
  t: Translate
  annotation: ZoteroAnnotation
  canEdit: boolean
  onChanged(): void
}

/** 单条标注的标签；增删改按名称提交，Host 读取现有全表并保留其他标签。 */
export function AnnotationTags(props: Props): ReactElement {
  return <Tags key={props.annotation.key} {...props} />
}

function Tags({ t, annotation, canEdit, onChanged }: Props): ReactElement {
  const [tags, setTags] = useState(annotation.tags.map(entry => entry.tag))
  const [editing, setEditing] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const inFlight = useRef(false)
  const committedVersion = useRef(annotation.version)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  useEffect(() => {
    if (!inFlight.current && annotation.version >= committedVersion.current) {
      committedVersion.current = annotation.version
      setTags(annotation.tags.map(entry => entry.tag))
    }
  }, [annotation.tags, annotation.version])

  function cancel(): void {
    setEditing(null)
    setAdding(false)
    setError('')
  }

  async function save(operation: 'add' | 'edit' | 'delete', oldTag?: string): Promise<void> {
    if (!canEdit || inFlight.current) return
    const value = draft.trim()
    if (operation !== 'delete' && (value === '' || (operation === 'edit' && value === oldTag))) {
      cancel()
      return
    }
    inFlight.current = true
    setBusy(true)
    setError('')
    try {
      const result = await updateItemTag({ key: annotation.key, operation, oldTag, newTag: value })
      if (result.version !== null) committedVersion.current = result.version
      if (alive.current) {
        setTags(result.tags)
        cancel()
      }
      refreshTagData()
      onChanged()
    } catch (cause) {
      const message = tpl(t('annotation.writeFailed'), { message: cause instanceof Error ? cause.message : String(cause) })
      if (alive.current) setError(message)
      else showToast(message)
    } finally {
      inFlight.current = false
      if (alive.current) setBusy(false)
    }
  }

  function input(oldTag?: string): ReactElement {
    return <input
      autoFocus
      value={draft}
      disabled={busy}
      maxLength={255}
      aria-label={t('itemTag.name')}
      placeholder={t('itemTag.name')}
      style={{ ...nameStyle, border: '1px solid #548dff', borderRadius: 4, background: 'Canvas' }}
      onChange={event => setDraft(event.target.value)}
      onBlur={() => { void save(oldTag === undefined ? 'add' : 'edit', oldTag) }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Enter') {
          event.preventDefault()
          void save(oldTag === undefined ? 'add' : 'edit', oldTag)
        }
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          cancel()
        }
      }}
    />
  }

  return <div style={{ marginTop: 8, paddingTop: 6, borderTop: '1px solid rgba(127,127,127,0.18)' }}>
    <div style={rowStyle}>
      <span style={{ opacity: 0.7 }}>{t('annotation.tags')} · {tags.length}</span>
      {canEdit && <button type="button" disabled={busy} title={t('itemTag.add')} aria-label={t('itemTag.add')}
        onClick={() => { setEditing(null); setAdding(true); setDraft(''); setError('') }}
        style={{ ...buttonStyle, marginLeft: 'auto' }}>＋</button>}
    </div>
    {tags.map(tag => <div key={tag} style={rowStyle}>
      <span aria-hidden="true" style={{ opacity: 0.6 }}>◇</span>
      {editing === tag && canEdit ? input(tag) : canEdit
        ? <button type="button" disabled={busy} title={t('itemTag.edit')}
          onClick={() => { setAdding(false); setEditing(tag); setDraft(tag); setError('') }}
          style={{ ...nameStyle, cursor: 'text', overflowWrap: 'anywhere' }}>{tag}</button>
        : <span style={{ ...nameStyle, overflowWrap: 'anywhere' }}>{tag}</span>}
      {canEdit && <button type="button" disabled={busy} title={t('itemTag.remove')}
        aria-label={`${t('itemTag.remove')}: ${tag}`} style={buttonStyle}
        onMouseDown={event => event.preventDefault()}
        onClick={() => { void save('delete', tag) }}>⊖</button>}
    </div>)}
    {adding && canEdit && <div style={rowStyle}><span aria-hidden="true">◇</span>{input()}</div>}
    {busy && <div role="status" style={{ fontSize: 11, opacity: 0.65 }}>{t('note.saving')}</div>}
    {error !== '' && <div role="alert" style={{ color: '#d29922', overflowWrap: 'anywhere' }}>{error}</div>}
  </div>
}

const rowStyle: CSSProperties = { display: 'flex', alignItems: 'center', gap: 4, minHeight: 25 }
const nameStyle: CSSProperties = {
  flex: 1, minWidth: 0, padding: '3px 6px', font: 'inherit', color: 'inherit',
  background: 'transparent', border: '1px solid transparent', textAlign: 'left',
}
const buttonStyle: CSSProperties = {
  ...SOFT_BUTTON_STYLE, padding: '0 5px', fontSize: 16, lineHeight: 1.3, cursor: 'pointer',
}
