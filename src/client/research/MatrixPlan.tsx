import { useState } from 'react'
import { cardFor, canReuse, emptyCell, proofsOf, states, type Work, type WorkRow } from '../../research/work'
import { decision, modes, type MatrixRule } from '../../research/matrix'
import { attachEvidence, materialPapers } from '../../research/materials'
import { MaterialPicker } from './MaterialPicker'
import { makeRow, message, newWork, read, save, type Screen } from './workActions'
import { ResearchModal, useWorkspace } from './Workspace'
import { templateFields } from './workTemplates'
import { normalizeIndexedText } from '../../zotero/indexedText'

const presets = {
  theme: {
    columns: '研究对象或材料\n方法或论证过程\n主要发现\n贡献与局限',
    criteria: '按同一主题整理研究对象、方法、发现与边界，保留相反结果。',
    unit: '研究情境',
  },
  single: {
    columns: '外部测试准确率',
    criteria: '同一任务、指标定义和分析单位，保留各自测试集与样本量。',
    unit: '图像',
  },
  pair: {
    columns: '内部测试准确率\n外部测试准确率',
    criteria: '同一研究、模型版本和分类任务，仅改变测试机构。按图像统计准确率。',
    unit: '图像',
  },
}
type Candidate = { row: WorkRow; source?: Work; enabled: boolean; choices: string[] }

function match(source: Work, row: WorkRow, field: string) {
  const j = source.fields.indexOf(field)
  return j >= 0 && canReuse(row.cells[j]) ? source.rows.indexOf(row) + ':' + j : ''
}
export function MatrixPlan({ screen }: { screen: Extract<Screen, { page: 'plan' }> }) {
  const ctx = useWorkspace()
  const base = screen.work
  const excluded = new Set(base?.rows.map((r) => r.paper.key))
  const [evidence, setEvidence] = useState(screen.evidence ?? [])
  const [targets, setTargets] = useState<Record<string, { row: string; col: number }>>({})
  const upgrade = screen.upgrade
  const [mode, setMode] = useState<MatrixRule['mode']>(base?.rule?.mode ?? upgrade?.rule?.mode ?? 'theme')
  const [name, rename] = useState(base?.name ?? (upgrade ? upgrade.name + ' · 新版' : ''))
  const [criteria, define] = useState(
    base?.rule?.criteria ?? upgrade?.rule?.criteria ?? presets.theme.criteria,
  )
  const [unit, setUnit] = useState(base?.rule?.unit ?? upgrade?.rule?.unit ?? presets.theme.unit)
  const [columns, setColumns] = useState(
    base?.fields.join('\n') ??
      upgrade?.fields.join('\n') ??
      (screen.evidence?.length ? '主要发现' : undefined) ??
      presets.theme.columns,
  )
  const [papers, pick] = useState(screen.papers.filter((p) => !excluded.has(p.key)))
  const picked = materialPapers(papers, evidence)
  const [preview, setPreview] = useState<Candidate[]>()
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  const fields = templateFields(columns)
  function mappedEntries(row: string, col: number) {
    return evidence.filter((e) => targets[e.id]?.row === row && targets[e.id]?.col === col)
  }
  const back = () =>
    ctx.open(base || upgrade ? { page: 'work', id: (base ?? upgrade)!.id } : { page: 'list', kind: 'matrix' })
  async function prepare() {
    if (picked.length + (base?.rows.length ?? 0) > 1000) return fail('每份矩阵最多 1000 行，请减少所选文献')
    if (!name.trim() || !criteria.trim() || !unit.trim()) return fail('请填写研究问题、固定条件和分析单位')
    if (
      !fields.length ||
      fields.length > 30 ||
      fields.some((f) => f.length > 80) ||
      new Set(fields).size !== fields.length
    )
      return fail('请填写 1–30 个不重复的列名，每列最多 80 字')
    if (mode === 'pair' && fields.length !== 2) return fail('配对需要两列，依次为基准和对照')
    setBusy(true)
    fail('')
    try {
      const candidates: Candidate[] = []
      const explicit = new Set(papers.map((p) => p.key))
      const w = newWork(ctx.library, 'matrix', name, fields)
      for (const paper of picked) {
        const id = screen.cardIds?.[paper.key]
        const card = cardFor(ctx.entries, paper.key, { id })
        if (id && !card && explicit.has(paper.key)) throw Error('所选卡片已不可用，请重新选择')
        // An excerpt on its own should not silently import the paper's other experiments.
        if (!explicit.has(paper.key)) {
          const info = card?.papers[0]
          const p = info ? { ...paper, year: info.year, creators: info.creators } : paper
          candidates.push({ row: makeRow(w, p), enabled: true, choices: fields.map(() => '') })
          continue
        }
        const raw = upgrade ?? (card ? (await read(ctx.library, card.id)).work : undefined)
        const source =
          raw &&
          !raw.archived &&
          (upgrade ||
            (paper.range !== 'metadata' &&
              raw.rows.every(
                (r) =>
                  !(paper.attachment || paper.range) ||
                  (r.paper.attachment === paper.attachment &&
                    r.paper.range === paper.range &&
                    r.paper.revision === paper.revision),
              )))
            ? raw
            : undefined
        const sources = source?.rows.filter((r) => r.paper.key === paper.key) ?? []
        if (!sources.length)
          candidates.push({ row: makeRow(w, paper), enabled: true, choices: fields.map(() => '') })
        for (const old of sources) {
          const row = makeRow(w, old.paper, old.subject)
          candidates.push({
            row,
            source,
            enabled: true,
            choices: fields.map((f) =>
              upgrade && source!.fields.includes(f)
                ? source!.rows.indexOf(old) + ':' + source!.fields.indexOf(f)
                : match(source!, old, f),
            ),
          })
        }
      }
      const mapping: typeof targets = {}
      for (const e of evidence) {
        const rows = candidates.filter((c) => c.row.paper.key === e.paperKey)
        const hits = rows.flatMap((c) =>
          c.choices.flatMap((key, col) => {
            if (!c.source || !key) return []
            const [i, j] = key.split(':').map(Number)
            return proofsOf(c.source.rows[i].cells[j]).some((q) => q.evidenceId === e.id)
              ? [{ row: c.row.id, col }]
              : []
          }),
        )
        mapping[e.id] =
          hits.length === 1
            ? hits[0]
            : {
                row: rows.length === 1 ? rows[0].row.id : '',
                col: Math.max(0, fields.indexOf('主要发现')),
              }
      }
      setTargets(mapping)
      setPreview(candidates)
    } catch (e) {
      fail(message(e))
    } finally {
      setBusy(false)
    }
  }
  function patch(c: Candidate, change: Partial<Candidate>) {
    setPreview(preview!.map((p) => (p === c ? { ...p, ...change } : p)))
  }
  async function commit(extract: boolean) {
    setBusy(true)
    fail('')
    try {
      if (selected.length + (base?.rows.length ?? 0) > 1000)
        throw Error('加入后超过 1000 行，请减少所选研究行')
      const instruction =
        name.trim() +
        '。' +
        criteria.trim() +
        ' 分析单位：' +
        unit.trim() +
        (mode === 'pair'
          ? '。同一条件的两个比较值必须放在同一行。只用原文分子/分母或百分比（n=样本量），不要推算缺失值。'
          : '')
      const doc = base ? structuredClone(base) : newWork(ctx.library, 'matrix', name, fields, instruction)
      doc.rule = { mode, criteria, unit }
      const added: WorkRow[] = []
      for (const candidate of preview!.filter((c) => c.enabled)) {
        const r = structuredClone(candidate.row),
          source = candidate.source
        const d = decision(r)
        if (upgrade && source) {
          const original = source.rows.find((x) => x.paper.key === r.paper.key && x.subject === r.subject)
          if (original?.decision)
            Object.assign(d, {
              study: original.decision.study,
              rationale: original.decision.rationale,
              excluded: original.decision.excluded,
            })
        }
        r.decision = d
        if (source)
          r.cells = candidate.choices.map((key, j) => {
            if (!key) return emptyCell()
            const [index, col] = key.split(':').map(Number)
            const src = source.rows[index]
            if (source.kind === 'card')
              d.links[j] = { card: source.id, rev: source.rev, row: src.id, field: source.fields[col] }
            else d.links[j] = src.decision?.links[col] ?? null
            return {
              ...structuredClone(src.cells[col]),
              locked: source.kind === 'matrix' && !!src.cells[col].locked,
            }
          })
        r.cells = r.cells.map((cell, col) => attachEvidence(cell, mappedEntries(r.id, col)))
        added.push(r)
      }
      doc.rows.push(...added)
      const w = await save(
        doc,
        evidence.filter((e) => selected.some((c) => c.row.id === targets[e.id].row)),
      )
      if (extract)
        ctx.open({
          page: 'plan',
          kind: 'matrix',
          work: w,
          fill: true,
          papers: [
            ...new Map(
              added
                .filter((r) => r.cells.some((c) => c.state === 'missing' && !c.locked))
                .map((r) => [r.paper.key, r.paper]),
            ).values(),
          ],
        })
      else ctx.open({ page: 'work', id: w.id, paper: added[0]?.paper.key })
    } catch (e) {
      fail(message(e))
    } finally {
      setBusy(false)
    }
  }
  const selected = preview?.filter((x) => x.enabled) ?? []
  const unmapped = evidence.some(
    (e) =>
      selected.some((c) => c.row.paper.key === e.paperKey) &&
      !selected.some((c) => c.row.id === targets[e.id]?.row),
  )
  const mapped = selected.reduce(
    (n, x) =>
      n +
      x.choices.filter((k, j) => {
        if (mappedEntries(x.row.id, j).length) return true
        if (!k) return false
        const [i, col] = k.split(':').map(Number)
        return x.source?.rows[i].cells[col].state !== 'missing'
      }).length,
    0,
  )
  const notice = error || (unmapped ? '请为每条摘录选择已纳入的研究行。' : '')
  const footer = (
    <fieldset className="zp-work zw-editor zm-plan-footer" disabled={busy}>
      {busy ? <div role="status">正在处理…</div> : notice && <div role="alert">{notice}</div>}
      <div className="zw-bar">
        {!preview ? (
          <button className="primary" disabled={!picked.length} onClick={() => void prepare()}>
            预览映射与缺口
          </button>
        ) : (
          <>
            <button
              onClick={() => {
                fail('')
                setPreview(undefined)
              }}
            >
              调整范围
            </button>
            <button
              disabled={unmapped || !selected.length}
              className="primary"
              onClick={() => void commit(false)}
            >
              {base ? '确认加入' : '保存并打开矩阵'}
            </button>
            <button
              disabled={unmapped || !selected.length || selected.length * fields.length === mapped}
              onClick={() => void commit(true)}
            >
              保存并预览缺项提取
            </button>
          </>
        )}
      </div>
    </fieldset>
  )
  return (
    <ResearchModal screen={screen} footer={footer}>
      <fieldset className="zw-editor zm" disabled={busy}>
        <div className="zw-bar">
          <button className="link" onClick={back}>
            ‹ 返回
          </button>
          <b>{base ? '加入文献' : upgrade ? '保留原表，另存新版' : '围绕一个问题建立矩阵'}</b>
        </div>
        {!preview ? (
          <>
            <section>
              <label>
                研究问题
                <input
                  className="zm-wide"
                  value={name}
                  disabled={!!base}
                  maxLength={1000}
                  placeholder="例如：同一分类模型换到外部机构后，准确率怎样变化？"
                  onChange={(e) => rename(e.target.value)}
                />
              </label>
              <div className="zw-bar">
                {Object.entries(modes).map(([key, label]) => (
                  <button
                    key={key}
                    disabled={!!base}
                    aria-pressed={mode === key}
                    onClick={() => {
                      const m = key as MatrixRule['mode']
                      setMode(m)
                      define(presets[m].criteria)
                      setUnit(presets[m].unit)
                      setColumns(presets[m].columns)
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <label>
                固定条件与允许的变化
                <input
                  className="zm-wide"
                  maxLength={2000}
                  value={criteria}
                  disabled={!!base}
                  onChange={(e) => define(e.target.value)}
                />
              </label>
              <label>
                分析单位{' '}
                <input
                  value={unit}
                  maxLength={100}
                  disabled={!!base}
                  onChange={(e) => setUnit(e.target.value)}
                />
              </label>
              <label>
                对照列 · 每行一列，仅保留回答问题所需的字段
                <textarea
                  rows={3}
                  disabled={!!base}
                  value={columns}
                  onChange={(e) => setColumns(e.target.value)}
                />
              </label>
            </section>
            <MaterialPicker
              papers={papers}
              evidence={evidence}
              exclude={excluded}
              original={upgrade ? screen.papers : undefined}
              onChange={(next, excerpts) => {
                pick(next)
                setEvidence(excerpts)
              }}
            />
          </>
        ) : (
          <>
            <h3>{name}</h3>
            <p>
              {modes[mode]} · {criteria} · {unit}
            </p>
            <div className="zm-note">
              已选 {selected.length} 行 · 映射 {mapped} 格 · 留空 {selected.length * fields.length - mapped}{' '}
              格。相同列名只作建议，核对条件后再纳入。可选同一论文不同实验的发现组成一行。
            </div>
            {!!evidence.length && (
              <section>
                <b>分配摘录 · {evidence.length} 条</b>
                <p>同一格可保留多条出处。已有卡片值将保留，新增摘录放入原文依据，保存后待复核。</p>
                <div className="zm-pick">
                  {evidence.map((e) => {
                    const rows = selected.filter((c) => c.row.paper.key === e.paperKey)
                    const target = targets[e.id]
                    const active = rows.some((c) => c.row.id === target.row)
                    return (
                      <section key={e.id}>
                        <b>{rows[0]?.row.paper.title ?? e.title}</b>
                        <blockquote>{normalizeIndexedText(e.quote)}</blockquote>
                        {!rows.length ? (
                          <small>该文献未纳入</small>
                        ) : (
                          <div className="zw-bar">
                            <small>
                              {e.page ? '第 ' + e.page + ' 页 · ' : ''}证据 v{e.versionNumber}
                            </small>
                            <select
                              aria-label="摘录对应研究行"
                              value={active ? target.row : ''}
                              onChange={(ev) =>
                                setTargets({ ...targets, [e.id]: { ...target, row: ev.target.value } })
                              }
                            >
                              <option value="">请选择研究行</option>
                              {rows.map((c, i) => (
                                <option key={c.row.id} value={c.row.id}>
                                  {i + 1} · {c.row.subject}
                                </option>
                              ))}
                            </select>
                            <select
                              aria-label="摘录对应列"
                              value={target.col}
                              onChange={(ev) =>
                                setTargets({
                                  ...targets,
                                  [e.id]: { ...target, col: Number(ev.target.value) },
                                })
                              }
                            >
                              {fields.map((f, j) => (
                                <option key={j} value={j}>
                                  {f}
                                </option>
                              ))}
                            </select>
                          </div>
                        )}
                      </section>
                    )
                  })}
                </div>
              </section>
            )}
            <div className="zm-pick">
              {preview.map((c) => (
                <section key={c.row.id}>
                  <label>
                    <input
                      type="checkbox"
                      checked={c.enabled}
                      onChange={(e) => patch(c, { enabled: e.target.checked })}
                    />
                    {c.row.paper.title} · {c.row.subject}
                  </label>
                  {c.enabled && c.source && (
                    <div className="zm-pick">
                      {fields.map((f, j) => (
                        <label key={j}>
                          {f}　
                          <select
                            value={c.choices[j]}
                            onChange={(e) =>
                              patch(c, { choices: c.choices.map((k, i) => (i === j ? e.target.value : k)) })
                            }
                          >
                            <option value="">
                              {mappedEntries(c.row.id, j).length ? '仅使用所选摘录' : '留空 / 补提'}
                            </option>
                            {c.source!.rows.flatMap((r, i) =>
                              r.paper.key !== c.row.paper.key
                                ? []
                                : r.cells.map((cell, k) => (
                                    <option
                                      key={i + ':' + k}
                                      value={i + ':' + k}
                                      disabled={!upgrade && !canReuse(cell)}
                                    >
                                      {r.subject} · {c.source!.fields[k]} · {states[cell.state]} ·{' '}
                                      {(cell.value || cell.reason)?.slice(0, 100)}
                                    </option>
                                  )),
                            )}
                          </select>
                          {!!mappedEntries(c.row.id, j).length && (
                            <small> ＋ {mappedEntries(c.row.id, j).length} 条摘录</small>
                          )}
                        </label>
                      ))}
                    </div>
                  )}
                  {c.enabled && !c.source && (
                    <small>
                      {evidence.some((e) => targets[e.id].row === c.row.id)
                        ? '已保存证据 · 待复核'
                        : c.row.paper.range
                          ? '材料范围限定，未复用其他来源'
                          : '无可用卡片，可手填或选择模型补提'}
                    </small>
                  )}
                </section>
              ))}
            </div>
          </>
        )}
      </fieldset>
    </ResearchModal>
  )
}
