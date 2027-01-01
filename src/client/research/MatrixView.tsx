import { WorkChat } from './KnowledgeChat'
import { useContext, useEffect, useRef, useState } from 'react'
import {
  decision,
  describe,
  modes,
  signed,
  type Binding,
  type Assessment,
  type MatrixReport,
  type MatrixWork,
} from '../../research/matrix'
import {
  canReuse,
  cardFor,
  proofsOf,
  quotesOf,
  distinctPapers,
  type Cell,
  replaceValue,
  states,
  type Work,
  type WorkRow,
  type View,
} from '../../research/work'
import { researchWork } from '../api'
import { normalizeIndexedText } from '../../zotero/indexedText'
import { makeRow, message, read, save, type Screen } from './workActions'
import { ModalCloseGuard, related, useWorkspace } from './Workspace'
import { MatrixMaterials } from './MatrixMaterials'
import { useWorkWindow } from './useWorkWindow'
import { reviewQueue, rowAction, canFill, type Drawer, type Position } from './matrixReview'
import { Inspector } from './Inspector'
import { ComparisonHistory, ComparisonPreview, MatrixExport, MatrixLog } from './ComparisonHistory'

const names = { ok: '可比较', wait: '待处理', out: '暂不纳入' }
type Panel = 'table' | 'wait' | 'records' | 'preview' | 'export' | 'rules' | 'log'
type Props = {
  w: MatrixWork
  view: View
  screen: Extract<Screen, { page: 'work' }>
  setView(v: View): void
  setWork(w: Work): void
}
const defaultSideWidth = 39

export function MatrixView({ w, view, screen, setView, setWork }: Props) {
  const ctx = useWorkspace()
  const [report, setReport] = useState<MatrixReport>()
  const updating = !!report && report.rev !== w.rev
  const [error, fail] = useState('')
  const [busy, setBusy] = useState(false)
  const [tick, reload] = useState(0)
  const missingEvidence =
    screen.evidence &&
    !w.rows.some((r) =>
      r.cells.some((c) =>
        proofsOf(c).some((q) => q.evidenceId === screen.evidence && q.evidenceRev === screen.evidenceRev),
      ),
    )
  const [panel, setPanel] = useState<Panel>(screen.record ? 'records' : view.waitOnly ? 'wait' : 'table')
  const [drawer, setDrawer] = useState<Drawer | undefined>(
    !screen.record && ((screen.evidence && !missingEvidence) || screen.field || view.review)
      ? 'cell'
      : undefined,
  )
  const [wide, expand] = useState(false)
  const [width, resize] = useState(defaultSideWidth)
  const desk = useRef<HTMLDivElement>(null)
  useWorkWindow(desk, wide)
  const [search, query] = useState(view.search ?? '')
  const dirty = useRef(false)
  const [discard, prompt] = useState<{ run: () => void }>()
  function navigate(run: () => void) {
    if (dirty.current) prompt({ run })
    else run()
  }
  const guard = useContext(ModalCloseGuard)
  useEffect(() => {
    if (!guard) return
    guard.current = () => {
      if (!busy) navigate(ctx.close)
    }
    return () => {
      guard.current = undefined
    }
  }, [guard, busy, ctx.close])
  const [record, choose] = useState(screen.record)
  const [sort, order] = useState(view.sort ?? 0)
  const table = useRef<HTMLDivElement>(null)
  const [notice, tell] = useState('')
  const pair = w.rule.mode === 'pair'
  const papers = distinctPapers(w)
  const row = w.rows.find((r) => r.id === view.row) ?? w.rows[0]
  const col = w.fields[view.col ?? 0] ? (view.col ?? 0) : 0
  const cell = row.cells[col]
  const binding = decision(row).links[col]
  const cards = related(ctx.entries, row.paper.key, 'card')
  const card = cardFor(cards, row.paper.key, { id: binding?.card })
  const results = report?.results ?? []
  const byId = new Map(results.map((r) => [r.id, r]))
  const current = byId.get(row.id)
  const good = results.filter((v) => v.state === 'ok')
  const scale = Math.max(20, ...good.map((v) => Math.ceil(Math.abs(v.delta ?? 0) / 10) * 10))
  const pending = results.filter((v) => v.state === 'wait')
  const filter = panel === 'wait' ? 'wait' : view.filter
  const visible = w.rows
    .filter((r) => {
      const v = byId.get(r.id)
      return (
        v &&
        (!filter || filter === v.state) &&
        [
          r.paper.title,
          r.paper.creators,
          r.paper.year,
          r.subject,
          v.study,
          v.reason,
          ...r.cells.map((c) => c.value),
        ]
          .join(' ')
          .toLowerCase()
          .includes(search.trim().toLowerCase())
      )
    })
    .sort((a, b) => {
      const x = byId.get(a.id)!,
        y = byId.get(b.id)!
      return (
        ['ok', 'wait', 'out'].indexOf(x.state) - ['ok', 'wait', 'out'].indexOf(y.state) ||
        sort * ((x.delta ?? 0) - (y.delta ?? 0))
      )
    })
  useEffect(() => {
    let live = true

    const change = (e: Event) => {
      if ((e as CustomEvent).detail === w.library) reload((n) => n + 1)
    }
    document.addEventListener('dsh-zotero:evidence-change', change)
    researchWork<MatrixReport>(w.library, { action: 'matrix-preview', id: w.id, rev: w.rev }).then(
      (data) => {
        if (live) setReport(data)
      },
      (e) => {
        if (live) {
          fail(message(e))
          setReport((previous) => (previous?.rev === w.rev ? previous : undefined))
        }
      },
    )
    return () => {
      live = false
      document.removeEventListener('dsh-zotero:evidence-change', change)
    }
  }, [w, tick])
  const queue = reviewQueue(visible, row, col)
  const full = panel === 'table' || panel === 'wait'
  const active = !!(full && drawer && current)
  const gridScroll = useRef<{ left: number; top: number; row: string }>()
  useEffect(() => {
    const grid = table.current
    if (!grid || !view.row) return
    if (!drawer && gridScroll.current) {
      const prior = gridScroll.current
      gridScroll.current = undefined
      grid.scrollLeft = prior.left
      if (prior.row === view.row) {
        grid.scrollTop = prior.top
        return
      }
    }
    const tr = grid.querySelector<HTMLTableRowElement>('tr[data-current=true]')
    if (!tr) return
    const cell = tr.cells[col + 1]
    const rect = grid.getBoundingClientRect()
    const y = tr.getBoundingClientRect()
    const header = grid.querySelector('thead')!.offsetHeight
    if (y.top < rect.top + header) grid.scrollTop += y.top - rect.top - header
    else if (y.bottom > rect.bottom)
      grid.scrollTop += Math.min(y.top - rect.top - header, y.bottom - rect.bottom + 12)
    if (drawer && cell) {
      const x = cell.getBoundingClientRect()
      const first = tr.cells[0],
        last = tr.cells[tr.cells.length - 1]
      const start = rect.left + (getComputedStyle(first).position === 'sticky' ? first.offsetWidth : 0)
      const end = rect.right - (getComputedStyle(last).position === 'sticky' ? last.offsetWidth : 0)
      if (x.left < start) grid.scrollLeft += x.left - start
      else if (x.right > end) grid.scrollLeft += Math.min(x.left - start, x.right - end)
    }
  }, [panel, view.row, col, drawer, report, width, wide])
  function focus(r: WorkRow, j: number, to: Drawer) {
    if (drawer === to && row.id === r.id && col === j && dirty.current) return
    navigate(() => {
      if (!drawer && table.current)
        gridScroll.current = { left: table.current.scrollLeft, top: table.current.scrollTop, row: r.id }
      setView({ ...view, row: r.id, col: j, review: true, search, sort, waitOnly: panel === 'wait' })
      setDrawer(to)
      fail('')
      tell('')
    })
  }
  function closeDrawer() {
    setDrawer(undefined)
    setView({ ...view, review: false, search, sort, waitOnly: panel === 'wait' })
  }
  function show(to: Panel) {
    navigate(() => {
      setDrawer(undefined)
      setPanel(to)
      const reset = to === 'table' || to === 'wait'
      if (reset) query('')
      setView({
        ...view,
        review: false,
        search: reset ? '' : search,
        sort,
        waitOnly: to === 'wait',
        filter: reset ? '' : view.filter,
      })
    })
  }
  async function act(task: () => Promise<void>) {
    if (busy) return
    fail('')
    tell('')
    setBusy(true)
    try {
      await task()
    } catch (e) {
      fail(message(e))
    } finally {
      setBusy(false)
    }
  }
  function persist(
    change: (r: WorkRow, n: MatrixWork) => void,
    after: Drawer | 'table' = 'table',
    next?: Position,
    source = row,
  ) {
    void act(async () => {
      const n = structuredClone(w)
      const r = n.rows.find((x) => x.id === source.id)!
      r.decision = decision(r)
      change(r, n)
      const saved = await save(n)
      dirty.current = false
      prompt(undefined)
      setWork(saved)
      if (after === 'table') closeDrawer()
      else focus(next?.row ?? source, next?.col ?? col, after)
      tell('已保存 · 版本 ' + saved.rev)
    })
  }
  function rename() {
    const name = window.prompt('新的名称', w.name)?.trim()
    if (!name || name === w.name) return
    void act(async () => {
      const n = structuredClone(w)
      n.name = name
      const saved = await save(n)
      setWork(saved)
      tell('已重命名')
    })
  }
  function fill(rows: WorkRow[]) {
    const list = distinctPapers({
      ...w,
      rows: rows.filter((r) => r.cells.some((c) => c.state === 'missing' && !c.locked)),
    })
    ctx.open({ page: 'plan', kind: 'matrix', work: w, papers: list, fill: true })
  }
  const refresh = () => ctx.open({ page: 'work', id: w.id })
  const issue =
    current?.issues.find((x) => x.col === col && x.next) ?? current?.issues.find((x) => x.col === col)
  const feedback = (
    <>
      {error && (
        <div role="alert">
          {error} <button onClick={() => navigate(refresh)}>重新读取</button>
        </div>
      )}
      {(busy || notice) && <small role="status">{busy ? '保存中…' : notice}</small>}
    </>
  )
  const move = (p: Position) => focus(p.row, p.col, 'cell')
  return (
    <fieldset disabled={busy || updating} className={'zw-editor zm' + (wide ? ' zm-expanded' : '')}>
      <div className="zm-desk" ref={desk}>
        <div className="zm-main">
          <div className="zw-bar">
            {!full && (
              <button
                className="link"
                onClick={() => {
                  show('table')
                  choose(undefined)
                  fail('')
                }}
              >
                ‹ 返回对照表
              </button>
            )}
            {screen.back && <button className="link" onClick={() => navigate(() =>
              ctx.open({ page: 'work', ...screen.back! }))}>返回精读发现</button>}
            {full&&<WorkChat work={w} visible={visible} activeRow={view.row} activeField={view.col===undefined?undefined:w.fields[col]}/>}
            <span style={{ flex: 1 }} />
            <button className="link" onClick={() => navigate(refresh)}>
              检查更新
            </button>
            <button className="link" onClick={() => show('rules')}>
              比较规则
            </button>
            <button className="link" onClick={() => show('log')}>
              处理记录
            </button>
            <button className="link" onClick={() => show('export')}>
              导出
            </button>
            <button className="link" onClick={() => expand(!wide)}>
              {wide ? '还原窗口' : '最大化'}
            </button>
          </div>
          <div className="zw-bar">
            <div style={{ flex: '1 1 300px' }}>
              <h2>{w.name}</h2>
              <small>
                {modes[w.rule.mode]} · {w.rule.unit} · {papers.length} 篇文献 /{' '}
                {new Set(results.map((v) => v.study)).size} 项研究 · 版本 {w.rev}
              </small>
            </div>
            <button onClick={rename}>重命名</button>
            <button
              onClick={() => navigate(() => ctx.open({ page: 'plan', kind: 'matrix', work: w, papers: [] }))}
            >
              ＋ 加入文献
            </button>
            <button className="primary" disabled={!report} onClick={() => show('preview')}>
              生成比较记录
            </button>
          </div>
          <div className="zw-bar zm-tabs">
            <button aria-pressed={panel === 'table'} onClick={() => show('table')}>
              对照表 {w.rows.length}
            </button>
            <button aria-pressed={panel === 'wait'} onClick={() => show('wait')}>
              待处理 {pending.length}
            </button>
            <button
              aria-pressed={panel === 'records'}
              onClick={() => {
                show('records')
                choose(undefined)
              }}
            >
              比较记录 {report?.records.length ?? 0}
            </button>
          </div>
          {missingEvidence && !screen.record && (
            <div role="alert">此版本的摘录仅用于历史版本，当前表已不再引用。</div>
          )}
          {!active && feedback}
          {!report && !error && <p role="status">检查卡片与长期证据…</p>}
          {report && full && (
            <>
              <div className="zw-bar">
                {Object.entries(names).map(([key, label]) => (
                  <span key={key} className={'zm-state ' + key}>
                    {results.filter((r) => r.state === key).length} {label}
                  </span>
                ))}
                <span style={{ flex: 1 }} />
                {!!pending.length && (
                  <button
                    disabled={!w.rows.some((r) => r.cells.some((c) => c.state === 'missing' && !c.locked))}
                    onClick={() => navigate(() => fill(w.rows))}
                  >
                    仅补缺失
                  </button>
                )}
                <input
                  type="search"
                  maxLength={500}
                  value={search}
                  onChange={(e) => query(e.target.value)}
                  placeholder="研究、年份、方法或条件"
                />
                {panel === 'table' && (
                  <select
                    aria-label="使用状态"
                    value={filter ?? ''}
                    onChange={(e) => setView({ ...view, filter: e.target.value, search, sort })}
                  >
                    <option value="">全部研究</option>
                    {Object.entries(names).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              <div ref={table} className="zw-table zm-grid">
                <table>
                  <thead>
                    <tr>
                      <th>研究 / 条件</th>
                      {w.fields.map((f) => (
                        <th key={f}>{f}</th>
                      ))}
                      {pair && (
                        <th>
                          <button
                            className="link"
                            onClick={() => order(sort === 0 ? 1 : sort === 1 ? -1 : 0)}
                          >
                            变化（百分点）{sort > 0 ? '↑' : sort < 0 ? '↓' : '↕'}
                          </button>
                        </th>
                      )}
                      <th>使用状态</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visible.map((r) => {
                      const v = byId.get(r.id)!
                      const action = rowAction(r, v)
                      const j = action.col
                      const hasCard = related(ctx.entries, r.paper.key, 'card').some(
                        (c) => !r.decision?.links[j] || r.decision.links[j]?.card === c.id,
                      )
                      return (
                        <tr key={r.id} data-current={view.row === r.id}>
                          <th scope="row">
                            {hasCard ? (
                              <button className="link" onClick={() => focus(r, j, 'mapping')}>
                                {r.paper.creators || r.paper.title} {r.paper.year}
                              </button>
                            ) : (
                              <b>
                                {r.paper.creators || r.paper.title} {r.paper.year}
                              </b>
                            )}
                            {r.paper.creators && <small title={r.paper.title}>{r.paper.title}</small>}
                            <small>
                              {r.subject}
                              {v.study !== r.paper.key ? ' · ' + v.study : ''}
                            </small>
                          </th>
                          {r.cells.map((c, k) => (
                            <td key={k}>
                              <button
                                aria-pressed={!!active && row.id === r.id && col === k}
                                onClick={() => focus(r, k, 'cell')}
                              >
                                <span className={pair ? 'zm-num' : ''}>{c.value || '—'}</span>
                                <small>
                                  {c.locked ? '已锁定 · ' : ''}
                                  {v.issues.find((u) => u.col === k)?.reason ??
                                    (c.value ? states[c.state] : c.reason)}
                                </small>
                              </button>
                            </td>
                          ))}
                          {pair && (
                            <td>
                              {v.delta === undefined ? (
                                '—'
                              ) : (
                                <button onClick={() => focus(r, 0, 'row')}>
                                  <b>{signed(v.delta)}</b>
                                  <span className="zm-track">
                                    <i
                                      style={{
                                        left: 50 + (Math.min(0, v.delta) * 50) / scale + '%',
                                        width: (Math.abs(v.delta) * 50) / scale + '%',
                                      }}
                                    />
                                  </span>
                                </button>
                              )}
                            </td>
                          )}
                          <td>
                            <span className={'zm-state ' + v.state}>{names[v.state]}</span>
                            <small>{v.reason}</small>
                          </td>
                          <td>
                            <RowActions
                              row={r}
                              action={action}
                              card={hasCard}
                              focus={focus}
                              exclude={(reason) =>
                                navigate(() =>
                                  persist(
                                    (x) => {
                                      x.decision!.excluded = reason
                                      x.decision!.checked = false
                                    },
                                    'table',
                                    undefined,
                                    r,
                                  ),
                                )
                              }
                            />
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
                {!visible.length && (
                  <p>
                    当前没有匹配项。
                    <button
                      onClick={() => {
                        show('table')
                      }}
                    >
                      显示全部
                    </button>
                  </p>
                )}
              </div>
              <div className="zw-bar">
                <small>
                  显示 {visible.length} / {w.rows.length} 行 · 点数值查出处，点作者查卡片
                </small>
                <span style={{ flex: 1 }} />
                <small>
                  {pair
                    ? w.fields[1] + ' − ' + w.fields[0] + ' · 中线为 0，左右各 ' + scale + ' 个百分点'
                    : w.rule.criteria}
                </small>
              </div>
              <div className="zm-note zm-summary">
                <b>全表已核实结果 · {good.length} 行可用（仅并排陈列）</b>
                <div>
                  {describe(
                    w,
                    results,
                    good.map((x) => x.id),
                  ).slice(0, 600)}
                </div>
              </div>
            </>
          )}
          {panel === 'log' && <MatrixLog w={w} />}
          {panel === 'rules' && (
            <section>
              <b>
                {modes[w.rule.mode]} · 分析单位：{w.rule.unit}
              </b>
              <p>{w.rule.criteria}</p>
              <p>比较列：{w.fields.join('、')}</p>
              {pair && (
                <p>
                  每格填写原文中的分子/分母或百分比（n=样本量），核实两端分析单位一致后，按第 2 列减第 1
                  列计算百分点。
                </p>
              )}
              <p>同一研究的多个报告可在使用设置填写相同的研究标识。相同条件存在多个候选时请注明取舍理由。</p>
              <p>规则是判定「条件可比」的依据；修改会复制成新表（名称加「· 新版」），原表和已有的比较记录保持不变。</p>
              <button onClick={() => ctx.open({ page: 'plan', kind: 'matrix', upgrade: w, papers })}>
                修改规则 · 另存为新版
              </button>
            </section>
          )}
          {report && panel === 'preview' && (
            <ComparisonPreview
              w={w}
              results={results}
              saved={(id) => {
                choose(id)
                show('records')
                reload((n) => n + 1)
                document.dispatchEvent(new CustomEvent('dsh-zotero:research-change', { detail: w.library }))
              }}
            />
          )}
          {report && panel === 'records' && (
            <ComparisonHistory target={record === screen.record ? screen : undefined} w={w} records={report.records} record={record} choose={choose} />
          )}
          {report && panel === 'export' && <MatrixExport w={w} report={report} />}
        </div>
        {active && drawer && current && (
          <>
            <div
              className="zm-grip"
              role="separator"
              tabIndex={0}
              aria-label="调整操作面板宽度"
              aria-orientation="vertical"
              aria-valuemin={28}
              aria-valuemax={55}
              aria-valuenow={Math.round(width)}
              onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
              onPointerMove={(e) => {
                if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
                const rect = desk.current!.getBoundingClientRect()
                resize(Math.max(28, Math.min(55, ((rect.right - e.clientX) * 100) / rect.width)))
              }}
              onDoubleClick={() => resize(defaultSideWidth)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                  e.preventDefault()
                  resize(Math.max(28, Math.min(55, width + (e.key === 'ArrowLeft' ? 2 : -2))))
                }
              }}
            />
            <div className="zm-side" role="region" aria-label="研究操作" style={{ flexBasis: width + '%' }}>
              <div className="zm-side-head">
                <div className="zw-bar">
                  <b title={row.paper.title}>{row.paper.title}</b>
                  <button
                    type="button"
                    className="link"
                    aria-label="收起操作面板"
                    title="收起操作面板"
                    onClick={() => navigate(closeDrawer)}
                  >
                    收起 <span aria-hidden="true">»</span>
                  </button>
                </div>
                <div className="zw-bar zm-tabs">
                  <button
                    aria-pressed={drawer === 'cell' || drawer === 'mapping'}
                    onClick={() => focus(row, col, 'cell')}
                  >
                    证据复核
                  </button>
                  <button
                    aria-pressed={drawer === 'fill' || drawer === 'extract'}
                    onClick={() => focus(row, col, 'fill')}
                  >
                    补充材料
                  </button>
                  <button aria-pressed={drawer === 'row'} onClick={() => focus(row, col, 'row')}>
                    使用设置
                  </button>
                </div>
                {feedback}
                {discard && (
                  <div className="zw-bar zm-discard" role="alert">
                    有未保存的修改
                    <button onClick={() => prompt(undefined)}>继续编辑</button>
                    <button
                      onClick={() => {
                        dirty.current = false
                        prompt(undefined)
                        discard.run()
                      }}
                    >
                      放弃修改
                    </button>
                  </div>
                )}
                {(drawer === 'cell' || drawer === 'mapping') && (
                  <div className="zw-bar">
                    <select
                      aria-label="复核字段"
                      value={col}
                      onChange={(e) => focus(row, Number(e.target.value), drawer)}
                    >
                      {w.fields.map((f, j) => (
                        <option key={j} value={j}>
                          {f} · {states[row.cells[j].state]}
                        </option>
                      ))}
                    </select>
                    {!cards.length && !w.archived && (
                      <button className="link" onClick={() => focus(row, col, drawer === 'mapping' ? 'cell' : 'mapping')}>
                        {drawer === 'mapping' ? '返回复核' : '补建精读卡片'}
                      </button>
                    )}
                    {card && (
                      <button
                        className="link"
                        aria-pressed={drawer === 'mapping'}
                        onClick={() => focus(row, col, drawer === 'mapping' ? 'cell' : 'mapping')}
                      >
                        {drawer === 'mapping' ? '返回复核' : '精读卡片'}
                      </button>
                    )}
                  </div>
                )}
              </div>
              {drawer === 'row' && (
                <RowSettings
                  key={row.id + ':' + w.rev}
                  w={w}
                  row={row}
                  result={current}
                  open={(j) => focus(row, j, 'cell')}
                  persist={persist}
                  dirty={dirty}
                />
              )}
              {drawer === 'cell' && (
                <Inspector
                  key={row.id + ':' + col + ':' + w.rev}
                  row={row}
                  col={col}
                  cell={cell}
                  work={w}
                  sync={() => focus(row, col, 'mapping')}
                  review={{
                    dirty,
                    navigate,
                    before: (
                      <>
                        {binding && !card && (
                          <button
                            disabled={cell.locked}
                            onClick={() =>
                              persist((r) => {
                                r.decision!.links[col] = null
                                r.cells[col] = replaceValue(cell, {
                                  ...cell,
                                  state: cell.value ? 'pending' : 'missing',
                                })
                              }, 'cell')
                            }
                          >
                            解除失效卡片映射并重新复核
                          </button>
                        )}
                        {issue && (
                          <section>
                            <h3>卡片映射检查</h3>
                            <b>{issue.reason}</b>
                            {issue.next && (
                              <>
                                <p>
                                  矩阵：{cell.value || '—'} · {states[cell.state]} → 卡片：
                                  {issue.next.value || '—'} · {states[issue.next.state]}
                                </p>
                                <blockquote>{normalizeIndexedText(quotesOf(issue.next)) || issue.next.reason}</blockquote>
                                <button
                                  disabled={cell.locked}
                                  onClick={() =>
                                    persist((r) => {
                                      r.cells[col] = replaceValue(r.cells[col], {
                                        ...issue.next!,
                                        locked: false,
                                      })
                                      r.decision!.links[col] = issue.ref!
                                    }, 'row')
                                  }
                                >
                                  采用卡片更新
                                </button>
                              </>
                            )}
                          </section>
                        )}
                      </>
                    ),
                    previous: queue.previous ? () => move(queue.previous!) : undefined,
                    skip: queue.next ? () => move(queue.next!) : undefined,
                    done: queue.done,
                    total: queue.total,
                    extract: () => focus(row, col, 'extract'),
                    confirm: (fn) =>
                      persist(
                        (r) => {
                          r.cells[col] = fn(r.cells[col])
                        },
                        queue.next ? 'cell' : 'row',
                        queue.next,
                      ),
                  }}
                  change={(fn) =>
                    persist((r) => {
                      r.cells[col] = fn(r.cells[col])
                    }, 'cell')
                  }
                />
              )}
              {(drawer === 'fill' || drawer === 'extract') && (
                <MatrixMaterials
                  key={row.id + ':' + drawer + ':' + col + ':' + w.rev}
                  w={w}
                  row={row}
                  target={drawer === 'extract' ? col : undefined}
                  cancel={() => focus(row, col, 'cell')}
                  apply={(fn, j) => persist(fn, 'cell', { row, col: j })}
                />
              )}
              {drawer === 'mapping' && card && (
                <Mapping
                  key={row.id + ':' + col + ':' + card.id}
                  id={card.id}
                  row={row}
                  col={col}
                  field={w.fields[col]}
                  link={binding}
                  openFinding={(ref) => ctx.open({ page: 'work', id: ref.card, row: ref.row, field: ref.field,
                    back: { id: w.id, row: row.id, field: w.fields[col] } })}
                  sync={(ref) =>
                    void act(async () => {
                      const saved = await researchWork<MatrixWork>(w.library, {
                        action: 'matrix-sync',
                        id: w.id,
                        rev: w.rev,
                        row: row.id,
                        field: w.fields[col],
                        card: ref.card,
                        cardRev: ref.rev,
                        cardRow: ref.row,
                        cardField: ref.field,
                      })
                      setWork(saved)
                      setDrawer('cell')
                      tell('已同步至精读卡片，原值已保留在修订历史中')
                      document.dispatchEvent(
                        new CustomEvent('dsh-zotero:research-change', { detail: w.library }),
                      )
                    })
                  }
                  apply={(next, link) =>
                    persist((r) => {
                      r.cells[col] = replaceValue(r.cells[col], { ...next, locked: false })
                      r.decision!.links[col] = link
                    }, 'cell')
                  }
                />
              )}

              {drawer === 'mapping' && !card && (
                cards.length || w.archived ? <p>请先检查卡片映射或归档状态。</p> :
                <CreateCard key={row.paper.key + w.rev} w={w} paper={row.paper.key} results={results}
                  create={picks => void act(async () => {
                    const result = await researchWork<{ card: Work; matrix: MatrixWork }>(w.library, {
                      action: 'card-from-matrix', id: w.id, rev: w.rev, paper: row.paper.key, picks,
                    })
                    setWork(result.matrix)
                    document.dispatchEvent(new CustomEvent('dsh-zotero:research-change', { detail: w.library }))
                    ctx.open({ page: 'work', id: result.card.id, row: result.card.rows[0].id,
                      field: picks[0].field, back: { id: w.id, row: row.id, field: w.fields[col] } })
                  })} />
              )}
            </div>
          </>
        )}
      </div>
    </fieldset>
  )
}

function RowActions({
  row,
  action,
  card,
  focus,
  exclude,
}: {
  row: WorkRow
  action: ReturnType<typeof rowAction>
  card: boolean
  focus: (row: WorkRow, col: number, to: Drawer) => void
  exclude: (reason: string) => void
}) {
  const [reason, input] = useState('')
  const more = useRef<HTMLDivElement>(null)
  function toggle(trigger: HTMLButtonElement) {
    const menu = more.current!
    menu.popover = 'auto'
    menu.togglePopover()
    if (!menu.matches(':popover-open')) return
    const rect = trigger.getBoundingClientRect()
    menu.style.left = Math.max(6, rect.right - menu.offsetWidth) + 'px'
    menu.style.top =
      Math.max(
        6,
        rect.bottom + menu.offsetHeight + 6 < window.innerHeight
          ? rect.bottom + 4
          : rect.top - menu.offsetHeight - 4,
      ) + 'px'
  }
  const missing = row.cells.findIndex(canFill)
  function open(to: Drawer, col = action.col) {
    if (more.current?.popover) more.current.hidePopover()
    focus(row, col, to)
  }
  return (
    <div className="zm-actions">
      <button className="link" onClick={() => open(action.drawer)}>
        {action.label}
      </button>
      <button
        className="link"
        aria-label="更多行操作"
        title="更多操作"
        onClick={(e) => toggle(e.currentTarget)}
      >
        ···
      </button>
      <div
        className="zm-more"
        ref={more}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation()
            more.current!.hidePopover()
          }
        }}
      >
        <button className="link" onClick={() => open('cell')}>
          证据复核
        </button>
        {missing >= 0 && (
          <button className="link" onClick={() => open('fill', missing)}>
            补充材料
          </button>
        )}
        {card && (
          <button className="link" onClick={() => open('mapping')}>
            精读卡片
          </button>
        )}
        <button className="link" onClick={() => open('row')}>
          使用设置
        </button>
        {!row.decision?.excluded && (
          <>
            <input
              placeholder="不纳入理由"
              maxLength={1000}
              value={reason}
              onChange={(e) => input(e.target.value)}
            />
            <button
              disabled={!reason.trim()}
              onClick={() => {
                more.current!.hidePopover()
                exclude(reason.trim())
              }}
            >
              暂不纳入
            </button>
          </>
        )}
      </div>
    </div>
  )
}

function RowSettings({
  w,
  row,
  result,
  open,
  persist,
  dirty,
}: {
  dirty: { current: boolean }
  w: MatrixWork
  row: WorkRow
  result: Assessment
  open: (col: number) => void
  persist: (fn: (row: WorkRow, n: MatrixWork) => void, after?: Drawer | 'table') => void
}) {
  const d = decision(row)
  const [study, setStudy] = useState(d.study)
  const [subject, setSubject] = useState(row.subject)
  const [why, explain] = useState(d.rationale)
  const [excluded, exclude] = useState(d.excluded)
  const [extra, add] = useState('')
  const changed = study.trim() !== d.study || subject.trim() !== row.subject
  useEffect(() => {
    dirty.current = changed || why !== d.rationale || excluded !== d.excluded || !!extra
    return () => {
      dirty.current = false
    }
  }, [changed, why, excluded, extra])
  const canCheck = result.reason === '待核对比较条件' || result.state === 'ok'
  function store(checked: boolean, out: string) {
    persist(
      (r) => {
        r.subject = subject.trim()
        r.decision = { ...d, study: study.trim(), rationale: why.trim(), checked, excluded: out }
      },
      changed ? 'row' : 'table',
    )
  }
  return (
    <>
      <div className="zm-side-scroll zw-inspector">
        <header>
          <h3>纳入条件与判断</h3>
          <div>{w.rule.criteria} · 分析单位：{w.rule.unit}</div>
          <small>{names[result.state]} · {result.reason}</small>
        </header>
        <section>
          <details open={result.state === 'ok'}>
            <summary>查看各字段依据</summary>
            {w.fields.map((f, j) => {
              const c = row.cells[j]
              return (
                <section key={j}>
                  <button className="link" onClick={() => open(j)}>
                    {f} · {c.value || c.reason} · {states[c.state]} ›
                  </button>
                  {proofsOf(c).map((q, i) => (
                    <div key={i}>
                      <small>{q.label}</small>
                      <blockquote>{normalizeIndexedText(q.quote)}</blockquote>
                    </div>
                  ))}
                </section>
              )
            })}
          </details>
          {result.delta !== undefined && (
            <b>
              {row.cells[1].value} − {row.cells[0].value} → {signed(result.delta)} 个百分点
            </b>
          )}
        </section>
        <section>
          <h3>研究标识与条件</h3>
          <label>
            研究标识{' '}
            <input
              value={study}
              list="zm-studies"
              onChange={(e) => setStudy(e.target.value)}
              maxLength={200}
            />
          </label>
          <datalist id="zm-studies">
            {[...new Set(w.rows.map((x) => decision(x).study))].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </datalist>
          <small>同一研究的报告填写相同标识并说明依据。同一研究的模型、时间点或亚组分别设置条件。</small>
          <label>
            本行条件 <input value={subject} maxLength={200} onChange={(e) => setSubject(e.target.value)} />
          </label>
          <label>
            关联与取舍依据{' '}
            <input
              className="zm-wide"
              maxLength={1000}
              value={why}
              onChange={(e) => explain(e.target.value)}
            />
          </label>
          {changed && <small>请先保存条件，再核对是否存在重复结果。</small>}
          {!d.excluded && (
            <div className="zw-bar">
              <input
                placeholder="暂不纳入的理由（必填）"
                maxLength={1000}
                value={excluded}
                onChange={(e) => exclude(e.target.value)}
              />
              <button
                disabled={changed || !excluded.trim() || !!extra}
                onClick={() => store(false, excluded.trim())}
              >
                暂不纳入
              </button>
            </div>
          )}
        </section>
        <section>
          <h3>新增研究条件</h3>
          <div className="zw-bar">
            <input
              value={extra}
              placeholder="新模型、时间点或亚组"
              maxLength={200}
              onChange={(e) => add(e.target.value)}
            />
            <button
              disabled={!extra.trim() || changed || why !== d.rationale || excluded !== d.excluded}
              onClick={() =>
                persist((r, n) => {
                  const other = makeRow(n, r.paper, extra.trim())
                  other.decision = { ...decision(other), study: d.study, rationale: d.rationale }
                  n.rows.push(other)
                })
              }
            >
              拆分为新条件行
            </button>
          </div>
        </section>
      </div>
      <div className="zw-bar zm-side-actions">
        <button
          disabled={!study.trim() || !subject.trim() || !!extra || excluded !== d.excluded}
          onClick={() => store(false, d.excluded)}
        >
          保存条件
        </button>
        {d.excluded ? (
          <button disabled={changed || !!extra} onClick={() => store(false, '')}>
            恢复纳入检查
          </button>
        ) : d.checked ? (
          <button disabled={changed || !!extra} onClick={() => store(false, '')}>
            退回待处理
          </button>
        ) : (
          <button
            className="primary"
            disabled={changed || !canCheck || !!extra || !!excluded}
            onClick={() => store(true, '')}
          >
            确认条件并纳入
          </button>
        )}
      </div>
    </>
  )
}

function Mapping({
  id,
  row,
  col,
  field,
  link,
  openFinding,
  apply,
  sync,
}: {
  id: string
  row: WorkRow
  col: number
  field: string
  link: Binding | null
  openFinding(ref: Binding): void
  apply: (c: Cell, l: Binding | null) => void
  sync: (ref: Binding) => void
}) {
  const ctx = useWorkspace()
  const [card, set] = useState<Work>()
  const [error, fail] = useState('')
  const [choice, choose] = useState('')
  const cell = row.cells[col]
  useEffect(() => {
    let live = true
    read(ctx.library, id).then(
      ({ work }) => {
        if (!live) return
        set(work)
        const i = work.rows.findIndex((r) => (link ? r.id === link.row : r.subject === row.subject))
        const j = work.fields.indexOf(link?.field ?? field)
        if (i >= 0 && j >= 0) choose(i + ':' + j)
      },
      (e) => fail(message(e)),
    )
    return () => {
      live = false
    }
  }, [id, ctx.library])
  const [i, j] = choice.split(':').map(Number)
  const selected = card?.rows[i]?.cells[j]
  const ref =
    card && selected ? { card: id, rev: card.rev, row: card.rows[i].id, field: card.fields[j] } : null
  return (
    <>
      <div className="zm-side-scroll zw-inspector">
        <header>
          <h3>精读卡片 · {card?.name}</h3>
          <p>
            本表 {row.subject} / {field} · {cell.value || '空'} · {states[cell.state]}
          </p>
          {error && <p role="alert">{error}</p>}
        </header>
        <section>
          <h3>卡片字段与依据</h3>
          <select value={choice} aria-label="卡片发现" onChange={(e) => choose(e.target.value)}>
            <option value="">选择卡片中的实验与字段</option>
            {card?.rows.flatMap((r, x) =>
              r.cells.map((v, y) => (
                <option key={x + ':' + y} value={x + ':' + y}>
                  {r.subject} · {card.fields[y]} · {states[v.state]} · {(v.value || v.reason)?.slice(0, 100)}
                </option>
              )),
            )}
          </select>
          {selected && (
            <>
              <p>卡片当前值：{selected.value || selected.reason}</p>
              <blockquote>{normalizeIndexedText(quotesOf(selected))}</blockquote>
              {ref && <button className="link" onClick={() => openFinding(ref)}>打开卡片对应发现</button>}
            </>
          )}
        </section>
        <section>
          <h3>同步范围</h3>
          <p>请核对两侧字段定义和条件。只改动所选位置，原值将进入修订历史。</p>
          {card && (
            <details>
              <summary>查看整张卡片</summary>
              {card.rows.map((r) => (
                <section key={r.id}>
                  <b>{r.subject}</b>
                  {r.cells.map((c, k) => (
                    <p key={k}>
                      {card.fields[k]} · {c.value || c.reason}
                    </p>
                  ))}
                </section>
              ))}
            </details>
          )}
        </section>
      </div>
      <div className="zw-bar zm-side-actions">
        <button
          disabled={!selected || !canReuse(selected) || cell.locked}
          onClick={() => apply(selected!, ref)}
        >
          采用卡片发现
        </button>
        <button
          disabled={!ref || !selected || selected.locked || cell.locked || !canReuse(cell)}
          onClick={() => ref && sync(ref)}
        >
          确认写回卡片
        </button>
        {link && (
          <button
            disabled={cell.locked}
            onClick={() => apply({ ...cell, state: cell.value ? 'pending' : 'missing' }, null)}
          >
            解除映射
          </button>
        )}
      </div>
    </>
  )
}

type PickedFinding = { row: string; field: string }
function CreateCard({ w, paper, results, create }: {
  w: MatrixWork; paper: string; results: Assessment[]; create(picks: PickedFinding[]): void
}) {
  const [selected, set] = useState<string[]>([])
  const options = w.rows.filter(r => r.paper.key === paper).flatMap(r => {
    const result = results.find(v => v.id === r.id)
    return r.cells.flatMap((c, j) => result && c.state === 'confirmed' && canReuse(c) &&
      !c.locked && !r.decision?.links[j] && !result.issues.some(v => v.col === j)
      ? [{ key: JSON.stringify([r.id, j]), subject: r.subject, value: c.value, row: r.id, field: w.fields[j] }]
      : [])
  })
  const picks = options.filter(o => selected.includes(o.key)).map(({ row, field }) => ({ row, field }))
  return <div className="zm-side-scroll zw-inspector">
    <h3>从本文补建精读卡片</h3>
    <p>仅列出出处有效、未锁定、尚未关联的已确认发现。保留实验条件和出处，不复制矩阵的纳入判断。</p>
    {!options.length && <p>暂无可复用发现，请先复核原文或检查锁定与关联状态。</p>}
    {options.map(o => <section key={o.key}><label>
      <input type="checkbox" checked={selected.includes(o.key)} onChange={e =>
        set(e.target.checked ? [...selected, o.key] : selected.filter(k => k !== o.key))} />
      {o.subject} · {o.field}
    </label><p>{o.value}</p></section>)}
    <p>创建后将关联所选位置。其余字段可在卡片中点「仅补缺失」，不会自动调用模型。</p>
    <button className="primary" disabled={!picks.length} onClick={() => create(picks)}>创建并关联 · {picks.length} 项</button>
  </div>
}
