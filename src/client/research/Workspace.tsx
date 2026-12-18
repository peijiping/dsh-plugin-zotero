import { AddChat, asRef } from './KnowledgeChat'
import { MatrixPlan } from './MatrixPlan'
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ZoteroItemDetail, ZoteroItemSummary } from '../../zotero/types'
import {
  cardFor,
  paperTitle,
  proofsOf,
  stateLabel,
  states,
  type Paper,
  type Work,
  type WorkInfo,
  type WorkKind,
} from '../../research/work'
import { researchWork } from '../api'
import { SectionTitle } from '../ui'
import { labels, locate, message, read, save, type Screen } from './workActions'
import { WorkPlan } from './WorkPlan'
import { WorkEditor } from './WorkEditor'

type Workspace = {
  library: string
  papers: Paper[]
  entries: WorkInfo[]
  error: string
  refresh(): void
  open(s: Screen): void
  close(): void
}
const Context = createContext<Workspace | null>(null)
export function useWorkspace() {
  return useContext(Context)!
}
export function papersOf(items: readonly ZoteroItemSummary[]): Paper[] {
  return items
    .filter((x) => !['attachment', 'note', 'annotation'].includes(x.itemType))
    .map(({ key, title, creators, year }) => ({ key, title: paperTitle(title) || key, creators, year }))
}
export function useIndex(library: string, enabled = true, refreshKey = 0) {
  const [state, set] = useState<{ library: string; entries: WorkInfo[]; error: string }>()
  const [tick, bump] = useState(0)
  useEffect(() => {
    if (!enabled) return
    let live = true
    let seq = 0
    function refresh(e?: Event) {
      if (e && (e as CustomEvent).detail !== library) return
      const n = ++seq
      researchWork<WorkInfo[]>(library, { action: 'list' }).then(
        (entries) => {
          if (live && n === seq) set({ library, entries, error: '' })
        },
        (err) => {
          if (live && n === seq) set({ library, entries: [], error: message(err) })
        },
      )
    }
    refresh()
    document.addEventListener('dsh-zotero:research-change', refresh)
    document.addEventListener('dsh-zotero:evidence-change', refresh)
    return () => {
      live = false
      document.removeEventListener('dsh-zotero:research-change', refresh)
      document.removeEventListener('dsh-zotero:evidence-change', refresh)
    }
  }, [library, tick, enabled, refreshKey])
  return {
    entries: state?.library === library ? state.entries : [],
    error: state?.library === library ? state.error : '',
    refresh: () => bump((v) => v + 1),
  }
}
export function ResearchProvider({
  library,
  papers,
  children,
  active = true,
  session,
  refresh,
  onList,
}: {
  library: string
  papers: Paper[]
  children: ReactNode
  active?: boolean
  session?: string
  refresh?: number
  onList?(kind: WorkKind): void
}) {
  const [dialog, set] = useState<{ screen: Screen; library: string; session?: string; seq: number }>()
  const index = useIndex(library, active || !!dialog, refresh)
  const close = () => set(undefined)
  const open = (screen: Screen) => {
    if (onList && screen.page === 'list' && !screen.key) {
      close()
      return onList(screen.kind)
    }
    if (screen.page === 'work' && screen.evidence) index.refresh()
    set((d) => ({ screen, library, session, seq: (d?.seq ?? 0) + 1 }))
  }
  const screen = dialog?.library === library && dialog.session === session ? dialog.screen : null
  useEffect(() => {
    if (dialog && !screen) close()
  }, [screen, dialog])
  return (
    <Context.Provider value={{ library, papers, ...index, open, close }}>
      {children}
      {screen &&
        (screen.page === 'plan' &&
        screen.kind === 'matrix' &&
        !screen.fill &&
        !screen.target &&
        (!screen.work || screen.work.rule) ? (
          <MatrixPlan key={dialog!.seq} screen={screen} />
        ) : (
          <ResearchModal key={dialog!.seq} screen={screen}>
            {screen.page === 'work' ? (
              <WorkEditor screen={screen} />
            ) : screen.page === 'plan' ? (
              <WorkPlan screen={screen} />
            ) : (
              <Catalog screen={screen} />
            )}
          </ResearchModal>
        ))}
    </Context.Provider>
  )
}

export const ModalCloseGuard = createContext<{ current: (() => void) | undefined } | null>(null)

export function ResearchModal({
  screen,
  children,
  footer,
}: {
  screen: Screen
  children: ReactNode
  footer?: ReactNode
}) {
  const ctx = useWorkspace()
  const guard = useRef<() => void>()
  const entry = screen.page === 'work' ? ctx.entries.find((x) => x.id === screen.id) : undefined
  return (
    <Modal
      footer={footer}
      open
      title={
        screen.page === 'list'
          ? labels[screen.kind]
          : screen.page === 'add'
            ? '加入证据矩阵'
            : screen.page === 'plan'
              ? screen.target
                ? '重新提取'
                : screen.fill
                  ? '仅补缺失'
                  : screen.work
                    ? '增补文献'
                    : '新建' + labels[screen.kind]
              : entry?.rule
                ? '证据矩阵'
                : entry?.name || labels.card
      }
      className="dsh-zp-review-modal zp-work-modal"
      closeLabel="关闭"
      onClose={() => (guard.current ?? ctx.close)()}
    >
      <div className={footer ? 'zp-work zm-plan-body' : 'zp-work'}>
        {ctx.error && (
          <p role="alert">
            {ctx.error} <button onClick={ctx.refresh}>重试</button>
          </p>
        )}
        <ModalCloseGuard.Provider value={guard}>{children}</ModalCloseGuard.Provider>
      </div>
    </Modal>
  )
}

export function ResearchPanel({ kind, sourcePicker }: { kind: WorkKind; sourcePicker: ReactNode }) {
  const ctx = useWorkspace()
  return (
    <div className="zp-work zw-panel" role="region" aria-label={labels[kind]}>
      <div className="zw-bar">
        <SectionTitle style={{ flex: '1 0 auto' }}>{labels[kind]}</SectionTitle>
        {sourcePicker}
      </div>
      {ctx.error && (
        <p role="alert">
          {ctx.error} <button onClick={ctx.refresh}>重试</button>
        </p>
      )}
      <Catalog screen={{ page: 'list', kind }} embedded />
    </div>
  )
}
export function related(entries: WorkInfo[], key: string, kind: WorkKind) {
  return entries.filter((w) => !w.archived && w.kind === kind && w.papers.some((p) => p.key === key))
}
export function WorkBadges({ item }: { item: ZoteroItemSummary }) {
  const { entries, open } = useWorkspace()
  const card = cardFor(entries, item.key),
    tables = related(entries, item.key, 'matrix')
  if (!card && !tables.length) return null
  return (
    <div
      className="zp-work-badges"
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      {card && (
        <button onClick={() => open({ page: 'work', id: card.id })}>
          精读 ·{' '}
          {card.issues
            ? '待核对'
            : card.confirmed === card.total
              ? '已复核'
              : card.missing === card.total
                ? '待填写'
                : '待复核'}
        </button>
      )}
      {!!tables.length && (
        <button
          onClick={() =>
            open(
              tables.length === 1
                ? { page: 'work', id: tables[0].id, paper: item.key }
                : { page: 'list', kind: 'matrix', key: item.key },
            )
          }
        >
          证据矩阵 {tables.length}
        </button>
      )}
    </div>
  )
}
function Catalog({
  screen,
  embedded,
}: {
  screen: Extract<Screen, { page: 'list' | 'add' }>
  embedded?: boolean
}) {
  const ctx = useWorkspace()
  const [query, setQuery] = useState(''),
    [filter, setFilter] = useState('全部'),
    [error, fail] = useState('')
  const [selected, select] = useState<string[]>([])
  const add = screen.page === 'add',
    kind = add ? 'matrix' : screen.kind
  const papers = add
    ? screen.papers
    : screen.key
      ? ctx.entries
          .flatMap((w) => w.papers)
          .filter((p) => p.key === screen.key)
          .slice(0, 1)
      : embedded && kind === 'matrix'
        ? []
        : ctx.papers
  const list = ctx.entries.filter(
    (w) =>
      w.kind === kind &&
      !!w.archived === (filter === '已归档') &&
      (add
        ? papers.some((p) => !w.papers.some((q) => q.key === p.key))
        : !screen.key || w.papers.some((p) => p.key === screen.key)) &&
      (filter === '待复核'
        ? w.rule
          ? w.waiting
          : w.confirmed < w.total
        : filter === '缺失'
          ? w.missing
          : filter === '数值待核'
            ? w.issues
            : filter === '已核完'
              ? w.rule
                ? !w.waiting
                : w.confirmed === w.total
              : true) &&
      [w.name, ...w.papers.map((p) => p.title + ' ' + p.creators)]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  )
  async function act(w: WorkInfo, op: 'add' | 'archive' | 'rename') {
    try {
      const { work } = await read(ctx.library, w.id)
      if (op === 'add') return ctx.open({ page: 'plan', kind: 'matrix', papers, work })
      if (op === 'rename') {
        const name = window.prompt('新的名称', work.name)?.trim()
        if (!name) return
        work.name = name
      } else work.archived = !work.archived
      await save(work)
    } catch (e) {
      fail(message(e))
    }
  }
  const chosen=list.filter(w=>selected.includes(w.id))
  const picks = ctx.entries.filter(w => w.kind === 'card' && selected.includes(w.id) && !w.archived)
  return (
    <>
      <div className="zw-bar">
        {!add &&
          !embedded &&
          (['card', 'matrix'] as const).map((k) => (
            <button key={k} aria-pressed={kind === k} onClick={() => ctx.open({ page: 'list', kind: k })}>
              {labels[k]} {ctx.entries.filter((w) => w.kind === k && !w.archived).length}
            </button>
          ))}
        <input
          type="search"
          aria-label="搜索成果"
          placeholder={kind === 'card' ? '标题、作者' : '标题、作者、矩阵名称'}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {!add && (
          <select aria-label="筛选成果" value={filter} onChange={(e) => setFilter(e.target.value)}>
            {['全部', '待复核', '缺失', '数值待核', '已核完', '已归档'].map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
        )}
        {(!embedded || kind === 'matrix') && (
          <button className="primary" onClick={() => ctx.open({ page: 'plan', kind, papers })}>
            新建{labels[kind]}
          </button>
        )}
        {!add && !!list.length && <AddChat library={ctx.library} refs={(chosen.length?chosen:list).map(asRef)}
          label={labels[kind]+' · '+(chosen.length||list.length)+' 份'}>{chosen.length?'所选加入对话 · '+chosen.length:'筛选结果加入对话'}</AddChat>}
        {kind==='card' && !!picks.length && (
          <button onClick={() => ctx.open({ page: 'plan', kind: 'matrix', papers: picks.map(w => w.papers[0]),
            cardIds: Object.fromEntries(picks.map(w => [w.papers[0].key, w.id])) })}>
            从所选卡片建表 · {picks.length}
          </button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      {!add && kind === 'matrix' && (
        <label>
          从 JSON 导入矩阵副本（已确认项需重新复核）
          <input
            type="file"
            accept=".json"
            onChange={async (e) => {
              const file = e.target.files?.[0]
              if (!file) return
              try {
                if (file.size > 16 * 1024 * 1024) throw Error('文件超过 16 MB')
                const data = JSON.parse(await file.text())
                if (
                  ![1, 2].includes(data.schema) ||
                  data.work?.kind !== 'matrix' ||
                  data.work.library !== ctx.library
                )
                  throw Error('请选择当前文库导出的矩阵 JSON')
                const w = await researchWork<Work>(ctx.library, {
                  action: 'matrix-import',
                  work: data.work,
                  history: data.history,
                })
                document.dispatchEvent(new CustomEvent('dsh-zotero:research-change', { detail: ctx.library }))
                ctx.open({ page: 'work', id: w.id })
              } catch (e) {
                fail(message(e))
              }
            }}
          />
        </label>
      )}
      <small>
        {add
          ? '已选 ' + papers.length + ' 篇 · 自动跳过已在表内的论文'
          : screen.key
            ? '仅显示本文关联的矩阵'
            : kind === 'matrix'
              ? '按最近打开排序 · 打开后检查卡片和证据更新'
              : '按最近打开排序 · 进度按字段统计'}
      </small>
      {!list.length && (
        <p>
          {add
            ? '没有可增补的矩阵，请新建矩阵。'
            : '暂无匹配的成果。可调整筛选，或在文献列表选择论文后右键新建。'}
        </p>
      )}
      {list.map((w) => (
        <section key={w.id}>
          <div className="zw-bar">
            {!add && !w.archived && (
              <input
                type="checkbox"
                aria-label={'选择 ' + w.name}
                checked={selected.includes(w.id)}
                onChange={(e) =>
                  select(e.target.checked ? [...selected, w.id] : selected.filter((id) => id !== w.id))
                }
              />
            )}
            <b style={{ flex: 1 }}>{w.name}</b>
            {!w.archived && (
              <button
                onClick={() =>
                  add ? void act(w, 'add') : ctx.open({ page: 'work', id: w.id, paper: screen.key })
                }
              >
                {add ? '加入此矩阵' : '打开' + labels[kind]}
              </button>
            )}
            {!add && (
              <>
                <AddChat library={ctx.library} refs={[asRef(w)]} label={labels[kind]+' · '+w.name+' · v'+w.rev}/>
                <button onClick={() => void act(w, 'rename')}>重命名</button>
                <button onClick={() => void act(w, 'archive')}>{w.archived ? '恢复' : '归档'}</button>
              </>
            )}
          </div>
          <small>
            {w.rule ? (
              <>
                {w.papers.length} 篇 · {w.studies} 项研究 · {w.waiting} 行待处理 · {w.records} 份比较记录
                {w.lastRecord ? ' · 最近比较 ' + new Date(w.lastRecord).toLocaleString() : ''}
              </>
            ) : (
              <>
                {kind === 'card' ? w.papers[0].creators + ' · ' + w.papers[0].year : w.papers.length + ' 篇'}
                　已确认 {w.confirmed}/{w.total}　缺失 {w.missing}　数值待核 {w.issues}　
                {new Date(w.updated).toLocaleString()}
              </>
            )}
          </small>
          {kind === 'card' && (
            <button
              className="link"
              onClick={() => ctx.open({ page: 'list', kind: 'matrix', key: w.papers[0].key })}
            >
              关联矩阵 · {related(ctx.entries, w.papers[0].key, 'matrix').length}
            </button>
          )}
        </section>
      ))}
    </>
  )
}

export function ResearchTab({ detail, kind }: { detail: ZoteroItemDetail; kind: WorkKind }) {
  const ctx = useWorkspace(),
    p = detail.noteSource
  const paper = p ? { ...p, title: paperTitle(p.title) || p.key, creators: p.creators.join(' ') } : undefined
  const items = related(ctx.entries, p?.key ?? '', kind)
  const [card, set] = useState<Work>(),
    [error, fail] = useState('')
  const info = kind === 'card' ? cardFor(items, p?.key ?? '') : undefined
  const id = info?.id
  useEffect(() => {
    let live = true
    if (id)
      read(ctx.library, id).then(
        (v) => {
          if (live) set(v.work)
        },
        (e) => {
          if (live) fail(message(e))
        },
      )
    return () => {
      live = false
    }
  }, [ctx.library, id, info?.rev, info?.confirmed])
  if (!paper) return <p>请打开文献主条目。</p>
  const papers = [paper]
  const isCard = kind === 'card'
  return (
    <div className="zp-work compact">
      <div className="zw-bar">
        <b>{isCard ? '精读卡片' : '关联证据矩阵（' + items.length + '）'}</b>
        {id && (
          <button className="link" onClick={() => ctx.open({ page: 'work', id })}>
            打开完整卡片
          </button>
        )}
      </div>
      {(ctx.error || error) && <p role="alert">{ctx.error || error}</p>}
      {!items.length && <p>{isCard ? '尚未创建卡片，选择材料后生成或手工填写。' : '本文尚未加入矩阵。'}</p>}
      {(!isCard || !id) && (
        <div className="zw-bar">
          {!isCard &&
            ctx.entries.some(
              (w) => w.kind === 'matrix' && !w.archived && !w.papers.some((q) => q.key === p!.key),
            ) && <button onClick={() => ctx.open({ page: 'add', papers })}>加入已有矩阵</button>}
          <button className="primary" onClick={() => ctx.open({ page: 'plan', kind, papers })}>
            {isCard ? '生成精读卡片' : '新建矩阵'}
          </button>
        </div>
      )}
      {card && id === card.id && (
        <>
          <small>
            {card.rows[0].paper.coverage || '手工卡片'} · 已确认 {info?.confirmed}/{info?.total}
          </small>
          {card.rows.map((r) => (
            <section key={r.id}>
              <b>{r.subject}</b>
              {r.cells.map((c, j) => (
                <section key={j}>
                  <div className="zw-bar">
                    <b>{card.fields[j]}</b>
                    <small>{stateLabel(c)}</small>
                  </div>
                  <div>{c.value || c.reason}</div>
                  {proofsOf(c).map((q, i) => (
                    <details key={i}>
                      <summary>{q.label}</summary>
                      <blockquote>{q.quote}</blockquote>
                      {q.kind !== 'abstract' && (
                        <button onClick={() => locate(paper, { ...c, proof: q }, ctx.library)}>
                          定位原文
                        </button>
                      )}
                    </details>
                  ))}
                  <button
                    className="link"
                    onClick={() => ctx.open({ page: 'work', id, subject: r.subject, field: card.fields[j] })}
                  >
                    编辑与复核
                  </button>
                  <button
                    disabled={c.locked}
                    className="link"
                    onClick={() =>
                      ctx.open({
                        page: 'plan',
                        kind,
                        work: card,
                        papers: [r.paper],
                        target: { row: r.id, col: j },
                      })
                    }
                  >
                    重新提取
                  </button>
                </section>
              ))}
            </section>
          ))}
          <button onClick={() => ctx.open({ page: 'add', papers })}>加入证据矩阵</button>
        </>
      )}
      {!isCard && items.map((w) => <Linked key={w.id + w.rev} info={w} paper={paper} />)}
    </div>
  )
}
function Linked({ info, paper }: { info: WorkInfo; paper: Paper }) {
  const ctx = useWorkspace()
  const [work, set] = useState<Work>(),
    [error, fail] = useState('')
  return (
    <section>
      <b>{info.name}</b>
      <div>
        <small>
          {info.papers.length} 篇 · {info.fields.length} 个字段{' '}
          {info.rule && `· ${info.studies} 项研究 · ${info.records} 份比较记录`}
        </small>
      </div>
      <details
        onToggle={(e) => {
          if (e.currentTarget.open && !work)
            read(ctx.library, info.id).then(
              (x) => set(x.work),
              (e) => fail(message(e)),
            )
        }}
      >
        <summary>查看本文数据</summary>
        {error && <p role="alert">{error}</p>}
        {work?.rows
          .filter((r) => r.paper.key === paper.key)
          .map((r) => (
            <section key={r.id}>
              <b>{r.subject}</b>
              {work.rule && (
                <div>
                  <small>
                    {r.decision?.excluded
                      ? '暂不纳入 · ' + r.decision.excluded
                      : r.decision?.checked
                        ? '条件已核对 · ' + r.decision.rationale
                        : '待核对条件'}
                  </small>
                </div>
              )}
              {r.cells.map((c, j) => (
                <div key={j}>
                  <button
                    className="link"
                    onClick={() =>
                      ctx.open({
                        page: 'work',
                        id: info.id,
                        row: r.id,
                        paper: paper.key,
                        subject: r.subject,
                        field: info.fields[j],
                      })
                    }
                  >
                    {info.fields[j]} · {c.value || c.reason} · {states[c.state]}
                  </button>
                </div>
              ))}
            </section>
          ))}
      </details>
      <button className="link" onClick={() => ctx.open({ page: 'work', id: info.id, paper: paper.key })}>
        打开矩阵
      </button>
    </section>
  )
}
