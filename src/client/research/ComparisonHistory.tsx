import { RecordEvidence } from './EvidencePanel'
import { AddChat, asRef } from './KnowledgeChat'
import { useEffect, useRef, useState } from 'react'
import {
  describe,
  modes,
  signed,
  type Assessment,
  type Comparison,
  type MatrixReport,
  type MatrixWork,
} from '../../research/matrix'
import { proofsOf, quotesOf, states } from '../../research/work'
import { researchWork } from '../api'
import { normalizeIndexedText } from '../../zotero/indexedText'
import { locate, message, type Model } from './workActions'
import { ModelPicker } from './WorkPlan'
import { useWorkspace } from './Workspace'
import { backupJson, csv, download, workbook } from './workExport'

type Snapshot = { work: MatrixWork; record: Comparison }
const snapshot = (w: MatrixWork, id: string) =>
  researchWork<Snapshot>(w.library, { action: 'comparison-open', id: w.id, record: id })
export function ComparisonPreview({
  w,
  results,
  saved,
}: {
  w: MatrixWork
  results: Assessment[]
  saved(id: string): void
}) {
  const [ids, select] = useState(results.filter((r) => r.state === 'ok').map((r) => r.id))
  const [busy, lock] = useState(false)
  const [error, fail] = useState('')
  const [note, edit] = useState('')
  const [model, choose] = useState<Model>()
  const [draft, write] = useState('')
  const [adopted, mark] = useState(false)
  const included = results.filter((v) => ids.includes(v.id))
  const rows = included.map((v) => v.id)
  const source = new Map(w.rows.map((r) => [r.id, r]))
  async function submit(ai: boolean) {
    lock(true)
    fail('')
    try {
      const r = await researchWork<Comparison>(w.library, {
        action: ai ? 'comparison-preview' : 'comparison-save',
        id: w.id,
        rev: w.rev,
        rows,
        note,
      })
      if (!ai) return saved(r.id)
      const data = rows.map((id, i) => {
        const row = source.get(id)!
        return {
          id: i + 1,
          condition: row.subject,
          paper: row.paper.title,
          facts: row.cells.map((c, j) => ({ field: w.fields[j], value: c.value, quote: quotesOf(c) })),
        }
      })
      const text = await researchWork<string>(w.library, {
        action: 'compare',
        ...model,
        data: JSON.stringify({ question: w.name, rule: w.rule, data }),
      })
      const refs = [...text.matchAll(/\[(\d+)\]/g)]
      if (!refs.length || refs.some((m) => !data[Number(m[1]) - 1]))
        throw Error('AI 未提供有效行号，请重新生成或手动填写判断')
      write(text)
    } catch (e) {
      fail(message(e))
    } finally {
      lock(false)
    }
  }
  return (
    <fieldset className="zw-editor" disabled={busy}>
      <h3>选择本次纳入范围</h3>
      <small>
        默认按全表选择。这里的勾选独立于显示筛选，改动会清空 AI 草稿。本页只把已核实的结果并排整理成快照，不会自动判定异同或给出结论。
      </small>
      <div className="zm-pick">
        {results.map((v, i) => (
          <label key={v.id}>
            <input
              type="checkbox"
              checked={ids.includes(v.id)}
              disabled={adopted || v.state !== 'ok'}
              onChange={(e) => {
                select(e.target.checked ? [...ids, v.id] : ids.filter((id) => id !== v.id))
                write('')
              }}
            />{' '}
            {w.rows[i].paper.title} · {w.rows[i].subject} ·{' '}
            {v.delta === undefined ? v.reason : signed(v.delta) + ' 个百分点'}
          </label>
        ))}
      </div>
      <b>
        纳入 {new Set(included.map((v) => v.study)).size} 项研究 · {ids.length} 行 · 未纳入{' '}
        {results.length - ids.length} 行
      </b>
      <pre>{describe(w, results, rows)}</pre>
      <details>
        <summary>AI 辅助起草（可选）</summary>
        <p>
          只发送研究问题、规则和勾选行的题名、条件、已核值与摘录。草稿仅供参考、不会自动入库，请逐条核对引用；采用后写入「我的判断」。
        </p>
        <div className="zw-bar">
          <ModelPicker value={model} onChange={choose} />
          <button disabled={!model || !rows.length} onClick={() => void submit(true)}>
            发送并生成草稿
          </button>
        </div>
        {draft && (
          <>
            <pre>{draft}</pre>
            <button
              onClick={() => {
                edit((note + '\n' + draft).trim())
                mark(true)
                write('')
              }}
            >
              采用至我的判断
            </button>
          </>
        )}
      </details>
      {adopted && (
        <p>
          已采用 AI 草稿，引用行序已固定。
          <button
            onClick={() => {
              mark(false)
              edit('')
            }}
          >
            清空判断并重新选择
          </button>
        </p>
      )}
      <label>
        我的判断（选填）
        <textarea rows={3} maxLength={8000} value={note} onChange={(e) => edit(e.target.value)} />
      </label>
      {error && <p role="alert">{error}</p>}
      <button
        className="primary"
        disabled={!rows.length || note.length > 8000}
        onClick={() => void submit(false)}
      >
        {busy ? '处理中…' : '保存比较记录'}
      </button>
    </fieldset>
  )
}

export function ComparisonHistory({
  target,
  w,
  records,
  record,
  choose,
}: {
  w: MatrixWork
  target?: {row?: string; field?: string}
  records: Comparison[]
  record?: string
  choose: (id?: string) => void
}) {
  const ctx = useWorkspace()
  const [data, set] = useState<Snapshot>()
  const [error, fail] = useState('')
  useEffect(() => {
    let live = true
    set(undefined)
    fail('')
    if (record)
      snapshot(w, record).then(
        (v) => {
          if (live) set(v)
        },
        (e) => {
          if (live) fail(message(e))
        },
      )
    return () => {
      live = false
    }
  }, [record, w])
  const focused = useRef<HTMLElement>(null)
  useEffect(() => {
    if (data) focused.current?.scrollIntoView({block: 'nearest'})
  }, [data])
  if (!record)
    return (
      <>
        {!records.length && <p>尚未保存比较记录。记录会固化当时已核实的结果与出处，不做自动推断。</p>}
        {records.map((r) => (
          <section key={r.id}>
            <div className="zw-bar">
              <b>
                {new Date(r.created).toLocaleString()} · {r.rows.length} 行 · 版本 {r.rev}
              </b>
              {r.stale && <span className="zm-state wait">{r.stale}</span>}
              <button onClick={() => choose(r.id)}>查看当时依据</button>
            </div>
            <div>{r.summary.slice(0, 280)}</div>
          </section>
        ))}
      </>
    )
  const stale = records.find((r) => r.id === record)?.stale
  return (
    <section>
      <button className="link" onClick={() => choose(undefined)}>
        ‹ 全部记录
      </button>
      {error && <p role="alert">{error}</p>}
      {stale && <div className="zm-note">{stale} · 下方保留生成时的原始记录。</div>}
      {data && (
        <>
          <h3>
            {data.work.name} · 版本 {data.record.rev}
          </h3>
          <small>
            {new Date(data.record.created).toLocaleString()} · {modes[data.work.rule.mode]} ·{' '}
            {data.work.rule.criteria} · {data.work.rule.unit}
          </small>
          <AddChat library={data.work.library} label={'比较记录 · '+data.work.name} refs={[{...asRef(data.work),record:data.record.id}]}/>
          <pre>{data.record.summary}</pre>
          {data.record.note && (
            <>
              <b>我的判断</b>
              <pre>{data.record.note}</pre>
            </>
          )}
          {data.record.rows.map((id, i) => {
            const row = data.work.rows.find((r) => r.id === id)!
            return (
              <details key={id} open={target?.row === id || undefined}>
                <summary>
                  [{i + 1}] {row.paper.title} · {row.subject} · 当时依据
                </summary>
                <small>
                  {row.decision?.study} · {row.decision?.rationale}
                </small>
                {row.cells.map((c, j) => (
                  <section key={j} ref={target?.row === id && target.field === data.work.fields[j] ? focused : undefined}>
                    {target?.row === id && target.field === data.work.fields[j] && <small>所选发现 · </small>}
                    <b>
                      {data.work.fields[j]} · {c.value} · {states[c.state]}
                    </b>
                    {proofsOf(c).map((q, index) => (
                      <div key={index}>
                        <blockquote>{normalizeIndexedText(q.quote)}</blockquote>
                        <small>
                          {q.label} {q.evidenceRev && ' · 长期证据 v' + q.evidenceRev}
                        </small>
                        {!data.record.imported && q.evidenceId && q.evidenceRev &&
                          <RecordEvidence library={w.library} id={q.evidenceId} cited={q.evidenceRev}/>}
                        {!data.record.imported && q.kind !== 'abstract' && (
                          <button
                            onClick={() => {
                              ctx.close()
                              locate(row.paper, { ...c, proof: q }, w.library)
                            }}
                          >
                            定位原文
                          </button>
                        )}
                      </div>
                    ))}
                  </section>
                ))}
              </details>
            )
          })}
          <h3>当时未纳入</h3>
          {data.record.skipped.map((s, i) => (
            <p key={i}>{s}</p>
          ))}
        </>
      )}
    </section>
  )
}

export function MatrixExport({ w, report }: { w: MatrixWork; report: MatrixReport }) {
  const cols = w.fields.map((_, j) => j)
  const [error, fail] = useState('')
  async function backup() {
    try {
      const history: Snapshot[] = []
      for (const record of report.records) history.push(await snapshot(w, record.id))
      download(w.name + '.json', backupJson(w, history))
    } catch (e) {
      fail(message(e))
    }
  }
  return (
    <section>
      <p>
        导出全表 {w.rows.length} 行，包含原值、缺失与排除原因、证据摘录。JSON 另含 {report.records.length}{' '}
        份历史记录，导入为独立副本。
      </p>
      <div className="zw-bar">
        <button onClick={() => download(w.name + '.csv', csv(w, w.rows, cols, report))}>CSV</button>
        <button onClick={() => download(w.name + '.xlsx', workbook(w, w.rows, cols, report))}>Excel</button>
        <button onClick={() => void backup()}>可恢复 JSON</button>
      </div>
      {error && <p role="alert">{error}</p>}
    </section>
  )
}

export function MatrixLog({ w }: { w: MatrixWork }) {
  const [log, set] = useState<{ rev: number; created: number; changes: string[] }[]>()
  const [error, fail] = useState('')
  useEffect(() => {
    let live = true
    researchWork<NonNullable<typeof log>>(w.library, { action: 'matrix-log', id: w.id }).then(
      (rows) => {
        if (live) set(rows)
      },
      (e) => fail(message(e)),
    )
    return () => {
      live = false
    }
  }, [w])
  return (
    <section>
      <h3>处理记录</h3>
      {error && <p role="alert">{error}</p>}
      {log
        ?.filter((v) => v.changes.length)
        .map((v) => (
          <details key={v.rev} open={v.rev === w.rev}>
            <summary>
              版本 {v.rev} · {new Date(v.created).toLocaleString()} · {v.changes.length} 项
            </summary>
            {v.changes.map((s, i) => (
              <div key={i}>{s}</div>
            ))}
          </details>
        ))}
    </section>
  )
}
