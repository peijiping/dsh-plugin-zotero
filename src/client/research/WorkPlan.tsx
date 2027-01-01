import { useEffect, useId, useRef, useState } from 'react'
import {
  cardFor,
  distinctPapers,
  replaceValue,
  states,
  type Paper,
  type Plan,
  type Work,
  type Suggestion,
} from '../../research/work'
import { researchWork } from '../api'
import { normalizeIndexedText } from '../../zotero/indexedText'
import {
  fillable,
  mergeSuggestions,
  message,
  newWork,
  read,
  reuseRows,
  save,
  type Model,
  type Screen,
} from './workActions'
import { related, useWorkspace } from './Workspace'
import { TemplateEditor } from './TemplateEditor'
import { type WorkTemplate, cardTemplateName, generalTemplate, templateError, templateFields } from './workTemplates'

type Preview = { excerpts?: {label: string; quote: string}[]; coverage: string; token: string; chars: number; excerpt: string }
type Task = { paper: Paper; work: Work; fields: string[]; subject: string; preview?: Preview; error?: string }
export function ModelPicker({
  value,
  onChange,
  disabled,
}: {
  value?: Model
  onChange: (m: Model) => void
  disabled?: boolean
}) {
  const { library } = useWorkspace()
  const [models, set] = useState<Model[]>()
  useEffect(() => {
    let live = true
    researchWork<Model[]>(library, { action: 'models' }).then(
      (a) => {
        if (!live) return
        set(a)
        if (a.length && !a.some((m) => m.provider === value?.provider && m.model === value?.model))
          onChange(a[0])
      },
      () => {
        if (live) set([])
      },
    )
    return () => {
      live = false
    }
  }, [library])
  return (
    <select
      aria-label="DSH 模型"
      disabled={disabled || !models?.length}
      value={models?.findIndex((m) => m.provider === value?.provider && m.model === value?.model) ?? -1}
      onChange={(e) => onChange(models![Number(e.target.value)])}
    >
      {!models?.length ? (
        <option value={-1}>{models ? '无可用模型 · 可手工填写' : '读取模型…'}</option>
      ) : (
        models.map((m, i) => (
          <option key={i} value={i}>
            {m.provider} / {m.model}
          </option>
        ))
      )}
    </select>
  )
}

export function MaterialOptions({
  plan,
  configure,
  choices,
  manualCreation,
}: {
  plan: Plan
  configure(plan: Plan): void
  choices: Paper[]
  manualCreation: boolean
}) {
  return (
    <div className="zw-bar">
      {choices.some((p) => !p.range) && (
        <select
          aria-label="材料范围"
          disabled={manualCreation}
          value={plan.source}
          onChange={(e) => configure({ ...plan, source: e.target.value as Plan['source'] })}
        >
          <option value="auto">摘要与可用正文</option>
          <option value="abstract">仅摘要</option>
          <option value="fulltext">仅正文</option>
          <option value="none">仅下列材料</option>
        </select>
      )}
      <label>
        <input
          type="checkbox"
          checked={plan.notes}
          disabled={manualCreation}
          onChange={(e) => configure({ ...plan, notes: e.target.checked })}
        />
        笔记
      </label>
      <label>
        <input
          type="checkbox"
          checked={plan.annotations}
          disabled={manualCreation}
          onChange={(e) => configure({ ...plan, annotations: e.target.checked })}
        />
        标注
      </label>
    </div>
  )
}

export function WorkPlan({ screen }: { screen: Extract<Screen, { page: 'plan' }> }) {
  const ctx = useWorkspace()
  const { work, kind, target, fill } = screen
  const matrix = kind === 'matrix',
    existing = new Set(work ? distinctPapers(work).map((p) => p.key) : [])
  const choices = screen.papers.filter((p) => fill || target || !existing.has(p.key))
  const [picked, pick] = useState(choices)
  const [name, rename] = useState(work?.name ?? '文献对比 · ' + new Date().toLocaleDateString())
  const cards = matrix && !work ? choices.flatMap((p) => related(ctx.entries, p.key, 'card')) : []
  const fieldsFromCards = [...new Set(cards.flatMap((c) => c.fields))]
  const commonInstruction =
    cards.length && cards.every((c) => c.instruction === cards[0].instruction)
      ? cards[0].instruction
      : undefined
  const [fromCards] = useState(() =>
    fieldsFromCards.length
      ? {
          name: cardTemplateName,
          columns: fieldsFromCards.join('\n'),
          instruction: commonInstruction ?? generalTemplate.instruction,
        }
      : undefined,
  )
  const [template, setTemplate] = useState<WorkTemplate>(() =>
    work
      ? { name: work.name, columns: work.fields.join('\n'), instruction: work.instruction }
      : (fromCards ?? generalTemplate),
  )
  const { instruction } = template
  const [plan, configure] = useState<Plan>({ source: 'auto', notes: false, annotations: false })
  const [counts, setCounts] = useState<Record<string, { total: number; confirmed: number }>>()
  useEffect(() => {
    if (matrix) return
    let live = true
    researchWork<NonNullable<typeof counts>>(ctx.library, {
      action: 'evidence-counts', keys: screen.papers.map(p => p.key),
    }).then(result => { if (live) setCounts(result) }, e => { if (live) fail(message(e)) })
    return () => { live = false }
  }, [ctx.library, screen.papers, matrix])
  const selectedCounts = picked.filter(p => work || !related(ctx.entries, p.key, 'card').length)
    .map(p => counts?.[p.key])
  const total = selectedCounts.reduce((n, v) => n + (v?.total ?? 0), 0)
  const confirmed = selectedCounts.reduce((n, v) => n + (v?.confirmed ?? 0), 0)
  const methodName = useId()
  const [manualCreation, setManualCreation] = useState(false)
  const [model, choose] = useState<Model>()
  const [tasks, setTasks] = useState<Task[]>()
  const [error, fail] = useState(''),
    [busy, status] = useState(''),
    [progress, report] = useState<string[]>([])
  const [done, finish] = useState<Work[]>([]),
    [failed, retry] = useState<Paper[]>([])
  const [candidate, offer] = useState<Suggestion>()
  const stopped = useRef(false),
    pause = useRef(false),
    [paused, setPaused] = useState(false)
  const request = useRef<AbortController>()
  useEffect(() => {
    stopped.current = false
    return () => {
      stopped.current = true
      request.current?.abort()
    }
  }, [])
  const fields = templateFields(template.columns)
  const back = () => ctx.open(work ? { page: 'work', id: work.id } : { page: 'list', kind })
  const open = (w: Work) => ctx.open({ page: 'work', id: w.id })
  const sourceFor = (paper: Paper): Plan =>
    paper.range ? { ...plan, source: paper.range === 'metadata' ? 'none' : 'fulltext' } : plan

  async function prepare(manual: boolean) {
    const problem = templateError(template)
    if (problem) return fail(problem)
    if (matrix && !name.trim()) return fail('请输入矩阵名')
    fail('')
    status('检查材料与可复用结果…')
    const controller = (request.current = new AbortController())
    try {
      const dest = work ? structuredClone(work) : newWork(ctx.library, kind, name, fields, instruction)
      const jobs: Task[] = []
      for (const p of picked) {
        controller.signal.throwIfAborted()
        const card = cardFor(ctx.entries, p.key)
        if (!matrix && !work && card) continue
        const doc = matrix || work ? dest : newWork(ctx.library, kind, p.title, fields, instruction)
        if (!matrix && !work && template.id) doc.template = { id: template.id, name: template.name }
        let rows = doc.rows.filter((r) => r.paper.key === p.key)
        if (!rows.length) {
          const reuse = matrix && card ? (await read(ctx.library, card.id)).work : undefined
          rows = reuseRows(doc, p, reuse)
          doc.rows.push(...rows)
        }
        const missing = target
          ? [fields[target.col]]
          : fields.filter((_, j) => rows.some((r) => fillable(r.cells[j])))
        const subject = target
          ? rows.find((r) => r.id === target.row)!.subject
          : rows.length === 1 && (rows[0].subject !== '全文' || !rows[0].cells.every(fillable))
            ? rows[0].subject
            : ''
        const task: Task = { paper: p, work: doc, fields: missing, subject }
        if (!manual && missing.length && (p.range !== 'metadata' || plan.annotations || plan.notes || plan.savedEvidence)) {
          status('检查材料 · ' + p.title)
          try {
            task.preview = await researchWork(
              ctx.library,
              { action: 'preview', paper: p, fields: missing, plan: sourceFor(p) },
              controller.signal,
            )
          } catch (e) {
            task.error = message(e)
          }
        }
        jobs.push(task)
      }
      controller.signal.throwIfAborted()
      if (!jobs.length) return fail('所选文献均已有卡片，请从精读卡片列表继续。')
      if (manual) await run(jobs, true)
      else setTasks(jobs)
    } catch (e) {
      fail(message(e))
    } finally {
      status('')
    }
  }
  async function run(jobs: Task[], manual = false) {
    const controller = (request.current = new AbortController())
    const results: Work[] = [],
      errors: Paper[] = [],
      lines: string[] = []
    let table: Work | undefined
    pause.current = false
    setPaused(false)
    status('准备保存…')
    fail('')
    report([])
    try {
      for (const job of jobs) {
        while (pause.current && !controller.signal.aborted) await new Promise((r) => setTimeout(r, 150))
        controller.signal.throwIfAborted()
        const { paper, preview, subject } = job
        status('处理 ' + (lines.length + 1) + ' / ' + jobs.length + ' · ' + paper.title)
        if (manual && matrix && table) {
          lines.push(paper.title + ' · 已保存')
          report([...lines])
          continue
        }
        const doc = structuredClone(table ?? job.work)
        let outcome = '保留已有结果'
        try {
          if (!manual && job.error) throw new Error(job.error)
          if (preview) {
            const result = await researchWork<{ rows: Suggestion[]; coverage: string }>(
              ctx.library,
              {
                action: 'extract',
                ...model,
                paper,
                plan: sourceFor(paper),
                fields: job.fields,
                instruction,
                subject,
                token: preview.token,
              },
              controller.signal,
            )
            controller.signal.throwIfAborted()
            if (target) {
              offer(result.rows[0])
              return
            }
            const count = mergeSuggestions(
              doc,
              { ...paper, coverage: result.coverage },
              job.fields,
              result.rows,
            )
            outcome = count ? '已提取 ' + count + ' 项' : '未补得新值，保留缺失标记'
          } else if (manual) outcome = '已保存'
        } catch (e) {
          controller.signal.throwIfAborted()
          if (target) throw e
          errors.push(paper)
          outcome = message(e)
          for (const row of doc.rows.filter((r) => r.paper.key === paper.key))
            for (const c of row.cells)
              if (fillable(c) && (!c.reason || c.reason === '尚未提取')) c.reason = outcome.slice(0, 500)
        }
        controller.signal.throwIfAborted()
        const persisted = await save(doc)
        if (matrix) table = persisted
        else results.push(persisted)
        lines.push(paper.title + ' · ' + outcome)
        report([...lines])
      }
    } catch (e) {
      if (!stopped.current) fail(controller.signal.aborted ? '已停止，完成的文献已保存。' : message(e))
    } finally {
      if (!stopped.current) {
        status('')
        finish(table ? [table] : results)
        retry(errors)
        if (!target) setTasks(undefined)
      }
    }
  }
  if (candidate && work && target) {
    const r = work.rows.find((r) => r.id === target.row)!,
      c = r.cells[target.col],
      next = candidate.cells[0]
    return (
      <>
        <h3>
          {work.fields[target.col]} · {r.subject}
        </h3>
        <p>
          当前值　{c.value || '—'} · {states[c.state]}
        </p>
        <p>新候选　{next.value || next.reason}</p>
        <blockquote>{next.proof && normalizeIndexedText(next.proof.quote)}</blockquote>
        <p role="alert">{error || next.warning}</p>
        <button onClick={back}>保留原值</button>{' '}
        <button
          className="primary"
          disabled={!!busy || !next.proof || c.locked}
          onClick={async () => {
            const doc = structuredClone(work)
            doc.rows.find((x) => x.id === r.id)!.cells[target.col] = replaceValue(c, next)
            status('保存中')
            try {
              open(await save(doc))
            } catch (e) {
              fail(message(e))
              status('')
            }
          }}
        >
          采用候选，重新复核
        </button>
      </>
    )
  }
  if (done.length && !busy)
    return (
      <>
        <h3>
          已保存 {done.length} 份成果 · {failed.length} 篇提取失败
        </h3>
        {error && <p role="alert">{error}</p>}
        {progress.map((line, i) => (
          <p key={i}>{line}</p>
        ))}
        <div className="zw-bar">
          <button onClick={() => ctx.open({ page: 'list', kind })}>查看列表</button>
          {!matrix &&
            !!failed.length &&
            done
              .filter((w) => failed.some((p) => p.key === w.rows[0].paper.key))
              .map((w) => (
                <button
                  key={'retry-' + w.id}
                  onClick={() =>
                    ctx.open({ page: 'plan', kind, work: w, fill: true, papers: distinctPapers(w) })
                  }
                >
                  重试 · {w.name}
                </button>
              ))}
          {matrix && !!failed.length && (
            <button
              onClick={() => ctx.open({ page: 'plan', kind, work: done[0], fill: true, papers: failed })}
            >
              仅重试失败项
            </button>
          )}
          {done.map((w) => (
            <button key={w.id} className="primary" onClick={() => open(w)}>
              打开 · {w.name}
            </button>
          ))}
        </div>
      </>
    )
  return (
    <>
      <div className="zw-bar">
        <button disabled={!!busy} onClick={back}>
          返回
        </button>
        <b>
          {picked.length} 篇 · {fields.length} 个字段
        </b>
        <ModelPicker value={model} onChange={choose} disabled={manualCreation} />
      </div>
      {error && <p role="alert">{error}</p>}
      {busy ? (
        <>
          <p role="status">{busy}</p>
          <progress value={progress.length} max={picked.length} />
          <div className="zw-bar">
            {tasks && (
              <button
                onClick={() => {
                  pause.current = !paused
                  setPaused(!paused)
                }}
              >
                {paused ? '继续' : '本篇后暂停'}
              </button>
            )}
            <button onClick={() => request.current?.abort()}>停止</button>
          </div>
          {progress.map((s, i) => (
            <p key={i}>{s}</p>
          ))}
        </>
      ) : tasks ? (
        <>
          <p>
            {tasks.some((j) => j.preview)
              ? '当前仅预览材料。确认提取后，才会将预览范围内的材料和提取指令发送给上方模型。已有值和锁定项保持不变。'
              : '本次没有可提取的材料或字段，保存时不会调用大模型。'}
          </p>
          {tasks.map((j) => (
            <section key={j.paper.key}>
              <b>{j.paper.title}</b>
              <div>
                {j.paper.range === 'metadata' && !j.preview && !j.error
                  ? '仅题录，保留空白字段'
                  : j.fields.length
                    ? '待提取 · ' + j.fields.join('、')
                    : '已全部复用'}
              </div>
              {j.error && <div role="alert">{j.error}</div>}
              {j.preview && (
                <details>
                  <summary>
                    {j.preview.coverage} · {j.preview.chars} 字
                  </summary>
                  {j.preview.excerpt}
                  {!!j.preview.excerpts?.length && <details>
                    <summary>查看将发送的已保存证据 · {j.preview.excerpts.length} 条</summary>
                    {j.preview.excerpts.map((e, i) => <blockquote key={i}>{e.label} · {normalizeIndexedText(e.quote)}</blockquote>)}
                  </details>}
                </details>
              )}
            </section>
          ))}
          <div className="zw-bar">
            <button onClick={() => setTasks(undefined)}>调整范围</button>
            {!matrix && tasks.length > 1 && (
              <button disabled={!model} onClick={() => void run(tasks.slice(0, 1))}>
                先试一篇
              </button>
            )}
            <button
              className="primary"
              disabled={(tasks.some((j) => j.preview) && !model) || (!!target && !tasks[0]?.preview)}
              onClick={() => void run(tasks)}
            >
              {tasks.some((j) => j.preview) ? '确认并提取' : '保存'}
            </button>
          </div>
        </>
      ) : (
        <>
          {!choices.length && <p>当前没有可加入的论文。请在文库选择文献，右键加入或新建。</p>}
          {matrix && !work && (
            <label>
              矩阵名称
              <input value={name} onChange={(e) => rename(e.target.value)} />
            </label>
          )}
          <section>
            <b>文献范围</b>
            {choices.map((p) => (
              <label key={p.key}>
                <input
                  type="checkbox"
                  checked={picked.includes(p)}
                  disabled={!!target}
                  onChange={(e) => pick(e.target.checked ? [...picked, p] : picked.filter((x) => x !== p))}
                />
                {p.title}{' '}
                {p.range === 'metadata' ? ' · 仅题录，不发送摘要和正文' : p.range ? ' · 沿用选定范围' : ''}
                {!work && kind === 'card' && related(ctx.entries, p.key, 'card').length
                  ? ' · 已建卡，跳过'
                  : ''}
              </label>
            ))}
          </section>
          {!work && (
            <TemplateEditor
              library={ctx.library}
              fromCards={fromCards}
              mixed={commonInstruction === undefined}
              value={template}
              onChange={(next) => {
                setTemplate(next)
                fail('')
              }}
            />
          )}
          <section>
            <b>材料范围</b>
            <MaterialOptions
              plan={plan}
              configure={configure}
              choices={choices}
              manualCreation={manualCreation}
            />
            {!matrix && !manualCreation && counts && (total > 0 || plan.savedEvidence) && (
              <label style={{ display: 'block' }}>
                <input type="checkbox" checked={!!plan.savedEvidence}
                  onChange={e => configure({ ...plan, savedEvidence: e.target.checked })} />
                同时参考所选文献的已保存证据（{total} 条，已确认 {confirmed} 条）
                <small>包含所选章节以外的摘录，仅发送原文，不发送个人判断。</small>
              </label>
            )}
            <small>指定附件、区间或章节可通过综述对比建表。仅复用同名字段、相同指令且有出处的结果。</small>
          </section>
          {!work && (
            <section role="radiogroup" aria-label="创建方式" className="zw-method">
              <b>创建方式</b>
              <label>
                <input
                  type="radio"
                  name={methodName}
                  checked={!manualCreation}
                  onChange={() => setManualCreation(false)}
                />
                <b>大模型提取</b>
                <small>
                  {matrix
                    ? '点击「创建」先预览材料，确认后由大模型补充无法从精读卡片复用的字段。'
                    : '点击「创建」先预览材料，确认后由大模型按模板提取内容，供你复核。'}
                </small>
              </label>
              <label>
                <input
                  type="radio"
                  name={methodName}
                  checked={manualCreation}
                  onChange={() => setManualCreation(true)}
                />
                <b>手动创建</b>
                <small>
                  {matrix
                    ? '直接建表，复用已有卡片中符合条件的内容，其余字段留空。不调用大模型。'
                    : '按模板创建空白卡片，稍后自行填写。不调用大模型。'}
                </small>
              </label>
              {!manualCreation && !model && <small>请在上方选择可用模型，或选择「手动创建」。</small>}
            </section>
          )}
          <div className="zw-bar">
            {work && !target && !fill && (
              <button disabled={!picked.length} onClick={() => void prepare(true)}>
                {matrix ? '仅复用并建表' : '手工建卡'}
              </button>
            )}
            <button
              className="primary"
              disabled={!picked.length || (!work && !manualCreation && !model)}
              onClick={() => void prepare(manualCreation)}
            >
              {work ? '预览提取范围' : '创建'}
            </button>
          </div>
        </>
      )}
    </>
  )
}
