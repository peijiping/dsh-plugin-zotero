import { useEffect, useState, type ReactElement } from 'react'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives'

import type { ZoteroFulltext, ZoteroItemDetail, ZoteroItemSummary } from '../zotero/types'
import { fetchFulltext, fetchItem } from './api'
import { makeEvidence } from './evidence'
import { libraryOfItem, rememberItemLibrary } from './library'
import { tpl, type Translate } from './locales'
import { attachmentFulltextReference, type ReferenceInsert } from './reference'
import { estimateTokens } from './tokens'
import { Button } from './ui'
import { itemRefFor } from './useInsertion'
import { showToast } from './paneStore'

interface Row {
  item: ZoteroItemSummary
  detail?: ZoteroItemDetail
  error?: string
  choice: string
  fulltext?: ZoteroFulltext | null
  fulltextError?: string
}

const INFO = '@info'
const EXCLUDE = '@exclude'

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function ListFulltextDialog({ t, items, onClose, onInsert }: {
  t: Translate
  items: readonly ZoteroItemSummary[]
  onClose(): void
  onInsert(references: readonly ReferenceInsert[]): number
}): ReactElement {
  const [rows, setRows] = useState<Row[]>(() => items.map((item) => ({ item, choice: '' })))
  const [retry, setRetry] = useState(0)
  const [partial, setPartial] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    const pending = items.filter((item) => rows.some((row) => row.item.key === item.key && !row.detail && !row.error))
    void (async () => {
      for (let i = 0; i < pending.length && !controller.signal.aborted; i += 4) {
        await Promise.all(pending.slice(i, i + 4).map(async (item) => {
          try {
            const detail = await fetchItem(item.key, 'apa', controller.signal)
            if (controller.signal.aborted) return
            for (const attachment of detail.attachments) rememberItemLibrary(attachment.key, libraryOfItem(item.key))
            setRows((current) => current.map((row) => row.item.key !== item.key ? row : {
              ...row, detail,
              choice: row.choice || (item.itemType === 'note' ? INFO : detail.attachments[0]?.key ?? INFO),
            }))
          } catch (error) {
            if (!controller.signal.aborted) setRows((current) => current.map((row) => row.item.key === item.key ? { ...row, choice: row.choice || INFO, error: message(error) } : row))
          }
        }))
      }
    })()
    return () => controller.abort()
    // A retry re-runs the queue only for rows whose error was cleared.
  }, [items, retry])

  function update(key: string, changes: Partial<Row>): void {
    setRows((current) => current.map((row) => row.item.key === key ? { ...row, ...changes } : row))
  }

  const included = rows.filter((row) => row.choice !== EXCLUDE)
  const ready = included.length > 0 && included.every((row) => row.choice === INFO
    || (row.choice !== '' && row.fulltext?.revision !== undefined && !row.fulltextError))
  const tokenCount = included.reduce((sum, row) => sum + (row.choice !== INFO && row.fulltext ? estimateTokens(row.fulltext.content) : 0), 0)

  function confirm(): void {
    if (!ready) return
    const references = included.map((row) => {
      if (row.choice === INFO) return itemRefFor(t, row.item)
      const fulltext = row.fulltext!
      const attachment = row.detail!.attachments.find((entry) => entry.key === row.choice)!
      const name = (entry: typeof attachment): string => [entry.title, entry.filename && entry.filename !== entry.title ? entry.filename : ''].filter(Boolean).join(' · ') || entry.key
      const baseName = name(attachment)
      const attachmentTitle = row.detail!.attachments.filter((entry) => name(entry) === baseName).length > 1
        ? `${baseName} · ${attachment.key}` : baseName
      return attachmentFulltextReference({
        key: row.item.key,
        title: row.item.title,
        attachmentKey: attachment.key,
        attachmentTitle,
        library: libraryOfItem(row.item.key),
        revision: fulltext.revision!,
        range: 'all',
        evidence: makeEvidence(row.item.key, { attachmentKey: attachment.key, library: libraryOfItem(row.item.key) }),
      }, tpl(t('cmp.fulltext.chipLabel'), { value: `${attachmentTitle} · ${row.item.title}` }))
    })
    const count = onInsert(references)
    if (count === references.length) {
      showToast(tpl(t('toast.insertedItems'), { n: count }))
      onClose()
      return
    }
    if (count > 0) {
      const inserted = new Set(included.slice(0, count).map((row) => row.item.key))
      setRows((current) => current.filter((row) => !inserted.has(row.item.key)))
    }
    setPartial(tpl(t('listInsert.partial'), { n: count, remaining: references.length - count }))
  }

  return (
    <Modal open title={t('listInsert.title')} closeLabel={t('action.close')} onClose={onClose}
      className="dsh-zp-list-fulltext-modal"
      footer={<div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ flex: 1 }}>{tpl(t('listInsert.selected'), { n: included.length })} · {ready ? tpl(t('listInsert.bodyEstimate'), { n: tokenCount.toLocaleString() }) : t('review.unavailable')}</span>
        <Button type="button" size="sm" onClick={onClose}>{t('collection.cancel')}</Button>
        <Button type="button" variant="primary" size="sm" disabled={!ready} onClick={confirm}>{t('fulltext.confirm')}</Button>
      </div>}>
      <p>{t('listInsert.hint')}</p>
      <p>{t('listInsert.previewHint')}</p>
      {partial && <p role="alert">{partial}</p>}
      <ol style={{ maxHeight: '60vh', overflow: 'auto', paddingLeft: 24 }}>
        {rows.map((row) => <ListRow key={row.item.key} t={t} row={row} update={(changes) => update(row.item.key, changes)} retryDetail={() => {
          update(row.item.key, { error: undefined }); setRetry((value) => value + 1)
        }} />)}
      </ol>
    </Modal>
  )
}

function ListRow({ t, row, update, retryDetail }: {
  t: Translate
  row: Row
  update(changes: Partial<Row>): void
  retryDetail(): void
}): ReactElement {
  useEffect(() => {
    if (!row.detail || !row.choice || row.choice === INFO || row.choice === EXCLUDE || row.fulltext !== undefined || row.fulltextError) return
    const controller = new AbortController()
    fetchFulltext(row.choice, controller.signal).then((fulltext) => {
      if (!controller.signal.aborted) update({ fulltext, fulltextError: fulltext && !fulltext.revision ? t('review.hostOutdated') : undefined })
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) update({ fulltextError: message(error) })
    })
    return () => controller.abort()
  }, [row.detail, row.choice, row.fulltext, row.fulltextError])

  const detail = row.detail
  return <li style={{ padding: '8px 0', borderBottom: '1px solid rgba(127,127,127,.25)' }}>
    <strong style={{ overflowWrap: 'anywhere' }}>{row.item.title}</strong>
    {(detail || row.error) && <div style={{ margin: '10px 0' }}>
      <select aria-label={`${row.item.title} · ${t('review.attachment')}`} value={row.choice}
        className="dsh-zp-list-fulltext-select" onChange={(event) => update({ choice: event.target.value, fulltext: undefined, fulltextError: undefined })}>
        {detail?.attachments.map((attachment) => <option key={attachment.key} value={attachment.key}>
          {[attachment.title, attachment.filename && attachment.filename !== attachment.title ? attachment.filename : '', attachment.contentType, attachment.size ? `${Math.round(attachment.size / 1024)} KB` : '', attachment.key].filter(Boolean).join(' · ')}
        </option>)}
        <option value={INFO}>{t(row.item.itemType === 'note' ? 'listInsert.note' : 'listInsert.info')}</option>
        <option value={EXCLUDE}>{t('listInsert.remove')}</option>
      </select>
    </div>}
    {!detail && !row.error && <div role="status">{t('status.loading')}</div>}
    {row.error && <div role="alert">{tpl(t('listInsert.loadFailed'), { message: row.error })} <Button type="button" size="sm" onClick={retryDetail}>{t('action.retry')}</Button></div>}
    {row.choice && row.choice !== INFO && row.choice !== EXCLUDE && <div role="status">
      {row.fulltextError ? <>{tpl(t('listInsert.loadFailed'), { message: row.fulltextError })} <Button type="button" size="sm" onClick={() => update({ fulltextError: undefined })}>{t('action.retry')}</Button></>
        : row.fulltext === undefined ? t('status.loading')
          : row.fulltext === null ? t('listInsert.unavailable')
            : <>
              {tpl(t('listInsert.index'), { n: row.fulltext.content.length.toLocaleString() })} · {tpl(t('fulltext.tokens'), { n: estimateTokens(row.fulltext.content).toLocaleString() })}
              {row.fulltext.truncated && <div>{tpl(t('fulltext.indexTruncated'), { shown: row.fulltext.content.length.toLocaleString(), total: (row.fulltext.totalChars ?? row.fulltext.content.length).toLocaleString() })}</div>}
              <details><summary>{t('fulltext.preview')}</summary><pre style={{ maxHeight: 120, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{row.fulltext.content}</pre></details>
            </>}
    </div>}
  </li>
}
