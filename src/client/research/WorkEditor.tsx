import { useWorkWindow } from './useWorkWindow'
import { WorkChat } from './KnowledgeChat'
import { MatrixView } from './MatrixView'
import type { MatrixWork } from '../../research/matrix'
import { Inspector } from './Inspector'
import { useEffect, useRef, useState } from 'react'
import {
  canReuse,
  cardFor,
  proofsOf,
  quotesOf,
  distinctPapers,
  emptyCell,
  replaceValue,
  stateLabel,
  states,
  summaries,
  type Cell,
  type Work,
  type WorkRow,
  type View,
} from '../../research/work'
import { labels, makeRow, message, read, save, type Screen, type Model } from './workActions'
import { related, useWorkspace } from './Workspace'
import { ModelPicker } from './WorkPlan'
import { backupJson, csv, download, noteHtml, workbook, workText } from './workExport'
import { createNote, fetchNoteRaw, researchWork, updateNote } from '../api'

type FindingUse = {
  id: string; name: string; row: string; subject: string; field: string
  record?: string; created?: number; sourceRev: number; sourceRow: string; sourceField: string
}
type Change = { row: string; col: number; next: Cell; card: Work; sourceRow: WorkRow; sourceCol: number }
type EditorScreen = Extract<Screen, { page: 'work' }>
const label = stateLabel

export function WorkEditor({ screen }: { screen: EditorScreen }) {
  const ctx = useWorkspace()
  const [work, setWork] = useState<Work>(),
    [error, fail] = useState(''),
    [busy, status] = useState('')
  const [uses, setUses] = useState<FindingUse[]>([])
  useEffect(() => {
    if (work?.kind !== 'card') return
    const controller = new AbortController()
    researchWork<FindingUse[]>(ctx.library, { action: 'finding-uses', id: work.id }, controller.signal)
      .then(setUses, e => { if (!controller.signal.aborted) fail(message(e)) })
    return () => controller.abort()
  }, [ctx.library, work?.kind, work?.id, work?.rev])
  const [view, viewSet] = useState<View>({})
  const [tick, reload] = useState(0)
  const [search, query] = useState('')
  const [panel, show] = useState('')
  const [updates, changes] = useState<Change[]>([])
  const [model, choose] = useState<Model>()
  const [analysis, answer] = useState('')
  const [entry, input] = useState('')
  const [info, tell] = useState('')
  const [note, setNote] = useState<{ key: string; version: number | null }>()
  const receipt = 'dsh-zotero-note:' + ctx.library + ':' + screen.id
  const editor = useRef<HTMLFieldSetElement>(null)
  useWorkWindow(editor, work?.kind !== 'card')
  const table = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let live = true
    setWork(undefined)
    fail('')
    read(ctx.library, screen.id).then(
      ({ work: w, view: v }) => {
        if (!live) return
        const matches = (c: Cell, i: number) =>
          proofsOf(c).some((q) => q.evidenceId === screen.evidence && q.evidenceRev === screen.evidenceRev) &&
          (!screen.field || w.fields[i] === screen.field)
        const hit =
          screen.evidence && w.rows.find((r) => (!screen.row || r.id === screen.row) && r.cells.some(matches))
        const target =
          hit ||
          w.rows.find(
            (r) =>
              (!screen.row || r.id === screen.row) &&
              (!screen.paper || r.paper.key === screen.paper) &&
              (!screen.subject || r.subject === screen.subject),
          )
        const j = hit ? hit.cells.findIndex(matches) : w.fields.indexOf(screen.field ?? '')
        if (target && (hit || screen.row || screen.paper || screen.subject))
          v = {
            ...v,
            row: target.id,
            review: false,
            search: '',
            waitOnly: false,
            filter: '',
            hidden: j < 0 ? v.hidden : v.hidden?.filter((f) => f !== w.fields[j]),
          }
        if (j >= 0) v.col = j
        viewSet(v)
        setWork(w)
        setNote(undefined)
        if (w.kind === 'card') {
          let value
          try { value = JSON.parse(localStorage.getItem(receipt) ?? 'null') } catch {}
          void researchWork<typeof note>(ctx.library, { action: 'note-receipt', id: w.id, value, seed: true })
            .then(v => { if (live) setNote(v ?? undefined) }, e => { if (live) fail(message(e)) })
        }
      },
      (e) => {
        if (live) fail(message(e))
      },
    )
    return () => {
      live = false
    }
  }, [ctx.library, screen.id, tick])
  useEffect(() => {
    if (!work) return
    void researchWork(work.library, { action: 'open', id: work.id, rev: work.rev, view }).catch((e) =>
      fail(message(e)),
    )
    table.current
      ?.querySelector('[aria-pressed="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [work, view])
  async function act(text: string, fn: () => Promise<void>) {
    if (busy) return
    status(text)
    fail('')
    tell('')
    try {
      await fn()
    } catch (e) {
      fail(message(e))
    } finally {
      status('')
    }
  }
  useEffect(() => {
    if (work?.kind !== 'card') return
    let live = true
    let sequence = 0
    const refresh = (event: Event) => {
      if ((event as CustomEvent).detail !== ctx.library) return
      const current = ++sequence
      void researchWork<typeof note>(ctx.library,{action:'note-receipt',id:work.id})
        .then(v=>{if(live && current===sequence) setNote(v ?? undefined)},e=>{if(live) fail(message(e))})
      read(ctx.library, work.id).then(({ work: fresh }) => {
        if (live && current === sequence && fresh.rev === work.rev) setWork(fresh)
      }, e => { if (live) fail(message(e)) })
    }
    document.addEventListener('dsh-zotero:evidence-change', refresh)
    return () => {
      live = false
      document.removeEventListener('dsh-zotero:evidence-change', refresh)
    }
  }, [ctx.library, work?.kind, work?.id, work?.rev])
  function persist(change: (next: Work) => void) {
    if (!work) return
    const next = structuredClone(work)
    change(next)
    void act('保存中', async () => {
      setWork(await save(next))
      answer('')
      show('')
      changes([])
      input('')
      tell('已保存')
    })
  }
  function mutate(rowId: string, col: number, update: (c: Cell) => Cell) {
    persist((next) => {
      const row = next.rows.find((r) => r.id === rowId)!
      row.cells[col] = update(row.cells[col])
    })
  }
  if (!work)
    return error ? (
      <p role="alert">
        {error} <button onClick={() => reload((t) => t + 1)}>重试</button>
      </p>
    ) : (
      <p role="status">读取中…</p>
    )
  const outdated=ctx.entries.some(w=>w.id===work.id&&w.rev>work.rev)
  const updateNotice=outdated ? <div role="alert">知识库已有较新版本，当前编辑内容已保留。<button onClick={()=>reload(n=>n+1)}>放弃本地编辑并重新读取</button></div>:null
  if (work.rule)
    return (
      <>{updateNotice}<MatrixView w={work as MatrixWork} screen={screen} view={view} setView={viewSet} setWork={setWork} /></>
    )
  const w = work,
    card = w.kind === 'card',
    stat = summaries(w),
    papers = distinctPapers(w)
  const sourceCard = (r: WorkRow) => cardFor(ctx.entries, r.paper.key)
  const rows = w.rows.filter(
    (r) =>
      (!view.filter || r.cells.some((c) => label(c) === view.filter)) &&
      [r.paper.title, r.paper.year, r.paper.creators, r.subject, ...r.cells.map((c) => c.value)]
        .join(' ')
        .toLowerCase()
        .includes(search.trim().toLowerCase()),
  )
  if (view.sort !== undefined) {
    const col = view.sort
    rows.sort((a, b) => a.cells[col].value.localeCompare(b.cells[col].value, 'zh', { numeric: true }))
  }
  if (view.grouped) rows.sort((a, b) => a.paper.key.localeCompare(b.paper.key))
  const cols = w.fields.map((_, j) => j).filter((j) => !view.hidden?.includes(w.fields[j]))
  const row = rows.find((r) => r.id === view.row) ?? rows[0]
  const col = cols.includes(view.col ?? -1) ? view.col! : cols[0]
  const currentSource = !card && row ? sourceCard(row) : undefined
  const cell = row?.cells[col]
  const links = uses.filter(u => u.sourceRow === row?.id && u.sourceField === w.fields[col])
  const focus = (r: WorkRow, j: number) => {
    show('')
    viewSet({ ...view, row: r.id, col: j })
  }
  function rename() {
    const name = window.prompt('新的名称', w.name)?.trim()
    if (!name || name === w.name) return
    persist((next) => { next.name = name })
  }
  const flip = (id: string) => {
    show(panel === id ? '' : id)
    input('')
    fail('')
    answer('')
  }
  const jump = (id: string, r: WorkRow, j: number) =>
    ctx.open({ page: 'work', id, paper: r.paper.key, subject: r.subject, field: w.fields[j] })
  const matches = async (r: WorkRow, target: Work): Promise<Change[]> => {
    if (target.instruction !== w.instruction) return []
    const sourceRow = target.rows.find((s) => s.paper.key === r.paper.key && s.subject === r.subject)
    if (!sourceRow) return []
    return w.fields.flatMap((field, j) => {
      const sourceCol = target.fields.indexOf(field),
        next = sourceRow.cells[sourceCol]
      if (!next) return []
      return [{ row: r.id, col: j, next, card: target, sourceRow, sourceCol }]
    })
  }
  async function check(reverse = false) {
    const list: Change[] = [],
      cache = new Map<string, Work>()
    for (const r of reverse ? [row] : w.rows) {
      const source = sourceCard(r)
      if (!source) continue
      const target = cache.get(source.id) ?? (await read(ctx.library, source.id)).work
      cache.set(source.id, target)
      for (const c of await matches(r, target)) {
        const current = r.cells[c.col]
        if (reverse && c.col !== col) continue
        if (!canReuse(reverse ? current : c.next)) continue
        if (
          c.next.value !== current.value ||
          c.next.state !== current.state ||
          JSON.stringify(proofsOf(current)) !== JSON.stringify(proofsOf(c.next))
        )
          list.push(c)
      }
    }
    changes(list)
    show(reverse ? 'sync' : 'updates')
  }
  async function writeNote(update: boolean) {
    const parentItem = papers[0].key
    const html = noteHtml(w)
    if (update) {
      if (!note?.version) throw Error('无法验证旧笔记版本，请另存')
      const remote = await fetchNoteRaw(note.key, undefined, ctx.library)
      if (remote.version !== note.version || remote.parentItem !== parentItem)
        throw Error('Zotero 笔记已变化，未覆盖。请核对后另存。')
    }
    const result =
      update && note?.version
        ? await updateNote({ key: note.key, version: note.version, note: html, library: ctx.library })
        : await createNote({ parentItem, note: html, library: ctx.library })
    setNote(result)
    show('')
    tell('已写入子笔记 ' + result.key)
    try {
      await researchWork(ctx.library, { action: 'note-receipt', id: w.id, value: result })
    } catch {
      tell('笔记已写入，无法保存回执，请勿重复操作')
    }
  }
  const evidenceRows = rows
    .map((r, i) => ({
      id: i + 1,
      paper: r.paper.title,
      condition: r.subject,
      facts: cols.flatMap((j) => {
        const c = r.cells[j]
        return c.state === 'confirmed' && c.proof
          ? [{ field: w.fields[j], value: c.value, quote: quotesOf(c) }]
          : []
      }),
    }))
    .filter((r) => r.facts.length)
  return (
    <fieldset ref={editor} className={card ? 'zw-editor zw-card' : 'zw-editor'} disabled={!!busy}>
      <div className="zw-bar">
        {screen.back && (
          <button onClick={() => ctx.open({ page: 'work', id: screen.back!.id, row: screen.back!.row, field: screen.back!.field })}>
            返回对照行
          </button>
        )}
        {screen.evidence &&
          !w.rows.some((r) =>
            r.cells.some((c) =>
              proofsOf(c).some(
                (q) => q.evidenceId === screen.evidence && q.evidenceRev === screen.evidenceRev,
              ),
            ),
          ) && <small>当前版本已不再使用该摘录，请查看修订历史。</small>}
        <small>
          {labels[w.kind]} · {papers.length} 篇 · {w.rows.length} 行 · 已确认 {stat.confirmed}/{stat.total} ·
          缺失 {stat.missing}
        </small>
      </div>
      <div className="zw-bar">
        {updateNotice}
        <WorkChat work={w} visible={rows} activeRow={view.row} activeField={view.col===undefined?undefined:w.fields[col]} columns={cols.map(j=>w.fields[j])}/>
        {card ? (
          <>
            <button onClick={() => ctx.open({ page: 'add', papers })}>加入证据矩阵</button>
            <button onClick={() => ctx.open({ page: 'list', kind: 'matrix', key: papers[0].key })}>
              关联矩阵 · {related(ctx.entries, papers[0].key, 'matrix').length}
            </button>
            <button onClick={() => flip('note')}>写入 Zotero 笔记</button>
          </>
        ) : (
          <>
            <button
              className="primary"
              onClick={() => ctx.open({ page: 'plan', kind: 'matrix', upgrade: w, papers })}
            >
              旧表另存新版
            </button>
            <button onClick={() => ctx.open({ page: 'plan', kind: 'matrix', work: w, papers: ctx.papers })}>
              增补文献
            </button>
            <button onClick={() => void act('读取卡片', () => check())}>检查卡片更新</button>
            <button onClick={() => flip('compare')}>AI 对比</button>
          </>
        )}
        <button
          onClick={() =>
            ctx.open({
              page: 'plan',
              kind: w.kind,
              work: w,
              fill: true,
              papers: papers.filter((p) =>
                w.rows.some(
                  (r) => r.paper.key === p.key && r.cells.some((c) => c.state === 'missing' && !c.locked),
                ),
              ),
            })
          }
          disabled={!stat.missing}
        >
          仅补缺失
        </button>
        <button onClick={() => flip('fields')}>字段与行</button>
        <button onClick={rename}>重命名</button>
        <button onClick={() => flip('export')}>导出</button>
        {!card && <button onClick={ctx.close}>关闭</button>}
      </div>
      {error && (
        <p role="alert">
          {error} <button onClick={() => reload((n) => n + 1)}>重新读取</button>
        </p>
      )}
      {(busy || info) && <small role="status">{busy || info}</small>}
      {panel === 'note' && (
        <section>
          <b>预览 · 将写入本文的子笔记</b>
          <pre>{workText(w)}</pre>
          <div className="zw-bar">
            {!!note?.version && (
              <button onClick={() => void act('写入中', () => writeNote(true))}>更新上次笔记</button>
            )}
            <button className="primary" onClick={() => void act('写入中', () => writeNote(false))}>
              {note ? '另存新笔记' : '确认新建笔记'}
            </button>
          </div>
        </section>
      )}
      {panel === 'fields' && (
        <section>
          <div className="zw-bar">
            {w.fields.map((f, j) => (
              <label key={j}>
                <input
                  type="checkbox"
                  checked={cols.includes(j)}
                  disabled={cols.includes(j) && cols.length === 1}
                  onChange={(e) =>
                    viewSet({
                      ...view,
                      hidden: e.target.checked
                        ? view.hidden?.filter((h) => h !== f)
                        : [...(view.hidden ?? []), f],
                    })
                  }
                />
                {f}
              </label>
            ))}
          </div>
          <div className="zw-bar">
            <input
              placeholder="新字段或实验条件"
              maxLength={80}
              value={entry}
              onChange={(e) => input(e.target.value)}
            />
            <button
              disabled={!entry.trim() || w.fields.includes(entry.trim())}
              onClick={() =>
                persist((n) => {
                  n.fields.push(entry.trim())
                  for (const r of n.rows) r.cells.push(emptyCell())
                })
              }
            >
              新增字段
            </button>
            <button
              disabled={
                !row ||
                !entry.trim() ||
                w.rows.some((r) => r.paper.key === row?.paper.key && r.subject === entry.trim())
              }
              onClick={() => persist((n) => n.rows.push(makeRow(n, row.paper, entry.trim())))}
            >
              为当前论文新增实验行
            </button>
          </div>
        </section>
      )}
      {panel === 'export' && (
        <section>
          <small>
            当前筛选 {rows.length} 行 · {cols.length} 个字段。JSON 包括全部行、出处与修订。
          </small>
          <div className="zw-bar">
            <button onClick={() => download(w.name + '.txt', workText(w, rows))}>文本</button>
            <button onClick={() => download(w.name + '.csv', csv(w, rows, cols))}>CSV</button>
            <button onClick={() => download(w.name + '.xlsx', workbook(w, rows, cols))}>Excel</button>
            <button
              onClick={() => download(w.name + '.json', backupJson(w))}
            >
              JSON
            </button>
          </div>
        </section>
      )}
      {panel === 'compare' && (
        <section>
          <div className="zw-bar">
            <ModelPicker value={model} onChange={choose} />
            <button
              disabled={!model || evidenceRows.length < 2}
              onClick={() =>
                void act('对比中', async () =>
                  answer(
                    await researchWork<string>(ctx.library, {
                      action: 'compare',
                      ...model,
                      data: JSON.stringify(evidenceRows),
                    }),
                  ),
                )
              }
            >
              发送已确认结果并对比
            </button>
          </div>
          <small>仅发送当前可见的已确认字段及对应摘录，至少两行。符合条件 {evidenceRows.length} 行。</small>
          {analysis && (
            <>
              <pre>{analysis}</pre>
              <div className="zw-bar">
                {evidenceRows.map((e) => (
                  <button
                    key={e.id}
                    onClick={() => focus(rows[e.id - 1], w.fields.indexOf(e.facts[0].field))}
                  >
                    [{e.id}] {e.condition}
                  </button>
                ))}
              </div>
            </>
          )}
        </section>
      )}
      {(panel === 'updates' || panel === 'sync') && (
        <section>
          <b>{panel === 'sync' ? '从矩阵同步至卡片' : '从卡片更新矩阵'}</b>
          {!updates.length && <p>没有可同步的差异。仅比较相同指令、条件和字段下有原文依据的值。</p>}
          {updates.map((u) => {
            const local = w.rows.find((r) => r.id === u.row)!.cells[u.col],
              sync = panel === 'sync'
            const old = sync ? u.next : local,
              next = sync ? local : u.next
            return (
              <div className="zw-bar" key={u.row + ':' + u.col}>
                <span>
                  {u.sourceRow.paper.title} · {u.sourceRow.subject} · {w.fields[u.col]}　{old.value || '—'} (
                  {label(old)}) → {next.value} ({label(next)})
                </span>
                <button
                  disabled={old.locked}
                  onClick={() => {
                    if (!sync) return mutate(u.row, u.col, (c) => replaceValue(c, { ...next, locked: false }))
                    void act('同步中', async () => {
                      const doc = structuredClone(u.card)
                      doc.rows.find((r) => r.id === u.sourceRow.id)!.cells[u.sourceCol] = replaceValue(old, {
                        ...next,
                        locked: false,
                      })
                      await save(doc)
                      show('')
                      tell('已同步至卡片')
                    })
                  }}
                >
                  {old.locked ? '已锁定' : '采用'}
                </button>
              </div>
            )
          })}
        </section>
      )}
      <div className="zw-bar">
        <input
          type="search"
          aria-label="搜索结果"
          placeholder="作者、年份、条件、方法"
          value={search}
          onChange={(e) => {
            query(e.target.value)
            answer('')
          }}
        />
        <select
          aria-label="复核状态"
          value={view.filter ?? ''}
          onChange={(e) => {
            viewSet({ ...view, filter: e.target.value })
            answer('')
          }}
        >
          <option value="">全部状态</option>
          {[...Object.values(states), '数值待核'].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        {!card && (
          <button
            aria-pressed={!!view.grouped}
            onClick={() => {
              viewSet({ ...view, grouped: !view.grouped })
              answer('')
            }}
          >
            {view.grouped ? '按文献分组' : '按实验排列'}
          </button>
        )}
        <small>{rows.length} 行</small>
      </div>
      {!row ? (
        <p>当前筛选没有结果，请调整筛选条件。</p>
      ) : (
        <div className="zw-split">
          <div ref={table} className="zw-table">
            {card ? (
              rows.map((r) => (
                <section key={r.id}>
                  <b>{r.subject}</b> <small>{r.paper.coverage || '手工填写'}</small>
                  {cols.map((j) => (
                    <button
                      className="zw-field"
                      key={j}
                      aria-pressed={row.id === r.id && col === j}
                      onClick={() => focus(r, j)}
                    >
                      <span className="zw-bar">
                        <b>{w.fields[j]}</b>
                        <small>{label(r.cells[j])}</small>
                      </span>
                      {r.cells[j].value || r.cells[j].reason}
                    </button>
                  ))}
                </section>
              ))
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>文献 / 条件</th>
                    {cols.map((j) => (
                      <th key={j}>
                        <button
                          className="link"
                          onClick={() => {
                            viewSet({ ...view, sort: view.sort === j ? undefined : j })
                            answer('')
                          }}
                        >
                          {w.fields[j]} {view.sort === j ? '↑' : '↕'}
                        </button>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={r.id}>
                      <th scope="row">
                        {(!view.grouped || rows[i - 1]?.paper.key !== r.paper.key) && (
                          <>
                            <b>{r.paper.title}</b>
                            <br />
                            <small>
                              {r.paper.creators} {r.paper.year}
                            </small>
                            <br />
                          </>
                        )}
                        {r.subject}
                      </th>
                      {cols.map((j) => (
                        <td key={j}>
                          <button aria-pressed={row.id === r.id && col === j} onClick={() => focus(r, j)}>
                            {r.cells[j].value || '—'}
                            <small>
                              {label(r.cells[j])}
                              {r.cells[j].locked ? ' · 已锁定' : ''}
                            </small>
                          </button>
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          <Inspector
            key={row.id + ':' + col + ':' + w.rev}
            row={row}
            col={col}
            cell={cell}
            work={w}
            usage={card && !!links.length && (
              <details>
                <summary>此发现关联 {new Set(links.filter(u => !u.record).map(u => u.id)).size} 张矩阵 · {new Set(links.flatMap(u => u.record ? [u.record] : [])).size} 条比较记录</summary>
                {links.map(u => (
                  <div key={JSON.stringify([u.id, u.record, u.row, u.field])}>
                    <button className="link" onClick={() => ctx.open({
                      page: 'work', id: u.id, row: u.row, field: u.field, record: u.record || undefined,
                      back: { id: w.id, row: row.id, field: w.fields[col] },
                    })}>
                      {u.record ? '记录 · ' + new Date(u.created!).toLocaleString() + ' · ' : ''}
                      {u.name} · {u.subject} · {u.field} · 卡片 v{u.sourceRev}
                    </button>
                  </div>
                ))}
              </details>
            )}
            change={(fn) => mutate(row.id, col, fn)}
            sync={() => void act('检查差异', () => check(true))}
            source={currentSource ? () => jump(currentSource.id, row, col) : undefined}
          />
        </div>
      )}
    </fieldset>
  )
}
