import { useEffect, useRef, useState } from 'react'
import { researchWork } from '../api'
import { quotesOf, replaceValue, type Plan, type WorkRow, type Suggestion } from '../../research/work'
import type { MatrixWork } from '../../research/matrix'
import { message, type Model } from './workActions'
import { canFill } from './matrixReview'
import { MaterialOptions, ModelPicker } from './WorkPlan'
import { normalizeIndexedText } from '../../zotero/indexedText'

type Preview = { coverage: string; token: string; chars: number; excerpt: string }
type Result = { rows: Suggestion[]; coverage: string }

export function MatrixMaterials({
  w,
  row,
  target,
  apply,
  cancel,
}: {
  w: MatrixWork
  row: WorkRow
  target?: number
  apply(change: (r: WorkRow) => void, col: number): void
  cancel(): void
}) {
  const paper = row.paper
  const cols = target === undefined ? row.cells.flatMap((c, j) => (canFill(c) ? [j] : [])) : [target]
  const fields = cols.map((j) => w.fields[j])
  const [plan, configure] = useState<Plan>({
    source: paper.range ? (paper.range === 'metadata' ? 'none' : 'fulltext') : 'auto',
    notes: false,
    annotations: false,
  })
  const [model, choose] = useState<Model>()
  const [preview, setPreview] = useState<Preview>()
  const [result, setResult] = useState<Result>()
  const [error, fail] = useState('')
  const [busy, setBusy] = useState(false)
  const request = useRef<AbortController>()
  useEffect(() => () => request.current?.abort(), [])
  const available = !!cols.length && !cols.some((j) => row.cells[j].locked)
  async function run() {
    if (!available || busy) return
    const controller = (request.current = new AbortController())
    const { signal } = controller
    fail('')
    setBusy(true)
    try {
      if (!preview) {
        const data = await researchWork<Preview>(
          w.library,
          { action: 'preview', paper, plan, fields },
          signal,
        )
        if (!signal.aborted) setPreview(data)
      } else if (model) {
        const data = await researchWork<Result>(
          w.library,
          {
            action: 'extract',
            ...model,
            paper,
            plan,
            fields,
            subject: row.subject,
            instruction: w.instruction,
            token: preview.token,
          },
          signal,
        )
        if (!signal.aborted) setResult(data)
      }
    } catch (e) {
      if (!signal.aborted) fail(message(e))
    } finally {
      if (request.current === controller) setBusy(false)
    }
  }
  const candidates = result?.rows[0]?.cells
  const first = candidates?.findIndex((c) => !!c.proof) ?? -1
  return (
    <>
      <div className="zm-side-scroll zw-inspector" key={result ? 'result' : preview ? 'preview' : 'plan'}>
        <header>
          <h3>{target === undefined ? '仅补本行缺失字段' : '重新提取 · ' + fields[0]}</h3>
          {available && <div>{row.subject} · {fields.join('、')}</div>}
        </header>
        {!available ? (
          <p>本行没有可补充的缺项。可在证据复核中选择单个字段重新提取。</p>
        ) : (
          <>
            {!result && (
              <section>
                <h3>提取模型</h3>
                <ModelPicker disabled={busy} value={model} onChange={choose} />
              </section>
            )}
            {!preview && (
              <section>
                <h3>材料范围</h3>
                {paper.range && (
                  <small>
                    {paper.range === 'metadata' ? '仅题录，请选择笔记或标注' : '沿用指定的附件和正文范围'}
                  </small>
                )}
                <MaterialOptions plan={plan} configure={configure} manualCreation={busy} choices={[paper]} />
                <small>先检查可用材料。确认提取后才会发送给所选模型，采用候选前保留原值。</small>
              </section>
            )}
            {preview && !result && (
              <section>
                <h3>提取范围预览</h3>
                <b>
                  {preview.coverage} · {preview.chars} 字
                </b>
                <blockquote>{normalizeIndexedText(preview.excerpt)}</blockquote>
                <small>确认后发送上述范围与提取指令，仅处理当前研究条件。</small>
              </section>
            )}
            {candidates?.map((c, i) => (
              <section key={i}>
                <b>{fields[i]}</b>
                <p>当前值　{row.cells[cols[i]].value || '—'}</p>
                <p>新候选　{c.value || c.reason}</p>
                {c.proof && <blockquote>{normalizeIndexedText(quotesOf(c))}</blockquote>}
                {c.warning && <div role="alert">{c.warning}</div>}
              </section>
            ))}
            {candidates && first < 0 && <p>没有带出处的新值，原值保持不变。</p>}
            {busy && <p role="status">{preview ? '正在提取…' : '正在检查材料…'}</p>}
            {error && <p role="alert">{error}</p>}
          </>
        )}
      </div>
      <div className="zw-bar zm-side-actions">
        <button onClick={cancel}>{busy ? '停止并返回' : result ? '保留原值' : '返回复核'}</button>
        {preview && !busy && (
          <button
            onClick={() => {
              setPreview(undefined)
              setResult(undefined)
              fail('')
            }}
          >
            调整范围
          </button>
        )}
        {available &&
          (candidates ? (
            <button
              className="primary"
              disabled={first < 0}
              onClick={() =>
                apply((r) => {
                  candidates.forEach((c, i) => {
                    const j = cols[i]
                    if (c.proof && !r.cells[j].locked && (target !== undefined || canFill(r.cells[j])))
                      r.cells[j] = replaceValue(r.cells[j], c)
                  })
                  r.paper = { ...r.paper, coverage: result!.coverage }
                }, cols[first])
              }
            >
              采用候选，重新复核
            </button>
          ) : (
            <button className="primary" disabled={busy || (!!preview && !model)} onClick={() => void run()}>
              {preview ? '确认并提取' : '预览提取范围'}
            </button>
          ))}
      </div>
    </>
  )
}
