import { useEffect, useState } from 'react'
import type { Entry, EvidenceList } from '../../research/types'
import { materialPapers, usableEvidence } from '../../research/materials'
import { cardsByPaper, paperTitle, states, type Paper, type WorkInfo } from '../../research/work'
import type { ZoteroCollection, ZoteroItems } from '../../zotero/types'
import { fetchItems, fetchLibraryTree, researchEvidence } from '../api'
import { papersOf, useWorkspace } from './Workspace'
import { message } from './workActions'
import { normalizeIndexedText } from '../../zotero/indexedText'

type Props = {
  papers: Paper[]
  evidence: Entry[]
  exclude: Set<string>
  original?: Paper[]
  onChange(papers: Paper[], evidence: Entry[]): void
}

const tabs = ['精读卡片', '已保存证据', 'Zotero 文库', '已选材料'] as const
type Tab = (typeof tabs)[number]

function cardState(c: WorkInfo) {
  return (
    (c.confirmed === c.total ? '已核完' : '待复核') +
    (c.missing ? ' · 缺失 ' + c.missing : '') +
    (c.issues ? ' · 数值待核 ' + c.issues : '')
  )
}

function PaperList({
  items,
  cards,
  selection,
  original,
  paged,
}: {
  items: Paper[]
  cards: Map<string, WorkInfo>
  selection: Props
  original?: boolean
  paged?: boolean
}) {
  const { papers, evidence, onChange } = selection
  const keys = new Set(papers.map((p) => p.key))
  const visible = items.filter((p) => !selection.exclude.has(p.key))
  const remaining = visible.filter((p) => !keys.has(p.key))
  if (!visible.length) return <small>没有可选文献</small>
  return (
    <>
      <div className="zw-bar">
        <button disabled={!remaining.length} onClick={() => onChange([...papers, ...remaining], evidence)}>
          {paged ? '全选本页' : '全选当前'} · {visible.length} 篇
        </button>
        {!original && <small>切换分类或搜索后保留已选材料</small>}
      </div>
      <div className="zm-pick">
        {visible.map((p) => {
          const card = cards.get(p.key)
          return (
            <label className="zm-material" key={p.key}>
              <input
                type="checkbox"
                checked={keys.has(p.key)}
                onChange={(e) =>
                  onChange(
                    e.target.checked ? [...papers, p] : papers.filter((x) => x.key !== p.key),
                    evidence,
                  )
                }
              />
              <span>
                {p.title}
                <small>
                  {[
                    p.creators,
                    p.year,
                    original ? '原表' : card ? '精读卡片 · ' + cardState(card) : '未建卡 · 可直接提取',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </small>
              </span>
            </label>
          )
        })}
      </div>
    </>
  )
}

function EvidenceLine({ entry }: { entry: Entry }) {
  return (
    <span>
      {normalizeIndexedText(entry.quote)}
      <small>
        {[entry.page && '第 ' + entry.page + ' 页', states[entry.status], ...entry.tags.map((t) => '#' + t)]
          .filter(Boolean)
          .join(' · ')}
      </small>
    </span>
  )
}

function EvidenceListView({ list, selection }: { list: EvidenceList; selection: Props }) {
  const { papers, evidence, onChange, exclude } = selection
  const groups = new Map<string, Entry[]>()
  for (const e of list.items) {
    if (!usableEvidence(e) || exclude.has(e.paperKey!)) continue
    const key = e.paperKey!
    groups.set(key, [...(groups.get(key) ?? []), e])
  }
  const selected = new Set(evidence.map((e) => e.id))
  function toggle(entries: Entry[], on: boolean) {
    const ids = new Set(entries.map((e) => e.id))
    onChange(
      papers,
      on
        ? [...evidence, ...entries.filter((e) => !selected.has(e.id))]
        : evidence.filter((e) => !ids.has(e.id)),
    )
  }
  if (!groups.size)
    return <small>本页没有可用证据。仅可选择关联文献、未撤回且摘录不超过 4000 字的证据。</small>
  return (
    <>
      <button onClick={() => toggle([...groups.values()].flat(), true)}>全选本页证据</button>
      <div className="zm-pick">
        {[...groups].map(([key, entries]) => (
          <section key={key}>
            <label>
              <input
                type="checkbox"
                checked={entries.every((e) => selected.has(e.id))}
                onChange={(e) => toggle(entries, e.target.checked)}
              />
              <b>{paperTitle(entries[0].title)}</b> <small>本页 {entries.length} 条</small>
            </label>
            {entries.map((entry) => (
              <label className="zm-material" key={entry.id}>
                <input
                  type="checkbox"
                  checked={selected.has(entry.id)}
                  onChange={(e) => toggle([entry], e.target.checked)}
                />
                <EvidenceLine entry={entry} />
              </label>
            ))}
          </section>
        ))}
      </div>
    </>
  )
}

// Preserve the hierarchy without switching the main pane's active collection.
function directories(items: ZoteroCollection[]) {
  const byParent = new Map<string | false, ZoteroCollection[]>()
  for (const c of items) {
    const children = byParent.get(c.parentKey) ?? []
    children.push(c)
    byParent.set(c.parentKey, children)
  }
  const result: { key: string; label: string }[] = []
  function visit(key: string | false, depth: number) {
    for (const c of byParent.get(key) ?? []) {
      result.push({ key: c.key, label: '　'.repeat(depth) + c.name })
      visit(c.key, depth + 1)
    }
  }
  visit(false, 0)
  return result
}

export function MaterialPicker(props: Props) {
  const { library, entries } = useWorkspace()
  const { papers, evidence, onChange, original } = props
  const selected = materialPapers(papers, evidence)
  const [tab, switchTab] = useState<Tab>(!original && selected.length ? '已选材料' : '精读卡片')
  const [keyword, search] = useState('')
  const [status, filter] = useState('')
  const [tag, setTag] = useState('')
  const [collection, select] = useState('')
  const [offset, page] = useState(0)
  const [tree, setTree] = useState<ReturnType<typeof directories>>()
  const [treeError, warn] = useState('')
  const [items, load] = useState<ZoteroItems>()
  const [list, show] = useState<EvidenceList>()
  const [error, fail] = useState('')
  const [retry, refresh] = useState(0)
  const cards = new Map<string, WorkInfo>()
  for (const [key, group] of cardsByPaper(entries))
    if (group.length === 1) cards.set(key, group[0])
  const q = keyword.trim()
  const fromLibrary = tab === 'Zotero 文库'
  const fromEvidence = tab === '已保存证据'
  useEffect(() => {
    if (!fromLibrary || tree) return
    const controller = new AbortController()
    const { signal } = controller
    warn('')
    fetchLibraryTree(library, signal)
      .then((result) => {
        if (!signal.aborted) setTree(directories(result.collections))
      })
      .catch((e) => {
        if (!signal.aborted) warn(message(e))
      })
    return () => controller.abort()
  }, [fromLibrary, library, retry, tree])
  useEffect(() => {
    fail('')
    show(undefined)
    load(undefined)
    if (!fromLibrary && !fromEvidence) return
    const controller = new AbortController()
    const { signal } = controller
    const timer = window.setTimeout(
      async () => {
        try {
          if (fromLibrary) {
            const result = await fetchItems(
              {
                library,
                collectionKey: collection || undefined,
                q,
                qmode: 'titleCreatorYear',
                limit: 50,
                offset,
              },
              signal,
            )
            if (!signal.aborted) load(result)
          } else {
            const result = await researchEvidence<EvidenceList>(
              library,
              {
                action: 'list',
                query: q,
                status,
                tag: tag.slice(1),
                untagged: tag === ':',
                offset,
                limit: 50,
              },
              signal,
            )
            if (!signal.aborted) show(result)
          }
        } catch (e) {
          if (!signal.aborted) fail(message(e))
        }
      },
      q ? 220 : 0,
    )
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [library, collection, q, fromLibrary, fromEvidence, offset, status, tag, retry])
  const categories = [{ key: '', label: '全部文献' }, ...(tree ?? [])]
  const next =
    fromLibrary && items && items.items.length && offset + items.items.length < items.total
      ? offset + items.items.length
      : list?.next
  const matches = (p: Paper) => {
    const c = cards.get(p.key)
    if (!original && status && (!c || !cardState(c).includes(status))) return false
    return [p.title, p.creators, p.year, c?.name].join(' ').toLowerCase().includes(q.toLowerCase())
  }
  return (
    <section className="zm-materials">
      <div className="zw-bar">
        <b>
          已选 {selected.length} 篇文献 · {evidence.length} 条证据
        </b>
        <button className="link" onClick={() => onChange([], [])} disabled={!selected.length}>
          清空选择
        </button>
        {!!props.exclude.size && <small>已排除矩阵中的 {props.exclude.size} 篇文献</small>}
      </div>
      {!original && (
        <div className="zw-bar">
          {tabs.map((name) => (
            <button
              key={name}
              aria-pressed={tab === name}
              onClick={() => {
                switchTab(name)
                search('')
                page(0)
                filter('')
                setTag('')
              }}
            >
              {name}
            </button>
          ))}
        </div>
      )}
      {tab !== '已选材料' && (
        <div className="zw-bar">
          {fromLibrary && (
            <select
              className="zm-directory-select"
              aria-label="选择文库分类"
              value={collection}
              onChange={(e) => {
                select(e.target.value)
                page(0)
              }}
            >
              {categories.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label}
                </option>
              ))}
            </select>
          )}
          <input
            type="search"
            aria-label="搜索材料"
            maxLength={200}
            value={keyword}
            placeholder={fromEvidence ? '搜索文献、摘录、标签、用途或判断' : '搜索标题、作者、年份'}
            onChange={(e) => {
              search(e.target.value)
              page(0)
            }}
          />
          {!original && !fromLibrary && (
            <select
              aria-label="材料复核状态"
              value={status}
              onChange={(e) => {
                filter(e.target.value)
                page(0)
              }}
            >
              <option value="">全部复核状态</option>
              {fromEvidence ? (
                <>
                  <option value="confirmed">已确认</option>
                  <option value="pending">待复核</option>
                </>
              ) : (
                ['已核完', '待复核', '缺失', '数值待核'].map((s) => <option key={s}>{s}</option>)
              )}
            </select>
          )}
          {fromEvidence && (
            <select
              aria-label="材料证据标签"
              value={tag}
              onChange={(e) => {
                setTag(e.target.value)
                page(0)
              }}
            >
              <option value="">全部证据标签</option>
              <option value=":">未添加标签</option>
              {tag && tag !== ':' && !list?.counts.some((t) => t.name === tag.slice(1)) && (
                <option value={tag}>{tag.slice(1)}</option>
              )}
              {list?.counts.map((t) => (
                <option key={t.name} value={':' + t.name}>
                  {t.name}（{t.count}）
                </option>
              ))}
            </select>
          )}
        </div>
      )}
      {(error || (fromLibrary && treeError)) && (
        <div role="alert">
          {error || treeError}
          <button onClick={() => refresh(retry + 1)}>重试</button>
        </div>
      )}
      {(fromEvidence || fromLibrary) && !error && !items && !list && <small role="status">正在加载…</small>}
      {tab === '精读卡片' && (
        <PaperList
          items={(original ?? [...cards.values()].map((w) => w.papers[0])).filter(matches)}
          cards={cards}
          selection={props}
          original={!!original}
        />
      )}
      {fromLibrary && (
        <div className="zm-library">
          <nav aria-label="文库分类">
            {categories.map((c) => (
              <button
                key={c.key}
                aria-pressed={collection === c.key}
                title={c.label.trim()}
                onClick={() => {
                  select(c.key)
                  page(0)
                }}
              >
                {c.label}
              </button>
            ))}
          </nav>
          <div>
            {items && <PaperList items={papersOf(items.items)} cards={cards} selection={props} paged />}
          </div>
        </div>
      )}
      {fromEvidence && list && <EvidenceListView list={list} selection={props} />}
      {(!!offset || !!next) && (
        <div className="zw-bar">
          <button disabled={!offset} onClick={() => page(Math.max(0, offset - 50))}>
            上一页
          </button>
          <small>第 {Math.floor(offset / 50) + 1} 页</small>
          <button disabled={!next} onClick={() => page(next!)}>
            下一页
          </button>
        </div>
      )}
      {tab === '已选材料' && (
        <div className="zm-pick">
          {!selected.length && <small>尚未选择材料，请从精读卡片、已保存证据或文库添加。</small>}
          {selected.map((p) => (
            <section key={p.key}>
              <div className="zw-bar">
                <b style={{ flex: 1 }}>{p.title}</b>
                <small>
                  {!papers.some((x) => x.key === p.key)
                    ? '仅使用所选摘录'
                    : cards.has(p.key)
                      ? '可复用精读卡片'
                      : '未建卡 · 可补提缺项'}
                </small>
                {evidence.some((x) => x.paperKey === p.key) &&
                  cards.has(p.key) &&
                  (papers.some((x) => x.key === p.key) ? (
                    <button
                      onClick={() =>
                        onChange(
                          papers.filter((x) => x.key !== p.key),
                          evidence,
                        )
                      }
                    >
                      仅用摘录
                    </button>
                  ) : (
                    <button onClick={() => onChange([...papers, cards.get(p.key)!.papers[0]], evidence)}>
                      同时使用精读卡片
                    </button>
                  ))}
                <button
                  onClick={() =>
                    onChange(
                      papers.filter((x) => x.key !== p.key),
                      evidence.filter((x) => x.paperKey !== p.key),
                    )
                  }
                >
                  移除文献
                </button>
              </div>
              {evidence
                .filter((e) => e.paperKey === p.key)
                .map((e) => (
                  <div className="zm-material" key={e.id}>
                    <EvidenceLine entry={e} />
                    <button
                      className="link"
                      onClick={() =>
                        onChange(
                          papers,
                          evidence.filter((x) => x.id !== e.id),
                        )
                      }
                    >
                      移除证据
                    </button>
                  </div>
                ))}
            </section>
          ))}
        </div>
      )}
    </section>
  )
}
