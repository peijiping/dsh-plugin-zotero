import { useState } from 'react'
import { researchWork } from '../api'
import { states, type ReviewState } from '../../research/work'
import { normalizeIndexedText } from '../../zotero/indexedText'

type Part = {
  id: string
  title?: string
  name?: string
  rev: number
  url: string
  quote?: string
  tags?: string[]
  status?: ReviewState
  comment?: string
  personalJudgment?: string
  record?: { summary: string; note: string; rev: number }
  stale?: string
  items?: {
    paper: { title: string }
    subject: string
    cells: {
      field: string
      value: string
      reason?: string
      warning?: string
      state: ReviewState
      url: string
    }[]
  }[]
}
type Chunk = {
  reference: string
  library: string
  items: Part[]
  next: { index: number; offset: number } | null
}
export function historyKnowledge(body: string): Chunk | undefined {
  if (!body.startsWith('【Zotero 知识库｜')) return
  try {
    const data = JSON.parse(body.slice(body.lastIndexOf('\n') + 1)) as Chunk
    if (
      typeof data.reference === 'string' &&
      Array.isArray(data.items) &&
      data.items.every(
        (x) =>
          typeof x.url === 'string' &&
          (!x.items || (Array.isArray(x.items) && x.items.every((r) => r.paper && Array.isArray(r.cells)))),
      )
    )
      return data
  } catch {
    /* Older or truncated messages remain visible as plain text. */
  }
}
function safeLink(url: string) {
  return typeof url === 'string' && url.startsWith('https://zotero.local/research?') ? url : undefined
}
export function KnowledgeHistory({ chunk }: { chunk: Chunk }) {
  const [list, set] = useState(chunk)
  const [busy, lock] = useState(false)
  const [error, tell] = useState('')
  async function more() {
    lock(true)
    try {
      const next = await researchWork<Chunk>(list.library, {
        action: 'reference-get',
        reference: list.reference,
        ...list.next,
      })
      set({ ...next, items: [...list.items, ...next.items] })
    } catch (e) {
      tell(String(e))
    } finally {
      lock(false)
    }
  }
  return (
    <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
      {list.items.map((v, i) => (
        <section key={i} style={{ padding: '8px 0', borderBottom: '1px solid #8292ac55' }}>
          <strong>
            {String(v.title ?? v.name)} · v{Number(v.record?.rev ?? v.rev)}
          </strong>
          <div>
            <a href={safeLink(v.url)}>{v.record ? '查看比较记录' : '打开最新版'}</a>
          </div>
          {v.record ? (
            <div>
              {String(v.record.summary)}
              {v.record.note && '\n' + String(v.record.note)}
              {v.stale && '\n' + String(v.stale)}
            </div>
          ) : v.items ? (
            v.items.map((r, j) => (
              <div key={j} style={{ marginTop: 6 }}>
                <b>
                  {String(r.paper.title)} · {String(r.subject)}
                </b>
                {r.cells.map((c, k) => (
                  <div key={k}>
                    <a href={safeLink(c.url)}>{String(c.field)}</a> · {String(states[c.state] ?? '')}　
                    {String(c.value || c.reason || '')} {String(c.warning ?? '')}
                  </div>
                ))}
              </div>
            ))
          ) : (
            <>
              <small>
                {Array.isArray(v.tags) && v.tags.join(' · ')} {v.status && String(states[v.status] ?? '')}
              </small>
              <div>{normalizeIndexedText(String(v.quote ?? ''))}</div>
              {v.comment && <div>个人评论　{String(v.comment)}</div>}
              {v.personalJudgment && <div>个人判断　{String(v.personalJudgment)}</div>}
            </>
          )}
        </section>
      ))}
      {list.next && (
        <button type="button" disabled={busy} onClick={() => void more()}>
          继续查看引用时的版本
        </button>
      )}
      {error && <div role="alert">{error}</div>}
    </div>
  )
}
