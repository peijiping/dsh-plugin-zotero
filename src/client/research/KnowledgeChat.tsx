import { editLabels } from '../../research/editLabels'
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Work, WorkRow, Cell, Paper } from '../../research/work'
import { researchWork } from '../api'
import { knowledgeReference, type ReferenceInsert } from '../reference'
import { normalizeIndexedText } from '../../zotero/indexedText'
import { loadTemplates } from './workTemplates'

type Chat = { session?: string; insert: (ref: ReferenceInsert) => boolean }
export const KnowledgeChat = createContext<Chat | undefined>(undefined)
type Ref = {
  id: string
  rev: number
  kind: string
  rows?: string[]
  fields?: string[]
  record?: string
  comments?: boolean
}
export function asRef(w: Pick<Ref, 'id' | 'rev' | 'kind'>): Ref {
  return { id: w.id, rev: w.rev, kind: w.kind }
}
export function AddChat({
  library,
  refs,
  label,
  children,
  intent,
  disabled,
}: {
  library: string
  refs: Ref[] | (() => Promise<Ref[]>)
  label: string
  children?: ReactNode
  intent?: string
  disabled?: boolean
}) {
  const chat = useContext(KnowledgeChat)
  const [pending, setPending] = useState(false)
  const [status, tell] = useState('')
  const active = useRef(chat)
  active.current = chat
  useEffect(() => {
    active.current = chat
    return () => {
      active.current = undefined
    }
  }, [chat])
  if (!chat) return null
  async function insert() {
    setPending(true)
    tell('')
    try {
      const list = typeof refs === 'function' ? await refs() : refs
      if (!list.length) throw Error('请选择要引用的内容')
      const id = await researchWork<string>(library, { action: 'reference-create', refs: list })
      if (!active.current || active.current.session !== chat?.session) throw Error('会话已切换，请重新选择')
      if (active.current.insert(knowledgeReference(library, id, label, intent))) tell('已加入当前对话草稿')
      else tell('请在当前会话打开输入框后重试')
    } catch (e) {
      tell(e instanceof Error ? e.message : String(e))
    } finally {
      setPending(false)
    }
  }
  return (
    <>
      <button
        type="button"
        className="zp-chat-add"
        disabled={disabled || pending}
        onClick={() => void insert()}
      >
        {pending ? '准备中…' : (children ?? '加入对话')}
      </button>
      {status && (
        <small role="status" onClick={() => tell('')}>
          {status}
        </small>
      )}
    </>
  )
}

export function WorkChat({
  work: w,
  visible,
  columns,
  activeRow,
  activeField,
}: {
  work: Work
  visible: WorkRow[]
  columns?: string[]
  activeRow?: string
  activeField?: string
}) {
  const root = useResearchView(w.library, {
    type: w.kind,
    name: w.name,
    id: w.id,
    rev: w.rev,
    row: activeRow,
    field: activeField,
    visible: visible.map((v) => v.id),
  })
  const [open, setOpen] = useState(false)
  const [picked, pick] = useState<string[]>([])
  const [fields, choose] = useState<string[]>([])
  const rows = visible.filter((v) => !picked.length || picked.includes(v.id))
  const shown = columns ?? w.fields
  const names = shown.filter((v) => !fields.length || fields.includes(v))
  const label = w.name + ' · ' + rows.length + ' 行 × ' + names.length + ' 列 · v' + w.rev
  return (
    <>
      <div ref={root}>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          加入对话
        </button>
      </div>
      {open && (
        <div className="zp-chat-scope">
          <div className="zw-bar">
            <b>选择引用范围</b>
            <AddChat library={w.library} refs={[asRef(w)]} label={w.name + ' · v' + w.rev}>
              完整{w.kind === 'card' ? '卡片' : '矩阵'}
            </AddChat>
            <button
              onClick={() => {
                pick([])
                choose([])
              }}
            >
              清空勾选
            </button>
            <button onClick={() => setOpen(false)}>收起</button>
          </div>
          <small>未勾选时引用当前筛选范围内的全部行或列。仅发送已保存版本，大表分段读取。</small>
          <div className="zp-chat-grid">
            <div>
              {visible.map((r) => (
                <label key={r.id}>
                  <input
                    type="checkbox"
                    checked={picked.includes(r.id)}
                    onChange={(e) =>
                      pick(e.target.checked ? [...picked, r.id] : picked.filter((id) => id !== r.id))
                    }
                  />
                  {r.paper.title} · {r.subject}
                </label>
              ))}
            </div>
            <div>
              {shown.map((f) => (
                <label key={f}>
                  <input
                    type="checkbox"
                    checked={fields.includes(f)}
                    onChange={(e) =>
                      choose(e.target.checked ? [...fields, f] : fields.filter((v) => v !== f))
                    }
                  />
                  {f}
                </label>
              ))}
            </div>
          </div>
          <AddChat
            library={w.library}
            refs={[{ ...asRef(w), rows: rows.map((v) => v.id), fields: names }]}
            label={label}
            disabled={!rows.length || !names.length}
          >
            加入对话 · {rows.length} 行 × {names.length} 列
          </AddChat>
        </div>
      )}
    </>
  )
}

export function useResearchView(library: string, data: Record<string, unknown>) {
  const chat = useContext(KnowledgeChat)
  const root = useRef<HTMLDivElement>(null)
  const encoded = JSON.stringify(data)
  const session = chat?.session
  useEffect(() => {
    if (!session || !root.current) return
    const panel = crypto.randomUUID()
    if (JSON.parse(encoded).type === 'selection') {
      try {
        const legacy = loadTemplates(library)
        if (legacy.length) void researchWork(library, { action: 'templates', legacy }).catch(() => {})
      } catch { /* Template editor reports damaged legacy data. */ }
    }
    let visible = false
    function update(show: boolean) {
      const payload = JSON.parse(encoded)
      void researchWork(library, { action: 'panel', session, panel, data: show ? payload : null }).catch(
        () => {},
      )
    }
    const observer = new IntersectionObserver((entries) => {
      visible = entries.some((e) => e.isIntersecting)
      update(visible)
    })
    observer.observe(root.current)
    const timer = window.setInterval(() => {
      if (visible) update(true)
    }, 12000)
    return () => {
      observer.disconnect()
      clearInterval(timer)
      update(false)
    }
  }, [library, session, encoded])
  return root
}
type FeedItem = {
  id: string
  updated: number
  state: string
  operation: string
  done: number
  total: number
  error?: string
  result?: { url?: string; first?: { url?: string } }
}
export function TaskFeed({
  library,
  refresh,
  available,
}: {
  library: string
  refresh: () => void
  available?: boolean
}) {
  const session = useContext(KnowledgeChat)?.session
  const [state, set] = useState<{ access: string; tasks: FeedItem[] }>()
  const [task, show] = useState<string>()
  const [model, setModel] = useState('')
  const changed = useRef(refresh)
  changed.current = refresh
  useEffect(() => {
    let alive = true,
      last = ''
    set(undefined)
    show(undefined)
    void researchWork<{ model: string }[]>(library, { action: 'models' }).then(
      (m) => {
        if (alive) setModel(m[0]?.model ?? '未配置')
      },
      () => {
        if (alive) setModel('不可用')
      },
    )
    let timer = 0
    async function check() {
      try {
        const data = await researchWork<{ access: string; tasks: FeedItem[] }>(library, {
          action: 'research-feed',
          session: session ?? '',
        })
        if (!alive) return
        const key = JSON.stringify(data)
        if (last && last !== key) {
          changed.current()
          for (const name of ['research-change', 'evidence-change'])
            document.dispatchEvent(new CustomEvent('dsh-zotero:' + name, { detail: library }))
        }
        if (key !== last) set(data)
        last = key
      } catch {
        if (alive) set(undefined)
      } finally {
        if (alive) timer = window.setTimeout(check, 3500)
      }
    }
    void check()
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [library, session])
  const access = state?.access === 'review' ? '读写' : '只读'
  const names: Record<string, string> = {
    ...editLabels,
    card: '创建卡片',
    matrix: '创建矩阵',
    append: '追加文献',
    fill: '补缺',
    reextract: '重新提取',
    verify: '核查',
    tags: '整理标签',
    archive: '归档',
    restore: '恢复',
    compare: '比较',
    syncFromCard: '同步到矩阵',
    syncToCard: '同步到卡片',
    evidence: '保存证据',
    note: '笔记草稿',
    rename: '重命名',
  }
  const states: Record<string, string> = {
    running: '执行中',
    partial: '部分失败',
    failed: '失败',
    cancelled: '已停止',
    done: '已完成',
    review: '待采纳',
    interrupted: '已中断',
  }
  return (
    <details className="zp-chat-feed">
      <summary>
        知识库 AI · {available === false || !state ? '工具未就绪' : access}{' '}
        {state?.tasks.length ? ' · ' + (states[state.tasks[0].state] ?? '') : ''}
      </summary>
      <div>提取模型 · {model || '检测中…'}　权限请在 Zotero 插件设置中调整</div>
      {state?.access === 'read' && (
        <div>如需对话建卡或建表，请在插件设置中将「AI 知识库操作权限」切换为「读写」。</div>
      )}
      {state?.tasks.map((t) => (
        <div key={t.id}>
          {names[t.operation]} · {states[t.state]} {t.total ? t.done + '/' + t.total : ''} {t.error}
          {(t.result?.url || t.result?.first?.url) && (
            <a href={t.result.url ?? t.result.first?.url}> 打开成果</a>
          )}
          <small> {new Date(t.updated).toLocaleTimeString()}</small>
          <button type="button" className="zp-chat-add" onClick={() => show(t.id)}>
            查看详情
          </button>
        </div>
      ))}
      {session && task && (
        <TaskDetails
          key={task}
          task={task}
          library={library}
          session={session}
          close={() => show(undefined)}
        />
      )}
    </details>
  )
}

type Batch<T> = { total: number; items: T[]; next: number | null }
type Details = {
  state: string
  error?: string
  skipped: string[]
  instruction: string
  model?: { model: string }
  done: number
  failed: number
  jobs: Batch<{
    paper: Paper
    fields: string[]
    subject: string
    done: boolean
    coverage: string
    error?: string
    result?: { url?: string; outcomes?: string[] }
  }>
  candidates: Batch<{
    id: string
    paper: Paper
    subject: string
    field: string
    old: Cell
    next: Cell
    applied?: boolean
  }>
  result?: { draft?: string; url?: string }
  preview: { affectedRecords?: string[]; summary?: string }
}
function TaskDetails({
  task,
  session,
  library,
  close,
}: {
  task: string
  session: string
  library: string
  close(): void
}) {
  const [offset, page] = useState(0)
  const [data, set] = useState<Details>()
  const [error, fail] = useState('')
  const [busy, lock] = useState(false)
  const [ids, choose] = useState<string[]>([])
  useEffect(() => {
    document.addEventListener('dsh-zotero:research-open', close)
    return () => document.removeEventListener('dsh-zotero:research-open', close)
  }, [close])
  const [tick, refresh] = useState(0)
  useEffect(() => {
    let live = true,
      timer = 0
    async function update() {
      try {
        const result = await researchWork<Details>(library, { action: 'task-show', session, task, offset })
        if (!live) return
        set(result)
        if (result.state === 'running') timer = window.setTimeout(update, 1500)
      } catch (e) {
        if (live) fail(String(e))
      }
    }
    void update()
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [task, session, library, offset, tick])
  async function submit(action: string) {
    lock(true)
    fail('')
    try {
      await researchWork(library, { action, task, session, candidates: ids })
      choose([])
      refresh((n) => n + 1)
    } catch (e) {
      fail(String(e))
    } finally {
      lock(false)
    }
  }
  return (
    <Modal
      open
      title="知识库 AI 任务"
      className="dsh-zp-review-modal zp-work-modal"
      closeLabel="关闭"
      onClose={close}
    >
      <div className="zp-work">
        {(error || data?.error) && <p role="alert">{error || data?.error}</p>}
        {data && (
          <>
            <div className="zw-bar">
              <b>
                {data.preview.summary ? (data.state==='done'?'已完成':data.state==='failed'?'未完成':'任务详情') :
                  <>已完成 {data.done} / {data.jobs.total} · 失败 {data.failed} · 候选 {data.candidates.total}</>}
              </b>
              {data.result?.url && (
                <a href={data.result.url} onClick={close}>
                  打开成果
                </a>
              )}
              {data.state === 'running' && (
                <button disabled={busy} onClick={() => void submit('task-stop')}>
                  停止任务
                </button>
              )}
              {['partial', 'cancelled', 'interrupted'].includes(data.state) && (
                <button disabled={busy} onClick={() => void submit('task-resume')}>
                  按原计划重试未完成项
                </button>
              )}
            </div>
            <p>
              {data.model?.model} {data.instruction}
            </p>
            {data.preview.summary && <pre>{data.preview.summary}</pre>}
            {data.result?.draft && <pre>{data.result.draft}</pre>}
            {data.skipped.map((v, i) => (
              <div key={i}>{v}</div>
            ))}
            {data.jobs.items.map((j, i) => (
              <div key={i}>
                {j.paper.title} · {j.subject} {j.coverage} · {j.fields.join('、')} ·{' '}
                {j.error || (j.done ? '完成' : '待处理')}
                {j.result?.url && (
                  <a href={j.result.url} onClick={close}>
                    {' '}
                    打开卡片
                  </a>
                )}
                {j.result?.outcomes?.join('，')}
              </div>
            ))}
            {!!data.candidates.total && (
              <>
                <p>
                  勾选需要替换的数据。未选项保留原值，采纳后须重新复核。可能影响{' '}
                  {data.preview.affectedRecords?.length ?? 0} 份比较记录。
                </p>
                {data.candidates.items.map((c) => (
                  <section key={c.id}>
                    <label>
                      <input
                        type="checkbox"
                        disabled={busy || c.applied}
                        checked={ids.includes(c.id)}
                        onChange={(e) =>
                          choose(e.target.checked ? [...ids, c.id] : ids.filter((x) => x !== c.id))
                        }
                      />
                      {c.paper.title} · {c.subject} · {c.field} {c.applied ? '已采纳' : ''}
                    </label>
                    <p>原值　{c.old.value || c.old.reason}</p>
                    <p>候选　{c.next.value}</p>
                    <blockquote>
                      {c.next.proof?.label} · {c.next.proof && normalizeIndexedText(c.next.proof.quote)}
                    </blockquote>
                  </section>
                ))}
                <button
                  className="primary"
                  disabled={busy || !ids.length || data.state === 'running'}
                  onClick={() => void submit('task-accept')}
                >
                  采纳所选并重新复核 · {ids.length}
                </button>
                <button disabled={busy} onClick={close}>
                  保留其余原值并关闭
                </button>
              </>
            )}
            {offset > 0 && <button onClick={() => page(offset - 20)}>上一页</button>}
            {(data.candidates.next || data.jobs.next) && (
              <button onClick={() => page(offset + 20)}>下一页</button>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}
